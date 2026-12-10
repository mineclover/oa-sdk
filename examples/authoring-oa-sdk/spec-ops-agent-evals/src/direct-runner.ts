/**
 * Direct OpenAI Chat Completions runner (`createOpenAiChatAuthorAgent`, zero agent-framework overhead)
 * evaluating all 8 diverse `md-meta` authoring cases apples-to-apples alongside LangChain/LangGraph/Mastra.
 */

import { rmSync } from 'node:fs'
import { AIMessage, BaseMessage, HumanMessage } from '@langchain/core/messages'
import {
  DEFAULT_BENCHMARK_MODEL,
  createOpenAiChatAuthorAgent,
  gradeIsolatedWorkspace,
  stageIsolatedWorkspace,
  writeAgentOutputsSafely,
  type AuthorAgentOutput,
  type ChatMessage,
  type GradeResult,
} from '../../spec-ops/authoring-bench.js'
import { formatGateRemediationFeedback } from './model-routing.js'
import { filterCases, type FrameworkEvalOptions } from './langchain-runner.js'
import { createNoopLangfuseTelemetry } from './langfuse-telemetry.js'
import {
  buildCaseInitialMessages,
  buildSuiteSummary,
  resolveRoutingPlan,
  type EvalAttemptReport,
  type EvalCaseTrialReport,
  type EvalSuiteReport,
} from './shared-llm.js'

function toDirectChatMessages(messages: readonly BaseMessage[]): ChatMessage[] {
  return messages.map((msg) => {
    const kind = msg.getType()
    const content =
      typeof msg.content === 'string'
        ? msg.content
        : JSON.stringify(msg.content)
    const role: ChatMessage['role'] =
      kind === 'system' ? 'system' : kind === 'ai' ? 'assistant' : 'user'
    return { role, content }
  })
}

export async function runDirectEvalSuite(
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
      ? `direct-tiered-${qualityMode}`
      : `direct-${fixedModel}`)
  const cases = filterCases(options.caseIds)
  if (cases.length === 0) {
    throw new Error('No matching authoring cases selected for direct eval')
  }
  if (!options.mockInvoker && !options.env?.openaiApiKey) {
    throw new Error('Live direct eval requires OpenAI API key in env')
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
        const messages: BaseMessage[] = buildCaseInitialMessages(
          authoringCase,
          stagedSpecOpsDir,
          seeded?.initialDiagnostics,
        )

        const traced = await telemetry.runTracedTrial(
          {
            batchId,
            framework: 'direct',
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
                `[eval:direct:${label}] [${attemptModel} effort=${attemptEffort ?? 'default'}] ${authoringCase.id} trial=${trialIndex}/${runs} attempt=${attempt}/${1 + maxRetries}...`,
              )

              const t0 = Date.now()
              let output: AuthorAgentOutput
              if (options.mockInvoker) {
                output = await options.mockInvoker({
                  framework: 'direct',
                  caseId: authoringCase.id,
                  attempt,
                  model: attemptModel,
                  reasoningEffort: attemptEffort,
                  messages,
                })
              } else {
                const client = createOpenAiChatAuthorAgent({
                  apiKey: options.env!.openaiApiKey,
                  baseUrl: options.env!.openaiBaseUrl,
                  model: attemptModel,
                  ...(attemptEffort ? { reasoningEffort: attemptEffort } : {}),
                })
                output = await client(toDirectChatMessages(messages))
              }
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
                `[eval:direct:${label}] [${attemptModel}] ${authoringCase.id} attempt=${attempt} passed=${grade.passed} ms=${durationMs} rtok=${output.usage?.reasoningTokens ?? 0}${grade.failureCodes.length ? ` codes=${grade.failureCodes.join(',')}` : ''}`,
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

              messages.push(
                new AIMessage(
                  JSON.stringify({
                    summary: output.summary,
                    files: output.files,
                  }),
                ),
              )
              messages.push(
                new HumanMessage(
                  formatGateRemediationFeedback(
                    grade.diagnostics,
                    grade.failureCodes,
                  ),
                ),
              )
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
                framework: 'direct',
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
    framework: 'direct',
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
