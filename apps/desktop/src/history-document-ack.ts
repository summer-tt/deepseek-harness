/**
 * Isolated Main-local collector that waits for the live holders of a retired Desktop history
 * generation to acknowledge its invalidation.
 *
 * The collector owns the registry of documents holding an admitted publication, because no
 * existing structure can supply it: the Desktop token map is a `WeakMap` and is therefore not
 * enumerable, and notice fan-out discovers recipients by walking the window list, so the set of
 * documents holding an already admitted publication for one generation cannot be recovered.
 *
 * This module is pure state. It imports no Electron, IPC, filesystem, or renderer input. The
 * document that acknowledged, and the fact that Main handed a publication to a document, arrive
 * as explicit adapter arguments. An acknowledgement therefore proves collection only; it never
 * proves that a renderer applied the invalidation.
 *
 * Two identities are collector-issued and resolved through private tables, never by reading a
 * caller-supplied value:
 *
 * - A generation handle is minted by {@link HistoryDocumentAckCollector.open} and recorded in a
 *   private `WeakMap`. Admission, removal, and retirement resolve a handle through that table, so
 *   a foreign object is unknown and changes nothing. No generation number is ever read from a
 *   caller value, so no arithmetic, no reserved value, and no `NaN` can reach a gate.
 * - A document is any opaque object the adapter uses as the preload-bound token. Membership is
 *   set identity, so no identifier is ever parsed, split, or pattern-matched.
 *
 * Document token lifetime is the adapter's obligation. The collector compares token identity
 * only; it holds no way to tell whether a token object still refers to the document that
 * received the publication. An adapter must therefore discard a token when its document is
 * detached, and must not admit a surviving token object against a newer generation. This is
 * exactly the runtime question that an Electron isolation test must answer before an adapter can
 * rely on it.
 */
import type { SessionAddress } from '@deepseek-ai/dsh-api-session-controller/types'
import type { DesktopHistoryScope } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'

declare const generationBrand: unique symbol

/** Host/profile and Session one invalidation generation belongs to. */
export interface HistoryDocumentScope {
  readonly hostProfile: string
  readonly address: SessionAddress
  readonly remote?: DesktopHistoryScope
}

/**
 * Opaque handle for one invalidation generation, minted only by
 * {@link HistoryDocumentAckCollector.open}.
 *
 * The brand is not constructible outside this module, and the collector records each handle it
 * mints in a private table. Identity is the only thing the collector checks.
 */
export interface HistoryDocumentGeneration {
  readonly [generationBrand]: true
  readonly scope: HistoryDocumentScope
}

/**
 * One wait, addressed by the collector instance that issued it, its own revision, and the
 * retired scope and generation serial. A renderer echoes this whole value when it acknowledges.
 */
export interface HistoryDocumentAckWait {
  readonly mainInstance: string
  readonly revision: number
  readonly scope: HistoryDocumentScope
  readonly generation: number
}

/**
 * How a wait ended.
 *
 * `confirmed` means every captured holder acknowledged, or lost its document and was removed
 * before the deadline. `unconfirmed` means the deadline elapsed or the caller aborted; it is
 * never a success. `unavailable` means the collector instance was replaced.
 */
export type HistoryDocumentAckOutcome = 'confirmed' | 'unconfirmed' | 'unavailable'

/** A wait that has ended. `holders` is the frozen capture size. */
export interface HistoryDocumentAckResult {
  readonly mainInstance: string
  readonly revision: number
  readonly scope: HistoryDocumentScope
  readonly generation: number
  readonly outcome: HistoryDocumentAckOutcome
  readonly holders: number
  readonly acknowledged: number
}

/**
 * Why a retirement produced no wait. Both reasons are fail-closed and neither is a success.
 * The handle is invalidated in either case, so no staged old-generation publication can be
 * admitted afterwards.
 */
export interface HistoryDocumentAckRefusal {
  readonly kind: 'refused'
  readonly reason: 'capacity' | 'closed'
  readonly outcome: 'unconfirmed'
}

/**
 * What retiring one generation produced. `settled` reports a generation with no live holders as
 * a completed empty set, which is distinct from `refused`.
 */
export type HistoryDocumentRetirement =
  | { readonly kind: 'pending'; readonly wait: HistoryDocumentAckWait }
  | { readonly kind: 'settled'; readonly result: HistoryDocumentAckResult }
  | HistoryDocumentAckRefusal

/**
 * Admitting one document against a generation handle.
 *
 * `closed` means the handle was retired, the collector was replaced, or the handle is not one
 * this instance minted. It is a refusal, not a success.
 */
export type HistoryDocumentAdmission = true | 'closed'

/** Captured membership of one still-pending wait. Returned only while the wait can be satisfied. */
export interface HistoryDocumentAckSnapshot {
  readonly scope: HistoryDocumentScope
  readonly generation: number
  readonly revision: number
  readonly holders: readonly object[]
  readonly acknowledged: readonly object[]
}

/** Result of one acknowledgement. `counted` is false for every acknowledgement that must not count. */
export interface HistoryDocumentAckReceipt {
  readonly counted: boolean
  /** Present once the acknowledgement ended the wait, including when it discovered the deadline. */
  readonly result?: HistoryDocumentAckResult
}

/** Required bounds. A retention cap is a deployment choice, so it is supplied rather than defaulted. */
export interface HistoryDocumentAckLimits {
  /** Retired generations retained at once for one scope. A drained record frees its slot. */
  readonly maxRetiredPerScope: number
  /** Retired generations retained at once across every scope, so no set of scopes can grow the total. */
  readonly maxRetiredTotal: number
  /** Milliseconds one wait may stay pending before an acknowledgement stops counting. */
  readonly deadlineMs: number
}

interface Pending {
  readonly wait: HistoryDocumentAckWait
  readonly holders: ReadonlySet<object>
  readonly outstanding: Set<object>
  readonly acknowledged: Set<object>
  /** Absolute clock reading captured at retirement. Never recomputed, so re-reading cannot extend it. */
  readonly expiresAt: number
}

interface ScopeState {
  readonly scope: HistoryDocumentScope
  /** The only handle admission accepts. Undefined once retired, so nothing can join it again. */
  current: HistoryDocumentGeneration | undefined
  /** Documents admitted against `current`. Captured and cleared together at retirement. */
  admitted: Set<object>
  /**
   * Documents removed from `current` because Main saw them detach. A later staged commit must not
   * re-admit one of these, so it cannot be captured into the wait that follows.
   *
   * Re-joining is refused while the adapter still holds the identity: a document that stays
   * reachable can be presented again, and must be refused. Once the adapter drops it the identity
   * is unreachable, so it cannot be offered again and needs no record. A weak set therefore keeps
   * the refusal without pinning every rotated identity for the life of the generation.
   */
  detached: WeakSet<object>
  /** Retired generations still owing an acknowledgement, keyed by that generation's serial. */
  readonly retired: Map<number, Pending>
  /** Monotonic per-scope serial, assigned to a handle when it is minted. */
  serial: number
}

/** What the collector records about each handle it minted. */
interface HandleRecord {
  readonly scope: HistoryDocumentScope
  readonly generation: number
  readonly state: ScopeState
}

function scopeKey(scope: HistoryDocumentScope): string {
  const { address } = scope
  const ids = address.kind === 'session' ? [address.sessionId] : [address.parentSessionId, address.childSessionId, address.mode]
  const remote = scope.remote
  return JSON.stringify([scope.hostProfile, remote?.serverId, remote?.cacheEpoch, remote?.cacheRevision, address.kind, ...ids])
}

/**
 * Waits for the live holders of a retired history generation to acknowledge its invalidation.
 *
 * A scope has at most one current generation. {@link open} reuses the current handle rather than
 * discarding the documents already admitted to it, so opening an already-live scope cannot
 * destroy capture-time evidence. {@link retire} captures that handle's admitted documents and
 * invalidates the handle.
 *
 * Deadlines are absolute, captured when the generation retires. The adapter owns any timer; the
 * collector enforces the same deadline on every acknowledgement and on every removal, so a late
 * acknowledgement or removal stops counting even when no timer callback has run.
 */
export class HistoryDocumentAckCollector {
  private readonly scopes = new Map<string, ScopeState>()
  /** Each handle this instance minted, so a foreign object resolves to nothing. */
  private readonly handles = new WeakMap<HistoryDocumentGeneration, HandleRecord>()
  private nextRevision = 0
  private replaced = false

  /**
   * @param mainInstance Identifier of the Main instance owning this collector. It is the authority
   * waits are issued against, and a wait issued by another instance never counts.
   * @param limits Required retention and deadline bounds.
   * @param now Monotonic millisecond clock. Deadline checks read it; the collector arms no timer.
   */
  constructor(
    readonly mainInstance: string,
    readonly limits: HistoryDocumentAckLimits,
    private readonly now: () => number,
  ) {
    if (!Number.isSafeInteger(limits.maxRetiredPerScope) || limits.maxRetiredPerScope < 1) {
      throw new RangeError('history document ACK maxRetiredPerScope must be a positive integer')
    }
    if (!Number.isSafeInteger(limits.maxRetiredTotal) || limits.maxRetiredTotal < 1) {
      throw new RangeError('history document ACK maxRetiredTotal must be a positive integer')
    }
    if (!Number.isSafeInteger(limits.deadlineMs) || limits.deadlineMs < 1) {
      throw new RangeError('history document ACK deadlineMs must be a positive integer')
    }
  }

  /**
   * Returns the current generation handle for one scope, minting it when the scope has none.
   *
   * An already-live scope returns its existing handle and keeps the documents already admitted
   * to it, so repeated opening cannot discard capture-time evidence. Only {@link retire} starts a
   * new generation. After the Main instance is replaced this allocates nothing.
   * @param scope Host/profile and Session the generation belongs to.
   * @returns The handle to admit documents against and to retire later, or undefined once replaced.
   */
  open(scope: HistoryDocumentScope): HistoryDocumentGeneration | undefined {
    if (this.replaced) return undefined
    const state = this.state(scope)
    if (state.current !== undefined) return state.current
    const handle = this.mint(state)
    state.current = handle
    state.admitted = new Set()
    state.detached = new WeakSet()
    return handle
  }

  /**
   * Admits one document against the current generation handle.
   *
   * This records the moment Main handed that document a publication, so it must never be a
   * renderer self-report. A document admitted twice stays one holder.
   * @param handle Handle returned by {@link open}.
   * @param document Opaque document identity, as bound by the adapter to the token it issued.
   * @returns Whether the document is admitted, or the fail-closed reason it is not.
   */
  admit(handle: HistoryDocumentGeneration, document: object): HistoryDocumentAdmission {
    const record = this.handles.get(handle)
    if (record === undefined) return 'closed'
    if (record.state.current !== handle) return 'closed'
    // A document Main already saw detach cannot rejoin this generation, so a staged commit for it
    // is refused instead of being captured into the wait that follows.
    if (record.state.detached.has(document)) return 'closed'
    record.state.admitted.add(document)
    return true
  }

  /**
   * Forgets one document's admission to the generation the given handle denotes.
   *
   * The handle selects exactly one generation: a current handle removes from the live admission
   * set, and a retired handle removes from that generation's outstanding holders. A handle this
   * instance never minted changes nothing, so a stale or foreign handle cannot drop another
   * generation's holder and produce a false completion.
   *
   * Removal after the captured deadline settles the wait as `unconfirmed`, exactly as a late
   * acknowledgement does.
   * @param handle Handle the document was admitted or captured against.
   * @param document Opaque document identity.
   * @returns The wait result when this removal completed the wait, or undefined.
   */
  remove(handle: HistoryDocumentGeneration, document: object): HistoryDocumentAckResult | undefined {
    const record = this.handles.get(handle)
    if (record === undefined) return undefined
    const { state, generation } = record
    if (state.current === handle) {
      state.admitted.delete(document)
      state.detached.add(document)
      return undefined
    }
    const pending = state.retired.get(generation)
    if (pending === undefined || !pending.outstanding.delete(document)) return undefined
    if (pending.outstanding.size > 0) return undefined
    return this.settle(state, pending, this.now() >= pending.expiresAt ? 'unconfirmed' : 'confirmed')
  }

  /**
   * Captures the current handle's admitted documents and invalidates the handle.
   *
   * Call this before notifying the captured holders. The capture set is frozen here: a document
   * admitted afterwards cannot join it. The handle is invalidated even when the retirement is
   * refused, so a staged old-generation publication cannot publish after a refusal.
   * @param handle Handle returned by {@link open}.
   * @returns The wait to notify, a completed empty set, or the fail-closed reason no wait exists.
   */
  retire(handle: HistoryDocumentGeneration): HistoryDocumentRetirement {
    const record = this.handles.get(handle)
    if (record === undefined) return { kind: 'refused', reason: 'closed', outcome: 'unconfirmed' }
    const { state, generation } = record
    if (state.current !== handle) return { kind: 'refused', reason: 'closed', outcome: 'unconfirmed' }
    const holders = state.admitted
    // Invalidate first: from here on this handle admits nothing, whichever branch returns.
    state.current = undefined
    state.admitted = new Set()
    state.detached = new WeakSet()
    const revision = ++this.nextRevision
    const result = (outcome: HistoryDocumentAckOutcome, acknowledged: number): HistoryDocumentAckResult =>
      ({ mainInstance: this.mainInstance, revision, scope: handle.scope, generation, outcome, holders: holders.size, acknowledged })
    if (holders.size === 0) {
      this.prune(handle.scope)
      return { kind: 'settled', result: result('confirmed', 0) }
    }
    if (state.retired.size >= this.limits.maxRetiredPerScope || this.retiredCount >= this.limits.maxRetiredTotal) {
      // The handle is already invalidated, so this scope owes nothing and holds nothing.
      this.prune(handle.scope)
      return { kind: 'refused', reason: 'capacity', outcome: 'unconfirmed' }
    }
    const pending: Pending = {
      wait: { mainInstance: this.mainInstance, revision, scope: handle.scope, generation },
      holders: new Set(holders), outstanding: new Set(holders), acknowledged: new Set(),
      expiresAt: this.now() + this.limits.deadlineMs,
    }
    state.retired.set(generation, pending)
    return { kind: 'pending', wait: pending.wait }
  }

  /**
   * Records one holder's acknowledgement of exactly one wait.
   *
   * The acknowledgement must name this collector instance and this wait's exact revision, and the
   * document must be one of the captured holders. A document acknowledged after the captured
   * deadline stops counting even when no timer has fired; the receipt then carries the
   * `unconfirmed` result, so a caller that raced the timer still learns the outcome and a timer
   * that fires later finds nothing pending.
   * @param wait The wait the renderer echoes.
   * @param document Opaque document identity; the adapter must bind it to the token it issued.
   * @returns Whether this acknowledgement counted, and the result once the wait has ended.
   */
  acknowledge(wait: HistoryDocumentAckWait, document: object): HistoryDocumentAckReceipt {
    const match = this.match(wait)
    if (match === undefined) return { counted: false }
    const { state, pending } = match
    if (this.now() >= pending.expiresAt) return { counted: false, result: this.settle(state, pending, 'unconfirmed') }
    if (!pending.outstanding.delete(document)) return { counted: false }
    pending.acknowledged.add(document)
    return { counted: true, ...(pending.outstanding.size === 0 ? { result: this.settle(state, pending, 'confirmed') } : {}) }
  }

  /**
   * Ends one pending wait as `unconfirmed` and discards its state.
   *
   * This is the adapter's timer and abort path. Neither it nor the deadline check inside
   * {@link acknowledge} changes any generation: the end of a wait is not a generation change.
   * @param wait The wait to end.
   * @returns The result, or undefined when the wait had already ended.
   */
  expire(wait: HistoryDocumentAckWait): HistoryDocumentAckResult | undefined {
    const match = this.match(wait)
    return match === undefined ? undefined : this.settle(match.state, match.pending, 'unconfirmed')
  }

  /**
   * Reports the captured membership of one still-pending wait.
   * @param wait The wait to inspect.
   * @returns Its holders and acknowledgements, or undefined once it ended.
   */
  snapshot(wait: HistoryDocumentAckWait): HistoryDocumentAckSnapshot | undefined {
    const match = this.match(wait)
    if (match === undefined) return undefined
    const { pending } = match
    return { scope: pending.wait.scope, generation: pending.wait.generation, revision: pending.wait.revision,
      holders: [...pending.holders], acknowledged: [...pending.acknowledged] }
  }

  /**
   * Fails every still-pending wait of this collector instance and closes it to new admissions.
   *
   * A replaced Main instance leaves no confirmed outcome available, and no state survives for a
   * later acknowledgement to revive.
   * @returns The results of the waits that ended because this instance was replaced.
   */
  replaceMain(): readonly HistoryDocumentAckResult[] {
    this.replaced = true
    return this.reset()
  }

  /** Clear an owning Host's generations without reusing Main's document revisions. */
  reset(): readonly HistoryDocumentAckResult[] {
    const results: HistoryDocumentAckResult[] = []
    for (const state of this.scopes.values()) {
      state.current = undefined
      state.admitted = new Set()
      state.detached = new WeakSet()
      for (const pending of [...state.retired.values()]) results.push(this.settle(state, pending, 'unavailable'))
    }
    this.scopes.clear()
    return results
  }

  /** @returns Number of scopes holding any recorded state, so bounded retention is observable. */
  get scopeCount(): number {
    return this.scopes.size
  }

  /** @returns Number of retained retired generations across every scope. */
  get retiredCount(): number {
    let total = 0
    for (const state of this.scopes.values()) total += state.retired.size
    return total
  }

  /** @param scope Host/profile and Session. @returns The recorded state, creating it when absent. */
  private state(scope: HistoryDocumentScope): ScopeState {
    const key = scopeKey(scope)
    const existing = this.scopes.get(key)
    if (existing !== undefined) return existing
    const state: ScopeState = {
      scope, current: undefined, admitted: new Set(), detached: new WeakSet(), retired: new Map(), serial: 0,
    }
    this.scopes.set(key, state)
    return state
  }

  private mint(state: ScopeState): HistoryDocumentGeneration {
    state.serial += 1
    // The brand is a phantom marker; the object carries only the scope the collector recorded.
    const handle = { scope: state.scope } as HistoryDocumentGeneration
    this.handles.set(handle, { scope: state.scope, generation: state.serial, state })
    return handle
  }

  private match(wait: HistoryDocumentAckWait): { state: ScopeState; pending: Pending } | undefined {
    if (wait.mainInstance !== this.mainInstance) return undefined
    const state = this.scopes.get(scopeKey(wait.scope))
    const pending = state?.retired.get(wait.generation)
    if (state === undefined || pending === undefined || pending.wait.revision !== wait.revision) return undefined
    return { state, pending }
  }

  private settle(state: ScopeState, pending: Pending, outcome: HistoryDocumentAckOutcome): HistoryDocumentAckResult {
    state.retired.delete(pending.wait.generation)
    const result: HistoryDocumentAckResult = { mainInstance: pending.wait.mainInstance, revision: pending.wait.revision,
      scope: pending.wait.scope, generation: pending.wait.generation, outcome,
      holders: pending.holders.size, acknowledged: pending.acknowledged.size }
    this.prune(pending.wait.scope)
    return result
  }

  /** Drops a scope that holds no current generation and owes nothing, so state stays bounded. */
  private prune(scope: HistoryDocumentScope): void {
    const key = scopeKey(scope)
    const state = this.scopes.get(key)
    if (state !== undefined && state.current === undefined && state.admitted.size === 0
      && state.retired.size === 0) {
      this.scopes.delete(key)
    }
  }
}
