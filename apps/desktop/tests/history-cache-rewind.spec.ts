import type { DesktopHistoryWindow } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, it } from 'vitest'
import { DesktopHistoryPool } from '../src/history-cache.ts'

const proof = { previousHistoryVersion: 'old', unchangedBeforeSeq: 254 }
const firstPage = { startSeq: 0, endSeq: 256 }
const tail = { startSeq: 256, endSeq: 257 }
const prefix = { startSeq: 252, endSeq: 254 }

function fixture(id: string) {
  const pool = new DesktopHistoryPool(() => {})
  const client = {}
  const address = { kind: 'session' as const, sessionId: SessionId(id) }
  const header = { id: address.sessionId, version: 2, createdAt: 0, isSeeded: false }
  const entries: DesktopHistoryWindow['entries'] = Array.from({ length: 257 }, (_, seq) => ({
    type: 'event', event: { type: 'turn/start', seq, time: seq, data: { turn: seq } },
  }))
  pool.reset('owner')
  pool.authorize(client, 'owner')
  return { pool, client, address, header, entries }
}

it('reuses local records across a ticket change only after the Host confirms the old version prefix', async () => {
  const { pool, client, address, header, entries } = fixture('rewound')
  const reads: { startSeq: number; endSeq: number }[] = []
  const hints: (string | undefined)[] = []
  let version = 'old'
  pool.setHistoryVersionReader(async (_id, range, knownHistoryVersion?: string) => {
    const cursor = version === 'old' ? 255 : 256
    const receipt = { version, cursor, liveCursor: cursor }
    if (range === undefined) return receipt
    reads.push(range)
    hints.push(knownHistoryVersion)
    return {
      ...receipt,
      ...(version === 'new' && knownHistoryVersion === 'old' ? proof : {}),
      window: { header, entries: entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0 },
    }
  })
  const old = pool.open(client, address, undefined)!.ticket
  await pool.retain(client, old, { ...firstPage, historyVersion: 'old' })
  expect(pool.usage(client).entries).toHaveLength(1)
  pool.invalidateHistoryVersion(address.sessionId)
  expect(pool.usage(client).entries).toEqual([])
  expect(await pool.seek(client, old, { ...prefix, historyVersion: 'old' })).toBeUndefined()
  version = 'new'
  const fresh = pool.open(client, address, undefined)!.ticket
  await pool.retain(client, fresh, { ...tail, historyVersion: 'new' })
  expect(hints).toEqual([undefined, 'old'])
  expect(await pool.seek(client, fresh, { ...prefix, historyVersion: 'new' })).toMatchObject({
    entries: entries.slice(252, 254), historyVersion: 'new',
  })
  expect(reads).toEqual([firstPage, tail])
})

it('confirms a retained relay prefix by version without transferring its records again', async () => {
  const scope = { serverId: '1234abcd', cacheEpoch: 'pairing', cacheRevision: 1 }
  const { pool, client, address, header, entries } = fixture(`zr~${scope.serverId}~rewound`)
  pool.route(client, { ...scope, available: true, routeEpoch: 'route', historyPageVersion: 4 })
  const reads: [number, string | undefined][] = []
  pool.setRelayPageReader(async (_id, _scope, cursor, before, _signal, ifVersion) => {
    reads.push([before, ifVersion])
    if (cursor === 255) return { cursor, header, records: entries.slice(0, 256), historyVersion: 'old', hasMore: false }
    if (ifVersion === 'new') return { historyVersion: 'new', notModified: true }
    if (before !== 257) return undefined
    return {
      cursor, header, records: entries.slice(256), historyVersion: 'new', hasMore: true,
      ...(ifVersion === 'old' ? proof : {}),
    }
  })
  const old = pool.open(client, address, scope)!.ticket
  await pool.relayWarm(client, old, { ...firstPage, throughSeq: 255 })
  expect(pool.usage(client).entries).toHaveLength(1)
  pool.invalidateHistoryVersion(address.sessionId, scope)
  expect(pool.usage(client).entries).toEqual([])
  expect(await pool.relaySeek(client, old, { ...prefix, throughSeq: 255 })).toBeUndefined()
  const fresh = pool.open(client, address, scope)!.ticket
  expect(await pool.relaySeek(client, fresh, { ...tail, throughSeq: 256 })).toMatchObject({ historyVersion: 'new' })
  expect(reads).toEqual([[256, undefined], [257, 'old']])
  expect(await pool.relaySeek(client, fresh, { ...prefix, throughSeq: 256 })).toMatchObject({
    entries: entries.slice(252, 254), historyVersion: 'new',
  })
  expect(reads).toEqual([[256, undefined], [257, 'old'], [254, 'new']])
})

it('recovers a local version suspended by a late notice only for ranges fetched again', async () => {
  const { pool, client, address, header, entries } = fixture('late-local')
  const reads: { startSeq: number; endSeq: number }[] = []
  pool.setHistoryVersionReader(async (_id, range) => {
    const receipt = { version: 'new', cursor: 256, liveCursor: 256 }
    if (range === undefined) return receipt
    reads.push(range)
    return { ...receipt, window: { header, entries: entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0 } }
  })
  const old = pool.open(client, address, undefined)!.ticket
  await pool.retain(client, old, { ...firstPage, historyVersion: 'new' })
  await pool.retain(client, old, { ...tail, historyVersion: 'new' })
  pool.adopt(client, old, { ...tail, historyVersion: 'new' })
  expect(await pool.candidate(client, old)).toBeDefined()
  pool.invalidateHistoryVersion(address.sessionId)
  const request = { ...prefix, historyVersion: 'new' }
  expect(await pool.seek(client, old, request)).toBeUndefined()
  const fresh = pool.open(client, address, undefined)!.ticket
  expect(await pool.candidate(client, fresh)).toBeUndefined()
  await pool.retain(client, fresh, { ...tail, historyVersion: 'new' })
  expect(await pool.seek(client, fresh, { ...tail, historyVersion: 'new' })).toMatchObject({ entries: entries.slice(256) })
  expect(pool.usage(client).entries).toHaveLength(1)
  expect(await pool.candidate(client, fresh)).toBeUndefined()
  expect(await pool.seek(client, fresh, request)).toMatchObject({ entries: entries.slice(252, 254) })
  expect(reads).toEqual([firstPage, tail, tail, prefix])
})

it('refetches relay records when a delayed rewind notice suspends the already confirmed new version', async () => {
  const scope = { serverId: '1234abcd', cacheEpoch: 'pairing', cacheRevision: 1 }
  const { pool, client, address, header, entries } = fixture(`zr~${scope.serverId}~late`)
  pool.route(client, { ...scope, available: true, routeEpoch: 'route', historyPageVersion: 4 })
  const reads: [number, string | undefined][] = []
  let invalidate = false
  pool.setRelayPageReader(async (_id, _scope, cursor, before, _signal, ifVersion) => {
    reads.push([before, ifVersion])
    if (invalidate) throw Object.assign(new Error('rewound'), { code: 'history-version-changed' })
    const historyVersion = cursor === 255 ? 'old' : 'new'
    if (ifVersion === historyVersion) return { historyVersion, notModified: true }
    const start = before === 257 ? 256 : 0
    return {
      cursor, header, historyVersion, records: entries.slice(start, before), hasMore: start > 0,
      ...(ifVersion === 'old' ? proof : {}),
    }
  })
  const open = () => pool.open(client, address, scope)!.ticket
  const old = open()
  await pool.relayWarm(client, old, { ...firstPage, throughSeq: 255 })
  invalidate = true
  expect(await pool.relaySeek(client, old, { ...prefix, throughSeq: 255 })).toBeUndefined()
  invalidate = false
  const current = open()
  const latest = { ...tail, throughSeq: 256 }
  await pool.relayWarm(client, current, latest)
  expect(await pool.candidate(client, current)).toBeDefined()
  pool.invalidateHistoryVersion(address.sessionId, scope)
  reads.length = 0
  expect(await pool.relaySeek(client, current, latest)).toBeUndefined()
  const fresh = open()
  expect(await pool.candidate(client, fresh)).toBeUndefined()
  expect(await pool.relaySeek(client, fresh, latest)).toMatchObject({ historyVersion: 'new', entries: entries.slice(256) })
  expect(reads).toEqual([[257, 'new'], [257, undefined]])
  expect(pool.usage(client).entries).toHaveLength(1)
  expect(await pool.candidate(client, fresh)).toBeUndefined()
  expect(await pool.relaySeek(client, fresh, { ...prefix, throughSeq: 256 })).toMatchObject({ entries: entries.slice(252, 254) })
  expect(reads.at(-1)).toEqual([254, undefined])
})
