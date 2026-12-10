/**
 * Standardized Declarative Authoring Guide Specification, Renderer, Prompt Builder,
 * Non-Destructive Sync Engine, and Section 6.4 (`hash-spec/v1`) Drift Checker
 * (`md-meta-authoring-guide/v1`).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import {
  diffSectionHashes,
  extractMarkdownSectionsForSealing,
  type MdMetaSectionSeal,
  sealMdMetaDocument,
  type SectionHashDiffReport,
} from './hash-spec-v1.js'
import { StageKindZodSchema } from './blueprint.js'
import { type ReasoningEffortLevel, type TieredBenchmarkModel } from './routing.js'

export const AUTHORING_GUIDE_FORMAT = 'md-meta-authoring-guide/v1' as const
export const AUTHORING_GUIDE_MARKER_START = '<!-- oa-authoring-guide:start -->'
export const AUTHORING_GUIDE_MARKER_END = '<!-- oa-authoring-guide:end -->'

export const AuthoringGuideRuleZodSchema = z.object({
  id: z.string().min(1).describe('Stable rule identifier within an authoring guide'),
  title: z.string().min(1),
  summary: z.string().min(1),
  severity: z.enum(['error', 'warning', 'info']).default('error'),
  gateCode: z.string().min(1).optional(),
  doExample: z.string().optional(),
  dontExample: z.string().optional(),
})

export type AuthoringGuideRule = z.infer<typeof AuthoringGuideRuleZodSchema>

export const AuthoringGuideTemplateZodSchema = z.object({
  id: z.string().min(1).describe('Template identifier'),
  title: z.string().min(1),
  targetPathPattern: z.string().min(1),
  instructions: z.string().min(1),
  fencedMarkdown: z.string().min(1),
  lightweightModelReady: z.boolean().default(true),
})

export type AuthoringGuideTemplate = z.infer<typeof AuthoringGuideTemplateZodSchema>

export const AuthoringGuideRemediationEntryZodSchema = z.object({
  code: z.string().min(1),
  cause: z.string().min(1),
  immediateFix: z.string().min(1),
  exampleSnippet: z.string().optional(),
})

export type AuthoringGuideRemediationEntry = z.infer<typeof AuthoringGuideRemediationEntryZodSchema>

export const AuthoringGuideRoutingRowZodSchema = z.object({
  stage: z.string().min(1),
  criticality: z.string().min(1),
  primaryModel: z.enum(['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol']) as z.ZodType<TieredBenchmarkModel>,
  reasoningEffort: z.enum(['none', 'low', 'medium', 'high']) as z.ZodType<ReasoningEffortLevel>,
  escalationLadder: z.string().min(1),
  rationale: z.string().min(1),
})

export type AuthoringGuideRoutingRow = z.infer<typeof AuthoringGuideRoutingRowZodSchema>

export const AuthoringGuideHashPolicyZodSchema = z.object({
  hashSpec: z.literal('hash-spec/v1'),
  sectionHashAlgorithm: z.literal('RapidHash V3 (seed=0, 64-bit, rh3:)'),
  docSealAlgorithm: z.literal('BLAKE3 (unkeyed, 256-bit, b3:)'),
  upstreamPinAlgorithm: z.literal('SHA-256 (manifest) + BLAKE3 (transferSeal)'),
  notes: z.string().optional(),
})

export type AuthoringGuideHashPolicy = z.infer<typeof AuthoringGuideHashPolicyZodSchema>

export const AuthoringGuideTransportPolicyZodSchema = z.object({
  openaiApiEndpoint: z.literal('/v1/responses'),
  forbidLegacyChatCompletions: z.literal(true),
  allowedTransports: z.array(StageKindZodSchema).min(1),
  confNamespaceRule: z.string().min(1),
  zeroRootPollutionRule: z.string().min(1),
})

export type AuthoringGuideTransportPolicy = z.infer<typeof AuthoringGuideTransportPolicyZodSchema>

export const AuthoringGuideSpecZodSchema = z.object({
  format: z.literal(AUTHORING_GUIDE_FORMAT),
  id: z.string().min(1),
  version: z.string().min(1),
  title: z.string().min(1),
  domain: z.string().min(1),
  description: z.string().min(1),
  extendsGuideId: z.string().min(1).optional(),
  rules: z.array(AuthoringGuideRuleZodSchema).default([]),
  minimalTemplates: z.array(AuthoringGuideTemplateZodSchema).default([]),
  remediationTable: z.array(AuthoringGuideRemediationEntryZodSchema).default([]),
  routingPolicy: z.array(AuthoringGuideRoutingRowZodSchema).default([]),
  hashIntegrityPolicy: AuthoringGuideHashPolicyZodSchema.default({
    hashSpec: 'hash-spec/v1',
    sectionHashAlgorithm: 'RapidHash V3 (seed=0, 64-bit, rh3:)',
    docSealAlgorithm: 'BLAKE3 (unkeyed, 256-bit, b3:)',
    upstreamPinAlgorithm: 'SHA-256 (manifest) + BLAKE3 (transferSeal)',
    notes: '개별 섹션 변경 검출에는 RapidHash V3, 논리 원문 및 L1/L2 파일 전송 봉인에는 unkeyed BLAKE3를 사용합니다.',
  }),
  transportPolicy: AuthoringGuideTransportPolicyZodSchema.default({
    openaiApiEndpoint: '/v1/responses',
    forbidLegacyChatCompletions: true,
    allowedTransports: [
      'slot-fill',
      'pm-dispatch-eval',
      'cli-json-step',
      'mcp-agent-step',
      'md-hitl-ledger',
    ],
    confNamespaceRule: 'PM 계약(CONF-ART-*)과 회의 원장(CONF-01)은 단일 물리 워크스페이스/청사진에서 혼용하지 않습니다.',
    zeroRootPollutionRule: '생성 산출물 및 회의 원장은 격리 임시 디렉터리 또는 artifacts/runs/<runId>/ 하위만 허용합니다.',
  }),
  metadata: z.record(z.string(), z.string()).optional(),
})

export type AuthoringGuideSpec = z.infer<typeof AuthoringGuideSpecZodSchema>

export const CORE_MD_META_AUTHORING_GUIDE: AuthoringGuideSpec = AuthoringGuideSpecZodSchema.parse({
  format: AUTHORING_GUIDE_FORMAT,
  id: 'core-md-meta-authoring-guide',
  version: '1.0.0',
  title: 'Core md-meta 표준 작성 가이드 (Axis A · Responses API · hash-spec/v1)',
  domain: 'core-md-meta',
  description:
    'Axis A 단일 소유권, section-ref 참조 무결성, 무플레이스홀더 규칙, OpenAI /v1/responses, 4대 트랜스포트, 섹션 6.4 RapidHash V3 + BLAKE3 해시 계약을 정의하는 공통 표준 가이드.',
  rules: [
    {
      id: 'core-axis-a-ownership',
      title: 'Axis A 단일 작성자 소유권 (`collectHeadings` `to:` 보호)',
      summary:
        '`profile.json`의 `collectHeadingsBySchema`에서 `to:`로 지정된 필드는 해당 산문 헤딩(`#### <라벨>`)이 단독 소유하므로 ```` ```yaml meta ```` 블록 안에 동일 키를 직접 작성하지 마세요.',
      severity: 'error',
      gateCode: 'HEADING_TARGET_SHADOWS_YAML',
    },
    {
      id: 'core-ref-grounding',
      title: '참조(`section-ref` / `resource-path`) 실존성 검증',
      summary:
        '모든 `section-ref` 필드는 `candidateTargets` 또는 동일 배치 내 실존 ID만 참조해야 하며, `resource-path`는 실제 파일 상대 경로와 대소문자까지 일치해야 합니다.',
      severity: 'error',
      gateCode: 'DANGLING_SECTION_REF',
    },
    {
      id: 'core-no-placeholders',
      title: '자리표시자(Placeholder) 및 불완전 스텁 금지',
      summary:
        '`TBD`, `<TBD>`, `TODO`, `FIXME`, `미정`, `작성 예정`을 YAML 필드나 필수 헤딩 본문에 남기지 마세요.',
      severity: 'error',
      gateCode: 'OPEN_SLOT_PLACEHOLDER',
    },
    {
      id: 'core-typespec-ssot',
      title: 'TypeSpec (`.tsp`) SSOT 스키마 작성 및 드리프트 0건 검증',
      summary:
        '도메인 스키마와 계약은 JSON Schema를 수작업으로 작성하지 않고 `.tsp` 모델로 선언한 뒤 `oa-authoring tsp compile`로 Draft 2020-12 JSON Schema·타입·가드·레시피를 결정적 생성하고 `oa-authoring tsp check`로 드리프트 0건을 유지하세요.',
      severity: 'error',
      gateCode: 'TSP_SCHEMA_DRIFT',
    },
    {
      id: 'core-responses-and-transports',
      title: 'OpenAI Responses API(`/v1/responses`) 및 4대 트랜스포트 격리',
      summary:
        'OpenAI 호출은 `/v1/responses`만 사용하며(`provider.chat(` 금지), 외부 CLI/MCP/PM/HITL 실행은 `CONF-` 네임스페이스 분리와 Zero Root Pollution(`artifacts/runs/<runId>/`)을 준수합니다.',
      severity: 'error',
      gateCode: 'CONF_NAMESPACE_COLLISION',
    },
  ],
  minimalTemplates: [],
  remediationTable: [
    {
      code: 'TSP_SCHEMA_DRIFT',
      cause: '`.tsp` SSOT 변경 후 `oa-authoring tsp compile`를 재실행하지 않았거나 산출물 JSON Schema가 수동 편집됨',
      immediateFix: '`oa-authoring tsp compile`로 스키마·타입·가드·레시피를 재생성하고 `oa-authoring tsp check`로 BLAKE3 드리프트 0건을 확인하세요.',
    },
    {
      code: 'HEADING_TARGET_SHADOWS_YAML',
      cause: '`yaml meta` 블록 안에 `collectHeadings` `to:` 소유 필드를 중복 선언함',
      immediateFix: 'YAML 블록에서 해당 키를 삭제하고 선언된 `#### <헤딩>` 본문만 유지하세요.',
    },
    {
      code: 'DANGLING_SECTION_REF',
      cause: '존재하지 않는 엔티티 ID 또는 허용 스키마(`targetSchemas`) 외 ID를 참조함',
      immediateFix: '`OpenSlotScanner`의 `candidateTargets`에 포함된 실존 ID로 교정하세요.',
    },
    {
      code: 'MISSING_RESOURCE_PATH',
      cause: '지정한 `resource-path` 파일이 존재하지 않거나 상대 경로가 잘못됨',
      immediateFix: '대상 문서 위치 기준 실제 존재하는 파일의 상대 경로로 수정하세요.',
    },
    {
      code: 'CONF_NAMESPACE_COLLISION',
      cause: 'PM 계약(`pm-*`, `CONF-ART-*`)과 회의 원장(`meeting-*`, `CONF-01`)을 동일 워크스페이스에 혼용함',
      immediateFix: '두 도메인 레시피를 별도 물리 워크스페이스·청사진으로 분리하세요.',
    },
  ],
  routingPolicy: [
    {
      stage: '일상 스펙 섹션 추가·수정 (`routine-spec-edit`)',
      criticality: '`low` / `standard`',
      primaryModel: 'gpt-6-luna',
      reasoningEffort: 'none',
      escalationLadder: 'gpt-6.1-terra (medium) → gpt-6.2-sol (medium)',
      rationale: '1-shot 100%, 평균 9.8초·추론 토큰 `0` 최저 지연',
    },
    {
      stage: '신규 문서 + 허브 연결 (`new-doc-and-hub`)',
      criticality: '`low` / `standard`',
      primaryModel: 'gpt-6.1-terra',
      reasoningEffort: 'low',
      escalationLadder: 'gpt-6.2-sol (medium)',
      rationale: '평균 16.3초(Terra 중 최속), 다중 파일 안정성',
    },
    {
      stage: '설계 문서 (`architecture-design`)',
      criticality: '`low` / `standard`',
      primaryModel: 'gpt-6.1-terra',
      reasoningEffort: 'low',
      escalationLadder: 'gpt-6.2-sol (medium)',
      rationale: '소량 추론으로 설계 일관성·속도 균형',
    },
    {
      stage: '고중요 설계/신규 문서',
      criticality: '`high`',
      primaryModel: 'gpt-6.2-sol',
      reasoningEffort: 'medium',
      escalationLadder: '(단독 고품질 실행)',
      rationale: '규격 모호성·복잡 설계에서 최고 1-shot 정밀도 (`sol`은 `none` 미지원)',
    },
    {
      stage: '계약/스키마 거버넌스·핵심 릴리스 (`contract-governance` / `critical-release`)',
      criticality: '`standard`~`critical`',
      primaryModel: 'gpt-6.2-sol',
      reasoningEffort: 'medium',
      escalationLadder: '(단독 고품질 실행)',
      rationale: 'TypeSpec/마커/도메인 프로필 파괴적 변경 방지',
    },
  ],
})

export interface AuthoringGuideDiagnostic {
  readonly code: 'SCHEMA_INVALID' | 'DUPLICATE_RULE_ID' | 'DUPLICATE_TEMPLATE_ID' | 'DUPLICATE_REMEDIATION_CODE'
  readonly message: string
  readonly path?: string
}

export interface AuthoringGuideValidationResult {
  readonly valid: boolean
  readonly spec?: AuthoringGuideSpec
  readonly diagnostics: readonly AuthoringGuideDiagnostic[]
}

export function validateAuthoringGuideSpec(raw: unknown): AuthoringGuideValidationResult {
  const parsed = AuthoringGuideSpecZodSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      valid: false,
      diagnostics: parsed.error.issues.map((issue) => ({
        code: 'SCHEMA_INVALID' as const,
        path: issue.path.join('.') || '<root>',
        message: `${issue.path.join('.') || '<root>'}: ${issue.message}`,
      })),
    }
  }

  const spec = parsed.data
  const diagnostics: AuthoringGuideDiagnostic[] = []

  const seenRules = new Set<string>()
  for (const rule of spec.rules) {
    if (seenRules.has(rule.id)) {
      diagnostics.push({
        code: 'DUPLICATE_RULE_ID',
        path: `rules.${rule.id}`,
        message: `Duplicate authoring guide rule id '${rule.id}'.`,
      })
    }
    seenRules.add(rule.id)
  }

  const seenTemplates = new Set<string>()
  for (const tpl of spec.minimalTemplates) {
    if (seenTemplates.has(tpl.id)) {
      diagnostics.push({
        code: 'DUPLICATE_TEMPLATE_ID',
        path: `minimalTemplates.${tpl.id}`,
        message: `Duplicate authoring guide template id '${tpl.id}'.`,
      })
    }
    seenTemplates.add(tpl.id)
  }

  const seenCodes = new Set<string>()
  for (const rem of spec.remediationTable) {
    if (seenCodes.has(rem.code)) {
      diagnostics.push({
        code: 'DUPLICATE_REMEDIATION_CODE',
        path: `remediationTable.${rem.code}`,
        message: `Duplicate remediation code '${rem.code}'.`,
      })
    }
    seenCodes.add(rem.code)
  }

  return {
    valid: diagnostics.length === 0,
    spec,
    diagnostics,
  }
}

function mergeByKey<T>(
  base: readonly T[],
  override: readonly T[],
  keyFn: (item: T) => string,
): T[] {
  const out: T[] = []
  const indexByKey = new Map<string, number>()

  for (const item of base) {
    const k = keyFn(item)
    indexByKey.set(k, out.length)
    out.push(item)
  }
  for (const item of override) {
    const k = keyFn(item)
    const idx = indexByKey.get(k)
    if (idx !== undefined) {
      out[idx] = item
    } else {
      indexByKey.set(k, out.length)
      out.push(item)
    }
  }
  return out
}

/**
 * Merges a domain extension guide onto a base guide (extension overrides matching rule/template/remediation keys).
 */
export function mergeAuthoringGuideSpecs(
  base: AuthoringGuideSpec,
  extension: AuthoringGuideSpec,
): AuthoringGuideSpec {
  return {
    ...extension,
    rules: mergeByKey(base.rules, extension.rules, (r) => r.id),
    minimalTemplates: mergeByKey(base.minimalTemplates, extension.minimalTemplates, (t) => t.id),
    remediationTable: mergeByKey(base.remediationTable, extension.remediationTable, (r) => r.code),
    routingPolicy:
      extension.routingPolicy.length > 0 ? [...extension.routingPolicy] : [...base.routingPolicy],
    hashIntegrityPolicy: extension.hashIntegrityPolicy ?? base.hashIntegrityPolicy,
    transportPolicy: extension.transportPolicy ?? base.transportPolicy,
  }
}

/**
 * Loads an authoring guide JSON file, validates it, and resolves `extendsGuideId: "core-md-meta-authoring-guide"`.
 */
const RawAuthoringGuideJsonZodSchema = z.unknown()

export function loadAuthoringGuideSpec(filePath: string): AuthoringGuideSpec {
  const absPath = resolve(filePath)
  const raw = RawAuthoringGuideJsonZodSchema.parse(JSON.parse(readFileSync(absPath, 'utf8')))
  const validated = validateAuthoringGuideSpec(raw)
  if (!validated.valid || !validated.spec) {
    throw new Error(
      `Invalid AuthoringGuideSpec '${absPath}': ${validated.diagnostics.map((d) => d.message).join('; ')}`,
    )
  }

  const spec = validated.spec
  if (!spec.extendsGuideId) {
    return spec
  }
  if (spec.extendsGuideId === CORE_MD_META_AUTHORING_GUIDE.id) {
    return mergeAuthoringGuideSpecs(CORE_MD_META_AUTHORING_GUIDE, spec)
  }
  throw new Error(
    `Unsupported extendsGuideId '${spec.extendsGuideId}' in '${absPath}'. Supported base: '${CORE_MD_META_AUTHORING_GUIDE.id}'.`,
  )
}

/**
 * Exports JSON Schema (draft-2020-12) for `md-meta-authoring-guide/v1` from Zod v4 SSOT.
 */
export function exportAuthoringGuideJsonSchema(outputPath?: string): Record<string, unknown> {
  const rawSchema = z.toJSONSchema(AuthoringGuideSpecZodSchema, {
    target: 'draft-2020-12',
  }) as Record<string, unknown>
  const doc: Record<string, unknown> = {
    $id: 'https://oa-sdk.local/schemas/md-meta-authoring-guide.v1.schema.json',
    title: AUTHORING_GUIDE_FORMAT,
    description:
      'Canonical declarative authoring guide specification covering domain rules, copy-paste templates, gate remediation, GPT-6 routing, hash-spec/v1, and 4-transport boundaries.',
    ...rawSchema,
  }
  if (outputPath) {
    const abs = resolve(outputPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  }
  return doc
}

function chooseWrapperBackticks(content: string): string {
  return content.includes('````') ? '`````' : content.includes('```') ? '````' : '```'
}

export function renderAuthoringGuideMarkdown(
  spec: AuthoringGuideSpec,
  options?: { readonly includeMarkers?: boolean },
): string {
  const lines: string[] = []
  lines.push(`## 0. ${spec.title} (\`${spec.id}\` v${spec.version})`)
  lines.push('')
  lines.push(`> ${spec.description}`)
  lines.push('')

  if (spec.rules.length > 0) {
    lines.push('### 0-1. 도메인 작성 핵심 규칙 (실전 체크리스트)')
    lines.push('')
    spec.rules.forEach((rule, idx) => {
      const gateTag = rule.gateCode ? ` (\`${rule.gateCode}\`)` : ''
      lines.push(`${idx + 1}. **${rule.title}**${gateTag} [${rule.severity}]:`)
      lines.push(`   - ${rule.summary}`)
      if (rule.doExample) {
        const fence = chooseWrapperBackticks(rule.doExample)
        lines.push(`   ${fence}markdown`)
        for (const exLine of rule.doExample.trimEnd().split('\n')) {
          lines.push(`   ${exLine}`)
        }
        lines.push(`   ${fence}`)
      }
      if (rule.dontExample) {
        const cleanDont = rule.dontExample.trim()
        const inlineFence = cleanDont.includes('``') ? '```' : cleanDont.includes('`') ? '``' : '`'
        const padded = inlineFence.length > 1 ? ` ${cleanDont} ` : cleanDont
        lines.push(`   - 금지 예: ${inlineFence}${padded}${inlineFence}`)
      }
    })
    lines.push('')
  }

  if (spec.minimalTemplates.length > 0) {
    lines.push('### 0-2. 복붙용 최소 템플릿 (Luna / 무추론(`none`) 모드 1-Shot 통과용)')
    lines.push('')
    lines.push(
      '경량 모델(`gpt-6-luna`, `reasoning_effort: none` 포함)이 추론 토큰 없이도 첫 시도에서 게이트를 통과하도록 아래 **정확한 골격**을 기준으로 작성하세요.',
    )
    lines.push('')
    spec.minimalTemplates.forEach((tpl, idx) => {
      const badge = tpl.lightweightModelReady ? ' · Luna Ready' : ''
      lines.push(`${idx + 1}. **\`${tpl.targetPathPattern}\` — ${tpl.title}**${badge}`)
      lines.push(`   - ${tpl.instructions}`)
      const fence = chooseWrapperBackticks(tpl.fencedMarkdown)
      lines.push(`   ${fence}markdown`)
      for (const line of tpl.fencedMarkdown.trimEnd().split('\n')) {
        lines.push(`   ${line}`)
      }
      lines.push(`   ${fence}`)
    })
    lines.push('')
  }

  if (spec.remediationTable.length > 0) {
    lines.push('### 0-3. 게이트 실패 코드별 즉시 복구 표')
    lines.push('')
    lines.push('| 실패 코드 | 원인 | 즉시 수정 조치 |')
    lines.push('| :--- | :--- | :--- |')
    for (const row of spec.remediationTable) {
      const cause = row.cause.replace(/\|/g, '\\|')
      const fix = row.immediateFix.replace(/\|/g, '\\|')
      lines.push(`| \`${row.code}\` | ${cause} | ${fix} |`)
    }
    lines.push('')
  }

  if (spec.routingPolicy.length > 0) {
    lines.push('### 0-4. 단계·중요도별 3티어 모델 라우팅 & `reasoning_effort` 정책')
    lines.push('')
    lines.push(
      '> `gpt-6-luna`·`gpt-6.1-terra`는 `none|low|medium|high`를 지원하며, `gpt-6.2-sol`은 최소 `low`부터 지원합니다(`none` 거부).',
    )
    lines.push('')
    lines.push('| 작업 단계 (`stage`) | 중요도 | 1차 모델 (`effort`) | 에스컬레이션 사다리 | 선정 근거 |')
    lines.push('| :--- | :--- | :--- | :--- | :--- |')
    for (const r of spec.routingPolicy) {
      lines.push(
        `| ${r.stage} | ${r.criticality} | **\`${r.primaryModel}\` (\`${r.reasoningEffort}\`)** | ${r.escalationLadder} | ${r.rationale} |`,
      )
    }
    lines.push('')
  }

  lines.push('### 0-5. 실행 트랜스포트 · 무결성 해시(`hash-spec/v1`) 표준 경계')
  lines.push('')
  lines.push(
    `- **OpenAI API 엔드포인트**: \`${spec.transportPolicy.openaiApiEndpoint}\` (레거시 \`/v1/chat/completions\` 금지)`,
  )
  lines.push(
    `- **허용 실행 트랜스포트 (\`stageKind\`)**: ${spec.transportPolicy.allowedTransports.map((t) => `\`${t}\``).join(', ')}`,
  )
  lines.push(`- **네임스페이스 격리**: ${spec.transportPolicy.confNamespaceRule}`)
  lines.push(`- **격리 쓰기 가드**: ${spec.transportPolicy.zeroRootPollutionRule}`)
  lines.push(
    `- **섹션 6.4 해시 계약 (\`${spec.hashIntegrityPolicy.hashSpec}\`)**: 개별 섹션 \`sections[].hash\` = **${spec.hashIntegrityPolicy.sectionHashAlgorithm}**, 논리 원문 \`doc_seal\` = **${spec.hashIntegrityPolicy.docSealAlgorithm}**, 업스트림 핀 = **${spec.hashIntegrityPolicy.upstreamPinAlgorithm}**`,
  )

  const body = lines.join('\n').trimEnd()
  if (options?.includeMarkers) {
    return `${AUTHORING_GUIDE_MARKER_START}\n\n${body}\n\n${AUTHORING_GUIDE_MARKER_END}`
  }
  return body
}

/**
 * Renders a concise, deterministic prompt-injection string suitable for LLM system/user prompts.
 */
export function renderAuthoringGuidePrompt(
  spec: AuthoringGuideSpec,
  options?: { readonly maxTemplates?: number; readonly includeRouting?: boolean },
): string {
  const out: string[] = [
    `# AUTHORING GUIDE STANDARD: ${spec.id} (v${spec.version}, domain=${spec.domain})`,
    `OpenAI API=${spec.transportPolicy.openaiApiEndpoint}; HashSpec=${spec.hashIntegrityPolicy.hashSpec} (sections=RapidHash V3, doc_seal=BLAKE3).`,
    '',
    '## MANDATORY RULES',
  ]

  for (const rule of spec.rules) {
    out.push(`- [${rule.severity.toUpperCase()}${rule.gateCode ? `:${rule.gateCode}` : ''}] ${rule.title}: ${rule.summary}`)
  }

  const maxTpls = options?.maxTemplates ?? spec.minimalTemplates.length
  const templates = spec.minimalTemplates.slice(0, maxTpls)
  if (templates.length > 0) {
    out.push('', '## COPY-PASTE MINIMAL TEMPLATES')
    for (const tpl of templates) {
      const fence = chooseWrapperBackticks(tpl.fencedMarkdown)
      out.push(`### ${tpl.title} (${tpl.targetPathPattern})`)
      out.push(tpl.instructions)
      out.push(`${fence}markdown\n${tpl.fencedMarkdown.trimEnd()}\n${fence}`)
    }
  }

  if (options?.includeRouting && spec.routingPolicy.length > 0) {
    out.push('', '## MODEL TIER ROUTING')
    for (const row of spec.routingPolicy) {
      out.push(`- ${row.stage}: ${row.primaryModel} (effort=${row.reasoningEffort}) -> ${row.escalationLadder}`)
    }
  }

  return out.join('\n').trim()
}

export function formatRemediationFromGuide(
  spec: AuthoringGuideSpec,
  failureCodes: readonly string[],
  diagnostics: readonly string[] = [],
): string {
  const codeSet = new Set(failureCodes)
  const matched = spec.remediationTable.filter(
    (row) => codeSet.has(row.code) || diagnostics.some((d) => d.includes(row.code)),
  )
  const out: string[] = [
    `[${spec.id}] 검증 실패 복구 지침:`,
  ]
  if (matched.length > 0) {
    for (const row of matched) {
      out.push(`- **${row.code}** (${row.cause}): ${row.immediateFix}`)
    }
  } else {
    out.push('- 등록된 오류 코드 매칭 없음 — 아래 상세 진단 로그를 확인하세요.')
  }
  if (diagnostics.length > 0) {
    out.push('', ...diagnostics.map((d) => `  - ${d}`))
  }
  return out.join('\n')
}

export interface AuthoringGuideSyncResult {
  readonly changed: boolean
  readonly created: boolean
  readonly filePath: string
  readonly content: string
  readonly docSeal: `b3:${string}`
  readonly sectionCount: number
}

const TTSC_GUIDEBOOK_MARKER = '<!-- ttsc-doc:guidebook:start -->'

/**
 * Non-destructively synchronizes `spec` into a Markdown guide document inside
 * `<!-- oa-authoring-guide:start --> ... <!-- oa-authoring-guide:end -->`,
 * preserving frontmatter, `ttsc-doc:guidebook` blocks, and `## Backlinks`.
 */
export function syncAuthoringGuideMarkdown(
  filePath: string,
  spec: AuthoringGuideSpec,
  options?: { readonly dryRun?: boolean },
): AuthoringGuideSyncResult {
  const absPath = resolve(filePath)
  const markedBlock = renderAuthoringGuideMarkdown(spec, { includeMarkers: true })
  const unmarkedBody = renderAuthoringGuideMarkdown(spec, { includeMarkers: false })
  const sealed = sealMdMetaDocument(extractMarkdownSectionsForSealing(unmarkedBody))

  const existed = existsSync(absPath)
  let nextContent: string

  if (!existed) {
    nextContent = [
      '---',
      `title: ${spec.title}`,
      'type: engineering-spec',
      '---',
      '',
      `# ${spec.title}`,
      '',
      markedBlock,
      '',
    ].join('\n')
  } else {
    const current = readFileSync(absPath, 'utf8').replace(/\r\n?/g, '\n')
    const startIdx = current.indexOf(AUTHORING_GUIDE_MARKER_START)
    const endIdx = current.indexOf(AUTHORING_GUIDE_MARKER_END)

    if (startIdx >= 0 && endIdx > startIdx) {
      const before = current.slice(0, startIdx)
      const after = current.slice(endIdx + AUTHORING_GUIDE_MARKER_END.length)
      nextContent = `${before}${markedBlock}${after}`
    } else if (current.includes(TTSC_GUIDEBOOK_MARKER)) {
      const ttscIdx = current.indexOf(TTSC_GUIDEBOOK_MARKER)
      const before = current.slice(0, ttscIdx).trimEnd()
      const after = current.slice(ttscIdx)
      nextContent = `${before}\n\n${markedBlock}\n\n${after}`
    } else if (current.includes('\n## Backlinks')) {
      const backlinksIdx = current.indexOf('\n## Backlinks')
      const before = current.slice(0, backlinksIdx).trimEnd()
      const after = current.slice(backlinksIdx + 1)
      nextContent = `${before}\n\n${markedBlock}\n\n---\n\n${after}`
    } else {
      nextContent = `${current.trimEnd()}\n\n${markedBlock}\n`
    }
  }

  const prevContent = existed ? readFileSync(absPath, 'utf8').replace(/\r\n?/g, '\n') : ''
  const changed = !existed || prevContent !== nextContent

  if (changed && !options?.dryRun) {
    mkdirSync(dirname(absPath), { recursive: true })
    writeFileSync(absPath, nextContent, 'utf8')
  }

  return {
    changed,
    created: !existed,
    filePath: absPath,
    content: nextContent,
    docSeal: sealed.doc_seal,
    sectionCount: sealed.sections.length,
  }
}

export interface AuthoringGuideDriftResult {
  readonly ok: boolean
  readonly filePath: string
  readonly expectedSeal: `b3:${string}`
  readonly actualSeal?: `b3:${string}`
  readonly reason?: string
  readonly sectionDiff?: SectionHashDiffReport
  readonly expectedSections: readonly MdMetaSectionSeal[]
}

/**
 * Verifies zero drift between `spec` and a target Markdown file using BLAKE3 `doc_seal`
 * and per-section RapidHash V3 diffing (`diffSectionHashes`).
 */
export function checkAuthoringGuideDrift(
  filePath: string,
  spec: AuthoringGuideSpec,
): AuthoringGuideDriftResult {
  const absPath = resolve(filePath)
  const expectedBody = renderAuthoringGuideMarkdown(spec, { includeMarkers: false })
  const expectedSealed = sealMdMetaDocument(extractMarkdownSectionsForSealing(expectedBody))

  if (!existsSync(absPath)) {
    return {
      ok: false,
      filePath: absPath,
      expectedSeal: expectedSealed.doc_seal,
      reason: `Guide markdown file not found: ${absPath}`,
      expectedSections: expectedSealed.sections,
    }
  }

  const raw = readFileSync(absPath, 'utf8').replace(/\r\n?/g, '\n')
  const startIdx = raw.indexOf(AUTHORING_GUIDE_MARKER_START)
  const endIdx = raw.indexOf(AUTHORING_GUIDE_MARKER_END)

  let slice: string
  if (startIdx >= 0 && endIdx > startIdx) {
    slice = raw.slice(startIdx + AUTHORING_GUIDE_MARKER_START.length, endIdx).trim()
  } else {
    slice = raw.trim()
  }

  const actualSealed = sealMdMetaDocument(extractMarkdownSectionsForSealing(slice))
  const sectionDiff = diffSectionHashes(expectedSealed.sections, actualSealed.sections)
  const textMatch = slice === expectedBody.trim()
  const sealMatch = actualSealed.doc_seal === expectedSealed.doc_seal

  return {
    ok: textMatch && sealMatch,
    filePath: absPath,
    expectedSeal: expectedSealed.doc_seal,
    actualSeal: actualSealed.doc_seal,
    ...(textMatch && sealMatch
      ? {}
      : {
          reason: !sealMatch
            ? `Authoring guide BLAKE3 seal mismatch (expected ${expectedSealed.doc_seal}, got ${actualSealed.doc_seal})`
            : 'Authoring guide normalized text differs from rendered spec',
          sectionDiff,
        }),
    expectedSections: expectedSealed.sections,
  }
}
