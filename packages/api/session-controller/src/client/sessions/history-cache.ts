/** Page-local retention for authorized durable windows and reading positions. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionAddress, SessionHistoryOwner, SessionHistoryRoute, SessionWireHeader } from '../../types.ts'
import type { SessionLiveEventEntry } from '../contract/events.ts'
import { BYTES_PER_MIB, DEFAULT_HISTORY_CACHE_BUDGET, type SessionHistoryCacheBudget } from '../../history-cache-budget.ts'
import { cacheEntryOverhead, isBudgetMiB, MAX_HISTORY_CACHE_ENTRIES, retainedWeightWithin, selectHistory, type RetainedWindow } from '../../history-cache-retention.ts'

const MAX_POSITION_BYTES = 4 * 1024

/** Durable records from one accepted journal cut. */
export interface DurableHistoryWindow {
  readonly header: SessionWireHeader
  readonly historyVersion?: string
  /** Window-local identity for the corresponding immutable, fully assembled history. */
  readonly viewKey?: object
  /** A complete feed without a retained Renderer assembly. */
  readonly cachedTailComplete?: true
  readonly entries: readonly SessionLiveEventEntry[]
  readonly hasMore: boolean
}

/** Owner or route proof, scoped either to presentation or one live transport generation. */
export interface HistoryAuthorization {
  readonly ownerEpoch: SessionHistoryOwner['ownerEpoch']
  readonly route?: SessionHistoryRoute
  readonly supportsExpectedPromptTurn?: true
}

/** Identity and estimated weight of an entry charged to the page budget. */
export interface HistoryCacheAllocation {
  readonly address: SessionAddress
  readonly serverId: SessionHistoryRoute['serverId'] | undefined
  readonly estimatedBytes: number
}

interface CachedSeek {
  readonly authorization: HistoryAuthorization
  readonly historyVersion: string
  readonly entries: readonly SessionLiveEventEntry[]
  readonly weight: number
}

interface CacheEntry {
  readonly seeks: readonly CachedSeek[]
  readonly proofOnly?: HistoryAuthorization
  readonly renderer?: true
  readonly address: SessionAddress
  readonly route: SessionHistoryRoute | undefined
  readonly history: RetainedWindow<DurableHistoryWindow> | undefined
  readonly positions: ReadonlyMap<string, { readonly value: string; readonly bytes: number }>
  readonly weight: number
}

/**
 * Check whether a revoked or removed Session is part of an address.
 * @param address - complete ordinary or direct subagent address.
 * @param sessionId - changed Session identity.
 * @returns whether the address identifies that Session directly or depends on it as a parent.
 */
export function historyDependsOn(address: SessionAddress, sessionId: SessionId): boolean {
  return address.kind === 'session' ? address.sessionId === sessionId
    : address.childSessionId === sessionId || address.parentSessionId === sessionId
}

/**
 * Resolve the Zen virtual Host from both ends of an address.
 * @param address - complete ordinary or direct subagent address.
 * @returns Zen server id, an empty string for a malformed/mixed route, or undefined for local history.
 */
export function historyServer(address: SessionAddress): string | undefined {
  const routeOf = (id: SessionId): string | undefined => id.startsWith('zr~')
    ? /^zr~([0-9a-f]{8})~/u.exec(id)?.[1] ?? ''
    : undefined
  if (address.kind === 'session') return routeOf(address.sessionId)
  const parent = routeOf(address.parentSessionId)
  return parent === routeOf(address.childSessionId) ? parent : ''
}

function cacheKey(address: SessionAddress, authorization: HistoryAuthorization): string {
  const route = authorization.route
  const ids = address.kind === 'session' ? [address.sessionId] : [address.parentSessionId, address.childSessionId, address.mode]
  return JSON.stringify([authorization.ownerEpoch, route?.serverId, route?.continuityEpoch ?? route?.routeEpoch, address.kind, ...ids])
}

/** LRU owned by the Client Session Manager, scoped to the displayed owner and route. */
export class SessionHistoryCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly charges = new WeakMap<RetainedWindow<DurableHistoryWindow>, HistoryCacheAllocation>()
  // Per-view navigation metadata survives eviction of the records. It has its own bounded allowance,
  // equivalent to the position storage reserved for one full set of inactive windows.
  private readonly starts = new Map<string, Pick<CacheEntry, 'address' | 'route'> & { start: number }>()
  private startBytes = 0
  private weight = 0
  private entryBudget = DEFAULT_HISTORY_CACHE_BUDGET.historyCacheSessionMiB * BYTES_PER_MIB
  private pageBudget = DEFAULT_HISTORY_CACHE_BUDGET.historyCachePageMiB * BYTES_PER_MIB
  private generation: number | undefined
  private lastGeneration: number | undefined
  private rejected = false
  private authorizedOwner: HistoryAuthorization | undefined
  private retainedOwner: HistoryAuthorization | undefined
  private readonly routes = new Map<string, SessionHistoryRoute>()
  private readonly routeGrants = new Map<string, HistoryAuthorization>()
  private readonly retainedRoutes = new Map<string, HistoryAuthorization>()
  private readonly allocationAccess = new Map<string, () => void>()

  /**
   * @param allocationChanged - marks an allocation snapshot dirty after a mutation or access update.
   * @param access - current Remote follow or page permission for the addressed Session.
   */
  constructor(
    private readonly allocationChanged?: () => void,
    private readonly access?: (sessionId: SessionId, action?: 'session/page') => ObservableSnapshot<boolean>,
  ) {}

  /** Accepted page limit in estimated bytes. */
  get budgetBytes(): number { return this.pageBudget }

  /**
   * Inspect the budget entries without reading durable records or changing recency.
   * @returns A detached copy of the identity and weight of each retained entry.
   */
  allocation(): readonly HistoryCacheAllocation[] {
    return [...this.entries.values()].map(({ address, route, weight }) => ({
      address, serverId: route?.serverId, estimatedBytes: weight,
    }))
  }

  /**
   * Report the single inactive Desktop view without exposing any event data.
   * @returns The charge of the retained records and their assembled view, if available.
   */
  rendererAllocation(): HistoryCacheAllocation | undefined {
    for (const { renderer, address, route, history } of this.entries.values()) {
      if (!renderer || !history) continue
      let charge = this.charges.get(history)
      if (charge === undefined) {
        charge = { address, serverId: route?.serverId, estimatedBytes: history.weight }
        this.charges.set(history, charge)
      }
      return charge
    }
    return undefined
  }

  /** Discard Renderer data while preserving independently stored reading positions and display starts. */
  clearRendererAllocation(): void {
    for (const [key, entry] of this.entries) {
      if (!entry.renderer || !entry.history) continue
      if (entry.positions.size === 0) this.delete(key)
      else {
        this.weight -= entry.history.weight
        this.entries.set(key, {
          address: entry.address, route: entry.route, positions: entry.positions,
          history: undefined, seeks: [], weight: entry.weight - entry.history.weight,
        })
        this.allocationChanged?.()
      }
      return
    }
  }

  /**
   * Check whether the page retains the requested Session identity.
   * @param sessionId - Session whose presentation metadata may have changed.
   * @returns Whether the cache charges an entry to that Session.
   */
  hasAllocationFor(sessionId: SessionId): boolean {
    for (const { address } of this.entries.values()) {
      if ((address.kind === 'session' ? address.sessionId : address.childSessionId) === sessionId) return true
    }
    return false
  }

  /**
   * Update the inactive cache, preserving entry recency during compaction.
   * @param budget - complete limits in MiB, ignored together if either value is invalid.
   */
  setBudget(budget: SessionHistoryCacheBudget | null | undefined): void {
    if (budget == null) return
    const { historyCacheSessionMiB, historyCachePageMiB } = budget
    if (!isBudgetMiB(historyCacheSessionMiB) || !isBudgetMiB(historyCachePageMiB)) return
    const entryBudget = historyCacheSessionMiB * BYTES_PER_MIB
    const pageBudget = historyCachePageMiB * BYTES_PER_MIB
    if (this.entryBudget === entryBudget && this.pageBudget === pageBudget) return
    const previousEntryLimit = this.entryLimit
    this.entryBudget = entryBudget
    this.pageBudget = pageBudget

    if (this.entryLimit < previousEntryLimit) {
      for (const [key, entry] of this.entries) {
        const historyBudget = this.historyLimit(key)
        const current = entry.history
        const seekBytes = entry.seeks.reduce((sum, seek) => sum + seek.weight, 0)
        if ((current?.weight ?? 0) + seekBytes <= historyBudget && entry.weight <= this.entryLimit) continue
        const history = current && current.weight > historyBudget
          ? selectHistory(withoutView(current.window), historyBudget, false) : current
        const weight = entry.weight - (current?.weight ?? 0) - seekBytes + (history?.weight ?? 0)
        if ((history === undefined && entry.positions.size === 0) || weight > this.entryLimit) this.delete(key)
        else {
          this.entries.set(key, { ...entry, history, weight, seeks: [] })
          this.weight -= entry.weight - weight
        }
      }
    }
    this.evictToFit(this.pageBudget, MAX_HISTORY_CACHE_ENTRIES)
    this.allocationChanged?.()
  }

  /**
   * Withdraw transport authority and invalidate relay entries on a generation change.
   * @param generation - current Connection generation, or undefined after losing it.
   */
  connect(generation: number | undefined): void {
    if (this.generation === generation) return
    this.freeze()
    this.generation = generation
    if (generation !== undefined) this.lastGeneration = generation
    this.rejected = false
  }

  /**
   * Enable history retention under the announced browser owner.
   * @param owner - browser owner announced by the authenticated event stream.
   */
  authorize(owner: SessionHistoryOwner): void {
    if (this.generation === undefined || this.rejected) return
    const proof: HistoryAuthorization = {
      ownerEpoch: owner.ownerEpoch,
      ...(owner.supportsExpectedPromptTurn === true ? { supportsExpectedPromptTurn: true } : {}),
    }
    if (sameOwner(this.authorizedOwner, proof)) return
    if (!sameOwner(this.retainedOwner, proof)) {
      if (this.retainedOwner !== undefined) this.routes.clear()
      this.retainedRoutes.clear()
      this.invalidate(() => true)
      this.retainedOwner = proof
    }
    this.authorizedOwner = { ...proof }
    this.routeGrants.clear()
  }

  /**
   * Update the relay route and evict entries from its previous epoch.
   * @param route - latest authorized availability on one Zen Host.
   */
  updateRoute(route: SessionHistoryRoute): void {
    if (this.generation === undefined || this.rejected) return
    const { serverId, continuityEpoch } = route
    const known = this.routes.get(serverId)
    if (route.available && known && (known.cacheEpoch !== route.cacheEpoch || known.cacheRevision !== route.cacheRevision
      || known.historyPageVersion !== route.historyPageVersion)) {
      this.invalidateRoute(serverId)
      this.routes.set(serverId, route)
      return
    }
    if (typeof continuityEpoch !== 'string' || continuityEpoch.length === 0) {
      if (route.available) {
        const current = this.routes.get(serverId)
        if (current?.routeEpoch === route.routeEpoch && current.queueActionsVersion === route.queueActionsVersion) return
        this.invalidateRoute(serverId)
        this.routes.set(serverId, route)
      } else if (this.isCurrentRoute(route)) this.endRoute(serverId)
      return
    }
    const current = this.routes.get(serverId)
    if (!route.available) {
      if (current?.continuityEpoch !== continuityEpoch || current.routeEpoch !== route.routeEpoch) return
      if ((route.cacheEpoch !== undefined && current.cacheEpoch !== route.cacheEpoch)
        || (route.cacheRevision !== undefined && current.cacheRevision !== route.cacheRevision)) {
        this.endRoute(serverId)
        return
      }
      if (route.suspended === true) this.suspendRoute(serverId)
      else this.endRoute(serverId)
      return
    }
    if (current?.continuityEpoch !== continuityEpoch || current.supportsExpectedPromptTurn !== route.supportsExpectedPromptTurn) {
      this.invalidateRoute(serverId)
    } else {
      if (current.available && current.routeEpoch === route.routeEpoch && current.queueActionsVersion === route.queueActionsVersion) return
      this.routeGrants.delete(serverId)
    }
    this.routes.set(serverId, route)
  }

  /**
   * Temporarily withdraw one route's transport while preserving its verified history.
   * @param serverId Paired Host being suspended.
   */
  suspendRoute(serverId: string): void {
    const route = this.routes.get(serverId)
    if (route?.available !== true) return
    // Main can hold a verified Desktop preview even before this document opens a Session.
    if (this.authorizedOwner && route.continuityEpoch && route.cacheEpoch && !this.retainedRoutes.has(serverId)) {
      this.retainedRoutes.set(serverId, { ownerEpoch: this.authorizedOwner.ownerEpoch, route })
    }
    if (this.rendererAllocation()?.serverId === serverId) this.clearRendererAllocation()
    this.routes.set(serverId, { ...route, available: false, suspended: true })
    this.routeGrants.delete(serverId)
  }

  /**
   * Check whether a verified remote route retains presentation while disconnected.
   * @param serverId Paired Host to inspect.
   * @returns Whether the route is suspended with retained authorization.
   */
  isRelaySuspended(serverId: string): boolean {
    return this.retainedRoutes.has(serverId) && this.routes.get(serverId)?.suspended === true
  }

  /** Whether any relay can retain verified presentation through a disconnect. */
  get hasSuspendedRelay(): boolean {
    for (const serverId of this.retainedRoutes.keys()) if (this.isRelaySuspended(serverId)) return true
    return false
  }

  /**
   * Freeze local entries on carrier loss or erase them on an authorization refusal.
   * @param generation - generation whose event stream or HTTP authorization ended.
   * @param rejected - true for a definitive authorization refusal.
   */
  end(generation: number | undefined, rejected: boolean): void {
    if (generation !== this.generation && !(rejected && this.generation === undefined && generation === this.lastGeneration)) return
    this.rejected = true
    this.freeze()
    if (rejected) this.forgetPresentation()
  }

  /** Discard retained entries when a replacement carrier cannot confirm its owner. */
  forgetPresentation(): void {
    this.authorizedOwner = undefined
    this.retainedOwner = undefined
    this.routes.clear()
    this.retainedRoutes.clear()
    this.routeGrants.clear()
    this.invalidate(() => true)
  }

  /**
   * Discard a relay grant and evict entries associated with its Host.
   * @param serverId - Zen Host whose verified route is obsolete.
   */
  endRoute(serverId: string): void {
    this.routes.delete(serverId)
    this.invalidateRoute(serverId)
  }

  /**
   * Read the latest transport route without creating a presentation grant.
   * @param serverId Paired Host id.
   * @returns Its latest announced transport route.
   */
  currentRoute(serverId: string): SessionHistoryRoute | undefined { return this.routes.get(serverId) }

  /**
   * Fence invalidations against the latest route announcement.
   * @param route - advertised Zen Host and epoch.
   * @returns whether a revocation belongs to the currently advertised route.
   */
  isCurrentRoute(route: Pick<SessionHistoryRoute, 'serverId' | 'routeEpoch'>): boolean {
    return this.routes.get(route.serverId)?.routeEpoch === route.routeEpoch
  }

  /**
   * Return the identity of the grant used to fence asynchronous history reads.
   * @param address - complete ordinary or direct subagent address.
   * @returns live authorization, or undefined for an unconfirmed route.
   */
  authorization(address: SessionAddress): HistoryAuthorization | undefined {
    const owner = this.authorizedOwner
    const server = historyServer(address)
    if (owner === undefined || server === undefined) return owner
    let grant = this.routeGrants.get(server)
    if (grant === undefined) {
      const route = this.routes.get(server)
      if (route?.available !== true) return undefined
      grant = { ownerEpoch: owner.ownerEpoch, route }
      this.routeGrants.set(server, grant)
    }
    return grant
  }

  /** Whether this carrier has yet to confirm an already displayed owner. */
  get awaitingOwner(): boolean { return this.retainedOwner !== undefined && this.authorizedOwner === undefined }

  /** Owner whose local data may still be displayed after transport loss. */
  get localPresentation(): HistoryAuthorization | undefined { return this.retainedOwner }

  /**
   * Grant for already verified local or continuity-verified relay history.
   * @param address - exact Session address associated with the cached content.
   * @returns the current presentation grant, distinct from the physical local request grant.
   */
  presentation(address: SessionAddress): HistoryAuthorization | undefined {
    const serverId = historyServer(address)
    if (serverId === undefined) return this.retainedOwner
    const retained = this.retainedRoutes.get(serverId)
    if (retained !== undefined) return retained
    const authorization = this.authorization(address)
    const route = authorization?.route
    if (authorization === undefined || route?.continuityEpoch === undefined || route.continuityEpoch === '') return authorization
    const proof = { ownerEpoch: authorization.ownerEpoch, route }
    this.retainedRoutes.set(serverId, proof)
    return proof
  }

  /**
   * Read and promote a retained window only while its grant is current.
   * @param address - exact requested Session address.
   * @param grant - currently authorized owner/route.
   * @returns the last confirmed window, if still retained.
   */
  read(address: SessionAddress, grant: HistoryAuthorization): DurableHistoryWindow | undefined {
    if (this.presentation(address) !== grant) return undefined
    const entry = this.touch(cacheKey(address, grant))
    if (entry?.renderer && this.authorization(address) === undefined) return undefined
    return entry?.proofOnly === undefined ? entry?.history?.window : undefined
  }

  /**
   * Check both Remote actions synchronously before publishing a browser window.
   * @param address Ordinary Session or Zen peer resource.
   * @returns Whether the current route supports verified pages and the caller can still read them.
   */
  canSeek(address: SessionAddress): boolean {
    const live = this.authorization(address)
    return address.kind === 'session' && live !== undefined && (!live.route || live.route.historyPageVersion === 4)
      && this.access?.(address.sessionId).getSnapshot() !== false
      && this.access?.(address.sessionId, 'session/page').getSnapshot() !== false
  }

  /**
   * Retire active reads even when access returns before an outstanding reply arrives.
   * @param id Addressed Session resource.
   * @param revoke Withdraw the active Session's authorization.
   * @returns Unsubscribe when the reader leaves.
   */
  watchSeekAccess(id: SessionId, revoke: () => void): () => void {
    const follow = this.access?.(id)
    const page = this.access?.(id, 'session/page')
    const stopFollow = follow?.subscribe(() => { if (!follow.getSnapshot()) revoke() })
    const stopPage = page?.subscribe(() => { if (!page.getSnapshot()) revoke() })
    return () => { stopFollow?.(); stopPage?.() }
  }

  /**
   * Reuse contiguous cached records under one live grant and journal version.
   * @param address Current Session resource.
   * @param version Accepted history version.
   * @param start Inclusive offset.
   * @param end Exclusive offset.
   * @returns An exact range, or a miss at the first gap.
   */
  readSeek(address: SessionAddress, version: string, start: number, end: number): readonly SessionLiveEventEntry[] | undefined {
    const grant = this.presentation(address)
    if (!grant || !this.canSeek(address)) return undefined
    const live = this.authorization(address)
    const seeks = this.touch(cacheKey(address, grant))?.seeks
    if (!seeks?.length) return undefined
    const result: SessionLiveEventEntry[] = []
    while (start < end) {
      const seek = seeks.find((item) => {
        const first = item.entries[0]?.event.seq
        return item.authorization === live && item.historyVersion === version
          && first !== undefined && first <= start && first + item.entries.length > start
      })
      const first = seek?.entries[0]?.event.seq
      if (!seek || first === undefined) return undefined
      result.push(...seek.entries.slice(start - first, end - first))
      start = first + seek.entries.length
    }
    return result
  }

  /**
   * Charge an independent browser target to the same Session and page budgets as its tail.
   * @param address Current Session resource.
   * @param historyVersion Accepted history version.
   * @param entries Validated, contiguous records of one seek.
   */
  retainSeek(address: SessionAddress, historyVersion: string, entries: readonly SessionLiveEventEntry[]): void {
    const grant = this.presentation(address)
    const authorization = this.authorization(address)
    if (!grant || !authorization || !this.canSeek(address)) return
    const key = cacheKey(address, grant)
    const entry = this.entries.get(key)
    if (entry?.proofOnly) return
    const candidate = { authorization, historyVersion, entries, weight: 0 }
    const weight = retainedWeightWithin(candidate, this.historyLimit(key) - (entry?.history?.weight ?? 0))
    if (weight === undefined) return
    const prior = entry?.seeks.filter(item => item.authorization === authorization && item.historyVersion === historyVersion) ?? []
    this.store(key, address, grant, entry?.history, entry?.positions ?? new Map(), false, [{ ...candidate, weight }, ...prior])
  }

  /**
   * Read the display start independently of retained records.
   * @param address Session or subagent whose displayed head the next opening should request.
   * @returns The last expanded start even when byte compaction discarded its records.
   */
  displayedStart(address: SessionAddress): number | undefined {
    const grant = this.presentation(address)
    return grant === undefined ? undefined : this.starts.get(cacheKey(address, grant))?.start
  }

  /**
   * Retain an accepted window or a bounded suffix starting at a durable Turn boundary.
   * @param address Address of the retained history.
   * @param grant Authorization of the accepted journal.
   * @param window Latest durable events. Desktop keeps the records in Main.
   * @param older Consumed pages, newest page first.
   * @param displayedStart Earliest displayed sequence independent of the current reading position.
   * @param renderer Retain this Desktop main view in place of the last one.
   * @param viewKey Claim a settled assembly only after its whole feed fits in the remaining budget.
   * @param atTail Keep consumed pages separate from the next opening.
   */
  retain(address: SessionAddress, grant: HistoryAuthorization, window: DurableHistoryWindow | undefined,
    older: readonly DurableHistoryWindow['entries'][] = [], displayedStart?: number, renderer = false,
    viewKey?: (retained: DurableHistoryWindow) => object | undefined, atTail = false): void {
    if (this.presentation(address) !== grant) return
    const key = cacheKey(address, grant)
    const positions = this.entries.get(key)?.positions ?? new Map()
    if (renderer) this.clearRendererAllocation()
    const historyBudget = this.historyLimit(key)
    const visiblePages = atTail ? [] : older
    let history = window === undefined ? undefined : selectHistory(withoutView(window), historyBudget, false, visiblePages)
    if (renderer && viewKey && history && history.weight <= historyBudget / 2) {
      const identity = viewKey(history.window)
      if (identity) history = { window: { ...history.window, viewKey: identity }, weight: history.weight * 2 }
    } else if (window?.cachedTailComplete && history && history.window.entries === window.entries) {
      // Selection (including later budget shrinkage) clears the proof on any crop.
      const weight = history.weight + 32 + 2 * 'cachedTailComplete'.length + 8
      if (weight <= historyBudget) history = { window: { ...history.window, cachedTailComplete: true }, weight }
    }
    const authorization = this.authorization(address)
    const historyVersion = window?.historyVersion
    const seeks = this.entries.get(key)?.seeks.filter(item =>
      item.historyVersion === historyVersion && item.authorization === authorization) ?? []
    if (atTail && !renderer && history && historyVersion && authorization && this.canSeek(address)) {
      let remaining = historyBudget - history.weight - seeks.reduce((sum, seek) => sum + seek.weight, 0)
      for (const entries of older) {
        const candidate = { authorization, historyVersion, entries, weight: 0 }
        const weight = retainedWeightWithin(candidate, remaining)
        if (weight === undefined) break
        remaining -= weight
        seeks.push({ ...candidate, weight })
      }
    }
    this.store(key, address, grant, history, positions, renderer, seeks)
    if (displayedStart === undefined) return
    const bytes = cacheEntryOverhead(key)
    const limit = MAX_POSITION_BYTES * MAX_HISTORY_CACHE_ENTRIES
    if (bytes > limit || !this.watchAccess(key, address)) return
    if (this.starts.delete(key)) this.startBytes -= bytes
    for (const oldest of this.starts.keys()) {
      if (this.startBytes + bytes <= limit) break
      this.deleteStart(oldest)
    }
    this.starts.set(key, { address, route: grant.route, start: displayedStart })
    this.startBytes += bytes
  }

  /**
   * Clear positions and withdraw affected records until the Host proves an unchanged prefix.
   * @param matches Rewound Session and its dependent readers.
   */
  rewind(matches: (address: SessionAddress) => boolean): void {
    for (const [key, target] of this.starts) if (matches(target.address)) this.deleteStart(key)
    for (const [key, entry] of this.entries) {
      if (!matches(entry.address)) continue
      if (entry.renderer) { this.delete(key); continue }
      const grant = this.presentation(entry.address)
      if (grant === undefined || entry.history?.window.historyVersion === undefined || entry.address.kind !== 'session'
        || cacheKey(entry.address, grant) !== key) {
        this.delete(key)
        continue
      }
      const weight = cacheEntryOverhead(key) + entry.history.weight
      this.weight -= entry.weight - weight
      this.entries.set(key, { ...entry, proofOnly: grant, weight, positions: new Map(), seeks: [] })
      this.allocationChanged?.()
    }
  }

  /**
   * Read a withdrawn window only to check a new Host prefix proof.
   * @param address Address of the pending follow.
   * @param retire Discard the candidate after accepting the replacement opening.
   * @returns A non-displayable candidate under the original presentation grant only.
   */
  rewindCandidate(address: SessionAddress, retire = false): DurableHistoryWindow | undefined {
    const grant = this.presentation(address)
    if (grant === undefined) return undefined
    const key = cacheKey(address, grant)
    const entry = this.entries.get(key)
    if (entry?.proofOnly !== grant) return undefined
    if (retire) this.delete(key)
    return entry.history?.window
  }

  /**
   * Evict addresses and their reading positions selected by the invalidation.
   * @param matches - identifies affected addresses and their route.
   */
  invalidate(matches: (address: SessionAddress, route: SessionHistoryRoute | undefined) => boolean): void {
    for (const [key, target] of this.starts) if (matches(target.address, target.route)) this.deleteStart(key)
    for (const [key, entry] of this.entries) {
      if (matches(entry.address, entry.route)) this.delete(key)
    }
  }

  /**
   * Read and promote an authorized consumer position.
   * @param address - current Session binding's durable address.
   * @param key - consumer-owned position key.
   * @returns a detached copy of the position, if retained for this authorization.
   */
  readPosition(address: SessionAddress, key: string): unknown {
    const grant = this.presentation(address)
    if (grant === undefined) return undefined
    const data = this.touch(cacheKey(address, grant))?.positions.get(key)
    return data === undefined ? undefined : JSON.parse(data.value)
  }

  /**
   * Store a detached position within the shared limits.
   * @param address - current Session binding's durable address.
   * @param key - consumer-owned position key.
   * @param value - a small JSON value, or undefined to remove the entry.
   */
  writePosition(address: SessionAddress, key: string, value: unknown): void {
    const grant = this.presentation(address)
    if (grant === undefined) return
    const id = cacheKey(address, grant)
    const existing = this.entries.get(id)
    if (existing?.proofOnly !== undefined) return
    const positions = new Map(existing?.positions)
    if (value === undefined) positions.delete(key)
    else {
      const keyBytes = retainedWeightWithin(key, MAX_POSITION_BYTES)
      const valueBytes = keyBytes === undefined ? undefined : retainedWeightWithin(value, MAX_POSITION_BYTES - keyBytes)
      if (keyBytes === undefined || valueBytes === undefined) return
      const bytes = keyBytes + valueBytes + 32
      const otherBytes = [...positions].reduce((total, [name, item]) => name === key ? total : total + item.bytes, 0)
      if (otherBytes + bytes > MAX_POSITION_BYTES || !isJsonValue(value)) return
      const encoded = JSON.stringify(value)
      const retained = keyBytes + 2 * encoded.length + 56
      if (otherBytes + retained > MAX_POSITION_BYTES) return
      positions.set(key, { value: encoded, bytes: retained })
    }
    this.store(id, address, grant, existing?.history, positions, existing?.renderer, existing?.seeks)
  }

  private freeze(): void {
    this.clearRendererAllocation()
    for (const serverId of this.routes.keys()) {
      this.suspendRoute(serverId)
      if (!this.retainedRoutes.has(serverId)) this.endRoute(serverId)
    }
    this.authorizedOwner = undefined
  }

  private invalidateRoute(serverId: string): void {
    this.routeGrants.delete(serverId)
    this.retainedRoutes.delete(serverId)
    this.invalidate((_, route) => route?.serverId === serverId)
  }

  private touch(key: string): CacheEntry | undefined {
    const entry = this.entries.get(key)
    if (entry !== undefined) {
      this.entries.delete(key)
      this.entries.set(key, entry)
    }
    return entry
  }

  private delete(key: string): void {
    const entry = this.entries.get(key)
    if (entry === undefined) return
    this.entries.delete(key)
    this.weight -= entry.weight
    this.releaseAccess(key)
    this.allocationChanged?.()
  }

  private deleteStart(key: string): void {
    if (this.starts.delete(key)) this.startBytes -= cacheEntryOverhead(key)
    this.releaseAccess(key)
  }

  private releaseAccess(key: string): void {
    if (this.starts.has(key) || this.entries.has(key)) return
    this.allocationAccess.get(key)?.()
    this.allocationAccess.delete(key)
  }

  private watchAccess(key: string, address: SessionAddress): boolean {
    if (this.allocationAccess.has(key)) return true
    const sessionId = address.kind === 'session' ? address.sessionId : address.childSessionId
    const access = this.access
    if (access === undefined) return true
    const ids = address.kind === 'session' ? [sessionId] : [sessionId, address.parentSessionId]
    const sources = ids.map(id => access(id))
    if (sources.some(source => !source.getSnapshot())) return false
    const stopFollow = sources.map(source => source.subscribe(() => {
      if (source.getSnapshot()) return
      this.deleteStart(key)
      this.delete(key)
    }))
    const page = address.kind === 'session' ? access(sessionId, 'session/page') : undefined
    const stopPage = page?.subscribe(() => {
      const entry = this.entries.get(key)
      if (page.getSnapshot() || !entry?.seeks.length) return
      if (!entry.history && !entry.positions.size) this.delete(key)
      else {
        const bytes = entry.seeks.reduce((sum, seek) => sum + seek.weight, 0)
        this.entries.set(key, { ...entry, seeks: [], weight: entry.weight - bytes })
        this.weight -= bytes
        this.allocationChanged?.()
      }
    })
    this.allocationAccess.set(key, () => {
      for (const stop of stopFollow) stop()
      stopPage?.()
    })
    return true
  }

  private store(
    key: string,
    address: SessionAddress,
    grant: HistoryAuthorization,
    history: RetainedWindow<DurableHistoryWindow> | undefined,
    positions: CacheEntry['positions'],
    renderer = false,
    candidates: readonly CachedSeek[] = [],
  ): void {
    this.delete(key)
    const seeks: CachedSeek[] = []
    let weight = cacheEntryOverhead(key) + (history?.weight ?? 0)
    for (const seek of candidates) {
      if (seek.weight > this.entryLimit - MAX_POSITION_BYTES - weight) continue
      weight += seek.weight
      seeks.push(seek)
    }
    if (history === undefined && positions.size === 0 && seeks.length === 0) return
    for (const position of positions.values()) weight += position.bytes
    if (weight > this.entryLimit || !this.watchAccess(key, address)) return
    // Reserve room before adding the entry so combined weight stays a safe integer.
    this.evictToFit(this.pageBudget - weight, MAX_HISTORY_CACHE_ENTRIES - 1)
    this.entries.set(key, {
      address, route: grant.route, history, seeks, positions, weight, ...(renderer && history ? { renderer: true } : {}),
    })
    this.weight += weight
    this.allocationChanged?.()
  }

  private get entryLimit(): number {
    return Math.min(this.entryBudget, this.pageBudget)
  }

  private historyLimit(key: string): number {
    return this.entryLimit - cacheEntryOverhead(key) - MAX_POSITION_BYTES
  }

  private evictToFit(weight: number, count: number): void {
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= count && this.weight <= weight) break
      this.delete(oldest)
    }
  }
}

function withoutView(window: DurableHistoryWindow): DurableHistoryWindow {
  if (window.viewKey === undefined && window.cachedTailComplete === undefined) return window
  const { viewKey: _, cachedTailComplete: _complete, ...durable } = window
  return durable
}

function sameOwner(current: HistoryAuthorization | undefined, next: HistoryAuthorization): boolean {
  return current?.ownerEpoch === next.ownerEpoch && current.supportsExpectedPromptTurn === next.supportsExpectedPromptTurn
}
