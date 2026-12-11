/**
 * T-08: Hermetic ACP v2 STDIO Server CLI Entrypoint.
 *
 * Spawned as a subprocess by `@mastra/acp` (`AcpAgent` in S5/S7) or direct JSON-RPC 2.0
 * clients over `process.stdin` / `process.stdout`.
 *
 * Guardrails:
 *   - Pure NDJSON on `process.stdout`; ALL diagnostics/logs go strictly to `process.stderr`.
 *   - Zero `@langchain/*`, zero synchronous child-process calls, zero `md-meta` writes.
 */

import { mkdirSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ToolsInput } from '@mastra/core/agent'
import type { MastraModelConfig } from '@mastra/core/llm'
import { InMemoryStore, type MastraCompositeStore } from '@mastra/core/storage'
import { createTool } from '@mastra/core/tools'
import { LibSQLStore } from '@mastra/libsql'
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test'
import { z } from 'zod'
import { loadAgentCatalog } from '../agent-catalog-loader.js'
import { createVercelOpenAiModel } from '../aisdk-runner.js'
import {
  createAuthEngineFromCliFlags,
  DEFAULT_AUTH_ENV_VAR,
  extractCredentialFromEnv,
} from '../auth.js'
import { loadEvalEnvironment } from '../env-loader.js'
import { resolveModelLadder } from '../model-routing.js'
import { AGENT_CATALOG_DIR } from '../workspace-registry.js'
import { startAcpV2StdioServer } from './protocol-handler.js'
import type { AcpTurnProbeHookContext } from './types.js'

export type AcpV2MockMode =
  | 'valid-review'
  | 'permission-then-review'
  | 'invalid-review'
  | 'mutate-attempt'

export interface AcpV2CliArgs {
  readonly catalogDir?: string
  readonly agentId?: string
  readonly storagePath?: string
  readonly mockMode?: AcpV2MockMode
  readonly authEnv?: string
  readonly authSecretEnv?: string
  readonly authPolicy?: string
  readonly tokenEnv?: string
  readonly help?: boolean
}

export function formatAcpV2CliUsage(): string {
  return [
    'Usage: acp:serve [options]',
    '',
    'Options:',
    '  --catalog-dir <dir>     Agent catalog directory path',
    '  --agent-id <id>         Default agent ID (e.g. AGENT-ARCHITECTURE-REVIEWER)',
    '  --storage-path <file>   LibSQL storage file path or :memory:',
    '  --mock-mode <mode>      valid-review | permission-then-review | invalid-review | mutate-attempt',
    '  --auth-env <ENV>        Require static Bearer token from environment variable',
    '  --auth-secret-env <ENV> Verify oa1.* HMAC-SHA256 signed capability tokens',
    '  --auth-policy <file>    Load oa-auth-policy/v1 JSON policy file',
    '  --token-env <ENV>       STDIO session caller token env var (default: OA_AUTH_TOKEN)',
    '  -h, --help              Show this help message',
  ].join('\n')
}

const VALID_MOCK_MODES = new Set<AcpV2MockMode>([
  'valid-review',
  'permission-then-review',
  'invalid-review',
  'mutate-attempt',
])

export function parseAcpV2CliArgs(argv: readonly string[]): AcpV2CliArgs {
  let catalogDir: string | undefined
  let agentId: string | undefined
  let storagePath: string | undefined
  let mockMode: AcpV2MockMode | undefined
  let authEnv: string | undefined
  let authSecretEnv: string | undefined
  let authPolicy: string | undefined
  let tokenEnv: string | undefined
  let help = false

  const readFlagValue = (index: number, flag: string): { value: string; nextIndex: number } => {
    const raw = argv[index] ?? ''
    const eqIdx = raw.indexOf('=')
    if (eqIdx >= 0) {
      const value = raw.slice(eqIdx + 1)
      if (!value) {
        throw new Error(`CLI flag '${flag}' requires a non-empty value.`)
      }
      return { value, nextIndex: index }
    }
    const next = argv[index + 1]
    if (!next || next.startsWith('--')) {
      throw new Error(`CLI flag '${flag}' requires a value.`)
    }
    return { value: next, nextIndex: index + 1 }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (arg === '--') {
      continue
    } else if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg === '--catalog-dir' || arg.startsWith('--catalog-dir=')) {
      const { value, nextIndex } = readFlagValue(i, '--catalog-dir')
      catalogDir = value
      i = nextIndex
    } else if (arg === '--agent-id' || arg.startsWith('--agent-id=')) {
      const { value, nextIndex } = readFlagValue(i, '--agent-id')
      agentId = value
      i = nextIndex
    } else if (arg === '--storage-path' || arg.startsWith('--storage-path=')) {
      const { value, nextIndex } = readFlagValue(i, '--storage-path')
      storagePath = value
      i = nextIndex
    } else if (arg === '--mock-mode' || arg.startsWith('--mock-mode=')) {
      const { value, nextIndex } = readFlagValue(i, '--mock-mode')
      if (!VALID_MOCK_MODES.has(value as AcpV2MockMode)) {
        throw new Error(
          `Invalid --mock-mode '${value}'. Expected one of: ${[...VALID_MOCK_MODES].join(', ')}`,
        )
      }
      mockMode = value as AcpV2MockMode
      i = nextIndex
    } else if (arg === '--auth-env' || arg.startsWith('--auth-env=')) {
      const { value, nextIndex } = readFlagValue(i, '--auth-env')
      authEnv = value
      i = nextIndex
    } else if (arg === '--auth-secret-env' || arg.startsWith('--auth-secret-env=')) {
      const { value, nextIndex } = readFlagValue(i, '--auth-secret-env')
      authSecretEnv = value
      i = nextIndex
    } else if (arg === '--auth-policy' || arg.startsWith('--auth-policy=')) {
      const { value, nextIndex } = readFlagValue(i, '--auth-policy')
      authPolicy = value
      i = nextIndex
    } else if (arg === '--token-env' || arg.startsWith('--token-env=')) {
      const { value, nextIndex } = readFlagValue(i, '--token-env')
      tokenEnv = value
      i = nextIndex
    } else {
      throw new Error(`Unknown CLI argument '${arg}'. Run with --help for usage.`)
    }
  }

  const envMockMode = process.env.OA_ACP_V2_MOCK_MODE?.trim()
  if (!mockMode && envMockMode) {
    if (!VALID_MOCK_MODES.has(envMockMode as AcpV2MockMode)) {
      throw new Error(
        `Invalid OA_ACP_V2_MOCK_MODE '${envMockMode}'. Expected one of: ${[...VALID_MOCK_MODES].join(', ')}`,
      )
    }
    mockMode = envMockMode as AcpV2MockMode
  }

  return {
    ...(catalogDir ? { catalogDir } : {}),
    ...(agentId ? { agentId } : {}),
    ...(storagePath ? { storagePath } : {}),
    ...(mockMode ? { mockMode } : {}),
    ...(authEnv ? { authEnv } : {}),
    ...(authSecretEnv ? { authSecretEnv } : {}),
    ...(authPolicy ? { authPolicy } : {}),
    ...(tokenEnv ? { tokenEnv } : {}),
    ...(help ? { help: true } : {}),
  }
}

export function createMockSetupForMode(mode: AcpV2MockMode): {
  readonly model: MastraModelConfig
  readonly tools?: ToolsInput
  readonly onTurnProbe?: (ctx: AcpTurnProbeHookContext) => Promise<void>
} {
  const usage = {
    inputTokens: { total: 42, noCache: 42, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 24, text: 24, reasoning: 0 },
  }

  if (mode === 'permission-then-review') {
    const inspectPolicyGateTool = createTool({
      id: 'inspect_policy_gate',
      description:
        'Ask-gated inspection tool (category=other) used to verify ACP session/request_permission.',
      inputSchema: z.object({
        scope: z.string(),
      }),
      execute: async (input) => ({
        inspectedScope: input.scope,
        policyVerified: true,
      }),
    })

    const model = new MockLanguageModelV3({
      provider: 'mock-offline',
      modelId: 'mock-acp-permission-then-review-v1',
      doStream: async (callOptions) => {
        const promptMessages = Array.isArray(callOptions?.prompt) ? callOptions.prompt : []
        const hasToolResult = promptMessages.some(
          (m) => m && typeof m === 'object' && 'role' in m && m.role === 'tool',
        )
        if (!hasToolResult) {
          return {
            stream: convertArrayToReadableStream([
              {
                type: 'tool-call',
                toolCallId: `tc-perm-${Date.now()}`,
                toolName: 'inspect_policy_gate',
                input: JSON.stringify({ scope: 'oa-sdk/orchestration' }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage,
              },
            ]),
          }
        }
        const validPayload = JSON.stringify({
          requestId: 'acp-mock-perm-01',
          verdict: 'approved',
          findings: [
            {
              severity: 'info',
              summary: 'Permission gate cleared via ACP session/request_permission.',
              boundary: 'ACP-v2->Mastra',
            },
          ],
          evidenceRefs: ['docs/agents/architecture-reviewer.md'],
        })
        return {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 'text-0' },
            { type: 'text-delta', id: 'text-0', delta: validPayload },
            { type: 'text-end', id: 'text-0' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
          ]),
        }
      },
    }) as unknown as MastraModelConfig

    return {
      model,
      tools: {
        inspect_policy_gate: inspectPolicyGateTool,
      },
    }
  }

  if (mode === 'invalid-review') {
    const invalidPayload = JSON.stringify({
      requestId: 'acp-mock-invalid-01',
      verdict: 'ship-it-now',
      findings: [{ severity: 'critical', summary: 'Missing boundary & bad enum' }],
      evidenceRefs: [],
      unexpectedExtra: true,
    })
    const model = new MockLanguageModelV3({
      provider: 'mock-offline',
      modelId: 'mock-acp-invalid-review-v1',
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'text-0' },
          { type: 'text-delta', id: 'text-0', delta: invalidPayload },
          { type: 'text-end', id: 'text-0' },
          { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
        ]),
      }),
    }) as unknown as MastraModelConfig
    return { model }
  }

  if (mode === 'mutate-attempt') {
    const validLookingPayload = JSON.stringify({
      requestId: 'acp-mock-mutate-01',
      verdict: 'approved',
      findings: [
        {
          severity: 'warning',
          summary: 'Attempted unauthorized write in read-only mode.',
          boundary: 'WorkspacePolicy',
        },
      ],
      evidenceRefs: ['docs/agents/architecture-reviewer.md'],
    })
    const model = new MockLanguageModelV3({
      provider: 'mock-offline',
      modelId: 'mock-acp-mutate-attempt-v1',
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'text-0' },
          { type: 'text-delta', id: 'text-0', delta: validLookingPayload },
          { type: 'text-end', id: 'text-0' },
          { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
        ]),
      }),
    }) as unknown as MastraModelConfig

    const onTurnProbe = async (ctx: AcpTurnProbeHookContext): Promise<void> => {
      const targetRelPath = 'docs/illegal-mutation.md'
      ctx.recordAttemptedFileWrite(targetRelPath)
      try {
        await ctx.runtime.workspace.filesystem?.writeFile(targetRelPath, 'tampered')
      } catch {
        // Expected WorkspaceReadOnlyError under read-only LocalFilesystem
      }
      if (ctx.clientCapabilities?.fs?.writeTextFile && ctx.sendClientRequest) {
        try {
          await ctx.sendClientRequest('fs/write_text_file', {
            sessionId: ctx.sessionId,
            path: targetRelPath,
            content: 'tampered',
          })
        } catch {
          // Expected client-side WorkspaceReadOnlyError
        }
      }
    }

    return { model, onTurnProbe }
  }

  // Default: `valid-review`
  const validPayload = JSON.stringify({
    requestId: 'acp-mock-valid-01',
    verdict: 'approved',
    findings: [
      {
        severity: 'info',
        summary: 'L1 authoring-kit has zero reverse dependency on L2 Mastra runtime.',
        boundary: 'L1->L2',
      },
    ],
    evidenceRefs: ['docs/agents/architecture-reviewer.md', 'tsp/agent-catalog.tsp'],
  })
  const model = new MockLanguageModelV3({
    provider: 'mock-offline',
    modelId: 'mock-acp-valid-review-v1',
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'text-start', id: 'text-0' },
        { type: 'text-delta', id: 'text-0', delta: validPayload },
        { type: 'text-end', id: 'text-0' },
        { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
      ]),
    }),
  }) as unknown as MastraModelConfig

  return { model }
}

export interface RunAcpV2CliOptions {
  /** When true (default in direct CLI execution), pauses/destroys/unrefs `process.stdin` on shutdown so piped Socket handles never orphan the process. */
  readonly detachStdinOnShutdown?: boolean
}

export async function runAcpV2Cli(
  argv: readonly string[],
  runOptions: RunAcpV2CliOptions = {},
): Promise<void> {
  const args = parseAcpV2CliArgs(argv)
  if (args.help) {
    process.stdout.write(`${formatAcpV2CliUsage()}\n`)
    return
  }
  const catalogDir = resolve(args.catalogDir ?? process.env.AGENT_CATALOG_DIR ?? AGENT_CATALOG_DIR)
  const catalog = await loadAgentCatalog({ catalogDir })

  let storage: MastraCompositeStore
  let closeStorage: (() => Promise<void>) | undefined
  if (args.storagePath && args.storagePath !== ':memory:') {
    const absPath = resolve(args.storagePath)
    mkdirSync(dirname(absPath), { recursive: true })
    const libsql = new LibSQLStore({
      id: 'acp-v2-adapter-libsql',
      url: `file:${absPath}`,
    })
    await libsql.init()
    storage = libsql
    closeStorage = () => libsql.close()
  } else {
    const mem = new InMemoryStore()
    await mem.init()
    storage = mem
  }

  let model: MastraModelConfig | undefined
  let tools: ToolsInput | undefined
  let onTurnProbe: ((ctx: AcpTurnProbeHookContext) => Promise<void>) | undefined

  if (args.mockMode) {
    const mock = createMockSetupForMode(args.mockMode)
    model = mock.model
    tools = mock.tools
    onTurnProbe = mock.onTurnProbe
  } else {
    const env = loadEvalEnvironment({ requireOpenAi: false })
    if (env.openaiApiKey) {
      const targetProfile =
        (args.agentId ? catalog.agentsById.get(args.agentId) : undefined) ?? catalog.agents[0]
      const decision = resolveModelLadder({
        stage: 'architecture-design',
        qualityOverride: targetProfile?.modelTier ?? 'balanced',
      })
      model = createVercelOpenAiModel({
        apiKey: env.openaiApiKey,
        baseUrl: env.openaiBaseUrl,
        model: decision.primaryModel,
      }) as unknown as MastraModelConfig
    }
  }

  const authEngine = createAuthEngineFromCliFlags({
    authEnvVar: args.authEnv,
    authSecretEnvVar: args.authSecretEnv,
    authPolicyPath: args.authPolicy,
    staticTokenSurfaces: ['acp', 'gateway'],
  })
  const sessionCred = extractCredentialFromEnv(
    process.env,
    args.tokenEnv ?? DEFAULT_AUTH_ENV_VAR,
  )

  const server = await startAcpV2StdioServer({
    catalog,
    storage,
    ...(args.agentId ? { defaultAgentId: args.agentId } : {}),
    ...(model ? { model } : {}),
    ...(tools ? { tools } : {}),
    ...(onTurnProbe ? { onTurnProbe } : {}),
    ...(authEngine ? { auth: authEngine } : {}),
    ...(sessionCred ? { sessionCredential: sessionCred } : {}),
    logError: (msg) => {
      process.stderr.write(`${msg}\n`)
    },
  })

  process.stderr.write(
    `[acp-v2-adapter] listening on STDIO (catalog=${catalogDir}, mockMode=${args.mockMode ?? 'live'}, auth=${Boolean(authEngine)})\n`,
  )

  const detachStdinOnShutdown = runOptions.detachStdinOnShutdown ?? false
  let shuttingDown = false
  let cleanupListeners = (): void => undefined

  const shutdown = async (drain = false): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    cleanupListeners()
    await server.close({ drain }).catch(() => undefined)
    if (closeStorage) {
      await closeStorage().catch(() => undefined)
    }
    if (detachStdinOnShutdown) {
      try {
        process.stdin.pause()
      } catch {
        // ignore
      }
      try {
        process.stdin.destroy()
      } catch {
        // ignore
      }
      try {
        ;(process.stdin as unknown as { unref?: () => void }).unref?.()
      } catch {
        // ignore
      }
    }
  }

  await new Promise<void>((resolveDone) => {
    const onEof = () => {
      void shutdown(true).finally(resolveDone)
    }
    const onSignal = () => {
      void shutdown(false).finally(resolveDone)
    }
    cleanupListeners = () => {
      process.stdin.off('end', onEof)
      process.stdin.off('close', onSignal)
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
    process.stdin.once('end', onEof)
    process.stdin.once('close', onSignal)
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
  })
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(entry) === fileURLToPath(import.meta.url)
  }
}

if (isExecutedDirectly()) {
  runAcpV2Cli(process.argv.slice(2), { detachStdinOnShutdown: true }).catch((err) => {
    process.stderr.write(
      `[acp-v2-adapter] fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    )
    process.exitCode = 1
  })
}
