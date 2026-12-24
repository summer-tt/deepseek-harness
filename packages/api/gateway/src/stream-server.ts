/** Host WebSocket owner for multiplexed Typert Remote streams. */
// oxlint-disable sonarjs/no-identical-functions -- global and per-stream budgets intentionally share the same admission invariant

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
/** Default byte budget for unwritten UTF-8 item frames queued by one logical stream. */
export const DEFAULT_STREAM_OUTBOX_BYTES_PER_STREAM = 262_144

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
  private cumulativeBytes = 0
  timedOut = false

  constructor(
    req: IncomingMessage,
    private readonly socket: WebSocket,
    private readonly emit: DiagnosticSink,
    private readonly budget: DownlinkBudget,
    private readonly peerId: string,
  ) {
    const query = new URLSearchParams(req.url?.split('?', 2)[1])
    this.connectionId = diagnosticId(query.get('connectionId')) ?? randomUUID()
    this.log('ws.accepted', 'info')
    socket.once('close', (code) => {
      this.log('ws.closed', code === 1000 || code === 1001 ? 'info' : 'warn', {
        code, durationMs: Math.round(performance.now() - this.started), ...this.backlog(),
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
    // An uplink or a Pong can arrive while the opposite direction is still blocked.
    this.buffered = this.budget.queuedBytes > 0 || this.socket.bufferedAmount > 0
    this.peakQueuedBytes = this.budget.queuedBytes
  }

  queued(): void {
    this.peakQueuedBytes = Math.max(this.budget.queuedBytes, this.peakQueuedBytes)
  }

  private backlog(): Record<string, number> {
    return {
      queuedBytes: this.budget.queuedBytes, bufferedBytes: this.socket.bufferedAmount,
      waitingStreams: this.budget.waitingStreams, peakQueuedBytes: this.peakQueuedBytes, cumulativeBytes: this.cumulativeBytes,
    }
  }

  markBuffered(): void {
    this.buffered = true
  }

  private limit(busyLimit: number): number {
    if (this.budget.queuedBytes > 0 || this.socket.bufferedAmount > 0) this.markBuffered()
    return this.buffered ? busyLimit : IDLE_HEARTBEATS
  }

  heartbeat(intervalMs: number, busyLimit: number): void {
    const limit = this.limit(busyLimit)
    if (this.missed >= limit) {
      // A Pong can already be waiting in the poll queue when the timer runs.
      setImmediate(() => {
        const current = this.limit(busyLimit)
        if (this.socket.readyState !== WebSocket.OPEN || this.missed < current) return
        this.timedOut = true
        this.log('ws.heartbeat_timeout', 'warn', {
          missedHeartbeats: this.missed, lastAliveAgoMs: Math.round(performance.now() - this.lastAlive),
          timeoutMs: intervalMs * current, ...this.backlog(),
        })
        this.log('ws.terminate', 'warn', { reason: 'heartbeat-timeout' })
        this.socket.terminate()
      })
      return
    }
    if (this.missed === IDLE_HEARTBEATS) {
      this.log('ws.heartbeat_grace', 'info', {
        missedHeartbeats: this.missed, timeoutMs: intervalMs * limit, ...this.backlog(),
      })
    }
    this.pingAt = performance.now()
    this.log('ws.ping', 'debug', { missedHeartbeats: this.missed })
    this.missed++
    this.socket.ping()
  }

  log(event: string, level: string, fields: Record<string, unknown> = {}): void {
    this.emit({ event, level, connectionId: this.connectionId, peerId: this.peerId, ...fields })
  }

  written(bytes: number): void { this.cumulativeBytes += bytes }

  get cumulativeBytesWritten(): number { return this.cumulativeBytes }

  backpressure(stream: StreamMetrics): void {
    this.markBuffered()
    const now = performance.now()
    if (now - this.lastBackpressure < 10_000) return
    this.lastBackpressure = now
    this.log('ws.backpressure', 'warn', {
      reason: 'backpressure', bytes: this.budget.queuedBytes, stream: stream.label, streamNumber: stream.ordinal,
      frames: stream.frames, ...this.backlog(),
    })
  }
}

/** Connection-local counters. Neither endpoint input nor a caller's stream id enters diagnostics. */
class StreamMetrics {
  readonly started = performance.now()
  readonly label: string
  readonly priority: 'control' | 'data'
  frames = 0
  bytes = 0
  firstItemMs: number | undefined
  maxWriteMs = 0

  constructor(readonly ordinal: number, endpoint: string) {
    this.label = diagnosticStream(endpoint)
    this.priority = endpoint === '$events' || endpoint.endsWith('/control') ? 'control' : 'data'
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
  /** Connection-wide byte budget for unwritten frames. One larger frame may enter an empty queue. */
  readonly streamOutboxBytes: number
  /** Per-stream byte budget for queued, unwritten item frames. One larger frame may enter an empty queue. */
  readonly streamOutboxBytesPerStream?: number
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
  private readonly streamOutboxBytesPerStream: number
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
    const streamOutboxBytesPerStream = options.streamOutboxBytesPerStream
      ?? Math.min(options.streamOutboxBytes, DEFAULT_STREAM_OUTBOX_BYTES_PER_STREAM)
    if (streamOutboxBytesPerStream > options.streamOutboxBytes) {
      throw new Error('api gateway: streamOutboxBytesPerStream cannot exceed streamOutboxBytes')
    }
    this.streamOutboxBytesPerStream = streamOutboxBytesPerStream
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
      const budget = new DownlinkBudget(this.streamOutboxBytes)
      const diagnostic = new SocketMonitor(req, websocket, this.emit, budget, String(peer.id))
      this.diagnostics.set(websocket, diagnostic)
      const release = bindPeer(websocket, peer, diagnostic)
      if (release === undefined) return
      this.socketPeers.set(websocket, peer)
      this.startHeartbeat()
      const bound: BoundStreamOpener = (endpoint, payload, uplink, control, window) =>
        this.open(endpoint, payload, uplink, peer, control, window)
      const connection = new RemoteStreamMuxConnection(
        websocket, bound, this.failure, this.streamInboxBytes, this.streamOutboxBytesPerStream,
        budget, this.compression, diagnostic,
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
        this.diagnostics.get(socket)?.heartbeat(this.heartbeatIntervalMs, this.busyHeartbeatLimit)
      }
    }, this.heartbeatIntervalMs)
    this.heartbeatTimer.unref()
  }
}

interface ActiveStream {
  readonly metrics: StreamMetrics
  readonly abort: AbortController
  readonly inbox: UplinkInbox
  readonly outbox: StreamOutboxBudget
  /** Cancel the logical stream and end any Host read still waiting on its uplink. */
  readonly stop: (reason: Error) => void
  done: Promise<void>
}

/** FIFO admission for one socket. Only the head may encode a frame to measure its full wire size. */
class DownlinkBudget {
  private readonly waiting = new Set<() => boolean>()
  private closed = false
  private draining = false
  queuedBytes = 0

  constructor(private readonly limit: number) {}

  get waitingStreams(): number {
    return this.waiting.size
  }

  get blocked(): boolean {
    return this.queuedBytes >= this.limit || this.waiting.size > 0
  }

  /** An oversized frame can progress only after every earlier write has settled. */
  reserve(bytes: number): boolean {
    if (this.closed) return false
    if (this.queuedBytes > 0 && this.queuedBytes + bytes > this.limit) return false
    this.queuedBytes += bytes
    return true
  }

  release(bytes: number): void {
    this.queuedBytes -= bytes
    this.drain()
  }

  close(): void {
    this.closed = true
    this.drain()
  }

  private cancelled(signal: AbortSignal | undefined): boolean {
    return this.closed || signal?.aborted === true
  }

  /**
   * Run the attempt in arrival order. It returns undefined when the first frame needs more room.
   * Cancellation and socket close release the caller without granting a reservation.
   */
  admit<T>(signal: AbortSignal | undefined, attempt: () => T | undefined): T | Promise<T | undefined> | undefined {
    if (this.cancelled(signal)) return
    if (!this.blocked) {
      const result = attempt()
      if (result !== undefined || this.cancelled(signal)) return result
    }
    const pending = Promise.withResolvers<T | undefined>()
    const resume = (): boolean => {
      try {
        if (this.closed) pending.resolve(undefined)
        else {
          const result = attempt()
          if (result === undefined && !this.cancelled(signal)) return false
          pending.resolve(result)
        }
      } catch (error) {
        pending.reject(error)
      }
      signal?.removeEventListener('abort', cancel)
      return true
    }
    const cancel = (): void => {
      this.waiting.delete(resume)
      pending.resolve(undefined)
      this.drain()
    }
    this.waiting.add(resume)
    signal?.addEventListener('abort', cancel, { once: true })
    return pending.promise
  }

  private drain(): void {
    // Encoding a value can synchronously cancel this or another stream via toJSON.
    // Keep the current head in place until its attempt returns, and never run it twice.
    if (this.draining) return
    this.draining = true
    try {
      for (const resume of this.waiting) {
        if (!this.closed && this.queuedBytes >= this.limit) break
        if (!resume()) break
        this.waiting.delete(resume)
      }
    } finally {
      this.draining = false
    }
  }
}

/** Per-stream byte budget that keeps one stream's backlog from pausing its siblings. */
class StreamOutboxBudget {
  private readonly waiting = new Set<() => boolean>()
  private closed = false
  private draining = false
  queuedBytes = 0

  constructor(private readonly limit: number) {}

  reserve(bytes: number): boolean {
    if (this.closed) return false
    if (this.queuedBytes > 0 && this.queuedBytes + bytes > this.limit) return false
    this.queuedBytes += bytes
    return true
  }

  release(bytes: number): void {
    this.queuedBytes -= bytes
    this.drain()
  }

  close(): void {
    this.closed = true
    this.drain()
  }

  private cancelled(signal: AbortSignal | undefined): boolean {
    return this.closed || signal?.aborted === true
  }

  admit<T>(signal: AbortSignal | undefined, attempt: () => T | undefined): T | Promise<T | undefined> | undefined {
    if (this.cancelled(signal)) return
    if (this.queuedBytes === 0 || this.queuedBytes < this.limit) {
      const result = attempt()
      if (result !== undefined || this.cancelled(signal)) return result
    }
    const pending = Promise.withResolvers<T | undefined>()
    const resume = (): boolean => {
      try {
        if (this.closed) pending.resolve(undefined)
        else {
          const result = attempt()
          if (result === undefined && !this.cancelled(signal)) return false
          pending.resolve(result)
        }
      } catch (error) {
        pending.reject(error)
      }
      signal?.removeEventListener('abort', cancel)
      return true
    }
    const cancel = (): void => {
      this.waiting.delete(resume)
      pending.resolve(undefined)
      this.drain()
    }
    this.waiting.add(resume)
    signal?.addEventListener('abort', cancel, { once: true })
    return pending.promise
  }

  private drain(): void {
    if (this.draining) return
    this.draining = true
    try {
      for (const resume of this.waiting) {
        if (this.closed || this.queuedBytes >= this.limit) break
        if (!resume()) break
        this.waiting.delete(resume)
      }
    } finally {
      this.draining = false
    }
  }
}

interface QueuedWrite {
  readonly written: Promise<void>
}

interface PendingWrite {
  readonly text: string
  readonly bytes: number
  readonly signal: AbortSignal | undefined
  readonly metrics: StreamMetrics | undefined
  readonly streamBudget: StreamOutboxBudget | undefined
  readonly queuedAt: number
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

/** One WebSocket's logical streams share a byte budget and one priority writer. */
class RemoteStreamMuxConnection {
  private readonly streams = new Map<string, ActiveStream>()
  private streamNumber = 0
  private readonly pendingWrites: PendingWrite[] = []
  private readonly queuedWrites = new Set<Promise<void>>()
  private writing = false
  private writerClosed = false
  private interruptWrite: ((error: Error) => void) | undefined

  constructor(
    private readonly socket: WebSocket,
    private readonly open: BoundStreamOpener,
    private readonly failure: RemoteStreamFailureMapper,
    private readonly streamInboxBytes: number,
    private readonly streamOutboxBytesPerStream: number,
    private readonly budget: DownlinkBudget,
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
    this.budget.close()
    const writeFailure = new Error('api gateway: Remote stream socket is closed')
    this.closeWriter(writeFailure)
    const active = [...this.streams.values()]
    for (const stream of active) stream.stop(new Error('Remote stream socket closed'))
    await Promise.all([Promise.allSettled([...this.queuedWrites]), ...active.map(stream => stream.done)])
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
      outbox: new StreamOutboxBudget(this.streamOutboxBytesPerStream),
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
      active.outbox.close()
      const { label, ordinal, started, frames, bytes, firstItemMs, maxWriteMs } = active.metrics
      this.diagnostic.log('ws.stream', this.diagnostic.timedOut ? 'info' : 'debug', {
        stream: label, streamNumber: ordinal, frames, bytes, cumulativeBytes: this.diagnostic.cumulativeBytesWritten,
        firstItemMs, maxWriteMs, durationMs: Math.round(performance.now() - started),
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
      // The uplink inbox is already registered, even if the first downlink pull has to wait.
      if (this.budget.blocked) await this.waitToRead(active)
      active.abort.signal.throwIfAborted()
      const source = await this.open(endpoint, payload, active.inbox, active.abort, {
        maxBytes: this.streamInboxBytes,
        frameOverheadBytes: Buffer.byteLength(JSON.stringify({ type: 'item', streamId, value: null }), 'utf8') - 'null'.length,
      })
      if (this.budget.blocked) await this.waitToRead(active)
      let written: Promise<void> | undefined
      let writeFailure: { readonly error: unknown } | undefined
      for await (const value of source) {
        if (writeFailure !== undefined) throw writeFailure.error
        const queued = await this.send({ type: 'item', streamId, value }, active)
        if (queued === undefined) break
        written = queued.written
        written.catch((error: unknown) => { writeFailure ??= { error } })
        if (this.budget.blocked) await this.waitToRead(active)
        if (active.abort.signal.aborted) break
      }
      if (written !== undefined && !active.abort.signal.aborted) {
        const cancelled = Promise.withResolvers<void>()
        const onCancel = (): void => { cancelled.resolve() }
        active.abort.signal.addEventListener('abort', onCancel, { once: true })
        try {
          await Promise.race([written, cancelled.promise])
        } finally {
          active.abort.signal.removeEventListener('abort', onCancel)
        }
      }
      if (writeFailure !== undefined) throw writeFailure.error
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
      if (remoteErrorOf(reason) !== undefined) await this.sendFailure(streamId, reason, active)
      return
    }
    if (outcome.failed) {
      await this.sendFailure(streamId, outcome.error, active)
      return
    }
    try {
      const queued = await this.send({ type: 'end', streamId }, active)
      await queued?.written
    } catch (error) {
      await this.sendFailure(streamId, error, active)
    }
  }

  private async sendFailure(streamId: string, error: unknown, active: ActiveStream): Promise<void> {
    if (this.socket.readyState !== WebSocket.OPEN) return
    try {
      const queued = await this.send({ type: 'error', streamId, error: this.failure(error) }, active)
      await queued?.written
    } catch {
      // A terminal frame that cannot be encoded or written leaves the
      // logical stream ambiguous, so fail the physical generation.
      this.diagnostic.log('ws.error', 'error', { code: 1011, reason: 'stream-failure' })
      this.socket.close(1011, 'Remote stream failure could not be delivered')
    }
  }

  private async waitToRead(active: ActiveStream): Promise<void> {
    // Readers never reserve capacity while waiting for a potentially idle source.
    do {
      const ready = this.budget.admit(active.abort.signal, () => true)
      this.diagnostic.backpressure(active.metrics)
      if (!await ready) return
      // A previously produced frame can occupy the available space before this reader resumes.
    } while (this.budget.blocked)
  }

  private send(message: RemoteStreamServerMessage, active: ActiveStream): QueuedWrite | Promise<QueuedWrite | undefined> | undefined {
    // A protocol error aborts its source but still owes the Client a terminal frame.
    let signal: AbortSignal | undefined = active.abort.signal
    if (message.type === 'error' && remoteErrorOf(signal.reason) !== undefined) signal = undefined
    let frame: { text: string; bytes: number } | undefined
    const encode = (): { text: string; bytes: number } => {
      if (frame !== undefined) return frame
      try {
        const text = JSON.stringify(message)
        frame = { text, bytes: Buffer.byteLength(text, 'utf8') }
        return frame
      } catch (cause) {
        throw new Error('api gateway: Remote stream item is not JSON serializable', { cause })
      }
    }
    const writeReserved = (reserved: { text: string; bytes: number }): QueuedWrite => {
      const metrics = message.type === 'item' ? active.metrics : undefined
      return { written: this.write(reserved.text, reserved.bytes, signal, metrics, message.type === 'item' ? active.outbox : undefined) }
    }
    if (message.type !== 'item') {
      const reserved = (() => {
        try {
          const text = JSON.stringify(message)
          frame = { text, bytes: Buffer.byteLength(text, 'utf8') }
          return frame
        } catch (cause) {
          throw new Error('api gateway: Remote stream item is not JSON serializable', { cause })
        }
      })()
      const admitted = this.budget.admit(signal, () => {
        if (signal?.aborted || !this.budget.reserve(reserved.bytes)) return
        return writeReserved(reserved)
      })
      if (admitted instanceof Promise) this.diagnostic.backpressure(active.metrics)
      return admitted
    }

    // Once this stream has reached its own bound, wait there before entering the
    // connection FIFO. A sibling stream can continue to use global capacity.
    if (active.outbox.queuedBytes > 0) {
      const streamAdmitted = active.outbox.admit(signal, () => {
        const reserved = encode()
        if (signal?.aborted || !active.outbox.reserve(reserved.bytes)) return
        return reserved
      })
      const admitGlobal = (
        reserved: { text: string; bytes: number } | undefined,
      ): QueuedWrite | Promise<QueuedWrite | undefined> | undefined => {
        if (reserved === undefined) return
        const admitted = this.budget.admit(signal, () => {
          if (signal?.aborted || !this.budget.reserve(reserved.bytes)) return
          return writeReserved(reserved)
        })
        if (admitted instanceof Promise) {
          return admitted.then((queued) => {
            if (queued === undefined) active.outbox.release(reserved.bytes)
            return queued
          })
        }
        if (admitted === undefined) active.outbox.release(reserved.bytes)
        return admitted
      }
      const admitted = streamAdmitted instanceof Promise ? streamAdmitted.then(admitGlobal) : admitGlobal(streamAdmitted)
      if (admitted instanceof Promise) this.diagnostic.backpressure(active.metrics)
      return admitted
    }

    // Keep global FIFO's lazy encoding when the connection itself is full. The
    // per-stream reservation is made inside the same global admission attempt.
    const admitted = this.budget.admit(signal, () => {
      const reserved = encode()
      if (signal?.aborted || !active.outbox.reserve(reserved.bytes)) return
      if (signal?.aborted || !this.budget.reserve(reserved.bytes)) {
        active.outbox.release(reserved.bytes)
        return
      }
      return writeReserved(reserved)
    })
    if (admitted instanceof Promise) this.diagnostic.backpressure(active.metrics)
    return admitted
  }

  private write(
    text: string,
    bytes: number,
    signal: AbortSignal | undefined,
    metrics?: StreamMetrics,
    streamBudget?: StreamOutboxBudget,
  ): Promise<void> {
    this.diagnostic.queued()
    const queuedAt = performance.now()
    if (metrics !== undefined) {
      metrics.firstItemMs ??= Math.round(queuedAt - metrics.started)
      metrics.frames++
      metrics.bytes += bytes
    }
    const written = Promise.withResolvers<void>()
    const delivery = written.promise
    this.pendingWrites.push({ text, bytes, signal, metrics, streamBudget, queuedAt,
      resolve: written.resolve, reject: written.reject })
    this.queuedWrites.add(delivery)
    void delivery.then(() => { this.queuedWrites.delete(delivery) }, () => { this.queuedWrites.delete(delivery) })
    this.drainWrites()
    return delivery
  }

  private drainWrites(): void {
    if (this.writing || this.writerClosed) return
    const index = this.pendingWrites.findIndex(write => write.metrics?.priority === 'control' || write.metrics === undefined)
    const write = this.pendingWrites.splice(index < 0 ? 0 : index, 1)[0]
    if (write === undefined) return
    this.writing = true
    const finish = (): void => {
      this.interruptWrite = undefined
      this.writing = false
      this.budget.release(write.bytes)
      write.streamBudget?.release(write.bytes)
      this.drainWrites()
    }
    if (write.signal?.aborted) {
      write.resolve()
      finish()
      return
    }
    if (this.socket.readyState !== WebSocket.OPEN) {
      write.reject(new Error('api gateway: Remote stream socket is closed'))
      finish()
      return
    }
    this.interruptWrite = write.reject
    try {
      this.socket.send(write.text, { compress: this.compression && write.text.length >= 1024 }, (error) => {
        if (this.interruptWrite !== write.reject) return
        if (error) {
          write.reject(error)
        } else {
          if (write.metrics !== undefined) {
            write.metrics.maxWriteMs = Math.max(
              write.metrics.maxWriteMs,
              Math.round(performance.now() - write.queuedAt),
            )
          }
          this.diagnostic.written(write.bytes)
          write.resolve()
        }
        finish()
      })
    } catch (error) {
      write.reject(error instanceof Error ? error : new Error(String(error)))
      finish()
      return
    }
    // ws includes asynchronous deflate in bufferedAmount. Local write completion cannot confirm peer activity.
    if (this.socket.bufferedAmount > 0) this.diagnostic.markBuffered()
  }

  private closeWriter(error: Error): void {
    if (this.writerClosed) return
    this.writerClosed = true
    this.interruptWrite?.(error)
    for (const write of this.pendingWrites.splice(0)) {
      this.budget.release(write.bytes)
      write.streamBudget?.release(write.bytes)
      write.reject(error)
    }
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
