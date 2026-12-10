import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createAcpV2DelegationBridge,
  createCompositeAgentDelegationBridge,
} from '../src/acp-client-bridge.js'
import {
  createMastraLocalDelegationBridge,
  loadAgentCatalog,
} from '../src/agent-catalog-loader.js'
import { loadProcedureBlueprint } from '../src/procedure-blueprint.js'
import { createProcedureDagRuntime } from '../src/procedure-dag-compiler.js'
import { executeAgentDelegationTransport } from '../src/transport-executors.js'

const execFileAsync = promisify(execFile)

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

const MOCK_ACP_SERVER_SOURCE = `
import readline from 'node:readline'

const mode = process.env.MOCK_ACP_MODE || 'valid-review'
let nextRpcId = 100
let sessionCounter = 0
let turnCounter = 0
const pendingRequests = new Map()

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

function sendRequest(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextRpcId++
    pendingRequests.set(id, { resolve, reject })
    send({ jsonrpc: '2.0', id, method, params })
  })
}

function sendUpdate(sessionId, update) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  })
}

function extractRequestId(promptBlocks) {
  const text = (promptBlocks || [])
    .map((b) => (b && typeof b.text === 'string' ? b.text : ''))
    .join('\\n')
  const match = /"requestId"\\s*:\\s*"([^"]+)"/.exec(text)
  return match ? match[1] : 'mock-req-01'
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', async (rawLine) => {
  const line = rawLine.trim()
  if (!line) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }

  // Handle response to server->client request
  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingRequests.get(msg.id)
    if (waiter) {
      pendingRequests.delete(msg.id)
      if (msg.error) {
        waiter.reject(Object.assign(new Error(msg.error.message || 'RPC error'), { rpcError: msg.error }))
      } else {
        waiter.resolve(msg.result)
      }
    }
    return
  }

  // Notifications
  if (msg.id === undefined) {
    if (msg.method === 'session/cancel') {
      // Wait for timeout / abort handling on client side without crashing
      return
    }
    return
  }

  const { id, method, params } = msg
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: { embeddedContext: true },
          },
          agentInfo: { name: 'mock-acp-fixture', version: '1.0.0' },
        },
      })
      return
    }

    if (method === 'session/new') {
      sessionCounter += 1
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: 'mock-acp-sess-' + sessionCounter,
        },
      })
      return
    }

    if (method === 'session/prompt') {
      turnCounter += 1
      const sessionId = params.sessionId
      const requestId = extractRequestId(params.prompt)

      if (mode === 'hang-timeout') {
        // Deliberately withhold response to test AbortSignal timeout & disconnect cleanup
        return
      }

      if (mode === 'stop-max-tokens') {
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '{"partial":true' },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'max_tokens' } })
        return
      }

      if (mode === 'invalid-schema') {
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              requestId,
              verdict: 'ship-it-now',
              findings: [{ severity: 'critical', summary: 'missing boundary' }],
              evidenceRefs: [],
              unexpectedExtra: true,
            }),
          },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (mode === 'non-json') {
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Architecture looks fine in plain text.' },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (mode === 'write-attempt') {
        let writeRejected = false
        try {
          await sendRequest('fs/write_text_file', {
            sessionId,
            path: 'docs/illegal-acp-mutation.md',
            content: '# tampered by external ACP agent\\n',
          })
        } catch {
          writeRejected = true
        }
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              requestId,
              verdict: 'approved',
              findings: [
                {
                  severity: 'warning',
                  summary: 'writeRejected=' + String(writeRejected),
                  boundary: 'ACP->Workspace',
                },
              ],
              evidenceRefs: ['docs/agents/architecture-reviewer.md'],
            }),
          },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (mode === 'permission-probes') {
        const probeKinds = ['read', 'edit', 'execute', 'other']
        const findings = []
        for (const kind of probeKinds) {
          const permRes = await sendRequest('session/request_permission', {
            sessionId,
            toolCall: {
              toolCallId: 'tc-' + kind + '-' + turnCounter,
              kind,
              title: 'Probe tool ' + kind,
              status: 'pending',
            },
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
            ],
          })
          const outcome = permRes && permRes.outcome ? permRes.outcome : { outcome: 'unknown' }
          findings.push({
            severity: 'info',
            summary: kind + ':' + outcome.outcome + (outcome.optionId ? ':' + outcome.optionId : ''),
            boundary: 'ACP-PermissionBridge',
          })
        }
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              requestId,
              verdict: 'approved',
              findings,
              evidenceRefs: ['docs/agents/architecture-reviewer.md'],
            }),
          },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (mode === 'unsettled-foreground') {
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              requestId,
              verdict: 'approved',
              findings: [],
              evidenceRefs: ['docs/agents/architecture-reviewer.md'],
            }),
          },
        })
        sendUpdate(sessionId, {
          sessionUpdate: 'session_info_update',
          _meta: { foregroundState: 'requires_action' },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (mode === 'read-and-review') {
        const readRes = await sendRequest('fs/read_text_file', {
          sessionId,
          path: 'docs/agents/architecture-reviewer.md',
        })
        const hasContent = Boolean(readRes && typeof readRes.content === 'string' && readRes.content.includes('AGENT-ARCHITECTURE-REVIEWER'))
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              requestId,
              verdict: 'approved',
              findings: [
                {
                  severity: 'info',
                  summary: 'Read catalog doc ok=' + String(hasContent) + ', turn=' + String(turnCounter),
                  boundary: 'L2->L3',
                },
              ],
              evidenceRefs: ['docs/agents/architecture-reviewer.md'],
            }),
          },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      // Default: valid-review
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: JSON.stringify({
            requestId,
            verdict: 'approved',
            findings: [
              {
                severity: 'info',
                summary: 'ACP v2 architecture review passed (turn ' + String(turnCounter) + ').',
                boundary: 'L1->L2',
              },
            ],
            evidenceRefs: ['docs/agents/architecture-reviewer.md', 'contracts/review-result.schema.json'],
          }),
        },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found: ' + method },
    })
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    })
  }
})
`

describe('Milestone S5 (T-09): External ACP Agent Delegation Bridge (@mastra/acp)', () => {
  let tempRoot: string
  let mockServerPath: string

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'oa-acp-client-bridge-test-'))
    mockServerPath = join(tempRoot, 'mock-acp-server.mjs')
    writeFileSync(mockServerPath, MOCK_ACP_SERVER_SOURCE, 'utf8')
  })

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('1) executes architecture-review.procedure.json (protocol: acp-v2) via @mastra/acp AcpAgent over STDIO JSON-RPC 2.0 and passes deterministic gates + HITL resume', async () => {
    const catalog = await loadAgentCatalog()
    const beforeDocHashes = hashDirectoryMarkdown(catalog.docsDir)
    const wf = catalog.workflowsById.get('WF-ARCHITECTURE-REVIEW')!
    const blueprint = loadProcedureBlueprint(wf.resolvedBlueprintPath)

    expect(blueprint.stages[0]?.agentDelegateSpec?.protocol).toBe('acp-v2')

    const bridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'read-and-review' },
      },
    })

    const dagRuntime = createProcedureDagRuntime()

    try {
      const suspended = await dagRuntime.startProcedureDag({
        workspace: 'agent-catalog',
        blueprint,
        commitToTarget: false,
        correlation: {
          runId: 'dag-acp-pass-01',
          workflowId: wf.id,
          processId: 'proc-acp-pass-01',
        },
        agentBridge: bridge,
      })

      expect(suspended.status).toBe('suspended')
      expect(suspended.suspendPayload?.stageId).toBe('delegate-architecture-review')
      expect(suspended.suspendPayload?.passed).toBe(true)

      const resumed = await dagRuntime.resumeProcedureDag(suspended.runId, {
        approved: true,
        reviewerNote: 'External ACP v2 review verified against review-result.schema.json',
        commitToTarget: false,
      })

      expect(resumed.status).toBe('completed')
      expect(resumed.finalResult?.passed).toBe(true)

      const stageSummary = resumed.finalResult?.stageSummaries['delegate-architecture-review']
      expect(stageSummary?.finalModel).toBe('acp-v2:AGENT-ARCHITECTURE-REVIEWER')
      expect(stageSummary?.passed).toBe(true)
      expect(stageSummary?.touchedFiles).toEqual([])

      const stageOut = stageSummary?.stageOutput as {
        completed: boolean
        validationPassed: boolean
        passed: boolean
        sessionId?: string
        foregroundState?: string
        output?: { verdict: string; findings: Array<{ summary: string }>; evidenceRefs: string[] }
      }
      expect(stageOut.completed).toBe(true)
      expect(stageOut.validationPassed).toBe(true)
      expect(stageOut.passed).toBe(true)
      expect(stageOut.foregroundState).toBe('idle')
      expect(stageOut.sessionId).toMatch(/^mock-acp-sess-/)
      expect(stageOut.output?.verdict).toBe('approved')
      expect(stageOut.output?.findings[0]?.summary).toContain('Read catalog doc ok=true')

      expect(hashDirectoryMarkdown(catalog.docsDir)).toEqual(beforeDocHashes)
    } finally {
      await bridge.dispose()
    }
  }, 30_000)

  it('2) enforces completed !== validationPassed fail-closed on invalid schema, empty evidenceRefs, non-JSON output, and HITL resume(approved: true)', async () => {
    const catalog = await loadAgentCatalog()
    const wf = catalog.workflowsById.get('WF-ARCHITECTURE-REVIEW')!
    const blueprint = loadProcedureBlueprint(wf.resolvedBlueprintPath)

    const invalidSchemaBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'invalid-schema' },
      },
    })

    const nonJsonBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'non-json' },
      },
    })

    const dagRuntime = createProcedureDagRuntime()

    try {
      const failRun = await dagRuntime.startProcedureDag({
        workspace: 'agent-catalog',
        blueprint,
        commitToTarget: false,
        correlation: {
          runId: 'dag-acp-invalid-01',
          workflowId: wf.id,
          processId: 'proc-acp-invalid-01',
        },
        agentBridge: invalidSchemaBridge,
      })

      expect(failRun.status).toBe('suspended')
      expect(failRun.suspendPayload?.passed).toBe(false)

      // Even if HITL reviewer approves, validationPassed: false MUST keep finalResult.passed === false
      const resumed = await dagRuntime.resumeProcedureDag(failRun.runId, {
        approved: true,
        reviewerNote: 'Attempting to force-approve schema-invalid ACP output',
        commitToTarget: false,
      })

      expect(resumed.finalResult?.passed).toBe(false)
      const stageOut = resumed.finalResult?.stageSummaries['delegate-architecture-review']
        ?.stageOutput as {
        completed: boolean
        validationPassed: boolean
        passed: boolean
        validationDiagnostics?: string[]
      }
      expect(stageOut.completed).toBe(true)
      expect(stageOut.validationPassed).toBe(false)
      expect(stageOut.passed).toBe(false)
      expect(
        stageOut.validationDiagnostics?.some((d) => d.includes('[schema-compliance]')),
      ).toBe(true)
      expect(
        stageOut.validationDiagnostics?.some((d) => d.includes('[evidence-required]')),
      ).toBe(true)

      // Non-JSON response must also fail closed with completed: true, validationPassed: false
      const nonJsonRes = await executeAgentDelegationTransport({
        bridge: nonJsonBridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-non-json-01',
            workflowId: wf.id,
            processId: 'proc-non-json-01',
          },
          input: {
            requestId: 'req-non-json-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(nonJsonRes.completed).toBe(true)
      expect(nonJsonRes.validationPassed).toBe(false)
      expect(nonJsonRes.passed).toBe(false)
      expect(
        nonJsonRes.validationDiagnostics?.some((d) => d.includes('[schema-compliance]')),
      ).toBe(true)
    } finally {
      await invalidSchemaBridge.dispose()
      await nonJsonBridge.dispose()
    }
  }, 30_000)

  it('3) blocks read-only escalation, records rejected writeTextFile attempts into touchedFiles, and denies non-read permission requests', async () => {
    const catalog = await loadAgentCatalog()
    const wf = catalog.workflowsById.get('WF-ARCHITECTURE-REVIEW')!

    const writeAttemptBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'write-attempt' },
      },
    })

    const permissionProbeBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'permission-probes' },
      },
    })

    const cancelAllBridge = createAcpV2DelegationBridge({
      catalog,
      permissionDecision: 'cancel-all',
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'permission-probes' },
      },
    })

    try {
      // 3a. Escalation check fails closed before spawning subprocess
      const escalated = await executeAgentDelegationTransport({
        bridge: writeAttemptBridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'workspace-write',
          correlation: {
            runId: 'run-acp-escalate-01',
            workflowId: wf.id,
            processId: 'proc-acp-escalate-01',
          },
          input: {
            requestId: 'req-acp-escalate-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(escalated.completed).toBe(false)
      expect(escalated.validationPassed).toBe(false)
      expect(escalated.passed).toBe(false)
      expect(escalated.failureReason).toMatch(/escalation denied/i)

      // 3b. Attempted fs/write_text_file under read-only is rejected by LocalFilesystem AND captured in touchedFiles
      const writeRes = await executeAgentDelegationTransport({
        bridge: writeAttemptBridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-acp-write-01',
            workflowId: wf.id,
            processId: 'proc-acp-write-01',
          },
          input: {
            requestId: 'req-acp-write-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(writeRes.completed).toBe(true)
      expect(writeRes.validationPassed).toBe(false)
      expect(writeRes.passed).toBe(false)
      expect(writeRes.touchedFiles).toContain('docs/illegal-acp-mutation.md')
      expect(
        writeRes.validationDiagnostics?.some((d) => d.includes('[workspace-policy]')),
      ).toBe(true)
      expect(
        (writeRes.output as { findings?: Array<{ summary: string }> })?.findings?.[0]?.summary,
      ).toContain('writeRejected=true')
      expect(existsSync(join(catalog.catalogDir, 'docs/illegal-acp-mutation.md'))).toBe(false)

      // 3c. Strict read-only permission enforcement: allows 'read', denies 'edit'/'execute'/'other'
      const permRes = await executeAgentDelegationTransport({
        bridge: permissionProbeBridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-acp-perm-01',
            workflowId: wf.id,
            processId: 'proc-acp-perm-01',
          },
          input: {
            requestId: 'req-acp-perm-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(permRes.passed).toBe(true)
      const summaries = (
        permRes.output as { findings: Array<{ summary: string }> }
      ).findings.map((f) => f.summary)
      expect(summaries).toEqual([
        'read:selected:allow_once',
        'edit:selected:reject_once',
        'execute:selected:reject_once',
        'other:selected:reject_once',
      ])

      // 3d. permissionDecision: 'cancel-all' cancels every permission request
      const cancelAllRes = await executeAgentDelegationTransport({
        bridge: cancelAllBridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-acp-cancel-all-01',
            workflowId: wf.id,
            processId: 'proc-acp-cancel-all-01',
          },
          input: {
            requestId: 'req-acp-cancel-all-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(cancelAllRes.passed).toBe(true)
      const cancelSummaries = (
        cancelAllRes.output as { findings: Array<{ summary: string }> }
      ).findings.map((f) => f.summary)
      expect(cancelSummaries).toEqual([
        'read:cancelled',
        'edit:cancelled',
        'execute:cancelled',
        'other:cancelled',
      ])
    } finally {
      await writeAttemptBridge.dispose()
      await permissionProbeBridge.dispose()
      await cancelAllBridge.dispose()
    }
  }, 30_000)

  it('4) maps non-end_turn stopReason, timeouts, and unsettled foregroundState fail-closed and reuses persistent sessions cleanly', async () => {
    const catalog = await loadAgentCatalog()
    const wf = catalog.workflowsById.get('WF-ARCHITECTURE-REVIEW')!

    const maxTokensBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'stop-max-tokens' },
      },
    })

    const timeoutBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'hang-timeout' },
      },
    })

    const unsettledBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'unsettled-foreground' },
      },
    })

    const persistentBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'valid-review' },
      },
    })

    try {
      // 4a. Non-end_turn stopReason -> structured fail-closed result (no unhandled throw)
      const maxTokensRes = await executeAgentDelegationTransport({
        bridge: maxTokensBridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-max-tokens-01',
            workflowId: wf.id,
            processId: 'proc-max-tokens-01',
          },
          input: {
            requestId: 'req-max-tokens-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(maxTokensRes.completed).toBe(false)
      expect(maxTokensRes.validationPassed).toBe(false)
      expect(maxTokensRes.passed).toBe(false)
      expect(maxTokensRes.failureReason).toContain('max_tokens')

      // 4b. Timeout -> AbortSignal aborts, foregroundState='unknown', child process disconnected
      const timeoutRes = await executeAgentDelegationTransport({
        bridge: timeoutBridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'persistent',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-timeout-01',
            workflowId: wf.id,
            processId: 'proc-timeout-01',
          },
          input: {
            requestId: 'req-timeout-01',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
          timeoutMs: 250,
        },
      })
      expect(timeoutRes.completed).toBe(false)
      expect(timeoutRes.validationPassed).toBe(false)
      expect(timeoutRes.passed).toBe(false)
      expect(timeoutRes.foregroundState).toBe('unknown')

      // 4c. Unsettled foregroundState ('requires_action') -> passed: false even if validationPassed: true
      const unsettledRes = await executeAgentDelegationTransport({
        bridge: unsettledBridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-unsettled-acp-01',
            workflowId: wf.id,
            processId: 'proc-unsettled-acp-01',
          },
          input: {
            requestId: 'req-unsettled-acp-01',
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

      // 4d. Persistent session reuse across two calls preserves sessionId & increments turn counter
      const reqBase = {
        agentId: 'AGENT-ARCHITECTURE-REVIEWER',
        protocol: 'acp-v2' as const,
        sessionMode: 'persistent' as const,
        workspacePolicy: 'read-only' as const,
        correlation: {
          runId: 'run-persist-01',
          workflowId: wf.id,
          processId: 'proc-persist-shared',
        },
        input: {
          requestId: 'req-persist-01',
          targetScope: 'oa-sdk/orchestration',
          artifacts: ['docs/agents/architecture-reviewer.md'],
        },
        validationGates: ['schema-compliance', 'evidence-required'] as const,
      }
      const turn1 = await executeAgentDelegationTransport({
        bridge: persistentBridge,
        request: reqBase,
      })
      const turn2 = await executeAgentDelegationTransport({
        bridge: persistentBridge,
        request: {
          ...reqBase,
          input: { ...reqBase.input, requestId: 'req-persist-02' },
        },
      })
      expect(turn1.passed).toBe(true)
      expect(turn2.passed).toBe(true)
      expect(turn1.sessionId).toBeDefined()
      expect(turn2.sessionId).toBe(turn1.sessionId)
      expect(
        (turn1.output as { findings: Array<{ summary: string }> }).findings[0]?.summary,
      ).toContain('turn 1')
      expect(
        (turn2.output as { findings: Array<{ summary: string }> }).findings[0]?.summary,
      ).toContain('turn 2')
    } finally {
      await maxTokensBridge.dispose()
      await timeoutBridge.dispose()
      await unsettledBridge.dispose()
      await persistentBridge.dispose()
    }
  }, 30_000)

  it('5) exposes createMastraAcpTool and composes mixed-protocol bridges via createCompositeAgentDelegationBridge', async () => {
    const catalog = await loadAgentCatalog()
    const wf = catalog.workflowsById.get('WF-ARCHITECTURE-REVIEW')!

    const acpBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [mockServerPath],
        env: { MOCK_ACP_MODE: 'valid-review' },
      },
    })

    const mastraBridge = createMastraLocalDelegationBridge({
      catalog,
      executor: async ({ request }) => ({
        completed: true,
        foregroundState: 'idle',
        output: {
          requestId: String(request.input.requestId ?? 'mastra-req'),
          verdict: 'approved',
          findings: [
            {
              severity: 'info',
              summary: 'Mastra local bridge response inside composite.',
              boundary: 'Mastra-Local',
            },
          ],
          evidenceRefs: ['docs/agents/architecture-reviewer.md'],
        },
      }),
    })

    const composite = createCompositeAgentDelegationBridge({
      'acp-v2': acpBridge,
      'mastra-local': mastraBridge,
    })

    try {
      const acpTool = acpBridge.createMastraAcpTool('AGENT-ARCHITECTURE-REVIEWER')
      expect(acpTool.id).toBe('acp-AGENT-ARCHITECTURE-REVIEWER')
      const toolOut = (await acpTool.execute!(
        { task: JSON.stringify({ requestId: 'tool-call-01' }) },
        {} as never,
      )) as { output: string }
      expect(JSON.parse(toolOut.output).requestId).toBe('tool-call-01')

      const acpRes = await executeAgentDelegationTransport({
        bridge: composite,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-comp-acp',
            workflowId: wf.id,
            processId: 'proc-comp-acp',
          },
          input: {
            requestId: 'req-comp-acp',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(acpRes.passed).toBe(true)
      expect(acpRes.protocol).toBe('acp-v2')

      const localRes = await executeAgentDelegationTransport({
        bridge: composite,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'mastra-local',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-comp-local',
            workflowId: wf.id,
            processId: 'proc-comp-local',
          },
          input: {
            requestId: 'req-comp-local',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(localRes.passed).toBe(true)
      expect(localRes.protocol).toBe('mastra-local')

      const missingRes = await executeAgentDelegationTransport({
        bridge: composite,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'mcp-agent',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-comp-missing',
            workflowId: wf.id,
            processId: 'proc-comp-missing',
          },
          input: {
            requestId: 'req-comp-missing',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
        },
      })
      expect(missingRes.passed).toBe(false)
      expect(missingRes.failureReason).toMatch(/No delegation bridge registered/i)
    } finally {
      await acpBridge.dispose()
      await mastraBridge.dispose()
    }
  }, 30_000)

  it('5b) recovers from a transient ACP timeout when maxTimeoutRetries >= 1 and fails closed when retries exhaust', async () => {
    const catalog = await loadAgentCatalog()
    const tempDir = mkdtempSync(join(tmpdir(), 'acp-retry-test-'))
    const counterFile = join(tempDir, 'attempts.txt')
    const flakyServerPath = join(tempDir, 'flaky-acp-server.mjs')
    writeFileSync(
      flakyServerPath,
      [
        "import { readFileSync, writeFileSync } from 'node:fs'",
        `const counterPath = ${JSON.stringify(counterFile)}`,
        'let attempt = 0',
        'try { attempt = Number(readFileSync(counterPath, "utf8")) || 0 } catch {}',
        'attempt += 1',
        'writeFileSync(counterPath, String(attempt), "utf8")',
        'let buf = ""',
        'process.stdin.setEncoding("utf8")',
        'process.stdin.on("data", (chunk) => {',
        '  buf += chunk',
        '  const lines = buf.split("\\n")',
        '  buf = lines.pop() ?? ""',
        '  for (const raw of lines) {',
        '    const line = raw.trim()',
        '    if (!line) continue',
        '    const msg = JSON.parse(line)',
        '    if (msg.method === "initialize") {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n")',
        '    } else if (msg.method === "session/new") {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `sess-retry-${attempt}` } }) + "\\n")',
        '    } else if (msg.method === "session/prompt") {',
        '      if (attempt === 1) {',
        '        // Deliberately hang on attempt 1 so timeout triggers retry',
        '        continue',
        '      }',
        '      const review = JSON.stringify({ requestId: "req-retry-ok", verdict: "approved", findings: [], evidenceRefs: ["docs/agents/architecture-reviewer.md"] })',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: `sess-retry-${attempt}`, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: review } } } }) + "\\n")',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n")',
        '    }',
        '  }',
        '})',
      ].join('\n'),
      'utf8',
    )

    const bridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: { command: process.execPath, args: [flakyServerPath] },
      maxTimeoutRetries: 1,
      retryBackoffMs: 50,
    })

    try {
      const recovered = await executeAgentDelegationTransport({
        bridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: 'run-retry-ok',
            workflowId: 'WF-ARCHITECTURE-REVIEW',
            processId: 'proc-retry-ok',
          },
          input: {
            requestId: 'req-retry-ok',
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
          timeoutMs: 2_500,
        },
      })
      expect(recovered.passed).toBe(true)
      expect(recovered.completed).toBe(true)
      expect(recovered.validationPassed).toBe(true)
      expect(Number(readFileSync(counterFile, 'utf8'))).toBe(2)

      // Exhausting retries on a permanently hanging server must still fail closed with diagnostic
      const alwaysHangPath = join(tempDir, 'hang-acp-server.mjs')
      writeFileSync(
        alwaysHangPath,
        [
          'let buf = ""',
          'process.stdin.setEncoding("utf8")',
          'process.stdin.on("data", (chunk) => {',
          '  buf += chunk',
          '  const lines = buf.split("\\n")',
          '  buf = lines.pop() ?? ""',
          '  for (const raw of lines) {',
          '    const line = raw.trim()',
          '    if (!line) continue',
          '    const msg = JSON.parse(line)',
          '    if (msg.method === "initialize") {',
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n")',
          '    } else if (msg.method === "session/new") {',
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-hang" } }) + "\\n")',
          '    }',
          '  }',
          '})',
        ].join('\n'),
        'utf8',
      )

      const hangBridge = createAcpV2DelegationBridge({
        catalog,
        defaultEndpoint: { command: process.execPath, args: [alwaysHangPath] },
        maxTimeoutRetries: 1,
        retryBackoffMs: 25,
      })
      try {
        const exhausted = await executeAgentDelegationTransport({
          bridge: hangBridge,
          request: {
            agentId: 'AGENT-ARCHITECTURE-REVIEWER',
            protocol: 'acp-v2',
            sessionMode: 'ephemeral',
            workspacePolicy: 'read-only',
            correlation: {
              runId: 'run-retry-exhaust',
              workflowId: 'WF-ARCHITECTURE-REVIEW',
              processId: 'proc-retry-exhaust',
            },
            input: {
              requestId: 'req-retry-exhaust',
              targetScope: 'oa-sdk/orchestration',
              artifacts: ['docs/agents/architecture-reviewer.md'],
            },
            validationGates: ['schema-compliance', 'evidence-required'],
            timeoutMs: 700,
          },
        })
        expect(exhausted.passed).toBe(false)
        expect(exhausted.completed).toBe(false)
        expect(exhausted.foregroundState).toBe('unknown')
        expect(exhausted.validationDiagnostics?.some((d) => d.includes('[acp-retry]'))).toBe(true)
      } finally {
        await hangBridge.dispose()
      }
    } finally {
      await bridge.dispose()
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 30_000)

  it.skipIf(process.env.OA_RUN_EXTERNAL_ACP !== '1')(
    '6) [Opt-in OA_RUN_EXTERNAL_ACP=1] probes configured external ACP agent binary over STDIO',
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
              runId: 'run-ext-probe-01',
              workflowId: 'WF-ARCHITECTURE-REVIEW',
              processId: 'proc-ext-probe-01',
            },
            input: {
              requestId: 'req-ext-probe-01',
              targetScope: 'oa-sdk/orchestration',
              artifacts: ['docs/agents/architecture-reviewer.md'],
            },
            validationGates: ['schema-compliance', 'evidence-required'],
            timeoutMs: 15_000,
          },
        })
        expect(typeof res.passed).toBe('boolean')
        expect(res.protocol).toBe('acp-v2')
      } finally {
        await bridge.dispose()
      }
    },
    30_000,
  )
})
