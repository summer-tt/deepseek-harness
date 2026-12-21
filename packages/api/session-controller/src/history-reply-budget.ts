/**
 * Byte budget shared by the private Host range read and the Desktop history cache.
 *
 * One exact range crosses as two replies: the private Host's attested receipt, and
 * the Desktop's own seek answer. They carry the same records under different envelope
 * fields, so the ceiling is applied to the wider of the two envelopes built from the
 * *actual* metadata of the read being measured. A synthetic reserve cannot stand in for
 * that: a real header may carry a cwd far longer than any fixed allowance, so the reply
 * would pass one side and still be refused by the other.
 *
 * Record accounting reuses `fitsHistoryJson`, the iterative bound the Host already
 * applies to history responses. It prices array elements without their numeric indices,
 * which JSON never writes, and checks each value before allocating its JSON.
 */

import type { HistoryPrefix, SessionWireHeader } from './types.ts'

/** Number of sequence offsets in one Desktop logical page. */
const PAGE_SIZE = 256

/**
 * Maximum sequence offsets one exact seek may name.
 *
 * One logical page is the widest window a deep anchor needs within a single step,
 * and holding the seek to the same size as an aligned page keeps every answer inside
 * what one aligned retention request already covers.
 */
export const DESKTOP_HISTORY_SEEK_RECORDS = PAGE_SIZE

/**
 * Maximum encoded bytes for one exact seek answer, envelope included.
 *
 * This is the same ceiling the private Host already applies to one attested range
 * response, so a retained window and a freshly read one accept and refuse the same
 * windows. It stays far below the older-page checkout budget, which would let several
 * individually valid retention ranges compose into a window the Host refuses.
 */
export const DESKTOP_HISTORY_SEEK_BYTES = 256 * 1024

/** Maximum UTF-8 JSON bytes to reassemble for one physical Desktop page. */
export const DESKTOP_HISTORY_PAGE_BYTES = 32 * 1024 * 1024

/**
 * The metadata every seek reply is built from.
 *
 * Both sides construct their envelope from these exact values, so neither prices a
 * different header, generation or cursor than the one it will actually send.
 */
export interface SeekReplyMetadata extends HistoryPrefix {
  readonly header: SessionWireHeader
  readonly version: string
  readonly cursor: number
  readonly liveCursor: number
  /** Inclusive first offset of the answer. */
  readonly startSeq: number
  /** Exclusive last offset of the answer. */
  readonly endSeq: number
}

/**
 * Build the private Host's attested range envelope from this read's metadata.
 *
 * The request id is the largest one a reply could be correlated with, because the
 * caller assigns it and this side must not under-price the field carrying it.
 * @param metadata Exact metadata of the reply about to be sent.
 * @returns The envelope the Host reply travels under, with an empty record list.
 */
export function hostReplyEnvelope(metadata: SeekReplyMetadata): unknown {
  return {
    version: metadata.version,
    ...(metadata.previousHistoryVersion === undefined ? {} : {
      previousHistoryVersion: metadata.previousHistoryVersion, unchangedBeforeSeq: metadata.unchangedBeforeSeq,
    }),
    cursor: metadata.cursor,
    liveCursor: metadata.liveCursor,
    header: metadata.header,
    type: 'history-version',
    requestId: Number.MAX_SAFE_INTEGER,
    records: [],
  }
}

/**
 * Build the Desktop seek answer envelope from the same metadata.
 * @param metadata Exact metadata of the reply about to be sent.
 * @returns The envelope the Desktop seek answer travels under.
 */
export function desktopSeekEnvelope(metadata: SeekReplyMetadata): unknown {
  return {
    header: metadata.header,
    entries: [],
    startSeq: metadata.startSeq,
    endSeq: metadata.endSeq,
    historyVersion: metadata.version,
  }
}

/**
 * The wider of the two envelopes one reply could travel under.
 *
 * Both shapes are built from the same metadata so the paths price the same bytes. With
 * the current field sets the Host reply is always the wider one, so this `max` is not a
 * branch that decides today's outcomes: it is what keeps the two sides in agreement if
 * either reply later grows or sheds a field. Treating it as load-bearing would overstate
 * what the boundary tests prove.
 * @param metadata Exact metadata of the reply being measured.
 * @returns The envelope to measure against the ceiling.
 */
export function seekEnvelope(metadata: SeekReplyMetadata): unknown {
  const { host, desktop } = seekEnvelopeWidths(metadata)
  return host.bytes >= desktop.bytes ? host.envelope : desktop.envelope
}

/**
 * Encode each reply envelope once and report its exact UTF-8 width.
 *
 * Both shapes are priced here, in UTF-8 rather than UTF-16 code units, and the wider one
 * is what the ceiling applies to. A shape is never encoded twice: callers that need the
 * width take it from this result instead of serializing the value again.
 * @param metadata Exact metadata of the reply being measured.
 * @returns Both envelopes with their encoded widths.
 */
export function seekEnvelopeWidths(metadata: SeekReplyMetadata): {
  readonly host: { readonly envelope: unknown; readonly bytes: number }
  readonly desktop: { readonly envelope: unknown; readonly bytes: number }
} {
  const hostEnvelope = hostReplyEnvelope(metadata)
  const desktopEnvelope = desktopSeekEnvelope(metadata)
  // Each envelope is bounded before it is encoded: a header carries caller-supplied strings
  // with no length limit of their own, so allocating its JSON first could cost far more than
  // the budget this function exists to enforce.
  return {
    host: { envelope: hostEnvelope, bytes: boundedBytes(hostEnvelope) },
    desktop: { envelope: desktopEnvelope, bytes: boundedBytes(desktopEnvelope) },
  }
}

/**
 * Measure one value, refusing to encode it once it is already past the budget.
 *
 * A value that cannot fit is reported as one byte more than the ceiling, which every
 * caller compares against; the point is that its JSON is never allocated at all.
 * @param value Value to measure.
 * @returns Its UTF-8 length, or one past the ceiling when it certainly exceeds it.
 */
function boundedBytes(value: unknown): number {
  if (!withinBudget(value, DESKTOP_HISTORY_SEEK_BYTES)) return DESKTOP_HISTORY_SEEK_BYTES + 1
  return byteLength(value)
}

/**
 * Measure one reply against the shared ceiling, exactly as it will cross a wire.
 *
 * The wider envelope is priced first and refused alone if it already exceeds the budget,
 * before any record is encoded. Record bodies keep the iterative lower bound, so an
 * oversized value is never serialized just to learn that it does not fit.
 * @param metadata Exact metadata of the reply.
 * @param records Records that reply carries.
 * @returns Whether the widest envelope plus every record stays within the ceiling.
 */
export function fitsHistoryReply(metadata: SeekReplyMetadata, records: readonly unknown[]): boolean {
  const { host, desktop } = seekEnvelopeWidths(metadata)
  const separators = records.length === 0 ? 0 : records.length - 1
  // The envelope is already measured exactly, so only the records need a lower bound.
  let remaining = DESKTOP_HISTORY_SEEK_BYTES - Math.max(host.bytes, desktop.bytes) - separators
  if (remaining < 0) return false
  for (const record of records) {
    if (!withinBudget(record, remaining)) return false
    remaining -= byteLength(record)
    if (remaining < 0) return false
  }
  return true
}

/**
 * Bound the serialization work of one value before allocating its JSON.
 *
 * This mirrors the iterative bound the Host already applies to history responses:
 * strings cost their length plus quotes, every other leaf costs a byte, and objects
 * also pay for their property names. Array elements are visited without their numeric
 * indices, which JSON never writes - charging them would reject a legitimate large
 * array payload.
 * @param value Value to bound.
 * @param remaining Budget available for this value.
 * @returns Whether the value can still fit.
 */
function withinBudget(value: unknown, remaining: number): boolean {
  const ancestors: Iterator<unknown, void>[] = []
  let budget = remaining
  let current = value
  for (;;) {
    budget -= typeof current === 'string' ? current.length + 2 : 1
    if (budget < 0) return false
    if (typeof current === 'object' && current !== null) ancestors.push(childrenOf(current))
    for (;;) {
      const children = ancestors.at(-1)
      if (children === undefined) return true
      const next = children.next()
      if (!next.done) {
        current = next.value
        break
      }
      ancestors.pop()
    }
  }
}

/**
 * @param value Object or array whose members follow.
 * @returns Property names (objects only) and values, in serialization order.
 */
function* childrenOf(value: object): Generator<unknown, void> {
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    if (!Array.isArray(value)) yield key
    yield Reflect.get(value, key)
  }
}

/**
 * Measure a reply whose records were already priced when they were retained.
 *
 * The Desktop cache measures a record once at admission, so a seek must not serialize
 * bodies it already holds; this sums those figures against the same envelope instead.
 * @param metadata Exact metadata of the reply.
 * @param measured Pre-measured UTF-8 byte length of each record, in order.
 * @returns Whether the widest envelope plus every record stays within the ceiling.
 */
export function fitsMeasuredHistoryReply(metadata: SeekReplyMetadata, measured: readonly number[]): boolean {
  const separators = measured.length === 0 ? 0 : measured.length - 1
  let total = Math.max(hostReplyEnvelopeBytes(metadata), desktopSeekEnvelopeBytes(metadata)) + separators
  for (const bytes of measured) total += bytes
  return total <= DESKTOP_HISTORY_SEEK_BYTES
}

/**
 * Measure the private Host reply before inserting the requested records.
 * @param metadata Session, version and range in the reply.
 * @returns UTF-8 bytes occupied by the empty Host envelope.
 */
export function hostReplyEnvelopeBytes(metadata: SeekReplyMetadata): number {
  return byteLength(hostReplyEnvelope(metadata))
}

/**
 * Measure the Desktop seek reply before inserting the requested records.
 * @param metadata Session, version and range in the reply.
 * @returns UTF-8 bytes occupied by the empty Desktop envelope.
 */
export function desktopSeekEnvelopeBytes(metadata: SeekReplyMetadata): number {
  return byteLength(desktopSeekEnvelope(metadata))
}

/**
 * Measure a JSON value with the same encoder on the Host and in the renderer.
 * @param value Value to serialize.
 * @returns Its UTF-8 byte length once encoded as JSON.
 */
export function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}
