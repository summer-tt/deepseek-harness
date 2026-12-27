/** One window's negotiated relay event stream. Requests never migrate to its successor. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { isRemoteFailure } from '@deepseek-ai/dsh-api-gateway/client'
import type { RelaySessionSnapshot, RelaySnapshotFrame, RelaySyncAck, SessionListRequest, SessionListValue, SessionSummary } from '../../types.ts'
import type { SessionRemotes } from './remotes.ts'

/** Retained across transport changes until the owner changes or this Host's list is rebuilt. */
export interface RelayHostSync {
  requiresRoute: boolean
  state: 'pending' | 'failed' | 'revoked' | 'applied'
  /** Direct withdrawals block the Session on the current route. */
  readonly withdrawn: Set<SessionId>
  /** A child address stays blocked across routes until a summary confirms its parent is visible. */
  readonly withdrawnParents: Map<SessionId, SessionId>
  /** Live Agent events received since this Host started recovering its roster. */
  readonly liveStatuses: Set<SessionId>
}

/** Negotiate snapshot delivery and manage refreshes and receipts for one window's event stream. */
export class RelaySubscription {
  /** Highest valid revision seen per Host, including snapshots denied by the current route. */
  readonly revisions = new Map<string, number>()
  private readonly bases = new Map<string, RelaySessionSnapshot>()
  private readonly lifetime = new AbortController()
  private readonly refreshes = new Map<string, AbortController>()
  private confirmation?: AbortController
  private mode: 'opening' | 'events' | 'snapshots' | 'receipts' = 'opening'

  constructor(readonly clientId: string, private readonly remote: SessionRemotes) {}

  /** Whether the relay has yet to advertise its delivery mode for this negotiation. */
  get opening(): boolean { return this.mode === 'opening' }
  /** Whether this window accepts relay snapshots. */
  get enabled(): boolean { return this.mode === 'snapshots' || this.mode === 'receipts' }
  /** Whether this window and the relay agreed to snapshot receipts. */
  get sync(): boolean { return this.mode === 'receipts' }

  /** List request fields binding snapshot delivery to this window and requesting receipts when negotiated. */
  get headers(): SessionListRequest {
    return {
      incrementalRelay: true, relaySnapshotVersion: 1, relayEventClientId: this.clientId,
      ...(this.sync ? { relaySyncVersion: 1 } : {}),
    }
  }

  /** Abort outstanding receipts, binding confirmation and Host refreshes when this stream closes. */
  dispose(): void {
    this.lifetime.abort()
    this.renegotiate()
  }

  /** Cancel confirmation and refreshes while preserving each Host's revision across negotiations. */
  renegotiate(): void {
    this.bases.clear()
    this.confirmed()
    this.mode = 'opening'
    for (const request of this.refreshes.values()) request.abort()
    this.refreshes.clear()
  }

  /**
   * A successful list confirms the event binding only. Each Host still needs its own snapshot.
   * @param value - list response advertising the relay's snapshot and receipt versions.
   */
  offered(value: SessionListValue): void {
    this.confirmed()
    if (value.relaySnapshotVersion !== 1) this.mode = 'events'
    else this.mode = value.relaySyncVersion === 1 ? 'receipts' : 'snapshots'
  }

  /** Stop the pending binding check or its scheduled retry. */
  confirmed(): void {
    this.confirmation?.abort()
    delete this.confirmation
  }

  /**
   * Keep accepting snapshots while retrying a binding whose reply may have been lost.
   * @param retryMs - delay in milliseconds before the next attempt. Subsequent delays double up to one minute.
   */
  async confirm(retryMs = 1_000): Promise<void> {
    const controller = new AbortController()
    this.confirmation = controller
    try {
      const result = await this.remote.session.list(this.headers, controller.signal)
      if (!controller.signal.aborted && result.ok) {
        this.offered(result.value)
        return
      }
    } catch (error) {
      if (!controller.signal.aborted && !isRemoteFailure(error)) console.error('[session-controller] relay snapshot confirmation failed')
    }
    if (controller.signal.aborted) return
    const timer = setTimeout(() => {
      void this.confirm(Math.min(retryMs * 2, 60_000))
    }, retryMs)
    controller.signal.addEventListener('abort', () => { clearTimeout(timer) }, { once: true })
  }

  /**
   * Abort a pending refresh and its retries without affecting other Hosts.
   * @param serverId - relay Host whose refresh is no longer needed.
   */
  cancel(serverId: string): void {
    this.bases.delete(serverId)
    this.refreshes.get(serverId)?.abort()
    this.refreshes.delete(serverId)
  }

  /**
   * Coalesce requests for this Host. An RPC result cannot confirm application of its event.
   * @param serverId - relay Host whose Session list needs a new snapshot.
   * @returns `failed` on rejection or exhausted retries, otherwise `undefined` for an accepted,
   * coalesced or cancelled request.
   */
  async refresh(serverId: string): Promise<'failed' | undefined> {
    if (this.refreshes.has(serverId)) return
    const controller = new AbortController()
    this.refreshes.set(serverId, controller)
    const { signal } = controller
    const current = () => this.refreshes.get(serverId) === controller
    try {
      // Retry a lost transport or an unbound window. Once accepted, the relay owns delivery retries.
      for (const delay of [0, 1_000, 2_000, 4_000]) {
        if (delay) await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', finish)
            resolve()
          }
          const timer = setTimeout(finish, delay)
          signal.addEventListener('abort', finish)
        })
        if (!current()) return
        try {
          const result = await this.remote.session.list({ ...this.headers, relaySyncServerId: serverId }, signal)
          if (!current() || (result.ok && result.value.relaySyncVersion === 1)) return
          if (!result.ok && result.error.code === 'gateway/service-unavailable') continue
          return 'failed'
        } catch {
          if (!current()) return
        }
      }
      return 'failed'
    } finally {
      if (current()) this.refreshes.delete(serverId)
    }
  }

  /** Forget transport references immediately on withdrawal, without cancelling an outstanding refresh. */
  forgetRows(serverId: string): void { this.bases.delete(serverId) }

  /** Resolve wire references before the normal whole-list validation, authorization and reconciliation. */
  expand(frame: RelaySnapshotFrame): RelaySessionSnapshot | undefined {
    if (!('reuseRevision' in frame)) return frame
    const base = this.bases.get(frame.serverId)
    if (!this.sync || frame.relayReuseVersion !== 1 || !base || !frame.complete || !Array.isArray(frame.items)
      || frame.reuseRevision !== base.revision || frame.routeEpoch !== base.routeEpoch
      || frame.reuseRevision !== this.revisions.get(frame.serverId)) return
    const items: SessionSummary[] = []
    const encoded: readonly (SessionSummary | number)[] = frame.items
    for (const item of encoded) {
      if (typeof item === 'number' && (!Number.isSafeInteger(item) || item < 0)) return
      const row = typeof item === 'number' ? base.items[item] : item
      if (!row) return
      items.push(row)
    }
    return { ...frame, items }
  }

  /** Retain only the most recent ordered wire rows, independent of subsequent local catalog mutations. */
  rememberRows(snapshot: RelaySessionSnapshot): void {
    if (this.sync && snapshot.relayReuseVersion === 1 && snapshot.items.length <= 8192) this.bases.set(snapshot.serverId, snapshot)
  }

  /**
   * Send a best-effort receipt. Never echo a malformed receipt identity or a different window's delivery.
   * @param snapshot - delivery identifying the Host, revision and optional route epoch.
   * @param result - this window's outcome for the snapshot.
   */
  async acknowledge(snapshot: RelaySnapshotFrame, result: RelaySyncAck['result']): Promise<void> {
    const { serverId, revision, routeEpoch } = snapshot
    if (!this.sync || snapshot.relaySyncVersion !== 1 || snapshot.relayEventClientId !== this.clientId
      || typeof serverId !== 'string' || !/^[0-9a-f]{8}$/u.test(serverId) || !Number.isSafeInteger(revision) || revision <= 0) return
    try {
      await this.remote.session.list({
        ...this.headers, relaySyncAck: { serverId, revision, result, ...(typeof routeEpoch === 'string' ? { routeEpoch } : {}),
          ...(result === 'applied' && this.bases.get(serverId) === snapshot ? { relayReuseVersion: 1 } : {}) },
      }, this.lifetime.signal)
    } catch {
      // The relay can redeliver on a lost receipt. Never undo an applied snapshot on transport failure.
      if (!this.lifetime.signal.aborted) console.warn('[session-controller] relay snapshot receipt failed', { serverId, revision })
    }
  }
}
