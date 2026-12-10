/**
 * Dynamic `md-meta` Recipe Inspection, Compilation (`sync-marker`),
 * Assignment, and Sample Scaffolding powered by `@spec-platform/platform-cli`.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { ModelMessage } from 'ai'
import { z } from 'zod'
export const DEFAULT_SPEC_OPS_DIR = resolve(import.meta.dirname, '../../spec-ops')

export const DEFAULT_PLATFORM_CLI_PATH = resolve(
  process.env.SPEC_MANAGEMENT_PLATFORM_ROOT
    ? join(process.env.SPEC_MANAGEMENT_PLATFORM_ROOT, 'packages/platform-cli/dist/index.js')
    : '/Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js',
)

export function getPlatformCliPath(): string {
  if (process.env.SPEC_PLATFORM_CLI_PATH) return process.env.SPEC_PLATFORM_CLI_PATH
  if (process.env.SPEC_MANAGEMENT_PLATFORM_ROOT) {
    return resolve(
      join(process.env.SPEC_MANAGEMENT_PLATFORM_ROOT, 'packages/platform-cli/dist/index.js'),
    )
  }
  return DEFAULT_PLATFORM_CLI_PATH
}

export interface RecipeFieldSpec {
  readonly path: string
  readonly column?: string
  readonly source: 'frontmatter' | 'section'
  readonly valueType: string
  readonly required?: boolean
  readonly role?: string
  readonly pattern?: string
  readonly enumValues?: readonly string[]
  readonly writable?: boolean
  readonly min?: number
  readonly max?: number
  readonly aggregation?: string
  readonly refTarget?: {
    readonly kind?: 'section' | 'resource' | 'external'
    readonly targetSchemas?: readonly string[]
    readonly allowAnchor?: boolean
  }
  readonly description?: string
}

export interface RecipeProseSlotSpec {
  readonly id: string
  readonly labels: readonly string[]
  readonly column?: string
  readonly format?: string
  readonly required?: boolean
  readonly writable?: boolean
  readonly description?: string
}

export interface CompiledRecipeGuide {
  readonly schemaVersion?: string
  readonly id: string
  readonly name: string
  readonly description: string
  readonly purpose?: string
  readonly version: string
  readonly canonicalId?: string
  readonly whenToUse?: string
  readonly authoringGuidelines?: readonly string[]
  readonly tags?: readonly string[]
  readonly owner?: string
  readonly discriminators?: readonly string[]
  readonly filePatterns?: readonly string[]
  readonly frontmatterFields: readonly RecipeFieldSpec[]
  readonly sectionFields: readonly RecipeFieldSpec[]
  readonly proseSlots?: readonly RecipeProseSlotSpec[]
}

export interface RecipeRegistryEntrySummary {
  readonly id: string
  readonly version: string
  readonly name: string
  readonly description: string
  readonly purpose?: string
  readonly whenToUse?: string
  readonly file: string
  readonly sha256?: string
  readonly discriminators?: readonly string[]
  readonly filePatterns?: readonly string[]
  readonly tags?: readonly string[]
  readonly owner?: string
}

export interface DomainProfileSummary {
  readonly format: string
  readonly id: string
  readonly name: string
  readonly version: string
  readonly schemas: {
    readonly schemasDir: string
    readonly registry: string
    readonly defaultSchemaId?: string
  }
  readonly headingDefaults?: {
    readonly collectHeadingsBySchema?: Readonly<
      Record<string, Readonly<Record<string, unknown>>>
    >
  }
}

export interface WorkspaceRecipeCatalog {
  readonly specOpsDir: string
  readonly domainProfile: DomainProfileSummary
  readonly entries: readonly RecipeRegistryEntrySummary[]
  readonly recipesById: Readonly<Record<string, CompiledRecipeGuide>>
}

export interface RecipeAssignmentBundle {
  readonly recipe: CompiledRecipeGuide
  readonly matchedBy: 'explicit' | 'file-pattern' | 'default'
  readonly collectHeadings: Readonly<Record<string, unknown>>
  readonly promptContract: string
}

export interface CliExecResult<T = unknown> {
  readonly ok: boolean
  readonly exitCode: number
  readonly data?: T
  readonly stdout: string
  readonly stderr: string
  readonly errorMessage?: string
}

export function runPlatformMetaCli<T = unknown>(
  args: readonly string[],
  cwd: string,
): CliExecResult<T> {
  const cliPath = getPlatformCliPath()
  try {
    const stdout = execFileSync(process.execPath, [cliPath, 'meta', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 8 * 1024 * 1024,
    })
    let data: T | undefined
    const trimmed = stdout.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        data = JSON.parse(trimmed) as T
      } catch {
        // leave undefined if output is non-JSON text
      }
    }
    return {
      ok: true,
      exitCode: 0,
      ...(data !== undefined ? { data } : {}),
      stdout,
      stderr: '',
    }
  } catch (err: unknown) {
    const e = err as {
      status?: number
      stdout?: Buffer | string
      stderr?: Buffer | string
      message?: string
    }
    const stdout =
      typeof e.stdout === 'string'
        ? e.stdout
        : Buffer.isBuffer(e.stdout)
          ? e.stdout.toString('utf8')
          : ''
    const stderr =
      typeof e.stderr === 'string'
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString('utf8')
          : ''
    let data: T | undefined
    const candidate = stdout.trim() || stderr.trim()
    if (candidate.startsWith('{') || candidate.startsWith('[')) {
      try {
        data = JSON.parse(candidate) as T
      } catch {
        // ignore parse failure on error path
      }
    }
    return {
      ok: false,
      exitCode: typeof e.status === 'number' ? e.status : 1,
      ...(data !== undefined ? { data } : {}),
      stdout,
      stderr,
      errorMessage: e.message ?? 'CLI execution failed',
    }
  }
}

export function inspectWorkspaceRecipes(
  specOpsDir: string = DEFAULT_SPEC_OPS_DIR,
  options?: { readonly profileRelPath?: string },
): WorkspaceRecipeCatalog {
  const absDir = resolve(specOpsDir)
  let profilePath: string
  if (options?.profileRelPath) {
    profilePath = resolve(absDir, options.profileRelPath)
  } else {
    const nested = join(absDir, 'config', 'profile.json')
    const rootLevel = join(absDir, 'profile.json')
    profilePath = existsSync(nested) ? nested : existsSync(rootLevel) ? rootLevel : nested
  }

  const domainProfile = JSON.parse(
    readFileSync(profilePath, 'utf8'),
  ) as DomainProfileSummary

  const profileDir = dirname(profilePath)
  const schemasDir = domainProfile.schemas?.schemasDir
    ? resolve(profileDir, domainProfile.schemas.schemasDir)
    : join(absDir, 'schemas')
  const registryPath = domainProfile.schemas?.registry
    ? resolve(profileDir, domainProfile.schemas.registry)
    : join(schemasDir, 'registry.json')

  const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
    entries: RecipeRegistryEntrySummary[]
  }

  const recipesById: Record<string, CompiledRecipeGuide> = {}
  for (const entry of registry.entries) {
    const shown = runPlatformMetaCli<CompiledRecipeGuide>(
      ['recipes', 'show', entry.id, '--schemas-dir', schemasDir, '--guide', '--json'],
      absDir,
    )
    if (shown.ok && shown.data) {
      recipesById[entry.id] = shown.data
    } else {
      const recipeFile = join(schemasDir, entry.file)
      if (existsSync(recipeFile)) {
        recipesById[entry.id] = JSON.parse(
          readFileSync(recipeFile, 'utf8'),
        ) as CompiledRecipeGuide
      }
    }
  }

  return {
    specOpsDir: absDir,
    domainProfile,
    entries: registry.entries,
    recipesById,
  }
}

function matchesSimpleGlob(filePath: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
  const re = new RegExp(`^${escaped}$`, 'i')
  const basename = filePath.split('/').pop() ?? filePath
  return re.test(filePath) || re.test(basename)
}

export function renderRecipePromptContract(params: {
  readonly recipe: CompiledRecipeGuide
  readonly collectHeadings: Readonly<Record<string, unknown>>
}): string {
  const { recipe, collectHeadings } = params
  const reqFm = recipe.frontmatterFields
    .filter((f) => f.required)
    .map((f) => `${f.path} (${f.valueType})`)
  const reqSec = recipe.sectionFields
    .filter((f) => f.required)
    .map((f) => {
      const extra: string[] = [f.valueType]
      if (f.role && f.role !== 'none') extra.push(`role=${f.role}`)
      if (f.pattern) extra.push(`pattern=${f.pattern}`)
      if (f.enumValues?.length) extra.push(`enum=${f.enumValues.join('|')}`)
      if (f.refTarget?.targetSchemas?.length) {
        extra.push(`targets=${f.refTarget.targetSchemas.join('|')}`)
      }
      return `${f.path} [${extra.join(', ')}]`
    })
  const optSec = recipe.sectionFields
    .filter((f) => !f.required)
    .map((f) => {
      const extra: string[] = [f.valueType]
      if (f.role && f.role !== 'none') extra.push(`role=${f.role}`)
      if (f.enumValues?.length) extra.push(`enum=${f.enumValues.join('|')}`)
      if (f.refTarget?.targetSchemas?.length) {
        extra.push(`targets=${f.refTarget.targetSchemas.join('|')}`)
      }
      return `${f.path} [${extra.join(', ')}]`
    })

  const headingLines = Object.entries(collectHeadings).map(([slot, cfg]) => {
    const obj = cfg as {
      labels?: readonly string[]
      to?: string
      format?: string
      required?: boolean
    }
    const label = obj.labels?.[0] ?? slot
    const target = obj.to ? ` -> YAML \`${obj.to}\` (헤딩으로 수집되므로 YAML에 중복 선언 금지)` : ''
    return `- \`#### ${label}\` (format=${obj.format ?? 'text'}, required=${Boolean(obj.required)})${target}`
  })

  return [
    `### 부여된 md-meta 레시피 계약: \`${recipe.id}\` (v${recipe.version})`,
    `- 용도: ${recipe.purpose ?? recipe.description}`,
    `- 필수 Frontmatter: ${reqFm.join(', ') || '없음'} (권장: \`defaultSectionSchema: ${recipe.id}\`)`,
    `- 필수 Section 필드: ${reqSec.join(', ') || '없음'}`,
    `- 선택 Section 필드: ${optSec.join(', ') || '없음'}`,
    ...(headingLines.length > 0
      ? ['- Layer 1.5 자동 수집 헤딩 슬롯:', ...headingLines]
      : []),
    ...(recipe.authoringGuidelines?.length
      ? ['- 레시피 가이드라인:', ...recipe.authoringGuidelines.map((g) => `  - ${g}`)]
      : []),
  ].join('\n')
}

export function resolveRecipeForRequest(
  catalog: WorkspaceRecipeCatalog,
  request: {
    readonly recipeId?: string
    readonly targetPaths?: readonly string[]
    readonly prompt?: string
  },
): RecipeAssignmentBundle {
  let matchedBy: RecipeAssignmentBundle['matchedBy'] = 'default'
  let selected: CompiledRecipeGuide | undefined

  if (request.recipeId && catalog.recipesById[request.recipeId]) {
    selected = catalog.recipesById[request.recipeId]
    matchedBy = 'explicit'
  }

  if (!selected && request.targetPaths?.length) {
    for (const entry of catalog.entries) {
      const patterns = entry.filePatterns ?? []
      if (
        patterns.some((pat) =>
          request.targetPaths!.some((tp) => matchesSimpleGlob(tp, pat)),
        )
      ) {
        selected = catalog.recipesById[entry.id]
        if (selected) {
          matchedBy = 'file-pattern'
          break
        }
      }
    }
  }

  if (!selected) {
    const fallbackId =
      catalog.domainProfile.schemas.defaultSchemaId ?? catalog.entries[0]?.id
    if (!fallbackId || !catalog.recipesById[fallbackId]) {
      throw new Error(
        `No compiled recipe found in ${catalog.specOpsDir}/schemas`,
      )
    }
    selected = catalog.recipesById[fallbackId]
    matchedBy = 'default'
  }

  const collectHeadings =
    catalog.domainProfile.headingDefaults?.collectHeadingsBySchema?.[selected.id] ??
    {}

  return {
    recipe: selected,
    matchedBy,
    collectHeadings,
    promptContract: renderRecipePromptContract({
      recipe: selected,
      collectHeadings,
    }),
  }
}

export const SharedMarkerProfileCategoryZodSchema = z.object({
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/),
  title: z.string().min(1),
  purpose: z.enum(['constraint', 'rationale']),
  propagate: z.boolean().optional(),
})

export const SharedMarkerDefinitionZodSchema = z.object({
  name: z.string().min(1),
  purpose: z.enum([
    'identity',
    'reference',
    'classification',
    'constraint',
    'rationale',
    'metric',
    'code-edge',
  ]),
  category: z.string().optional(),
  surface: z.enum(['doc', 'both', 'code']),
  source: z.enum(['frontmatter', 'section']).optional(),
  valueType: z
    .enum([
      'string',
      'number',
      'integer',
      'boolean',
      'string[]',
      'number[]',
      'object',
      'enum',
      'string|object',
    ])
    .optional(),
  required: z.boolean().optional(),
  writable: z.boolean().optional(),
  badge: z.boolean().optional(),
  pattern: z.string().optional(),
  enumValues: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  aggregation: z.enum(['none', 'max', 'min', 'sum', 'avg', 'count', 'rate']).optional(),
  edgeKind: z.string().optional(),
  column: z.string().optional(),
  description: z.string().min(1),
})

export const SharedMarkerProfileDraftZodSchema = z.object({
  format: z.literal('shared-marker-profile/v1'),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().min(1),
  docProfile: z.object({
    extends: z.array(z.enum(['design', 'specs', 'engineering', 'reference'])).min(1),
  }),
  categories: z.array(SharedMarkerProfileCategoryZodSchema).optional(),
  markers: z.array(SharedMarkerDefinitionZodSchema).min(3),
})

export const RecipeGenerationResultZodSchema = z.object({
  summary: z.string().min(1),
  markerProfile: SharedMarkerProfileDraftZodSchema,
  sampleDocRelPath: z.string().min(1),
  sampleEntityId: z.string().min(1),
  sampleTitle: z.string().min(1),
})

export type SharedMarkerProfileDraft = z.infer<
  typeof SharedMarkerProfileDraftZodSchema
>
export type RecipeGenerationResult = z.infer<
  typeof RecipeGenerationResultZodSchema
>

export interface SyncMarkerAuditReport {
  readonly ok: boolean
  readonly aligned: boolean
  readonly recipeId: string
  readonly domainProfileId: string
  readonly issues: readonly string[]
  readonly verifyRecipesOk: boolean
  readonly verifyIssues: readonly string[]
  readonly files: readonly {
    readonly kind: string
    readonly path: string
    readonly relPath: string
    readonly action: string
    readonly sha256?: string
  }[]
  readonly rawStdout: string
  readonly rawStderr: string
}

export function runSyncMarkerCompileAndAudit(params: {
  readonly workspaceDir: string
  readonly markerProfilePath: string
  readonly recipeId?: string
  readonly domainId?: string
  readonly apply?: boolean
  readonly updateTtscDoc?: boolean
}): SyncMarkerAuditReport {
  const args = [
    'profile',
    'sync-marker',
    '--marker-profile',
    params.markerProfilePath,
    '--root',
    params.workspaceDir,
    '--schemas-dir',
    'schemas',
    '--profile',
    'config/profile.json',
    params.updateTtscDoc ? '--ttsc-doc' : '--no-ttsc-doc',
    ...(params.updateTtscDoc ? ['.ttsc-doc.json'] : []),
    ...(params.recipeId ? ['--recipe-id', params.recipeId] : []),
    ...(params.domainId ? ['--domain-id', params.domainId] : []),
    params.apply ? '--apply' : '--dry-run',
    '--json',
  ]

  const res = runPlatformMetaCli<{
    recipeId?: string
    domainProfileId?: string
    driftAudit?: {
      aligned?: boolean
      issues?: Array<string | { code?: string; message?: string }>
    }
    domainProfileValidation?: {
      valid?: boolean
      errors?: Array<string | { message?: string }>
    }
    files?: Array<{
      kind: string
      path: string
      relPath: string
      action: string
      sha256?: string
    }>
  }>(args, params.workspaceDir)

  const issues: string[] = []
  for (const item of res.data?.driftAudit?.issues ?? []) {
    issues.push(typeof item === 'string' ? item : JSON.stringify(item))
  }
  for (const item of res.data?.domainProfileValidation?.errors ?? []) {
    issues.push(typeof item === 'string' ? item : JSON.stringify(item))
  }
  if (!res.ok && issues.length === 0) {
    issues.push(res.stderr.trim() || res.stdout.trim() || res.errorMessage || 'sync-marker failed')
  }

  let verifyRecipesOk = true
  const verifyIssues: string[] = []
  if (params.apply) {
    const verifyRes = runPlatformMetaCli<{
      valid?: boolean
      errors?: Array<string | { message?: string }>
    }>(
      ['recipes', 'verify', '--schemas-dir', join(params.workspaceDir, 'schemas'), '--json'],
      params.workspaceDir,
    )
    if (!verifyRes.ok) {
      verifyRecipesOk = false
      verifyIssues.push(
        verifyRes.stderr.trim() ||
          verifyRes.stdout.trim() ||
          verifyRes.errorMessage ||
          'meta recipes verify failed',
      )
    }
  }

  const aligned = Boolean(res.ok && res.data?.driftAudit?.aligned !== false)
  return {
    ok: aligned && verifyRecipesOk,
    aligned,
    recipeId: res.data?.recipeId ?? params.recipeId ?? 'unknown',
    domainProfileId: res.data?.domainProfileId ?? params.domainId ?? 'unknown',
    issues: [...issues, ...verifyIssues],
    verifyRecipesOk,
    verifyIssues,
    files: res.data?.files ?? [],
    rawStdout: res.stdout,
    rawStderr: res.stderr,
  }
}

export interface SampleScaffoldVerification {
  readonly ok: boolean
  readonly sampleDocRelPath: string
  readonly sampleContent: string
  readonly metaCheckValid: boolean
  readonly metaCheckErrors: readonly string[]
}

export function scaffoldSampleDocFromRecipe(params: {
  readonly workspaceDir: string
  readonly recipeId: string
  readonly sampleDocRelPath: string
  readonly sampleEntityId: string
  readonly title: string
  readonly markerProfile: SharedMarkerProfileDraft
}): SampleScaffoldVerification {
  const safeRel = params.sampleDocRelPath.replace(/^\/+/, '')
  const normalizedRel = safeRel.startsWith('docs/') ? safeRel : `docs/${safeRel}`
  const targetFull = join(params.workspaceDir, normalizedRel)
  mkdirSync(dirname(targetFull), { recursive: true })

  // Populate frontmatter & section defaults for required custom markers so meta check --strict succeeds cleanly.
  const fmFlags: string[] = [
    '--frontmatter',
    `defaultSectionSchema=${params.recipeId}`,
  ]
  const setFlags: string[] = []
  for (const m of params.markerProfile.markers) {
    if (m.surface === 'code') continue
    const source = m.source ?? 'section'
    if (source === 'frontmatter' && m.required) {
      const val =
        m.name === 'specDomain'
          ? params.recipeId
          : m.name === 'owner'
            ? 'platform-team'
            : `${params.recipeId}-default`
      fmFlags.push('--frontmatter', `${m.name}=${val}`)
    } else if (source === 'section' && m.required && m.name !== 'id') {
      const val =
        m.valueType === 'enum' && m.enumValues?.length
          ? m.enumValues[0]!
          : m.valueType === 'integer' || m.valueType === 'number'
            ? String(m.min ?? 100)
            : `${m.name}-spec`
      setFlags.push('--set', `${m.name}=${val}`)
    }
  }

  const scaffoldRes = runPlatformMetaCli(
    [
      'scaffold',
      '--root',
      params.workspaceDir,
      '--schemas-dir',
      join(params.workspaceDir, 'schemas'),
      '--domain-profile',
      join(params.workspaceDir, 'config', 'profile.json'),
      '--recipe',
      params.recipeId,
      '--out',
      normalizedRel,
      '--id',
      params.sampleEntityId,
      '--title',
      params.title,
      ...fmFlags,
      ...setFlags,
      '--overwrite',
      '--apply',
      '--no-record',
      '--json',
    ],
    params.workspaceDir,
  )

  const sampleContent = existsSync(targetFull)
    ? readFileSync(targetFull, 'utf8')
    : ''

  const checkRes = runPlatformMetaCli<{
    valid?: boolean
    errors?: Array<string | { message?: string; code?: string }>
  }>(
    [
      'check',
      '--root',
      join(params.workspaceDir, 'docs'),
      '--domain-profile',
      join(params.workspaceDir, 'config', 'profile.json'),
      '--strict',
      '--json',
    ],
    params.workspaceDir,
  )

  const checkErrors: string[] = []
  if (!scaffoldRes.ok) {
    checkErrors.push(
      scaffoldRes.stderr.trim() ||
        scaffoldRes.stdout.trim() ||
        'meta scaffold failed',
    )
  }
  if (!checkRes.ok || checkRes.data?.valid === false) {
    for (const err of checkRes.data?.errors ?? []) {
      checkErrors.push(typeof err === 'string' ? err : JSON.stringify(err))
    }
    if (checkErrors.length === 0) {
      checkErrors.push(
        checkRes.stderr.trim() || checkRes.stdout.trim() || 'meta check failed',
      )
    }
  }

  return {
    ok: scaffoldRes.ok && Boolean(checkRes.ok && checkRes.data?.valid !== false),
    sampleDocRelPath: normalizedRel,
    sampleContent,
    metaCheckValid: Boolean(checkRes.ok && checkRes.data?.valid !== false),
    metaCheckErrors: checkErrors,
  }
}

export function buildRecipeDraftMessages(params: {
  readonly recipeId: string
  readonly domainDescription: string
  readonly existingCatalog: WorkspaceRecipeCatalog
  readonly previousErrors?: readonly string[]
}): ModelMessage[] {
  const systemPrompt = [
    'You are an md-meta Shared Marker Profile designer for the spec-management-platform + oa-sdk toolchain.',
    'Generate a valid `shared-marker-profile/v1` JSON contract matching RecipeGenerationResultZodSchema.',
    'Mandatory invariants:',
    '1. `markerProfile.format` MUST be `"shared-marker-profile/v1"`, `id` MUST match the requested kebab-case `recipeId`.',
    '2. Include frontmatter markers: `specDomain` (`surface: "doc"`, `source: "frontmatter"`, `required: true`, `purpose: "identity"`) and `owner` (`surface: "doc"`, `source: "frontmatter"`, `required: true`, `purpose: "classification"`).',
    '3. Include section markers: `id` (`surface: "both"`, `source: "section"`, `required: true`, `purpose: "identity"`, regex `pattern` matching `sampleEntityId`), `status` (`surface: "both"`, `source: "section"`, `required: true`, `valueType: "enum"`, `enumValues: ["draft", "review", "active", "deprecated"]`), plus at least 1 domain-specific constraint or metric marker.',
    '4. `sampleDocRelPath` must start with `docs/specs/` and end with `.md` (e.g. `docs/specs/webhook-event-spec.md`).',
    '5. Keep `markerProfile.version` valid semver (`"1.0.0"`) and `docProfile.extends` non-empty (`["design", "specs", "engineering", "reference"]`).',
    '6. Notice `surface: "code"` markers must omit `source` or only represent `code-edge` links; document/frontmatter/section fields use `surface: "doc"` or `"both"` with explicit `source: "frontmatter" | "section"`.',
  ].join('\n')

  const existingIds = Object.keys(params.existingCatalog.recipesById).join(', ')
  const retryBlock = params.previousErrors?.length
    ? [
        '',
        '## 이전 컴파일/검증 실패 진단 (반드시 수정하세요)',
        ...params.previousErrors.map((e) => `- ${e}`),
      ]
    : []

  const userPrompt = [
    `## 신규 레시피 ID: \`${params.recipeId}\``,
    `## 기존 워크스페이스 레시피: ${existingIds || '없음'}`,
    '',
    '## 도메인 요구사항',
    params.domainDescription,
    ...retryBlock,
  ].join('\n')

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]
}

export function resolveRecipeModelSteps(
  qualityMode: 'cost-first' | 'balanced' | 'high-quality' = 'cost-first',
): readonly {
  readonly model: string
  readonly reasoningEffort: 'none' | 'low' | 'medium'
}[] {
  if (qualityMode === 'high-quality') {
    return [
      { model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
      { model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
      { model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
    ]
  }
  if (qualityMode === 'balanced') {
    return [
      { model: 'gpt-6.1-terra', reasoningEffort: 'low' },
      { model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
      { model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
    ]
  }
  return [
    { model: 'gpt-6-luna', reasoningEffort: 'none' },
    { model: 'gpt-6.1-terra', reasoningEffort: 'medium' },
    { model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
  ]
}

export function writeMarkerProfileFile(
  workspaceDir: string,
  markerProfile: SharedMarkerProfileDraft,
): string {
  const path = join(workspaceDir, 'config', `${markerProfile.id}.marker-profile.json`)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(markerProfile, null, 2) + '\n', 'utf8')
  return path
}
