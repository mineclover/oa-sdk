/**
 * 3-Tier OpenAI Authoring Model Routing (`gpt-6-luna` -> `gpt-6.1-terra` -> `gpt-6.2-sol`)
 * and deterministic gate-failure remediation guidance tailored for lightweight models.
 */

export type TieredBenchmarkModel =
  | 'gpt-6-luna'
  | 'gpt-6.1-terra'
  | 'gpt-6.2-sol'

export type ReasoningEffortLevel = 'none' | 'low' | 'medium' | 'high'

export interface ModelRoutingStep {
  readonly model: TieredBenchmarkModel
  readonly reasoningEffort: ReasoningEffortLevel
}

export type AuthoringTaskStage =
  | 'routine-spec-edit'
  | 'new-doc-and-hub'
  | 'architecture-design'
  | 'contract-governance'
  | 'critical-release'

export type AuthoringCriticality = 'low' | 'standard' | 'high' | 'critical'

export type AuthoringQualityMode = 'cost-first' | 'balanced' | 'high-quality'

export interface ModelTierSpec {
  readonly model: TieredBenchmarkModel
  readonly tier: 1 | 2 | 3
  readonly label: string
  readonly inputUsdPer1M: number
  readonly outputUsdPer1M: number
  readonly supportedReasoningEfforts: readonly ReasoningEffortLevel[]
  readonly defaultReasoningEffort: ReasoningEffortLevel
  readonly recommendedStages: readonly AuthoringTaskStage[]
}

export const AUTHORING_MODEL_TIERS: readonly ModelTierSpec[] = [
  {
    model: 'gpt-6-luna',
    tier: 1,
    label: 'Fast & Cost-Efficient (Tier 1)',
    inputUsdPer1M: 0.1,
    outputUsdPer1M: 0.5,
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high'],
    defaultReasoningEffort: 'none',
    recommendedStages: ['routine-spec-edit'],
  },
  {
    model: 'gpt-6.1-terra',
    tier: 2,
    label: 'Balanced Authoring & Recovery (Tier 2)',
    inputUsdPer1M: 1,
    outputUsdPer1M: 5,
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high'],
    defaultReasoningEffort: 'low',
    recommendedStages: ['new-doc-and-hub', 'architecture-design'],
  },
  {
    model: 'gpt-6.2-sol',
    tier: 3,
    label: 'High-Quality Critical & Governance (Tier 3)',
    inputUsdPer1M: 2,
    outputUsdPer1M: 10,
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'medium',
    recommendedStages: ['contract-governance', 'critical-release'],
  },
]

/**
 * Clamps a requested reasoning effort to values accepted by the target OpenAI model.
 * Notably, `gpt-6.2-sol` rejects `'none'` with HTTP 400 and requires at least `'low'`.
 */
export function clampReasoningEffortForModel(
  model: string,
  effort: ReasoningEffortLevel,
): ReasoningEffortLevel {
  if (model === 'gpt-6.2-sol' && effort === 'none') {
    return 'low'
  }
  return effort
}

export interface ResolveModelLadderInput {
  readonly stage: AuthoringTaskStage
  readonly criticality?: AuthoringCriticality
  readonly qualityOverride?: AuthoringQualityMode
}

export interface ModelRoutingDecision {
  readonly primaryModel: TieredBenchmarkModel
  readonly primaryReasoningEffort: ReasoningEffortLevel
  readonly ladder: readonly TieredBenchmarkModel[]
  readonly ladderSteps: readonly ModelRoutingStep[]
  readonly tier: 1 | 2 | 3
  readonly rationale: string
}

/**
 * Resolves the primary model and automatic gate-failure escalation ladder based on
 * authoring stage, task criticality, and optional quality mode.
 */
export function resolveModelLadder(
  input: ResolveModelLadderInput,
): ModelRoutingDecision {
  const criticality: AuthoringCriticality = input.criticality ?? 'standard'
  const quality: AuthoringQualityMode = input.qualityOverride ?? 'balanced'
  const tier1Default =
    AUTHORING_MODEL_TIERS.find((t) => t.model === 'gpt-6-luna')
      ?.defaultReasoningEffort ?? 'low'
  const tier2Default =
    AUTHORING_MODEL_TIERS.find((t) => t.model === 'gpt-6.1-terra')
      ?.defaultReasoningEffort ?? 'low'
  const tier3Default =
    AUTHORING_MODEL_TIERS.find((t) => t.model === 'gpt-6.2-sol')
      ?.defaultReasoningEffort ?? 'medium'

  if (
    quality === 'high-quality' ||
    criticality === 'critical' ||
    input.stage === 'critical-release' ||
    input.stage === 'contract-governance'
  ) {
    return {
      primaryModel: 'gpt-6.2-sol',
      primaryReasoningEffort: tier3Default,
      ladder: ['gpt-6.2-sol'],
      ladderSteps: [
        { model: 'gpt-6.2-sol', reasoningEffort: tier3Default },
      ],
      tier: 3,
      rationale:
        quality === 'high-quality'
          ? `High-quality override routes directly to Tier 3 (gpt-6.2-sol, effort=${tier3Default}).`
          : `Stage "${input.stage}" with criticality="${criticality}" requires Tier 3 governance quality (gpt-6.2-sol, effort=${tier3Default}).`,
    }
  }

  if (quality === 'cost-first') {
    return {
      primaryModel: 'gpt-6-luna',
      primaryReasoningEffort: tier1Default,
      ladder: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'],
      ladderSteps: [
        { model: 'gpt-6-luna', reasoningEffort: tier1Default },
        { model: 'gpt-6.1-terra', reasoningEffort: 'medium' },
        { model: 'gpt-6.2-sol', reasoningEffort: tier3Default },
      ],
      tier: 1,
      rationale: `Cost-first policy starts on Tier 1 (gpt-6-luna, effort=${tier1Default}) with full automatic escalation (terra@medium -> sol@${tier3Default}) on any gate failure.`,
    }
  }

  // Balanced production routing
  if (
    (input.stage === 'architecture-design' || input.stage === 'new-doc-and-hub') &&
    criticality === 'high'
  ) {
    return {
      primaryModel: 'gpt-6.2-sol',
      primaryReasoningEffort: tier3Default,
      ladder: ['gpt-6.2-sol'],
      ladderSteps: [
        { model: 'gpt-6.2-sol', reasoningEffort: tier3Default },
      ],
      tier: 3,
      rationale: `High-criticality "${input.stage}" uses Tier 3 (gpt-6.2-sol, effort=${tier3Default}) upfront.`,
    }
  }

  if (input.stage === 'routine-spec-edit' && criticality !== 'high') {
    return {
      primaryModel: 'gpt-6-luna',
      primaryReasoningEffort: tier1Default,
      ladder: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'],
      ladderSteps: [
        { model: 'gpt-6-luna', reasoningEffort: tier1Default },
        { model: 'gpt-6.1-terra', reasoningEffort: 'medium' },
        { model: 'gpt-6.2-sol', reasoningEffort: tier3Default },
      ],
      tier: 1,
      rationale: `Routine "${input.stage}" (${criticality}) starts on fast Tier 1 (gpt-6-luna, effort=${tier1Default}) with automatic terra/sol escalation.`,
    }
  }

  return {
    primaryModel: 'gpt-6.1-terra',
    primaryReasoningEffort: tier2Default,
    ladder: ['gpt-6.1-terra', 'gpt-6.2-sol'],
    ladderSteps: [
      { model: 'gpt-6.1-terra', reasoningEffort: tier2Default },
      { model: 'gpt-6.2-sol', reasoningEffort: tier3Default },
    ],
    tier: 2,
    rationale: `Stage "${input.stage}" (${criticality}) starts on balanced Tier 2 (gpt-6.1-terra, effort=${tier2Default}) with gpt-6.2-sol@${tier3Default} escalation.`,
  }
}

export interface GateRemediationRule {
  readonly code: string
  readonly fixInstruction: string
}

export const GATE_REMEDIATION_CATALOG: readonly GateRemediationRule[] = [
  {
    code: 'UNUSED_DOC',
    fixInstruction:
      '신규 문서는 `docs/README.md`의 `## Backlinks` 위쪽에 `[제목](./경로.md) — [[Checkpoint]]` 형식으로 추가하되 `[[Checkpoint]]` 주변의 백틱(`)을 반드시 제거하세요.',
  },
  {
    code: 'UNREACHABLE_DOC',
    fixInstruction:
      '허브(`docs/README.md`)에서 해당 문서로 도달하는 상대 마크다운 링크와 백틱 없는 `[[Checkpoint]]` 참조를 `## Backlinks` 앞에 추가하세요.',
  },
  {
    code: 'HEADING_TARGET_SHADOWS_YAML',
    fixInstruction:
      '`yaml meta` 펜스 안에서 `scenarios:` 키를 삭제하세요. 시나리오는 `#### 검증 시나리오` 아래 `- scenario-id` 불릿 목록으로만 작성해야 합니다.',
  },
  {
    code: 'TTSC-DOC-LAYER-HYGIENE',
    fixInstruction:
      '`docs/design/` 및 `docs/specs/` 본문에서 `.tsx`, `vite.config`, `CREATE TABLE`, `docker compose`, `wrangler` 등 구현 세부 표기를 제거하세요.',
  },
  {
    code: 'TTSC-DOC-SECTION-META-REQUIRED',
    fixInstruction:
      '`docs/specs/`의 모든 엔티티 섹션(`### IF-XXX — 이름`) 바로 아래 첫 펜스로 ```` ```yaml meta schema=interface-spec ```` 블록을 배치하세요.',
  },
  {
    code: 'RECIPE_FIELD_REQUIRED',
    fixInstruction:
      '누락된 필수 필드(`id`, `errorContract`, `slaMs`, 또는 Frontmatter `sectionDefaults` 기반 `status`/`protocol`/`transportPolicy`)를 채우세요.',
  },
  {
    code: 'BROKEN_WIKILINK',
    fixInstruction:
      '존재하지 않는 `[[Checkpoint]]` 또는 `#Section` 앵커 오타를 실제 문서의 H1 `# [[Checkpoint]]`와 섹션 ID(`IF-001` 등)에 맞게 수정하세요.',
  },
  {
    code: 'markdown-local-links',
    fixInstruction:
      '존재하지 않는 상대 마크다운 링크 경로를 실제 파일 기준 상대 경로로 교정하세요.',
  },
  {
    code: 'DUPLICATE_CHECKPOINT',
    fixInstruction:
      '중복된 H1 `# [[Checkpoint]]` 이름을 고유한 식별자로 변경하세요.',
  },
]

/**
 * Converts raw gate failure codes and diagnostics into deterministic,
 * Luna-friendly Korean repair hints paired with raw diagnostic lines.
 */
export function formatGateRemediationFeedback(
  diagnostics: readonly string[],
  failureCodes: readonly string[],
): string {
  const codeSet = new Set(failureCodes)
  const matchedHints = GATE_REMEDIATION_CATALOG.filter(
    (rule) =>
      codeSet.has(rule.code) ||
      diagnostics.some((d) => d.includes(rule.code)),
  )

  const sections: string[] = [
    '검증 게이트가 실패했습니다. 아래 구체적 수정 지침과 진단 내역을 모두 반영해 완전한 `{ "summary", "files" }` JSON을 다시 출력하세요.',
  ]

  if (matchedHints.length > 0) {
    sections.push(
      '',
      '### 코드별 필수 조치 (Checklist)',
      ...matchedHints.map((h) => `- **${h.code}**: ${h.fixInstruction}`),
    )
  }

  if (diagnostics.length > 0) {
    sections.push(
      '',
      '### 상세 진단 로그',
      ...diagnostics.map((d) => `- ${d}`),
    )
  }

  return sections.join('\n')
}
