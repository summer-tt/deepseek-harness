/** Encoded record pages shared by concurrent private readers of an immutable live range. */

import { createHash } from 'node:crypto'
import { fitsHistoryJson } from '../history.ts'
import { DESKTOP_HISTORY_PAGE_BYTES, DESKTOP_HISTORY_SEEK_BYTES } from '../history-reply-budget.ts'
import { retainedWeightWithin } from '../history-cache-retention.ts'
import type { HistoryChunk, HistoryChunkRequest, SessionHistoryRecord } from '../types.ts'

// The complete JSON response, including the Session header and base64 expansion, must fit the wire limit.
const PART_BYTES = 180 * 1024
const CACHE_BYTES = DESKTOP_HISTORY_PAGE_BYTES * 2
const MAX_PAGES = 32

interface EncodedPage {
  readonly version: string
  readonly bytes: Buffer
  readonly sha256: string
}

/**
 * Check the requested byte position before dispatching a private read.
 * @param request Untrusted local or relay control fields.
 * @returns Whether this is an initial read or a bounded, version-pinned continuation.
 */
export function isChunkRequest(request: unknown): request is HistoryChunkRequest {
  if (typeof request !== 'object' || request === null || !('offset' in request)) return false
  const { offset } = request
  const version = 'version' in request ? request.version : undefined
  return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && !Object.is(offset, -0)
    && offset < DESKTOP_HISTORY_PAGE_BYTES && offset % PART_BYTES === 0
    && (offset === 0 ? version === undefined : typeof version === 'string' && version.length > 0 && version.length <= 256)
}

/** Bounded continuation storage owned by a single Host history controller. */
export class HistoryChunks {
  private readonly pages = new Map<string, EncodedPage>()
  private weight = 0

  /**
   * Remove all encoded pages of a retired Session generation.
   * @param version The exact attested version being revoked.
   */
  revoke(version: string): void {
    for (const [key, page] of this.pages) {
      if (page.version !== version) continue
      this.weight -= page.bytes.length
      this.pages.delete(key)
    }
  }

  /**
   * Encode a page once, then serve continuations only while its exact range remains available.
   * @param request Opted-in caller's byte offset and version.
   * @param version Currently authorized version of the live Session.
   * @param startSeq First event in the requested range.
   * @param endSeq Exclusive end of the requested range.
   * @param records Dense records on the initial read only.
   * @param envelope All other response fields including the private transport wrapper.
   * @param wireLimit Bytes available after allowing for transport-specific metadata.
   * @returns One bounded chunk, or a miss when authorization, continuity or budgets preclude it.
   */
  read(request: HistoryChunkRequest, version: string, startSeq: number, endSeq: number,
    records: readonly SessionHistoryRecord[], envelope: object, wireLimit = DESKTOP_HISTORY_SEEK_BYTES): HistoryChunk | undefined {
    if (!isChunkRequest(request) || (request.offset !== 0 && request.version !== version)
      || !fitsHistoryJson([envelope], wireLimit)) return undefined
    const key = JSON.stringify([version, startSeq, endSeq])
    let page = this.pages.get(key)
    if (page === undefined) {
      if (request.offset !== 0 || records.length !== endSeq - startSeq
        || retainedWeightWithin(records, DESKTOP_HISTORY_PAGE_BYTES * 4) === undefined) return undefined
      const json = JSON.stringify(records)
      if (Buffer.byteLength(json) > DESKTOP_HISTORY_PAGE_BYTES) return undefined
      const bytes = Buffer.from(json)
      page = { version, bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
      for (const [oldKey, old] of this.pages) {
        if (this.pages.size < MAX_PAGES && this.weight + bytes.length <= CACHE_BYTES) break
        this.pages.delete(oldKey)
        this.weight -= old.bytes.length
      }
      this.weight += bytes.length
    } else this.pages.delete(key)
    this.pages.set(key, page)
    const { offset } = request
    if (offset >= page.bytes.length) return undefined
    const data = page.bytes.toString('base64', offset, offset + PART_BYTES)
    const historyChunk = { offset, data, totalBytes: page.bytes.length, sha256: page.sha256 }
    return fitsHistoryJson([{ ...envelope, historyChunk }], wireLimit) ? historyChunk : undefined
  }
}
