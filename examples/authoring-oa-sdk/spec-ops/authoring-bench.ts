/**
 * Isolated OpenAI Agent Authoring Benchmark & 4-Gate Grader for `spec-ops/`.
 *
 * Copies `spec-ops/` into an isolated temporary mirror of the repo layout (with
 * read-only symlinks to sibling `node_modules`, `packages`, `references`, `test`,
 * and `examples/authoring-oa-sdk/{README.md,typespec}`), sends ONLY local doc/schema
 * files to an isolated agent (no conversation history), writes returned files inside
 * `docs/` only, and grades outputs deterministically via:
 *   1) `spec-platform meta check --strict --json` (including warnings)
 *   2) `ttsc-doc sync` + `ttsc-doc sync --check`
 *   3) `ttsc-doc doc audit --strict --json`
 *   4) Task-specific `meta query` + structural contract checks
 */

import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  clampReasoningEffortForModel,
  formatGateRemediationFeedback,
  resolveModelLadder,
  type AuthoringCriticality,
  type AuthoringQualityMode,
  type AuthoringTaskStage,
  type ModelRoutingStep,
  type ReasoningEffortLevel,
} from './src/model-routing.js'

const SPEC_OPS_DIR = resolve(import.meta.dirname)
const EXAMPLE_DIR = resolve(SPEC_OPS_DIR, '..')
const OA_SDK_ROOT = resolve(EXAMPLE_DIR, '../..')

const TTSC_DOC_BIN =
  process.env.TTSC_DOC_BIN ?? '/Users/junwoobang/go/bin/ttsc-doc'
const SPEC_PLATFORM_CLI =
  process.env.SPEC_PLATFORM_CLI ??
  '/Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js'

export const BENCHMARK_MODEL_LINEUP = [
  'gpt-6-luna',
  'gpt-6.1-terra',
  'gpt-6.2-sol',
] as const

export const DEFAULT_BENCHMARK_MODEL = 'gpt-6.1-terra' as const

export type BenchmarkModelId =
  | (typeof BENCHMARK_MODEL_LINEUP)[number]
  | (string & {})

export interface OpenAiConfig {
  readonly apiKey: string
  readonly model: string
  readonly baseUrl: string
  readonly reasoningEffort?: ReasoningEffortLevel
}

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant'
  readonly content: string
}

export interface AgentFileOutput {
  readonly path: string
  readonly content: string
}

export interface AuthorAgentUsage {
  readonly promptTokens?: number
  readonly completionTokens?: number
  readonly reasoningTokens?: number
  readonly totalTokens?: number
}

export interface AuthorAgentOutput {
  readonly files: readonly AgentFileOutput[]
  readonly summary?: string
  readonly usage?: AuthorAgentUsage
}

export type AuthorAgentClient = (
  messages: readonly ChatMessage[],
) => Promise<AuthorAgentOutput>

export interface GradeResult {
  readonly passed: boolean
  readonly metaCheckOk: boolean
  readonly ttscSyncOk: boolean
  readonly ttscAuditOk: boolean
  readonly taskChecksOk: boolean
  readonly failureCodes: readonly string[]
  readonly diagnostics: readonly string[]
}

export interface AuthoringBenchTask<Id extends string = string> {
  readonly id: Id
  readonly title: string
  readonly stage: AuthoringTaskStage
  readonly criticality: AuthoringCriticality
  readonly contextFiles: readonly string[]
  readonly prompt: string
  readonly verifyTask: (
    stagedSpecOpsDir: string,
  ) => { ok: boolean; codes: string[]; diagnostics: string[] }
}

export interface TrialAttemptReport {
  readonly attempt: number
  readonly modelUsed: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly durationMs: number
  readonly promptTokens?: number
  readonly completionTokens?: number
  readonly reasoningTokens?: number
  readonly passed: boolean
  readonly writtenFiles: readonly string[]
  readonly failureCodes: readonly string[]
  readonly diagnostics: readonly string[]
}

export interface TaskTrialReport {
  readonly taskId: string
  readonly trialIndex: number
  readonly primaryModel: string
  readonly escalated: boolean
  readonly firstShotPassed: boolean
  readonly finalPassed: boolean
  readonly attempts: readonly TrialAttemptReport[]
}

export interface BenchmarkSummaryReport {
  readonly label: string
  readonly model: string
  readonly routingMode: 'fixed' | 'tiered'
  readonly qualityMode: AuthoringQualityMode
  readonly reasoningEffort?: ReasoningEffortLevel | 'tiered-default'
  readonly totalTrials: number
  readonly firstShotPassed: number
  readonly firstShotPassRate: number
  readonly finalPassed: number
  readonly finalPassRate: number
  readonly avgAttemptDurationMs: number
  readonly totalPromptTokens: number
  readonly totalCompletionTokens: number
  readonly totalReasoningTokens: number
  readonly avgReasoningTokensPerAttempt: number
  readonly escalations: number
  readonly callsByModel: Readonly<Record<string, number>>
  readonly failureCodeCounts: Readonly<Record<string, number>>
  readonly byTask: Readonly<
    Record<
      string,
      { trials: number; firstShotPassed: number; finalPassed: number }
    >
  >
  readonly trials: readonly TaskTrialReport[]
}

function parseDotEnvFile(envFilePath: string): Record<string, string> {
  if (!existsSync(envFilePath)) {
    throw new Error(`Env file not found: ${envFilePath}`)
  }
  const parsed: Record<string, string> = {}
  const lines = readFileSync(envFilePath, 'utf8').split(/\r?\n/)
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const clean = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed
    const eqIdx = clean.indexOf('=')
    if (eqIdx <= 0) continue
    const key = clean.slice(0, eqIdx).trim()
    let val = clean.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    if (key) parsed[key] = val
  }
  return parsed
}

/**
 * Loads OpenAI credentials from `process.env` or an explicit `.env` file without
 * logging or echoing secret key material.
 */
export function loadOpenAiConfig(options?: {
  readonly envFile?: string
  readonly model?: string
  readonly baseUrl?: string
  readonly reasoningEffort?: ReasoningEffortLevel
}): OpenAiConfig {
  const defaultCandidates = [
    join(SPEC_OPS_DIR, '.env.local'),
    join(SPEC_OPS_DIR, '.env'),
    join(OA_SDK_ROOT, '.env.local'),
    join(OA_SDK_ROOT, '.env'),
  ]
  const resolvedEnvFile =
    options?.envFile ?? defaultCandidates.find((p) => existsSync(p))
  const fromFile = resolvedEnvFile ? parseDotEnvFile(resolvedEnvFile) : {}
  const apiKey = (
    process.env.OPENAI_API_KEY ??
    fromFile.OPENAI_API_KEY ??
    ''
  ).trim()
  if (!apiKey) {
    throw new Error(
      'OPENAI_API_KEY is not set in environment or local .env files (.env.local / .env)',
    )
  }
  const model = (options?.model ?? DEFAULT_BENCHMARK_MODEL).trim()
  const baseUrl = (
    options?.baseUrl ??
    process.env.OPENAI_BASE_URL ??
    fromFile.OPENAI_BASE_URL ??
    'https://api.openai.com/v1'
  )
    .trim()
    .replace(/\/$/, '')
  return {
    apiKey,
    model,
    baseUrl,
    ...(options?.reasoningEffort
      ? { reasoningEffort: options.reasoningEffort }
      : {}),
  }
}

/**
 * Minimal fetch-based OpenAI Chat Completions adapter requesting JSON `{ files, summary }`.
 */
export function createOpenAiChatAuthorAgent(
  config: OpenAiConfig,
): AuthorAgentClient {
  const omitTemperature = /^(o\d|gpt-5|gpt-6)/i.test(config.model)

  return async (messages) => {
    const body: Record<string, unknown> = {
      model: config.model,
      messages,
      response_format: { type: 'json_object' },
      ...(omitTemperature ? {} : { temperature: 0.2 }),
      ...(config.reasoningEffort
        ? {
            reasoning_effort: clampReasoningEffortForModel(
              config.model,
              config.reasoningEffort,
            ),
          }
        : {}),
    }

    const res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    })

    if (!res.ok) {
      const errText = await res.text()
      throw new Error(
        `OpenAI API request failed (${res.status} ${res.statusText}): ${errText.slice(0, 400)}`,
      )
    }

    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>
      usage?: {
        prompt_tokens?: number
        completion_tokens?: number
        total_tokens?: number
        completion_tokens_details?: { reasoning_tokens?: number }
      }
    }
    const content = payload.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('OpenAI API returned empty completion content')
    }
    const parsed = JSON.parse(content) as Partial<AuthorAgentOutput>
    if (!Array.isArray(parsed.files)) {
      throw new Error('OpenAI JSON output missing `files` array')
    }
    const usage: AuthorAgentUsage | undefined = payload.usage
      ? {
          ...(typeof payload.usage.prompt_tokens === 'number'
            ? { promptTokens: payload.usage.prompt_tokens }
            : {}),
          ...(typeof payload.usage.completion_tokens === 'number'
            ? { completionTokens: payload.usage.completion_tokens }
            : {}),
          ...(typeof payload.usage.completion_tokens_details?.reasoning_tokens ===
          'number'
            ? {
                reasoningTokens:
                  payload.usage.completion_tokens_details.reasoning_tokens,
              }
            : {}),
          ...(typeof payload.usage.total_tokens === 'number'
            ? { totalTokens: payload.usage.total_tokens }
            : {}),
        }
      : undefined
    return {
      files: parsed.files
        .filter(
          (f): f is AgentFileOutput =>
            Boolean(f) &&
            typeof f.path === 'string' &&
            typeof f.content === 'string',
        )
        .map((f) => ({ path: f.path, content: f.content })),
      ...(typeof parsed.summary === 'string'
        ? { summary: parsed.summary }
        : {}),
      ...(usage ? { usage } : {}),
    }
  }
}

export function runMetaQueryRecords(
  stagedSpecOpsDir: string,
  idFilter?: string,
): Array<{
  identity?: string
  status?: string
  recipeId?: string
  data: Record<string, unknown>
}> {
  const args = [
    SPEC_PLATFORM_CLI,
    'meta',
    'query',
    '--root',
    join(stagedSpecOpsDir, 'docs'),
    '--domain-profile',
    join(stagedSpecOpsDir, 'config/profile.json'),
    ...(idFilter ? ['--id', idFilter] : []),
    '--json',
  ]
  const res = spawnSync('node', args, { encoding: 'utf8' })
  if (res.status !== 0) return []
  try {
    const parsed = JSON.parse(res.stdout) as {
      records?: Array<{
        identity?: string
        status?: string
        recipeId?: string
        data: Record<string, unknown>
      }>
    }
    return parsed.records ?? []
  } catch {
    return []
  }
}

export const AUTHORING_BENCH_TASKS: readonly AuthoringBenchTask<
  'task-a-api-spec' | 'task-b-design-doc' | 'task-c-transport-spec'
>[] = [
  {
    id: 'task-a-api-spec',
    title: '기존 API 명세에 신규 오퍼레이션 IF-009 추가',
    stage: 'routine-spec-edit',
    criticality: 'standard',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'config/interface-spec.marker-profile.json',
      'config/profile.json',
      'docs/specs/authoring-interface-spec.md',
    ],
    prompt: [
      '`docs/specs/authoring-interface-spec.md`에 새로운 API 오퍼레이션 섹션 **`IF-009 — 작성 스냅샷 내보내기`** 를 추가하세요.',
      '',
      '요구사항:',
      '- 기존 `IF-001`~`IF-005` 섹션과 Frontmatter는 그대로 유지하세요.',
      '- `operationId`: `exportAuthoringSnapshot`',
      '- `status`: `active`, `protocol`: `hybrid`, `transportPolicy`: `swappable` (Frontmatter `sectionDefaults` 규칙을 따르거나 유효하게 해석되도록 작성)',
      '- `errorContract`: `ApiEnvelope<500>`',
      '- `slaMs`: `800`',
      '- `designRationale`: 대용량 작성 항목과 메타데이터를 단일 JSON 스냅샷으로 일관되게 내보내는 목적을 간결히 작성',
      '- 검증 시나리오 목록: `happy-path`, `snapshot-export` 두 항목을 포함',
      '- 검증 메모 섹션도 1~2문장으로 포함',
      '- 반환 JSON의 `files`에는 수정한 `docs/specs/authoring-interface-spec.md` 전체 내용만 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const allRecords = runMetaQueryRecords(stagedDir)
      const ids = new Set(allRecords.map((r) => r.identity))
      for (const req of [
        'IF-001',
        'IF-002',
        'IF-003',
        'IF-004',
        'IF-005',
        'IF-009',
      ]) {
        if (!ids.has(req)) {
          codes.push('TASK_MISSING_INTERFACE_ID')
          diagnostics.push(`Missing interface section "${req}" in meta query`)
        }
      }
      const if009 = allRecords.find((r) => r.identity === 'IF-009')
      if (if009) {
        if (if009.data.operationId !== 'exportAuthoringSnapshot') {
          codes.push('TASK_WRONG_OPERATION_ID')
          diagnostics.push(
            `Expected IF-009 operationId="exportAuthoringSnapshot", got ${JSON.stringify(if009.data.operationId)}`,
          )
        }
        if (if009.data.status !== 'active' || if009.data.protocol !== 'hybrid') {
          codes.push('TASK_WRONG_DEFAULTS')
          diagnostics.push(
            `Expected IF-009 status="active" and protocol="hybrid", got status=${String(if009.data.status)}, protocol=${String(if009.data.protocol)}`,
          )
        }
        if (Number(if009.data.slaMs) !== 800) {
          codes.push('TASK_WRONG_SLA')
          diagnostics.push(
            `Expected IF-009 slaMs=800, got ${String(if009.data.slaMs)}`,
          )
        }
        const scenarios = Array.isArray(if009.data.scenarios)
          ? (if009.data.scenarios as string[])
          : []
        if (
          !scenarios.includes('happy-path') ||
          !scenarios.includes('snapshot-export')
        ) {
          codes.push('TASK_MISSING_SCENARIOS')
          diagnostics.push(
            `Expected IF-009 scenarios to include happy-path & snapshot-export, got ${JSON.stringify(scenarios)}`,
          )
        }
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },
  {
    id: 'task-b-design-doc',
    title: '신규 Design 문서 작성 및 허브 연결 (레이어 위생 + 도달성)',
    stage: 'new-doc-and-hub',
    criticality: 'standard',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'docs/README.md',
      'docs/design/interface-management-overview.md',
    ],
    prompt: [
      '신규 아키텍처 설계 문서 **`docs/design/failover-policy-design.md`** 를 작성하고, 허브 문서 **`docs/README.md`** 에서 링크로 연결하세요.',
      '',
      '요구사항:',
      '- 체크포인트 이름: `# [[FailoverPolicyDesign]]`',
      '- 내용: `503` 장애 우회 정책, 재시도 가능한 상태 코드 경계, SLA 저하 임계치 기준을 개념/아키텍처 관점에서 서술',
      '- `design/` 레이어 위생 규칙을 엄격히 준수해 `.tsx` 등 구현 세부를 본문에 적지 마세요.',
      '- `[[ProtocolTransportSpec]]`, `[[AuthoringInterfaceSpec]]` 및 기존 문서들과의 관계를 명확히 연결하고 상대 마크다운 링크가 깨지지 않게 작성하세요.',
      '- `docs/README.md`의 4계층 문서 맵(Design 섹션)에 `[Failover Policy Design](./design/failover-policy-design.md)` 링크를 추가하세요 (`## Backlinks` 섹션 앞쪽에 배치).',
      '- 반환 JSON의 `files`에는 `docs/design/failover-policy-design.md`와 `docs/README.md` 두 파일 전체 내용을 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const newDoc = join(stagedDir, 'docs/design/failover-policy-design.md')
      if (!existsSync(newDoc)) {
        codes.push('TASK_MISSING_DESIGN_DOC')
        diagnostics.push('Expected docs/design/failover-policy-design.md to exist')
      } else {
        const text = readFileSync(newDoc, 'utf8')
        if (!text.includes('# [[FailoverPolicyDesign]]')) {
          codes.push('TASK_MISSING_CHECKPOINT')
          diagnostics.push(
            'docs/design/failover-policy-design.md must contain "# [[FailoverPolicyDesign]]"',
          )
        }
      }
      const readmeText = readFileSync(join(stagedDir, 'docs/README.md'), 'utf8')
      if (!readmeText.includes('failover-policy-design.md')) {
        codes.push('TASK_HUB_NOT_LINKED')
        diagnostics.push(
          'docs/README.md must link to ./design/failover-policy-design.md before ## Backlinks',
        )
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },
  {
    id: 'task-c-transport-spec',
    title: '신규 프로토콜 어댑터 IF-010 추가 및 Backlinks 경계 보존',
    stage: 'routine-spec-edit',
    criticality: 'standard',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'config/interface-spec.marker-profile.json',
      'config/profile.json',
      'docs/specs/protocol-transport-spec.md',
    ],
    prompt: [
      '`docs/specs/protocol-transport-spec.md`에 새로운 스트리밍 전송 어댑터 섹션 **`IF-010 — SSE 스트리밍 프로토콜 어댑터`** 를 추가하세요.',
      '',
      '요구사항:',
      '- 기존 `IF-006`~`IF-008` 섹션과 Frontmatter는 그대로 유지하세요.',
      '- `protocol`: `http-rest`, `transportPolicy`: `swappable`, `status`: `active`',
      '- `errorContract`: `StreamDisconnectError<503|504>`',
      '- `slaMs`: `1200`',
      '- `designRationale`: SSE / Streamable HTTP 응답 스트림의 재연결과 타임아웃 한계를 단일 어댑터 계약으로 격리하는 이유를 작성',
      '- 검증 시나리오 목록: `happy-path`, `stream-reconnect` 두 항목 포함',
      '- 검증 메모 섹션 포함',
      '- 기존 `## Backlinks` 섹션이 있다면 본문은 반드시 `## Backlinks` **앞에** 배치하세요.',
      '- 반환 JSON의 `files`에는 수정한 `docs/specs/protocol-transport-spec.md` 전체 내용만 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const allRecords = runMetaQueryRecords(stagedDir)
      const ids = new Set(allRecords.map((r) => r.identity))
      for (const req of ['IF-006', 'IF-007', 'IF-008', 'IF-010']) {
        if (!ids.has(req)) {
          codes.push('TASK_MISSING_INTERFACE_ID')
          diagnostics.push(`Missing interface section "${req}" in meta query`)
        }
      }
      const if010 = allRecords.find((r) => r.identity === 'IF-010')
      if (if010) {
        if (
          if010.data.status !== 'active' ||
          if010.data.protocol !== 'http-rest' ||
          if010.data.transportPolicy !== 'swappable'
        ) {
          codes.push('TASK_WRONG_TRANSPORT_FIELDS')
          diagnostics.push(
            `Expected IF-010 status=active, protocol=http-rest, transportPolicy=swappable`,
          )
        }
        if (Number(if010.data.slaMs) !== 1200) {
          codes.push('TASK_WRONG_SLA')
          diagnostics.push(
            `Expected IF-010 slaMs=1200, got ${String(if010.data.slaMs)}`,
          )
        }
        const scenarios = Array.isArray(if010.data.scenarios)
          ? (if010.data.scenarios as string[])
          : []
        if (
          !scenarios.includes('happy-path') ||
          !scenarios.includes('stream-reconnect')
        ) {
          codes.push('TASK_MISSING_SCENARIOS')
          diagnostics.push(
            `Expected IF-010 scenarios to include happy-path & stream-reconnect, got ${JSON.stringify(scenarios)}`,
          )
        }
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },
]

export function stageIsolatedWorkspace(): {
  readonly tempRoot: string
  readonly stagedSpecOpsDir: string
} {
  const tempRoot = mkdtempSync(join(tmpdir(), 'spec-ops-bench-'))
  const stagedExampleDir = join(tempRoot, 'examples/authoring-oa-sdk')
  const stagedSpecOpsDir = join(stagedExampleDir, 'spec-ops')
  mkdirSync(stagedExampleDir, { recursive: true })

  // Recreate repo sibling pointers via read-only symlinks so meta check links and ttsc-doc tsconfig paths work 1:1
  for (const name of ['node_modules', 'packages', 'references', 'test'] as const) {
    const src = join(OA_SDK_ROOT, name)
    if (existsSync(src)) {
      symlinkSync(src, join(tempRoot, name))
    }
  }
  for (const rel of ['README.md', 'typespec'] as const) {
    const src = join(EXAMPLE_DIR, rel)
    if (existsSync(src)) {
      symlinkSync(src, join(stagedExampleDir, rel))
    }
  }

  // Deep copy spec-ops/ itself into isolated temp dir (never copy .env secrets into /tmp)
  cpSync(SPEC_OPS_DIR, stagedSpecOpsDir, {
    recursive: true,
    filter: (src) => {
      const name = basename(src)
      return name !== '.env' && !name.startsWith('.env.')
    },
  })
  return { tempRoot, stagedSpecOpsDir }
}

export function writeAgentOutputsSafely(
  stagedSpecOpsDir: string,
  outputs: readonly AgentFileOutput[],
): string[] {
  const realDocsRoot = realpathSync(join(stagedSpecOpsDir, 'docs'))
  const realSpecOpsRoot = dirname(realDocsRoot)
  const written: string[] = []
  for (const item of outputs) {
    if (isAbsolute(item.path)) {
      throw new Error(`Agent path must be relative to spec-ops/: ${item.path}`)
    }
    const cleanRel = item.path.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!cleanRel.startsWith('docs/')) {
      throw new Error(
        `Isolated bench only allows writing inside docs/, refused: ${item.path}`,
      )
    }
    const targetAbs = resolve(realSpecOpsRoot, cleanRel)
    const relFromDocs = relative(realDocsRoot, targetAbs)
    if (relFromDocs.startsWith('..') || isAbsolute(relFromDocs)) {
      throw new Error(`Path traversal rejected: ${item.path}`)
    }
    mkdirSync(dirname(targetAbs), { recursive: true })
    writeFileSync(targetAbs, item.content, 'utf8')
    written.push(cleanRel)
  }
  return written
}

export function gradeIsolatedWorkspace(
  stagedSpecOpsDir: string,
  task: AuthoringBenchTask,
): GradeResult {
  const failureCodes = new Set<string>()
  const diagnostics: string[] = []

  // Gate 1: md-meta-core (`meta check --strict --json`, fail on warnings too)
  const metaCheckRes = spawnSync(
    'node',
    [
      SPEC_PLATFORM_CLI,
      'meta',
      'check',
      '--root',
      join(stagedSpecOpsDir, 'docs'),
      '--domain-profile',
      join(stagedSpecOpsDir, 'config/profile.json'),
      '--strict',
      '--json',
    ],
    { encoding: 'utf8' },
  )
  let metaCheckOk = metaCheckRes.status === 0
  try {
    const mcJson = JSON.parse(metaCheckRes.stdout) as {
      valid?: boolean
      errorCount?: number
      warningCount?: number
      issues?: Array<{ code: string; severity: string; filePath?: string; message: string }>
    }
    for (const iss of mcJson.issues ?? []) {
      failureCodes.add(iss.code)
      diagnostics.push(
        `[meta check:${iss.severity}:${iss.code}] ${iss.filePath ?? ''} ${iss.message}`.trim(),
      )
      if (iss.code === 'HEADING_TARGET_SHADOWS_YAML') {
        metaCheckOk = false
      }
    }
    if (!mcJson.valid || (mcJson.errorCount ?? 0) > 0) {
      metaCheckOk = false
    }
  } catch {
    metaCheckOk = false
    failureCodes.add('META_CHECK_CRASH')
    diagnostics.push(metaCheckRes.stderr || metaCheckRes.stdout)
  }

  // Gate 2: ttsc-doc sync + sync --check
  const syncRes = spawnSync(
    TTSC_DOC_BIN,
    ['sync', '--cwd', stagedSpecOpsDir],
    { encoding: 'utf8' },
  )
  const syncCheckRes = spawnSync(
    TTSC_DOC_BIN,
    ['sync', '--check', '--cwd', stagedSpecOpsDir],
    { encoding: 'utf8' },
  )
  const ttscSyncOk = syncRes.status === 0 && syncCheckRes.status === 0
  if (!ttscSyncOk) {
    failureCodes.add('TTSC_DOC_SYNC_FAILED')
    const out = `${syncRes.stdout}\n${syncCheckRes.stdout}\n${syncCheckRes.stderr}`.trim()
    for (const line of out.split(/\r?\n/)) {
      if (line.includes('[TTSC-') || line.includes('Diagnostics') || line.includes('[FAILED]')) {
        diagnostics.push(`[ttsc-doc sync] ${line.trim()}`)
      }
    }
  }

  // Gate 3: ttsc-doc doc audit --strict --json
  const auditRes = spawnSync(
    TTSC_DOC_BIN,
    ['doc', 'audit', '--strict', '--cwd', stagedSpecOpsDir, '--json'],
    { encoding: 'utf8' },
  )
  let ttscAuditOk = auditRes.status === 0
  try {
    const auditJson = JSON.parse(auditRes.stdout) as {
      strictPassed?: boolean
      brokenLinks?: Array<{ file: string; line: number; target: string }>
      unusedDocs?: string[]
      unreachableDocs?: string[]
      duplicateCheckpoints?: Array<{ name: string; duplicateFile: string }>
      diagnostics?: Array<{ code?: string; file?: string; message: string }>
    }
    if ((auditJson.brokenLinks?.length ?? 0) > 0) {
      ttscAuditOk = false
      failureCodes.add('BROKEN_WIKILINK')
      for (const b of auditJson.brokenLinks!) {
        diagnostics.push(`[doc audit:brokenLink] ${b.file}:${b.line} -> [[${b.target}]]`)
      }
    }
    if ((auditJson.unusedDocs?.length ?? 0) > 0) {
      ttscAuditOk = false
      failureCodes.add('UNUSED_DOC')
      diagnostics.push(`[doc audit:unusedDocs] ${auditJson.unusedDocs!.join(', ')}`)
    }
    if ((auditJson.unreachableDocs?.length ?? 0) > 0) {
      ttscAuditOk = false
      failureCodes.add('UNREACHABLE_DOC')
      diagnostics.push(`[doc audit:unreachableDocs] ${auditJson.unreachableDocs!.join(', ')}`)
    }
    if ((auditJson.duplicateCheckpoints?.length ?? 0) > 0) {
      ttscAuditOk = false
      failureCodes.add('DUPLICATE_CHECKPOINT')
      diagnostics.push(
        `[doc audit:duplicateCheckpoint] ${auditJson.duplicateCheckpoints!.map((d) => d.name).join(', ')}`,
      )
    }
    for (const d of auditJson.diagnostics ?? []) {
      const code = d.code ? String(d.code).replace(/"/g, '') : 'DOC_AUDIT_DIAG'
      failureCodes.add(code)
      diagnostics.push(`[doc audit:${code}] ${d.file ?? ''} ${d.message}`.trim())
    }
  } catch {
    ttscAuditOk = false
    failureCodes.add('DOC_AUDIT_CRASH')
    diagnostics.push(auditRes.stderr || auditRes.stdout)
  }

  // Gate 4: Task-specific checks
  const taskRes = task.verifyTask(stagedSpecOpsDir)
  for (const c of taskRes.codes) failureCodes.add(c)
  diagnostics.push(...taskRes.diagnostics)

  const passed = metaCheckOk && ttscSyncOk && ttscAuditOk && taskRes.ok
  return {
    passed,
    metaCheckOk,
    ttscSyncOk,
    ttscAuditOk,
    taskChecksOk: taskRes.ok,
    failureCodes: [...failureCodes],
    diagnostics,
  }
}

export function buildInitialMessages(
  task: AuthoringBenchTask,
  stagedSpecOpsDir: string,
): ChatMessage[] {
  const contextBlocks = task.contextFiles.map((rel) => {
    const content = readFileSync(join(stagedSpecOpsDir, rel), 'utf8')
    return `=== FILE: ${rel} ===\n\`\`\`markdown\n${content}\n\`\`\``
  })

  const systemPrompt = [
    'You are an isolated technical specification author operating inside a repository governed by md-meta-core and ttsc-doc.',
    'Follow the rules inside the provided DOCUMENTATION-GUIDE.md, marker profile, domain profile, and existing documents.',
    'Return ONLY a valid JSON object matching schema: { "summary": string, "files": Array<{ "path": string, "content": string }> }.',
    'Each `path` must be relative to `spec-ops/` and start with `docs/` (for example `"docs/specs/authoring-interface-spec.md"`).',
    'Each `content` must be the complete updated Markdown file content.',
  ].join('\n')

  const userPrompt = [
    `## Task: ${task.title}`,
    '',
    task.prompt,
    '',
    '## Local Repository Context',
    '',
    ...contextBlocks,
  ].join('\n')

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]
}

export async function runAuthoringBenchmark(options: {
  readonly agent?: AuthorAgentClient
  readonly agentFactory?: (
    model: string,
    reasoningEffort?: ReasoningEffortLevel,
  ) => AuthorAgentClient
  readonly model?: string
  readonly routingMode?: 'fixed' | 'tiered'
  readonly qualityMode?: AuthoringQualityMode
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly label?: string
  readonly runs?: number
  readonly maxRetries?: number
  readonly taskIds?: readonly string[]
}): Promise<BenchmarkSummaryReport> {
  const runs = options.runs ?? 1
  const maxRetries = options.maxRetries ?? 1
  const label = options.label ?? 'bench'
  const routingMode = options.routingMode ?? 'fixed'
  const qualityMode = options.qualityMode ?? 'balanced'
  const model =
    options.model ?? (routingMode === 'tiered' ? `tiered:${qualityMode}` : 'custom-agent')
  const tasks = options.taskIds?.length
    ? AUTHORING_BENCH_TASKS.filter((t) => options.taskIds!.includes(t.id))
    : AUTHORING_BENCH_TASKS

  if (tasks.length === 0) {
    throw new Error('No matching benchmark tasks selected')
  }
  if (!options.agent && !options.agentFactory) {
    throw new Error('runAuthoringBenchmark requires either `agent` or `agentFactory`')
  }

  const getAgentForModel = (
    targetModel: string,
    effort?: ReasoningEffortLevel,
  ): AuthorAgentClient =>
    options.agentFactory
      ? options.agentFactory(targetModel, effort)
      : options.agent!

  const failureCodeCounts: Record<string, number> = {}
  const callsByModel: Record<string, number> = {}
  const byTask: Record<
    string,
    { trials: number; firstShotPassed: number; finalPassed: number }
  > = {}
  const trials: TaskTrialReport[] = []
  let escalations = 0
  let totalAttempts = 0
  let totalDurationMs = 0
  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  let totalReasoningTokens = 0

  for (const task of tasks) {
    byTask[task.id] = { trials: 0, firstShotPassed: 0, finalPassed: 0 }
    const routing =
      routingMode === 'tiered'
        ? resolveModelLadder({
            stage: task.stage,
            criticality: task.criticality,
            qualityOverride: qualityMode,
          })
        : {
            primaryModel: model as 'gpt-6-luna',
            primaryReasoningEffort: options.reasoningEffort,
            ladder: [model] as unknown as readonly ['gpt-6-luna'],
            ladderSteps: [
              {
                model: model as 'gpt-6-luna',
                reasoningEffort: options.reasoningEffort ?? 'low',
              },
            ] satisfies readonly ModelRoutingStep[],
            tier: 1 as const,
            rationale: 'fixed-model',
          }

    for (let trialIdx = 1; trialIdx <= runs; trialIdx += 1) {
      const { tempRoot, stagedSpecOpsDir } = stageIsolatedWorkspace()
      try {
        const messages = buildInitialMessages(task, stagedSpecOpsDir)
        const attempts: TrialAttemptReport[] = []

        for (let attempt = 1; attempt <= 1 + maxRetries; attempt += 1) {
          const step =
            routing.ladderSteps[
              Math.min(attempt - 1, routing.ladderSteps.length - 1)
            ]
          const attemptModel = step?.model ?? routing.primaryModel
          const rawEffort =
            options.reasoningEffort ??
            (routingMode === 'tiered' ? step?.reasoningEffort : undefined)
          const attemptEffort = rawEffort
            ? clampReasoningEffortForModel(attemptModel, rawEffort)
            : undefined
          if (attempt > 1 && attemptModel !== routing.primaryModel) {
            escalations += 1
          }
          callsByModel[attemptModel] = (callsByModel[attemptModel] ?? 0) + 1

          console.error(
            `[bench:${label}] [${attemptModel} effort=${attemptEffort ?? 'default'}] ${task.id} trial=${trialIdx}/${runs} attempt=${attempt}/${1 + maxRetries}...`,
          )
          const t0 = Date.now()
          const response = await getAgentForModel(
            attemptModel,
            attemptEffort,
          )(messages)
          const durationMs = Date.now() - t0
          const writtenFiles = writeAgentOutputsSafely(
            stagedSpecOpsDir,
            response.files,
          )
          const grade = gradeIsolatedWorkspace(stagedSpecOpsDir, task)
          const u = response.usage
          totalAttempts += 1
          totalDurationMs += durationMs
          totalPromptTokens += u?.promptTokens ?? 0
          totalCompletionTokens += u?.completionTokens ?? 0
          totalReasoningTokens += u?.reasoningTokens ?? 0

          console.error(
            `[bench:${label}] [${attemptModel}] ${task.id} trial=${trialIdx} attempt=${attempt} passed=${grade.passed} effort=${attemptEffort ?? 'default'} ms=${durationMs} rtok=${u?.reasoningTokens ?? 0}${grade.failureCodes.length ? ` codes=${grade.failureCodes.join(',')}` : ''}`,
          )

          for (const code of grade.failureCodes) {
            failureCodeCounts[code] = (failureCodeCounts[code] ?? 0) + 1
          }

          attempts.push({
            attempt,
            modelUsed: attemptModel,
            ...(attemptEffort ? { reasoningEffort: attemptEffort } : {}),
            durationMs,
            ...(typeof u?.promptTokens === 'number'
              ? { promptTokens: u.promptTokens }
              : {}),
            ...(typeof u?.completionTokens === 'number'
              ? { completionTokens: u.completionTokens }
              : {}),
            ...(typeof u?.reasoningTokens === 'number'
              ? { reasoningTokens: u.reasoningTokens }
              : {}),
            passed: grade.passed,
            writtenFiles,
            failureCodes: grade.failureCodes,
            diagnostics: grade.diagnostics,
          })

          if (grade.passed || attempt >= 1 + maxRetries) {
            break
          }

          messages.push({
            role: 'assistant',
            content: JSON.stringify({
              summary: response.summary,
              files: response.files,
            }),
          })
          messages.push({
            role: 'user',
            content: formatGateRemediationFeedback(
              grade.diagnostics,
              grade.failureCodes,
            ),
          })
        }

        const firstShotPassed = attempts[0]?.passed === true
        const finalPassed = attempts[attempts.length - 1]?.passed === true
        const escalated = attempts.some(
          (a) => a.modelUsed !== routing.primaryModel,
        )
        byTask[task.id]!.trials += 1
        if (firstShotPassed) byTask[task.id]!.firstShotPassed += 1
        if (finalPassed) byTask[task.id]!.finalPassed += 1

        trials.push({
          taskId: task.id,
          trialIndex: trialIdx,
          primaryModel: routing.primaryModel,
          escalated,
          firstShotPassed,
          finalPassed,
          attempts,
        })
      } finally {
        rmSync(tempRoot, { recursive: true, force: true })
      }
    }
  }

  const totalTrials = trials.length
  const firstShotPassed = trials.filter((t) => t.firstShotPassed).length
  const finalPassed = trials.filter((t) => t.finalPassed).length

  return {
    label,
    model,
    routingMode,
    qualityMode,
    reasoningEffort:
      options.reasoningEffort ??
      (routingMode === 'tiered' ? 'tiered-default' : undefined),
    totalTrials,
    firstShotPassed,
    firstShotPassRate:
      totalTrials > 0 ? Number(((firstShotPassed / totalTrials) * 100).toFixed(1)) : 0,
    finalPassed,
    finalPassRate:
      totalTrials > 0 ? Number(((finalPassed / totalTrials) * 100).toFixed(1)) : 0,
    avgAttemptDurationMs:
      totalAttempts > 0 ? Math.round(totalDurationMs / totalAttempts) : 0,
    totalPromptTokens,
    totalCompletionTokens,
    totalReasoningTokens,
    avgReasoningTokensPerAttempt:
      totalAttempts > 0
        ? Number((totalReasoningTokens / totalAttempts).toFixed(1))
        : 0,
    escalations,
    callsByModel,
    failureCodeCounts,
    byTask,
    trials,
  }
}

function parseCliArgs(argv: readonly string[]): {
  envFile?: string
  model?: string
  models?: string[]
  allModels: boolean
  routingMode: 'fixed' | 'tiered'
  qualityMode: AuthoringQualityMode
  reasoningEffort?: ReasoningEffortLevel
  baseUrl?: string
  runs: number
  maxRetries: number
  taskIds?: string[]
  outPath?: string
  label: string
} {
  let envFile: string | undefined
  let model: string | undefined
  let models: string[] | undefined
  let allModels = false
  let routingMode: 'fixed' | 'tiered' = 'fixed'
  let qualityMode: AuthoringQualityMode = 'balanced'
  let reasoningEffort: ReasoningEffortLevel | undefined
  let baseUrl: string | undefined
  let runs = 2
  let maxRetries = 1
  let taskIds: string[] | undefined
  let outPath: string | undefined
  let label = 'baseline'

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    const next = argv[i + 1]
    if (arg === '--env-file' && next) {
      envFile = next
      i += 1
    } else if (arg === '--model' && next) {
      model = next
      i += 1
    } else if (arg === '--models' && next) {
      models = next.split(',').map((s) => s.trim()).filter(Boolean)
      i += 1
    } else if (arg === '--all-models') {
      allModels = true
    } else if (arg === '--routing' && next) {
      routingMode = next === 'tiered' ? 'tiered' : 'fixed'
      i += 1
    } else if (arg === '--quality' && next) {
      if (
        next === 'cost-first' ||
        next === 'balanced' ||
        next === 'high-quality'
      ) {
        qualityMode = next
      }
      i += 1
    } else if (arg === '--effort' && next) {
      if (
        next === 'none' ||
        next === 'low' ||
        next === 'medium' ||
        next === 'high'
      ) {
        reasoningEffort = next
      } else {
        throw new Error(
          `Invalid --effort "${next}". Supported: none | low | medium | high`,
        )
      }
      i += 1
    } else if (arg === '--base-url' && next) {
      baseUrl = next
      i += 1
    } else if (arg === '--runs' && next) {
      runs = Math.max(1, Number(next) || 1)
      i += 1
    } else if (arg === '--retries' && next) {
      maxRetries = Math.max(0, Number(next) || 0)
      i += 1
    } else if (arg === '--tasks' && next) {
      taskIds = next.split(',').map((s) => s.trim()).filter(Boolean)
      i += 1
    } else if (arg === '--out' && next) {
      outPath = next
      i += 1
    } else if (arg === '--label' && next) {
      label = next
      i += 1
    }
  }
  return {
    envFile,
    model,
    models,
    allModels,
    routingMode,
    qualityMode,
    reasoningEffort,
    baseUrl,
    runs,
    maxRetries,
    taskIds,
    outPath,
    label,
  }
}

const isCliEntrypoint =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isCliEntrypoint) {
  const args = parseCliArgs(process.argv.slice(2))

  Promise.resolve()
    .then(async () => {
      if (args.routingMode === 'tiered') {
        const report = await runAuthoringBenchmark({
          routingMode: 'tiered',
          qualityMode: args.qualityMode,
          ...(args.reasoningEffort
            ? { reasoningEffort: args.reasoningEffort }
            : {}),
          label: args.label === 'baseline' ? `tiered-${args.qualityMode}` : args.label,
          runs: args.runs,
          maxRetries: args.maxRetries,
          ...(args.taskIds ? { taskIds: args.taskIds } : {}),
          agentFactory: (targetModel, attemptEffort) => {
            const cfg = loadOpenAiConfig({
              model: targetModel,
              ...(attemptEffort ? { reasoningEffort: attemptEffort } : {}),
              ...(args.envFile ? { envFile: args.envFile } : {}),
              ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
            })
            return createOpenAiChatAuthorAgent(cfg)
          },
        })
        const json = JSON.stringify(report, null, 2)
        if (args.outPath) {
          mkdirSync(dirname(resolve(args.outPath)), { recursive: true })
          writeFileSync(resolve(args.outPath), `${json}\n`, 'utf8')
        }
        console.log(json)
        return
      }

      const selectedModels = args.allModels
        ? [...BENCHMARK_MODEL_LINEUP]
        : args.models?.length
          ? args.models
          : [args.model ?? DEFAULT_BENCHMARK_MODEL]

      const reports: BenchmarkSummaryReport[] = []
      for (const m of selectedModels) {
        const cfg = loadOpenAiConfig({
          model: m,
          ...(args.reasoningEffort
            ? { reasoningEffort: args.reasoningEffort }
            : {}),
          ...(args.envFile ? { envFile: args.envFile } : {}),
          ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
        })
        const agent = createOpenAiChatAuthorAgent(cfg)
        reports.push(
          await runAuthoringBenchmark({
            agent,
            model: cfg.model,
            routingMode: 'fixed',
            ...(cfg.reasoningEffort
              ? { reasoningEffort: cfg.reasoningEffort }
              : {}),
            label: args.label,
            runs: args.runs,
            maxRetries: args.maxRetries,
            ...(args.taskIds ? { taskIds: args.taskIds } : {}),
          }),
        )
      }
      const output =
        reports.length === 1
          ? reports[0]
          : { label: args.label, models: selectedModels, reports }
      const json = JSON.stringify(output, null, 2)
      if (args.outPath) {
        mkdirSync(dirname(resolve(args.outPath)), { recursive: true })
        writeFileSync(resolve(args.outPath), `${json}\n`, 'utf8')
      }
      console.log(json)
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
