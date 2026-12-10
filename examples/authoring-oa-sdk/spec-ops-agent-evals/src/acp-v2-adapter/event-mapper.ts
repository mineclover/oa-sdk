/**
 * Pure mapper from Mastra `AgentControllerEvent` to `@agentclientprotocol/sdk`
 * `SessionNotification` (`session/update`) payloads.
 *
 * Schema compliance guarantees:
 *   - Every `tool_call` update includes a non-empty `title: string`.
 *   - `ToolCategory` `'mcp'` is ALWAYS mapped to `'other'` (or `'fetch'` for HTTP/fetch tools),
 *     never `'mcp'`, satisfying `@agentclientprotocol/sdk` `zToolKind`.
 */

import type { AgentControllerEvent, ToolCategory } from '@mastra/core/agent-controller'
import type { AcpForegroundState } from '../transport-executors.js'
import type { AcpPlanEntry, AcpSessionNotification, AcpToolKind } from './types.js'

export interface EventMapperContext {
  readonly sessionId: string
  readonly foregroundState?: AcpForegroundState
  readonly resolveToolCategory?: (toolName: string) => ToolCategory | null
  readonly resolveMessageRole?: (messageId: string) => string | undefined
}

function nonEmptyTitle(preferred?: string, fallback?: string): string {
  if (typeof preferred === 'string' && preferred.trim().length > 0) {
    return preferred.trim()
  }
  if (typeof fallback === 'string' && fallback.trim().length > 0) {
    return fallback.trim()
  }
  return 'tool_call'
}

/**
 * Maps Mastra `ToolCategory` (`'read' | 'edit' | 'execute' | 'mcp' | 'other'`)
 * into ACP `ToolKind` (`'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other'`).
 */
export function mapToolCategoryToAcpKind(
  category: ToolCategory | null | undefined,
  toolName?: string,
): AcpToolKind {
  const lower = (toolName ?? '').toLowerCase()
  switch (category) {
    case 'read':
      if (lower.includes('search') || lower.includes('grep') || lower.includes('find')) {
        return 'search'
      }
      return 'read'
    case 'edit':
      if (lower.includes('delete') || lower.includes('remove')) return 'delete'
      if (lower.includes('move') || lower.includes('rename')) return 'move'
      return 'edit'
    case 'execute':
      return 'execute'
    case 'mcp':
      if (lower.includes('fetch') || lower.includes('http') || lower.includes('web')) {
        return 'fetch'
      }
      return 'other'
    case 'other':
    default:
      if (lower.includes('fetch') || lower.includes('http')) {
        return 'fetch'
      }
      return 'other'
  }
}

function mapTaskStatus(
  status: string | undefined,
): AcpPlanEntry['status'] {
  if (status === 'completed' || status === 'done') return 'completed'
  if (status === 'in_progress' || status === 'running') return 'in_progress'
  return 'pending'
}

export function mapControllerEventToAcpUpdates(
  event: AgentControllerEvent,
  context: EventMapperContext,
): readonly AcpSessionNotification[] {
  const { sessionId, foregroundState, resolveToolCategory, resolveMessageRole } = context
  const metaBase = foregroundState ? { foregroundState } : {}

  switch (event.type) {
    case 'agent_start': {
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            updatedAt: new Date().toISOString(),
            _meta: { ...metaBase, foregroundState: 'running', eventType: 'agent_start' },
          },
        },
      ]
    }

    case 'agent_end': {
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            updatedAt: new Date().toISOString(),
            _meta: {
              ...metaBase,
              foregroundState: 'idle',
              eventType: 'agent_end',
              ...(event.reason ? { reason: event.reason } : {}),
              ...(event.abortReason ? { abortReason: event.abortReason } : {}),
            },
          },
        },
      ]
    }

    case 'message_start': {
      // Do not echo inbound signal/user messages as `agent_message_chunk`
      if (event.message.role !== 'assistant') {
        return []
      }
      const parts = event.message.content?.parts ?? []
      const notifications: AcpSessionNotification[] = []
      for (const part of parts) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
          notifications.push({
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: event.message.id,
              content: { type: 'text', text: part.text },
              ...(Object.keys(metaBase).length > 0 ? { _meta: metaBase } : {}),
            },
          })
        }
      }
      return notifications
    }

    case 'message_update': {
      const role = resolveMessageRole?.(event.id)
      if (role && role !== 'assistant') {
        return []
      }
      if (event.event.type === 'text-delta' && event.event.delta.length > 0) {
        return [
          {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: event.id,
              content: { type: 'text', text: event.event.delta },
              ...(Object.keys(metaBase).length > 0 ? { _meta: metaBase } : {}),
            },
          },
        ]
      }
      if (event.event.type === 'reasoning-delta' && event.event.delta.length > 0) {
        return [
          {
            sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              messageId: event.id,
              content: { type: 'text', text: event.event.delta },
              ...(Object.keys(metaBase).length > 0 ? { _meta: metaBase } : {}),
            },
          },
        ]
      }
      return []
    }

    case 'tool_start': {
      const category = resolveToolCategory?.(event.toolName) ?? 'other'
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: event.toolCallId,
            title: nonEmptyTitle(event.title, event.toolName),
            kind: mapToolCategoryToAcpKind(category, event.toolName),
            status: 'in_progress',
            rawInput: event.args,
            _meta: {
              ...metaBase,
              toolName: event.toolName,
            },
          },
        },
      ]
    }

    case 'tool_update': {
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: event.toolCallId,
            status: 'in_progress',
            rawOutput: event.partialResult,
            ...(Object.keys(metaBase).length > 0 ? { _meta: metaBase } : {}),
          },
        },
      ]
    }

    case 'tool_end': {
      const failed = Boolean(event.isError || event.denied)
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: event.toolCallId,
            status: failed ? 'failed' : 'completed',
            rawOutput: event.result,
            _meta: {
              ...metaBase,
              isError: event.isError,
              ...(event.denied ? { denied: true } : {}),
            },
          },
        },
      ]
    }

    case 'tool_approval_required': {
      const category = resolveToolCategory?.(event.toolName) ?? 'other'
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: event.toolCallId,
            title: nonEmptyTitle(event.toolName),
            kind: mapToolCategoryToAcpKind(category, event.toolName),
            status: 'pending',
            rawInput: event.args,
            _meta: {
              ...metaBase,
              foregroundState: 'requires_action',
              approvalRequired: true,
              toolName: event.toolName,
            },
          },
        },
      ]
    }

    case 'tool_suspended': {
      const category = resolveToolCategory?.(event.toolName) ?? 'other'
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: event.toolCallId,
            title: nonEmptyTitle(event.toolName),
            kind: mapToolCategoryToAcpKind(category, event.toolName),
            status: 'pending',
            rawInput: event.args,
            _meta: {
              ...metaBase,
              foregroundState: 'requires_action',
              suspended: true,
              suspendPayload: event.suspendPayload,
            },
          },
        },
      ]
    }

    case 'task_updated': {
      const entries: AcpPlanEntry[] = event.tasks.map((task) => {
        const record = task as unknown as {
          content?: string
          title?: string
          subject?: string
          status?: string
          priority?: string
        }
        const priority =
          record.priority === 'high' || record.priority === 'low' ? record.priority : 'medium'
        return {
          content: nonEmptyTitle(record.content ?? record.subject ?? record.title, 'task'),
          priority,
          status: mapTaskStatus(record.status),
        }
      })
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'plan',
            entries,
            ...(Object.keys(metaBase).length > 0 ? { _meta: metaBase } : {}),
          },
        },
      ]
    }

    case 'error': {
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            updatedAt: new Date().toISOString(),
            _meta: {
              ...metaBase,
              eventType: 'error',
              error: event.error.message,
              ...(event.finishReason ? { finishReason: event.finishReason } : {}),
            },
          },
        },
      ]
    }

    default:
      return []
  }
}
