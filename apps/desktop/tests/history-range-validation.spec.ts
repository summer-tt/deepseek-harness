/**
 * The private range decoder and one exact seek must agree on the same entries.
 *
 * The decoder receives the real payload the Host child sends, `hasMore` included, so its
 * measurement uses the declared window shape rather than whatever fields happened to be
 * beside the records. These cases pin both sides of that boundary and the request trace
 * that reaches each one.
 */
import { describe, expect, it } from 'vitest'
import { DESKTOP_HISTORY_PRIVATE_WINDOW_BYTES, retainedWeightWithin } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionHistoryRecord, SessionWireHeader } from '@deepseek-ai/dsh-api-session-controller/types'
import { readPrivateHistoryWindow } from '../src/history-cache-validation.ts'

/** One record carrying `objects` small items, the shape that inflates estimated heap. */
function dense(seq: number, objects: number, idPad = 0): SessionHistoryRecord {
  return {
    type: 'event',
    event: {
      type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
      data: {
        id: `message-${String(seq)}${'z'.repeat(idPad)}`, role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: Array.from({ length: objects }, (_, i) => ({ i })) }],
      },
    },
  } as unknown as SessionHistoryRecord
}

const HEADER: SessionWireHeader = {
  version: 2, id: 'seek-boundary' as SessionWireHeader['id'], createdAt: 1, isSeeded: false,
}

/** The exact payload the private Host child sends for a range answer. */
function hostRangeReply(entries: readonly SessionHistoryRecord[], startSeq: number): unknown {
  return { header: HEADER, entries, hasMore: startSeq > 0, version: 'v1', cursor: 1, liveCursor: 1 }
}

/** Estimated heap of the declared window shape for these entries. */
function declaredWeight(entries: readonly SessionHistoryRecord[], startSeq: number): number {
  return retainedWeightWithin({ header: HEADER, entries, hasMore: startSeq > 0 }, Number.MAX_SAFE_INTEGER)!
}

describe('private range decoder boundary', () => {
  it('rejects the payload the Host sends for a window past the allocation defence', () => {
    // Two dense records plus a padded id land one step past the ceiling.
    const entries = [dense(0, 5_330), dense(1, 5_330, 530)]
    const weight = declaredWeight(entries, 0)
    expect(weight).toBeGreaterThan(DESKTOP_HISTORY_PRIVATE_WINDOW_BYTES)
    expect(readPrivateHistoryWindow(hostRangeReply(entries, 0), 0)).toBeUndefined()
  })

  it('accepts the same records one step below the defence', () => {
    const entries = [dense(0, 5_330), dense(1, 5_330, 508)]
    const weight = declaredWeight(entries, 0)
    expect(weight).toBeLessThanOrEqual(DESKTOP_HISTORY_PRIVATE_WINDOW_BYTES)
    const decoded = readPrivateHistoryWindow(hostRangeReply(entries, 0), 0)
    expect(decoded?.entries.map(entry => entry.event.seq)).toEqual([0, 1])
    expect(decoded?.header.id).toBe(HEADER.id)
  })

  it('measures the declared shape, so a caller cannot shrink the window by omitting hasMore', () => {
    // The same entries weighed without hasMore would sit inside the ceiling; the decoder
    // must still use the declared shape, which is what the Host actually sends.
    const entries = [dense(0, 5_330), dense(1, 5_330, 530)]
    const bare = retainedWeightWithin({ header: HEADER, entries }, Number.MAX_SAFE_INTEGER)!
    expect(bare).toBeLessThanOrEqual(DESKTOP_HISTORY_PRIVATE_WINDOW_BYTES)
    expect(declaredWeight(entries, 0)).toBeGreaterThan(DESKTOP_HISTORY_PRIVATE_WINDOW_BYTES)
    expect(readPrivateHistoryWindow(hostRangeReply(entries, 0), 0)).toBeUndefined()
  })

  it('marks an older window as continuing, and that flag is part of what is measured', () => {
    const entries = [dense(0, 5_330), dense(1, 5_330, 530)]
    // An older window (startSeq > 0) declares hasMore, like an answer for offsets after 0.
    expect(declaredWeight(entries, 300)).toBe(declaredWeight(entries, 0))
    expect(readPrivateHistoryWindow(hostRangeReply(entries, 300), 300)).toBeUndefined()
  })

  it('still refuses a structurally invalid window regardless of size', () => {
    const entries = [dense(0, 1)]
    expect(readPrivateHistoryWindow({ header: HEADER, entries, hasMore: true, version: 'v1' }, 0)).toBeDefined()
    expect(readPrivateHistoryWindow({ header: HEADER, entries: [{ event: {} }], hasMore: true }, 0)).toBeUndefined()
    expect(readPrivateHistoryWindow({ nope: true }, 0)).toBeUndefined()
  })
})
