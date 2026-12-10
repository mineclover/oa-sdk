import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { scanWorkspaceOpenSlots } from '../src/open-slot-scanner.js'
import {
  exportProcedureBlueprintJsonSchema,
  loadProcedureBlueprint,
  type ProcedureBlueprint,
  validateProcedureBlueprint,
} from '../src/procedure-blueprint.js'
import { inspectWorkspaceRecipes, runPlatformMetaCli } from '../src/recipe-studio.js'
import {
  applySlotFillProposal,
  AxisAOwnershipError,
  createSlotFillingProcedureRuntime,
} from '../src/slot-filler-workflow.js'
import { createStudioFetchHandler } from '../src/studio-server.js'
import {
  createSpecOpsStudioRuntime,
  EVIDENCE_FLOW_GRAPH_DIR,
} from '../src/studio-workflows.js'

const tempRoots: string[] = []

function cloneEvidenceFlowGraphToTemp(): string {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ef-slot-test-'))
  tempRoots.push(tempRoot)
  const dir = join(tempRoot, basename(EVIDENCE_FLOW_GRAPH_DIR))
  cpSync(EVIDENCE_FLOW_GRAPH_DIR, dir, {
    recursive: true,
    filter: (src) => {
      const name = basename(src)
      return name !== '.env' && !name.startsWith('.env.') && name !== '.change-manager'
    },
  })
  return dir
}

function extractSectionSlice(markdown: string, headingPrefix: string): string {
  const startIdx = markdown.indexOf(headingPrefix)
  if (startIdx < 0) {
    throw new Error(`Missing heading '${headingPrefix}'`)
  }
  const nextHeadingIdx = markdown.indexOf('\n### ', startIdx + headingPrefix.length)
  return nextHeadingIdx < 0 ? markdown.slice(startIdx) : markdown.slice(startIdx, nextHeadingIdx)
}

function bindFixtureIdsToEvidence(
  wsDir: string,
  ids: { readonly nodeId?: string; readonly edgeId?: string },
) {
  const args = [
    'set',
    '--root',
    join(wsDir, 'docs'),
    '--schemas-dir',
    join(wsDir, 'schemas'),
    '--domain-profile',
    join(wsDir, 'config', 'profile.json'),
    '--id',
    'EFB-SUPPORT-PURPOSE',
  ]
  if (ids.nodeId) args.push('--append', `targetNodes=${ids.nodeId}`)
  if (ids.edgeId) args.push('--append', `targetEdges=${ids.edgeId}`)
  args.push('--apply', '--no-verify', '--no-record', '--json')
  const res = runPlatformMetaCli(args, wsDir)
  if (!res.ok) {
    throw new Error(`Failed binding fixture IDs: ${res.errorMessage ?? res.stderr}`)
  }
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Slot-Filling Procedure Engine Core (md-meta-procedure-blueprint/v1)', () => {
  it('validates procedure blueprint DAG topology and matches canonical JSON Schema 2020-12', () => {
    const blueprintPath = join(
      EVIDENCE_FLOW_GRAPH_DIR,
      'blueprints',
      'evidence-flow-procedure.procedure.json',
    )
    const blueprint = loadProcedureBlueprint(blueprintPath)
    const catalog = inspectWorkspaceRecipes(EVIDENCE_FLOW_GRAPH_DIR)
    const validation = validateProcedureBlueprint(blueprint, catalog)

    expect(validation.valid).toBe(true)
    expect(validation.cycleStageIds).toEqual([])
    expect(validation.sortedStageIds).toEqual([
      'stage-1-nodes',
      'stage-2-edges',
      'stage-3-stores',
      'stage-4-evidence',
    ])
    expect(validation.diagnostics.filter((d) => d.severity === 'error')).toHaveLength(0)

    // Cycle & unknown dependency detection
    const cyclic: ProcedureBlueprint = {
      ...blueprint,
      stages: [
        { ...blueprint.stages[0]!, id: 's1', dependsOn: ['s2'] },
        { ...blueprint.stages[1]!, id: 's2', dependsOn: ['s1'] },
      ],
    }
    const cyclicResult = validateProcedureBlueprint(cyclic)
    expect(cyclicResult.valid).toBe(false)
    expect(cyclicResult.diagnostics.some((d) => d.code === 'DEPENDENCY_CYCLE')).toBe(true)

    const unknownDep: ProcedureBlueprint = {
      ...blueprint,
      stages: [{ ...blueprint.stages[0]!, id: 's1', dependsOn: ['ghost-stage'] }],
    }
    const unknownDepResult = validateProcedureBlueprint(unknownDep)
    expect(unknownDepResult.valid).toBe(false)
    expect(unknownDepResult.diagnostics.some((d) => d.code === 'UNKNOWN_DEPENDENCY')).toBe(true)

    // Generated JSON schema matches committed artifact
    const exported = exportProcedureBlueprintJsonSchema()
    expect(exported.$schema).toContain('2020-12')
    const committedSchemaPath = join(
      import.meta.dirname,
      '../schemas/procedure-blueprint.v1.schema.json',
    )
    const committed = JSON.parse(readFileSync(committedSchemaPath, 'utf8')) as Record<string, unknown>
    expect(committed).toEqual(exported)
  })

  it('scans open/placeholder/broken-ref/prose slots, populates candidateTargets, and enforces Axis A guard', () => {
    const wsDir = cloneEvidenceFlowGraphToTemp()
    const blueprint = loadProcedureBlueprint(
      join(wsDir, 'blueprints', 'evidence-flow-procedure.procedure.json'),
    )

    appendFileSync(
      join(wsDir, 'docs', 'flows', 'support-ticket-nodes.md'),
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
      join(wsDir, 'docs', 'flows', 'support-ticket-edges.md'),
      [
        '',
        '### EFE-CLS-TO-WEBHOOK — Classifier to Webhook',
        '',
        '```yaml meta schema=ef-edge',
        'id: EFE-CLS-TO-WEBHOOK',
        'edgeKind: dataflow',
        'fromNode: EFN-NONEXISTENT-999',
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

    const nodeScan = scanWorkspaceOpenSlots({
      workspaceDir: wsDir,
      blueprint,
      stageId: 'stage-1-nodes',
    })
    const webhookEntity = nodeScan.entities.find((e) => e.entityId === 'EFN-WEBHOOK-OUT')
    expect(webhookEntity).toBeDefined()
    expect(webhookEntity!.headingOwnedPaths).toContain('roleSummary')
    expect(
      webhookEntity!.openSlots.find((s) => s.kind === 'section' && s.pathOrSlotId === 'roleSummary'),
    ).toBeUndefined()
    expect(
      webhookEntity!.openSlots.find((s) => s.kind === 'section' && s.pathOrSlotId === 'dslName')
        ?.reason,
    ).toBe('placeholder')
    expect(
      webhookEntity!.openSlots.find((s) => s.kind === 'prose' && s.pathOrSlotId === 'roleSummary')
        ?.reason,
    ).toBe('uncollected')

    const edgeScan = scanWorkspaceOpenSlots({
      workspaceDir: wsDir,
      blueprint,
      stageId: 'stage-2-edges',
    })
    const webhookEdge = edgeScan.entities.find((e) => e.entityId === 'EFE-CLS-TO-WEBHOOK')
    expect(webhookEdge).toBeDefined()
    const fromNodeSlot = webhookEdge!.openSlots.find(
      (s) => s.kind === 'section' && s.pathOrSlotId === 'fromNode',
    )
    expect(fromNodeSlot?.reason).toBe('broken-ref')
    const candidateIds = (fromNodeSlot?.candidateTargets ?? []).map((c) => c.id)
    expect(candidateIds).toContain('EFN-CLASSIFIER')
    expect(candidateIds).toContain('EFN-WEBHOOK-OUT')
    expect(
      webhookEdge!.openSlots.find((s) => s.kind === 'section' && s.pathOrSlotId === 'transformOp')
        ?.reason,
    ).toBe('placeholder')
    expect(
      webhookEdge!.openSlots.find((s) => s.kind === 'prose' && s.pathOrSlotId === 'edgeRationale')
        ?.reason,
    ).toBe('uncollected')

    // Axis A guard blocks mutating heading-owned field via sectionSets
    expect(() =>
      applySlotFillProposal({
        workspaceDir: wsDir,
        blueprint,
        entitySnapshot: webhookEntity,
        proposal: {
          entityId: 'EFN-WEBHOOK-OUT',
          frontmatterSets: [],
          sectionSets: [{ path: 'roleSummary', value: 'Should fail Axis A check' }],
          proseUpdates: [],
        },
        dryRun: true,
      }),
    ).toThrow(AxisAOwnershipError)
  })

  it('executes Mastra .dountil() escalation, HITL suspend/resume commit, and preserves unrelated sections', async () => {
    const wsDir = cloneEvidenceFlowGraphToTemp()
    const nodesPath = join(wsDir, 'docs', 'flows', 'support-ticket-nodes.md')
    const edgesPath = join(wsDir, 'docs', 'flows', 'support-ticket-edges.md')

    // Valid completed node EFN-WEBHOOK-OUT so stage-1-nodes has 0 open slots
    appendFileSync(
      nodesPath,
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
        '분류 요약 결과를 외부 웹훅 엔드포인트로 전송하는 송신 경계입니다.',
        '',
      ].join('\n'),
      'utf8',
    )

    // Skeleton edge EFE-CLS-TO-WEBHOOK with broken fromNode, TBD transformOp, missing edgeRationale
    appendFileSync(
      edgesPath,
      [
        '',
        '### EFE-CLS-TO-WEBHOOK — Classifier to Webhook',
        '',
        '```yaml meta schema=ef-edge',
        'id: EFE-CLS-TO-WEBHOOK',
        'edgeKind: dataflow',
        'fromNode: EFN-NONEXISTENT-999',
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
    bindFixtureIdsToEvidence(wsDir, {
      nodeId: 'EFN-WEBHOOK-OUT',
      edgeId: 'EFE-CLS-TO-WEBHOOK',
    })

    const unrelatedBefore = extractSectionSlice(
      readFileSync(edgesPath, 'utf8'),
      '### EFE-TICKET-TO-CLS — Ingress to Classifier',
    )

    const seenModels: string[] = []
    const procRuntime = createSlotFillingProcedureRuntime({
      workspaceDirs: { 'evidence-flow-graph': wsDir },
      defaultQualityMode: 'cost-first',
      mockSlotFiller: ({ attempt, model }) => {
        seenModels.push(model)
        if (attempt === 1) {
          // Attempt 1 leaves fromNode invalid -> forces .dountil() escalation to gpt-6.1-terra
          return {
            model,
            durationMs: 12,
            batchProposal: {
              stageId: 'stage-2-edges',
              proposals: [
                {
                  entityId: 'EFE-CLS-TO-WEBHOOK',
                  frontmatterSets: [],
                  sectionSets: [
                    { path: 'fromNode', value: 'EFN-STILL-MISSING' },
                    { path: 'transformOp', value: 'passthrough' },
                  ],
                  proseUpdates: [
                    {
                      headingOrSlotId: 'edgeRationale',
                      content: '분류기 요약 출력 포트를 웹훅 송신 경계로 연결합니다.',
                      mode: 'replace',
                    },
                  ],
                },
              ],
            },
          }
        }
        return {
          model,
          durationMs: 18,
          batchProposal: {
            stageId: 'stage-2-edges',
            proposals: [
              {
                entityId: 'EFE-CLS-TO-WEBHOOK',
                frontmatterSets: [],
                sectionSets: [
                  { path: 'fromNode', value: 'EFN-CLASSIFIER' },
                  { path: 'transformOp', value: 'passthrough' },
                  { path: 'status', value: 'active' },
                ],
                proseUpdates: [
                  {
                    headingOrSlotId: 'edgeRationale',
                    content: '분류기의 summary 출력을 웹훅 송신 경계 입력 포트로 전달합니다.',
                    mode: 'replace',
                  },
                ],
              },
            ],
          },
        }
      },
    })

    const run = await procRuntime.startStageFill({
      workspace: 'evidence-flow-graph',
      stageId: 'stage-2-edges',
      commitToTarget: true,
    })

    expect(run.status).toBe('suspended')
    expect(seenModels).toEqual(['gpt-6-luna', 'gpt-6.1-terra'])
    expect(run.suspendPayload).toBeDefined()
    expect(run.suspendPayload!.passed).toBe(true)
    expect(run.suspendPayload!.remainingOpenSlots).toBe(0)
    expect(run.suspendPayload!.attempts).toHaveLength(2)

    const resumed = await procRuntime.resumeStageRun(run.runId, {
      approved: true,
      commitToTarget: true,
      reviewerNote: 'Verified edge wiring',
    })
    expect(resumed.status).toBe('completed')
    expect(resumed.finalResult?.approved).toBe(true)
    expect(resumed.finalResult?.committedFiles).toContain('docs/flows/support-ticket-edges.md')

    // Post-commit verification: 0 open slots, Missing-Link gate passes, unrelated section untouched
    const postScan = procRuntime.scanOpenSlots({
      workspace: 'evidence-flow-graph',
      stageId: 'stage-2-edges',
    })
    expect(postScan.totalOpenSlots).toBe(0)
    expect(postScan.missingLinkReport?.passed).toBe(true)

    const unrelatedAfter = extractSectionSlice(
      readFileSync(edgesPath, 'utf8'),
      '### EFE-TICKET-TO-CLS — Ingress to Classifier',
    )
    expect(unrelatedAfter).toBe(unrelatedBefore)
  })

  it('supports manual form fill via Studio HTTP API (/api/studio/procedures, /slots, /stages/fill/stream)', async () => {
    const wsDir = cloneEvidenceFlowGraphToTemp()
    const nodesPath = join(wsDir, 'docs', 'flows', 'support-ticket-nodes.md')
    const edgesPath = join(wsDir, 'docs', 'flows', 'support-ticket-edges.md')

    // Skeleton node + valid edge connecting Classifier -> WebhookOut so ef-graph-semantics passes after node fill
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
        '분류기 요약 출력 포트를 웹훅 송신 경계 입력으로 배선합니다.',
        '',
      ].join('\n'),
      'utf8',
    )
    bindFixtureIdsToEvidence(wsDir, {
      nodeId: 'EFN-WEBHOOK-OUT',
      edgeId: 'EFE-CLS-TO-WEBHOOK',
    })

    const studioRuntime = createSpecOpsStudioRuntime({ defaultQualityMode: 'cost-first' })
    const procRuntime = createSlotFillingProcedureRuntime({
      workspaceDirs: { 'test-ef': wsDir },
      defaultQualityMode: 'cost-first',
    })
    const handler = createStudioFetchHandler(studioRuntime, { procedureRuntime: procRuntime })

    const procRes = await handler(
      new Request('http://studio.local/api/studio/procedures?workspace=test-ef'),
    )
    expect(procRes.status).toBe(200)
    const procJson = (await procRes.json()) as {
      workspace: string
      procedures: { blueprint: { id: string }; validation: { valid: boolean } }[]
    }
    expect(procJson.procedures[0]?.blueprint.id).toBe('evidence-flow-procedure')
    expect(procJson.procedures[0]?.validation.valid).toBe(true)

    const slotsRes = await handler(
      new Request(
        'http://studio.local/api/studio/slots?workspace=test-ef&stageId=stage-1-nodes',
      ),
    )
    expect(slotsRes.status).toBe(200)
    const slotsJson = (await slotsRes.json()) as {
      totalOpenSlots: number
      openSlots: { entityId: string; pathOrSlotId: string }[]
    }
    expect(slotsJson.totalOpenSlots).toBeGreaterThan(0)
    expect(
      slotsJson.openSlots.some(
        (s) => s.entityId === 'EFN-WEBHOOK-OUT' && s.pathOrSlotId === 'dslName',
      ),
    ).toBe(true)

    const streamRes = await handler(
      new Request('http://studio.local/api/studio/stages/fill/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspace: 'test-ef',
          stageId: 'stage-1-nodes',
          mode: 'manual',
          commitToTarget: true,
          manualProposals: [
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
                  content: '분류 요약 페이로드를 외부 웹훅으로 송신하는 출력 경계입니다.',
                  mode: 'replace',
                },
              ],
            },
          ],
        }),
      }),
    )
    expect(streamRes.status).toBe(200)
    const sseBody = await streamRes.text()
    expect(sseBody).toContain('slot-scan')
    expect(sseBody).toContain('proposals-applied')
    expect(sseBody).toContain('slot-verify')
    expect(sseBody).toContain('run-completed')

    const postSlotsRes = await handler(
      new Request(
        'http://studio.local/api/studio/slots?workspace=test-ef&stageId=stage-1-nodes',
      ),
    )
    const postSlotsJson = (await postSlotsRes.json()) as { totalOpenSlots: number }
    expect(postSlotsJson.totalOpenSlots).toBe(0)
  })
})
