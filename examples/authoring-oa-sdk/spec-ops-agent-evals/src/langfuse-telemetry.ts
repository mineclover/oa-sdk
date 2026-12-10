/**
 * Langfuse Cloud OTel + LangChain CallbackHandler + v2/v3 verification wrapper.
 * Uses `@langfuse/otel`, `@langfuse/tracing`, `@langfuse/langchain`, and `@langfuse/client`.
 */

import { LangfuseClient } from '@langfuse/client'
import { CallbackHandler } from '@langfuse/langchain'
import { LangfuseSpanProcessor } from '@langfuse/otel'
import {
  getActiveTraceId,
  propagateAttributes,
  startActiveObservation,
} from '@langfuse/tracing'
import { NodeSDK } from '@opentelemetry/sdk-node'
import type { AuthorAgentUsage, GradeResult } from '../../spec-ops/authoring-bench.js'
import type { EvalEnvironmentConfig } from './env-loader.js'

export interface TracedTrialMeta {
  readonly batchId: string
  readonly framework:
    | 'direct'
    | 'langchain'
    | 'langgraph'
    | 'ai-sdk'
    | 'mastra'
    | 'omp'
  readonly routingMode: 'fixed' | 'tiered'
  readonly qualityMode: string
  readonly caseId: string
  readonly category: string
  readonly primaryModel: string
  readonly label: string
}

export interface TracedTrialContext {
  readonly callbackHandler?: CallbackHandler
  readonly getTraceId: () => string | undefined
}

export interface RecordTrialScoresInput {
  readonly traceId?: string
  readonly framework:
    | 'direct'
    | 'langchain'
    | 'langgraph'
    | 'ai-sdk'
    | 'mastra'
    | 'omp'
  readonly caseId: string
  readonly primaryModel: string
  readonly finalModel: string
  readonly firstShotPassed: boolean
  readonly finalPassed: boolean
  readonly escalated: boolean
  readonly attempts: number
  readonly totalDurationMs: number
  readonly lastGrade: GradeResult
}

export interface CloudIngestionVerification {
  readonly verified: boolean
  readonly baseUrl?: string
  readonly envSource?: string
  readonly projectName?: string
  readonly observationCount: number
  readonly generationCount: number
  readonly scoreCount: number
  readonly sampleTraceIds: readonly string[]
  readonly scoreNames: readonly string[]
  readonly note?: string
}

export interface GenerationObservationMeta {
  readonly name: string
  readonly framework:
    | 'direct'
    | 'langchain'
    | 'langgraph'
    | 'ai-sdk'
    | 'mastra'
    | 'omp'
  readonly model: string
  readonly reasoningEffort?: string
  readonly caseId: string
  readonly attempt: number
  readonly stage: string
  readonly inputSummary?: string
}

export interface LangfuseTelemetrySession {
  readonly enabled: boolean
  readonly baseUrl?: string
  readonly envSource?: string
  readonly runTracedTrial: <T>(
    meta: TracedTrialMeta,
    fn: (ctx: TracedTrialContext) => Promise<T>,
  ) => Promise<{ result: T; traceId?: string }>
  readonly traceGeneration: <T>(
    meta: GenerationObservationMeta,
    fn: () => Promise<{
      readonly output: T
      readonly usage?: AuthorAgentUsage
      readonly summary?: string
    }>,
  ) => Promise<T>
  readonly recordTrialScores: (input: RecordTrialScoresInput) => Promise<void>
  readonly verifyCloudIngestion: (options: {
    readonly fromStartTime: string
    readonly expectedTraceIds?: readonly string[]
    readonly timeoutMs?: number
  }) => Promise<CloudIngestionVerification>
  readonly flushAndShutdown: () => Promise<void>
}

export function createNoopLangfuseTelemetry(): LangfuseTelemetrySession {
  return {
    enabled: false,
    async runTracedTrial(_meta, fn) {
      const result = await fn({ getTraceId: () => undefined })
      return { result }
    },
    async traceGeneration(_meta, fn) {
      const res = await fn()
      return res.output
    },
    async recordTrialScores() {
      // no-op when telemetry is disabled
    },
    async verifyCloudIngestion() {
      return {
        verified: false,
        observationCount: 0,
        generationCount: 0,
        scoreCount: 0,
        sampleTraceIds: [],
        scoreNames: [],
        note: 'Langfuse telemetry disabled',
      }
    },
    async flushAndShutdown() {
      // no-op
    },
  }
}

export function initLangfuseTelemetry(
  env: EvalEnvironmentConfig,
): LangfuseTelemetrySession {
  if (!env.langfuse.enabled) {
    return createNoopLangfuseTelemetry()
  }

  const { publicKey, secretKey, baseUrl, source } = env.langfuse

  const spanProcessor = new LangfuseSpanProcessor({
    publicKey,
    secretKey,
    baseUrl,
    exportMode: 'immediate',
    environment: 'spec-ops-eval',
    timeout: 15,
  })

  const sdk = new NodeSDK({
    spanProcessors: [spanProcessor],
  })
  sdk.start()

  const client = new LangfuseClient({
    publicKey,
    secretKey,
    baseUrl,
    timeout: 15,
  })

  return {
    enabled: true,
    baseUrl,
    envSource: source,

    async runTracedTrial(meta, fn) {
      const tags = [
        'md-meta',
        'spec-ops-eval',
        meta.framework,
        meta.routingMode,
        meta.qualityMode,
        meta.caseId,
        meta.category,
        meta.label,
      ].slice(0, 12)

      const traceName = `spec-ops:${meta.framework}:${meta.caseId}`
      let capturedTraceId: string | undefined

      const result = await startActiveObservation(
        traceName,
        async (rootSpan) => {
          rootSpan.update({
            metadata: {
              framework: meta.framework,
              caseId: meta.caseId,
              category: meta.category,
              routingMode: meta.routingMode,
              qualityMode: meta.qualityMode,
              primaryModel: meta.primaryModel,
              batchId: meta.batchId,
            },
          })

          return propagateAttributes(
            {
              traceName,
              sessionId: meta.batchId.slice(0, 180),
              environment: 'spec-ops-eval',
              tags,
              metadata: {
                framework: meta.framework,
                caseId: meta.caseId,
                category: meta.category,
                primaryModel: meta.primaryModel,
                label: meta.label,
              },
            },
            async () => {
              const handler = new CallbackHandler({
                sessionId: meta.batchId.slice(0, 180),
                tags,
                traceMetadata: {
                  framework: meta.framework,
                  caseId: meta.caseId,
                  routingMode: meta.routingMode,
                  qualityMode: meta.qualityMode,
                  label: meta.label,
                },
              })

              const innerResult = await fn({
                callbackHandler: handler,
                getTraceId: () =>
                  handler.last_trace_id ?? getActiveTraceId() ?? capturedTraceId,
              })

              capturedTraceId =
                handler.last_trace_id ?? getActiveTraceId() ?? capturedTraceId
              return innerResult
            },
          )
        },
        { asType: 'chain' },
      )

      return { result, traceId: capturedTraceId }
    },

    async traceGeneration(meta, fn) {
      return startActiveObservation(
        meta.name,
        async (gen) => {
          gen.update({
            model: meta.model,
            modelParameters: {
              framework: meta.framework,
              ...(meta.reasoningEffort
                ? { reasoningEffort: meta.reasoningEffort }
                : {}),
            },
            ...(meta.inputSummary ? { input: meta.inputSummary } : {}),
            metadata: {
              framework: meta.framework,
              caseId: meta.caseId,
              attempt: meta.attempt,
              stage: meta.stage,
            },
          })
          const executed = await fn()
          const usageDetails: Record<string, number> = {}
          if (typeof executed.usage?.promptTokens === 'number') {
            usageDetails.input = executed.usage.promptTokens
          }
          if (typeof executed.usage?.completionTokens === 'number') {
            usageDetails.output = executed.usage.completionTokens
          }
          if (typeof executed.usage?.reasoningTokens === 'number') {
            usageDetails.reasoning = executed.usage.reasoningTokens
          }
          gen.update({
            ...(executed.summary ? { output: executed.summary } : {}),
            ...(Object.keys(usageDetails).length > 0 ? { usageDetails } : {}),
          })
          return executed.output
        },
        { asType: 'generation' },
      )
    },

    async recordTrialScores(input) {
      if (!input.traceId) return
      const comment = `fw=${input.framework} case=${input.caseId} primary=${input.primaryModel} final=${input.finalModel} attempts=${input.attempts}${input.lastGrade.failureCodes.length ? ` codes=${input.lastGrade.failureCodes.join(',')}` : ''}`

      const scores: Array<{
        name: string
        value: number
        dataType: 'BOOLEAN' | 'NUMERIC'
      }> = [
        {
          name: 'first_shot_passed',
          value: input.firstShotPassed ? 1 : 0,
          dataType: 'BOOLEAN',
        },
        {
          name: 'final_passed',
          value: input.finalPassed ? 1 : 0,
          dataType: 'BOOLEAN',
        },
        {
          name: 'gate_meta_check',
          value: input.lastGrade.metaCheckOk ? 1 : 0,
          dataType: 'BOOLEAN',
        },
        {
          name: 'gate_ttsc_sync',
          value: input.lastGrade.ttscSyncOk ? 1 : 0,
          dataType: 'BOOLEAN',
        },
        {
          name: 'gate_ttsc_audit',
          value: input.lastGrade.ttscAuditOk ? 1 : 0,
          dataType: 'BOOLEAN',
        },
        {
          name: 'gate_task_contract',
          value: input.lastGrade.taskChecksOk ? 1 : 0,
          dataType: 'BOOLEAN',
        },
        {
          name: 'escalated',
          value: input.escalated ? 1 : 0,
          dataType: 'BOOLEAN',
        },
        {
          name: 'attempts_count',
          value: input.attempts,
          dataType: 'NUMERIC',
        },
        {
          name: 'duration_ms',
          value: input.totalDurationMs,
          dataType: 'NUMERIC',
        },
      ]

      for (const s of scores) {
        client.score.create({
          traceId: input.traceId,
          name: s.name,
          value: s.value,
          dataType: s.dataType,
          comment,
        })
      }
    },

    async verifyCloudIngestion({ fromStartTime, expectedTraceIds, timeoutMs }) {
      const auth = Buffer.from(`${publicKey}:${secretKey}`).toString('base64')
      const headers = {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
      }

      let projectName: string | undefined
      try {
        const projRes = await fetch(`${baseUrl}/api/public/projects`, {
          headers,
          signal: AbortSignal.timeout(10_000),
        })
        if (projRes.ok) {
          const projJson = (await projRes.json()) as {
            data?: Array<{ name?: string }>
          }
          projectName = projJson.data?.[0]?.name
        }
      } catch {
        // non-fatal
      }

      const deadline = Date.now() + (timeoutMs ?? 12_000)
      let observationCount = 0
      let generationCount = 0
      let scoreCount = 0
      let sampleTraceIds: string[] = []
      let scoreNames: string[] = []

      const expectedSet = new Set(expectedTraceIds?.filter(Boolean) ?? [])

      while (Date.now() <= deadline) {
        const obsUrl = `${baseUrl}/api/public/v2/observations?fields=core,basic,usage&fromStartTime=${encodeURIComponent(fromStartTime)}&limit=100`
        const obsRes = await fetch(obsUrl, {
          headers,
          signal: AbortSignal.timeout(10_000),
        })

        if (obsRes.ok) {
          const obsJson = (await obsRes.json()) as {
            data?: Array<{ traceId?: string; type?: string }>
          }
          const rows = obsJson.data ?? []
          const matched = expectedSet.size
            ? rows.filter((r) => r.traceId && expectedSet.has(r.traceId))
            : rows
          observationCount = matched.length
          generationCount = matched.filter(
            (r) => r.type?.toUpperCase() === 'GENERATION',
          ).length
          sampleTraceIds = [
            ...new Set(
              matched.map((r) => r.traceId).filter((x): x is string => Boolean(x)),
            ),
          ].slice(0, 10)
        }

        const traceIdsToCheck =
          expectedTraceIds?.filter(Boolean) ?? []
        if (traceIdsToCheck.length > 0) {
          const scoreResponses = await Promise.all(
            traceIdsToCheck.map(async (tid) => {
              const r = await fetch(
                `${baseUrl}/api/public/v3/scores?traceId=${encodeURIComponent(tid)}&limit=50`,
                { headers, signal: AbortSignal.timeout(10_000) },
              )
              if (!r.ok) return []
              const j = (await r.json()) as {
                data?: Array<{ name?: string }>
              }
              return j.data ?? []
            }),
          )
          const allMatchedScores = scoreResponses.flat()
          scoreCount = allMatchedScores.length
          scoreNames = [
            ...new Set(
              allMatchedScores
                .map((s) => s.name)
                .filter((x): x is string => Boolean(x)),
            ),
          ].sort()
        } else {
          const scoresRes = await fetch(
            `${baseUrl}/api/public/v3/scores?fromTimestamp=${encodeURIComponent(fromStartTime)}&limit=100`,
            { headers, signal: AbortSignal.timeout(10_000) },
          )
          if (scoresRes.ok) {
            const scJson = (await scoresRes.json()) as {
              data?: Array<{ name?: string }>
            }
            const rows = scJson.data ?? []
            scoreCount = rows.length
            scoreNames = [
              ...new Set(
                rows.map((r) => r.name).filter((x): x is string => Boolean(x)),
              ),
            ].sort()
          }
        }

        if (observationCount > 0 && scoreCount > 0) {
          break
        }
        await new Promise((r) => setTimeout(r, 1500))
      }

      return {
        verified: observationCount > 0 && scoreCount > 0,
        baseUrl,
        envSource: source,
        ...(projectName ? { projectName } : {}),
        observationCount,
        generationCount,
        scoreCount,
        sampleTraceIds,
        scoreNames,
      }
    },

    async flushAndShutdown() {
      await Promise.allSettled([
        spanProcessor.forceFlush(),
        client.score.flush(),
      ])
      await Promise.allSettled([client.shutdown(), sdk.shutdown()])
    },
  }
}
