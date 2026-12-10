/**
 * Vercel AI SDK v7 `createUIMessageStream` HTTP API + Zero-Build Studio UI
 * backed by Mastra (`authorDocument` + `createRecipe`) and OpenAI GPT-6 (`cost-first`).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from 'ai'
import { z } from 'zod'
import {
  DEFAULT_GOOGLE_TOOLS_PIN_PATH,
  DEFAULT_NOVEL_ENGINE_MD_META_DIR,
  verifyGoogleToolsVendorPin,
  verifyMdMetaRegistryPins,
} from './contract-pin-verifier.js'
import { loadEvalEnvironment } from './env-loader.js'
import { initLangfuseTelemetry } from './langfuse-telemetry.js'
import { SlotFillPatchProposalZodSchema } from './procedure-blueprint.js'
import {
  createProcedureDagRuntime,
  type ProcedureDagRuntime,
} from './procedure-dag-compiler.js'
import {
  createSlotFillingProcedureRuntime,
  type ProcedureStreamEvent,
  type SlotFillingProcedureRuntime,
} from './slot-filler-workflow.js'
import { renderStudioHtml } from './studio-ui.js'
import {
  createSpecOpsStudioRuntime,
  type ManagedStudioRunSummary,
  type SpecOpsStudioRuntime,
  type StudioProgressEvent,
} from './studio-workflows.js'
import { isLoopbackHttpUrl, relayMeetingDashboardSse } from './transport-executors.js'

export { renderStudioHtml } from './studio-ui.js'

type StudioUIDataTypes = {
  stage: { runId: string; runKind: 'author' | 'recipe'; stage: string; message: string }
  recipe: { runId: string; recipeId: string; matchedBy: string; version: string }
  attempt: {
    runId: string
    attempt: number
    maxAttempts: number
    model: string
    reasoningEffort?: string
  }
  gate: {
    runId: string
    attempt: number
    model: string
    passed: boolean
    durationMs: number
    failureCodes: readonly string[]
    diagnostics: readonly string[]
    writtenFiles: readonly string[]
  }
  compile: {
    runId: string
    attempt: number
    model: string
    recipeId: string
    aligned: boolean
    issues: readonly string[]
  }
  suspend: {
    runId: string
    runKind: 'author' | 'recipe' | 'procedure-stage'
    suspendPayload: unknown
  }
  procedure: ProcedureStreamEvent
}

type StudioUIMessage = UIMessage<unknown, StudioUIDataTypes>

const AuthorStreamRequestZodSchema = z.object({
  workspace: z.string().min(1).optional(),
  caseId: z.string().optional(),
  prompt: z.string().optional(),
  targetPaths: z.array(z.string()).optional(),
  recipeId: z.string().optional(),
  stage: z
    .enum([
      'routine-spec-edit',
      'new-doc-and-hub',
      'architecture-design',
      'contract-governance',
      'critical-release',
    ])
    .optional(),
  criticality: z.enum(['low', 'standard', 'high', 'critical']).optional(),
  qualityMode: z.enum(['cost-first', 'balanced', 'high-quality']).optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
  targetCommitDir: z.string().optional(),
})

const RecipeStreamRequestZodSchema = z.object({
  recipeId: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  domainDescription: z.string().min(5),
  qualityMode: z.enum(['cost-first', 'balanced', 'high-quality']).optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
  updateTtscDoc: z.boolean().optional(),
  targetCommitDir: z.string().optional(),
})

const ResumeRequestZodSchema = z.object({
  approved: z.boolean(),
  reviewerNote: z.string().optional(),
  commitToTarget: z.boolean().optional(),
})

const StageFillStreamRequestZodSchema = z.object({
  workspace: z.string().optional(),
  blueprintId: z.string().optional(),
  stageId: z.string().min(1),
  entityId: z.string().optional(),
  mode: z.enum(['llm', 'manual']).optional(),
  qualityMode: z.enum(['cost-first', 'balanced', 'high-quality']).optional(),
  maxAttempts: z.number().int().min(1).max(4).optional(),
  manualProposals: z.array(SlotFillPatchProposalZodSchema).optional(),
  commitToTarget: z.boolean().optional(),
})

const ProcedureDagRunStreamRequestZodSchema = z.object({
  workspace: z.string().optional(),
  blueprintId: z.string().optional(),
  qualityMode: z.enum(['cost-first', 'balanced', 'high-quality']).optional(),
  activeTags: z.array(z.string()).optional(),
  manualProposalsByStage: z.record(z.string(), z.array(SlotFillPatchProposalZodSchema)).optional(),
  commitToTarget: z.boolean().optional(),
})

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function forwardEventToUiWriter(
  writer: { write: (chunk: unknown) => void },
  event: StudioProgressEvent,
  textPartId: string,
): void {
  switch (event.type) {
    case 'stage':
      writer.write({ type: 'data-stage', data: event })
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `${event.message}\n`,
      })
      break
    case 'recipe-resolved':
      writer.write({ type: 'data-recipe', data: event })
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `레시피 매칭 완료: ${event.recipeId}@${event.version} (${event.matchedBy})\n`,
      })
      break
    case 'attempt-start':
      writer.write({ type: 'data-attempt', data: event })
      break
    case 'attempt-graded':
      writer.write({ type: 'data-gate', data: event })
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `시도 #${event.attempt} [${event.model}] 4-게이트=${event.passed ? 'PASS' : 'FAIL'} (${event.durationMs}ms)\n`,
      })
      break
    case 'compile-audited':
      writer.write({ type: 'data-compile', data: event })
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `레시피 ${event.recipeId} sync-marker=${event.aligned ? 'ALIGNED' : 'ISSUES'} (attempt #${event.attempt})\n`,
      })
      break
    case 'suspended':
      writer.write({ type: 'data-suspend', data: event })
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `승인 대기(suspended): runId=${event.runId}\n`,
      })
      break
    case 'error':
      writer.write({ type: 'error', errorText: event.error })
      break
  }
}

function forwardProcedureEventToUiWriter(
  writer: { write: (chunk: unknown) => void },
  event: ProcedureStreamEvent,
  textPartId: string,
): void {
  writer.write({ type: 'data-procedure', data: event })
  switch (event.type) {
    case 'dag-start':
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `[dag-start] ${event.blueprintId} strata=${JSON.stringify(event.strata)}\n`,
      })
      break
    case 'stage-skipped':
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `[stage-skipped] ${event.stageId}: ${event.reason}\n`,
      })
      break
    case 'slot-scan':
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `[slot-scan] ${event.blueprintId}/${event.stageId}: entities=${event.entityCount}, openSlots=${event.openSlotCount}\n`,
      })
      break
    case 'attempt-start':
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `[attempt #${event.attempt}/${event.maxAttempts}] mode=${event.mode} model=${event.model}\n`,
      })
      break
    case 'proposals-applied':
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `[applied #${event.attempt}] set=${event.appliedSetCount}, prose=${event.appliedProseCount}, entities=[${event.entityIds.join(', ')}]\n`,
      })
      break
    case 'slot-verify':
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `[verify #${event.attempt}] openSlots=${event.remainingOpenSlots}, missingLinkGate=${event.passedMissingLinkGate ? 'PASS' : 'FAIL'}\n`,
      })
      break
    case 'hitl-required':
      writer.write({
        type: 'data-suspend',
        data: {
          runId: event.payload.runId,
          runKind: 'procedure-stage',
          suspendPayload: event.payload,
        },
      })
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `[hitl-required] runId=${event.payload.runId} stage=${event.payload.stageId}\n`,
      })
      break
    case 'run-completed':
      writer.write({
        type: 'text-delta',
        id: textPartId,
        delta: `[completed] ${JSON.stringify(event.result)}\n`,
      })
      break
    case 'run-error':
      writer.write({ type: 'error', errorText: event.error })
      break
  }
}

export function createStudioFetchHandler(
  runtime: SpecOpsStudioRuntime,
  options?: {
    readonly procedureRuntime?: SlotFillingProcedureRuntime
    readonly dagRuntime?: ProcedureDagRuntime
  },
) {
  let cachedProcedureRuntime = options?.procedureRuntime
  let cachedDagRuntime = options?.dagRuntime
  const getProcedureRuntime = () => {
    if (!cachedProcedureRuntime) {
      const env = loadEvalEnvironment()
      cachedProcedureRuntime = createSlotFillingProcedureRuntime({
        env,
        telemetry: initLangfuseTelemetry(env),
        defaultQualityMode: runtime.qualityMode,
        workspaceDirs: runtime.getWorkspaceDirMap(),
      })
    }
    return cachedProcedureRuntime
  }
  const getDagRuntime = () => {
    if (!cachedDagRuntime) {
      const env = loadEvalEnvironment()
      cachedDagRuntime = createProcedureDagRuntime({
        env,
        telemetry: initLangfuseTelemetry(env),
        defaultQualityMode: runtime.qualityMode,
        workspaceDirs: runtime.getWorkspaceDirMap(),
      })
    }
    return cachedDagRuntime
  }

  return async function handleStudioRequest(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const { pathname } = url

    try {
      if (req.method === 'GET' && pathname === '/') {
        return new Response(renderStudioHtml(runtime.listWorkspaces()), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/workspaces') {
        return jsonResponse({
          workspaces: runtime.listWorkspaces().map((ws) => ({
            id: ws.id,
            label: ws.label,
            gradingStrategy: ws.gradingStrategy,
            defaultTargetPaths: ws.defaultTargetPaths,
            ...(ws.samplePrompt ? { samplePrompt: ws.samplePrompt } : {}),
          })),
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/health') {
        return jsonResponse({
          status: 'ok',
          engine: 'mastra+ai-sdk-v7',
          defaultQualityMode: runtime.qualityMode,
          langfuseEnabled: runtime.langfuseEnabled,
          activeRuns: runtime.listRuns().length,
          workspaces: runtime.listWorkspaces().map((ws) => ws.id),
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/pins') {
        const registryPath =
          url.searchParams.get('registryPath') ??
          join(DEFAULT_NOVEL_ENGINE_MD_META_DIR, 'recipes/registry.json')
        const pinPath = url.searchParams.get('pinPath') ?? DEFAULT_GOOGLE_TOOLS_PIN_PATH
        const mdMetaRegistry = verifyMdMetaRegistryPins(registryPath)
        const googleToolsPin = verifyGoogleToolsVendorPin(pinPath)
        return jsonResponse({
          valid: mdMetaRegistry.valid && googleToolsPin.valid,
          mdMetaRegistry,
          googleToolsPin,
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/meeting-events/proxy') {
        const dashboardBaseUrl =
          url.searchParams.get('dashboardUrl') ?? 'http://127.0.0.1:4173'
        if (!isLoopbackHttpUrl(dashboardBaseUrl)) {
          return jsonResponse(
            {
              error: `Refused non-loopback dashboardUrl '${dashboardBaseUrl}'. Only localhost/127.0.0.1 HTTP(S) URLs are allowed.`,
            },
            400,
          )
        }
        const rawMax = Number(url.searchParams.get('maxEvents') ?? '0')
        const rawTimeout = Number(url.searchParams.get('timeoutMs') ?? '5000')
        const maxEvents = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : undefined
        const timeoutMs =
          Number.isFinite(rawTimeout) && rawTimeout > 0
            ? Math.min(rawTimeout, 60_000)
            : 5000

        const stream = createUIMessageStream({
          execute: async ({ writer }) => {
            try {
              const relay = await relayMeetingDashboardSse({
                dashboardBaseUrl,
                ...(maxEvents ? { maxEvents } : {}),
                timeoutMs,
                signal: req.signal,
                onEvent: (payload) => {
                  writer.write({
                    type: 'data-meeting-event',
                    data: { payload },
                  })
                },
              })
              writer.write({
                type: 'data-meeting-relay-complete',
                data: relay,
              })
            } catch (err) {
              writer.write({
                type: 'data-meeting-relay-error',
                data: {
                  error: err instanceof Error ? err.message : String(err),
                },
              })
            }
          },
        })
        return createUIMessageStreamResponse({ stream })
      }

      if (req.method === 'GET' && pathname === '/api/studio/recipes') {
        const ws = url.searchParams.get('workspace') ?? 'spec-ops'
        return jsonResponse(runtime.listRecipes(ws))
      }

      if (req.method === 'GET' && pathname === '/api/studio/graph') {
        const ws = url.searchParams.get('workspace') ?? 'spec-ops'
        return jsonResponse({
          workspace: ws,
          ...runtime.inspectGraph(ws),
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/prompts') {
        const ws = url.searchParams.get('workspace') ?? 'evidence-flow-graph'
        return jsonResponse(getDagRuntime().listPromptPacks(ws))
      }

      if (req.method === 'GET' && pathname === '/api/studio/procedures') {
        const ws = url.searchParams.get('workspace') ?? 'evidence-flow-graph'
        return jsonResponse(getProcedureRuntime().listProcedures(ws))
      }

      if (req.method === 'POST' && pathname === '/api/studio/procedures/run/stream') {
        const rawBody = await req.json()
        const parsed = ProcedureDagRunStreamRequestZodSchema.safeParse(rawBody)
        if (!parsed.success) {
          return jsonResponse(
            { error: 'Invalid procedure DAG run request', issues: parsed.error.issues },
            422,
          )
        }
        const dagRt = getDagRuntime()
        const stream = createUIMessageStream<StudioUIMessage>({
          execute: async ({ writer }) => {
            const textPartId = `txt-dag-${Date.now()}`
            writer.write({ type: 'text-start', id: textPartId })
            await dagRt.startProcedureDag(parsed.data, (evt) => {
              forwardProcedureEventToUiWriter(
                writer as { write: (chunk: unknown) => void },
                evt,
                textPartId,
              )
            })
            writer.write({ type: 'text-end', id: textPartId })
          },
          onError: (err) => (err instanceof Error ? err.message : String(err)),
        })
        return createUIMessageStreamResponse({ stream })
      }

      const dagResumeMatch = pathname.match(/^\/api\/studio\/procedures\/runs\/([^/]+)\/resume$/)
      if (req.method === 'POST' && dagResumeMatch?.[1]) {
        const rawBody = await req.json()
        const parsed = ResumeRequestZodSchema.safeParse(rawBody)
        if (!parsed.success) {
          return jsonResponse(
            { error: 'Invalid resume payload', issues: parsed.error.issues },
            422,
          )
        }
        const resumed = await getDagRuntime().resumeProcedureDag(
          decodeURIComponent(dagResumeMatch[1]),
          parsed.data,
        )
        return jsonResponse({
          runId: resumed.runId,
          workspace: resumed.workspace,
          blueprintId: resumed.blueprintId,
          strata: resumed.strata,
          status: resumed.status,
          suspendPayload: resumed.suspendPayload,
          finalResult: resumed.finalResult,
          error: resumed.error,
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/slots') {
        const ws = url.searchParams.get('workspace') ?? 'evidence-flow-graph'
        const blueprintId = url.searchParams.get('blueprintId') ?? undefined
        const stageId = url.searchParams.get('stageId') ?? undefined
        const entityId = url.searchParams.get('entityId') ?? undefined
        const includeMissingLinkReport =
          url.searchParams.get('includeMissingLinkReport') !== 'false'
        return jsonResponse(
          getProcedureRuntime().scanOpenSlots({
            workspace: ws,
            blueprintId,
            stageId,
            entityId,
            includeMissingLinkReport,
          }),
        )
      }

      const stageResumeMatch = pathname.match(/^\/api\/studio\/stages\/runs\/([^/]+)\/resume$/)
      if (req.method === 'POST' && stageResumeMatch?.[1]) {
        const rawBody = await req.json()
        const parsed = ResumeRequestZodSchema.safeParse(rawBody)
        if (!parsed.success) {
          return jsonResponse(
            { error: 'Invalid resume payload', issues: parsed.error.issues },
            422,
          )
        }
        const resumed = await getProcedureRuntime().resumeStageRun(
          decodeURIComponent(stageResumeMatch[1]),
          parsed.data,
        )
        return jsonResponse({
          runId: resumed.runId,
          workspace: resumed.workspace,
          blueprintId: resumed.blueprintId,
          stageId: resumed.stageId,
          status: resumed.status,
          finalResult: resumed.finalResult,
          error: resumed.error,
        })
      }

      if (req.method === 'POST' && pathname === '/api/studio/stages/fill/stream') {
        const rawBody = await req.json()
        const parsed = StageFillStreamRequestZodSchema.safeParse(rawBody)
        if (!parsed.success) {
          return jsonResponse(
            { error: 'Invalid stage fill request', issues: parsed.error.issues },
            422,
          )
        }
        const procRuntime = getProcedureRuntime()
        const stream = createUIMessageStream<StudioUIMessage>({
          execute: async ({ writer }) => {
            const textPartId = `txt-proc-${Date.now()}`
            writer.write({ type: 'text-start', id: textPartId })
            await procRuntime.startStageFill(parsed.data, (evt) => {
              forwardProcedureEventToUiWriter(
                writer as { write: (chunk: unknown) => void },
                evt,
                textPartId,
              )
            })
            writer.write({ type: 'text-end', id: textPartId })
          },
          onError: (err) => (err instanceof Error ? err.message : String(err)),
        })
        return createUIMessageStreamResponse({ stream })
      }

      if (req.method === 'GET' && pathname === '/api/studio/runs') {
        return jsonResponse({ runs: runtime.listRuns() })
      }

      const runDetailMatch = pathname.match(/^\/api\/studio\/runs\/([^/]+)$/)
      if (req.method === 'GET' && runDetailMatch?.[1]) {
        const runId = decodeURIComponent(runDetailMatch[1])
        const found = runtime.getRun(runId)
        if (found) return jsonResponse(found)
        const procFound = options?.procedureRuntime?.getRunRecord(runId)
        if (procFound) {
          return jsonResponse({
            runId: procFound.runId,
            workspace: procFound.workspace,
            blueprintId: procFound.blueprintId,
            stageId: procFound.stageId,
            status: procFound.status,
            suspendPayload: procFound.suspendPayload,
            finalResult: procFound.finalResult,
            error: procFound.error,
          })
        }
        return jsonResponse({ error: 'Run not found' }, 404)
      }

      const resumeMatch = pathname.match(/^\/api\/studio\/runs\/([^/]+)\/resume$/)
      if (req.method === 'POST' && resumeMatch?.[1]) {
        const rawBody = await req.json()
        const parsed = ResumeRequestZodSchema.safeParse(rawBody)
        if (!parsed.success) {
          return jsonResponse(
            { error: 'Invalid resume payload', issues: parsed.error.issues },
            422,
          )
        }
        const runId = decodeURIComponent(resumeMatch[1])
        if (runtime.getRun(runId)) {
          const summary: ManagedStudioRunSummary = await runtime.resumeRun(runId, parsed.data)
          return jsonResponse(summary)
        }
        const procResumed = await getProcedureRuntime().resumeStageRun(runId, parsed.data)
        return jsonResponse({
          runId: procResumed.runId,
          workspace: procResumed.workspace,
          blueprintId: procResumed.blueprintId,
          stageId: procResumed.stageId,
          status: procResumed.status,
          finalResult: procResumed.finalResult,
          error: procResumed.error,
        })
      }

      if (req.method === 'POST' && pathname === '/api/studio/author/stream') {
        const rawBody = await req.json()
        const parsed = AuthorStreamRequestZodSchema.safeParse(rawBody)
        if (!parsed.success) {
          return jsonResponse(
            { error: 'Invalid author request', issues: parsed.error.issues },
            422,
          )
        }

        const stream = createUIMessageStream<StudioUIMessage>({
          execute: async ({ writer }) => {
            const textPartId = `txt-${Date.now()}`
            writer.write({ type: 'text-start', id: textPartId })
            await runtime.startAuthorRun(parsed.data, (evt) => {
              forwardEventToUiWriter(
                writer as { write: (chunk: unknown) => void },
                evt,
                textPartId,
              )
            })
            writer.write({ type: 'text-end', id: textPartId })
          },
          onError: (err) =>
            err instanceof Error ? err.message : String(err),
        })

        return createUIMessageStreamResponse({ stream })
      }

      if (req.method === 'POST' && pathname === '/api/studio/recipes/stream') {
        const rawBody = await req.json()
        const parsed = RecipeStreamRequestZodSchema.safeParse(rawBody)
        if (!parsed.success) {
          return jsonResponse(
            { error: 'Invalid recipe request', issues: parsed.error.issues },
            422,
          )
        }

        const stream = createUIMessageStream<StudioUIMessage>({
          execute: async ({ writer }) => {
            const textPartId = `txt-recipe-${Date.now()}`
            writer.write({ type: 'text-start', id: textPartId })
            await runtime.startRecipeRun(parsed.data, (evt) => {
              forwardEventToUiWriter(
                writer as { write: (chunk: unknown) => void },
                evt,
                textPartId,
              )
            })
            writer.write({ type: 'text-end', id: textPartId })
          },
          onError: (err) =>
            err instanceof Error ? err.message : String(err),
        })

        return createUIMessageStreamResponse({ stream })
      }

      return jsonResponse({ error: `Not found: ${req.method} ${pathname}` }, 404)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status =
        message.startsWith('Unknown workspace ') ||
        message.startsWith('Invalid ') ||
        message.startsWith('Either `caseId` or `prompt`')
          ? 400
          : message.startsWith('Unknown procedure DAG runId') ||
              message.startsWith('Unknown studio runId') ||
              message.startsWith('Run not found')
            ? 404
            : 500
      return jsonResponse({ error: message }, status)
    }
  }
}

async function readNodeRequestBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export async function startStudioHttpServer(options: {
  readonly port?: number
  readonly host?: string
  readonly runtime?: SpecOpsStudioRuntime
  readonly procedureRuntime?: SlotFillingProcedureRuntime
  readonly dagRuntime?: ProcedureDagRuntime
}): Promise<{
  readonly server: Server
  readonly baseUrl: string
  readonly runtime: SpecOpsStudioRuntime
  readonly procedureRuntime: SlotFillingProcedureRuntime
  readonly dagRuntime: ProcedureDagRuntime
  readonly close: () => Promise<void>
}> {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 8788
  const runtime = options.runtime ?? createSpecOpsStudioRuntime()
  const procedureRuntime = options.procedureRuntime ?? createSlotFillingProcedureRuntime({
    defaultQualityMode: runtime.qualityMode,
    workspaceDirs: runtime.getWorkspaceDirMap(),
  })
  const dagRuntime = options.dagRuntime ?? createProcedureDagRuntime({
    defaultQualityMode: runtime.qualityMode,
    workspaceDirs: runtime.getWorkspaceDirMap(),
  })
  const handler = createStudioFetchHandler(runtime, { procedureRuntime, dagRuntime })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const origin = `http://${req.headers.host ?? `${host}:${port}`}`
      const fullUrl = new URL(req.url ?? '/', origin).toString()
      const body = await readNodeRequestBody(req)
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v)
        else if (Array.isArray(v)) headers.set(k, v.join(', '))
      }

      const webReq = new Request(fullUrl, {
        method: req.method ?? 'GET',
        headers,
        ...(body ? { body: new Uint8Array(body) } : {}),
      })
      const webRes = await handler(webReq)

      res.statusCode = webRes.status
      webRes.headers.forEach((val, key) => {
        res.setHeader(key, val)
      })

      if (!webRes.body) {
        res.end()
        return
      }
      const reader = webRes.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) res.write(Buffer.from(value))
      }
      res.end()
    } catch (err) {
      res.statusCode = 500
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => resolveListen())
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const baseUrl = `http://${host}:${actualPort}`

  return {
    server,
    baseUrl,
    runtime,
    procedureRuntime,
    dagRuntime,
    close: async () => {
      runtime.dispose()
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      })
    },
  }
}

function isExecutedDirectly(): boolean {
  const selfPath = fileURLToPath(import.meta.url)
  return Boolean(process.argv[1] && process.argv[1] === selfPath)
}

if (isExecutedDirectly()) {
  const portIdx = process.argv.indexOf('--port')
  const port = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : 8788
  const env = loadEvalEnvironment()
  const telemetry = initLangfuseTelemetry(env)
  const runtime = createSpecOpsStudioRuntime({
    env,
    telemetry,
    defaultQualityMode: 'cost-first',
  })
  const procedureRuntime = createSlotFillingProcedureRuntime({
    env,
    telemetry,
    defaultQualityMode: 'cost-first',
    workspaceDirs: runtime.getWorkspaceDirMap(),
  })
  const dagRuntime = createProcedureDagRuntime({
    env,
    telemetry,
    defaultQualityMode: 'cost-first',
    workspaceDirs: runtime.getWorkspaceDirMap(),
  })
  startStudioHttpServer({ port, host: '127.0.0.1', runtime, procedureRuntime, dagRuntime })
    .then(({ baseUrl }) => {
      console.error(
        `[studio] Listening on ${baseUrl} (langfuse=${env.langfuse.enabled}, modelPolicy=cost-first)`,
      )
    })
    .catch((err) => {
      console.error('[studio] Fatal error:', err)
      process.exitCode = 1
    })
}
