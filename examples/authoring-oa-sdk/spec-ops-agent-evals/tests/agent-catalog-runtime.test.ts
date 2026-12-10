import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { Mastra } from '@mastra/core'
import { Agent } from '@mastra/core/agent'
import { AgentController } from '@mastra/core/agent-controller'
import type { MastraModelConfig } from '@mastra/core/llm'
import { InMemoryStore } from '@mastra/core/storage'
import {
  LocalFilesystem,
  WORKSPACE_TOOLS,
  Workspace,
  WorkspaceReadOnlyError,
} from '@mastra/core/workspace'
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it } from 'vitest'
import {
  createCatalogAgentRuntime,
  createMastraLocalDelegationBridge,
  loadAgentCatalog,
  WorkspacePolicyViolationError,
} from '../src/agent-catalog-loader.js'
import {
  createAgentBindingRegistry,
  createMastraMcpGateway,
  MCP_PROTOCOL_VERSION,
  startMastraMcpHttpServer,
  startMastraMcpStdioServer,
} from '../src/mastra-mcp-gateway.js'
import { loadProcedureBlueprint } from '../src/procedure-blueprint.js'
import { createProcedureDagRuntime } from '../src/procedure-dag-compiler.js'
import { executeAgentDelegationTransport } from '../src/transport-executors.js'

const SRC_DIR = resolve(import.meta.dirname, '../src')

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
    modelId: 'mock-arch-reviewer-v1',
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
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: undefined },
            usage,
          },
        ]),
      }
    },
  }) as unknown as MastraModelConfig
}

async function sendHttpJsonRpc(
  endpointUrl: string,
  payload: Record<string, unknown>,
): Promise<{ readonly status: number; readonly headers: Headers; readonly body: unknown }> {
  const res = await fetch(endpointUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  const body = text.trim() ? (JSON.parse(text) as unknown) : null
  return { status: res.status, headers: res.headers, body }
}

function createStdioJsonRpcClient(
  clientToServer: PassThrough,
  serverToClient: PassThrough,
) {
  let buf = ''
  const pending = new Map<number | string, (msg: Record<string, unknown>) => void>()

  serverToClient.on('data', (chunk: Buffer | string) => {
    buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      const parsed = JSON.parse(line) as Record<string, unknown>
      const id = parsed.id as number | string | undefined
      if (id !== undefined && pending.has(id)) {
        const resolvePending = pending.get(id)!
        pending.delete(id)
        resolvePending(parsed)
      }
    }
  })

  return {
    notify(method: string, params?: Record<string, unknown>) {
      clientToServer.write(
        `${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`,
      )
    },
    request(id: number, method: string, params?: Record<string, unknown>) {
      return new Promise<Record<string, unknown>>((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectReq(new Error(`STDIO MCP request timeout for id=${id} method=${method}`))
        }, 10_000)
        pending.set(id, (msg) => {
          clearTimeout(timer)
          resolveReq(msg)
        })
        clientToServer.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
        )
      })
    },
  }
}

describe('Track C (T-06 & T-07): agent-catalog md-meta Mastra Runtime & MCP 2026-07-28 Gateway', () => {
  it('a) dynamically loads AGENT-*, SKILL-*, WF-*, EXP-* via async meta query and assembles Mastra Agent + Workspace/Skills + AgentController without hardcoding', async () => {
    const catalog = await loadAgentCatalog()
    const beforeDocHashes = hashDirectoryMarkdown(catalog.docsDir)

    // Verify zero-hardcoding dynamic discovery of all 4 md-meta recipe types + Axis A prose
    const agentProfile = catalog.agentsById.get('AGENT-ARCHITECTURE-REVIEWER')
    expect(agentProfile).toBeDefined()
    expect(agentProfile?.workspacePolicy).toBe('read-only')
    expect(agentProfile?.sessionMode).toBe('persistent')
    expect(agentProfile?.runtimeKind).toBe('mastra-local')
    expect(agentProfile?.instructionsProse).toContain('review-result.schema.json')
    expect(agentProfile?.policyNotes.length).toBeGreaterThanOrEqual(3)
    expect(agentProfile?.inputSchemaRef.schema.title).toBe('ArchitectureReviewRequest')
    expect(agentProfile?.outputSchemaRef.schema.title).toBe('ArchitectureReviewResult')

    expect(catalog.skills.map((s) => s.id).sort()).toEqual([
      'SKILL-CONTRACT-REVIEW',
      'SKILL-DEPENDENCY-ANALYSIS',
    ])
    for (const skill of catalog.skills) {
      expect(skill.methodProse.length).toBeGreaterThan(20)
      expect(skill.verificationProse.length).toBeGreaterThanOrEqual(2)
    }

    const wf = catalog.workflowsById.get('WF-ARCHITECTURE-REVIEW')
    expect(wf).toBeDefined()
    expect(wf?.featuredMcpTool).toBe('run_architecture_review')
    expect(wf?.approvalPolicy).toBe('hitl')
    expect(wf?.validationGates).toEqual(['schema-compliance', 'evidence-required'])
    expect(wf?.procedureSummary).toContain('AGENT-ARCHITECTURE-REVIEWER')
    expect(wf?.outputSchemaRef?.schema.title).toBe('ArchitectureReviewResult')

    const exp = catalog.exposuresById.get('EXP-ARCH-REVIEW-GATEWAY')
    expect(exp).toBeDefined()
    expect(exp?.mcpEnabled).toBe(true)
    expect(exp?.acpEnabled).toBe(true)
    expect(exp?.targetAgent).toBe('AGENT-ARCHITECTURE-REVIEWER')
    expect(exp?.targetWorkflows).toEqual(['WF-ARCHITECTURE-REVIEW'])
    expect(exp?.exposureNotes).toContain('run_architecture_review')

    const mockModel = createDeterministicMockModel(() => ({
      requestId: 'req-init-01',
      verdict: 'approved',
      findings: [],
      evidenceRefs: ['docs/agents/architecture-reviewer.md'],
    }))

    const runtime = await createCatalogAgentRuntime({
      catalog,
      agentId: agentProfile!.id,
      model: mockModel,
    })

    try {
      expect(runtime.agent).toBeInstanceOf(Agent)
      expect(runtime.workspace).toBeInstanceOf(Workspace)
      expect(runtime.workspace.filesystem).toBeInstanceOf(LocalFilesystem)
      expect(runtime.workspace.filesystem.readOnly).toBe(true)
      expect(runtime.workspace.filesystem.contained).toBe(true)
      expect(runtime.controller).toBeInstanceOf(AgentController)

      // Axis A prose + SKILL-* procedures are dynamically compiled into Mastra Agent instructions
      expect(runtime.compiledInstructions).toContain(agentProfile!.instructionsProse)
      expect(runtime.compiledInstructions).toContain('SKILL-CONTRACT-REVIEW')
      expect(runtime.compiledInstructions).toContain('SKILL-DEPENDENCY-ANALYSIS')

      // Mastra WorkspaceSkills natively discovers md-meta SKILL-* records via MdMetaCatalogSkillSource
      const discoveredSkills = await runtime.workspace.skills?.list()
      expect(discoveredSkills?.map((s) => s.name).sort()).toEqual([
        'skill-contract-review',
        'skill-dependency-analysis',
      ])
      const contractSkill = await runtime.workspace.skills?.get('skill-contract-review')
      expect(contractSkill?.instructions).toContain('TypeSpec')

      // Live AgentController Session carries enforced PermissionRules without touching md-meta files
      const session = await runtime.createBoundSession({ sessionId: 'live-sess-01' })
      const rules = session.permissions.getRules()
      expect(rules.categories.read).toBe('allow')
      expect(rules.categories.edit).toBe('deny')
      expect(rules.categories.execute).toBe('deny')
      expect(rules.tools[WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]).toBe('deny')

      // md-meta files must remain 100% untouched (no live session state persisted into Markdown)
      const afterDocHashes = hashDirectoryMarkdown(catalog.docsDir)
      expect(afterDocHashes).toEqual(beforeDocHashes)
    } finally {
      await runtime.dispose()
    }
  }, 30_000)

  it('b) blocks read-only workspacePolicy violations at filesystem, permission-policy, privilege-escalation, and post-run mutation boundaries', async () => {
    const catalog = await loadAgentCatalog()
    const runtime = await createCatalogAgentRuntime({
      catalog,
      agentId: 'AGENT-ARCHITECTURE-REVIEWER',
      model: createDeterministicMockModel(() => ({
        requestId: 'req-ro-01',
        verdict: 'approved',
        findings: [],
        evidenceRefs: ['docs/agents/architecture-reviewer.md'],
      })),
    })

    const bridge = createMastraLocalDelegationBridge({
      catalog,
      runtimes: new Map([[runtime.profile.id, runtime]]),
      executor: async () => ({
        completed: true,
        foregroundState: 'idle',
        touchedFiles: ['docs/agents/architecture-reviewer.md'],
        output: {
          requestId: 'req-ro-mut',
          verdict: 'approved',
          findings: [],
          evidenceRefs: ['docs/agents/architecture-reviewer.md'],
        },
      }),
    })

    try {
      // 1. Direct LocalFilesystem write / delete / mkdir must throw WorkspaceReadOnlyError
      await expect(
        runtime.workspace.filesystem.writeFile('docs/illegal-mutation.md', 'tampered'),
      ).rejects.toThrow(WorkspaceReadOnlyError)
      await expect(
        runtime.workspace.filesystem.mkdir('illegal-dir'),
      ).rejects.toThrow(WorkspaceReadOnlyError)
      await expect(
        runtime.workspace.filesystem.deleteFile('README.md'),
      ).rejects.toThrow(WorkspaceReadOnlyError)

      // 2. WorkspaceToolsConfig + PermissionPolicy deny mutating tools while allowing reads
      const toolsCfg = runtime.workspace.getToolsConfig()
      expect(toolsCfg?.[WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]?.enabled).toBe(false)
      expect(toolsCfg?.[WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]?.enabled).toBe(false)
      expect(toolsCfg?.[WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]?.enabled).toBe(false)
      expect(runtime.evaluateToolPermission(WORKSPACE_TOOLS.FILESYSTEM.READ_FILE)).toBe('allow')
      expect(runtime.evaluateToolPermission(WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE)).toBe('deny')
      expect(() =>
        runtime.assertToolAllowed(WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE),
      ).toThrow(WorkspacePolicyViolationError)

      // 3. Delegation request attempting to escalate read-only -> workspace-write is blocked fail-closed
      const escalationRes = await executeAgentDelegationTransport({
        bridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'mastra-local',
          sessionMode: 'persistent',
          workspacePolicy: 'workspace-write',
          correlation: {
            runId: 'run-escalate-01',
            workflowId: 'WF-ARCHITECTURE-REVIEW',
            processId: 'proc-escalate-01',
          },
          input: {
            requestId: 'req-escalate-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(escalationRes.completed).toBe(false)
      expect(escalationRes.validationPassed).toBe(false)
      expect(escalationRes.passed).toBe(false)
      expect(escalationRes.failureReason).toMatch(/escalation denied/i)

      // 4. Read-only agent reporting touchedFiles is blocked fail-closed even if output schema is valid
      const mutationRes = await executeAgentDelegationTransport({
        bridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'mastra-local',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-ro-mut',
            workflowId: 'WF-ARCHITECTURE-REVIEW',
            processId: 'proc-ro-mut',
          },
          input: {
            requestId: 'req-ro-mut',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(mutationRes.completed).toBe(true)
      expect(mutationRes.validationPassed).toBe(false)
      expect(mutationRes.passed).toBe(false)
      expect(mutationRes.validationDiagnostics?.some((d) => d.includes('[workspace-policy]'))).toBe(
        true,
      )
    } finally {
      await bridge.dispose()
      await runtime.dispose()
    }
  }, 30_000)

  it('c) runs ProcedureDagRuntime(architecture-review.procedure.json) with mastra-local bridge: passes valid review-result.schema.json and fails closed on schema mismatch or unsettled foregroundState', async () => {
    const catalog = await loadAgentCatalog()
    const wf = catalog.workflowsById.get('WF-ARCHITECTURE-REVIEW')!
    const rawBlueprint = loadProcedureBlueprint(wf.resolvedBlueprintPath)

    // Bind blueprint stage protocol to `mastra-local` while keeping all other blueprint fields untouched
    const mastraLocalBlueprint = {
      ...rawBlueprint,
      stages: rawBlueprint.stages.map((stage) =>
        stage.agentDelegateSpec
          ? {
              ...stage,
              agentDelegateSpec: {
                ...stage.agentDelegateSpec,
                protocol: 'mastra-local' as const,
              },
            }
          : stage,
      ),
    }

    // 1. Passing case through real Mastra AgentController Session + MockLanguageModelV3
    const validBridge = createMastraLocalDelegationBridge({
      catalog,
      model: createDeterministicMockModel(() => ({
        requestId: 'dag-arch-pass-01',
        verdict: 'approved',
        findings: [
          {
            severity: 'info',
            summary: 'L1 authoring-kit has zero reverse dependency on L2 Mastra runtime.',
            boundary: 'L1->L2',
          },
        ],
        evidenceRefs: ['docs/agents/architecture-reviewer.md', 'tsp/agent-catalog.tsp'],
      })),
    })

    // 2. Schema-mismatch case (completed: true, validationPassed: false -> fail-closed!)
    const invalidSchemaBridge = createMastraLocalDelegationBridge({
      catalog,
      model: createDeterministicMockModel(() => ({
        requestId: 'dag-arch-fail-01',
        verdict: 'ship-it-now', // invalid enum
        findings: [{ severity: 'critical', summary: 'bad severity' }], // missing boundary + bad enum
        evidenceRefs: [], // violates evidence-required gate
        unexpectedExtra: true, // violates additionalProperties: false
      })),
    })

    // 3. Unsettled ACP foregroundState case (completed && validationPassed but requires_action -> passed: false!)
    const unsettledBridge = createMastraLocalDelegationBridge({
      catalog,
      executor: async () => ({
        completed: true,
        foregroundState: 'requires_action',
        output: {
          requestId: 'req-unsettled-01',
          verdict: 'approved',
          findings: [],
          evidenceRefs: ['docs/agents/architecture-reviewer.md'],
        },
      }),
    })

    const dagRuntime = createProcedureDagRuntime()

    try {
      const passRun = await dagRuntime.startProcedureDag({
        workspace: 'agent-catalog',
        blueprint: mastraLocalBlueprint,
        commitToTarget: false,
        correlation: {
          runId: 'dag-arch-pass-01',
          workflowId: wf.id,
          processId: 'proc-arch-pass-01',
        },
        agentBridge: validBridge,
      })
      expect(passRun.status).toBe('suspended')
      expect(passRun.suspendPayload?.stageId).toBe('delegate-architecture-review')
      expect(passRun.suspendPayload?.passed).toBe(true)

      const passResumed = await dagRuntime.resumeProcedureDag(passRun.runId, {
        approved: true,
        reviewerNote: 'Schema + evidence gates passed via mastra-local',
        commitToTarget: false,
      })
      expect(passResumed.status).toBe('completed')
      expect(passResumed.finalResult?.passed).toBe(true)
      const passStage = passResumed.finalResult?.stageSummaries['delegate-architecture-review']
      expect(passStage?.finalModel).toBe('mastra-local:AGENT-ARCHITECTURE-REVIEWER')
      expect(passStage?.passed).toBe(true)

      // Fail-closed on schema mismatch even if reviewer approves HITL
      const failRun = await dagRuntime.startProcedureDag({
        workspace: 'agent-catalog',
        blueprint: mastraLocalBlueprint,
        commitToTarget: false,
        correlation: {
          runId: 'dag-arch-fail-01',
          workflowId: wf.id,
          processId: 'proc-arch-fail-01',
        },
        agentBridge: invalidSchemaBridge,
      })
      expect(failRun.status).toBe('suspended')
      expect(failRun.suspendPayload?.passed).toBe(false)

      const failResumed = await dagRuntime.resumeProcedureDag(failRun.runId, {
        approved: true,
        reviewerNote: 'Attempting to approve invalid output must stay fail-closed',
        commitToTarget: false,
      })
      expect(failResumed.finalResult?.passed).toBe(false)
      const failStageOut = failResumed.finalResult?.stageSummaries['delegate-architecture-review']
        ?.stageOutput as {
        completed: boolean
        validationPassed: boolean
        passed: boolean
        validationDiagnostics?: string[]
      }
      expect(failStageOut.completed).toBe(true)
      expect(failStageOut.validationPassed).toBe(false)
      expect(failStageOut.passed).toBe(false)
      expect(
        failStageOut.validationDiagnostics?.some((d) => d.includes('[schema-compliance]')),
      ).toBe(true)
      expect(
        failStageOut.validationDiagnostics?.some((d) => d.includes('[evidence-required]')),
      ).toBe(true)

      // Unsettled foregroundState ('requires_action') must fail closed
      const unsettledRes = await executeAgentDelegationTransport({
        bridge: unsettledBridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'mastra-local',
          sessionMode: 'persistent',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'req-unsettled-01',
            workflowId: wf.id,
            processId: 'proc-unsettled-01',
          },
          input: {
            requestId: 'req-unsettled-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(unsettledRes.completed).toBe(true)
      expect(unsettledRes.validationPassed).toBe(true)
      expect(unsettledRes.foregroundState).toBe('requires_action')
      expect(unsettledRes.passed).toBe(false)
    } finally {
      await validBridge.dispose()
      await invalidSchemaBridge.dispose()
      await unsettledBridge.dispose()
    }
  }, 30_000)

  it('d-1) exposes MCP 2026-07-28 Streamable HTTP (port: 0) for list_agents / get_agent / call_agent / run_architecture_review and rejects invalid schemas & deprecated SSE', async () => {
    const catalog = await loadAgentCatalog()
    const gateway = createMastraMcpGateway({
      catalog,
      model: createDeterministicMockModel(() => ({
        requestId: 'mcp-http-req-01',
        verdict: 'approved',
        findings: [
          {
            severity: 'info',
            summary: 'Streamable HTTP MCP architecture review verified.',
            boundary: 'MCP->Mastra',
          },
        ],
        evidenceRefs: ['docs/exposures/acp-mcp-gateway.md'],
      })),
    })

    // Confirm full MCPServerBase v2 compatibility with Mastra instance & deprecated SSE rejection
    const mastra = new Mastra({
      storage: new InMemoryStore(),
      mcpServers: { agentCatalog: gateway },
    })
    expect(mastra.getMCPServerById(gateway.id)).toBe(gateway)
    expect(gateway.mcpVersion).toBe(2)
    await expect(
      gateway.startSSE({
        url: new URL('http://127.0.0.1/sse'),
        ssePath: '/sse',
        messagePath: '/message',
        req: {} as never,
        res: {} as never,
      }),
    ).rejects.toThrow(/2026-07-28|startHTTP/i)

    const httpSrv = await startMastraMcpHttpServer({
      gateway,
      host: '127.0.0.1',
      port: 0,
      httpPath: '/mcp',
    })

    try {
      expect(httpSrv.port).toBeGreaterThan(0)

      // GET /mcp must return 405 (no standalone SSE in MCP 2026-07-28)
      const getRes = await fetch(httpSrv.endpointUrl)
      expect(getRes.status).toBe(405)

      // 1. initialize handshake
      const initRes = await sendHttpJsonRpc(httpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'vitest-http-client', version: '1.0.0' },
        },
      })
      expect(initRes.status).toBe(200)
      expect(initRes.headers.get('mcp-protocol-version')).toBe(MCP_PROTOCOL_VERSION)
      const initBody = initRes.body as { result: { protocolVersion: string } }
      expect(initBody.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION)

      // 2. notifications/initialized -> 202 Accepted
      const notifRes = await sendHttpJsonRpc(httpSrv.endpointUrl, {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      })
      expect(notifRes.status).toBe(202)

      // 3. tools/list dynamically lists discovery + call_agent + featured workflow tool
      const listToolsRes = await sendHttpJsonRpc(httpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      })
      const toolList = (
        listToolsRes.body as {
          result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }
        }
      ).result.tools
      expect(toolList.map((t) => t.name)).toEqual(
        expect.arrayContaining([
          'list_agents',
          'get_agent',
          'call_agent',
          'run_architecture_review',
        ]),
      )

      // 4. list_agents
      const listAgentsRes = await sendHttpJsonRpc(httpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_agents', arguments: {} },
      })
      const listAgentsPayload = (
        listAgentsRes.body as {
          result: {
            isError: boolean
            structuredContent: {
              protocolVersion: string
              agents: Array<{ agentId: string; exposureId: string; acp: { enabled: boolean } }>
            }
          }
        }
      ).result
      expect(listAgentsPayload.isError).toBe(false)
      expect(listAgentsPayload.structuredContent.protocolVersion).toBe(MCP_PROTOCOL_VERSION)
      expect(listAgentsPayload.structuredContent.agents[0]?.agentId).toBe(
        'AGENT-ARCHITECTURE-REVIEWER',
      )
      expect(listAgentsPayload.structuredContent.agents[0]?.acp.enabled).toBe(true)

      // 5. get_agent
      const getAgentRes = await sendHttpJsonRpc(httpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 4,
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
              agent: { agentId: string; workspacePolicy: string; instructionsProse: string }
              skills: Array<{ id: string }>
              sessionWorkflowBinding: { exposureId: string; acp: { protocolVersion: string } }
            }
          }
        }
      ).result
      expect(getAgentPayload.isError).toBe(false)
      expect(getAgentPayload.structuredContent.agent.workspacePolicy).toBe('read-only')
      expect(getAgentPayload.structuredContent.skills.map((s) => s.id).sort()).toEqual([
        'SKILL-CONTRACT-REVIEW',
        'SKILL-DEPENDENCY-ANALYSIS',
      ])
      expect(getAgentPayload.structuredContent.sessionWorkflowBinding.acp.protocolVersion).toBe(
        'v2-preview',
      )

      // 6. run_architecture_review (valid review-request.schema.json input)
      const runWfRes = await sendHttpJsonRpc(httpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'run_architecture_review',
          arguments: {
            requestId: 'mcp-http-req-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
            focusAreas: ['L1-L2-boundary'],
          },
        },
      })
      const runWfPayload = (
        runWfRes.body as {
          result: {
            isError: boolean
            structuredContent: {
              passed: boolean
              validationPassed: boolean
              workflowId: string
              result: { verdict: string; evidenceRefs: string[] }
            }
          }
        }
      ).result
      expect(runWfPayload.isError).toBe(false)
      expect(runWfPayload.structuredContent.passed).toBe(true)
      expect(runWfPayload.structuredContent.validationPassed).toBe(true)
      expect(runWfPayload.structuredContent.workflowId).toBe('WF-ARCHITECTURE-REVIEW')
      expect(runWfPayload.structuredContent.result.verdict).toBe('approved')

      // 7. call_agent (valid input)
      const callAgentRes = await sendHttpJsonRpc(httpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'call_agent',
          arguments: {
            agentId: 'AGENT-ARCHITECTURE-REVIEWER',
            input: {
              requestId: 'mcp-http-req-01',
              targetScope: 'oa-sdk/orchestration',
              artifacts: ['docs/agents/architecture-reviewer.md'],
            },
          },
        },
      })
      const callAgentPayload = (
        callAgentRes.body as {
          result: { isError: boolean; structuredContent: { passed: boolean } }
        }
      ).result
      expect(callAgentPayload.isError).toBe(false)
      expect(callAgentPayload.structuredContent.passed).toBe(true)

      // 8. Invalid input schema rejection on run_architecture_review (missing artifacts + extra prop)
      const badInputRes = await sendHttpJsonRpc(httpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'run_architecture_review',
          arguments: {
            requestId: 'mcp-bad-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: [], // violates minItems: 1
            rogueField: 'forbidden', // violates additionalProperties: false
          },
        },
      })
      const badInputBody = badInputRes.body as {
        error?: { code: number; data?: { code: string; diagnostics: string[] } }
      }
      expect(badInputBody.error).toBeDefined()
      expect(badInputBody.error?.code).toBe(-32602)
      expect(badInputBody.error?.data?.code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(badInputBody.error?.data?.diagnostics.length).toBeGreaterThanOrEqual(2)

      // 9. resources/list & resources/read
      const resourcesRes = await sendHttpJsonRpc(httpSrv.endpointUrl, {
        jsonrpc: '2.0',
        id: 8,
        method: 'resources/list',
      })
      const uris = (
        resourcesRes.body as { result: { resources: Array<{ uri: string }> } }
      ).result.resources.map((r) => r.uri)
      expect(uris).toContain('agent-catalog://agents/AGENT-ARCHITECTURE-REVIEWER')
    } finally {
      await httpSrv.close()
    }
  }, 30_000)

  it('d-2) exposes MCP 2026-07-28 over STDIO transport and preserves explicit agentId <-> Session/Workflow binding contract for T-08', async () => {
    const catalog = await loadAgentCatalog()

    // Verify reusable T-08 ACP v2 binding registry contract
    const registry = createAgentBindingRegistry(catalog)
    const sessionTarget = registry.resolveSessionTarget({
      agentId: 'AGENT-ARCHITECTURE-REVIEWER',
      workflowId: 'WF-ARCHITECTURE-REVIEW',
      sessionId: 'acp-v2-preview-session-01',
      threadId: 'thread-arch-01',
    })
    expect(sessionTarget.agentId).toBe('AGENT-ARCHITECTURE-REVIEWER')
    expect(sessionTarget.resourceId).toBe('AGENT-ARCHITECTURE-REVIEWER')
    expect(sessionTarget.workspacePolicy).toBe('read-only')
    expect(sessionTarget.permissionBridgeMode).toBe('permission-bridge')
    expect(sessionTarget.binding.acp.enabled).toBe(true)
    expect(sessionTarget.binding.acp.capabilities).toEqual([
      'session.resume',
      'signals.steer',
      'permission.bridge',
    ])
    expect(sessionTarget.workflow?.featuredMcpTool).toBe('run_architecture_review')

    const gateway = createMastraMcpGateway({
      catalog,
      registry,
      model: createDeterministicMockModel(() => ({
        requestId: 'mcp-stdio-req-01',
        verdict: 'changes-requested',
        findings: [
          {
            severity: 'warning',
            summary: 'Ensure external ACP adapter enforces message insertion before prompt ack.',
            boundary: 'ACP-v2->Mastra',
          },
        ],
        evidenceRefs: ['docs/workflows/architecture-workflows.md'],
      })),
    })

    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const stdioTransport = await startMastraMcpStdioServer({
      gateway,
      input: clientToServer,
      output: serverToClient,
    })

    try {
      const client = createStdioJsonRpcClient(clientToServer, serverToClient)

      const initReply = await client.request(1, 'initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'vitest-stdio-client', version: '1.0.0' },
      })
      expect((initReply.result as { protocolVersion: string }).protocolVersion).toBe(
        MCP_PROTOCOL_VERSION,
      )

      client.notify('notifications/initialized')

      const listReply = await client.request(2, 'tools/call', {
        name: 'list_agents',
        arguments: {},
      })
      const listed = (
        listReply.result as {
          structuredContent: { agents: Array<{ agentId: string }> }
        }
      ).structuredContent
      expect(listed.agents.map((a) => a.agentId)).toContain('AGENT-ARCHITECTURE-REVIEWER')

      const getReply = await client.request(3, 'tools/call', {
        name: 'get_agent',
        arguments: { agentId: 'AGENT-ARCHITECTURE-REVIEWER' },
      })
      const agentInfo = (
        getReply.result as {
          structuredContent: { agent: { agentId: string; role: string } }
        }
      ).structuredContent
      expect(agentInfo.agent.role).toBe('architecture-reviewer')

      const runReply = await client.request(4, 'tools/call', {
        name: 'run_architecture_review',
        arguments: {
          requestId: 'mcp-stdio-req-01',
          targetScope: 'oa-sdk/acp-v2-adapter',
          artifacts: ['docs/workflows/architecture-workflows.md'],
        },
      })
      const runPayload = (
        runReply.result as {
          isError: boolean
          structuredContent: { passed: boolean; result: { verdict: string } }
        }
      ).structuredContent
      expect((runReply.result as { isError: boolean }).isError).toBe(false)
      expect(runPayload.passed).toBe(true)
      expect(runPayload.result.verdict).toBe('changes-requested')

      // Invalid STDIO input must fail with JSON-RPC -32602 SCHEMA_VALIDATION_FAILED
      const invalidReply = await client.request(5, 'tools/call', {
        name: 'run_architecture_review',
        arguments: {
          requestId: '', // violates minLength: 1
          targetScope: 'oa-sdk',
          // missing required `artifacts`
        },
      })
      const errObj = invalidReply.error as {
        code: number
        data?: { code: string; diagnostics: string[] }
      }
      expect(errObj.code).toBe(-32602)
      expect(errObj.data?.code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(errObj.data?.diagnostics.length).toBeGreaterThanOrEqual(2)
    } finally {
      await stdioTransport.close()
      clientToServer.end()
      serverToClient.end()
    }
  }, 30_000)

  it('spawns mastra-mcp-cli.ts in both STDIO and Streamable HTTP modes with clean shutdown (<3s)', async () => {
    const cliPath = resolve(SRC_DIR, 'mastra-mcp-cli.ts')

    // 1. STDIO subprocess lifecycle: initialize -> tools/call list_agents -> stdin EOF clean exit
    const stdioChild = spawn(
      process.execPath,
      ['--import', 'tsx', cliPath, '--transport', 'stdio', '--mock-mode', 'valid-review'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error('mastra-mcp-cli STDIO ready timeout')), 15_000)
        stdioChild.stderr.on('data', (chunk: Buffer | string) => {
          if (String(chunk).includes('listening on STDIO')) {
            clearTimeout(timer)
            resolveReady()
          }
        })
        stdioChild.once('exit', (code, sig) => {
          clearTimeout(timer)
          rejectReady(new Error(`mastra-mcp-cli STDIO exited prematurely (${code}, ${sig})`))
        })
      })

      let outBuf = ''
      const replies = new Map<number, Record<string, unknown>>()
      const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
      stdioChild.stdout.on('data', (chunk: Buffer | string) => {
        outBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        const lines = outBuf.split('\n')
        outBuf = lines.pop() ?? ''
        for (const rawLine of lines) {
          const trimmed = rawLine.trim()
          if (!trimmed) continue
          const parsed = JSON.parse(trimmed) as Record<string, unknown>
          const id = parsed.id as number | undefined
          if (typeof id === 'number') {
            replies.set(id, parsed)
            const waiter = waiters.get(id)
            if (waiter) {
              waiters.delete(id)
              waiter(parsed)
            }
          }
        }
      })

      const callStdio = (id: number, method: string, params?: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolveReq, rejectReq) => {
          const existing = replies.get(id)
          if (existing) {
            resolveReq(existing)
            return
          }
          const timer = setTimeout(() => rejectReq(new Error(`Timeout waiting for ${method} (id=${id})`)), 10_000)
          waiters.set(id, (msg) => {
            clearTimeout(timer)
            resolveReq(msg)
          })
          stdioChild.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
          )
        })

      const initResp = await callStdio(1, 'initialize', { protocolVersion: MCP_PROTOCOL_VERSION })
      expect((initResp.result as { protocolVersion: string }).protocolVersion).toBe(MCP_PROTOCOL_VERSION)

      const listResp = await callStdio(2, 'tools/call', { name: 'list_agents', arguments: {} })
      const listedAgents = (
        listResp.result as { structuredContent: { agents: Array<{ agentId: string }> } }
      ).structuredContent.agents
      expect(listedAgents.map((a) => a.agentId)).toContain('AGENT-ARCHITECTURE-REVIEWER')

      const eofStart = Date.now()
      const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
        const timer = setTimeout(() => {
          stdioChild.kill('SIGKILL')
          rejectExit(new Error('mastra-mcp-cli STDIO did not exit within 3000ms after EOF'))
        }, 3_000)
        stdioChild.once('exit', (code) => {
          clearTimeout(timer)
          resolveExit(code)
        })
        stdioChild.stdin.end()
      })
      expect(exitCode).toBe(0)
      expect(Date.now() - eofStart).toBeLessThan(3_000)
    } finally {
      if (!stdioChild.killed && stdioChild.exitCode === null) {
        stdioChild.kill('SIGKILL')
      }
    }

    // 2. Streamable HTTP subprocess lifecycle: ephemeral port 0 -> POST /mcp list_agents -> SIGTERM clean exit
    const httpChild = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        cliPath,
        '--transport',
        'http',
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--mock-mode',
        'valid-review',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    try {
      const endpointUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
        let stderrBuf = ''
        const timer = setTimeout(() => rejectUrl(new Error('mastra-mcp-cli HTTP ready timeout')), 15_000)
        httpChild.stderr.on('data', (chunk: Buffer | string) => {
          stderrBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          const match = /listening on Streamable HTTP (http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(stderrBuf)
          if (match?.[1]) {
            clearTimeout(timer)
            resolveUrl(match[1])
          }
        })
        httpChild.once('exit', (code, sig) => {
          clearTimeout(timer)
          rejectUrl(new Error(`mastra-mcp-cli HTTP exited prematurely (${code}, ${sig})`))
        })
      })

      const httpReply = await sendHttpJsonRpc(endpointUrl, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'list_agents', arguments: {} },
      })
      expect(httpReply.status).toBe(200)
      const httpAgents = (
        (httpReply.body as { result: { structuredContent: { agents: Array<{ agentId: string }> } } })
          .result.structuredContent.agents
      )
      expect(httpAgents.map((a) => a.agentId)).toContain('AGENT-ARCHITECTURE-REVIEWER')

      const termStart = Date.now()
      const termExitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
        const timer = setTimeout(() => {
          httpChild.kill('SIGKILL')
          rejectExit(new Error('mastra-mcp-cli HTTP did not exit within 3000ms after SIGTERM'))
        }, 3_000)
        httpChild.once('exit', (code) => {
          clearTimeout(timer)
          resolveExit(code)
        })
        httpChild.kill('SIGTERM')
      })
      expect(termExitCode).toBe(0)
      expect(Date.now() - termStart).toBeLessThan(3_000)
    } finally {
      if (!httpChild.killed && httpChild.exitCode === null) {
        httpChild.kill('SIGKILL')
      }
    }
  }, 30_000)

  it('enforces Zero-LangChain, zero spec-ops model-routing bypass, async-only subprocess, and zero deprecated SSE in new Track C modules', () => {
    for (const fileName of ['agent-catalog-loader.ts', 'mastra-mcp-gateway.ts', 'mastra-mcp-cli.ts']) {
      const source = readFileSync(join(SRC_DIR, fileName), 'utf8')
      expect(source, `${fileName} must not import @langchain/*`).not.toMatch(
        /from\s+['"]@langchain\//,
      )
      expect(
        source,
        `${fileName} must not bypass through ../../spec-ops/src/model-routing`,
      ).not.toMatch(/spec-ops\/src\/model-routing/)
      expect(source, `${fileName} must not use synchronous execFileSync`).not.toMatch(
        /\bexecFileSync\b/,
      )
      expect(source, `${fileName} must not invoke deprecated startSSE`).not.toMatch(
        /\.startSSE\s*\(/,
      )
    }
  })
})
