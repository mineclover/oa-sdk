import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  evaluateMissingLinkGate,
  inspectWorkspaceGraph,
} from '../src/missing-link-gate.js'
import { startStudioHttpServer } from '../src/studio-server.js'
import {
  EVIDENCE_FLOW_GRAPH_DIR,
  createSpecOpsStudioRuntime,
  type AuthorSuspendPayload,
} from '../src/studio-workflows.js'

function cloneEfWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ef-ml-test-'))
  cpSync(EVIDENCE_FLOW_GRAPH_DIR, dir, { recursive: true })
  return dir
}

describe('Evidence Flow md-meta Relationship Graph & Missing-Link Gate', () => {
  it('passes 2-layer missing-link gate with zero broken edges or orphan nodes on canonical workspace', () => {
    const report = evaluateMissingLinkGate({
      workspaceDir: EVIDENCE_FLOW_GRAPH_DIR,
    })
    expect(report.passed).toBe(true)
    expect(report.failureCodes).toEqual([])
    expect(report.brokenGraphEdges).toHaveLength(0)
    expect(report.orphanNodes).toHaveLength(0)
    expect(report.domainHookIssues).toHaveLength(0)
    expect(report.rootObserverNodes.length).toBeGreaterThanOrEqual(2)

    const graphView = inspectWorkspaceGraph({
      workspaceDir: EVIDENCE_FLOW_GRAPH_DIR,
    })
    expect(graphView.mermaid).toContain('flowchart LR')
    expect(graphView.mermaid).toContain('EFN-CLASSIFIER')
  }, 20_000)

  it('detects all 7 missing-link defect classes cleanly in isolated workspaces', () => {
    // 1. DANGLING_SECTION_REF + brokenGraphEdges
    {
      const ws = cloneEfWorkspace()
      try {
        const edgesPath = join(ws, 'docs/flows/support-ticket-edges.md')
        const raw = readFileSync(edgesPath, 'utf8')
        writeFileSync(edgesPath, raw.replace('toNode: EFN-CHAT-AGENT', 'toNode: EFN-NONEXISTENT'))
        const report = evaluateMissingLinkGate({ workspaceDir: ws })
        expect(report.passed).toBe(false)
        expect(report.danglingSectionRefs.length).toBeGreaterThanOrEqual(1)
        expect(report.brokenGraphEdges.length).toBeGreaterThanOrEqual(1)
      } finally {
        rmSync(ws, { recursive: true, force: true })
      }
    }

    // 2. SECTION_REF_SCHEMA_MISMATCH
    {
      const ws = cloneEfWorkspace()
      try {
        const edgesPath = join(ws, 'docs/flows/support-ticket-edges.md')
        const raw = readFileSync(edgesPath, 'utf8')
        writeFileSync(edgesPath, raw.replace('toNode: EFN-CHAT-AGENT', 'toNode: EFB-SUPPORT-PURPOSE'))
        const report = evaluateMissingLinkGate({ workspaceDir: ws })
        expect(report.passed).toBe(false)
        expect(report.schemaMismatches.length).toBeGreaterThanOrEqual(1)
      } finally {
        rmSync(ws, { recursive: true, force: true })
      }
    }

    // 3. MISSING_RESOURCE_PATH
    {
      const ws = cloneEfWorkspace()
      try {
        const evPath = join(ws, 'docs/flows/support-ticket-evidence.md')
        const raw = readFileSync(evPath, 'utf8')
        writeFileSync(
          evPath,
          raw.replace(
            'sourceArtifact: ../../specs/support-ticket-routing.flow',
            'sourceArtifact: ../../specs/missing-flow.flow',
          ),
        )
        const report = evaluateMissingLinkGate({ workspaceDir: ws })
        expect(report.passed).toBe(false)
        expect(report.missingResourcePaths.length).toBeGreaterThanOrEqual(1)
      } finally {
        rmSync(ws, { recursive: true, force: true })
      }
    }

    // 4. PROSE_LINK_UNDECLARED & ORPHAN_RESOURCE_REF (LINT-001/LINT-002)
    {
      const ws = cloneEfWorkspace()
      try {
        const evPath = join(ws, 'docs/flows/support-ticket-evidence.md')
        const raw = readFileSync(evPath, 'utf8')
        writeFileSync(
          evPath,
          raw.replace(
            '[support-ticket-routing.flow](../../specs/support-ticket-routing.flow)',
            '[Hub](../README.md)',
          ),
        )
        const report = evaluateMissingLinkGate({ workspaceDir: ws })
        expect(report.passed).toBe(false)
        expect(report.proseLinkParityIssues.length).toBeGreaterThanOrEqual(1)
      } finally {
        rmSync(ws, { recursive: true, force: true })
      }
    }

    // 5. DUPLICATE_META_IDENTITY
    {
      const ws = cloneEfWorkspace()
      try {
        const nodesPath = join(ws, 'docs/flows/support-ticket-nodes.md')
        const raw = readFileSync(nodesPath, 'utf8')
        writeFileSync(
          nodesPath,
          `${raw}\n### EFN-CLASSIFIER-DUP — Duplicate ID\n\n\`\`\`yaml meta schema=ef-node\nid: EFN-CLASSIFIER\ndslName: ClassifierDup\nnodeKind: node\nstatus: active\n\`\`\`\n\n#### 역할 요약\n\n중복 ID 테스트입니다.\n`,
        )
        const report = evaluateMissingLinkGate({ workspaceDir: ws })
        expect(report.passed).toBe(false)
        expect(report.duplicateIdentities.length).toBeGreaterThanOrEqual(1)
      } finally {
        rmSync(ws, { recursive: true, force: true })
      }
    }

    // 6. Semantic Domain Hook Defects (Port mismatch, dead-end, unreachable FSM, opaque extern)
    {
      const ws = cloneEfWorkspace()
      try {
        const edgesPath = join(ws, 'docs/flows/support-ticket-edges.md')
        const fsmPath = join(ws, 'docs/flows/support-ticket-fsm-store.md')
        const nodesPath = join(ws, 'docs/flows/support-ticket-nodes.md')
        writeFileSync(
          edgesPath,
          readFileSync(edgesPath, 'utf8').replace('fromPort: summary', 'fromPort: missing_port'),
        )
        writeFileSync(
          fsmPath,
          readFileSync(fsmPath, 'utf8').replace('  - escalated\nfinalStates:', '  - escalated\n  - unreachable_state\nfinalStates:'),
        )
        writeFileSync(
          nodesPath,
          `${readFileSync(nodesPath, 'utf8')}\n### EFN-EXT-AUDIT — Uncovered Extern\n\n\`\`\`yaml meta schema=ef-node\nid: EFN-EXT-AUDIT\ndslName: ExternalAudit\nnodeKind: extern_node\nstatus: active\n\`\`\`\n\n#### 역할 요약\n\n외부 감사 시스템.\n`,
        )
        const report = evaluateMissingLinkGate({ workspaceDir: ws })
        expect(report.passed).toBe(false)
        const codes = new Set(report.domainHookIssues.map((i) => i.code))
        expect(codes.has('EF_PORT_NAME_MISMATCH')).toBe(true)
        expect(codes.has('EF_UNREACHABLE_FSM_STATE')).toBe(true)
        expect(codes.has('EF_OPAQUE_EXTERNAL_GAP')).toBe(true)
      } finally {
        rmSync(ws, { recursive: true, force: true })
      }
    }

    // 7. GRAPH_ORPHAN_NODE
    {
      const ws = cloneEfWorkspace()
      try {
        const nodesPath = join(ws, 'docs/flows/support-ticket-nodes.md')
        writeFileSync(
          nodesPath,
          `${readFileSync(nodesPath, 'utf8')}\n### EFN-ISOLATED — Unwired Boundary\n\n\`\`\`yaml meta schema=ef-node\nid: EFN-ISOLATED\ndslName: IsolatedNode\nnodeKind: boundary\nstatus: active\n\`\`\`\n\n#### 역할 요약\n\n고립 경계 노드.\n`,
        )
        const report = evaluateMissingLinkGate({ workspaceDir: ws })
        expect(report.passed).toBe(false)
        expect(report.orphanNodes.some((o) => o.identity === 'EFN-ISOLATED')).toBe(true)
      } finally {
        rmSync(ws, { recursive: true, force: true })
      }
    }
  }, 45_000)

  it('projects Flow DSL v2.2 & PurposeDocument and verifies with real Rust evidence-studio-cli', () => {
    const projector = resolve(
      EVIDENCE_FLOW_GRAPH_DIR,
      'scripts/project-evidence-flow.mjs',
    )
    const stdout = execFileSync(
      process.execPath,
      [
        projector,
        '--root',
        join(EVIDENCE_FLOW_GRAPH_DIR, 'docs'),
        '--schemas-dir',
        join(EVIDENCE_FLOW_GRAPH_DIR, 'schemas'),
        '--profile',
        join(EVIDENCE_FLOW_GRAPH_DIR, 'config/profile.json'),
        '--verify-cli',
        '--json',
      ],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
    )
    const projected = JSON.parse(stdout) as {
      flowModule: string
      flowDsl: string
      purposeDocument: {
        schemaVersion: number
        narrative: {
          nodeDescriptions: Record<string, string>
          edgeDescriptions: Record<string, string>
        }
      }
      cliVerification?: {
        cliVerified: boolean
        nodeCount: number
        edgeCount: number
        missingLinksCount: number
      }
    }

    expect(projected.flowModule).toBe('support-ticket-routing')
    expect(projected.flowDsl).toContain('flow SupportDesk(')
    expect(projected.purposeDocument.schemaVersion).toBe(1)
    expect(projected.purposeDocument.narrative.nodeDescriptions.Classifier).toBeTruthy()
    expect(projected.purposeDocument.narrative.edgeDescriptions['EFE-CLS-TO-CHAT']).toBeTruthy()
    expect(projected.cliVerification?.cliVerified).toBe(true)
    expect(projected.cliVerification?.edgeCount).toBeGreaterThan(0)
    expect(projected.cliVerification?.missingLinksCount).toBe(0)
  }, 20_000)

  it('runs Studio self-healing missing-link escalation loop and serves /api/studio/graph over HTTP', async () => {
    const targetCommitDir = cloneEfWorkspace()
    let sawMissingLinkHint = false

    try {
      const runtime = createSpecOpsStudioRuntime({
        defaultQualityMode: 'cost-first',
        mockAuthorInvoker: async ({ attempt, model, messages }) => {
          const nodesBase = readFileSync(
            join(EVIDENCE_FLOW_GRAPH_DIR, 'docs/flows/support-ticket-nodes.md'),
            'utf8',
          )
          const edgesBase = readFileSync(
            join(EVIDENCE_FLOW_GRAPH_DIR, 'docs/flows/support-ticket-edges.md'),
            'utf8',
          )
          const evBase = readFileSync(
            join(EVIDENCE_FLOW_GRAPH_DIR, 'docs/flows/support-ticket-evidence.md'),
            'utf8',
          )

          if (attempt === 1) {
            expect(model).toBe('gpt-6-luna')
            // Inject dangling ref `toNode: EFN-GHOST` on attempt 1
            return {
              summary: 'Attempt 1 with dangling edge target',
              files: [
                {
                  path: 'docs/flows/support-ticket-edges.md',
                  content: `${edgesBase}\n### EFE-GHOST — Broken Target Edge\n\n\`\`\`yaml meta schema=ef-edge\nid: EFE-GHOST\nedgeKind: dataflow\nfromNode: EFN-CLASSIFIER\nfromPort: summary\ntoNode: EFN-GHOST\ntoPort: summary\ntransformOp: transform\nstatus: active\n\`\`\`\n\n#### 전이 근거\n\n잘못된 대상 테스트.\n`,
                },
              ],
            }
          }

          expect(model).toBe('gpt-6.1-terra')
          sawMissingLinkHint = messages.some((m) =>
            String(m.content).includes('DANGLING_SECTION_REF'),
          )

          // Repair by adding EFN-SLACK-AGENT + properly wired edges + binding targetNodes/targetEdges
          const newNode = [
            '',
            '### EFN-SLACK-AGENT — Slack Channel Handler',
            '',
            '```yaml meta schema=ef-node',
            'id: EFN-SLACK-AGENT',
            'dslName: SlackAgent',
            'nodeKind: node',
            'status: active',
            'inPorts:',
            '  - summary',
            'outPorts:',
            '  - answer',
            'sensitivity: internal',
            '```',
            '',
            '#### 역할 요약',
            '',
            'Slack 채널 문의를 처리하는 신규 에이전트 노드입니다.',
            '',
            '#### 포트 계약',
            '',
            '- `summary`: 분류기 요약 입력',
            '- `answer`: Slack 응답 출력',
          ].join('\n')

          const newEdges = [
            '',
            '### EFE-CLS-TO-SLACK — Classifier to SlackAgent',
            '',
            '```yaml meta schema=ef-edge',
            'id: EFE-CLS-TO-SLACK',
            'edgeKind: control_modulator',
            'fromNode: EFN-CLASSIFIER',
            'fromPort: summary',
            'toNode: EFN-SLACK-AGENT',
            'toPort: summary',
            'guardExpr: channel == Channel.slack',
            'affinity: secondary',
            'weight: 20',
            'transformOp: transform',
            'status: active',
            '```',
            '',
            '#### 전이 근거',
            '',
            'Slack 채널 분기 경로입니다.',
            '',
            '### EFE-SLACK-TO-RESP — SlackAgent to Responder',
            '',
            '```yaml meta schema=ef-edge',
            'id: EFE-SLACK-TO-RESP',
            'edgeKind: dataflow',
            'fromNode: EFN-SLACK-AGENT',
            'fromPort: answer',
            'toNode: EFN-RESPONDER',
            'toPort: answer',
            'guardExpr: channel == Channel.slack',
            'transformOp: passthrough',
            'status: active',
            '```',
            '',
            '#### 전이 근거',
            '',
            'Slack 답변을 응답기에 합류합니다.',
          ].join('\n')

          const updatedEv = evBase
            .replace('  - EFN-END\n', '  - EFN-END\n  - EFN-SLACK-AGENT\n')
            .replace(
              '  - EFE-AUDIT-WRITE\n',
              '  - EFE-AUDIT-WRITE\n  - EFE-CLS-TO-SLACK\n  - EFE-SLACK-TO-RESP\n',
            )

          return {
            summary: 'Repaired graph adding EFN-SLACK-AGENT cleanly',
            files: [
              { path: 'docs/flows/support-ticket-nodes.md', content: `${nodesBase}${newNode}\n` },
              { path: 'docs/flows/support-ticket-edges.md', content: `${edgesBase}${newEdges}\n` },
              { path: 'docs/flows/support-ticket-evidence.md', content: updatedEv },
            ],
          }
        },
      })

      const suspended = await runtime.startAuthorRun({
        workspace: 'evidence-flow-graph',
        prompt: 'Add SlackAgent node and wire it from Classifier to Responder without missing links.',
        targetPaths: [
          'docs/flows/support-ticket-nodes.md',
          'docs/flows/support-ticket-edges.md',
        ],
        maxRetries: 2,
        targetCommitDir,
      })

      expect(sawMissingLinkHint).toBe(true)
      expect(suspended.status).toBe('suspended')
      const payload = suspended.suspendPayload as AuthorSuspendPayload
      expect(payload.passedAllGates).toBe(true)
      expect(payload.attempts.length).toBe(2)
      expect(payload.attempts[0]!.failureCodes).toContain('DANGLING_SECTION_REF')
      expect(payload.attempts[1]!.passed).toBe(true)

      const resumed = await runtime.resumeRun(suspended.runId, {
        approved: true,
        reviewerNote: 'Verified zero missing links',
        commitToTarget: true,
      })
      expect(resumed.status).toBe('completed')
      expect(evaluateMissingLinkGate({ workspaceDir: targetCommitDir }).passed).toBe(true)

      // Check HTTP /api/studio/graph endpoint
      const srv = await startStudioHttpServer({ port: 0, host: '127.0.0.1', runtime })
      try {
        const graphRes = await fetch(
          `${srv.baseUrl}/api/studio/graph?workspace=evidence-flow-graph`,
        )
        expect(graphRes.status).toBe(200)
        const graphJson = (await graphRes.json()) as {
          workspace: string
          mermaid: string
          missingLinkAudit: { passed: boolean }
        }
        expect(graphJson.workspace).toBe('evidence-flow-graph')
        expect(graphJson.missingLinkAudit.passed).toBe(true)
        expect(graphJson.mermaid).toContain('EFN-CLASSIFIER')
      } finally {
        await srv.close()
      }
    } finally {
      rmSync(targetCommitDir, { recursive: true, force: true })
    }
  }, 45_000)
})
