/**
 * The JSONL provider's session storage runtime: its concrete write/read
 * handle with a per-handle mutation chain and a routed live write-behind
 * buffer, the in-process bookkeeping that enforces one active writer per
 * session id, and the backend's live event routing and teardown. Deliberately
 * provider-local: the persistence seam exposes only the service and handle
 * contracts, and the shared contract suites pin equivalent observable
 * behavior across providers.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { errorChain } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import {
  assertContiguous,
  SessionAlreadyExistsError,
  materializeAppendBatch,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionPersistenceNotFoundError,
  type SessionPersistenceRevision,
  SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess,
  SessionHandle,
  SessionHandleAppendOptions,
  SessionHandleFlushOptions,
  SessionHandleReadOptions,
  SessionHandleReadResult,
} from '@deepseek-ai/dsh-session-persistence'
import type { SessionWriteLease } from './lease.ts'
import { WriterReceiptBook, type ReceiptClaim, type WriterReceiptBinding } from './writer-receipt.ts'
import { encodeEventRecord, type EncodedEventRecord } from './format.ts'

/** Records a completed storage write proves for the seqs its caller asked about. */
export type PersistedEventRecords = readonly EncodedEventRecord[]

/**
 * Shared request for "no digests", so a write with no receipt claim allocates
 * no per-call set. Never mutated.
 */
const EMPTY_DIGESTS: ReadonlySet<number> = new Set()
/** Maximum intentional wait before a routed live session batch starts writing. */
export const LIVE_WRITE_BATCH_MAX_DELAY_MS = 200

/** The file-storage primitives the handle drives on its owning service. */
export interface JsonlHandleStorage {
  /**
   * Append encoded lines; `isMaterialized` selects create-vs-extend publication.
   * @param header - the session's stored header.
   * @param events - the validated contiguous batch, in seq order.
   * @param isMaterialized - whether the session already has a durable artifact.
   * @param inheritedEventCount - the exact fork-inherited prefix length written into a materializing header line.
   * @param digestSeqs - seqs to digest; every other event is persisted without one.
   * @returns records whose digests cover the bytes this write persisted, for `digestSeqs` only.
   */
  persistBatch(
    header: SessionHeader,
    events: readonly SessionEvent[],
    isMaterialized: boolean,
    inheritedEventCount: SessionLogOffset,
    digestSeqs: ReadonlySet<number>,
  ): Promise<PersistedEventRecords>
  /** Materialize the header-only artifact for an explicitly flushed empty session. */
  persistHeader(header: SessionHeader, inheritedEventCount: SessionLogOffset): Promise<void>
  /** Truncate a torn physical tail before the first new append lands. */
  truncateTornTail(header: SessionHeader, truncateTo: number): Promise<void>
  /** Resolve the current-generation artifact path, or `undefined` when absent. */
  resolveCurrentLog(id: SessionId, signal?: AbortSignal): Promise<string | undefined>
  /** Read and validate the stored log at `path`, including its established event aliasing state. */
  readStoredLog(path: string, expectedId: SessionId, signal?: AbortSignal): Promise<SessionHandleReadResult>
  /** Whether the id is still a created-but-unmaterialized session here. */
  hasPendingSession(id: SessionId): boolean
  /** Acquire the session's cross-process write lock in its artifact directory. */
  acquireWriteLease(header: SessionHeader): Promise<SessionWriteLease>
  /** Drop the handle's bookkeeping on close. */
  releaseHandle(handle: JsonlSessionHandle, materialized: boolean): void
}

/** Mutable per-handle log state; a write handle is its session's single mutator. */
export interface StorageHandleState {
  /** The stored next-seq (the logical end this handle knows). */
  cursor: number
  /** Whether the session has a durable artifact yet. */
  materialized: boolean
  /** Torn-tail truncation point, consumed by the first new append. */
  tornTruncateTo?: number | undefined
  /** Complete events recovered from the torn final frame; the first mutation rewrites them durably. */
  recoveredTail?: SessionEvent[] | undefined
  /** Exact fork-inherited prefix length stored with the log; `0` when unseeded. */
  inheritedEventCount: SessionLogOffset
  /** The validated stored prefix from a write open, served to reads until the first append. */
  primed?: SessionHandleReadResult | undefined
}

/**
 * The JSONL session handle. Mutations serialize on a per-handle promise
 * chain; reads re-scan the artifact on demand and never observe a shorter log
 * than a prior read on this handle. Routed live events buffer in a bounded
 * window and drain through the same chain as explicit appends.
 */
export class JsonlSessionHandle implements SessionHandle {
  private chain: Promise<unknown> = Promise.resolve()
  private closing: Promise<void> | undefined
  private observedLength = 0
  /**
   * Routed live events awaiting their batching deadline (persistence-owned
   * copies), each carrying the receipt claim taken when it was routed. Carrying
   * the claim here is what stops a later registration from claiming an event
   * that was already buffered.
   */
  private buffered: { event: SessionEvent; claim: ReceiptClaim | undefined }[] = []
  private batchTimer: ReturnType<typeof setTimeout> | undefined
  /** Set when a drain failed; the automatic timer stays quiet until the next drain. */
  private drainPaused = false
  private draining: Promise<void> | undefined
  /** This writer's append receipts; sealed on close so no late write publishes one. */
  private readonly receipts = new WriterReceiptBook()

  constructor(
    private readonly storage: JsonlHandleStorage,
    readonly id: SessionId,
    readonly header: SessionHeader,
    readonly access: SessionAccess,
    private readonly state: StorageHandleState,
    /** The cross-process write lock; a create handle acquires it lazily at first materialization. */
    private lease?: SessionWriteLease,
  ) {}

  /** Exact fork-inherited prefix length stored with this session's log. */
  get inheritedEventCount(): SessionLogOffset {
    return this.state.inheritedEventCount
  }

  /** Completion of an already-started close, including its final durability drain. */
  get closeCompletion(): Promise<void> | undefined { return this.closing }

  /**
   * Read a slice of the valid contiguous logical log; see the seam contract.
   * @param offset - first logical seq to include (default 0).
   * @param length - maximum events returned (default: the rest).
   * @param options - optional cancellation.
   * @returns a slice carrying the aliasing state established by its producer.
   */
  async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    // Closed-handle refusal precedes argument validation: a closed handle
    // rejects SessionHandleClosedError regardless of the arguments.
    this.assertOpen('read')
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new TypeError(`read offset must be a non-negative safe integer, got ${String(offset)}`)
    }
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new TypeError(`read length must be a non-negative safe integer, got ${String(length)}`)
    }
    options?.signal?.throwIfAborted()
    let result: SessionHandleReadResult
    const primed = this.state.primed
    if (primed !== undefined) {
      if (this.access === 'write') {
        result = this.readPrimed(primed, offset, length)
      } else {
        const currentPath = await this.storage.resolveCurrentLog(this.id, options?.signal)
        if (currentPath === undefined) {
          result = this.readPrimed(primed, offset, length)
        } else {
          this.state.primed = undefined
          result = await this.readCurrent(currentPath, offset, length, options?.signal)
        }
      }
    } else if (this.access === 'write' && !this.state.materialized) {
      result = { eventState: 'detached', events: [] }
    } else {
      const currentPath = await this.storage.resolveCurrentLog(this.id, options?.signal)
      if (currentPath !== undefined) {
        result = await this.readCurrent(currentPath, offset, length, options?.signal)
      } else if (this.storage.hasPendingSession(this.id)) {
        result = { eventState: 'detached', events: [] }
      } else {
        throw new SessionPersistenceNotFoundError(this.id)
      }
    }
    return result
  }

  /** Read one slice from the prepared historical prefix retained by this handle. */
  private readPrimed(source: SessionHandleReadResult, offset: number, length: number): SessionHandleReadResult {
    this.observedLength = Math.max(this.observedLength, source.events.length)
    return { eventState: source.eventState, events: source.events.slice(offset, offset + length) }
  }

  /** Read one current physical generation and enforce this handle's monotonic view. */
  private async readCurrent(
    path: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<SessionHandleReadResult> {
    const source = await this.storage.readStoredLog(path, this.id, signal)
    if (source.events.length < this.observedLength) {
      throw new Error(`session "${this.id}": stored log shrank below a previously observed prefix (${source.events.length} < ${this.observedLength})`)
    }
    this.observedLength = source.events.length
    return {
      eventState: source.eventState,
      events: source.events.slice(offset, offset + length),
    }
  }

  /**
   * Durably append a contiguous batch; see the seam contract.
   * @param events - the contiguous batch in seq order.
   * @param options - optional cancellation observed before the write starts.
   */
  async append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    this.assertOpen('append')
    // Validate and deep-snapshot the batch HERE, before queueing behind the
    // chain, so the checked value is exactly the value persisted.
    const batch = materializeAppendBatch(events)
    // Take each event's claim HERE, in the same synchronous step that admits
    // the batch: the append has not queued, no lease is awaited, nothing is on
    // disk. A registration made after this point cannot claim these events.
    const claims = this.claimsFor(batch)
    return this.run('append', async () => {
      options?.signal?.throwIfAborted()
      await this.persistContiguous(batch, claims)
    })
  }

  /**
   * Bind one event's intended position and content to this writer before its
   * write starts. Only a later successful write of that exact event in this
   * writer's lifetime publishes the corresponding receipt.
   * @param binding - the intended seq and the digest {@link encodeEventRecord}
   *   derived for the event the caller is about to append.
   * @returns a token for {@link revokeWriterReceipt}; `undefined` when this
   *   writer is closed or read-only and can never publish a receipt.
   */
  expectWriterReceipt(binding: WriterReceiptBinding): symbol | undefined {
    if (this.access !== 'write') return undefined
    // The book refuses too once close sealed it, so a writer past its close
    // start admits nothing even while its last write is still in flight.
    return this.receipts.expect(Object.freeze({ seq: binding.seq, digest: binding.digest }))
  }

  /**
   * Drop one outstanding receipt binding, so its write publishes nothing.
   * @param token - the token {@link expectWriterReceipt} returned.
   */
  revokeWriterReceipt(token: symbol): void {
    this.receipts.revoke(token)
  }

  /**
   * Whether this writer published a receipt for exactly this event and still
   * retains it. A miss is permanent for that write: the answer is read from
   * retained receipts only, never derived from a cursor, live history, or a
   * flush result.
   * @param binding - the seq and digest to test.
   * @returns true while the proven receipt is retained by this writer.
   */
  hasWriterReceipt(binding: WriterReceiptBinding): boolean {
    return this.receipts.has(binding)
  }

  /**
   * Durability barrier; materializes the artifact when nothing has been
   * appended yet, so an explicitly flushed empty session survives this process.
   * @param options - optional cancellation observed before the barrier starts.
   */
  flush(options?: SessionHandleFlushOptions): Promise<void> {
    return this.run('flush', async () => {
      options?.signal?.throwIfAborted()
      if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'flush')
      if (this.state.materialized) return // appends are durable on resolution
      await this.ensureLease()
      await this.storage.persistHeader(this.header, this.state.inheritedEventCount)
      this.state.materialized = true
    })
  }

  /**
   * Release the handle; see the seam contract. Idempotent and uncancellable.
   * A write handle first drains its routed live buffer through the still-open
   * storage, so backend teardown loses nothing regardless of which fiber
   * unwinds first; a drain or lock-release failure still frees the in-process
   * claim, then rejects — both failures together reject as one
   * `AggregateError`.
   * @returns settlement of the release.
   */
  close(): Promise<void> {
    return this.closing ??= (async () => {
      // Seal first: a write still in flight during close must not publish a
      // receipt for a writer that no longer exists when its caller looks.
      this.receipts.seal()
      let drainFailure: unknown
      // Producers on other fibers may still publish while close waits for
      // in-flight mutations (root disposal is concurrent), so drain again
      // until a full pass leaves the routed buffer empty. The chain never
      // rejects because run() swallows each operation's rejection after its
      // caller observed it.
      for (;;) {
        try {
          await this.drainLive()
        } catch (error: unknown) {
          drainFailure = error
          break
        }
        await this.chain
        if (this.buffered.length === 0) break
      }
      // After a drain failure the chain may still hold in-flight mutations.
      await this.chain
      // Free the in-process claim no matter how the kernel-lock release
      // fares: a skipped releaseHandle would wedge the id in this process
      // behind a lock the kernel may already have dropped.
      const failures: Error[] = []
      if (drainFailure !== undefined) {
        failures.push(drainFailure instanceof Error ? drainFailure : new Error(errorChain(drainFailure)))
      }
      try {
        await this.lease?.release()
      } catch (releaseFailure: unknown) {
        /* v8 ignore next -- lock releases reject with Error */
        failures.push(releaseFailure instanceof Error ? releaseFailure : new Error(errorChain(releaseFailure)))
      }
      this.storage.releaseHandle(this, this.state.materialized)
      if (failures.length > 1) throw new AggregateError(failures, `session "${this.id}": close failed to drain and to release its write lock`)
      if (failures[0] !== undefined) throw failures[0]
    })()
  }

  /** `await using` support: delegates to {@link close}. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  /**
   * Buffer one published live session event and arm the bounded batching
   * window when it is idle. The routing installer is the only caller.
   * @param event - the live event, retained as a persistence-owned copy.
   * @param reportBackgroundFailure - observes a deadline-driven drain failure
   *   (the events stay buffered; the next {@link drainLive} retries loudly).
   */
  enqueueLive(event: SessionEvent, reportBackgroundFailure: (error: unknown) => void): void {
    // The claim is read as the event enters the buffer, so a registration made
    // while it waits there cannot attach itself to these bytes.
    this.buffered.push({ event: structuredClone(event), claim: this.claimFor(event.seq) })
    if (this.batchTimer !== undefined || this.drainPaused) return
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined
      this.drainLive().catch(reportBackgroundFailure)
    }, LIVE_WRITE_BATCH_MAX_DELAY_MS)
  }

  /**
   * Durably drain the routed live buffer through the mutation chain;
   * concurrent callers join one drain, and a failure retains the batch in
   * order so `session/flush` can retry and reject loudly.
   */
  drainLive(): Promise<void> {
    return this.draining ??= this.drainBuffered().finally(() => {
      this.draining = undefined
    })
  }

  private async drainBuffered(): Promise<void> {
    if (this.batchTimer !== undefined) {
      clearTimeout(this.batchTimer)
      this.batchTimer = undefined
    }
    this.drainPaused = false
    while (this.buffered.length > 0) {
      // Capture inside the chained turn so events landing while an earlier
      // batch writes coalesce into the next one, in order.
      await this.enqueueChain(async () => {
        // Only this single-flight drain splices the buffer, so the batch the
        // while-guard saw is still here when the chained turn runs.
        const spliced = this.buffered.splice(0)
        try {
          // Snapshot inside the try: a validation refusal must restore the
          // spliced events, exactly like a failed write does, so a malformed
          // event cannot silently vanish from the route.
          const batch = materializeAppendBatch(spliced.map(entry => entry.event))
          await this.persistContiguous(batch, spliced.map(entry => entry.claim))
        } catch (error: unknown) {
          // The retained events keep the claims they were admitted with, so a
          // retry proves them only if those registrations are still current.
          this.buffered = spliced.concat(this.buffered)
          this.drainPaused = true
          throw error
        }
      })
    }
  }

  /**
   * The shared durable-append body: contiguity, ownership, torn-tail repair,
   * storage write, state advance.
   * @param batch - the validated contiguous batch, in seq order.
   * @param claims - one entry per batch event: the receipt claim that event
   *   carried when its write was admitted, or `undefined` when nothing was
   *   bound for it then.
   */
  private async persistContiguous(
    batch: readonly SessionEvent[],
    claims: readonly (ReceiptClaim | undefined)[],
  ): Promise<void> {
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'append')
    if (batch.length === 0) return
    await this.ensureLease()
    assertContiguous(this.id, batch, this.state.cursor)
    // Commit any pending torn-tail repair first, clearing each step's state
    // only once it lands so a failed step retries on the next mutation:
    // truncate the torn bytes, then durably rewrite the complete events
    // recovered from them (already counted in the primed cursor).
    if (this.state.tornTruncateTo !== undefined) {
      await this.storage.truncateTornTail(this.header, this.state.tornTruncateTo)
      this.state.tornTruncateTo = undefined
    }
    if (this.state.recoveredTail !== undefined) {
      if (this.state.recoveredTail.length > 0) {
        // Recovered bytes carry no receipt: they were written by an earlier,
        // possibly different writer, so this write cannot vouch for them.
        await this.storage.persistBatch(
          this.header, this.state.recoveredTail, this.state.materialized, this.state.inheritedEventCount, EMPTY_DIGESTS,
        )
      }
      this.state.recoveredTail = undefined
    }
    // Digest only claims still current at write time; an unbound batch hashes
    // nothing. Claims were taken at admission, so a late registration is absent
    // by construction, and dropping a rebound or revoked one here keeps it from
    // costing a digest it could never earn.
    const carried = this.receipts.current(claims.filter((claim): claim is ReceiptClaim => claim !== undefined))
    const digestSeqs = carried.length === 0 ? EMPTY_DIGESTS : new Set(carried.map(claim => claim.seq))
    const records = await this.storage.persistBatch(
      this.header, batch, this.state.materialized, this.state.inheritedEventCount, digestSeqs,
    )
    // Publish only after the storage write resolved: the digests cover the
    // exact text that write persisted, so a failed, rolled-back, or superseded
    // write never produces a receipt.
    this.receipts.settle(records, carried)
    this.state.materialized = true
    this.state.cursor += batch.length
    this.state.primed = undefined
    this.observedLength = this.state.cursor
  }

  /**
   * Hold the cross-process write lock before this session's first durable
   * write. An open write handle holds it from construction; a create handle
   * acquires it here — immediately before the first log bytes publish — and
   * keeps it through close even when materialization then fails, so a
   * materializing session stays exclusively owned across retries.
   */
  private async ensureLease(): Promise<void> {
    this.lease ??= await this.storage.acquireWriteLease(this.header)
  }

  /** Read each event's current claim, one entry per event in batch order. */
  private claimsFor(batch: readonly SessionEvent[]): (ReceiptClaim | undefined)[] {
    return batch.map(event => this.claimFor(event.seq))
  }

  /** Pair one seq with the registration it holds now, or `undefined` when unbound. */
  private claimFor(seq: SessionEvent['seq']): ReceiptClaim | undefined {
    const identity = this.receipts.claim(seq)
    return identity === undefined ? undefined : { seq, identity }
  }

  /** Serialize one operation onto the chain without the closed-handle refusal (drain-from-close). */
  private enqueueChain(op: () => Promise<void>): Promise<void> {
    const next = this.chain.then(op)
    this.chain = next.catch(() => {})
    return next
  }

  /** Serialize one public mutating operation onto this handle's chain. */
  private async run(operation: string, op: () => Promise<void>): Promise<void> {
    this.assertOpen(operation)
    return this.enqueueChain(async () => {
      this.assertOpen(operation)
      return op()
    })
  }

  private assertOpen(operation: string): void {
    if (this.closing !== undefined) throw new SessionHandleClosedError(this.id, operation)
  }
}

/** One created-but-unmaterialized session tracked in this process only. */
export interface PendingSession {
  readonly header: SessionHeader
  readonly revision: SessionPersistenceRevision
  /** Exact fork-inherited prefix length supplied at create. */
  readonly inheritedEventCount: SessionLogOffset
}

/**
 * The JSONL backend's in-process bookkeeping: the single active writer per
 * session id (doubling as the live event router), the open-handle set the
 * teardown sweep closes, and the created-but-unmaterialized sessions this
 * process can already observe.
 */
export class JsonlBackendTracker {
  /** Every open handle; teardown closes what remains. */
  readonly openHandles = new Set<SessionHandle>()
  /** `null` marks a claim whose handle is still being constructed. */
  private readonly writers = new Map<SessionId, JsonlSessionHandle | null>()
  private readonly pending = new Map<SessionId, PendingSession>()
  private counter = 0
  private readonly liveReceiptRequests = new WeakMap<Session, { seq: number; accept(binding: WriterReceiptBinding): void }>()

  /**
   * Append synchronously through the live Session, then verify the same writer persisted the returned event.
   * @param session - live Session held exclusively for maintenance by the caller.
   * @param append - commit one event synchronously and return it.
   * @returns true only if the active writer confirms this event's record.
   */
  async appendWithReceipt(session: Session, append: () => SessionEvent): Promise<boolean> {
    const writer = this.writers.get(session.id)
    if (writer == null || writer.closeCompletion !== undefined || this.liveReceiptRequests.has(session)) return false
    let token: symbol | undefined
    let binding: WriterReceiptBinding | undefined
    const seq = Number(session.seq)
    try {
      this.liveReceiptRequests.set(session, { seq, accept: (received) => {
        if (token !== undefined || this.writers.get(session.id) !== writer) return
        token = writer.expectWriterReceipt(received)
        if (token !== undefined) binding = received
      } })
      let event: SessionEvent
      try { event = append() }
      finally { this.liveReceiptRequests.delete(session) }
      if (binding === undefined || binding.seq !== event.seq
        || binding.digest !== encodeEventRecord(structuredClone(event)).digest) return false
      await writer.drainLive()
      return this.writers.get(session.id) === writer && writer.hasWriterReceipt(binding)
    } finally {
      if (token !== undefined) writer.revokeWriterReceipt(token)
    }
  }

  /** @param name - backend label used in in-memory revision tokens and teardown errors. */
  constructor(private readonly name: string) {}

  /**
   * Claim write ownership and record the created session as pending, making
   * it observable to this process before it materializes. Before
   * materialization this registration is the only guard — session ids do not
   * collide across processes, and no durable artifact exists for another
   * process to open; the handle takes the cross-process lock at its first
   * materializing write.
   * @param header - the validated detached header.
   * @param inheritedEventCount - the exact fork-inherited prefix length.
   * @throws {SessionAlreadyExistsError} when a concurrent create or an open
   *   write handle holds the id — for create, the duplicate is the fact.
   */
  registerCreated(header: SessionHeader, inheritedEventCount: SessionLogOffset): void {
    if (this.writers.has(header.id)) throw new SessionAlreadyExistsError(header.id)
    this.writers.set(header.id, null)
    this.pending.set(header.id, {
      header,
      revision: brandString<SessionPersistenceRevision>(`memory:${this.name}:${++this.counter}`),
      inheritedEventCount,
    })
  }

  /**
   * Claim write ownership for an existing session.
   * @param id - the session to claim.
   * @throws {SessionAlreadyOwnedError} when an active write handle exists.
   */
  claimWrite(id: SessionId): void {
    if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id)
    this.writers.set(id, null)
  }

  /**
   * Roll a failed write open back.
   * @param id - the session whose claim is dropped.
   */
  releaseClaim(id: SessionId): void {
    this.writers.delete(id)
  }

  /**
   * The pending entry for a created-but-unmaterialized session, if any.
   * @param id - the session to look up.
   * @returns the pending header and in-memory revision.
   */
  pendingOf(id: SessionId): PendingSession | undefined {
    return this.pending.get(id)
  }

  /**
   * Whether this process still tracks a created-but-unmaterialized session.
   * @param id - the session to test.
   * @returns true while the pending entry exists.
   */
  hasPending(id: SessionId): boolean {
    return this.pending.has(id)
  }

  /**
   * Join an already-started writer close before reading its stored history.
   * @param id - Session whose writer may still be draining.
   * @returns completion of that writer's close, or undefined when no close is active.
   */
  closeCompletion(id: SessionId): Promise<void> | undefined {
    return this.writers.get(id)?.closeCompletion
  }

  /**
   * Iterate the pending sessions for listing.
   * @returns the pending entries, keyed by session id.
   */
  pendingEntries(): IterableIterator<[SessionId, PendingSession]> {
    return this.pending.entries()
  }

  /**
   * Drop a pending entry once the session materialized durably.
   * @param id - the session that reached durable storage.
   */
  materialized(id: SessionId): void {
    this.pending.delete(id)
  }

  /**
   * Track one open handle for teardown and, for a write handle, bind it as
   * the session's live event route.
   * @param handle - the just-constructed handle.
   * @returns the same handle, for construction-site chaining.
   */
  adopt(handle: JsonlSessionHandle): JsonlSessionHandle {
    this.openHandles.add(handle)
    if (handle.access === 'write') this.writers.set(handle.id, handle)
    return handle
  }

  /**
   * Release one handle's bookkeeping on close. A write handle drops its
   * ownership claim; a creator that never materialized leaves nothing behind —
   * the session never existed.
   * @param handle - the closing handle.
   * @param materialized - whether the session reached durable storage.
   */
  release(handle: JsonlSessionHandle, materialized: boolean): void {
    this.openHandles.delete(handle)
    if (handle.access !== 'write') return
    this.writers.delete(handle.id)
    if (!materialized) this.pending.delete(handle.id)
  }

  /**
   * Drain and flush every active write handle — the service-wide durability
   * barrier behind `SessionPersistence.flush`.
   * @throws {AggregateError} naming each session whose flush failed; the
   *   remaining handles still flush.
   */
  async flushAll(): Promise<void> {
    const errors: unknown[] = []
    for (const writer of [...this.writers.values()]) {
      if (writer === null) continue // a claim mid-construction routes nothing yet
      try {
        await writer.drainLive()
        await writer.flush()
      } catch (error: unknown) {
        // A handle closed during the sweep counts as flushed: close itself
        // drained the routed buffer durably before refusing this flush.
        if (error instanceof SessionHandleClosedError) continue
        errors.push(error)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, `${this.name} flush failed`)
  }

  /**
   * Install the backend's live session routing and teardown. Persistence
   * enforces one active write handle per id, so the listeners route published
   * sessions' events by id; the teardown effect closes every open handle —
   * close drains the routed buffer — and aggregates failures. This provider
   * owns no separate storage connection, so closing handles is the complete
   * teardown. The returned effect removes listeners before closing handles.
   * @param ctx - the backend's resource-owning context.
   * @returns the disposer to run after persistence consumers finish unloading.
   */
  install(ctx: Context): () => Promise<void> {
    const { writers, openHandles, name, liveReceiptRequests } = this
    return ctx.effect(function* () {
      yield async () => {
        const errors: unknown[] = []
        for (const handle of [...openHandles]) {
          try {
            await handle.close()
          } catch (error: unknown) {
            errors.push(error)
          }
        }
        if (errors.length > 0) throw new AggregateError(errors, `${name} dispose failed`)
      }
      yield ctx.on('session/event', (session: Session, event) => {
        const writer = writers.get(session.id)
        if (writer == null) return
        const request = liveReceiptRequests.get(session)
        if (request?.seq === event.seq) {
          try { request.accept(encodeEventRecord(structuredClone(event))) }
          catch (error: unknown) { ctx.logger.warn(`session-persistence: could not bind a live write receipt: ${String(error)}`) }
        }
        writer.enqueueLive(event, (error) => {
          ctx.logger.warn(`session-persistence: background write for session "${session.id}" failed (buffered events retained): ${String(error)}`)
        })
      })
      yield ctx.on('session/flush', (session: Session) => {
        const writer = writers.get(session.id)
        if (writer === null || writer === undefined) return undefined
        return (async () => {
          await writer.drainLive()
          await writer.flush()
        })()
      })
      yield ctx.on('session/disposed', (session: Session) => {
        const writer = writers.get(session.id)
        if (writer === null || writer === undefined) return
        writer.close().catch((error: unknown) => {
          ctx.logger.warn(`session-persistence: final drain for session "${session.id}" failed: ${String(error)}`)
        })
      })
    }, `${this.name} live routing and open handles`)
  }
}
