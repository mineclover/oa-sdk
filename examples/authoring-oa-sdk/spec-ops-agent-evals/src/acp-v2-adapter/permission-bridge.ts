/**
 * Bridges Mastra `AgentController` `tool_approval_required` events to outbound
 * ACP JSON-RPC `session/request_permission` requests and maps responses back
 * to `session.respondToToolApproval(...)`.
 *
 * Guardrails:
 *   - Enforces `workspacePolicy`: tools evaluated as `'deny'` (e.g. mutating tools in
 *     `read-only` mode) are ALWAYS auto-declined and never escalated.
 *   - Maps `ToolCategory` `'mcp'` -> `'other'` (or `'fetch'`), satisfying `@agentclientprotocol/sdk` `zToolKind`.
 *   - Tracks `requires_action` foreground state while waiting for client approval, and
 *     cancels cleanly when `session/cancel` arrives mid-approval.
 */

import type { Session, ToolCategory } from '@mastra/core/agent-controller'
import type { CatalogAgentRuntime, CatalogControllerState } from '../agent-catalog-loader.js'
import type { AcpForegroundState } from '../transport-executors.js'
import { mapToolCategoryToAcpKind } from './event-mapper.js'
import type {
  AcpPermissionOption,
  AcpPermissionRequestParams,
  AcpPermissionResponseResult,
} from './types.js'

const DEFAULT_PERMISSION_OPTIONS: readonly AcpPermissionOption[] = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow_always', name: 'Always allow category', kind: 'allow_always' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
]

export interface PendingPermissionEntry {
  readonly sessionId: string
  readonly toolCallId: string
  readonly toolName: string
  cancelled: boolean
  readonly cancelWaiter?: () => void
}

export interface HandleApprovalRequiredInput {
  readonly sessionId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly args: unknown
  readonly runtime: CatalogAgentRuntime
  readonly session: Session<CatalogControllerState>
  readonly resolveToolCategory: (toolName: string) => ToolCategory
  readonly onForegroundStateChange: (state: AcpForegroundState, toolCallId: string) => void
  readonly isSessionCancelled: () => boolean
  readonly sendClientRequest?: (method: string, params: unknown) => Promise<unknown>
  readonly logError?: (message: string) => void
}

function mapPermissionOutcomeToDecision(
  response: unknown,
): 'approve' | 'always_allow_category' | 'decline' {
  if (!response || typeof response !== 'object') {
    return 'decline'
  }
  const outcome = (response as Partial<AcpPermissionResponseResult>).outcome
  if (!outcome || typeof outcome !== 'object') {
    return 'decline'
  }
  if (outcome.outcome !== 'selected') {
    return 'decline'
  }
  const optionId = outcome.optionId
  if (optionId === 'allow_once') return 'approve'
  if (optionId === 'allow_always') return 'always_allow_category'
  return 'decline'
}

export class AcpPermissionBridge {
  private readonly pendingByToolCallId = new Map<string, PendingPermissionEntry>()
  private readonly pendingBySession = new Map<string, Set<string>>()

  hasPendingForSession(sessionId: string): boolean {
    const ids = this.pendingBySession.get(sessionId)
    return Boolean(ids && ids.size > 0)
  }

  private trackPending(entry: PendingPermissionEntry): void {
    this.pendingByToolCallId.set(entry.toolCallId, entry)
    let set = this.pendingBySession.get(entry.sessionId)
    if (!set) {
      set = new Set<string>()
      this.pendingBySession.set(entry.sessionId, set)
    }
    set.add(entry.toolCallId)
  }

  private untrackPending(sessionId: string, toolCallId: string): void {
    this.pendingByToolCallId.delete(toolCallId)
    const set = this.pendingBySession.get(sessionId)
    if (set) {
      set.delete(toolCallId)
      if (set.size === 0) {
        this.pendingBySession.delete(sessionId)
      }
    }
  }

  cancelSessionPermissions(sessionId: string): void {
    const ids = this.pendingBySession.get(sessionId)
    if (!ids) return
    for (const toolCallId of [...ids]) {
      const entry = this.pendingByToolCallId.get(toolCallId)
      if (entry) {
        entry.cancelled = true
        entry.cancelWaiter?.()
      }
    }
  }

  async handleApprovalRequired(input: HandleApprovalRequiredInput): Promise<void> {
    const {
      sessionId,
      toolCallId,
      toolName,
      args,
      runtime,
      session,
      resolveToolCategory,
      onForegroundStateChange,
      isSessionCancelled,
      sendClientRequest,
      logError,
    } = input

    // 1. Fail-closed WorkspacePolicy check: denied tools NEVER escalate to client prompt
    const policy = runtime.evaluateToolPermission(toolName)
    if (policy === 'deny') {
      session.respondToToolApproval({
        toolCallId,
        decision: 'decline',
        declineContext: {
          reason: 'workspace_policy_denied',
          message: `Tool '${toolName}' is denied under workspacePolicy='${runtime.profile.workspacePolicy}'.`,
        },
      })
      return
    }

    // 2. If already cancelled or no bidirectional client request sender is available, fail-closed
    if (isSessionCancelled() || !sendClientRequest) {
      session.respondToToolApproval({
        toolCallId,
        decision: 'decline',
        declineContext: {
          reason: isSessionCancelled() ? 'cancelled' : 'no_permission_bridge_client',
          message: isSessionCancelled()
            ? 'Tool approval cancelled because session/cancel was requested.'
            : 'No bidirectional ACP client available to answer session/request_permission.',
        },
      })
      return
    }

    let resolveCancelled!: () => void
    const cancelledPromise = new Promise<{ readonly __cancelled: true }>((resolve) => {
      resolveCancelled = () => resolve({ __cancelled: true })
    })

    const entry: PendingPermissionEntry = {
      sessionId,
      toolCallId,
      toolName,
      cancelled: false,
      cancelWaiter: () => {
        entry.cancelled = true
        resolveCancelled()
      },
    }
    this.trackPending(entry)
    onForegroundStateChange('requires_action', toolCallId)

    const category = resolveToolCategory(toolName)
    const requestParams: AcpPermissionRequestParams = {
      sessionId,
      toolCall: {
        toolCallId,
        title: toolName.trim() || 'tool_call',
        kind: mapToolCategoryToAcpKind(category, toolName),
        status: 'pending',
        rawInput: args,
      },
      options: DEFAULT_PERMISSION_OPTIONS,
      _meta: {
        agentId: runtime.profile.id,
        workspacePolicy: runtime.profile.workspacePolicy,
        toolName,
      },
    }

    try {
      const requestPromise = sendClientRequest('session/request_permission', requestParams)
      requestPromise.catch(() => undefined)
      const rawResponse = await Promise.race([requestPromise, cancelledPromise])

      if (
        entry.cancelled ||
        isSessionCancelled() ||
        (rawResponse !== null &&
          typeof rawResponse === 'object' &&
          '__cancelled' in rawResponse)
      ) {
        session.respondToToolApproval({
          toolCallId,
          decision: 'decline',
          declineContext: {
            reason: 'cancelled',
            message: 'Session cancelled while waiting for permission.',
          },
        })
        return
      }

      // Re-verify policy defense-in-depth before honoring client grant
      if (runtime.evaluateToolPermission(toolName) === 'deny') {
        session.respondToToolApproval({
          toolCallId,
          decision: 'decline',
          declineContext: {
            reason: 'workspace_policy_denied',
            message: `Tool '${toolName}' remains denied under workspacePolicy='${runtime.profile.workspacePolicy}'.`,
          },
        })
        return
      }

      const decision = mapPermissionOutcomeToDecision(rawResponse)
      session.respondToToolApproval({
        toolCallId,
        decision,
        ...(decision === 'decline'
          ? {
              declineContext: {
                reason: 'permission_rejected_by_client',
                message: `Client declined permission for tool '${toolName}'.`,
              },
            }
          : {}),
      })
    } catch (err) {
      logError?.(
        `[acp-v2 permission-bridge] session/request_permission failed for toolCallId=${toolCallId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      session.respondToToolApproval({
        toolCallId,
        decision: 'decline',
        declineContext: {
          reason: 'permission_request_error',
          message: err instanceof Error ? err.message : String(err),
        },
      })
    } finally {
      this.untrackPending(sessionId, toolCallId)
      if (!entry.cancelled && !isSessionCancelled() && !this.hasPendingForSession(sessionId)) {
        onForegroundStateChange('running', toolCallId)
      }
    }
  }
}
