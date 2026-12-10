/**
 * Maps ACP v2 sessions (`sessionId`) to Mastra `CatalogAgentRuntime` + `AgentController`
 * `Session` + persisted `Thread` (`threadId`), enforcing Invariant 3:
 * `ACP capability != security isolation`.
 *
 * Guardrails:
 *   - Never writes live session state or replay entities into `md-meta` Markdown files.
 *   - Enforces `assertWorkspacePolicyNotEscalated` fail-closed.
 *   - Restores ONLY persisted Mastra threads on `session/resume` (`resumeOnly: true`,
 *     `activeRunRestored: false`), reading messages from `storage.getStore('memory')`.
 */

import { randomUUID } from 'node:crypto'
import type { MastraDBMessage, ToolsInput } from '@mastra/core/agent'
import type { Session, ToolCategory } from '@mastra/core/agent-controller'
import type { MastraCompositeStore } from '@mastra/core/storage'
import {
  assertWorkspacePolicyNotEscalated,
  buildPermissionRulesForWorkspacePolicy,
  createCatalogAgentRuntime,
  evaluatePermissionRulesForTool,
  resolveWorkspaceToolCategory,
  type ApprovalPolicy,
  type CatalogAgentRuntime,
  type CatalogControllerState,
  type LoadedAgentCatalog,
} from '../agent-catalog-loader.js'
import type {
  AgentBindingRegistry,
  AgentSessionWorkflowBindingContract,
  ResolvedAgentSessionTarget,
} from '../mastra-mcp-gateway.js'
import type {
  AcpForegroundState,
  AgentSessionMode,
  AgentWorkspacePolicy,
} from '../transport-executors.js'
import type { AcpEntityReplayManager } from './entity-replay-manager.js'
import type {
  AcpClientCapabilities,
  AcpNewSessionParams,
  AcpResumeSessionParams,
  AcpSessionSnapshot,
  CreateAcpV2AdapterOptions,
} from './types.js'

export interface AcpManagedSession {
  readonly sessionId: string
  readonly agentId: string
  readonly resourceId: string
  readonly threadId: string
  readonly workflowId?: string
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly sessionMode: AgentSessionMode
  readonly permissionBridgeMode: ApprovalPolicy
  readonly target: ResolvedAgentSessionTarget
  readonly runtime: CatalogAgentRuntime
  readonly session: Session<CatalogControllerState>
  readonly createdAt: string
  updatedAt: string
  foregroundState: AcpForegroundState
  activeRunId: string | null
  cancelRequested: boolean
  cancelRequestedAt?: string
  terminatedAt?: string
  closed: boolean
  activeTurnPromise: Promise<unknown> | null
}

function createEffectiveCatalogForTools(
  baseCatalog: LoadedAgentCatalog,
  agentId: string,
  tools: ToolsInput | undefined,
  workspacePolicy: AgentWorkspacePolicy,
  approvalPolicy: ApprovalPolicy,
): LoadedAgentCatalog {
  if (!tools || Object.keys(tools).length === 0) {
    return baseCatalog
  }
  const profile = baseCatalog.agentsById.get(agentId)
  if (!profile) {
    return baseCatalog
  }
  const rules = buildPermissionRulesForWorkspacePolicy(workspacePolicy, approvalPolicy)
  const allowedExtraTools = Object.keys(tools).filter(
    (name) =>
      !profile.tools.includes(name) &&
      evaluatePermissionRulesForTool(rules, name) !== 'deny',
  )
  if (allowedExtraTools.length === 0) {
    return baseCatalog
  }
  const patchedProfile = {
    ...profile,
    tools: [...profile.tools, ...allowedExtraTools],
  }
  const patchedAgents = baseCatalog.agents.map((a) =>
    a.id === agentId ? patchedProfile : a,
  )
  const patchedAgentsById = new Map(baseCatalog.agentsById)
  patchedAgentsById.set(agentId, patchedProfile)
  return {
    ...baseCatalog,
    agents: patchedAgents,
    agentsById: patchedAgentsById,
  }
}

export class AcpSessionMapper {
  readonly catalog: LoadedAgentCatalog
  readonly registry: AgentBindingRegistry
  readonly storage: MastraCompositeStore
  private readonly options: CreateAcpV2AdapterOptions
  private readonly replayManager: AcpEntityReplayManager
  private readonly sessions = new Map<string, AcpManagedSession>()
  private readonly sessionHistory = new Map<
    string,
    { readonly threadId: string; readonly agentId: string; readonly workflowId?: string }
  >()
  private readonly ownedRuntimes = new Map<string, CatalogAgentRuntime>()
  private readonly runtimePromises = new Map<string, Promise<CatalogAgentRuntime>>()
  clientCapabilities: AcpClientCapabilities = {}

  constructor(
    options: CreateAcpV2AdapterOptions,
    registry: AgentBindingRegistry,
    storage: MastraCompositeStore,
    replayManager: AcpEntityReplayManager,
  ) {
    this.options = options
    this.catalog = options.catalog
    this.registry = registry
    this.storage = storage
    this.replayManager = replayManager
  }

  resolveDefaultAgentId(): string {
    if (this.options.defaultAgentId) {
      return this.options.defaultAgentId
    }
    const activeAcp = this.registry.listBindings({ acpEnabledOnly: true })
    if (activeAcp.length > 0) {
      return activeAcp[0]!.agentId
    }
    const firstAgent = this.catalog.agents[0]?.id
    if (!firstAgent) {
      throw new Error(`No agents found in catalog '${this.catalog.catalogDir}'.`)
    }
    return firstAgent
  }

  resolveBindingForAgent(agentId: string): AgentSessionWorkflowBindingContract {
    const binding = this.registry.getBindingByAgentId(agentId)
    if (!binding || binding.status === 'deprecated') {
      throw new Error(`No active service-exposure binding found for agentId '${agentId}'.`)
    }
    if (!binding.acp.enabled) {
      throw new Error(
        `Agent '${agentId}' exposure '${binding.exposureId}' does not have acpEnabled=true.`,
      )
    }
    return binding
  }

  async getOrCreateRuntime(agentId: string): Promise<CatalogAgentRuntime> {
    const external = this.options.runtimes?.get(agentId)
    if (external) {
      return external
    }
    const existing = this.ownedRuntimes.get(agentId)
    if (existing) {
      return existing
    }
    const pending = this.runtimePromises.get(agentId)
    if (pending) {
      return pending
    }

    const promise = (async () => {
      const binding = this.resolveBindingForAgent(agentId)
      const tools = this.options.toolsByAgentId?.[agentId] ?? this.options.tools
      const model = this.options.modelByAgentId?.[agentId] ?? this.options.model
      const effectiveCatalog = createEffectiveCatalogForTools(
        this.catalog,
        agentId,
        tools,
        binding.workspacePolicy,
        binding.permissionBridgeMode,
      )
      const runtime = await createCatalogAgentRuntime({
        catalog: effectiveCatalog,
        agentId,
        storage: this.storage,
        ...(this.options.workspaceBasePath
          ? { workspaceBasePath: this.options.workspaceBasePath }
          : {}),
        ...(this.options.extraProtectedRoots
          ? { extraProtectedRoots: this.options.extraProtectedRoots }
          : {}),
        ...(model ? { model } : {}),
        ...(tools ? { tools } : {}),
      })
      this.ownedRuntimes.set(agentId, runtime)
      return runtime
    })().finally(() => {
      this.runtimePromises.delete(agentId)
    })

    this.runtimePromises.set(agentId, promise)
    return promise
  }

  resolveToolCategory(toolName: string): ToolCategory {
    return resolveWorkspaceToolCategory(toolName)
  }

  getSession(sessionId: string): AcpManagedSession | undefined {
    return this.sessions.get(sessionId)
  }

  getSnapshot(sessionId: string): AcpSessionSnapshot | undefined {
    const managed = this.sessions.get(sessionId)
    if (!managed) return undefined
    return {
      sessionId: managed.sessionId,
      agentId: managed.agentId,
      resourceId: managed.resourceId,
      threadId: managed.threadId,
      ...(managed.workflowId ? { workflowId: managed.workflowId } : {}),
      workspacePolicy: managed.workspacePolicy,
      sessionMode: managed.sessionMode,
      permissionBridgeMode: managed.permissionBridgeMode,
      foregroundState: managed.foregroundState,
      activeRunId: managed.activeRunId,
      cancelRequested: managed.cancelRequested,
      ...(managed.cancelRequestedAt ? { cancelRequestedAt: managed.cancelRequestedAt } : {}),
      ...(managed.terminatedAt ? { terminatedAt: managed.terminatedAt } : {}),
      closed: managed.closed,
      createdAt: managed.createdAt,
      updatedAt: managed.updatedAt,
    }
  }

  async createSession(params: AcpNewSessionParams = {}): Promise<AcpManagedSession> {
    const agentId = params.agentId ?? params._meta?.agentId ?? this.resolveDefaultAgentId()
    const workflowId = params.workflowId ?? params._meta?.workflowId
    const requestedSessionId = params.sessionId ?? params._meta?.sessionId
    const requestedThreadId = params.threadId ?? params._meta?.threadId
    const requestedWorkspacePolicy =
      params.workspacePolicy ?? params._meta?.workspacePolicy

    const binding = this.resolveBindingForAgent(agentId)
    const target = this.registry.resolveSessionTarget({
      agentId: binding.agentId,
      ...(requestedSessionId ? { sessionId: requestedSessionId } : {}),
      ...(requestedThreadId ? { threadId: requestedThreadId } : {}),
      ...(workflowId ? { workflowId } : {}),
    })

    if (requestedWorkspacePolicy) {
      assertWorkspacePolicyNotEscalated(
        target.agentId,
        target.workspacePolicy,
        requestedWorkspacePolicy,
      )
    }

    const runtime = await this.getOrCreateRuntime(target.agentId)
    const initialThreadId =
      target.threadId ?? `${target.agentId}:thread:${randomUUID().slice(0, 12)}`
    const session = await runtime.createBoundSession({
      sessionId: target.sessionId,
      threadId: initialThreadId,
      tags: {
        agentId: target.agentId,
        workspacePolicy: target.workspacePolicy,
        ...(target.workflow ? { workflowId: target.workflow.workflowId } : {}),
      },
    })
    const threadId = await session.thread.ensureId()
    const now = new Date().toISOString()

    const managed: AcpManagedSession = {
      sessionId: target.sessionId,
      agentId: target.agentId,
      resourceId: target.resourceId,
      threadId,
      ...(target.workflow ? { workflowId: target.workflow.workflowId } : {}),
      workspacePolicy: target.workspacePolicy,
      sessionMode: target.sessionMode,
      permissionBridgeMode: target.permissionBridgeMode,
      target,
      runtime,
      session,
      createdAt: now,
      updatedAt: now,
      foregroundState: 'idle',
      activeRunId: null,
      cancelRequested: false,
      closed: false,
      activeTurnPromise: null,
    }

    this.sessions.set(managed.sessionId, managed)
    this.sessionHistory.set(managed.sessionId, {
      threadId,
      agentId: managed.agentId,
      ...(managed.workflowId ? { workflowId: managed.workflowId } : {}),
    })
    return managed
  }

  async resumeSession(params: AcpResumeSessionParams): Promise<{
    readonly managed: AcpManagedSession
    readonly messages: readonly MastraDBMessage[]
    readonly replayedCount: number
  }> {
    const requestedSessionId = params.sessionId ?? params._meta?.sessionId
    const existing = requestedSessionId ? this.sessions.get(requestedSessionId) : undefined
    const historical = requestedSessionId ? this.sessionHistory.get(requestedSessionId) : undefined

    const agentId =
      params.agentId ??
      params._meta?.agentId ??
      existing?.agentId ??
      historical?.agentId ??
      this.resolveDefaultAgentId()
    const threadId =
      params.threadId ??
      params._meta?.threadId ??
      existing?.threadId ??
      historical?.threadId

    const binding = this.resolveBindingForAgent(agentId)
    const runtime = await this.getOrCreateRuntime(binding.agentId)
    const sessionId =
      requestedSessionId ??
      `${binding.agentId}:session:${randomUUID().slice(0, 8)}`

    const target = this.registry.resolveSessionTarget({
      agentId: binding.agentId,
      sessionId,
      ...(threadId ? { threadId } : {}),
      ...(historical?.workflowId ? { workflowId: historical.workflowId } : {}),
    })

    // Restore ONLY persisted Mastra Thread (`resumeOnly: true`), NEVER fabricating running runs
    const session = await runtime.controller.createSession({
      id: sessionId,
      resourceId: target.resourceId,
      ...(threadId ? { threadId } : {}),
      resumeOnly: true,
      workspace: runtime.workspace,
    })

    const resolvedThreadId = session.thread.getId()
    if (!resolvedThreadId) {
      throw new Error(`Failed to resolve persisted threadId for session '${sessionId}'.`)
    }

    const memoryStore = await this.storage.getStore('memory')
    const listed = memoryStore
      ? await memoryStore.listMessages({ threadId: resolvedThreadId })
      : { messages: [] as MastraDBMessage[] }
    const messages = listed.messages ?? []

    const shouldReplay = params.replayEntities ?? params._meta?.replayEntities ?? true
    const replayed = shouldReplay
      ? this.replayManager.recordHistoricalMessages(sessionId, resolvedThreadId, messages)
      : []

    const now = new Date().toISOString()
    const createdAt = existing?.createdAt ?? now
    if (existing && !existing.closed) {
      await this.closeSession(sessionId)
    }
    const managed: AcpManagedSession = {
      sessionId,
      agentId: target.agentId,
      resourceId: target.resourceId,
      threadId: resolvedThreadId,
      ...(target.workflow ? { workflowId: target.workflow.workflowId } : {}),
      workspacePolicy: target.workspacePolicy,
      sessionMode: target.sessionMode,
      permissionBridgeMode: target.permissionBridgeMode,
      target,
      runtime,
      session,
      createdAt,
      updatedAt: now,
      foregroundState: 'idle',
      activeRunId: null,
      cancelRequested: false,
      closed: false,
      activeTurnPromise: null,
    }

    this.sessions.set(sessionId, managed)
    this.sessionHistory.set(sessionId, {
      threadId: resolvedThreadId,
      agentId: managed.agentId,
      ...(managed.workflowId ? { workflowId: managed.workflowId } : {}),
    })

    return {
      managed,
      messages,
      replayedCount: replayed.length,
    }
  }

  async closeSession(
    sessionId: string,
    onCancelBeforeClose?: (managed: AcpManagedSession) => void,
  ): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      return
    }
    managed.closed = true

    if (managed.activeRunId || managed.session.run.isRunning() || managed.activeTurnPromise) {
      if (!managed.cancelRequested) {
        managed.cancelRequested = true
        managed.cancelRequestedAt = new Date().toISOString()
      }
      onCancelBeforeClose?.(managed)
      managed.session.abortRun()
      await managed.session.abortSettled({ untilIdle: true }).catch(() => undefined)
      if (managed.activeTurnPromise) {
        await managed.activeTurnPromise.catch(() => undefined)
      }
      managed.terminatedAt = managed.terminatedAt ?? new Date().toISOString()
    }

    managed.foregroundState = 'idle'
    managed.activeRunId = null
    managed.updatedAt = new Date().toISOString()

    await managed.runtime.controller.deleteSession({ sessionId }).catch(() => undefined)
    this.replayManager.clearSession(sessionId)
    this.sessions.delete(sessionId)
  }

  async dispose(): Promise<void> {
    for (const sessionId of [...this.sessions.keys()]) {
      await this.closeSession(sessionId)
    }
    for (const runtime of this.ownedRuntimes.values()) {
      await runtime.dispose().catch(() => undefined)
    }
    this.ownedRuntimes.clear()
  }
}
