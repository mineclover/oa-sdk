/**
 * T-09 (S5): External ACP Agent Delegation Bridge (`@mastra/acp` `AcpAgent` / `createACPTool`).
 *
 * Bridges `ProcedureDagRuntime` (`stageKind: 'agent-delegate'`, `protocol: 'acp-v2'`) and
 * `executeAgentDelegationTransport` to external ACP-compliant agent subprocesses over JSON-RPC 2.0 STDIO.
 *
 * Enforces:
 *   1. `workspacePolicy` non-escalation (`assertWorkspacePolicyNotEscalated`) & `LocalFilesystem`
 *      (`readOnly: true, contained: true` for `read-only` agents) + strict `onPermissionRequest` denial
 *      for non-read tool kinds under `read-only` / `deny-mutations`.
 *   2. Full `defaultClient` forwarding (`sessionUpdate`, `requestPermission`, `readTextFile`,
 *      `writeTextFile`) with attempted mutation capture (`touchedFiles`) prior to delegation.
 *   3. Fail-closed `try/catch/finally` wrapping `acpAgent.generate`, mapping errors/timeouts/
 *      non-`end_turn` stop reasons to structured `AgentDelegationResult`, and disconnecting ephemeral
 *      or failed `ACPConnection` processes.
 *   4. Deterministic validation gates (`completed !== validationPassed`): JSON Schema compliance
 *      (`review-result.schema.json`), `evidence-required`, `read-only` mutation check, and
 *      unsettled `foregroundState` blocking.
 *
 * Guardrails:
 *   - Zero `@langchain/*` imports, zero `execFileSync`, zero `md-meta` file writes.
 */

import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { AcpAgent, createACPTool, type AcpAgentOptions, type Client } from '@mastra/acp'
import { LocalFilesystem, Workspace } from '@mastra/core/workspace'
import {
  assertWorkspacePolicyNotEscalated,
  buildWorkspaceToolsConfigForPolicy,
  compileAgentInstructions,
  validateJsonSchema,
  type CatalogAgentProfileRecord,
  type CatalogWorkflowContractRecord,
  type DelegationValidationGateEvaluator,
  type JsonSchemaObject,
  type LoadedAgentCatalog,
} from './agent-catalog-loader.js'
import {
  attachCredentialToEnv,
  DEFAULT_AUTH_ENV_VAR,
  type AuthCredential,
} from './auth.js'
import {
  assertSafeArtifactIsolationPath,
  type AcpForegroundState,
  type AgentDelegateProtocol,
  type AgentDelegationBridge,
  type AgentDelegationRequest,
  type AgentDelegationResult,
} from './transport-executors.js'

type AcpPermissionHandler = NonNullable<AcpAgentOptions['onPermissionRequest']>
type AcpPermissionRequest = Parameters<AcpPermissionHandler>[0]
type AcpPermissionResponse = Awaited<ReturnType<AcpPermissionHandler>>
type AcpSessionNotification = Parameters<Client['sessionUpdate']>[0]
type AcpWriteTextFileRequest = Parameters<NonNullable<Client['writeTextFile']>>[0]
type AcpReadTextFileRequest = Parameters<NonNullable<Client['readTextFile']>>[0]

export interface AcpExternalAgentEndpointConfig {
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly model?: string
  readonly authMethodId?: string
  /** Optional credential forwarded to the spawned external ACP server via env (`OA_AUTH_TOKEN` by default). */
  readonly authCredential?: AuthCredential | string
  readonly authEnvVar?: string
  readonly persistSession?: boolean
  readonly onPermissionRequest?: AcpAgentOptions['onPermissionRequest']
  readonly createClient?: AcpAgentOptions['createClient']
}

export interface CreateAcpV2DelegationBridgeOptions {
  readonly catalog: LoadedAgentCatalog
  /** Default external ACP executable config used when `agentEndpoints[agentId]` is not provided. */
  readonly defaultEndpoint?: AcpExternalAgentEndpointConfig
  /** Per-agent external ACP executable configs keyed by `agentId` (e.g. `'AGENT-ARCHITECTURE-REVIEWER'`). */
  readonly agentEndpoints?: Readonly<Record<string, AcpExternalAgentEndpointConfig>>
  /** Optional workspace base path override for `LocalFilesystem` enforcement. */
  readonly workspaceBasePath?: string
  /** Optional custom validation gates in addition to `schema-compliance` & `evidence-required`. */
  readonly customValidationGates?: Readonly<Record<string, DelegationValidationGateEvaluator>>
  /** Optional permission decision policy when `session/request_permission` is invoked by the external agent. */
  readonly permissionDecision?: 'auto-approve-read-only' | 'deny-mutations' | 'cancel-all'
  /** Optional input validation mode (`'strip-envelope'` default). */
  readonly validateInput?: 'strip-envelope' | 'strict' | 'off'
  /** Optional bounded retries on transient ACP execution timeouts (default `0`, max `3`). */
  readonly maxTimeoutRetries?: number
  /** Linear backoff base in ms between timeout retries (default `250`). */
  readonly retryBackoffMs?: number
}

export interface AcpV2DelegationBridge extends AgentDelegationBridge {
  readonly protocol: 'acp-v2'
  readonly catalog: LoadedAgentCatalog
  /** Exposes underlying Mastra `createACPTool` for Mastra Agent/Workflow tool binding if needed. */
  createMastraAcpTool(agentId: string): ReturnType<typeof createACPTool>
  dispose(): Promise<void>
}

interface ActiveTurnTracker {
  touchedFiles: string[]
  foregroundState: AcpForegroundState
  explicitForegroundState?: AcpForegroundState
  pendingPermissions: number
}

interface ManagedPersistentAcpSession {
  readonly agent: AcpAgent
  readonly workspace: Workspace<LocalFilesystem>
  readonly tracker: ActiveTurnTracker
}

const VALID_FOREGROUND_STATES = new Set<AcpForegroundState>([
  'idle',
  'running',
  'requires_action',
  'unknown',
])

const READ_ONLY_SAFE_TOOL_KINDS = new Set<string>(['read', 'search'])
const MUTATING_TOOL_KINDS = new Set<string>(['edit', 'delete', 'move', 'execute'])

function buildAcpChildEnv(
  baseEnv: Readonly<Record<string, string>> | undefined,
  credential: AuthCredential | string | undefined,
  envVarName?: string,
): Record<string, string> | undefined {
  if (!baseEnv && !credential) return undefined
  const merged = attachCredentialToEnv(
    baseEnv ?? {},
    credential,
    envVarName ?? DEFAULT_AUTH_ENV_VAR,
  )
  const clean: Record<string, string> = {}
  for (const [k, v] of Object.entries(merged)) {
    if (typeof v === 'string') clean[k] = v
  }
  return Object.keys(clean).length > 0 ? clean : undefined
}

function createTurnTracker(): ActiveTurnTracker {
  return {
    touchedFiles: [],
    foregroundState: 'running',
    pendingPermissions: 0,
  }
}

function resetTurnTracker(tracker: ActiveTurnTracker): void {
  tracker.touchedFiles = []
  tracker.foregroundState = 'running'
  tracker.explicitForegroundState = undefined
  tracker.pendingPermissions = 0
}

function resolveWorkflowForRequest(
  catalog: LoadedAgentCatalog,
  profile: CatalogAgentProfileRecord,
  request: AgentDelegationRequest,
): CatalogWorkflowContractRecord | undefined {
  const inputWorkflowId =
    typeof request.input.workflowId === 'string' ? request.input.workflowId : undefined
  const candidates = [
    inputWorkflowId,
    request.correlation.workflowId,
    ...profile.workflows,
  ].filter((id): id is string => Boolean(id))

  for (const id of candidates) {
    const exact = catalog.workflowsById.get(id)
    if (exact) return exact
  }
  if (profile.workflows.length === 1) {
    return catalog.workflowsById.get(profile.workflows[0]!)
  }
  return undefined
}

function normalizeDelegationInput(
  rawInput: Record<string, unknown>,
  correlationWorkflowId: string,
  inputSchema: JsonSchemaObject,
  mode: 'strip-envelope' | 'strict' | 'off',
): Record<string, unknown> {
  if (mode !== 'strip-envelope') return rawInput
  const declaredProps = inputSchema.properties ?? {}
  if (
    Object.prototype.hasOwnProperty.call(rawInput, 'workflowId') &&
    !Object.prototype.hasOwnProperty.call(declaredProps, 'workflowId') &&
    rawInput.workflowId === correlationWorkflowId
  ) {
    const { workflowId: _ignored, ...rest } = rawInput
    return rest
  }
  return rawInput
}

function parseJsonObjectFromAssistantText(rawText: string): {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: string
} {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { ok: false, error: 'Empty ACP agent response; expected JSON matching outputSchemaRef.' }
  }
  const fencedMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fencedMatch?.[1]?.trim() ?? trimmed
  try {
    return { ok: true, value: JSON.parse(candidate) }
  } catch (err) {
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return { ok: true, value: JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) }
      } catch {
        // fall through
      }
    }
    return {
      ok: false,
      error: `Failed to parse structured JSON output from ACP agent: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

function runDeterministicValidationGates(params: {
  readonly output: unknown
  readonly outputSchema: JsonSchemaObject
  readonly profile: CatalogAgentProfileRecord
  readonly workflow?: CatalogWorkflowContractRecord
  readonly request: AgentDelegationRequest
  readonly touchedFiles: readonly string[]
  readonly customGates?: Readonly<Record<string, DelegationValidationGateEvaluator>>
}): { readonly passed: boolean; readonly diagnostics: readonly string[] } {
  const diagnostics: string[] = []

  if (params.profile.workspacePolicy === 'read-only' && params.touchedFiles.length > 0) {
    diagnostics.push(
      `[workspace-policy] read-only agent '${params.profile.id}' attempted to mutate files: [${params.touchedFiles.join(', ')}]`,
    )
  }

  const schemaCheck = validateJsonSchema(params.outputSchema, params.output)
  if (!schemaCheck.valid) {
    for (const d of schemaCheck.diagnostics) {
      diagnostics.push(`[schema-compliance] ${d}`)
    }
  }

  const gateIds = new Set<string>([
    ...params.profile.validationGates,
    ...(params.workflow?.validationGates ?? []),
    ...params.request.validationGates,
  ])

  for (const gateId of gateIds) {
    if (gateId === 'schema-compliance') {
      continue
    }
    if (gateId === 'evidence-required') {
      const obj =
        params.output !== null && typeof params.output === 'object' && !Array.isArray(params.output)
          ? (params.output as Record<string, unknown>)
          : undefined
      const refs = obj?.evidenceRefs
      if (
        !Array.isArray(refs) ||
        refs.length === 0 ||
        !refs.every((r) => typeof r === 'string' && r.trim().length > 0)
      ) {
        diagnostics.push(
          `[evidence-required] output must include at least one non-empty string in 'evidenceRefs'`,
        )
      }
      continue
    }
    const custom = params.customGates?.[gateId]
    if (custom) {
      const customRes = custom({
        gateId,
        output: params.output,
        outputSchema: params.outputSchema,
        profile: params.profile,
        workflow: params.workflow,
        request: params.request,
      })
      if (!customRes.passed) {
        for (const d of customRes.diagnostics) {
          diagnostics.push(`[${gateId}] ${d}`)
        }
      }
    }
  }

  return {
    passed: diagnostics.length === 0,
    diagnostics,
  }
}

function buildDeniedPermissionResponse(req: AcpPermissionRequest): AcpPermissionResponse {
  const rejectOption = req.options.find(
    (opt) => opt.kind === 'reject_once' || opt.kind === 'reject_always',
  )
  if (rejectOption) {
    return {
      outcome: {
        outcome: 'selected',
        optionId: rejectOption.optionId,
      },
    }
  }
  return { outcome: { outcome: 'cancelled' } }
}

function buildPolicyEnforcedPermissionHandler(params: {
  readonly profile: CatalogAgentProfileRecord
  readonly permissionDecision?: 'auto-approve-read-only' | 'deny-mutations' | 'cancel-all'
  readonly customHandler?: AcpAgentOptions['onPermissionRequest']
}): AcpPermissionHandler {
  const { profile, permissionDecision, customHandler } = params

  return async (req: AcpPermissionRequest): Promise<AcpPermissionResponse> => {
    if (permissionDecision === 'cancel-all') {
      return { outcome: { outcome: 'cancelled' } }
    }

    const kind = req.toolCall?.kind ?? undefined
    const isReadOnlySafe = kind !== undefined && READ_ONLY_SAFE_TOOL_KINDS.has(kind)
    const isReadOnlyPolicy = profile.workspacePolicy === 'read-only'
    const denyMutations = isReadOnlyPolicy || permissionDecision === 'deny-mutations'

    if (customHandler) {
      const customOutcome = await customHandler(req)
      if (isReadOnlyPolicy && !isReadOnlySafe && customOutcome.outcome.outcome === 'selected') {
        const chosenOption = req.options.find(
          (opt) => opt.optionId === (customOutcome.outcome as { optionId?: string }).optionId,
        )
        const isAllowOption =
          chosenOption?.kind === 'allow_once' || chosenOption?.kind === 'allow_always'
        if (isAllowOption && (!kind || MUTATING_TOOL_KINDS.has(kind))) {
          return buildDeniedPermissionResponse(req)
        }
      }
      return customOutcome
    }

    if (denyMutations && !isReadOnlySafe) {
      return buildDeniedPermissionResponse(req)
    }

    const allowOption =
      req.options.find((opt) => opt.kind === 'allow_once') ??
      req.options.find((opt) => opt.kind === 'allow_always') ??
      req.options[0]

    if (!allowOption) {
      return { outcome: { outcome: 'cancelled' } }
    }
    return {
      outcome: {
        outcome: 'selected',
        optionId: allowOption.optionId,
      },
    }
  }
}

function createPolicyEnforcedWorkspace(params: {
  readonly profile: CatalogAgentProfileRecord
  readonly basePath: string
}): Workspace<LocalFilesystem> {
  const safeBasePath =
    params.profile.workspacePolicy === 'isolated-write'
      ? assertSafeArtifactIsolationPath(params.basePath)
      : resolve(params.basePath)

  const filesystem = new LocalFilesystem({
    id: `acp-fs:${params.profile.id}`,
    basePath: safeBasePath,
    readOnly: params.profile.workspacePolicy === 'read-only',
    contained: true,
  })

  return new Workspace({
    id: `acp-ws:${params.profile.id}`,
    name: `${params.profile.id} ACP Workspace (${params.profile.workspacePolicy})`,
    filesystem,
    tools: buildWorkspaceToolsConfigForPolicy(params.profile.workspacePolicy),
  })
}

function createTrackedAcpClient(params: {
  readonly defaultClient: Client
  readonly tracker: ActiveTurnTracker
  readonly customCreateClient?: AcpAgentOptions['createClient']
}): Client {
  const { defaultClient, tracker, customCreateClient } = params

  const boundSessionUpdate = defaultClient.sessionUpdate.bind(defaultClient)
  const boundRequestPermission = defaultClient.requestPermission.bind(defaultClient)
  const boundReadTextFile = defaultClient.readTextFile?.bind(defaultClient)
  const boundWriteTextFile = defaultClient.writeTextFile?.bind(defaultClient)

  const trackedBaseClient: Client = {
    async sessionUpdate(notification: AcpSessionNotification): Promise<void> {
      const update = notification.update as {
        sessionUpdate?: string
        status?: string
        _meta?: Record<string, unknown> | null
      }
      const metaState = update._meta?.foregroundState
      if (
        typeof metaState === 'string' &&
        VALID_FOREGROUND_STATES.has(metaState as AcpForegroundState)
      ) {
        const typedState = metaState as AcpForegroundState
        tracker.foregroundState = typedState
        tracker.explicitForegroundState = typedState
      } else if (
        update.sessionUpdate === 'agent_message_chunk' ||
        update.sessionUpdate === 'agent_thought_chunk' ||
        update.sessionUpdate === 'plan' ||
        update.sessionUpdate === 'tool_call' ||
        (update.sessionUpdate === 'tool_call_update' &&
          (update.status === 'pending' || update.status === 'in_progress'))
      ) {
        if (tracker.explicitForegroundState === undefined && tracker.pendingPermissions === 0) {
          tracker.foregroundState = 'running'
        }
      }
      await boundSessionUpdate(notification)
    },

    async requestPermission(request: AcpPermissionRequest): Promise<AcpPermissionResponse> {
      tracker.pendingPermissions += 1
      tracker.foregroundState = 'requires_action'
      try {
        return await boundRequestPermission(request)
      } finally {
        tracker.pendingPermissions = Math.max(0, tracker.pendingPermissions - 1)
        if (tracker.pendingPermissions === 0 && tracker.explicitForegroundState === undefined) {
          tracker.foregroundState = 'running'
        }
      }
    },

    ...(boundReadTextFile
      ? {
          async readTextFile(readParams: AcpReadTextFileRequest) {
            return await boundReadTextFile(readParams)
          },
        }
      : {}),

    async writeTextFile(writeParams: AcpWriteTextFileRequest) {
      if (!tracker.touchedFiles.includes(writeParams.path)) {
        tracker.touchedFiles.push(writeParams.path)
      }
      if (!boundWriteTextFile) {
        throw new Error(`ACP defaultClient does not implement writeTextFile for '${writeParams.path}'`)
      }
      return await boundWriteTextFile(writeParams)
    },
  }

  if (!customCreateClient) {
    return trackedBaseClient
  }

  const customClient = customCreateClient(trackedBaseClient)
  const customSessionUpdate = customClient.sessionUpdate.bind(customClient)
  const customRequestPermission = customClient.requestPermission.bind(customClient)
  const customReadTextFile = customClient.readTextFile?.bind(customClient)
  const customWriteTextFile = customClient.writeTextFile?.bind(customClient)

  return {
    ...customClient,
    async sessionUpdate(notification: AcpSessionNotification): Promise<void> {
      await customSessionUpdate(notification)
    },
    async requestPermission(request: AcpPermissionRequest): Promise<AcpPermissionResponse> {
      return await customRequestPermission(request)
    },
    ...(customReadTextFile
      ? {
          async readTextFile(readParams: AcpReadTextFileRequest) {
            return await customReadTextFile(readParams)
          },
        }
      : boundReadTextFile
        ? {
            async readTextFile(readParams: AcpReadTextFileRequest) {
              return await trackedBaseClient.readTextFile!(readParams)
            },
          }
        : {}),
    async writeTextFile(writeParams: AcpWriteTextFileRequest) {
      if (!tracker.touchedFiles.includes(writeParams.path)) {
        tracker.touchedFiles.push(writeParams.path)
      }
      if (!customWriteTextFile) {
        return await trackedBaseClient.writeTextFile!(writeParams)
      }
      return await customWriteTextFile(writeParams)
    },
  }
}

function buildCompiledInstructionsForProfile(
  catalog: LoadedAgentCatalog,
  profile: CatalogAgentProfileRecord,
): string {
  const skills = profile.skills
    .map((id) => catalog.skillsById.get(id))
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
  const workflows = profile.workflows
    .map((id) => catalog.workflowsById.get(id))
    .filter((w): w is NonNullable<typeof w> => Boolean(w))
  return compileAgentInstructions(profile, skills, workflows)
}

/**
 * Creates an `acp-v2` `AgentDelegationBridge` powered by `@mastra/acp` (`AcpAgent`) and
 * policy-enforced `@mastra/core/workspace` (`LocalFilesystem`).
 */
export function createAcpV2DelegationBridge(
  options: CreateAcpV2DelegationBridgeOptions,
): AcpV2DelegationBridge {
  const validateInputMode = options.validateInput ?? 'strip-envelope'
  const persistentSessions = new Map<string, ManagedPersistentAcpSession>()
  const sessionTurnLocks = new Map<string, Promise<void>>()
  const activeAbortControllers = new Set<AbortController>()
  const activeEphemeralSessions = new Set<ManagedPersistentAcpSession>()
  const activeRetryTimers = new Set<() => void>()
  const toolWorkspaces: Array<Workspace<LocalFilesystem>> = []
  let disposed = false

  const withPersistentSessionLock = async <T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prev = sessionTurnLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((res) => {
      release = res
    })
    sessionTurnLocks.set(key, current)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (sessionTurnLocks.get(key) === current) {
        sessionTurnLocks.delete(key)
      }
    }
  }

  const resolveEndpoint = (agentId: string): AcpExternalAgentEndpointConfig | undefined =>
    options.agentEndpoints?.[agentId] ?? options.defaultEndpoint

  const createMastraAcpTool: AcpV2DelegationBridge['createMastraAcpTool'] = (agentId: string) => {
    const profile = options.catalog.agentsById.get(agentId)
    if (!profile) {
      throw new Error(
        `Unknown agentId '${agentId}' in loaded agent-catalog '${options.catalog.catalogDir}'.`,
      )
    }
    const endpoint = resolveEndpoint(profile.id)
    if (!endpoint) {
      throw new Error(`No ACP endpoint configured for agentId '${profile.id}'.`)
    }
    const basePath = resolve(
      options.workspaceBasePath ?? endpoint.cwd ?? options.catalog.catalogDir,
    )
    const workspace = createPolicyEnforcedWorkspace({ profile, basePath })
    toolWorkspaces.push(workspace)
    const tracker = createTurnTracker()
    const onPermissionRequest = buildPolicyEnforcedPermissionHandler({
      profile,
      permissionDecision: options.permissionDecision,
      customHandler: endpoint.onPermissionRequest,
    })

    const toolEnv = buildAcpChildEnv(endpoint.env, endpoint.authCredential, endpoint.authEnvVar)
    return createACPTool({
      id: `acp-${profile.id}`,
      description: `Delegate task to external ACP agent ${profile.id} (${profile.name})`,
      command: endpoint.command,
      ...(endpoint.args ? { args: [...endpoint.args] } : {}),
      cwd: endpoint.cwd ?? basePath,
      ...(toolEnv ? { env: toolEnv } : {}),
      ...(endpoint.model ? { model: endpoint.model } : {}),
      ...(endpoint.authMethodId ? { authMethodId: endpoint.authMethodId } : {}),
      persistSession: endpoint.persistSession ?? profile.sessionMode === 'persistent',
      workspace,
      onPermissionRequest,
      createClient: (defaultClient) =>
        createTrackedAcpClient({
          defaultClient,
          tracker,
          customCreateClient: endpoint.createClient,
        }),
    })
  }

  const delegate: AcpV2DelegationBridge['delegate'] = async (
    request: AgentDelegationRequest,
  ): Promise<AgentDelegationResult> => {
    if (request.protocol !== 'acp-v2') {
      const reason = `AcpV2DelegationBridge rejected protocol '${request.protocol}' (expected 'acp-v2').`
      return {
        completed: false,
        validationPassed: false,
        passed: false,
        agentId: request.agentId,
        protocol: request.protocol,
        foregroundState: 'idle',
        validationDiagnostics: [`[protocol] ${reason}`],
        failureReason: reason,
      }
    }

    const profile = options.catalog.agentsById.get(request.agentId)
    if (!profile) {
      const reason = `Unknown agent '${request.agentId}' in loaded agent-catalog.`
      return {
        completed: false,
        validationPassed: false,
        passed: false,
        agentId: request.agentId,
        protocol: 'acp-v2',
        foregroundState: 'idle',
        validationDiagnostics: [`[catalog] ${reason}`],
        failureReason: reason,
      }
    }

    try {
      assertWorkspacePolicyNotEscalated(
        profile.id,
        profile.workspacePolicy,
        request.workspacePolicy,
      )
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      return {
        completed: false,
        validationPassed: false,
        passed: false,
        agentId: profile.id,
        protocol: 'acp-v2',
        foregroundState: 'idle',
        validationDiagnostics: [`[workspace-policy] ${reason}`],
        failureReason: reason,
      }
    }

    const endpoint = resolveEndpoint(profile.id)
    if (!endpoint) {
      const reason = `No external ACP endpoint configured for agent '${profile.id}'.`
      return {
        completed: false,
        validationPassed: false,
        passed: false,
        agentId: profile.id,
        protocol: 'acp-v2',
        foregroundState: 'idle',
        validationDiagnostics: [`[acp-endpoint] ${reason}`],
        failureReason: reason,
      }
    }

    const workflow = resolveWorkflowForRequest(options.catalog, profile, request)
    const inputSchema = workflow?.inputSchemaRef?.schema ?? profile.inputSchemaRef.schema
    const outputSchema = workflow?.outputSchemaRef?.schema ?? profile.outputSchemaRef.schema

    const normalizedInput = normalizeDelegationInput(
      request.input,
      request.correlation.workflowId,
      inputSchema,
      validateInputMode,
    )

    if (validateInputMode !== 'off') {
      const inputCheck = validateJsonSchema(inputSchema, normalizedInput)
      if (!inputCheck.valid) {
        const diagnostics = inputCheck.diagnostics.map((d) => `[input-schema] ${d}`)
        return {
          completed: false,
          validationPassed: false,
          passed: false,
          agentId: profile.id,
          protocol: 'acp-v2',
          foregroundState: 'idle',
          validationDiagnostics: diagnostics,
          failureReason: `Input schema validation failed: ${diagnostics.join('; ')}`,
        }
      }
    }

    const basePath = resolve(
      options.workspaceBasePath ?? endpoint.cwd ?? options.catalog.catalogDir,
    )
    const persistSession =
      endpoint.persistSession ?? request.sessionMode === 'persistent'
    const sessionKey =
      request.sessionMode === 'persistent'
        ? `${profile.id}:${request.correlation.processId || request.correlation.runId}`
        : `${profile.id}:ephemeral:${randomUUID().slice(0, 8)}`

    const compiledInstructions = buildCompiledInstructionsForProfile(options.catalog, profile)
    const promptPayload = JSON.stringify(
      {
        agentId: profile.id,
        workflowId: workflow?.id ?? request.correlation.workflowId,
        correlation: request.correlation,
        workspacePolicy: profile.workspacePolicy,
        input: normalizedInput,
      },
      null,
      2,
    )
    const promptText = `Execute your assigned task and reply ONLY with JSON matching your output schema.\n\n${promptPayload}`

    const timeoutMs = request.timeoutMs ?? 120_000
    const maxTimeoutRetries = Math.min(3, Math.max(0, Math.floor(options.maxTimeoutRetries ?? 0)))
    const retryBackoffMs = Math.max(0, Math.floor(options.retryBackoffMs ?? 250))

    const executeTurn = async (): Promise<AgentDelegationResult> => {
      for (let attempt = 0; attempt <= maxTimeoutRetries; attempt += 1) {
        if (disposed) {
          const reason = `AcpV2DelegationBridge was disposed before executing '${profile.id}'.`
          return {
            completed: false,
            validationPassed: false,
            passed: false,
            agentId: profile.id,
            protocol: 'acp-v2',
            foregroundState: 'idle',
            validationDiagnostics: [`[acp-execution] ${reason}`],
            failureReason: reason,
          }
        }

        let managedSession = persistSession ? persistentSessions.get(sessionKey) : undefined
        let isEphemeralTracked = false
        if (!managedSession) {
          const workspace = createPolicyEnforcedWorkspace({ profile, basePath })
          await workspace.init()
          const tracker = createTurnTracker()
          const onPermissionRequest = buildPolicyEnforcedPermissionHandler({
            profile,
            permissionDecision: options.permissionDecision,
            customHandler: endpoint.onPermissionRequest,
          })

          const childEnv = buildAcpChildEnv(
            endpoint.env,
            request.authCredential ?? endpoint.authCredential,
            endpoint.authEnvVar,
          )
          const agent = new AcpAgent({
            id: profile.id,
            name: profile.name,
            description: `ACP v2 external bridge for ${profile.id}`,
            command: endpoint.command,
            ...(endpoint.args ? { args: [...endpoint.args] } : {}),
            cwd: endpoint.cwd ?? basePath,
            ...(childEnv ? { env: childEnv } : {}),
            ...(endpoint.model ? { model: endpoint.model } : {}),
            ...(endpoint.authMethodId ? { authMethodId: endpoint.authMethodId } : {}),
            persistSession,
            workspace,
            onPermissionRequest,
            createClient: (defaultClient) =>
              createTrackedAcpClient({
                defaultClient,
                tracker,
                customCreateClient: endpoint.createClient,
              }),
          })

          managedSession = { agent, workspace, tracker }
          if (persistSession) {
            persistentSessions.set(sessionKey, managedSession)
          } else {
            activeEphemeralSessions.add(managedSession)
            isEphemeralTracked = true
          }
        } else {
          resetTurnTracker(managedSession.tracker)
        }

        const { agent: acpAgent, workspace, tracker } = managedSession
        const abortController = new AbortController()
        activeAbortControllers.add(abortController)
        let timer: ReturnType<typeof setTimeout> | undefined
        let hardTimer: ReturnType<typeof setTimeout> | undefined
        const hardTimeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const timeoutErr = new Error(`ACP delegation timed out after ${timeoutMs}ms`)
            abortController.abort(timeoutErr)
            const graceMs = Math.min(250, Math.max(50, timeoutMs))
            hardTimer = setTimeout(() => {
              try {
                acpAgent.connection.disconnect()
              } catch {
                // ignore disconnect errors on hung agent
              }
              reject(timeoutErr)
            }, graceMs)
          }, timeoutMs)
        })

        let executionFailed = false
        let capturedSessionId: string | undefined
        let shouldRetryAfterTimeout = false

        try {
          const generatePromise = acpAgent.generate(promptText, {
            instructions: compiledInstructions,
            abortSignal: abortController.signal,
          })
          generatePromise.catch(() => void 0)
          const genResult = await Promise.race([generatePromise, hardTimeoutPromise])
          capturedSessionId = acpAgent.connection.sessionId

          const touchedFiles = [...tracker.touchedFiles]
          const foregroundState: AcpForegroundState =
            tracker.explicitForegroundState !== undefined
              ? tracker.explicitForegroundState
              : tracker.pendingPermissions > 0
                ? 'requires_action'
                : 'idle'

          const parsed = parseJsonObjectFromAssistantText(genResult.text)
          const outputForGates = parsed.ok ? parsed.value : genResult.text
          const gateResult = runDeterministicValidationGates({
            output: outputForGates,
            outputSchema,
            profile,
            workflow,
            request,
            touchedFiles,
            customGates: options.customValidationGates,
          })

          const diagnostics = parsed.ok
            ? gateResult.diagnostics
            : [`[schema-compliance] ${parsed.error}`, ...gateResult.diagnostics]
          const validationPassed = parsed.ok && gateResult.passed
          const settledState = foregroundState === 'idle'
          const passed = validationPassed && settledState

          const failureReason = passed
            ? undefined
            : !settledState
              ? `ACP agent '${profile.id}' ended in unsettled foregroundState='${foregroundState}'.`
              : `Deterministic output validation failed: ${diagnostics.join('; ')}`

          return {
            completed: true,
            validationPassed,
            passed,
            agentId: profile.id,
            protocol: 'acp-v2',
            ...(capturedSessionId ? { sessionId: capturedSessionId } : {}),
            foregroundState,
            output: outputForGates,
            ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
            ...(diagnostics.length > 0 ? { validationDiagnostics: diagnostics } : {}),
            ...(failureReason ? { failureReason } : {}),
          }
        } catch (err) {
          executionFailed = true
          capturedSessionId = capturedSessionId ?? acpAgent.connection.sessionId
          const message = err instanceof Error ? err.message : String(err)
          const isTimeoutOrAborted =
            abortController.signal.aborted || /abort|timed out|timeout/i.test(message)

          if (!disposed && isTimeoutOrAborted && attempt < maxTimeoutRetries) {
            shouldRetryAfterTimeout = true
          } else {
            const foregroundState: AcpForegroundState = isTimeoutOrAborted ? 'unknown' : 'idle'
            const touchedFiles = [...tracker.touchedFiles]
            const diagnostics = [`[acp-execution] ${message}`]
            if (maxTimeoutRetries > 0 && isTimeoutOrAborted) {
              diagnostics.push(
                `[acp-retry] exhausted ${maxTimeoutRetries + 1} timeout attempt(s) (timeoutMs=${timeoutMs})`,
              )
            }
            if (profile.workspacePolicy === 'read-only' && touchedFiles.length > 0) {
              diagnostics.push(
                `[workspace-policy] read-only agent '${profile.id}' attempted to mutate files: [${touchedFiles.join(', ')}]`,
              )
            }

            return {
              completed: false,
              validationPassed: false,
              passed: false,
              agentId: profile.id,
              protocol: 'acp-v2',
              ...(capturedSessionId ? { sessionId: capturedSessionId } : {}),
              foregroundState,
              ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
              validationDiagnostics: diagnostics,
              failureReason: message,
            }
          }
        } finally {
          activeAbortControllers.delete(abortController)
          if (timer) clearTimeout(timer)
          if (hardTimer) clearTimeout(hardTimer)
          if (isEphemeralTracked) {
            activeEphemeralSessions.delete(managedSession)
          }
          if (request.sessionMode === 'ephemeral' || !persistSession || executionFailed || disposed) {
            persistentSessions.delete(sessionKey)
            try {
              acpAgent.connection.disconnect()
            } catch {
              // ignore disconnect errors during cleanup
            }
            try {
              await workspace.destroy()
            } catch {
              // ignore workspace destroy errors during cleanup
            }
          }
        }

        if (shouldRetryAfterTimeout && !disposed && retryBackoffMs > 0) {
          await new Promise<void>((resolveDelay) => {
            const cancel = () => {
              clearTimeout(delayTimer)
              activeRetryTimers.delete(cancel)
              resolveDelay()
            }
            const delayTimer = setTimeout(cancel, retryBackoffMs * (attempt + 1))
            activeRetryTimers.add(cancel)
          })
        }
      }

      // Unreachable defensive fallback
      return {
        completed: false,
        validationPassed: false,
        passed: false,
        agentId: profile.id,
        protocol: 'acp-v2',
        foregroundState: 'unknown',
        validationDiagnostics: ['[acp-execution] ACP delegation exited retry loop unexpectedly'],
        failureReason: 'ACP delegation exited retry loop unexpectedly',
      }
    }

    return persistSession
      ? await withPersistentSessionLock(sessionKey, executeTurn)
      : await executeTurn()
  }

  const dispose = async (): Promise<void> => {
    disposed = true
    for (const cancel of [...activeRetryTimers]) {
      cancel()
    }
    for (const ac of [...activeAbortControllers]) {
      ac.abort(new Error('AcpV2DelegationBridge disposed'))
    }
    const sessions = [...persistentSessions.values(), ...activeEphemeralSessions.values()]
    persistentSessions.clear()
    activeEphemeralSessions.clear()
    for (const session of sessions) {
      try {
        session.agent.connection.disconnect()
      } catch {
        // ignore disconnect errors
      }
      try {
        await session.workspace.destroy()
      } catch {
        // ignore workspace destroy errors
      }
    }
    const workspacesToDestroy = toolWorkspaces.splice(0, toolWorkspaces.length)
    for (const ws of workspacesToDestroy) {
      try {
        await ws.destroy()
      } catch {
        // ignore workspace destroy errors
      }
    }
  }

  return {
    protocol: 'acp-v2',
    catalog: options.catalog,
    delegate,
    createMastraAcpTool,
    dispose,
  }
}

/**
 * Composes multiple protocol-specific bridges (e.g. `mastra-local` + `acp-v2`) into a single
 * `AgentDelegationBridge` for multi-stage DAGs with mixed `agentDelegateSpec.protocol` stages.
 */
export function createCompositeAgentDelegationBridge(
  bridges: Partial<Record<AgentDelegateProtocol, AgentDelegationBridge>>,
): AgentDelegationBridge {
  return {
    async delegate(request: AgentDelegationRequest): Promise<AgentDelegationResult> {
      const bridge = bridges[request.protocol]
      if (!bridge) {
        const reason = `No delegation bridge registered for protocol '${request.protocol}'.`
        return {
          completed: false,
          validationPassed: false,
          passed: false,
          agentId: request.agentId,
          protocol: request.protocol,
          foregroundState: 'idle',
          validationDiagnostics: [`[protocol] ${reason}`],
          failureReason: reason,
        }
      }
      const res = await bridge.delegate(request)
      const settledState =
        res.foregroundState === undefined || res.foregroundState === 'idle'
      return {
        ...res,
        passed: res.passed ?? Boolean(res.completed && res.validationPassed && settledState),
      }
    },
  }
}
