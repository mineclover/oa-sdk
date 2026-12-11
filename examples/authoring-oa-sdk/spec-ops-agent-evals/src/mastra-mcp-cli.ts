/**
 * Standalone CLI Entrypoint for Mastra MCP 2026-07-28 Agent-Catalog Gateway.
 *
 * Exposes `agent-catalog` (`md-meta` `service-exposure` `EXP-*`, `mcpEnabled: true`)
 * over MCP 2026-07-28 Streamable HTTP (`--transport http`) or STDIO (`--transport stdio`).
 *
 * Guardrails:
 *   - Pure JSON-RPC 2.0 NDJSON on `process.stdout` in STDIO mode; all logs go strictly to `process.stderr`.
 *   - Zero `@langchain/*`, zero synchronous child-process calls, zero legacy standalone SSE, zero `md-meta` writes.
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MastraModelConfig } from '@mastra/core/llm'
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test'
import { loadAgentCatalog } from './agent-catalog-loader.js'
import { createVercelOpenAiModel } from './aisdk-runner.js'
import {
  createAuthEngineFromCliFlags,
  DEFAULT_AUTH_ENV_VAR,
  extractCredentialFromEnv,
} from './auth.js'
import { loadEvalEnvironment } from './env-loader.js'
import {
  createMastraMcpGateway,
  MCP_PROTOCOL_VERSION,
  startMastraMcpHttpServer,
  startMastraMcpStdioServer,
} from './mastra-mcp-gateway.js'
import { resolveModelLadder } from './model-routing.js'
import { AGENT_CATALOG_DIR } from './workspace-registry.js'

export type MastraMcpCliTransport = 'stdio' | 'http'
export type MastraMcpMockMode = 'valid-review' | 'invalid-review'

export interface MastraMcpCliArgs {
  readonly transport: MastraMcpCliTransport
  readonly host: string
  readonly port: number
  readonly httpPath: string
  readonly catalogDir?: string
  readonly mockMode?: MastraMcpMockMode
  readonly authEnv?: string
  readonly authSecretEnv?: string
  readonly authPolicy?: string
  readonly tokenEnv?: string
  readonly help?: boolean
}

const VALID_TRANSPORTS = new Set<MastraMcpCliTransport>(['stdio', 'http'])
const VALID_MOCK_MODES = new Set<MastraMcpMockMode>(['valid-review', 'invalid-review'])

export function formatMastraMcpCliUsage(): string {
  return [
    'Usage: mastra-mcp-cli [options]',
    '',
    'Options:',
    '  --transport <stdio|http>         MCP 2026-07-28 transport (default: stdio)',
    '  --host <host>                    HTTP bind host (default: 127.0.0.1)',
    '  --port <port>                    HTTP bind port; 0 picks ephemeral port (default: 0)',
    '  --http-path <path>               Streamable HTTP endpoint path (default: /mcp)',
    '  --catalog-dir <dir>              Override agent-catalog directory',
    '  --mock-mode <valid-review|invalid-review>',
    '                                   Deterministic offline mock model for CI/testing',
    '  --auth-env <ENV>                 Require static Bearer token from environment variable',
    '  --auth-secret-env <ENV>          Verify oa1.* HMAC-SHA256 signed capability tokens',
    '  --auth-policy <file>             Load oa-auth-policy/v1 JSON policy file',
    '  --token-env <ENV>                STDIO caller session token env var (default: OA_AUTH_TOKEN)',
    '  -h, --help                       Show this help message',
  ].join('\n')
}

export function parseMastraMcpCliArgs(argv: readonly string[]): MastraMcpCliArgs {
  let transport: MastraMcpCliTransport = 'stdio'
  let host = '127.0.0.1'
  let port = 0
  let httpPath = '/mcp'
  let catalogDir: string | undefined
  let mockMode: MastraMcpMockMode | undefined
  let authEnv: string | undefined
  let authSecretEnv: string | undefined
  let authPolicy: string | undefined
  let tokenEnv: string | undefined
  let help = false

  const readFlagValue = (index: number, flag: string): { value: string; nextIndex: number } => {
    const raw = argv[index] ?? ''
    const eqIdx = raw.indexOf('=')
    if (eqIdx >= 0) {
      return { value: raw.slice(eqIdx + 1), nextIndex: index }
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
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--transport' || arg.startsWith('--transport=')) {
      const { value, nextIndex } = readFlagValue(i, '--transport')
      if (!VALID_TRANSPORTS.has(value as MastraMcpCliTransport)) {
        throw new Error(
          `Invalid --transport '${value}'. Expected one of: ${[...VALID_TRANSPORTS].join(', ')}`,
        )
      }
      transport = value as MastraMcpCliTransport
      i = nextIndex
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const { value, nextIndex } = readFlagValue(i, '--host')
      host = value
      i = nextIndex
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const { value, nextIndex } = readFlagValue(i, '--port')
      if (!value.trim()) {
        throw new Error(`Invalid --port '${value}'. Expected integer between 0 and 65535.`)
      }
      const parsedPort = Number(value)
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new Error(`Invalid --port '${value}'. Expected integer between 0 and 65535.`)
      }
      port = parsedPort
      i = nextIndex
    } else if (arg === '--http-path' || arg.startsWith('--http-path=')) {
      const { value, nextIndex } = readFlagValue(i, '--http-path')
      if (!value.startsWith('/')) {
        throw new Error(`Invalid --http-path '${value}'. Expected path starting with '/'.`)
      }
      httpPath = value
      i = nextIndex
    } else if (arg === '--catalog-dir' || arg.startsWith('--catalog-dir=')) {
      const { value, nextIndex } = readFlagValue(i, '--catalog-dir')
      catalogDir = value
      i = nextIndex
    } else if (arg === '--mock-mode' || arg.startsWith('--mock-mode=')) {
      const { value, nextIndex } = readFlagValue(i, '--mock-mode')
      if (!VALID_MOCK_MODES.has(value as MastraMcpMockMode)) {
        throw new Error(
          `Invalid --mock-mode '${value}'. Expected one of: ${[...VALID_MOCK_MODES].join(', ')}`,
        )
      }
      mockMode = value as MastraMcpMockMode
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

  const envMockMode = process.env.OA_MCP_MOCK_MODE?.trim()
  if (!mockMode && envMockMode) {
    if (!VALID_MOCK_MODES.has(envMockMode as MastraMcpMockMode)) {
      throw new Error(
        `Invalid OA_MCP_MOCK_MODE '${envMockMode}'. Expected one of: ${[...VALID_MOCK_MODES].join(', ')}`,
      )
    }
    mockMode = envMockMode as MastraMcpMockMode
  }

  return {
    transport,
    host,
    port,
    httpPath,
    ...(catalogDir ? { catalogDir } : {}),
    ...(mockMode ? { mockMode } : {}),
    ...(authEnv ? { authEnv } : {}),
    ...(authSecretEnv ? { authSecretEnv } : {}),
    ...(authPolicy ? { authPolicy } : {}),
    ...(tokenEnv ? { tokenEnv } : {}),
    ...(help ? { help: true } : {}),
  }
}

export function createMockModelForMcpMode(mode: MastraMcpMockMode): MastraModelConfig {
  const usage = {
    inputTokens: { total: 36, noCache: 36, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 22, text: 22, reasoning: 0 },
  }

  const payload =
    mode === 'invalid-review'
      ? JSON.stringify({
          requestId: 'mcp-cli-invalid-001',
          verdict: 'approved',
          findings: [],
          evidenceRefs: [],
        })
      : JSON.stringify({
          requestId: 'mcp-cli-valid-001',
          verdict: 'approved',
          findings: [
            {
              severity: 'info',
              summary: 'Zero-LangChain boundary verified over MCP 2026-07-28.',
              boundary: 'MCP-Gateway-CLI',
            },
          ],
          evidenceRefs: ['docs/agents/architecture-reviewer.md'],
        })

  return new MockLanguageModelV3({
    provider: 'mock-offline',
    modelId: `mock-mcp-${mode}-v1`,
    doGenerate: async () => ({
      content: [{ type: 'text', text: payload }],
      finishReason: { unified: 'stop', raw: undefined },
      usage,
      warnings: [],
    }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'text-start', id: 'text-0' },
        { type: 'text-delta', id: 'text-0', delta: payload },
        { type: 'text-end', id: 'text-0' },
        { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
      ]),
    }),
  }) as unknown as MastraModelConfig
}

export interface RunMastraMcpCliOptions {
  /** When true (default in direct CLI execution), pauses/destroys/unrefs `process.stdin` on shutdown. */
  readonly detachStdinOnShutdown?: boolean
}

export async function runMastraMcpCli(
  argv: readonly string[],
  runOptions: RunMastraMcpCliOptions = {},
): Promise<void> {
  const args = parseMastraMcpCliArgs(argv)
  if (args.help) {
    process.stderr.write(`${formatMastraMcpCliUsage()}\n`)
    return
  }

  const catalogDir = resolve(args.catalogDir ?? process.env.AGENT_CATALOG_DIR ?? AGENT_CATALOG_DIR)
  const catalog = await loadAgentCatalog({ catalogDir })

  let model: MastraModelConfig | undefined
  if (args.mockMode) {
    model = createMockModelForMcpMode(args.mockMode)
  } else {
    const env = loadEvalEnvironment({ requireOpenAi: false })
    if (env.openaiApiKey) {
      const targetProfile = catalog.agents[0]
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
    staticTokenSurfaces: ['mcp', 'gateway'],
  })

  const gateway = createMastraMcpGateway({
    catalog,
    ...(model ? { model } : {}),
    ...(authEngine ? { auth: authEngine } : {}),
  })

  const detachStdinOnShutdown = runOptions.detachStdinOnShutdown ?? false
  let shuttingDown = false
  let cleanupListeners = (): void => undefined

  const detachStdin = (): void => {
    if (!detachStdinOnShutdown) return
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

  if (args.transport === 'http') {
    const running = await startMastraMcpHttpServer({
      gateway,
      host: args.host,
      port: args.port,
      httpPath: args.httpPath,
    })

    process.stderr.write(
      `[mastra-mcp-cli] listening on Streamable HTTP ${running.endpointUrl} (protocol=${MCP_PROTOCOL_VERSION}, catalog=${catalogDir}, mockMode=${args.mockMode ?? 'live'})\n`,
    )

    const shutdown = async (): Promise<void> => {
      if (shuttingDown) return
      shuttingDown = true
      cleanupListeners()
      await running.close().catch(() => undefined)
    }

    await new Promise<void>((resolveDone) => {
      const onSignal = () => {
        void shutdown().finally(resolveDone)
      }
      cleanupListeners = () => {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
      }
      process.once('SIGINT', onSignal)
      process.once('SIGTERM', onSignal)
    })
    return
  }

  const stdioSessionCred = extractCredentialFromEnv(
    process.env,
    args.tokenEnv ?? DEFAULT_AUTH_ENV_VAR,
  )
  const runningStdio = await startMastraMcpStdioServer({
    gateway,
    ...(stdioSessionCred ? { sessionCredential: stdioSessionCred } : {}),
  })

  process.stderr.write(
    `[mastra-mcp-cli] listening on STDIO (protocol=${MCP_PROTOCOL_VERSION}, catalog=${catalogDir}, mockMode=${args.mockMode ?? 'live'}, auth=${Boolean(authEngine)})\n`,
  )

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    cleanupListeners()
    await runningStdio.close().catch(() => undefined)
    detachStdin()
  }

  await new Promise<void>((resolveDone) => {
    const onEnd = () => {
      void shutdown().finally(resolveDone)
    }
    cleanupListeners = () => {
      process.stdin.off('end', onEnd)
      process.stdin.off('close', onEnd)
      process.off('SIGINT', onEnd)
      process.off('SIGTERM', onEnd)
    }
    process.stdin.once('end', onEnd)
    process.stdin.once('close', onEnd)
    process.once('SIGINT', onEnd)
    process.once('SIGTERM', onEnd)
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
  runMastraMcpCli(process.argv.slice(2), { detachStdinOnShutdown: true }).catch((err) => {
    process.stderr.write(
      `[mastra-mcp-cli] fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    )
    process.exitCode = 1
  })
}
