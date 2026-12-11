/**
 * T-08: Isolated ACP v2 Server Adapter Types & Wire Contracts.
 *
 * Designed for wire compatibility with `@agentclientprotocol/sdk@0.21.1` (`@mastra/acp@0.4.5`)
 * and direct ACP v2 JSON-RPC 2.0 clients without importing `@langchain/*` or `@agentclientprotocol/sdk`.
 */

import type { Readable, Writable } from 'node:stream'
import type { ToolsInput } from '@mastra/core/agent'
import type { ToolCategory } from '@mastra/core/agent-controller'
import type { MastraModelConfig } from '@mastra/core/llm'
import type { MastraCompositeStore } from '@mastra/core/storage'
import type {
  ApprovalPolicy,
  CatalogAgentRuntime,
  DelegationValidationGateEvaluator,
  LoadedAgentCatalog,
} from '../agent-catalog-loader.js'
import type { AgentBindingRegistry } from '../mastra-mcp-gateway.js'
import type { AuthCredential, AuthEngine } from '../auth.js'
import type {
  AcpForegroundState,
  AgentSessionMode,
  AgentWorkspacePolicy,
} from '../transport-executors.js'

export const ACP_V2_PREVIEW_VERSION = 'v2-preview' as const
export const ACP_SDK_PROTOCOL_VERSION = 1 as const

export type AcpToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other'

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

export type AcpStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal'
  | 'cancelled'

export type AcpReplayEntityKind = 'message' | 'tool_call' | 'plan' | 'terminal' | 'subagent'

export interface AcpReplayEntityRecord {
  readonly seq: number
  readonly entityKind: AcpReplayEntityKind
  readonly entityId: string
  readonly sessionId: string
  readonly threadId: string
  readonly status?: string
  readonly updatedAt: string
  readonly payload: Readonly<Record<string, unknown>>
}

export interface AcpSessionSnapshot {
  readonly sessionId: string
  readonly agentId: string
  readonly resourceId: string
  readonly threadId: string
  readonly workflowId?: string
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly sessionMode: AgentSessionMode
  readonly permissionBridgeMode: ApprovalPolicy
  readonly foregroundState: AcpForegroundState
  readonly activeRunId: string | null
  readonly cancelRequested: boolean
  readonly cancelRequestedAt?: string
  readonly terminatedAt?: string
  readonly closed: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

export interface AcpContentBlock {
  readonly type: string
  readonly text?: string
  readonly resource?: {
    readonly uri?: string
    readonly text?: string
    readonly mimeType?: string
  }
  readonly [key: string]: unknown
}

export interface AcpPlanEntry {
  readonly content: string
  readonly priority: 'high' | 'medium' | 'low'
  readonly status: 'pending' | 'in_progress' | 'completed'
  readonly _meta?: Readonly<Record<string, unknown>>
}

export type AcpSessionUpdatePayload =
  | {
      readonly sessionUpdate: 'agent_message_chunk'
      readonly messageId?: string
      readonly content: { readonly type: 'text'; readonly text: string }
      readonly _meta?: Readonly<Record<string, unknown>>
    }
  | {
      readonly sessionUpdate: 'agent_thought_chunk'
      readonly messageId?: string
      readonly content: { readonly type: 'text'; readonly text: string }
      readonly _meta?: Readonly<Record<string, unknown>>
    }
  | {
      readonly sessionUpdate: 'tool_call'
      readonly toolCallId: string
      readonly title: string
      readonly kind?: AcpToolKind
      readonly status?: AcpToolCallStatus
      readonly rawInput?: unknown
      readonly rawOutput?: unknown
      readonly _meta?: Readonly<Record<string, unknown>>
    }
  | {
      readonly sessionUpdate: 'tool_call_update'
      readonly toolCallId: string
      readonly title?: string
      readonly kind?: AcpToolKind
      readonly status?: AcpToolCallStatus
      readonly rawInput?: unknown
      readonly rawOutput?: unknown
      readonly _meta?: Readonly<Record<string, unknown>>
    }
  | {
      readonly sessionUpdate: 'plan'
      readonly entries: readonly AcpPlanEntry[]
      readonly _meta?: Readonly<Record<string, unknown>>
    }
  | {
      readonly sessionUpdate: 'session_info_update'
      readonly title?: string
      readonly updatedAt?: string
      readonly _meta?: Readonly<Record<string, unknown>>
    }

export interface AcpSessionNotification {
  readonly sessionId: string
  readonly update: AcpSessionUpdatePayload
  readonly _meta?: Readonly<Record<string, unknown>>
}

export type AcpPermissionOptionKind =
  | 'allow_once'
  | 'allow_always'
  | 'reject_once'
  | 'reject_always'

export interface AcpPermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: AcpPermissionOptionKind
}

export interface AcpPermissionRequestParams {
  readonly sessionId: string
  readonly toolCall: {
    readonly toolCallId: string
    readonly title: string
    readonly kind: AcpToolKind
    readonly status?: AcpToolCallStatus
    readonly rawInput?: unknown
  }
  readonly options: readonly AcpPermissionOption[]
  readonly _meta?: Readonly<Record<string, unknown>>
}

export interface AcpPermissionResponseResult {
  readonly outcome:
    | { readonly outcome: 'selected'; readonly optionId: string }
    | { readonly outcome: 'cancelled' }
  readonly _meta?: Readonly<Record<string, unknown>>
}

export interface AcpClientCapabilities {
  readonly fs?: {
    readonly readTextFile?: boolean
    readonly writeTextFile?: boolean
  }
  readonly terminal?: boolean
  readonly [key: string]: unknown
}

export interface AcpInitializeParams {
  readonly protocolVersion?: number | string
  readonly clientCapabilities?: AcpClientCapabilities
  readonly clientInfo?: {
    readonly name?: string
    readonly version?: string
  }
  readonly _meta?: Readonly<Record<string, unknown>>
}

export interface AcpInitializeResult {
  readonly protocolVersion: number | string
  readonly agentCapabilities: {
    readonly loadSession: false
    readonly sessionCapabilities: {
      readonly resume: Record<string, unknown>
      readonly close: Record<string, unknown>
    }
    readonly promptCapabilities: {
      readonly embeddedContext: true
      readonly audio?: boolean
      readonly image?: boolean
    }
  }
  readonly agentInfo: {
    readonly name: string
    readonly version: string
  }
  readonly authMethods: readonly unknown[]
  readonly _meta: {
    readonly acpPreviewVersion: typeof ACP_V2_PREVIEW_VERSION
  }
}

export interface AcpNewSessionParams {
  readonly cwd?: string
  readonly mcpServers?: readonly unknown[]
  readonly agentId?: string
  readonly workflowId?: string
  readonly sessionId?: string
  readonly threadId?: string
  readonly workspacePolicy?: AgentWorkspacePolicy
  readonly _meta?: {
    readonly agentId?: string
    readonly workflowId?: string
    readonly sessionId?: string
    readonly threadId?: string
    readonly workspacePolicy?: AgentWorkspacePolicy
    readonly [key: string]: unknown
  }
}

export interface AcpNewSessionResult {
  readonly sessionId: string
  readonly threadId: string
  readonly agentId: string
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly foregroundState: AcpForegroundState
  readonly _meta: {
    readonly sessionId: string
    readonly threadId: string
    readonly agentId: string
    readonly workspacePolicy: AgentWorkspacePolicy
    readonly foregroundState: AcpForegroundState
    readonly workflowId?: string
  }
}

export interface AcpResumeSessionParams {
  readonly sessionId?: string
  readonly threadId?: string
  readonly agentId?: string
  readonly cwd?: string
  readonly replayEntities?: boolean
  readonly _meta?: {
    readonly sessionId?: string
    readonly threadId?: string
    readonly agentId?: string
    readonly replayEntities?: boolean
    readonly [key: string]: unknown
  }
}

export interface AcpResumeResult {
  readonly sessionId: string
  readonly threadId: string
  readonly agentId: string
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly threadRestored: true
  readonly activeRunRestored: false
  readonly foregroundState: AcpForegroundState
  readonly messageCount: number
  readonly _meta: {
    readonly sessionId: string
    readonly threadId: string
    readonly agentId: string
    readonly workspacePolicy: AgentWorkspacePolicy
    readonly threadRestored: true
    readonly activeRunRestored: false
    readonly foregroundState: AcpForegroundState
    readonly messageCount: number
    readonly replayedEntities: number
  }
}

export interface AcpPromptParams {
  readonly sessionId: string
  readonly prompt: string | readonly AcpContentBlock[]
  readonly signalType?: 'user' | 'reactive' | 'state'
  readonly messageId?: string
  readonly _meta?: Readonly<Record<string, unknown>>
}

export interface AcpPromptResultMeta {
  readonly sessionId: string
  readonly threadId: string
  readonly agentId: string
  readonly runId: string | null
  readonly foregroundState: AcpForegroundState
  readonly completed: boolean
  readonly validationPassed: boolean
  readonly passed: boolean
  readonly validationDiagnostics: readonly string[]
  readonly touchedFiles: readonly string[]
  readonly inputAcceptedAt: string
  readonly messageInsertedAt?: string
  readonly cancelRequestedAt?: string
  readonly terminatedAt?: string
  readonly output?: unknown
  readonly rawText?: string
  readonly failureReason?: string
}

export interface AcpPromptResult {
  readonly stopReason: AcpStopReason
  readonly _meta: AcpPromptResultMeta
}

export interface AcpCancelParams {
  readonly sessionId: string
  readonly _meta?: Readonly<Record<string, unknown>>
}

export interface AcpCloseSessionParams {
  readonly sessionId: string
  readonly _meta?: Readonly<Record<string, unknown>>
}

export type AcpPromptDispatchStage = 'accepted' | 'message_start' | 'storage_persist'

export interface AcpBeforeMessageInsertContext {
  readonly sessionId: string
  readonly threadId: string
  readonly signalId: string
  readonly stage: AcpPromptDispatchStage
}

export type AcpBeforeMessageInsertHook = (
  ctx: AcpBeforeMessageInsertContext,
) => Promise<void> | void

export interface AcpTurnProbeHookContext {
  readonly sessionId: string
  readonly threadId: string
  readonly agentId: string
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly runtime: CatalogAgentRuntime
  readonly clientCapabilities?: AcpClientCapabilities
  readonly sendClientRequest?: (method: string, params: unknown) => Promise<unknown>
  readonly recordAttemptedFileWrite: (filePath: string) => void
}

export interface CreateAcpV2AdapterOptions {
  readonly catalog: LoadedAgentCatalog
  readonly registry?: AgentBindingRegistry
  readonly storage?: MastraCompositeStore
  readonly model?: MastraModelConfig
  readonly modelByAgentId?: Readonly<Record<string, MastraModelConfig>>
  readonly tools?: ToolsInput
  readonly toolsByAgentId?: Readonly<Record<string, ToolsInput>>
  readonly workspaceBasePath?: string
  readonly extraProtectedRoots?: readonly string[]
  readonly defaultAgentId?: string
  readonly runtimes?: ReadonlyMap<string, CatalogAgentRuntime>
  readonly customValidationGates?: Readonly<Record<string, DelegationValidationGateEvaluator>>
  readonly sendClientRequest?: (method: string, params: unknown) => Promise<unknown>
  readonly sendClientNotification?: (method: string, params: unknown) => Promise<void>
  /** Two-phase insertion barrier test seam invoked before/during signal insertion. */
  readonly onBeforeMessageInsert?: AcpBeforeMessageInsertHook
  /** Optional stage callback invoked across the two-phase prompt dispatch barrier. */
  readonly promptDispatchStage?: (
    stage: AcpPromptDispatchStage,
    ctx: AcpBeforeMessageInsertContext,
  ) => Promise<void> | void
  /** Optional hook run inside a prompt turn (e.g. deterministic mock mutate-attempt probe). */
  readonly onTurnProbe?: (ctx: AcpTurnProbeHookContext) => Promise<void> | void
  readonly logError?: (message: string) => void
  /** Optional universal `AuthEngine` enforcing ACP v2 caller auth, agent allowlists, workspacePolicy ceilings, and session ownership isolation. */
  readonly auth?: AuthEngine
  /** Optional default STDIO session credential (e.g. from `OA_AUTH_TOKEN` env). */
  readonly sessionCredential?: AuthCredential | string
}

export interface AcpV2Adapter {
  readonly catalog: LoadedAgentCatalog
  readonly registry: AgentBindingRegistry
  readonly storage: MastraCompositeStore
  initialize(params?: AcpInitializeParams): Promise<AcpInitializeResult>
  newSession(params?: AcpNewSessionParams): Promise<AcpNewSessionResult>
  resumeSession(params: AcpResumeSessionParams): Promise<AcpResumeResult>
  prompt(params: AcpPromptParams): Promise<AcpPromptResult>
  cancel(params: AcpCancelParams): Promise<void>
  closeSession(params: AcpCloseSessionParams): Promise<Record<string, never>>
  handleJsonRpcRequest(method: string, params?: unknown): Promise<unknown>
  handleJsonRpcNotification(method: string, params?: unknown): Promise<void>
  getSessionSnapshot(sessionId: string): AcpSessionSnapshot | undefined
  getReplayEntities(sessionId: string): readonly AcpReplayEntityRecord[]
  resolveToolCategory(toolName: string): ToolCategory
  setTestHooks(hooks: {
    readonly onBeforeMessageInsert?: AcpBeforeMessageInsertHook
    readonly promptDispatchStage?: CreateAcpV2AdapterOptions['promptDispatchStage']
  }): void
  dispose(): Promise<void>
}

export interface StartAcpV2StdioServerOptions
  extends Omit<CreateAcpV2AdapterOptions, 'sendClientRequest' | 'sendClientNotification'> {
  readonly input?: Readable
  readonly output?: Writable
  readonly requestTimeoutMs?: number
}

export interface RunningAcpV2StdioServer {
  readonly adapter: AcpV2Adapter
  readonly sendClientRequest: <T = unknown>(method: string, params: unknown) => Promise<T>
  readonly sendClientNotification: (method: string, params: unknown) => Promise<void>
  readonly close: (options?: { readonly drain?: boolean }) => Promise<void>
}

export interface JsonRpcRequestMessage {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null
  readonly method: string
  readonly params?: unknown
}

export interface JsonRpcResponseMessage {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: {
    readonly code: number
    readonly message: string
    readonly data?: unknown
  }
}
