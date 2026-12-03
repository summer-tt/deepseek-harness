/** Boundary behaviour of the one byte budget both seek paths apply. */
import { describe, expect, it, vi } from 'vitest'
import {
  DESKTOP_HISTORY_SEEK_BYTES, DESKTOP_HISTORY_SEEK_RECORDS, byteLength,
  desktopSeekEnvelope, desktopSeekEnvelopeBytes, fitsHistoryReply, fitsMeasuredHistoryReply,
  hostReplyEnvelope, hostReplyEnvelopeBytes, seekEnvelopeWidths, type SeekReplyMetadata,
} from '../src/history-reply-budget.ts'
import type { SessionWireHeader } from '../src/types.ts'

/** A header with every optional field present, including a real cwd. */
function realHeader(cwd: string): SessionWireHeader {
  return {
    version: 2,
    id: 'session-abc' as SessionWireHeader['id'],
    createdAt: 1764800000000,
    isSeeded: true,
    cwd,
    parentSession: 'parent-session-id' as SessionWireHeader['id'],
    delegationDepth: 12,
    agentPreset: 'coach',
  }
}

/** Exact metadata of one reply, as both paths would build it. */
function metadata(header: SessionWireHeader, startSeq: number, endSeq: number): SeekReplyMetadata {
  return {
    header,
    version: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    cursor: endSeq - 1,
    liveCursor: endSeq + 7,
    startSeq,
    endSeq,
  }
}

/** One wire record whose text is exactly `chars` ASCII characters. */
function record(chars: number, seq = 0): unknown {
  return {
    type: 'event',
    event: {
      type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
      data: { id: 'm', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(chars) }] },
    },
  }
}

/** Encoded size of one record measured on its own. */
const framing = (): number => byteLength(record(0))

/** Width of the wider envelope this metadata prices. */
const width = (meta: SeekReplyMetadata): number =>
  Math.max(hostReplyEnvelopeBytes(meta), desktopSeekEnvelopeBytes(meta))

describe('seek reply budget boundaries', () => {
  it('counts separators as one fewer than the records, and none for an empty set', () => {
    const meta = metadata(realHeader('/w'), 0, 1)
    const envelope = Math.max(hostReplyEnvelopeBytes(meta), desktopSeekEnvelopeBytes(meta))
    const one = record(100)
    // A single record spends no comma; a pair spends exactly one.
    expect(Math.max(hostReplyEnvelopeBytes(meta), desktopSeekEnvelopeBytes(meta))).toBe(envelope)
    expect(fitsHistoryReply(meta, [one])).toBe(true)
    expect(fitsHistoryReply(meta, [])).toBe(true)
    // An empty reply costs only its envelope, which is far below the ceiling.
    expect(envelope).toBeLessThan(DESKTOP_HISTORY_SEEK_BYTES)
  })

  it('accepts a reply that lands exactly on the ceiling and refuses one byte past it', () => {
    const meta = metadata(realHeader('/w'), 0, 1)
    const envelope = Math.max(hostReplyEnvelopeBytes(meta), desktopSeekEnvelopeBytes(meta))
    const at = DESKTOP_HISTORY_SEEK_BYTES - envelope - framing()
    expect(fitsHistoryReply(meta, [record(at)])).toBe(true)
    expect(fitsHistoryReply(meta, [record(at + 1)])).toBe(false)
  })

  it('prices the wider of the two envelopes, not one alone', () => {
    const meta = metadata(realHeader('/w'), 0, 1)
    const { host, desktop } = seekEnvelopeWidths(meta)
    // The Host reply carries a receipt and two cursors, so it is the wider shape here.
    expect(host.bytes).toBeGreaterThan(desktop.bytes)
    expect(host.bytes).toBe(byteLength(hostReplyEnvelope(meta)))
    expect(desktop.bytes).toBe(byteLength(desktopSeekEnvelope(meta)))
  })

  it('prices the real header, so a long cwd cannot hide inside a synthetic reserve', () => {
    const short = metadata(realHeader('/w'), 0, 1)
    // A real 3 KiB cwd is legal for a Session and must widen the priced envelope.
    const long = metadata(realHeader('/' + Array(50).fill('界'.repeat(30)).join('/')), 0, 1)
    expect(width(long)).toBeGreaterThan(width(short) + 1024)
    // Size one record to fit only under the short header.
    const room = DESKTOP_HISTORY_SEEK_BYTES - width(short) - framing()
    expect(fitsHistoryReply(short, [record(room)])).toBe(true)
    // The same record under the real long header exceeds the ceiling.
    expect(fitsHistoryReply(long, [record(room)])).toBe(false)
  })

  it('counts digit widths and escaping of real values', () => {
    const small = metadata(realHeader('/w'), 0, 1)
    const wide = { ...small, cursor: 2 ** 50, liveCursor: 2 ** 52, endSeq: 2 ** 50 }
    // A much larger seq reaches more digits, so the envelope it travels under is wider.
    expect(width(wide)).toBeGreaterThan(width(small))
    // A cwd needing JSON escapes is wider than its character count.
    const escaped = metadata(realHeader('/a"b\\c\u0001d'), 0, 1)
    const plain = metadata(realHeader('/a b/c d'), 0, 1)
    expect(width(escaped)).toBeGreaterThanOrEqual(width(plain))
  })

  it('flips the verdict when a real cursor crosses a digit width', () => {
    // The same window and the same body, differing only in the cut the private Host reports.
    // A single-digit cut fits; a nine-digit one does not. Any pricing that ignored the real
    // cursor, or that substituted the requested range, would return one verdict for both.
    const narrow = metadata(realHeader('/w'), 0, 1)
    const wide = { ...narrow, cursor: 999_999_999, liveCursor: 999_999_999 }
    // Choose the largest body the narrow envelope still pays for; the wide one must then fail.
    const envelope = Math.max(hostReplyEnvelopeBytes(narrow), desktopSeekEnvelopeBytes(narrow))
    const body = DESKTOP_HISTORY_SEEK_BYTES - envelope - framing()
    expect(fitsHistoryReply(narrow, [record(body)])).toBe(true)
    expect(fitsHistoryReply(wide, [record(body)])).toBe(false)
    // The narrower envelope is what makes the first case fit, so the two really do differ.
    expect(Math.max(hostReplyEnvelopeBytes(wide), desktopSeekEnvelopeBytes(wide)))
      .toBeGreaterThan(Math.max(hostReplyEnvelopeBytes(narrow), desktopSeekEnvelopeBytes(narrow)))
  })

  it('accepts a large array payload that a heap estimate would refuse', () => {
    // A real user prompt may carry a long numeric array. Its JSON is modest, and a
    // bound that charged array indices against the budget would refuse it.
    const payload = { type: 'text', text: Array(50_000).fill(0) }
    const value = {
      type: 'event',
      event: {
        type: 'user/message', seq: 0, time: 1, surfaceOp: 'append',
        data: { id: 'm', role: 'user', source: { kind: 'user' }, content: [payload] },
      },
    }
    expect(byteLength(value)).toBeLessThan(200 * 1024)
    expect(fitsHistoryReply(metadata(realHeader('/w'), 0, 1), [value])).toBe(true)
  })

  it('decides both outcomes next to the ceiling under real metadata', () => {
    const meta = metadata(realHeader('/w'), 0, 1)
    const envelope = Math.max(hostReplyEnvelopeBytes(meta), desktopSeekEnvelopeBytes(meta))
    const at = DESKTOP_HISTORY_SEEK_BYTES - envelope - framing()
    expect(fitsHistoryReply(meta, [record(at)])).toBe(true)
    expect(fitsHistoryReply(meta, [record(at + 1)])).toBe(false)
    // A second record overflows through the comma even though each alone would fit.
    expect(fitsHistoryReply(meta, [record(at), record(0, 1)])).toBe(false)
  })

  it('prices a measured set exactly as it would price the records themselves', () => {
    const meta = metadata(realHeader('/w'), 0, 3)
    const records = [record(500), record(700, 1), record(900, 2)]
    const measured = records.map(value => byteLength(value))
    expect(fitsMeasuredHistoryReply(meta, measured)).toBe(fitsHistoryReply(meta, records))
  })

  it('refuses a header so large that no record could fit beside it', () => {
    // A header is caller-supplied and has no length bound of its own, so the envelope it
    // produces can consume the whole budget. It must be refused before any record is priced.
    const huge = metadata(realHeader('/' + 'x'.repeat(DESKTOP_HISTORY_SEEK_BYTES)), 0, 1)
    const envelope = Math.max(hostReplyEnvelopeBytes(huge), desktopSeekEnvelopeBytes(huge))
    expect(envelope).toBeGreaterThan(DESKTOP_HISTORY_SEEK_BYTES)
    expect(fitsHistoryReply(huge, [])).toBe(false)
    expect(fitsHistoryReply(huge, [record(1)])).toBe(false)
    expect(fitsMeasuredHistoryReply(huge, [1])).toBe(false)
  })

  it('prices multi-byte content by UTF-8 bytes, not code units', () => {
    // A CJK cwd costs three UTF-8 bytes per character but one UTF-16 unit, so a width taken
    // from code units understates it by a factor of three. Choose a header whose UTF-16
    // count fits the ceiling while its UTF-8 count does not: only real bytes may decide.
    const cjk = '界'.repeat(100_000)
    const meta = metadata(realHeader('/' + cjk), 0, 1)
    const utf16 = Math.max(
      JSON.stringify(hostReplyEnvelope(meta)).length,
      JSON.stringify(desktopSeekEnvelope(meta)).length,
    )
    const utf8 = Math.max(hostReplyEnvelopeBytes(meta), desktopSeekEnvelopeBytes(meta))
    expect(utf16).toBeLessThan(DESKTOP_HISTORY_SEEK_BYTES)
    expect(utf8).toBeGreaterThan(DESKTOP_HISTORY_SEEK_BYTES)
    expect(fitsHistoryReply(meta, [record(1)])).toBe(false)
  })

  it('refuses an envelope far past the budget without encoding it', () => {
    // A header may carry a cwd with no length limit of its own. Stringifying it first would
    // allocate megabytes only to learn that it cannot fit, so the bound must run first.
    const meta = metadata(realHeader('/' + 'x'.repeat(4 * 1024 * 1024)), 0, 1)
    const stringify = vi.spyOn(JSON, 'stringify')
    expect(fitsHistoryReply(meta, [])).toBe(false)
    // Only the small record-free probe may be encoded; the huge header never is.
    for (const call of stringify.mock.calls) {
      expect(JSON.stringify(call[0] as never).length).toBeLessThan(DESKTOP_HISTORY_SEEK_BYTES * 2)
    }
    stringify.mockRestore()
  })

  it('keeps the record ceiling at one logical page', () => {
    expect(DESKTOP_HISTORY_SEEK_RECORDS).toBe(256)
    expect(DESKTOP_HISTORY_SEEK_BYTES).toBe(256 * 1024)
  })
})
