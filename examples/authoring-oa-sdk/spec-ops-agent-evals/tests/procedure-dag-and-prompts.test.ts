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
import { CachedCliMetaPlatformAdapter } from '../src/meta-platform-adapter.js'
import { scanWorkspaceOpenSlots } from '../src/open-slot-scanner.js'
import {
  computeTopologicalStrata,
  type ProcedureBlueprint,
  validateProcedureBlueprint,
} from '../src/procedure-blueprint.js'
import {
  compileProcedureToMastraWorkflow,
  createProcedureDagRuntime,
} from '../src/procedure-dag-compiler.js'
import { buildLayeredAuthoringPrompt } from '../src/prompt-architecture.js'
import {
  CORE_MD_META_PROMPT_PACK,
  createDefaultPromptPackRegistry,
  exportPromptPackJsonSchema,
  PROMPT_PACK_FORMAT,
  PromptPackRegistry,
} from '../src/prompt-pack.js'
import { inspectWorkspaceRecipes, resolveRecipeForRequest } from '../src/recipe-studio.js'
import {
  buildSlotFillPromptMessages,
  createSlotFillingProcedureRuntime,
} from '../src/slot-filler-workflow.js'
import { createStudioFetchHandler } from '../src/studio-server.js'
import {
  createSpecOpsStudioRuntime,
  EVIDENCE_FLOW_GRAPH_DIR,
} from '../src/studio-workflows.js'

const tempRoots: string[] = []

function cloneEvidenceFlowGraphToTemp(): string {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ef-dag-test-'))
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
  if (startIdx < 0) throw new Error(`Missing heading '${headingPrefix}'`)
  const nextHeadingIdx = markdown.indexOf('\n### ', startIdx + headingPrefix.length)
  return nextHeadingIdx < 0 ? markdown.slice(startIdx) : markdown.slice(startIdx, nextHeadingIdx)
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('PromptPack Sharing & Upstream Mastra Multi-Stage DAG Compiler', () => {
  it('resolves PromptPack inheritance, variable interpolation, cycle detection, and canonical JSON Schema 2020-12', () => {
    const registry = createDefaultPromptPackRegistry(EVIDENCE_FLOW_GRAPH_DIR)
    const packs = registry.listPacks().map((p) => p.id)
    expect(packs).toEqual(['core-md-meta-pack', 'evidence-flow-prompts'])

    const resolved = registry.resolvePack('evidence-flow-prompts')
    expect(resolved.inheritanceChain).toEqual(['core-md-meta-pack', 'evidence-flow-prompts'])
    expect(resolved.fragmentsById.has('axis-a-ownership')).toBe(true)
    expect(resolved.fragmentsById.has('ef-port-contract-discipline')).toBe(true)

    const compiled = registry.compilePromptSet({
      ref: {
        packId: 'evidence-flow-prompts',
        templateId: 'slot-fill-patch',
        variables: { domainTag: 'ef-graph' },
      },
      body: 'Target body for {{domainTag}}',
      remediationFeedback: 'Fix broken ref X',
    })
    expect(compiled.appliedFragmentIds).toContain('axis-a-ownership')
    expect(compiled.appliedFragmentIds).toContain('ef-port-contract-discipline')
    expect(compiled.system).toContain('AXIS A OWNERSHIP')
    expect(compiled.system).toContain('EVIDENCE FLOW PORT & BINDING DISCIPLINE')
    expect(compiled.messages).toHaveLength(1)
    expect(compiled.messages[0]!.role).toBe('user')
    expect(String(compiled.messages[0]!.content)).toContain('Target body for ef-graph')
    expect(String(compiled.messages[0]!.content)).toContain('Fix broken ref X')

    // Cycle detection
    const badReg = new PromptPackRegistry()
    badReg.register({ ...CORE_MD_META_PROMPT_PACK, id: 'p1', extendsPackId: 'p2' })
    badReg.register({ ...CORE_MD_META_PROMPT_PACK, id: 'p2', extendsPackId: 'p1' })
    expect(() => badReg.resolvePack('p1')).toThrow(/Circular PromptPack inheritance/)

    // JSON Schema 2020-12 export matches committed schema file
    const exported = exportPromptPackJsonSchema()
    expect(exported.$schema).toContain('2020-12')
    expect(exported.title).toBe(PROMPT_PACK_FORMAT)
    const committedPath = join(import.meta.dirname, '../schemas/prompt-pack.v1.schema.json')
    const committed = JSON.parse(readFileSync(committedPath, 'utf8')) as Record<string, unknown>
    expect(committed).toEqual(exported)
  })

  it('shares identical core PromptPack invariants across full-document and slot-fill workflows with zero LangChain types', () => {
    const registry = createDefaultPromptPackRegistry(EVIDENCE_FLOW_GRAPH_DIR)
    const catalog = inspectWorkspaceRecipes(EVIDENCE_FLOW_GRAPH_DIR)
    const bundle = resolveRecipeForRequest(catalog, { recipeId: 'ef-node' })

    const fullDocPrompt = buildLayeredAuthoringPrompt({
      taskId: 'share-test-1',
      title: 'Full Document Prompt',
      prompt: 'Describe node X',
      workspaceDir: EVIDENCE_FLOW_GRAPH_DIR,
      contextFiles: ['docs/flows/support-ticket-nodes.md'],
      recipeBundle: bundle,
      promptRegistry: registry,
    })

    const scan = scanWorkspaceOpenSlots({ workspaceDir: EVIDENCE_FLOW_GRAPH_DIR })
    const slotFillPrompt = buildSlotFillPromptMessages({
      blueprint: {
        format: 'md-meta-procedure-blueprint/v1',
        id: 'bp-share',
        version: '1.0.0',
        title: 'Share',
        description: 'Share',
        platform: {
          platformId: 'evidence-flow-graph',
          platformKind: 'evidence-flow-graph',
          docsSubdir: 'docs',
          profileRelPath: 'config/profile.json',
          schemasRelPath: 'schemas',
          authoringMode: 'hybrid',
          exportTargets: [],
        },
        promptPackId: 'core-md-meta-pack',
        stages: [
          {
            id: 's1',
            title: 'Nodes',
            description: 'Nodes',
            order: 1,
            dependsOn: [],
            targetRecipes: ['ef-node'],
            requiredSlots: { frontmatterPaths: [], sectionPaths: [], proseSlots: [] },
            contextSlice: {
              includeUpstreamEntities: false,
              includeSchemaSummary: true,
              maxUpstreamEntities: 10,
              upstreamFieldPaths: ['identity'],
            },
            approvalGate: 'auto',
            qualityTier: 'cost-first',
            maxEscalationAttempts: 2,
          },
        ],
      },
      stage: {
        id: 's1',
        title: 'Nodes',
        description: 'Nodes',
        order: 1,
        dependsOn: [],
        targetRecipes: ['ef-node'],
        requiredSlots: { frontmatterPaths: [], sectionPaths: [], proseSlots: [] },
        contextSlice: {
          includeUpstreamEntities: false,
          includeSchemaSummary: true,
          maxUpstreamEntities: 10,
          upstreamFieldPaths: ['identity'],
        },
        approvalGate: 'auto',
        qualityTier: 'cost-first',
        maxEscalationAttempts: 2,
      },
      upstreamContext: {
        stage: {
          id: 's1',
          title: 'Nodes',
          description: 'Nodes',
          order: 1,
          dependsOn: [],
          targetRecipes: ['ef-node'],
          requiredSlots: { frontmatterPaths: [], sectionPaths: [], proseSlots: [] },
          contextSlice: {
            includeUpstreamEntities: false,
            includeSchemaSummary: true,
            maxUpstreamEntities: 10,
            upstreamFieldPaths: ['identity'],
          },
          approvalGate: 'auto',
          qualityTier: 'cost-first',
          maxEscalationAttempts: 2,
        },
        ancestorStageIds: [],
        upstreamEntities: [],
        stageSchemas: [],
        idsByRecipe: scan.idsByRecipe,
      },
      targetEntities: scan.entities.slice(0, 1),
      attempt: 1,
      workspaceDir: EVIDENCE_FLOW_GRAPH_DIR,
      promptRegistry: registry,
    })

    const axisAText = CORE_MD_META_PROMPT_PACK.fragments.find(
      (f) => f.id === 'axis-a-ownership',
    )!.content
    const groundingText = CORE_MD_META_PROMPT_PACK.fragments.find(
      (f) => f.id === 'section-ref-grounding',
    )!.content

    expect(fullDocPrompt.system).toContain(axisAText)
    expect(slotFillPrompt.system).toContain(axisAText)
    expect(fullDocPrompt.system).toContain(groundingText)
    expect(slotFillPrompt.system).toContain(groundingText)

    // Pure AI SDK ModelMessage (no LangChain .getType method)
    expect('getType' in fullDocPrompt.messages[0]!).toBe(false)
    expect('getType' in slotFillPrompt.messages[0]!).toBe(false)
  })

  it('caches repeated workspace reads in CachedCliMetaPlatformAdapter and invalidates on set/prose', () => {
    const wsDir = cloneEvidenceFlowGraphToTemp()
    const adapter = new CachedCliMetaPlatformAdapter()

    const s1 = scanWorkspaceOpenSlots({ workspaceDir: wsDir, adapter })
    const s2 = scanWorkspaceOpenSlots({ workspaceDir: wsDir, adapter })
    expect(s1.totalRecords).toBe(s2.totalRecords)
    // First scan triggers 5 cache misses (query, headings, 2x check, 2x graph -> 6), second scan hits all!
    expect(adapter.stats.misses).toBeGreaterThanOrEqual(4)
    expect(adapter.stats.hits).toBeGreaterThanOrEqual(4)
    expect(adapter.stats.invalidations).toBe(0)

    const drySet = adapter.set({
      scope: { workspaceDir: wsDir },
      entityId: 'EFN-START',
      sets: ['status=active'],
      dryRun: true,
      noVerify: true,
      noRecord: true,
    })
    expect(drySet.ok).toBe(true)
    expect(adapter.stats.invalidations).toBe(0)

    const liveSet = adapter.set({
      scope: { workspaceDir: wsDir },
      entityId: 'EFN-START',
      sets: ['status=active'],
      dryRun: false,
      noVerify: true,
      noRecord: true,
    })
    expect(liveSet.ok).toBe(true)
    expect(adapter.stats.invalidations).toBe(1)

    const prevMisses = adapter.stats.misses
    scanWorkspaceOpenSlots({ workspaceDir: wsDir, adapter })
    expect(adapter.stats.misses).toBeGreaterThan(prevMisses)
  })

  it('compiles and executes a diamond Mastra DAG (.then -> .parallel with HITL suspend/resume -> .branch skip) and commits atomically', async () => {
    const wsDir = cloneEvidenceFlowGraphToTemp()
    const adapter = new CachedCliMetaPlatformAdapter()
    const nodesPath = join(wsDir, 'docs', 'flows', 'support-ticket-nodes.md')
    const edgesPath = join(wsDir, 'docs', 'flows', 'support-ticket-edges.md')
    const storesPath = join(wsDir, 'docs', 'flows', 'support-ticket-fsm-store.md')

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
    appendFileSync(
      storesPath,
      [
        '',
        '### EFS-WEBHOOK-STATE — Webhook Delivery Register',
        '',
        '```yaml meta schema=ef-store-fsm',
        'id: EFS-WEBHOOK-STATE',
        'storeKind: register',
        'scope: session',
        'ownerNode: EFN-NONEXISTENT-999',
        'initialState: pending',
        'states:',
        '  - pending',
        '  - delivered',
        'finalStates:',
        '  - delivered',
        'allowedTransitions:',
        '  - pending->delivered',
        'status: draft',
        '```',
        '',
      ].join('\n'),
      'utf8',
    )

    const bindRes = adapter.set({
      scope: { workspaceDir: wsDir },
      entityId: 'EFB-SUPPORT-PURPOSE',
      appends: [
        'targetNodes=EFN-WEBHOOK-OUT',
        'targetNodes=EFS-WEBHOOK-STATE',
        'targetEdges=EFE-CLS-TO-WEBHOOK',
      ],
      dryRun: false,
      noVerify: true,
      noRecord: true,
    })
    expect(bindRes.ok).toBe(true)

    const unrelatedBefore = extractSectionSlice(
      readFileSync(edgesPath, 'utf8'),
      '### EFE-TICKET-TO-CLS — Ingress to Classifier',
    )

    const diamondBlueprint: ProcedureBlueprint = {
      format: 'md-meta-procedure-blueprint/v1',
      id: 'ef-diamond-dag',
      version: '1.0.0',
      title: 'Diamond Procedure DAG',
      description: 'Tests .then -> .parallel([hitl, auto]) -> .branch skip',
      platform: {
        platformId: 'evidence-flow-graph',
        platformKind: 'evidence-flow-graph',
        docsSubdir: 'docs',
        profileRelPath: 'config/profile.json',
        schemasRelPath: 'schemas',
        authoringMode: 'hybrid',
        exportTargets: [],
      },
      promptPackId: 'evidence-flow-prompts',
      defaultPromptRef: {
        packId: 'evidence-flow-prompts',
        templateId: 'slot-fill-patch',
      },
      stages: [
        {
          id: 'stage-1-nodes',
          title: 'Nodes',
          description: 'Node slots',
          order: 1,
          dependsOn: [],
          targetRecipes: ['ef-node'],
          requiredSlots: {
            frontmatterPaths: ['flowModule', 'owner'],
            sectionPaths: ['id', 'dslName', 'nodeKind', 'status'],
            proseSlots: ['roleSummary'],
          },
          contextSlice: {
            includeUpstreamEntities: false,
            includeSchemaSummary: true,
            maxUpstreamEntities: 10,
            upstreamFieldPaths: ['identity'],
          },
          approvalGate: 'auto',
          qualityTier: 'cost-first',
          maxEscalationAttempts: 2,
        },
        {
          id: 'stage-2a-edges',
          title: 'Edges (HITL)',
          description: 'Edge slots',
          order: 2,
          dependsOn: ['stage-1-nodes'],
          targetRecipes: ['ef-edge'],
          requiredSlots: {
            frontmatterPaths: ['flowModule', 'owner'],
            sectionPaths: ['id', 'edgeKind', 'fromNode', 'fromPort', 'toNode', 'toPort', 'transformOp', 'status'],
            proseSlots: ['edgeRationale'],
          },
          contextSlice: {
            includeUpstreamEntities: true,
            includeSchemaSummary: true,
            maxUpstreamEntities: 16,
            upstreamFieldPaths: ['identity', 'inPorts', 'outPorts'],
          },
          approvalGate: 'hitl',
          qualityTier: 'cost-first',
          maxEscalationAttempts: 2,
        },
        {
          id: 'stage-2b-stores',
          title: 'Stores (Auto, Parallel)',
          description: 'Store/FSM slots',
          order: 3,
          dependsOn: ['stage-1-nodes'],
          targetRecipes: ['ef-store-fsm'],
          requiredSlots: {
            frontmatterPaths: ['flowModule', 'owner'],
            sectionPaths: ['id', 'storeKind', 'scope', 'ownerNode', 'status'],
            proseSlots: ['stateInvariants'],
          },
          contextSlice: {
            includeUpstreamEntities: true,
            includeSchemaSummary: true,
            maxUpstreamEntities: 16,
            upstreamFieldPaths: ['identity', 'nodeKind'],
          },
          approvalGate: 'auto',
          qualityTier: 'cost-first',
          maxEscalationAttempts: 2,
        },
        {
          id: 'stage-3-evidence',
          title: 'Evidence (Conditional Skip)',
          description: 'Skipped via .branch() when zero open slots',
          order: 4,
          dependsOn: ['stage-2a-edges', 'stage-2b-stores'],
          targetRecipes: ['ef-evidence-binding'],
          requiredSlots: {
            frontmatterPaths: ['flowModule', 'owner'],
            sectionPaths: ['id', 'bindingKind', 'targetNodes', 'sourceArtifact', 'assuranceLevel', 'verdict', 'status'],
            proseSlots: ['scenariosList'],
          },
          contextSlice: {
            includeUpstreamEntities: true,
            includeSchemaSummary: true,
            maxUpstreamEntities: 16,
            upstreamFieldPaths: ['identity'],
          },
          approvalGate: 'auto',
          qualityTier: 'cost-first',
          maxEscalationAttempts: 2,
          condition: {
            skipIfZeroOpenSlots: true,
          },
        },
      ],
    }

    const validation = validateProcedureBlueprint(diamondBlueprint, inspectWorkspaceRecipes(wsDir))
    expect(validation.valid).toBe(true)
    expect(computeTopologicalStrata(diamondBlueprint)).toEqual([
      ['stage-1-nodes'],
      ['stage-2a-edges', 'stage-2b-stores'],
      ['stage-3-evidence'],
    ])

    const compiled = compileProcedureToMastraWorkflow({ blueprint: diamondBlueprint })
    expect(compiled.strata).toHaveLength(3)

    const executedStages: string[] = []
    const dagRuntime = createProcedureDagRuntime({
      adapter,
      workspaceDirs: { 'evidence-flow-graph': wsDir },
      mockSlotFiller: ({ stageId, system, messages }) => {
        executedStages.push(stageId)
        // Confirm inherited evidence-flow prompt fragment is present in every stage
        expect(system).toContain('EVIDENCE FLOW PORT & BINDING DISCIPLINE')
        expect(messages.length).toBe(1)

        if (stageId === 'stage-1-nodes') {
          return {
            model: 'gpt-6-luna',
            durationMs: 5,
            batchProposal: {
              stageId,
              proposals: [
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
                      content: '외부 웹훅 엔드포인트로 요약을 전송하는 경계 노드입니다.',
                      mode: 'replace',
                    },
                  ],
                },
              ],
            },
          }
        }
        if (stageId === 'stage-2a-edges') {
          return {
            model: 'gpt-6-luna',
            durationMs: 6,
            batchProposal: {
              stageId,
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
                      content: '분류기의 요약 출력을 웹훅 경계 입력으로 배선합니다.',
                      mode: 'replace',
                    },
                  ],
                },
              ],
            },
          }
        }
        if (stageId === 'stage-2b-stores') {
          return {
            model: 'gpt-6-luna',
            durationMs: 6,
            batchProposal: {
              stageId,
              proposals: [
                {
                  entityId: 'EFS-WEBHOOK-STATE',
                  frontmatterSets: [],
                  sectionSets: [
                    { path: 'ownerNode', value: 'EFN-WEBHOOK-OUT' },
                    { path: 'status', value: 'active' },
                  ],
                  proseUpdates: [
                    {
                      headingOrSlotId: 'stateInvariants',
                      content: '- `pending` 상태에서 성공 응답 수신 후에만 `delivered`로 전이합니다.',
                      mode: 'replace',
                    },
                  ],
                },
              ],
            },
          }
        }
        throw new Error(`Unexpected stage execution '${stageId}'`)
      },
    })

    const run = await dagRuntime.startProcedureDag({
      workspace: 'evidence-flow-graph',
      blueprint: diamondBlueprint,
      commitToTarget: true,
    })

    expect(run.status).toBe('suspended')
    expect(run.suspendedStepPath).toEqual(['stage-2a-edges'])
    expect(run.suspendPayload?.stageId).toBe('stage-2a-edges')
    expect(run.suspendPayload?.passed).toBe(true)
    expect(run.suspendPayload?.remainingOpenSlots).toBe(0)
    // Both parallel branches & stage 1 executed before HITL pause
    expect(executedStages).toContain('stage-1-nodes')
    expect(executedStages).toContain('stage-2a-edges')
    expect(executedStages).toContain('stage-2b-stores')

    const resumed = await dagRuntime.resumeProcedureDag(run.runId, {
      approved: true,
      commitToTarget: true,
      reviewerNote: 'Approve parallel edge + store DAG',
    })
    expect(resumed.status).toBe('completed')
    expect(resumed.finalResult?.passed).toBe(true)
    expect(resumed.finalResult?.completedStageIds).toEqual([
      'stage-1-nodes',
      'stage-2a-edges',
      'stage-2b-stores',
    ])
    expect(resumed.finalResult?.skippedStageIds).toEqual(['stage-3-evidence'])
    expect(resumed.finalResult?.committedFiles).toEqual([
      'docs/flows/support-ticket-edges.md',
      'docs/flows/support-ticket-fsm-store.md',
      'docs/flows/support-ticket-nodes.md',
    ])

    const finalScan = scanWorkspaceOpenSlots({ workspaceDir: wsDir, adapter })
    expect(finalScan.totalOpenSlots).toBe(0)
    expect(finalScan.missingLinkReport?.passed).toBe(true)

    const unrelatedAfter = extractSectionSlice(
      readFileSync(edgesPath, 'utf8'),
      '### EFE-TICKET-TO-CLS — Ingress to Classifier',
    )
    expect(unrelatedAfter).toBe(unrelatedBefore)
  })

  it('exposes /api/studio/prompts, /api/studio/procedures/run/stream, and /api/studio/procedures/runs/:runId/resume', async () => {
    const wsDir = cloneEvidenceFlowGraphToTemp()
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

    const studioRuntime = createSpecOpsStudioRuntime({ defaultQualityMode: 'cost-first' })
    const procedureRuntime = createSlotFillingProcedureRuntime({
      workspaceDirs: { 'test-dag-ws': wsDir },
      adapter,
    })
    const dagRuntime = createProcedureDagRuntime({
      workspaceDirs: { 'test-dag-ws': wsDir },
      adapter,
    })
    const handler = createStudioFetchHandler(studioRuntime, { procedureRuntime, dagRuntime })

    const promptsRes = await handler(
      new Request('http://studio.local/api/studio/prompts?workspace=test-dag-ws'),
    )
    expect(promptsRes.status).toBe(200)
    const promptsJson = (await promptsRes.json()) as { packs: { id: string }[] }
    expect(promptsJson.packs.map((p) => p.id)).toEqual([
      'core-md-meta-pack',
      'evidence-flow-prompts',
    ])

    const dagStreamRes = await handler(
      new Request('http://studio.local/api/studio/procedures/run/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspace: 'test-dag-ws',
          commitToTarget: true,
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
      }),
    )
    expect(dagStreamRes.status).toBe(200)
    const streamText = await dagStreamRes.text()
    expect(streamText).toContain('dag-start')
    expect(streamText).toContain('hitl-required')

    const runIdMatch = streamText.match(/"runId"\s*:\s*"(dag-[^"]+)"/)
    expect(runIdMatch?.[1]).toBeTruthy()
    const runId = runIdMatch![1]!

    // Resume through any HITL gates (stage-2-edges -> stage-4-evidence) over HTTP
    let latestResumeJson: { status: string; finalResult?: { passed: boolean; completedStageIds: string[] } } = {
      status: 'suspended',
    }
    for (let guard = 0; guard < 4 && latestResumeJson.status === 'suspended'; guard++) {
      const resumeRes = await handler(
        new Request(`http://studio.local/api/studio/procedures/runs/${runId}/resume`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approved: true, commitToTarget: true, reviewerNote: 'HTTP HITL OK' }),
        }),
      )
      expect(resumeRes.status).toBe(200)
      latestResumeJson = (await resumeRes.json()) as typeof latestResumeJson
    }

    expect(latestResumeJson.status).toBe('completed')
    expect(latestResumeJson.finalResult?.passed).toBe(true)

    const postScan = scanWorkspaceOpenSlots({ workspaceDir: wsDir, adapter })
    expect(postScan.totalOpenSlots).toBe(0)
    expect(postScan.missingLinkReport?.passed).toBe(true)
  })
})
