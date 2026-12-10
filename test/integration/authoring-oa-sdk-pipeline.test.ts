import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { buildAuthoringOaSdkArtifacts } from '../../examples/authoring-oa-sdk/pipeline.js'
import { AUTHORING_TEST_SCENARIOS } from '../../examples/authoring-oa-sdk/scenarios.js'
import {
  createFetchTransport,
  createInProcessFetchTransport,
  type ClientConfig,
} from '../../packages/client/src/index.js'
import {
  createCoverageTracker,
  createFetchMockHandler,
  createNodeMockServer,
  createScenarioManager,
  runScenarioMatrix,
  type NodeMockServer,
} from '../../packages/mock-server/src/index.js'
import { createPortableGraphNode } from '../../references/bun-graph-db/dist/embedded/index.js'
import { Database as SqliteDatabase } from '../../references/bun-graph-db/src/infrastructure/database/sqlite/SqliteAdapter.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const BUN_GRAPH_DB_SCHEMA_TSP = readFileSync(
  resolve(
    REPO_ROOT,
    'references/bun-graph-db/examples/company-docs-and-notes/schema.tsp',
  ),
  'utf8',
)

type GeneratedAuthoringClient = {
  getAuthoringCatalog(query?: { table?: string }): Promise<{
    success: boolean
    data: {
      tables: Array<{
        identifier: string
        columns: Array<{
          identifier: string
          referenceOptions?: Array<{ id: string; label: string }>
        }>
      }>
      items: Array<{ id: string; code: string; title: string }>
    }
  }>
  verifyAuthoringKey(body: { tableIdentifier: string; key: string }): Promise<{
    success: boolean
    data: {
      valid: boolean
      key: string
      issues: Array<{ code: string; message: string }>
    }
  }>
  saveAuthoringItem(body: {
    id?: string
    tableIdentifier: string
    code?: string
    title: string
    summary?: string
    markdownBody: string
    attributes?: Record<string, unknown>
    writeMarkdown?: boolean
  }): Promise<{
    success: boolean
    data: {
      item: { id: string; code: string; title: string; attributes: Record<string, unknown> }
      autoAllocated: boolean
    }
  }>
}

const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Official TypeSpec -> oa-gen -> Protocol-Swappable Client & Scenario Matrix (/api/author/*)', () => {
  it('compiles official @typespec/openapi3 contract, generates client/router/types, and passes parity across Mock, In-Process GraphDB, and Live HTTP', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'oa-authoring-pipeline-'))
    tempDirs.push(outDir)

    const artifacts = buildAuthoringOaSdkArtifacts({ outDir })
    expect(existsSync(artifacts.specPath)).toBe(true)
    expect(existsSync(artifacts.typesPath)).toBe(true)
    expect(existsSync(artifacts.clientPath)).toBe(true)
    expect(existsSync(artifacts.routerPath)).toBe(true)

    const routerCode = readFileSync(artifacts.routerPath, 'utf8')
    expect(routerCode).toContain('/api/author/catalog')
    expect(routerCode).toContain('/api/author/items')

    const clientCode = readFileSync(artifacts.clientPath, 'utf8')
    expect(clientCode).toContain('transport?: ClientTransport | undefined')

    const clientModule = (await import(artifacts.clientPath)) as {
      createClient: (config: ClientConfig) => GeneratedAuthoringClient
    }

    // ─── Target 1: 0-socket In-Memory Fetch Mock + ScenarioManager ─────────────
    const mockCoverage = createCoverageTracker()
    const fetchMock = createFetchMockHandler(artifacts.spec, {
      scenarios: AUTHORING_TEST_SCENARIOS,
      initialScenario: 'happy-path',
      onRequest: mockCoverage.onRequest,
    })

    // ─── Target 2: 0-socket In-Process bun-graph-db PortableGraphNode.fetch ────
    let graphDb: InstanceType<typeof SqliteDatabase> | undefined
    let graphNode: Awaited<ReturnType<typeof createPortableGraphNode>> | undefined

    // ─── Target 3: Live Ephemeral Node HTTP Mock Server ───────────────────────
    const httpScenarioMgr = createScenarioManager({
      scenarios: AUTHORING_TEST_SCENARIOS,
      initialScenario: 'happy-path',
    })
    let httpMockServer: NodeMockServer | undefined

    const matrix = await runScenarioMatrix<GeneratedAuthoringClient>({
      targets: [
        {
          name: 'mock-in-memory',
          createClient: () =>
            clientModule.createClient({
              baseUrl: 'http://mock.local',
              transport: createInProcessFetchTransport(fetchMock.fetch, {
                name: 'fetch-mock',
              }),
            }),
        },
        {
          name: 'bun-graph-db-in-process',
          beforeAll: async () => {
            graphDb = new SqliteDatabase(':memory:')
            graphNode = await createPortableGraphNode(graphDb, {
              databaseLabel: ':memory:',
              runMigrations: true,
            })
            await graphNode.workflowFramework.importTypeSpec(
              BUN_GRAPH_DB_SCHEMA_TSP,
            )
            await graphNode.documentAuthoring.saveDocument({
              tableIdentifier: 'note_topics',
              code: 'AUTO',
              title: '백엔드 아키텍처',
              summary: '아키텍처 주제 마스터',
              markdownBody: '',
              attributes: { topic_name: '백엔드 아키텍처' },
              writeMarkdown: false,
            })
          },
          afterAll: async () => {
            await graphNode?.dispose()
            graphDb?.close()
          },
          createClient: () => {
            if (!graphNode) throw new Error('graphNode not initialized')
            return clientModule.createClient({
              baseUrl: 'http://in-process.bun-graph-db.local',
              transport: createInProcessFetchTransport(
                (req) => graphNode!.fetch(req),
                { name: 'bun-graph-db-in-process' },
              ),
            })
          },
        },
        {
          name: 'mock-node-http',
          beforeAll: async () => {
            httpMockServer = createNodeMockServer(artifacts.spec, {
              port: 0,
              plugins: [httpScenarioMgr.plugin],
            })
            await httpMockServer.start()
          },
          afterAll: async () => {
            await httpMockServer?.stop()
          },
          createClient: () => {
            if (!httpMockServer) throw new Error('httpMockServer not started')
            return clientModule.createClient({
              baseUrl: httpMockServer.url,
              transport: createFetchTransport(undefined, 'node-http-fetch'),
            })
          },
        },
      ],
      cases: [
        {
          id: 'catalog-and-key-pollution',
          run: async (client) => {
            const cat = await client.getAuthoringCatalog()
            expect(cat.success).toBe(true)
            expect(
              cat.data.tables.some((t) => t.identifier === 'atomic_notes'),
            ).toBe(true)

            const badKey = await client.verifyAuthoringKey({
              tableIdentifier: 'atomic_notes',
              key: 'EP01-SLOT02-NOTE',
            })
            expect(badKey.data.valid).toBe(false)
            expect(
              badKey.data.issues.some(
                (i) => i.code === 'ATOMIC_POSITIONAL_KEY_POLLUTION',
              ),
            ).toBe(true)
          },
        },
        {
          id: 'missing-required-422',
          run: async (client) => {
            let caught: unknown
            try {
              await client.saveAuthoringItem({
                tableIdentifier: 'atomic_notes',
                code: 'AUTO',
                title: '누락 검증 테스트',
                markdownBody: '## 본문',
                attributes: {},
                writeMarkdown: false,
              })
            } catch (err) {
              caught = err
            }
            expect(caught).toMatchObject({ status: 422 })
            const body = (caught as { body?: { details?: { validationErrors?: Array<{ attribute?: string }> } } }).body
            const missingAttrs = (body?.details?.validationErrors ?? []).map(
              (e) => e.attribute,
            )
            expect(missingAttrs).toEqual(
              expect.arrayContaining(['kind', 'topic_id', 'tags']),
            )
          },
        },
        {
          id: 'auto-allocate-and-save-200',
          run: async (client) => {
            const cat = await client.getAuthoringCatalog()
            const notesTable = cat.data.tables.find(
              (t) => t.identifier === 'atomic_notes',
            )
            const topicId =
              notesTable?.columns.find((c) => c.identifier === 'topic_id')
                ?.referenceOptions?.[0]?.id ?? 'topic-mock-1'

            const saved = await client.saveAuthoringItem({
              tableIdentifier: 'atomic_notes',
              code: 'AUTO',
              title: '크로스 프로토콜 저장 노트',
              summary: '동일 클라이언트로 3개 프로토콜 통과',
              markdownBody: '## 테스트 본문\n\n- 확인 완료',
              attributes: {
                kind: '아이디어',
                topic_id: topicId,
                tags: 'oa-sdk,typespec',
              },
              writeMarkdown: false,
            })
            expect(saved.success).toBe(true)
            expect(saved.data.autoAllocated).toBe(true)
            expect(saved.data.item.code).toBe('NOTE-0001')
          },
        },
      ],
    })

    const failures = matrix.targets
      .filter((t) => t.failed > 0)
      .map((t) => ({
        target: t.name,
        errors: t.results.filter((r) => !r.ok),
      }))
    expect(failures).toEqual([])
    expect(matrix.ok).toBe(true)
    expect(matrix.targets).toHaveLength(3)
    for (const t of matrix.targets) {
      expect(t.failed).toBe(0)
      expect(t.passed).toBe(3)
    }

    // Verify runtime scenario switching on 0-socket fetchMock: validation-422-recovery (422 -> 200)
    const switchClient = clientModule.createClient({
      baseUrl: 'http://mock.local',
      transport: createInProcessFetchTransport(fetchMock.fetch),
    })
    fetchMock.scenarioManager?.use('validation-422-recovery')

    await expect(
      switchClient.saveAuthoringItem({
        tableIdentifier: 'atomic_notes',
        code: 'AUTO',
        title: '1차 시도 (422)',
        markdownBody: '## 본문',
        attributes: { kind: '트러블슈팅', topic_id: '1', tags: 'step1' },
      }),
    ).rejects.toMatchObject({ status: 422 })

    const retryOk = await switchClient.saveAuthoringItem({
      tableIdentifier: 'atomic_notes',
      code: 'AUTO',
      title: '2차 시도 (200)',
      markdownBody: '## 본문',
      attributes: { kind: '트러블슈팅', topic_id: '1', tags: 'step2' },
    })
    expect(retryOk.data.item.code).toBe('NOTE-0002')

    // Coverage tracker verified all exercised operations
    expect(mockCoverage.called.has('getAuthoringCatalog')).toBe(true)
    expect(mockCoverage.called.has('verifyAuthoringKey')).toBe(true)
    expect(mockCoverage.called.has('saveAuthoringItem')).toBe(true)
  })
})
