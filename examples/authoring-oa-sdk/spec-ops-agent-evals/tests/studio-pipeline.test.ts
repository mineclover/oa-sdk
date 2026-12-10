import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GradeResult } from '../../spec-ops/authoring-bench.js'
import type {
  GenerationObservationMeta,
  LangfuseTelemetrySession,
  RecordTrialScoresInput,
  TracedTrialMeta,
} from '../src/langfuse-telemetry.js'
import {
  inspectWorkspaceRecipes,
  resolveRecipeForRequest,
  type SharedMarkerProfileDraft,
} from '../src/recipe-studio.js'
import { startStudioHttpServer } from '../src/studio-server.js'
import {
  createSpecOpsStudioRuntime,
  type AuthorSuspendPayload,
  type RecipeSuspendPayload,
  type StudioProgressEvent,
} from '../src/studio-workflows.js'

const SPEC_OPS_DIR = resolve(import.meta.dirname, '../../spec-ops')

function readSpecOps(relPath: string): string {
  return readFileSync(resolve(SPEC_OPS_DIR, relPath), 'utf8')
}

function insertBeforeBacklinks(markdown: string, addition: string): string {
  const idx = markdown.indexOf('\n---\n\n## Backlinks')
  if (idx >= 0) {
    return `${markdown.slice(0, idx)}\n${addition}${markdown.slice(idx)}`
  }
  return `${markdown.trimEnd()}\n\n${addition}\n`
}

function buildCompliantCase01Files(): {
  summary: string
  files: Array<{ path: string; content: string }>
} {
  const base = readSpecOps('docs/specs/authoring-interface-spec.md')
  const section = [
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
    '스냅샷 직렬화가 800ms SLA 이내에 완료되는지 검증합니다.',
  ].join('\n')

  return {
    summary: 'Added IF-009 exportAuthoringSnapshot',
    files: [
      {
        path: 'docs/specs/authoring-interface-spec.md',
        content: insertBeforeBacklinks(base, section),
      },
    ],
  }
}

function buildSpyTelemetry() {
  const traces: TracedTrialMeta[] = []
  const generations: Array<GenerationObservationMeta & { totalTokens?: number }> = []
  const scored: RecordTrialScoresInput[] = []

  const session: LangfuseTelemetrySession = {
    enabled: true,
    baseUrl: 'https://mock.langfuse.local',
    envSource: 'test-spy',
    async runTracedTrial(meta, fn) {
      traces.push(meta)
      const traceId = `trace-${traces.length}`
      const result = await fn({ getTraceId: () => traceId })
      return { result, traceId }
    },
    async traceGeneration(meta, fn) {
      const executed = await fn()
      generations.push({
        ...meta,
        ...(typeof executed.usage?.totalTokens === 'number'
          ? { totalTokens: executed.usage.totalTokens }
          : {}),
      })
      return executed.output
    },
    async recordTrialScores(input) {
      scored.push(input)
    },
    async verifyCloudIngestion() {
      return {
        verified: true,
        observationCount: generations.length + traces.length,
        generationCount: generations.length,
        scoreCount: scored.length * 9,
        sampleTraceIds: scored.map((s) => s.traceId ?? '').filter(Boolean),
        scoreNames: ['first_shot_passed', 'final_passed'],
      }
    },
    async flushAndShutdown() {},
  }

  return { session, traces, generations, scored }
}

function makeValidWebhookMarkerProfile(): SharedMarkerProfileDraft {
  return {
    format: 'shared-marker-profile/v1',
    id: 'webhook-event-spec',
    name: 'Webhook Event Delivery Specification Profile',
    version: '1.0.0',
    description:
      'Governs outbound webhook event contracts, retry policies, and delivery SLA ceilings.',
    docProfile: {
      extends: ['design', 'specs', 'engineering', 'reference'],
    },
    categories: [
      {
        id: 'deliveryPolicy',
        title: 'Webhook Delivery Policy',
        purpose: 'constraint',
        propagate: true,
      },
    ],
    markers: [
      {
        name: 'specDomain',
        purpose: 'identity',
        surface: 'doc',
        source: 'frontmatter',
        valueType: 'string',
        required: true,
        column: 'Spec Domain',
        description: 'Webhook specification domain identifier',
      },
      {
        name: 'defaultSectionSchema',
        purpose: 'classification',
        surface: 'doc',
        source: 'frontmatter',
        valueType: 'string',
        column: 'Default Schema',
        description: 'Default section schema ID',
      },
      {
        name: 'owner',
        purpose: 'classification',
        surface: 'doc',
        source: 'frontmatter',
        valueType: 'string',
        required: true,
        column: 'Owner',
        description: 'Owning platform team',
      },
      {
        name: 'id',
        purpose: 'identity',
        surface: 'both',
        source: 'section',
        valueType: 'string',
        required: true,
        pattern: '^WH-\\d{3,}$',
        column: 'Webhook ID',
        description: 'Unique webhook contract ID (WH-001...)',
      },
      {
        name: 'status',
        purpose: 'classification',
        surface: 'both',
        source: 'section',
        valueType: 'enum',
        required: true,
        writable: true,
        enumValues: ['draft', 'review', 'active', 'deprecated'],
        column: 'Status',
        description: 'Lifecycle status',
      },
      {
        name: 'deliveryMode',
        purpose: 'constraint',
        category: 'deliveryPolicy',
        surface: 'both',
        source: 'section',
        valueType: 'enum',
        required: true,
        enumValues: ['at-least-once', 'exactly-once'],
        column: 'Delivery Mode',
        description: 'Delivery guarantee mode',
      },
      {
        name: 'retryCeilingMs',
        purpose: 'metric',
        surface: 'both',
        source: 'section',
        valueType: 'integer',
        min: 100,
        max: 60000,
        aggregation: 'max',
        column: 'Retry Ceiling (ms)',
        description: 'Maximum retry window in milliseconds',
      },
    ],
  }
}

describe('Spec-Ops Mastra + Vercel AI SDK v7 Studio Pipeline', () => {
  it('inspects workspace recipes and injects Layer 1.5 collectHeadings contracts dynamically', () => {
    const catalog = inspectWorkspaceRecipes(SPEC_OPS_DIR)
    expect(catalog.domainProfile.id).toBe('oa-sdk-interface-ops')
    expect(catalog.entries.map((e) => e.id)).toContain('interface-spec')

    const explicit = resolveRecipeForRequest(catalog, {
      recipeId: 'interface-spec',
    })
    expect(explicit.matchedBy).toBe('explicit')
    expect(explicit.recipe.sectionFields.map((f) => f.path)).toContain('transportPolicy')
    expect(explicit.promptContract).toContain('#### 검증 시나리오')
    expect(explicit.promptContract).toContain('YAML `scenarios`')

    const byPattern = resolveRecipeForRequest(catalog, {
      targetPaths: ['docs/specs/protocol-transport-spec.md'],
    })
    expect(byPattern.matchedBy).toBe('file-pattern')
    expect(byPattern.recipe.id).toBe('interface-spec')
  }, 20_000)

  it('compiles a new md-meta recipe via sync-marker .dountil escalation, scaffolds sample doc, and supports HITL commit', async () => {
    const spy = buildSpyTelemetry()
    const targetCommitDir = mkdtempSync(join(tmpdir(), 'spec-ops-recipe-commit-'))
    let seenEscalatedMessages = false

    try {
      const runtime = createSpecOpsStudioRuntime({
        telemetry: spy.session,
        defaultQualityMode: 'cost-first',
        mockRecipeInvoker: async ({ attempt, model, messages }) => {
          const validProfile = makeValidWebhookMarkerProfile()
          if (attempt === 1) {
            expect(model).toBe('gpt-6-luna')
            // Inject invalid enumValues: [] so `meta profile sync-marker` rejects and escalates to Terra.
            return {
              summary: 'Broken draft missing valid enumValues',
              markerProfile: {
                ...validProfile,
                markers: validProfile.markers.map((m) =>
                  m.name === 'status' ? { ...m, enumValues: [] } : m,
                ),
              },
              sampleDocRelPath: 'docs/specs/webhook-event-spec.md',
              sampleEntityId: 'WH-001',
              sampleTitle: 'Webhook Dispatch Event Contract',
              usage: { promptTokens: 800, completionTokens: 300, totalTokens: 1100 },
            }
          }

          expect(model).toBe('gpt-6.1-terra')
          seenEscalatedMessages = messages.some((m) =>
            String(m.content).includes('이전 컴파일/검증 실패 진단'),
          )
          return {
            summary: 'Valid webhook-event-spec marker profile',
            markerProfile: validProfile,
            sampleDocRelPath: 'docs/specs/webhook-event-spec.md',
            sampleEntityId: 'WH-001',
            sampleTitle: 'Webhook Dispatch Event Contract',
            usage: {
              promptTokens: 1100,
              completionTokens: 450,
              reasoningTokens: 35,
              totalTokens: 1585,
            },
          }
        },
      })

      const events: StudioProgressEvent[] = []
      const suspended = await runtime.startRecipeRun(
        {
          recipeId: 'webhook-event-spec',
          domainDescription: 'Outbound webhook delivery contract specification',
          maxRetries: 2,
          targetCommitDir,
        },
        (evt) => events.push(evt),
      )

      expect(seenEscalatedMessages).toBe(true)
      expect(suspended.status).toBe('suspended')
      const payload = suspended.suspendPayload as RecipeSuspendPayload
      expect(payload.runKind).toBe('recipe')
      expect(payload.aligned).toBe(true)
      expect(payload.sampleCheckValid).toBe(true)
      expect(payload.attempts).toBe(2)
      expect(payload.finalModel).toBe('gpt-6.1-terra')
      expect(payload.compiledRecipeJson).toContain('"webhook-event-spec"')
      expect(payload.sampleDocContent).toContain('WH-001')

      expect(events.some((e) => e.type === 'compile-audited' && e.aligned === false)).toBe(true)
      expect(events.some((e) => e.type === 'compile-audited' && e.aligned === true)).toBe(true)
      expect(spy.generations.map((g) => g.model)).toEqual([
        'gpt-6-luna',
        'gpt-6.1-terra',
      ])

      const completed = await runtime.resumeRun(suspended.runId, {
        approved: true,
        reviewerNote: 'Approved compiled webhook recipe',
        commitToTarget: true,
      })

      expect(completed.status).toBe('completed')
      expect(completed.committedFiles).toContain('config/webhook-event-spec.marker-profile.json')
      expect(completed.committedFiles).toContain('schemas/webhook-event-spec.recipe.json')
      expect(completed.committedFiles).toContain('docs/specs/webhook-event-spec.md')
      expect(
        existsSync(join(targetCommitDir, 'schemas/webhook-event-spec.recipe.json')),
      ).toBe(true)
      expect(
        existsSync(join(targetCommitDir, 'docs/specs/webhook-event-spec.md')),
      ).toBe(true)
    } finally {
      rmSync(targetCommitDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('runs authorDocumentWorkflow with recipe injection, 4-gate remediation escalation, generation tracing, and HITL commit', async () => {
    const spy = buildSpyTelemetry()
    const targetCommitDir = mkdtempSync(join(tmpdir(), 'spec-ops-author-commit-'))
    let injectedRecipePrompt = false

    try {
      const runtime = createSpecOpsStudioRuntime({
        telemetry: spy.session,
        defaultQualityMode: 'cost-first',
        mockAuthorInvoker: async ({ attempt, model, messages }) => {
          if (attempt === 1) {
            injectedRecipePrompt = messages.some((m) =>
              String(m.content).includes('부여된 md-meta 레시피 계약: `interface-spec`'),
            )
            // Attempt 1 violates Axis A shadowing (`scenarios:` duplicated in YAML)
            const base = readSpecOps('docs/specs/authoring-interface-spec.md')
            const shadowed = [
              '### IF-009 — 작성 스냅샷 내보내기',
              '',
              '```yaml meta schema=interface-spec',
              'id: IF-009',
              'errorContract: ApiEnvelope<500>',
              'scenarios:',
              '  - shadowed-dup',
              '```',
              '',
              '#### 검증 시나리오',
              '',
              '- shadowed-dup',
            ].join('\n')
            return {
              summary: 'Shadowed attempt 1',
              files: [
                {
                  path: 'docs/specs/authoring-interface-spec.md',
                  content: insertBeforeBacklinks(base, shadowed),
                },
              ],
              usage: { promptTokens: 900, completionTokens: 200, totalTokens: 1100 },
            }
          }

          expect(model).toBe('gpt-6.1-terra')
          const compliant = buildCompliantCase01Files()
          return {
            ...compliant,
            usage: {
              promptTokens: 1400,
              completionTokens: 420,
              reasoningTokens: 25,
              totalTokens: 1845,
            },
          }
        },
      })

      const suspended = await runtime.startAuthorRun({
        caseId: 'case-01-api-spec-add',
        maxRetries: 2,
        targetCommitDir,
      })

      expect(injectedRecipePrompt).toBe(true)
      expect(suspended.status).toBe('suspended')
      const payload = suspended.suspendPayload as AuthorSuspendPayload
      expect(payload.recipeId).toBe('interface-spec')
      expect(payload.matchedBy).toBe('file-pattern')
      expect(payload.passedAllGates).toBe(true)
      expect(payload.attempts.length).toBe(2)
      expect(payload.attempts[0]!.failureCodes).toContain('HEADING_TARGET_SHADOWS_YAML')
      expect(payload.attempts[1]!.passed).toBe(true)
      expect(payload.finalModel).toBe('gpt-6.1-terra')

      // Langfuse generation spans + 9 trial scores captured cleanly
      expect(spy.generations.map((g) => g.model)).toEqual([
        'gpt-6-luna',
        'gpt-6.1-terra',
      ])
      expect(spy.scored.length).toBe(1)
      expect(spy.scored[0]!.escalated).toBe(true)
      expect(spy.scored[0]!.finalPassed).toBe(true)

      const completed = await runtime.resumeRun(suspended.runId, {
        approved: true,
        reviewerNote: 'LGTM',
        commitToTarget: true,
      })
      expect(completed.status).toBe('completed')
      expect(completed.committedFiles).toEqual([
        'docs/specs/authoring-interface-spec.md',
      ])
      const committedMd = readFileSync(
        join(targetCommitDir, 'docs/specs/authoring-interface-spec.md'),
        'utf8',
      )
      expect(committedMd).toContain('IF-009')
    } finally {
      rmSync(targetCommitDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('serves Vercel AI SDK v7 UIMessageStream SSE events and HITL resume endpoints over HTTP', async () => {
    const spy = buildSpyTelemetry()
    const runtime = createSpecOpsStudioRuntime({
      telemetry: spy.session,
      defaultQualityMode: 'cost-first',
      mockAuthorInvoker: async () => ({
        ...buildCompliantCase01Files(),
        usage: { promptTokens: 1000, completionTokens: 300, totalTokens: 1300 },
      }),
    })

    const srv = await startStudioHttpServer({ port: 0, host: '127.0.0.1', runtime })
    try {
      const htmlRes = await fetch(`${srv.baseUrl}/`)
      expect(htmlRes.status).toBe(200)
      expect(await htmlRes.text()).toContain('Spec-Ops Studio')

      const healthRes = await fetch(`${srv.baseUrl}/api/studio/health`)
      const health = (await healthRes.json()) as {
        status: string
        engine: string
        defaultQualityMode: string
      }
      expect(health.status).toBe('ok')
      expect(health.engine).toBe('mastra+ai-sdk-v7')
      expect(health.defaultQualityMode).toBe('cost-first')

      const recipesRes = await fetch(`${srv.baseUrl}/api/studio/recipes`)
      const catalog = (await recipesRes.json()) as {
        entries: Array<{ id: string }>
      }
      expect(catalog.entries.map((e) => e.id)).toContain('interface-spec')

      const streamRes = await fetch(`${srv.baseUrl}/api/studio/author/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          caseId: 'case-01-api-spec-add',
          qualityMode: 'cost-first',
          maxRetries: 1,
        }),
      })
      expect(streamRes.status).toBe(200)
      const sseText = await streamRes.text()
      const chunks = sseText
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6).trim())
        .filter((raw) => raw && raw !== '[DONE]')
        .map((raw) => JSON.parse(raw) as { type: string; data?: { runId?: string } })

      expect(chunks.some((c) => c.type === 'data-recipe')).toBe(true)
      expect(chunks.some((c) => c.type === 'data-gate')).toBe(true)
      const suspendChunk = chunks.find((c) => c.type === 'data-suspend')
      expect(suspendChunk?.data?.runId).toBeTruthy()
      const runId = suspendChunk!.data!.runId!

      const detailRes = await fetch(`${srv.baseUrl}/api/studio/runs/${runId}`)
      const detail = (await detailRes.json()) as { status: string }
      expect(detail.status).toBe('suspended')

      const resumeRes = await fetch(
        `${srv.baseUrl}/api/studio/runs/${runId}/resume`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            approved: true,
            reviewerNote: 'Approved over HTTP',
            commitToTarget: false,
          }),
        },
      )
      const resumed = (await resumeRes.json()) as {
        status: string
        committedFiles: string[]
      }
      expect(resumed.status).toBe('completed')
      expect(resumed.committedFiles).toEqual([])
    } finally {
      await srv.close()
    }
  }, 30_000)

  it('exposes decoupled workspace registry via /api/studio/workspaces and enforces zero LangChain/spec-ops-routing coupling in production modules', async () => {
    const runtime = createSpecOpsStudioRuntime({ defaultQualityMode: 'cost-first' })
    const srv = await startStudioHttpServer({ port: 0, host: '127.0.0.1', runtime })
    try {
      const wsRes = await fetch(`${srv.baseUrl}/api/studio/workspaces`)
      expect(wsRes.status).toBe(200)
      const wsBody = (await wsRes.json()) as {
        workspaces: Array<{ id: string; label: string }>
      }
      const wsIds = wsBody.workspaces.map((w) => w.id)
      expect(wsIds).toContain('spec-ops')
      expect(wsIds).toContain('evidence-flow-graph')
      expect(wsIds).toContain('character-bible')

      const charRecipesRes = await fetch(
        `${srv.baseUrl}/api/studio/recipes?workspace=character-bible`,
      )
      expect(charRecipesRes.status).toBe(200)
      const charCatalog = (await charRecipesRes.json()) as {
        entries: Array<{ id: string }>
      }
      expect(charCatalog.entries.map((e) => e.id)).toContain('char-profile')

      // Verify GET /api/studio/agents exposes read-only agent-catalog MCP/ACP metadata
      const agentsRes = await fetch(`${srv.baseUrl}/api/studio/agents`)
      expect(agentsRes.status).toBe(200)
      const agentsBody = (await agentsRes.json()) as {
        mcpProtocolVersion: string
        agentCount: number
        agents: Array<{
          agentId: string
          workspacePolicy: string
          mcp: { enabled: boolean; exposedTools: string[] }
          acp: { enabled: boolean; protocolVersion: string }
        }>
      }
      expect(agentsBody.mcpProtocolVersion).toBe('2026-07-28')
      expect(agentsBody.agentCount).toBeGreaterThanOrEqual(1)
      const archReviewer = agentsBody.agents.find(
        (a) => a.agentId === 'AGENT-ARCHITECTURE-REVIEWER',
      )
      expect(archReviewer).toBeDefined()
      expect(archReviewer?.workspacePolicy).toBe('read-only')
      expect(archReviewer?.mcp.enabled).toBe(true)
      expect(archReviewer?.acp.enabled).toBe(true)

      // Verify GET /api/studio/health includes vaultEnabled + persistentStorage and GET / renders upgraded Studio UI
      const healthJson = (await (await fetch(`${srv.baseUrl}/api/studio/health`)).json()) as {
        persistentStorage: boolean
        vaultEnabled: boolean
      }
      expect(typeof healthJson.persistentStorage).toBe('boolean')
      expect(typeof healthJson.vaultEnabled).toBe('boolean')

      const htmlRes = await fetch(`${srv.baseUrl}/`)
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(htmlRes.headers.get('x-frame-options')).toBe('DENY')
      expect(htmlRes.headers.get('cache-control')).toBe('no-store')
      const html = await htmlRes.text()
      expect(html).toContain('SQLite Run Recovery')
      expect(html).toContain('/api/studio/agents')
      expect(html).toContain('/api/studio/procedures/runs/')
      expect(html).toContain('res.procedures')
      expect(html).toContain("evt.type === 'data-procedure'")
      expect(html).toContain('btnCancelStream')
      expect(html).toContain('btnCopyPreview')
      expect(html).not.toMatch(/innerHTML\s*=\s*['"][^'"]*\+\s*String\(err\)/)
      expect(html).toContain('storageBadge')
      expect(html).toContain('vaultBadge')

      // Hardening: malformed JSON, invalid URI escape, and out-of-workspace path overrides return 400
      const badJsonRes = await fetch(`${srv.baseUrl}/api/studio/author/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid-json',
      })
      expect(badJsonRes.status).toBe(400)

      const badUriRes = await fetch(`${srv.baseUrl}/api/studio/runs/%E0%A4%A`)
      expect(badUriRes.status).toBe(400)

      const escapeAgentsRes = await fetch(
        `${srv.baseUrl}/api/studio/agents?catalogDir=${encodeURIComponent('/etc')}`,
      )
      expect(escapeAgentsRes.status).toBe(400)

      const escapePinsRes = await fetch(
        `${srv.baseUrl}/api/studio/pins?registryPath=${encodeURIComponent('/etc/passwd')}`,
      )
      expect(escapePinsRes.status).toBe(400)
    } finally {
      await srv.close()
    }

    const srcDir = resolve(import.meta.dirname, '../src')
    const acpV2Modules = readdirSync(join(srcDir, 'acp-v2-adapter'))
      .filter((f) => f.endsWith('.ts'))
      .map((f) => `acp-v2-adapter/${f}`)
    const round2And3Modules = [
      'agent-catalog-loader.ts',
      'mastra-mcp-gateway.ts',
      'mastra-mcp-cli.ts',
      'acp-client-bridge.ts',
      'studio-storage.ts',
      'dag-schemas.ts',
      'dag-stage-executors.ts',
      'dag-runtime.ts',
      'studio-workflow-types.ts',
      'author-workflow.ts',
      'recipe-workflow.ts',
      'slot-fill-apply.ts',
      'slot-fill-prompt.ts',
      'slot-fill-schemas.ts',
      'procedure-dag-compiler.ts',
      'slot-filler-workflow.ts',
      'studio-workflows.ts',
      'studio-server.ts',
      ...acpV2Modules,
    ]
    const prodModules = [
      'aisdk-runner.ts',
      'authoring-eval-core.ts',
      'mastra-runner.ts',
      'prompt-architecture.ts',
      'recipe-studio.ts',
      'studio-ui.ts',
      'workspace-registry.ts',
      ...round2And3Modules,
    ]
    for (const file of prodModules) {
      const source = readFileSync(join(srcDir, file), 'utf8')
      expect(source, `${file} must not import @langchain/*`).not.toMatch(
        /from\s+['"]@langchain\//,
      )
      expect(
        source,
        `${file} must not bypass through ../../spec-ops/src/model-routing`,
      ).not.toMatch(/spec-ops\/src\/model-routing/)
    }
    for (const file of round2And3Modules) {
      const source = readFileSync(join(srcDir, file), 'utf8')
      const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      expect(codeOnly, `${file} must not call execFileSync`).not.toMatch(/\bexecFileSync\b/)
      expect(codeOnly, `${file} must not invoke startSSE`).not.toMatch(/\bstartSSE\s*\(/)
    }
  })
})
