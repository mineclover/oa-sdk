/**
 * Framework-neutral Authoring Eval & Runtime Core (Zero `@langchain/*` imports).
 *
 * Holds shared Zod output contracts, pure AI SDK v7 `ModelMessage` prompt builders,
 * duck-typed compatibility adapters for legacy LangChain `BaseMessage` callers,
 * case filters, model routing plan builders, and suite summary aggregators.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelMessage } from 'ai'
import { z } from 'zod'
import type { AuthorAgentOutput, GradeResult } from '../../spec-ops/authoring-bench.js'
import {
  DIVERSE_AUTHORING_CASES,
  type DiverseAuthoringCase,
} from './authoring-cases.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import type {
  CloudIngestionVerification,
  LangfuseTelemetrySession,
} from './langfuse-telemetry.js'
import {
  clampReasoningEffortForModel,
  resolveModelLadder,
  type AuthoringQualityMode,
  type ModelRoutingStep,
  type ReasoningEffortLevel,
} from './model-routing.js'

/**
 * Structural duck-type compatible with LangChain `BaseMessage` without importing `@langchain/core`.
 */
export interface LegacyTypedMessageLike {
  readonly content: unknown
  getType(): string
}

export type AuthoringTurnMessage = ModelMessage | LegacyTypedMessageLike

export function isLegacyTypedMessage(
  msg: AuthoringTurnMessage,
): msg is LegacyTypedMessageLike {
  return typeof (msg as LegacyTypedMessageLike).getType === 'function'
}

export function extractTurnMessageText(msg: AuthoringTurnMessage): string {
  return typeof msg.content === 'string'
    ? msg.content
    : JSON.stringify(msg.content)
}

export function toAiSdkMessages(messages: readonly AuthoringTurnMessage[]): {
  readonly system?: string
  readonly messages: ModelMessage[]
} {
  const systemParts: string[] = []
  const turnMessages: ModelMessage[] = []

  for (const msg of messages) {
    if (!isLegacyTypedMessage(msg)) {
      if (msg.role === 'system') {
        systemParts.push(
          typeof msg.content === 'string'
            ? msg.content
            : JSON.stringify(msg.content),
        )
      } else {
        turnMessages.push(msg)
      }
      continue
    }
    const kind = msg.getType()
    const content =
      typeof msg.content === 'string'
        ? msg.content
        : JSON.stringify(msg.content)
    if (kind === 'system') {
      systemParts.push(content)
    } else if (kind === 'ai') {
      turnMessages.push({ role: 'assistant', content })
    } else {
      turnMessages.push({ role: 'user', content })
    }
  }

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    messages: turnMessages,
  }
}

export const AuthorFileZodSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
})

export const AuthorOutputZodSchema = z.object({
  summary: z.string().optional(),
  files: z.array(AuthorFileZodSchema),
})

export type EvalFrameworkId =
  | 'direct'
  | 'langchain'
  | 'langgraph'
  | 'ai-sdk'
  | 'mastra'
  | 'omp'

export interface MockInvokeParams {
  readonly framework: EvalFrameworkId
  readonly caseId: string
  readonly attempt: number
  readonly provider?: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly messages: readonly AuthoringTurnMessage[]
}

export type MockModelInvoker = (
  params: MockInvokeParams,
) => Promise<AuthorAgentOutput>

export interface FrameworkEvalOptions {
  readonly env?: EvalEnvironmentConfig
  readonly telemetry?: LangfuseTelemetrySession
  readonly mockInvoker?: MockModelInvoker
  readonly routingMode?: 'fixed' | 'tiered'
  readonly qualityMode?: AuthoringQualityMode
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly caseIds?: readonly string[]
  readonly runs?: number
  readonly maxRetries?: number
  readonly label?: string
  readonly verifyLangfuse?: boolean
  readonly autoShutdownTelemetry?: boolean
}

export interface EvalAttemptReport {
  readonly attempt: number
  readonly providerUsed?: string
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

export interface EvalCaseTrialReport {
  readonly caseId: string
  readonly category: string
  readonly trialIndex: number
  readonly primaryModel: string
  readonly escalated: boolean
  readonly firstShotPassed: boolean
  readonly finalPassed: boolean
  readonly langfuseTraceId?: string
  readonly attempts: readonly EvalAttemptReport[]
}

export interface EvalSuiteReport {
  readonly label: string
  readonly framework: EvalFrameworkId
  readonly routingMode: 'fixed' | 'tiered'
  readonly qualityMode: AuthoringQualityMode
  readonly model: string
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
  readonly byCase: Readonly<
    Record<
      string,
      {
        category: string
        trials: number
        firstShotPassed: number
        finalPassed: number
        escalatedCount: number
      }
    >
  >
  readonly langfuseTraceIds: readonly string[]
  readonly langfuseVerification?: CloudIngestionVerification
  readonly trials: readonly EvalCaseTrialReport[]
}

export function filterCases(
  caseIds?: readonly string[],
): readonly DiverseAuthoringCase[] {
  if (!caseIds?.length) return DIVERSE_AUTHORING_CASES
  const wanted = new Set(caseIds)
  return DIVERSE_AUTHORING_CASES.filter((c) => wanted.has(c.id))
}

export function parseRawJsonPreservingEmbeddedFences(rawText: string): unknown {
  try {
    return JSON.parse(rawText)
  } catch {
    const outerFenceMatch = rawText.match(
      /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i,
    )
    if (outerFenceMatch?.[1]) {
      return JSON.parse(outerFenceMatch[1])
    }
    throw new Error(
      `Model completion is neither valid JSON nor an outer-fenced JSON block: ${rawText.slice(0, 120)}`,
    )
  }
}

export function buildCaseInitialPromptParts(
  authoringCase: DiverseAuthoringCase,
  stagedSpecOpsDir: string,
  initialDiagnostics?: readonly string[],
): { readonly systemPrompt: string; readonly userPrompt: string } {
  const contextBlocks = authoringCase.contextFiles.map((rel) => {
    const full = join(stagedSpecOpsDir, rel)
    const content = readFileSync(full, 'utf8')
    return `=== FILE: ${rel} ===\n\`\`\`markdown\n${content}\n\`\`\``
  })

  const systemPrompt = [
    'You are an isolated technical specification author operating inside a repository governed by @spec-platform/md-meta-core and ttsc-doc.',
    'Follow the rules inside DOCUMENTATION-GUIDE.md (especially Section 0 & 0-1 templates), interface-spec.marker-profile.json, profile.json, and existing documents.',
    'Return ONLY a single valid JSON object matching schema: { "summary": string, "files": Array<{ "path": string, "content": string }> }.',
    'Each `path` must be relative to `spec-ops/` and start with `docs/` (for example `"docs/specs/authoring-interface-spec.md"`).',
    'Each `content` must be the complete updated Markdown file content (never partial snippets).',
  ].join('\n')

  const seededSection = initialDiagnostics?.length
    ? [
        '',
        '## Initial Workspace Diagnostics Detected',
        ...initialDiagnostics.map((d) => `- ${d}`),
      ]
    : []

  const userPrompt = [
    `## Case: ${authoringCase.id} (${authoringCase.category})`,
    `### ${authoringCase.title}`,
    '',
    authoringCase.prompt,
    ...seededSection,
    '',
    '## Local Repository Context',
    '',
    ...contextBlocks,
  ].join('\n')

  return { systemPrompt, userPrompt }
}

/**
 * Pure AI SDK v7 `ModelMessage[]` variant (zero `@langchain/*` dependency).
 */
export function buildCaseInitialModelMessages(
  authoringCase: DiverseAuthoringCase,
  stagedSpecOpsDir: string,
  initialDiagnostics?: readonly string[],
): ModelMessage[] {
  const { systemPrompt, userPrompt } = buildCaseInitialPromptParts(
    authoringCase,
    stagedSpecOpsDir,
    initialDiagnostics,
  )
  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]
}

export function resolveRoutingPlan(options: {
  readonly authoringCase: DiverseAuthoringCase
  readonly routingMode: 'fixed' | 'tiered'
  readonly qualityMode: AuthoringQualityMode
  readonly fixedModel: string
  readonly fixedEffort?: ReasoningEffortLevel
}): {
  readonly primaryModel: string
  readonly steps: readonly {
    readonly model: string
    readonly reasoningEffort?: ReasoningEffortLevel
  }[]
} {
  if (options.routingMode === 'tiered') {
    const decision = resolveModelLadder({
      stage: options.authoringCase.stage,
      criticality: options.authoringCase.criticality,
      qualityOverride: options.qualityMode,
    })
    return {
      primaryModel: decision.primaryModel,
      steps: decision.ladderSteps.map((step: ModelRoutingStep) => ({
        model: step.model,
        reasoningEffort: options.fixedEffort
          ? clampReasoningEffortForModel(step.model, options.fixedEffort)
          : step.reasoningEffort,
      })),
    }
  }

  return {
    primaryModel: options.fixedModel,
    steps: [
      {
        model: options.fixedModel,
        ...(options.fixedEffort
          ? {
              reasoningEffort: clampReasoningEffortForModel(
                options.fixedModel,
                options.fixedEffort,
              ),
            }
          : {}),
      },
    ],
  }
}

export function buildSuiteSummary(params: {
  readonly label: string
  readonly framework: EvalFrameworkId
  readonly routingMode: 'fixed' | 'tiered'
  readonly qualityMode: AuthoringQualityMode
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly trials: readonly EvalCaseTrialReport[]
  readonly callsByModel: Readonly<Record<string, number>>
  readonly failureCodeCounts: Readonly<Record<string, number>>
  readonly langfuseVerification?: CloudIngestionVerification
}): EvalSuiteReport {
  const totalTrials = params.trials.length
  const firstShotPassed = params.trials.filter((t) => t.firstShotPassed).length
  const finalPassed = params.trials.filter((t) => t.finalPassed).length
  let escalations = 0
  let totalAttempts = 0
  let totalDurationMs = 0
  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  let totalReasoningTokens = 0

  const byCase: Record<
    string,
    {
      category: string
      trials: number
      firstShotPassed: number
      finalPassed: number
      escalatedCount: number
    }
  > = {}

  const traceIds = new Set<string>()

  for (const t of params.trials) {
    if (t.langfuseTraceId) traceIds.add(t.langfuseTraceId)
    if (t.escalated) escalations += 1

    const bucket = (byCase[t.caseId] ??= {
      category: t.category,
      trials: 0,
      firstShotPassed: 0,
      finalPassed: 0,
      escalatedCount: 0,
    })
    bucket.trials += 1
    if (t.firstShotPassed) bucket.firstShotPassed += 1
    if (t.finalPassed) bucket.finalPassed += 1
    if (t.escalated) bucket.escalatedCount += 1

    for (const a of t.attempts) {
      totalAttempts += 1
      totalDurationMs += a.durationMs
      totalPromptTokens += a.promptTokens ?? 0
      totalCompletionTokens += a.completionTokens ?? 0
      totalReasoningTokens += a.reasoningTokens ?? 0
    }
  }

  return {
    label: params.label,
    framework: params.framework,
    routingMode: params.routingMode,
    qualityMode: params.qualityMode,
    model: params.model,
    reasoningEffort:
      params.reasoningEffort ??
      (params.routingMode === 'tiered' ? 'tiered-default' : undefined),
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
    callsByModel: params.callsByModel,
    failureCodeCounts: params.failureCodeCounts,
    byCase,
    langfuseTraceIds: [...traceIds],
    ...(params.langfuseVerification
      ? { langfuseVerification: params.langfuseVerification }
      : {}),
    trials: params.trials,
  }
}

export type { GradeResult }
