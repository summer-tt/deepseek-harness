import type { DesktopHistoryWindow } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, it } from 'vitest'
import { DesktopHistoryPool } from '../src/history-cache.ts'

const scope = { serverId: '1234abcd', cacheEpoch: 'grant', cacheRevision: 1 }
const span = { startSeq: 250, endSeq: 1551 }
const cursor = span.endSeq - 1

function fixture(remote = false) {
  const pool = new DesktopHistoryPool(() => {})
  const client = {}
  const id = SessionId(remote ? `zr~${scope.serverId}~long` : 'long')
  const address = { kind: 'session' as const, sessionId: id }
  const header = { version: 2, id, createdAt: 1, isSeeded: false }
  const entries: DesktopHistoryWindow['entries'] = Array.from({ length: cursor + 1 }, (_, seq) => ({
    type: 'event', event: { type: 'turn/start', seq, time: seq, data: { turn: seq } },
  }))
  pool.reset('owner')
  pool.authorize(client, 'owner')
  if (remote) pool.route(client, { ...scope, available: true, routeEpoch: 'route', historyPageVersion: 4 })
  return { pool, client, id, address, header, entries }
}

it('assembles a non-aligned logical seek from page-bounded local Host reads', async () => {
  const { pool, client, address, header, entries } = fixture()
  const reads: number[] = []
  pool.setHistoryVersionReader(async (_id, range) => {
    const receipt = { version: 'v1', cursor, liveCursor: cursor }
    if (!range) return receipt
    const { startSeq, endSeq } = range
    reads.push(endSeq - startSeq)
    return { ...receipt, window: { header, entries: entries.slice(startSeq, endSeq), hasMore: startSeq > 0 } }
  })
  const { ticket } = pool.open(client, address, undefined)!
  const window = await pool.seek(client, ticket, { ...span, historyVersion: 'v1' })
  expect(window?.entries).toHaveLength(span.endSeq - span.startSeq)
  expect(window?.entries).toEqual(entries.slice(span.startSeq))
  expect(reads.length).toBeGreaterThan(1)
  expect(reads.every(size => size > 0 && size <= 256)).toBe(true)
})

it('serves a complete long Turn from retained pages beyond 1024 events without rereading the Host', async () => {
  const { pool, client, address, header, entries } = fixture()
  const log: DesktopHistoryWindow['entries'] = entries.map(({ event: { seq } }) => {
    if (seq === span.startSeq) return { type: 'event', event: { type: 'turn/start', seq, time: seq, data: { turn: 2 } } }
    if (seq === span.startSeq + 1) return {
      type: 'event', event: { type: 'user/message', seq, time: seq, data: { role: 'user' }, surfaceOp: 'append' },
    }
    return { type: 'event', event: { type: 'step/start', seq, time: seq, data: { turn: 2, step: seq } } }
  })
  const reads: number[] = []
  pool.setHistoryVersionReader(async (_id, range) => {
    const receipt = { version: 'v1', cursor, liveCursor: cursor }
    if (!range) return receipt
    reads.push(range.startSeq)
    return { ...receipt, window: { header, entries: log.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0 } }
  })
  const { ticket } = pool.open(client, address, undefined)!
  for (let startSeq = 0; startSeq <= cursor; startSeq += 256) {
    await pool.retain(client, ticket, { historyVersion: 'v1', startSeq, endSeq: Math.min(startSeq + 256, cursor + 1) })
  }
  reads.length = 0
  const window = await pool.page(client, ticket, {
    historyVersion: 'v1', beforeSeq: cursor + 1, throughSeq: cursor, maxMessages: 500, minMessages: 1, minTurns: 1,
  })
  expect(window?.entries).toHaveLength(1301)
  expect(window?.entries).toEqual(log.slice(span.startSeq))
  expect(window?.hasMore).toBe(true)
  const sought = await pool.seek(client, ticket, { ...span, historyVersion: 'v1' })
  expect(sought?.entries).toEqual(window?.entries)
  expect(reads).toEqual([])
})

it.each(['complete', 'changed version', 'revoked', 'missing record'] as const)(
  'joins relay pages under one ticket and one version only: %s', async (scenario) => {
    const { pool, client, address, header, entries, id } = fixture(true)
    const ends: number[] = []
    pool.setRelayPageReader(async (_id, _scope, throughSeq, before) => {
      ends.push(before)
      const start = Math.floor((before - 1) / 256) * 256
      const second = ends.length === 2
      if (second && scenario === 'revoked') pool.revoke(client, id, scope)
      return {
        cursor: throughSeq, header, hasMore: start > 0,
        records: entries.slice(start, second && scenario === 'missing record' ? before - 1 : before),
        historyVersion: second && scenario === 'changed version' ? 'v2' : 'v1',
      }
    })
    const { ticket } = pool.open(client, address, scope)!
    const result = await pool.relaySeek(client, ticket, { ...span, throughSeq: cursor })
    expect(ends.length).toBeGreaterThanOrEqual(2)
    if (scenario === 'complete') {
      expect(result?.entries).toHaveLength(1301)
      expect(result?.entries).toEqual(entries.slice(span.startSeq))
      expect(result).toMatchObject({ ...span, historyVersion: 'v1' })
      expect(ends.slice().sort((a, b) => a - b)).toEqual([256, 512, 768, 1024, 1280, 1536, 1551])
    } else expect(result).toBeUndefined()
  },
)

const warm = { startSeq: 0, endSeq: 600, throughSeq: 599, historyVersion: 'v1' }

function warmFixture(version = 'v1', limited = false) {
  const { pool, client, header, address, entries } = fixture(true)
  if (limited) pool.budget(client, 1, 1, 1)
  const reads: { before: number; version: string | undefined }[] = []
  // Each page has one large event. One fits in the small cache, two cannot fit together.
  const log: DesktopHistoryWindow['entries'] = entries.slice(0, 600).map((entry) => {
    const { seq } = entry.event
    if (!limited || seq % 256 !== 0) return entry
    return { type: 'event', event: { type: 'user/message', seq, time: seq, surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: 'a'.repeat(300_000) }] } } }
  })
  pool.setRelayPageReader(async (_id, _scope, throughSeq, before, _signal, ifVersion) => {
    reads.push({ before, version: ifVersion })
    if (ifVersion === version) return { historyVersion: version, notModified: true }
    const first = Math.floor((before - 1) / 256) * 256
    return { cursor: throughSeq, header, hasMore: first > 0, records: log.slice(first, before), historyVersion: version }
  })
  const { ticket } = pool.open(client, address, scope)!
  return { pool, client, ticket, reads, log }
}

it('warms the latest relay page first and skips previously confirmed pages of this version', async () => {
  const { pool, client, ticket, reads } = warmFixture()
  await pool.relayWarm(client, ticket, warm)
  expect(reads.map(read => read.before)).toEqual([600, 512, 256])
  reads.length = 0
  await pool.relayWarm(client, ticket, warm)
  expect(reads).toEqual([])
})

it('does not send a second relay read for a fully retained warm request with the same version', async () => {
  const { pool, client, ticket, reads } = warmFixture()
  const tail = { ...warm, startSeq: 512 }
  await pool.relayWarm(client, ticket, tail)
  expect(reads).toEqual([{ before: 600, version: undefined }])
  await pool.relayWarm(client, ticket, tail)
  expect(reads).toHaveLength(1)
})

it('refuses to warm a relay page from a different version than the confirmed opening', async () => {
  const { pool, client, ticket, reads } = warmFixture('v2')
  await pool.relayWarm(client, ticket, warm)
  expect(reads.length).toBeGreaterThan(0)
  expect(pool.usage(client).entries).toEqual([])
  expect(await pool.candidate(client, ticket)).toBeUndefined()
})

it('keeps the newest relay page warm when the cache has room for only one page', async () => {
  const { pool, client, ticket, reads, log } = warmFixture('v1', true)
  await pool.relayWarm(client, ticket, warm)
  const usage = pool.usage(client)
  expect(usage.usedBytes).toBeGreaterThan(600_000)
  expect(usage.usedBytes).toBeLessThanOrEqual(1024 * 1024)
  reads.length = 0
  const tail = await pool.relaySeek(client, ticket, { startSeq: 512, endSeq: 600, throughSeq: 599 })
  expect(tail?.entries).toEqual(log.slice(512))
  expect(reads).toEqual([{ before: 600, version: 'v1' }])
})

it.each(['append', 'rewind', 'revoke'] as const)('checks the original local seek cut across pages on %s', async (action) => {
  const { client, pool, address, header, entries, id } = fixture()
  const read: number[] = []
  pool.setHistoryVersionReader(async (_id, range) => {
    if (!range) return { version: 'v1', cursor, liveCursor: cursor }
    read.push(range.endSeq)
    if (read.length === 2 && action === 'revoke') pool.revoke(client, id, undefined)
    return {
      version: action === 'rewind' && read.length > 1 ? 'v2' : 'v1', cursor, liveCursor: cursor + read.length,
      window: { header, entries: entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0 },
    }
  })
  const { ticket } = pool.open(client, address, undefined)!
  const window = await pool.seek(client, ticket, { ...span, historyVersion: 'v1' })
  expect(read.length).toBeGreaterThanOrEqual(2)
  if (action === 'append') expect(window?.entries).toEqual(entries.slice(span.startSeq))
  else expect(window).toBeUndefined()
})
