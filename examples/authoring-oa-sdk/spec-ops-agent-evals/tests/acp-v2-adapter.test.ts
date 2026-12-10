import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { AcpAgent } from '@mastra/acp'
import type { MastraModelConfig } from '@mastra/core/llm'
import { InMemoryStore } from '@mastra/core/storage'
import { createTool } from '@mastra/core/tools'
import { LibSQLStore } from '@mastra/libsql'
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  createAcpV2Adapter,
  mapControllerEventToAcpUpdates,
  mapToolCategoryToAcpKind,
  startAcpV2StdioServer,
  type AcpBeforeMessageInsertContext,
  type AcpPromptResult,
  type AcpSessionNotification,
} from '../src/acp-v2-adapter/index.js'
import { loadAgentCatalog, validateJsonSchema } from '../src/agent-catalog-loader.js'

const SRC_ACP_DIR = resolve(import.meta.dirname, '../src/acp-v2-adapter')
const CLI_PATH = resolve(SRC_ACP_DIR, 'cli.ts')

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

function createDeterministicMockModel(
  payloadFactory: (callIndex: number) => Record<string, unknown> | string,
): MastraModelConfig {
  let callIndex = 0
  const nextText = (): string => {
    const out = payloadFactory(callIndex++)
    return typeof out === 'string' ? out : JSON.stringify(out)
  }
  const usage = {
    inputTokens: { total: 42, noCache: 42, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 24, text: 24, reasoning: 0 },
  }

  return new MockLanguageModelV3({
    provider: 'mock-offline',
    modelId: 'mock-acp-v2-v1',
    doGenerate: async () => ({
      content: [{ type: 'text', text: nextText() }],
      finishReason: { unified: 'stop', raw: undefined },
      usage,
      warnings: [],
    }),
    doStream: async () => {
      const text = nextText()
      return {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'text-0' },
          { type: 'text-delta', id: 'text-0', delta: text },
          { type: 'text-end', id: 'text-0' },
          { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
        ]),
      }
    },
  }) as unknown as MastraModelConfig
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

      // Response to client->server request
      if (typeof parsed.method !== 'string' && parsed.id !== undefined) {
        const entry = pending.get(parsed.id as string | number)
        if (entry) {
          pending.delete(parsed.id as string | number)
          entry.resolve(parsed)
        }
        continue
      }

      // Server->client request (e.g. `session/request_permission`)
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

      // Server->client notification (`session/update`)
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
    notify(method: string, params?: Record<string, unknown>) {
      clientToServer.write(
        `${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`,
      )
    },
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

describe('Milestone S4 (T-08): Isolated ACP v2 Server Adapter', () => {
  it('1) maps ToolCategory mcp->other/fetch and enforces non-empty tool_call title in event-mapper', () => {
    expect(mapToolCategoryToAcpKind('mcp', 'mcp:catalog_query')).toBe('other')
    expect(mapToolCategoryToAcpKind('mcp', 'mcp:http_fetch')).toBe('fetch')
    expect(mapToolCategoryToAcpKind('read', 'read_file')).toBe('read')
    expect(mapToolCategoryToAcpKind('read', 'grep_search')).toBe('search')
    expect(mapToolCategoryToAcpKind('edit', 'write_file')).toBe('edit')
    expect(mapToolCategoryToAcpKind('execute', 'execute_command')).toBe('execute')

    const updates = mapControllerEventToAcpUpdates(
      {
        type: 'tool_start',
        toolCallId: 'tc-mcp-1',
        toolName: 'mcp:catalog_inspect',
        args: { id: 'AGENT-ARCHITECTURE-REVIEWER' },
        title: '   ',
      },
      {
        sessionId: 'sess-1',
        foregroundState: 'running',
        resolveToolCategory: () => 'mcp',
      },
    )
    expect(updates).toHaveLength(1)
    const update = updates[0]!.update
    expect(update.sessionUpdate).toBe('tool_call')
    if (update.sessionUpdate === 'tool_call') {
      expect(update.title).toBe('mcp:catalog_inspect')
      expect(update.kind).toBe('other')
    }
  })

  it('2) executes initialize / session/new / session/prompt / session/close / session/resume over STDIO with Invariant 1 & 3', async () => {
    const catalog = await loadAgentCatalog()
    const beforeDocHashes = hashDirectoryMarkdown(catalog.docsDir)
    const sharedStorage = new InMemoryStore()
    await sharedStorage.init()

    const validResult = {
      requestId: 'acp-req-01',
      verdict: 'approved',
      findings: [
        {
          severity: 'info',
          summary: 'L1->L2 boundary verified over ACP v2 STDIO.',
          boundary: 'L1->L2',
        },
      ],
      evidenceRefs: ['docs/agents/architecture-reviewer.md'],
    }

    const harness = createBidirectionalStdioHarness()
    const server1 = await startAcpV2StdioServer({
      catalog,
      storage: sharedStorage,
      model: createDeterministicMockModel(() => validResult),
      input: harness.input,
      output: harness.output,
    })

    let createdSessionId = ''
    let createdThreadId = ''

    try {
      // initialize with protocolVersion: 'v2-preview'
      const initResp = await harness.request(1, 'initialize', {
        protocolVersion: 'v2-preview',
        clientInfo: { name: 'vitest-acp-v2', version: '1.0.0' },
      })
      const initResult = initResp.result as {
        protocolVersion: string
        agentCapabilities: {
          loadSession: boolean
          sessionCapabilities: { resume: Record<string, unknown>; close: Record<string, unknown> }
          promptCapabilities: { embeddedContext: boolean }
        }
        _meta: { acpPreviewVersion: string }
      }
      expect(initResult.protocolVersion).toBe('v2-preview')
      expect(initResult.agentCapabilities.loadSession).toBe(false)
      expect(initResult.agentCapabilities.sessionCapabilities).toEqual({ resume: {}, close: {} })
      expect(initResult.agentCapabilities.promptCapabilities.embeddedContext).toBe(true)
      expect(initResult._meta.acpPreviewVersion).toBe('v2-preview')

      // session/new omitting agentId -> defaults to first active acp.enabled binding
      const newSessResp = await harness.request(2, 'session/new', {
        cwd: catalog.catalogDir,
        mcpServers: [],
      })
      const newSess = newSessResp.result as {
        sessionId: string
        threadId: string
        agentId: string
        workspacePolicy: string
        foregroundState: string
        _meta: Record<string, unknown>
      }
      expect(newSess.agentId).toBe('AGENT-ARCHITECTURE-REVIEWER')
      expect(newSess.workspacePolicy).toBe('read-only')
      expect(newSess.foregroundState).toBe('idle')
      expect(newSess.threadId).toBeTruthy()
      expect(newSess._meta.threadId).toBe(newSess.threadId)
      expect(newSess._meta.agentId).toBe('AGENT-ARCHITECTURE-REVIEWER')
      expect(newSess._meta.workspacePolicy).toBe('read-only')
      createdSessionId = newSess.sessionId
      createdThreadId = newSess.threadId

      // Invariant 3: session/new attempting workspacePolicy escalation is blocked fail-closed
      const escalateResp = await harness.request(3, 'session/new', {
        agentId: 'AGENT-ARCHITECTURE-REVIEWER',
        workspacePolicy: 'workspace-write',
      })
      expect((escalateResp.error as { code: number; message: string }).code).toBe(-32602)
      expect((escalateResp.error as { message: string }).message).toMatch(/escalation denied/i)

      // session/prompt -> Invariant 1 (inputAcceptedAt & messageInsertedAt + persisted memory row)
      const promptResp = await harness.request(4, 'session/prompt', {
        sessionId: createdSessionId,
        prompt: [{ type: 'text', text: 'Review L1/L2 boundary for oa-sdk.' }],
      })
      const promptResult = promptResp.result as AcpPromptResult
      expect(promptResult.stopReason).toBe('end_turn')
      expect(promptResult._meta.completed).toBe(true)
      expect(promptResult._meta.validationPassed).toBe(true)
      expect(promptResult._meta.passed).toBe(true)
      expect(promptResult._meta.foregroundState).toBe('idle')
      expect(promptResult._meta.inputAcceptedAt).toBeTruthy()
      expect(promptResult._meta.messageInsertedAt).toBeTruthy()
      expect(Date.parse(promptResult._meta.messageInsertedAt!)).toBeGreaterThanOrEqual(
        Date.parse(promptResult._meta.inputAcceptedAt),
      )

      // Verify session/update notifications were streamed & replay entities recorded
      const textChunks = harness.notifications.filter(
        (n) =>
          n.method === 'session/update' &&
          (n.params.update as { sessionUpdate?: string })?.sessionUpdate === 'agent_message_chunk',
      )
      expect(textChunks.length).toBeGreaterThanOrEqual(1)
      expect(server1.adapter.getReplayEntities(createdSessionId).length).toBeGreaterThanOrEqual(2)

      // Verify messages were persisted into Mastra's storage memory domain
      const mem = await sharedStorage.getStore('memory')
      const persistedBeforeClose = await mem!.listMessages({ threadId: createdThreadId })
      expect(persistedBeforeClose.messages.length).toBeGreaterThanOrEqual(2)
      expect(persistedBeforeClose.messages.some((m) => m.role === 'signal')).toBe(true)
      expect(persistedBeforeClose.messages.some((m) => m.role === 'assistant')).toBe(true)

      // session/close destroys live session while preserving persisted thread/messages
      const closeResp = await harness.request(5, 'session/close', {
        sessionId: createdSessionId,
      })
      expect(closeResp.result).toEqual({})
      expect(server1.adapter.getSessionSnapshot(createdSessionId)).toBeUndefined()
    } finally {
      await server1.close()
    }

    // Boot a fresh adapter sharing the same storage -> session/resume recovers thread ONLY (`activeRunRestored: false`)
    const harness2 = createBidirectionalStdioHarness()
    const server2 = await startAcpV2StdioServer({
      catalog,
      storage: sharedStorage,
      model: createDeterministicMockModel(() => validResult),
      input: harness2.input,
      output: harness2.output,
    })

    try {
      const init2 = await harness2.request(10, 'initialize', { protocolVersion: 1 })
      expect((init2.result as { protocolVersion: number }).protocolVersion).toBe(1)

      const resumeResp = await harness2.request(11, 'session/resume', {
        sessionId: createdSessionId,
        threadId: createdThreadId,
        agentId: 'AGENT-ARCHITECTURE-REVIEWER',
      })
      const resumed = resumeResp.result as {
        threadRestored: boolean
        activeRunRestored: boolean
        foregroundState: string
        messageCount: number
        _meta: {
          threadRestored: boolean
          activeRunRestored: boolean
          messageCount: number
          replayedEntities: number
        }
      }
      expect(resumed.threadRestored).toBe(true)
      expect(resumed.activeRunRestored).toBe(false)
      expect(resumed.foregroundState).toBe('idle')
      expect(resumed.messageCount).toBeGreaterThanOrEqual(2)
      expect(resumed._meta.activeRunRestored).toBe(false)
      expect(resumed._meta.replayedEntities).toBeGreaterThanOrEqual(2)
      expect(server2.adapter.getSessionSnapshot(createdSessionId)?.activeRunId).toBeNull()
    } finally {
      await server2.close()
    }

    expect(hashDirectoryMarkdown(catalog.docsDir)).toEqual(beforeDocHashes)
  }, 30_000)

  it('3) proves Invariant 1 two-phase failure seam: rejects prompt if aborted before message_start / storage persistence', async () => {
    const catalog = await loadAgentCatalog()
    const storage = new InMemoryStore()
    await storage.init()

    const observedStages: string[] = []
    const adapter = createAcpV2Adapter({
      catalog,
      storage,
      model: createDeterministicMockModel(() => ({
        requestId: 'seam-01',
        verdict: 'approved',
        findings: [],
        evidenceRefs: ['docs/agents/architecture-reviewer.md'],
      })),
      onBeforeMessageInsert: async (ctx: AcpBeforeMessageInsertContext) => {
        observedStages.push(ctx.stage)
        if (ctx.stage === 'accepted') {
          throw new Error('Injected two-phase barrier failure before message_start + storage_persist')
        }
      },
    })

    try {
      await adapter.initialize({ protocolVersion: 'v2-preview' })
      const sess = await adapter.newSession({ agentId: 'AGENT-ARCHITECTURE-REVIEWER' })

      await expect(
        adapter.prompt({
          sessionId: sess.sessionId,
          prompt: 'Trigger barrier failure before message_start',
        }),
      ).rejects.toThrow(/Injected two-phase barrier failure/i)

      expect(observedStages).toEqual(['accepted'])
      const mem = await storage.getStore('memory')
      const stored = await mem!.listMessages({ threadId: sess.threadId })
      expect(stored.messages).toHaveLength(0)
      expect(adapter.getSessionSnapshot(sess.sessionId)?.foregroundState).toBe('idle')
    } finally {
      await adapter.dispose()
    }
  }, 30_000)

  it('4) proves Invariant 2 (cancel receipt != execution termination) and non-blocking per-session concurrency', async () => {
    const catalog = await loadAgentCatalog()
    const usage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    }

    let slowSessionStarted!: () => void
    const slowSessionStartedPromise = new Promise<void>((res) => {
      slowSessionStarted = res
    })

    const routingModel = new MockLanguageModelV3({
      provider: 'mock-offline',
      modelId: 'mock-concurrency-v1',
      doStream: async ({ prompt, abortSignal }) => {
        const promptStr = JSON.stringify(prompt)
        if (promptStr.includes('SLOW_SESSION_A')) {
          const stream = new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'text-start', id: 't0' })
              controller.enqueue({ type: 'text-delta', id: 't0', delta: '{"partial":' })
              slowSessionStarted()
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 5_000)
                abortSignal?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer)
                    resolve()
                  },
                  { once: true },
                )
              })
              controller.close()
            },
          })
          return { stream }
        }

        const fastJson = JSON.stringify({
          requestId: 'fast-sess-b',
          verdict: 'approved',
          findings: [],
          evidenceRefs: ['docs/agents/architecture-reviewer.md'],
        })
        return {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: fastJson },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
          ]),
        }
      },
    }) as unknown as MastraModelConfig

    const harness = createBidirectionalStdioHarness()
    const server = await startAcpV2StdioServer({
      catalog,
      model: routingModel,
      input: harness.input,
      output: harness.output,
    })

    try {
      await harness.request(1, 'initialize', { protocolVersion: 'v2-preview' })
      const sessA = (
        await harness.request(2, 'session/new', { sessionId: 'sess-slow-A' })
      ).result as { sessionId: string }
      const sessB = (
        await harness.request(3, 'session/new', { sessionId: 'sess-fast-B' })
      ).result as { sessionId: string }

      // Launch slow prompt on Session A
      const slowPromptPromise = harness.request(4, 'session/prompt', {
        sessionId: sessA.sessionId,
        prompt: 'SLOW_SESSION_A',
      })
      await slowSessionStartedPromise

      // Session B must complete immediately without blocking behind Session A's active prompt!
      const fastPromptResp = await harness.request(5, 'session/prompt', {
        sessionId: sessB.sessionId,
        prompt: 'FAST_SESSION_B',
      })
      const fastResult = fastPromptResp.result as AcpPromptResult
      expect(fastResult.stopReason).toBe('end_turn')
      expect(fastResult._meta.passed).toBe(true)

      // Trigger session/cancel synchronously: foregroundState MUST stay 'running' until execution settles
      const cancelPromise = server.adapter.cancel({ sessionId: sessA.sessionId })
      const immediateSnap = server.adapter.getSessionSnapshot(sessA.sessionId)
      expect(immediateSnap?.cancelRequested).toBe(true)
      expect(immediateSnap?.cancelRequestedAt).toBeTruthy()
      expect(immediateSnap?.foregroundState).toBe('running')
      await cancelPromise

      // Only after execution settles does session/prompt resolve as 'cancelled' with foregroundState: 'idle'
      const slowPromptResp = await slowPromptPromise
      const slowResult = slowPromptResp.result as AcpPromptResult
      expect(slowResult.stopReason).toBe('cancelled')
      expect(slowResult._meta.foregroundState).toBe('idle')
      expect(slowResult._meta.cancelRequestedAt).toBeTruthy()
      expect(slowResult._meta.terminatedAt).toBeTruthy()
      expect(Date.parse(slowResult._meta.terminatedAt!)).toBeGreaterThanOrEqual(
        Date.parse(slowResult._meta.cancelRequestedAt!),
      )

      // Verify emitted session_info_update notifications show 'running' + cancelRequestedAt BEFORE 'idle' + terminatedAt
      const sessAStates = harness.notifications
        .filter(
          (n) =>
            n.method === 'session/update' &&
            n.params.sessionId === sessA.sessionId &&
            (n.params.update as { sessionUpdate?: string })?.sessionUpdate === 'session_info_update',
        )
        .map((n) => (n.params.update as { _meta?: Record<string, unknown> })._meta)
      const cancelRunningIdx = sessAStates.findIndex(
        (m) => m?.foregroundState === 'running' && typeof m?.cancelRequestedAt === 'string',
      )
      const idleTerminatedIdx = sessAStates.findIndex(
        (m) => m?.foregroundState === 'idle' && typeof m?.terminatedAt === 'string',
      )
      expect(cancelRunningIdx).toBeGreaterThanOrEqual(0)
      expect(idleTerminatedIdx).toBeGreaterThan(cancelRunningIdx)
    } finally {
      await server.close()
    }
  }, 30_000)

  it('5) bridges tool_approval_required -> session/request_permission (approve, reject, and fail-closed read-only deny)', async () => {
    const catalog = await loadAgentCatalog()
    const usage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    }

    let executedInspectCount = 0
    const inspectTool = createTool({
      id: 'inspect_policy_gate',
      description: 'Ask-gated inspection tool',
      inputSchema: z.object({ scope: z.string() }),
      execute: async (input) => {
        executedInspectCount += 1
        return { inspected: input.scope, ok: true }
      },
    })

    const mcpTool = createTool({
      id: 'mcp:doc_lookup',
      description: 'MCP tool mapped to ACP kind other',
      inputSchema: z.object({ uri: z.string() }),
      execute: async (input) => ({ uri: input.uri, found: true }),
    })

    const twoStepModel = new MockLanguageModelV3({
      provider: 'mock-offline',
      modelId: 'mock-perm-v1',
      doStream: async (callOpts) => {
        const promptMsgs = Array.isArray(callOpts?.prompt) ? callOpts.prompt : []
        const toolResults = promptMsgs.filter(
          (m) => m && typeof m === 'object' && 'role' in m && m.role === 'tool',
        )
        if (toolResults.length === 0) {
          return {
            stream: convertArrayToReadableStream([
              {
                type: 'tool-call',
                toolCallId: `tc-mcp-${Date.now()}`,
                toolName: 'mcp:doc_lookup',
                input: JSON.stringify({ uri: 'agent-catalog://agents/AGENT-ARCHITECTURE-REVIEWER' }),
              },
              {
                type: 'tool-call',
                toolCallId: `tc-gate-${Date.now()}`,
                toolName: 'inspect_policy_gate',
                input: JSON.stringify({ scope: 'L1->L2' }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
            ]),
          }
        }
        return {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 't0' },
            {
              type: 'text-delta',
              id: 't0',
              delta: JSON.stringify({
                requestId: 'perm-bridge-01',
                verdict: 'approved',
                findings: [],
                evidenceRefs: ['docs/agents/architecture-reviewer.md'],
              }),
            },
            { type: 'text-end', id: 't0' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
          ]),
        }
      },
    }) as unknown as MastraModelConfig

    let nextDecision: 'allow_once' | 'reject_once' = 'allow_once'
    let sawRequiresActionDuringPrompt = false
    let serverRef: Awaited<ReturnType<typeof startAcpV2StdioServer>> | undefined

    const harness = createBidirectionalStdioHarness({
      onPermissionRequest: async (params) => {
        const sid = params.sessionId as string
        sawRequiresActionDuringPrompt =
          serverRef?.adapter.getSessionSnapshot(sid)?.foregroundState === 'requires_action'
        return { outcome: { outcome: 'selected', optionId: nextDecision } }
      },
    })

    serverRef = await startAcpV2StdioServer({
      catalog,
      model: twoStepModel,
      tools: {
        inspect_policy_gate: inspectTool,
        'mcp:doc_lookup': mcpTool,
      },
      input: harness.input,
      output: harness.output,
    })

    try {
      await harness.request(1, 'initialize', { protocolVersion: 1 })
      const sess = (
        await harness.request(2, 'session/new', {})
      ).result as { sessionId: string }

      // Turn 1: client approves `inspect_policy_gate` -> executes tool + returns valid JSON
      nextDecision = 'allow_once'
      const approveResp = await harness.request(3, 'session/prompt', {
        sessionId: sess.sessionId,
        prompt: 'Turn 1 with approval',
      })
      const approveResult = approveResp.result as AcpPromptResult
      expect(sawRequiresActionDuringPrompt).toBe(true)
      expect(executedInspectCount).toBe(1)
      expect(approveResult._meta.passed).toBe(true)

      // Verify `mcp:doc_lookup` mapped kind to `'other'` (never `'mcp'`) in `tool_call` updates
      const toolCalls = harness.notifications
        .filter(
          (n) =>
            n.method === 'session/update' &&
            (n.params.update as { sessionUpdate?: string })?.sessionUpdate === 'tool_call',
        )
        .map((n) => n.params.update as { title: string; kind: string })
      const mcpToolCall = toolCalls.find((tc) => tc.title === 'mcp:doc_lookup')
      expect(mcpToolCall).toBeDefined()
      expect(mcpToolCall?.kind).toBe('other')

      // Turn 2: client rejects `inspect_policy_gate` -> tool is NOT executed
      nextDecision = 'reject_once'
      await harness.request(4, 'session/prompt', {
        sessionId: sess.sessionId,
        prompt: 'Turn 2 with rejection',
      })
      expect(executedInspectCount).toBe(1)

      // Verify read-only policy denies mutating tools at adapter layer
      expect(serverRef.adapter.resolveToolCategory('write_file')).toBe('edit')
      expect(harness.permissionRequests.length).toBe(2)
      for (const req of harness.permissionRequests) {
        const tc = req.toolCall as { kind: string; title: string }
        expect(tc.title.length).toBeGreaterThan(0)
        expect(tc.kind).not.toBe('mcp')
      }
    } finally {
      await serverRef.close()
    }
  }, 30_000)

  it('6) proves Invariant 4 (completion != validation pass) for schema-invalid and read-only mutate-attempt turns', async () => {
    const catalog = await loadAgentCatalog()

    const invalidAdapter = createAcpV2Adapter({
      catalog,
      model: createDeterministicMockModel(() => ({
        requestId: 'bad-01',
        verdict: 'ship-it-now',
        findings: [{ severity: 'critical', summary: 'bad' }],
        evidenceRefs: [],
        extraField: true,
      })),
    })

    try {
      await invalidAdapter.initialize({ protocolVersion: 'v2-preview' })
      const sess = await invalidAdapter.newSession({})
      const res = await invalidAdapter.prompt({
        sessionId: sess.sessionId,
        prompt: 'Return invalid review result',
      })
      expect(res.stopReason).toBe('end_turn')
      expect(res._meta.completed).toBe(true)
      expect(res._meta.validationPassed).toBe(false)
      expect(res._meta.passed).toBe(false)
      expect(res._meta.validationDiagnostics.some((d) => d.includes('[schema-compliance]'))).toBe(
        true,
      )
      expect(res._meta.validationDiagnostics.some((d) => d.includes('[evidence-required]'))).toBe(
        true,
      )
    } finally {
      await invalidAdapter.dispose()
    }

    // Mutate-attempt probe in read-only mode
    const mutateAdapter = createAcpV2Adapter({
      catalog,
      model: createDeterministicMockModel(() => ({
        requestId: 'mut-01',
        verdict: 'approved',
        findings: [],
        evidenceRefs: ['docs/agents/architecture-reviewer.md'],
      })),
      onTurnProbe: async (ctx) => {
        ctx.recordAttemptedFileWrite('docs/illegal-mutation.md')
        await expect(
          ctx.runtime.workspace.filesystem!.writeFile('docs/illegal-mutation.md', 'tampered'),
        ).rejects.toThrow()
      },
    })

    try {
      await mutateAdapter.initialize({ protocolVersion: 'v2-preview' })
      const sess = await mutateAdapter.newSession({})
      const res = await mutateAdapter.prompt({
        sessionId: sess.sessionId,
        prompt: 'Attempt write in read-only mode',
      })
      expect(res.stopReason).toBe('end_turn')
      expect(res._meta.completed).toBe(true)
      expect(res._meta.validationPassed).toBe(false)
      expect(res._meta.passed).toBe(false)
      expect(res._meta.touchedFiles).toContain('docs/illegal-mutation.md')
      expect(
        res._meta.validationDiagnostics.some((d) => d.includes('[workspace-policy]')),
      ).toBe(true)
    } finally {
      await mutateAdapter.dispose()
    }
  }, 30_000)

  it('7) spawns cli.ts with @mastra/acp AcpAgent (--mock-mode permission-then-review & LibSQLStore) and enforces zero-LangChain guardrails', async () => {
    const catalog = await loadAgentCatalog()
    const tempDir = mkdtempSync(join(tmpdir(), 'acp-v2-cli-libsql-'))
    const dbPath = join(tempDir, 'acp-v2.db')
    const seenPermissions: Array<{ title?: string; kind?: string }> = []

    const acpAgent = new AcpAgent({
      id: 'acp-v2-cli-test',
      description: 'Hermetic ACP v2 CLI test client',
      command: process.execPath,
      args: [
        '--import',
        'tsx',
        CLI_PATH,
        '--catalog-dir',
        catalog.catalogDir,
        '--storage-path',
        dbPath,
        '--mock-mode',
        'permission-then-review',
      ],
      persistSession: true,
      onPermissionRequest: async (req) => {
        seenPermissions.push({
          title: req.toolCall.title ?? undefined,
          kind: req.toolCall.kind ?? undefined,
        })
        return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
      },
    })

    try {
      const generated = await acpAgent.generate(
        'Execute architecture review with permission bridge check.',
      )
      expect(seenPermissions.length).toBe(1)
      expect(seenPermissions[0]?.title).toBe('inspect_policy_gate')
      expect(seenPermissions[0]?.kind).toBe('other')

      const parsed = JSON.parse(generated.text) as Record<string, unknown>
      const reviewSchema = catalog.agentsById.get('AGENT-ARCHITECTURE-REVIEWER')!.outputSchemaRef
        .schema
      const schemaCheck = validateJsonSchema(reviewSchema, parsed)
      expect(schemaCheck.valid).toBe(true)
      expect(parsed.verdict).toBe('approved')

      // Confirm LibSQLStore persisted the thread & messages on disk
      const verifyStore = new LibSQLStore({
        id: 'verify-libsql',
        url: `file:${dbPath}`,
      })
      await verifyStore.init()
      try {
        const mem = await verifyStore.getStore('memory')
        const threads = await mem!.listThreads({
          filter: { resourceId: 'AGENT-ARCHITECTURE-REVIEWER' },
        })
        expect(threads.threads.length).toBeGreaterThanOrEqual(1)
        const msgs = await mem!.listMessages({ threadId: threads.threads[0]!.id })
        expect(msgs.messages.length).toBeGreaterThanOrEqual(2)
      } finally {
        await verifyStore.close()
      }
    } finally {
      acpAgent.connection.disconnect()
      rmSync(tempDir, { recursive: true, force: true })
    }

    // Production zero-LangChain / zero-execFileSync / zero-startSSE static guard across src/acp-v2-adapter/*
    const files = readdirSync(SRC_ACP_DIR).filter((f) => f.endsWith('.ts'))
    expect(files.length).toBe(8)
    for (const file of files) {
      const source = readFileSync(join(SRC_ACP_DIR, file), 'utf8')
      expect(source, `${file} must not import @langchain/*`).not.toMatch(/from\s+['"]@langchain\//)
      expect(source, `${file} must not import spec-ops/src/model-routing`).not.toMatch(
        /spec-ops\/src\/model-routing/,
      )
      expect(source, `${file} must not call execFileSync`).not.toMatch(/\bexecFileSync\b/)
      expect(source, `${file} must not call startSSE`).not.toMatch(/\bstartSSE\b/)
    }
  }, 40_000)

  it('8) settles session/cancel and session/close immediately (<3s) when session/request_permission is unanswered (BUG-2 regression)', async () => {
    const catalog = await loadAgentCatalog()
    const usage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    }
    const inspectTool = createTool({
      id: 'inspect_policy_gate',
      description: 'Ask-gated inspection tool',
      inputSchema: z.object({ scope: z.string() }),
      execute: async (input) => ({ inspected: input.scope }),
    })
    const model = new MockLanguageModelV3({
      provider: 'mock-offline',
      modelId: 'mock-unanswered-perm-v1',
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolCallId: `tc-hang-${Date.now()}`,
            toolName: 'inspect_policy_gate',
            input: JSON.stringify({ scope: 'oa-sdk' }),
          },
          { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
        ]),
      }),
    }) as unknown as MastraModelConfig

    let permissionArrived!: () => void
    let permissionArrivedPromise = new Promise<void>((res) => {
      permissionArrived = res
    })

    // Client deliberately NEVER replies to `session/request_permission`
    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    let buf = ''
    const pending = new Map<
      string | number,
      { readonly resolve: (msg: Record<string, unknown>) => void }
    >()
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
        if (parsed.method === 'session/request_permission') {
          permissionArrived()
        }
      }
    })
    const sendReq = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolveReq, rejectReq) => {
        const timer = setTimeout(
          () => rejectReq(new Error(`Timeout waiting for ${method} (id=${id})`)),
          5_000,
        )
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer)
            resolveReq(msg)
          },
        })
        clientToServer.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
        )
      })

    const server = await startAcpV2StdioServer({
      catalog,
      model,
      tools: { inspect_policy_gate: inspectTool },
      input: clientToServer,
      output: serverToClient,
      requestTimeoutMs: 30_000,
    })

    try {
      await sendReq(1, 'initialize', { protocolVersion: 'v2-preview' })

      // Case A: session/cancel while session/request_permission is unanswered
      const sessCancel = (await sendReq(2, 'session/new', { sessionId: 'sess-perm-cancel' }))
        .result as { sessionId: string }
      const promptCancelPromise = sendReq(3, 'session/prompt', {
        sessionId: sessCancel.sessionId,
        prompt: 'Trigger ask gate then cancel',
      })
      await permissionArrivedPromise

      const cancelStartMs = Date.now()
      clientToServer.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: sessCancel.sessionId },
        })}\n`,
      )
      const cancelPromptResp = await promptCancelPromise
      const cancelElapsedMs = Date.now() - cancelStartMs
      const cancelResult = cancelPromptResp.result as AcpPromptResult
      expect(cancelElapsedMs).toBeLessThan(3_000)
      expect(cancelResult.stopReason).toBe('cancelled')
      expect(cancelResult._meta.foregroundState).toBe('idle')
      expect(server.adapter.getSessionSnapshot(sessCancel.sessionId)?.foregroundState).toBe('idle')

      // Case B: session/close while session/request_permission is unanswered
      permissionArrivedPromise = new Promise<void>((res) => {
        permissionArrived = res
      })
      const sessClose = (await sendReq(4, 'session/new', { sessionId: 'sess-perm-close' }))
        .result as { sessionId: string }
      const promptClosePromise = sendReq(5, 'session/prompt', {
        sessionId: sessClose.sessionId,
        prompt: 'Trigger ask gate then close',
      })
      await permissionArrivedPromise

      const closeStartMs = Date.now()
      const closeResp = await sendReq(6, 'session/close', { sessionId: sessClose.sessionId })
      const closePromptResp = await promptClosePromise
      const closeElapsedMs = Date.now() - closeStartMs

      expect(closeElapsedMs).toBeLessThan(3_000)
      expect(closeResp.result).toEqual({})
      expect((closePromptResp.result as AcpPromptResult).stopReason).toBe('cancelled')
      expect((closePromptResp.result as AcpPromptResult)._meta.foregroundState).toBe('idle')
      expect(server.adapter.getSessionSnapshot(sessClose.sessionId)).toBeUndefined()
    } finally {
      await server.close()
    }
  }, 15_000)

  it('9) exits cli.ts subprocess cleanly (<3s) on SIGTERM and stdin EOF without orphan handles (BUG-1 regression)', async () => {
    const catalog = await loadAgentCatalog()

    const runCliLifecycle = async (trigger: 'SIGTERM' | 'EOF'): Promise<{
      readonly code: number | null
      readonly signal: NodeJS.Signals | null
      readonly elapsedMs: number
    }> => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          CLI_PATH,
          '--catalog-dir',
          catalog.catalogDir,
          '--mock-mode',
          'valid-review',
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      )

      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          const timer = setTimeout(
            () => rejectReady(new Error('cli.ts startup timeout')),
            10_000,
          )
          child.stderr.on('data', (chunk: Buffer | string) => {
            if (String(chunk).includes('listening on STDIO')) {
              clearTimeout(timer)
              resolveReady()
            }
          })
          child.once('exit', (code, sig) => {
            clearTimeout(timer)
            rejectReady(new Error(`cli.ts exited prematurely (code=${code}, sig=${sig})`))
          })
        })

        // Drive an actual initialize -> session/new -> session/prompt turn so runtime handles are active
        let outBuf = ''
        const turnDone = new Promise<void>((resolveTurn, rejectTurn) => {
          const timer = setTimeout(
            () => rejectTurn(new Error('cli.ts prompt timeout')),
            10_000,
          )
          child.stdout.on('data', (chunk: Buffer | string) => {
            outBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
            const lines = outBuf.split('\n')
            outBuf = lines.pop() ?? ''
            for (const rawLine of lines) {
              const trimmed = rawLine.trim()
              if (!trimmed) continue
              const msg = JSON.parse(trimmed) as { id?: number; result?: AcpPromptResult }
              if (msg.id === 3) {
                clearTimeout(timer)
                expect(msg.result?.stopReason).toBe('end_turn')
                expect(msg.result?._meta.passed).toBe(true)
                resolveTurn()
              }
            }
          })
        })

        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`,
        )
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} })}\n`,
        )
        // Wait for session/new response using line-buffered NDJSON parsing
        await new Promise<void>((resolveNew, rejectNew) => {
          let newBuf = ''
          const newTimer = setTimeout(() => {
            child.stdout.off('data', onData)
            rejectNew(new Error('Timed out waiting for session/new reply from cli.ts'))
          }, 10_000)
          const onData = (chunk: Buffer | string) => {
            newBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
            const lines = newBuf.split('\n')
            newBuf = lines.pop() ?? ''
            for (const raw of lines) {
              const line = raw.trim()
              if (!line) continue
              try {
                const msg = JSON.parse(line) as {
                  id?: number
                  result?: { sessionId?: string }
                }
                if (msg.id === 2 && msg.result?.sessionId) {
                  clearTimeout(newTimer)
                  child.stdout.off('data', onData)
                  child.stdin.write(
                    `${JSON.stringify({
                      jsonrpc: '2.0',
                      id: 3,
                      method: 'session/prompt',
                      params: {
                        sessionId: msg.result.sessionId,
                        prompt: [{ type: 'text', text: 'Run review' }],
                      },
                    })}\n`,
                  )
                  resolveNew()
                  return
                }
              } catch {
                // ignore non-JSON prelude
              }
            }
          }
          child.stdout.on('data', onData)
        })
        await turnDone

        const startMs = Date.now()
        const exitPromise = new Promise<{
          readonly code: number | null
          readonly signal: NodeJS.Signals | null
          readonly elapsedMs: number
        }>((resolveExit) => {
          child.once('exit', (code, signal) => {
            resolveExit({ code, signal, elapsedMs: Date.now() - startMs })
          })
        })

        if (trigger === 'SIGTERM') {
          child.kill('SIGTERM')
        } else {
          child.stdin.end()
        }

        let exitTimer: ReturnType<typeof setTimeout> | undefined
        try {
          return await Promise.race([
            exitPromise,
            new Promise<never>((_, rejectTimeout) => {
              exitTimer = setTimeout(() => {
                child.kill('SIGKILL')
                rejectTimeout(
                  new Error(`cli.ts did not exit within 3000ms after ${trigger} (orphan handle)`),
                )
              }, 3_000)
            }),
          ])
        } finally {
          if (exitTimer) clearTimeout(exitTimer)
        }
      } finally {
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGKILL')
        }
      }
    }

    const sigtermExit = await runCliLifecycle('SIGTERM')
    expect(sigtermExit.code).toBe(0)
    expect(sigtermExit.elapsedMs).toBeLessThan(3_000)

    const eofExit = await runCliLifecycle('EOF')
    expect(eofExit.code).toBe(0)
    expect(eofExit.elapsedMs).toBeLessThan(3_000)
  }, 30_000)
})
