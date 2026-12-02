/** Main releases a warm opening body only for the exact range a current cut still covers. */
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, it } from 'vitest'
import type { DesktopHistoryOpening, DesktopHistoryWindow } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionAddress } from '@deepseek-ai/dsh-api-session-controller/types'
import { DesktopHistoryPool, type DesktopHistoryVersion } from '../src/history-cache.ts'

const OWNER = 'owner-one'
const VERSION = 'version-one'
const ADDRESS: SessionAddress = { kind: 'session', sessionId: SessionId('warm-pool') }

function windowOf(count: number, version = VERSION): DesktopHistoryWindow {
  const entries = Array.from({ length: count }, (_, index) => ({
    type: 'event' as const,
    event: { type: 'turn/start', seq: index, time: index, data: { turn: index } },
  }))
  return { header: { id: ADDRESS.kind === 'session' ? ADDRESS.sessionId : SessionId('x'), version: 2, createdAt: 0, isSeeded: false }, entries, hasMore: false, historyVersion: version }
}

/** A pool whose private Host answers with one controllable receipt, replaying records for range reads. */
function poolWith(receipt: () => DesktopHistoryVersion | undefined) {
  const pool = new DesktopHistoryPool(() => {})
  pool.reset(OWNER)
  pool.setHistoryVersionReader(async (_id, range) => {
    const current = receipt()
    if (current === undefined) return undefined
    if (range === undefined) return current
    // The Host reads the requested bounded slice from its own log at this cut.
    const entries = Array.from({ length: range.endSeq - range.startSeq }, (_, index) => ({
      type: 'event' as const,
      event: { type: 'turn/start', seq: range.startSeq + index, time: range.startSeq + index, data: { turn: range.startSeq + index } },
    }))
    return { ...current, window: { ...windowOf(0, current.version), entries } }
  })
  return pool
}

it('releases a candidate only for the retained range the current cut still ends at', async () => {
  let receipt: DesktopHistoryVersion = { version: VERSION, cursor: 2, liveCursor: 2 }
  const pool = poolWith(() => receipt)
  const client = {}
  pool.authorize(client, OWNER)
  const checkout = pool.open(client, ADDRESS, undefined)
  expect(checkout?.paged).toBe(true)
  const ticket = checkout!.ticket
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  const staged = await pool.candidate(client, ticket)
  expect(staged?.entries.map(entry => entry.event.seq)).toEqual([0, 1, 2])
  expect(staged && { historyVersion: staged.historyVersion, startSeq: staged.startSeq, endSeq: staged.endSeq })
    .toEqual({ historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  // The journal appends: the held range no longer ends at the current cut.
  receipt = { version: VERSION, cursor: 4, liveCursor: 4 }
  expect(await pool.candidate(client, ticket)).toBeUndefined()
  // A replaced generation invalidates the held range as well.
  receipt = { version: 'version-two', cursor: 2, liveCursor: 2 }
  expect(await pool.candidate(client, ticket)).toBeUndefined()
})

it('withholds a candidate whose range is no longer retained or belongs to another version', async () => {
  const pool = poolWith(() => ({ version: VERSION, cursor: 2, liveCursor: 2 }))
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  // A descriptor adopted before any page is retained describes a body Main cannot produce,
  // so it is dropped rather than kept as a promise of bytes that do not exist.
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeUndefined()
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeUndefined()
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeDefined()
  // A descriptor under a different version never matches the retained generation.
  pool.adopt(client, ticket, { historyVersion: 'version-two', startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeUndefined()
})

it('drops the held opening when its Session is invalidated', async () => {
  const pool = poolWith(() => ({ version: VERSION, cursor: 2, liveCursor: 2 }))
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeDefined()
  pool.invalidateHistoryVersion(ADDRESS.kind === 'session' ? ADDRESS.sessionId : SessionId('x'))
  expect(await pool.candidate(client, ticket)).toBeUndefined()
})

it('refuses to release a candidate from a checkout the document no longer owns', async () => {
  const pool = poolWith(() => ({ version: VERSION, cursor: 2, liveCursor: 2 }))
  const owner = {}
  const other = {}
  pool.authorize(owner, OWNER)
  pool.authorize(other, OWNER)
  const ticket = pool.open(owner, ADDRESS, undefined)!.ticket
  await pool.retain(owner, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  pool.adopt(owner, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(other, ticket)).toBeUndefined()
  expect(await pool.candidate(owner, ticket)).toBeDefined()
  pool.detach(owner)
  expect(await pool.candidate(owner, ticket)).toBeUndefined()
})

it('keeps a legacy suffix out of the warm path and leaves its window unchanged', async () => {
  const pool = poolWith(() => ({ version: VERSION, cursor: 2, liveCursor: 2 }))
  const client = {}
  pool.authorize(client, OWNER)
  const checkout = pool.open(client, ADDRESS, undefined)!
  expect(checkout.window).toBeUndefined()
  // A legacy caller records no opening: there is nothing to release as a warm body.
  const opening: DesktopHistoryOpening = { historyVersion: VERSION, startSeq: 0, endSeq: 3 }
  pool.adopt(client, checkout.ticket, opening)
  expect(await pool.candidate(client, checkout.ticket)).toBeUndefined()
})

it('rejects a candidate range wider than one warm opening', async () => {
  const pool = poolWith(() => ({ version: VERSION, cursor: 599, liveCursor: 599 }))
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 600 })
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 600 })
  expect(await pool.candidate(client, ticket)).toBeUndefined()
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 88, endSeq: 600 })
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 88, endSeq: 600 })
  expect((await pool.candidate(client, ticket))?.entries).toHaveLength(512)
})

it('does not let a retained window double as a warm candidate', async () => {
  const pool = poolWith(() => ({ version: VERSION, cursor: 2, liveCursor: 2 }))
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  void windowOf(3)
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  // Retention alone never produces a body: only an accepted opening descriptor does.
  expect(await pool.candidate(client, ticket)).toBeUndefined()
})

it('follows the live journal end, not the attested receipt cursor', async () => {
  // A follow opens at the live end. When the attested cut lags the live end, a body that
  // reaches only the attested cut cannot replace the opening.
  let receipt: DesktopHistoryVersion = { version: VERSION, cursor: 2, liveCursor: 2 }
  const pool = poolWith(() => receipt)
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeDefined()
  // The live end advances while the attested cut does not: the held body now falls short.
  receipt = { version: VERSION, cursor: 2, liveCursor: 5 }
  expect(await pool.candidate(client, ticket)).toBeUndefined()
  expect(await pool.verify(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })).toBe(false)
})

it('reports no candidate when the private Host omits the live cut', async () => {
  // Without a live cut the warm path cannot know which cut a follow will open at.
  const pool = poolWith(() => ({ version: VERSION, cursor: 2 }))
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeUndefined()
})

it('drops the accepted descriptor once its pages can no longer be reproduced', async () => {
  const pool = poolWith(() => ({ version: VERSION, cursor: 2, liveCursor: 2 }))
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeDefined()
  // Evicting the retained pages leaves the descriptor without a body.
  pool.invalidateHistoryVersion(ADDRESS.kind === 'session' ? ADDRESS.sessionId : SessionId('x'))
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeUndefined()
  // Re-adopting after the body is gone must not resurrect a partial range.
  expect(await pool.verify(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })).toBe(false)
})

it('rejects a verification for a descriptor the document never adopted', async () => {
  const pool = poolWith(() => ({ version: VERSION, cursor: 2, liveCursor: 2 }))
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  // No adopt: Main has no descriptor, so no request may be authorized.
  expect(await pool.verify(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })).toBe(false)
})

it('verifies a descriptor that crossed IPC as a structured clone', async () => {
  // Every IPC argument is cloned, so verify must compare fields, not object identity.
  const pool = poolWith(() => ({ version: VERSION, cursor: 2, liveCursor: 2 }))
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  const crossing = structuredClone({ historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.verify(client, ticket, crossing)).toBe(true)
  // A clone naming a different range is still refused.
  expect(await pool.verify(client, ticket, structuredClone({ historyVersion: VERSION, startSeq: 1, endSeq: 3 }))).toBe(false)
  expect(await pool.verify(client, ticket, structuredClone({ historyVersion: 'version-two', startSeq: 0, endSeq: 3 }))).toBe(false)
})

it('drops a descriptor together with the last page it described', async () => {
  // A descriptor must not outlive the bytes it stands for. The page LRU removes a Session's
  // entry when its last page leaves, so no later open can claim a body Main no longer holds.
  const pool = poolWith(() => ({ version: VERSION, cursor: 2, liveCursor: 2 }))
  const client = {}
  pool.authorize(client, OWNER)
  const ticket = pool.open(client, ADDRESS, undefined)!.ticket
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  pool.adopt(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeDefined()
  expect(pool.usage(client).entries).toHaveLength(1)
  // The Host reports a new generation: pages and descriptor are discarded together.
  pool.invalidateHistoryVersion(ADDRESS.kind === 'session' ? ADDRESS.sessionId : SessionId('x'))
  expect(pool.usage(client).entries).toHaveLength(0)
  await pool.retain(client, ticket, { historyVersion: VERSION, startSeq: 0, endSeq: 3 })
  expect(await pool.candidate(client, ticket)).toBeUndefined()
  expect(await pool.verify(client, ticket, structuredClone({ historyVersion: VERSION, startSeq: 0, endSeq: 3 }))).toBe(false)
})
