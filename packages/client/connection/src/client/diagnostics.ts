/** Renderer-only connection telemetry. Never forward server text, URLs or error objects. */
import { randomUuid } from './random-uuid.ts'
import type { ConnectionWebSocket } from './socket.ts'

/** Only aggregate recovery counts and fixed outcomes may cross the diagnostic bridge. */
export type RecoveryReport =
  | { readonly event: 'connection.events_ended'; readonly outcome: 'ended' | 'error' | 'delivery-failed' | 'cancelled' }
  | {
    readonly event: 'connection.history_route'
    readonly serverId?: string
    readonly routeEpoch?: string
    readonly available?: boolean
    readonly suspended?: boolean
    readonly source: 'history-route' | 'connect-history'
    readonly generation?: number
  }
  | {
    readonly event: 'connection.history_recovery'
    readonly active: number
    readonly queued: number
    readonly mainView: number
    readonly sidechat: number
    readonly recentViews: number
    readonly other: number
    readonly batch?: number
    readonly sessions?: number
  }

type EventName = 'network.online' | 'network.offline' | 'ws.closed' | 'ws.error'
  | 'connection.ready' | 'connection.recovered' | 'connection.lost' | 'connection.retry'
  | 'connection.retry_failed' | 'connection.ready_timeout' | 'connection.disposed' | 'connection.reconnect_requested'

interface Fields {
  readonly connectionId?: string
  readonly previousConnectionId?: string
  readonly code?: number
  readonly wasClean?: boolean
  readonly durationMs?: number
  readonly attempt?: number
  readonly attempts?: number
  readonly delayMs?: number
  readonly timeoutMs?: number
}

type Diagnostic = Fields & ({ readonly event: EventName } | RecoveryReport) & {
  readonly component: 'renderer'
  readonly level: 'info' | 'warn'
  readonly ts: number
  readonly generation?: number
}

interface DesktopBridge { report(record: Diagnostic): void }

/** Keep at most 200 events in page memory, including the current upload. */
function webReporter(): (record: Diagnostic) => void {
  let pending: Diagnostic[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let sending = false
  let failures = 0
  const schedule = (): void => {
    if (sending || timer !== undefined || pending.length === 0 || failures > 3) return
    timer = setTimeout(() => { void flush() }, failures === 0 ? 100 : 1000 * 2 ** (failures - 1))
  }
  const flush = async (): Promise<void> => {
    timer = undefined
    sending = true
    const records = pending.slice(0, 10)
    try {
      const response = await fetch('api/connection/diagnostics', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ records }),
        mode: 'same-origin', credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(5000), keepalive: true,
      })
      if (response.status === 401 || response.status === 403) pending = []
      else if (response.status === 429 || response.status >= 500) {
        failures++
        return
      } else {
        // New records may have evicted some of the batch during a slow upload.
        pending = pending.filter(record => !records.includes(record))
      }
      failures = 0
    } catch {
      failures++
    } finally {
      sending = false
      schedule()
    }
  }
  return (record) => {
    if (pending.length === 200) pending.shift()
    pending.push(record)
    if (record.event === 'network.online' || record.event === 'connection.recovered' || record.event === 'connection.ready') {
      failures = 0
      clearTimeout(timer)
      timer = undefined
    }
    schedule()
  }
}

/** Select the independent Desktop IPC or served page transport.
 * @param generation - Reads the published connection generation.
 * @param web - Whether the page can use the same-origin reporting route.
 * @returns A single reporter when an appropriate transport exists.
 */
export function rendererDiagnostics(generation: () => number, web: boolean): ConnectionDiagnostics | undefined {
  const bridge = (globalThis as { window?: { dshConnectionDiagnostics?: DesktopBridge } }).window?.dshConnectionDiagnostics
  if (bridge !== undefined) return new ConnectionDiagnostics(generation, (record) => { bridge.report(record) })
  if (!web || typeof document === 'undefined' || typeof window === 'undefined') return undefined
  return new ConnectionDiagnostics(generation, webReporter())
}

/** One per installed renderer Connection service, including across loop replacements. */
export class ConnectionDiagnostics {
  private current: { connectionId: string; generation?: number } | undefined
  private established: string | undefined
  private lostAt: number | undefined
  private attempts = 0
  private nextRecoveryReport = 0

  constructor(private readonly generation: () => number, private readonly report: (record: Diagnostic) => void) {}

  /** Correlate local observations with the physical mux socket without granting authority. */
  get connectionId(): string | undefined { return this.current?.connectionId }

  /**
   * Sample recovery counts at most once per second per socket. Report route changes and stream endings immediately.
   * @param input - aggregate history counts, route details or the event stream's final outcome.
   */
  recovery(input: RecoveryReport): void {
    try {
      const { event } = input
      if (event === 'connection.events_ended') {
        const { outcome } = input
        this.report({ ...this.current, component: 'renderer', ts: Date.now(), event, outcome,
          level: outcome === 'cancelled' ? 'info' : 'warn' })
        return
      }
      if (event === 'connection.history_route') {
        const { serverId, routeEpoch, available, suspended, source, generation } = input
        this.report({ ...this.current, component: 'renderer', ts: Date.now(), level: 'info', event, source,
          ...serverId === undefined ? {} : { serverId }, ...routeEpoch === undefined ? {} : { routeEpoch },
          ...available === undefined ? {} : { available }, ...suspended === undefined ? {} : { suspended },
          ...generation === undefined ? {} : { generation } })
        return
      }
      const now = performance.now()
      if (now < this.nextRecoveryReport) return
      this.nextRecoveryReport = now + 1000
      const { active, queued, mainView, sidechat, recentViews, other, batch, sessions } = input
      this.report({ ...this.current, component: 'renderer', ts: Date.now(), level: 'info', event,
        active, queued, mainView, sidechat, recentViews, other,
        ...batch === undefined ? {} : { batch },
        ...sessions === undefined ? {} : { sessions },
      })
    } catch (_reportFailed) { /* A missing bridge must not affect authorization or stream cleanup. */ }
  }

  /** Emit a projected event without affecting the connection state machine.
   * @param event - Recognized lifecycle event.
   * @param level - Severity used for filtering.
   * @param fields - Correlation and timing data.
   */
  emit(event: EventName, level: Diagnostic['level'], fields: Fields = {}): void {
    try {
      this.report({ event, level, component: 'renderer', ts: Date.now(),
        ...fields.connectionId === undefined ? this.current : {}, ...fields })
    } catch (_reportFailed) { /* Diagnostics are best effort even when the preload bridge disappears. */ }
  }

  /** Preserve the earliest loss through repeated failures and offline waits. */
  interrupt(): void {
    this.lostAt ??= performance.now()
  }

  /** Count actual retries separately from the controller's resettable backoff.
   * @param attempt - Current backoff attempt.
   * @param delayMs - Delay preceding this attempt in milliseconds.
   */
  retry(attempt: number, delayMs: number): void {
    this.attempts++
    this.emit('connection.retry', 'info', { attempt, delayMs: Math.round(delayMs) })
  }

  /** The caller has published the new generation.
   * @param started - Generation start on the performance clock, in milliseconds.
   * @param attempt - Backoff attempt that established this generation, zero for the initial connection.
   */
  ready(started: number, attempt: number): void {
    if (this.current !== undefined) this.current.generation = this.generation()
    const recovered = this.lostAt !== undefined
    this.emit(recovered ? 'connection.recovered' : 'connection.ready', 'info', {
      durationMs: Math.round(performance.now() - (this.lostAt ?? started)), attempt, attempts: this.attempts,
      ...this.established === undefined ? {} : { previousConnectionId: this.established },
    })
    this.established = this.current?.connectionId
    this.lostAt = undefined
    this.attempts = 0
  }

  /** Reset the outage window on deliberate shutdown. */
  dispose(): void {
    this.emit('connection.disposed', 'info')
    this.current = undefined
    this.established = undefined
    this.lostAt = undefined
    this.attempts = 0
  }

  /** Bind each physical socket's events to its own ID even after a subsequent reconnect.
   * @param path - Mux path without a query.
   * @param factory - Opens the authenticated socket.
   * @returns The socket owned by this connection generation.
   */
  open(path: string, factory: (path: string) => ConnectionWebSocket): ConnectionWebSocket {
    let connectionId: string
    try { connectionId = randomUuid() } catch {
      this.current = undefined
      return factory(path)
    }
    // Retain this socket's published generation even if its close arrives after a replacement.
    const physical = { connectionId }
    this.current = physical
    this.nextRecoveryReport = 0
    const started = performance.now()
    let socket: ConnectionWebSocket
    try { socket = factory(`${path}?connectionId=${connectionId}`) } catch (error) {
      this.emit('ws.error', 'warn', { connectionId })
      throw error
    }
    socket.addEventListener('error', () => { this.emit('ws.error', 'warn', physical) }, { once: true })
    socket.addEventListener('close', (event) => {
      const code = 'code' in event && typeof event.code === 'number' ? event.code : undefined
      const wasClean = 'wasClean' in event && typeof event.wasClean === 'boolean' ? event.wasClean : undefined
      this.emit('ws.closed', wasClean && (code === 1000 || code === 4000) ? 'info' : 'warn', {
        ...physical, durationMs: Math.round(performance.now() - started),
        ...code === undefined ? {} : { code }, ...wasClean === undefined ? {} : { wasClean },
      })
    }, { once: true })
    return socket
  }
}
