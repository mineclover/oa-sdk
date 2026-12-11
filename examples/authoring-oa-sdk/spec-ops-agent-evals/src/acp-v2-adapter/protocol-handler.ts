/**
 * T-08: ACP v2 Protocol Handler & Non-Blocking Bidirectional JSON-RPC 2.0 STDIO Server.
 *
 * Enforces all 4 semantic invariants:
 *   1. Input acceptance != message insertion completion (3-part barrier: `sendSignal().accepted`,
 *      `message_start` for `signal`/`user`, and `storage.getStore('memory').saveMessages(...)`,
 *      plus two-phase failure test seam).
 *   2. Cancel receipt != execution termination (`cancelRequestedAt` marked immediately while
 *      `foregroundState` remains `'running'` until `agent_end` + `abortSettled({ untilIdle: true })`).
 *   3. ACP capability != security isolation + thread restoration != active run restoration.
 *   4. Completion != validation pass (`completed !== validationPassed` via deterministic JSON
 *      Schema + `validationGates` + `read-only` mutation check).
 *
 * Concurrency:
 *   - Per-`sessionId` turn serialization (NO global FIFO queue across `initialize`,
 *     `session/new`, `session/resume`, `session/close`, `session/cancel`, outbound
 *     `session/request_permission` responses, or independent sessions).
 */

import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { MastraDBMessage } from '@mastra/core/agent'
import type { AgentControllerEvent } from '@mastra/core/agent-controller'
import { createSignal } from '@mastra/core/signals'
import { InMemoryStore, type MastraCompositeStore } from '@mastra/core/storage'
import {
  validateJsonSchema,
  WorkspacePolicyViolationError,
  type DelegationValidationGateEvaluator,
  type JsonSchemaObject,
} from '../agent-catalog-loader.js'
import { createAgentBindingRegistry } from '../mastra-mcp-gateway.js'
import {
  extractAndStripJsonRpcCredential,
  hasScope,
  type AuthAcpOperation,
  type AuthCredential,
  type AuthPrincipal,
} from '../auth.js'
import { AcpEntityReplayManager } from './entity-replay-manager.js'
import { mapControllerEventToAcpUpdates } from './event-mapper.js'
import { AcpPermissionBridge } from './permission-bridge.js'
import { AcpSessionMapper, type AcpManagedSession } from './session-mapper.js'
import {
  ACP_SDK_PROTOCOL_VERSION,
  ACP_V2_PREVIEW_VERSION,
  type AcpBeforeMessageInsertContext,
  type AcpBeforeMessageInsertHook,
  type AcpCancelParams,
  type AcpCloseSessionParams,
  type AcpContentBlock,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpNewSessionParams,
  type AcpNewSessionResult,
  type AcpPromptDispatchStage,
  type AcpPromptParams,
  type AcpPromptResult,
  type AcpResumeResult,
  type AcpResumeSessionParams,
  type AcpSessionNotification,
  type AcpV2Adapter,
  type CreateAcpV2AdapterOptions,
  type JsonRpcRequestMessage,
  type JsonRpcResponseMessage,
  type RunningAcpV2StdioServer,
  type StartAcpV2StdioServerOptions,
} from './types.js'

export class AcpJsonRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'AcpJsonRpcError'
    this.code = code
    this.data = data
  }
}

function extractPromptText(prompt: AcpPromptParams['prompt']): string {
  if (typeof prompt === 'string') {
    return prompt
  }
  if (!Array.isArray(prompt)) {
    throw new AcpJsonRpcError(-32602, 'session/prompt requires a string or content block array.')
  }
  const segments: string[] = []
  for (const block of prompt as readonly AcpContentBlock[]) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      segments.push(block.text)
    } else if (
      block.type === 'resource' &&
      block.resource &&
      typeof block.resource.text === 'string'
    ) {
      segments.push(block.resource.text)
    }
  }
  return segments.join('\n')
}

function parseJsonObjectFromAssistantText(rawText: string): {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: string
} {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { ok: false, error: 'Empty agent response; expected JSON matching outputSchemaRef.' }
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
      error: `Failed to parse structured JSON output: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

function runPromptValidationGates(params: {
  readonly managed: AcpManagedSession
  readonly output: unknown
  readonly outputSchema: JsonSchemaObject
  readonly touchedFiles: readonly string[]
  readonly customGates?: Readonly<Record<string, DelegationValidationGateEvaluator>>
}): readonly string[] {
  const diagnostics: string[] = []
  const { managed, output, outputSchema, touchedFiles, customGates } = params

  if (managed.workspacePolicy === 'read-only' && touchedFiles.length > 0) {
    diagnostics.push(
      `[workspace-policy] read-only agent '${managed.agentId}' attempted to mutate files: [${touchedFiles.join(', ')}]`,
    )
  }

  const schemaCheck = validateJsonSchema(outputSchema, output)
  if (!schemaCheck.valid) {
    for (const d of schemaCheck.diagnostics) {
      diagnostics.push(`[schema-compliance] ${d}`)
    }
  }

  for (const gateId of managed.target.validationGates) {
    if (gateId === 'schema-compliance') continue
    if (gateId === 'evidence-required') {
      const obj =
        output !== null && typeof output === 'object' && !Array.isArray(output)
          ? (output as Record<string, unknown>)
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
    const custom = customGates?.[gateId]
    if (custom) {
      const profile = managed.runtime.profile
      const res = custom({
        gateId,
        output,
        outputSchema,
        profile,
        request: {
          agentId: managed.agentId,
          protocol: 'acp-v2',
          sessionMode: managed.sessionMode,
          workspacePolicy: managed.workspacePolicy,
          correlation: {
            runId: managed.activeRunId ?? managed.sessionId,
            workflowId: managed.workflowId ?? 'acp-v2',
            processId: managed.sessionId,
          },
          input: {},
          validationGates: managed.target.validationGates,
        },
      })
      if (!res.passed) {
        for (const d of res.diagnostics) {
          diagnostics.push(`[${gateId}] ${d}`)
        }
      }
    }
  }

  return diagnostics
}

export function createAcpV2Adapter(options: CreateAcpV2AdapterOptions): AcpV2Adapter {
  const registry = options.registry ?? createAgentBindingRegistry(options.catalog)
  const storage: MastraCompositeStore = options.storage ?? new InMemoryStore()
  const replayManager = new AcpEntityReplayManager()
  const permissionBridge = new AcpPermissionBridge()
  const sessionMapper = new AcpSessionMapper(options, registry, storage, replayManager)

  const sessionTurnLocks = new Map<string, Promise<void>>()
  const sessionOwners = new Map<string, string>()
  let storageInitialized = false
  let storageInitPromise: Promise<void> | null = null

  const authEngine = options.auth
  const defaultSessionCredential: AuthCredential | null =
    typeof options.sessionCredential === 'string'
      ? options.sessionCredential.trim()
        ? {
            scheme: options.sessionCredential.trim().startsWith('oa1.') ? 'signed-token' : 'env',
            token: options.sessionCredential.trim(),
            source: 'acp:session-env',
          }
        : null
      : options.sessionCredential ?? null
  let initializedPrincipal: AuthPrincipal | undefined

  const enforceAcpAuth = async (params: {
    readonly operation: AuthAcpOperation
    readonly requiredScopes: readonly string[]
    readonly rawParams: unknown
    readonly agentId?: string
    readonly workspacePolicy?: 'read-only' | 'isolated-write' | 'workspace-write'
    readonly sessionId?: string
    readonly rememberPrincipal?: boolean
  }): Promise<{
    readonly sanitizedParams: Record<string, unknown>
    readonly principal?: AuthPrincipal
  }> => {
    const { credential: rpcCred, sanitizedParams } = extractAndStripJsonRpcCredential(
      params.rawParams,
    )
    if (!authEngine) {
      return { sanitizedParams }
    }
    const authReq = {
      surface: 'acp' as const,
      action: `acp:${params.operation}`,
      requiredScopes: params.requiredScopes,
      ...(params.agentId ? { resource: `acp:agent:${params.agentId}` } : {}),
      acp: {
        operation: params.operation,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        ...(params.workspacePolicy ? { workspacePolicy: params.workspacePolicy } : {}),
      },
    }
    const decision =
      !rpcCred && initializedPrincipal
        ? await authEngine.authorizePrincipal(initializedPrincipal, authReq)
        : await authEngine.authenticateAndAuthorize(
            rpcCred ?? defaultSessionCredential,
            authReq,
          )
    if (!decision.allowed || !decision.principal) {
      throw new AcpJsonRpcError(
        decision.jsonRpcCode ?? (decision.httpStatus === 401 ? -32001 : -32003),
        decision.reason ?? `ACP operation '${params.operation}' denied.`,
        {
          code: decision.code ?? (decision.httpStatus === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN'),
          surface: 'acp',
          operation: params.operation,
        },
      )
    }
    if (params.rememberPrincipal) {
      initializedPrincipal = decision.principal
    }
    if (params.sessionId) {
      const ownerId = sessionOwners.get(params.sessionId)
      if (
        ownerId &&
        ownerId !== decision.principal.id &&
        !hasScope(decision.principal.scopes, 'acp:admin')
      ) {
        throw new AcpJsonRpcError(
          -32003,
          `Principal '${decision.principal.id}' does not own ACP session '${params.sessionId}'.`,
          { code: 'SESSION_OWNER_MISMATCH', surface: 'acp', sessionId: params.sessionId },
        )
      }
    }
    return { sanitizedParams, principal: decision.principal }
  }

  let onBeforeMessageInsertHook: AcpBeforeMessageInsertHook | undefined =
    options.onBeforeMessageInsert
  let promptDispatchStageHook: CreateAcpV2AdapterOptions['promptDispatchStage'] =
    options.promptDispatchStage

  const ensureStorageInit = async (): Promise<void> => {
    if (storageInitialized) return
    if (!storageInitPromise) {
      storageInitPromise = Promise.resolve(storage.init())
        .then(() => {
          storageInitialized = true
        })
        .catch((err) => {
          storageInitPromise = null
          throw err
        })
    }
    await storageInitPromise
  }

  const withSessionTurnLock = async <T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = sessionTurnLocks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    sessionTurnLocks.set(sessionId, current)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (sessionTurnLocks.get(sessionId) === current) {
        sessionTurnLocks.delete(sessionId)
      }
    }
  }

  const emitNotification = (
    managed: AcpManagedSession,
    notification: AcpSessionNotification,
  ): void => {
    replayManager.recordSessionNotification(managed.sessionId, managed.threadId, notification)
    if (options.sendClientNotification) {
      void options.sendClientNotification('session/update', notification).catch((err) => {
        options.logError?.(
          `[acp-v2] failed to emit session/update: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    }
  }

  const emitForegroundStateUpdate = (
    managed: AcpManagedSession,
    state: AcpManagedSession['foregroundState'],
    extraMeta?: Record<string, unknown>,
  ): void => {
    managed.foregroundState = state
    managed.updatedAt = new Date().toISOString()
    emitNotification(managed, {
      sessionId: managed.sessionId,
      update: {
        sessionUpdate: 'session_info_update',
        updatedAt: managed.updatedAt,
        _meta: {
          foregroundState: state,
          ...extraMeta,
        },
      },
    })
  }

  const runDispatchHooks = async (
    stage: AcpPromptDispatchStage,
    ctx: AcpBeforeMessageInsertContext,
  ): Promise<void> => {
    if (onBeforeMessageInsertHook) {
      await onBeforeMessageInsertHook(ctx)
    }
    if (promptDispatchStageHook) {
      await promptDispatchStageHook(stage, ctx)
    }
  }

  const initialize = async (params: AcpInitializeParams = {}): Promise<AcpInitializeResult> => {
    const { sanitizedParams } = await enforceAcpAuth({
      operation: 'initialize',
      requiredScopes: ['acp:initialize'],
      rawParams: params,
      rememberPrincipal: true,
    })
    const cleanParams = sanitizedParams as AcpInitializeParams
    await ensureStorageInit()
    if (cleanParams.clientCapabilities) {
      sessionMapper.clientCapabilities = cleanParams.clientCapabilities
    }
    const negotiatedVersion =
      cleanParams.protocolVersion === ACP_SDK_PROTOCOL_VERSION
        ? ACP_SDK_PROTOCOL_VERSION
        : ACP_V2_PREVIEW_VERSION

    return {
      protocolVersion: negotiatedVersion,
      agentCapabilities: {
        loadSession: false,
        sessionCapabilities: {
          resume: {},
          close: {},
        },
        promptCapabilities: {
          embeddedContext: true,
        },
      },
      agentInfo: {
        name: 'oa-sdk-acp-v2-adapter',
        version: '0.1.0',
      },
      authMethods: authEngine
        ? [
            {
              id: 'oa-bearer-or-signed-token',
              name: 'OA Bearer / oa1.* Signed Capability Token',
              description: 'Provide via OA_AUTH_TOKEN env or JSON-RPC params._meta.authorization',
            },
          ]
        : [],
      _meta: {
        acpPreviewVersion: ACP_V2_PREVIEW_VERSION,
      },
    }
  }

  const newSession = async (params: AcpNewSessionParams = {}): Promise<AcpNewSessionResult> => {
    await ensureStorageInit()
    const requestedAgentId =
      params.agentId ??
      params._meta?.agentId ??
      options.defaultAgentId ??
      registry.listBindings({ acpEnabledOnly: true })[0]?.agentId
    const targetBinding = requestedAgentId
      ? registry.getBindingByAgentId(requestedAgentId)
      : undefined
    const effectivePolicy =
      params.workspacePolicy ?? params._meta?.workspacePolicy ?? targetBinding?.workspacePolicy
    const { sanitizedParams, principal } = await enforceAcpAuth({
      operation: 'session-create',
      requiredScopes: requestedAgentId
        ? ['acp:session:create', `acp:agent:${requestedAgentId}`]
        : ['acp:session:create'],
      rawParams: params,
      ...(requestedAgentId ? { agentId: requestedAgentId } : {}),
      ...(effectivePolicy ? { workspacePolicy: effectivePolicy } : {}),
    })
    try {
      const managed = await sessionMapper.createSession(sanitizedParams as AcpNewSessionParams)
      if (principal) {
        sessionOwners.set(managed.sessionId, principal.id)
      }
      return {
        sessionId: managed.sessionId,
        threadId: managed.threadId,
        agentId: managed.agentId,
        workspacePolicy: managed.workspacePolicy,
        foregroundState: managed.foregroundState,
        _meta: {
          sessionId: managed.sessionId,
          threadId: managed.threadId,
          agentId: managed.agentId,
          workspacePolicy: managed.workspacePolicy,
          foregroundState: managed.foregroundState,
          ...(managed.workflowId ? { workflowId: managed.workflowId } : {}),
        },
      }
    } catch (err) {
      if (err instanceof WorkspacePolicyViolationError) {
        throw new AcpJsonRpcError(-32602, err.message, {
          code: err.code,
          agentId: err.agentId,
          workspacePolicy: err.workspacePolicy,
          operation: err.operation,
        })
      }
      if (err instanceof AcpJsonRpcError) {
        throw err
      }
      const msg = err instanceof Error ? err.message : String(err)
      if (/unknown agent|unknown workflow|not found in|no agent|invalid/i.test(msg)) {
        throw new AcpJsonRpcError(-32602, msg)
      }
      throw err
    }
  }

  const resumeSession = async (params: AcpResumeSessionParams): Promise<AcpResumeResult> => {
    await ensureStorageInit()
    const targetSessionId = params.sessionId ?? params._meta?.sessionId
    const targetAgentId = params.agentId ?? params._meta?.agentId
    const { sanitizedParams, principal } = await enforceAcpAuth({
      operation: 'session-resume',
      requiredScopes: ['acp:session:resume'],
      rawParams: params,
      ...(targetAgentId ? { agentId: targetAgentId } : {}),
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
    })
    try {
      const { managed, messages, replayedCount } = await sessionMapper.resumeSession(
        sanitizedParams as AcpResumeSessionParams,
      )
      if (principal && !sessionOwners.has(managed.sessionId)) {
        sessionOwners.set(managed.sessionId, principal.id)
      }
      return {
        sessionId: managed.sessionId,
        threadId: managed.threadId,
        agentId: managed.agentId,
        workspacePolicy: managed.workspacePolicy,
        threadRestored: true,
        activeRunRestored: false,
        foregroundState: 'idle',
        messageCount: messages.length,
        _meta: {
          sessionId: managed.sessionId,
          threadId: managed.threadId,
          agentId: managed.agentId,
          workspacePolicy: managed.workspacePolicy,
          threadRestored: true,
          activeRunRestored: false,
          foregroundState: 'idle',
          messageCount: messages.length,
          replayedEntities: replayedCount,
        },
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof WorkspacePolicyViolationError) {
        throw new AcpJsonRpcError(-32602, message, { code: err.code })
      }
      throw new AcpJsonRpcError(-32002, message)
    }
  }

  const prompt = async (params: AcpPromptParams): Promise<AcpPromptResult> => {
    await ensureStorageInit()
    if (!params || typeof params.sessionId !== 'string' || !params.sessionId.trim()) {
      throw new AcpJsonRpcError(-32602, 'session/prompt requires a non-empty sessionId.')
    }
    const managed = sessionMapper.getSession(params.sessionId)
    const { sanitizedParams } = await enforceAcpAuth({
      operation: 'prompt',
      requiredScopes: ['acp:session:prompt'],
      rawParams: params,
      ...(managed ? { agentId: managed.agentId, workspacePolicy: managed.workspacePolicy } : {}),
      sessionId: params.sessionId,
    })
    const cleanParams = sanitizedParams as unknown as AcpPromptParams
    if (!managed || managed.closed) {
      throw new AcpJsonRpcError(-32002, `Unknown or closed ACP session '${params.sessionId}'.`)
    }

    const promptText = extractPromptText(cleanParams.prompt).trim()
    if (!promptText) {
      throw new AcpJsonRpcError(-32602, 'session/prompt requires non-empty prompt content.')
    }
    const signalType = cleanParams.signalType ?? 'user'

    return withSessionTurnLock(managed.sessionId, async () => {
      if (managed.closed) {
        throw new AcpJsonRpcError(-32002, `ACP session '${managed.sessionId}' was closed.`)
      }

      const runPromise = (async (): Promise<AcpPromptResult> => {
        const signal = createSignal({
          type: signalType,
          ...(signalType === 'user' ? { tagName: 'user' } : {}),
          contents: promptText,
          ...(params.messageId ? { id: params.messageId } : {}),
        })

        let streamedText = ''
        let streamError: Error | undefined
        let endedReason: string | undefined
        let lastAssistantMsgId: string | undefined
        const messageRoles = new Map<string, string>()
        const probeTouchedFiles: string[] = []
        const approvalPromises: Promise<void>[] = []

        let resolveSignalInserted!: () => void
        let rejectSignalInserted!: (err: Error) => void
        const signalMessageStartPromise = new Promise<void>((res, rej) => {
          resolveSignalInserted = res
          rejectSignalInserted = rej
        })
        signalMessageStartPromise.catch(() => undefined)
        let signalMessageStartSettled = false

        let resolveAgentEnd!: () => void
        const agentEndPromise = new Promise<void>((res) => {
          resolveAgentEnd = res
        })
        let agentEndSettled = false

        const unsubscribe = managed.session.subscribe((event: AgentControllerEvent) => {
          if (event.type === 'message_start') {
            messageRoles.set(event.message.id, event.message.role)
            if (
              !signalMessageStartSettled &&
              (event.message.role === 'signal' || event.message.role === 'user')
            ) {
              signalMessageStartSettled = true
              resolveSignalInserted()
            }
            if (event.message.role === 'assistant') {
              lastAssistantMsgId = event.message.id
            }
          }

          if (event.type === 'message_update') {
            const role = messageRoles.get(event.id)
            if (role === 'assistant' && event.event.type === 'text-delta') {
              streamedText += event.event.delta
            }
          }

          if (event.type === 'error') {
            streamError = event.error
            if (!signalMessageStartSettled) {
              signalMessageStartSettled = true
              rejectSignalInserted(event.error)
            }
          }

          if (event.type === 'tool_approval_required') {
            const approvalPromise = permissionBridge.handleApprovalRequired({
              sessionId: managed.sessionId,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              args: event.args,
              runtime: managed.runtime,
              session: managed.session,
              resolveToolCategory: (toolName) => sessionMapper.resolveToolCategory(toolName),
              onForegroundStateChange: (nextState, toolCallId) => {
                emitForegroundStateUpdate(managed, nextState, { toolCallId })
              },
              isSessionCancelled: () => managed.cancelRequested || managed.closed,
              sendClientRequest: options.sendClientRequest,
              logError: options.logError,
            })
            approvalPromises.push(approvalPromise)
          }

          if (event.type === 'agent_end') {
            endedReason = event.reason
            if (!signalMessageStartSettled) {
              signalMessageStartSettled = true
              rejectSignalInserted(
                new Error(
                  `Agent run ended (${event.reason ?? 'unknown'}) before message_start insertion completed.`,
                ),
              )
            }
            if (!agentEndSettled) {
              agentEndSettled = true
              resolveAgentEnd()
            }
            return
          }

          const mapped = mapControllerEventToAcpUpdates(event, {
            sessionId: managed.sessionId,
            foregroundState: managed.foregroundState,
            resolveToolCategory: (toolName) => sessionMapper.resolveToolCategory(toolName),
            resolveMessageRole: (msgId) => messageRoles.get(msgId),
          })
          for (const notification of mapped) {
            emitNotification(managed, notification)
          }
        })

        let inputAcceptedAt = ''
        let messageInsertedAt: string | undefined

        try {
          // Reset cancel flags BEFORE dispatching signal so a cancel arriving
          // while awaiting `sent.accepted` is never clobbered.
          managed.cancelRequested = false
          managed.cancelRequestedAt = undefined
          managed.terminatedAt = undefined

          // Barrier Step 1: Signal acceptance (`requireDelivery: true`)
          const sent = managed.session.sendSignal(signal, { requireDelivery: true })
          const accepted = await sent.accepted
          if (!accepted.accepted || accepted.action === 'blocked') {
            throw new Error(
              `Signal rejected by session '${managed.sessionId}': action=${accepted.action ?? 'blocked'} reason=${accepted.reason ?? 'unknown'}`,
            )
          }
          inputAcceptedAt = new Date().toISOString()
          managed.activeRunId = accepted.runId ?? null
          emitForegroundStateUpdate(managed, 'running', {
            runId: managed.activeRunId,
            inputAcceptedAt,
          })

          await runDispatchHooks('accepted', {
            sessionId: managed.sessionId,
            threadId: managed.threadId,
            signalId: signal.id,
            stage: 'accepted',
          })

          // Barrier Step 2: Observe `message_start` with `role === 'signal' || role === 'user'`
          await signalMessageStartPromise
          await runDispatchHooks('message_start', {
            sessionId: managed.sessionId,
            threadId: managed.threadId,
            signalId: signal.id,
            stage: 'message_start',
          })

          // Barrier Step 3: Persist user/signal message into Mastra `memory` storage domain
          const memoryStore = await storage.getStore('memory')
          if (memoryStore) {
            const dbMessage = signal.toDBMessage({
              threadId: managed.threadId,
              resourceId: managed.resourceId,
            })
            await memoryStore.saveMessages({ messages: [dbMessage] })
          }
          await runDispatchHooks('storage_persist', {
            sessionId: managed.sessionId,
            threadId: managed.threadId,
            signalId: signal.id,
            stage: 'storage_persist',
          })

          messageInsertedAt = new Date().toISOString()
          replayManager.upsertEntity({
            sessionId: managed.sessionId,
            threadId: managed.threadId,
            entityKind: 'message',
            entityId: signal.id,
            status: 'inserted',
            updatedAt: messageInsertedAt,
            payload: {
              role: 'signal',
              signalType,
              text: promptText,
            },
          })

          // Optional turn probe (e.g. deterministic mock mutate-attempt probe)
          if (options.onTurnProbe) {
            await options.onTurnProbe({
              sessionId: managed.sessionId,
              threadId: managed.threadId,
              agentId: managed.agentId,
              workspacePolicy: managed.workspacePolicy,
              runtime: managed.runtime,
              clientCapabilities: sessionMapper.clientCapabilities,
              sendClientRequest: options.sendClientRequest,
              recordAttemptedFileWrite: (filePath: string) => {
                if (filePath.trim() && !probeTouchedFiles.includes(filePath.trim())) {
                  probeTouchedFiles.push(filePath.trim())
                }
              },
            })
          }

          // Wait for execution settlement (`agent_end` + pending permissions + `abortSettled` if cancelled)
          await agentEndPromise
          await Promise.allSettled(approvalPromises)
          if (managed.cancelRequested || endedReason === 'aborted') {
            await managed.session.abortSettled({ untilIdle: true }).catch(() => undefined)
          }

          const wasCancelled =
            managed.cancelRequested || endedReason === 'aborted' || managed.closed
          const terminatedAt = wasCancelled ? new Date().toISOString() : undefined
          if (terminatedAt) {
            managed.terminatedAt = terminatedAt
          }

          // Persist assistant response message for `session/resume` & restart replay
          if (!wasCancelled && memoryStore && streamedText.length > 0) {
            const assistantMsg: MastraDBMessage = {
              id: lastAssistantMsgId ?? `assistant-${randomUUID()}`,
              role: 'assistant',
              createdAt: new Date(),
              threadId: managed.threadId,
              resourceId: managed.resourceId,
              type: 'text',
              content: {
                format: 2,
                parts: [{ type: 'text', text: streamedText }],
                content: streamedText,
              },
            }
            await memoryStore.saveMessages({ messages: [assistantMsg] }).catch(() => undefined)
          }

          const runId = managed.activeRunId
          managed.activeRunId = null
          emitForegroundStateUpdate(managed, 'idle', {
            runId,
            ...(managed.cancelRequestedAt ? { cancelRequestedAt: managed.cancelRequestedAt } : {}),
            ...(terminatedAt ? { terminatedAt } : {}),
          })

          const displayModified = [...managed.session.displayState.get().modifiedFiles.keys()]
          const touchedFiles = [...new Set([...displayModified, ...probeTouchedFiles])]

          if (wasCancelled) {
            return {
              stopReason: 'cancelled',
              _meta: {
                sessionId: managed.sessionId,
                threadId: managed.threadId,
                agentId: managed.agentId,
                runId,
                foregroundState: 'idle',
                completed: false,
                validationPassed: false,
                passed: false,
                validationDiagnostics: ['Run cancelled via session/cancel'],
                touchedFiles,
                inputAcceptedAt,
                ...(messageInsertedAt ? { messageInsertedAt } : {}),
                ...(managed.cancelRequestedAt
                  ? { cancelRequestedAt: managed.cancelRequestedAt }
                  : {}),
                ...(terminatedAt ? { terminatedAt } : {}),
                rawText: streamedText,
                failureReason: 'Cancelled via session/cancel',
              },
            }
          }

          const completed = !streamError && endedReason !== 'error'
          const parsed = completed
            ? parseJsonObjectFromAssistantText(streamedText)
            : {
                ok: false,
                error: streamError?.message ?? `Agent run ended with reason='${endedReason}'.`,
              }

          const gateDiagnostics =
            completed && parsed.ok
              ? runPromptValidationGates({
                  managed,
                  output: parsed.value,
                  outputSchema: managed.target.outputSchemaRef.schema,
                  touchedFiles,
                  customGates: options.customValidationGates,
                })
              : [
                  ...(managed.workspacePolicy === 'read-only' && touchedFiles.length > 0
                    ? [
                        `[workspace-policy] read-only agent '${managed.agentId}' attempted to mutate files: [${touchedFiles.join(', ')}]`,
                      ]
                    : []),
                  parsed.error ?? 'Agent turn failed before producing valid output.',
                ]

          const validationPassed = completed && parsed.ok && gateDiagnostics.length === 0
          const passed = Boolean(completed && validationPassed && managed.foregroundState === 'idle')
          const failureReason = passed
            ? undefined
            : streamError?.message ??
              (gateDiagnostics.length > 0
                ? `Validation failed: ${gateDiagnostics.join('; ')}`
                : 'Validation failed')

          return {
            stopReason: completed ? 'end_turn' : 'refusal',
            _meta: {
              sessionId: managed.sessionId,
              threadId: managed.threadId,
              agentId: managed.agentId,
              runId,
              foregroundState: 'idle',
              completed,
              validationPassed,
              passed,
              validationDiagnostics: gateDiagnostics,
              touchedFiles,
              inputAcceptedAt,
              messageInsertedAt,
              ...(parsed.ok ? { output: parsed.value } : {}),
              rawText: streamedText,
              ...(failureReason ? { failureReason } : {}),
            },
          }
        } catch (err) {
          // Two-phase failure cleanup: cancel pending permissions & ensure run does not stay orphaned
          permissionBridge.cancelSessionPermissions(managed.sessionId)
          if (managed.activeRunId || managed.session.run.isRunning()) {
            managed.session.abortRun()
            await managed.session.abortSettled({ untilIdle: true }).catch(() => undefined)
          }
          managed.activeRunId = null
          if (!managed.closed) {
            emitForegroundStateUpdate(managed, 'idle')
          }
          throw err
        } finally {
          unsubscribe()
          managed.activeTurnPromise = null
        }
      })()

      managed.activeTurnPromise = runPromise
      return await runPromise
    })
  }

  const cancel = async (params: AcpCancelParams): Promise<void> => {
    if (!params || typeof params.sessionId !== 'string') return
    const managed = sessionMapper.getSession(params.sessionId)
    if (authEngine) {
      await enforceAcpAuth({
        operation: 'cancel',
        requiredScopes: ['acp:session:cancel'],
        rawParams: params,
        ...(managed ? { agentId: managed.agentId } : {}),
        sessionId: params.sessionId,
      })
    }
    if (!managed || managed.closed) return

    // Invariant 2: mark cancelRequestedAt immediately while keeping foregroundState='running'
    // until execution settles on `agent_end` / `abortSettled({ untilIdle: true })`.
    if (!managed.cancelRequested) {
      managed.cancelRequested = true
      managed.cancelRequestedAt = new Date().toISOString()
    }
    if (managed.foregroundState === 'requires_action') {
      emitForegroundStateUpdate(managed, 'running', {
        cancelRequestedAt: managed.cancelRequestedAt,
      })
    } else if (managed.foregroundState === 'running') {
      emitNotification(managed, {
        sessionId: managed.sessionId,
        update: {
          sessionUpdate: 'session_info_update',
          updatedAt: managed.cancelRequestedAt,
          _meta: {
            foregroundState: 'running',
            cancelRequestedAt: managed.cancelRequestedAt,
          },
        },
      })
    }

    permissionBridge.cancelSessionPermissions(managed.sessionId)
    managed.session.abortRun()
  }

  const closeSession = async (params: AcpCloseSessionParams): Promise<Record<string, never>> => {
    if (!params || typeof params.sessionId !== 'string' || !params.sessionId.trim()) {
      throw new AcpJsonRpcError(-32602, 'session/close requires a non-empty sessionId.')
    }
    const managed = sessionMapper.getSession(params.sessionId)
    await enforceAcpAuth({
      operation: 'close',
      requiredScopes: ['acp:session:close'],
      rawParams: params,
      ...(managed ? { agentId: managed.agentId } : {}),
      sessionId: params.sessionId,
    })
    await sessionMapper.closeSession(params.sessionId, (m) => {
      permissionBridge.cancelSessionPermissions(m.sessionId)
    })
    sessionOwners.delete(params.sessionId)
    return {}
  }

  const handleJsonRpcRequest = async (method: string, params?: unknown): Promise<unknown> => {
    switch (method) {
      case 'initialize':
        return await initialize((params ?? {}) as AcpInitializeParams)
      case 'session/new':
        return await newSession((params ?? {}) as AcpNewSessionParams)
      case 'session/resume':
        return await resumeSession((params ?? {}) as AcpResumeSessionParams)
      case 'session/prompt':
        return await prompt((params ?? {}) as AcpPromptParams)
      case 'session/close':
        return await closeSession((params ?? {}) as AcpCloseSessionParams)
      case 'session/cancel':
        await cancel((params ?? {}) as AcpCancelParams)
        return {}
      default:
        throw new AcpJsonRpcError(-32601, `Method not found: ${method}`)
    }
  }

  const handleJsonRpcNotification = async (method: string, params?: unknown): Promise<void> => {
    switch (method) {
      case 'session/cancel':
        await cancel((params ?? {}) as AcpCancelParams)
        return
      case 'notifications/initialized':
        return
      default:
        return
    }
  }

  return {
    catalog: options.catalog,
    registry,
    storage,
    initialize,
    newSession,
    resumeSession,
    prompt,
    cancel,
    closeSession,
    handleJsonRpcRequest,
    handleJsonRpcNotification,
    getSessionSnapshot: (sessionId) => sessionMapper.getSnapshot(sessionId),
    getReplayEntities: (sessionId) => replayManager.getSnapshot(sessionId),
    resolveToolCategory: (toolName) => sessionMapper.resolveToolCategory(toolName),
    setTestHooks: (hooks) => {
      onBeforeMessageInsertHook = hooks.onBeforeMessageInsert
      promptDispatchStageHook = hooks.promptDispatchStage
    },
    dispose: async () => {
      await sessionMapper.dispose()
    },
  }
}

/**
 * Starts a non-blocking, concurrent, newline-delimited JSON-RPC 2.0 STDIO server
 * supporting bidirectional server-to-client requests (`session/request_permission`)
 * and notifications (`session/update`).
 */
export async function startAcpV2StdioServer(
  options: StartAcpV2StdioServerOptions,
): Promise<RunningAcpV2StdioServer> {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000

  let outboundSeq = 0
  const pendingOutbound = new Map<
    string | number,
    {
      readonly resolve: (value: unknown) => void
      readonly reject: (err: Error) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()
  let closed = false

  const writeMessage = (payload: unknown): void => {
    if (closed || output.writableEnded || output.destroyed) return
    output.write(`${JSON.stringify(payload)}\n`)
  }

  const sendClientRequest = <T = unknown>(method: string, params: unknown): Promise<T> => {
    if (closed) {
      return Promise.reject(new Error(`ACP STDIO server is closed; cannot send '${method}'.`))
    }
    const id = `acp-srv-${++outboundSeq}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingOutbound.delete(id)
        reject(new Error(`Outbound ACP client request '${method}' (id=${id}) timed out`))
      }, requestTimeoutMs)
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        ;(timer as { unref: () => void }).unref()
      }

      pendingOutbound.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })

      writeMessage({
        jsonrpc: '2.0',
        id,
        method,
        params,
      })
    })
  }

  const sendClientNotification = async (method: string, params: unknown): Promise<void> => {
    writeMessage({
      jsonrpc: '2.0',
      method,
      params,
    })
  }

  const adapter = createAcpV2Adapter({
    ...options,
    sendClientRequest,
    sendClientNotification,
  })

  const activeInboundDispatches = new Set<Promise<void>>()

  const handleParsedMessage = async (rawMsg: unknown): Promise<void> => {
    if (rawMsg === null || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 message' },
      })
      return
    }

    const msg = rawMsg as Record<string, unknown>

    // 1. Correlate responses to server-initiated outbound RPCs (`session/request_permission`, `fs/*`)
    if (typeof msg.method !== 'string' && ('result' in msg || 'error' in msg)) {
      const id = msg.id as string | number | undefined
      if (id !== undefined && pendingOutbound.has(id)) {
        const pending = pendingOutbound.get(id)!
        pendingOutbound.delete(id)
        clearTimeout(pending.timer)
        if ('error' in msg && msg.error && typeof msg.error === 'object') {
          const errObj = msg.error as { message?: string; code?: number }
          pending.reject(
            new AcpJsonRpcError(
              typeof errObj.code === 'number' ? errObj.code : -32603,
              errObj.message ?? 'Client returned JSON-RPC error',
            ),
          )
        } else {
          pending.resolve(msg.result)
        }
      }
      return
    }

    // 2. Validate JSON-RPC request / notification envelope
    const req = msg as unknown as Partial<JsonRpcRequestMessage>
    const hasId = req.id !== undefined
    const id = req.id ?? null

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request envelope' },
      })
      return
    }

    // 3. Notifications (no `id`)
    if (!hasId) {
      await adapter.handleJsonRpcNotification(req.method, req.params)
      return
    }

    // 4. Requests (`id` present) — dispatched concurrently (per-session turn serialization lives inside adapter)
    try {
      const result = await adapter.handleJsonRpcRequest(req.method, req.params)
      const response: JsonRpcResponseMessage = {
        jsonrpc: '2.0',
        id,
        result,
      }
      writeMessage(response)
    } catch (err) {
      const code = err instanceof AcpJsonRpcError ? err.code : -32603
      const message = err instanceof Error ? err.message : String(err)
      const data = err instanceof AcpJsonRpcError ? err.data : undefined
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: {
          code,
          message,
          ...(data !== undefined ? { data } : {}),
        },
      })
    }
  }

  const dispatchLine = (rawLine: string): void => {
    const trimmed = rawLine.trim()
    if (!trimmed) return

    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON line' },
      })
      return
    }

    const task = handleParsedMessage(parsed).catch((err) => {
      options.logError?.(
        `[acp-v2 stdio] unhandled dispatch error: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    activeInboundDispatches.add(task)
    void task.finally(() => {
      activeInboundDispatches.delete(task)
    })
  }

  let buffer = ''
  const decoder = new StringDecoder('utf8')
  const onData = (chunk: Buffer | string): void => {
    buffer += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk)
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      dispatchLine(line)
    }
  }

  const onEnd = (): void => {
    buffer += decoder.end()
    if (buffer.trim()) {
      const trailing = buffer
      buffer = ''
      for (const line of trailing.split('\n')) {
        dispatchLine(line)
      }
    }
  }

  const onStreamError = (err: Error): void => {
    const code = (err as { code?: string }).code
    if (code !== 'EPIPE') {
      options.logError?.(`[acp-v2 stdio] stream error: ${err.message}`)
    }
  }

  input.on('data', onData)
  input.on('end', onEnd)
  input.on('error', onStreamError)
  output.on('error', onStreamError)

  const close = async (closeOpts?: { readonly drain?: boolean }): Promise<void> => {
    if (closed) return
    input.off('data', onData)
    input.off('end', onEnd)
    if (closeOpts?.drain) {
      onEnd()
      await Promise.allSettled([...activeInboundDispatches])
    }
    closed = true
    input.off('error', onStreamError)
    output.off('error', onStreamError)
    if (typeof (input as { pause?: () => void }).pause === 'function') {
      ;(input as { pause: () => void }).pause()
    }

    for (const [id, pending] of pendingOutbound.entries()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`ACP STDIO server closed before response for id=${id}`))
    }
    pendingOutbound.clear()

    await adapter.dispose()
    await Promise.allSettled([...activeInboundDispatches])
  }

  return {
    adapter,
    sendClientRequest,
    sendClientNotification,
    close,
  }
}
