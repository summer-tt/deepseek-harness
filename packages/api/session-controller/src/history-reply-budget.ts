/**
 * Byte budget shared by the private Host range read and the Desktop history cache.
 *
 * One exact range crosses as two different replies: the private Host's attested
 * receipt, and the Desktop's own seek answer. They carry the same records and
 * different envelope fields, so a single ceiling has to be applied to whichever
 * envelope is wider. Pricing only one of them lets a window pass one side and be
 * refused by the other, which is exactly the divergence this module exists to
 * prevent — and a heap estimate cannot stand in for it, because it prices ASCII
 * at twice its real size and multi-byte text below it.
 */

import type { SessionWireHeader } from './types.ts'

/** Number of sequence offsets in one Desktop logical page. */
const PAGE_SIZE = 256

/**
 * Maximum sequence offsets one exact seek may name.
 *
 * One logical page is the widest window a deep anchor needs within a single
 * step, and holding the seek to the same size as an aligned page keeps every
 * answer inside what one aligned retention request already covers.
 */
export const DESKTOP_HISTORY_SEEK_RECORDS = PAGE_SIZE

/**
 * Maximum encoded bytes for one exact seek answer, envelope included.
 *
 * This is the same ceiling the private Host already applies to one attested range
 * response, so a retained window and a freshly read one accept and refuse the same
 * windows. It is deliberately far below the older-page checkout budget, which would
 * let several individually valid retention ranges compose into a window the Host
 * refuses.
 */
export const DESKTOP_HISTORY_SEEK_BYTES = 256 * 1024

/** Longest history version either envelope must be priced for. */
const MAX_VERSION_LENGTH = 256

/**
 * @param value Value to serialize.
 * @returns Its UTF-8 byte length once encoded as JSON.
 */
export function byteLength(value: unknown): number {
  // TextEncoder is the one encoder both the Host process and the product renderer
  // already provide, so this module stays free of Node-only imports.
  return new TextEncoder().encode(JSON.stringify(value)).length
}

/**
 * Largest envelope any seek answer can carry.
 *
 * The Host reply adds its receipt, both cursors, a discriminator and the largest
 * possible request id; the Desktop answer adds its range and authorizing generation.
 * Both are priced with every optional header field present and the longest version a
 * peer may send, so a field added to either reply later cannot widen one side only.
 * @returns The widest envelope any seek answer can carry, in encoded bytes.
 */
export function hostSeekEnvelopeBytes(): number {
  return byteLength({
    version: 'v'.repeat(MAX_VERSION_LENGTH), cursor: 0, liveCursor: 0, header: widestHeader(),
    type: 'history-version', requestId: Number.MAX_SAFE_INTEGER, records: [],
  })
}

/** @returns Encoded width of the desktop seek answer envelope at its widest. */
export function desktopSeekEnvelopeBytes(): number {
  return byteLength({ header: widestHeader(), entries: [], startSeq: 0, endSeq: 0, historyVersion: 'v'.repeat(MAX_VERSION_LENGTH) })
}

/**
 * @returns The header every optional field present, so an envelope is never underpriced.
 */
function widestHeader(): SessionWireHeader {
  return {
    version: 0, id: '' as SessionWireHeader['id'], createdAt: 0, isSeeded: false,
    cwd: '', parentSession: '' as SessionWireHeader['id'], delegationDepth: 0, agentPreset: '',
  }
}

export function widestSeekEnvelopeBytes(): number {
  const header: SessionWireHeader = {
    version: 0,
    id: '' as SessionWireHeader['id'],
    createdAt: 0,
    isSeeded: false,
    cwd: '',
    parentSession: '' as SessionWireHeader['id'],
    delegationDepth: 0,
    agentPreset: '',
  }
  const version = 'v'.repeat(MAX_VERSION_LENGTH)
  const host = byteLength({
    version,
    cursor: 0,
    liveCursor: 0,
    header,
    type: 'history-version',
    requestId: Number.MAX_SAFE_INTEGER,
    records: [],
  })
  const desktop = byteLength({ header, entries: [], startSeq: 0, endSeq: 0, historyVersion: version })
  return Math.max(host, desktop)
}

/**
 * Count the commas a JSON array of `count` elements spends between them.
 * @param count Number of encoded records.
 * @returns Comma bytes: one fewer than the element count, and none when empty.
 */
function separators(count: number): number {
  return count === 0 ? 0 : count - 1
}

/**
 * Estimate the least bytes one value can occupy once encoded, without encoding it.
 * @param value Value to bound.
 * @returns A lower bound on its JSON UTF-8 byte length.
 */
function encodedLowerBound(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (typeof value === 'number' || typeof value === 'boolean') return 1
  if (value === null || value === undefined) return 1
  if (typeof value !== 'object') return 1
  let lower = 2
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    // Quotes around the key, the colon, and the value that follows.
    lower += 2 + key.length + 1
    lower += encodedLowerBound(Reflect.get(value, key))
  }
  return lower
}

/**
 * Answer whether records certainly exceed a budget, without encoding them.
 *
 * Every record costs at least its string and number payload, so a running lower bound
 * can refuse a doomed set before any JSON is allocated. It never accepts: only
 * {@link fitsHistoryReply} does, once the exact figure is known.
 * @param records Records about to be encoded.
 * @param budget Byte budget to test against.
 * @returns Whether the records cannot possibly fit.
 */
export function exceedsEncodedBudget(records: readonly unknown[], budget: number): boolean {
  let lower = widestSeekEnvelopeBytes() + separators(records.length)
  if (lower > budget) return true
  for (const record of records) {
    lower += encodedLowerBound(record)
    if (lower > budget) return true
  }
  return false
}

/**
 * Measure one reply exactly as it will cross a wire.
 * @param records Records that reply carries.
 * @returns Exact UTF-8 byte count of the widest envelope plus every record and comma.
 */
export function encodedHistoryBytes(records: readonly unknown[]): number {
  let total = widestSeekEnvelopeBytes() + separators(records.length)
  for (const record of records) total += byteLength(record)
  return total
}

/**
 * Measure a reply whose records were already priced when they were retained.
 *
 * The Desktop cache measures a record once at admission, so a seek must not serialize
 * bodies it already holds; this sums those figures instead.
 * @param measured Pre-measured UTF-8 byte length of each record, in order.
 * @returns Exact UTF-8 byte count of the widest envelope plus every record and comma.
 */
export function measuredHistoryBytes(measured: readonly number[]): number {
  let total = widestSeekEnvelopeBytes() + separators(measured.length)
  for (const bytes of measured) total += bytes
  return total
}

/**
 * @param records Records that reply carries.
 * @returns Whether the encoded reply stays within the shared ceiling.
 */
export function fitsHistoryReply(records: readonly unknown[]): boolean {
  return encodedHistoryBytes(records) <= DESKTOP_HISTORY_SEEK_BYTES
}

/**
 * @param measured Pre-measured record byte lengths, in order.
 * @returns Whether such a reply stays within the shared ceiling.
 */
export function fitsMeasuredHistoryReply(measured: readonly number[]): boolean {
  return measuredHistoryBytes(measured) <= DESKTOP_HISTORY_SEEK_BYTES
}
