import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openSpecVault } from '../../../../packages/authoring-kit/src/vault/index.js'
import { CachedCliMetaPlatformAdapter } from '../src/meta-platform-adapter.js'
import { scanWorkspaceOpenSlots } from '../src/open-slot-scanner.js'
import { createProcedureDagRuntime } from '../src/procedure-dag-compiler.js'
import { createSlotFillingProcedureRuntime } from '../src/slot-filler-workflow.js'
import {
  parseStudioServerCliArgs,
  startStudioHttpServer,
} from '../src/studio-server.js'
import { createStudioStorage } from '../src/studio-storage.js'
import { createSpecOpsStudioRuntime } from '../src/studio-workflows.js'
import {
  AGENT_CATALOG_DIR,
  EVIDENCE_FLOW_GRAPH_DIR,
} from '../src/workspace-registry.js'

const SPEC_OPS_DIR = resolve(import.meta.dirname, '../../spec-ops')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function cloneWorkspaceToTemp(srcDir: string, prefix: string): string {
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

function insertBeforeBacklinks(markdown: string, addition: string): string {
  const idx = markdown.indexOf('\n---\n\n## Backlinks')
  if (idx >= 0) {
    return `${markdown.slice(0, idx)}\n${addition}${markdown.slice(idx)}`
  }
  return `${markdown.trimEnd()}\n\n${addition}\n`
}

function seedEvidenceFlowWorkspaceWithOpenSlots(wsDir: string): void {
  const nodesPath = join(wsDir, 'docs', 'flows', 'support-ticket-nodes.md')
  const edgesPath = join(wsDir, 'docs', 'flows', 'support-ticket-edges.md')

  appendFileSync(
    nodesPath,
    [
      '',
      '### EFN-WEBHOOK-OUT — Outbound Webhook Boundary',
      '',
      '```yaml meta schema=ef-node',
      'id: EFN-WEBHOOK-OUT',
      'dslName: TBD',
      'nodeKind: boundary',
      'status: draft',
      'inPorts:',
      '  - summary',
      '```',
      '',
    ].join('\n'),
    'utf8',
  )

  appendFileSync(
    edgesPath,
    [
      '',
      '### EFE-CLS-TO-WEBHOOK — Classifier to Webhook',
      '',
      '```yaml meta schema=ef-edge',
      'id: EFE-CLS-TO-WEBHOOK',
      'edgeKind: dataflow',
      'fromNode: EFN-CLASSIFIER',
      'fromPort: summary',
      'toNode: EFN-WEBHOOK-OUT',
      'toPort: summary',
      'transformOp: passthrough',
      'status: active',
      '```',
      '',
      '#### 전이 근거',
      '',
      '분류기 요약 출력 포트를 웹훅 송신 경계로 전달합니다.',
      '',
    ].join('\n'),
    'utf8',
  )

  const adapter = new CachedCliMetaPlatformAdapter()
  adapter.set({
    scope: { workspaceDir: wsDir },
    entityId: 'EFB-SUPPORT-PURPOSE',
    appends: ['targetNodes=EFN-WEBHOOK-OUT', 'targetEdges=EFE-CLS-TO-WEBHOOK'],
    dryRun: false,
    noVerify: true,
    noRecord: true,
  })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('S6 Studio Persistent SQLite Storage & Restart-Safe HITL', () => {
  it('supports :memory: and file-backed Two-Store Locking (LibSQLStore + node:sqlite companion .studio.db)', async () => {
    const mem = createStudioStorage()
    expect(mem.isPersistent).toBe(false)
    expect(mem.storagePath).toBe(':memory:')
    await mem.init()
    await mem.upsertRun({
      runId: 'mem-1',
      runKind: 'author',
      status: 'suspended',
      workspace: 'spec-ops',
      workflowId: 'authorDocument',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    })
    expect((await mem.getRun('mem-1'))?.status).toBe('suspended')
    expect(await mem.listRuns({ runKind: 'author' })).toHaveLength(1)
    await mem.deleteRun('mem-1')
    expect(await mem.getRun('mem-1')).toBeNull()
    await mem.close()

    const dbDir = makeTempDir('studio-storage-test-')
    const dbPath = join(dbDir, 'nested', 'studio.db')
    const store1 = createStudioStorage({ storagePath: dbPath })
    expect(store1.isPersistent).toBe(true)
    expect(store1.storagePath).toBe(resolve(dbPath))
    await store1.init()

    await store1.upsertRun({
      runId: 'dag-persist-1',
      runKind: 'procedure-dag',
      status: 'suspended',
      workspace: 'evidence-flow-graph',
      blueprintId: 'evidence-flow-procedure',
      workflowId: 'procedure-dag-evidence-flow-procedure',
      strata: [['stage-1-nodes'], ['stage-2-edges']],
      suspendedStepPath: ['stage-2-edges'],
      contextSnapshot: { commitToTarget: false, preSuspendByStage: {} },
      createdAt: '2026-12-10T01:00:00.000Z',
      updatedAt: '2026-12-10T01:00:00.000Z',
    })
    expect(existsSync(dbPath)).toBe(true)
    expect(existsSync(`${dbPath}.studio.db`)).toBe(true)
    await store1.close()

    const store2 = createStudioStorage({ storagePath: dbPath })
    await store2.init()
    const reloaded = await store2.getRun('dag-persist-1')
    expect(reloaded?.status).toBe('suspended')
    expect(reloaded?.strata).toEqual([['stage-1-nodes'], ['stage-2-edges']])
    expect(reloaded?.suspendedStepPath).toEqual(['stage-2-edges'])
    expect(await store2.listRuns({ status: 'suspended' })).toHaveLength(1)
    await store2.close()
  })

  it('recovers a suspended ProcedureDagRuntime run across Studio HTTP server stop & restart and commits to target', async () => {
    const wsDir = cloneWorkspaceToTemp(EVIDENCE_FLOW_GRAPH_DIR, 's6-dag-ws-')
    seedEvidenceFlowWorkspaceWithOpenSlots(wsDir)
    const dbDir = makeTempDir('s6-dag-db-')
    const dbPath = join(dbDir, 'studio.db')

    const srv1 = await startStudioHttpServer({
      port: 0,
      host: '127.0.0.1',
      storagePath: dbPath,
      runtime: createSpecOpsStudioRuntime({
        workspaceDirs: { 'ef-persist': wsDir },
      }),
    })

    let runId = ''
    let preservedStagedDir = ''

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
          workspace: 'ef-persist',
          commitToTarget: false,
          manualProposalsByStage: {
            'stage-1-nodes': [
              {
                entityId: 'EFN-WEBHOOK-OUT',
                frontmatterSets: [],
                sectionSets: [
                  { path: 'dslName', value: 'WebhookOut' },
                  { path: 'status', value: 'active' },
                ],
                proseUpdates: [
                  {
                    headingOrSlotId: 'roleSummary',
                    content: '분류 요약 결과를 외부 웹훅으로 송신하는 출력 경계입니다.',
                    mode: 'replace',
                  },
                ],
              },
            ],
          },
        }),
      })
      expect(streamRes.status).toBe(200)
      const streamText = await streamRes.text()
      expect(streamText).toContain('hitl-required')

      const runIdMatch = streamText.match(/"runId"\s*:\s*"(dag-[^"]+)"/)
      expect(runIdMatch?.[1]).toBeTruthy()
      runId = runIdMatch![1]!

      const detail1Res = await fetch(`${srv1.baseUrl}/api/studio/runs/${runId}`)
      expect(detail1Res.status).toBe(200)
      const detail1 = (await detail1Res.json()) as { status: string; runKind: string }
      expect(detail1.status).toBe('suspended')
      expect(detail1.runKind).toBe('procedure-dag')

      const liveDag = srv1.dagRuntime.getDagRun(runId)
      expect(liveDag?.stagedDir).toBeTruthy()
      preservedStagedDir = liveDag!.stagedDir!
      expect(existsSync(preservedStagedDir)).toBe(true)
    } finally {
      await srv1.close()
    }

    // Critical invariant: stopping Server #1 MUST NOT delete stagedDir of suspended persistent runs
    expect(existsSync(preservedStagedDir)).toBe(true)

    const srv2 = await startStudioHttpServer({
      port: 0,
      host: '127.0.0.1',
      storagePath: dbPath,
      runtime: createSpecOpsStudioRuntime({
        workspaceDirs: { 'ef-persist': wsDir },
      }),
    })

    try {
      const listRes = await fetch(`${srv2.baseUrl}/api/studio/runs`)
      expect(listRes.status).toBe(200)
      const listBody = (await listRes.json()) as {
        runs: Array<{ runId: string; status: string }>
      }
      expect(listBody.runs.some((r) => r.runId === runId && r.status === 'suspended')).toBe(true)

      const detail2Res = await fetch(`${srv2.baseUrl}/api/studio/runs/${runId}`)
      expect(detail2Res.status).toBe(200)
      const detail2 = (await detail2Res.json()) as { status: string; blueprintId: string }
      expect(detail2.status).toBe('suspended')
      expect(detail2.blueprintId).toBe('evidence-flow-procedure')

      const notFoundRes = await fetch(`${srv2.baseUrl}/api/studio/runs/non-existent-run`)
      expect(notFoundRes.status).toBe(404)

      let latestResumed: {
        status: string
        finalResult?: { passed: boolean; committedFiles: string[] }
      } = { status: 'suspended' }

      for (let i = 0; i < 4 && latestResumed.status === 'suspended'; i += 1) {
        const resumeRes = await fetch(
          `${srv2.baseUrl}/api/studio/procedures/runs/${encodeURIComponent(runId)}/resume`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              approved: true,
              commitToTarget: true,
              reviewerNote: 'Approved after server restart',
            }),
          },
        )
        expect(resumeRes.status).toBe(200)
        latestResumed = (await resumeRes.json()) as typeof latestResumed
      }

      expect(latestResumed.status).toBe('completed')
      expect(latestResumed.finalResult?.passed).toBe(true)
      expect(latestResumed.finalResult?.committedFiles.length).toBeGreaterThan(0)

      const afterDetail = (await (
        await fetch(`${srv2.baseUrl}/api/studio/runs/${runId}`)
      ).json()) as { status: string }
      expect(afterDetail.status).toBe('completed')

      // Resuming an already-completed DAG runId must return 409 Conflict
      const duplicateDagResumeRes = await fetch(
        `${srv2.baseUrl}/api/studio/procedures/runs/${encodeURIComponent(runId)}/resume`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            approved: true,
            commitToTarget: false,
          }),
        },
      )
      expect(duplicateDagResumeRes.status).toBe(409)
      const duplicateDagBody = (await duplicateDagResumeRes.json()) as { error: string }
      expect(duplicateDagBody.error).toContain("expected 'suspended'")

      const postScan = scanWorkspaceOpenSlots({ workspaceDir: wsDir })
      expect(postScan.totalOpenSlots).toBe(0)
      expect(postScan.missingLinkReport?.passed).toBe(true)
      expect(existsSync(preservedStagedDir)).toBe(false)
    } finally {
      await srv2.close()
    }
  }, 120_000)

  it('persists preSuspendByStage, --vault-dir (root & .spec-vault suffix), and commitToTarget across restart for agent-delegate HITL', async () => {
    const tempVaultWsDir = cloneWorkspaceToTemp(AGENT_CATALOG_DIR, 's6-vault-ws-')
    const dbDir = makeTempDir('s6-vault-db-')
    const dbPath = join(dbDir, 'studio.db')

    let delegateInvocations = 0
    const mockBridge = {
      delegate: async (req: {
        agentId: string
        protocol: 'mastra-local' | 'acp-v2' | 'mcp-agent'
        input: Record<string, unknown>
      }) => {
        delegateInvocations += 1
        return {
          completed: true,
          validationPassed: true,
          agentId: req.agentId,
          protocol: req.protocol,
          sessionId: 'acp-v2-restart-sess-1',
          foregroundState: 'idle' as const,
          output: {
            requestId: req.input.requestId ?? 'REQ-S6',
            verdict: 'approved',
            findings: [],
            evidenceRefs: ['docs/agents/architecture-reviewer.md'],
          },
        }
      },
    }

    // Server #1: --vault-dir as workspace root (creates .spec-vault inside tempVaultWsDir)
    const studioStorage1 = createStudioStorage({ storagePath: dbPath })
    await studioStorage1.init()
    const dagRt1 = createProcedureDagRuntime({
      workspaceDirs: { 'agent-catalog': tempVaultWsDir },
      studioStorage: studioStorage1,
      agentBridge: mockBridge,
    })
    const srv1 = await startStudioHttpServer({
      port: 0,
      host: '127.0.0.1',
      storagePath: dbPath,
      studioStorage: studioStorage1,
      vaultDir: tempVaultWsDir,
      runtime: createSpecOpsStudioRuntime({
        workspaceDirs: { 'agent-catalog': tempVaultWsDir },
        studioStorage: studioStorage1,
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
      expect(delegateInvocations).toBe(1)
      expect(started.vaultDraftCommitId).toBeTruthy()
      expect(started.vaultDraftBranch).toBe(`draft/${started.runId}`)
      runId = started.runId
      draftCommitId = started.vaultDraftCommitId!
    } finally {
      await srv1.close()
    }

    // Server #2: --vault-dir pointing directly at .spec-vault suffix
    const dotVaultDir = join(tempVaultWsDir, '.spec-vault')
    expect(existsSync(join(dotVaultDir, 'config.json'))).toBe(true)

    const studioStorage2 = createStudioStorage({ storagePath: dbPath })
    await studioStorage2.init()
    const dagRt2 = createProcedureDagRuntime({
      workspaceDirs: { 'agent-catalog': tempVaultWsDir },
      studioStorage: studioStorage2,
      agentBridge: mockBridge,
    })
    const srv2 = await startStudioHttpServer({
      port: 0,
      host: '127.0.0.1',
      storagePath: dbPath,
      studioStorage: studioStorage2,
      vaultDir: dotVaultDir,
      runtime: createSpecOpsStudioRuntime({
        workspaceDirs: { 'agent-catalog': tempVaultWsDir },
        studioStorage: studioStorage2,
      }),
      dagRuntime: dagRt2,
    })

    try {
      const checkRes = await fetch(`${srv2.baseUrl}/api/studio/runs/${runId}`)
      expect(checkRes.status).toBe(200)
      const checkJson = (await checkRes.json()) as {
        status: string
        vaultDraftCommitId?: string
      }
      expect(checkJson.status).toBe('suspended')
      expect(checkJson.vaultDraftCommitId).toBe(draftCommitId)

      const resumeRes = await fetch(
        `${srv2.baseUrl}/api/studio/procedures/runs/${encodeURIComponent(runId)}/resume`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            approved: true,
            commitToTarget: true,
            reviewerNote: 'Approve delegated architecture review post-restart',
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
      // preSuspendByStage was persisted & restored — delegate() must NOT run twice!
      expect(delegateInvocations).toBe(1)

      const vaultCheck = await openSpecVault({
        workspaceDir: tempVaultWsDir,
        vaultDir: dotVaultDir,
      })
      try {
        const mainCommit = await vaultCheck.store.getCommit(
          resumed.finalResult!.vaultCommitId! as `b3:${string}`,
        )
        expect(mainCommit).toBeTruthy()
        expect(mainCommit!.parents).toContain(draftCommitId)
        const verify = await vaultCheck.verifyIntegrity()
        expect(verify.ok).toBe(true)
        expect(verify.issues).toEqual([])
      } finally {
        await vaultCheck.close()
      }
    } finally {
      await srv2.close()
    }
  }, 120_000)

  it('recovers suspended authorDocument and SlotFillingProcedureRuntime stage runs across restart', async () => {
    const dbDir = makeTempDir('s6-other-runtimes-db-')
    const dbPath = join(dbDir, 'studio.db')
    const authorTargetDir = makeTempDir('s6-author-commit-')
    const stageWsDir = cloneWorkspaceToTemp(EVIDENCE_FLOW_GRAPH_DIR, 's6-stage-ws-')
    appendFileSync(
      join(stageWsDir, 'docs', 'flows', 'support-ticket-nodes.md'),
      [
        '',
        '### EFN-WEBHOOK-OUT — Outbound Webhook Boundary',
        '',
        '```yaml meta schema=ef-node',
        'id: EFN-WEBHOOK-OUT',
        'dslName: WebhookOut',
        'nodeKind: boundary',
        'status: active',
        'inPorts:',
        '  - summary',
        '```',
        '',
        '#### 역할 요약',
        '',
        '분류 요약 결과를 외부 웹훅으로 송신하는 출력 경계입니다.',
        '',
      ].join('\n'),
      'utf8',
    )
    appendFileSync(
      join(stageWsDir, 'docs', 'flows', 'support-ticket-edges.md'),
      [
        '',
        '### EFE-CLS-TO-WEBHOOK — Classifier to Webhook',
        '',
        '```yaml meta schema=ef-edge',
        'id: EFE-CLS-TO-WEBHOOK',
        'edgeKind: dataflow',
        'fromNode: EFN-CLASSIFIER',
        'fromPort: summary',
        'toNode: EFN-WEBHOOK-OUT',
        'toPort: summary',
        'transformOp: TBD',
        'status: draft',
        '```',
        '',
      ].join('\n'),
      'utf8',
    )
    const stageAdapter = new CachedCliMetaPlatformAdapter()
    stageAdapter.set({
      scope: { workspaceDir: stageWsDir },
      entityId: 'EFB-SUPPORT-PURPOSE',
      appends: ['targetNodes=EFN-WEBHOOK-OUT', 'targetEdges=EFE-CLS-TO-WEBHOOK'],
      dryRun: false,
      noVerify: true,
      noRecord: true,
    })

    const baseAuthorMd = readFileSync(
      join(SPEC_OPS_DIR, 'docs/specs/authoring-interface-spec.md'),
      'utf8',
    )
    const addedSection = [
      '### IF-009 — 작성 스냅샷 내보내기',
      '',
      '```yaml meta schema=interface-spec',
      'id: IF-009',
      'operationId: exportAuthoringSnapshot',
      'errorContract: ApiEnvelope<500>',
      'designRationale: 대용량 작성 항목과 메타데이터를 단일 JSON 스냅샷으로 일관되게 내보냅니다.',
      'slaMs: 800',
      '```',
      '',
      '#### 검증 시나리오',
      '',
      '- happy-path',
      '- snapshot-export',
      '',
      '#### 검증 메모',
      '',
      '800ms 이내에 직렬화됨을 검증합니다.',
    ].join('\n')

    const mockAuthorInvoker = async () => ({
      summary: 'Added IF-009',
      files: [
        {
          path: 'docs/specs/authoring-interface-spec.md',
          content: insertBeforeBacklinks(baseAuthorMd, addedSection),
        },
      ],
      usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 },
    })

    const storage1 = createStudioStorage({ storagePath: dbPath })
    await storage1.init()
    const srv1 = await startStudioHttpServer({
      port: 0,
      host: '127.0.0.1',
      storagePath: dbPath,
      studioStorage: storage1,
      runtime: createSpecOpsStudioRuntime({
        defaultQualityMode: 'cost-first',
        studioStorage: storage1,
        mockAuthorInvoker,
      }),
      procedureRuntime: createSlotFillingProcedureRuntime({
        workspaceDirs: { 'ef-stage': stageWsDir },
        studioStorage: storage1,
      }),
    })

    let authorRunId = ''
    let stageRunId = ''
    try {
      const authorSummary = await srv1.runtime.startAuthorRun({
        caseId: 'case-01-api-spec-add',
        maxRetries: 1,
        targetCommitDir: authorTargetDir,
      })
      expect(authorSummary.status).toBe('suspended')
      authorRunId = authorSummary.runId

      const stageStream = await fetch(`${srv1.baseUrl}/api/studio/stages/fill/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspace: 'ef-stage',
          stageId: 'stage-2-edges',
          mode: 'manual',
          commitToTarget: true,
          manualProposals: [
            {
              entityId: 'EFE-CLS-TO-WEBHOOK',
              frontmatterSets: [],
              sectionSets: [
                { path: 'transformOp', value: 'passthrough' },
                { path: 'status', value: 'active' },
              ],
              proseUpdates: [
                {
                  headingOrSlotId: 'edgeRationale',
                  content: '분류기 요약 출력 포트를 웹훅 송신 경계로 전달합니다.',
                  mode: 'replace',
                },
              ],
            },
          ],
        }),
      })
      expect(stageStream.status).toBe(200)
      const stageText = await stageStream.text()
      const stageMatch = stageText.match(/"runId"\s*:\s*"(proc-[^"]+)"/)
      expect(stageMatch?.[1]).toBeTruthy()
      stageRunId = stageMatch![1]!

      const stageDetail = (await (
        await fetch(`${srv1.baseUrl}/api/studio/runs/${stageRunId}`)
      ).json()) as { status: string }
      expect(stageDetail.status).toBe('suspended')
    } finally {
      await srv1.close()
    }

    const storage2 = createStudioStorage({ storagePath: dbPath })
    await storage2.init()
    const srv2 = await startStudioHttpServer({
      port: 0,
      host: '127.0.0.1',
      storagePath: dbPath,
      studioStorage: storage2,
      runtime: createSpecOpsStudioRuntime({
        defaultQualityMode: 'cost-first',
        studioStorage: storage2,
        mockAuthorInvoker,
      }),
      procedureRuntime: createSlotFillingProcedureRuntime({
        workspaceDirs: { 'ef-stage': stageWsDir },
        studioStorage: storage2,
      }),
    })

    try {
      const authorCheck = (await (
        await fetch(`${srv2.baseUrl}/api/studio/runs/${authorRunId}`)
      ).json()) as { status: string }
      expect(authorCheck.status).toBe('suspended')

      const authorResumed = (await (
        await fetch(`${srv2.baseUrl}/api/studio/runs/${authorRunId}/resume`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            approved: true,
            reviewerNote: 'Author approved post-restart',
            commitToTarget: true,
          }),
        })
      ).json()) as { status: string; committedFiles: string[] }
      expect(authorResumed.status).toBe('completed')
      expect(authorResumed.committedFiles).toEqual(['docs/specs/authoring-interface-spec.md'])
      expect(
        existsSync(join(authorTargetDir, 'docs/specs/authoring-interface-spec.md')),
      ).toBe(true)

      const stageCheck = (await (
        await fetch(`${srv2.baseUrl}/api/studio/runs/${stageRunId}`)
      ).json()) as { status: string }
      expect(stageCheck.status).toBe('suspended')

      const stageResumed = (await (
        await fetch(`${srv2.baseUrl}/api/studio/stages/runs/${stageRunId}/resume`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            approved: true,
            reviewerNote: 'Stage approved post-restart',
            commitToTarget: true,
          }),
        })
      ).json()) as {
        status: string
        finalResult?: { passed: boolean; committedFiles: string[] }
      }
      expect(stageResumed.status).toBe('completed')
      expect(stageResumed.finalResult?.passed).toBe(true)
      expect(stageResumed.finalResult?.committedFiles).toContain(
        'docs/flows/support-ticket-edges.md',
      )

      // Resuming already-completed author and stage runIds must return 409 Conflict
      const duplicateAuthorResumeRes = await fetch(
        `${srv2.baseUrl}/api/studio/runs/${authorRunId}/resume`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approved: true, commitToTarget: false }),
        },
      )
      expect(duplicateAuthorResumeRes.status).toBe(409)

      const duplicateStageResumeRes = await fetch(
        `${srv2.baseUrl}/api/studio/stages/runs/${stageRunId}/resume`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approved: true, commitToTarget: false }),
        },
      )
      expect(duplicateStageResumeRes.status).toBe(409)
    } finally {
      await srv2.close()
    }
  }, 120_000)

  it('parses CLI flags (--port, --host, --storage-path, --vault-dir) and obeys Zero-LangChain / Zero-execFileSync / Zero-@libsql/client', () => {
    expect(
      parseStudioServerCliArgs([
        '--port',
        '9090',
        '--host',
        '127.0.0.1',
        '--storage-path',
        '/tmp/s.db',
        '--vault-dir',
        '/tmp/ws/.spec-vault',
      ]),
    ).toEqual({
      port: 9090,
      host: '127.0.0.1',
      storagePath: '/tmp/s.db',
      vaultDir: '/tmp/ws/.spec-vault',
    })

    expect(
      parseStudioServerCliArgs([
        '--port=0',
        '--storage-path=/tmp/eq.db',
        '--vault-dir=/tmp/eq-ws',
      ]),
    ).toEqual({
      port: 0,
      host: '127.0.0.1',
      storagePath: '/tmp/eq.db',
      vaultDir: '/tmp/eq-ws',
    })

    const storageSource = readFileSync(
      resolve(import.meta.dirname, '../src/studio-storage.ts'),
      'utf8',
    )
    expect(storageSource).not.toMatch(/@langchain\//)
    expect(storageSource).not.toMatch(/\bexecFileSync\b/)
    expect(storageSource).not.toMatch(/@libsql\/client/)
  })
})
