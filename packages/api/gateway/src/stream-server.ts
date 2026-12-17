/** Host WebSocket owner for multiplexed Typert Remote streams. */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { Deque } from '@deepseek-ai/dsh-deque'
import { RemoteError, remoteErrorOf, type PeerScope, type RemoteUplinkWindow } from '@deepseek-ai/dsh-typert-protocol'
import WebSocket, { WebSocketServer, type RawData } from 'ws'
import { diagnosticStream, emitDiagnostic } from './diagnostic.ts'
import { diagnosticId, type DiagnosticSink } from './browser-diagnostics.ts'
import type { BrowserReconnectContext } from './types.ts'
import {
  parseRemoteStreamClientMessage,
  type RemoteStreamClientMessage,
  type RemoteStreamFailure,
  type RemoteStreamServerMessage,
} from './stream-protocol.ts'

/**
 * Open one validated Remote stream for a decoded wire request on behalf of one
 * Peer. `uplink` carries the Client's items; `control` cancels the logical
 * stream, and aborting it with a Remote failure as the reason delivers that
 * failure to the Client. `window` describes this stream's complete-frame inbox budget.
 */
export type RemoteStreamOpener = (
  endpoint: string,
  payload: unknown,
  uplink: AsyncIterable<unknown>,
  peer: PeerScope,
  control: AbortController,
  window: RemoteUplinkWindow,
) => Promise<AsyncIterable<unknown>>

/** The opener one socket uses: its Peer is fixed at upgrade time. */
type BoundStreamOpener = (
  endpoint: string,
  payload: unknown,
  uplink: AsyncIterable<unknown>,
  control: AbortController,
  window: RemoteUplinkWindow,
) => Promise<AsyncIterable<unknown>>

/** Convert an invocation or carrier failure to a stable wire value. */
export type RemoteStreamFailureMapper = (error: unknown) => RemoteStreamFailure

const IDLE_HEARTBEATS = 2
/** The default gives a busy browser 16 seconds at the normal Ping cadence. */
export const DEFAULT_BUSY_HEARTBEATS = 8

/** Inbound activity starts a new heartbeat window. Outbound work can only extend the current one. */
class SocketMonitor {
  private readonly started = performance.now()
  readonly connectionId: string
  private lastBackpressure = -Infinity
  private lastAlive = this.started
  private pingAt: number | undefined
  private missed = 0
  private buffered = false
  private peakQueuedBytes = 0
  timedOut = false

  constructor(req: IncomingMessage, socket: WebSocket, private readonly emit: DiagnosticSink) {
    const query = new URLSearchParams(req.url?.split('?', 2)[1])
    this.connectionId = diagnosticId(query.get('connectionId')) ?? randomUUID()
    this.log('ws.accepted', 'info')
    socket.once('close', (code) => {
      this.log('ws.closed', code === 1000 || code === 1001 ? 'info' : 'warn', {
        code, durationMs: Math.round(performance.now() - this.started),
      })
    })
    socket.on('pong', () => {
      this.received()
      if (this.pingAt === undefined) return
      this.log('ws.pong', 'debug', { rttMs: Math.round(performance.now() - this.pingAt) })
      this.pingAt = undefined
    })
  }

  received(): void {
    this.lastAlive = performance.now()
    this.missed = 0
    this.buffered = false
    this.peakQueuedBytes = 0
  }

  queued(bytes: number): void {
    this.peakQueuedBytes = Math.max(bytes, this.peakQueuedBytes)
  }

  markBuffered(): void {
    this.buffered = true
  }

  heartbeat(socket: WebSocket, intervalMs: number, busyLimit: number): void {
    const limit = this.buffered ? busyLimit : IDLE_HEARTBEATS
    if (this.missed >= limit) {
      // A Pong can already be waiting in the poll queue when the timer runs.
      setImmediate(() => {
        const current = this.buffered ? busyLimit : IDLE_HEARTBEATS
        if (socket.readyState !== WebSocket.OPEN || this.missed < current) return
        this.timedOut = true
        this.log('ws.heartbeat_timeout', 'warn', {
          missedHeartbeats: this.missed, lastAliveAgoMs: Math.round(performance.now() - this.lastAlive),
          timeoutMs: intervalMs * current, peakQueuedBytes: this.peakQueuedBytes,
        })
        this.log('ws.terminate', 'warn', { reason: 'heartbeat-timeout' })
        socket.terminate()
      })
      return
    }
    if (this.missed === IDLE_HEARTBEATS) {
      this.log('ws.heartbeat_grace', 'info', {
        missedHeartbeats: this.missed, timeoutMs: intervalMs * limit, peakQueuedBytes: this.peakQueuedBytes,
      })
    }
    this.pingAt = performance.now()
    this.log('ws.ping', 'debug', { missedHeartbeats: this.missed })
    this.missed++
    socket.ping()
  }

  log(event: string, level: string, fields: Record<string, unknown> = {}): void {
    this.emit({ event, level, connectionId: this.connectionId, ...fields })
  }

  backpressure(bytes: number, stream: StreamMetrics): void {
    this.markBuffered()
    const now = performance.now()
    if (now - this.lastBackpressure < 10_000) return
    this.lastBackpressure = now
    this.log('ws.backpressure', 'warn', {
      reason: 'backpressure', bytes, stream: stream.label, streamNumber: stream.ordinal, frames: stream.frames,
    })
  }
}

/** Connection-local counters. Neither endpoint input nor a caller's stream id enters diagnostics. */
class StreamMetrics {
  readonly started = performance.now()
  readonly label: string
  frames = 0
  bytes = 0
  firstItemMs: number | undefined
  maxWriteMs = 0

  constructor(readonly ordinal: number, endpoint: string) {
    this.label = diagnosticStream(endpoint)
  }
}

/** Carrier options for {@link RemoteStreamMuxServer}. */
export interface RemoteStreamMuxServerOptions {
  readonly emitDiagnostic?: DiagnosticSink
  /** Interval between WebSocket Ping control frames. */
  readonly heartbeatIntervalMs: number
  /** Maximum missed intervals after buffering. Defaults to eight. */
  readonly busyHeartbeatLimit?: number
  /** Buffered uplink frame bytes one logical stream may hold before it fails. */
  readonly streamInboxBytes: number
  /** Queued, unwritten downlink bytes one connection may hold before its streams pause reading their sources. */
  readonly streamOutboxBytes: number
  /** Whether accepted connections negotiate the `permessage-deflate` extension. */
  readonly compression: boolean
}

/** Own the no-server WebSocket acceptor and every active logical stream. */
export class RemoteStreamMuxServer {
  private readonly server: WebSocketServer
  private readonly heartbeatIntervalMs: number
  private readonly busyHeartbeatLimit: number
  private readonly streamInboxBytes: number
  private readonly streamOutboxBytes: number
  private readonly compression: boolean
  private readonly connections = new Set<Promise<void>>()
  private readonly socketPeers = new WeakMap<WebSocket, PeerScope>()
  private readonly diagnostics = new WeakMap<WebSocket, SocketMonitor>()
  private readonly emit: DiagnosticSink
  private heartbeatTimer: NodeJS.Timeout | undefined

  /**
   * @param open - Gateway stream dispatcher.
   * @param failure - Gateway error-to-wire mapper.
   * @param options - heartbeat interval, uplink inbox bound, downlink backlog bound, and compression setting for accepted connections.
   */
  constructor(
    private readonly open: RemoteStreamOpener,
    private readonly failure: RemoteStreamFailureMapper,
    options: RemoteStreamMuxServerOptions,
  ) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs
    this.busyHeartbeatLimit = options.busyHeartbeatLimit ?? DEFAULT_BUSY_HEARTBEATS
    this.emit = options.emitDiagnostic ?? emitDiagnostic
    this.streamInboxBytes = options.streamInboxBytes
    this.streamOutboxBytes = options.streamOutboxBytes
    this.compression = options.compression
    this.server = new WebSocketServer({
      noServer: true,
      // `ws` ignores its own `threshold` option while context takeover is
      // enabled, so the mux decides per frame in send().
      perMessageDeflate: options.compression ? { zlibDeflateOptions: { level: 1 } } : false,
    })
  }

  /**
   * Upgrade one admitted request and begin serving its logical streams. Every
   * stream the socket opens speaks for the Peer admitted at upgrade, and the
   * socket closes when that Peer's scope is disposed.
   * @param req - authenticated HTTP upgrade request.
   * @param socket - carrier socket transferred to the WebSocket server.
   * @param head - bytes already read after the HTTP upgrade headers.
   * @param peer - Peer the upgrade was admitted as.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, peer: PeerScope): void {
    this.server.handleUpgrade(req, socket, head, (websocket) => {
      const diagnostic = new SocketMonitor(req, websocket, this.emit)
      this.diagnostics.set(websocket, diagnostic)
      const release = bindPeer(websocket, peer, diagnostic)
      if (release === undefined) return
      this.socketPeers.set(websocket, peer)
      this.startHeartbeat()
      const bound: BoundStreamOpener = (endpoint, payload, uplink, control, window) =>
        this.open(endpoint, payload, uplink, peer, control, window)
      const connection = new RemoteStreamMuxConnection(
        websocket, bound, this.failure, this.streamInboxBytes, this.streamOutboxBytes, this.compression, diagnostic,
      )
      const done = connection.run().catch((error: unknown) => {
        console.error('[api-gateway] Remote stream connection failed:', error)
      }).then(async () => { await release() }).catch((error: unknown) => {
        console.error('[api-gateway] Remote stream scope cleanup failed:', error)
      })
      this.connections.add(done)
      void done.then(() => { this.connections.delete(done) })
    })
  }

  /**
   * End the matching carrier connections without withdrawing admission.
   * @param matches - synchronous predicate on the Peer admitted for each socket.
   * @param context - caller-supplied diagnostic metadata, restricted to recognized values.
   */
  disconnectPeers(matches: (peer: PeerScope) => boolean, context?: BrowserReconnectContext): void {
    const targets: WebSocket[] = []
    for (const socket of this.server.clients) {
      const peer = this.socketPeers.get(socket)
      if (peer !== undefined && matches(peer)) targets.push(socket)
    }
    const operationId = diagnosticId(context?.operationId) ?? randomUUID()
    const source = context?.source === 'dsh-zen-remote' ? context.source : 'unknown'
    const reason = context?.reason === 'interceptor-installed' ? context.reason : 'gateway-reconnect'
    this.emit({ event: 'gateway.reconnect_requested', level: 'info', source, reason, operationId, affected: targets.length })
    for (const socket of targets) {
      this.diagnostics.get(socket)?.log('ws.terminate', 'warn', { operationId, source, reason: 'gateway-reconnect' })
      socket.terminate()
    }
  }

  /** Terminate all sockets and wait until every iterator has returned. */
  async close(): Promise<void> {
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
    for (const socket of this.server.clients) {
      this.diagnostics.get(socket)?.log('ws.terminate', 'info', { reason: 'host-shutdown' })
      socket.terminate()
    }
    const closed = Promise.withResolvers<void>()
    this.server.close((error) => {
      if (error === undefined) closed.resolve()
      else closed.reject(error)
    })
    await closed.promise
    await Promise.all(this.connections)
  }

  /** Start one `unref()` timer after the first upgrade; it spans empty-client periods until close(). */
  private startHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) return
    this.heartbeatTimer = setInterval(() => {
      for (const socket of this.server.clients) {
        if (socket.readyState !== WebSocket.OPEN) continue
        this.diagnostics.get(socket)?.heartbeat(socket, this.heartbeatIntervalMs, this.busyHeartbeatLimit)
      }
    }, this.heartbeatIntervalMs)
    this.heartbeatTimer.unref()
  }
}

interface ActiveStream {
  readonly metrics: StreamMetrics
  readonly abort: AbortController
  readonly inbox: UplinkInbox
  /** Cancel the logical stream and end any Host read still waiting on its uplink. */
  readonly stop: (reason: Error) => void
  done: Promise<void>
}

/**
 * One WebSocket's logical streams. Every downlink frame enters one connection-wide write queue at the moment its
 * stream's source produces it, so frames leave in production order across streams; a stream does not wait for its
 * own previous frame to be written. Only the connection backlog pauses sources.
 */
class RemoteStreamMuxConnection {
  private readonly streams = new Map<string, ActiveStream>()
  private streamNumber = 0
  private writes = Promise.resolve()
  /** Encoded bytes queued and not yet written. */
  private queuedBytes = 0
  private drained: PromiseWithResolvers<void> | undefined

  constructor(
    private readonly socket: WebSocket,
    private readonly open: BoundStreamOpener,
    private readonly failure: RemoteStreamFailureMapper,
    private readonly streamInboxBytes: number,
    private readonly streamOutboxBytes: number,
    private readonly compression: boolean,
    private readonly diagnostic: SocketMonitor,
  ) {}

  /** Serve frames until the socket closes and settle every active stream. */
  async run(): Promise<void> {
    const closed = new Promise<void>((resolve) => {
      this.socket.once('close', resolve)
      this.socket.once('error', (error) => {
        const code = (error as NodeJS.ErrnoException).code
        const errorCode = code && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED'].includes(code) ? code : 'unknown'
        this.diagnostic.log('ws.error', 'warn', { errorCode })
        this.diagnostic.log('ws.terminate', 'warn', { reason: 'socket-error' })
        this.socket.terminate()
      })
      this.socket.on('message', (data, isBinary) => {
        this.diagnostic.received()
        if (isBinary) {
          this.diagnostic.log('ws.protocol_error', 'error', { code: 1003, reason: 'invalid-frame' })
          this.socket.close(1003, 'text messages required')
          return
        }
        try {
          this.receive(rawText(data))
        } catch {
          this.diagnostic.log('ws.protocol_error', 'error', { code: 1008, reason: 'invalid-frame' })
          this.socket.close(1008, 'invalid Remote stream request')
        }
      })
    })
    await closed
    // Sources paused on the backlog resume and observe their stop.
    this.drained?.resolve()
    this.drained = undefined
    const active = [...this.streams.values()]
    for (const stream of active) stream.stop(new Error('Remote stream socket closed'))
    await Promise.all(active.map(stream => stream.done))
  }

  /**
   * Dispatch one frame. `item`, `end`, and `cancel` for a stream this connection
   * no longer owns are dropped: a finished stream leaves the table while the
   * Client's in-flight frames are still arriving. A duplicate `open` is the one
   * protocol violation that closes the socket.
   */
  private receive(text: string): void {
    const message = parseRemoteStreamClientMessage(text)
    switch (message.type) {
      case 'open': {
        this.openStream(message)
        return
      }
      case 'item': {
        this.streams.get(message.streamId)?.inbox.push(message.value, Buffer.byteLength(text, 'utf8'))
        return
      }
      case 'end': {
        this.streams.get(message.streamId)?.inbox.end()
        return
      }
      case 'cancel': {
        this.streams.get(message.streamId)?.stop(new Error('Remote stream cancelled'))
        return
      }
      /* v8 ignore next 4 -- parseRemoteStreamClientMessage admits only the four frame types above. */
      default: {
        const unknown: never = message
        throw new Error(`api gateway: unknown Remote stream client message ${JSON.stringify(unknown)}`)
      }
    }
  }

  private openStream(message: Extract<RemoteStreamClientMessage, { readonly type: 'open' }>): void {
    if (this.streams.has(message.streamId)) {
      throw new Error(`api gateway: duplicate Remote stream id ${JSON.stringify(message.streamId)}`)
    }
    // Several windows can share a Peer. This socket's UUID is diagnostic only.
    const abort = Object.assign(new AbortController(), { diagnosticConnectionId: this.diagnostic.connectionId })
    // Created before the opener resolves so items the Client sends right
    // after `open` wait in the inbox instead of being lost.
    const inbox = new UplinkInbox(this.streamInboxBytes, message.endpoint, (error) => { abort.abort(error) })
    const active: ActiveStream = {
      metrics: new StreamMetrics(++this.streamNumber, message.endpoint),
      abort,
      inbox,
      stop: (reason) => {
        abort.abort(reason)
        inbox.fail(reason)
      },
      done: Promise.resolve(),
    }
    this.streams.set(message.streamId, active)
    const done = this.pump(message.streamId, message.endpoint, message.payload, active)
    active.done = done
    const remove = (): void => {
      this.streams.delete(message.streamId)
      const { label, ordinal, started, frames, bytes, firstItemMs, maxWriteMs } = active.metrics
      this.diagnostic.log('ws.stream', this.diagnostic.timedOut ? 'info' : 'debug', {
        stream: label, streamNumber: ordinal, frames, bytes, firstItemMs, maxWriteMs, durationMs: Math.round(performance.now() - started),
      })
    }
    void done.then(remove, remove)
  }

  private async pump(
    streamId: string,
    endpoint: string,
    payload: unknown,
    active: ActiveStream,
  ): Promise<void> {
    let outcome: { readonly failed: false } | { readonly failed: true; readonly error: unknown }
    try {
      const source = await this.open(endpoint, payload, active.inbox, active.abort, {
        maxBytes: this.streamInboxBytes,
        frameOverheadBytes: Buffer.byteLength(JSON.stringify({ type: 'item', streamId, value: null }), 'utf8') - 'null'.length,
      })
      let written: Promise<void> = Promise.resolve()
      let writeFailure: { readonly error: unknown } | undefined
      for await (const value of source) {
        if (writeFailure !== undefined) throw writeFailure.error
        written = this.send({ type: 'item', streamId, value }, active.metrics)
        written.catch((error: unknown) => { writeFailure ??= { error } })
        await this.backlogDrained(active.abort.signal, active.metrics)
        // A cancelled stream stops at once; it does not wait for other streams to drain the connection backlog.
        if (active.abort.signal.aborted) break
      }
      if (!active.abort.signal.aborted) await written
      outcome = { failed: false }
    } catch (error) {
      outcome = { failed: true, error }
    }
    // The downlink has settled; later uplink frames cannot change the outcome.
    active.inbox.fail(new Error('Remote stream ended'))
    if (active.abort.signal.aborted) {
      // A Remote failure as the abort reason is the Gateway or this mux failing
      // the stream (a rejected or overflowing uplink item, or an item after
      // end); the Client is still waiting for that terminal frame. Any other
      // abort is a cancellation.
      const reason: unknown = active.abort.signal.reason
      if (remoteErrorOf(reason) !== undefined) await this.sendFailure(streamId, reason)
      return
    }
    if (outcome.failed) {
      await this.sendFailure(streamId, outcome.error)
      return
    }
    try {
      await this.send({ type: 'end', streamId })
    } catch (error) {
      await this.sendFailure(streamId, error)
    }
  }

  private async sendFailure(streamId: string, error: unknown): Promise<void> {
    if (this.socket.readyState !== WebSocket.OPEN) return
    try {
      await this.send({ type: 'error', streamId, error: this.failure(error) })
    } catch {
      // A terminal frame that cannot be encoded or written leaves the
      // logical stream ambiguous, so fail the physical generation.
      this.diagnostic.log('ws.error', 'error', { code: 1011, reason: 'stream-failure' })
      this.socket.close(1011, 'Remote stream failure could not be delivered')
    }
  }

  /**
   * Resolve once the connection backlog is within its bound, the socket has closed, or the stream is cancelled.
   * @param signal - the waiting stream's cancellation.
   * @param stream - counters for the stream that observed the backlog.
   */
  private async backlogDrained(signal: AbortSignal, stream: StreamMetrics): Promise<void> {
    while (this.queuedBytes > this.streamOutboxBytes && this.socket.readyState === WebSocket.OPEN && !signal.aborted) {
      if (this.drained === undefined) this.diagnostic.backpressure(this.queuedBytes, stream)
      this.drained ??= Promise.withResolvers<void>()
      const cancelled = Promise.withResolvers<void>()
      const onAbort = (): void => { cancelled.resolve() }
      signal.addEventListener('abort', onAbort, { once: true })
      await Promise.race([this.drained.promise, cancelled.promise])
      signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Queue one frame behind every frame queued before it on this connection.
   * @throws Error synchronously when the frame is not JSON serializable; nothing is queued.
   */
  private send(message: RemoteStreamServerMessage, metrics?: StreamMetrics): Promise<void> {
    let text: string
    try {
      text = JSON.stringify(message)
    } catch (cause) {
      throw new Error('api gateway: Remote stream item is not JSON serializable', { cause })
    }
    const bytes = Buffer.byteLength(text, 'utf8')
    this.queuedBytes += bytes
    this.diagnostic.queued(this.queuedBytes)
    const queuedAt = performance.now()
    if (metrics !== undefined) {
      metrics.firstItemMs ??= Math.round(queuedAt - metrics.started)
      metrics.frames++
      metrics.bytes += bytes
    }
    const settled = (): void => {
      this.queuedBytes -= bytes
      if (this.queuedBytes > this.streamOutboxBytes) return
      this.drained?.resolve()
      this.drained = undefined
    }
    const delivery = this.writes.then(() => new Promise<void>((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) {
        settled()
        reject(new Error('api gateway: Remote stream socket is closed'))
        return
      }
      this.socket.send(text, {
        compress: this.compression && text.length >= 1024,
      }, (error) => {
        settled()
        if (error) {
          reject(error)
          return
        }
        if (metrics !== undefined) metrics.maxWriteMs = Math.max(metrics.maxWriteMs, Math.round(performance.now() - queuedAt))
        resolve()
      })
      // ws includes asynchronous deflate in bufferedAmount. Local write completion cannot confirm peer activity.
      if (this.socket.bufferedAmount > 0) this.diagnostic.markBuffered()
    }))
    this.writes = delivery.catch(() => undefined)
    return delivery
  }
}

interface UplinkEntry {
  readonly value: unknown
  readonly bytes: number
}

const UPLINK_DONE: IteratorReturnResult<undefined> = { value: undefined, done: true }

/**
 * Bounded single-consumer uplink queue of one logical stream, the source the
 * Host method reads through `invocation.uplink()`. Buffered frame bytes are
 * capped: overflow, and an item after the Client's `end`, fail the queue and
 * report a Remote failure that the connection uses to fail the logical stream.
 */
class UplinkInbox implements AsyncIterable<unknown>, AsyncIterator<unknown> {
  private readonly queue = new Deque<UplinkEntry>()
  private bytes = 0
  private ended = false
  private closed = false
  private taken = false
  private failure: Error | undefined
  private wake: (() => void) | undefined

  constructor(
    private readonly maxBytes: number,
    private readonly endpoint: string,
    private readonly onViolation: (error: RemoteError<'gateway/protocol' | 'gateway/uplink-overflow'>) => void,
  ) {}

  push(value: unknown, frameBytes: number): void {
    if (this.failure !== undefined || this.closed) return
    if (this.ended) {
      this.violate(new RemoteError(
        'gateway/protocol',
        'api gateway: Remote stream uplink item after end',
        { endpoint: this.endpoint },
      ))
      return
    }
    if (this.bytes + frameBytes > this.maxBytes) {
      this.violate(new RemoteError(
        'gateway/uplink-overflow',
        `api gateway: Remote stream uplink exceeded ${String(this.maxBytes)} buffered bytes`,
        { endpoint: this.endpoint },
      ))
      return
    }
    this.queue.pushBack({ value, bytes: frameBytes })
    this.bytes += frameBytes
    this.signal()
  }

  /** Client half-close; idempotent. */
  end(): void {
    if (this.ended) return
    this.ended = true
    this.signal()
  }

  /** End the consumer's next read with `error`; idempotent, drops buffered items. */
  fail(error: Error): void {
    if (this.failure !== undefined) return
    this.failure = error
    this.queue.clear()
    this.bytes = 0
    this.signal()
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    if (this.taken) throw new Error('api gateway: Remote stream uplink inbox already has a consumer')
    this.taken = true
    return this
  }

  async next(): Promise<IteratorResult<unknown>> {
    while (true) {
      if (this.closed) return UPLINK_DONE
      const entry = this.queue.popFront()
      if (entry !== undefined) {
        this.bytes -= entry.bytes
        return { value: entry.value, done: false }
      }
      if (this.failure !== undefined) throw this.failure
      if (this.ended) return UPLINK_DONE
      if (this.wake !== undefined) throw new Error('api gateway: Remote stream uplink inbox has one pending read')
      await new Promise<void>((resolve) => { this.wake = resolve })
    }
  }

  /** Consumer stopped reading: later items are dropped, a pending read ends. */
  return(): Promise<IteratorResult<unknown>> {
    this.closed = true
    this.queue.clear()
    this.bytes = 0
    this.signal()
    return Promise.resolve(UPLINK_DONE)
  }

  private violate(error: RemoteError<'gateway/protocol' | 'gateway/uplink-overflow'>): void {
    this.fail(error)
    this.onViolation(error)
  }

  private signal(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }
}

/**
 * Close the socket when the Peer's scope is disposed. A scope that is already
 * disposed leaves no Peer for the socket to speak for, so the socket closes now.
 * @returns the registration's disposer, or `undefined` when the socket was closed.
 */
function bindPeer(websocket: WebSocket, peer: PeerScope, diagnostic: SocketMonitor): (() => unknown) | undefined {
  const close = (): void => {
    if (websocket.readyState === WebSocket.OPEN) diagnostic.log('ws.terminate', 'info', { code: 1001, reason: 'peer-left' })
    websocket.close(1001, 'peer left')
  }
  try {
    return peer.ctx.effect(
      () => close,
      'api-gateway: Remote stream socket bound to its Peer',
    )
  } catch {
    close()
    return undefined
  }
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}
