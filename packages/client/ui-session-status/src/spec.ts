/** Host reading facts and the Session events that identify a reminder. */
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionReadState } from './types.ts'

/** The creation timestamp binds both explicit reminders and observed completions to one Session lifetime. */
export interface SessionReadRecord {
  readonly sessionId: SessionId
  readonly createdAt: number
  readonly completion?: NonNullable<SessionReadState['completion']> & { readonly turn: number; readonly reason: string }
  readonly readTurn: number
  readonly manualUnread: boolean
  /** Once turn numbers have been reused, a turn-only acknowledgement is ambiguous. */
  readonly requiresToken: boolean
}

/**
 * Identify turn endings that can raise a new reminder.
 * @param event - committed event from the Session log.
 * @returns whether a real turn ended, excluding synthetic restart and fork closers.
 */
export function isCompletion(event: SessionEvent): event is SessionEvent<'turn/end'> {
  return event.type === 'turn/end' && event.data.reason.kind !== 'interrupted' && event.data.reason.kind !== 'forked'
}

/**
 * Recognize a rewind that invalidates the previous completion.
 * @param event - committed event with validated surface references.
 * @returns whether the rewind plugin replaced a range of the conversation.
 */
export function isRewind(event: SessionEvent): boolean {
  if (event.type !== 'user/message' || typeof event.surfaceOp !== 'object') return false
  const source: string = event.data.source.kind
  return source === 'dsh-rewind' && event.data.id.length > 0 && (event.sourceEventSeqs?.length ?? 0) > 0
}

/**
 * Project a Host record for the ordered reading stream.
 * @param record - current Host reading facts.
 * @returns Client-visible positions and the identity of the latest completion, if any.
 */
export function readingState(record: SessionReadRecord): SessionReadState {
  const { sessionId, completion, readTurn, manualUnread } = record
  return {
    sessionId, completedTurn: completion?.turn ?? 0, failed: completion?.reason === 'error', readTurn, manualUnread,
    ...(completion === undefined ? {} : { completion: { seq: completion.seq, time: completion.time, token: completion.token } }),
  }
}
