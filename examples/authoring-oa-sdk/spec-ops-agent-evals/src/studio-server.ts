/**
 * Vercel AI SDK v7 `createUIMessageStream` HTTP API + Zero-Build Studio UI
 * backed by Mastra (`authorDocument` + `createRecipe`) and OpenAI GPT-6 (`cost-first`).
 */

import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MastraCompositeStore } from '@mastra/core/storage'
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from 'ai'
import { z } from 'zod'
import {
  initSpecVault,
  openSpecVault,
  type SpecVaultManager,
} from '../../../../packages/authoring-kit/src/vault/index.js'
import {
  createAuthEngineFromCliFlags,
  extractCredentialFromHeaders,
  matchResourcePattern,
  type AuthEngine,
  type AuthPrincipal,
  type AuthStudioOperation,
} from './auth.js'
import {
  DEFAULT_GOOGLE_TOOLS_PIN_PATH,
  DEFAULT_NOVEL_ENGINE_MD_META_DIR,
  verifyGoogleToolsVendorPin,
  verifyMdMetaRegistryPins,
} from './contract-pin-verifier.js'
import { loadEvalEnvironment } from './env-loader.js'
import { initLangfuseTelemetry } from './langfuse-telemetry.js'
import {
  createAgentBindingRegistry,
  MCP_PROTOCOL_VERSION,
} from './mastra-mcp-gateway.js'
import { loadAgentCatalog } from './agent-catalog-loader.js'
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
  createStudioStorage,
  type StudioPersistedRunRecord,
  type StudioStorageBackend,
} from './studio-storage.js'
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

const STUDIO_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

const MAX_STUDIO_BODY_BYTES = 4 * 1024 * 1024

class StudioPayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeds ${limitBytes} bytes limit`)
    this.name = 'StudioPayloadTooLargeError'
  }
}

function formatUrlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

function isPathInsideAnyRoot(targetPath: string, allowedRoots: readonly string[]): boolean {
  const absTarget = resolve(targetPath)
  for (const root of allowedRoots) {
    if (!root) continue
    const absRoot = resolve(root)
    const rel = relative(absRoot, absTarget)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      return true
    }
  }
  return false
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...STUDIO_SECURITY_HEADERS,
      ...(extraHeaders ?? {}),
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
  runKind: 'procedure-dag' | 'procedure-stage' = 'procedure-stage',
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
          runKind,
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

async function openOrInitVaultFromDir(rawVaultDir: string): Promise<SpecVaultManager> {
  const resolved = resolve(rawVaultDir)
  const isDotVault = basename(resolved) === '.spec-vault'
  const workspaceDir = isDotVault ? dirname(resolved) : resolved
  const vaultDir = isDotVault ? resolved : join(resolved, '.spec-vault')
  if (existsSync(join(vaultDir, 'config.json'))) {
    return await openSpecVault({ workspaceDir, vaultDir })
  }
  return await initSpecVault({ workspaceDir, vaultDir })
}

function formatPersistedRunSummary(record: StudioPersistedRunRecord): Record<string, unknown> {
  return {
    runId: record.runId,
    runKind: record.runKind,
    status: record.status,
    workspace: record.workspace,
    ...(record.targetId ? { targetId: record.targetId } : {}),
    ...(record.blueprintId ? { blueprintId: record.blueprintId } : {}),
    ...(record.stageId ? { stageId: record.stageId } : {}),
    ...(record.strata ? { strata: record.strata } : {}),
    ...(record.suspendedStepPath ? { suspendedStepPath: record.suspendedStepPath } : {}),
    ...(record.suspendPayload !== undefined ? { suspendPayload: record.suspendPayload } : {}),
    ...(record.finalResult !== undefined ? { finalResult: record.finalResult } : {}),
    ...(record.error ? { error: record.error } : {}),
    ...(record.vaultDraftCommitId ? { vaultDraftCommitId: record.vaultDraftCommitId } : {}),
    ...(record.vaultDraftBranch ? { vaultDraftBranch: record.vaultDraftBranch } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

export interface StudioHandlerOptions {
  readonly procedureRuntime?: SlotFillingProcedureRuntime
  readonly dagRuntime?: ProcedureDagRuntime
  readonly storagePath?: string
  readonly storage?: MastraCompositeStore
  readonly studioStorage?: StudioStorageBackend
  readonly vaultDir?: string
  readonly vault?: SpecVaultManager
  /** Optional universal `AuthEngine` protecting all `/api/studio/*` endpoints with scopes & workspace ACLs. */
  readonly auth?: AuthEngine
  /** Optional API-Key header name (default `'x-api-key'`). */
  readonly apiKeyHeader?: string
  /** Require authentication even for `GET /` HTML shell (default `false` so browser UI can prompt for Bearer token). */
  readonly requireAuthForUi?: boolean
}

function classifyStudioRouteAuth(
  method: string,
  pathname: string,
  url: URL,
): {
  readonly operation: AuthStudioOperation
  readonly requiredScopes: readonly string[]
  readonly workspaceId?: string
} {
  const queryWs = url.searchParams.get('workspace')?.trim() || undefined
  if (method === 'GET' && pathname === '/api/studio/meeting-events/proxy') {
    return {
      operation: 'proxy',
      requiredScopes: ['studio:proxy'],
      ...(queryWs ? { workspaceId: queryWs } : {}),
    }
  }
  if (method === 'POST' && pathname.endsWith('/resume')) {
    return { operation: 'hitl-resume', requiredScopes: ['studio:hitl:resume'] }
  }
  if (method === 'POST' && pathname.endsWith('/stream')) {
    return { operation: 'execute', requiredScopes: ['studio:execute'] }
  }
  return {
    operation: 'read',
    requiredScopes: ['studio:read'],
    ...(queryWs ? { workspaceId: queryWs } : {}),
  }
}

export function createStudioFetchHandler(
  runtime: SpecOpsStudioRuntime,
  options?: StudioHandlerOptions,
) {
  let cachedProcedureRuntime = options?.procedureRuntime
  let cachedDagRuntime = options?.dagRuntime
  const studioStorage =
    options?.studioStorage ??
    runtime.getStudioStorage() ??
    options?.dagRuntime?.getStudioStorage() ??
    options?.procedureRuntime?.getStudioStorage() ??
    (options?.storagePath ? createStudioStorage({ storagePath: options.storagePath }) : undefined)
  let studioStorageInitPromise: Promise<void> | undefined
  const ensureStudioStorageInit = async (): Promise<StudioStorageBackend | undefined> => {
    if (!studioStorage) return undefined
    if (!studioStorageInitPromise) {
      studioStorageInitPromise = studioStorage.init().catch((err) => {
        studioStorageInitPromise = undefined
        throw err
      })
    }
    await studioStorageInitPromise
    return studioStorage
  }

  let cachedVault = options?.vault
  let vaultInitPromise: Promise<SpecVaultManager | undefined> | undefined
  const ensureVault = async (): Promise<SpecVaultManager | undefined> => {
    if (cachedVault) return cachedVault
    if (!options?.vaultDir) return undefined
    if (!vaultInitPromise) {
      vaultInitPromise = openOrInitVaultFromDir(options.vaultDir)
        .then((v) => {
          cachedVault = v
          return v
        })
        .catch((err) => {
          vaultInitPromise = undefined
          throw err
        })
    }
    return await vaultInitPromise
  }

  const effectiveStorage = options?.storage ?? studioStorage?.mastraStore

  const getProcedureRuntime = () => {
    if (!cachedProcedureRuntime) {
      const env = loadEvalEnvironment()
      cachedProcedureRuntime = createSlotFillingProcedureRuntime({
        env,
        telemetry: initLangfuseTelemetry(env),
        defaultQualityMode: runtime.qualityMode,
        workspaceDirs: runtime.getWorkspaceDirMap(),
        ...(effectiveStorage ? { storage: effectiveStorage } : {}),
        ...(studioStorage ? { studioStorage } : {}),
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
        ...(effectiveStorage ? { storage: effectiveStorage } : {}),
        ...(studioStorage ? { studioStorage } : {}),
        ...(cachedVault ? { vault: cachedVault } : {}),
      })
    }
    return cachedDagRuntime
  }

  const authEngine = options?.auth

  return async function handleStudioRequest(
    req: Request,
    dispatchContext?: { readonly principal?: AuthPrincipal; readonly tenant?: string },
  ): Promise<Response> {
    const url = new URL(req.url)
    const { pathname } = url

    try {
      let authenticatedPrincipal: AuthPrincipal | undefined = dispatchContext?.principal

      if (authEngine) {
        const isUiShell = req.method === 'GET' && pathname === '/'
        const isHealth = req.method === 'GET' && pathname === '/api/studio/health'
        if (!isUiShell || options?.requireAuthForUi) {
          const routeAuth = classifyStudioRouteAuth(req.method, pathname, url)
          const credential = extractCredentialFromHeaders(req.headers, {
            apiKeyHeader: options?.apiKeyHeader,
          })
          const tenant =
            dispatchContext?.tenant ?? req.headers.get('x-tenant-id')?.trim() ?? undefined
          const authReq = {
            surface: 'studio' as const,
            action: `${req.method} ${pathname}`,
            requiredScopes: routeAuth.requiredScopes,
            ...(tenant ? { tenant } : {}),
            resource: routeAuth.workspaceId
              ? `studio:workspace:${routeAuth.workspaceId}`
              : pathname,
            studio: {
              operation: routeAuth.operation,
              ...(routeAuth.workspaceId ? { workspaceId: routeAuth.workspaceId } : {}),
            },
          }
          const decision = authenticatedPrincipal
            ? await authEngine.authorizePrincipal(authenticatedPrincipal, authReq)
            : await authEngine.authenticateAndAuthorize(credential, authReq)

          if (!decision.allowed) {
            if (isHealth && decision.httpStatus === 401) {
              return jsonResponse({
                status: 'ok',
                authEnabled: true,
                authRequired: true,
                engine: 'mastra+ai-sdk-v7',
              })
            }
            const status = decision.httpStatus === 200 ? 403 : decision.httpStatus
            return jsonResponse(
              {
                error: decision.code ?? (status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN'),
                ...(decision.reason ? { detail: decision.reason } : {}),
                surface: 'studio',
              },
              status,
              status === 401
                ? { 'www-authenticate': 'Bearer realm="spec-ops-studio"' }
                : undefined,
            )
          }
          authenticatedPrincipal = decision.principal
        }
      }

      const assertWorkspaceAuthorized = async (
        workspaceId: string | undefined,
        operation: AuthStudioOperation,
      ): Promise<Response | null> => {
        if (!authEngine || !authenticatedPrincipal || !workspaceId) return null
        const decision = await authEngine.authorizePrincipal(authenticatedPrincipal, {
          surface: 'studio',
          action: `studio:${operation}:${workspaceId}`,
          requiredScopes: [
            operation === 'execute'
              ? 'studio:execute'
              : operation === 'hitl-resume'
                ? 'studio:hitl:resume'
                : 'studio:read',
          ],
          resource: `studio:workspace:${workspaceId}`,
          studio: { operation, workspaceId },
        })
        if (!decision.allowed) {
          return jsonResponse(
            {
              error: decision.code ?? 'WORKSPACE_DENIED',
              detail: decision.reason ?? `Workspace '${workspaceId}' is not permitted.`,
              surface: 'studio',
            },
            403,
          )
        }
        return null
      }

      if (req.method === 'GET' && pathname === '/') {
        return new Response(renderStudioHtml(runtime.listWorkspaces()), {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            ...STUDIO_SECURITY_HEADERS,
          },
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/workspaces') {
        const allowList = authenticatedPrincipal?.studio?.allowWorkspaces
        const visibleWorkspaces =
          allowList && allowList.length > 0
            ? runtime.listWorkspaces().filter((ws) =>
                allowList.some((pat) => matchResourcePattern(ws.id, pat)),
              )
            : runtime.listWorkspaces()
        return jsonResponse({
          workspaces: visibleWorkspaces.map((ws) => ({
            id: ws.id,
            label: ws.label,
            gradingStrategy: ws.gradingStrategy,
            defaultTargetPaths: ws.defaultTargetPaths,
            ...(ws.samplePrompt ? { samplePrompt: ws.samplePrompt } : {}),
          })),
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/health') {
        const activeStorage = await ensureStudioStorageInit()
        const studioRuns = await runtime.listRunsAsync()
        return jsonResponse({
          status: 'ok',
          engine: 'mastra+ai-sdk-v7',
          defaultQualityMode: runtime.qualityMode,
          langfuseEnabled: runtime.langfuseEnabled,
          persistentStorage: Boolean(activeStorage?.isPersistent),
          vaultEnabled: Boolean(cachedVault || options?.vaultDir),
          authEnabled: Boolean(authEngine),
          ...(authenticatedPrincipal ? { principalId: authenticatedPrincipal.id } : {}),
          activeRuns: studioRuns.length,
          workspaces: runtime.listWorkspaces().map((ws) => ws.id),
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/agents') {
        const wsMap = runtime.getWorkspaceDirMap()
        const requestedCatalogDir = url.searchParams.get('catalogDir')
        if (requestedCatalogDir !== null) {
          const allowedRoots = Object.values(wsMap)
          if (!isPathInsideAnyRoot(requestedCatalogDir, allowedRoots)) {
            return jsonResponse(
              {
                error: `Invalid catalogDir '${requestedCatalogDir}': must stay inside registered workspace roots`,
              },
              400,
            )
          }
        }
        const catalogDir =
          requestedCatalogDir ??
          wsMap['agent-catalog'] ??
          undefined
        const catalog = await loadAgentCatalog(catalogDir ? { catalogDir } : {})
        const registry = createAgentBindingRegistry(catalog)
        const bindings = registry.listBindings({ includeDeprecated: true })
        return jsonResponse({
          catalogDir: catalog.catalogDir,
          mcpProtocolVersion: MCP_PROTOCOL_VERSION,
          agentCount: bindings.length,
          agents: bindings.map((b) => ({
            exposureId: b.exposureId,
            agentId: b.agentId,
            name: b.agentName,
            role: b.role,
            status: b.status,
            runtimeKind: b.runtimeKind,
            sessionMode: b.sessionMode,
            workspacePolicy: b.workspacePolicy,
            modelTier: b.modelTier,
            permissionBridgeMode: b.permissionBridgeMode,
            skills: b.skills,
            validationGates: b.validationGates,
            mcp: b.mcp,
            acp: {
              enabled: b.acp.enabled,
              protocolVersion: b.acp.protocolVersion,
              capabilities: b.acp.capabilities,
            },
            workflows: b.workflows.map((w) => ({
              workflowId: w.workflowId,
              name: w.name,
              executionKind: w.executionKind,
              blueprintPath: w.blueprintPath,
              approvalPolicy: w.approvalPolicy,
              ...(w.featuredMcpTool ? { featuredMcpTool: w.featuredMcpTool } : {}),
              validationGates: w.validationGates,
            })),
          })),
        })
      }

      if (req.method === 'GET' && pathname === '/api/studio/pins') {
        const allowedPinRoots = [
          ...Object.values(runtime.getWorkspaceDirMap()),
          DEFAULT_NOVEL_ENGINE_MD_META_DIR,
          dirname(DEFAULT_GOOGLE_TOOLS_PIN_PATH),
        ]
        const requestedRegistryPath = url.searchParams.get('registryPath')
        if (
          requestedRegistryPath !== null &&
          !isPathInsideAnyRoot(requestedRegistryPath, allowedPinRoots)
        ) {
          return jsonResponse(
            {
              error: `Invalid registryPath '${requestedRegistryPath}': must stay inside allowed pin/workspace roots`,
            },
            400,
          )
        }
        const requestedPinPath = url.searchParams.get('pinPath')
        if (
          requestedPinPath !== null &&
          !isPathInsideAnyRoot(requestedPinPath, allowedPinRoots)
        ) {
          return jsonResponse(
            {
              error: `Invalid pinPath '${requestedPinPath}': must stay inside allowed pin/workspace roots`,
            },
            400,
          )
        }
        const registryPath =
          requestedRegistryPath ??
          join(DEFAULT_NOVEL_ENGINE_MD_META_DIR, 'recipes/registry.json')
        const pinPath = requestedPinPath ?? DEFAULT_GOOGLE_TOOLS_PIN_PATH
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
        const wsDeny = await assertWorkspaceAuthorized(
          parsed.data.workspace ?? 'evidence-flow-graph',
          'execute',
        )
        if (wsDeny) return wsDeny
        await ensureStudioStorageInit()
        const resolvedVault = await ensureVault()
        const dagRt = getDagRuntime()
        if (resolvedVault) dagRt.setVaultIfUnset(resolvedVault)
        const stream = createUIMessageStream<StudioUIMessage>({
          execute: async ({ writer }) => {
            const textPartId = `txt-dag-${Date.now()}`
            writer.write({ type: 'text-start', id: textPartId })
            await dagRt.startProcedureDag(parsed.data, (evt) => {
              forwardProcedureEventToUiWriter(
                writer as { write: (chunk: unknown) => void },
                evt,
                textPartId,
                'procedure-dag',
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
        await ensureStudioStorageInit()
        const resolvedVault = await ensureVault()
        const dagRt = getDagRuntime()
        if (resolvedVault) dagRt.setVaultIfUnset(resolvedVault)
        const resumed = await dagRt.resumeProcedureDag(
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
        await ensureStudioStorageInit()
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
        const wsDeny = await assertWorkspaceAuthorized(
          parsed.data.workspace ?? 'evidence-flow-graph',
          'execute',
        )
        if (wsDeny) return wsDeny
        await ensureStudioStorageInit()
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
        const activeStorage = await ensureStudioStorageInit()
        const byId = new Map<string, Record<string, unknown>>()

        if (activeStorage) {
          const persisted = await activeStorage.listRuns()
          for (const rec of persisted) {
            byId.set(rec.runId, formatPersistedRunSummary(rec))
          }
        }

        const dagRuns = activeStorage
          ? getDagRuntime().listLiveDagRuns()
          : await getDagRuntime().listDagRunsAsync()
        for (const d of dagRuns) {
          byId.set(d.runId, {
            ...(byId.get(d.runId) ?? {}),
            runId: d.runId,
            runKind: 'procedure-dag',
            workspace: d.workspace,
            blueprintId: d.blueprintId,
            strata: d.strata,
            status: d.status,
            ...(d.suspendedStepPath ? { suspendedStepPath: d.suspendedStepPath } : {}),
            ...(d.suspendPayload !== undefined ? { suspendPayload: d.suspendPayload } : {}),
            ...(d.finalResult !== undefined ? { finalResult: d.finalResult } : {}),
            ...(d.vaultDraftCommitId ? { vaultDraftCommitId: d.vaultDraftCommitId } : {}),
            ...(d.vaultDraftBranch ? { vaultDraftBranch: d.vaultDraftBranch } : {}),
            ...(d.error ? { error: d.error } : {}),
            createdAt: d.createdAt,
          })
        }

        const procRuns = activeStorage
          ? getProcedureRuntime().listLiveRuns()
          : await getProcedureRuntime().listRunsAsync()
        for (const p of procRuns) {
          byId.set(p.runId, {
            ...(byId.get(p.runId) ?? {}),
            runId: p.runId,
            runKind: 'procedure-stage',
            workspace: p.workspace,
            blueprintId: p.blueprintId,
            stageId: p.stageId,
            status: p.status,
            ...(p.suspendedStepPath ? { suspendedStepPath: p.suspendedStepPath } : {}),
            ...(p.suspendPayload !== undefined ? { suspendPayload: p.suspendPayload } : {}),
            ...(p.finalResult !== undefined ? { finalResult: p.finalResult } : {}),
            ...(p.error ? { error: p.error } : {}),
            createdAt: p.createdAt,
          })
        }

        const studioRuns = activeStorage
          ? runtime.listRuns()
          : await runtime.listRunsAsync()
        for (const s of studioRuns) {
          byId.set(s.runId, {
            ...(byId.get(s.runId) ?? {}),
            ...(s as unknown as Record<string, unknown>),
          })
        }

        const runs = [...byId.values()].sort((a, b) => {
          const ca = String(a.createdAt ?? '')
          const cb = String(b.createdAt ?? '')
          return ca < cb ? 1 : ca > cb ? -1 : 0
        })
        return jsonResponse({ runs })
      }

      const runDetailMatch = pathname.match(/^\/api\/studio\/runs\/([^/]+)$/)
      if (req.method === 'GET' && runDetailMatch?.[1]) {
        const runId = decodeURIComponent(runDetailMatch[1])
        const activeStorage = await ensureStudioStorageInit()
        const found = await runtime.getRunAsync(runId)
        if (found) return jsonResponse(found)

        const procFound = await getProcedureRuntime().getRunRecordAsync(runId)
        if (procFound) {
          return jsonResponse({
            runId: procFound.runId,
            runKind: 'procedure-stage',
            workspace: procFound.workspace,
            blueprintId: procFound.blueprintId,
            stageId: procFound.stageId,
            status: procFound.status,
            suspendPayload: procFound.suspendPayload,
            finalResult: procFound.finalResult,
            error: procFound.error,
          })
        }

        const dagFound = await getDagRuntime().getDagRunAsync(runId)
        if (dagFound) {
          return jsonResponse({
            runId: dagFound.runId,
            runKind: 'procedure-dag',
            workspace: dagFound.workspace,
            blueprintId: dagFound.blueprintId,
            strata: dagFound.strata,
            status: dagFound.status,
            suspendedStepPath: dagFound.suspendedStepPath,
            suspendPayload: dagFound.suspendPayload,
            finalResult: dagFound.finalResult,
            vaultDraftCommitId: dagFound.vaultDraftCommitId,
            vaultDraftBranch: dagFound.vaultDraftBranch,
            error: dagFound.error,
            createdAt: dagFound.createdAt,
          })
        }

        if (activeStorage) {
          const persisted = await activeStorage.getRun(runId)
          if (persisted) {
            return jsonResponse(formatPersistedRunSummary(persisted))
          }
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
        await ensureStudioStorageInit()
        const runId = decodeURIComponent(resumeMatch[1])
        if (await runtime.getRunAsync(runId)) {
          const summary: ManagedStudioRunSummary = await runtime.resumeRun(runId, parsed.data)
          return jsonResponse(summary)
        }
        const dagRt = getDagRuntime()
        if (await dagRt.getDagRunAsync(runId)) {
          const resolvedVault = await ensureVault()
          if (resolvedVault) dagRt.setVaultIfUnset(resolvedVault)
          const dagResumed = await dagRt.resumeProcedureDag(runId, parsed.data)
          return jsonResponse({
            runId: dagResumed.runId,
            runKind: 'procedure-dag',
            workspace: dagResumed.workspace,
            blueprintId: dagResumed.blueprintId,
            strata: dagResumed.strata,
            status: dagResumed.status,
            suspendPayload: dagResumed.suspendPayload,
            finalResult: dagResumed.finalResult,
            error: dagResumed.error,
          })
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
        const wsDeny = await assertWorkspaceAuthorized(
          parsed.data.workspace ?? 'spec-ops',
          'execute',
        )
        if (wsDeny) return wsDeny
        await ensureStudioStorageInit()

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
        await ensureStudioStorageInit()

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
        err instanceof SyntaxError ||
        err instanceof URIError ||
        message.startsWith('Unknown workspace ') ||
        message.startsWith('Invalid ') ||
        message.startsWith('Either `caseId` or `prompt`')
          ? 400
          : message.startsWith('Unknown procedure DAG runId') ||
              message.startsWith('Unknown procedure runId') ||
              message.startsWith('Unknown studio runId') ||
              message.startsWith('Unknown Studio runId') ||
              message.startsWith('Run not found')
            ? 404
            : message.includes("expected 'suspended'") ||
                message.includes('is not suspended')
              ? 409
              : 500
      return jsonResponse({ error: message }, status)
    }
  }
}

async function readNodeRequestBody(
  req: IncomingMessage,
  maxBytes = MAX_STUDIO_BODY_BYTES,
): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      throw new StudioPayloadTooLargeError(maxBytes)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

export interface StartStudioHttpServerOptions {
  readonly port?: number
  readonly host?: string
  readonly runtime?: SpecOpsStudioRuntime
  readonly procedureRuntime?: SlotFillingProcedureRuntime
  readonly dagRuntime?: ProcedureDagRuntime
  readonly storagePath?: string
  readonly storage?: MastraCompositeStore
  readonly studioStorage?: StudioStorageBackend
  readonly vaultDir?: string
  readonly vault?: SpecVaultManager
  readonly auth?: AuthEngine
  readonly apiKeyHeader?: string
  readonly requireAuthForUi?: boolean
}

export async function startStudioHttpServer(options: StartStudioHttpServerOptions = {}): Promise<{
  readonly server: Server
  readonly baseUrl: string
  readonly runtime: SpecOpsStudioRuntime
  readonly procedureRuntime: SlotFillingProcedureRuntime
  readonly dagRuntime: ProcedureDagRuntime
  readonly studioStorage?: StudioStorageBackend
  readonly vault?: SpecVaultManager
  readonly close: () => Promise<void>
}> {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 8788

  const studioStorage =
    options.studioStorage ??
    options.runtime?.getStudioStorage() ??
    options.dagRuntime?.getStudioStorage() ??
    options.procedureRuntime?.getStudioStorage() ??
    (options.storagePath ? createStudioStorage({ storagePath: options.storagePath }) : undefined)
  if (studioStorage) {
    await studioStorage.init()
  }

  const vault =
    options.vault ??
    (options.vaultDir ? await openOrInitVaultFromDir(options.vaultDir) : undefined)

  const effectiveStorage = options.storage ?? studioStorage?.mastraStore
  const runtime =
    options.runtime ??
    createSpecOpsStudioRuntime({
      ...(effectiveStorage ? { storage: effectiveStorage } : {}),
      ...(studioStorage ? { studioStorage } : {}),
    })
  if (options.runtime && studioStorage) {
    runtime.configureStudioStorage(studioStorage)
  }

  const procedureRuntime =
    options.procedureRuntime ??
    createSlotFillingProcedureRuntime({
      defaultQualityMode: runtime.qualityMode,
      workspaceDirs: runtime.getWorkspaceDirMap(),
      ...(effectiveStorage ? { storage: effectiveStorage } : {}),
      ...(studioStorage ? { studioStorage } : {}),
    })
  if (options.procedureRuntime && studioStorage) {
    procedureRuntime.configureStudioStorage(studioStorage)
  }

  const dagRuntime =
    options.dagRuntime ??
    createProcedureDagRuntime({
      defaultQualityMode: runtime.qualityMode,
      workspaceDirs: runtime.getWorkspaceDirMap(),
      ...(effectiveStorage ? { storage: effectiveStorage } : {}),
      ...(studioStorage ? { studioStorage } : {}),
      ...(vault ? { vault } : {}),
    })
  if (options.dagRuntime && studioStorage) {
    dagRuntime.configureStudioStorage(studioStorage)
  }
  if (options.dagRuntime && vault) {
    dagRuntime.setVaultIfUnset(vault)
  }

  const handler = createStudioFetchHandler(runtime, {
    procedureRuntime,
    dagRuntime,
    ...(effectiveStorage ? { storage: effectiveStorage } : {}),
    ...(studioStorage ? { studioStorage } : {}),
    ...(vault ? { vault } : {}),
    ...(options.auth ? { auth: options.auth } : {}),
    ...(options.apiKeyHeader ? { apiKeyHeader: options.apiKeyHeader } : {}),
    ...(options.requireAuthForUi !== undefined
      ? { requireAuthForUi: options.requireAuthForUi }
      : {}),
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const ac = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) {
        ac.abort()
      }
    }
    res.on('close', onClose)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const origin = `http://${req.headers.host ?? `${formatUrlHost(host)}:${port}`}`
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
        signal: ac.signal,
        ...(body ? { body: new Uint8Array(body) } : {}),
      })
      const webRes = await handler(webReq)
      if (ac.signal.aborted || res.writableEnded) return

      res.statusCode = webRes.status
      webRes.headers.forEach((val, key) => {
        res.setHeader(key, val)
      })

      if (!webRes.body) {
        res.end()
        return
      }
      reader = webRes.body.getReader()
      while (true) {
        if (ac.signal.aborted || res.writableEnded) break
        const { done, value } = await reader.read()
        if (done) break
        if (value && !res.writableEnded) {
          res.write(Buffer.from(value))
        }
      }
      if (!res.writableEnded) {
        res.end()
      }
    } catch (err) {
      if (!res.headersSent) {
        const statusCode = err instanceof StudioPayloadTooLargeError ? 413 : 500
        res.statusCode = statusCode
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      } else if (!res.writableEnded) {
        res.end()
      }
    } finally {
      res.removeListener('close', onClose)
      await reader?.cancel().catch(() => {})
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const baseUrl = `http://${formatUrlHost(host)}:${actualPort}`

  let closePromise: Promise<void> | undefined

  return {
    server,
    baseUrl,
    runtime,
    procedureRuntime,
    dagRuntime,
    ...(studioStorage ? { studioStorage } : {}),
    ...(vault ? { vault } : {}),
    close: async () => {
      if (closePromise) return closePromise
      closePromise = (async () => {
        await new Promise<void>((resolveClose) => {
          server.closeIdleConnections?.()
          server.close(() => resolveClose())
          server.closeAllConnections?.()
        })
        runtime.dispose()
        procedureRuntime.dispose()
        dagRuntime.dispose()
        await studioStorage?.close()
        await vault?.close()
      })()
      return closePromise
    },
  }
}

export function formatStudioServerUsage(): string {
  return [
    'Usage: studio:serve [options]',
    '',
    'Options:',
    '  --host <host>           Bind host (default: 127.0.0.1)',
    '  --port <0..65535>       Bind port (default: 8788)',
    '  --storage-path <file>   SQLite storage path for persistent HITL runs',
    '  --vault-dir <dir>       SpecVault directory or workspace path',
    '  --auth-env <ENV>        Require static Bearer token from environment variable',
    '  --auth-secret-env <ENV> Verify oa1.* HMAC-SHA256 signed capability tokens',
    '  --auth-policy <file>    Load oa-auth-policy/v1 JSON policy file',
    '  -h, --help              Show this help message',
  ].join('\n')
}

export function parseStudioServerCliArgs(argv: readonly string[]): {
  readonly port: number
  readonly host: string
  readonly storagePath?: string
  readonly vaultDir?: string
  readonly authEnv?: string
  readonly authSecretEnv?: string
  readonly authPolicy?: string
  readonly help?: boolean
} {
  let port = 8788
  let host = '127.0.0.1'
  let storagePath: string | undefined
  let vaultDir: string | undefined
  let authEnv: string | undefined
  let authSecretEnv: string | undefined
  let authPolicy: string | undefined
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--') continue
    if (arg === '-h' || arg === '--help') {
      help = true
      continue
    }
    const consumeValue = (flag: string): string => {
      if (arg.startsWith(`${flag}=`)) {
        const val = arg.slice(flag.length + 1)
        if (!val) throw new Error(`Flag '${flag}' requires a non-empty value.`)
        return val
      }
      const next = argv[i + 1]
      if (!next || next.startsWith('-')) {
        throw new Error(`Flag '${flag}' requires a value.`)
      }
      i += 1
      return next
    }

    if (arg === '--port' || arg.startsWith('--port=')) {
      const rawPort = consumeValue('--port')
      const parsedPort = Number(rawPort)
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65_535) {
        throw new Error(`Invalid --port '${rawPort}': expected integer in 0..65535.`)
      }
      port = parsedPort
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      host = consumeValue('--host')
    } else if (arg === '--storage-path' || arg.startsWith('--storage-path=')) {
      storagePath = consumeValue('--storage-path')
    } else if (arg === '--vault-dir' || arg.startsWith('--vault-dir=')) {
      vaultDir = consumeValue('--vault-dir')
    } else if (arg === '--auth-env' || arg.startsWith('--auth-env=')) {
      authEnv = consumeValue('--auth-env')
    } else if (arg === '--auth-secret-env' || arg.startsWith('--auth-secret-env=')) {
      authSecretEnv = consumeValue('--auth-secret-env')
    } else if (arg === '--auth-policy' || arg.startsWith('--auth-policy=')) {
      authPolicy = consumeValue('--auth-policy')
    } else {
      throw new Error(`Unknown CLI argument '${arg}'. Run with --help for usage.`)
    }
  }

  return {
    port,
    host,
    ...(storagePath ? { storagePath } : {}),
    ...(vaultDir ? { vaultDir } : {}),
    ...(authEnv ? { authEnv } : {}),
    ...(authSecretEnv ? { authSecretEnv } : {}),
    ...(authPolicy ? { authPolicy } : {}),
    ...(help ? { help: true } : {}),
  }
}

function isExecutedDirectly(): boolean {
  const selfPath = fileURLToPath(import.meta.url)
  return Boolean(process.argv[1] && process.argv[1] === selfPath)
}

if (isExecutedDirectly()) {
  let cliArgs: ReturnType<typeof parseStudioServerCliArgs>
  try {
    cliArgs = parseStudioServerCliArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`[studio] ${err instanceof Error ? err.message : String(err)}`)
    console.error(formatStudioServerUsage())
    process.exit(1)
  }
  if (cliArgs.help) {
    console.log(formatStudioServerUsage())
    process.exit(0)
  }
  const env = loadEvalEnvironment()
  const telemetry = initLangfuseTelemetry(env)
  const studioStorage = cliArgs.storagePath
    ? createStudioStorage({ storagePath: cliArgs.storagePath })
    : undefined
  const runtime = createSpecOpsStudioRuntime({
    env,
    telemetry,
    defaultQualityMode: 'cost-first',
    ...(studioStorage ? { studioStorage } : {}),
  })
  const procedureRuntime = createSlotFillingProcedureRuntime({
    env,
    telemetry,
    defaultQualityMode: 'cost-first',
    workspaceDirs: runtime.getWorkspaceDirMap(),
    ...(studioStorage ? { studioStorage } : {}),
  })
  const dagRuntime = createProcedureDagRuntime({
    env,
    telemetry,
    defaultQualityMode: 'cost-first',
    workspaceDirs: runtime.getWorkspaceDirMap(),
    ...(studioStorage ? { studioStorage } : {}),
  })
  const studioAuth = createAuthEngineFromCliFlags({
    authEnvVar: cliArgs.authEnv,
    authSecretEnvVar: cliArgs.authSecretEnv,
    authPolicyPath: cliArgs.authPolicy,
    staticTokenSurfaces: ['studio', 'gateway'],
  })
  startStudioHttpServer({
    port: cliArgs.port,
    host: cliArgs.host,
    runtime,
    procedureRuntime,
    dagRuntime,
    ...(studioStorage ? { studioStorage } : {}),
    ...(cliArgs.vaultDir ? { vaultDir: cliArgs.vaultDir } : {}),
    ...(studioAuth ? { auth: studioAuth } : {}),
  })
    .then(({ baseUrl, studioStorage: activeStorage, vault, close }) => {
      console.error(
        `[studio] Listening on ${baseUrl} (langfuse=${env.langfuse.enabled}, persistentStorage=${Boolean(activeStorage?.isPersistent)}, vault=${Boolean(vault)}, auth=${Boolean(studioAuth)}, modelPolicy=cost-first)`,
      )
      let shuttingDown = false
      const shutdown = (signal: string) => {
        if (shuttingDown) return
        shuttingDown = true
        console.error(`[studio] Received ${signal}, shutting down gracefully...`)
        void close()
          .catch((err) => {
            console.error('[studio] Shutdown error:', err)
            process.exitCode = 1
          })
          .finally(() => {
            process.exit(process.exitCode ?? 0)
          })
      }
      process.once('SIGINT', () => shutdown('SIGINT'))
      process.once('SIGTERM', () => shutdown('SIGTERM'))
    })
    .catch((err) => {
      console.error('[studio] Fatal error:', err)
      process.exitCode = 1
    })
}
