import type { ISessions, SessionBinding, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SerializedPrompt } from '../contract/composer-submission.ts'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { editPrompt } from '../edited-prompt.ts'
import { OfflineOutbox, type OutboxDelivery, type OutboxEntry } from './store.ts'

/** Message and routing information retained until the Host accepts delivery. */
export interface OfflinePrompt extends SerializedPrompt {
  readonly mode: 'queue' | 'steer'
  readonly immediate?: { readonly connection: number; readonly routeEpoch: string | undefined }
  readonly turn?: { readonly seq: SessionSeq; readonly time: number }
}

/**
 * Present prompts whose local wait or outcome the user can act on or follow.
 * @param entry - The current delivery entry.
 * @returns Whether the prompt belongs in the Outbox dock.
 */
export function showOutboxRow(entry: OutboxEntry<OfflinePrompt>): boolean {
  return entry.payload.immediate === undefined || entry.waited === true
    || entry.state === 'blocked' || entry.state === 'ambiguous'
}

interface Target {
  readonly binding: SessionBinding
  readonly routeIdentity: string | undefined
  readonly reference: SessionReference
  readonly stop: () => void
}

const AMBIGUOUS = { kind: 'ambiguous', reason: 'delivery-error' } as const
const MAX_PENDING_PER_SESSION = 32
const MAX_PENDING_PER_PAGE = 128

/** Keeps unsent text in this page and admits it only under its original Session authority. */
export class SessionOutbox {
  /** Per-Session delivery queues owned by this page. */
  readonly queue = new OfflineOutbox<OfflinePrompt>({ deliver: (entry, signal) => this.deliver(entry, signal) })
  private readonly authorityRevision = createSnapshotStore(0)
  private readonly availabilityFaces = new WeakMap<SessionBinding, ObservableSnapshot<boolean>>()
  private readonly onlineSendFaces = new WeakMap<
    ObservableSnapshot<readonly OutboxEntry<OfflinePrompt>[]>, ObservableSnapshot<SessionRequestId | undefined>
  >()
  private readonly targets = new Map<SessionId, Target>()
  private owner: string | undefined
  private connected = false
  private connection = 0

  constructor(private readonly sessions: Pick<ISessions, 'binding' | 'retain'>) {}

  /** Pause delivery while the connection is unavailable. */
  suspend(): void {
    this.connection++
    this.connected = false
    this.queue.pause()
    this.authorityRevision.set(this.authorityRevision.getSnapshot() + 1)
  }

  /**
   * Resume delivery only for Sessions verified against the current owner.
   * @param owner - identity confirmed by this connection.
   */
  authorize(owner: string): void {
    if (this.owner !== owner) this.clear()
    this.owner = owner
    this.connected = true
    for (const id of this.targets.keys()) this.update(id)
    this.authorityRevision.set(this.authorityRevision.getSnapshot() + 1)
  }

  /**
   * Discard staged prompts and release retained Sessions.
   * @param id - affected Session, or all Sessions when authorization ends.
   */
  clear(id?: SessionId): void {
    this.queue.clear(id)
    if (id === undefined) {
      this.owner = undefined
      this.connected = false
      for (const key of this.targets.keys()) this.release(key)
      this.authorityRevision.set(this.authorityRevision.getSnapshot() + 1)
    } else this.release(id)
  }

  /**
   * Observe whether this composer can stage text locally.
   * @param id - composer Session.
   * @returns staging availability for the current binding.
   */
  availability(id: SessionId): ObservableSnapshot<boolean> {
    const binding = this.sessions.binding(id)
    const current = binding === undefined ? undefined : this.availabilityFaces.get(binding)
    if (current !== undefined) return current
    const source: ObservableSnapshot<boolean> = {
      getSnapshot: () => this.available(id),
      subscribe: (listener) => {
        const session = binding?.session.subscribe(listener)
        const queue = this.queue.snapshotFor(id).subscribe(listener)
        const authority = this.authorityRevision.subscribe(listener)
        return () => { session?.(); queue(); authority() }
      },
    }
    if (binding !== undefined) this.availabilityFaces.set(binding, source)
    return source
  }

  /**
   * Observe an immediate send awaiting Host confirmation for one Session.
   * @param id - Session whose composer owns the button.
   * @returns A stable source of the in-flight request identity.
   */
  onlineSend(id: SessionId): ObservableSnapshot<SessionRequestId | undefined> {
    const entries = this.queue.snapshotFor(id)
    const existing = this.onlineSendFaces.get(entries)
    if (existing !== undefined) return existing
    const source = {
      getSnapshot: () => {
        const head = entries.getSnapshot()[0]
        return head?.state === 'sending' && !showOutboxRow(head) ? head.id : undefined
      },
      subscribe: (notify: () => void) => entries.subscribe(notify),
    }
    this.onlineSendFaces.set(entries, source)
    return source
  }

  /**
   * Check whether the page can accept another prompt for later delivery.
   * @param id - target Session.
   * @returns whether the draft owner is verified and the Session needs staging.
   */
  available(id: SessionId): boolean {
    const state = this.sessions.binding(id)?.session.getSnapshot()
    return this.owner !== undefined && state !== undefined && !state.removed && state.promptHistoryOwner === this.owner
      && (!this.connected || state.parkedHistoryOwner === this.owner || this.queue.snapshotFor(id).getSnapshot().length > 0)
  }

  /**
   * Check whether an online send can use this outbox.
   * @param id - target Session.
   * @returns whether the live Session can submit as the authorized owner.
   */
  canTrack(id: SessionId): boolean {
    const authority = this.sessions.binding(id)?.session.getSnapshot().mutationAuthority
    return this.connected && authority !== undefined && authority === this.owner
  }

  /**
   * Retain a prompt under the current Session owner until delivery.
   * @param id - recipient Session.
   * @param text - serialized composer text.
   * @param mode - queue or steering placement.
   * @param quoteRanges - explicit quotes in that text.
   * @returns whether the outbox accepted this prompt.
   */
  stage(id: SessionId, text: string, mode: OfflinePrompt['mode'], quoteRanges?: SerializedPrompt['quoteRanges']): boolean {
    const binding = this.sessions.binding(id)
    if (binding === undefined || (!this.available(id) && !this.canTrack(id)) || text.trim() === '') return false
    const staged = this.available(id)
    const ownCount = this.queue.snapshotFor(id).getSnapshot().length
    const total = this.queue.sessionIds().reduce((sum, key) => sum + this.queue.snapshotFor(key).getSnapshot().length, 0)
    if (ownCount >= MAX_PENDING_PER_SESSION || total >= MAX_PENDING_PER_PAGE) return false
    if (!this.targets.has(id)) {
      const reference = this.sessions.retain(id, { source: 'offlinePrompt' })
      void reference.ready.catch(() => {})
      const unsubscribe = [binding.session.subscribe(() => { this.update(id) }),
        binding.eventSource.subscribe(() => { this.observe(id) }),
        binding.session.projections.faceOf('inbox').subscribe(() => { this.observe(id) }),
        this.queue.snapshotFor(id).subscribe(() => {
          if (this.queue.snapshotFor(id).getSnapshot().length === 0) this.release(id)
        })]
      this.targets.set(id, {
        binding, routeIdentity: binding.session.getSnapshot().promptRouteIdentity, reference,
        stop: () => { for (const off of unsubscribe) off() },
      })
    }
    this.queue.enqueue(id, { text, mode, ...quoteRanges === undefined ? {} : { quoteRanges }, ...this.turnFor(id, mode), ...staged ? {} : {
      immediate: { connection: this.connection, routeEpoch: binding.session.getSnapshot().promptRouteEpoch },
    } })
    this.update(id)
    return true
  }

  /**
   * Replace a waiting prompt and preserve complete quotes outside the edit.
   * @param id - recipient Session.
   * @param requestId - outbox entry to edit.
   * @param text - complete replacement text.
   * @param mode - new placement.
   * @param ranges - surviving quotes tracked by the editor, empty if all were removed.
   * @returns whether the entry accepted the edit.
   */
  edit(
    id: SessionId, requestId: SessionRequestId, text: string, mode: OfflinePrompt['mode'],
    ranges?: SerializedPrompt['quoteRanges'],
  ): boolean {
    const entry = this.queue.snapshotFor(id).getSnapshot().find(row => row.id === requestId)
    if (entry === undefined || text.trim() === '') return false
    const turn = mode === entry.payload.mode && entry.reason !== 'turn-ended' ? entry.payload.turn : this.turnFor(id, mode).turn
    let prompt: SerializedPrompt
    if (ranges === undefined) prompt = editPrompt(entry.payload, text)
    else if (ranges.length === 0) prompt = { text }
    else prompt = { text, quoteRanges: ranges }
    return this.queue.edit(id, requestId, { ...prompt, mode, ...turn === undefined ? {} : { turn } })
  }

  /**
   * Retry a refused prompt using the same request identity.
   * @param id - target Session.
   * @param requestId - blocked prompt to retry.
   * @returns whether the queue scheduled another attempt.
   */
  retry(id: SessionId, requestId: SessionRequestId): boolean {
    const entry = this.queue.snapshotFor(id).getSnapshot().find(row => row.id === requestId)
    return entry?.state === 'blocked' && this.queue.retry(id, requestId)
  }

  private turnFor(id: SessionId, mode: OfflinePrompt['mode']): Pick<OfflinePrompt, 'turn'> {
    if (mode !== 'steer') return {}
    const events = this.sessions.binding(id)?.eventSource.getSnapshot().entries
    const boundary = events?.findLast(({ event }) => event.type === 'turn/start' || event.type === 'turn/end')?.event
    return boundary?.type === 'turn/start' ? { turn: { seq: boundary.seq, time: boundary.time } } : {}
  }

  private update(id: SessionId): void {
    const target = this.targets.get(id)
    if (target === undefined) return
    const state = target.binding.session.getSnapshot()
    if (state.removed || state.promptHistoryOwner !== this.owner || this.sessions.binding(id) !== target.binding
      || state.promptRouteIdentity !== target.routeIdentity) {
      this.clear(id)
      return
    }
    if (this.connected && this.owner !== undefined && state.mutationAuthority === this.owner) {
      this.observe(id)
      this.queue.resume(id)
    } else this.queue.pause(id)
  }

  private observe(id: SessionId): void {
    const target = this.targets.get(id)
    if (!this.connected || this.owner === undefined || target?.binding.session.getSnapshot().mutationAuthority !== this.owner) return
    const entries = this.queue.snapshotFor(id).getSnapshot()
    const head = entries[0]
    if (head === undefined || head.editable) return
    const inbox = target.binding.session.projections.faceOf('inbox').getSnapshot() as InboxState | undefined
    const observedInInbox = inbox !== undefined && [...inbox['next-step'], ...inbox['next-turn']]
      .some(({ source }) => 'rpcId' in source && source.rpcId === head.id)
    const observed = observedInInbox || target.binding.eventSource.getSnapshot().entries.some(({ event }) => {
      if (event.type === 'user/message') return 'rpcId' in event.data.source && event.data.source.rpcId === head.id
      return event.type === 'agent/inbox/spliced'
        && event.data.inserted.some(({ source }) => 'rpcId' in source && source.rpcId === head.id)
    })
    if (observed) this.queue.resolve(id, head.id, 'accepted')
  }

  private release(id: SessionId): void {
    const target = this.targets.get(id)
    if (target === undefined) return
    this.targets.delete(id)
    target.stop()
    target.reference.release()
  }

  private async deliver(entry: OutboxEntry<OfflinePrompt>, signal: AbortSignal): Promise<OutboxDelivery> {
    const target = this.targets.get(entry.sessionId)
    if (target === undefined || !this.connected || this.owner === undefined || signal.aborted) return { kind: 'deferred' }
    const { binding, routeIdentity } = target
    const { session } = binding
    const state = session.getSnapshot()
    if (this.sessions.binding(entry.sessionId) !== binding || state.mutationAuthority !== this.owner
      || state.promptRouteIdentity !== routeIdentity || (routeIdentity !== undefined && state.promptRouteEpoch === undefined)) {
      return { kind: 'deferred' }
    }
    const { text, quoteRanges, mode, turn, immediate } = entry.payload
    const prompt = quoteRanges === undefined ? { text } : { text, quoteRanges }
    const strict = mode === 'steer' && (immediate?.connection !== this.connection || immediate.routeEpoch !== state.promptRouteEpoch)
    if (strict) {
      const current = this.turnFor(entry.sessionId, mode).turn
      if (turn === undefined || current?.seq !== turn.seq || current.time !== turn.time) {
        return { kind: 'blocked', reason: 'turn-ended' }
      }
    }
    try {
      session.beginSubmission({ requestId: entry.id, mode, ...prompt, attachments: [],
        onAccept: () => { this.queue.resolve(entry.sessionId, entry.id, 'accepted') } })
      const result = await session.prompt([{ type: 'text', ...prompt }], mode, signal, entry.id,
        !strict || turn === undefined ? undefined : { startSeq: turn.seq }, state.promptRouteEpoch)
      if (result.ok) return { kind: 'accepted' }
      switch (result.error.code as string) {
        case 'session/prompt-turn-unavailable': return { kind: 'blocked', reason: 'turn-ended' }
        case 'prompt-route-mismatch':
          this.connection++
          return { kind: 'deferred' }
        case 'remote-access/denied':
        case 'remote-unsupported':
        case 'not-shared':
        case 'too-many-invokes':
        case 'session/controls-unconfirmed':
        case 'expected-turn-unsupported':
        case 'session/agent-busy':
        case 'session/model-unavailable': return { kind: 'blocked', reason: 'not-accepted' }
        default: return AMBIGUOUS
      }
    } catch {
      return AMBIGUOUS
    }
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    offlinePrompt: unknown
  }
}
