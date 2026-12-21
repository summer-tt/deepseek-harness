/** Host-authoritative Session reading records and their Remote service. */
import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { SessionReadFollower } from './feed.ts'
import { isCompletion, isRewind, readingState, type SessionReadRecord } from './spec.ts'
import { ReadingStorage } from './storage.ts'
import type { SessionReadAction, SessionReadFrame } from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the Session reading records behind the `sessionStatus` Remote namespace. */
    sessionStatus: SessionStatusService
  }
}

function emptyRecord(sessionId: SessionId, createdAt: number): SessionReadRecord {
  return { sessionId, createdAt, readTurn: 0, manualUnread: false, requiresToken: false }
}

/** Shared owner reading records. No reading operation changes model history. */
export class SessionStatusService extends TypertRemoteService {
  static inject = ['remoteAccess', 'sessions', 'sessionPersistence', 'typert']

  private readonly records = new Map<SessionId, SessionReadRecord>()
  private readonly storage: ReadingStorage
  private closing = false
  private readonly followers = new Set<SessionReadFollower>()

  /** @param ctx - Host services supplying Session events and metadata. */
  constructor(ctx: Context) {
    super(ctx, 'sessionStatus', { namespace: 'sessionStatus' })
    this.storage = new ReadingStorage(ctx, this.records, (record) => { this.publish(record) })
  }

  protected [Service.init](): void {
    this.ctx.effect(() => async () => {
      this.closing = true
      for (const follower of this.followers) follower.close()
      this.followers.clear()
      await this.storage.close()
      this.records.clear()
    }, 'session-status: close followers and finish reading writes')
    this.ctx.on('session/created', (session) => {
      const previous = this.records.get(session.id)
      if (previous && previous.createdAt !== session.header.createdAt) {
        this.replace({ ...emptyRecord(session.id, session.header.createdAt), requiresToken: true })
      }
    })
    this.ctx.on('session/event', (session, event) => {
      if (isRewind(event)) {
        this.replace({ ...emptyRecord(session.id, session.header.createdAt), requiresToken: true,
          manualUnread: this.records.get(session.id)?.manualUnread ?? false })
        return
      }
      if (!isCompletion(event) || !session.isOwnSeq(event.seq)) return
      const previous = this.records.get(session.id) ?? emptyRecord(session.id, session.header.createdAt)
      const turn = event.data.turn
      const reused = previous.completion !== undefined && turn <= previous.completion.turn
      this.replace({ ...previous, requiresToken: reused || previous.requiresToken, readTurn: reused ? 0 : previous.readTurn,
        completion: { seq: event.seq, time: event.time, token: randomUUID(), turn, reason: event.data.reason.kind } })
    })
  }

  /**
   * Update one Session after checking the caller's access. Stale completion tokens have no effect.
   * @param sessionId - Session identity.
   * @param action - explicit reminder change or automatic read-position acknowledgement.
   * @param signal - optional cancellation before the mark reaches storage.
   * @throws RemoteError when closing, access is denied, the Session is missing, or storage fails.
   */
  @Remote
  async mark(sessionId: SessionId, action: SessionReadAction, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    this.assertMarkable(sessionId)
    if (action.type !== 'unread' && (!Number.isSafeInteger(action.throughTurn) || action.throughTurn < 0)) {
      throw new RemoteError('gateway/bad-request', 'throughTurn must be a non-negative safe integer.', {})
    }
    let header = this.ctx.sessions.get(sessionId)?.header
    if (header === undefined) {
      try {
        const stored = await this.ctx.sessionPersistence.stat(sessionId, signal === undefined ? {} : { signal })
        header = this.ctx.sessions.get(sessionId)?.header ?? stored?.header
      } catch (cause) {
        throw this.unavailable(cause)
      }
      this.assertMarkable(sessionId)
      if (header === undefined) throw new RemoteError('session-status/not-found', 'Session no longer exists', { sessionId })
    }
    const createdAt = header.createdAt
    try {
      await this.storage.mark(() => {
        signal?.throwIfAborted()
        this.assertMarkable(sessionId)
        const live = this.ctx.sessions.get(sessionId)
        if (live && live.header.createdAt !== createdAt) return
        const previous = this.records.get(sessionId)
        const record = previous?.createdAt === createdAt ? previous : emptyRecord(sessionId, createdAt)
        if (action.type === 'unread') return { ...record, manualUnread: true }
        const completed = record.completion
        if (action.completionToken !== undefined) {
          if (completed?.token !== action.completionToken || completed.turn !== action.throughTurn) return
        } else if (record.requiresToken && completed !== undefined) return
        const readTurn = Math.max(record.readTurn, Math.min(action.throughTurn, completed?.turn ?? 0))
        const manualUnread = action.type === 'acknowledge' && record.manualUnread
        if (readTurn === record.readTurn && manualUnread === record.manualUnread) return
        return { ...record, readTurn, manualUnread }
      })
    } catch (cause) {
      if (cause instanceof RemoteError) throw cause
      throw this.unavailable(cause)
    }
  }

  /**
   * Follow accessible reading records. Cold receipts arrive as changes after history verification.
   * @param signal - generation cancellation.
   * @returns the baseline and whole-record changes, filtered by Session access.
   * @throws RemoteError when the service is closing.
   */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): AsyncIterable<SessionReadFrame> {
    this.assertOpen()
    signal.throwIfAborted()
    this.storage.restore()
    const allowed = (id: SessionId): boolean => this.ctx.remoteAccess.allows({ kind: 'session', id })
    const follower = new SessionReadFollower()
    const access = this.followAccess(follower, AbortSignal.any([signal, follower.signal]))
    this.followers.add(follower)
    try {
      yield { type: 'baseline', items: [...this.records.values()]
        .filter(record => allowed(record.sessionId)).map(readingState) }
      for await (const frame of follower.read(signal)) {
        if (allowed(frame.state.sessionId)) yield frame
      }
    } finally {
      this.followers.delete(follower)
      follower.close()
      await access
    }
  }

  private async followAccess(follower: SessionReadFollower, signal: AbortSignal): Promise<void> {
    try {
      for await (const frame of this.ctx.remoteAccess.follow(signal)) {
        if (frame.type !== 'baseline') break
      }
    } catch (cause) {
      follower.close(this.unavailable(cause))
    } finally {
      follower.close()
    }
  }

  private assertOpen(): void {
    if (this.closing) throw this.unavailable(new Error('Session status service is closing'))
  }

  private assertMarkable(sessionId: SessionId): void {
    this.assertOpen()
    this.ctx.invocation?.signal.throwIfAborted()
    if (!this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId })) {
      throw new RemoteError('remote-access/denied', 'Reading state is unavailable for this Session.',
        { action: 'sessionStatus/mark', reason: 'no-allow' })
    }
  }

  private replace(record: SessionReadRecord): void {
    this.records.set(record.sessionId, record)
    this.publish(record)
    this.storage.changed()
  }

  private publish(record: SessionReadRecord): void {
    const state = readingState(record)
    for (const follower of this.followers) follower.push({ type: 'changed', state })
  }

  private unavailable(cause: unknown): RemoteError {
    return new RemoteError('session-status/unavailable', `Reading state could not be updated: ${String(cause)}. Try the operation again; reload the page if synchronization is unavailable.`, {}, { cause })
  }
}

export default SessionStatusService
