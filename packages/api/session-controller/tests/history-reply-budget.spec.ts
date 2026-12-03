/** Boundary behaviour of the one byte budget both seek paths apply. */
import { describe, expect, it } from 'vitest'
import {
  DESKTOP_HISTORY_SEEK_BYTES, DESKTOP_HISTORY_SEEK_RECORDS,
  desktopSeekEnvelopeBytes, encodedHistoryBytes, exceedsEncodedBudget, fitsHistoryReply,
  fitsMeasuredHistoryReply, hostSeekEnvelopeBytes, measuredHistoryBytes, widestSeekEnvelopeBytes,
} from '../src/history-reply-budget.ts'

/** One wire record whose text is exactly `chars` ASCII characters. */
function record(seq: number, chars: number): unknown {
  return {
    type: 'event',
    event: {
      type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
      data: { id: `m${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(chars) }] },
    },
  }
}

/** One wire record encoding to exactly `bytes` bytes on its own. */
function sizedRecord(bytes: number): unknown {
  const framing = size(record(0, 1)) - 1
  return record(0, bytes - framing)
}

/** Encoded size of one record measured on its own. */
const size = (value: unknown): number => encodedHistoryBytes([value]) - widestSeekEnvelopeBytes()

describe('seek reply budget boundaries', () => {
  it('counts separators as one fewer than the records, and none for an empty set', () => {
    const one = record(0, 100)
    const two = record(1, 100)
    const envelope = widestSeekEnvelopeBytes()
    // A single record spends no comma; a pair spends exactly one.
    expect(encodedHistoryBytes([one])).toBe(envelope + size(one))
    expect(encodedHistoryBytes([two])).toBe(envelope + size(two))
    expect(encodedHistoryBytes([one, two])).toBe(envelope + size(one) + size(two) + 1)
    expect(encodedHistoryBytes([])).toBe(envelope)
  })

  it('accepts a reply that lands exactly on the ceiling and refuses one byte past it', () => {
    // Size one record so envelope + record is exactly the ceiling.
    const envelope = widestSeekEnvelopeBytes()
    const probe = record(0, 1)
    const fixed = size(probe) - 1
    const exact = record(0, DESKTOP_HISTORY_SEEK_BYTES - envelope - fixed)
    expect(encodedHistoryBytes([exact])).toBe(DESKTOP_HISTORY_SEEK_BYTES)
    expect(fitsHistoryReply([exact])).toBe(true)
    expect(fitsHistoryReply([record(0, DESKTOP_HISTORY_SEEK_BYTES - envelope - fixed + 1)])).toBe(false)
  })

  it('agrees with the pre-flight bound about which sets are certainly too large', () => {
    const envelope = widestSeekEnvelopeBytes()
    const room = DESKTOP_HISTORY_SEEK_BYTES - envelope
    // Leave room for each record's own JSON framing, not only its text.
    const framing = size(record(0, 1)) - 1
    const half = Math.floor((room - 2 * framing - 1) / 2)
    const fits = [record(0, half), record(1, half)]
    const overflows = [record(0, room), record(1, room)]
    expect(exceedsEncodedBudget(fits, DESKTOP_HISTORY_SEEK_BYTES)).toBe(false)
    expect(fitsHistoryReply(fits)).toBe(true)
    // The bound never accepts what the exact measurement refuses.
    expect(exceedsEncodedBudget(overflows, DESKTOP_HISTORY_SEEK_BYTES)).toBe(true)
    expect(fitsHistoryReply(overflows)).toBe(false)
  })

  it('prices a measured set exactly as it would price the records themselves', () => {
    const records = [record(0, 500), record(1, 700), record(2, 900)]
    const measured = records.map(value => encodedHistoryBytes([value]) - widestSeekEnvelopeBytes())
    expect(measuredHistoryBytes(measured)).toBe(encodedHistoryBytes(records))
    expect(fitsMeasuredHistoryReply(measured)).toBe(fitsHistoryReply(records))
  })

  it('prices the wider of the two envelopes, not the desktop one alone', () => {
    // The Host reply carries a receipt and two cursors, so it is wider than the desktop
    // answer. A reply that fits under the narrower stamp and not the wider one must be
    // refused: accepting it would let Main pass a window the Host then refuses.
    const host = hostSeekEnvelopeBytes()
    const desktop = desktopSeekEnvelopeBytes()
    expect(host).toBeGreaterThan(desktop)
    expect(widestSeekEnvelopeBytes()).toBe(host)
    const gap = host - desktop
    const recordBytes = DESKTOP_HISTORY_SEEK_BYTES - desktop - Math.floor(gap / 2)
    // A reply of exactly this many bytes sits in the gap between the two ceilings.
    expect(desktop + recordBytes).toBeLessThanOrEqual(DESKTOP_HISTORY_SEEK_BYTES)
    expect(host + recordBytes).toBeGreaterThan(DESKTOP_HISTORY_SEEK_BYTES)
    expect(encodedHistoryBytes([sizedRecord(recordBytes)])).toBe(host + recordBytes)
    expect(fitsHistoryReply([sizedRecord(recordBytes)])).toBe(false)
  })

  it('keeps the record ceiling at one logical page', () => {
    expect(DESKTOP_HISTORY_SEEK_RECORDS).toBe(256)
    expect(DESKTOP_HISTORY_SEEK_BYTES).toBe(256 * 1024)
  })
})
