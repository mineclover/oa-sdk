/**
 * Mastra (`@mastra/core/agent` + `@mastra/core/workflows` `.dountil` + `suspend/resume` HITL)
 * backed by Vercel AI SDK v7 (`@ai-sdk/openai`) for the 8 diverse `md-meta` authoring cases.
 */

import { rmSync } from 'node:fs'
import { Mastra } from '@mastra/core'
import { Agent } from '@mastra/core/agent'
import { InMemoryStore } from '@mastra/core/storage'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { z } from 'zod'
import {
  DEFAULT_BENCHMARK_MODEL,
  gradeIsolatedWorkspace,
  stageIsolatedWorkspace,
  writeAgentOutputsSafely,
  type AuthorAgentOutput,
  type GradeResult,
} from '../../spec-ops/authoring-bench.js'
import {
  createVercelOpenAiModel,
  extractAiSdkUsage,
  toAiSdkMessages,
} from './aisdk-runner.js'
import type { DiverseAuthoringCase } from './authoring-cases.js'
import {
  AuthorOutputZodSchema,
  type AuthoringTurnMessage,
  buildCaseInitialModelMessages,
  buildSuiteSummary,
  filterCases,
  type FrameworkEvalOptions,
  parseRawJsonPreservingEmbeddedFences,
  resolveRoutingPlan,
  type EvalAttemptReport,
  type EvalCaseTrialReport,
  type EvalSuiteReport,
  type MockModelInvoker,
} from './authoring-eval-core.js'
import { createNoopLangfuseTelemetry } from './langfuse-telemetry.js'
import {
  clampReasoningEffortForModel,
  formatGateRemediationFeedback,
  type ReasoningEffortLevel,
} from './model-routing.js'

const LoopStateSchema = z.object({
  attempt: z.number(),
  maxAttempts: z.number(),
  passed: z.boolean(),
  firstShotPassed: z.boolean(),
  escalated: z.boolean(),
  lastWrittenFiles: z.array(z.string()),
  lastFailureCodes: z.array(z.string()),
  lastDiagnostics: z.array(z.string()),
})

type LoopState = z.infer<typeof LoopStateSchema>

export async function invokeMastraAuthorAgent(params: {
  readonly apiKey: string
  readonly baseUrl: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly messages: readonly AuthoringTurnMessage[]
}): Promise<AuthorAgentOutput> {
  const prepared = toAiSdkMessages(params.messages)
  const clampedEffort = params.reasoningEffort
    ? clampReasoningEffortForModel(params.model, params.reasoningEffort)
    : undefined

  const chatModel = createVercelOpenAiModel({
    apiKey: params.apiKey,
    baseUrl: params.baseUrl,
    model: params.model,
  })

  const agent = new Agent({
    id: 'spec-ops-mastra-author',
    name: 'Spec Ops Mastra Author',
    instructions:
      prepared.system ??
      'You are an isolated technical specification author. Return valid JSON { summary, files }.',
    model: chatModel as unknown as ConstructorParameters<typeof Agent>[0]['model'],
  })

  const res = await agent.generate(
    prepared.messages as Parameters<Agent['generate']>[0],
    {
      structuredOutput: {
        schema: AuthorOutputZodSchema,
      },
      providerOptions: {
        openai: {
          strictJsonSchema: false,
          ...(clampedEffort ? { reasoningEffort: clampedEffort } : {}),
        },
      },
      maxSteps: 1,
      abortSignal: AbortSignal.timeout(120_000),
    },
  )

  const usage = extractAiSdkUsage(res.usage)
  let outputPayload: AuthorAgentOutput
  if (res.object && Array.isArray(res.object.files)) {
    outputPayload = {
      files: res.object.files.map((f) => ({ path: f.path, content: f.content })),
      ...(typeof res.object.summary === 'string'
        ? { summary: res.object.summary }
        : {}),
    }
  } else {
    const parsedRaw = parseRawJsonPreservingEmbeddedFences(res.text.trim())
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

/**
 * Builds a Mastra `.dountil()` authoring + 4-gate remediation workflow for a single isolated workspace trial.
 */
export function createSpecAuthoringWorkflow(context: {
  readonly authoringCase: DiverseAuthoringCase
  readonly primaryModel: string
  readonly steps: readonly {
    readonly model: string
    readonly reasoningEffort?: ReasoningEffortLevel
  }[]
  readonly messages: AuthoringTurnMessage[]
  readonly stagedSpecOpsDir: string
  readonly label: string
  readonly trialIndex: number
  readonly runs: number
  readonly invoker: (args: {
    attempt: number
    model: string
    reasoningEffort?: ReasoningEffortLevel
    messages: AuthoringTurnMessage[]
  }) => Promise<AuthorAgentOutput>
  readonly onAttemptRecorded: (
    attempt: EvalAttemptReport,
    grade: GradeResult,
  ) => void
}) {
  const authoringCaseId = context.authoringCase.id
  const authorAndGradeStep = createStep({
    id: 'author_and_grade',
    inputSchema: LoopStateSchema,
    outputSchema: LoopStateSchema,
    execute: async ({ inputData }): Promise<LoopState> => {
      const nextAttempt = inputData.attempt + 1
      const stepSpec =
        context.steps[Math.min(nextAttempt - 1, context.steps.length - 1)]!
      const attemptModel = stepSpec.model
      const attemptEffort = stepSpec.reasoningEffort

      console.error(
        `[eval:mastra:${context.label}] [${attemptModel} effort=${attemptEffort ?? 'default'}] ${authoringCaseId} trial=${context.trialIndex}/${context.runs} attempt=${nextAttempt}/${inputData.maxAttempts}...`,
      )

      const t0 = Date.now()
      const output = await context.invoker({
        attempt: nextAttempt,
        model: attemptModel,
        reasoningEffort: attemptEffort,
        messages: context.messages,
      })
      const durationMs = Date.now() - t0

      const writtenFiles = writeAgentOutputsSafely(
        context.stagedSpecOpsDir,
        output.files,
      )
      const grade = gradeIsolatedWorkspace(
        context.stagedSpecOpsDir,
        context.authoringCase,
      )

      console.error(
        `[eval:mastra:${context.label}] [${attemptModel}] ${authoringCaseId} attempt=${nextAttempt} passed=${grade.passed} ms=${durationMs} rtok=${output.usage?.reasoningTokens ?? 0}${grade.failureCodes.length ? ` codes=${grade.failureCodes.join(',')}` : ''}`,
      )

      const record: EvalAttemptReport = {
        attempt: nextAttempt,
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
      }
      context.onAttemptRecorded(record, grade)

      if (!grade.passed && nextAttempt < inputData.maxAttempts) {
        context.messages.push({
          role: 'assistant',
          content: JSON.stringify({
            summary: output.summary,
            files: output.files,
          }),
        })
        context.messages.push({
          role: 'user',
          content: formatGateRemediationFeedback(
            grade.diagnostics,
            grade.failureCodes,
          ),
        })
      }

      return {
        attempt: nextAttempt,
        maxAttempts: inputData.maxAttempts,
        passed: grade.passed,
        firstShotPassed:
          nextAttempt === 1 ? grade.passed : inputData.firstShotPassed,
        escalated:
          inputData.escalated || attemptModel !== context.primaryModel,
        lastWrittenFiles: writtenFiles,
        lastFailureCodes: [...grade.failureCodes],
        lastDiagnostics: [...grade.diagnostics],
      }
    },
  })

  return createWorkflow({
    id: `mastra-spec-authoring-${authoringCaseId}`,
    inputSchema: LoopStateSchema,
    outputSchema: LoopStateSchema,
  })
    .dountil(
      authorAndGradeStep,
      async ({ inputData }) =>
        inputData.passed || inputData.attempt >= inputData.maxAttempts,
    )
    .commit()
}

/**
 * Demonstrates Mastra's native Human-in-the-Loop (`suspend` / `resume`) editorial gate
 * on top of deterministic 4-gate validation: drafts & grades in Step 1, then suspends Step 2
 * for explicit editorial approval before finalizing.
 */
export function createHitlSpecAuthoringWorkflow(params: {
  readonly invoker: MockModelInvoker
  readonly caseId: string
  readonly model?: string
}) {
  const DraftResultSchema = z.object({
    caseId: z.string(),
    tempRoot: z.string(),
    stagedSpecOpsDir: z.string(),
    passedAllGates: z.boolean(),
    writtenFiles: z.array(z.string()),
    failureCodes: z.array(z.string()),
  })

  const FinalResultSchema = z.object({
    approved: z.boolean(),
    passedAllGates: z.boolean(),
    writtenFiles: z.array(z.string()),
    reviewerNote: z.string().optional(),
  })

  const draftAndGradeStep = createStep({
    id: 'draft_and_grade',
    inputSchema: z.object({
      promptHint: z.string().optional(),
    }),
    outputSchema: DraftResultSchema,
    execute: async () => {
      const targetCase = filterCases([params.caseId])[0]
      if (!targetCase) {
        throw new Error(`Unknown caseId for HITL workflow: ${params.caseId}`)
      }
      const { tempRoot, stagedSpecOpsDir } = stageIsolatedWorkspace()
      const seeded = targetCase.seedWorkspace?.(stagedSpecOpsDir)
      const messages = buildCaseInitialModelMessages(
        targetCase,
        stagedSpecOpsDir,
        seeded?.initialDiagnostics,
      )
      const output = await params.invoker({
        framework: 'mastra',
        caseId: targetCase.id,
        attempt: 1,
        model: params.model ?? 'gpt-6-luna',
        messages,
      })
      const writtenFiles = writeAgentOutputsSafely(
        stagedSpecOpsDir,
        output.files,
      )
      const grade = gradeIsolatedWorkspace(stagedSpecOpsDir, targetCase)
      return {
        caseId: targetCase.id,
        tempRoot,
        stagedSpecOpsDir,
        passedAllGates: grade.passed,
        writtenFiles,
        failureCodes: [...grade.failureCodes],
      }
    },
  })

  const editorialApprovalStep = createStep({
    id: 'editorial_approval',
    inputSchema: DraftResultSchema,
    outputSchema: FinalResultSchema,
    suspendSchema: z.object({
      caseId: z.string(),
      passedAllGates: z.boolean(),
      writtenFiles: z.array(z.string()),
      promptForReviewer: z.string(),
    }),
    resumeSchema: z.object({
      approved: z.boolean(),
      reviewerNote: z.string().optional(),
    }),
    execute: async ({ inputData, resumeData, suspend }) => {
      if (!resumeData) {
        return await suspend({
          caseId: inputData.caseId,
          passedAllGates: inputData.passedAllGates,
          writtenFiles: inputData.writtenFiles,
          promptForReviewer:
            'Approve 4-gate verified spec changes before committing.',
        })
      }

      try {
        return {
          approved: resumeData.approved && inputData.passedAllGates,
          passedAllGates: inputData.passedAllGates,
          writtenFiles: inputData.writtenFiles,
          ...(resumeData.reviewerNote
            ? { reviewerNote: resumeData.reviewerNote }
            : {}),
        }
      } finally {
        rmSync(inputData.tempRoot, { recursive: true, force: true })
      }
    },
  })

  const workflow = createWorkflow({
    id: `mastra-hitl-${params.caseId}`,
    inputSchema: z.object({ promptHint: z.string().optional() }),
    outputSchema: FinalResultSchema,
  })
    .then(draftAndGradeStep)
    .then(editorialApprovalStep)
    .commit()

  const mastra = new Mastra({
    storage: new InMemoryStore(),
    workflows: { hitlWorkflow: workflow },
  })

  return {
    workflow: mastra.getWorkflow('hitlWorkflow'),
    mastra,
    editorialApprovalStep,
  }
}

export async function runMastraEvalSuite(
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
      ? `mastra-tiered-${qualityMode}`
      : `mastra-${fixedModel}`)
  const cases = filterCases(options.caseIds)
  if (cases.length === 0) {
    throw new Error('No matching authoring cases selected for Mastra eval')
  }
  if (!options.mockInvoker && !options.env?.openaiApiKey) {
    throw new Error('Live Mastra eval requires OpenAI API key in env')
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
        const messages: AuthoringTurnMessage[] = buildCaseInitialModelMessages(
          authoringCase,
          stagedSpecOpsDir,
          seeded?.initialDiagnostics,
        )

        const traced = await telemetry.runTracedTrial(
          {
            batchId,
            framework: 'mastra',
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

            const wf = createSpecAuthoringWorkflow({
              authoringCase,
              primaryModel: routing.primaryModel,
              steps: routing.steps,
              messages,
              stagedSpecOpsDir,
              label,
              trialIndex,
              runs,
              invoker: async ({ attempt, model, reasoningEffort, messages: msgs }) => {
                callsByModel[model] = (callsByModel[model] ?? 0) + 1
                return telemetry.traceGeneration(
                  {
                    name: `mastra:${authoringCase.id}:attempt-${attempt}`,
                    framework: 'mastra',
                    model,
                    reasoningEffort,
                    caseId: authoringCase.id,
                    attempt,
                    stage: authoringCase.stage,
                    inputSummary: authoringCase.prompt.slice(0, 300),
                  },
                  async () => {
                    const res = options.mockInvoker
                      ? await options.mockInvoker({
                          framework: 'mastra',
                          caseId: authoringCase.id,
                          attempt,
                          model,
                          reasoningEffort,
                          messages: msgs,
                        })
                      : await invokeMastraAuthorAgent({
                          apiKey: options.env!.openaiApiKey,
                          baseUrl: options.env!.openaiBaseUrl,
                          model,
                          reasoningEffort,
                          messages: msgs,
                        })
                    return {
                      output: res,
                      usage: res.usage,
                      summary:
                        res.summary ??
                        `files:${res.files.map((f) => f.path).join(',')}`,
                    }
                  },
                )
              },
              onAttemptRecorded: (record, grade) => {
                attempts.push(record)
                lastGrade = grade
                for (const code of grade.failureCodes) {
                  failureCodeCounts[code] = (failureCodeCounts[code] ?? 0) + 1
                }
              },
            })

            const run = await wf.createRun()
            await run.start({
              inputData: {
                attempt: 0,
                maxAttempts: 1 + maxRetries,
                passed: false,
                firstShotPassed: false,
                escalated: false,
                lastWrittenFiles: [],
                lastFailureCodes: [],
                lastDiagnostics: [],
              },
            })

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
                framework: 'mastra',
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
    framework: 'mastra',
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
