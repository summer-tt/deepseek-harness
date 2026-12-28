/** Host catalog, durable projection caches, and explicitly retained Client instances. */

import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { SessionSeq, type SessionId, type SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap, SessionProjectionViewValues } from '@deepseek-ai/dsh-session-projection/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  RelaySessionSnapshot,
  RelaySnapshotFrame,
  RelaySyncAck,
  RelaySyncState,
  SessionAddress,
  SessionControlBaseline,
  SessionControlFrame,
  SessionHistoryInvalidation,
  SessionHistoryOwner,
  SessionHistoryRoute,
  SessionAllocateBlankRequest,
  SessionLocalBlankRequest,
  SessionCreateValue,
  SessionProjectionHints,
  SessionRenameValue,
  SessionSummary,
} from '../../types.ts'
import { mergeOrderedBaseline } from '../ordered-baseline.ts'
import { sameHistoryValue } from './history-records.ts'
import { isRemoteFailure } from '@deepseek-ai/dsh-api-gateway/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionListEntry, TitledSessionSummary, TitleState } from './lineage.ts'
import { flattenLineage } from './lineage.ts'
import { RelaySubscription, type RelayHostSync } from './relay-subscription.ts'
// Type-only merge edge: the title domain's client-namespace outlet declares
// the 'title' projection key this manager projects into list rows (and any
// useProjection('title') consumer reads). Zero value imports by construction.
import type {} from '@deepseek-ai/dsh-session-title/client'
import { Notifier } from './notifier.ts'
import { ProjectionValueStore } from './projection-store.ts'
import { Session } from './session.ts'
import { DesktopHistoryClient, desktopHistoryScope } from './desktop-history.ts'
import type { DesktopHistoryBridge, DesktopHistoryNotice } from '../../desktop-history-cache.ts'
import { historyDependsOn, historyServer, SessionHistoryCache, type HistoryAuthorization } from './history-cache.ts'
import { HistoryRecovery } from './history-recovery.ts'
import type { SessionRemotes } from './remotes.ts'
import type { SessionTarget } from '../contract/sessions.ts'
import type { SessionHistoryCacheBudget } from '../../history-cache-budget.ts'
import type { RecoveryReport } from '@deepseek-ai/dsh-client-connection/client'

const OWNER_NOTICE_GRACE_MS = 1_000

function sessionSeqCursor(value: number): SessionSeqCursor {
  return value === -1 ? -1 : SessionSeq(value)
}

/**
 * List arrival lifecycle, orthogonal to the pull-activity `state` axis:
 * `pending` (no successful pull yet — an empty items array means "nothing
 * arrived", not "nothing exists") → `ready` (at least one pull landed).
 * Monotone: `ready` never steps back — later pull failures and reconnect
 * re-pulls ride the `state`/`error` axis, which is where failure is modeled
 * (no `error` phase here; that would duplicate `state`).
 */
export type SessionListPhase = 'pending' | 'ready'

/** Request-local content hit returned to sidebar search consumers. */
export interface SessionSearchResultItem {
  sessionId: SessionId
  snippet: string
}

/** Immutable session-list snapshot for useSessionList. */
export interface SessionListSnapshot {
  items: readonly SessionListEntry[]
  /** Monotone within this manager. Changes with restored rows and coalesced catalog bursts. */
  restoreRevision: number
  state: 'idle' | 'loading' | 'error'
  /** Arrival lifecycle (see {@link SessionListPhase}); `state` stays the pull-activity axis. */
  phase: SessionListPhase
  error: RemoteFailure | null
  projectionsBySession: Readonly<Record<SessionId, SessionProjectionSnapshot>>

}

/**
 * Every projection value the store currently holds, with the summary mark
 * stripped, and the lifecycle of its explicit baseline read. This is the full
 * attached-Session set, not a list row's summary contract (see
 * `SessionListEntry.projectionValues`).
 */
export interface SessionProjectionSnapshot {
  readonly values: Readonly<Partial<SessionProjectionViewValues>>
  readonly state: 'idle' | 'loading' | 'ready' | 'migration-required' | 'error'
  readonly error: RemoteFailure | null
}

interface ProjectionInflight {
  readonly promise: Promise<void>
  readonly controller: AbortController
}

type ProjectionLoad = Omit<SessionProjectionSnapshot, 'values'>

type AgentState = Pick<SessionSummary, 'running' | 'agentAvailable'>

type SessionListMutation =
  | {
    kind: 'relay'
    rows: ReadonlyMap<SessionId, SessionSummary>
    removed: ReadonlySet<SessionId>
    children?: ReadonlyMap<SessionId, AgentState>
  }
  | { kind: 'upsert' | 'placeholder'; summary: SessionSummary }
  | { kind: 'remove'; sessionId: SessionId }
  | { kind: 'status'; sessionId: SessionId; running: boolean; agentAvailable: boolean }
  | { kind: 'activity'; sessionId: SessionId; updatedAt: number }
  /** Local first-send flip: the sender clears blank without waiting for a host frame. */
  | { kind: 'engaged'; sessionId: SessionId }

/** Page-local occupancy of authorized retained history and reading positions. */
export interface SessionHistoryCacheUsage {
  readonly budgetBytes: number
  readonly usedBytes: number
  readonly entries: readonly {
    readonly address: SessionAddress
    readonly serverId: SessionHistoryRoute['serverId'] | undefined
    readonly title: string | undefined
    readonly estimatedBytes: number
  }[]
}

/** Instance cluster + frame entry + the session list. */
export class SessionManager {
  private readonly sessions = new Map<SessionId, Session>()
  private readonly history: SessionHistoryCache
  private readonly desktopHistory: DesktopHistoryClient | undefined
  private historyUsageSnapshot: SessionHistoryCacheUsage
  private readonly historyUsageNotifier = new Notifier(() => { this.historyUsageSnapshot = this.buildHistoryUsage() })
  /** Observable estimate of the currently authorized allocations. */
  readonly historyUsage: ObservableSnapshot<SessionHistoryCacheUsage> = {
    getSnapshot: () => {
      this.historyUsageNotifier.ensureFresh()
      return this.historyUsageSnapshot
    },
    subscribe: listener => this.historyUsageNotifier.subscribe(listener),
  }
  private relaySubscription: RelaySubscription | undefined
  private readonly relayHosts = new Map<string, RelayHostSync>()
  private generation: number | undefined
  private lastGeneration: number | undefined
  private retiredCatalogEpoch = 0
  private catalogBlocked = false
  private ownerNoticeTimer: ReturnType<typeof setTimeout> | undefined
  private readonly pendingRelayRoutes: SessionHistoryRoute[] = []
  /** In-flight Session disposals remain here after instances leave `sessions`, so manager disposal can await quiescence. */
  private readonly sessionDisposals = new Set<Promise<void>>()
  /**
   * Accepted/running presentation must survive a later empty-history list
   * response. Host-asserted running is recorded even before a row, instance, or
   * address holds the identity — the listing that would hold it may not have
   * landed yet — while the client-local acceptance callback requires a current
   * holder, because it can arrive from a replaced or already-dropped Session.
   */
  private readonly engagedSessions = new Set<SessionId>()
  /** Agent events and verified child states can precede catalog membership. */
  private readonly agentStates = new Map<SessionId, AgentState>()
  /** Identities removed from the current roster must not retain a pre-removal live fact. */
  private readonly removedSessions = new Set<SessionId>()
  private disposed = false
  /** Per-session projection value stores, retained independently of instance arrival (the
   *  title-snapshot precedent, generalized): push frames land here whether or not the Session
   *  is instantiated (list rows read the 'title' key), and an instantiated Session adopts the
   *  same store so history-baseline seeding and frames converge on one row set. */
  private readonly projectionStores = new Map<SessionId, ProjectionValueStore>()
  /** Paced writes already invalidated the list. A later write has a new values reference. */
  private readonly pacedValues = new WeakSet<Readonly<Partial<SessionProjectionMap>>>()
  private restoreRevision = 0
  private summaries: SessionSummary[] = []
  private listState: 'idle' | 'loading' | 'error' = 'idle'
  /** Arrival phase; the pending → ready edge fires on the first successful pull (see SessionListPhase). */
  private listPhase: SessionListPhase = 'pending'
  private listError: RemoteFailure | null = null
  private listInflight: Promise<void> | null = null
  /** Active list request's mutation log; its identity also fences completion after reconnect. */
  private listMutations: SessionListMutation[] | null = null
  private readonly addresses = new Map<SessionId, SubagentAddress>()
  private readonly projectionAddresses = new Map<SessionId, SubagentAddress | undefined>()
  private readonly projectionLoads = new Map<SessionId, ProjectionLoad>()
  private readonly projectionInflight = new Map<SessionId, ProjectionInflight>()


  private listSnapshotCache: SessionListSnapshot
  /** Entry-identity cache (reference stability): list rebuilds reuse the previous entry
   *  object when every field matches — wire refreshes mint all-new summary objects, so identity
   *  must be recovered by value or every SessionListItem memo misses on every refresh. */
  private entryCache = new Map<SessionId, SessionListEntry>()
  private itemsCache: readonly SessionListEntry[] = []
  private readonly notifier = new Notifier(() => {
    this.listSnapshotCache = this.buildListSnapshot()
  })

  /**
   * @param remote - generated Remote namespaces used by catalog and history readers.
   * @param restartControl - synchronously abort the previous control generation before accepting new projection cuts.
   * @param historyAccess - current Remote follow or page permission for the Session resource.
   * @param desktopHistory - Desktop main-process history bridge, when available.
   * @param reconnectHistory - reopen the authenticated event carrier after an app-wide authority reset.
   * @param recovery - shared opening budget for this Client window.
   */
  constructor(
    private readonly remote: SessionRemotes,
    private readonly restartControl?: () => void,
    historyAccess?: (sessionId: SessionId, action?: 'session/page') => ObservableSnapshot<boolean>,
    desktopHistory?: DesktopHistoryBridge,
    private readonly reconnectHistory?: () => void,
    readonly recovery = new HistoryRecovery(),
    private readonly reportHistoryRoute?: (report: Extract<RecoveryReport, { event: 'connection.history_route' }>) => void,
  ) {
    let pendingReport = false
    let reported: ReturnType<SessionHistoryCache['rendererAllocation']>
    const report = (): void => {
      pendingReport = false
      if (!desktopHistory) return
      const held = this.history.rendererAllocation()
      if (held === reported) return
      reported = held
      const scope = held && desktopHistoryScope(this.history.presentation(held.address)?.route)
      const allocation = held && { address: held.address, estimatedBytes: held.estimatedBytes, ...(scope ? { scope } : {}) }
      // An earlier refusal cannot clear the next view, even for another visit to the same Session.
      const refuse = (): void => {
        if (held && this.history.rendererAllocation() === held) this.history.clearRendererAllocation()
      }
      void desktopHistory.request('renderer', allocation).then((accepted: unknown) => { if (accepted !== true) refuse() }, refuse)
    }
    this.history = new SessionHistoryCache(() => {
      this.historyUsageNotifier.markDirty()
      if (desktopHistory && !pendingReport) {
        pendingReport = true
        queueMicrotask(report)
      }
    }, historyAccess)
    this.desktopHistory = desktopHistory === undefined ? undefined : new DesktopHistoryClient(desktopHistory, historyAccess,
      () => { this.historyUsageNotifier.markDirty() }, (notice) => { this.handleDesktopHistoryNotice(notice) })
    this.historyUsageSnapshot = this.buildHistoryUsage()
    this.listSnapshotCache = this.buildListSnapshot()
  }

  private buildHistoryUsage(): SessionHistoryCacheUsage {
    let usedBytes = 0
    const allocations = this.desktopHistory?.entries.map(({ address, scope, estimatedBytes }) => ({
      address, serverId: scope?.serverId, estimatedBytes,
    })) ?? this.history.allocation()
    const entries = allocations.map((entry) => {
      usedBytes += entry.estimatedBytes
      const { address } = entry
      const id = address.kind === 'session' ? address.sessionId : address.childSessionId
      const projections = this.projectionStores.get(id)
      const title = projections?.get('title')
      const childLabel = address.kind === 'subagent' ? projections?.values().subagent?.label : undefined
      return { ...entry, title: typeof title === 'string' && title !== '' ? title : childLabel }
    })
    return { budgetBytes: this.desktopHistory?.budgetBytes ?? this.history.budgetBytes, usedBytes, entries }
  }

  /**
   * Resolve an acquisition target without materializing a Session.
   * @param target - known identity or durable direct-parent address.
   * @returns the resolved identity with its explicit or catalog-derived history route installed.
   */
  resolveTarget(target: SessionTarget): SessionId {
    const id = typeof target === 'string' ? target : target.childSessionId
    const address = typeof target === 'string' ? this.subagentAddress(id) : target
    if (typeof target === 'string'
      && !this.sessions.has(id)
      && !this.summaries.some(summary => summary.sessionId === id)
      && address === undefined) {
      throw new Error(`sessions.retain: unknown session ${id}`)
    }
    this.history.invalidate(candidate => candidate.kind === 'subagent'
      ? candidate.childSessionId === id && (address === undefined || candidate.parentSessionId !== address.parentSessionId
        || candidate.mode !== address.mode)
      : candidate.sessionId === id && address !== undefined)
    if (address !== undefined) this.addresses.set(id, address)
    if (this.projectionStores.has(id)) {
      const previous = this.projectionAddresses.get(id)
      if (!sameSubagentAddress(previous, address)) {
        this.projectionAddresses.set(id, address)
        this.resetProjectionEpoch(candidate => candidate === id)
      }
    }
    this.sessions.get(id)?.configureSubagent(address)
    return id
  }

  /**
   * Resolve an address for breadcrumb navigation without retaining transport authority.
   * @param sessionId - possible child id in received Session metadata.
   * @returns A retained address, then a catalog address, then an unknown-mode address
   *   from a listed subagent header; undefined without that evidence.
   */
  subagentAddress(sessionId: SessionId): SubagentAddress | undefined {
    const retained = this.addresses.get(sessionId)
    if (retained !== undefined) return retained
    for (const parentSessionId of this.projectionStores.keys()) {
      const child = this.projectionStores.get(parentSessionId)?.values().subagentCatalog
        ?.find(entry => entry.id === sessionId)
      if (child !== undefined && child.mode !== 'external') {
        return {
          parentSessionId,
          childSessionId: sessionId,
          mode: child.mode,
        }
      }
    }
    const summary = this.summaries.find(summary => summary.sessionId === sessionId)
    if (summary?.origin !== 'subagent' || summary.parentSessionId === undefined) return undefined
    return {
      parentSessionId: summary.parentSessionId,
      childSessionId: sessionId,
      mode: 'unknown',
    }
  }

  // ---- Instance management ----

  /**
   * Withdraw an exact Client instance before running its teardown callbacks.
   * @param sessionId - identity to withdraw.
   * @param expected - instance being released; a replacement is left untouched.
   * @param visited - true for a main-view binding leaving this Renderer.
   * @returns completion of the detached instance's stream teardown.
   */
  drop(sessionId: SessionId, expected: Session, visited = false): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session !== expected) return Promise.resolve()
    this.releaseHistory(session, visited)
    this.sessions.delete(sessionId)
    this.addresses.delete(sessionId)
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries))
    return this.startSessionDisposal(session)
  }

  /**
   * Return the confirmed window to the bounded cache when its last connection owner leaves.
   * @param session - resident Session losing its event connection.
   * @param visited - whether a departing main-view binding may also transfer its assembled views.
   */
  releaseHistory(session: Session, visited: boolean): void {
    session.flushReadingPositions()
    const released = session.releasedHistory()
    if (released !== undefined) {
      const renderer = visited && session.canRetainRendererHistory()
      this.history.retain(session.historyAddress(), released.grant,
        this.desktopHistory === undefined || renderer ? released.window : undefined, released.older, released.displayedStart,
        renderer, retained => session.retainHistoryView(retained), released.atTail)
    }
    if (this.desktopHistory !== undefined) session.releaseDesktopHistory(true)
  }

  /**
   * Stop catalog requests and dispose every resident Session.
   * @returns once catalog requests and every Session stream have stopped.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.recovery.setConnected(false)
    this.notifier.dispose()
    this.relaySubscription?.dispose()
    this.relaySubscription = undefined
    this.desktopHistory?.dispose()
    clearTimeout(this.ownerNoticeTimer)
    this.history.invalidate(() => true)
    this.listMutations = null
    this.listInflight = null
    this.engagedSessions.clear()
    const reads = [...this.projectionInflight.values()]
    for (const { controller } of reads) controller.abort()
    this.projectionInflight.clear()
    await Promise.all(reads.map(read => read.promise))
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.addresses.clear()
    this.projectionAddresses.clear()
    for (const session of sessions) void this.startSessionDisposal(session)
    await this.drainSessionDisposals()
  }

  private startSessionDisposal(session: Session): Promise<void> {
    const disposal = session.dispose()
    this.sessionDisposals.add(disposal)
    void disposal.then(
      () => { this.sessionDisposals.delete(disposal) },
      () => { this.sessionDisposals.delete(disposal) },
    )
    return disposal
  }

  private async drainSessionDisposals(): Promise<void> {
    while (this.sessionDisposals.size > 0) {
      await Promise.allSettled([...this.sessionDisposals])
    }
  }

  /**
   * Lazy build: return the existing instance or construct one (no auto-open —
   * the reference allocator opens history after binding the scope).
   * New instances reconcile retained metadata before returning.
   * @param sessionId - the session to get.
   * @returns the resident instance.
   */
  get(sessionId: SessionId): Session {
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = this.createSession(sessionId)
      this.sessions.set(sessionId, session)
      if (this.relayRowRevoked(sessionId)) return session
      // Sync the running and blank bits from the list snapshot into the new
      // instance (consistency when the list precedes open).
      const summary = this.summaries.find(s => s.sessionId === sessionId)
      if (summary !== undefined) {
        session.handleListed(this.effectiveBlank(summary), summary.running)
      } else {
        const address = this.addresses.get(sessionId)
        const child = address === undefined ? undefined : this.projectionStores.get(address.parentSessionId)?.values().subagentCatalog
          ?.find(entry => entry.id === sessionId)
        if (child !== undefined && child.mode !== 'external') {
          // A catalogued child exists only after its delegated session has
          // durable history, even though child rows do not carry `blank`.
          session.handleBlank(false)
        } else {
          // Retained metadata may have notified before this Session existed.
          session.handleBlank(true)
        }
        if (address !== undefined) session.handleRunning(this.agentStates.get(sessionId)?.running ?? false)
      }
    }
    return session
  }

  private createSession(sessionId: SessionId): Session {
    const address = this.addresses.get(sessionId)
    const session: Session = new Session(sessionId, this.remote, {
      ...(address === undefined ? {} : { address }),
      // The sender's local first-send flip mirrors into the list row so the
      // session surfaces (lists filter on blank) before any host frame lands.
      onEngaged: (engaged) => {
        if (this.disposed || this.catalogBlocked || !this.retainedIds(this.summaries).has(engaged.sessionId)) return
        // An identity already on the ledger needs no second row mutation.
        if (!this.engagedSessions.has(engaged.sessionId)) {
          this.engagedSessions.add(engaged.sessionId)
          this.recordMutation({ kind: 'engaged', sessionId: engaged.sessionId })
        }
        this.sessions.get(engaged.sessionId)?.handleBlank(false)
      },
      projections: this.projectionStore(sessionId),
      history: {
        recovery: this.recovery,
        assertFollow: () => {
          // A temporary command reference can revisit a retained tab after its route was withdrawn.
          const address = session.historyAddress()
          if (this.catalogBlocked || this.relayRowRevoked(sessionId)
            || (address.kind === 'subagent' && this.relayRowRevoked(address.parentSessionId))) throw historyUnavailable()
        },
        authorization: candidate => this.history.authorization(candidate),
        presentation: candidate => this.relayRowRevoked(sessionId)
          || (candidate.kind === 'subagent' && this.relayRowRevoked(candidate.parentSessionId))
          ? undefined : this.history.presentation(candidate),
        read: (candidate, grant) => this.history.read(candidate, grant),
        seekCache: () => this.desktopHistory === undefined && this.sessions.get(sessionId) === session ? this.history : undefined,
        displayedStart: candidate => this.history.displayedStart(candidate),
        rewind: (retain) => {
          if (this.sessions.get(sessionId) !== session) return
          if (!retain) {
            this.history.invalidate(candidate => historyDependsOn(candidate, sessionId))
            return
          }
          const held = session.releasedHistory()
          if (held !== undefined) this.history.retain(session.historyAddress(), held.grant, held.window, held.older)
          this.history.rewind(candidate => historyDependsOn(candidate, sessionId))
        },
        rewindCandidate: (candidate, retire) => this.sessions.get(sessionId) === session
          ? this.history.rewindCandidate(candidate, retire) : undefined,
        ...(this.desktopHistory === undefined ? {} : { desktop: this.desktopHistory }),
        readPosition: (candidate, key) => this.sessions.get(sessionId) === session
          ? this.history.readPosition(candidate, key) : undefined,
        writePosition: (candidate, key, value) => {
          if (this.sessions.get(sessionId) === session) this.history.writePosition(candidate, key, value)
        },
        invalidate: (candidate, grant, error) => {
          if (this.sessions.get(sessionId) === session) this.handleHistoryFailure(candidate, grant, error)
        },
        resetProjections: () => {
          // The replacement opening proved that this Session's old log no longer applies.
          this.summaries = this.summaries.map(summary => summary.sessionId === sessionId
            ? { ...summary, updatedAt: 0 }
            : summary)
          this.resetProjectionEpoch(id => id === sessionId)
        },
      },
    })
    return session
  }

  private effectiveBlank(summary: SessionSummary): boolean {
    return summary.blank && !this.engagedSessions.has(summary.sessionId)
  }

  /**
   * Identities an engagement may still belong to: the given list rows, resident
   * Session instances, and retained child addresses.
   * @param summaries - list rows of the caller's snapshot.
   * @returns the retained identity set.
   */
  private retainedIds(summaries: readonly SessionSummary[]): Set<SessionId> {
    const retained = new Set(summaries.map(summary => summary.sessionId))
    for (const sessionId of this.sessions.keys()) retained.add(sessionId)
    for (const sessionId of this.addresses.keys()) retained.add(sessionId)
    return retained
  }

  /**
   * Forget one engagement that no retained identity holds.
   * @param sessionId - identity whose engagement may be dropped.
   * @param retained - identities from {@link retainedIds} for the caller's snapshot.
   */
  private pruneEngagement(sessionId: SessionId, retained: ReadonlySet<SessionId>): void {
    if (!retained.has(sessionId)) this.engagedSessions.delete(sessionId)
  }

  /** Resident per-session projection store (create-on-demand; outlives instantiation). */
  private projectionStore(sessionId: SessionId, primary = false): ProjectionValueStore {
    let store = this.projectionStores.get(sessionId)
    if (store === undefined) {
      store = this.sessions.get(sessionId)?.projections
      if (store === undefined) {
        store = new ProjectionValueStore()
        const projections = store
        store.subscribeAny(() => {
          if (this.disposed || this.projectionStores.get(sessionId) !== projections) return
          const values = projections.values()
          // Newer history or control metadata corrects a resident Session's stale list hint.
          if (values.sessionListMetadata?.blank === false) {
            this.sessions.get(sessionId)?.handleBlank(false)
          }
          if (!this.pacedValues.delete(values) && this.listSnapshotCache.projectionsBySession[sessionId]?.values !== values) {
            this.notifier.markDirty()
          }
          if (this.history.hasAllocationFor(sessionId)
            || this.desktopHistory?.entries.some(row => historyDependsOn(row.address, sessionId))) {
            this.historyUsageNotifier.markDirty()
          }
        })
      }
      this.projectionStores.set(sessionId, store)
      this.projectionAddresses.set(sessionId, primary ? undefined : this.subagentAddress(sessionId))
    }
    return store
  }

  /**
   * Read projections without starting migration; retry failed or migration-deferred reads.
   * @param sessionId - Session to inspect without opening its conversation.
   * @returns completion of the current or newly started read.
   */
  refreshProjections(sessionId: SessionId): Promise<void> {
    if (this.catalogBlocked || this.history.awaitingOwner || this.relayWriteBlocked(sessionId)) return Promise.resolve()
    const existing = this.projectionInflight.get(sessionId)
    if (existing !== undefined) return existing.promise
    if (this.projectionLoads.get(sessionId)?.state === 'ready') return Promise.resolve()
    const controller = new AbortController()
    const store = this.projectionStore(sessionId)
    const initialValues = store.values()
    this.projectionLoads.set(sessionId, { state: 'loading', error: null })
    this.notifier.markDirty()
    const operation = (async () => {
      try {
        const result = await this.remote.session.projections({ sessionId }, controller.signal)
        if (controller.signal.aborted) return
        if (result.ok) {
          const value = result.value
          if (value !== null) {
            switch (value.kind) {
              case 'sequenced':
                store.seed({ values: value.values, asOfSeq: sessionSeqCursor(value.asOfSeq) })
                break
              case 'migration-required':
                store.applyCached(value.values)
                break
              default:
                assertNever(value, 'session projections result')
            }
          } else if (store.values() === initialValues) {
            // A later frame proves existence independently of an earlier missing read.
            store.clear()
          }
          this.projectionLoads.set(sessionId, {
            state: value?.kind === 'migration-required' ? 'migration-required' : 'ready',
            error: null,
          })
        } else {
          this.projectionLoads.set(sessionId, { state: 'error', error: result.error })
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) return
        if (!isRemoteFailure(error)) throw error
        this.projectionLoads.set(sessionId, { state: 'error', error })
      } finally {
        if (!controller.signal.aborted) {
          this.projectionInflight.delete(sessionId)
          this.notifier.markDirty()
        }
      }
    })()
    this.projectionInflight.set(sessionId, { promise: operation, controller })
    return operation
  }

  // ---- List API ----

  private requestList(subscription?: RelaySubscription) {
    if (!subscription?.enabled) return this.remote.session.list({ incrementalRelay: true })
    return this.remote.session.list(subscription.headers)
  }

  private relayHost(serverId: string): RelayHostSync {
    let host = this.relayHosts.get(serverId)
    if (!host) {
      host = { state: 'pending', requiresRoute: false, withdrawn: new Set(), withdrawnParents: new Map(), liveStatuses: new Set() }
      this.relayHosts.set(serverId, host)
    }
    return host
  }

  /**
   * Retry the remote list in the window that lost the title.
   * @param sessionId - one visible row on the requested Host.
   */
  retryTitleSync(sessionId: SessionId): void {
    const serverId = relayServer(sessionId)
    if (serverId && this.summaries.some(row => row.sessionId === sessionId)) this.requestRelaySync(serverId)
  }

  private requestRelaySync(serverId: string): void {
    if (this.disposed || this.catalogBlocked || this.history.awaitingOwner || this.generation === undefined) return
    const host = this.relayHost(serverId)
    if (host.state === 'revoked') return
    host.state = 'pending'
    this.notifier.markDirty()
    const subscription = this.relaySubscription
    if (!subscription?.sync) {
      // A previous relay has no Host-scoped refresh. The ordinary pull confirms its own stream.
      void this.refreshList()
      return
    }
    // An early route is insufficient. The owner announcement will initiate the authorized read.
    if (host.requiresRoute && !this.history.localPresentation) return
    void subscription.refresh(serverId).then((result) => {
      if (result !== 'failed' || this.relaySubscription !== subscription || host.state !== 'pending') return
      host.state = 'failed'
      this.notifier.markDirty()
    })
  }

  /** Full refresh via session.list (single-flight within one Host generation). */
  refreshList(): Promise<void> {
    if (this.catalogBlocked || this.history.awaitingOwner) return Promise.resolve()
    if (this.listInflight !== null) return this.listInflight
    this.listState = 'loading'
    this.listError = null
    const established = this.summaries
    const mutations: SessionListMutation[] = []
    this.listMutations = mutations
    this.notifier.markDirty()
    this.listInflight = (async () => {
      try {
        const subscription = this.relaySubscription
        const optedIn = subscription?.enabled === true
        const negotiated = subscription?.sync === true
        let result = await this.requestList(subscription)
        if (this.listMutations !== mutations) return
        if (subscription && optedIn && result.ok && (result.value.relaySnapshotVersion !== 1
          || (negotiated && result.value.relaySyncVersion !== 1))) {
          // An older relay can interpret extra request fields as a blocking, partial list.
          subscription.renegotiate()
          result = await this.requestList()
          if (this.listMutations !== mutations) return
        }
        if (result.ok) {
          const confirm = subscription && result.value.relaySnapshotVersion === 1
            && (!subscription.enabled || (!negotiated && result.value.relaySyncVersion === 1))
          subscription?.offered(result.value)
          if (subscription?.sync) {
            for (const serverId of result.value.relaySyncServers ?? []) this.requireRelayRoute(serverId)
          }
          // A cold checkpoint can trail a live activity notification already displayed.
          const currentById = new Map(established.map(summary => [summary.sessionId, summary]))
          const incoming = result.value.items.filter(row => !this.relayRowRevoked(row.sessionId)).map((row) => {
            const summary = this.withLiveRunning(catalogRow(row))
            const previous = currentById.get(summary.sessionId)?.updatedAt ?? 0
            return previous > summary.updatedAt ? { ...summary, updatedAt: previous } : summary
          })
          // Keep rows already delivered by an independent relay stream. Replay
          // mutations afterwards so a concurrent removal always wins.
          if (result.value.deferredRelayServers?.length) {
            const deferred = new Set(result.value.deferredRelayServers)
            const listed = new Set(incoming.map(row => row.sessionId))
            for (const row of established) {
              const server = historyServer({ kind: 'session', sessionId: row.sessionId })
              if (server && deferred.has(server) && !listed.has(row.sessionId)) incoming.push(row)
            }
          }
          const baseline = this.listPhase === 'pending'
            ? incoming
            : mergeOrderedBaseline(established, incoming, summary => summary.sessionId)
          // A removal supersedes running observed in the pull, including after re-addition.
          const removedSincePull = new Set<SessionId>()
          for (const mutation of mutations) {
            if (mutation.kind === 'remove') removedSincePull.add(mutation.sessionId)
            if (mutation.kind === 'relay') for (const id of mutation.removed) removedSincePull.add(id)
          }
          for (const s of baseline) {
            if (s.running && !removedSincePull.has(s.sessionId)) this.engagedSessions.add(s.sessionId)
          }
          const summaries = mutations.reduce(applyMutation, baseline)
          const available = new Set(summaries.map(summary => summary.sessionId))
          for (const summary of this.summaries) {
            if (available.has(summary.sessionId)) continue
            const serverId = relayServer(summary.sessionId)
            if (!serverId || !this.history.isRelaySuspended(serverId)) continue
            summaries.push(summary)
            available.add(summary.sessionId)
          }
          const missing = new Set(established.filter(summary => summary.origin !== 'subagent' && !available.has(summary.sessionId))
            .map(summary => summary.sessionId))
          if (missing.size > 0) {
            this.revokeHistory(address => address.kind === 'session' ? missing.has(address.sessionId)
              : missing.has(address.parentSessionId), historyUnavailable(), false)
          }
          this.summaries = summaries
          this.restoreRevision++
          // A full list can remove identities without a removal frame.
          const retained = this.retainedIds(summaries)
          for (const sessionId of this.engagedSessions) this.pruneEngagement(sessionId, retained)
          this.listState = 'idle'
          this.listPhase = 'ready'

          // Resident Sessions and list rows share one display blank, reconciled with the metadata projection.
          for (const s of this.summaries) {
            const session = this.sessions.get(s.sessionId)
            if (session === undefined || this.relayRowRevoked(s.sessionId)) continue
            session.handleListed(this.effectiveBlank(s), s.running)
          }
          // Land each row's projection block in the per-session value store
          // (cold titles surface without opening the session). A list block is
          // partial — only the keys its source holds — so an absent key never
          // clears; how the present keys merge depends on the block's kind.
          for (const s of result.value.items) {
            if (!removedSincePull.has(s.sessionId)) this.applySummaryProjections(s)
          }
          if (confirm) void subscription.confirm()
        } else {
          this.listState = 'error'
          this.listError = result.error
        }
      } catch (error) {
        if (!isRemoteFailure(error)) throw error
        if (this.listMutations !== mutations) return
        this.listState = 'error'
        this.listError = error
      } finally {
        if (this.listMutations === mutations) {
          if (this.listState === 'error' && !this.relaySubscription?.sync) {
            for (const host of this.relayHosts.values()) if (host.state === 'pending') host.state = 'failed'
          }
          this.listMutations = null
          this.listInflight = null
          this.notifier.markDirty()
        }
      }
    })()
    return this.listInflight
  }

  /**
   * Search visible session message content without adding transient query
   * state to the list snapshot.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for superseded UI queries.
   * @returns the Host result or a folded transport error.
   */
  async search(
    query: string,
    signal: AbortSignal,
  ): Promise<RemoteResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>> {
    const result = await this.remote.session.search({ query }, signal)
    if (!result.ok) return result
    return {
      ok: true,
      value: {
        items: [...result.value.items],
        hasMore: result.value.hasMore,
      },
    }
  }

  /**
   * Contract session.create; on success merge into summaries immediately (no
   * wait for the next refresh). A created session is blank by definition
   * (entity birth precedes the first message).
   * @param opts - target workspace or working directory, an optional blank Session to reuse, and an optional Agent preset.
   * @returns the create result, naming the Session the Host created or reused.
  */
  async create(
    opts: {
      useModelPreferences?: boolean
      workspaceId?: WorkspaceId
      cwd?: string
      sessionId?: SessionId
      agentPreset?: string
    } = {},
  ): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const shared = {
      ...(opts.useModelPreferences ? { useModelPreferences: true } : {}),
      ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
      ...(opts.agentPreset === undefined ? {} : { agentPreset: opts.agentPreset }),
    }
    const payload = opts.workspaceId !== undefined
      ? { workspaceId: opts.workspaceId, ...shared }
      : { ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...shared }
    return this.recordCreation(() => this.remote.session.create(payload), opts.cwd)
  }

  /**
   * Request an interactive Session and update the active catalog with its identity.
   * @param request - target Workspace, optional Agent preset and stable ID for retries of the same open.
   * @param signal - cancellation forwarded to the Host.
   * @returns the Host allocation result or Remote failure.
   */
  allocateBlank(request: SessionAllocateBlankRequest, signal?: AbortSignal): Promise<RemoteResult<SessionCreateValue>> {
    const epoch = this.retiredCatalogEpoch
    return this.recordCreation(async () => {
      const result = await this.remote.session.allocateBlank(request, signal)
      // Only the serving Host can accept an unqualified create. Never retry an
      // ambiguous allocation, or reinterpret a remote Workspace on this Host.
      if (result.ok || signal?.aborted || epoch !== this.retiredCatalogEpoch || request.hostObservation !== undefined
        || request.workspaceId.startsWith('zr~') || request.agentPreset?.startsWith('zr~')
        || !this.missingAllocation(result.error)) return result
      return this.remote.session.create({ workspaceId: request.workspaceId,
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) })
    })
  }

  private missingAllocation(error: RemoteFailure): boolean {
    return (error.code === 'gateway/internal'
      && error.message === 'client api: session/allocateBlank failed: transport failure for /api/session/allocateBlank: HTTP 404')
      || (error.code === 'gateway/invocation-unavailable' && error.details.endpoint === 'session/allocateBlank'
        && error.message === 'typert gateway: session/allocateBlank: no active Remote method exports this endpoint')
  }

  /**
   * Create or restore a local blank and record it in the active catalog.
   * @param request - local Workspace, optional exact Session to restore and optional Agent preset.
   * @param signal - cancellation forwarded to the Host.
   * @returns the created or restored Session details or Remote failure.
   */
  connectLocalBlank(request: SessionLocalBlankRequest, signal?: AbortSignal): Promise<RemoteResult<SessionCreateValue>> {
    return this.recordCreation(() => this.remote.session.connectLocalBlank(request, signal))
  }

  private async recordCreation(
    create: () => Promise<RemoteResult<SessionCreateValue>>, cwd?: string,
  ): Promise<RemoteResult<SessionCreateValue>> {
    const epoch = this.retiredCatalogEpoch
    const result = await create()
    if (epoch !== this.retiredCatalogEpoch) return result
    if (result.ok) {
      this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
        sessionId: result.value.sessionId, updatedAt: Date.now(), running: false, blank: true,
        ...(cwd !== undefined ? { cwd } : {}),
      } })
    } else {
      const publishedSessionId = workspaceAttachSessionId(result.error)
      // Publication precedes attachment. The error's id is a real Session,
      // so expose it immediately as Ungrouped while the caller keeps the
      // prompt buffer and decides whether to retry attachment.
      if (publishedSessionId !== undefined) {
        this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
          sessionId: publishedSessionId,
          updatedAt: Date.now(),
          running: false,
          blank: true,
        } })
      }
    }
    return result
  }

  /**
   * Contract session.fork; on success merge the child into summaries
   * immediately (same synchronous-addressability guarantee as create).
   * Blankness starts provisionally true so the authoritative Host summary can
   * preserve it or lower it after an exact cut before the first `turn/start`;
   * only a `side` child records its source, as `parentSessionId`. A child published before Workspace
   * attachment fails is also reconciled into the list.
   * @param opts - source session, optional exact inclusive boundary seq, permission to start migration, and child origin.
   * @returns the fork result (the child session id).
   */
  async fork(
    opts: { sessionId: SessionId; atSeq?: SessionSeq; allowMigration?: boolean; origin?: 'side' },
  ): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const source = this.summaries.find(s => s.sessionId === opts.sessionId)
    const epoch = this.retiredCatalogEpoch
    const result = await this.remote.session.fork({
      sessionId: opts.sessionId,
      ...opts.atSeq === undefined ? {} : { atSeq: opts.atSeq },
      ...opts.allowMigration === undefined ? {} : { allowMigration: opts.allowMigration },
      ...opts.origin === undefined ? {} : { origin: opts.origin },
    })
    if (epoch !== this.retiredCatalogEpoch) return result
    const childId = result.ok
      ? result.value.sessionId
      : workspaceAttachSessionId(result.error)
    if (childId !== undefined) {
      this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
        sessionId: childId, updatedAt: Date.now(), running: false, blank: true,
        ...(source?.cwd !== undefined ? { cwd: source.cwd } : {}),
        ...(opts.origin === 'side' ? { origin: opts.origin, parentSessionId: opts.sessionId } : {}),
      } })
    }
    return result
  }

  /**
   * Rename a Session and update its title projection without opening its history.
   * @param sessionId - Session to rename.
   * @param title - raw title text for Host normalization.
   * @returns the accepted title and event position, or the Remote failure.
   */
  async rename(sessionId: SessionId, title: string): Promise<RemoteResult<SessionRenameValue>> {
    const store = this.projectionStore(sessionId)
    const epoch = store.epoch
    const result = await this.remote.session.rename({ sessionId, title })
    if (result.ok && store.epoch === epoch) {
      store.apply('title', result.value.title, SessionSeq(result.value.seq))
    }
    return result
  }

  /** Prefer a live event over an older list read. The list still supplies Agent availability. */
  private withLiveRunning(summary: SessionSummary): SessionSummary {
    const state = this.agentStates.get(summary.sessionId)
    if (!state) return summary
    const serverId = relayServer(summary.sessionId)
    if (serverId && summary.origin === 'subagent') return withAgentState(summary, state)
    if (!state.agentAvailable || state.running === summary.running) return summary
    return { ...summary, running: state.running }
  }

  /**
   * Read the Host status independently of Session-list membership.
   * @param sessionId - catalogued or retained child identity.
   * @returns the last confirmed status, or undefined before the first observation.
   */
  agentState(sessionId: SessionId): AgentState | undefined {
    return this.agentStates.get(sessionId)
  }

  /** Apply immediately and retain for replay when a list response is in flight. */
  private recordMutation(mutation: SessionListMutation, publication: 'immediate' | 'paced' = 'immediate'): void {
    if (this.disposed || this.catalogBlocked) return
    this.listMutations?.push(mutation)
    this.summaries = applyMutation(this.summaries, mutation)
    if (publication === 'paced') {
      const burst = this.notifier.markPacedDirty('catalog')
      if (burst || this.listMutations !== null) this.restoreRevision++
      return
    }
    if (mutation.kind === 'relay' || mutation.kind === 'remove') this.restoreRevision++
    this.notifier.markDirty()
  }

  // ---- Subscription API (for useSessionList) ----

  /**
   * uSES subscription entry for useSessionList.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Cached list snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getListSnapshot(): SessionListSnapshot {
    this.notifier.ensureFresh()
    return this.listSnapshotCache
  }

  /**
   * Read cached projection values for a Session that may exist only in a loaded subagent catalog.
   * @param sessionId - Session whose control or history baseline supplied projections.
   * @returns current values, or undefined before any projection store exists.
   */
  projectionValues(sessionId: SessionId): Readonly<Partial<SessionProjectionMap>> | undefined {
    return this.projectionStores.get(sessionId)?.values()
  }

  // ---- Live control and Host-event sinks ----

  /**
   * Apply a complete control baseline or one later per-event projection frame.
   * @param frame - baseline or live per-event projection change from Session Controller.
   */
  handleControlFrame(frame: SessionControlFrame): void {
    if (this.disposed || this.catalogBlocked || this.history.awaitingOwner
      || (this.generation === undefined && this.lastGeneration !== undefined)) return
    if (frame.type === 'baseline') {
      this.replaceControlBaseline(frame.value)
      return
    }
    if (!frame.changes.length || this.relayWriteBlocked(frame.sessionId)) return
    const store = this.projectionStore(frame.sessionId)
    const seq = SessionSeq(frame.seq)
    const before = store.values()
    for (const change of frame.changes) store.apply(change.key, change.val, seq)
    const values = store.values()
    if (values === before) return
    this.pacedValues.add(values)
    this.notifier.markPacedDirty()
  }

  private replaceControlBaseline(baseline: SessionControlBaseline): void {
    let changed = false
    for (const [sessionId, block] of Object.entries(baseline.projections)) {
      const id = sessionId as SessionId
      if (this.relayWriteBlocked(id)) continue
      if (!this.projectionStores.has(id) && !Object.keys(block.values).length) continue
      const store = this.projectionStore(id)
      const asOfSeq = sessionSeqCursor(block.asOfSeq)
      const before = store.values()
      store.seed({ ...block, asOfSeq })
      const values = store.values()
      if (values === before) continue
      this.pacedValues.add(values)
      changed = true
    }
    if (changed) {
      this.restoreRevision++
      this.notifier.markDirty()
    }
  }

  /**
   * Record outstanding deliveries independently of the local list RPC and the transport state.
   * @param notice - the negotiated window and relay Host concerned.
   */
  handleRelaySyncState(notice: RelaySyncState): void {
    const subscription = this.relaySubscription
    if (!subscription?.sync || this.catalogBlocked || !relayRecord(notice) || notice.relayEventClientId !== subscription.clientId
      || typeof notice.serverId !== 'string' || !/^[0-9a-f]{8}$/u.test(notice.serverId) || typeof notice.requiresRoute !== 'boolean'
      || !['pending', 'failed', 'revoked'].includes(notice.state)) return
    const { serverId, state } = notice
    subscription.forgetRows(serverId)
    const previous = this.relayHosts.get(serverId)
    // A second outage can begin before the preceding read settles.
    if (state === 'pending') previous?.liveStatuses.clear()
    if (previous?.state === state && (state === 'revoked' || previous.requiresRoute === notice.requiresRoute)) return
    if (state === 'revoked') {
      this.revokeRelayRoute(serverId)
      return
    }
    const host = this.relayHost(serverId)
    if (host.state === 'revoked' && state !== 'pending') return
    if (notice.requiresRoute) this.requireRelayRoute(serverId)
    else if (host.state === 'revoked') host.requiresRoute = false
    host.state = state
    this.notifier.markDirty()
  }

  private requireRelayRoute(serverId: string): void {
    const host = this.relayHost(serverId)
    if (host.requiresRoute) return
    host.requiresRoute = true
    // Older per-row events may have preceded the offer. They carry no authorization proof.
    if ((!this.history.currentRoute(serverId)?.available || !this.history.localPresentation) && !this.history.isRelaySuspended(serverId)) {
      this.revokeHistory(address => historyServer(address) === serverId, historyUnavailable(), false)
    }
  }

  private snapshotDenial(snapshot: RelaySessionSnapshot, host: RelayHostSync): RelaySyncAck['result'] | undefined {
    const { serverId, routeEpoch } = snapshot
    const route = this.history.currentRoute(serverId)
    if (host.state === 'revoked') return 'unauthorized'
    if (route?.suspended || this.history.awaitingOwner) return 'suspended'
    if (snapshot.relaySyncVersion === 1 && (host.requiresRoute || route !== undefined || routeEpoch !== undefined)) {
      if (!route?.available || this.history.localPresentation === undefined) return 'unauthorized'
      if (routeEpoch === undefined) return 'invalid'
    }
    if (host.requiresRoute && !route?.available) return 'unauthorized'
    if (routeEpoch !== undefined && routeEpoch !== route?.routeEpoch) return 'stale'
    if (host.withdrawn.size && snapshot.items.some(row => host.withdrawn.has(row.sessionId)
      || (row.origin === 'subagent' && row.parentSessionId !== undefined && host.withdrawn.has(row.parentSessionId)))) return 'unauthorized'
  }

  /**
   * Apply one relay's authorized primary rows without disturbing other Hosts or newer live events.
   * @param frame - virtual rows from the current window's negotiated event stream.
   */
  handleRelaySnapshot(frame: RelaySnapshotFrame): void {
    const subscription = this.relaySubscription
    if (!subscription?.enabled || this.catalogBlocked || !relayRecord(frame)) return
    if (subscription.sync && (frame.relaySyncVersion !== 1 || frame.relayEventClientId !== subscription.clientId)) return
    if (!subscription.sync && frame.relaySyncVersion !== undefined) return
    const snapshot = subscription.expand(frame)
    const validated = snapshot && indexRelaySnapshot(snapshot)
    if (!snapshot || !validated) {
      console.warn('[session-controller] ignored malformed relay snapshot, retaining current Sessions')
      void subscription.acknowledge(frame, 'invalid')
      return
    }
    const { serverId, revision, complete, items } = snapshot
    if (revision <= (subscription.revisions.get(serverId) ?? 0)) {
      void subscription.acknowledge(snapshot, 'stale')
      return
    }
    const host = this.relayHost(serverId)
    const denial = this.snapshotDenial(snapshot, host)
    // Remember delivery order even for suspended snapshots. They must never become valid on resume.
    subscription.revisions.set(serverId, revision)
    if (denial) {
      if (denial === 'suspended' || (denial === 'unauthorized' && !host.withdrawn.size && host.state !== 'revoked')) {
        host.state = 'pending'
        this.notifier.markDirty()
      }
      void subscription.acknowledge(snapshot, denial)
      return
    }
    const { belongs, changedIds, incoming } = validated
    // The relay omits an inaccessible parent from an independently shared child's summary.
    // Such a row cannot authorize a retained address that still names the withdrawn parent.
    for (const [id, parent] of host.withdrawnParents) {
      if (changedIds.has(id)) continue
      const row = incoming.get(id)
      if (row?.origin === 'subagent' && (row.parentSessionId === parent || (row.parentSessionId === undefined
        && incoming.has(parent) && !changedIds.has(parent)))) {
        host.withdrawnParents.delete(id)
      } else changedIds.add(id)
    }
    subscription.confirmed()
    const removed = new Set<SessionId>()
    const rows = new Map<SessionId, SessionSummary>()
    const children = new Map<SessionId, AgentState>()
    for (const current of this.summaries) {
      const id = current.sessionId
      if (!belongs(id) || changedIds.has(id)) continue
      const row = incoming.get(id)
      if (!row) {
        if (complete && current.origin !== 'subagent' && !this.addresses.has(id)) removed.add(id)
        continue
      }
      if (current.origin === 'subagent' || row.origin === 'subagent' || this.addresses.has(id)) {
        if (current.origin !== row.origin || (row.parentSessionId !== undefined && current.parentSessionId !== undefined
          && row.parentSessionId !== current.parentSessionId)) changedIds.add(id)
        continue
      }
      incoming.delete(id)
      this.agentStates.delete(id)
      const merged = mergeListedSummary(current, row, true)
      if (merged !== current) rows.set(id, merged)
    }
    let changed = false
    for (const [id, row] of incoming) {
      if (changedIds.has(id)) continue
      const address = this.addresses.get(id)
      if (row.origin !== 'subagent') {
        if (!address) {
          this.agentStates.delete(id)
          this.removedSessions.delete(id)
          rows.set(id, catalogRow(row))
        }
        continue
      }
      // A child summary confirms Agent state without granting membership or changing its address.
      if (host.liveStatuses.has(id)) continue
      if (address && row.parentSessionId !== undefined && address.parentSessionId !== row.parentSessionId) continue
      const previous = this.agentStates.get(id)
      const state = { running: row.running, agentAvailable: row.agentAvailable }
      if (previous?.running !== state.running || previous.agentAvailable !== state.agentAvailable) changed = true
      this.agentStates.set(id, state)
      children.set(id, state)
      if (state.running) this.engagedSessions.add(id)
      this.sessions.get(id)?.handleRunning(state.running)
    }
    // Queue projection notifications before the list's microtask so subscribers see one coherent batch.
    for (const row of items) {
      if (this.addresses.has(row.sessionId) || changedIds.has(row.sessionId)) continue
      const before = this.projectionStores.get(row.sessionId)?.values()
      this.applySummaryProjections(row, true)
      if (before !== this.projectionStores.get(row.sessionId)?.values()) changed = true
    }
    if (removed.size) {
      this.revokeHistory(address => removed.has(address.kind === 'session' ? address.sessionId : address.parentSessionId),
        historyUnavailable(), false)
    }
    if (rows.size || removed.size || (children.size && (changed || this.listMutations))) {
      this.recordMutation({ kind: 'relay', rows, removed, children })
    } else if (changed) this.restoreRevision++
    if (removed.size) {
      const retained = this.retainedIds(this.summaries)
      for (const id of removed) {
        this.agentStates.delete(id)
        host.liveStatuses.delete(id)
        this.desktopHistory?.revoke(id)
        this.sessions.get(id)?.handleRemoved(true)
        this.pruneEngagement(id, retained)
        this.projectionStores.delete(id)
        this.projectionAddresses.delete(id)
      }
    }
    for (const [id, row] of rows) {
      if (row.running) this.engagedSessions.add(id)
      this.sessions.get(id)?.handleListed(this.effectiveBlank(row), row.running)
    }
    // A missing projection is not evidence of an untitled Session. An explicit null is.
    const applied = complete && this.summaries.every(row => !belongs(row.sessionId) || row.origin === 'subagent'
      || this.projectionStores.get(row.sessionId)?.get('title') !== undefined)
    const state = applied ? 'applied' : 'failed'
    if (changed || host.state !== state) this.notifier.markDirty()
    host.state = state
    if (complete) host.liveStatuses.clear()
    subscription.cancel(serverId)
    if (applied) subscription.rememberRows(snapshot)
    void subscription.acknowledge(snapshot, applied ? 'applied' : 'incomplete')
  }

  /**
   * Apply one Session-list addition forwarded through `ctx.remote.$on`.
   * @param summary - current Host summary for the added Session.
   */
  handleSessionAdded(summary: SessionSummary): void {
    const id = summary.sessionId
    const serverId = relayServer(id)
    const host = serverId && this.relayHosts.get(serverId)
    if (summary.origin === 'subagent' && summary.parentSessionId !== undefined) {
      if (this.relayRowRevoked(summary.parentSessionId)) return
      if (host && !host.withdrawn.has(id) && host.withdrawnParents.get(id) === summary.parentSessionId
        && !this.relayWriteBlocked(summary.parentSessionId)) {
        host.withdrawnParents.delete(id)
      }
    }
    if (this.relayRowRevoked(id)) return
    this.removedSessions.delete(id)
    if (serverId && (!host || !host.liveStatuses.has(id))) this.agentStates.delete(id)
    if (this.agentStates.get(id)?.agentAvailable === false) this.agentStates.delete(id)
    const current = this.withLiveRunning(summary)
    this.recordMutation({ kind: 'upsert', summary: catalogRow(current) }, 'paced')
    if (!this.disposed && current.running) this.engagedSessions.add(current.sessionId)
    this.sessions.get(current.sessionId)?.handleListed(this.effectiveBlank(current), current.running)
    const before = this.projectionStores.get(current.sessionId)?.values()
    this.applySummaryProjections(current)
    const after = this.projectionStores.get(current.sessionId)?.values()
    if (after && after !== before) this.pacedValues.add(after)
  }

  private applySummaryProjections({ sessionId, projections, titleSnapshot }: SessionSummary, primary = false): void {
    if (projections !== undefined) this.applyListBlock(sessionId, projections, primary)
    if (titleSnapshot !== undefined) {
      this.applyListBlock(sessionId, {
        kind: 'sequenced', asOfSeq: titleSnapshot.asOfSeq, values: { title: titleSnapshot.title },
      }, primary)
    }
  }

  /**
   * Refresh the title of a known Session without replaying its roster or running state.
   * @param sessionId - identity carried by the owning Host's summary.
   * @param hints - projection block carrying the refreshed title and its original sequence information.
   */
  handleTitleRefresh(sessionId: SessionId, hints: Partial<SessionProjectionHints> | null | undefined): void {
    if (this.catalogBlocked || this.history.awaitingOwner || !this.summaries.some(row => row.sessionId === sessionId)) return
    if (hints?.kind !== 'cached' && hints?.kind !== 'sequenced') return
    const title = hints.values?.title
    if (title !== null && (typeof title !== 'string' || title.length === 0)) return
    if (typeof hints.asOfSeq !== 'number' || !Number.isSafeInteger(hints.asOfSeq) || hints.asOfSeq < -1) return
    this.applyListBlock(sessionId, { kind: hints.kind, asOfSeq: hints.asOfSeq, values: { title } })
  }

  /**
   * Merge one list-surface projection block by the sequence space it declares.
   * A `sequenced` block came from the Host's live registry for an attached
   * Session, so each key lands under higher-seq-wins against that Session's
   * baselines and frames. A `cached` block was viewed from the persisted
   * checkpoint by a header-only listing: its watermark is not comparable with
   * this connection's seqs, so it only fills keys no sequenced row holds.
   */
  private applyListBlock(sessionId: SessionId, block: SessionProjectionHints, primary = false): void {
    if (this.relayWriteBlocked(sessionId)) return
    const store = this.projectionStore(sessionId, primary)
    switch (block.kind) {
      case 'sequenced': {
        const seq = sessionSeqCursor(block.asOfSeq)
        for (const [key, value] of Object.entries(block.values)) store.apply(key, value, seq)
        return
      }
      case 'cached':
        if (primary && Object.entries(block.values).every(([key, value]) => store.seqOf(key) !== undefined
          || sameHistoryValue(store.get(key), value))) return
        store.applyCached(block.values)
        return
      default:
        assertNever(block.kind, 'session list projection block kind')
    }
  }

  /**
   * Apply one Session removal forwarded through `ctx.remote.$on`.
   * @param sessionId - removed Session identity.
   */
  handleSessionRemoved(sessionId: SessionId): void {
    this.agentStates.delete(sessionId)
    this.desktopHistory?.revoke(sessionId)
    const durableSubagent = this.subagentAddress(sessionId) !== undefined
      || this.summaries.some(summary => summary.sessionId === sessionId && summary.origin === 'subagent')
    this.recordMutation(durableSubagent
      ? { kind: 'status', sessionId, running: false, agentAvailable: false }
      : { kind: 'remove', sessionId }, 'paced')
    if (durableSubagent) {
      if (!this.relayRowRevoked(sessionId)) this.observeAgentState(sessionId, { running: false, agentAvailable: false })
      this.history.invalidate(address => historyDependsOn(address, sessionId))
      this.sessions.get(sessionId)?.handleRunning(false)
    } else {
      this.removedSessions.add(sessionId)
      const serverId = relayServer(sessionId)
      if (serverId) this.relayHosts.get(serverId)?.liveStatuses.delete(sessionId)
      this.revokeHistory(address => historyDependsOn(address, sessionId), historyUnavailable(), 'control')
      this.sessions.get(sessionId)?.handleRemoved(true)
    }
    const catalog = this.projectionStores.get(sessionId)?.values().subagentCatalog
    if (!durableSubagent && (catalog === undefined || catalog.length === 0)) {
      this.projectionStores.delete(sessionId)
      this.projectionAddresses.delete(sessionId)
    }
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries))
    this.projectionInflight.get(sessionId)?.controller.abort()
    this.projectionInflight.delete(sessionId)
    this.projectionLoads.delete(sessionId)
  }

  /**
   * Apply one live Agent running-state change.
   * @param sessionId - Session whose Agent state changed.
   * @param running - current Agent running state.
   */
  handleSessionStatus(sessionId: SessionId, running: boolean): void {
    if (this.disposed || this.catalogBlocked || this.relayRowRevoked(sessionId)) return
    if (!this.removedSessions.has(sessionId)) this.observeAgentState(sessionId, { running, agentAvailable: true })
    if (running) this.engagedSessions.add(sessionId)
    this.recordMutation({ kind: 'status', sessionId, running, agentAvailable: true })
    this.sessions.get(sessionId)?.handleRunning(running)
  }

  private observeAgentState(id: SessionId, state: AgentState): void {
    this.agentStates.set(id, state)
    const serverId = relayServer(id)
    if (serverId) this.relayHost(serverId).liveStatuses.add(id)
  }

  /**
   * Advance Session-list activity from the Host's committed activity timestamp.
   * @param sessionId - Session whose activity changed.
   * @param updatedAt - time of the qualifying event.
   */
  handleSessionActivity(sessionId: SessionId, updatedAt: number): void {
    this.recordMutation({ kind: 'activity', sessionId, updatedAt })
  }

  /**
   * Surface one live Agent failure on an already-materialized Session.
   * @param sessionId - Session whose Agent failed.
   * @param message - caller-visible failure description.
   */
  handleSessionError(sessionId: SessionId, message: string): void {
    this.sessions.get(sessionId)?.handleAgentError(message)
  }

  /**
   * Apply the page's estimated-weight limits to the inactive cache.
   * @param budget - per-Session and total limits in MiB.
   * @param revision - accepted Desktop Settings revision.
   */
  setHistoryCacheBudget(budget: SessionHistoryCacheBudget, revision?: number): void {
    this.history.setBudget(budget)
    if (revision !== undefined) this.desktopHistory?.setBudget(budget, revision)
  }

  /**
   * Fence history reads when the Connection changes generations.
   * @param generation - current Connection generation, or undefined on loss.
   * @param eventClientId - stream identifier from ready. Without it the client uses individual relay events.
   */
  connectHistory(generation: number | undefined, eventClientId?: string): void {
    if (this.generation === generation) return
    this.reportHistoryRoute?.({ event: 'connection.history_route', source: 'connect-history',
      ...(generation === undefined ? {} : { generation }) })
    if (this.generation !== undefined) this.recovery.setConnected(false)
    this.relaySubscription?.dispose()
    this.relaySubscription = generation !== undefined && eventClientId
      ? new RelaySubscription(eventClientId, this.remote)
      : undefined
    clearTimeout(this.ownerNoticeTimer)
    this.pendingRelayRoutes.length = 0
    for (const session of this.sessions.values()) session.cancelHistoryFallback()
    if (this.generation !== undefined) this.fenceCatalogReads()
    this.generation = generation
    if (generation !== undefined) {
      this.lastGeneration = generation
      this.catalogBlocked = false
    }
    this.updateHistoryAuthorization(() => { this.history.connect(generation) })
    if (generation !== undefined) this.recovery.setConnected(true)
    if (generation !== undefined && this.history.localPresentation !== undefined && !this.history.hasSuspendedRelay) {
      // An older Host can reconnect without advertising verified history. If a relay is parked,
      // wait for an explicit owner announcement so this fallback cannot discard remote presentation.
      this.ownerNoticeTimer = setTimeout(() => {
        if (this.generation !== generation || this.catalogBlocked) return
        this.pendingRelayRoutes.length = 0
        this.desktopHistory?.clear()
        this.history.forgetPresentation()
        this.clearCatalog()
        for (const session of this.sessions.values()) session.resumeWithoutLocalAuthority()
        this.handleConnected()
      }, OWNER_NOTICE_GRACE_MS)
    }
  }

  /**
   * Accept a browser owner announcement and resume eligible bindings.
   * @param owner - authenticated owner and local capability announcement.
   */
  handleHistoryOwner(owner: SessionHistoryOwner): void {
    clearTimeout(this.ownerNoticeTimer)
    const previous = this.history.localPresentation
    const wasWaiting = this.history.awaitingOwner
    const replaced = (): boolean => previous !== undefined && this.history.localPresentation !== previous
    this.updateHistoryAuthorization(() => {
      this.history.authorize(owner)
      if (!this.history.awaitingOwner && this.history.localPresentation?.ownerEpoch === owner.ownerEpoch) {
        this.desktopHistory?.authorize(owner.ownerEpoch)
      }
      if (replaced()) {
        this.clearCatalog()
        this.revokeHistory(() => true, historyUnavailable(), false)
      }
    })
    const pending = this.pendingRelayRoutes.splice(0)
    if (replaced() || wasWaiting) {
      this.restartControl?.()
      this.handleConnected()
    } else if (!previous && this.relaySubscription?.sync) {
      // Some event transports deliver the remote route before the local owner.
      for (const [serverId, host] of this.relayHosts) {
        if (host.state !== 'applied' && this.history.currentRoute(serverId)?.available) this.requestRelaySync(serverId)
      }
    }
    for (const route of pending) this.handleHistoryRoute(route)
  }

  /**
   * Apply a relay authorization change to caches and current bindings.
   * @param route - verified relay route announcement.
   */
  handleHistoryRoute(route: SessionHistoryRoute): void {
    this.reportHistoryRoute?.({ event: 'connection.history_route', source: 'history-route',
      ...(this.generation === undefined ? {} : { generation: this.generation }),
      serverId: route.serverId, routeEpoch: route.routeEpoch, available: route.available,
      ...(route.suspended === undefined ? {} : { suspended: route.suspended }) })
    if (this.catalogBlocked) return
    if (this.history.awaitingOwner) {
      if (this.generation !== undefined) this.pendingRelayRoutes.push(route)
      return
    }
    this.desktopHistory?.route(route)
    if (route.revokedCacheEpoch !== undefined) {
      if (this.desktopHistory !== undefined) this.revokeDesktopRoute(route.serverId, route.revokedCacheEpoch)
      return
    }
    if (!route.available && route.suspended !== true && this.history.isCurrentRoute(route)) {
      this.revokeRelayRoute(route.serverId)
      return
    }
    const { serverId } = route
    const previous = this.history.currentRoute(serverId)
    if (!previous && !route.available && route.suspended) {
      // A newly attached window can receive a suspension before it has ever held a verified grant.
      this.requireRelayRoute(serverId)
      this.relaySubscription?.cancel(serverId)
      this.notifier.markDirty()
      return
    }
    const known = this.relayHosts.has(serverId)
    this.updateHistoryAuthorization(() => { this.history.updateRoute(route) })
    const current = this.history.currentRoute(serverId)
    if (!current || current === previous) return
    const host = this.relayHost(serverId)
    host.requiresRoute = true
    host.state = 'pending'
    host.liveStatuses.clear()
    this.relaySubscription?.cancel(serverId)
    if (current.available) {
      if (current.routeEpoch !== previous?.routeEpoch) host.withdrawn.clear()
      // This edge must also work after the previous refresh cleared every projection store.
      if (known || previous || this.relaySubscription?.sync) this.requestRelaySync(serverId)
    }
    this.notifier.markDirty()
  }

  /**
   * Revoke the named Session and its dependent child addresses.
   * @param invalidation - revoked Session in the current relay route.
   */
  handleHistoryUnshared(invalidation: SessionHistoryInvalidation): void {
    if (!this.history.isCurrentRoute(invalidation) || relayServer(invalidation.sessionId) !== invalidation.serverId) return
    const host = this.relayHost(invalidation.serverId)
    host.withdrawn.add(invalidation.sessionId)
    this.relaySubscription?.forgetRows(invalidation.serverId)
    host.liveStatuses.delete(invalidation.sessionId)
    this.agentStates.delete(invalidation.sessionId)
    const grant = this.history.authorization({ kind: 'session', sessionId: invalidation.sessionId })
    this.desktopHistory?.revoke(invalidation.sessionId, grant?.route)
    this.recordMutation({ kind: 'remove', sessionId: invalidation.sessionId })
    this.revokeHistory(address => historyServer(address) === invalidation.serverId
      && historyDependsOn(address, invalidation.sessionId), historyUnavailable(), 'control')
  }

  /**
   * Reload history without withdrawing the Session's sharing grant.
   * @param invalidation - rewound Session, relay Host and route epoch. Stale routes are ignored.
   */
  handleHistoryRewound(invalidation: SessionHistoryInvalidation): void {
    if (!this.history.isCurrentRoute(invalidation)) return
    const affected = (address: SessionAddress): boolean => historyServer(address) === invalidation.serverId
      && historyDependsOn(address, invalidation.sessionId)
    this.history.rewind(affected)
    for (const session of this.sessions.values()) {
      if (affected(session.historyAddress())) void session.invalidateRewoundHistory().catch((error: unknown) => {
        console.error('[session-controller] rewind history resync failed:', error)
      })
    }
  }

  /**
   * Invalidate live grants when their event stream ends or HTTP rejects credentials.
   * @param generation - generation of the event stream or rejected HTTP request.
   * @param rejected - whether the carrier definitively rejected credentials.
   */
  endHistoryAuthorization(generation: number | undefined, rejected: boolean): void {
    if (generation !== this.generation && !(rejected && this.generation === undefined && generation === this.lastGeneration)) return
    this.recovery.setConnected(false)
    clearTimeout(this.ownerNoticeTimer)
    this.pendingRelayRoutes.length = 0
    this.relaySubscription?.dispose()
    this.relaySubscription = undefined
    if (rejected) {
      this.desktopHistory?.withdraw()
      this.history.end(generation, true)
      this.catalogBlocked = true
      this.clearCatalog()
      this.revokeHistory(() => true, historyUnavailable(), false)
    } else {
      for (const session of this.sessions.values()) session.cancelHistoryFallback()
      this.fenceCatalogReads()
      this.updateHistoryAuthorization(() => { this.history.end(generation, false) }, false)
    }
  }

  private fenceCatalogReads(): void {
    this.retiredCatalogEpoch++
    this.listMutations = null
    this.listInflight = null
    for (const { controller } of this.projectionInflight.values()) controller.abort()
    this.projectionInflight.clear()
  }

  private clearCatalog(): void {
    this.fenceCatalogReads()
    for (const serverId of this.relayHosts.keys()) this.relaySubscription?.cancel(serverId)
    this.relayHosts.clear()
    this.agentStates.clear()
    this.removedSessions.clear()
    this.summaries = []
    this.restoreRevision++
    this.engagedSessions.clear()
    this.projectionLoads.clear()
    this.restartControl?.()
    for (const store of this.projectionStores.values()) store.clear()
    this.notifier.markDirty()
  }

  private updateHistoryAuthorization(update: () => void, connected = this.generation !== undefined): void {
    const previousScopes = new Map([...this.projectionStores.keys()].map(id => [id, this.historyProof({ kind: 'session', sessionId: id })]))
    const prior = [...this.sessions.values()].map(session => ({ session, ...this.historyProof(session.historyAddress()) }))
    update()
    let refresh = false
    for (const [id, previous] of previousScopes) {
      const address = { kind: 'session', sessionId: id } as const
      const next = this.historyProof(address)
      const serverId = historyServer(address)
      if (next.live === previous.live && next.display === previous.display && (connected || !serverId)) continue
      if (previous.display !== undefined && next.display === previous.display) {
        this.projectionStores.get(id)?.resetForReconnect()
      } else if (serverId) this.projectionStores.get(id)?.clear()
      if (serverId) {
        this.projectionInflight.get(id)?.controller.abort()
        this.projectionInflight.delete(id)
        this.projectionLoads.delete(id)
        const host = this.relayHost(serverId)
        if (host.state !== 'revoked') host.state = 'pending'
        this.relaySubscription?.cancel(serverId)
        refresh = true
      }
    }
    if (refresh) {
      if (connected) {
        this.restartControl?.()
        // Older relays can still include remote rows in the baseline itself.
        if (!this.relaySubscription?.sync && !this.history.awaitingOwner) {
          this.fenceCatalogReads()
          void this.refreshList()
        }
      }
      this.notifier.markDirty()
    }
    for (const { session, live, display } of prior) {
      const next = this.historyProof(session.historyAddress())
      if (next.live !== live || next.display !== display) session.historyAuthorizationChanged(live ?? display, connected)
    }
  }

  private historyProof(address: SessionAddress): { live: HistoryAuthorization | undefined; display: HistoryAuthorization | undefined } {
    return { live: this.history.authorization(address), display: this.history.presentation(address) }
  }

  private relayWriteBlocked(id: SessionId): boolean {
    const serverId = relayServer(id)
    if (!serverId) return false
    const route = this.history.currentRoute(serverId)
    const host = this.relayHosts.get(serverId)
    if (route?.suspended || this.history.awaitingOwner || this.relayRowRevoked(id)) return true
    if (this.generation === undefined && this.lastGeneration !== undefined) return true
    // Compatibility additions can race the first list. They cannot establish a verified route.
    if (this.relaySubscription?.opening) return !route?.available || !this.history.localPresentation
    return !!host?.requiresRoute && (!route?.available || (!!this.relaySubscription?.sync && !this.history.localPresentation))
  }

  /**
   * Check revocation before exposing an unlisted child through its catalog or retained address.
   * @param id - Session identity to check.
   * @returns whether the current authorization excludes the Session or its retained address.
   */
  relayRowRevoked(id: SessionId): boolean {
    if (this.catalogBlocked) return true
    const serverId = relayServer(id)
    const host = serverId && this.relayHosts.get(serverId)
    if (!host) return false
    const parent = this.addresses.get(id)?.parentSessionId
    return host.state === 'revoked' || host.withdrawn.has(id) || host.withdrawnParents.has(id)
      || (parent !== undefined && (host.withdrawn.has(parent) || host.withdrawnParents.has(parent)))
  }

  private revokeRelayRoute(serverId: string): void {
    this.relaySubscription?.cancel(serverId)
    const host = this.relayHost(serverId)
    host.state = 'revoked'
    host.liveStatuses.clear()
    for (const id of this.agentStates.keys()) if (relayServer(id) === serverId) this.agentStates.delete(id)
    this.history.endRoute(serverId)
    const removed = new Set(this.summaries.filter(row => relayServer(row.sessionId) === serverId).map(row => row.sessionId))
    this.recordMutation({ kind: 'relay', rows: new Map(), removed })
    this.revokeHistory(address => historyServer(address) === serverId, historyUnavailable(), 'control')
    for (const id of removed) this.engagedSessions.delete(id)
  }

  private handleHistoryFailure(address: SessionAddress, grant: HistoryAuthorization | undefined, error: RemoteFailure): void {
    const code: string = error.code
    const current = this.history.authorization(address)
    if (grant !== current) return
    const route = grant?.route
    if (route !== undefined && this.history.isCurrentRoute(route)) {
      if (code === 'revoked' || code === 'unpaired') {
        this.revokeRelayRoute(route.serverId)
        return
      }
      if (code === 'history-route-changed' || code === 'offline' || code === 'server-restart') {
        if (this.history.presentation(address)?.route?.continuityEpoch) {
          this.updateHistoryAuthorization(() => { this.history.suspendRoute(route.serverId) })
        } else if (code === 'history-route-changed') this.updateHistoryAuthorization(() => { this.history.endRoute(route.serverId) })
        return
      }
    }
    if (!['remote-access/denied', 'session/not-found', 'subagent/not-found', 'subagent/unauthorized',
      'unshared', 'not-shared'].includes(code)) return
    const id = address.kind === 'session' ? address.sessionId : address.childSessionId
    this.desktopHistory?.revoke(id, route)
    this.revokeHistory(candidate => historyDependsOn(candidate, id), error)
  }

  private revokeDesktopRoute(serverId: string, epoch: string): void {
    const route = this.history.currentRoute(serverId)
    if (route?.cacheEpoch === epoch) this.revokeRelayRoute(serverId)
  }

  private handleDesktopHistoryNotice(notice: Exclude<DesktopHistoryNotice, { type: 'usage' }>): void {
    if (notice.type === 'trim-renderer') {
      this.history.clearRendererAllocation()
      return
    }
    if (notice.type === 'reset') {
      // Hold every existing opening until the replacement carrier announces its owner and routes.
      // The normal authorization updates resume the same referenced Sessions.
      this.updateHistoryAuthorization(() => { this.history.forgetPresentation() }, false)
      this.clearCatalog()
      this.reconnectHistory?.()
      return
    }
    if (notice.type === 'retire-document' || notice.type === 'version-invalidated') {
      const address = this.addressFor(notice.sessionId)
      const scope = desktopHistoryScope(this.history.presentation(address)?.route)
      if (scope?.serverId !== notice.scope?.serverId || scope?.cacheEpoch !== notice.scope?.cacheEpoch
        || scope?.cacheRevision !== notice.scope?.cacheRevision) return
      this.history.invalidate(candidate => historyDependsOn(candidate, notice.sessionId))
      const session = this.sessions.get(notice.sessionId)
      if (notice.type === 'retire-document') session?.retireDesktopHistory(notice.revision, notice.acknowledge)
      else session?.invalidateDesktopHistoryVersion()
      return
    }
    if (notice.sessionId === undefined && notice.scope !== undefined) {
      this.revokeDesktopRoute(notice.scope.serverId, notice.scope.cacheEpoch)
      return
    }
    this.revokeHistory((address) => {
      if (notice.sessionId !== undefined && !historyDependsOn(address, notice.sessionId)) return false
      const server = historyServer(address)
      if (server === undefined) return notice.scope === undefined
      const scope = desktopHistoryScope(this.history.presentation(address)?.route)
      return scope !== undefined && scope.serverId === notice.scope?.serverId && scope.cacheEpoch === notice.scope.cacheEpoch
    }, historyUnavailable(), false)
  }

  private addressFor(id: SessionId): SessionAddress {
    const child = this.subagentAddress(id)
    return child === undefined ? { kind: 'session', sessionId: id } : { kind: 'subagent', ...child }
  }

  private revokeHistory(matches: (address: SessionAddress) => boolean, error: RemoteFailure, restart: boolean | 'control' = true): void {
    this.history.invalidate(matches)
    const affected = new Set<SessionId>()
    for (const [id, session] of this.sessions) {
      if (!matches(session.historyAddress())) continue
      affected.add(id)
      if (this.relayRowRevoked(id)) session.handleRunning(false)
      session.revokeHistory(error)
    }
    // Resolve all child identities once. Per-row subagentAddress lookups would scan the full catalog each time.
    const children = new Map(this.addresses)
    for (const [parentSessionId, store] of this.projectionStores) {
      for (const entry of store.values().subagentCatalog ?? []) {
        if (entry.mode !== 'external' && !children.has(entry.id)) {
          children.set(entry.id, { parentSessionId, childSessionId: entry.id, mode: entry.mode })
        }
      }
    }
    for (const { sessionId, parentSessionId, origin } of this.summaries) {
      if (origin === 'subagent' && parentSessionId !== undefined && !children.has(sessionId)) {
        children.set(sessionId, { parentSessionId, childSessionId: sessionId, mode: 'unknown' })
      }
    }
    for (const [id, address] of children) {
      const serverId = relayServer(id)
      const host = serverId && this.relayHosts.get(serverId)
      if (!host || !host.withdrawn.has(address.parentSessionId) || host.withdrawnParents.has(id)) continue
      host.withdrawnParents.set(id, address.parentSessionId)
      host.liveStatuses.delete(id)
      this.agentStates.delete(id)
      this.sessions.get(id)?.handleRunning(false)
    }
    for (const id of this.projectionStores.keys()) {
      const child = children.get(id)
      if (matches(child ? { kind: 'subagent', ...child } : { kind: 'session', sessionId: id })) affected.add(id)
    }
    if (affected.size === 0) return
    if (restart === true) this.resetProjectionEpoch(id => affected.has(id), false)
    else {
      // A removal already entered the active list's mutation log. Preserve that read and replay it.
      if (restart === 'control') this.restartControl?.()
      for (const id of affected) {
        this.projectionInflight.get(id)?.controller.abort()
        this.projectionInflight.delete(id)
        this.projectionLoads.delete(id)
        this.projectionStores.get(id)?.clear()
      }
      // A control restart follows a recorded removal. Preserve its publication priority.
      if (restart !== 'control') this.notifier.markDirty()
    }
  }

  private resetProjectionEpoch(matches: (id: SessionId) => boolean, refresh = true): void {
    this.restartControl?.()
    const remote = new Set<string>()
    let local = false
    for (const [id, store] of this.projectionStores) {
      if (!matches(id)) continue
      const serverId = relayServer(id)
      if (serverId) remote.add(serverId)
      else local = true
      this.projectionInflight.get(id)?.controller.abort()
      this.projectionInflight.delete(id)
      this.projectionLoads.delete(id)
      store.clear()
    }
    if (refresh && !local && remote.size && this.relaySubscription?.sync) {
      for (const serverId of remote) this.requestRelaySync(serverId)
    } else {
      this.listMutations = null
      this.listInflight = null
      if (refresh) void this.refreshList()
    }
    this.notifier.markDirty()
  }

  /**
   * Repair one re-established Host-event generation with queryable baselines.
   * Discard old projection cuts before new queries, including cold Sessions
   * absent from the process-local control baseline.
   * Opened Session follow streams resume independently through API Gateway.
   */
  handleConnected(): void {
    if (this.catalogBlocked || this.history.awaitingOwner) return
    this.agentStates.clear()
    for (const host of this.relayHosts.values()) host.liveStatuses.clear()
    this.removedSessions.clear()
    this.restoreRevision++
    for (const row of this.summaries) {
      const serverId = relayServer(row.sessionId)
      if (serverId && !this.relayRowRevoked(row.sessionId)) this.relayHost(serverId).state = 'pending'
    }
    for (const [id, store] of this.projectionStores) {
      if (this.history.presentation({ kind: 'session', sessionId: id }) !== undefined) store.resetForReconnect()
      else store.clear()
    }
    this.listMutations = null
    this.listInflight = null
    void this.refreshList()
    const parents = new Set(this.projectionLoads.keys())
    for (const id of this.sessions.keys()) {
      const address = this.addresses.get(id)
      if (address !== undefined) parents.add(address.parentSessionId)
    }
    for (const { controller } of this.projectionInflight.values()) controller.abort()
    this.projectionInflight.clear()
    this.projectionLoads.clear()
    for (const parentSessionId of parents) void this.refreshProjections(parentSessionId)
    for (const session of this.sessions.values()) session.resumeHistoryFollow()
  }

  private titleState(id: SessionId, title: unknown): TitleState | undefined {
    const serverId = relayServer(id)
    if (!serverId) return
    if (this.history.isRelaySuspended(serverId)) return 'offline'
    if (!this.relayWriteBlocked(id) && (typeof title === 'string' || title === null)) return 'ready'
    const host = this.relayHosts.get(serverId)
    return host?.state === 'failed' ? 'failed' : 'syncing'
  }

  private buildListSnapshot(): SessionListSnapshot {
    const merged: TitledSessionSummary[] = this.summaries.map((summary) => {
      // List rows read the generic 'title' projection key (host-computed unit
      // value; there is no dedicated title frame).
      const projectionStore = this.projectionStores.get(summary.sessionId)
      const title = projectionStore?.get('title')
      const titleState = this.titleState(summary.sessionId, title)
      const projectionValues = projectionStore?.values()
      const metadata = projectionValues?.sessionListMetadata
      return {
        ...summary,
        // Cached list hints can precede a history opening or control update.
        blank: this.effectiveBlank(summary) && metadata?.blank !== false,
        updatedAt: Math.max(summary.updatedAt, metadata?.lastPromptAt ?? 0, projectionValues?.sessionLastTurnAt ?? 0),
        ...(titleState === undefined ? {} : { titleState }),
        ...(typeof title === 'string' && title !== '' && titleState !== 'syncing' && titleState !== 'failed' ? { title } : {}),
        ...(projectionValues === undefined ? {} : { projectionValues }),
      }
    })
    const fresh = flattenLineage(merged.filter(row => row.origin !== 'subagent' || !this.relayRowRevoked(row.sessionId)))
    const items = fresh.map((entry) => {
      const prev = this.entryCache.get(entry.sessionId)
      if (
        prev !== undefined && prev.updatedAt === entry.updatedAt && prev.running === entry.running
        && prev.agentAvailable === entry.agentAvailable
        && prev.blank === entry.blank
        && prev.parentSessionId === entry.parentSessionId && prev.cwd === entry.cwd
        && prev.origin === entry.origin && prev.title === entry.title && prev.titleState === entry.titleState && prev.depth === entry.depth
        && prev.formatStatus === entry.formatStatus
        && prev.projectionValues === entry.projectionValues
      ) return prev
      this.entryCache.set(entry.sessionId, entry)
      return entry
    })
    const itemIds = new Set(items.map(entry => entry.sessionId))
    for (const id of this.entryCache.keys()) {
      if (!itemIds.has(id)) this.entryCache.delete(id)
    }
    const sameOrder = items.length === this.itemsCache.length && items.every((e, i) => e === this.itemsCache[i])
    if (!sameOrder) this.itemsCache = items
    return {
      items: this.itemsCache,
      restoreRevision: this.restoreRevision,
      state: this.listState,
      phase: this.listPhase,
      error: this.listError,
      projectionsBySession: Object.fromEntries([...this.projectionStores].map(([sessionId, store]) => [
        sessionId,
        { values: store.values(), state: 'idle', error: null, ...this.projectionLoads.get(sessionId) },
      ])),
    }
  }
}

function relayServer(sessionId: SessionId): string | undefined {
  return historyServer({ kind: 'session', sessionId })
}

/** The projection store owns all relay title data, including the authority to erase it. */
function catalogRow(row: SessionSummary): SessionSummary {
  if (!relayServer(row.sessionId)) return row
  const { titleSnapshot: _titleSnapshot, projections: _projections, ...summary } = row
  return summary
}

/** The event carrier validates JSON. Check the complete relay batch before any omission can remove a row. */
function indexRelaySnapshot(snapshot: RelaySessionSnapshot) {
  if (!relayRecord(snapshot) || typeof snapshot.serverId !== 'string' || !/^[0-9a-f]{8}$/u.test(snapshot.serverId)
    || (snapshot.routeEpoch !== undefined && (typeof snapshot.routeEpoch !== 'string' || snapshot.routeEpoch.length === 0))
    || !Number.isSafeInteger(snapshot.revision) || snapshot.revision <= 0 || typeof snapshot.complete !== 'boolean'
    || !Array.isArray(snapshot.items) || !Array.isArray(snapshot.changedSessionIds)) return
  const prefix = `zr~${snapshot.serverId}~`
  const belongs = (id: SessionId) => typeof id === 'string' && id.startsWith(prefix) && id.length > prefix.length
  const changed: readonly SessionId[] = snapshot.changedSessionIds
  const changedIds = new Set(changed)
  if (changedIds.size !== changed.length || !changed.every(belongs)) return
  const incoming = new Map<SessionId, SessionSummary>()
  const items: readonly SessionSummary[] = snapshot.items
  for (const row of items) {
    if (!validRelayRow(row) || !belongs(row.sessionId) || incoming.has(row.sessionId)
      || (row.parentSessionId !== undefined && !belongs(row.parentSessionId))) return
    incoming.set(row.sessionId, row)
  }
  return { belongs, changedIds, incoming }
}

function relayRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validRelayRow(row: unknown): boolean {
  if (!relayRecord(row) || !Number.isFinite(row.updatedAt) || typeof row.blank !== 'boolean' || typeof row.running !== 'boolean'
    || typeof row.agentAvailable !== 'boolean'
    || (row.origin !== undefined && row.origin !== 'subagent' && row.origin !== 'side' && row.origin !== 'rewind')
    || (row.cwd !== undefined && typeof row.cwd !== 'string')
    || (row.formatStatus !== undefined && row.formatStatus !== 'current' && row.formatStatus !== 'migration-required')) return false
  const validCursor = (seq: unknown) => typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= -1 && !Object.is(seq, -0)
  const { projections, titleSnapshot } = row
  return (projections === undefined || (relayRecord(projections) && validCursor(projections.asOfSeq)
      && (projections.kind === 'cached' || projections.kind === 'sequenced') && relayRecord(projections.values)
      && (projections.values.title === undefined || projections.values.title === null || typeof projections.values.title === 'string')))
    && (titleSnapshot === undefined || (relayRecord(titleSnapshot) && validCursor(titleSnapshot.asOfSeq)
      && (titleSnapshot.title === null || typeof titleSnapshot.title === 'string')))
}

/** A stale blank flag cannot hide an engaged Session. Placeholders only fill missing metadata. */
function mergeListedSummary(existing: SessionSummary, row: SessionSummary, live: boolean): SessionSummary {
  const filled: SessionSummary = {
    ...existing,
    blank: existing.blank && row.blank,
    ...(live ? {
      agentAvailable: row.agentAvailable,
      running: row.running,
      updatedAt: Math.max(existing.updatedAt, row.updatedAt),
    } : {}),
    ...(live && row.formatStatus !== undefined ? { formatStatus: row.formatStatus } : {}),
    ...(existing.cwd === undefined && row.cwd !== undefined ? { cwd: row.cwd } : {}),
    ...(existing.parentSessionId === undefined && row.parentSessionId !== undefined ? { parentSessionId: row.parentSessionId } : {}),
    ...(existing.origin === undefined && row.origin !== undefined ? { origin: row.origin } : {}),
  }
  return filled.cwd === existing.cwd && filled.parentSessionId === existing.parentSessionId
    && filled.origin === existing.origin && filled.blank === existing.blank
    && filled.agentAvailable === existing.agentAvailable && filled.running === existing.running
    && filled.updatedAt === existing.updatedAt && filled.formatStatus === existing.formatStatus ? existing : filled
}

function withAgentState(row: SessionSummary, state: AgentState | undefined): SessionSummary {
  if (!state || (row.running === state.running && row.agentAvailable === state.agentAvailable && !(state.running && row.blank))) return row
  return { ...row, running: state.running, agentAvailable: state.agentAvailable, blank: row.blank && !state.running }
}

/** Apply one list mutation without deriving display order. */
function applyMutation(summaries: readonly SessionSummary[], mutation: SessionListMutation): SessionSummary[] {
  switch (mutation.kind) {
    case 'relay': {
      const additions = new Map(mutation.rows)
      const retained: SessionSummary[] = []
      for (const row of summaries) {
        if (mutation.removed.has(row.sessionId)) continue
        if (row.origin === 'subagent') retained.push(withAgentState(row, mutation.children?.get(row.sessionId)))
        else retained.push(additions.get(row.sessionId) ?? row)
        additions.delete(row.sessionId)
      }
      return [...additions.values(), ...retained]
    }
    case 'upsert':
    case 'placeholder': {
      const existing = summaries.find(summary => summary.sessionId === mutation.summary.sessionId)
      if (existing === undefined) return [mutation.summary, ...summaries]
      const filled = mergeListedSummary(existing, mutation.summary, mutation.kind === 'upsert')
      return summaries.map(summary => summary.sessionId === mutation.summary.sessionId ? filled : summary)
    }
    case 'remove':
      return summaries.filter(summary => summary.sessionId !== mutation.sessionId)
    case 'status':
      // Running converts display state; it does not establish durable history.
      return summaries.map(summary => summary.sessionId === mutation.sessionId ? withAgentState(summary, mutation) : summary)
    case 'activity':
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        && mutation.updatedAt > summary.updatedAt
        ? { ...summary, updatedAt: mutation.updatedAt }
        : summary)
    case 'engaged':
      return summaries.map(summary => summary.sessionId === mutation.sessionId && summary.blank
        ? { ...summary, blank: false }
        : summary)
  }
}

/** Temporary source-plane bridge while the Host contract and client project build independently. */
function workspaceAttachSessionId(error: RemoteFailure): SessionId | undefined {
  return error.code === 'session/workspace-attach-failed' ? error.details.sessionId : undefined
}

function historyUnavailable(): RemoteError<'gateway/cancelled'> {
  return new RemoteError('gateway/cancelled', 'session history authorization ended', {})
}

function sameSubagentAddress(left: SubagentAddress | undefined, right: SubagentAddress | undefined): boolean {
  return left?.childSessionId === right?.childSessionId && left?.parentSessionId === right?.parentSessionId && left?.mode === right?.mode
}
