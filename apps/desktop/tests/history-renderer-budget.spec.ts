/** Renderer history and Main's shared pages consume the same byte budgets. */
import { BYTES_PER_MIB as MiB, type DesktopHistoryAllocation, type DesktopHistoryWindow } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, it } from 'vitest'
import { DesktopHistoryPool } from '../src/history-cache.ts'

const owner = 'browser-owner'
const local = { kind: 'session', sessionId: SessionId('local') } as const
const other = { kind: 'session', sessionId: SessionId('other') } as const
const scope = { serverId: '1234abcd', cacheEpoch: 'grant', cacheRevision: 1 }
const remote = { kind: 'session', sessionId: SessionId(`zr~${scope.serverId}~remote`) } as const
const route = { ...scope, routeEpoch: 'first-leg', available: true, historyPageVersion: 4 } as const

function setup(totalMiB = 2) {
  const pool = new DesktopHistoryPool(() => {})
  const first = {}
  const second = {}
  pool.reset(owner)
  for (const client of [first, second]) expect(pool.authorize(client, owner)).toBe(true)
  pool.budget(first, 1, totalMiB, 1)
  return { pool, first, second }
}

function allocation(estimatedBytes: number, address = local): DesktopHistoryAllocation {
  return { address, estimatedBytes }
}

function history(): DesktopHistoryWindow {
  return {
    header: { id: local.sessionId, version: 2, createdAt: 0, isSeeded: false },
    entries: [{ type: 'event', event: { type: 'turn/start', seq: 0, time: 0, data: { turn: 0 } } }],
    hasMore: false,
  }
}

it('replaces the reporting window’s absolute allocation and clears only that window', () => {
  const { pool, first, second } = setup()
  expect(pool.renderer(first, allocation(70))).toBe(true)
  expect(pool.renderer(first, allocation(70))).toBe(true)
  expect(pool.renderer(second, allocation(30))).toBe(true)
  expect(pool.usage(first)).toMatchObject({ usedBytes: 100, entries: [allocation(100)] })
  expect(pool.renderer(first, allocation(120, other))).toBe(true)
  expect(pool.usage(second).usedBytes).toBe(150)
  expect(pool.usage(second).entries).toEqual(expect.arrayContaining([allocation(30), allocation(120, other)]))
  expect(pool.renderer(first, undefined)).toBe(true)
  expect(pool.usage(first)).toMatchObject({ usedBytes: 30, entries: [allocation(30)] })
  pool.detach(second)
  expect(pool.usage(first)).toMatchObject({ usedBytes: 0, entries: [] })
  expect(pool.renderer(second, allocation(1))).toBe(false)
})

it('enforces the per-Session limit across windows even when the global pool has space', () => {
  const { pool, first, second } = setup()
  expect(pool.renderer(first, allocation(MiB - 1))).toBe(true)
  expect(pool.renderer(second, allocation(1))).toBe(true)
  expect(pool.renderer(second, allocation(2))).toBe(false)
  expect(pool.renderer(first, allocation(MiB + 1, other))).toBe(false)
  expect(pool.usage(second)).toMatchObject({ usedBytes: MiB, entries: [allocation(MiB)] })
  expect(pool.renderer(first, allocation(MiB, other))).toBe(true)
  expect(pool.usage(second).usedBytes).toBe(MiB + 1)
})

it('counts private relay allocations against the global limit without exposing their metadata', () => {
  const { pool, first, second } = setup(1)
  pool.route(first, route)
  const report = { address: remote, scope, estimatedBytes: MiB - 1 }
  expect(pool.renderer(first, report)).toBe(true)
  expect(pool.usage(second)).toMatchObject({ usedBytes: 0, entries: [] })
  expect(pool.renderer(second, allocation(2))).toBe(false)
  expect(pool.renderer(second, allocation(1))).toBe(true)
  expect(pool.usage(first).usedBytes).toBe(MiB)
  expect(pool.usage(second)).toMatchObject({ usedBytes: 1, entries: [allocation(1)] })
  pool.detach(first)
  expect(pool.renderer(second, allocation(MiB))).toBe(true)
})

it('rejects unverified reports and releases exactly the departing document’s allocation on owner mismatch', () => {
  const { pool, first, second } = setup()
  const outsider = {}
  expect(pool.renderer(outsider, allocation(1))).toBe(false)
  expect(pool.renderer(first, allocation(100))).toBe(true)
  expect(pool.renderer(second, allocation(200))).toBe(true)
  expect(pool.authorize(first, 'unverified')).toBe(false)
  expect(pool.renderer(first, allocation(1))).toBe(false)
  expect(pool.usage(first).entries).toEqual([])
  expect(pool.usage(second)).toMatchObject({ usedBytes: 200, entries: [allocation(200)] })
  pool.withdraw(second)
  expect(pool.authorize(first, owner)).toBe(true)
  expect(pool.usage(first).entries).toEqual([])
  expect(pool.renderer(first, allocation(100))).toBe(true)
  pool.reset('replacement-owner')
  expect(pool.authorize(second, 'replacement-owner')).toBe(true)
  expect(pool.usage(second).usedBytes).toBe(0)
  expect(pool.renderer(first, allocation(1))).toBe(false)
})

it('requires each document’s exact relay grant and retires allocations on rotation and revocation', () => {
  const { pool, first, second } = setup()
  const report = { address: remote, scope, estimatedBytes: 128 }
  pool.route(first, route)
  expect(pool.renderer(first, { address: remote, estimatedBytes: 128 })).toBe(false)
  expect(pool.renderer(first, { ...report, address: local })).toBe(false)
  expect(pool.renderer(second, report)).toBe(false)
  expect(pool.renderer(first, report)).toBe(true)
  pool.route(second, { ...route, routeEpoch: 'second-leg' })
  expect(pool.renderer(second, report)).toBe(true)
  expect(pool.usage(first).entries).toEqual([{ ...report, estimatedBytes: 256 }])
  const next = { ...scope, cacheEpoch: 'replacement', cacheRevision: 2 }
  pool.route(first, { ...route, ...next, routeEpoch: 'replacement-leg' })
  expect(pool.renderer(second, report)).toBe(false)
  expect(pool.renderer(second, { ...report, scope: next })).toBe(false)
  expect(pool.usage(first).usedBytes).toBe(0)
  expect(pool.renderer(first, { ...report, scope: next })).toBe(true)
  pool.route(first, {
    serverId: next.serverId, routeEpoch: 'revocation', available: false,
    revokedCacheEpoch: next.cacheEpoch, cacheRevision: next.cacheRevision,
  })
  expect(pool.renderer(first, { ...report, scope: next })).toBe(false)
  expect(pool.renderer(second, allocation(MiB))).toBe(true)
  expect(pool.renderer(first, allocation(MiB, other))).toBe(true)
})

it('releases every window’s allocation for a revoked Session while preserving unrelated allocations', () => {
  const { pool, first, second } = setup()
  const third = {}
  expect(pool.authorize(third, owner)).toBe(true)
  expect(pool.renderer(first, allocation(10))).toBe(true)
  expect(pool.renderer(second, allocation(20))).toBe(true)
  expect(pool.renderer(third, allocation(30, other))).toBe(true)
  pool.revoke(first, local.sessionId, undefined)
  expect(pool.usage(second)).toMatchObject({ usedBytes: 30, entries: [allocation(30, other)] })
})

it.each(['paged', 'suffix'] as const)('includes shared %s bytes once and yields Main space for the same Session', async (kind) => {
  const { pool, first, second } = setup()
  const window = history()
  if (kind === 'paged') pool.setHistoryVersionReader(async () => ({ version: 'v1', cursor: 0, window }))
  const retain = async () => {
    const checkout = pool.open(first, local, undefined)!
    if (kind === 'paged') {
      await pool.retain(first, checkout.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })
    }
    pool.release(first, checkout.ticket, kind === 'suffix' ? window : undefined, false)
  }
  await retain()
  const shared = pool.usage(first).usedBytes
  expect(shared).toBeGreaterThan(0)
  expect(pool.renderer(first, allocation(MiB - shared - 1))).toBe(true)
  expect(pool.renderer(second, allocation(1))).toBe(true)
  expect(pool.usage(first)).toMatchObject({ usedBytes: MiB, entries: [allocation(MiB)] })
  expect(pool.renderer(first, allocation(MiB - 1))).toBe(true)
  expect(pool.usage(second)).toMatchObject({ usedBytes: MiB, entries: [allocation(MiB)] })
  await retain()
  expect(pool.usage(first).usedBytes).toBe(MiB)
  expect(pool.renderer(first, undefined)).toBe(true)
  expect(pool.usage(second).entries).toEqual([allocation(1)])
  await retain()
  expect(pool.usage(first).entries).toEqual([allocation(shared + 1)])
})

it('checks the remaining global budget when a pending Host page arrives', async () => {
  const { pool, first, second } = setup(1)
  const requested = Promise.withResolvers<undefined>()
  const response = Promise.withResolvers<DesktopHistoryWindow>()
  pool.setHistoryVersionReader(async () => {
    requested.resolve(undefined)
    return { version: 'v1', cursor: 0, window: await response.promise }
  })
  const { ticket } = pool.open(first, local, undefined)!
  const pending = pool.retain(first, ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })
  try {
    await requested.promise
    expect(pool.renderer(second, allocation(MiB, other))).toBe(true)
  } finally {
    response.resolve(history())
    await pending
  }
  expect(pool.usage(first)).toMatchObject({ usedBytes: MiB, entries: [allocation(MiB, other)] })
  pool.detach(second)
  expect(pool.usage(first).usedBytes).toBe(0)
})

it('makes room for another Session by discarding a shared suffix before rejecting a renderer', () => {
  const { pool, first, second } = setup(1)
  pool.release(first, pool.open(first, local, undefined)!.ticket, history(), false)
  expect(pool.usage(first).usedBytes).toBeGreaterThan(0)
  expect(pool.renderer(second, allocation(MiB, other))).toBe(true)
  expect(pool.usage(first)).toMatchObject({ usedBytes: MiB, entries: [allocation(MiB, other)] })
  expect(pool.open(first, local, undefined)?.window).toBeUndefined()
})
