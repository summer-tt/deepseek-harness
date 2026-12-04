/** Owns the Client's view of the Host's current Session completion receipts. */
import type { ClientRemote, SessionCompletionReadFrame, SessionCompletionReadState } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** The exact completion that a main Chat can acknowledge after it renders. */
export interface UnreadCompletion {
  readonly token: string
  readonly seq: number
  readonly time: number
  readonly turn: number
}

interface CompletionState {
  readonly unread: UnreadCompletion | null
}

/** One status stream per renderer, with whole-roster replacements from the Host or relay. */
export class CompletionReadState {
  private rows = new Map<SessionId, CompletionState>()
  private readonly pending = new Map<SessionId, { completion: UnreadCompletion; signal: AbortSignal }>()
  private readonly confirmed = new Map<SessionId, UnreadCompletion>()
  private lifetime: AbortSignal | undefined

  /**
   * @param confirmedRow - Releases any local fallback for a Session now covered by the Host.
   * @param changed - Publishes the new projection after a complete frame is applied.
   */
  constructor(private readonly confirmedRow: (id: SessionId) => void, private readonly changed: () => void) {}

  /** @param id - Session identity. @returns A Host row, or absence when the Client should use its local fallback. */
  get(id: SessionId): CompletionState | undefined { return this.rows.get(id) }

  /** @param row - Host or relay row. @returns The affirmative state of a supporting Host, when available. */
  private stateOf(row: SessionCompletionReadState): CompletionState | undefined {
    // Older relays can forward records from a Host without the completion extension.
    if (row.completion === undefined || typeof row.completionRead !== 'boolean') return undefined
    this.confirmedRow(row.sessionId)
    if (row.completion === null || row.completionRead) return { unread: null }
    const { token, seq, time } = row.completion
    const previous = this.rows.get(row.sessionId)?.unread
    if (previous?.token === token && previous.seq === seq && previous.time === time
      && previous.turn === row.completedTurn) return { unread: previous }
    return { unread: { token, seq, time, turn: row.completedTurn } }
  }

  /**
   * Apply one Host frame and cancel requests from a retired stream lifetime.
   * @param frame - Full merged baseline or one changed row.
   * @param signal - Current physical stream lifetime.
   */
  accept(frame: SessionCompletionReadFrame, signal: AbortSignal): void {
    if (this.lifetime !== signal) {
      this.pending.clear()
      this.confirmed.clear()
      this.lifetime = signal
    }
    if (frame.type === 'baseline') {
      const next = new Map<SessionId, CompletionState>()
      for (const row of frame.items) {
        const state = this.stateOf(row)
        if (state !== undefined) next.set(row.sessionId, state)
      }
      this.rows = next
      for (const id of this.pending.keys()) this.retire(id)
      for (const id of this.confirmed.keys()) this.retire(id)
    } else {
      const state = this.stateOf(frame.state)
      if (state === undefined) this.rows.delete(frame.state.sessionId)
      else this.rows.set(frame.state.sessionId, state)
      this.retire(frame.state.sessionId)
    }
    this.changed()
  }

  /** Clear authority when the subscription ends or access is revoked. */
  clear(): void {
    this.rows.clear()
    this.pending.clear()
    this.confirmed.clear()
    this.lifetime = undefined
    this.changed()
  }

  /**
   * Acknowledge a current observed completion. The Host's stream still owns the indicator.
   * @param submit - Mark endpoint captured by the owning subscription.
   * @param warn - Diagnostic sink for an unexpected dispatch failure.
   * @param id - Session shown by the main Chat.
   * @param completion - The same receipt the Chat rendered.
   * @param signal - Visibility and render lifetime of the Chat.
   * @returns Settles after dispatch or cancellation. The status stream publishes the result.
   */
  async mark(
    submit: ClientRemote['sessionStatus']['mark'], warn: (error: unknown) => void,
    id: SessionId, completion: UnreadCompletion, signal: AbortSignal,
  ): Promise<void> {
    const lifetime = this.lifetime
    if (lifetime === undefined || lifetime.aborted || signal.aborted || this.rows.get(id)?.unread !== completion
      || this.pending.get(id)?.signal.aborted === false || this.confirmed.has(id)) return
    const request = { completion, signal: AbortSignal.any([lifetime, signal]) }
    this.pending.set(id, request)
    try {
      const result = await submit(id, completion.token, request.signal)
      if (!request.signal.aborted && this.pending.get(id) === request && this.rows.get(id)?.unread === completion
        && result.ok && result.value.marked) this.confirmed.set(id, completion)
    } catch (error: unknown) {
      if (!request.signal.aborted) warn(error)
    } finally {
      if (this.pending.get(id) === request) this.pending.delete(id)
    }
  }

  private retire(id: SessionId): void {
    const current = this.rows.get(id)?.unread
    if (this.pending.get(id)?.completion !== current) this.pending.delete(id)
    if (this.confirmed.get(id) !== current) this.confirmed.delete(id)
  }
}
