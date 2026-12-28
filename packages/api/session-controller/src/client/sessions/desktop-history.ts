/** Window-local transport for the main-process history pool. Retains no journal records. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  BYTES_PER_MIB, DEFAULT_HISTORY_CACHE_BUDGET, DESKTOP_HISTORY_PAGE_SIZE, DESKTOP_HISTORY_CHUNK_UNITS, type DesktopHistoryReadChunk,
  cacheEntryOverhead, desktopHistoryKey, selectHistory,
  type DesktopHistoryBridge, type DesktopHistoryCheckout, type DesktopHistoryCommands, type DesktopHistoryNotice,
  type DesktopHistoryOpening, type DesktopHistoryScope, type DesktopHistorySeekRequest,
  type DesktopHistorySeekWindow, type DesktopHistoryStagedOpening,
  type DesktopHistoryUsage, type DesktopHistoryWindow,
} from '../../desktop-history-cache.ts'
import type { SessionHistoryCacheBudget } from '../../history-cache-budget.ts'
import type { SessionAddress, SessionHistoryRoute } from '../../types.ts'
import type { SessionLiveEventEntry } from '../contract/events.ts'
import type { ClientSessionPageRequest } from '../transport.ts'
import type { DurableHistoryWindow, HistoryAuthorization } from './history-cache.ts'
import { historyDependsOn, historyServer } from './history-cache.ts'
import { historyEntries } from './history-records.ts'
import { assertSessionWireEvent } from '../session-wire-event.ts'

/**
 * Read the native preload bridge when running in the product renderer.
 * @returns The product preload capability, present only in a Desktop main document.
 */
export function desktopHistoryBridge(): DesktopHistoryBridge | undefined {
  const desktop = (globalThis as typeof globalThis & {
    dshDesktop?: { readonly protocolVersion: number; readonly historyCache?: DesktopHistoryBridge }
  }).dshDesktop
  return desktop?.protocolVersion === 1 ? desktop.historyCache : undefined
}

/**
 * Extract the shared authorization from a relay route.
 * @param route An authenticated relay announcement.
 * @returns Its cross-window authority, when present.
 */
export function desktopHistoryScope(route: SessionHistoryRoute | undefined): DesktopHistoryScope | undefined {
  if (route?.cacheEpoch === undefined || route.cacheRevision === undefined) return undefined
  return { serverId: route.serverId, cacheEpoch: route.cacheEpoch, cacheRevision: route.cacheRevision }
}

/** One checkout is held only by an active Session binding. */
export interface DesktopHistoryBinding {
  readonly ticket: number
  readonly address: SessionAddress
  readonly scope: DesktopHistoryScope | undefined
  /** Main already offered a preview, so follow need not wait for the older exact-opening probe. */
  readonly preview?: true
  readonly paged?: true
}

/**
 * Adapt the warm suffix to the existing Session event source.
 * @param result Package IPC response.
 * @returns A window using the existing follow reader's event types.
 */
export function desktopHistorySeed(result: DesktopHistoryCheckout): DurableHistoryWindow | undefined {
  return result.window === undefined ? undefined : { ...result.window, entries: historyEntries(result.window.entries) }
}

/**
 * One exact target window read beside the committed history window.
 *
 * It is deliberately not a page: callers render it in its own region and never prepend
 * it, so the offsets before and after it are not implied.
 */
export interface SeekHistoryWindow {
  readonly entries: readonly SessionLiveEventEntry[]
  readonly startSeq: number
  readonly endSeq: number
  /** Generation that authorized these entries. */
  readonly historyVersion: string
  /**
   * The exact authority this read was answered under.
   *
   * It is captured when the read is dispatched and never restamped afterwards, so a consumer
   * comparing it against the live Session is comparing the authority that produced these
   * bytes rather than whatever the Session happens to believe later.
   */
  readonly authority: SeekHistoryAuthority
}

/** Immutable identity of the reads one exact answer was produced under. */
export interface SeekHistoryAuthority {
  /** Session journal generation that was current when the read started. */
  readonly generation: number
  /** Attested history generation the read was issued for. */
  readonly historyVersion: string
  /** Binding identity the read started on. */
  readonly binding: DesktopHistoryBinding | { readonly browser: true }
  /** Session history epoch for a browser or Desktop relay read. */
  readonly remoteHistoryEpoch?: number
  /** Exact address the read addressed. */
  readonly address: SessionAddress
}

/** Pool metadata and authorization notifications for one product document. */
export class DesktopHistoryClient {
  private active = true
  private owner: string | undefined
  private budget: { readonly value: SessionHistoryCacheBudget; readonly revision: number } | undefined
  private readonly routes = new Map<string, SessionHistoryRoute>()
  private readonly subscriptions = new Map<SessionId, () => void>()
  private readonly unsubscribe: () => void
  private readonly released = new WeakSet<DesktopHistoryBinding>()
  private readonly transfers = new Map<number, number>()
  private readonly pendingRetain = new Map<number, Promise<void>>()
  private refreshPending = false
  private refreshAgain = false
  private epoch = 0
  private authorizationRevision = 0
  private usage: DesktopHistoryUsage = {
    revision: -1, usedBytes: 0, entries: [],
    budgetBytes: DEFAULT_HISTORY_CACHE_BUDGET.historyCachePageMiB * BYTES_PER_MIB,
    sessionBudgetBytes: DEFAULT_HISTORY_CACHE_BUDGET.historyCacheSessionMiB * BYTES_PER_MIB,
  }

  /**
   * @param bridge Product preload adapter.
   * @param access Current follow permission for each resource.
   * @param changed Marks the page-local presentation of usage dirty.
   * @param revoked Clears visible history that lost authority in another window.
   */
  constructor(
    private readonly bridge: DesktopHistoryBridge,
    private readonly access: ((id: SessionId) => ObservableSnapshot<boolean>) | undefined,
    private readonly changed: () => void,
    private readonly revoked: (notice: Exclude<DesktopHistoryNotice, { type: 'usage' }>) => void,
  ) {
    this.unsubscribe = bridge.subscribe((notice) => {
      if (!this.active) return
      if (notice.type === 'usage') {
        this.refresh()
        return
      }
      if (notice.type === 'retire-document') {
        this.revoked(notice)
        return
      }
      this.authorizationRevision++
      this.cancelTransfers()
      if (notice.type === 'reset') {
        this.clear()
      } else if (notice.type === 'revoked' && notice.sessionId === undefined && notice.scope !== undefined) {
        const route = this.routes.get(notice.scope.serverId)
        if (route?.cacheEpoch === notice.scope.cacheEpoch) this.routes.delete(notice.scope.serverId)
      }
      this.revoked(notice)
      this.refresh()
    })
  }

  /** Current pool limit in estimated bytes. */
  get budgetBytes(): number { return this.usage.budgetBytes }
  /** Currently visible pool allocations. */
  get entries(): DesktopHistoryUsage['entries'] { return this.usage.entries.filter(row => this.allowed(row.address)) }

  /**
   * Join the authenticated app cache.
   * @param owner Browser owner from the authenticated event stream.
   */
  authorize(owner: string): void {
    if (this.owner !== undefined && this.owner !== owner) this.clear()
    this.owner = owner
    void this.bridge.request('owner', owner).then((accepted) => {
      if (!this.active || this.owner !== owner || !accepted) return
      this.syncBudget()
      this.refresh()
    }, () => { /* IPC loss makes this cache a miss. */ })
  }

  /**
   * Forward a verified paired Host update.
   * @param route Current authenticated relay advertisement.
   */
  route(route: SessionHistoryRoute): void {
    // Main interprets an unavailable route as a withdrawal of local cache access.
    // Keep that access only for a temporary suspension of this verified pairing.
    const prior = this.routes.get(route.serverId)
    if (!route.available && route.suspended && route.revokedCacheEpoch === undefined
      && prior?.continuityEpoch && prior.continuityEpoch === route.continuityEpoch && prior.routeEpoch === route.routeEpoch
      && (route.cacheEpoch === undefined || route.cacheEpoch === prior.cacheEpoch)
      && (route.cacheRevision === undefined || route.cacheRevision === prior.cacheRevision)) return
    if (route.revokedCacheEpoch === undefined && route.available && desktopHistoryScope(route) !== undefined
      && (this.routes.get(route.serverId)?.cacheRevision ?? -1) <= (route.cacheRevision ?? -1)) {
      this.routes.set(route.serverId, route)
    }
    this.send(this.bridge.request('route', route))
  }

  /**
   * Read a cache seed for an active Session binding.
   * @param address Exact Session identity.
   * @param grant Current transport grant.
   * @returns This binding's ticket and optional warm window.
   */
  async open(address: SessionAddress, grant: HistoryAuthorization): Promise<DesktopHistoryCheckout | undefined> {
    if (!this.active || this.owner !== grant.ownerEpoch || !this.allowed(address)) return undefined
    const scope = desktopHistoryScope(grant.route)
    if (scope === undefined && historyServer(address) !== undefined) return undefined
    const revision = this.authorizationRevision
    try {
      const result = await this.bridge.request('open', address, scope)
      if (result === undefined || (revision === this.authorizationRevision && this.allowed(address))) return result
      this.send(this.bridge.request('release', result.ticket, undefined, false))
      return undefined
    } catch (_error) { return undefined /* Treat an unavailable IPC like an empty cache. */ }
  }

  /**
   * Return an inactive, confirmed history suffix to the pool.
   * @param checkout Active binding ticket.
   * @param window Confirmed history, if held.
   * @param reset Whether the Host replaced the retained journal.
   * @param older Consumed pages, newest page first.
   */
  release(checkout: DesktopHistoryBinding, window?: DurableHistoryWindow, reset = false,
    older: readonly DurableHistoryWindow['entries'][] = []): void {
    this.released.add(checkout)
    this.cancelTransfers(checkout.ticket)
    const pending = this.pendingRetain.get(checkout.ticket)
    if (pending !== undefined) {
      const release = () => this.bridge.request('release', checkout.ticket, undefined, false)
      this.send(pending.then(release, release))
      return
    }
    const selected = checkout.paged !== true && this.active && window !== undefined && this.allowed(checkout.address)
      ? selectHistory(window, Math.min(this.usage.sessionBudgetBytes, this.budgetBytes)
        - cacheEntryOverhead(desktopHistoryKey(checkout.address, checkout.scope)), false, older) : undefined
    // The Session's accepted wire records are narrowed to merge-extensible event types by historyEntries().
    // They preserve the exact structured-cloneable envelopes received from the Host.
    const durable = selected?.window as RetainableWireWindow | undefined
    this.send(this.bridge.request('release', checkout.ticket, durable, reset))
  }

  /**
   * Retain accepted pages in order before releasing this ticket.
   * @param checkout Current paged binding.
   * @param historyVersion Version from the accepted exact response.
   * @param startSeq Inclusive offset of that response.
   * @param endSeq Exclusive offset of that response.
   */
  retain(checkout: DesktopHistoryBinding, historyVersion: string, startSeq: number, endSeq: number): void {
    if (checkout.paged !== true || !this.active || !this.allowed(checkout.address)) return
    const revision = this.authorizationRevision
    const send = async (): Promise<void> => {
      for (let start = startSeq; start < endSeq;) {
        if (!this.active || revision !== this.authorizationRevision || !this.allowed(checkout.address)) return
        const end = Math.min(endSeq, (Math.floor(start / DESKTOP_HISTORY_PAGE_SIZE) + 1) * DESKTOP_HISTORY_PAGE_SIZE)
        await this.bridge.request('retain', checkout.ticket, { historyVersion, startSeq: start, endSeq: end })
        start = end
      }
    }
    const pending = this.pendingRetain.get(checkout.ticket)
    const next = (pending ?? Promise.resolve()).then(send).catch(() => { /* Retention is opportunistic. */ })
    this.pendingRetain.set(checkout.ticket, next)
    void next.then(() => { if (this.pendingRetain.get(checkout.ticket) === next) this.pendingRetain.delete(checkout.ticket) })
  }

  /**
   * Fetch a preview independently of the live follow. A failed preview cannot delay the Host.
   * @param checkout Live paged checkout for this Session.
   * @returns A continuous, previously verified window, or a cache miss.
   */
  async preview(checkout: DesktopHistoryBinding): Promise<DurableHistoryWindow | undefined> {
    if (checkout.address.kind !== 'session' || !this.available(checkout)) return undefined
    const revision = this.authorizationRevision
    try {
      const window = await this.receive(checkout, this.bridge.request('preview', checkout.ticket))
      if (!window || revision !== this.authorizationRevision || !this.available(checkout)
        || window.header.id !== checkout.address.sessionId || window.header.origin === 'subagent'
        || typeof window.historyVersion !== 'string' || !window.historyVersion || window.historyVersion.length > 256) return undefined
      const start = window.entries[0]?.event.seq
      if (start === undefined || start < 0 || !Number.isSafeInteger(start) || window.hasMore !== (start > 0)) return undefined
      for (const [index, entry] of window.entries.entries()) {
        const type: unknown = entry.type
        if (type !== 'event' || entry.event.seq !== start + index) return undefined
        assertSessionWireEvent(entry.event)
      }
      return { ...window, entries: historyEntries(window.entries) }
    } catch (_error) { return undefined /* A detached document or rejected page leaves follow in charge. */ }
  }

  /**
   * Read the one warm opening body this binding may offer as a follow hint.
   * @param checkout Current paged binding.
   * @returns Main's bounded staged body for the latest accepted opening, or a miss.
   */
  async candidate(checkout: DesktopHistoryBinding): Promise<DesktopHistoryStagedOpening | undefined> {
    if (checkout.paged !== true || !this.available(checkout)) return undefined
    const revision = this.authorizationRevision
    try {
      const staged = await this.bridge.request('candidate', checkout.ticket)
      if (revision !== this.authorizationRevision || !this.available(checkout)) return undefined
      return staged !== undefined && structuredCloneableOpening(staged) ? staged : undefined
    } catch (_error) { return undefined /* An unavailable cache leaves the opening to the Host. */ }
  }

  /**
   * Read this binding's permission synchronously, for a caller that is about to publish
   * cached bytes. The revocation notice is asynchronous, so a staged body must re-check here.
   * @param checkout Binding whose ticket and addressed resources must still be permitted.
   * @returns Whether this document, its owner, and every addressed resource still permit reads.
   */
  available(checkout: DesktopHistoryBinding): boolean {
    if (!this.active || this.owner === undefined || !this.allowed(checkout.address)) return false
    const scope = checkout.scope
    if (scope === undefined) return checkout.paged === true
    const route = this.routes.get(scope.serverId)
    return route?.historyPageVersion === 4 && route.cacheEpoch === scope.cacheEpoch && route.cacheRevision === scope.cacheRevision
  }

  /**
   * Re-check a chosen opening against Main's current ticket, version, and live cut.
   * The body is not transferred again; only the descriptor is compared.
   * @param checkout Binding that owns the ticket.
   * @param opening Descriptor a body was already read for.
   * @returns Whether Main still authorizes publishing that body.
   */
  async verify(checkout: DesktopHistoryBinding, opening: DesktopHistoryOpening): Promise<boolean> {
    if (!this.available(checkout)) return false
    const revision = this.authorizationRevision
    try {
      const accepted: unknown = await this.bridge.request('verify', checkout.ticket, opening)
      return accepted === true && revision === this.authorizationRevision && this.available(checkout)
    } catch (_error) { return false /* An unavailable cache cannot authorize publication. */ }
  }

  /**
   * Record the exact opening this document accepted, so a later open may replace its follow body.
   * @param checkout Current paged binding.
   * @param opening Half-open opening range beside the version that authorized it.
   */
  adopt(checkout: DesktopHistoryBinding, opening: DesktopHistoryOpening): void {
    if (checkout.paged !== true || !this.active || !this.allowed(checkout.address)) return
    const revision = this.authorizationRevision
    this.send((async (): Promise<void> => {
      if (revision !== this.authorizationRevision || !this.active || !this.allowed(checkout.address)) return
      await this.bridge.request('adopt', checkout.ticket, opening)
    })())
  }

  /**
   * Resolve an older page against the confirmed journal cut.
   * @param checkout Current paged binding.
   * @param request Original older-page selector.
   * @param throughSeq Inclusive cut of the current journal.
   * @param version Version from the authorized follow opening.
   * @returns An exact cached window or a cache miss.
   */
  async page(
    checkout: DesktopHistoryBinding, request: ClientSessionPageRequest, throughSeq: number, version: string,
  ): Promise<DesktopHistoryWindow | undefined> {
    const { beforeSeq, maxMessages, turnWindow } = request
    if (checkout.paged !== true || beforeSeq === undefined || maxMessages === undefined || turnWindow === undefined
      || !this.active || !this.allowed(checkout.address)) return undefined
    const revision = this.authorizationRevision
    try {
      const page = await this.receive(checkout, this.bridge.request('page', checkout.ticket, {
        historyVersion: version, beforeSeq, throughSeq, maxMessages, ...turnWindow,
      }))
      if (revision === this.authorizationRevision && this.allowed(checkout.address) && page?.historyVersion === version) return page
      return undefined
    } catch (_error) { return undefined /* An unavailable cache falls back to the Host. */ }
  }

  /**
   * Live appends beyond the Host-confirmed cut cannot extend a local seek.
   * @param binding Current paged checkout.
   * @param startSeq First requested record.
   * @param endSeq Exclusive upper bound.
   * @param historyVersion Version confirmed by the Host.
   * @param cut Latest confirmed range, when available.
   * @returns A bounded window or a miss.
   */
  async localWindow(
    binding: DesktopHistoryBinding, startSeq: number, endSeq: number, historyVersion: string | undefined,
    cut: { readonly historyVersion: string; readonly endSeq: number } | undefined,
  ): Promise<DesktopHistorySeekWindow | undefined> {
    if (historyVersion === undefined || binding.paged !== true) return undefined
    const end = cut?.historyVersion === historyVersion ? Math.min(endSeq, cut.endSeq) : endSeq
    if (end <= startSeq) return undefined
    return this.seek(binding, { historyVersion, startSeq, endSeq: end })
  }

  /**
   * A shorter retry may fit the reply budget, but must still contain the entire target Turn.
   * @param binding Current remote checkout.
   * @param startSeq First requested record.
   * @param endSeq Exclusive upper bound.
   * @param throughSeq Last durable record observed by the caller.
   * @param current Recheck the originating Session before retrying.
   * @returns The requested window, a complete Turn prefix, or a miss.
   */
  async relayWindow(
    binding: DesktopHistoryBinding, startSeq: number, endSeq: number, throughSeq: number | undefined, current: () => boolean,
  ): Promise<Omit<DesktopHistorySeekWindow, 'header'> | undefined> {
    if (throughSeq === undefined || !Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)
      || startSeq < 0) return undefined
    const end = Math.min(endSeq, throughSeq + 1)
    if (end <= startSeq) return undefined
    const window = await this.relaySeek(binding, { startSeq, endSeq: end, throughSeq })
    const prefixEnd = startSeq + 32
    if (window !== undefined || prefixEnd >= end || !current()) return window
    const prefix = await this.relaySeek(binding, { startSeq, endSeq: prefixEnd, throughSeq })
    const turn = prefix?.entries[0]?.event
    if (turn?.type !== 'turn/start' || !prefix?.entries.some(({ event }) => event.type === 'turn/end'
      && (event.data as { turn?: number }).turn === (turn.data as { turn?: number }).turn)) return undefined
    return prefix
  }

  /**
   * Read one exact target window, which is never prepended as an older page.
   *
   * The caller names the offsets it wants, so this answers a deep anchor without
   * reading the journal between the target and the tail. Permission, ticket and
   * generation are re-checked after the asynchronous read, and any refusal is a
   * miss the caller must resolve through its ordinary history path.
   * @param checkout Current paged binding.
   * @param request Exact half-open target window and the generation that authorized it.
   * @returns The requested entries and their exact range, or a cache miss.
   */
  async seek(
    checkout: DesktopHistoryBinding, request: DesktopHistorySeekRequest,
  ): Promise<DesktopHistorySeekWindow | undefined> {
    if (checkout.paged !== true || !this.active || !this.allowed(checkout.address)) return undefined
    const { historyVersion } = request
    const revision = this.authorizationRevision
    try {
      const window = await this.receive(checkout, this.bridge.request('seek', checkout.ticket, request))
      if (revision !== this.authorizationRevision || !this.allowed(checkout.address)) return undefined
      return window?.historyVersion === historyVersion ? window : undefined
    } catch (_error) { return undefined /* An unavailable cache falls back to the Host. */ }
  }

  /**
   * Ask Main to warm a remote page without delaying live updates.
   * @param checkout Active remote ticket.
   * @param request Remote window to retain.
   */
  relayWarm(checkout: DesktopHistoryBinding, request: DesktopHistoryCommands['relayWarm']['args'][1]): void {
    if (checkout.scope === undefined || checkout.paged !== true || !this.available(checkout)) return
    void this.bridge.request('relayWarm', checkout.ticket, request).catch(() => {})
  }

  /**
   * Discard a remote answer when its authorization changed during IPC.
   * @param checkout Active remote ticket.
   * @param request Bounded remote read.
   * @returns The authorized window or a miss.
   */
  async relaySeek(checkout: DesktopHistoryBinding, request: DesktopHistoryCommands['relaySeek']['args'][1]):
  Promise<Omit<DesktopHistorySeekWindow, 'header'> | undefined> {
    if (checkout.scope === undefined || !this.available(checkout)) return undefined
    const revision = this.authorizationRevision
    try {
      const answer = await this.receive(checkout, this.bridge.request('relaySeek', checkout.ticket, request))
      return revision === this.authorizationRevision && this.available(checkout) ? answer : undefined
    } catch (_error) { return undefined }
  }

  private cancelTransfers(ticket?: number): void {
    for (const [id, owner] of this.transfers) {
      if (ticket !== undefined && ticket !== owner) continue
      this.transfers.delete(id)
      this.send(this.bridge.request('cancelRead', owner, id))
    }
  }

  /** Decode incrementally and publish only the final complete response under the original permission. */
  private async receive<W extends DesktopHistoryWindow | Omit<DesktopHistorySeekWindow, 'header'>>(
    checkout: DesktopHistoryBinding, response: Promise<W | DesktopHistoryReadChunk | undefined>,
  ): Promise<W | undefined> {
    const revision = this.authorizationRevision
    const current = (): boolean => revision === this.authorizationRevision && !this.released.has(checkout)
      && (checkout.scope === undefined ? this.active && this.allowed(checkout.address) : this.available(checkout))
    const first = await response
    if (first === undefined || !('transferId' in first)) return current() ? first : undefined
    const { transferId } = first
    if (!Number.isSafeInteger(transferId) || transferId < 1) return undefined
    this.transfers.set(transferId, checkout.ticket)
    let complete = false
    let chunk: DesktopHistoryReadChunk | undefined = first
    const entries: DesktopHistoryWindow['entries'][number][] = []
    let metadata: Record<string, unknown> | undefined
    const fragments: string[] = []
    let ended = false
    let expected: number | undefined
    try {
      for (let index = 0; current() && this.transfers.has(transferId); index++) {
        if (chunk === undefined || chunk.transferId !== transferId || chunk.index !== index || typeof chunk.done !== 'boolean'
          || typeof chunk.data !== 'string' || chunk.data.length > DESKTOP_HISTORY_CHUNK_UNITS
          || (!chunk.done && chunk.data.length === 0)) return undefined
        const lines = chunk.data.split('\n')
        const tail = lines.pop()
        for (const part of lines) {
          if (ended) return undefined
          if (fragments.length) fragments.push(part)
          const value: unknown = JSON.parse(fragments.length ? fragments.join('') : part)
          fragments.length = 0
          if (value === null) { ended = true; continue }
          if (typeof value !== 'object') return undefined
          if (metadata === undefined) {
            if (!('historyVersion' in value) || typeof value.historyVersion !== 'string' || !value.historyVersion) return undefined
            metadata = { ...value }
          } else {
            if (!('type' in value) || value.type !== 'event' || !('event' in value) || typeof value.event !== 'object'
              || !value.event || !('seq' in value.event) || typeof value.event.seq !== 'number'
              || !Number.isSafeInteger(value.event.seq) || value.event.seq < 0
              || (expected !== undefined && expected !== value.event.seq)) return undefined
            expected = value.event.seq + 1
            entries.push(value as DesktopHistoryWindow['entries'][number])
          }
        }
        if (tail) fragments.push(tail)
        if (chunk.done) {
          if (!ended || fragments.length || metadata === undefined || entries.length === 0 || checkout.address.kind !== 'session'
            || typeof metadata.historyVersion !== 'string' || metadata.historyVersion.length > 256) return undefined
          const header = metadata.header
          if (checkout.scope === undefined || header !== undefined) {
            if (typeof header !== 'object' || !header || !('id' in header) || header.id !== checkout.address.sessionId) return undefined
          }
          if ('startSeq' in metadata) {
            if (metadata.startSeq !== entries[0]?.event.seq || metadata.endSeq !== expected) return undefined
          } else if (typeof metadata.hasMore !== 'boolean' || header === undefined) return undefined
          complete = true
          const decoded: object = { ...metadata, entries }
          return decoded as W
        }
        chunk = await this.bridge.request('continueRead', checkout.ticket, transferId, index + 1)
      }
      return undefined
    } finally {
      if (this.transfers.delete(transferId) && !complete) this.send(this.bridge.request('cancelRead', checkout.ticket, transferId))
    }
  }

  /**
   * Remove an unavailable resource from the shared pool.
   * @param id Session with a definitive removal or access denial.
   * @param route Verified relay grant when known.
   */
  revoke(id: SessionId, route?: SessionHistoryRoute): void {
    if (this.owner === undefined) return
    const server = historyServer({ kind: 'session', sessionId: id })
    const scope = desktopHistoryScope(route ?? (server === undefined ? undefined : this.routes.get(server)))
    if (server !== undefined && scope === undefined) return
    this.send(this.bridge.request('revoke', id, scope))
  }

  /**
   * Forward the current Host settings.
   * @param value Total and per-Session limits from accepted settings.
   * @param revision Host settings revision.
   */
  setBudget(value: SessionHistoryCacheBudget, revision: number): void {
    this.budget = { value, revision }
    this.syncBudget()
  }

  /** Withdraw entries across the app after a definitive rejection. */
  withdraw(): void {
    this.clear()
    this.send(this.bridge.request('withdraw'))
  }

  /** Withdraw this document's presentation after losing the local Host identity. */
  clear(): void {
    this.owner = undefined
    this.routes.clear()
    this.epoch++
    this.authorizationRevision++
    this.cancelTransfers()
    for (const stop of this.subscriptions.values()) stop()
    this.subscriptions.clear()
    this.usage = { ...this.usage, revision: -1, entries: [], usedBytes: 0 }
    this.changed()
  }

  /** Stop observing the pool. Already-retained entries belong to the app. */
  dispose(): void {
    this.active = false
    this.unsubscribe()
    this.clear()
  }

  private removeRevokedAllocations(usage: DesktopHistoryUsage): DesktopHistoryUsage {
    const entries = usage.entries.filter(({ scope }) => scope === undefined
      || this.routes.get(scope.serverId)?.cacheEpoch === scope.cacheEpoch)
    return { ...usage, entries }
  }

  private allowed(address: SessionAddress): boolean {
    const ids = address.kind === 'session' ? [address.sessionId] : [address.parentSessionId, address.childSessionId]
    return ids.every(id => this.access?.(id).getSnapshot() !== false)
  }

  private syncBudget(): void {
    if (this.owner !== undefined && this.budget !== undefined) {
      this.send(this.bridge.request('budget', this.budget.value, this.budget.revision))
    }
  }

  private refresh(): void {
    if (this.owner === undefined) return
    if (this.refreshPending) { this.refreshAgain = true; return }
    this.refreshPending = true
    const epoch = this.epoch
    const authorizationRevision = this.authorizationRevision
    void this.bridge.request('usage').then((value) => {
      if (epoch !== this.epoch || authorizationRevision !== this.authorizationRevision || value.revision < this.usage.revision) return
      this.usage = this.removeRevokedAllocations(value)
      this.watchUsage()
      this.changed()
    }, () => { /* An unavailable cache cannot affect following the Host. */ }).finally(() => {
      this.refreshPending = false
      if (this.refreshAgain) { this.refreshAgain = false; this.refresh() }
    })
  }

  private watchUsage(): void {
    const access = this.access
    if (access === undefined) return
    const ids = new Set(this.usage.entries.flatMap(({ address }) => address.kind === 'session'
      ? [address.sessionId] : [address.parentSessionId, address.childSessionId]))
    for (const [id, stop] of this.subscriptions) {
      if (!ids.has(id)) { stop(); this.subscriptions.delete(id) }
    }
    for (const id of ids) {
      if (this.subscriptions.has(id)) continue
      const source = access(id)
      let allowed = source.getSnapshot()
      const changed = (): void => {
        const next = source.getSnapshot()
        if (allowed && !next && this.usage.entries.some(entry => historyDependsOn(entry.address, id))) this.revoke(id)
        allowed = next
        this.changed()
      }
      this.subscriptions.set(id, source.subscribe(changed))
    }
  }

  private send(request: Promise<void>): void {
    void request.catch(() => { /* Cache failures leave the live Host path available. */ })
  }
}

type RetainableWireWindow = NonNullable<DesktopHistoryCheckout['window']>

/**
 * @param staged Response from Main's candidate command.
 * @returns Whether the fields the acknowledgement compares are present and bounded.
 */
function structuredCloneableOpening(staged: DesktopHistoryStagedOpening): boolean {
  const { historyVersion, startSeq, endSeq, entries } = staged
  return typeof historyVersion === 'string' && historyVersion.length > 0 && historyVersion.length <= 256
    && Number.isSafeInteger(startSeq) && Number.isSafeInteger(endSeq)
    && startSeq >= 0 && endSeq > startSeq && entries.length === endSeq - startSeq
}
