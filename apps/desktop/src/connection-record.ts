/** Data-only projection shared by the sandboxed preload and the main process. */
const rendererEvents = new Set([
  'connection.ready', 'connection.lost', 'connection.reconnect_requested', 'connection.retry',
  'connection.retry_failed', 'connection.recovered', 'connection.ready_timeout', 'connection.disposed',
  'connection.events_ended', 'connection.history_recovery', 'connection.history_route',
  'network.offline', 'network.online', 'ws.closed', 'ws.error',
])
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu
const hostEvents = new Set([
  'ws.accepted', 'ws.closed', 'ws.terminate', 'ws.heartbeat_timeout', 'ws.ping', 'ws.pong', 'ws.error',
  'ws.heartbeat_grace', 'ws.stream',
  'ws.protocol_error', 'ws.backpressure', 'gateway.reconnect_requested', 'gateway.started', 'gateway.stopped', 'event_loop.lag',
])
const zenEvents = new Set([
  'plugin.started', 'plugin.stopped', 'gateway.reconnect_requested', 'gateway.opening', 'gateway.error',
  'gateway.closed', 'gateway.auth_timeout', 'gateway.denied', 'gateway.replaced', 'gateway.retry',
  'gateway.recovered', 'gateway.authorized', 'gateway.pending', 'gateway.paused', 'gateway.mismatch',
  'path.direct', 'path.relay', 'path.none', 'edge.send_ready', 'edge.receive_ready', 'edge.closed', 'edge.error', 'edge.timeout',
  'gateway.heartbeat_timeout', 'gateway.handshake_timeout', 'edge.heartbeat_timeout', 'edge.handshake_timeout',
  'relay.history_handshake', 'relay.events_ended',
])
const labels = {
  source: ['dsh-zen-remote', 'unknown', 'gateway'],
  reason: ['interceptor-installed', 'gateway-reconnect', 'heartbeat-timeout', 'host-shutdown', 'socket-error',
    'peer-left', 'invalid-frame', 'stream-failure', 'backpressure', 'unknown'],
  errorCode: ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'unknown'],
}
const numeric = ['code', 'attempt', 'attempts', 'generation', 'durationMs', 'delayMs', 'missedHeartbeats',
  'lastAliveAgoMs', 'timeoutMs', 'affected', 'bytes', 'rttMs', 'lagMs', 'ts']
const hostNumeric = [...numeric, 'streamNumber', 'frames', 'firstItemMs', 'maxWriteMs', 'peakQueuedBytes',
  'queuedBytes', 'bufferedBytes', 'waitingStreams', 'cumulativeBytes']
const streams = new Set(['session/control', 'session/follow', 'sessionStatus/follow', 'workspace/follow', '$events', 'other'])

/** Project only diagnostic fields. Renderer input cannot name another component or supply free text. */
export function connectionRecord(input: unknown, origin: 'renderer' | 'host') {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const data = input as Record<string, unknown>
  const { event, level, component } = data
  if (level !== 'info' && level !== 'debug' && level !== 'warn' && level !== 'error') return undefined
  if (typeof event !== 'string' || event.length > 80) return undefined
  if (origin === 'renderer') {
    if (component !== 'renderer' || !rendererEvents.has(event)) return undefined
  } else if (component === 'host' ? !hostEvents.has(event) : component !== 'zen-remote' || !zenEvents.has(event)) return undefined
  const fields: Record<string, string | number | boolean> = {}
  if (component === 'host' && typeof data.stream === 'string' && streams.has(data.stream)) fields.stream = data.stream
  for (const key of component === 'host' ? hostNumeric : numeric) {
    const value = data[key]
    if (typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER) fields[key] = value
  }
  if (typeof data.wasClean === 'boolean') fields.wasClean = data.wasClean
  if (event === 'connection.history_recovery') {
    for (const key of ['active', 'queued', 'mainView', 'sidechat', 'recentViews', 'other', 'batch', 'sessions']) {
      const value = data[key]
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) fields[key] = value
    }
  } else if (event === 'connection.history_route') {
    const generation = data.generation
    if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0) fields.generation = generation
    const serverId = data.serverId
    if (typeof serverId === 'string' && /^[0-9a-f]{8}$/iu.test(serverId)) fields.serverId = serverId
    const routeEpoch = data.routeEpoch
    if (typeof routeEpoch === 'string' && routeEpoch.length <= 80 && /^[a-zA-Z0-9_-]+$/u.test(routeEpoch)) fields.routeEpoch = routeEpoch
    if (typeof data.available === 'boolean') fields.available = data.available
    if (typeof data.suspended === 'boolean') fields.suspended = data.suspended
    if (data.source === 'history-route' || data.source === 'connect-history') fields.source = data.source
  } else if (event === 'connection.events_ended') {
    const outcome = data.outcome
    if (outcome === 'ended' || outcome === 'error' || outcome === 'delivery-failed' || outcome === 'cancelled') {
      fields.outcome = outcome
    }
  }
  for (const key of ['connectionId', 'previousConnectionId', 'operationId', 'instanceId', 'peerId']) {
    const value = data[key]
    if (typeof value === 'string' && value.length === 36 && uuid.test(value)) fields[key] = value
  }
  if (origin === 'host') {
    for (const [key, allowed] of Object.entries(labels)) {
      const value = data[key]
      if (typeof value === 'string' && allowed.includes(value)) fields[key] = value
    }
    const reason = data.reason
    if (event === 'relay.history_handshake' && (reason === 'history-service-pending'
      || reason === 'history-service-ready' || reason === 'history-unsupported')) fields.reason = reason
    if (event === 'relay.events_ended' && (reason === 'history-downgrade'
      || reason === 'local-events-ended' || reason === 'local-events-error')) fields.reason = reason
  }
  return { component, event, level, ...fields } as const
}
