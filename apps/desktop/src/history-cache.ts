/** Authorized, weighted history LRU owned by the Desktop main process. */
import {
  BYTES_PER_MIB, DEFAULT_HISTORY_CACHE_BUDGET, MAX_HISTORY_CACHE_ENTRIES,
  cacheEntryOverhead, desktopHistoryKey, isBudgetMiB, selectHistory, type DesktopHistoryAllocation,
  type DesktopHistoryCheckout, type DesktopHistoryNotice, type DesktopHistoryScope, type DesktopHistoryUsage,
  type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionAddress, SessionHistoryInvalidation, SessionHistoryRoute } from '@deepseek-ai/dsh-api-session-controller/types'

type Allocation = DesktopHistoryAllocation & { readonly window: DesktopHistoryWindow; readonly ticket: number }
type Cut = { readonly end: number; readonly length: number; readonly ticket: number }
type Ticket = {
  readonly client: object
  readonly address: SessionAddress
  readonly scope: DesktopHistoryScope | undefined
  freshest?: Cut
}
type Route = DesktopHistoryScope & { readonly revoked: boolean }

function serverOf(id: string): string | undefined {
  return id.startsWith('zr~') ? /^zr~([0-9a-f]{8})~.+$/u.exec(id)?.[1] ?? '' : undefined
}

function dependsOn(address: SessionAddress, id: string): boolean {
  return address.kind === 'session' ? address.sessionId === id : address.parentSessionId === id || address.childSessionId === id
}

/** One app/profile pool. Each document must confirm the current Host peer before acquiring tickets. */
export class DesktopHistoryPool {
  private ownerEpoch: string | undefined
  private readonly clients = new Map<object, Map<string, DesktopHistoryScope>>()
  private readonly entries = new Map<string, Allocation>()
  private readonly routes = new Map<string, Route>()
  private readonly tickets = new Map<number, Ticket>()
  private nextTicket = 0
  private revision = 0
  private settingsRevision = -1
  private sessionLimit = DEFAULT_HISTORY_CACHE_BUDGET.historyCacheSessionMiB * BYTES_PER_MIB
  private totalLimit = DEFAULT_HISTORY_CACHE_BUDGET.historyCachePageMiB * BYTES_PER_MIB
  private weight = 0

  /** @param publish Sends invalidations or usage changes to live product documents. */
  constructor(private readonly publish: (notice: DesktopHistoryNotice) => void) {}

  /** @param ownerEpoch Browser peer reported over the private Host IPC. Undefined discards the pool's authority. */
  reset(ownerEpoch?: string): void {
    this.ownerEpoch = ownerEpoch
    this.clients.clear()
    this.entries.clear()
    this.routes.clear()
    this.tickets.clear()
    this.weight = 0
    this.settingsRevision = -1
    this.sessionLimit = DEFAULT_HISTORY_CACHE_BUDGET.historyCacheSessionMiB * BYTES_PER_MIB
    this.totalLimit = DEFAULT_HISTORY_CACHE_BUDGET.historyCachePageMiB * BYTES_PER_MIB
    this.revision++
    this.publish({ type: 'reset' })
  }

  /**
   * @param client Document identity.
   * @param ownerEpoch Authenticated history-owner received by the document.
   * @returns Whether the window can join.
   */
  authorize(client: object, ownerEpoch: string): boolean {
    if (ownerEpoch !== this.ownerEpoch) return false
    if (!this.clients.has(client)) this.clients.set(client, new Map())
    return true
  }

  /** @param client Document with a definitively rejected carrier. */
  withdraw(client: object): void {
    if (!this.clients.has(client)) return
    this.clients.clear()
    this.entries.clear()
    this.routes.clear()
    this.tickets.clear()
    this.weight = 0
    this.revision++
    this.publish({ type: 'reset' })
  }

  /** @param client Document being replaced, closed, or torn down. */
  detach(client: object): void {
    this.clients.delete(client)
    for (const [ticket, value] of this.tickets) if (value.client === client) this.tickets.delete(ticket)
  }

  /**
   * @param client Authorized document.
   * @param route Relay authorization announced on its authenticated carrier.
   */
  route(client: object, route: SessionHistoryRoute): void {
    const local = this.clients.get(client)
    const revision = route.cacheRevision
    const epoch = route.revokedCacheEpoch ?? route.cacheEpoch
    if (local === undefined || epoch === undefined || revision === undefined) return
    const { serverId } = route
    const current = this.routes.get(serverId)
    if (current !== undefined && (revision < current.cacheRevision
      || (revision === current.cacheRevision && epoch !== current.cacheEpoch))) return
    const scope = { serverId, cacheEpoch: epoch, cacheRevision: revision }
    if (route.revokedCacheEpoch !== undefined) {
      if (current?.revoked === true && revision === current.cacheRevision) return
      this.routes.set(serverId, { ...scope, revoked: true })
      if (current !== undefined && current.cacheEpoch !== epoch) this.revokeRoute(current)
      this.revokeRoute(scope)
      return
    }
    if (!route.available || (current?.revoked === true && revision === current.cacheRevision)) return
    this.routes.set(serverId, { ...scope, revoked: false })
    local.set(serverId, scope)
    if (current !== undefined && current.cacheEpoch !== epoch) this.revokeRoute(current)
    // A newly admitted document can now see this Host's allocations, even if the LRU did not change.
    this.changed()
  }

  /**
   * @param client Authorized document.
   * @param address Canonical Session address.
   * @param scope Current paired Host grant.
   * @returns A ticket and optional warm suffix.
   */
  open(client: object, address: SessionAddress, scope: DesktopHistoryScope | undefined): DesktopHistoryCheckout | undefined {
    if (!this.admitted(client, address, scope)) return undefined
    const ticket = ++this.nextTicket
    const key = desktopHistoryKey(address, scope)
    const entry = this.entries.get(key)
    this.tickets.set(ticket, { client, address, scope, ...(entry === undefined ? {} : { freshest: cutOf(entry.window, entry.ticket) }) })
    if (entry === undefined) return { ticket }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return { ticket, window: entry.window }
  }

  /**
   * @param client Authorized document.
   * @param ticket The checkout being returned.
   * @param window A confirmed durable suffix.
   * @param reset Confirmed journal replacement invalidating earlier checkouts.
   */
  release(client: object, ticket: number, window: DesktopHistoryWindow | undefined, reset: boolean): void {
    const active = this.tickets.get(ticket)
    if (active?.client !== client) return
    this.tickets.delete(ticket)
    const { address, scope } = active
    if (window === undefined || !this.admitted(client, address, scope) || !matchesAddress(address, window)) return
    const key = desktopHistoryKey(address, scope)
    const cut = cutOf(window, ticket)
    if (active.freshest !== undefined && (reset ? ticket < active.freshest.ticket : olderCut(cut, active.freshest))) return
    for (const [id, other] of this.tickets) {
      if (desktopHistoryKey(other.address, other.scope) !== key) continue
      if (reset && id < ticket) this.tickets.delete(id)
      else other.freshest = cut
    }
    const overhead = cacheEntryOverhead(key)
    const history = selectHistory(window, Math.min(this.sessionLimit, this.totalLimit) - overhead, false)
    this.delete(key)
    if (history !== undefined) {
      const estimatedBytes = history.weight + overhead
      this.evict(this.totalLimit - estimatedBytes, MAX_HISTORY_CACHE_ENTRIES - 1)
      this.entries.set(key, { address, ...(scope === undefined ? {} : { scope }), estimatedBytes, window: history.window, ticket })
      this.weight += estimatedBytes
    }
    this.changed()
  }

  /**
   * @param client Authorized document.
   * @param id Removed or denied Session.
   * @param scope Exact shared authority affected by the refusal.
   */
  revoke(client: object, id: SessionHistoryInvalidation['sessionId'], scope: DesktopHistoryScope | undefined): void {
    if (!this.clients.has(client) || serverOf(id) !== scope?.serverId || !this.current(client, scope)) return
    this.invalidate(value => value.scope?.cacheEpoch === scope?.cacheEpoch && value.scope?.serverId === scope?.serverId
      && dependsOn(value.address, id))
    this.publish({ type: 'revoked', ...(scope === undefined ? {} : { scope }), sessionId: id })
    this.changed()
  }

  /**
   * @param client Authorized document.
   * @param sessionMiB Per-Session MiB.
   * @param totalMiB Pool MiB.
   * @param revision Accepted Host settings revision.
   */
  budget(client: object, sessionMiB: number, totalMiB: number, revision: number): void {
    if (!this.clients.has(client) || revision <= this.settingsRevision || !isBudgetMiB(sessionMiB) || !isBudgetMiB(totalMiB)) return
    this.settingsRevision = revision
    this.sessionLimit = sessionMiB * BYTES_PER_MIB
    this.totalLimit = totalMiB * BYTES_PER_MIB
    for (const [key, entry] of this.entries) {
      const limit = Math.min(this.sessionLimit, this.totalLimit)
      if (entry.estimatedBytes <= limit) continue
      const overhead = cacheEntryOverhead(key)
      const history = selectHistory(entry.window, limit - overhead, false)
      if (history === undefined) this.delete(key)
      else {
        const estimatedBytes = history.weight + overhead
        this.weight += estimatedBytes - entry.estimatedBytes
        this.entries.set(key, { ...entry, estimatedBytes, window: history.window })
      }
    }
    this.evict(this.totalLimit, MAX_HISTORY_CACHE_ENTRIES)
    this.changed()
  }

  /**
   * @param client Calling document.
   * @returns Only metadata authorized for that document.
   */
  usage(client: object): DesktopHistoryUsage {
    const entries: DesktopHistoryAllocation[] = []
    let usedBytes = 0
    if (this.clients.has(client)) {
      for (const { address, scope, estimatedBytes } of this.entries.values()) {
        if (!this.current(client, scope)) continue
        entries.push({ address, ...(scope === undefined ? {} : { scope }), estimatedBytes })
        usedBytes += estimatedBytes
      }
    }
    return { revision: this.revision, budgetBytes: this.totalLimit, sessionBudgetBytes: this.sessionLimit, usedBytes, entries }
  }

  private current(client: object, scope: DesktopHistoryScope | undefined): boolean {
    if (scope === undefined) return true
    const route = this.routes.get(scope.serverId)
    return route?.cacheEpoch === scope.cacheEpoch && route.cacheRevision === scope.cacheRevision && !route.revoked
      && this.clients.get(client)?.get(scope.serverId)?.cacheEpoch === scope.cacheEpoch
  }

  private admitted(client: object, address: SessionAddress, scope: DesktopHistoryScope | undefined): boolean {
    if (!this.clients.has(client) || !this.current(client, scope)) return false
    return address.kind === 'session' ? serverOf(address.sessionId) === scope?.serverId
      : serverOf(address.parentSessionId) === scope?.serverId && serverOf(address.childSessionId) === scope?.serverId
  }

  private revokeRoute(scope: DesktopHistoryScope): void {
    this.invalidate(value => value.scope?.serverId === scope.serverId && value.scope.cacheEpoch === scope.cacheEpoch)
    for (const scopes of this.clients.values()) {
      if (scopes.get(scope.serverId)?.cacheEpoch === scope.cacheEpoch) scopes.delete(scope.serverId)
    }
    this.publish({ type: 'revoked', scope })
    this.changed()
  }

  private invalidate(matches: (value: Pick<Ticket, 'address' | 'scope'>) => boolean): void {
    for (const [key, entry] of this.entries) if (matches({ address: entry.address, scope: entry.scope })) this.delete(key)
    for (const [ticket, value] of this.tickets) if (matches(value)) this.tickets.delete(ticket)
  }

  private delete(key: string): void {
    const entry = this.entries.get(key)
    if (entry !== undefined) this.weight -= entry.estimatedBytes
    this.entries.delete(key)
  }

  private evict(weight: number, count: number): void {
    for (const key of this.entries.keys()) {
      if (this.weight <= weight && this.entries.size <= count) break
      this.delete(key)
    }
  }

  private changed(): void {
    this.revision++
    this.publish({ type: 'usage' })
  }
}

function matchesAddress(address: SessionAddress, window: DesktopHistoryWindow): boolean {
  const { header } = window
  return address.kind === 'session' ? header.id === address.sessionId && header.origin !== 'subagent'
    : header.id === address.childSessionId && header.origin === 'subagent' && header.parentSession === address.parentSessionId
}

function cutOf(window: DesktopHistoryWindow, ticket: number): Cut {
  return { end: window.entries.at(-1)?.event.seq ?? -1, length: window.entries.length, ticket }
}

function olderCut(next: Cut, previous: Cut): boolean {
  return next.end < previous.end || (next.end === previous.end && (next.length < previous.length
    || (next.length === previous.length && next.ticket < previous.ticket)))
}
