import type { DesktopHistoryScope, DesktopHistoryWindow } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it } from 'vitest'
import { DesktopHistoryPages } from '../src/history-cache-pages.ts'

const id = SessionId('rewind-pages')
const budget = 4 * 1024 * 1024
const relay = { serverId: 'remote', cacheEpoch: 'paired', cacheRevision: 7 }
const prefix = { previousHistoryVersion: 'old', unchangedBeforeSeq: 998 }

function windowOf(historyVersion: string, start: number, end: number): DesktopHistoryWindow {
  return {
    header: { id, version: 2, createdAt: 0, isSeeded: false }, historyVersion, hasMore: start > 0,
    entries: Array.from({ length: end - start }, (_, offset) => {
      const seq = start + offset
      return { type: 'event', event: { type: 'turn/start', seq, time: seq, data: { turn: seq } } }
    }),
  }
}

function populated(scope?: DesktopHistoryScope) {
  const pages = new DesktopHistoryPages()
  pages.retain('old', windowOf('old', 600, 1028), budget, budget, scope)
  pages.acceptOpening(id, { historyVersion: 'old', startSeq: 990, endSeq: 1028 })
  expect(pages.readRange(id, 'old', 600, 1028)).toHaveLength(428)
  return pages
}

describe('Desktop history after a rewind', () => {
  it.each([undefined, relay])('keeps complete pages and the unchanged part of a split page under %j', (scope) => {
    const pages = populated(scope)
    const nextScope = scope && { ...scope }
    const latest = windowOf('new', 1028, 1030)
    pages.retain('new', latest, budget, budget, nextScope, prefix)

    expect(pages.acceptedOpening(id)).toBeUndefined()
    expect(pages.readRange(id, 'old', 600, 601)).toBeUndefined()
    expect(pages.readRange(id, 'new', 1028, 1030)).toEqual(latest.entries)
    expect(pages.missingRange(id, 'new', 600, 1030)).toEqual({ startSeq: 998, endSeq: 1028 })
    const retained = windowOf('new', 600, 998)
    expect(pages.readRange(id, 'new', 600, 998)).toEqual(retained.entries)
    expect(pages.readRange(id, 'new', 997, 999)).toBeUndefined()
    expect(pages.readRange(id, 'new', 1024, 1025)).toBeUndefined()

    const fresh = new DesktopHistoryPages()
    fresh.retain('new', retained, budget, budget, nextScope)
    fresh.retain('new', latest, budget, budget, nextScope)
    expect(pages.weight).toBe(fresh.weight)
    expect(pages.allocations()).toEqual(fresh.allocations())
    pages.invalidate(id)
    expect(pages.weight).toBe(0)
    expect(pages.allocations()).toEqual([])
  })

  it('hides suspended pages and reuses only the confirmed prefix after the next read', () => {
    const pages = populated(relay)
    pages.suspend(id)
    expect(pages.acceptedOpening(id)).toBeUndefined()
    expect(pages.journalOf(id)).toBeUndefined()
    expect(pages.readRange(id, 'old', 600, 601)).toBeUndefined()
    expect(pages.missingRange(id, 'old', 600, 1030)).toEqual({ startSeq: 600, endSeq: 1030 })
    pages.retain('new', windowOf('new', 1028, 1030), budget, budget, relay, prefix)
    expect(pages.missingRange(id, 'new', 600, 1030)).toEqual({ startSeq: 998, endSeq: 1028 })
  })

  it('discards the prefix when a replacement Session uses the same id', () => {
    const pages = populated(relay)
    const latest = windowOf('new', 1028, 1030)
    const header = { ...latest.header, createdAt: 100 }
    pages.retain('new', { ...latest, header }, budget, budget, relay, prefix)
    expect(pages.missingRange(id, 'new', 600, 1030)).toEqual({ startSeq: 600, endSeq: 1028 })
  })

  it.each([true, false])('cannot restore revoked pages after suspension=%s', (suspended) => {
    const pages = populated(relay)
    if (suspended) pages.suspend(id)
    pages.invalidate(id)
    expect(pages.acceptedOpening(id)).toBeUndefined()
    expect(pages.readRange(id, 'old', 600, 601)).toBeUndefined()
    pages.retain('new', windowOf('new', 1028, 1030), budget, budget, relay, prefix)
    expect(pages.missingRange(id, 'new', 600, 1030)).toEqual({ startSeq: 600, endSeq: 1028 })
  })

  it.each([
    { reason: 'missing evidence', from: relay, to: relay, proof: undefined },
    { reason: 'unrelated version', from: relay, to: relay, proof: { ...prefix, previousHistoryVersion: 'other' } },
    { reason: 'another Host', from: relay, to: { ...relay, serverId: 'other' }, proof: prefix },
    { reason: 'another pairing', from: relay, to: { ...relay, cacheEpoch: 'other' }, proof: prefix },
    { reason: 'another grant revision', from: relay, to: { ...relay, cacheRevision: 8 }, proof: prefix },
    { reason: 'local to relay', from: undefined, to: relay, proof: prefix },
    { reason: 'relay to local', from: relay, to: undefined, proof: prefix },
  ])('discards all prior pages on $reason', ({ from, to, proof }) => {
    const pages = populated(from)
    const latest = windowOf('new', 1028, 1030)
    pages.retain('new', latest, budget, budget, to, proof)
    expect(pages.acceptedOpening(id)).toBeUndefined()
    expect(pages.readRange(id, 'old', 600, 601)).toBeUndefined()
    expect(pages.missingRange(id, 'new', 600, 1030)).toEqual({ startSeq: 600, endSeq: 1028 })
    expect(pages.readRange(id, 'new', 1028, 1030)).toEqual(latest.entries)
  })
})
