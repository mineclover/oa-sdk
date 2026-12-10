/**
 * In-memory ID-based entity upsert & deterministic ordering tracker for ACP v2 sessions.
 *
 * Tracks `messageId`, `toolCallId`, `planId`, `terminalId`, and `subagentSessionId`
 * strictly in memory per ACP session (NEVER written back to `md-meta` Markdown files).
 */

import type { MastraDBMessage } from '@mastra/core/agent'
import type {
  AcpReplayEntityKind,
  AcpReplayEntityRecord,
  AcpSessionNotification,
} from './types.js'

export interface UpsertReplayEntityInput {
  readonly sessionId: string
  readonly threadId: string
  readonly entityKind: AcpReplayEntityKind
  readonly entityId: string
  readonly status?: string
  readonly updatedAt?: string
  readonly payload: Readonly<Record<string, unknown>>
}

function makeEntityKey(entityKind: AcpReplayEntityKind, entityId: string): string {
  return `${entityKind}:${entityId}`
}

function extractMessageText(message: MastraDBMessage): string {
  const parts = message.content?.parts ?? []
  const textParts = parts
    .map((part) => {
      if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
        return part.text
      }
      return ''
    })
    .filter((t) => t.length > 0)
  if (textParts.length > 0) {
    return textParts.join('')
  }
  if (typeof message.content?.content === 'string') {
    return message.content.content
  }
  return ''
}

export class AcpEntityReplayManager {
  private readonly sessions = new Map<string, Map<string, AcpReplayEntityRecord>>()
  private readonly sessionSeqCounters = new Map<string, number>()

  private nextSeq(sessionId: string): number {
    const next = (this.sessionSeqCounters.get(sessionId) ?? 0) + 1
    this.sessionSeqCounters.set(sessionId, next)
    return next
  }

  upsertEntity(input: UpsertReplayEntityInput): AcpReplayEntityRecord {
    let entityMap = this.sessions.get(input.sessionId)
    if (!entityMap) {
      entityMap = new Map<string, AcpReplayEntityRecord>()
      this.sessions.set(input.sessionId, entityMap)
    }

    const key = makeEntityKey(input.entityKind, input.entityId)
    const existing = entityMap.get(key)
    const seq = this.nextSeq(input.sessionId)
    const record: AcpReplayEntityRecord = {
      seq,
      entityKind: input.entityKind,
      entityId: input.entityId,
      sessionId: input.sessionId,
      threadId: input.threadId,
      ...(input.status !== undefined
        ? { status: input.status }
        : existing?.status !== undefined
          ? { status: existing.status }
          : {}),
      updatedAt: input.updatedAt ?? new Date().toISOString(),
      payload: existing
        ? { ...existing.payload, ...input.payload }
        : { ...input.payload },
    }
    entityMap.set(key, record)
    return record
  }

  recordSessionNotification(
    sessionId: string,
    threadId: string,
    notification: AcpSessionNotification,
  ): AcpReplayEntityRecord | null {
    const update = notification.update
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const messageId = update.messageId ?? `msg:${sessionId}:latest`
        const existing = this.getEntity(sessionId, 'message', messageId)
        const prevText =
          typeof existing?.payload.text === 'string' ? existing.payload.text : ''
        return this.upsertEntity({
          sessionId,
          threadId,
          entityKind: 'message',
          entityId: messageId,
          status: 'streaming',
          payload: {
            role: 'assistant',
            kind: update.sessionUpdate,
            text: `${prevText}${update.content.text}`,
          },
        })
      }
      case 'tool_call': {
        return this.upsertEntity({
          sessionId,
          threadId,
          entityKind: 'tool_call',
          entityId: update.toolCallId,
          status: update.status ?? 'in_progress',
          payload: {
            toolCallId: update.toolCallId,
            title: update.title,
            ...(update.kind ? { kind: update.kind } : {}),
            ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          },
        })
      }
      case 'tool_call_update': {
        return this.upsertEntity({
          sessionId,
          threadId,
          entityKind: 'tool_call',
          entityId: update.toolCallId,
          ...(update.status ? { status: update.status } : {}),
          payload: {
            toolCallId: update.toolCallId,
            ...(update.title ? { title: update.title } : {}),
            ...(update.kind ? { kind: update.kind } : {}),
            ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
          },
        })
      }
      case 'plan': {
        return this.upsertEntity({
          sessionId,
          threadId,
          entityKind: 'plan',
          entityId: `plan:${threadId}`,
          status: 'updated',
          payload: {
            entries: update.entries,
          },
        })
      }
      default:
        return null
    }
  }

  /**
   * Projects persisted Mastra thread messages into replay entities upon `session/resume`
   * without fabricating any active/running run state.
   */
  recordHistoricalMessages(
    sessionId: string,
    threadId: string,
    messages: readonly MastraDBMessage[],
  ): readonly AcpReplayEntityRecord[] {
    const recorded: AcpReplayEntityRecord[] = []
    for (const msg of messages) {
      const createdIso =
        msg.createdAt instanceof Date
          ? msg.createdAt.toISOString()
          : typeof msg.createdAt === 'string'
            ? msg.createdAt
            : new Date().toISOString()
      recorded.push(
        this.upsertEntity({
          sessionId,
          threadId,
          entityKind: 'message',
          entityId: msg.id,
          status: 'persisted',
          updatedAt: createdIso,
          payload: {
            role: msg.role,
            text: extractMessageText(msg),
            restoredFromStorage: true,
          },
        }),
      )
    }
    return recorded
  }

  getEntity(
    sessionId: string,
    entityKind: AcpReplayEntityKind,
    entityId: string,
  ): AcpReplayEntityRecord | undefined {
    return this.sessions.get(sessionId)?.get(makeEntityKey(entityKind, entityId))
  }

  getSnapshot(sessionId: string): readonly AcpReplayEntityRecord[] {
    const entityMap = this.sessions.get(sessionId)
    if (!entityMap) return []
    return [...entityMap.values()].sort((a, b) => a.seq - b.seq)
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId)
    this.sessionSeqCounters.delete(sessionId)
  }
}
