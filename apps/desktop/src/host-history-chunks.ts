/** Validate private Host frames before publishing a reassembled local or relay page. */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  DESKTOP_HISTORY_PAGE_BYTES, DESKTOP_HISTORY_PAGE_SIZE, DESKTOP_HISTORY_SEEK_BYTES, retainedWeightWithin, type DesktopHistoryScope,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { HistoryChunkRequest, SessionHistoryInvalidation } from '@deepseek-ai/dsh-api-session-controller/types'
import { historyFields, readHistoryPrefix, readWindow } from './history-cache-validation.ts'

const part = z.strictObject({
  offset: historyFields.seq,
  totalBytes: historyFields.seq.min(1).max(DESKTOP_HISTORY_PAGE_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  data: z.string().min(1).max(DESKTOP_HISTORY_SEEK_BYTES),
})
const frame = z.object({
  historyChunk: part,
  header: z.looseObject({ id: historyFields.id }),
  cursor: historyFields.seq,
  previousHistoryVersion: historyFields.epoch.optional(),
  unchangedBeforeSeq: historyFields.seq.optional(),
  version: historyFields.epoch.optional(),
  historyVersion: historyFields.epoch.optional(),
  liveCursor: historyFields.seq.optional(),
  hasMore: z.boolean().optional(),
  records: z.never().optional(),
  notModified: z.never().optional(),
})

interface Read {
  readonly sessionId: SessionHistoryInvalidation['sessionId']
  readonly startSeq: number
  readonly endSeq: number
  readonly throughSeq?: number
  readonly scope?: DesktopHistoryScope
  readonly signal?: AbortSignal
  readonly next: (chunk: HistoryChunkRequest) => Promise<unknown>
}

function decodeFrame(value: unknown, read: Read) {
  if (retainedWeightWithin(value, 4 * DESKTOP_HISTORY_SEEK_BYTES) === undefined) return undefined
  const reply = read.throughSeq === undefined ? value : { type: 'relay-history-page', requestId: Number.MAX_SAFE_INTEGER, page: value }
  if (Buffer.byteLength(JSON.stringify(reply)) > DESKTOP_HISTORY_SEEK_BYTES) return undefined
  const parsed = frame.safeParse(value)
  if (!parsed.success) return undefined
  const { historyChunk, header, cursor, historyVersion, version, liveCursor, hasMore } = parsed.data
  const { previousHistoryVersion, unchangedBeforeSeq } = parsed.data
  if (header.id !== read.sessionId || cursor < read.endSeq - 1) return undefined
  if (read.throughSeq === undefined) {
    if (version === undefined || liveCursor === undefined || liveCursor < cursor || historyVersion !== undefined) return undefined
  } else if (historyVersion === undefined || version !== undefined || cursor !== read.throughSeq || hasMore !== (read.startSeq > 0)) {
    return undefined
  }
  const prefix = readHistoryPrefix(value, cursor)
  if ((previousHistoryVersion !== undefined || unchangedBeforeSeq !== undefined) && prefix === undefined) return undefined
  return { historyChunk, metadata: { header, cursor, version, historyVersion, ...prefix } }
}

/** Limit all unfinished transfers in a Desktop Host process and withdraw them on version loss. */
export class HostHistoryChunks {
  private readonly active = new Set<Read>()
  private reserved = 0

  /**
   * Prevent unfinished pages from reaching the cache after a revocation.
   * @param sessionId Exact Session, including the relay namespace when present.
   * @param scope Exact relay authorization, omitted for a local Session.
   */
  revoke(sessionId: SessionHistoryInvalidation['sessionId'], scope?: DesktopHistoryScope): void {
    for (const read of this.active) {
      if (read.sessionId === sessionId && isDeepStrictEqual(read.scope, scope)) this.active.delete(read)
    }
  }

  /**
   * Reassemble the complete records array across bounded private control requests.
   * @param first Initial frame including a digest and byte count.
   * @param read Expected Session and physical offsets, with the original reader for continuations.
   * @returns A complete, checked history window or a miss. Relay version changes propagate to the cache owner.
   */
  async receive(first: unknown, read: Read) {
    const initial = decodeFrame(first, read)
    if (initial === undefined || initial.historyChunk.offset !== 0 || read.signal?.aborted
      || read.startSeq < 0 || read.endSeq <= read.startSeq || read.endSeq - read.startSeq > DESKTOP_HISTORY_PAGE_SIZE) return undefined
    const { totalBytes, sha256 } = initial.historyChunk
    if (this.reserved + totalBytes > 2 * DESKTOP_HISTORY_PAGE_BYTES || this.active.size >= 32) return undefined
    const version = initial.metadata.version ?? initial.metadata.historyVersion
    if (version === undefined) return undefined
    this.active.add(read)
    this.reserved += totalBytes
    try {
      const bytes = Buffer.allocUnsafe(totalBytes)
      let offset = 0
      let current = initial
      for (let index = 0; index < 512; index++) {
        const chunk = current.historyChunk
        if (offset !== chunk.offset || chunk.totalBytes !== totalBytes || chunk.sha256 !== sha256
          || !isDeepStrictEqual(current.metadata, initial.metadata)) return undefined
        const data = Buffer.from(chunk.data, 'base64')
        if (!data.length || data.length > totalBytes - offset || data.toString('base64') !== chunk.data) return undefined
        data.copy(bytes, offset)
        offset += data.length
        if (offset === totalBytes) break
        const value = await read.next({ offset, version })
        if (!this.active.has(read) || read.signal?.aborted) return undefined
        const result = decodeFrame(value, read)
        if (result === undefined) return undefined
        current = result
      }
      if (offset !== totalBytes || createHash('sha256').update(bytes).digest('hex') !== sha256) return undefined
      let entries: unknown
      try { entries = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
      catch (_error) { return undefined /* Corrupt bytes cannot establish a cache entry. */ }
      if (!Array.isArray(entries) || entries.length !== read.endSeq - read.startSeq
        || retainedWeightWithin(entries, DESKTOP_HISTORY_PAGE_BYTES * 4) === undefined) return undefined
      try { return readWindow({ header: initial.metadata.header, entries, hasMore: read.startSeq > 0 }) }
      catch (_error) { return undefined /* A malformed or gapped window cannot be published. */ }
    } finally {
      this.active.delete(read)
      this.reserved -= totalBytes
    }
  }
}
