/**
 * Exercises the isolated Desktop document-invalidation acknowledgement collector.
 *
 * The collector is pure state, so every document identity and every "Main handed this document a
 * publication" fact is fed explicitly. A passing case proves collection only: it never claims
 * that Electron delivered a queued frame, that a renderer applied an invalidation, or that a real
 * preload token survived a document swap.
 */
import { expect, it } from 'vitest'
import {
  HistoryDocumentAckCollector,
  type HistoryDocumentAckResult,
  type HistoryDocumentAckWait,
  type HistoryDocumentGeneration,
  type HistoryDocumentRetirement,
  type HistoryDocumentScope,
} from '../src/history-document-ack.ts'
import type { SessionAddress } from '@deepseek-ai/dsh-api-session-controller/types'

const MAIN = 'main-1'
const HOST = 'host-a'

function scope(sessionId: string, hostProfile = HOST): HistoryDocumentScope {
  return { hostProfile, address: { kind: 'session', sessionId } as SessionAddress }
}

/** Mutable clock so deadline behavior is exact rather than timing-dependent. */
function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let value = start
  return { now: () => value, advance: (ms) => { value += ms } }
}

function setup(overrides: { maxRetiredGenerations?: number; maxRetiredTotal?: number; deadlineMs?: number } = {}) {
  const time = clock()
  const perScope = overrides.maxRetiredGenerations ?? 8
  const ack = new HistoryDocumentAckCollector(MAIN, {
    maxRetiredPerScope: perScope,
    maxRetiredTotal: overrides.maxRetiredTotal ?? perScope,
    deadlineMs: overrides.deadlineMs ?? 5_000,
  }, time.now)
  return { ack, time }
}

/** Narrows an opened handle, failing the case when the collector allocated nothing. */
function opened(collectorInstance: HistoryDocumentAckCollector, target: HistoryDocumentScope): HistoryDocumentGeneration {
  const handle = collectorInstance.open(target)
  if (handle === undefined) throw new Error('expected the collector to mint a handle')
  return handle
}

/** Narrows a retirement to its pending wait, failing the case when no wait was issued. */
function pending(retirement: HistoryDocumentRetirement): HistoryDocumentAckWait {
  if (retirement.kind !== 'pending') throw new Error(`expected a pending wait, received ${retirement.kind}`)
  return retirement.wait
}

/** Narrows a retirement to the settled result of a generation with no live holders. */
function settled(retirement: HistoryDocumentRetirement): HistoryDocumentAckResult {
  if (retirement.kind !== 'settled') throw new Error(`expected a settled result, received ${retirement.kind}`)
  return retirement.result
}

it('confirms only after every captured holder acknowledges, in either order', () => {
  for (const reverse of [false, true]) {
    const { ack } = setup()
    const generation = opened(ack, scope('s1'))
    const first = {}
    const second = {}
    ack.admit(generation, first)
    ack.admit(generation, second)
    const wait = pending(ack.retire(generation))

    const order = reverse ? [second, first] : [first, second]
    expect(ack.acknowledge(wait, order[0]!).counted).toBe(true)
    expect(ack.snapshot(wait)?.acknowledged).toEqual([order[0]])
    const receipt = ack.acknowledge(wait, order[1]!)
    expect(receipt.result).toMatchObject({ outcome: 'confirmed', holders: 2, acknowledged: 2 })
    expect(ack.retiredCount).toBe(0)
    expect(ack.snapshot(wait)).toBeUndefined()
  }
})

it('captures only admitted documents, so an observer cannot confirm the wait', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const holder = {}
  const observer = {}
  ack.admit(generation, holder)
  const wait = pending(ack.retire(generation))

  expect(ack.acknowledge(wait, observer)).toEqual({ counted: false })
  expect(ack.snapshot(wait)).toMatchObject({ holders: [holder], acknowledged: [] })
  expect(ack.acknowledge(wait, holder).result?.outcome).toBe('confirmed')
})

it('keys documents by object identity, so a holder whose name contains a separator still counts', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  // An adapter may use any object as its document token. Nothing about it is parsed, so a token
  // whose own name contains '#' is captured and can confirm rather than being silently dropped.
  const tricky = { name: 'doc#1', nested: 'a#b#c' }
  ack.admit(generation, tricky)
  const wait = pending(ack.retire(generation))

  expect(ack.snapshot(wait)?.holders).toEqual([tricky])
  expect(ack.acknowledge(wait, { name: 'doc#1', nested: 'a#b#c' }).counted).toBe(false)
  expect(ack.acknowledge(wait, tricky).result).toMatchObject({ outcome: 'confirmed', holders: 1, acknowledged: 1 })
})

it('admits a document twice as one holder and ignores duplicate acknowledgements', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const a = {}
  const b = {}
  ack.admit(generation, a)
  ack.admit(generation, a)
  ack.admit(generation, b)
  const wait = pending(ack.retire(generation))
  expect(ack.snapshot(wait)?.holders).toHaveLength(2)

  expect(ack.acknowledge(wait, a).counted).toBe(true)
  expect(ack.acknowledge(wait, a).counted).toBe(false)
  expect(ack.snapshot(wait)).toMatchObject({ acknowledged: [a] })
  expect(ack.acknowledge(wait, b).result?.outcome).toBe('confirmed')
})

it('ignores a forged, earlier, higher or wrong-Main wait', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(generation, holder)
  const wait = pending(ack.retire(generation))

  expect(ack.acknowledge({ ...wait, revision: wait.revision - 1 }, holder).counted).toBe(false)
  expect(ack.acknowledge({ ...wait, revision: wait.revision + 1 }, holder).counted).toBe(false)
  expect(ack.acknowledge({ ...wait, mainInstance: 'main-2' }, holder).counted).toBe(false)
  expect(ack.acknowledge({ ...wait, scope: scope('s2') }, holder).counted).toBe(false)
  expect(ack.acknowledge({ ...wait, generation: wait.generation + 1 }, holder).counted).toBe(false)
  expect(ack.snapshot(wait)).toMatchObject({ holders: [holder], acknowledged: [] })
  expect(ack.acknowledge(wait, holder).result?.outcome).toBe('confirmed')
})

it('refuses a document whose token was replaced, and the successor cannot satisfy the old wait', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const oldDocument = {}
  const newDocument = {}
  ack.admit(generation, oldDocument)
  const wait = pending(ack.retire(generation))
  ack.remove(generation, oldDocument)

  // A replacement document on the same WebContents was never captured and reuses no authority.
  expect(ack.acknowledge(wait, newDocument).counted).toBe(false)
  // The old queued frame carries the replaced token. The collector refuses it; this case asserts
  // that refusal only, not that Electron delivered such a frame.
  expect(ack.acknowledge(wait, oldDocument).counted).toBe(false)
  expect(ack.retiredCount).toBe(0)
})

it('completes when the last holder document is destroyed, and the retired handle admits nothing', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const a = {}
  const b = {}
  ack.admit(generation, a)
  ack.admit(generation, b)
  const wait = pending(ack.retire(generation))

  expect(ack.acknowledge(wait, a).counted).toBe(true)
  expect(ack.remove(generation, b)).toMatchObject({ outcome: 'confirmed', holders: 2, acknowledged: 1 })

  // The retired handle is invalid, so a later document cannot hold the old generation again.
  const later = {}
  expect(ack.admit(generation, later)).toBe('closed')
  expect(ack.retire(generation)).toMatchObject({ kind: 'refused', reason: 'closed', outcome: 'unconfirmed' })
})

it('reuses the live handle when a scope is opened again, preserving admitted documents', () => {
  const { ack } = setup()
  const first = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(first, holder)

  // A second open of a live scope must not mint a new generation or drop capture-time evidence.
  const again = opened(ack, scope('s1'))
  expect(again).toBe(first)
  const wait = pending(ack.retire(again))
  expect(ack.snapshot(wait)?.holders).toEqual([holder])
  expect(ack.acknowledge(wait, holder).result?.outcome).toBe('confirmed')
})

it('refuses a handle the collector never issued, without reading a number from it', () => {
  const { ack } = setup()
  const real = opened(ack, scope('s1'))
  // A fabricated handle is only a foreign object; the collector compares identity and refuses it.
  const forged = { scope: scope('s1') } as HistoryDocumentGeneration
  expect(ack.admit(forged, {})).toBe('closed')
  expect(ack.retire(forged)).toMatchObject({ kind: 'refused', reason: 'closed' })
  // The real handle is unaffected by forged traffic.
  expect(ack.admit(real, {})).toBe(true)
})

it('keeps Host/profile scopes independent for the same Session', () => {
  const { ack } = setup()
  const a = opened(ack, scope('s1', 'host-a'))
  const b = opened(ack, scope('s1', 'host-b'))
  const holderA = {}
  const holderB = {}
  ack.admit(a, holderA)
  ack.admit(b, holderB)
  const wait = pending(ack.retire(a))

  expect(ack.acknowledge(wait, holderB)).toEqual({ counted: false })
  expect(ack.snapshot(wait)).toMatchObject({ holders: [holderA] })
  expect(ack.acknowledge(wait, holderA).result?.outcome).toBe('confirmed')
})

it('allocates independent monotonic revisions and accepts them out of order', () => {
  const { ack } = setup()
  const s1 = opened(ack, scope('s1'))
  const s2 = opened(ack, scope('s2'))
  const a = {}
  const b = {}
  ack.admit(s1, a)
  ack.admit(s2, b)
  const first = pending(ack.retire(s1))
  const second = pending(ack.retire(s2))
  expect(second.revision).toBeGreaterThan(first.revision)

  expect(ack.acknowledge(second, b).result).toMatchObject({ outcome: 'confirmed', revision: second.revision })
  expect(ack.acknowledge(first, b).counted).toBe(false)
  expect(ack.acknowledge(first, a).result).toMatchObject({ outcome: 'confirmed', revision: first.revision })
})

it('stops counting an acknowledgement after the captured deadline without any timer callback', () => {
  const { ack, time } = setup({ deadlineMs: 100 })
  const generation = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(generation, holder)
  const wait = pending(ack.retire(generation))

  time.advance(100)
  // No expiry call: the collector enforces the same absolute deadline on the acknowledgement and
  // reports the unconfirmed outcome, so a caller that raced the timer still learns the result.
  expect(ack.acknowledge(wait, holder)).toMatchObject({ counted: false, result: { outcome: 'unconfirmed' } })
  // The wait is gone, so a timer firing afterwards finds nothing and cannot deliver a second result.
  expect(ack.expire(wait)).toBeUndefined()
  expect(ack.retiredCount).toBe(0)
  expect(ack.snapshot(wait)).toBeUndefined()
})

it('does not extend the deadline when the wait is inspected repeatedly', () => {
  const { ack, time } = setup({ deadlineMs: 100 })
  const generation = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(generation, holder)
  const wait = pending(ack.retire(generation))

  for (let elapsed = 0; elapsed < 90; elapsed += 10) {
    time.advance(10)
    ack.snapshot(wait)
  }
  // 90ms of repeated reads did not push the deadline out; 20ms later it still expires.
  expect(ack.acknowledge(wait, holder).counted).toBe(true)
  const other = setup({ deadlineMs: 100 })
  const g2 = opened(other.ack, scope('s1'))
  const h2 = {}
  other.ack.admit(g2, h2)
  const w2 = pending(other.ack.retire(g2))
  for (let elapsed = 0; elapsed < 90; elapsed += 10) { other.time.advance(10); other.ack.snapshot(w2) }
  other.time.advance(20)
  expect(other.ack.acknowledge(w2, h2).counted).toBe(false)
})

it('ends a wait as unconfirmed on expiry without changing the generation', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  ack.admit(generation, {})
  const wait = pending(ack.retire(generation))

  expect(ack.expire(wait)).toMatchObject({ outcome: 'unconfirmed', holders: 1, acknowledged: 0 })
  expect(ack.expire(wait)).toBeUndefined()
  // The generation does not revert, reopen, or roll forward: the handle stays retired.
  expect(ack.admit(generation, {})).toBe('closed')
  expect(ack.retiredCount).toBe(0)
})

it('reports a completed empty set distinctly from a refusal', () => {
  const { ack } = setup({ maxRetiredGenerations: 1 })
  const generation = opened(ack, scope('s1'))
  expect(settled(ack.retire(generation))).toMatchObject({ outcome: 'confirmed', holders: 0, acknowledged: 0 })
  expect(ack.retiredCount).toBe(0)
})

it('refuses at capacity, still invalidates the handle, and never evicts a live wait', () => {
  const { ack } = setup({ maxRetiredGenerations: 1 })
  const live = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(live, holder)
  const wait = pending(ack.retire(live))

  // A second retirement cannot be retained while the first is still owed.
  const blocked = opened(ack, scope('s2'))
  const staged = {}
  ack.admit(blocked, staged)
  expect(ack.retire(blocked)).toMatchObject({ kind: 'refused', reason: 'capacity', outcome: 'unconfirmed' })
  // The refused generation's handle is already invalid, so its staged publication cannot appear.
  expect(ack.admit(blocked, staged)).toBe('closed')
  // The live wait survived the refusal and can still be satisfied exactly once.
  expect(ack.snapshot(wait)).toMatchObject({ holders: [holder] })
  expect(ack.acknowledge(wait, holder).result?.outcome).toBe('confirmed')
  expect(ack.retiredCount).toBe(0)
})

it('retains a retired record only while a captured holder could still acknowledge it', () => {
  const { ack } = setup({ maxRetiredGenerations: 1 })
  const generation = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(generation, holder)
  const wait = pending(ack.retire(generation))
  expect(ack.retiredCount).toBe(1)

  expect(ack.acknowledge(wait, holder).result?.outcome).toBe('confirmed')
  expect(ack.retiredCount).toBe(0)

  // The freed slot admits a genuinely new retirement, and the drained wait stays dead.
  expect(ack.snapshot(wait)).toBeUndefined()
  const next = opened(ack, scope('s2'))
  ack.admit(next, {})
  expect(ack.retire(next)).toMatchObject({ kind: 'pending' })
})

it('keeps retained state bounded when scopes are opened and retired repeatedly', () => {
  const { ack } = setup({ maxRetiredGenerations: 2 })
  let pendingSeen = 0
  let refusedSeen = 0
  for (let index = 0; index < 20; index += 1) {
    const generation = opened(ack, scope(`session-${index}`))
    ack.admit(generation, {})
    const retirement = ack.retire(generation)
    if (retirement.kind === 'pending') {
      pendingSeen += 1
      // Drain immediately so the cap frees its slot.
      expect(ack.acknowledge(retirement.wait, [...(ack.snapshot(retirement.wait)?.holders ?? [])][0]!).result?.outcome)
        .toBe('confirmed')
    } else {
      refusedSeen += 1
      expect(retirement).toMatchObject({ kind: 'refused', outcome: 'unconfirmed' })
    }
  }
  // Every scope drained its record, so nothing is retained no matter how many scopes existed.
  expect(pendingSeen).toBe(20)
  expect(refusedSeen).toBe(0)
  expect(ack.retiredCount).toBe(0)
  // Twenty scopes came and went without leaving recorded state behind.
  expect(ack.scopeCount).toBe(0)
})

it('ends every pending wait as unavailable when the Main instance is replaced', () => {
  const { ack } = setup()
  const s1 = opened(ack, scope('s1'))
  const s2 = opened(ack, scope('s2'))
  const a = {}
  const b = {}
  ack.admit(s1, a)
  ack.admit(s2, b)
  const first = pending(ack.retire(s1))
  const second = pending(ack.retire(s2))

  expect(ack.replaceMain()).toMatchObject([{ outcome: 'unavailable' }, { outcome: 'unavailable' }])
  expect(ack.retiredCount).toBe(0)
  expect(ack.acknowledge(first, a).counted).toBe(false)
  expect(ack.acknowledge(second, b).counted).toBe(false)
  // A replaced instance admits nothing and retires nothing.
  expect(ack.admit(s1, a)).toBe('closed')
  expect(ack.retire(s2)).toMatchObject({ kind: 'refused', reason: 'closed' })
})

it('removing a document that owes no acknowledgement leaves the wait pending', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(generation, holder)
  const wait = pending(ack.retire(generation))

  expect(ack.remove(generation, {})).toBeUndefined()
  expect(ack.snapshot(wait)).toMatchObject({ holders: [holder] })
  expect(ack.acknowledge(wait, holder).result?.outcome).toBe('confirmed')
})

it('keeps an old scope tombstone-free: reopening a scope never resurrects a retired generation', () => {
  const { ack } = setup()
  const first = opened(ack, scope('s1'))
  const oldHolder = {}
  ack.admit(first, oldHolder)
  const wait = pending(ack.retire(first))
  expect(ack.acknowledge(wait, oldHolder).result?.outcome).toBe('confirmed')

  // Reopening the same scope after retirement mints a fresh handle; the old one stays dead.
  const second = opened(ack, scope('s1'))
  expect(second).not.toBe(first)
  expect(ack.admit(first, {})).toBe('closed')
  // The drained wait cannot be revived through the reopened scope.
  expect(ack.snapshot(wait)).toBeUndefined()
  expect(ack.expire(wait)).toBeUndefined()
  expect(ack.acknowledge(wait, oldHolder).counted).toBe(false)
})

it('treats a malformed wait as unknown rather than reconstructing one from it', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(generation, holder)
  const wait = pending(ack.retire(generation))

  const malformed = [
    { ...wait, revision: 0 },
    { ...wait, revision: -1 },
    { ...wait, revision: 1.5 },
    { ...wait, revision: Number.NaN },
    { ...wait, revision: Number.POSITIVE_INFINITY },
    { ...wait, generation: Number.NaN },
    { ...wait, generation: -1 },
    { ...wait, mainInstance: '' },
  ]
  for (const candidate of malformed) {
    expect(ack.acknowledge(candidate, holder).counted).toBe(false)
    expect(ack.snapshot(candidate)).toBeUndefined()
    expect(ack.expire(candidate)).toBeUndefined()
  }
  // None of that traffic disturbed the genuine wait.
  expect(ack.acknowledge(wait, holder).result?.outcome).toBe('confirmed')
})

it('enforces the per-scope cap separately from the total cap', () => {
  // A generous total still refuses a second retained wait in the SAME scope.
  const { ack } = setup({ maxRetiredGenerations: 1, maxRetiredTotal: 10 })
  const one = opened(ack, scope('s1'))
  ack.admit(one, {})
  expect(ack.retire(one)).toMatchObject({ kind: 'pending' })

  // A later generation of the same scope must not stack a second retained record.
  const two = opened(ack, scope('s1'))
  ack.admit(two, {})
  expect(ack.retire(two)).toMatchObject({ kind: 'refused', reason: 'capacity' })

  // Another scope still has headroom, which proves the per-scope bound bound first.
  const other = opened(ack, scope('s2'))
  ack.admit(other, {})
  expect(ack.retire(other)).toMatchObject({ kind: 'pending' })
})

it('enforces the total cap across scopes even when each scope is under its own cap', () => {
  const { ack } = setup({ maxRetiredGenerations: 5, maxRetiredTotal: 1 })
  const one = opened(ack, scope('s1'))
  const two = opened(ack, scope('s2'))
  ack.admit(one, {})
  ack.admit(two, {})
  expect(ack.retire(one)).toMatchObject({ kind: 'pending' })
  expect(ack.retire(two)).toMatchObject({ kind: 'refused', reason: 'capacity' })
  expect(ack.retiredCount).toBe(1)
})

it('releases a scope once it holds no current generation and owes nothing', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(generation, holder)
  const wait = pending(ack.retire(generation))
  ack.acknowledge(wait, holder)

  // The scope was pruned, so a wait naming it is unknown rather than a live target.
  expect(ack.scopeCount).toBe(0)
  expect(ack.snapshot(wait)).toBeUndefined()
  expect(ack.expire(wait)).toBeUndefined()
  expect(ack.retiredCount).toBe(0)
  // Reopening creates a genuinely fresh generation rather than reviving the old state.
  const reopened = opened(ack, scope('s1'))
  expect(ack.admit(reopened, {})).toBe(true)
})

it('targets the generation its handle denotes when two are retired in sequence', () => {
  const { ack } = setup()
  const gen1 = opened(ack, scope('s1'))
  const oldHolder = {}
  ack.admit(gen1, oldHolder)
  const wait1 = pending(ack.retire(gen1))

  const gen2 = opened(ack, scope('s1'))
  const newHolder = {}
  ack.admit(gen2, newHolder)
  const wait2 = pending(ack.retire(gen2))
  expect(wait2.generation).toBeGreaterThan(wait1.generation)

  // Removing a holder of the OLD generation must not drop anyone from the NEW one.
  expect(ack.remove(gen1, oldHolder)).toMatchObject({ outcome: 'confirmed', generation: wait1.generation })
  expect(ack.snapshot(wait2)).toMatchObject({ holders: [newHolder], acknowledged: [] })
  expect(ack.acknowledge(wait2, newHolder).result?.outcome).toBe('confirmed')
})

it('ends only the old wait when the same document is removed through the old handle', () => {
  // The reviewer's exact repro: one document spans two generations and the adapter reports its
  // removal with the stale handle. The old wait must end and the new wait must stay pending.
  const { ack } = setup()
  const document = {}
  const gen1 = opened(ack, scope('s1'))
  ack.admit(gen1, document)
  const wait1 = pending(ack.retire(gen1))

  const gen2 = opened(ack, scope('s1'))
  ack.admit(gen2, document)
  const wait2 = pending(ack.retire(gen2))

  expect(ack.remove(gen1, document)).toMatchObject({ outcome: 'confirmed', generation: wait1.generation })
  // The live generation still owes this document's acknowledgement.
  expect(ack.snapshot(wait2)).toMatchObject({ holders: [document], acknowledged: [] })
  expect(ack.acknowledge(wait2, document).result?.outcome).toBe('confirmed')
})

it('ignores removal through a handle the collector never issued', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(generation, holder)
  const wait = pending(ack.retire(generation))

  // A forged handle naming the same scope must not delete a captured holder and fabricate an
  // empty generation.
  const forged = { scope: scope('s1') } as HistoryDocumentGeneration
  expect(ack.remove(forged, holder)).toBeUndefined()
  expect(ack.snapshot(wait)).toMatchObject({ holders: [holder] })
  expect(ack.acknowledge(wait, holder).result?.outcome).toBe('confirmed')
})

it('allocates no scope state for forged traffic naming an unknown scope', () => {
  const { ack } = setup()
  const live = opened(ack, scope('s1'))
  ack.admit(live, {})
  pending(ack.retire(live))
  const before = ack.scopeCount

  // Forged handles must resolve to nothing rather than planting a scope record, so repeated
  // forged traffic cannot grow retained state.
  for (let index = 0; index < 20; index += 1) {
    const forged = { scope: scope(`unknown-${index}`) } as HistoryDocumentGeneration
    expect(ack.admit(forged, {})).toBe('closed')
    expect(ack.remove(forged, {})).toBeUndefined()
    expect(ack.retire(forged)).toMatchObject({ kind: 'refused', reason: 'closed' })
  }
  expect(ack.scopeCount).toBe(before)
})

it('keeps capture-time evidence when a published scope is opened again', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(generation, holder)

  // Repeated opens of a live scope must never discard admitted documents.
  for (let index = 0; index < 5; index += 1) expect(opened(ack, scope('s1'))).toBe(generation)
  const wait = pending(ack.retire(generation))
  expect(ack.snapshot(wait)?.holders).toEqual([holder])
  expect(ack.acknowledge(wait, holder).result?.outcome).toBe('confirmed')
})

it('treats removal after the deadline as unconfirmed, not as a completion', () => {
  const { ack, time } = setup({ deadlineMs: 100 })
  const generation = opened(ack, scope('s1'))
  const late = {}
  const onTime = {}
  ack.admit(generation, late)
  ack.admit(generation, onTime)
  const wait = pending(ack.retire(generation))

  expect(ack.acknowledge(wait, onTime).counted).toBe(true)
  time.advance(100)
  // Removing the last owed holder after the deadline must not launder a timeout into success.
  expect(ack.remove(generation, late)).toMatchObject({ outcome: 'unconfirmed' })
  expect(ack.snapshot(wait)).toBeUndefined()
})

it('records no state when opening after the Main instance was replaced', () => {
  const { ack } = setup()
  const live = opened(ack, scope('s1'))
  const holder = {}
  ack.admit(live, holder)
  pending(ack.retire(live))
  ack.replaceMain()

  // A replaced instance allocates nothing, so it cannot grow state through open alone.
  expect(ack.open(scope('s1'))).toBeUndefined()
  expect(ack.open(scope('fresh'))).toBeUndefined()
  expect(ack.scopeCount).toBe(0)
  expect(ack.retiredCount).toBe(0)
})

it('drops each refused scope so repeated capacity refusals cannot accumulate state', () => {
  const { ack } = setup({ maxRetiredGenerations: 1, maxRetiredTotal: 1 })
  const live = opened(ack, scope('holder'))
  ack.admit(live, {})
  const wait = pending(ack.retire(live))

  for (let index = 0; index < 30; index += 1) {
    const blocked = opened(ack, scope(`blocked-${index}`))
    ack.admit(blocked, {})
    expect(ack.retire(blocked)).toMatchObject({ kind: 'refused', reason: 'capacity', outcome: 'unconfirmed' })
  }
  // The live wait survives, and no refused scope left a record behind.
  expect(ack.scopeCount).toBe(1)
  expect(ack.retiredCount).toBe(1)
  // The one live wait is untouched by thirty refusals.
  expect(ack.snapshot(wait)?.holders).toHaveLength(1)
  expect(ack.expire(wait)).toMatchObject({ outcome: 'unconfirmed' })
  expect(ack.scopeCount).toBe(0)
})

it('documents that document tokens are compared by identity only', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  // Two structurally identical tokens are two distinct documents, because the adapter is
  // responsible for discarding a token when its document is detached.
  const left = { id: 'same' }
  const right = { id: 'same' }
  ack.admit(generation, left)
  ack.admit(generation, right)
  const wait = pending(ack.retire(generation))
  expect(ack.snapshot(wait)?.holders).toHaveLength(2)
  expect(ack.acknowledge(wait, { id: 'same' }).counted).toBe(false)
  expect(ack.acknowledge(wait, left).counted).toBe(true)
  expect(ack.acknowledge(wait, right).result?.outcome).toBe('confirmed')
})

it('refuses a staged commit for a document Main already saw detach', () => {
  // Electron 44.7 evidence: a handler that entered Main before navigation resumes after it with
  // the successor's frameUrl and a stale token, and a retired port still delivers a message whose
  // current flag is false. Re-admitting that identity would let such a late message confirm a
  // generation no live document has seen.
  const { ack } = setup()
  const stale = { port: 'stale' }
  const generation = opened(ack, scope('s1'))
  ack.admit(generation, stale)
  ack.remove(generation, stale)

  expect(ack.admit(generation, stale)).toBe('closed')
  // With no live document left the generation completes as an empty set, not as a false confirm.
  const retirement = ack.retire(generation)
  expect(retirement).toMatchObject({ kind: 'settled', result: { outcome: 'confirmed', holders: 0 } })
})

it('cannot confirm a generation from the acknowledgement of a detached document', () => {
  const { ack } = setup()
  const live = { port: 'live' }
  const stale = { port: 'stale' }
  const generation = opened(ack, scope('s1'))
  ack.admit(generation, live)
  ack.admit(generation, stale)
  ack.remove(generation, stale)
  // The stale document's staged commit is refused, so it is never captured.
  expect(ack.admit(generation, stale)).toBe('closed')

  const wait = pending(ack.retire(generation))
  expect(ack.snapshot(wait)?.holders).toEqual([live])
  // Its queued acknowledgement arrives but belongs to no captured holder.
  expect(ack.acknowledge(wait, stale).counted).toBe(false)
  expect(ack.snapshot(wait)).toMatchObject({ holders: [live], acknowledged: [] })
  expect(ack.acknowledge(wait, live).result?.outcome).toBe('confirmed')
  // The detach records die with the generation, so a drained scope releases its state.
  expect(ack.scopeCount).toBe(0)
})

it('admits a genuinely new document identity on the next generation', () => {
  const { ack } = setup()
  const first = opened(ack, scope('s1'))
  const stale = { port: 'stale' }
  ack.admit(first, stale)
  ack.remove(first, stale)
  // The generation left with no live document, so it completes as an empty set.
  expect(settled(ack.retire(first))).toMatchObject({ outcome: 'confirmed', holders: 0 })

  // The detach record belongs to that generation, so the next generation starts clean.
  const next = opened(ack, scope('s1'))
  const fresh = { port: 'new' }
  expect(ack.admit(next, fresh)).toBe(true)
  const wait = pending(ack.retire(next))
  expect(ack.snapshot(wait)?.holders).toEqual([fresh])
  expect(ack.acknowledge(wait, fresh).result?.outcome).toBe('confirmed')
})

it('refuses the detached identity but keeps every still-admitted document', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  const kept = { port: 'kept' }
  const rotated = { port: 'rotated' }
  ack.admit(generation, kept)
  ack.admit(generation, rotated)

  // Detach only the rotated document. The generation is still live and still holds the other one.
  ack.remove(generation, rotated)
  expect(ack.admit(generation, rotated)).toBe('closed')
  expect(ack.admit(generation, kept)).toBe(true)
  expect(ack.admit(generation, { port: 'brand-new' })).toBe(true)

  const wait = pending(ack.retire(generation))
  expect(ack.snapshot(wait)?.holders).toEqual([kept, { port: 'brand-new' }])
})

it('keeps the refusal for a detached identity while the adapter still holds it', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  // The adapter keeps this object reachable, so it can present it again and must be refused.
  const retained = { port: 'retained' }
  ack.admit(generation, retained)
  ack.remove(generation, retained)

  for (let attempt = 0; attempt < 5; attempt += 1) expect(ack.admit(generation, retained)).toBe('closed')
  // A generation that lost every live holder completes as an empty set, never as a false confirm.
  expect(settled(ack.retire(generation))).toMatchObject({ outcome: 'confirmed', holders: 0 })
})

it('admits the same identity again only under a new generation', () => {
  const { ack } = setup()
  const first = opened(ack, scope('s1'))
  const document = { port: 'rotated' }
  ack.admit(first, document)
  ack.remove(first, document)
  expect(ack.admit(first, document)).toBe('closed')
  expect(settled(ack.retire(first))).toMatchObject({ holders: 0 })

  // The refusal is generation-scoped, not a permanent blacklist of the identity.
  const second = opened(ack, scope('s1'))
  expect(ack.admit(second, document)).toBe(true)
  const wait = pending(ack.retire(second))
  expect(ack.snapshot(wait)?.holders).toEqual([document])
  expect(ack.acknowledge(wait, document).result?.outcome).toBe('confirmed')
})

it('does not pin rotated identities, so a long-lived generation stays bounded', () => {
  const { ack } = setup()
  const generation = opened(ack, scope('s1'))
  // Many rotations on one live generation. Each identity is dropped by the adapter immediately, so
  // the refusal record must not hold them; the scope keeps one live document and owes nothing.
  const live = { port: 'live' }
  ack.admit(generation, live)
  for (let index = 0; index < 2_000; index += 1) {
    const rotated = { index }
    ack.admit(generation, rotated)
    ack.remove(generation, rotated)
  }
  expect(ack.scopeCount).toBe(1)
  const wait = pending(ack.retire(generation))
  expect(ack.snapshot(wait)?.holders).toEqual([live])
  expect(ack.acknowledge(wait, live).result?.outcome).toBe('confirmed')
  // Nothing is retained once the generation drains.
  expect(ack.scopeCount).toBe(0)
  expect(ack.retiredCount).toBe(0)
})

it('rejects limits that would silently disable the capacity or deadline bound', () => {
  const now = () => 0
  const build = (limits: { maxRetiredPerScope: number; maxRetiredTotal: number; deadlineMs: number }) =>
    new HistoryDocumentAckCollector(MAIN, limits, now)
  expect(() => build({ maxRetiredPerScope: 0, maxRetiredTotal: 1, deadlineMs: 1 })).toThrow(/maxRetiredPerScope/u)
  expect(() => build({ maxRetiredPerScope: 1, maxRetiredTotal: 0, deadlineMs: 1 })).toThrow(/maxRetiredTotal/u)
  expect(() => build({ maxRetiredPerScope: 1, maxRetiredTotal: 1, deadlineMs: 0 })).toThrow(/deadlineMs/u)
  expect(() => build({ maxRetiredPerScope: 1.5, maxRetiredTotal: 1, deadlineMs: 1 })).toThrow(/maxRetiredPerScope/u)
  expect(() => build({ maxRetiredPerScope: 1, maxRetiredTotal: 1, deadlineMs: Number.NaN })).toThrow(/deadlineMs/u)
  expect(() => build({ maxRetiredPerScope: 1, maxRetiredTotal: Number.MAX_SAFE_INTEGER + 1, deadlineMs: 1 }))
    .toThrow(expect.objectContaining({ code: 'DESKTOP_HISTORY_ACK_LIMIT_INVALID' }))
})
