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

/** One binding's identity, fixed when the caller registered it. */
interface BindingIdentity {
  /** Identifies this exact registration; a re-bind replaces it with a new token. */
  readonly token: symbol
  readonly digest: WriterReceiptDigest
}

/**
 * The bindings that existed when one write started. The write digests only
 * these seqs, so an unbound batch costs nothing, and it proves only bindings
 * still current when the write resolves.
 */
export interface WriterReceiptBatch {
  /** Seqs bound before this write started; only these are digested. */
  readonly seqs: ReadonlySet<number>
  /** The registration each seq had before this write started. */
  readonly identities: ReadonlyMap<number, BindingIdentity>
}

/** A proven receipt: one event's position and the bytes that write persisted. */
interface ProvenReceipt {
  readonly seq: SessionEvent['seq']
  readonly digest: WriterReceiptDigest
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
   * Freeze the bindings one write inherits, before its encoding starts.
   * @returns the seqs to digest and the registration each one had; empty when
   *   nothing is bound, so an unbound write digests no event.
   */
  beginWrite(): WriterReceiptBatch {
    if (this.sealed) return { seqs: new Set(), identities: new Map() }
    return {
      seqs: new Set(this.pending.keys()),
      identities: new Map(this.pending),
    }
  }

  /**
   * Publish receipts for the events a completed write persisted. Called by the
   * write path only after its storage write resolved, with digests derived from
   * the exact text it persisted.
   *
   * A binding the caller replaced while this write was in flight is not proven
   * here: the receipt belongs to the registration that preceded the write, and
   * a binding made after it cannot claim bytes written before it existed.
   * @param records - the batch records, in written order.
   * @param batch - the snapshot {@link beginWrite} returned for this write.
   */
  settle(records: readonly EncodedEventRecord[], batch: WriterReceiptBatch): void {
    if (this.sealed) return
    for (const record of records) {
      const identity = batch.identities.get(record.seq)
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
