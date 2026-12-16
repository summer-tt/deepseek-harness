import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'

/** Outcome of one admission attempt. Only `accepted` advances the queue without user action. */
export type OutboxDelivery =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'deferred' }
  | { readonly kind: 'blocked'; readonly reason: string }
  | { readonly kind: 'ambiguous'; readonly reason: string }

/** One local prompt. Its payload must be treated as immutable by its callers. */
export interface OutboxEntry<Payload> {
  readonly id: SessionRequestId
  readonly sessionId: SessionId
  readonly payload: Readonly<Payload>
  readonly state: 'pending' | 'sending' | 'blocked' | 'ambiguous'
  readonly editable: boolean
  /** This prompt has waited behind another attempt or for delivery to resume. */
  readonly waited?: true
  readonly reason?: string
}

interface OrderedEntry<Payload> extends OutboxEntry<Payload> {
  readonly order: number
}

interface SessionOutbox<Payload> {
  readonly entries: SnapshotStore<readonly OrderedEntry<Payload>[]>
  ready: boolean
  readinessRevision: number
}

const EMPTY = [] as const

/**
 * Page-local prompt queue. Each Session admits its own entries in FIFO order,
 * with one admission callback in flight across all Sessions. The caller owns
 * Session authorization, connection freshness, and admission evidence.
 */
export class OfflineOutbox<Payload> {
  private readonly queues = new Map<SessionId, SessionOutbox<Payload>>()
  private flight: { readonly sessionId: SessionId; readonly controller: AbortController } | undefined
  private nextOrder = 0
  private scheduled = false

  /**
   * @param options - delivery resolves at Host admission. Return `deferred`
   * only before attempting admission, `blocked` on a definite refusal, and
   * `ambiguous` whenever a sent request may still have been accepted.
   */
  constructor(private readonly options: {
    readonly deliver: (entry: OutboxEntry<Payload>, signal: AbortSignal) => Promise<OutboxDelivery>
  }) {}

  /**
   * Get the stable observable for a Session's local entries.
   * @param sessionId - exact target Session.
   * @returns the read-only snapshot source.
   */
  snapshotFor(sessionId: SessionId): ObservableSnapshot<readonly OutboxEntry<Payload>[]> {
    return this.queueFor(sessionId).entries
  }

  /**
   * List the Sessions with local prompts, including paused entries.
   * @returns the target Session ids.
   */
  sessionIds(): readonly SessionId[] {
    return [...this.queues].filter(([, queue]) => queue.entries.getSnapshot().length > 0).map(([id]) => id)
  }

  /**
   * Add a prompt to a Session's tail. A new Session starts paused.
   * @param sessionId - exact target Session.
   * @param payload - immutable prompt content and delivery intent.
   * @returns the local entry and stable Host request identity.
   */
  enqueue(sessionId: SessionId, payload: Readonly<Payload>): OutboxEntry<Payload> {
    const queue = this.queueFor(sessionId)
    const entry: OrderedEntry<Payload> = {
      id: randomUUID() as SessionRequestId, sessionId, payload, state: 'pending', editable: true, order: ++this.nextOrder,
    }
    const entries = queue.entries.getSnapshot()
    const waiting = entries.length > 0 || this.flight !== undefined
      || [...this.queues.values()].some(other => other.ready && other.entries.getSnapshot()[0]?.state === 'pending')
    const queued: OrderedEntry<Payload> = waiting
      ? { ...entry, waited: true }
      : entry
    queue.entries.set([...entries, queued])
    this.schedule()
    return queued
  }

  /**
   * Replace editable content in place. A blocked entry still requires `retry`.
   * @param sessionId - exact target Session.
   * @param id - local entry identity.
   * @param payload - replacement immutable prompt content and delivery intent.
   * @returns whether the entry was editable and updated.
   */
  edit(sessionId: SessionId, id: SessionRequestId, payload: Readonly<Payload>): boolean {
    return this.update(sessionId, id, entry => entry.editable ? { ...entry, payload } : entry)
  }

  /**
   * Forget a local entry which is not actively sending. Removing an ambiguous
   * entry only dismisses it locally, even when the Host received it.
   * @param sessionId - exact target Session.
   * @param id - local entry identity.
   * @returns whether the entry was removed.
   */
  remove(sessionId: SessionId, id: SessionRequestId): boolean {
    return this.update(sessionId, id, entry => entry.state === 'sending' ? entry : undefined)
  }

  /**
   * Make a blocked or ambiguous entry eligible again. An ambiguous entry
   * retains the original payload and request identity for the retry.
   * @param sessionId - exact target Session.
   * @param id - local entry identity.
   * @returns whether the retry was authorized locally.
   */
  retry(sessionId: SessionId, id: SessionRequestId): boolean {
    return this.update(sessionId, id, (entry) => {
      if (entry.state !== 'blocked' && entry.state !== 'ambiguous') return entry
      const { id, sessionId, payload, editable, order } = entry
      return { id, sessionId, payload, editable, order, state: 'pending', waited: true }
    })
  }

  /**
   * Settle a potentially admitted entry using independent Host evidence.
   * @param sessionId - exact target Session.
   * @param id - local entry identity.
   * @param outcome - admission proof, or definitive non-admission of an ambiguous entry.
   * @returns whether the evidence applied to a current attempt.
   */
  resolve(sessionId: SessionId, id: SessionRequestId, outcome: 'accepted' | 'not-accepted'): boolean {
    return this.update(sessionId, id, (entry) => {
      if (entry.editable) return entry
      if (outcome === 'accepted') return undefined
      if (entry.state === 'sending') return entry
      return { ...entry, state: 'blocked', editable: true, reason: 'not-accepted' }
    })
  }

  /**
   * Open delivery after obtaining a fresh operating view of the Session.
   * @param sessionId - exact target Session.
   */
  resume(sessionId: SessionId): void {
    const queue = this.queueFor(sessionId)
    queue.ready = true
    queue.readinessRevision++
    this.schedule()
  }

  /**
   * Stop new attempts and abort the chosen in-flight callback. Its outcome
   * still matters and the next admission awaits its settlement.
   * @param sessionId - exact target Session, or omit to pause all Sessions.
   */
  pause(sessionId?: SessionId): void {
    for (const [id, queue] of this.queues) {
      if (sessionId !== undefined && id !== sessionId) continue
      queue.ready = false
      const entries = queue.entries.getSnapshot()
      if (entries.some(entry => entry.state === 'pending' && entry.waited !== true)) {
        queue.entries.set(entries.map(entry => entry.state === 'pending' ? { ...entry, waited: true } : entry))
      }
    }
    if (sessionId === undefined || this.flight?.sessionId === sessionId) this.flight?.controller.abort()
  }

  /**
   * Withdraw entries and readiness after the owning authorization is revoked.
   * Any settlement from a withdrawn attempt is discarded.
   * @param sessionId - exact target Session, or omit to clear all Sessions.
   */
  clear(sessionId?: SessionId): void {
    this.pause(sessionId)
    for (const [id, queue] of this.queues) {
      if (sessionId === undefined || id === sessionId) queue.entries.set(EMPTY)
    }
  }

  private queueFor(sessionId: SessionId): SessionOutbox<Payload> {
    let queue = this.queues.get(sessionId)
    if (queue === undefined) {
      queue = { entries: createSnapshotStore(EMPTY), ready: false, readinessRevision: 0 }
      this.queues.set(sessionId, queue)
    }
    return queue
  }

  private update(
    sessionId: SessionId,
    id: SessionRequestId,
    change: (entry: OrderedEntry<Payload>) => OrderedEntry<Payload> | undefined,
  ): boolean {
    const queue = this.queues.get(sessionId)
    const entries = queue?.entries.getSnapshot()
    const current = entries?.find(entry => entry.id === id)
    if (queue === undefined || entries === undefined || current === undefined) return false
    const next = change(current)
    if (next === current) return false
    queue.entries.set(next === undefined
      ? entries.filter(entry => entry !== current)
      : entries.map(entry => entry === current ? next : entry))
    this.schedule()
    return true
  }

  private schedule(): void {
    if (this.scheduled || this.flight !== undefined) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      let next: { queue: SessionOutbox<Payload>; entry: OrderedEntry<Payload> } | undefined
      for (const queue of this.queues.values()) {
        const entry = queue.entries.getSnapshot()[0]
        if (queue.ready && entry?.state === 'pending' && (next === undefined || entry.order < next.entry.order)) {
          next = { queue, entry }
        }
      }
      if (next !== undefined) void this.deliver(next.queue, next.entry)
    })
  }

  private async deliver(queue: SessionOutbox<Payload>, entry: OrderedEntry<Payload>): Promise<void> {
    const controller = new AbortController()
    const { signal } = controller
    const { readinessRevision } = queue
    this.flight = { sessionId: entry.sessionId, controller }
    const sending: OrderedEntry<Payload> = { ...entry, state: 'sending', editable: false }
    queue.entries.set([sending, ...queue.entries.getSnapshot().slice(1)])
    let result: OutboxDelivery
    try {
      result = signal.aborted || queue.entries.getSnapshot()[0] !== sending
        ? { kind: 'deferred' }
        : await this.options.deliver(sending, signal)
    } catch {
      result = { kind: 'ambiguous', reason: signal.aborted ? 'aborted' : 'delivery-error' }
    }
    const [head, ...remaining] = queue.entries.getSnapshot()
    if (head === sending) {
      switch (result.kind) {
        case 'accepted':
          queue.entries.set(remaining)
          break
        case 'deferred':
          // A fresh resume may have arrived while this attempt was unwinding.
          if (queue.readinessRevision === readinessRevision) queue.ready = false
          queue.entries.set([{ ...entry, waited: true }, ...remaining])
          break
        case 'blocked':
        case 'ambiguous': {
          // A refusal of a retry does not settle its earlier ambiguous attempt.
          const editable = entry.editable && result.kind === 'blocked'
          queue.entries.set([{
            ...sending, state: editable ? 'blocked' : 'ambiguous', editable, reason: result.reason,
          }, ...remaining])
          break
        }
      }
    }
    this.flight = undefined
    this.schedule()
  }
}
