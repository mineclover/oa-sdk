/**
 * Vercel AI SDK v7 (`ai@7` + `@ai-sdk/openai@4` `Output.object`) runner
 * for the 8 diverse `md-meta` authoring cases with Langfuse Cloud OTel tracing & scoring.
 */

import { rmSync } from 'node:fs'
import { createOpenAI } from '@ai-sdk/openai'
import { generateText, Output, type ModelMessage } from 'ai'
import {
  DEFAULT_BENCHMARK_MODEL,
  gradeIsolatedWorkspace,
  stageIsolatedWorkspace,
  writeAgentOutputsSafely,
  type AuthorAgentOutput,
  type AuthorAgentUsage,
  type GradeResult,
} from '../../spec-ops/authoring-bench.js'
import {
  AuthorOutputZodSchema,
  type AuthoringTurnMessage,
  buildCaseInitialModelMessages,
  buildSuiteSummary,
  filterCases,
  type FrameworkEvalOptions,
  parseRawJsonPreservingEmbeddedFences,
  resolveRoutingPlan,
  toAiSdkMessages,
  type EvalAttemptReport,
  type EvalCaseTrialReport,
  type EvalSuiteReport,
} from './authoring-eval-core.js'
import { createNoopLangfuseTelemetry } from './langfuse-telemetry.js'
import {
  clampReasoningEffortForModel,
  formatGateRemediationFeedback,
  type ReasoningEffortLevel,
} from './model-routing.js'

export { toAiSdkMessages } from './authoring-eval-core.js'

export function createVercelOpenAiModel(params: {
  readonly apiKey: string
  readonly baseUrl: string
  readonly model: string
}) {
  const provider = createOpenAI({
    apiKey: params.apiKey,
    baseURL: params.baseUrl,
  })
  return provider.responses(params.model)
}

/** @deprecated Use `createVercelOpenAiModel` (targets OpenAI Responses API `/v1/responses`). */
export function createVercelOpenAiChatModel(params: {
  readonly apiKey: string
  readonly baseUrl: string
  readonly model: string
}) {
  return createVercelOpenAiModel(params)
}

export function extractAiSdkUsage(usage?: {
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly totalTokens?: number | undefined
  readonly reasoningTokens?: number | undefined
  readonly outputTokenDetails?: {
    readonly reasoningTokens?: number | undefined
  }
}): AuthorAgentUsage | undefined {
  if (!usage) return undefined
  const reasoningTokens =
    usage.outputTokenDetails?.reasoningTokens ?? usage.reasoningTokens
  if (
    usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.totalTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined
  }
  return {
    ...(typeof usage.inputTokens === 'number'
      ? { promptTokens: usage.inputTokens }
      : {}),
    ...(typeof usage.outputTokens === 'number'
      ? { completionTokens: usage.outputTokens }
      : {}),
    ...(typeof reasoningTokens === 'number' ? { reasoningTokens } : {}),
    ...(typeof usage.totalTokens === 'number'
      ? { totalTokens: usage.totalTokens }
      : {}),
  }
}

export async function invokeVercelAiSdkAuthor(params: {
  readonly apiKey: string
  readonly baseUrl: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly system?: string
  readonly messages: readonly AuthoringTurnMessage[]
  readonly functionId?: string
}): Promise<AuthorAgentOutput> {
  const model = createVercelOpenAiModel({
    apiKey: params.apiKey,
    baseUrl: params.baseUrl,
    model: params.model,
  })
  const clampedEffort = params.reasoningEffort
    ? clampReasoningEffortForModel(params.model, params.reasoningEffort)
    : undefined
  const prepared = toAiSdkMessages(params.messages)
  const mergedSystem = [params.system, prepared.system].filter(Boolean).join('\n\n')

  const result = await generateText({
    model,
    ...(mergedSystem ? { system: mergedSystem } : {}),
    messages: prepared.messages,
    output: Output.object({ schema: AuthorOutputZodSchema }),
    providerOptions: {
      openai: {
        strictJsonSchema: false,
        ...(clampedEffort ? { reasoningEffort: clampedEffort } : {}),
      },
    },
    maxRetries: 1,
    abortSignal: AbortSignal.timeout(120_000),
    experimental_telemetry: {
      isEnabled: true,
      functionId: params.functionId ?? `ai-sdk:${params.model}`,
    },
  })

  const usage = extractAiSdkUsage(result.usage)
  let outputPayload: AuthorAgentOutput
  if (result.output && Array.isArray(result.output.files)) {
    outputPayload = {
      files: result.output.files.map((f) => ({
        path: f.path,
        content: f.content,
      })),
      ...(typeof result.output.summary === 'string'
        ? { summary: result.output.summary }
        : {}),
    }
  } else {
    const parsedRaw = parseRawJsonPreservingEmbeddedFences(result.text.trim())
    const validated = AuthorOutputZodSchema.parse(parsedRaw)
    outputPayload = {
      files: validated.files.map((f) => ({ path: f.path, content: f.content })),
      ...(typeof validated.summary === 'string'
        ? { summary: validated.summary }
        : {}),
    }
  }

  return {
    ...outputPayload,
    ...(usage ? { usage } : {}),
  }
}

export async function runAiSdkEvalSuite(
  options: FrameworkEvalOptions,
): Promise<EvalSuiteReport> {
  const runs = options.runs ?? 1
  const maxRetries = options.maxRetries ?? 2
  const routingMode = options.routingMode ?? 'tiered'
  const qualityMode = options.qualityMode ?? 'balanced'
  const fixedModel = options.model ?? DEFAULT_BENCHMARK_MODEL
  const label =
    options.label ??
    (routingMode === 'tiered'
      ? `aisdk-tiered-${qualityMode}`
      : `aisdk-${fixedModel}`)
  const cases = filterCases(options.caseIds)
  if (cases.length === 0) {
    throw new Error('No matching authoring cases selected for AI SDK eval')
  }
  if (!options.mockInvoker && !options.env?.openaiApiKey) {
    throw new Error('Live AI SDK eval requires OpenAI API key in env')
  }

  const telemetry = options.telemetry ?? createNoopLangfuseTelemetry()
  const batchId = `${label}-${Date.now()}`
  const batchStartedIso = new Date(Date.now() - 1000).toISOString()

  const callsByModel: Record<string, number> = {}
  const failureCodeCounts: Record<string, number> = {}
  const trials: EvalCaseTrialReport[] = []

  for (const authoringCase of cases) {
    const routing = resolveRoutingPlan({
      authoringCase,
      routingMode,
      qualityMode,
      fixedModel,
      fixedEffort: options.reasoningEffort,
    })

    for (let trialIndex = 1; trialIndex <= runs; trialIndex += 1) {
      const { tempRoot, stagedSpecOpsDir } = stageIsolatedWorkspace()
      try {
        const seeded = authoringCase.seedWorkspace?.(stagedSpecOpsDir)
        const messages: ModelMessage[] = buildCaseInitialModelMessages(
          authoringCase,
          stagedSpecOpsDir,
          seeded?.initialDiagnostics,
        )

        const traced = await telemetry.runTracedTrial(
          {
            batchId,
            framework: 'ai-sdk',
            routingMode,
            qualityMode,
            caseId: authoringCase.id,
            category: authoringCase.category,
            primaryModel: routing.primaryModel,
            label,
          },
          async ({ getTraceId }) => {
            const attempts: EvalAttemptReport[] = []
            let lastGrade: GradeResult | undefined

            for (let attempt = 1; attempt <= 1 + maxRetries; attempt += 1) {
              const step =
                routing.steps[Math.min(attempt - 1, routing.steps.length - 1)]!
              const attemptModel = step.model
              const attemptEffort = step.reasoningEffort
              callsByModel[attemptModel] = (callsByModel[attemptModel] ?? 0) + 1

              console.error(
                `[eval:ai-sdk:${label}] [${attemptModel} effort=${attemptEffort ?? 'default'}] ${authoringCase.id} trial=${trialIndex}/${runs} attempt=${attempt}/${1 + maxRetries}...`,
              )

              const t0 = Date.now()
              const output = await telemetry.traceGeneration(
                {
                  name: `ai-sdk:${authoringCase.id}:attempt-${attempt}`,
                  framework: 'ai-sdk',
                  model: attemptModel,
                  reasoningEffort: attemptEffort,
                  caseId: authoringCase.id,
                  attempt,
                  stage: authoringCase.stage,
                  inputSummary: authoringCase.prompt.slice(0, 300),
                },
                async () => {
                  const res = options.mockInvoker
                    ? await options.mockInvoker({
                        framework: 'ai-sdk',
                        caseId: authoringCase.id,
                        attempt,
                        model: attemptModel,
                        reasoningEffort: attemptEffort,
                        messages,
                      })
                    : await invokeVercelAiSdkAuthor({
                        apiKey: options.env!.openaiApiKey,
                        baseUrl: options.env!.openaiBaseUrl,
                        model: attemptModel,
                        reasoningEffort: attemptEffort,
                        messages,
                        functionId: `ai-sdk:${authoringCase.id}:${attemptModel}`,
                      })
                  return {
                    output: res,
                    usage: res.usage,
                    summary: res.summary ?? `files:${res.files.map((f) => f.path).join(',')}`,
                  }
                },
              )
              const durationMs = Date.now() - t0

              const writtenFiles = writeAgentOutputsSafely(
                stagedSpecOpsDir,
                output.files,
              )
              const grade = gradeIsolatedWorkspace(stagedSpecOpsDir, authoringCase)
              lastGrade = grade

              for (const code of grade.failureCodes) {
                failureCodeCounts[code] = (failureCodeCounts[code] ?? 0) + 1
              }

              console.error(
                `[eval:ai-sdk:${label}] [${attemptModel}] ${authoringCase.id} attempt=${attempt} passed=${grade.passed} ms=${durationMs} rtok=${output.usage?.reasoningTokens ?? 0}${grade.failureCodes.length ? ` codes=${grade.failureCodes.join(',')}` : ''}`,
              )

              attempts.push({
                attempt,
                providerUsed: 'openai',
                modelUsed: attemptModel,
                ...(attemptEffort ? { reasoningEffort: attemptEffort } : {}),
                durationMs,
                ...(typeof output.usage?.promptTokens === 'number'
                  ? { promptTokens: output.usage.promptTokens }
                  : {}),
                ...(typeof output.usage?.completionTokens === 'number'
                  ? { completionTokens: output.usage.completionTokens }
                  : {}),
                ...(typeof output.usage?.reasoningTokens === 'number'
                  ? { reasoningTokens: output.usage.reasoningTokens }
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
                  summary: output.summary,
                  files: output.files,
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

            const traceId = getTraceId()
            const firstShotPassed = attempts[0]?.passed === true
            const finalPassed = attempts[attempts.length - 1]?.passed === true
            const escalated = attempts.some(
              (a) => a.modelUsed !== routing.primaryModel,
            )
            const totalDurationMs = attempts.reduce(
              (acc, a) => acc + a.durationMs,
              0,
            )

            if (lastGrade) {
              await telemetry.recordTrialScores({
                traceId,
                framework: 'ai-sdk',
                caseId: authoringCase.id,
                primaryModel: routing.primaryModel,
                finalModel:
                  attempts[attempts.length - 1]?.modelUsed ??
                  routing.primaryModel,
                firstShotPassed,
                finalPassed,
                escalated,
                attempts: attempts.length,
                totalDurationMs,
                lastGrade,
              })
            }

            return {
              attempts,
              firstShotPassed,
              finalPassed,
              escalated,
              traceId,
            }
          },
        )

        trials.push({
          caseId: authoringCase.id,
          category: authoringCase.category,
          trialIndex,
          primaryModel: routing.primaryModel,
          escalated: traced.result.escalated,
          firstShotPassed: traced.result.firstShotPassed,
          finalPassed: traced.result.finalPassed,
          ...(traced.traceId ?? traced.result.traceId
            ? { langfuseTraceId: traced.traceId ?? traced.result.traceId }
            : {}),
          attempts: traced.result.attempts,
        })
      } finally {
        rmSync(tempRoot, { recursive: true, force: true })
      }
    }
  }

  let langfuseVerification
  const autoShutdown = options.autoShutdownTelemetry !== false
  if (telemetry.enabled && options.verifyLangfuse !== false && autoShutdown) {
    await telemetry.flushAndShutdown()
    const expectedIds = trials
      .map((t) => t.langfuseTraceId)
      .filter((x): x is string => Boolean(x))
    langfuseVerification = await telemetry.verifyCloudIngestion({
      fromStartTime: batchStartedIso,
      expectedTraceIds: expectedIds,
    })
  } else if (telemetry.enabled && autoShutdown) {
    await telemetry.flushAndShutdown()
  }

  return buildSuiteSummary({
    label,
    framework: 'ai-sdk',
    routingMode,
    qualityMode,
    model:
      options.model ??
      (routingMode === 'tiered' ? `tiered:${qualityMode}` : fixedModel),
    reasoningEffort: options.reasoningEffort,
    trials,
    callsByModel,
    failureCodeCounts,
    langfuseVerification,
  })
}
