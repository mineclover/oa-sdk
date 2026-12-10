/**
 * Unified 5-Stage Spec Operations Pipeline (`ttsc-doc` + `oa-sdk` + `md-meta-core`):
 *
 *  Stage 1: Shared Marker Profile + 13-code Recipe Drift Audit + Domain Profile Strict Check
 *  Stage 2: Dual-Engine Docs Gate (`md-meta-core` × `ttsc-doc sync --check`)
 *  Stage 3: Official `@typespec/*` -> OpenAPI 3.2 -> `oa-gen` + 3-Way `operationId` Parity Gate
 *  Stage 4: Live Operational Interface Tests (3-protocol hot-swap, 503 failover, 422 feedback recovery, SLA)
 *  Stage 5: Non-destructive `spec-platform meta` CLI Governance Checks (check, query, rollup, Axis A guard)
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createFetchTransport,
  createInProcessFetchTransport,
  type ClientConfig,
} from '../../../packages/client/src/index.js'
import {
  createFetchMockHandler,
  createNodeMockServer,
  type NodeMockServer,
} from '../../../packages/mock-server/src/index.js'
import { createPortableGraphNode } from '../../../references/bun-graph-db/dist/embedded/index.js'
import { Database as SqliteDatabase } from '../../../references/bun-graph-db/src/infrastructure/database/sqlite/SqliteAdapter.js'
import { buildAuthoringOaSdkArtifacts } from '../pipeline.js'
import { AUTHORING_TEST_SCENARIOS } from '../scenarios.js'
import {
  AUTHORING_INTERFACE_DESCRIPTORS,
  createAuthoringInterfaceBridge,
  type GeneratedAuthoringClientLike,
} from './src/authoring-service-bridge.js'
import {
  InterfaceCatalogRegistry,
  ProtocolTransportRegistry,
  type TransportHealthSummary,
} from './src/interface-registry.js'

const SPEC_OPS_DIR = resolve(import.meta.dirname)
const EXAMPLE_DIR = resolve(SPEC_OPS_DIR, '..')
const OA_SDK_ROOT = resolve(EXAMPLE_DIR, '../..')

const TTSC_DOC_BIN =
  process.env.TTSC_DOC_BIN ?? '/Users/junwoobang/go/bin/ttsc-doc'
const SPEC_PLATFORM_CLI =
  process.env.SPEC_PLATFORM_CLI ??
  '/Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js'
const MD_META_CORE_DIST =
  process.env.MD_META_CORE_DIST ??
  '/Users/junwoobang/workflow/spec-management-platform/packages/md-meta-core/dist/index.js'

const HTTP_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'head',
])

export interface RunSpecOpsPipelineOptions {
  readonly outDir?: string
  readonly keepArtifacts?: boolean
}

export interface SpecOpsPipelineReport {
  readonly ok: boolean
  readonly stage1: {
    readonly ok: boolean
    readonly markerProfileValid: boolean
    readonly markerIssueCount: number
    readonly recipeDriftAligned: boolean
    readonly recipeDriftIssues: number
    readonly domainProfileStrictOk: boolean
    readonly syncMarkerClean: boolean
  }
  readonly stage2: {
    readonly ok: boolean
    readonly checkedFiles: number
    readonly linkCount: number
    readonly brokenLinks: number
    readonly designLeaks: number
    readonly mdMetaRecordCount: number
    readonly ttscDocSyncOk: boolean
    readonly ttscDocAuditOk: boolean
    readonly ttscSectionMetaCount: number
    readonly activeSpecs: number
    readonly verifiedActiveSpecs: number
  }
  readonly stage3: {
    readonly ok: boolean
    readonly openApiOperations: readonly string[]
    readonly mdSpecOperations: readonly string[]
    readonly registryOperations: readonly string[]
    readonly aligned: boolean
  }
  readonly stage4: {
    readonly ok: boolean
    readonly swappedTransports: readonly string[]
    readonly failoverRecovered: boolean
    readonly failedOverFrom?: string
    readonly validation422IssueFields: readonly string[]
    readonly recoveredCodeAfter422?: string
    readonly healthSummary: TransportHealthSummary
  }
  readonly stage5: {
    readonly ok: boolean
    readonly metaCheckValid: boolean
    readonly hybridMatchCount: number
    readonly slaMaxMs: number
    readonly axisAGuardBlockedCode: string | null
    readonly axisARouteDryRunPassed: boolean
  }
}

interface MdMetaCoreModule {
  loadSharedMarkerProfile: (path: string) => unknown
  validateSharedMarkerProfile: (profile: unknown) => {
    valid: boolean
    issues: Array<{ severity: string; code: string; message: string }>
  }
  loadRecipeRegistry: (dir: string) => {
    get: (id: string) => { recipe: unknown } | undefined
  }
  auditRecipeAgainstMarkerProfile: (
    recipe: unknown,
    profile: unknown,
  ) => {
    aligned: boolean
    issues: Array<{ severity: string; code: string; message: string }>
  }
  runDualEngineDocsGate: (options: Record<string, unknown>) => {
    ok: boolean
    checkedFiles: number
    linkCount: number
    brokenLinks: unknown[]
    designLeaks: unknown[]
    mdMetaCore: {
      recordCount: number
      errors: Array<{ code: string; message: string }>
    }
    ttscDoc: { ok: boolean; output: string }
  }
}

function runJsonCommand(
  cmd: string,
  args: readonly string[],
  allowNonZero = false,
): { status: number; stdout: string; json: unknown } {
  const res = spawnSync(cmd, [...args], { encoding: 'utf8' })
  const status = res.status ?? 1
  if (!allowNonZero && status !== 0) {
    throw new Error(
      `Command failed (${status}): ${cmd} ${args.join(' ')}\n${res.stdout ?? ''}\n${res.stderr ?? ''}`,
    )
  }
  const stdout = (res.stdout ?? '').trim()
  let parsed: unknown = null
  try {
    parsed = stdout ? JSON.parse(stdout) : null
  } catch {
    parsed = stdout
  }
  return { status, stdout, json: parsed }
}

function extractOpenApiOperationIds(
  spec: { paths?: Record<string, Record<string, unknown>> },
): string[] {
  const ids: string[] = []
  for (const pathItem of Object.values(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(pathItem ?? {})) {
      if (!HTTP_METHODS.has(method.toLowerCase())) continue
      if (op && typeof op === 'object' && 'operationId' in op) {
        const opId = (op as { operationId?: unknown }).operationId
        if (typeof opId === 'string' && opId.length > 0) {
          ids.push(opId)
        }
      }
    }
  }
  return ids.sort()
}

export async function runSpecOpsPipeline(
  options: RunSpecOpsPipelineOptions = {},
): Promise<SpecOpsPipelineReport> {
  const markerProfilePath = join(
    SPEC_OPS_DIR,
    'config/interface-spec.marker-profile.json',
  )
  const domainProfilePath = join(SPEC_OPS_DIR, 'config/profile.json')
  const schemasDir = join(SPEC_OPS_DIR, 'schemas')
  const docsDir = join(SPEC_OPS_DIR, 'docs')

  // ─── Stage 1: Shared Marker Profile, 13-Code Recipe Drift & Domain Profile ──
  const mdMetaCore = (await import(
    pathToFileURL(MD_META_CORE_DIST).href
  )) as MdMetaCoreModule

  const markerProfile = mdMetaCore.loadSharedMarkerProfile(markerProfilePath)
  const markerReport = mdMetaCore.validateSharedMarkerProfile(markerProfile)
  const registry = mdMetaCore.loadRecipeRegistry(schemasDir)
  const recipeEntry = registry.get('interface-spec')
  if (!recipeEntry) {
    throw new Error('Missing interface-spec recipe in spec-ops/schemas registry')
  }
  const driftAudit = mdMetaCore.auditRecipeAgainstMarkerProfile(
    recipeEntry.recipe,
    markerProfile,
  )

  const profileValidateRes = spawnSync(
    'node',
    [
      SPEC_PLATFORM_CLI,
      'meta',
      'profile',
      'validate',
      '--profile',
      domainProfilePath,
      '--strict',
    ],
    { encoding: 'utf8' },
  )
  const domainProfileStrictOk = profileValidateRes.status === 0

  const syncMarkerRes = runJsonCommand('node', [
    SPEC_PLATFORM_CLI,
    'meta',
    'profile',
    'sync-marker',
    '--root',
    SPEC_OPS_DIR,
    '--marker-profile',
    'config/interface-spec.marker-profile.json',
    '--dry-run',
    '--json',
  ])
  const syncMarkerPayload = syncMarkerRes.json as {
    changed?: boolean
    driftAudit?: { aligned?: boolean }
  }
  const syncMarkerClean =
    syncMarkerRes.status === 0 &&
    syncMarkerPayload.changed === false &&
    syncMarkerPayload.driftAudit?.aligned === true

  const stage1Ok =
    markerReport.valid &&
    markerReport.issues.length === 0 &&
    driftAudit.aligned &&
    driftAudit.issues.length === 0 &&
    domainProfileStrictOk &&
    syncMarkerClean

  // ─── Stage 2: Dual-Engine Docs Gate (md-meta-core × ttsc-doc) ──────────────
  const dualGate = mdMetaCore.runDualEngineDocsGate({
    root: SPEC_OPS_DIR,
    linkCheckFiles: [
      'docs/README.md',
      'docs/design/interface-management-overview.md',
      'docs/specs/authoring-interface-spec.md',
      'docs/specs/protocol-transport-spec.md',
      'docs/engineering/spec-pipeline-ops-runbook.md',
      'docs/reference/marker-and-schema-reference.md',
    ],
    hygiene: {
      files: ['docs/design/interface-management-overview.md'],
      forbiddenPatterns: [/\.tsx?\b/],
    },
    specFiles: [
      'docs/specs/authoring-interface-spec.md',
      'docs/specs/protocol-transport-spec.md',
    ],
    registryDir: 'schemas',
    consumerProfile: 'authoring',
    checkUniqueIds: true,
    checkUnmatchedMeta: true,
    markerProfileAudit: {
      profilePath: 'config/interface-spec.marker-profile.json',
      recipeId: 'interface-spec',
      checkCanonicalCopy: false,
    },
    ttscDoc: {
      enabled: true,
      required: true,
      binaryPath: TTSC_DOC_BIN,
      managedDir: 'docs',
      srcDir: 'src',
    },
  })

  const docAuditJsonRes = runJsonCommand(
    TTSC_DOC_BIN,
    ['doc', 'audit', '--strict', '--cwd', SPEC_OPS_DIR, '--json'],
    true,
  )
  const ttscDocAuditOk = docAuditJsonRes.status === 0
  const docAuditPayload = docAuditJsonRes.json as {
    activeSpecs?: number
    verifiedActiveSpecs?: number
  }
  const activeSpecs = docAuditPayload?.activeSpecs ?? 0
  const verifiedActiveSpecs = docAuditPayload?.verifiedActiveSpecs ?? 0

  const sectionMetaJson = runJsonCommand(TTSC_DOC_BIN, [
    'route',
    'section-meta',
    '--cwd',
    SPEC_OPS_DIR,
    '--schema',
    'interface-spec',
    '--json',
  ]).json as { total?: number; records?: Array<{ id?: string }> }
  const ttscSectionMetaCount =
    sectionMetaJson.records?.length ?? sectionMetaJson.total ?? 0

  const stage2Ok =
    dualGate.ok &&
    ttscDocAuditOk &&
    dualGate.mdMetaCore.recordCount === 8 &&
    ttscSectionMetaCount === 8 &&
    activeSpecs === 8 &&
    verifiedActiveSpecs === 8

  // ─── Stage 3: TypeSpec -> OpenAPI 3.2 -> oa-gen + 3-Way operationId Parity ─
  const ownTempDir = !options.outDir
  const outDir =
    options.outDir ?? mkdtempSync(join(tmpdir(), 'oa-spec-ops-pipeline-'))

  let httpMockServer: NodeMockServer | undefined
  let graphDb: InstanceType<typeof SqliteDatabase> | undefined
  let graphNode: Awaited<ReturnType<typeof createPortableGraphNode>> | undefined

  try {
    const artifacts = buildAuthoringOaSdkArtifacts({ outDir })
    const openApiOperations = extractOpenApiOperationIds(
      artifacts.spec as { paths?: Record<string, Record<string, unknown>> },
    )

    const mdSpecQuery = runJsonCommand('node', [
      SPEC_PLATFORM_CLI,
      'meta',
      'query',
      '--root',
      docsDir,
      '--domain-profile',
      domainProfilePath,
      '--where',
      'protocol=hybrid',
      '--json',
    ]).json as {
      records: Array<{ identity: string; data: { operationId?: string } }>
    }

    const mdSpecOperations = mdSpecQuery.records
      .map((r) => r.data.operationId)
      .filter((op): op is string => typeof op === 'string' && op.length > 0)
      .sort()

    const catalogRegistry = new InterfaceCatalogRegistry(
      AUTHORING_INTERFACE_DESCRIPTORS,
    )
    const registryParity =
      catalogRegistry.verifyAgainstOpenApiOperations(openApiOperations)
    const registryOperations = [...registryParity.matchedOperations].sort()

    const mdMatchesOpenApi =
      JSON.stringify(openApiOperations) === JSON.stringify(mdSpecOperations)
    const stage3Ok =
      registryParity.aligned &&
      mdMatchesOpenApi &&
      openApiOperations.length === 5

    // ─── Stage 4: Operational Interface Tests (Hot-Swap + Failover + 422) ───
    const clientModule = (await import(
      pathToFileURL(artifacts.clientPath).href
    )) as {
      createClient: (config: ClientConfig) => GeneratedAuthoringClientLike
    }

    const happyMock = createFetchMockHandler(artifacts.spec, {
      scenarios: AUTHORING_TEST_SCENARIOS,
      initialScenario: 'happy-path',
    })
    const faultyMock = createFetchMockHandler(artifacts.spec, {
      scenarios: AUTHORING_TEST_SCENARIOS,
      initialScenario: 'fault-503-failover',
    })

    graphDb = new SqliteDatabase(':memory:')
    graphNode = await createPortableGraphNode(graphDb, {
      databaseLabel: ':memory:',
      runMigrations: true,
    })
    const schemaTsp = readFileSync(
      resolve(
        OA_SDK_ROOT,
        'references/bun-graph-db/examples/company-docs-and-notes/schema.tsp',
      ),
      'utf8',
    )
    await graphNode.workflowFramework.importTypeSpec(schemaTsp)
    await graphNode.documentAuthoring.saveDocument({
      tableIdentifier: 'note_topics',
      code: 'AUTO',
      title: '스펙 오퍼레이션 아키텍처',
      summary: 'Spec Ops 검증용 주제 마스터',
      markdownBody: '',
      attributes: { topic_name: '스펙 오퍼레이션 아키텍처' },
      writeMarkdown: false,
    })

    httpMockServer = createNodeMockServer(artifacts.spec, { port: 0 })
    await httpMockServer.start()
    httpMockServer.override('getAuthoringCatalog', {
      status: 200,
      body: {
        success: true,
        data: {
          tables: [
            {
              id: 'tbl-atomic-notes',
              identifier: 'atomic_notes',
              description: '원자 메모 카드',
              columns: [],
            },
          ],
          items: [],
        },
      },
    })

    const transportRegistry = new ProtocolTransportRegistry()
      .register({
        name: 'mock-memory',
        protocol: 'mock-fetch',
        baseUrl: 'http://mock.spec-ops.local',
        transport: createInProcessFetchTransport(happyMock.fetch, {
          name: 'mock-memory',
        }),
      })
      .register({
        name: 'bun-graph-db-in-process',
        protocol: 'in-process-fetch',
        baseUrl: 'http://in-process.bun-graph-db.local',
        transport: createInProcessFetchTransport(
          (req) => graphNode!.fetch(req),
          { name: 'bun-graph-db-in-process' },
        ),
      })
      .register({
        name: 'http-live',
        protocol: 'http-rest',
        baseUrl: httpMockServer.url,
        transport: createFetchTransport(undefined, 'http-live'),
      })
      .register({
        name: 'mock-faulty',
        protocol: 'mock-fetch',
        baseUrl: 'http://faulty.spec-ops.local',
        transport: createInProcessFetchTransport(faultyMock.fetch, {
          name: 'mock-faulty',
        }),
      })
      .use('mock-memory')

    const bridge = createAuthoringInterfaceBridge({
      createClient: clientModule.createClient,
      transportRegistry,
      catalogRegistry,
    })

    // 4a) Hot-swap across all 3 healthy transports using the SINGLE bridge.client
    const swappedTransports: string[] = []
    for (const target of [
      'mock-memory',
      'bun-graph-db-in-process',
      'http-live',
    ] as const) {
      bridge.swapTransport(target)
      const catRes = await bridge.getCatalog()
      if (!catRes.ok || !catRes.data.success) {
        throw new Error(`Hot-swap catalog check failed on ${target}`)
      }
      if (!catRes.data.data.tables.some((t) => t.identifier === 'atomic_notes')) {
        throw new Error(`Missing atomic_notes table on ${target}`)
      }
      swappedTransports.push(target)
    }

    // 4b) Verify key integrity + save item on live bun-graph-db
    bridge.swapTransport('bun-graph-db-in-process')
    const pollutedKeyRes = await bridge.verifyKey({
      tableIdentifier: 'atomic_notes',
      key: 'NOTE-SLOT-01',
    })
    if (!pollutedKeyRes.ok || pollutedKeyRes.data.data.valid !== false) {
      throw new Error('Expected polluted key check to flag valid=false')
    }

    const catOnDb = await bridge.getCatalog()
    if (!catOnDb.ok) throw new Error('Expected GraphDB catalog read to succeed')
    const atomicTable = catOnDb.data.data.tables.find(
      (t) => t.identifier === 'atomic_notes',
    )
    const topicOpt = atomicTable?.columns.find(
      (c) => c.identifier === 'topic_id',
    )?.referenceOptions?.[0]
    if (!topicOpt) {
      throw new Error('Expected seeded note_topics reference option in GraphDB')
    }

    const dbSaveRes = await bridge.saveItem({
      tableIdentifier: 'atomic_notes',
      code: 'AUTO',
      title: 'Spec-Ops Live Verification Note',
      summary: 'Created via in-process bridge',
      markdownBody: '## Spec Ops\n- Verified',
      attributes: {
        kind: '트러블슈팅',
        topic_id: topicOpt.id,
        tags: 'spec-ops,parity',
      },
      writeMarkdown: false,
    })
    if (!dbSaveRes.ok || !dbSaveRes.data.data.autoAllocated) {
      throw new Error('Expected GraphDB saveItem to succeed with autoAllocated')
    }

    // 4c) 503 Fault Injection -> Automatic Failover to healthy GraphDB
    transportRegistry.setFallbackOrder(['bun-graph-db-in-process'])
    bridge.swapTransport('mock-faulty')
    const failoverRes = await bridge.getCatalog()
    const metricsAfterFailover = bridge.getMetrics()
    const failoverMetric = metricsAfterFailover.find(
      (m) => m.failedOverFrom === 'mock-faulty',
    )
    const failoverRecovered =
      failoverRes.ok &&
      failoverRes.data.success &&
      failoverMetric?.transportName === 'bun-graph-db-in-process'

    // 4d) Validation 422 -> bun-graph-db/feedback normalization -> 200 recovery
    bridge.swapTransport('mock-memory')
    happyMock.scenarioManager?.use('validation-422-recovery')
    const invalidRes = await bridge.saveItem({
      tableIdentifier: 'atomic_notes',
      code: 'AUTO',
      title: '누락 복구 검증',
      markdownBody: '## Test',
      attributes: { tags: 'pending' },
      writeMarkdown: false,
    })
    const validation422IssueFields = !invalidRes.ok
      ? invalidRes.feedback.issues.map((i) => i.field)
      : []

    const recoveredRes = await bridge.saveItem({
      tableIdentifier: 'atomic_notes',
      code: 'AUTO',
      title: '복구 완료 노트',
      markdownBody: '## Recovered',
      attributes: { kind: '트러블슈팅', tags: 'recovered' },
      writeMarkdown: false,
    })
    const recoveredCodeAfter422 = recoveredRes.ok
      ? recoveredRes.data.data.item.code
      : undefined

    const healthSummary = bridge.getHealthSummary()
    const stage4Ok =
      swappedTransports.length === 3 &&
      failoverRecovered &&
      !invalidRes.ok &&
      invalidRes.status === 422 &&
      validation422IssueFields.includes('attributes.kind') &&
      recoveredCodeAfter422 === 'NOTE-0002' &&
      healthSummary.slaBreaches === 0

    // ─── Stage 5: Non-Destructive spec-platform meta CLI Governance Checks ───
    const metaCheck = runJsonCommand('node', [
      SPEC_PLATFORM_CLI,
      'meta',
      'check',
      '--root',
      docsDir,
      '--domain-profile',
      domainProfilePath,
      '--strict',
      '--json',
    ]).json as { valid: boolean; errorCount: number }

    const metaQuery = runJsonCommand('node', [
      SPEC_PLATFORM_CLI,
      'meta',
      'query',
      '--root',
      docsDir,
      '--domain-profile',
      domainProfilePath,
      '--where',
      'protocol=hybrid',
      '--json',
    ]).json as { matchedRecords: number }

    const metaRollup = runJsonCommand('node', [
      SPEC_PLATFORM_CLI,
      'meta',
      'rollup',
      '--root',
      docsDir,
      '--domain-profile',
      domainProfilePath,
      '--json',
    ]).json as {
      metricRollups: Array<{ fieldPath: string; max: number; count: number }>
    }
    const slaRollup = metaRollup.metricRollups.find(
      (r) => r.fieldPath === 'slaMs',
    )

    const guardBlocked = runJsonCommand(
      'node',
      [
        SPEC_PLATFORM_CLI,
        'meta',
        'set',
        '--root',
        docsDir,
        '--domain-profile',
        domainProfilePath,
        '--id',
        'IF-003',
        '--set',
        'scenarios=test',
        '--dry-run',
        '--json',
      ],
      true,
    )
    const guardJson = guardBlocked.json as {
      errors?: Array<{ code: string }>
    }
    const axisAGuardBlockedCode = guardJson.errors?.[0]?.code ?? null

    const routeDryRun = runJsonCommand('node', [
      SPEC_PLATFORM_CLI,
      'meta',
      'set',
      '--root',
      docsDir,
      '--domain-profile',
      domainProfilePath,
      '--id',
      'IF-003',
      '--set',
      'scenarios=["happy-path","validation-422-recovery","fault-503-failover"]',
      '--route-to-heading',
      '--dry-run',
      '--json',
    ]).json as { dryRun: boolean; verification?: { passed: boolean } }

    const axisARouteDryRunPassed =
      routeDryRun.dryRun === true && routeDryRun.verification?.passed === true

    const stage5Ok =
      metaCheck.valid === true &&
      metaCheck.errorCount === 0 &&
      metaQuery.matchedRecords === 5 &&
      slaRollup?.max === 1000 &&
      axisAGuardBlockedCode === 'FIELD_OWNED_BY_HEADING' &&
      axisARouteDryRunPassed

    const ok = stage1Ok && stage2Ok && stage3Ok && stage4Ok && stage5Ok

    return {
      ok,
      stage1: {
        ok: stage1Ok,
        markerProfileValid: markerReport.valid,
        markerIssueCount: markerReport.issues.length,
        recipeDriftAligned: driftAudit.aligned,
        recipeDriftIssues: driftAudit.issues.length,
        domainProfileStrictOk,
        syncMarkerClean,
      },
      stage2: {
        ok: stage2Ok,
        checkedFiles: dualGate.checkedFiles,
        linkCount: dualGate.linkCount,
        brokenLinks: dualGate.brokenLinks.length,
        designLeaks: dualGate.designLeaks.length,
        mdMetaRecordCount: dualGate.mdMetaCore.recordCount,
        ttscDocSyncOk: dualGate.ttscDoc.ok,
        ttscDocAuditOk,
        ttscSectionMetaCount,
        activeSpecs,
        verifiedActiveSpecs,
      },
      stage3: {
        ok: stage3Ok,
        openApiOperations,
        mdSpecOperations,
        registryOperations,
        aligned: stage3Ok,
      },
      stage4: {
        ok: stage4Ok,
        swappedTransports,
        failoverRecovered,
        failedOverFrom: failoverMetric?.failedOverFrom,
        validation422IssueFields,
        recoveredCodeAfter422,
        healthSummary,
      },
      stage5: {
        ok: stage5Ok,
        metaCheckValid: metaCheck.valid,
        hybridMatchCount: metaQuery.matchedRecords,
        slaMaxMs: slaRollup?.max ?? 0,
        axisAGuardBlockedCode,
        axisARouteDryRunPassed,
      },
    }
  } finally {
    await httpMockServer?.stop()
    await graphNode?.dispose()
    graphDb?.close()
    if (ownTempDir && !options.keepArtifacts) {
      rmSync(outDir, { recursive: true, force: true })
    }
  }
}

const isCliEntrypoint =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isCliEntrypoint) {
  runSpecOpsPipeline()
    .then((report) => {
      console.log(JSON.stringify(report, null, 2))
      if (!report.ok) {
        process.exitCode = 1
      }
    })
    .catch((err) => {
      console.error(err)
      process.exitCode = 1
    })
}
