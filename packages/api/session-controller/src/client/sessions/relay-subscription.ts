/** One window's negotiated relay event stream. Requests never migrate to its successor. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { isRemoteFailure } from '@deepseek-ai/dsh-api-gateway/client'
import type { RelaySessionSnapshot, RelaySyncAck, SessionListRequest, SessionListValue } from '../../types.ts'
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

export class RelaySubscription {
  readonly revisions = new Map<string, number>()
  private readonly lifetime = new AbortController()
  private readonly refreshes = new Map<string, AbortController>()
  private confirmation?: AbortController
  private mode: 'opening' | 'events' | 'snapshots' | 'receipts' = 'opening'

  constructor(readonly clientId: string, private readonly remote: SessionRemotes) {}

  get opening(): boolean { return this.mode === 'opening' }
  get enabled(): boolean { return this.mode === 'snapshots' || this.mode === 'receipts' }
  get sync(): boolean { return this.mode === 'receipts' }

  get headers(): SessionListRequest {
    return {
      incrementalRelay: true, relaySnapshotVersion: 1, relayEventClientId: this.clientId,
      ...(this.sync ? { relaySyncVersion: 1 } : {}),
    }
  }

  dispose(): void {
    this.lifetime.abort()
    this.renegotiate()
  }

  renegotiate(): void {
    this.confirmed()
    this.mode = 'opening'
    for (const request of this.refreshes.values()) request.abort()
    this.refreshes.clear()
  }

  /** A successful list confirms the event binding only. Each Host still needs its own snapshot. */
  offered(value: SessionListValue): void {
    this.confirmed()
    if (value.relaySnapshotVersion !== 1) this.mode = 'events'
    else this.mode = value.relaySyncVersion === 1 ? 'receipts' : 'snapshots'
  }

  confirmed(): void {
    this.confirmation?.abort()
    delete this.confirmation
  }

  /** Keep accepting snapshots while retrying a binding whose reply may have been lost. */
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

  cancel(serverId: string): void {
    this.refreshes.get(serverId)?.abort()
    this.refreshes.delete(serverId)
  }

  /** Coalesce requests for this Host. An RPC result cannot confirm application of its event. */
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

  /** Never echo a malformed receipt identity or a different window's delivery. */
  async acknowledge(snapshot: RelaySessionSnapshot, result: RelaySyncAck['result']): Promise<void> {
    const { serverId, revision, routeEpoch } = snapshot
    if (!this.sync || snapshot.relaySyncVersion !== 1 || snapshot.relayEventClientId !== this.clientId
      || typeof serverId !== 'string' || !/^[0-9a-f]{8}$/u.test(serverId) || !Number.isSafeInteger(revision) || revision <= 0) return
    try {
      await this.remote.session.list({
        ...this.headers, relaySyncAck: { serverId, revision, result, ...(typeof routeEpoch === 'string' ? { routeEpoch } : {}) },
      }, this.lifetime.signal)
    } catch {
      // The relay can redeliver on a lost receipt. Never undo an applied snapshot on transport failure.
      if (!this.lifetime.signal.aborted) console.warn('[session-controller] relay snapshot receipt failed', { serverId, revision })
    }
  }
}
