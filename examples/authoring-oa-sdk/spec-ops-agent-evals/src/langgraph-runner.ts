/**
 * LangGraph (`StateGraph` + `Annotation.Root` + conditional gate retry/escalation loop)
 * runner for the 8 diverse `md-meta` authoring cases with Langfuse Cloud telemetry.
 */

import { rmSync } from 'node:fs'
import { AIMessage, BaseMessage, HumanMessage } from '@langchain/core/messages'
import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import {
  DEFAULT_BENCHMARK_MODEL,
  gradeIsolatedWorkspace,
  stageIsolatedWorkspace,
  writeAgentOutputsSafely,
  type AuthorAgentOutput,
  type GradeResult,
} from '../../spec-ops/authoring-bench.js'
import {
  formatGateRemediationFeedback,
  type ReasoningEffortLevel,
} from './model-routing.js'
import { filterCases, type FrameworkEvalOptions } from './langchain-runner.js'
import { createNoopLangfuseTelemetry } from './langfuse-telemetry.js'
import {
  buildCaseInitialMessages,
  buildSuiteSummary,
  createChatOpenAiAuthorModel,
  parseAuthorAiMessage,
  resolveRoutingPlan,
  type EvalAttemptReport,
  type EvalCaseTrialReport,
  type EvalSuiteReport,
} from './shared-llm.js'

const AuthoringGraphState = Annotation.Root({
  attempt: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0,
  }),
  maxAttempts: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 3,
  }),
  activeModel: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => DEFAULT_BENCHMARK_MODEL,
  }),
  activeEffort: Annotation<ReasoningEffortLevel | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  messages: Annotation<BaseMessage[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  lastOutput: Annotation<AuthorAgentOutput | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  lastDurationMs: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0,
  }),
  lastWrittenFiles: Annotation<readonly string[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  lastGrade: Annotation<GradeResult | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  attempts: Annotation<EvalAttemptReport[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
})

export async function runLangGraphEvalSuite(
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
      ? `langgraph-tiered-${qualityMode}`
      : `langgraph-${fixedModel}`)
  const cases = filterCases(options.caseIds)
  if (cases.length === 0) {
    throw new Error('No matching authoring cases selected for LangGraph eval')
  }
  if (!options.mockInvoker && !options.env?.openaiApiKey) {
    throw new Error('Live LangGraph eval requires OpenAI API key in env')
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
        const initialMessages = buildCaseInitialMessages(
          authoringCase,
          stagedSpecOpsDir,
          seeded?.initialDiagnostics,
        )

        const graph = new StateGraph(AuthoringGraphState)
          .addNode('route_tier', async (state) => {
            const nextAttempt = state.attempt + 1
            const step =
              routing.steps[
                Math.min(nextAttempt - 1, routing.steps.length - 1)
              ]!
            return {
              attempt: nextAttempt,
              activeModel: step.model,
              activeEffort: step.reasoningEffort,
            }
          })
          .addNode('author_doc', async (state, config) => {
            const attemptModel = state.activeModel
            const attemptEffort = state.activeEffort
            callsByModel[attemptModel] = (callsByModel[attemptModel] ?? 0) + 1

            console.error(
              `[eval:langgraph:${label}] [${attemptModel} effort=${attemptEffort ?? 'default'}] ${authoringCase.id} trial=${trialIndex}/${runs} attempt=${state.attempt}/${state.maxAttempts}...`,
            )

            const t0 = Date.now()
            let output: AuthorAgentOutput
            if (options.mockInvoker) {
              output = await options.mockInvoker({
                framework: 'langgraph',
                caseId: authoringCase.id,
                attempt: state.attempt,
                model: attemptModel,
                reasoningEffort: attemptEffort,
                messages: state.messages,
              })
            } else {
              const chatModel = createChatOpenAiAuthorModel({
                apiKey: options.env!.openaiApiKey,
                baseUrl: options.env!.openaiBaseUrl,
                model: attemptModel,
                reasoningEffort: attemptEffort,
              })
              const aiMsg = await chatModel.invoke(state.messages, config)
              output = await parseAuthorAiMessage(aiMsg)
            }
            const durationMs = Date.now() - t0
            return {
              lastOutput: output,
              lastDurationMs: durationMs,
            }
          })
          .addNode('evaluate_gates', async (state) => {
            const output = state.lastOutput!
            const writtenFiles = writeAgentOutputsSafely(
              stagedSpecOpsDir,
              output.files,
            )
            const grade = gradeIsolatedWorkspace(stagedSpecOpsDir, authoringCase)

            for (const code of grade.failureCodes) {
              failureCodeCounts[code] = (failureCodeCounts[code] ?? 0) + 1
            }

            console.error(
              `[eval:langgraph:${label}] [${state.activeModel}] ${authoringCase.id} attempt=${state.attempt} passed=${grade.passed} ms=${state.lastDurationMs} rtok=${output.usage?.reasoningTokens ?? 0}${grade.failureCodes.length ? ` codes=${grade.failureCodes.join(',')}` : ''}`,
            )

            const record: EvalAttemptReport = {
              attempt: state.attempt,
              modelUsed: state.activeModel,
              ...(state.activeEffort
                ? { reasoningEffort: state.activeEffort }
                : {}),
              durationMs: state.lastDurationMs,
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
            }

            return {
              lastWrittenFiles: writtenFiles,
              lastGrade: grade,
              attempts: [record],
            }
          })
          .addNode('prepare_remediation', async (state) => {
            const output = state.lastOutput!
            const grade = state.lastGrade!
            const nextMessages: BaseMessage[] = [
              ...state.messages,
              new AIMessage(
                JSON.stringify({
                  summary: output.summary,
                  files: output.files,
                }),
              ),
              new HumanMessage(
                formatGateRemediationFeedback(
                  grade.diagnostics,
                  grade.failureCodes,
                ),
              ),
            ]
            return { messages: nextMessages }
          })
          .addEdge(START, 'route_tier')
          .addEdge('route_tier', 'author_doc')
          .addEdge('author_doc', 'evaluate_gates')
          .addConditionalEdges('evaluate_gates', (state) => {
            if (state.lastGrade?.passed || state.attempt >= state.maxAttempts) {
              return END
            }
            return 'prepare_remediation'
          })
          .addEdge('prepare_remediation', 'route_tier')
          .compile()

        const traced = await telemetry.runTracedTrial(
          {
            batchId,
            framework: 'langgraph',
            routingMode,
            qualityMode,
            caseId: authoringCase.id,
            category: authoringCase.category,
            primaryModel: routing.primaryModel,
            label,
          },
          async ({ callbackHandler, getTraceId }) => {
            const finalState = await graph.invoke(
              {
                attempt: 0,
                maxAttempts: 1 + maxRetries,
                activeModel: routing.primaryModel,
                messages: initialMessages,
                attempts: [],
              },
              {
                runName: `LangGraph:${authoringCase.id}`,
                tags: ['langgraph', authoringCase.id, routing.primaryModel],
                metadata: {
                  framework: 'langgraph',
                  caseId: authoringCase.id,
                  category: authoringCase.category,
                  routingMode,
                  qualityMode,
                },
                recursionLimit: 25,
                ...(callbackHandler ? { callbacks: [callbackHandler] } : {}),
              },
            )

            const traceId = getTraceId()
            const attempts = finalState.attempts
            const firstShotPassed = attempts[0]?.passed === true
            const finalPassed =
              attempts[attempts.length - 1]?.passed === true
            const escalated = attempts.some(
              (a) => a.modelUsed !== routing.primaryModel,
            )
            const totalDurationMs = attempts.reduce(
              (acc, a) => acc + a.durationMs,
              0,
            )

            if (finalState.lastGrade) {
              await telemetry.recordTrialScores({
                traceId,
                framework: 'langgraph',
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
                lastGrade: finalState.lastGrade,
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
    framework: 'langgraph',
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
