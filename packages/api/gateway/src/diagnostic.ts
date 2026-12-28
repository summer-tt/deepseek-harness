import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

const levels = ['off', 'error', 'warn', 'info', 'debug']
const instanceId = randomUUID()
/** Only UUIDv4 values are accepted for correlation, never for authentication. */
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
/** Events allowed on the untrusted browser reporting route. */
export const clientEvents: ReadonlySet<string> = new Set([
  'connection.ready', 'connection.lost', 'connection.reconnect_requested', 'connection.retry',
  'connection.retry_failed', 'connection.recovered', 'connection.ready_timeout', 'connection.disposed',
  'connection.events_ended', 'connection.history_recovery', 'connection.history_route',
  'network.offline', 'network.online', 'ws.closed', 'ws.error',
])
const reasons = new Set([
  'interceptor-installed', 'gateway-reconnect', 'heartbeat-timeout', 'host-shutdown', 'socket-error',
  'peer-left', 'invalid-frame', 'stream-failure', 'backpressure', 'unknown',
])
const counters = [
  'code', 'attempt', 'attempts', 'generation', 'durationMs', 'delayMs', 'missedHeartbeats',
  'lastAliveAgoMs', 'timeoutMs', 'affected', 'bytes', 'rttMs', 'lagMs',
]
const hostCounters = [...counters, 'streamNumber', 'frames', 'firstItemMs', 'maxWriteMs', 'peakQueuedBytes',
  'queuedBytes', 'bufferedBytes', 'waitingStreams', 'cumulativeBytes']
const streams = new Set(['session/control', 'session/follow', 'sessionStatus/follow', 'workspace/follow', '$events'])

/**
 * Bound stream labels before writing any diagnostic, including custom sinks.
 * @param endpoint - caller-supplied logical stream endpoint.
 * @returns an allowlisted label or a common label for all other endpoints.
 */
export function diagnosticStream(endpoint: string): string {
  return streams.has(endpoint) ? endpoint : 'other'
}

type RecordFields = Record<string, unknown>
type DiagnosticSink = (record: RecordFields) => void

/**
 * Project the same closed set of recovery fields at HTTP ingress and at the final log sink.
 * @param input - untrusted diagnostic fields, including the event name.
 * @param record - destination to update in place with validated fields for that event.
 */
export function projectRecovery(input: RecordFields, record: RecordFields): void {
  if (input.event === 'connection.events_ended') {
    const outcome = input.outcome
    if (outcome === 'ended' || outcome === 'error' || outcome === 'delivery-failed' || outcome === 'cancelled') {
      record.outcome = outcome
    }
  } else if (input.event === 'connection.history_recovery') {
    for (const key of ['active', 'queued', 'mainView', 'sidechat', 'recentViews', 'other', 'batch', 'sessions']) {
      const value = input[key]
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) record[key] = value
    }
  } else if (input.event === 'connection.history_route') {
    const generation = input.generation
    if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0) record.generation = generation
    const serverId = input.serverId
    const routeEpoch = input.routeEpoch
    const source = input.source
    if (typeof serverId === 'string' && /^[0-9a-f]{8}$/u.test(serverId)) record.serverId = serverId
    if (typeof routeEpoch === 'string' && /^[a-zA-Z0-9_-]{1,80}$/u.test(routeEpoch)) record.routeEpoch = routeEpoch
    if (typeof input.available === 'boolean') record.available = input.available
    if (typeof input.suspended === 'boolean') record.suspended = input.suspended
    if (source === 'history-route' || source === 'connect-history') record.source = source
  }
}

function enabled(level: unknown, debugUntil: number): level is 'error' | 'warn' | 'info' | 'debug' {
  const configured = levels.indexOf(process.env.DSH_CONNECTION_LOG_LEVEL?.trim().toLowerCase() ?? 'info')
  if (level === 'debug' && configured === 3 && Date.now() < debugUntil) return true
  const priority = typeof level === 'string' ? levels.indexOf(level) : -1
  return priority > 0 && priority <= (configured < 0 ? 3 : configured)
}

// Project into a fresh object. A browser may supply arbitrary fields, including
// Host-only attribution, error messages, URLs and raw close reasons.
function project(input: RecordFields, now: number): RecordFields | undefined {
  const { event, level, source, reason, errorCode, ts } = input
  const client = input.component === 'renderer'
  if (typeof event !== 'string' || !/^[a-z][a-z_.]{1,63}$/u.test(event)) return undefined
  if (client && !clientEvents.has(event)) return undefined
  const record: RecordFields = { event, level, component: client ? 'renderer' : 'host', instanceId, ts: now }
  if (client && typeof ts === 'number' && Number.isSafeInteger(ts) && ts >= 0 && ts <= 8640000000000000) {
    record.ts = ts
    record.receivedAt = now
  }
  for (const key of ['connectionId', 'previousConnectionId', 'operationId', 'peerId']) {
    const value = input[key]
    if (typeof value === 'string' && uuid.test(value)) record[key] = value
  }
  for (const key of client ? counters : hostCounters) {
    const value = input[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) record[key] = value
  }
  if (typeof input.wasClean === 'boolean') record.wasClean = input.wasClean
  if (client) projectRecovery(input, record)
  if (!client) {
    record.pid = process.pid
    if (typeof input.stream === 'string') record.stream = diagnosticStream(input.stream)
    if (source === 'dsh-zen-remote' || source === 'gateway' || source === 'unknown') record.source = source
    if (typeof reason === 'string' && reasons.has(reason)) record.reason = reason
    if (typeof errorCode === 'string' && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'unknown'].includes(errorCode)) record.errorCode = errorCode
  }
  return record
}

function createSink(ctx?: Context, override?: { until: number }): DiagnosticSink {
  const logger = ctx?.logger('connection')
  let pending = 0
  return (input) => {
    const { level } = input
    if (!enabled(level, override?.until ?? 0)) return
    const record = project(input, Date.now())
    if (record === undefined) return
    if (process.env.DSH_DESKTOP_DIAGNOSTICS === '1' && process.send !== undefined) {
      if (!process.connected || pending >= 128) return
      pending++
      try { process.send({ type: 'connection-diagnostic', record }, () => { pending-- }) }
      catch { pending-- }
      return
    }
    const line = JSON.stringify({ ...record, ts: new Date(Number(record.ts)).toISOString() })
    // A stock Cordis installation may only have the in-memory exporter.
    try { if (!process.stderr.writableNeedDrain) console.error(line) }
    catch (_stderrClosed) { /* Teardown can close stderr while the exporter is still available. */ }
    try { logger?.[level](line) }
    catch (_exportFailed) { /* An unavailable exporter must not interrupt socket teardown. */ }
  }
}

/** Fallback for standalone multiplexers without a Cordis context. */
export const emitDiagnostic = createSink()

/** Bind diagnostics and the delay probe to one Gateway lifetime.
 * @param ctx - Gateway owner.
 * @returns A best-effort sink for this Host.
 */
export function installDiagnostics(ctx: Context): DiagnosticSink {
  const override = { until: 0 }
  const emit = createSink(ctx, override)
  ctx.effect(() => {
    const marker = process.env.DSH_CONNECTION_DEBUG_FILE
    let checking = false
    const refresh = (): void => {
      if (checking || !marker || !isAbsolute(marker)) return
      checking = true
      void lstat(marker).then((stat) => {
        override.until = stat.isFile() && stat.mtimeMs <= Date.now() ? stat.mtimeMs + 1_800_000 : 0
      }, () => { override.until = 0 }).finally(() => { checking = false })
    }
    refresh()
    emit({ event: 'gateway.started', level: 'info' })
    let last = performance.now()
    const timer = setInterval(() => {
      const now = performance.now()
      const lagMs = Math.round(now - last - 5000)
      last = now
      refresh()
      if (lagMs >= 2000) emit({ event: 'event_loop.lag', level: 'warn', lagMs })
    }, 5000)
    timer.unref()
    return () => {
      clearInterval(timer)
      emit({ event: 'gateway.stopped', level: 'info' })
    }
  }, 'api-gateway: connection diagnostics')
  return emit
}
