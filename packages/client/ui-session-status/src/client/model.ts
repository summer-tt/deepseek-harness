/** React-free Client copy of the Host reading records; internal to the Session status plugin. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/remote'
import type { SessionReadAction, SessionReadState } from '../types.ts'
import { ReadingView } from './view.ts'

/** Reading records retained during reconnection; mutations require a ready baseline. */
export interface SessionReadSnapshot {
  readonly items: Readonly<Record<SessionId, SessionReadState>>
  readonly ready: boolean
}

function sameRecord(a: SessionReadState | undefined, b: SessionReadState): boolean {
  return a !== undefined && a.sessionId === b.sessionId && a.completedTurn === b.completedTurn
    && a.failed === b.failed && a.readTurn === b.readTurn && a.manualUnread === b.manualUnread
    && a.completion?.seq === b.completion?.seq && a.completion?.time === b.completion?.time
    && a.completion?.token === b.completion?.token
}

/** Projects the ordered Host stream; mutation responses never replace reading records. */
export class SessionReadModel {
  private readonly pending = new Map<SessionId, SessionReadState>()
  private timer: ReturnType<typeof setTimeout> | undefined

  /** Current reading records and baseline readiness, published synchronously per batch. */
  readonly state: SnapshotStore<SessionReadSnapshot> = createSnapshotStore<SessionReadSnapshot>(
    { items: {}, ready: false }, { flush: 'sync' },
  )

  /** Local main conversation registration, independent of Host reading records. */
  readonly view: ReadingView = new ReadingView()

  /** @param remote - generated `sessionStatus` Remote methods. */
  constructor(private readonly remote: Pick<TypertClientRemote['sessionStatus'], 'mark'>) {}

  /**
   * Replace the complete projection for a new connection.
   * @param items - complete authoritative baseline for the new stream generation.
   */
  replace(items: readonly SessionReadState[]): void {
    this.cancelPending()
    const snapshot = this.state.getSnapshot()
    const next = Object.fromEntries(items.map(item => [item.sessionId, item]))
    if (snapshot.ready && Object.keys(snapshot.items).length === Object.keys(next).length
      && Object.values(next).every(item => sameRecord(snapshot.items[item.sessionId], item))) return
    this.state.set({ items: next, ready: true })
  }

  /**
   * Coalesce complete replacements across the microtasks of one stream burst.
   * @param item - Latest Host record for this Session.
   */
  enqueue(item: SessionReadState): void {
    this.pending.set(item.sessionId, item)
    this.timer ??= setTimeout(() => { this.flush() }, 0)
  }

  private cancelPending(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.pending.clear()
  }

  /** Publish pending changes before selecting a completion for a reading command. */
  flush(): void {
    if (!this.pending.size) return
    const snapshot = this.state.getSnapshot()
    const changes = [...this.pending.values()].filter(item => !sameRecord(snapshot.items[item.sessionId], item))
    this.cancelPending()
    if (!changes.length) return
    const items = { ...snapshot.items, ...Object.fromEntries(changes.map(item => [item.sessionId, item])) }
    this.state.set({ ...snapshot, items })
  }

  /**
   * Accept the next committed record from the ordered subscription.
   * @param item - Committed whole-record change.
   */
  accept(item: SessionReadState): void {
    this.pending.set(item.sessionId, item)
    this.flush()
  }

  /** Retain the last projection while disabling writes until a new baseline. */
  disconnected(): void {
    this.cancelPending()
    this.state.set({ ...this.state.getSnapshot(), ready: false })
  }

  /** Forget the previous grant's records immediately on access revocation. */
  revoked(): void {
    this.cancelPending()
    this.state.set({ items: {}, ready: false })
  }

  /**
   * Mark the Session through the latest completion known to this Client, without optimistically changing it.
   * @param sessionId - known Session identity.
   * @param unread - requested reminder state.
   * @throws when no current baseline exists or the Host or carrier rejects; reconnect to refresh an unknown outcome.
   */
  async mark(sessionId: SessionId, unread: boolean): Promise<void> {
    this.flush()
    const throughTurn = this.state.getSnapshot().items[sessionId]?.completedTurn ?? 0
    await this.send(sessionId, unread ? { type: 'unread' } : { type: 'read', throughTurn })
  }

  /**
   * Acknowledge content received by the visible Session view.
   * @param sessionId - Known Session identity.
   * @param throughTurn - Latest completed turn received in the Session body.
   * @param clearManual - Clear the manual reminder of a Session the main view switched to.
   * @param signal - lifetime of the visible, authorized view.
   */
  async acknowledge(sessionId: SessionId, throughTurn: number, clearManual: boolean, signal?: AbortSignal): Promise<void> {
    await this.send(sessionId, { type: clearManual ? 'read' : 'acknowledge', throughTurn }, signal)
  }

  private async send(sessionId: SessionId, action: SessionReadAction, signal?: AbortSignal): Promise<void> {
    const snapshot = this.state.getSnapshot()
    if (!snapshot.ready) throw new Error('Reading state is unavailable. Reload the page to reconnect.')
    const record = snapshot.items[sessionId]
    if (action.type !== 'unread' && record?.completion !== undefined) {
      if (record.completedTurn !== action.throughTurn) return
      action = { ...action, completionToken: record.completion.token }
    }
    const result = signal === undefined
      ? await this.remote.mark(sessionId, action)
      : await this.remote.mark(sessionId, action, signal)
    if (!result.ok) throw result.error
  }
}
