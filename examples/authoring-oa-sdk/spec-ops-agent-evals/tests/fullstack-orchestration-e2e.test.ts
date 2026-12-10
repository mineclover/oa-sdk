import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import type { MastraModelConfig } from '@mastra/core/llm'
import { InMemoryStore } from '@mastra/core/storage'
import { createTool } from '@mastra/core/tools'
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  initSpecVault,
  openSpecVault,
} from '../../../../packages/authoring-kit/src/vault/index.js'
import { createAcpV2DelegationBridge } from '../src/acp-client-bridge.js'
import {
  startAcpV2StdioServer,
  type AcpPromptResult,
} from '../src/acp-v2-adapter/index.js'
import {
  loadAgentCatalog,
  validateJsonSchema,
} from '../src/agent-catalog-loader.js'
import { loadEvalEnvironment } from '../src/env-loader.js'
import {
  createMastraMcpGateway,
  MCP_PROTOCOL_VERSION,
  startMastraMcpHttpServer,
} from '../src/mastra-mcp-gateway.js'
import { createProcedureDagRuntime } from '../src/procedure-dag-compiler.js'
import { startStudioHttpServer } from '../src/studio-server.js'
import { createStudioStorage } from '../src/studio-storage.js'
import { createSpecOpsStudioRuntime } from '../src/studio-workflows.js'
import { executeAgentDelegationTransport } from '../src/transport-executors.js'
import { AGENT_CATALOG_DIR } from '../src/workspace-registry.js'

const execFileAsync = promisify(execFile)

const EVALS_SRC_DIR = resolve(import.meta.dirname, '../src')
const ACP_CLI_PATH = resolve(EVALS_SRC_DIR, 'acp-v2-adapter/cli.ts')
const TSX_LOADER = import.meta.resolve('tsx')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function cloneCatalogToTemp(srcDir: string, prefix: string): string {
  const root = makeTempDir(prefix)
  const dest = join(root, basename(srcDir))
  cpSync(srcDir, dest, {
    recursive: true,
    filter: (src) => {
      const name = basename(src)
      return (
        name !== '.env' &&
        !name.startsWith('.env.') &&
        name !== '.change-manager' &&
        name !== '.spec-vault'
      )
    },
  })
  return dest
}

function hashDirectoryMarkdown(dir: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      Object.assign(out, hashDirectoryMarkdown(abs, rel))
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out[rel] = createHash('sha256').update(readFileSync(abs)).digest('hex')
    }
  }
  return out
}

async function sendHttpJsonRpc(
  endpointUrl: string,
  payload: unknown,
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const res = await fetch(endpointUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  const body = text.trim().length > 0 ? (JSON.parse(text) as unknown) : null
  return { status: res.status, headers: res.headers, body }
}

function createBidirectionalStdioHarness(options?: {
  readonly onPermissionRequest?: (params: Record<string, unknown>) => Promise<unknown> | unknown
}) {
  const clientToServer = new PassThrough()
  const serverToClient = new PassThrough()
  let buf = ''
  const pending = new Map<
    string | number,
    {
      readonly resolve: (msg: Record<string, unknown>) => void
      readonly reject: (err: Error) => void
    }
  >()
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = []
  const permissionRequests: Array<Record<string, unknown>> = []

  serverToClient.on('data', (chunk: Buffer | string) => {
    buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      const parsed = JSON.parse(line) as Record<string, unknown>

      if (typeof parsed.method !== 'string' && parsed.id !== undefined) {
        const entry = pending.get(parsed.id as string | number)
        if (entry) {
          pending.delete(parsed.id as string | number)
          entry.resolve(parsed)
        }
        continue
      }

      if (typeof parsed.method === 'string' && parsed.id !== undefined) {
        const reqId = parsed.id as string | number
        const params = (parsed.params ?? {}) as Record<string, unknown>
        if (parsed.method === 'session/request_permission') {
          permissionRequests.push(params)
        }
        void Promise.resolve(
          options?.onPermissionRequest
            ? options.onPermissionRequest(params)
            : { outcome: { outcome: 'selected', optionId: 'allow_once' } },
        ).then(
          (result) => {
            clientToServer.write(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, result })}\n`)
          },
          (err) => {
            clientToServer.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: reqId,
                error: {
                  code: -32603,
                  message: err instanceof Error ? err.message : String(err),
                },
              })}\n`,
            )
          },
        )
        continue
      }

      if (typeof parsed.method === 'string') {
        notifications.push({
          method: parsed.method,
          params: (parsed.params ?? {}) as Record<string, unknown>,
        })
      }
    }
  })

  return {
    input: clientToServer,
    output: serverToClient,
    notifications,
    permissionRequests,
    request(id: string | number, method: string, params?: Record<string, unknown>) {
      return new Promise<Record<string, unknown>>((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectReq(new Error(`ACP STDIO timeout for id=${String(id)} method=${method}`))
        }, 15_000)
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer)
            resolveReq(msg)
          },
          reject: (err) => {
            clearTimeout(timer)
            rejectReq(err)
          },
        })
        clientToServer.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
        )
      })
    },
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Milestone S7: Full-Stack Integrated E2E Orchestration (MCP + ACP v2 + Studio + SpecVault)', () => {
  it('runs full-stack offline E2E: MCP 2026-07-28 discovery -> ACP v2 STDIO + permission bridge & 4 invariants -> Studio HITL suspend -> restart recovery -> SpecVault 2-parent merge', async () => {
    const beforeRepoDocHashes = hashDirectoryMarkdown(join(AGENT_CATALOG_DIR, 'docs'))

    // =========================================================================
    // Step 1: Plane 1 + S3 MCP 2026-07-28 Discovery
    // =========================================================================
    const catalog = await loadAgentCatalog()
    const mcpGateway = createMastraMcpGateway({ catalog })
    const mcpSrv = await startMastraMcpHttpServer({
      gateway: mcpGateway,
      host: '127.0.0.1',
      port: 0,
      httpPath: '/mcp',
    })

    try {
      const initRes = await sendHttpJsonRpc(mcpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 's7-e2e-client', version: '1.0.0' },
        },
      })
      expect(initRes.status).toBe(200)
      expect(initRes.headers.get('mcp-protocol-version')).toBe(MCP_PROTOCOL_VERSION)
      expect((initRes.body as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
        MCP_PROTOCOL_VERSION,
      )

      const notifRes = await sendHttpJsonRpc(mcpSrv.endpointUrl, {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      })
      expect(notifRes.status).toBe(202)

      const listAgentsRes = await sendHttpJsonRpc(mcpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_agents', arguments: {} },
      })
      const listAgentsPayload = (
        listAgentsRes.body as {
          result: {
            isError: boolean
            structuredContent: {
              agents: Array<{
                agentId: string
                workspacePolicy: string
                acp: { enabled: boolean; protocolVersion: string }
              }>
            }
          }
        }
      ).result
      expect(listAgentsPayload.isError).toBe(false)
      const reviewerEntry = listAgentsPayload.structuredContent.agents.find(
        (a) => a.agentId === 'AGENT-ARCHITECTURE-REVIEWER',
      )
      expect(reviewerEntry).toBeDefined()
      expect(reviewerEntry?.acp.enabled).toBe(true)
      expect(reviewerEntry?.workspacePolicy).toBe('read-only')

      const getAgentRes = await sendHttpJsonRpc(mcpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'get_agent',
          arguments: { agentId: 'AGENT-ARCHITECTURE-REVIEWER' },
        },
      })
      const getAgentPayload = (
        getAgentRes.body as {
          result: {
            isError: boolean
            structuredContent: {
              agent: {
                agentId: string
                workspacePolicy: string
                outputSchemaId: string
                outputSchema: { $id?: string; required?: string[] }
                acp: { enabled: boolean }
              }
            }
          }
        }
      ).result
      expect(getAgentPayload.isError).toBe(false)
      expect(getAgentPayload.structuredContent.agent.acp.enabled).toBe(true)
      expect(getAgentPayload.structuredContent.agent.workspacePolicy).toBe('read-only')
      expect(getAgentPayload.structuredContent.agent.outputSchema.$id).toContain(
        'review-result.schema.json',
      )
      expect(getAgentPayload.structuredContent.agent.outputSchema.required).toEqual(
        expect.arrayContaining(['requestId', 'verdict', 'findings', 'evidenceRefs']),
      )
    } finally {
      await mcpSrv.close()
    }

    // =========================================================================
    // Step 2: S4 ACP v2 Server + S5 @mastra/acp Bridge + Permission Request + 4 Invariants
    // =========================================================================
    // 2a: Spawn cli.ts --mock-mode permission-then-review via @mastra/acp AcpAgent bridge
    const step2Permissions: Array<{ title?: string; kind?: string }> = []
    const step2Bridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [
          '--import',
          TSX_LOADER,
          ACP_CLI_PATH,
          '--catalog-dir',
          catalog.catalogDir,
          '--mock-mode',
          'permission-then-review',
        ],
        onPermissionRequest: async (req) => {
          step2Permissions.push({
            title: req.toolCall.title ?? undefined,
            kind: req.toolCall.kind ?? undefined,
          })
          return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
        },
      },
    })

    try {
      const acpTransportRes = await executeAgentDelegationTransport({
        bridge: step2Bridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 's7-step2-acp-run',
            workflowId: 'WF-ARCHITECTURE-REVIEW',
            processId: 's7-step2-acp-proc',
          },
          input: {
            requestId: 's7-step2-req-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })

      expect(step2Permissions).toHaveLength(1)
      expect(step2Permissions[0]?.title).toBe('inspect_policy_gate')
      expect(step2Permissions[0]?.kind).toBe('other')
      expect(acpTransportRes.completed).toBe(true)
      expect(acpTransportRes.validationPassed).toBe(true)
      expect(acpTransportRes.passed).toBe(true)
      expect(acpTransportRes.foregroundState).toBe('idle')
      expect(acpTransportRes.touchedFiles ?? []).toEqual([])
      const reviewSchema = catalog.agentsById.get('AGENT-ARCHITECTURE-REVIEWER')!.outputSchemaRef
        .schema
      expect(validateJsonSchema(reviewSchema, acpTransportRes.output).valid).toBe(true)
    } finally {
      await step2Bridge.dispose()
    }

    // 2b: Direct ACP v2 STDIO lifecycle (session/new -> session/prompt + permission -> session/resume -> session/cancel)
    const sharedAcpStorage = new InMemoryStore()
    await sharedAcpStorage.init()
    const usage = {
      inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 20, text: 20, reasoning: 0 },
    }
    const inspectTool = createTool({
      id: 'inspect_policy_gate',
      description: 'Ask-gated read-only policy inspection tool',
      inputSchema: z.object({ scope: z.string() }),
      execute: async (input) => ({ scope: input.scope, ok: true }),
    })
    let slowTurnStarted!: () => void
    const slowTurnStartedPromise = new Promise<void>((res) => {
      slowTurnStarted = res
    })

    const directAcpModel = new MockLanguageModelV3({
      provider: 'mock-offline',
      modelId: 'mock-s7-direct-acp-v1',
      doStream: async ({ prompt, abortSignal }) => {
        const serialized = JSON.stringify(prompt)
        if (serialized.includes('SLOW_CANCEL_PROBE')) {
          const stream = new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'text-start', id: 't-slow' })
              controller.enqueue({ type: 'text-delta', id: 't-slow', delta: '{"partial":' })
              slowTurnStarted()
              await new Promise<void>((resolveWait) => {
                const timer = setTimeout(resolveWait, 5_000)
                abortSignal?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer)
                    resolveWait()
                  },
                  { once: true },
                )
              })
              controller.close()
            },
          })
          return { stream }
        }

        const hasToolResult =
          Array.isArray(prompt) &&
          prompt.some((m) => m && typeof m === 'object' && 'role' in m && m.role === 'tool')
        if (!hasToolResult) {
          return {
            stream: convertArrayToReadableStream([
              {
                type: 'tool-call',
                toolCallId: `tc-s7-${Date.now()}`,
                toolName: 'inspect_policy_gate',
                input: JSON.stringify({ scope: 'S7-E2E' }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
            ]),
          }
        }

        return {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 't-ok' },
            {
              type: 'text-delta',
              id: 't-ok',
              delta: JSON.stringify({
                requestId: 's7-direct-acp-01',
                verdict: 'approved',
                findings: [
                  {
                    severity: 'info',
                    summary: 'Direct ACP v2 STDIO permission & invariants verified.',
                    boundary: 'L1->L2',
                  },
                ],
                evidenceRefs: ['docs/agents/architecture-reviewer.md'],
              }),
            },
            { type: 'text-end', id: 't-ok' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
          ]),
        }
      },
    }) as unknown as MastraModelConfig

    let sawRequiresAction = false
    let directServer1Ref: Awaited<ReturnType<typeof startAcpV2StdioServer>> | undefined
    const directHarness1 = createBidirectionalStdioHarness({
      onPermissionRequest: async (params) => {
        const sid = params.sessionId as string
        sawRequiresAction =
          directServer1Ref?.adapter.getSessionSnapshot(sid)?.foregroundState === 'requires_action'
        return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
      },
    })
    directServer1Ref = await startAcpV2StdioServer({
      catalog,
      storage: sharedAcpStorage,
      model: directAcpModel,
      tools: { inspect_policy_gate: inspectTool },
      input: directHarness1.input,
      output: directHarness1.output,
    })

    let directSessionId = ''
    let directThreadId = ''
    try {
      await directHarness1.request(1, 'initialize', { protocolVersion: 'v2-preview' })

      const newSessResp = await directHarness1.request(2, 'session/new', {
        agentId: 'AGENT-ARCHITECTURE-REVIEWER',
      })
      const newSess = newSessResp.result as {
        sessionId: string
        threadId: string
        workspacePolicy: string
        foregroundState: string
      }
      expect(newSess.workspacePolicy).toBe('read-only')
      expect(newSess.foregroundState).toBe('idle')
      directSessionId = newSess.sessionId
      directThreadId = newSess.threadId

      // Invariant 3: read-only agent cannot escalate workspacePolicy via session/new
      const escalateResp = await directHarness1.request(3, 'session/new', {
        agentId: 'AGENT-ARCHITECTURE-REVIEWER',
        workspacePolicy: 'workspace-write',
      })
      expect((escalateResp.error as { code: number }).code).toBe(-32602)

      // Invariant 1 + permission round-trip via session/prompt
      const promptResp = await directHarness1.request(4, 'session/prompt', {
        sessionId: directSessionId,
        prompt: 'Verify S7 ACP v2 permission & invariants',
      })
      const promptResult = promptResp.result as AcpPromptResult
      expect(sawRequiresAction).toBe(true)
      expect(directHarness1.permissionRequests).toHaveLength(1)
      expect(promptResult.stopReason).toBe('end_turn')
      expect(promptResult._meta.passed).toBe(true)
      expect(promptResult._meta.inputAcceptedAt).toBeTruthy()
      expect(promptResult._meta.messageInsertedAt).toBeTruthy()
      expect(Date.parse(promptResult._meta.messageInsertedAt!)).toBeGreaterThanOrEqual(
        Date.parse(promptResult._meta.inputAcceptedAt),
      )

      // Invariant 2: session/cancel marks cancelRequestedAt while staying 'running' until settled
      const cancelSess = (
        await directHarness1.request(5, 'session/new', {
          sessionId: 's7-cancel-sess',
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
        })
      ).result as { sessionId: string }
      const slowPromptPromise = directHarness1.request(6, 'session/prompt', {
        sessionId: cancelSess.sessionId,
        prompt: 'SLOW_CANCEL_PROBE',
      })
      await slowTurnStartedPromise
      const cancelPromise = directServer1Ref.adapter.cancel({ sessionId: cancelSess.sessionId })
      const snapWhileRunning = directServer1Ref.adapter.getSessionSnapshot(cancelSess.sessionId)
      expect(snapWhileRunning?.cancelRequested).toBe(true)
      expect(snapWhileRunning?.cancelRequestedAt).toBeTruthy()
      expect(snapWhileRunning?.foregroundState).toBe('running')
      await cancelPromise
      const slowResp = await slowPromptPromise
      const slowResult = slowResp.result as AcpPromptResult
      expect(slowResult.stopReason).toBe('cancelled')
      expect(slowResult._meta.foregroundState).toBe('idle')
      expect(slowResult._meta.terminatedAt).toBeTruthy()
      expect(Date.parse(slowResult._meta.terminatedAt!)).toBeGreaterThanOrEqual(
        Date.parse(slowResult._meta.cancelRequestedAt!),
      )

      await directHarness1.request(7, 'session/close', { sessionId: directSessionId })
    } finally {
      await directServer1Ref.close()
    }

    // Resume on fresh ACP v2 server sharing storage -> threadRestored: true, activeRunRestored: false
    const directHarness2 = createBidirectionalStdioHarness()
    const directServer2 = await startAcpV2StdioServer({
      catalog,
      storage: sharedAcpStorage,
      model: directAcpModel,
      input: directHarness2.input,
      output: directHarness2.output,
    })
    try {
      await directHarness2.request(10, 'initialize', { protocolVersion: 1 })
      const resumeResp = await directHarness2.request(11, 'session/resume', {
        sessionId: directSessionId,
        threadId: directThreadId,
        agentId: 'AGENT-ARCHITECTURE-REVIEWER',
      })
      const resumed = resumeResp.result as {
        threadRestored: boolean
        activeRunRestored: boolean
        messageCount: number
        foregroundState: string
      }
      expect(resumed.threadRestored).toBe(true)
      expect(resumed.activeRunRestored).toBe(false)
      expect(resumed.foregroundState).toBe('idle')
      expect(resumed.messageCount).toBeGreaterThanOrEqual(2)
    } finally {
      await directServer2.close()
    }

    // =========================================================================
    // Step 3: Plane 4 Validation Gate + S6 Persistent Studio + SpecVault draft/<runId>
    // =========================================================================
    const tempVaultWsDir = cloneCatalogToTemp(AGENT_CATALOG_DIR, 's7-vault-ws-')
    const dbDir = makeTempDir('s7-studio-db-')
    const dbPath = join(dbDir, 'studio.db')

    // Seed baseline `main` commit in isolated temp SpecVault so approval creates a true 2-parent merge commit
    const initialVault = await initSpecVault({ workspaceDir: tempVaultWsDir })
    let baselineMainCommitId = ''
    try {
      const baseCommit = await initialVault.commitWorkspace({
        message: 'Initial agent-catalog baseline before S7 E2E',
        branch: 'main',
        source: 'sdk',
      })
      baselineMainCommitId = baseCommit.commit.commitId
    } finally {
      await initialVault.close()
    }

    const tempCatalog = await loadAgentCatalog({ catalogDir: tempVaultWsDir })
    const studioPermissions: Array<{ title?: string; kind?: string }> = []
    const studioBridge1 = createAcpV2DelegationBridge({
      catalog: tempCatalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [
          '--import',
          TSX_LOADER,
          ACP_CLI_PATH,
          '--catalog-dir',
          tempVaultWsDir,
          '--mock-mode',
          'permission-then-review',
        ],
        onPermissionRequest: async (req) => {
          studioPermissions.push({
            title: req.toolCall.title ?? undefined,
            kind: req.toolCall.kind ?? undefined,
          })
          return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
        },
      },
    })

    const storage1 = createStudioStorage({ storagePath: dbPath })
    await storage1.init()
    const dagRt1 = createProcedureDagRuntime({
      workspaceDirs: { 'agent-catalog': tempVaultWsDir },
      studioStorage: storage1,
      agentBridge: studioBridge1,
    })
    const srv1 = await startStudioHttpServer({
      port: 0,
      host: '127.0.0.1',
      storagePath: dbPath,
      studioStorage: storage1,
      vaultDir: tempVaultWsDir,
      runtime: createSpecOpsStudioRuntime({
        workspaceDirs: { 'agent-catalog': tempVaultWsDir },
        studioStorage: storage1,
      }),
      dagRuntime: dagRt1,
    })

    let e2eRunId = ''
    let draftCommitId = ''

    try {
      const healthRes = await fetch(`${srv1.baseUrl}/api/studio/health`)
      expect(healthRes.status).toBe(200)
      const health = (await healthRes.json()) as {
        status: string
        persistentStorage: boolean
      }
      expect(health.status).toBe('ok')
      expect(health.persistentStorage).toBe(true)

      const streamRes = await fetch(`${srv1.baseUrl}/api/studio/procedures/run/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspace: 'agent-catalog',
          blueprintId: 'architecture-review-delegation',
          commitToTarget: false,
        }),
      })
      expect(streamRes.status).toBe(200)
      const streamText = await streamRes.text()
      expect(streamText).toContain('dag-start')
      expect(streamText).toContain('architecture-review-delegation')

      const runIdMatch = streamText.match(/"runId"\s*:\s*"(dag-[^"]+)"/)
      expect(runIdMatch?.[1]).toBeTruthy()
      e2eRunId = runIdMatch![1]!

      expect(studioPermissions).toHaveLength(1)
      expect(studioPermissions[0]?.title).toBe('inspect_policy_gate')
      expect(studioPermissions[0]?.kind).toBe('other')

      const detail1Res = await fetch(`${srv1.baseUrl}/api/studio/runs/${e2eRunId}`)
      expect(detail1Res.status).toBe(200)
      const detail1 = (await detail1Res.json()) as {
        status: string
        vaultDraftCommitId?: string
        vaultDraftBranch?: string
        suspendPayload?: { passed: boolean; stageId: string }
      }
      expect(detail1.status).toBe('suspended')
      expect(detail1.suspendPayload?.stageId).toBe('delegate-architecture-review')
      expect(detail1.suspendPayload?.passed).toBe(true)
      expect(detail1.vaultDraftCommitId).toBeTruthy()
      expect(detail1.vaultDraftBranch).toBe(`draft/${e2eRunId}`)
      draftCommitId = detail1.vaultDraftCommitId!

      // Negative fail-closed probe (`--mock-mode invalid-review`): validationPassed: false stays blocked
      const invalidBridge = createAcpV2DelegationBridge({
        catalog: tempCatalog,
        defaultEndpoint: {
          command: process.execPath,
          args: [
            '--import',
            TSX_LOADER,
            ACP_CLI_PATH,
            '--catalog-dir',
            tempVaultWsDir,
            '--mock-mode',
            'invalid-review',
          ],
        },
      })
      try {
        const invalidDagRt = createProcedureDagRuntime({
          workspaceDirs: { 'agent-catalog': tempVaultWsDir },
          agentBridge: invalidBridge,
        })
        const failRun = await invalidDagRt.startProcedureDag({
          workspace: 'agent-catalog',
          blueprintId: 'architecture-review-delegation',
          commitToTarget: false,
          correlation: {
            runId: 'dag-s7-invalid-probe',
            workflowId: 'WF-ARCHITECTURE-REVIEW',
            processId: 'proc-s7-invalid-probe',
          },
        })
        expect(failRun.status).toBe('suspended')
        expect(failRun.suspendPayload?.passed).toBe(false)

        const failResumed = await invalidDagRt.resumeProcedureDag(failRun.runId, {
          approved: true,
          reviewerNote: 'Attempt force-approve on invalid review-result',
          commitToTarget: false,
        })
        expect(failResumed.finalResult?.passed).toBe(false)
        const invalidOut = failResumed.finalResult?.stageSummaries['delegate-architecture-review']
          ?.stageOutput as {
          completed: boolean
          validationPassed: boolean
          passed: boolean
          validationDiagnostics?: string[]
        }
        expect(invalidOut.completed).toBe(true)
        expect(invalidOut.validationPassed).toBe(false)
        expect(invalidOut.passed).toBe(false)
        expect(
          invalidOut.validationDiagnostics?.some((d) => d.includes('[schema-compliance]')),
        ).toBe(true)
        invalidDagRt.dispose()
      } finally {
        await invalidBridge.dispose()
      }
    } finally {
      await srv1.close()
      await studioBridge1.dispose()
    }

    // =========================================================================
    // Step 4: Process Restart Recovery (Studio HTTP Server #2 on same storage + vaultDir)
    // =========================================================================
    const studioBridge2 = createAcpV2DelegationBridge({
      catalog: tempCatalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [
          '--import',
          TSX_LOADER,
          ACP_CLI_PATH,
          '--catalog-dir',
          tempVaultWsDir,
          '--mock-mode',
          'permission-then-review',
        ],
      },
    })
    const storage2 = createStudioStorage({ storagePath: dbPath })
    await storage2.init()
    const dagRt2 = createProcedureDagRuntime({
      workspaceDirs: { 'agent-catalog': tempVaultWsDir },
      studioStorage: storage2,
      agentBridge: studioBridge2,
    })
    const srv2 = await startStudioHttpServer({
      port: 0,
      host: '127.0.0.1',
      storagePath: dbPath,
      studioStorage: storage2,
      vaultDir: tempVaultWsDir,
      runtime: createSpecOpsStudioRuntime({
        workspaceDirs: { 'agent-catalog': tempVaultWsDir },
        studioStorage: storage2,
      }),
      dagRuntime: dagRt2,
    })

    try {
      const detail2Res = await fetch(`${srv2.baseUrl}/api/studio/runs/${e2eRunId}`)
      expect(detail2Res.status).toBe(200)
      const detail2 = (await detail2Res.json()) as {
        status: string
        vaultDraftCommitId?: string
      }
      expect(detail2.status).toBe('suspended')
      expect(detail2.vaultDraftCommitId).toBe(draftCommitId)

      const resumeRes = await fetch(
        `${srv2.baseUrl}/api/studio/procedures/runs/${encodeURIComponent(e2eRunId)}/resume`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            approved: true,
            commitToTarget: true,
            reviewerNote: 'S7 E2E approved after Studio restart',
          }),
        },
      )
      expect(resumeRes.status).toBe(200)
      const resumed = (await resumeRes.json()) as {
        status: string
        finalResult?: {
          passed: boolean
          vaultCommitId?: string
          vaultBranch?: string
        }
      }
      expect(resumed.status).toBe('completed')
      expect(resumed.finalResult?.passed).toBe(true)
      expect(resumed.finalResult?.vaultCommitId).toBeTruthy()
      expect(resumed.finalResult?.vaultBranch).toBe('main')

      // Verify SpecVault 2-parent merge commit on `main` & 0 integrity issues
      const dotVaultDir = join(tempVaultWsDir, '.spec-vault')
      expect(existsSync(join(dotVaultDir, 'config.json'))).toBe(true)
      const vaultCheck = await openSpecVault({
        workspaceDir: tempVaultWsDir,
        vaultDir: dotVaultDir,
      })
      try {
        const mainCommit = await vaultCheck.store.getCommit(
          resumed.finalResult!.vaultCommitId! as `b3:${string}`,
        )
        expect(mainCommit).toBeTruthy()
        expect(mainCommit!.parents).toHaveLength(2)
        expect(mainCommit!.parents).toContain(baselineMainCommitId)
        expect(mainCommit!.parents).toContain(draftCommitId)

        const verify = await vaultCheck.verifyIntegrity()
        expect(verify.ok).toBe(true)
        expect(verify.issues).toEqual([])
      } finally {
        await vaultCheck.close()
      }
    } finally {
      await srv2.close()
      await studioBridge2.dispose()
    }

    // =========================================================================
    // Step 5: Zero-Pollution & Production Guardrail Invariants
    // =========================================================================
    expect(hashDirectoryMarkdown(join(AGENT_CATALOG_DIR, 'docs'))).toEqual(beforeRepoDocHashes)

    const guardedFiles = [
      'agent-catalog-loader.ts',
      'mastra-mcp-gateway.ts',
      'acp-client-bridge.ts',
      'studio-storage.ts',
      'studio-server.ts',
      'procedure-dag-compiler.ts',
      ...readdirSync(join(EVALS_SRC_DIR, 'acp-v2-adapter'))
        .filter((f) => f.endsWith('.ts'))
        .map((f) => `acp-v2-adapter/${f}`),
    ]
    for (const rel of guardedFiles) {
      const source = readFileSync(join(EVALS_SRC_DIR, rel), 'utf8')
      const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      expect(source, `${rel} must not import @langchain/*`).not.toMatch(/from\s+['"]@langchain\//)
      expect(source, `${rel} must not import spec-ops/src/model-routing`).not.toMatch(
        /spec-ops\/src\/model-routing/,
      )
      expect(codeOnly, `${rel} must not call execFileSync`).not.toMatch(/\bexecFileSync\b/)
      expect(codeOnly, `${rel} must not invoke startSSE`).not.toMatch(/\bstartSSE\s*\(/)
    }
  }, 120_000)

  it.skipIf(process.env.OA_RUN_LIVE_FULLSTACK !== '1')(
    '[Opt-in OA_RUN_LIVE_FULLSTACK=1] runs full-stack ACP v2 + Studio restart + SpecVault E2E using live OpenAI model from loadEvalEnvironment()',
    async () => {
      const env = loadEvalEnvironment({ requireOpenAi: false })
      expect(env.openaiApiKey.length).toBeGreaterThan(0)

      const tempVaultWsDir = cloneCatalogToTemp(AGENT_CATALOG_DIR, 's7-live-ws-')
      const dbDir = makeTempDir('s7-live-db-')
      const dbPath = join(dbDir, 'studio.db')

      const initialVault = await initSpecVault({ workspaceDir: tempVaultWsDir })
      let baselineMainCommitId = ''
      try {
        const baseCommit = await initialVault.commitWorkspace({
          message: 'Initial baseline for live S7 E2E',
          branch: 'main',
          source: 'sdk',
        })
        baselineMainCommitId = baseCommit.commit.commitId
      } finally {
        await initialVault.close()
      }

      const tempCatalog = await loadAgentCatalog({ catalogDir: tempVaultWsDir })
      const liveBridge = createAcpV2DelegationBridge({
        catalog: tempCatalog,
        maxTimeoutRetries: 1,
        retryBackoffMs: 500,
        defaultEndpoint: {
          command: process.execPath,
          args: [
            '--import',
            TSX_LOADER,
            ACP_CLI_PATH,
            '--catalog-dir',
            tempVaultWsDir,
            '--agent-id',
            'AGENT-ARCHITECTURE-REVIEWER',
          ],
        },
      })

      const storage1 = createStudioStorage({ storagePath: dbPath })
      await storage1.init()
      const dagRt1 = createProcedureDagRuntime({
        workspaceDirs: { 'agent-catalog': tempVaultWsDir },
        studioStorage: storage1,
        agentBridge: liveBridge,
      })
      const srv1 = await startStudioHttpServer({
        port: 0,
        host: '127.0.0.1',
        storagePath: dbPath,
        studioStorage: storage1,
        vaultDir: tempVaultWsDir,
        runtime: createSpecOpsStudioRuntime({
          workspaceDirs: { 'agent-catalog': tempVaultWsDir },
          studioStorage: storage1,
        }),
        dagRuntime: dagRt1,
      })

      let runId = ''
      let draftCommitId = ''
      try {
        const started = await srv1.dagRuntime.startProcedureDag({
          workspace: 'agent-catalog',
          blueprintId: 'architecture-review-delegation',
          commitToTarget: false,
        })
        expect(started.status).toBe('suspended')
        expect(started.vaultDraftCommitId).toBeTruthy()
        runId = started.runId
        draftCommitId = started.vaultDraftCommitId!
      } finally {
        await srv1.close()
        await liveBridge.dispose()
      }

      const storage2 = createStudioStorage({ storagePath: dbPath })
      await storage2.init()
      const srv2 = await startStudioHttpServer({
        port: 0,
        host: '127.0.0.1',
        storagePath: dbPath,
        studioStorage: storage2,
        vaultDir: tempVaultWsDir,
        runtime: createSpecOpsStudioRuntime({
          workspaceDirs: { 'agent-catalog': tempVaultWsDir },
          studioStorage: storage2,
        }),
      })
      try {
        const resumeRes = await fetch(
          `${srv2.baseUrl}/api/studio/procedures/runs/${encodeURIComponent(runId)}/resume`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              approved: true,
              commitToTarget: true,
              reviewerNote: 'Live S7 full-stack approval',
            }),
          },
        )
        expect(resumeRes.status).toBe(200)
        const resumed = (await resumeRes.json()) as {
          status: string
          finalResult?: {
            passed: boolean
            vaultCommitId?: string
            vaultBranch?: string
            stageSummaries: Record<string, { stageOutput?: unknown }>
          }
        }
        expect(resumed.status).toBe('completed')
        expect(resumed.finalResult?.passed).toBe(true)
        expect(resumed.finalResult?.vaultCommitId).toBeTruthy()
        expect(resumed.finalResult?.vaultBranch).toBe('main')

        const vaultCheck = await openSpecVault({
          workspaceDir: tempVaultWsDir,
          vaultDir: join(tempVaultWsDir, '.spec-vault'),
        })
        try {
          const mainCommit = await vaultCheck.store.getCommit(
            resumed.finalResult!.vaultCommitId! as `b3:${string}`,
          )
          expect(mainCommit?.parents).toContain(baselineMainCommitId)
          expect(mainCommit?.parents).toContain(draftCommitId)
          const verify = await vaultCheck.verifyIntegrity()
          expect(verify.ok).toBe(true)
          expect(verify.issues).toEqual([])
        } finally {
          await vaultCheck.close()
        }
      } finally {
        await srv2.close()
      }
    },
    180_000,
  )

  it.skipIf(process.env.OA_RUN_EXTERNAL_ACP !== '1')(
    '[Opt-in OA_RUN_EXTERNAL_ACP=1] probes external ACP-capable CLI binary over @mastra/acp bridge',
    async () => {
      const cmd = process.env.OA_EXTERNAL_ACP_CMD ?? 'gemini'
      const args = process.env.OA_EXTERNAL_ACP_ARGS
        ? process.env.OA_EXTERNAL_ACP_ARGS.split(' ').filter(Boolean)
        : cmd === 'opencode'
          ? ['acp']
          : ['--acp']

      const { stdout } = await execFileAsync('which', [cmd]).catch(() => ({ stdout: '' }))
      expect(stdout.trim().length).toBeGreaterThan(0)

      const catalog = await loadAgentCatalog()
      const bridge = createAcpV2DelegationBridge({
        catalog,
        defaultEndpoint: { command: cmd, args },
      })
      try {
        const res = await executeAgentDelegationTransport({
          bridge,
          request: {
            agentId: 'AGENT-ARCHITECTURE-REVIEWER',
            protocol: 'acp-v2',
            sessionMode: 'ephemeral',
            workspacePolicy: 'read-only',
            correlation: {
              runId: 's7-ext-acp-01',
              workflowId: 'WF-ARCHITECTURE-REVIEW',
              processId: 'proc-s7-ext-acp-01',
            },
            input: {
              requestId: 'req-s7-ext-acp-01',
              targetScope: 'oa-sdk/orchestration',
              artifacts: ['docs/agents/architecture-reviewer.md'],
            },
            validationGates: ['schema-compliance', 'evidence-required'],
            timeoutMs: 25_000,
          },
        })
        expect(typeof res.passed).toBe('boolean')
        expect(res.protocol).toBe('acp-v2')
      } finally {
        await bridge.dispose()
      }
    },
    60_000,
  )
})
