import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DesktopHistoryWindow } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import { expect, it, vi } from 'vitest'
import { DesktopHistoryPool } from '../src/history-cache.ts'

const relay = { serverId: '1234abcd', cacheEpoch: 'pair', cacheRevision: 1 }
const route = { ...relay, available: true, routeEpoch: 'route', historyPageVersion: 4 } as const
const version = 'host-version'
const total = 768

function fixture(remote: boolean, size = 700) {
  const scope = remote ? relay : undefined
  const id = SessionId(remote ? `zr~${relay.serverId}~conversation` : 'conversation')
  const address = { kind: 'session' as const, sessionId: id }
  const header = { id, version: 2, createdAt: 0, isSeeded: false }
  const entries: DesktopHistoryWindow['entries'] = Array.from({ length: total }, (_, seq) => ({
    type: 'event', event: { type: 'turn/start', seq, time: seq, data: { turn: seq, text: 'x'.repeat(size) } },
  }))
  const admit = vi.fn(() => true)
  const pool = new DesktopHistoryPool(() => {}, admit)
  pool.reset('owner')
  const first = { name: 'writer' }
  const second = { name: 'reader' }
  for (const client of [first, second]) {
    pool.authorize(client, 'owner')
    if (remote) pool.route(client, route)
  }
  const reads: number[] = []
  const cursor = total - 1
  pool.setHistoryVersionReader(async (_id, range) => {
    reads.push(range?.endSeq ?? -1)
    const receipt = { version, cursor, liveCursor: cursor }
    if (!range) return receipt
    return { ...receipt, window: { header, entries: entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0 } }
  })
  pool.setRelayPageReader(async (_id, _scope, cut, before, _signal, ifVersion) => {
    reads.push(before)
    if (ifVersion === version) return { historyVersion: version, notModified: true }
    const start = Math.floor((before - 1) / 256) * 256
    return { historyVersion: version, header, cursor: cut, records: entries.slice(start, before), hasMore: start > 0 }
  })
  const firstOpen = pool.open(first, address, scope)!
  expect(firstOpen.paged).toBe(true)
  expect(firstOpen).not.toHaveProperty('preview')
  const seed = async (starts = [0, 256, 512]) => {
    for (const startSeq of starts) {
      const range = { startSeq, endSeq: startSeq + 256 }
      if (remote) await pool.relayWarm(first, firstOpen.ticket, { ...range, throughSeq: cursor })
      else await pool.retain(first, firstOpen.ticket, { ...range, historyVersion: version })
    }
    if (!remote) pool.adopt(first, firstOpen.ticket, { startSeq: 0, endSeq: total, historyVersion: version })
    pool.release(first, firstOpen.ticket, undefined, false)
    expect(pool.usage(second).entries).toHaveLength(1)
    reads.length = 0
  }
  const open = () => pool.open(second, address, scope)
  return { pool, first, second, firstOpen, header, entries, id, scope, address, reads, admit, seed, open }
}

it.each([false, true])('previews a large verified tail in another document without a Host read (relay=%s)', async (remote) => {
  const f = fixture(remote)
  await f.seed()
  expect(JSON.stringify(f.entries).length).toBeGreaterThan(512 * 1024)
  const checkout = f.open()!
  expect(checkout).toMatchObject({ paged: true, preview: true })
  expect(checkout.window).toBeUndefined()
  expect(f.pool.preview(f.first, checkout.ticket)).toBeUndefined()
  const preview = f.pool.preview(f.second, checkout.ticket)
  expect(preview?.historyVersion).toBe(version)
  expect(preview?.header).toEqual(f.header)
  expect(preview?.entries).toEqual(f.entries)
  expect(preview?.hasMore).toBe(false)
  expect(f.reads).toEqual([])
  expect(f.admit.mock.calls).toContainEqual(expect.arrayContaining([f.second, f.address, version, ...(f.scope ? [f.scope] : [])]))
  f.pool.release(f.second, checkout.ticket, undefined, false)
  expect(f.pool.preview(f.second, checkout.ticket)).toBeUndefined()
})

it('keeps the small exact opening separate from the larger continuous preview', async () => {
  const f = fixture(false)
  await f.seed()
  const checkout = f.open()!
  expect(await f.pool.candidate(f.second, checkout.ticket)).toBeUndefined()
  const exact = { historyVersion: version, startSeq: total - 2, endSeq: total }
  f.pool.adopt(f.second, checkout.ticket, exact)
  const next = f.open()!
  expect(await f.pool.candidate(f.second, next.ticket)).toEqual({ ...exact, entries: f.entries.slice(-2) })
  expect(f.pool.preview(f.second, next.ticket)?.entries).toHaveLength(total)
})

it('stops at a gap and will not advertise a retained prefix that misses the latest known event', async () => {
  const f = fixture(true)
  await f.seed([0, 512])
  const checkout = f.open()!
  expect(f.pool.preview(f.second, checkout.ticket)).toMatchObject({ hasMore: true, entries: f.entries.slice(512) })
  const incomplete = fixture(false)
  await incomplete.seed([0, 256])
  expect(incomplete.open()).not.toHaveProperty('preview')
})

it('drops evicted pages from a preview even when the ticket predates the smaller budget', async () => {
  const f = fixture(false)
  await f.seed()
  const checkout = f.open()!
  expect(f.pool.usage(f.second).usedBytes).toBeGreaterThan(1024 * 1024)
  f.pool.budget(f.second, 1, 1, 1)
  const preview = f.pool.preview(f.second, checkout.ticket)
  expect(preview?.hasMore).toBe(true)
  expect(preview?.entries.length).toBeLessThan(total)
  expect(preview?.entries.at(-1)?.event.seq).toBe(total - 1)
  expect(f.pool.usage(f.second).usedBytes).toBeLessThanOrEqual(1024 * 1024)
})

it.each(['revoke', 'rewind', 'owner', 'grant', 'publication'])('refuses a preview after a change to %s', async (reason) => {
  const f = fixture(true)
  await f.seed()
  const checkout = f.open()!
  expect(checkout).toHaveProperty('preview', true)
  if (reason === 'revoke') f.pool.revoke(f.first, f.id, relay)
  if (reason === 'rewind') f.pool.invalidateHistoryVersion(f.id, relay)
  if (reason === 'owner') f.pool.authorize(f.second, 'other')
  if (reason === 'grant') f.pool.route(f.second, { ...route, cacheEpoch: 'new', cacheRevision: 2 })
  if (reason === 'publication') f.admit.mockReturnValue(false)
  expect(f.pool.preview(f.second, checkout.ticket)).toBeUndefined()
  if (reason === 'revoke' || reason === 'rewind') expect(f.open()).not.toHaveProperty('preview')
  if (reason === 'grant') expect(f.pool.open(f.second, f.address, { ...relay, cacheEpoch: 'new', cacheRevision: 2 })).not.toHaveProperty('preview')
  expect(f.reads).toEqual([])
})

it('does not turn a renderer opening or release payload into a trusted preview', () => {
  const f = fixture(false)
  f.pool.adopt(f.first, f.firstOpen.ticket, { startSeq: 0, endSeq: 1, historyVersion: version })
  f.pool.release(f.first, f.firstOpen.ticket, { header: f.header, entries: f.entries, hasMore: false }, false)
  const checkout = f.open()!
  expect(checkout).not.toHaveProperty('preview')
  expect(f.pool.preview(f.second, checkout.ticket)).toBeUndefined()
})
