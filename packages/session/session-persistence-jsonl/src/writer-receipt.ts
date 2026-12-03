/**
 * Writer-lifetime append receipts: proof that one event's exact physical bytes
 * reached durable storage through a specific writer.
 *
 * A receipt is bound before its write — the caller registers the seq and digest
 * it is about to append — and published only after that write resolves, so a
 * failed, rolled-back, or superseded write never yields one. The digest covers
 * the event's encoded record: the same text the writer hands to its encoder,
 * never a re-read of live history, a flush result, or a handle cursor, all of
 * which can report success for a different write.
 *
 * Only events a caller bound ahead of a write are digested, so an ordinary
 * append pays nothing for this book. State is bounded by an entry count, dies
 * with its writer, and cannot be reconstructed after the writer is replaced.
 * @module dsh-session-persistence-jsonl/writer-receipt
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { EncodedEventRecord } from './format.ts'

/**
 * Maximum pending bindings and retained receipts per writer. An internal
 * lifetime bound, not deployment configuration: a receipt is a short-lived
 * in-process handoff, and an evicted one must report absence rather than force
 * the writer to retain unbounded history.
 */
const RECEIPT_MAX_ENTRIES = 8

/** Digest of one event's physical record. */
export type WriterReceiptDigest = string

/** One event a caller intends to append, identified by position and content. */
export interface WriterReceiptBinding {
  /** The log seq this event will occupy. */
  readonly seq: SessionEvent['seq']
  /** Digest of the event's encoded record, from {@link encodeEventRecord}. */
  readonly digest: WriterReceiptDigest
}

/**
 * One registration's identity, fixed when its caller registered it. A write
 * carries the identity it was admitted under, so a registration made after the
 * write was accepted cannot be proven by it.
 */
export interface BindingIdentity {
  /** Identifies this exact registration; a re-bind replaces it with a new token. */
  readonly token: symbol
  /** Digest the registrant expects the event's record to have. */
  readonly digest: WriterReceiptDigest
}

/** A proven receipt: one event's position and the bytes that write persisted. */
interface ProvenReceipt {
  readonly seq: SessionEvent['seq']
  readonly digest: WriterReceiptDigest
}

/**
 * One event's claim on a receipt, taken when its write was admitted. The event
 * carries this identity through queueing, batching, and retry, so a
 * registration made after admission cannot attach itself to an event that was
 * already queued or buffered.
 */
export interface ReceiptClaim {
  /** The event's position. */
  readonly seq: SessionEvent['seq']
  /** The registration in force when this event's write was admitted. */
  readonly identity: BindingIdentity
}

/**
 * One writer's receipt book. The handle owns one for its own lifetime; `seal`
 * ends it, after which it admits bindings and publishes nothing.
 */
export class WriterReceiptBook {
  private readonly pending = new Map<number, BindingIdentity>()
  private readonly proven = new Map<number, ProvenReceipt>()
  private sealed = false

  /**
   * Bind one event's intended position and content before its write starts.
   * Re-binding the same position replaces the earlier registration, so a retry
   * with the same content stays eligible.
   * @param binding - the intended seq and its encoded-record digest.
   * @returns a token that revokes this exact binding; `undefined` once sealed.
   */
  expect(binding: WriterReceiptBinding): symbol | undefined {
    if (this.sealed) return undefined
    const token = Symbol('writer-receipt-binding')
    this.pending.set(binding.seq, { token, digest: binding.digest })
    this.evict(this.pending)
    return token
  }

  /**
   * Drop one binding, so its write can no longer publish a receipt.
   * @param token - the token {@link expect} returned for it.
   */
  revoke(token: symbol): void {
    for (const [seq, identity] of this.pending) {
      if (identity.token === token) this.pending.delete(seq)
    }
  }

  /**
   * Whether this writer published a receipt for exactly this event and still
   * retains it. A read inspects retained receipts only; it never refetches,
   * derives, or reconstructs a proof.
   * @param binding - the seq and digest to test.
   * @returns true while the proven receipt is retained.
   */
  has(binding: WriterReceiptBinding): boolean {
    const proven = this.proven.get(binding.seq)
    return proven !== undefined && proven.digest === binding.digest
  }

  /**
   * Read the registration a seq holds right now, to be carried with the event
   * from the moment its write is admitted. Called synchronously at admission,
   * so a registration made afterwards does not travel with an event already
   * queued or buffered.
   * @param seq - the event's position.
   * @returns the current registration, or `undefined` when nothing is bound.
   */
  claim(seq: SessionEvent['seq']): BindingIdentity | undefined {
    return this.sealed ? undefined : this.pending.get(seq)
  }

  /**
   * Keep only the claims whose own registration is still current. A claim the
   * caller has since rebound or revoked can never be proven, so dropping it
   * before the write keeps it from costing a digest.
   * @param claims - claims carried by the events of one write.
   * @returns those still worth digesting, in their original order.
   */
  current(claims: readonly ReceiptClaim[]): readonly ReceiptClaim[] {
    if (this.sealed) return []
    return claims.filter(claim => this.pending.get(claim.seq)?.token === claim.identity.token)
  }

  /**
   * Publish receipts for the events a completed write persisted. Called by the
   * write path only after its storage write resolved, with digests derived from
   * the exact text it persisted.
   *
   * A claim is proven only while its own registration is still current: an
   * event re-registered after admission is not proven by the write that carried
   * the earlier claim, and a registration made after admission never had a
   * claim to carry.
   * @param records - the batch records, in written order.
   * @param claims - the claims carried by those events at admission.
   */
  settle(records: readonly EncodedEventRecord[], claims: readonly ReceiptClaim[]): void {
    if (this.sealed) return
    const carried = new Map(claims.map(claim => [claim.seq, claim.identity]))
    for (const record of records) {
      const identity = carried.get(record.seq)
      if (identity === undefined || identity.digest !== record.digest) continue
      if (this.pending.get(record.seq)?.token !== identity.token) continue
      this.pending.delete(record.seq)
      this.proven.set(record.seq, Object.freeze({ seq: record.seq, digest: record.digest }))
    }
    this.evict(this.proven)
  }

  /** Seal the book: no further binding, publication, or retained proof. */
  seal(): void {
    this.sealed = true
    this.pending.clear()
    this.proven.clear()
  }

  /** Drop the oldest entries beyond the retention bound. */
  private evict(map: Map<number, unknown>): void {
    for (const seq of map.keys()) {
      if (map.size <= RECEIPT_MAX_ENTRIES) break
      map.delete(seq)
    }
  }
}
