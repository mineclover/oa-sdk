/**
 * Deterministic `md-meta` Open-Slot Scanner & Upstream Stage Context Slicer.
 *
 * Queries `@spec-platform/platform-cli` (`meta query --json`, `meta headings --json`)
 * and combines `evaluateMissingLinkGate` diagnostics with `WorkspaceRecipeCatalog`
 * metadata to produce typed `OpenSlot[]` records:
 *   - enforces Axis A (`headingOwnedPaths` `to:` ownership -> `kind: 'prose'`, never raw YAML)
 *   - populates `candidateTargets` for `section-ref` fields from `idsByRecipe`
 *   - flags `missing`, `placeholder`, `uncollected`, `broken-ref`, and `schema-mismatch`
 *   - builds bounded upstream entity summaries for topological stage context slicing
 */

import {
  evaluateMissingLinkGate,
  type GraphEdgeSummary,
  type MissingLinkGateReport,
} from './missing-link-gate.js'
import {
  defaultMetaPlatformAdapter,
  type MetaPlatformAdapter,
  type MetaWorkspaceScope,
} from './meta-platform-adapter.js'
import type {
  CandidateTarget,
  OpenSlot,
  OpenSlotReason,
  ProcedureBlueprint,
  ProcedureStageSpec,
} from './procedure-blueprint.js'
import {
  type CompiledRecipeGuide,
  inspectWorkspaceRecipes,
  type RecipeFieldSpec,
  type RecipeProseSlotSpec,
  type WorkspaceRecipeCatalog,
} from './recipe-studio.js'

export interface MetaQueryRecord {
  readonly recordKey: string
  readonly blockIndex: number
  readonly filePath: string
  readonly fileSha256?: string
  readonly recordDigest?: string
  readonly recipeId: string
  readonly placement?: string
  readonly facet?: string
  readonly headingPath?: readonly string[]
  readonly identity?: string
  readonly aliases?: readonly string[]
  readonly status?: string
  readonly category?: string
  readonly data: Readonly<Record<string, unknown>>
}

export interface MetaHeadingsSlot {
  readonly id: string
  readonly labels: readonly string[]
  readonly to?: string
  readonly required?: boolean
  readonly format?: string
  readonly writable?: boolean
  readonly source?: string
  readonly priority?: number
  readonly collected: boolean
}

export interface MetaHeadingsRecord {
  readonly filePath: string
  readonly blockIndex: number
  readonly identity?: string
  readonly recipeId: string
  readonly headingPath?: readonly string[]
  readonly slots: readonly MetaHeadingsSlot[]
}

export interface EntitySlotSnapshot {
  readonly entityId: string
  readonly recipeId: string
  readonly filePath: string
  readonly headingPath?: readonly string[]
  readonly title?: string
  readonly status?: string
  readonly headingOwnedPaths: readonly string[]
  readonly data: Readonly<Record<string, unknown>>
  readonly openSlots: readonly OpenSlot[]
  readonly totalTrackedSlots: number
  readonly openSlotCount: number
  readonly ready: boolean
}

export interface WorkspaceSlotScanReport {
  readonly workspaceDir: string
  readonly blueprintId?: string
  readonly stageId?: string
  readonly scannedAt: string
  readonly totalRecords: number
  readonly matchedRecords: number
  readonly totalOpenSlots: number
  readonly entities: readonly EntitySlotSnapshot[]
  readonly openSlots: readonly OpenSlot[]
  readonly idsByRecipe: Readonly<Record<string, readonly string[]>>
  readonly allRecords: readonly MetaQueryRecord[]
  readonly missingLinkReport?: MissingLinkGateReport
}

export interface UpstreamEntitySummary {
  readonly entityId: string
  readonly recipeId: string
  readonly filePath: string
  readonly fields: Readonly<Record<string, unknown>>
}

export interface StageSchemaBrief {
  readonly recipeId: string
  readonly name: string
  readonly description: string
  readonly authoringGuidelines: readonly string[]
  readonly fields: readonly {
    readonly source: 'frontmatter' | 'section'
    readonly path: string
    readonly valueType: string
    readonly required: boolean
    readonly writable: boolean
    readonly enumValues?: readonly string[]
    readonly targetSchemas?: readonly string[]
    readonly ownedByHeadingSlot?: string
  }[]
  readonly proseSlots: readonly {
    readonly id: string
    readonly labels: readonly string[]
    readonly to?: string
    readonly required: boolean
    readonly format?: string
    readonly writable: boolean
  }[]
}

export interface UpstreamContextSlice {
  readonly stage: ProcedureStageSpec
  readonly ancestorStageIds: readonly string[]
  readonly upstreamEntities: readonly UpstreamEntitySummary[]
  readonly stageSchemas: readonly StageSchemaBrief[]
  readonly idsByRecipe: Readonly<Record<string, readonly string[]>>
}

const PLACEHOLDER_EXACT_PATTERNS = new Set([
  'tbd',
  '<tbd>',
  '[tbd]',
  'todo',
  '<todo>',
  '[todo]',
  'fixme',
  '<fixme>',
  'placeholder',
  '미정',
  '작성 예정',
  '미작성',
  '빈칸',
])

export function isPlaceholderScalar(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return false
  }
  const lower = trimmed.toLowerCase()
  if (PLACEHOLDER_EXACT_PATTERNS.has(lower)) {
    return true
  }
  return /^(?:tbd|<tbd>|todo|<todo>|미정|작성\s*예정)(?:[:\s-].*)?$/i.test(trimmed)
}

export function isMissingOrEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true
  }
  if (typeof value === 'string') {
    return value.trim().length === 0
  }
  if (Array.isArray(value)) {
    return value.length === 0
  }
  return false
}

export function hasPlaceholderValue(value: unknown): boolean {
  if (isPlaceholderScalar(value)) {
    return true
  }
  if (Array.isArray(value)) {
    return value.some((item) => isPlaceholderScalar(item))
  }
  return false
}

export function getByDotPath(obj: Readonly<Record<string, unknown>>, dotPath: string): unknown {
  if (Object.prototype.hasOwnProperty.call(obj, dotPath)) {
    return obj[dotPath]
  }
  const parts = dotPath.split('.')
  let cur: unknown = obj
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return undefined
    }
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function summarizeValue(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (value === null) return 'null'
  if (typeof value === 'string') {
    return value.length > 80 ? `${value.slice(0, 77)}...` : value
  }
  if (Array.isArray(value)) {
    const preview = JSON.stringify(value)
    return preview.length > 80 ? `${preview.slice(0, 77)}...` : preview
  }
  return String(value)
}

function collectCandidateTargets(
  field: RecipeFieldSpec,
  allRecordsByRecipe: ReadonlyMap<string, readonly MetaQueryRecord[]>,
): readonly CandidateTarget[] | undefined {
  const targetSchemas = field.refTarget?.targetSchemas
  if (!targetSchemas || targetSchemas.length === 0) {
    return undefined
  }
  const targets: CandidateTarget[] = []
  const seen = new Set<string>()
  for (const schemaId of targetSchemas) {
    for (const rec of allRecordsByRecipe.get(schemaId) ?? []) {
      const id = rec.identity ?? (typeof rec.data.id === 'string' ? rec.data.id : undefined)
      if (!id || seen.has(id)) continue
      seen.add(id)
      const title =
        typeof rec.data.title === 'string'
          ? rec.data.title
          : typeof rec.data.storeName === 'string'
            ? rec.data.storeName
            : typeof rec.data.docTitle === 'string'
              ? rec.data.docTitle
              : undefined
      targets.push({
        id,
        recipeId: rec.recipeId,
        ...(title ? { title } : {}),
        filePath: rec.filePath,
      })
    }
  }
  return targets.length > 0 ? targets : []
}

function buildFieldHint(field: RecipeFieldSpec, reason: OpenSlotReason): string {
  const base = field.description ?? `Fill ${field.source} field '${field.path}' (${field.valueType}).`
  if (reason === 'broken-ref' && field.refTarget?.targetSchemas?.length) {
    return `${base} Broken reference detected; choose a valid ID from target recipe(s): ${field.refTarget.targetSchemas.join(', ')}.`
  }
  if (field.enumValues && field.enumValues.length > 0) {
    return `${base} Allowed values: ${field.enumValues.join(' | ')}.`
  }
  return base
}

function checkFieldValueReason(params: {
  readonly entityId: string
  readonly field: RecipeFieldSpec
  readonly value: unknown
  readonly required: boolean
  readonly brokenEdgesByEntityField: ReadonlyMap<string, GraphEdgeSummary>
  readonly brokenEdgesByEntity: ReadonlyMap<string, readonly GraphEdgeSummary[]>
  readonly schemaMismatchesForFile: readonly string[]
}): OpenSlotReason | undefined {
  const {
    entityId,
    field,
    value,
    required,
    brokenEdgesByEntityField,
    brokenEdgesByEntity,
    schemaMismatchesForFile,
  } = params

  // 1. Broken section-ref check
  const directBroken = brokenEdgesByEntityField.get(`${entityId}::${field.path}`)
  if (directBroken) {
    return 'broken-ref'
  }
  const entityBroken = brokenEdgesByEntity.get(entityId) ?? []
  if (
    entityBroken.some(
      (edge) =>
        edge.kind === 'section-ref' &&
        (edge.fieldPath === field.path ||
          (typeof value === 'string' && edge.target === value) ||
          (Array.isArray(value) && value.includes(edge.target))),
    )
  ) {
    return 'broken-ref'
  }

  // 2. Missing vs placeholder
  if (hasPlaceholderValue(value)) {
    return 'placeholder'
  }
  if (isMissingOrEmptyValue(value)) {
    return required ? 'missing' : undefined
  }

  // 3. Inline enum / pattern / CLI mismatch checks
  if (field.enumValues && field.enumValues.length > 0) {
    if (typeof value === 'string' && !field.enumValues.includes(value)) {
      return 'schema-mismatch'
    }
    if (Array.isArray(value) && value.some((v) => !field.enumValues!.includes(String(v)))) {
      return 'schema-mismatch'
    }
  }
  if (field.pattern && typeof value === 'string') {
    const regex = new RegExp(field.pattern)
    if (!regex.test(value)) {
      return 'schema-mismatch'
    }
  }
  if (schemaMismatchesForFile.some((msg) => msg.includes(`'${field.path}'`) || msg.includes(field.path))) {
    return 'schema-mismatch'
  }

  return undefined
}

function collectHeadingSlotsForRecord(
  recipe: CompiledRecipeGuide,
  headingsRecord: MetaHeadingsRecord | undefined,
  catalog: WorkspaceRecipeCatalog,
): readonly MetaHeadingsSlot[] {
  if (headingsRecord && headingsRecord.slots.length > 0) {
    return headingsRecord.slots
  }

  const slotsById = new Map<string, MetaHeadingsSlot>()
  const profileSlots =
    (catalog.domainProfile.headingDefaults?.collectHeadingsBySchema?.[recipe.id] as
      | Readonly<Record<string, Record<string, unknown>>>
      | undefined) ?? {}

  for (const [id, rawSpec] of Object.entries(profileSlots)) {
    const labels = Array.isArray(rawSpec.labels) ? rawSpec.labels.map(String) : [id]
    slotsById.set(id, {
      id,
      labels,
      ...(typeof rawSpec.to === 'string' ? { to: rawSpec.to } : {}),
      required: Boolean(rawSpec.required),
      ...(typeof rawSpec.format === 'string' ? { format: rawSpec.format } : {}),
      writable: rawSpec.writable !== false,
      source: 'profile-schema',
      collected: false,
    })
  }

  for (const proseSlot of (recipe.proseSlots ?? []) as readonly RecipeProseSlotSpec[]) {
    if (!slotsById.has(proseSlot.id)) {
      slotsById.set(proseSlot.id, {
        id: proseSlot.id,
        labels: proseSlot.labels,
        required: Boolean(proseSlot.required),
        ...(proseSlot.format ? { format: proseSlot.format } : {}),
        writable: proseSlot.writable !== false,
        source: 'recipe-prose-slot',
        collected: false,
      })
    }
  }

  return Array.from(slotsById.values())
}

/**
 * Deterministically scans an `md-meta` workspace for open, placeholder, uncollected,
 * broken-reference, or schema-mismatched slots across frontmatter, section YAML, and prose headings.
 */
export function scanWorkspaceOpenSlots(params: {
  readonly workspaceDir: string
  readonly blueprint?: ProcedureBlueprint
  readonly stageId?: string
  readonly entityIdFilter?: string
  readonly catalog?: WorkspaceRecipeCatalog
  readonly includeMissingLinkReport?: boolean
  readonly adapter?: MetaPlatformAdapter
}): WorkspaceSlotScanReport {
  const { workspaceDir, blueprint, stageId, entityIdFilter } = params
  const adapter = params.adapter ?? defaultMetaPlatformAdapter
  const docsSubdir = blueprint?.platform.docsSubdir ?? 'docs'
  const schemasRelPath = blueprint?.platform.schemasRelPath ?? 'schemas'
  const profileRelPath = blueprint?.platform.profileRelPath ?? 'config/profile.json'

  const scope: MetaWorkspaceScope = {
    workspaceDir,
    docsSubdir,
    schemasRelPath,
    profileRelPath,
  }

  const catalog = params.catalog ?? inspectWorkspaceRecipes(workspaceDir)

  const stage: ProcedureStageSpec | undefined =
    stageId && blueprint ? blueprint.stages.find((s) => s.id === stageId) : undefined
  if (stageId && blueprint && !stage) {
    throw new Error(`Stage '${stageId}' not found in blueprint '${blueprint.id}'.`)
  }

  const queryRes = adapter.query(scope)

  if (!queryRes.ok || !queryRes.data) {
    throw new Error(
      `meta query failed for '${workspaceDir}': ${queryRes.errorMessage ?? queryRes.stderr}`,
    )
  }

  const headingsRes = adapter.headings(scope)

  const allRecords = (queryRes.data.records ?? []) as MetaQueryRecord[]
  const headingsRecords =
    headingsRes.ok && headingsRes.data
      ? ((headingsRes.data.records ?? []) as MetaHeadingsRecord[])
      : []

  const missingLinkReport =
    params.includeMissingLinkReport === false
      ? undefined
      : evaluateMissingLinkGate({
          workspaceDir,
          docsSubdir,
          schemasRelPath,
          profileRelPath,
          adapter,
        })

  // Build global lookup indices across all records (so stage scans still see upstream targets)
  const recordsByRecipe = new Map<string, MetaQueryRecord[]>()
  const idsByRecipeMutable: Record<string, string[]> = {}
  for (const rec of allRecords) {
    const list = recordsByRecipe.get(rec.recipeId) ?? []
    list.push(rec)
    recordsByRecipe.set(rec.recipeId, list)

    const id = rec.identity ?? (typeof rec.data.id === 'string' ? rec.data.id : undefined)
    if (id) {
      idsByRecipeMutable[rec.recipeId] = idsByRecipeMutable[rec.recipeId] ?? []
      if (!idsByRecipeMutable[rec.recipeId].includes(id)) {
        idsByRecipeMutable[rec.recipeId].push(id)
      }
    }
  }
  for (const ids of Object.values(idsByRecipeMutable)) {
    ids.sort()
  }

  const headingsByFileBlock = new Map<string, MetaHeadingsRecord>()
  const headingsByIdentity = new Map<string, MetaHeadingsRecord>()
  for (const hRec of headingsRecords) {
    headingsByFileBlock.set(`${hRec.filePath}#${hRec.blockIndex}`, hRec)
    if (hRec.identity) {
      headingsByIdentity.set(hRec.identity, hRec)
    }
  }

  const brokenEdgesByEntityField = new Map<string, GraphEdgeSummary>()
  const brokenEdgesByEntity = new Map<string, GraphEdgeSummary[]>()
  const schemaMismatchesByFile = new Map<string, string[]>()

  if (missingLinkReport) {
    for (const edge of missingLinkReport.brokenGraphEdges) {
      const entityId = edge.sourceIdentity
      if (entityId) {
        if (edge.fieldPath) {
          brokenEdgesByEntityField.set(`${entityId}::${edge.fieldPath}`, edge)
        }
        const list = brokenEdgesByEntity.get(entityId) ?? []
        list.push(edge)
        brokenEdgesByEntity.set(entityId, list)
      }
    }
    for (const mismatch of missingLinkReport.schemaMismatches) {
      const list = schemaMismatchesByFile.get(mismatch.filePath) ?? []
      list.push(mismatch.message)
      schemaMismatchesByFile.set(mismatch.filePath, list)
    }
  }

  const allowedRecipes = stage ? new Set(stage.targetRecipes) : undefined
  const stageRequiredFm = new Set(stage?.requiredSlots.frontmatterPaths ?? [])
  const stageRequiredSec = new Set(stage?.requiredSlots.sectionPaths ?? [])
  const stageRequiredProse = new Set(stage?.requiredSlots.proseSlots ?? [])

  const snapshots: EntitySlotSnapshot[] = []
  const allOpenSlots: OpenSlot[] = []

  for (const record of allRecords) {
    if (allowedRecipes && !allowedRecipes.has(record.recipeId)) {
      continue
    }

    const entityId =
      record.identity ??
      (typeof record.data.id === 'string' && record.data.id.trim().length > 0
        ? record.data.id.trim()
        : record.recordKey)

    if (entityIdFilter && entityId !== entityIdFilter) {
      continue
    }

    const recipe = catalog.recipesById[record.recipeId]
    if (!recipe) {
      continue
    }

    const headingsRecord =
      headingsByFileBlock.get(record.recordKey) ??
      headingsByFileBlock.get(`${record.filePath}#${record.blockIndex}`) ??
      headingsByIdentity.get(entityId)

    const headingSlots = collectHeadingSlotsForRecord(recipe, headingsRecord, catalog)

    // Axis A guard: any YAML path listed as a `to:` target in collectHeadings
    // is owned by its prose heading slot and MUST be modified via `meta prose`.
    const headingOwnedSet = new Set<string>()
    for (const hSlot of headingSlots) {
      if (hSlot.to && hSlot.to.trim().length > 0) {
        headingOwnedSet.add(hSlot.to.trim())
      }
    }

    const openSlots: OpenSlot[] = []
    let trackedCount = 0
    const schemaMismatchesForFile = schemaMismatchesByFile.get(record.filePath) ?? []

    // 1. Inspect Frontmatter fields
    for (const field of recipe.frontmatterFields) {
      if (headingOwnedSet.has(field.path)) {
        continue
      }
      const required = Boolean(field.required) || stageRequiredFm.has(field.path)
      trackedCount += 1
      const value = getByDotPath(record.data, field.path)
      const reason = checkFieldValueReason({
        entityId,
        field,
        value,
        required,
        brokenEdgesByEntityField,
        brokenEdgesByEntity,
        schemaMismatchesForFile,
      })

      if (reason) {
        const candidateTargets = collectCandidateTargets(field, recordsByRecipe)
        const slot: OpenSlot = {
          slotKey: `${entityId}::frontmatter::${field.path}`,
          entityId,
          recipeId: record.recipeId,
          filePath: record.filePath,
          ...(record.headingPath ? { headingPath: record.headingPath.join(' > ') } : {}),
          kind: 'frontmatter',
          pathOrSlotId: field.path,
          valueType: field.valueType,
          required,
          writable: field.writable !== false,
          reason,
          ...(value !== undefined ? { currentValueSummary: summarizeValue(value) } : {}),
          ...(field.enumValues ? { enumValues: [...field.enumValues] } : {}),
          ...(candidateTargets ? { candidateTargets: [...candidateTargets] } : {}),
          hint: buildFieldHint(field, reason),
        }
        openSlots.push(slot)
        allOpenSlots.push(slot)
      }
    }

    // 2. Inspect Section YAML fields (excluding Axis-A `to:` targets)
    for (const field of recipe.sectionFields) {
      if (headingOwnedSet.has(field.path)) {
        continue
      }
      const required = Boolean(field.required) || stageRequiredSec.has(field.path)
      trackedCount += 1
      const value = getByDotPath(record.data, field.path)
      const reason = checkFieldValueReason({
        entityId,
        field,
        value,
        required,
        brokenEdgesByEntityField,
        brokenEdgesByEntity,
        schemaMismatchesForFile,
      })

      if (reason) {
        const candidateTargets = collectCandidateTargets(field, recordsByRecipe)
        const slot: OpenSlot = {
          slotKey: `${entityId}::section::${field.path}`,
          entityId,
          recipeId: record.recipeId,
          filePath: record.filePath,
          ...(record.headingPath ? { headingPath: record.headingPath.join(' > ') } : {}),
          kind: 'section',
          pathOrSlotId: field.path,
          valueType: field.valueType,
          required,
          writable: field.writable !== false,
          reason,
          ...(value !== undefined ? { currentValueSummary: summarizeValue(value) } : {}),
          ...(field.enumValues ? { enumValues: [...field.enumValues] } : {}),
          ...(candidateTargets ? { candidateTargets: [...candidateTargets] } : {}),
          hint: buildFieldHint(field, reason),
        }
        openSlots.push(slot)
        allOpenSlots.push(slot)
      }
    }

    // 3. Inspect Prose / collectHeadings slots
    for (const hSlot of headingSlots) {
      const matchesStageProse =
        stageRequiredProse.has(hSlot.id) || hSlot.labels.some((lbl) => stageRequiredProse.has(lbl))
      const required = Boolean(hSlot.required) || matchesStageProse
      trackedCount += 1

      const collectedValue = hSlot.to ? getByDotPath(record.data, hSlot.to) : undefined
      const brokenProseEdge = (brokenEdgesByEntity.get(entityId) ?? []).find(
        (e) => e.kind === 'prose-link',
      )

      let proseReason: OpenSlotReason | undefined
      if (hasPlaceholderValue(collectedValue)) {
        proseReason = 'placeholder'
      } else if (required && !hSlot.collected) {
        proseReason = 'uncollected'
      } else if (required && hSlot.to && isMissingOrEmptyValue(collectedValue)) {
        proseReason = 'missing'
      } else if (brokenProseEdge && (hSlot.format === 'bullets' || hSlot.to === 'scenarios')) {
        proseReason = 'broken-ref'
      }

      if (proseReason) {
        const primaryLabel = hSlot.labels[0] ?? hSlot.id
        const slot: OpenSlot = {
          slotKey: `${entityId}::prose::${hSlot.id}`,
          entityId,
          recipeId: record.recipeId,
          filePath: record.filePath,
          ...(record.headingPath ? { headingPath: record.headingPath.join(' > ') } : {}),
          kind: 'prose',
          pathOrSlotId: hSlot.id,
          labels: [...hSlot.labels],
          valueType: hSlot.format === 'bullets' ? 'string[]' : 'string',
          required,
          writable: hSlot.writable !== false,
          reason: proseReason,
          ...(collectedValue !== undefined
            ? { currentValueSummary: summarizeValue(collectedValue) }
            : {}),
          hint: `Write section '${primaryLabel}' (${hSlot.id}, format: ${hSlot.format ?? 'text'}${hSlot.to ? `, collected -> '${hSlot.to}'` : ''}) using meta prose.`,
        }
        openSlots.push(slot)
        allOpenSlots.push(slot)
      }
    }

    const title =
      typeof record.data.title === 'string'
        ? record.data.title
        : typeof record.data.storeName === 'string'
          ? record.data.storeName
          : record.headingPath?.[record.headingPath.length - 1]

    snapshots.push({
      entityId,
      recipeId: record.recipeId,
      filePath: record.filePath,
      ...(record.headingPath ? { headingPath: [...record.headingPath] } : {}),
      ...(title ? { title } : {}),
      ...(typeof record.status === 'string' ? { status: record.status } : {}),
      headingOwnedPaths: Array.from(headingOwnedSet).sort(),
      data: record.data,
      openSlots,
      totalTrackedSlots: trackedCount,
      openSlotCount: openSlots.length,
      ready: openSlots.length === 0,
    })
  }

  return {
    workspaceDir,
    ...(blueprint ? { blueprintId: blueprint.id } : {}),
    ...(stage ? { stageId: stage.id } : {}),
    scannedAt: new Date().toISOString(),
    totalRecords: allRecords.length,
    matchedRecords: snapshots.length,
    totalOpenSlots: allOpenSlots.length,
    entities: snapshots,
    openSlots: allOpenSlots,
    idsByRecipe: idsByRecipeMutable,
    allRecords,
    ...(missingLinkReport ? { missingLinkReport } : {}),
  }
}

/**
 * Slices bounded context from topological ancestor stages + recipe field/prose contracts
 * so a stage's slot-filling LLM or UI sees only what it needs.
 */
export function sliceUpstreamContext(params: {
  readonly scan: WorkspaceSlotScanReport
  readonly blueprint: ProcedureBlueprint
  readonly stageId: string
  readonly catalog: WorkspaceRecipeCatalog
}): UpstreamContextSlice {
  const { scan, blueprint, stageId, catalog } = params
  const stageById = new Map(blueprint.stages.map((s) => [s.id, s]))
  const stage = stageById.get(stageId)
  if (!stage) {
    throw new Error(`Stage '${stageId}' not found in blueprint '${blueprint.id}'.`)
  }

  // BFS/DFS for transitive ancestors
  const ancestorIds: string[] = []
  const visited = new Set<string>()
  const queue = [...stage.dependsOn]
  while (queue.length > 0) {
    const depId = queue.shift()!
    if (visited.has(depId)) continue
    visited.add(depId)
    ancestorIds.push(depId)
    const depStage = stageById.get(depId)
    if (depStage) {
      queue.push(...depStage.dependsOn)
    }
  }

  const upstreamRecipes = new Set<string>()
  for (const ancId of ancestorIds) {
    for (const rId of stageById.get(ancId)?.targetRecipes ?? []) {
      upstreamRecipes.add(rId)
    }
  }

  const upstreamEntities: UpstreamEntitySummary[] = []
  if (stage.contextSlice.includeUpstreamEntities && upstreamRecipes.size > 0) {
    const fieldAllow = stage.contextSlice.upstreamFieldPaths
    for (const rec of scan.allRecords) {
      if (!upstreamRecipes.has(rec.recipeId)) continue
      const entityId =
        rec.identity ?? (typeof rec.data.id === 'string' ? rec.data.id : rec.recordKey)
      const projected: Record<string, unknown> = {}
      for (const fieldPath of fieldAllow) {
        const val = getByDotPath(rec.data, fieldPath)
        if (val !== undefined) {
          projected[fieldPath] = val
        }
      }
      upstreamEntities.push({
        entityId,
        recipeId: rec.recipeId,
        filePath: rec.filePath,
        fields: projected,
      })
      if (upstreamEntities.length >= stage.contextSlice.maxUpstreamEntities) {
        break
      }
    }
  }

  const stageSchemas: StageSchemaBrief[] = []
  if (stage.contextSlice.includeSchemaSummary) {
    const profileHeadings = catalog.domainProfile.headingDefaults?.collectHeadingsBySchema ?? {}
    for (const recipeId of stage.targetRecipes) {
      const recipe = catalog.recipesById[recipeId]
      if (!recipe) continue
      const rawHeadingMap = (profileHeadings[recipeId] ?? {}) as Readonly<
        Record<string, Record<string, unknown>>
      >
      const pathToHeadingSlot = new Map<string, string>()
      const proseSlots: StageSchemaBrief['proseSlots'][number][] = []

      for (const [slotId, rawSpec] of Object.entries(rawHeadingMap)) {
        const to = typeof rawSpec.to === 'string' ? rawSpec.to : undefined
        if (to) pathToHeadingSlot.set(to, slotId)
        proseSlots.push({
          id: slotId,
          labels: Array.isArray(rawSpec.labels) ? rawSpec.labels.map(String) : [slotId],
          ...(to ? { to } : {}),
          required: Boolean(rawSpec.required),
          ...(typeof rawSpec.format === 'string' ? { format: rawSpec.format } : {}),
          writable: rawSpec.writable !== false,
        })
      }

      const fields: StageSchemaBrief['fields'][number][] = [
        ...recipe.frontmatterFields.map((f) => ({
          source: 'frontmatter' as const,
          path: f.path,
          valueType: f.valueType,
          required: Boolean(f.required),
          writable: f.writable !== false,
          ...(f.enumValues ? { enumValues: [...f.enumValues] } : {}),
          ...(f.refTarget?.targetSchemas ? { targetSchemas: [...f.refTarget.targetSchemas] } : {}),
          ...(pathToHeadingSlot.has(f.path)
            ? { ownedByHeadingSlot: pathToHeadingSlot.get(f.path) }
            : {}),
        })),
        ...recipe.sectionFields.map((f) => ({
          source: 'section' as const,
          path: f.path,
          valueType: f.valueType,
          required: Boolean(f.required),
          writable: f.writable !== false,
          ...(f.enumValues ? { enumValues: [...f.enumValues] } : {}),
          ...(f.refTarget?.targetSchemas ? { targetSchemas: [...f.refTarget.targetSchemas] } : {}),
          ...(pathToHeadingSlot.has(f.path)
            ? { ownedByHeadingSlot: pathToHeadingSlot.get(f.path) }
            : {}),
        })),
      ]

      stageSchemas.push({
        recipeId: recipe.id,
        name: recipe.name,
        description: recipe.description,
        authoringGuidelines: [...(recipe.authoringGuidelines ?? [])],
        fields,
        proseSlots,
      })
    }
  }

  return {
    stage,
    ancestorStageIds: ancestorIds,
    upstreamEntities,
    stageSchemas,
    idsByRecipe: scan.idsByRecipe,
  }
}
