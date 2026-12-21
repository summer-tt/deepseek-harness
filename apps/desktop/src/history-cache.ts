/** Authorized, weighted history LRU owned by the Desktop main process. */
import { isDeepStrictEqual } from 'node:util'
import {
  BYTES_PER_MIB, DEFAULT_HISTORY_CACHE_BUDGET, DESKTOP_WARM_OPENING_BYTES, DESKTOP_WARM_OPENING_RECORDS,
  DESKTOP_HISTORY_PAGE_SIZE, type DesktopHistoryCommands, MAX_HISTORY_CACHE_ENTRIES,
  cacheEntryOverhead, desktopHistoryKey, isBudgetMiB, retainedWeightWithin, selectHistory,
  type DesktopHistoryAllocation,
  type DesktopHistoryCheckout, type DesktopHistoryNotice, type DesktopHistoryOpening,
  type DesktopHistoryPageRequest, type DesktopHistoryRetentionRequest,
  type DesktopHistoryScope, type DesktopHistorySeekRequest, type DesktopHistorySeekWindow,
  type DesktopHistoryStagedOpening, type DesktopHistoryUsage, type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import { DesktopHistoryTransfers, collectWindows, type HistoryBlocks } from './history-cache-transfer.ts'
import { DesktopHistoryPages, type HistoryPrefix } from './history-cache-pages.ts'
import { isHistoryRange, readPrivateRelayPage } from './history-cache-validation.ts'
import type { SessionAddress, SessionHistoryInvalidation, SessionHistoryRoute } from '@deepseek-ai/dsh-api-session-controller/types'

type Allocation = DesktopHistoryAllocation & { readonly window: DesktopHistoryWindow; readonly ticket: number }
type Cut = { readonly end: number; readonly length: number; readonly ticket: number }
type Ticket = {
  readonly client: object
  readonly address: SessionAddress
  readonly scope: DesktopHistoryScope | undefined
  readonly paged?: true
  freshest?: Cut
  warming?: boolean
}
/** Exact local history cut confirmed over the private Host channel. */
export interface DesktopHistoryVersion extends Partial<HistoryPrefix> {
  readonly version: string
  /** Newest cut the private Host has attested for this generation. */
  readonly cursor: number
  /**
   * Live journal end reported by the private Host beside the attested cut. A follow opens at
   * the live end, so only this value names the cut a warm opening must reach.
   */
  readonly liveCursor?: number
  readonly window?: DesktopHistoryWindow
}
type HistoryRange = Pick<DesktopHistoryRetentionRequest, 'startSeq' | 'endSeq'>
/**
 * Private range witnesses one retention request may spend. A single request covers at most one logical
 * page, so this bounds a page of alternating held and missing offsets well below its 128 possible gaps
 * while leaving every ordinary contiguous request a single witness.
 */
const MAX_RETAIN_PROOFS = 4
type VersionReader = (id: SessionHistoryInvalidation['sessionId'], range?: HistoryRange,
  knownHistoryVersion?: string) => Promise<DesktopHistoryVersion | undefined>
type RelayPageReader = (id: SessionHistoryInvalidation['sessionId'], scope: DesktopHistoryScope,
  throughSeq: number, beforeSeq: number, signal?: AbortSignal, ifVersion?: string) => Promise<unknown>
type DocumentRoute = DesktopHistoryScope & { readonly routeEpoch: string; readonly paged: boolean }
type Route = DesktopHistoryScope & { readonly revoked: boolean; readonly historyPageVersion?: 4 }

function serverOf(id: string): string | undefined {
  return id.startsWith('zr~') ? /^zr~([0-9a-f]{8})~.+$/u.exec(id)?.[1] ?? '' : undefined
}

function sameScope(a: DesktopHistoryScope | undefined, b: DesktopHistoryScope | undefined): boolean {
  return a?.serverId === b?.serverId && a?.cacheEpoch === b?.cacheEpoch && a?.cacheRevision === b?.cacheRevision
}

function dependsOn(address: SessionAddress, id: string): boolean {
  return address.kind === 'session' ? address.sessionId === id : address.parentSessionId === id || address.childSessionId === id
}

/** One app/profile pool. Each document must confirm the current Host peer before acquiring tickets. */
export class DesktopHistoryPool {
  private readonly pages = new DesktopHistoryPages()
  /** Transfer state lives no longer than the document's active checkout. */
  readonly transfers = new DesktopHistoryTransfers((client, ticket) => this.admittedTicket(client, ticket) !== undefined)
  private readVersion: VersionReader | undefined
  private readRelayPage: RelayPageReader | undefined
  private readonly relayReads = new Map<string, {
    readonly id: SessionHistoryInvalidation['sessionId']
    readonly scope: DesktopHistoryScope
    readonly controller: AbortController
    readonly result: Promise<unknown>
    readonly readers: Map<() => void, number>
  }>()
  private ownerEpoch: string | undefined
  private readonly clients = new Map<object, Map<string, DocumentRoute>>()
  private readonly entries = new Map<string, Allocation>()
  private readonly renderers = new Map<object, DesktopHistoryAllocation>()
  private readonly routes = new Map<string, Route>()
  private readonly tickets = new Map<number, Ticket>()
  private nextTicket = 0
  private revision = 0
  private settingsRevision = -1
  private sessionLimit = DEFAULT_HISTORY_CACHE_BUDGET.historyCacheSessionMiB * BYTES_PER_MIB
  private totalLimit = DEFAULT_HISTORY_CACHE_BUDGET.historyCachePageMiB * BYTES_PER_MIB
  private weight = 0

  /**
   * @param publish Sends invalidations or usage changes to live product documents.
   * @param admitPublication When configured, records the document holding the attested history before returning it.
   * @param retirePublications Dispatches tracked invalidations and returns the channels already notified.
   * @param publishedSessions Lists publications independently of the current cache and tickets.
   */
  constructor(
    private readonly publish: (notice: DesktopHistoryNotice, addressed?: ReadonlySet<object>) => void,
    private readonly admitPublication?: (client: object, address: SessionAddress, version: string, scope?: DesktopHistoryScope) => boolean,
    private readonly retirePublications?: (id: SessionHistoryInvalidation['sessionId'], scope?: DesktopHistoryScope) => ReadonlySet<object>,
    private readonly publishedSessions?: (scope: DesktopHistoryScope) => readonly SessionHistoryInvalidation['sessionId'][],
  ) {}

  /** @param ownerEpoch Authenticated Desktop peer reported over private Host IPC. Undefined discards the pool's authority. */
  reset(ownerEpoch?: string): void {
    this.ownerEpoch = ownerEpoch
    this.readVersion = undefined
    this.setRelayPageReader(undefined)
    this.settingsRevision = -1
    this.sessionLimit = DEFAULT_HISTORY_CACHE_BUDGET.historyCacheSessionMiB * BYTES_PER_MIB
    this.totalLimit = DEFAULT_HISTORY_CACHE_BUDGET.historyCachePageMiB * BYTES_PER_MIB
    this.clearHistory()
  }

  /**
   * @param client Document identity.
   * @param ownerEpoch Authenticated history-owner received by the document.
   * @returns Whether the window can join. Rejection invalidates its existing tickets.
   */
  authorize(client: object, ownerEpoch: string): boolean {
    if (ownerEpoch !== this.ownerEpoch) {
      this.detach(client)
      return false
    }
    if (!this.clients.has(client)) this.clients.set(client, new Map())
    return true
  }

  /** @param readVersion Private version reader owned by the current authenticated Host. */
  setHistoryVersionReader(readVersion: VersionReader | undefined): void {
    if (this.readVersion === readVersion) return
    for (const [ticket, value] of this.tickets) if (value.scope === undefined) this.transfers.drop(ticket)
    this.readVersion = readVersion
  }

  /**
   * @param id Session invalidated by the private Host or a definitive relay version change.
   * @param scope Exact paired Host authorization, omitted for local history.
   */
  invalidateHistoryVersion(id: SessionHistoryInvalidation['sessionId'], scope?: DesktopHistoryScope): void {
    if (serverOf(id) !== scope?.serverId || !this.activeRoute(scope)) return
    this.pages.suspend(id)
    this.discardSessionReaders(id, scope)
    this.retireSession(id, scope)
    this.changed()
  }

  private retireSession(id: SessionHistoryInvalidation['sessionId'], scope?: DesktopHistoryScope): void {
    const addressed = this.retirePublications?.(id, scope)
    this.publish({ type: 'version-invalidated', sessionId: id, ...(scope === undefined ? {} : { scope }) }, addressed)
  }

  /** @param client Document with a definitively rejected carrier. */
  withdraw(client: object): void {
    if (!this.clients.has(client)) return
    this.clearHistory()
  }

  private clearHistory(): void {
    this.cancelRelayReads(() => true)
    this.clients.clear()
    this.renderers.clear()
    this.entries.clear()
    this.pages.clear()
    this.routes.clear()
    this.transfers.clear()
    this.tickets.clear()
    this.weight = 0
    this.revision++
    this.publish({ type: 'reset' })
  }

  /** @param client Document being replaced, closed, or torn down. */
  detach(client: object): void {
    this.clients.delete(client)
    if (this.renderers.delete(client)) this.changed()
    for (const [ticket, value] of this.tickets) if (value.client === client) this.dropTicket(ticket)
  }

  /**
   * @param client Authorized document.
   * @param route Relay authorization announced on its authenticated carrier.
   */
  route(client: object, route: SessionHistoryRoute): void {
    const local = this.clients.get(client)
    const previous = local?.get(route.serverId)
    if (previous && route.revokedCacheEpoch === undefined && !route.available && previous.routeEpoch === route.routeEpoch) {
      local?.delete(route.serverId)
      this.withdrawRoute(client, route.serverId)
      return
    }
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
      this.revokeRoute(current?.cacheEpoch === epoch ? current : scope, scope)
      return
    }
    if (!route.available || (current?.revoked === true && revision === current.cacheRevision)) return
    const historyPageVersion = route.historyPageVersion === 4 ? 4 : undefined
    this.routes.set(serverId, { ...scope, revoked: false, ...(historyPageVersion === undefined ? {} : { historyPageVersion }) })
    if (current !== undefined && !sameScope(current, scope)) this.revokeRoute(current)
    if (previous && (previous.paged !== (historyPageVersion === 4) || previous.routeEpoch !== route.routeEpoch)) {
      this.withdrawRoute(client, serverId)
    }
    local.set(serverId, { ...scope, routeEpoch: route.routeEpoch, paged: historyPageVersion === 4 })
    if (historyPageVersion === 4) {
      for (const [key, entry] of this.entries) {
        if (entry.scope?.serverId === serverId && entry.scope.cacheEpoch === scope.cacheEpoch) this.delete(key)
      }
    }
    // A newly admitted document can now see this Host's allocations, even if the LRU did not change.
    this.changed()
  }

  private withdrawRoute(client: object, serverId: string): void {
    for (const [ticket, value] of this.tickets) {
      if (value.client === client && value.scope?.serverId === serverId) this.dropTicket(ticket)
    }
    if (this.renderers.get(client)?.scope?.serverId === serverId) this.renderers.delete(client)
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
    if (address.kind === 'session' && (scope === undefined ? this.readVersion !== undefined
      : this.clients.get(client)?.get(scope.serverId)?.paged === true)) {
      this.tickets.set(ticket, { client, address, scope, paged: true })
      const journal = this.pages.previewJournal(address.sessionId)
      return journal !== undefined && sameScope(journal.scope, scope)
        ? { ticket, paged: true, preview: true } : { ticket, paged: true }
    }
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
    this.dropTicket(ticket)
    if (active.paged === true || window?.historyVersion !== undefined) return
    const { address, scope } = active
    if (address.kind === 'session' && scope !== undefined && this.routes.get(scope.serverId)?.historyPageVersion === 4) return
    if (window === undefined || !this.admitted(client, address, scope) || !matchesAddress(address, window.header)) return
    const key = desktopHistoryKey(address, scope)
    const cut = cutOf(window, ticket)
    if (!reset && active.freshest !== undefined && olderCut(cut, active.freshest)) return
    for (const [id, other] of this.tickets) {
      if (desktopHistoryKey(other.address, other.scope) !== key) continue
      if (reset) this.dropTicket(id)
      else other.freshest = cut
    }
    const overhead = cacheEntryOverhead(key)
    const history = selectHistory(window, Math.min(this.freeFor(address, scope), this.freeTotal()) - overhead, false)
    this.delete(key)
    if (history !== undefined) {
      const estimatedBytes = history.weight + overhead
      this.evict(this.freeTotal() - estimatedBytes, MAX_HISTORY_CACHE_ENTRIES - 1)
      this.pages.trim(this.sessionLimit, this.freeTotal() - this.weight - estimatedBytes)
      this.entries.set(key, { address, ...(scope === undefined ? {} : { scope }), estimatedBytes, window: history.window, ticket })
      this.weight += estimatedBytes
    }
    this.changed()
  }

  /**
   * @param client Authorized document.
   * @param ticket Live local checkout.
   * @param request Exact local range requested from the private Host.
   */
  async retain(client: object, ticket: number, request: DesktopHistoryRetentionRequest): Promise<void> {
    const active = this.tickets.get(ticket)
    if (active?.client !== client || active.paged !== true || active.address.kind !== 'session') return
    const { historyVersion, startSeq, endSeq } = request
    const id = active.address.sessionId
    // Only the offsets this window obtained but the pool does not hold yet cross the private channel.
    // Each gap is recomputed after the previous proof, so an interleaved retention or version removal
    // cannot be re-read or resurrected. The proof budget bounds one page of alternating cached and
    // missing offsets to a fixed number of serial private round trips; what it leaves out stays a miss
    // that the ordinary Host page path still serves.
    let from = startSeq
    for (let proof = 0; proof < MAX_RETAIN_PROOFS; proof += 1) {
      const gap = this.pages.missingRange(id, historyVersion, from, endSeq)
      if (gap === undefined) return
      const retained = await this.checked(client, ticket, historyVersion, gap.endSeq - 1, (_id, current) => {
        const window = current.window
        if (window === undefined) return false
        const { previousHistoryVersion, unchangedBeforeSeq } = current
        const prefix = previousHistoryVersion !== undefined && unchangedBeforeSeq !== undefined
          ? { previousHistoryVersion, unchangedBeforeSeq } : undefined
        const sessionBytes = this.freeFor(active.address)
        if (this.pages.retain(historyVersion, window, sessionBytes, this.freeTotal() - this.weight, undefined, prefix)) this.changed()
        this.pages.observeCut(id, historyVersion, current.liveCursor ?? current.cursor)
        return true
      }, { range: gap })
      // Stop this retention when the first proof is unavailable instead of paying for further witnesses.
      // A later retain request compares again and may still succeed once the private Host answers.
      if (retained !== true) return
      from = gap.endSeq
    }
  }

  /**
   * Record the exact opening a renderer accepted, so a later open of the same
   * generation can offer it. Nothing is released by recording it: {@link candidate}
   * re-checks the version, the current cut, and the retained bytes on every use.
   * @param client Authorized document.
   * @param ticket Live local checkout.
   * @param opening Accepted half-open opening range and its authorizing version.
   */
  adopt(client: object, ticket: number, opening: DesktopHistoryOpening): void {
    const active = this.tickets.get(ticket)
    if (active?.client !== client || active.paged !== true || active.address.kind !== 'session'
      || !retainableOpening(opening)) return
    if (this.pages.acceptOpening(active.address.sessionId, opening)) this.changed()
  }

  /**
   * Return already admitted records under the current document grant, without requesting a remote acknowledgement.
   * @param client Authorized main document.
   * @param ticket Live paged checkout.
   * @returns A cached preview or a miss. A preview never establishes a new authoritative cut.
   */
  preview(client: object, ticket: number): DesktopHistoryWindow | undefined {
    const active = this.admittedTicket(client, ticket)
    if (active === undefined) return undefined
    const journal = this.pages.previewJournal(active.address.sessionId)
    if (journal === undefined || !sameScope(active.scope, journal.scope)) return undefined
    const preview = this.pages.preview(journal)
    if (!preview || this.admitPublication?.(client, active.address, journal.version, active.scope) === false) return undefined
    return preview
  }

  /**
   * Resolve the one warm opening this ticket may send as a follow hint.
   * @param client Authorized document.
   * @param ticket Live local checkout.
   * @returns A bounded exact body for the latest accepted opening of this generation, or a miss.
   */
  async candidate(client: object, ticket: number): Promise<DesktopHistoryStagedOpening | undefined> {
    const active = this.admittedTicket(client, ticket)
    if (active === undefined) return undefined
    const id = active.address.sessionId
    const opening = this.pages.acceptedOpening(id)
    const current = await this.recheck(client, ticket, active, opening)
    if (opening === undefined || current === undefined || this.tickets.get(ticket) !== active) return undefined
    const entries = this.pages.readRange(id, opening.historyVersion, opening.startSeq, opening.endSeq)
    if (entries === undefined || entries.length !== opening.endSeq - opening.startSeq) {
      // A partially evicted range cannot be offered again, so its descriptor is dropped.
      this.dropOpening(id)
      return undefined
    }
    const staged: DesktopHistoryStagedOpening = { ...opening, entries }
    if (retainedWeightWithin(staged, DESKTOP_WARM_OPENING_BYTES) === undefined
      || (active.scope === undefined && this.admitPublication?.(client, active.address, opening.historyVersion) === false)) return undefined
    return staged
  }

  /**
   * Re-check, against the current private Host, that a ticket may publish a held opening.
   * This is the same test {@link candidate} applies, without transferring any body, so a
   * caller can re-validate asynchronously after a body was already chosen.
   * @param client Authorized document.
   * @param ticket Live local checkout.
   * @param opening Descriptor the caller holds a body for.
   * @returns Whether that body still matches this ticket, version, and live cut.
   */
  async verify(client: object, ticket: number, opening: DesktopHistoryOpening): Promise<boolean> {
    const active = this.admittedTicket(client, ticket)
    if (active === undefined) return false
    const stored = this.pages.acceptedOpening(active.address.sessionId)
    // The descriptor arrives as a structured clone over IPC, so it is never the stored object.
    // Match its fields, then re-check the stored reference so the asynchronous identity test in
    // recheck still detects a descriptor replaced while this call was in flight.
    if (stored === undefined || !sameDescriptor(stored, opening)) return false
    return await this.recheck(client, ticket, active, stored) !== undefined
      && this.tickets.get(ticket) === active
      && this.admitPublication?.(client, active.address, opening.historyVersion, active.scope) !== false
  }

  /**
   * @param client Authorized document.
   * @param ticket Live local checkout.
   * @returns Its ticket record while that exact checkout is still admitted.
   */
  private admittedTicket(client: object, ticket: number): (Ticket & { readonly address: SessionAddress & { readonly kind: 'session' } }) | undefined {
    const active = this.tickets.get(ticket)
    if (active?.client !== client || active.paged !== true || active.address.kind !== 'session'
      || (active.scope === undefined ? this.readVersion === undefined : this.readRelayPage === undefined)
      || !this.admitted(client, active.address, active.scope)) return undefined
    return active as Ticket & { readonly address: SessionAddress & { readonly kind: 'session' } }
  }

  /**
   * Apply the version and cut test that gates every held opening.
   * @param client Authorized document.
   * @param ticket Live local checkout.
   * @param active Ticket record already admitted for that document.
   * @param opening Descriptor to re-check, if the caller still holds one.
   * @returns The current receipt when the descriptor may still be published, otherwise undefined.
   */
  private async recheck(
    client: object, ticket: number, active: Ticket, opening: DesktopHistoryOpening | undefined,
  ): Promise<DesktopHistoryVersion | undefined> {
    const readVersion = this.readVersion
    if (opening === undefined || !retainableOpening(opening) || active.address.kind !== 'session') return undefined
    const id = active.address.sessionId
    const { scope } = active
    if (scope !== undefined) {
      const read = this.readRelayPage
      if (read === undefined) return undefined
      const { endSeq, historyVersion } = opening
      const journal = this.pages.journalOf(id)
      if (!sameScope(journal?.scope, scope)) return undefined
      const proof = await this.relayPage(ticket, read, id, scope, endSeq - 1, endSeq, historyVersion).catch(() => undefined)
      if (!confirmsRelayVersion(proof, historyVersion) || read !== this.readRelayPage || this.pages.journalOf(id) !== journal
        || this.tickets.get(ticket) !== active
        || !this.admitted(client, active.address, scope) || this.pages.acceptedOpening(id) !== opening) return undefined
      return { version: historyVersion, cursor: endSeq - 1 }
    }
    if (readVersion === undefined) return undefined
    const current = await readVersion(id)
    // The read is asynchronous, so every fact it depended on is re-read after it returns.
    if (readVersion !== this.readVersion || this.tickets.get(ticket) !== active
      || !this.admitted(client, active.address, active.scope)) return undefined
    if (this.pages.acceptedOpening(id) !== opening) return undefined
    const retained = this.pages.journalOf(id)
    if (current && retained?.version === opening.historyVersion) {
      if (current.version !== retained.version) this.invalidateHistoryVersion(id)
      else this.pages.observeCut(id, current.version, current.liveCursor ?? current.cursor)
    }
    if (current === undefined || current.version !== opening.historyVersion) return undefined
    // A follow opens at the live journal end, so the Host confirms only a body reaching that
    // cut. A stale attested cursor says nothing about the live end and yields no candidate.
    const live = current.liveCursor
    if (live === undefined || live < current.cursor || opening.endSeq !== live + 1) return undefined
    return current
  }

  /** @param id Session whose descriptor can no longer be offered. */
  private dropOpening(id: SessionHistoryInvalidation['sessionId']): void {
    this.pages.forgetOpening(id)
  }

  /**
   * @param client Authorized document.
   * @param ticket Live local checkout.
   * @param request Bounded older-history request for the confirmed version.
   * @returns A complete cached page after current Host authorization, or a cache miss.
   */
  async page(client: object, ticket: number, request: DesktopHistoryPageRequest): Promise<DesktopHistoryWindow | undefined> {
    return this.checked(client, ticket, request.historyVersion, request.throughSeq,
      id => this.pages.read(id, request), { publication: true })
  }

  /**
   * Read one exact target window by its own offsets.
   *
   * This is deliberately not `page`: a seek answer is never prepended to a
   * contiguous window, so it may start anywhere in the journal. Retained offsets
   * answer locally; a cold window is read from the private Host as exactly this
   * half-open range, which never touches the offsets between the target and the
   * tail. Both paths re-check the ticket, the admission, the generation and the
   * attested cut, so a rewind or a lost grant is a miss rather than old bytes.
   * @param client Authorized document.
   * @param ticket Live local checkout.
   * @param request Exact half-open target window and its authorizing generation.
   * @returns The requested entries and their exact range, or a miss.
   */
  async seek(client: object, ticket: number, request: DesktopHistorySeekRequest): Promise<DesktopHistorySeekWindow | undefined> {
    return collectWindows(this.seekBlocks(client, ticket, request))
  }

  /** Read one logical range without allocating an array sized by the IPC request. */
  async *seekBlocks(client: object, ticket: number, request: DesktopHistorySeekRequest): HistoryBlocks<DesktopHistorySeekWindow> {
    const { historyVersion, startSeq, endSeq } = request
    if (!validRange(startSeq, endSeq)) return undefined
    // Verify the entire cut before scheduling any physical read. The page width controls the Host
    // request, not the offsets an authorized caller can ask for.
    const probe = await this.checked(client, ticket, historyVersion, endSeq - 1, (id, receipt) => ({
      id, canReuse: receipt.liveCursor !== undefined && receipt.liveCursor >= receipt.cursor,
    }))
    if (probe === undefined) return undefined
    const { id, canReuse } = probe
    const active = this.admittedTicket(client, ticket)
    if (active === undefined) return undefined
    let header: DesktopHistoryWindow['header'] | undefined
    for (let start = startSeq; start < endSeq;) {
      const end = pageEnd(start, endSeq)
      const held = canReuse ? this.pages.readRange(id, historyVersion, start, end) : undefined
      const block = held === undefined
        ? await this.checked(client, ticket, historyVersion, endSeq - 1, (_id, proof) => proof.window,
          { range: { startSeq: start, endSeq: end } })
        : { entries: held, header: this.pages.journalOf(id)?.header }
      if (!block?.header || (header !== undefined && !isDeepStrictEqual(header, block.header))) return undefined
      header = block.header
      if (this.admittedTicket(client, ticket) !== active
        || (start === startSeq && this.admitPublication?.(client, active.address, historyVersion) === false)) return undefined
      yield { header, entries: block.entries, startSeq, endSeq, historyVersion }
      start = end
    }
    return true
  }

  setRelayPageReader(read: RelayPageReader | undefined): void {
    if (this.readRelayPage === read) return
    for (const [ticket, value] of this.tickets) if (value.scope !== undefined) this.transfers.drop(ticket)
    this.cancelRelayReads(() => true)
    this.readRelayPage = read
  }

  private cancelRelayReads(matches: (id: SessionHistoryInvalidation['sessionId'], scope: DesktopHistoryScope) => boolean): void {
    for (const [key, pending] of this.relayReads) {
      if (!matches(pending.id, pending.scope)) continue
      this.relayReads.delete(key)
      pending.controller.abort()
    }
  }

  private relayPage(ticket: number, read: RelayPageReader, id: SessionHistoryInvalidation['sessionId'],
    scope: DesktopHistoryScope, throughSeq: number, beforeSeq: number, ifVersion?: string, signal?: AbortSignal): Promise<unknown> {
    const key = JSON.stringify([id, scope.serverId, scope.cacheEpoch, scope.cacheRevision, throughSeq, beforeSeq, ifVersion])
    if (signal?.aborted || !this.tickets.has(ticket)) return Promise.resolve(undefined)
    const readers = this.relayReads
    // Cancelling a single renderer must not abort a page still needed by another window.
    const join = (result: Promise<unknown>, users: Map<() => void, number>): Promise<unknown> => {
      const leave = (): void => {
        signal?.removeEventListener('abort', leave)
        if (!users.delete(leave) || users.size > 0) return
        const pending = readers.get(key)
        if (pending?.readers !== users) return
        readers.delete(key)
        pending.controller.abort()
      }
      users.set(leave, ticket)
      signal?.addEventListener('abort', leave, { once: true })
      return result.finally(leave)
    }
    const current = readers.get(key)
    if (current !== undefined) return join(current.result, current.readers)
    if (this.relayReads.size >= 32) return Promise.resolve(undefined)
    const controller = new AbortController()
    const result = Promise.resolve()
      .then(() => controller.signal.aborted ? undefined : read(id, scope, throughSeq, beforeSeq, controller.signal, ifVersion))
      .catch((error: unknown) => {
        // A definitive rewind applies to all holders, even if the requesting document has closed.
        if (!controller.signal.aborted && typeof error === 'object' && error !== null && 'code' in error
          && error.code === 'history-version-changed') this.invalidateHistoryVersion(id, scope)
        throw error
      })
      .finally(() => { if (this.relayReads.get(key)?.controller === controller) this.relayReads.delete(key) })
    const users = new Map<() => void, number>()
    readers.set(key, { id, scope, controller, result, readers: users })
    return join(result, users)
  }

  async relayWarm(client: object, ticket: number, request: DesktopHistoryCommands['relayWarm']['args'][1]): Promise<void> {
    const active = this.admittedTicket(client, ticket)
    if (active?.scope === undefined || active.warming || !validRange(request.startSeq, request.endSeq)
      || !Number.isSafeInteger(request.throughSeq) || request.endSeq - 1 > request.throughSeq) return
    active.warming = true
    try {
      let version = request.historyVersion
      const id = active.address.sessionId
      // Prefer the newest range. An older page must never displace the tail we just retained.
      for (let end = request.endSeq; end > request.startSeq;) {
        if (this.admittedTicket(client, ticket) !== active) return
        const start = Math.max(request.startSeq, Math.floor((end - 1) / DESKTOP_HISTORY_PAGE_SIZE) * DESKTOP_HISTORY_PAGE_SIZE)
        const held = this.pages.journalOf(id)
        // A matching hint may skip speculative work only. Any later publication still verifies its authority.
        if (!version || !sameScope(held?.scope, active.scope) || this.pages.missingRange(id, version, start, end)) {
          const page = await collectWindows(this.relayBlocks(client, ticket, {
            startSeq: start, endSeq: end, throughSeq: request.throughSeq,
          }, { version, backfill: end !== request.endSeq }))
          if (!page || this.admittedTicket(client, ticket) !== active) return
          version = page.historyVersion
          if (this.pages.missingRange(id, version, start, end)) return
        }
        end = start
      }
      if (version !== undefined) this.adopt(client, ticket, { startSeq: request.startSeq, endSeq: request.endSeq, historyVersion: version })
    } finally { delete active.warming }
  }

  async relaySeek(client: object, ticket: number, request: DesktopHistoryCommands['relaySeek']['args'][1]):
  Promise<Omit<DesktopHistorySeekWindow, 'header'> | undefined> {
    return collectWindows(this.relayBlocks(client, ticket, request))
  }

  /** Stream only records confirmed by one relay route and one journal version. */
  async *relayBlocks(client: object, ticket: number, request: DesktopHistoryCommands['relaySeek']['args'][1],
    warm?: { version: string | undefined; backfill: boolean }, signal?: AbortSignal):
  HistoryBlocks<Omit<DesktopHistorySeekWindow, 'header'>> {
    const active = this.tickets.get(ticket)
    const read = this.readRelayPage
    if (active?.client !== client || active.scope === undefined || active.address.kind !== 'session' || read === undefined) return undefined
    const { address, scope } = active
    const current = (): boolean => !signal?.aborted && read === this.readRelayPage && this.tickets.get(ticket) === active
      && this.admitted(client, address, scope)
    if (!current() || !validRange(request.startSeq, request.endSeq) || !Number.isSafeInteger(request.throughSeq)
      || request.endSeq - 1 > request.throughSeq) return undefined
    let historyVersion: string | undefined
    let header: DesktopHistoryWindow['header'] | undefined
    const allowed = (start: number, version: string): boolean => current() && (warm !== undefined || start !== request.startSeq
      || this.admitPublication?.(client, address, version, scope) !== false)
    for (let start = request.startSeq; start < request.endSeq;) {
      const end = pageEnd(start, request.endSeq)
      let value: unknown
      const suspended = this.pages.suspendedVersion(address.sessionId)
      try {
        const journal = this.pages.journalOf(address.sessionId)
        const version = sameScope(journal?.scope, scope) ? journal?.version : undefined
        const held = version === undefined ? undefined : this.pages.readRange(address.sessionId, version, start, end)
        if (held !== undefined && version !== undefined) {
          const proof = await this.relayPage(ticket, read, address.sessionId, scope, request.throughSeq, end, version, signal)
          if (!current()) return undefined
          if (confirmsRelayVersion(proof, version) && this.pages.journalOf(address.sessionId) === journal) {
            if ((historyVersion !== undefined && historyVersion !== version)
              || (warm?.version !== undefined && warm.version !== version)) return undefined
            historyVersion = version
            if (journal === undefined || (header !== undefined && !isDeepStrictEqual(header, journal.header))
              || !allowed(start, version)) return undefined
            header = journal.header
            yield { entries: held, historyVersion, startSeq: request.startSeq, endSeq: request.endSeq }
            start = end
            continue
          }
        }
        value = await this.relayPage(ticket, read, address.sessionId, scope, request.throughSeq, end, suspended, signal)
        // A late revocation can suspend the current version. Its conditional reply cannot restore old records.
        if (suspended !== undefined && current() && (value == null
          || (typeof value === 'object' && 'historyVersion' in value && value.historyVersion === suspended))) {
          value = await this.relayPage(ticket, read, address.sessionId, scope, request.throughSeq, end, undefined, signal)
        }
      } catch (_error) { return undefined /* An unavailable relay leaves this read to the Host. */ }
      if (!current()) return undefined
      const page = readPrivateRelayPage(value, request.throughSeq, end)
      if (page === undefined || (warm?.version !== undefined && page.historyVersion !== warm.version)
        || (page.historyVersion === suspended && page.header === undefined)
        || (page.header !== undefined && !matchesAddress(address, page.header))) return undefined
      if (historyVersion !== undefined && historyVersion !== page.historyVersion) {
        this.invalidateHistoryVersion(address.sessionId, scope)
        return undefined
      }
      const journal = this.pages.journalOf(address.sessionId)
      if (journal !== undefined && journal.version !== page.historyVersion) {
        this.invalidateHistoryVersion(address.sessionId, scope)
        return undefined
      }
      if (page.header !== undefined && header !== undefined && !isDeepStrictEqual(header, page.header)) return undefined
      header ??= page.header
      historyVersion = page.historyVersion
      if (page.header !== undefined && this.pages.retain(historyVersion, {
        header: page.header, entries: page.records, hasMore: (page.records[0]?.event.seq ?? 0) > 0,
      }, this.freeFor(address, scope), this.freeTotal() - this.weight, scope, page.prefix, warm?.backfill)) this.changed()
      if (page.header !== undefined) this.pages.observeCut(address.sessionId, historyVersion, request.throughSeq)
      if (!allowed(start, historyVersion)) return undefined
      yield { entries: page.records.slice(start % DESKTOP_HISTORY_PAGE_SIZE), historyVersion,
        startSeq: request.startSeq, endSeq: request.endSeq }
      start = end
    }
    return true
  }

  private async checked<Result>(
    client: object, ticket: number, version: string, cursor: number,
    use: (id: SessionHistoryInvalidation['sessionId'], proof: DesktopHistoryVersion) => Result,
    options?: { range?: HistoryRange; publication?: boolean },
  ): Promise<Result | undefined> {
    const active = this.tickets.get(ticket)
    const readVersion = this.readVersion
    if (active?.client !== client || active.scope !== undefined || active.paged !== true
      || active.address.kind !== 'session' || readVersion === undefined) return undefined
    const id = active.address.sessionId
    const known = this.pages.suspendedVersion(id) ?? this.pages.journalOf(id)?.version
    const current = known === undefined || known === version || options?.range === undefined
      ? await readVersion(id, options?.range) : await readVersion(id, options.range, known)
    if (readVersion !== this.readVersion || this.tickets.get(ticket) !== active
      || !this.admitted(client, active.address, active.scope)) return undefined
    if (current && known === version && this.pages.journalOf(id)?.version === version) {
      if (current.version !== version) this.invalidateHistoryVersion(id)
      else this.pages.observeCut(id, version, current.liveCursor ?? current.cursor)
    }
    if (current?.version !== version || cursor > current.cursor) return undefined
    const range = options?.range
    if (range === undefined && version === this.pages.suspendedVersion(id)) return undefined
    if (range !== undefined) {
      const window = current.window
      if (window === undefined || !matchesAddress(active.address, window.header)
        || !isHistoryRange(window.entries, range.startSeq, range.endSeq)) return undefined
    }
    const value = use(id, current)
    if (value !== undefined && options?.publication === true
      && this.admitPublication?.(client, active.address, version) === false) return undefined
    return value
  }

  /**
   * @param client Authorized document.
   * @param id Removed or denied Session.
   * @param scope Exact shared authority affected by the refusal.
   */
  revoke(client: object, id: SessionHistoryInvalidation['sessionId'], scope: DesktopHistoryScope | undefined): void {
    if (!this.clients.has(client) || serverOf(id) !== scope?.serverId || !this.current(client, scope)) return
    this.pages.invalidate(id)
    this.discardSessionReaders(id, scope)
    this.publish({ type: 'revoked', ...(scope === undefined ? {} : { scope }), sessionId: id })
    this.changed()
  }

  /**
   * Replace one document's retained allocation. A window can release only its own reservation.
   * @param client Authenticated document.
   * @param allocation Absolute retained weight, omitted when no view is parked.
   * @returns Whether the reservation fits alongside the other documents.
   */
  renderer(client: object, allocation: DesktopHistoryAllocation | undefined): boolean {
    if (!this.clients.has(client)) return false
    const previous = this.renderers.get(client)
    if (allocation === undefined) {
      if (this.renderers.delete(client)) this.changed()
      return true
    }
    const { address, scope, estimatedBytes } = allocation
    if (address.kind !== 'session' || !this.admitted(client, address, scope) || !Number.isSafeInteger(estimatedBytes)
      || estimatedBytes <= 0 || estimatedBytes > this.freeFor(address, scope, client)
      || estimatedBytes > this.freeTotal(client)) return false
    const key = desktopHistoryKey(address, scope)
    if (previous?.estimatedBytes === estimatedBytes && desktopHistoryKey(previous.address, previous.scope) === key) return true
    this.renderers.set(client, allocation)
    this.trimShared()
    this.changed()
    return true
  }

  private freeFor(address: SessionAddress, scope?: DesktopHistoryScope, skip?: object): number {
    let limit = this.sessionLimit
    if (address.kind !== 'session') return limit
    for (const [client, held] of this.renderers) {
      if (client !== skip && held.address.kind === 'session' && held.address.sessionId === address.sessionId
        && sameScope(held.scope, scope)) limit -= held.estimatedBytes
    }
    return limit
  }

  private freeTotal(skip?: object): number {
    let limit = this.totalLimit
    for (const [client, held] of this.renderers) if (client !== skip) limit -= held.estimatedBytes
    return limit
  }

  private trimShared(): void {
    const total = this.freeTotal()
    for (const [key, entry] of this.entries) {
      if (entry.estimatedBytes > this.freeFor(entry.address, entry.scope)) this.delete(key)
    }
    this.evict(total, MAX_HISTORY_CACHE_ENTRIES)
    this.pages.trim(this.sessionLimit, total - this.weight, (address, scope) => this.freeFor(address, scope))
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
    if (this.freeTotal() < 0 || [...this.renderers.values()].some(entry => this.freeFor(entry.address, entry.scope) < 0)) {
      this.renderers.clear()
      this.publish({ type: 'trim-renderer' })
    }
    this.trimShared()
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
      for (const page of this.pages.allocations()) {
        if (!this.current(client, page.scope)
          || (page.address.kind === 'session' && this.pages.suspendedVersion(page.address.sessionId) !== undefined)) continue
        entries.push(page)
        usedBytes += page.estimatedBytes
      }
      for (const { address, scope, estimatedBytes } of this.entries.values()) {
        if (!this.current(client, scope)) continue
        entries.push({ address, ...(scope === undefined ? {} : { scope }), estimatedBytes })
        usedBytes += estimatedBytes
      }
      const indexes = new Map(entries.map((entry, index) => [desktopHistoryKey(entry.address, entry.scope), index]))
      for (const held of this.renderers.values()) {
        if (!this.current(client, held.scope)) continue
        const key = desktopHistoryKey(held.address, held.scope)
        const index = indexes.get(key)
        if (index === undefined) {
          indexes.set(key, entries.length)
          entries.push(held)
        } else entries[index] = { ...held, estimatedBytes: (entries[index]?.estimatedBytes ?? 0) + held.estimatedBytes }
        usedBytes += held.estimatedBytes
      }
    }
    return { revision: this.revision, budgetBytes: this.totalLimit, sessionBudgetBytes: this.sessionLimit, usedBytes, entries }
  }

  private discardSessionReaders(id: SessionHistoryInvalidation['sessionId'], scope: DesktopHistoryScope | undefined): void {
    this.cancelRelayReads((session, authorization) => session === id && sameScope(authorization, scope))
    this.invalidate(value => sameScope(value.scope, scope) && dependsOn(value.address, id))
  }

  private activeRoute(scope: DesktopHistoryScope | undefined): boolean {
    if (scope === undefined) return true
    const route = this.routes.get(scope.serverId)
    return route !== undefined && !route.revoked && sameScope(route, scope)
  }

  private current(client: object, scope: DesktopHistoryScope | undefined): boolean {
    return scope === undefined || (this.activeRoute(scope) && sameScope(this.clients.get(client)?.get(scope.serverId), scope))
  }

  private admitted(client: object, address: SessionAddress, scope: DesktopHistoryScope | undefined): boolean {
    if (!this.clients.has(client) || !this.current(client, scope)) return false
    return address.kind === 'session' ? serverOf(address.sessionId) === scope?.serverId
      : serverOf(address.parentSessionId) === scope?.serverId && serverOf(address.childSessionId) === scope?.serverId
  }

  private revokeRoute({ serverId, cacheEpoch, cacheRevision }: DesktopHistoryScope, revocation?: DesktopHistoryScope): void {
    const scope = { serverId, cacheEpoch, cacheRevision }
    for (const { address, scope: pageScope } of this.pages.allocations()) {
      if (address.kind === 'session' && pageScope?.serverId === scope.serverId && pageScope.cacheEpoch === scope.cacheEpoch) {
        this.pages.invalidate(address.sessionId)
      }
    }
    this.cancelRelayReads((_id, authorization) => authorization.serverId === scope.serverId
      && authorization.cacheEpoch === scope.cacheEpoch)
    this.invalidate(value => value.scope?.serverId === scope.serverId && value.scope.cacheEpoch === scope.cacheEpoch)
    for (const scopes of this.clients.values()) {
      if (scopes.get(scope.serverId)?.cacheEpoch === scope.cacheEpoch) scopes.delete(scope.serverId)
    }
    for (const id of this.publishedSessions?.(scope) ?? []) this.retireSession(id, scope)
    // Renderer revocation notices retire the entire epoch, including any later revision.
    if (revocation !== undefined || this.routes.get(serverId)?.cacheEpoch !== cacheEpoch) {
      this.publish({ type: 'revoked', scope: revocation ?? scope })
    }
    this.changed()
  }

  private invalidate(matches: (value: Pick<Ticket, 'address' | 'scope'>) => boolean): void {
    for (const [client, entry] of this.renderers) if (matches({ address: entry.address, scope: entry.scope })) this.renderers.delete(client)
    for (const [key, entry] of this.entries) if (matches({ address: entry.address, scope: entry.scope })) this.delete(key)
    for (const [ticket, value] of this.tickets) if (matches(value)) this.dropTicket(ticket)
  }

  private dropTicket(ticket: number): void {
    this.transfers.drop(ticket)
    this.tickets.delete(ticket)
    for (const { readers } of this.relayReads.values()) {
      for (const [leave, owner] of readers) if (owner === ticket) leave()
    }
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

function matchesAddress(address: SessionAddress, header: DesktopHistoryWindow['header']): boolean {
  return address.kind === 'session' ? header.id === address.sessionId && header.origin !== 'subagent'
    : header.id === address.childSessionId && header.origin === 'subagent' && header.parentSession === address.parentSessionId
}

function validRange(start: number, end: number): boolean {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start
}

function pageEnd(start: number, end: number): number {
  return Math.min(end, (Math.floor(start / DESKTOP_HISTORY_PAGE_SIZE) + 1) * DESKTOP_HISTORY_PAGE_SIZE)
}

function cutOf(window: DesktopHistoryWindow, ticket: number): Cut {
  return { end: window.entries.at(-1)?.event.seq ?? -1, length: window.entries.length, ticket }
}

function olderCut(next: Cut, previous: Cut): boolean {
  return next.end < previous.end || (next.end === previous.end && (next.length < previous.length
    || (next.length === previous.length && next.ticket < previous.ticket)))
}

function confirmsRelayVersion(value: unknown, version: string): boolean {
  return typeof value === 'object' && value !== null && 'notModified' in value && value.notModified === true
    && 'historyVersion' in value && value.historyVersion === version
}

/**
 * @param stored Descriptor Main holds for this Session.
 * @param incoming Descriptor received over IPC, which is always a structured clone.
 * @returns Whether both name the same version and half-open range.
 */
function sameDescriptor(stored: DesktopHistoryOpening, incoming: DesktopHistoryOpening): boolean {
  return stored.historyVersion === incoming.historyVersion
    && stored.startSeq === incoming.startSeq && stored.endSeq === incoming.endSeq
}

/**
 * @param opening Claimed opening range.
 * @returns Whether the range is a bounded half-open run a warm body may stand in for.
 */
function retainableOpening(opening: DesktopHistoryOpening): boolean {
  const { startSeq, endSeq } = opening
  return Number.isSafeInteger(startSeq) && Number.isSafeInteger(endSeq) && startSeq >= 0 && endSeq > startSeq
    && endSeq - startSeq <= DESKTOP_WARM_OPENING_RECORDS
}
