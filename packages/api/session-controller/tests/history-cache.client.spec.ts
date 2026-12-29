/** Verified history through the assembled Gateway, Connection, and Session references. */
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SessionManager } from '../src/client/sessions/manager.ts'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmAttemptId, MessageId } from '@deepseek-ai/dsh-llm/types'
import { RemoteError, type PeerId, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { expect, vi } from 'vitest'
import type { SessionEventsPage, SessionFollowRequest } from '../src/types.ts'
import { FOLLOW, PAGE, followSnapshot } from './remote/session.client.ts'
import { ev, historyValue, plainTurn } from './event-script.client.ts'
import { assertExactHistory } from './exact-history.client.ts'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionRetainFacetMap {
    historyTestView: unknown
  }
}

const it = createClientTest({ roster: webApp.closure(['@deepseek-ai/dsh-api-session-controller']) })
const A = SessionId('session-a')
const B = SessionId('session-b')
const SERVER = 'aabb0011'
const PARENT = SessionId(`zr~${SERVER}~session-parent`)
const CHILD = SessionId(`zr~${SERVER}~session-child`)
const OWNER = { ownerEpoch: 'owner-first', supportsHistoryWindowStart: true, supportsExpectedPromptTurn: true }
const ROUTE = { serverId: SERVER, routeEpoch: 'paired-first', available: true }

function record(seq: number, label = `row-${String(seq)}`) {
  return { type: 'event' as const, event: { type: 'turn/start', seq, time: seq, data: { turn: seq, label } } }
}

function page(first: number, last: number): SessionEventsPage {
  return { cursor: last, records: Array.from({ length: last - first + 1 }, (_, index) => record(first + index)), hasMore: first > 0 }
}

async function emit(mock: RemoteMock, event: string, value: unknown): Promise<void> {
  mock.streams.push('$events', { type: 'emit', event, args: [value] })
  await mock.streams.drained('$events')
}

function catalog(mock: RemoteMock, ...ids: ReturnType<typeof SessionId>[]): void {
  mock.remote.session.list.mockResolvedValue(ok({ items: ids.map(sessionId => ({
    sessionId, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  })) }))
}

function followRequest(value: unknown): SessionFollowRequest { return value as SessionFollowRequest }

for (const { name, count, turns, labelLength, baselineOffset } of [
  { name: 'latest Turn exceeds the old limit', count: 645, turns: [0, 50], labelLength: () => 2_900, baselineOffset: 346 },
  { name: 'whole opening fits the old limit', count: 283, turns: [0, 275], labelLength: () => 2_000, baselineOffset: 0 },
  { name: 'only a Turn-aligned suffix fits the old limit', count: 403, turns: [0, 205, 304], labelLength: (i: number) => i < 205 ? 5_200 : 4_300, baselineOffset: 205 },
]) {
  it(`reopens verified remote history at the cache boundary when ${name}`, async ({ mock, start }) => {
    const head = 100
    const opening = historyValue(turns.flatMap((start, turn) => {
      const length = (turns[turn + 1] ?? count) - start
      return Array.from({ length }, (_, index) => {
        const seq = SessionSeq(head + start + index)
        if (index === 0) return ev.turnStart(seq, turn)
        if (index === length - 1) return ev.turnEnd(seq, turn)
        return ev.user(seq, 'x'.repeat(labelLength(start + index)))
      })
    }), true)
    catalog(mock, PARENT)
    const requests: SessionFollowRequest[] = []
    mock.stream(FOLLOW, ([value], stream) => {
      const request = followRequest(value)
      requests.push(request)
      stream.push(followSnapshot(structuredClone(opening), request))
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    await emit(mock, 'api-session/history-route', ROUTE)

    using initial = ctx.sessions.retain(PARENT, { source: 'gateway' })
    const { eventSource, session } = initial.binding
    expect(session.getSnapshot().historyAvailability).toBe('unavailable')
    await initial.ready
    expect(requests.at(-1)?.historyWindowStart).toBeUndefined()
    const original = eventSource.getSnapshot()
    expect(original.entries).toHaveLength(count)
    session.readingPosition?.('chat')?.write({ seq: head + count - 1 })
    initial.release()

    using cached = ctx.sessions.retain(PARENT, { source: 'gateway' })
    const cachedSource = cached.binding.eventSource
    expect(cached.binding.session.getSnapshot().historyAvailability).toBe('cached')
    const seed = cachedSource.getSnapshot()
    expect(seed.entries).toHaveLength(count)
    expect(seed.entries[0]).toBe(original.entries[0])
    const published = vi.fn()
    const unsubscribe = cachedSource.subscribe(published)
    try {
      await cached.ready
      expect(requests.at(-1)?.historyWindowStart).toBe(head)
      expect(cachedSource.getSnapshot()).toBe(seed)
      expect(published).not.toHaveBeenCalled()

      ctx.sessionHistoryCache.setBudget({ historyCacheSessionMiB: 2, historyCachePageMiB: 8 })
      expect(cachedSource.getSnapshot()).toBe(seed)
      expect(published).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
    cached.release()

    using baseline = ctx.sessions.retain(PARENT, { source: 'gateway' })
    const before = baseline.binding.eventSource.getSnapshot()
    expect(baseline.binding.session.getSnapshot().historyAvailability)
      .toBe(baselineOffset === undefined ? 'unavailable' : 'cached')
    expect(before.entries).toHaveLength(baselineOffset === undefined ? 0 : count - baselineOffset)
    await baseline.ready
    expect(baseline.binding.session.readingPosition?.('chat')?.read()).toEqual({ seq: head + count - 1 })
    const after = baseline.binding.eventSource.getSnapshot()
    expect(after.entries).toHaveLength(count)
    expect(baseline.binding.session.getSnapshot().historyAvailability).toBe('confirmed')
    expect(requests.at(-1)?.historyWindowStart).toBe(head)
    if (baselineOffset !== undefined) expect(after.entries[baselineOffset]).toBe(before.entries[0])
    if (baselineOffset === 0) expect(after).toBe(before)
    if (baselineOffset === 205) {
      mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(0, head - 1), cursor: opening.cursor }))
      await baseline.binding.session.loadOlder()
      expect(mock.remote.session.page).toHaveBeenLastCalledWith(expect.objectContaining({
        beforeSeq: head, throughSeq: opening.cursor, verifiedHistoryWindow: true, historyRouteEpoch: ROUTE.routeEpoch,
      }))
      expect(baseline.binding.eventSource.getSnapshot().entries[head + baselineOffset]).toBe(before.entries[0])
    }
    expect(requests).toHaveLength(3)
    for (const request of requests) expect(request).toMatchObject({
      verifiedHistoryWindow: true, historyRouteEpoch: ROUTE.routeEpoch,
    })
  })
}

it('displays a verified remote tail across a same-route switch before the replacement follow answers', async ({ mock, start }) => {
  const count = 1_601
  const opening = historyValue(Array.from({ length: count }, (_, i) => {
    const seq = SessionSeq(i)
    if (i === 0) return ev.turnStart(seq, 1)
    if (i === count - 1) return ev.turnEnd(seq, 1)
    return ev.user(seq, `message ${i}`)
  }), false)
  const followReady = Promise.withResolvers<undefined>()
  const requests: SessionFollowRequest[] = []
  catalog(mock, PARENT, A)
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    if (request.address.kind === 'session' && request.address.sessionId === A) {
      stream.push(followSnapshot(page(0, 1), request))
      return
    }
    requests.push(request)
    if (requests.length === 1) stream.push(followSnapshot(opening, request))
    else void followReady.promise.then(() => {
      stream.push(followSnapshot({ ...opening, records: opening.records.slice(-1_500), hasMore: true }, request))
    })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  using first = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await first.ready
  first.binding.session.readingPosition?.('chat')?.write({ seq: 1_580 })
  first.release()
  using other = ctx.sessions.retain(A, { source: 'gateway' })
  await other.ready
  using reopened = ctx.sessions.retain(PARENT, { source: 'gateway' })
  const { session, eventSource } = reopened.binding
  try {
    expect(session.getSnapshot().historyAvailability).toBe('cached')
    const shown = eventSource.getSnapshot()
    expect(shown.entries).toHaveLength(count)
    expect(shown.entries[0]?.event.seq).toBe(0)
    expect(shown.hasMore).toBe(false)
    expect(session.readingPosition?.('chat')?.read()).toEqual({ seq: 1_580 })
    await session.loadOlder()
    expect(mock.remote.session.page).not.toHaveBeenCalled()
    await vi.waitFor(() => { expect(requests[1]?.historyWindowStart).toBe(0) })
    followReady.resolve(undefined)
    await reopened.ready
    expect(session.getSnapshot().historyAvailability).toBe('confirmed')
    expect(eventSource.getSnapshot().entries[0]?.event.seq).toBe(101)
    expect(eventSource.getSnapshot().hasMore).toBe(true)
    mock.remote.session.page.mockResolvedValueOnce(ok({
      records: opening.records.slice(0, 101), cursor: opening.cursor, hasMore: false,
    }))
    await session.loadOlder()
    expect(mock.remote.session.page).toHaveBeenLastCalledWith(expect.objectContaining({
      beforeSeq: 101, throughSeq: opening.cursor, verifiedHistoryWindow: true, historyRouteEpoch: ROUTE.routeEpoch,
    }))
    expect(eventSource.getSnapshot().entries).toHaveLength(count)
  } finally {
    followReady.resolve(undefined)
  }
})

it('checks a sliding Web opening once and reuses the verified overlap including live appends', async ({ mock, start }) => {
  catalog(mock, A, B)
  const count = 256
  const skipped = 4
  const events = Array.from({ length: count + 2 }, (_, i) => i === 0
    ? ev.turnStart(SessionSeq(i), 52)
    : ev.toolResult(SessionSeq(i), 52, `call-${i}`, `result ${i} ${'x'.repeat(16_384)}`))
  const opening = historyValue(events)
  const historyVersion = 'journal-one'
  const requests: SessionFollowRequest[] = []
  const confirm = Promise.withResolvers<undefined>()
  let reads = 0
  mock.stream(FOLLOW, async ([value], stream) => {
    const request = followRequest(value)
    if (request.address.kind === 'session' && request.address.sessionId === B) {
      stream.push(followSnapshot(page(0, 1), request))
      return
    }
    requests.push(request)
    if (requests.length === 1) {
      stream.push({ ...followSnapshot(opening, request, count - 1), historyVersion })
      return
    }
    await confirm.promise
    const decoded = structuredClone(events.slice(skipped))
    // Count traversals of the newly decoded overlap separately from the new tail.
    for (const event of decoded) {
      if (event.seq > count || event.type !== 'tool/result') continue
      const block = event.data.message.content[0]
      if (block?.type !== 'text') continue
      const text = block.text
      Object.defineProperty(block, 'text', { enumerable: true, get() { reads++; return text } })
    }
    stream.push({ ...followSnapshot(historyValue(decoded, true), request), historyVersion })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using first = ctx.sessions.retain(A, { source: 'gateway' })
  await first.ready
  mock.streams.push(FOLLOW, opening.records[count]!)
  await mock.streams.drained(FOLLOW)
  const prior = first.binding.eventSource.getSnapshot().entries
  expect(prior).toHaveLength(count + 1)
  first.release()
  using other = ctx.sessions.retain(B, { source: 'gateway' })
  await other.ready
  other.release()
  using returned = ctx.sessions.retain(A, { source: 'gateway' })
  const { session, eventSource } = returned.binding
  try {
    expect(session.getSnapshot().historyAvailability).toBe('cached')
    expect(eventSource.getSnapshot().entries.at(-1)).toBe(prior.at(-1))
  } finally {
    confirm.resolve(undefined)
  }
  await returned.ready
  expect(requests[1]).toMatchObject({ verifiedHistoryWindow: true, browserHistoryVersion: true })
  expect(session.getSnapshot().historyAvailability).toBe('confirmed')
  const confirmed = eventSource.getSnapshot()
  expect(confirmed.entries.map(entry => entry.event.seq)).toEqual(opening.records.map(entry => entry.event.seq))
  expect(confirmed.entries.slice(0, prior.length).every((entry, index) => entry === prior[index])).toBe(true)
  expect(confirmed.change.kind).toBe('history-append')
  expect(reads).toBeLessThanOrEqual(count + 1 - skipped)
})

for (const response of ['unchanged', 'appended', 'older Host', 'missing version', 'wrong version', 'wrong end',
  'missing overlap', 'conflicting overlap', 'missing tail', 'gap', 'wrong header']) {
  it(`Web incremental opening with ${response} keeps the verified prefix and publishes only accepted records`, async ({ mock, start }) => {
    catalog(mock, A)
    const requests: SessionFollowRequest[] = []
    const version = 'journal-one'
    const retry = !['unchanged', 'appended', 'older Host'].includes(response)
    const last = response === 'unchanged' ? 7 : 9
    mock.stream(FOLLOW, ([value], stream) => {
      const request = followRequest(value)
      requests.push(request)
      if (requests.length === 1 || requests.length > 2 || response === 'older Host') {
        stream.push({ ...followSnapshot(page(2, requests.length === 1 ? 6 : last), request), historyVersion: version })
        return
      }
      const frame = followSnapshot(page(7, last), request)
      const records = frame.records.flatMap((item) => {
        const seq = item.event.seq
        if (response === 'missing overlap' && seq === 7 || response === 'missing tail' && seq === last
          || response === 'gap' && seq === 8) return []
        if (response === 'conflicting overlap' && seq === 7) return [record(seq, 'wrong overlap')]
        return [retry && seq > 7 ? record(seq, 'unverified tail') : item]
      })
      const historyVersion = response === 'wrong version' ? 'journal-two' : version
      stream.push({
        ...frame, records, knownHistoryEndSeq: response === 'wrong end' ? 9 : 8,
        ...(response === 'wrong header' ? { header: { ...frame.header, createdAt: 99 } } : {}),
        ...(response === 'missing version' ? {} : { historyVersion }),
      })
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    using first = ctx.sessions.retain(A, { source: 'gateway' })
    await first.ready
    expect(requests[0]).not.toHaveProperty('knownHistoryEndSeq')
    mock.streams.push(FOLLOW, record(7))
    await mock.streams.drained(FOLLOW)
    const prior = first.binding.eventSource.getSnapshot().entries
    expect(prior.at(-1)?.event.seq).toBe(7)
    first.release()
    using returned = ctx.sessions.retain(A, { source: 'gateway' })
    const { eventSource, session } = returned.binding
    expect(session.getSnapshot().historyAvailability).toBe('cached')
    const published: (typeof prior)[] = []
    const off = eventSource.subscribe(() => { published.push(eventSource.getSnapshot().entries) })
    try {
      await mock.streams.opened(FOLLOW, 2)
      expect(requests[1]).toMatchObject({
        knownHistoryVersion: version, historyWindowStart: 2, knownHistoryEndSeq: 8,
        verifiedHistoryWindow: true, browserHistoryVersion: true,
      })
      await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('confirmed') })
      expect(requests).toHaveLength(retry ? 3 : 2)
      if (retry) expect(requests[2]).not.toHaveProperty('knownHistoryEndSeq')
      const snapshot = eventSource.getSnapshot()
      expect(snapshot.entries.map(item => item.event)).toEqual(page(2, last).records.map(item => item.event))
      expect(prior.every((item, i) => snapshot.entries[i] === item)).toBe(true)
      expect(published).toEqual(last === 7 ? [] : [snapshot.entries])
      if (last > 7) expect(snapshot.change.kind).toBe('history-append')
      expect(snapshot.hasMore).toBe(true)
      expect(mock.remote.session.page).not.toHaveBeenCalled()
    } finally { off() }
  })
}

it('reuses the complete window after A → B → A with zero notifications and excludes any unconsumed page', async ({ mock, start }) => {
  catalog(mock, A, B)
  const requests: SessionFollowRequest[] = []
  const late = Promise.withResolvers<undefined>()
  let hold = false
  let confirmedStart = 2
  mock.stream(FOLLOW, async ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    if (hold) await late.promise
    stream.push(followSnapshot(page(confirmedStart, 4), request))
  })
  mock.remote.session.page.mockImplementation(async request => ok({ ...page(0, 1), cursor: request.throughSeq ?? 4 }))
  const client = await start()
  const sessions = client.ctx.sessions
  await sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using first = sessions.retain(A, { source: 'gateway' })
  const firstSession = first.binding.session
  await first.ready
  const oldPosition = firstSession.readingPosition?.('chat')
  expect(requests[0]).toMatchObject({ verifiedHistoryWindow: true })
  expect(requests[0]?.historyWindowStart).toBeUndefined()
  await firstSession.loadOlder({ deferConsumption: true })
  expect(mock.remote.session.page).toHaveBeenCalledWith(expect.objectContaining({ verifiedHistoryWindow: true, beforeSeq: 2 }))
  oldPosition?.write({ seq: 3, offset: 1 })
  const detached = vi.fn()
  const unregister = firstSession.registerReadingPositionFlush?.(detached)
  unregister?.()
  const flush = vi.fn(() => { oldPosition?.write({ seq: 3, offset: 11 }) })
  firstSession.registerReadingPositionFlush?.(flush)
  first.release()
  expect(flush).toHaveBeenCalledOnce()
  expect(detached).not.toHaveBeenCalled()
  using middle = sessions.retain(B, { source: 'gateway' })
  await middle.ready
  middle.release()

  hold = true
  using abandoned = sessions.retain(A, { source: 'gateway' })
  expect(abandoned.binding.session.getSnapshot()).toMatchObject({ openState: 'loading', historyAvailability: 'cached' })
  expect(abandoned.binding.eventSource.getSnapshot().entries.map(item => item.event.seq)).toEqual([2, 3, 4])
  abandoned.release()
  hold = false
  late.resolve(undefined)

  using returning = sessions.retain(A, { source: 'gateway' })
  const { eventSource, session } = returning.binding
  const cached = eventSource.getSnapshot()
  const listener = vi.fn()
  const off = eventSource.subscribe(listener)
  try {
    // A release callback from an earlier binding cannot update the replacement's position.
    oldPosition?.write({ seq: 99 })
    expect(session.readingPosition?.('chat')?.read()).toEqual({ seq: 3, offset: 11 })
    await returning.ready
    expect(requests.at(-1)).toMatchObject({ verifiedHistoryWindow: true, historyWindowStart: 2 })
    expect(eventSource.getSnapshot()).toBe(cached)
    expect(listener).not.toHaveBeenCalled()
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', historyAvailability: 'confirmed' })
    await session.loadOlder()
    expect(eventSource.getSnapshot().entries.map(item => item.event.seq)).toEqual([0, 1, 2, 3, 4])
  } finally {
    off()
  }
  returning.release()
  confirmedStart = 0
  using paged = sessions.retain(A, { source: 'gateway' })
  expect(paged.binding.eventSource.getSnapshot().entries).toHaveLength(5)
  await paged.ready
  expect(requests.at(-1)?.historyWindowStart).toBe(0)
})

for (const mode of ['release', 'freeze']) {
  it(`retains a bounded suffix of consumed pages on ${mode} and uses the confirmed head for paging`, async ({ mock, start }) => {
    catalog(mock, A)
    const requests: SessionFollowRequest[] = []
    let opening = page(1_200, 1_799)
    mock.stream(FOLLOW, ([value], stream) => {
      const request = followRequest(value)
      requests.push(request)
      stream.push(followSnapshot(opening, request))
    })
    const tail = opening.records
    const middle = page(600, 1_199)
    mock.remote.session.page.mockResolvedValueOnce(ok({ ...middle, cursor: 1_799 }))
    const oldest = page(0, 599)
    const oversizedSeq = mode === 'freeze' ? 350 : 249
    const records = oldest.records.map((entry) => {
      if (entry.event.seq === 250) return { ...entry, event: { ...entry.event, type: 'turn/end' } }
      return entry.event.seq === oversizedSeq ? record(oversizedSeq, 'x'.repeat(1_100_000)) : entry
    })
    mock.remote.session.page.mockResolvedValueOnce(ok({ ...oldest, records, cursor: 1_799 }))
    const { ctx, connection } = await start()
    ctx.sessionHistoryCache.setBudget({ historyCacheSessionMiB: 2, historyCachePageMiB: 8 })
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    using first = ctx.sessions.retain(A, { source: 'gateway' })
    const { session, eventSource } = first.binding
    await first.ready
    await session.loadOlder()
    await session.loadOlder()
    const complete = eventSource.getSnapshot()
    expect(complete.hasMore).toBe(false)
    expect(complete.entries).toHaveLength(1_800)
    const expectedStart = mode === 'freeze' ? 351 : 251
    session.readingPosition?.('chat')?.write({ seq: 100, offset: 8 })
    if (mode === 'freeze') {
      const generation = connection.generation.getSnapshot()?.id
      if (generation === undefined) throw new Error('expected a connected browser')
      await ctx.parallel('connection/history-authorization-ended', { generation })
      first.release()
      connection.reconnect()
      await mock.streams.opened('$events', 2)
      await vi.waitFor(() => { expect(connection.generation.getSnapshot()?.id).toBe(generation + 1) })
      await emit(mock, 'api-session/history-owner', OWNER)
    } else first.release()

    opening = { cursor: 1_799, records: structuredClone([...records.slice(200), ...middle.records, ...tail]), hasMore: true }
    using wider = ctx.sessions.retain(A, { source: 'gateway' })
    const source = wider.binding.eventSource
    const cached = source.getSnapshot()
    expect(wider.binding.session.getSnapshot().historyAvailability).toBe('cached')
    expect(cached.hasMore).toBe(true)
    expect(cached.entries.map(entry => entry.event.seq)).toEqual(complete.entries.slice(expectedStart).map(entry => entry.event.seq))
    expect(cached.entries[0]).toBe(complete.entries[expectedStart])
    const published = vi.fn()
    const off = source.subscribe(published)
    try {
      await wider.ready
      expect(requests.at(-1)?.historyWindowStart).toBe(0)
      expect(published).toHaveBeenCalledOnce()
      expect(source.getSnapshot().change.kind).toBe('replace')
      expect(source.getSnapshot().entries[expectedStart - 200]).toBe(cached.entries[0])
      expect(wider.binding.session.readingPosition?.('chat')?.read()).toEqual({ seq: 100, offset: 8 })
    } finally {
      off()
    }
    wider.release()

    opening = page(500, 1_799)
    using narrower = ctx.sessions.retain(A, { source: 'gateway' })
    const cachedOverlap = narrower.binding.eventSource.getSnapshot().entries.find(entry => entry.event.seq === 500)
    expect(cachedOverlap).toBeDefined()
    await narrower.ready
    expect(narrower.binding.eventSource.getSnapshot().change.kind).toBe('replace')
    expect(narrower.binding.eventSource.getSnapshot().entries[0]).toBe(cachedOverlap)
    mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(0, 499), cursor: 1_799 }))
    await narrower.binding.session.loadOlder()
    expect(mock.remote.session.page).toHaveBeenLastCalledWith(expect.objectContaining({
      beforeSeq: 500, throughSeq: 1_799, verifiedHistoryWindow: true,
    }))
  })
}

it('retains an entire 1,500-record window with a nonzero head even when its first record is inside a Turn', async ({ mock, start }) => {
  catalog(mock, A)
  const latest = page(1_000, 1_799)
  const older = page(300, 999)
  const records = older.records.map(entry => ({ ...entry, event: { ...entry.event, type: 'turn/end' } }))
  let opening = latest
  mock.stream(FOLLOW, ([request], stream) => { stream.push(followSnapshot(opening, followRequest(request))) })
  mock.remote.session.page.mockResolvedValueOnce(ok({ ...older, records, cursor: latest.cursor }))
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using first = ctx.sessions.retain(A, { source: 'gateway' })
  await first.ready
  await first.binding.session.loadOlder()
  const before = first.binding.eventSource.getSnapshot()
  expect(before.entries).toHaveLength(1_500)
  first.release()
  opening = { ...latest, records: [...records, ...latest.records] }
  using next = ctx.sessions.retain(A, { source: 'gateway' })
  const cached = next.binding.eventSource.getSnapshot()
  expect(next.binding.session.getSnapshot().historyAvailability).toBe('cached')
  expect(cached.hasMore).toBe(true)
  expect(cached.entries).toHaveLength(1_500)
  expect(cached.entries[0]).toBe(before.entries[0])
  await next.ready
  expect(next.binding.eventSource.getSnapshot()).toBe(cached)
})

const versionedRoute = { ...ROUTE, cacheEpoch: 'paired', cacheRevision: 1, historyPageVersion: 4 } as const

for (const scenario of ['complete', 'complete relay', 'live assistant', 'cropped at release', 'cropped while parked']) {
  it(`marks a cached running tail as complete only when the entire visible feed survived (${scenario})`, async ({ mock, start }) => {
    const id = scenario === 'complete relay' ? PARENT : A
    const cropped = scenario.startsWith('cropped')
    const streaming = scenario === 'live assistant'
    const opening = historyValue([
      ev.turnStart(SessionSeq(0), 1), ev.user(SessionSeq(1), cropped ? 'x'.repeat(600_000) : 'question'),
      ev.toolResult(SessionSeq(2), 1, 'completed-tool', 'durable result'),
    ])
    mock.remote.session.list.mockResolvedValue(ok({ items: [{
      sessionId: id, agentAvailable: true, blank: false, running: true, updatedAt: 1,
    }] }))
    mock.stream(FOLLOW, ([value], stream) => {
      const frame = followSnapshot(opening, followRequest(value), 2, streaming ? {
        revision: 1, activeAttempt: {
          attemptId: brandString<LlmAttemptId>('running-attempt'), turn: 1, step: 2, startedAfterSeq: SessionSeq(2), nextIndex: 1,
          stream: [{ type: 'text-chunks', time0: 20, index: 0, dt: [], texts: ['streaming answer'] }],
        },
      } : { revision: 0 })
      stream.push({ ...frame, historyVersion: 'running-version' })
    })
    const { ctx } = await start()
    const shrink = () => { ctx.sessionHistoryCache.setBudget({ historyCacheSessionMiB: 1, historyCachePageMiB: 8 }) }
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    if (id === PARENT) await emit(mock, 'api-session/history-route', versionedRoute)
    using first = ctx.sessions.retain(id, { source: 'gateway' })
    await first.ready
    const shown = first.binding.eventSource.getSnapshot().entries
    expect(shown.at(-1)?.event.type).toBe(streaming ? 'assistant/live-chunk' : 'tool/result')
    if (scenario === 'cropped at release') shrink()
    first.release()
    if (scenario === 'cropped while parked') shrink()
    using returned = ctx.sessions.retain(id, { source: 'gateway' })
    const { session, eventSource } = returned.binding
    const preview = session.getSnapshot()
    expect(preview).toMatchObject({ running: true, historyAvailability: 'cached', openState: 'loading' })
    expect(eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual(cropped ? [2] : [0, 1, 2])
    if (streaming || cropped) expect(preview).not.toHaveProperty('cachedTailComplete', true)
    else expect(preview).toMatchObject({ cachedTailComplete: true })
    await returned.ready
    expect(session.getSnapshot().historyAvailability).toBe('confirmed')
    expect(eventSource.getSnapshot().entries.map(entry => entry.event)).toEqual(shown.map(entry => entry.event))
  })
}

it('starts the Web v4 relay follow before retain returns on both the first and cached opening', async ({ mock, start }) => {
  catalog(mock, PARENT)
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    stream.push({ ...followSnapshot(page(3, 4), request), historyVersion: 'remote-journal' })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', versionedRoute)
  using first = ctx.sessions.retain(PARENT, { source: 'mainView' })
  expect.soft(requests).toHaveLength(1)
  await first.ready
  first.release()
  using reopened = ctx.sessions.retain(PARENT, { source: 'mainView' })
  expect.soft(requests).toHaveLength(2)
  await reopened.ready
  expect(requests).toMatchObject([
    { remoteHistoryPageVersion: 4, historyRouteEpoch: ROUTE.routeEpoch },
    { remoteHistoryPageVersion: 4, historyRouteEpoch: ROUTE.routeEpoch, knownHistoryVersion: 'remote-journal' },
  ])
})

for (const response of ['delta', 'older Host', 'revoked route']) {
  it(`Web incremental opening on a v4 relay accepts only an authorized window with ${response}`, async ({ mock, start }) => {
    catalog(mock, PARENT)
    const requests: SessionFollowRequest[] = []
    const historyVersion = 'remote-journal'
    const release = Promise.withResolvers<undefined>()
    mock.stream(FOLLOW, async ([value], stream) => {
      const request = followRequest(value)
      requests.push(request)
      if (requests.length === 1) {
        stream.push({ ...followSnapshot(page(3, 4), request), historyVersion })
        return
      }
      await release.promise
      const frame = response === 'older Host' ? followSnapshot(page(3, 5), request)
        : { ...followSnapshot(page(4, 5), request), knownHistoryEndSeq: 5 }
      stream.push({ ...frame, historyVersion })
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    await emit(mock, 'api-session/history-route', versionedRoute)
    using first = ctx.sessions.retain(PARENT, { source: 'gateway' })
    await first.ready
    const old = first.binding.eventSource.getSnapshot().entries
    first.release()
    using reopened = ctx.sessions.retain(PARENT, { source: 'gateway' })
    const { session, eventSource } = reopened.binding
    try {
      await mock.streams.opened(FOLLOW, 2)
      expect(session.getSnapshot().historyAvailability).toBe('cached')
      expect.soft(requests[1]).toMatchObject({
        verifiedHistoryWindow: true, historyRouteEpoch: ROUTE.routeEpoch, remoteHistoryPageVersion: 4,
        knownHistoryVersion: historyVersion, historyWindowStart: 3, knownHistoryEndSeq: 5,
      })
      if (response === 'revoked route') await emit(mock, 'api-session/history-route', { ...versionedRoute, available: false })
    } finally { release.resolve(undefined) }
    if (response === 'revoked route') {
      await mock.streams.drained(FOLLOW)
      expect(eventSource.getSnapshot().entries).toEqual([])
      expect(session.getSnapshot().historyAvailability).toBe('unavailable')
      return
    }
    await reopened.ready
    expect(session.getSnapshot().historyAvailability).toBe('confirmed')
    const entries = eventSource.getSnapshot().entries
    expect(entries.map(item => item.event.seq)).toEqual([3, 4, 5])
    expect(entries[0]).toBe(old[0])
    expect(requests).toHaveLength(2)
  })
}

it('keeps a draft-only binding cold until a new connection reference restores verified history', async ({ mock, start }) => {
  catalog(mock, A)
  mock.stream(FOLLOW, ([value], stream) => {
    stream.push({ ...followSnapshot(page(0, 3), followRequest(value)), historyVersion: 'same-login' })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using initial = ctx.sessions.retain(A, { source: 'gateway' })
  await initial.ready
  const first = initial.binding.eventSource.getSnapshot().entries[0]
  initial.release()
  using draft = ctx.sessions.retain(A, { source: 'gateway', connection: false })
  await draft.ready
  const { session, eventSource } = draft.binding
  for (let visit = 0; visit < 2; visit++) {
    expect(session.getSnapshot()).toMatchObject({ openState: 'cold', historyAvailability: 'unavailable' })
    expect(eventSource.getSnapshot().entries).toEqual([])
    expect(mock.log.requests(FOLLOW)).toHaveLength(visit + 1)
    using active = ctx.sessions.retain(A, { source: 'gateway' })
    expect(active.binding).toBe(draft.binding)
    expect(session.getSnapshot().historyAvailability).toBe('cached')
    expect(eventSource.getSnapshot().entries[0]).toBe(first)
    await active.ready
    expect(session.getSnapshot().historyAvailability).toBe('confirmed')
  }
})

it('keeps seek independent of buffered recent pages and retains each restored entry once', async ({ mock, start }) => {
  catalog(mock, A)
  const events = Array.from({ length: 60 }, (_, index) => plainTurn(SessionSeq(index * 6), index, 'question', 'answer')).flat()
  const opening = historyValue(events)
  const historyVersion = 'recent-session'
  mock.stream(FOLLOW, ([value], stream) => {
    stream.push({ ...followSnapshot(opening, followRequest(value)), historyVersion })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  const rendered = { source: 'gateway', facets: { historyTestView: true } } as const
  using first = ctx.sessions.retain(A, rendered)
  using recent = ctx.sessions.retain(A, { source: 'gateway' })
  await Promise.all([first.ready, recent.ready])
  const { session, eventSource } = recent.binding
  assertExactHistory(session)
  first.release()
  const tail = eventSource.getSnapshot()
  expect(tail.entries.length).toBeLessThan(events.length)
  expect(tail.historyEpoch).toBe(session.getSnapshot().historyEpoch)
  using returning = ctx.sessions.retain(A, rendered)
  await returning.ready
  expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  const end = tail.entries[0]!.event.seq
  mock.remote.session.page.mockResolvedValueOnce(ok({
    ...opening, records: opening.records.slice(end - 4, end), hasMore: true, historyVersion,
  }))
  expect((await session.seekHistory(end - 4, end))?.entries).toEqual(opening.records.slice(end - 4, end))
  expect(eventSource.getSnapshot()).toBe(tail)
  await session.loadThrough(SessionSeq(0))
  expect(eventSource.getSnapshot().entries).toEqual(opening.records)
  expect(mock.remote.session.page).toHaveBeenCalledOnce()
  recent.release()
  returning.release()
  using reopened = ctx.sessions.retain(A, rendered)
  expect(reopened.binding.session.getSnapshot().historyAvailability).toBe('cached')
  expect(reopened.binding.eventSource.getSnapshot().entries).toEqual(opening.records)
  await reopened.ready
  expect(reopened.binding.eventSource.getSnapshot().entries).toEqual(opening.records)
})

it('reopens only the original Web history window at the explicit tail and keeps older rows seekable', async ({ mock, start }) => {
  catalog(mock, A)
  const historyVersion = 'journal-one'
  const continuation = Promise.withResolvers<undefined>()
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, async ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    if (requests.length > 1) await continuation.promise
    stream.push({ ...followSnapshot(page(request.historyWindowStart ?? 900, 910), request), historyVersion })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using first = ctx.sessions.retain(A, { source: 'gateway' })
  await first.ready
  const { session, eventSource } = first.binding
  const tail = eventSource.getSnapshot().entries
  mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(890, 899), cursor: 910, historyVersion }))
  await session.loadOlder()
  expect(eventSource.getSnapshot().entries[0]?.event.seq).toBe(890)
  session.readingPosition?.('chat:main')?.write(undefined, { atTail: true })
  first.release()
  using next = ctx.sessions.retain(A, { source: 'gateway' })
  const checkTail = () => {
    const snapshot = next.binding.eventSource.getSnapshot()
    expect.soft(snapshot.entries.map(entry => entry.event.seq)).toEqual(tail.map(entry => entry.event.seq))
    expect.soft(snapshot.hasMore).toBe(true)
    const cached = next.binding.session.peekHistory?.(890, 897)
    expect.soft(cached?.entries.map(entry => entry.event.seq)).toEqual([890, 891, 892, 893, 894, 895, 896])
  }
  try {
    expect(next.binding.session.getSnapshot().historyAvailability).toBe('cached')
    checkTail()
  } finally { continuation.resolve(undefined) }
  await next.ready
  expect(next.binding.session.getSnapshot().historyAvailability).toBe('confirmed')
  expect.soft(requests[1]?.historyWindowStart ?? 900).toBeGreaterThanOrEqual(900)
  checkTail()
  expect(mock.remote.session.page).toHaveBeenCalledOnce()
})

it('discards both cached and pending Web history windows across a brief page permission loss', async ({ mock, start }) => {
  catalog(mock, A)
  const historyVersion = 'journal-one'
  mock.stream(FOLLOW, ([value], stream) => {
    stream.push({ ...followSnapshot(page(900, 910), followRequest(value)), historyVersion })
  })
  const { ctx } = await start()
  const pages = createSnapshotStore(true)
  const follow = createSnapshotStore(true)
  const manager = new SessionManager(ctx.remote, undefined, (_, action) => action === PAGE ? pages : follow)
  const delayed = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
  try {
    manager.connectHistory(1)
    manager.handleHistoryOwner({ ownerEpoch: OWNER.ownerEpoch as PeerId, supportsHistoryWindowStart: true })
    await manager.refreshList()
    const session = manager.get(A)
    await session.open()
    const initial = { ...page(40, 43), cursor: 910, historyVersion }
    mock.remote.session.page.mockResolvedValueOnce(ok(initial)).mockReturnValueOnce(delayed.promise)
    const held = await session.seekHistory(40, 44)
    expect(held && session.holdsSeekAuthority(held.authority)).toBe(true)
    const pending = session.seekHistory(80, 84)
    await vi.waitFor(() => { expect(mock.remote.session.page).toHaveBeenCalledTimes(2) })
    const revision = session.getSnapshot().seekRevision ?? 0
    const revisions: number[] = []
    const unsubscribe = session.subscribe(() => { revisions.push(session.getSnapshot().seekRevision ?? 0) })
    try {
      pages.set(false)
      expect(session.peekHistory?.(40, 44)).toBeUndefined()
      expect(held && session.holdsSeekAuthority(held.authority)).toBe(false)
      pages.set(true)
      await vi.waitFor(() => { expect(revisions.at(-1) ?? 0).toBeGreaterThan(revision) })
      expect(session.getSnapshot().historyAvailability).toBe('confirmed')
      expect(session.eventSource.getSnapshot().entries.at(-1)?.event.seq).toBe(910)
    } finally { unsubscribe() }
    delayed.resolve(ok({ ...page(80, 83), cursor: 910, historyVersion }))
    const stale = await pending
    expect.soft(held && session.holdsSeekAuthority(held.authority)).toBe(false)
    expect.soft(session.peekHistory?.(40, 44)).toBeUndefined()
    expect.soft(stale).toBeUndefined()
    expect.soft(session.peekHistory?.(80, 84)).toBeUndefined()
    mock.remote.session.page.mockResolvedValueOnce(ok(initial))
    expect((await session.seekHistory(40, 44))?.entries).toHaveLength(4)
    expect(mock.remote.session.page).toHaveBeenCalledTimes(3)
  } finally {
    delayed.resolve(ok({ ...page(80, 83), cursor: 910, historyVersion }))
    await manager.dispose()
  }
})

it('joins adjacent Web history windows and withdraws their authority when a remote page is denied', async ({ mock, start }) => {
  catalog(mock, PARENT)
  const historyVersion = 'journal-one'
  mock.stream(FOLLOW, ([value], stream) => {
    stream.push({ ...followSnapshot(page(900, 910), followRequest(value)), historyVersion })
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', versionedRoute)
  using retained = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await retained.ready
  const { session, eventSource } = retained.binding
  assertExactHistory(session)
  for (const start of [40, 44]) {
    mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(start, start + 3), cursor: 910, historyVersion }))
    expect((await session.seekHistory(start, start + 4))?.entries).toHaveLength(4)
  }
  const joined = session.peekHistory?.(42, 46)
  expect(joined?.entries.map(entry => entry.event.seq)).toEqual([42, 43, 44, 45])
  expect((await session.seekHistory(42, 46))?.entries).toEqual(joined?.entries)
  expect(mock.remote.session.page).toHaveBeenCalledTimes(2)
  const delayed = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
  mock.remote.session.page.mockReturnValueOnce(delayed.promise)
  const pending = session.seekHistory(80, 84)
  try {
    await vi.waitFor(() => { expect(mock.remote.session.page).toHaveBeenCalledTimes(3) })
    expect(joined && session.holdsSeekAuthority(joined.authority)).toBe(true)
  } finally {
    delayed.resolve({ ok: false, error: new RemoteError('remote-access/denied', 'refused', { action: PAGE, reason: 'no-allow' }) })
  }
  expect(await pending).toBeUndefined()
  expect(joined && session.holdsSeekAuthority(joined.authority)).toBe(false)
  expect(session.peekHistory?.(42, 46)).toBeUndefined()
  expect(session.getSnapshot()).toMatchObject({
    openState: 'error', openError: { code: 'remote-access/denied' }, historyAvailability: 'unavailable',
  })
  expect(eventSource.getSnapshot().entries).toHaveLength(0)
})

for (const failure of ['gap', 'cursor', 'short', 'missing version', 'rewind']) {
  it(`rejects a Web history window with ${failure}`, async ({ mock, start }) => {
    catalog(mock, A)
    let version = 'initial'
    const openings: string[] = []
    mock.stream(FOLLOW, ([value], stream) => {
      openings.push(version)
      stream.push({ ...followSnapshot(page(900, 910), followRequest(value)), historyVersion: version })
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    using retained = ctx.sessions.retain(A, { source: 'gateway' })
    await retained.ready
    const { session } = retained.binding
    assertExactHistory(session)
    mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(40, 43), cursor: 910, historyVersion: version }))
    const prior = await session.seekHistory(40, 44)
    expect(prior && session.holdsSeekAuthority(prior.authority)).toBe(true)
    const revision = session.getSnapshot().seekRevision ?? 0
    if (failure === 'rewind') version = 'replacement'
    const records = page(failure === 'short' ? 81 : 80, 83).records
    mock.remote.session.page.mockResolvedValueOnce(ok({
      records: failure === 'gap' ? records.filter(record => record.event.seq !== 82) : records,
      cursor: failure === 'cursor' ? 909 : 910, hasMore: true,
      ...(failure === 'missing version' ? {} : { historyVersion: version }),
    }))
    expect(await session.seekHistory(80, 84)).toBeUndefined()
    expect(mock.remote.session.page).toHaveBeenCalledTimes(2)
    expect(session.peekHistory?.(80, 84)).toBeUndefined()
    if (failure === 'rewind' || failure === 'missing version') {
      expect(prior && session.holdsSeekAuthority(prior.authority)).toBe(false)
      expect(session.peekHistory?.(40, 44)).toBeUndefined()
    }
    if (failure === 'missing version') await vi.waitFor(() => { expect(session.getSnapshot().seekRevision ?? 0).toBeGreaterThan(revision) })
    if (failure === 'rewind') await vi.waitFor(() => { expect(openings).toEqual(['initial', 'replacement']) })
  })
}

it('keeps ordinary paging available on an older Peer without versioned Web history windows', async ({ mock, start }) => {
  catalog(mock, PARENT)
  mock.stream(FOLLOW, ([value], stream) => { stream.push(followSnapshot(page(900, 910), followRequest(value))) })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  using retained = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await retained.ready
  const { session, eventSource } = retained.binding
  assertExactHistory(session)
  expect(await session.seekHistory(40, 44)).toBeUndefined()
  expect(mock.remote.session.page).not.toHaveBeenCalled()
  mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(890, 899), cursor: 910 }))
  await session.loadOlder()
  expect(eventSource.getSnapshot().entries[0]?.event.seq).toBe(890)
})

it('bounds Web history windows before dispatch and does not retain an oversized result', async ({ mock, start }) => {
  catalog(mock, A)
  const historyVersion = 'initial'
  mock.stream(FOLLOW, ([value], stream) => {
    stream.push({ ...followSnapshot(page(900, 910), followRequest(value)), historyVersion })
  })
  const { ctx } = await start()
  ctx.sessionHistoryCache.setBudget({ historyCacheSessionMiB: 1, historyCachePageMiB: 8 })
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using retained = ctx.sessions.retain(A, { source: 'gateway' })
  await retained.ready
  const { session } = retained.binding
  assertExactHistory(session)
  for (const [first, end] of [[-1, 8], [2, 2], [8, 4], [2, 259], [911, 920]] as const) {
    expect(await session.seekHistory(first, end)).toBeUndefined()
  }
  expect(mock.remote.session.page).not.toHaveBeenCalled()
  const entries = historyValue(Array.from({ length: 256 }, (_, i) => ev.user(SessionSeq(i), 'x'.repeat(5_000))))
  mock.remote.session.page.mockResolvedValue(ok({ ...entries, cursor: 910, historyVersion }))
  expect((await session.seekHistory(0, 256))?.entries).toHaveLength(256)
  expect(session.peekHistory?.(0, 256)).toBeUndefined()
  expect((await session.seekHistory(0, 256))?.entries).toHaveLength(256)
  expect(mock.remote.session.page).toHaveBeenCalledTimes(2)
})

for (const id of [A, PARENT]) {
  it(`reads one projected user input without paging the Web conversation for ${id}`, async ({ mock, start }) => {
    catalog(mock, id)
    const historyVersion = 'journal-one'
    const positions = [{ turn: 3, seq: SessionSeq(41) }, { turn: 3, seq: SessionSeq(48) }]
    mock.stream(FOLLOW, ([value], stream) => {
      const opening = followSnapshot(page(100, 110), followRequest(value))
      stream.push({ ...opening, historyVersion, projections: { asOfSeq: 110, values: { userInputPositions: positions } } })
    })
    const target = historyValue([ev.user(SessionSeq(48), 'steering beyond the preview')], true)
    mock.remote.session.page.mockResolvedValue(ok({ ...target, cursor: 110, historyVersion }))
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    if (id === PARENT) await emit(mock, 'api-session/history-route', versionedRoute)
    using ref = ctx.sessions.retain(id, { source: 'gateway' })
    await ref.ready
    const { session, eventSource } = ref.binding
    assertExactHistory(session)
    const tail = eventSource.getSnapshot()
    const inputs = session.projections.faceOf('userInputPositions').getSnapshot() as typeof positions | undefined
    expect(inputs).toEqual(positions)
    const input = inputs?.[1]
    if (!input) throw new Error('missing second user input')
    const result = await session.seekHistory(input.seq, input.seq + 1)
    expect(result?.entries).toEqual(target.records)
    expect(result && session.holdsSeekAuthority(result.authority)).toBe(true)
    expect(mock.remote.session.page.mock.calls[0]?.[0]).toMatchObject({ beforeSeq: 49, maxEvents: 1 })
    expect(eventSource.getSnapshot()).toBe(tail)
  })

  it(`seeks a disjoint Web history window and restores it before follow confirms for ${id}`, async ({ mock, start }) => {
    catalog(mock, id, B)
    const followReady = Promise.withResolvers<undefined>()
    const requests: SessionFollowRequest[] = []
    const historyVersion = 'journal-one'
    mock.stream(FOLLOW, async ([value], stream) => {
      const request = followRequest(value)
      if (request.address.kind === 'session' && request.address.sessionId === B) {
        stream.push(followSnapshot(page(0, 2), request))
        return
      }
      requests.push(request)
      if (requests.length > 1) await followReady.promise
      stream.push({ ...followSnapshot(page(10_000, 10_010), request), historyVersion })
    })
    const target = historyValue([ev.turnStart(SessionSeq(40), 3), ev.user(SessionSeq(41), 'early request'),
      ev.assistant(SessionSeq(42), 3, 'early answer'), ev.turnEnd(SessionSeq(43), 3)], true)
    mock.remote.session.page.mockResolvedValue(ok({
      ...target, cursor: 10_010, records: [...page(36, 39).records, ...target.records], historyVersion,
    }))
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    if (id === PARENT) await emit(mock, 'api-session/history-route', versionedRoute)
    using first = ctx.sessions.retain(id, { source: 'gateway' })
    await first.ready
    const { session, eventSource } = first.binding
    assertExactHistory(session)
    const tail = eventSource.getSnapshot()
    expect(tail.entries[0]?.event.seq).toBe(10_000)
    const result = await session.seekHistory(40, 44)
    expect(result).toMatchObject({ startSeq: 40, endSeq: 44, historyVersion })
    expect(result?.entries.map(entry => entry.event)).toEqual(target.records.map(record => record.event))
    expect(result && session.holdsSeekAuthority(result.authority)).toBe(true)
    expect(mock.remote.session.page.mock.calls[0]?.[0]).toMatchObject({
      address: { kind: 'session', sessionId: id }, throughSeq: 10_010, beforeSeq: 44, maxMessages: 4, maxEvents: 4,
      verifiedHistoryWindow: true, browserHistoryVersion: true,
      ...(id === PARENT ? { historyRouteEpoch: ROUTE.routeEpoch } : {}),
    })
    expect((await session.seekHistory(40, 44))?.entries).toEqual(result?.entries)
    expect(eventSource.getSnapshot()).toBe(tail)
    session.readingPosition?.('chat')?.write({ seq: 41, offset: 17 })
    first.release()
    using middle = ctx.sessions.retain(B, { source: 'gateway' })
    await middle.ready
    middle.release()
    using reopened = ctx.sessions.retain(id, { source: 'gateway' })
    const returning = reopened.binding.session
    try {
      assertExactHistory(returning)
      expect(returning.getSnapshot().historyAvailability).toBe('cached')
      expect(returning.readingPosition?.('chat')?.read()).toEqual({ seq: 41, offset: 17 })
      const cached = returning.peekHistory?.(40, 44)
      expect(cached?.entries).toEqual(result?.entries)
      expect(cached && returning.holdsSeekAuthority(cached.authority)).toBe(true)
      expect(returning).not.toBe(session)
      expect(result && returning.holdsSeekAuthority(result.authority)).toBe(false)
      expect(result && session.holdsSeekAuthority(result.authority)).toBe(false)
      expect(returning.peekHistory?.(35, 44)).toBeUndefined()
    } finally {
      followReady.resolve(undefined)
    }
    await reopened.ready
    expect(requests[1]?.historyWindowStart).toBe(10_000)
    expect((await returning.seekHistory(40, 44))?.entries).toEqual(result?.entries)
    expect(mock.remote.session.page).toHaveBeenCalledOnce()
    expect(reopened.binding.eventSource.getSnapshot().entries[0]?.event.seq).toBe(10_000)
  })

  it(`rejects retained and pending Web history windows when authority changes for ${id}`, async ({ mock, start }) => {
    catalog(mock, id)
    const historyVersion = 'journal-one'
    mock.stream(FOLLOW, ([value], stream) => {
      stream.push({ ...followSnapshot(page(10_000, 10_010), followRequest(value)), historyVersion })
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    if (id === PARENT) await emit(mock, 'api-session/history-route', versionedRoute)
    using retained = ctx.sessions.retain(id, { source: 'gateway' })
    await retained.ready
    const { session } = retained.binding
    assertExactHistory(session)
    mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(40, 43), cursor: 10_010, historyVersion }))
    const held = await session.seekHistory(40, 44)
    expect(held && session.holdsSeekAuthority(held.authority)).toBe(true)
    const delayed = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockReturnValueOnce(delayed.promise)
    const pending = session.seekHistory(80, 84)
    try {
      await vi.waitFor(() => { expect(mock.remote.session.page).toHaveBeenCalledTimes(2) })
      if (id === PARENT) await emit(mock, 'api-session/history-route', { ...versionedRoute, available: false })
      else await emit(mock, 'api-session/history-owner', { ...OWNER, ownerEpoch: 'replacement' })
      expect(held && session.holdsSeekAuthority(held.authority)).toBe(false)
      expect(session.peekHistory?.(40, 44)).toBeUndefined()
    } finally {
      delayed.resolve(ok({ ...page(80, 83), cursor: 10_010, historyVersion }))
    }
    expect(await pending).toBeUndefined()
    expect(session.peekHistory?.(80, 84)).toBeUndefined()
  })

  it(`keeps the displayed prefix and pages from its head after a smaller verified opening for ${id}`, async ({ mock, start }) => {
    catalog(mock, id)
    const requests: SessionFollowRequest[] = []
    const version = 'journal-one'
    mock.stream(FOLLOW, ([value], stream) => {
      const request = followRequest(value)
      requests.push(request)
      const opening = requests.length === 1 ? page(2, 6) : page(5, 8)
      stream.push({ ...followSnapshot(opening, request), historyVersion: version })
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    if (id === PARENT) await emit(mock, 'api-session/history-route', versionedRoute)
    using first = ctx.sessions.retain(id, { source: 'gateway' })
    await first.ready
    const prefix = first.binding.eventSource.getSnapshot().entries
    first.release()
    using returned = ctx.sessions.retain(id, { source: 'gateway' })
    const { session, eventSource } = returned.binding
    await returned.ready
    const merged = eventSource.getSnapshot()
    expect(merged.entries.map(entry => entry.event.seq)).toEqual([2, 3, 4, 5, 6, 7, 8])
    expect(merged.entries[0]).toBe(prefix[0])
    expect(merged.hasMore).toBe(true)
    for (const request of requests) expect(request).toMatchObject(id === PARENT
      ? { verifiedHistoryWindow: true, historyRouteEpoch: ROUTE.routeEpoch, remoteHistoryPageVersion: 4 }
      : { verifiedHistoryWindow: true, browserHistoryVersion: true })
    expect(mock.remote.session.page).not.toHaveBeenCalled()
    mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(0, 1), cursor: 8, historyVersion: version }))
    await session.loadOlder()
    expect(mock.remote.session.page).toHaveBeenCalledWith(expect.objectContaining({
      beforeSeq: 2, throughSeq: 8, ...(id === A ? { browserHistoryVersion: true } : {}),
    }))
    expect(eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(eventSource.getSnapshot().hasMore).toBe(false)
  })
}

for (const cause of ['conflict', 'missing', 'changed', 'unnegotiated', 'gap', 'shortened', 'reauthorized']) {
  it(`excludes the previous prefix on a ${cause} relay opening`, async ({ mock, start }) => {
    catalog(mock, PARENT)
    const route = cause === 'unnegotiated' ? ROUTE : versionedRoute
    let opening = page(1, 6)
    let version: string | undefined = 'journal-one'
    mock.stream(FOLLOW, ([value], stream) => {
      const frame = followSnapshot(opening, followRequest(value))
      stream.push(version === undefined ? frame : { ...frame, historyVersion: version })
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    await emit(mock, 'api-session/history-route', route)
    using first = ctx.sessions.retain(PARENT, { source: 'gateway' })
    await first.ready
    first.release()
    if (cause === 'reauthorized') {
      await emit(mock, 'api-session/history-route', { ...route, routeEpoch: 'other', cacheEpoch: 'other', cacheRevision: 2 })
    }
    if (cause === 'missing') version = undefined
    if (cause === 'changed') version = 'journal-two'
    opening = page(cause === 'gap' ? 9 : 4, cause === 'shortened' ? 5 : 10)
    if (cause === 'conflict') opening = { ...opening, records: opening.records.map(item =>
      item.event.seq === 5 ? record(5, 'changed') : item) }
    using returned = ctx.sessions.retain(PARENT, { source: 'gateway' })
    await returned.ready
    const current = returned.binding.eventSource.getSnapshot()
    expect(current.entries.map(entry => entry.event)).toEqual(opening.records.map(record => record.event))
    expect(current.hasMore).toBe(true)
  })
}

for (const version of ['v1', 'v2']) {
  it(`publishes an identical prefix and a new tail as a history append only within the same epoch (${version})`, async ({ mock, start }) => {
    catalog(mock, A)
    let firstOpening = true
    mock.stream(FOLLOW, ([value], stream) => {
      const opening = page(2, firstOpening ? 5 : 6)
      stream.push({ ...followSnapshot(opening, followRequest(value)), historyVersion: firstOpening ? 'v1' : version })
      firstOpening = false
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    using first = ctx.sessions.retain(A, { source: 'gateway' })
    await first.ready
    first.release()
    using next = ctx.sessions.retain(A, { source: 'gateway' })
    const { session, eventSource } = next.binding
    const epoch = session.getSnapshot().historyEpoch
    expect(eventSource.getSnapshot().entries).toHaveLength(4)
    await next.ready
    expect(eventSource.getSnapshot().change.kind).toBe(version === 'v1' ? 'history-append' : 'replace')
    if (version === 'v1') expect(session.getSnapshot().historyEpoch).toBe(epoch)
    else expect(session.getSnapshot().historyEpoch).toBeGreaterThan(epoch!)
  })
}

for (const [proof, proofFields] of [
  ['valid', { previousHistoryVersion: 'v1', unchangedBeforeSeq: 998 }],
  ['absent', {}],
  ['foreign', { previousHistoryVersion: 'other', unchangedBeforeSeq: 998 }],
  ['gap', { previousHistoryVersion: 'v1', unchangedBeforeSeq: 997 }],
  ['contradiction', { previousHistoryVersion: 'v1', unchangedBeforeSeq: 999 }],
] as const) {
  it(`checks the Host proof (${proof}) before carrying a previous version's prefix across a rewind`, async ({ mock, start }) => {
    catalog(mock, A)
    const requests: SessionFollowRequest[] = []
    const replacement = [998, 999, 1_000, 1_001].map(seq => record(seq, `replacement ${seq}`))
    mock.stream(FOLLOW, ([value], stream) => {
      const request = followRequest(value)
      requests.push(request)
      if (requests.length === 1) {
        stream.push({ ...followSnapshot(page(600, 1_000), request), historyVersion: 'v1' })
        return
      }
      stream.push({ ...followSnapshot({ records: replacement, hasMore: true }, request), historyVersion: 'v2', ...proofFields })
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    using first = ctx.sessions.retain(A, { source: 'gateway' })
    await first.ready
    const previous = first.binding.eventSource.getSnapshot().entries
    expect(previous).toHaveLength(401)
    first.binding.session.readingPosition?.('chat')?.write({ seq: 999 })
    first.release()
    using next = ctx.sessions.retain(A, { source: 'gateway' })
    const { session } = next.binding
    const epoch = session.getSnapshot().historyEpoch
    const oldPosition = session.readingPosition?.('chat')
    expect(oldPosition?.read()).toEqual({ seq: 999 })
    await next.ready
    const current = next.binding.eventSource.getSnapshot()
    expect.soft(session.getSnapshot().historyEpoch).toBeGreaterThan(epoch!)
    expect.soft(oldPosition?.read()).toBeUndefined()
    oldPosition?.write({ seq: 998 })
    expect.soft(session.readingPosition?.('chat')?.read()).toBeUndefined()
    expect(current.change.kind).toBe('replace')
    expect(current.entries.slice(-4).map(entry => entry.event)).toEqual(replacement.map(entry => entry.event))
    expect(current.hasMore).toBe(true)
    if (proof === 'valid') {
      expect(current.entries).toHaveLength(402)
      expect(current.entries[0]).toBe(previous[0])
      expect(current.entries[397]).toBe(previous[397])
      expect(current.entries.map(entry => entry.event.seq)).toEqual(Array.from({ length: 402 }, (_, index) => 600 + index))
      expect(requests[1]).toMatchObject({ browserHistoryVersion: true, knownHistoryVersion: 'v1' })
      expect(mock.remote.session.page).not.toHaveBeenCalled()
    } else expect(current.entries).toHaveLength(4)
  })
}

it('remembers the consumed head at the tail across byte eviction, abandoned opens and an unconsumed prefetch', async ({ mock, start }) => {
  catalog(mock, A)
  const requests: SessionFollowRequest[] = []
  const pending = Promise.withResolvers<undefined>()
  mock.stream(FOLLOW, async ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    if (requests.length === 2) await pending.promise
    stream.push(followSnapshot(page(4, 6), request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using first = ctx.sessions.retain(A, { source: 'gateway' })
  await first.ready
  const { session } = first.binding
  mock.remote.session.page.mockResolvedValueOnce(ok({ records: [record(2), record(3, 'x'.repeat(600_000))], cursor: 6, hasMore: true }))
  await session.loadOlder()
  const position = session.readingPosition?.('chat')
  expect(position).toBeDefined()
  position?.write({ seq: 2 })
  position?.write(undefined)
  mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(0, 1), cursor: 6 }))
  await session.loadOlder({ deferConsumption: true })
  expect(session.getSnapshot().historyLoadStatus).toBe('pendingConsumption')
  expect(first.binding.eventSource.getSnapshot().entries[0]?.event.seq).toBe(2)
  first.release()
  ctx.sessionHistoryCache.setBudget({ historyCacheSessionMiB: 1, historyCachePageMiB: 8 })
  try {
    using abandoned = ctx.sessions.retain(A, { source: 'gateway' })
    await mock.streams.opened(FOLLOW, 2)
    expect(abandoned.binding.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([4, 5, 6])
    expect(abandoned.binding.session.readingPosition?.('chat')?.read()).toBeUndefined()
  } finally { pending.resolve(undefined) }
  using next = ctx.sessions.retain(A, { source: 'gateway' })
  await next.ready
  expect(requests.slice(1).map(request => request.historyWindowStart)).toEqual([2, 2])
  expect(mock.remote.session.page).toHaveBeenCalledTimes(2)
  next.release()
  using again = ctx.sessions.retain(A, { source: 'gateway' })
  await again.ready
  expect(requests.at(-1)?.historyWindowStart).toBe(2)
})

for (const pressure of ['LRU', 'total bytes']) {
  it(`remembers only the displayed head across ${pressure} eviction until the owner changes`, async ({ mock, start }) => {
    const peers = Array.from({ length: pressure === 'LRU' ? 12 : 2 }, (_, n) => SessionId(`other-${String(n)}`))
    const peerLabel = pressure === 'LRU' ? 'small' : 'x'.repeat(350_000)
    const requests: SessionFollowRequest[] = []
    catalog(mock, A, ...peers)
    mock.stream(FOLLOW, ([value], stream) => {
      const request = followRequest(value)
      const target = request.address.kind === 'session' && request.address.sessionId === A
      if (target) requests.push(request)
      const opening = target ? page(4, 6) : { records: [record(0, peerLabel)], hasMore: false }
      stream.push(followSnapshot(opening, request))
    })
    const { ctx, connection } = await start()
    ctx.sessionHistoryCache.setBudget({ historyCacheSessionMiB: 1, historyCachePageMiB: 1 })
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    using first = ctx.sessions.retain(A, { source: 'gateway' })
    await first.ready
    mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(2, 3), cursor: 6 }))
    await first.binding.session.loadOlder()
    expect(first.binding.eventSource.getSnapshot().entries[0]?.event.seq).toBe(2)
    first.release()
    for (const id of peers) {
      using other = ctx.sessions.retain(id, { source: 'gateway' })
      await other.ready
    }
    expect(ctx.sessionHistoryCache.usage.getSnapshot().usedBytes).toBeLessThanOrEqual(1_048_576)
    using reopened = ctx.sessions.retain(A, { source: 'gateway' })
    expect(reopened.binding.eventSource.getSnapshot().entries).toHaveLength(0)
    await reopened.ready
    expect.soft(requests[1]?.historyWindowStart).toBe(2)
    expect(mock.remote.session.page).toHaveBeenCalledOnce()
    reopened.release()
    connection.reconnect()
    await mock.streams.opened('$events', 2)
    await vi.waitFor(() => { expect(connection.generation.getSnapshot()?.id).toBe(2) })
    await emit(mock, 'api-session/history-owner', { ...OWNER, ownerEpoch: 'other-owner' })
    using replacement = ctx.sessions.retain(A, { source: 'gateway' })
    expect(replacement.binding.eventSource.getSnapshot().entries).toHaveLength(0)
    await replacement.ready
    expect(requests).toHaveLength(3)
    expect(requests[2]).not.toHaveProperty('historyWindowStart')
  })
}

it('publishes the Session epoch with confirmed, cached and rewound event windows', async ({ mock, start }) => {
  catalog(mock, PARENT)
  let opening = page(2, 4)
  mock.stream(FOLLOW, ([request], stream) => { stream.push(followSnapshot(opening, followRequest(request))) })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  using original = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await original.ready
  const first = original.binding.eventSource.getSnapshot()
  expect(first.historyEpoch).toBeTypeOf('number')
  expect(first.historyEpoch).toBe(original.binding.session.getSnapshot().historyEpoch)
  original.release()
  using cached = ctx.sessions.retain(PARENT, { source: 'gateway' })
  const { session, eventSource } = cached.binding
  const seed = eventSource.getSnapshot()
  expect(session.getSnapshot().historyAvailability).toBe('cached')
  expect(seed.historyEpoch).toBe(session.getSnapshot().historyEpoch)
  await cached.ready
  expect(eventSource.getSnapshot().historyEpoch).toBe(session.getSnapshot().historyEpoch)
  opening = page(0, 1)
  await emit(mock, 'api-session/history-rewound', { ...ROUTE, sessionId: PARENT })
  await vi.waitFor(() => { expect(eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1]) })
  expect(eventSource.getSnapshot().historyEpoch).toBe(session.getSnapshot().historyEpoch)
  expect(eventSource.getSnapshot().historyEpoch).not.toBe(seed.historyEpoch)
})

it('accepts a disjoint authoritative baseline at the old projection watermark', async ({ mock, start }) => {
  catalog(mock, A)
  let opening = page(2, 4)
  let title = 'before'
  mock.stream(FOLLOW, ([request], stream) => {
    stream.push(followSnapshot({ ...opening, projections: { asOfSeq: opening.cursor, values: { title } } }, followRequest(request)))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using first = ctx.sessions.retain(A, { source: 'gateway' })
  await first.ready
  mock.streams.push('session/control', { type: 'projection', sessionId: A, seq: 9, changes: [{ key: 'title', val: 'old watermark' }] })
  await mock.streams.drained('session/control')
  expect(first.binding.session.projections.faceOf('title').getSnapshot()).toBe('old watermark')
  first.binding.session.readingPosition?.('chat')?.write({ seq: 3 })
  const epoch = first.binding.session.getSnapshot().historyEpoch
  opening = page(7, 9)
  title = 'authoritative title'
  mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('reconnect without overlap'))
  await vi.waitFor(() => {
    expect(first.binding.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([7, 8, 9])
    expect(first.binding.session.projections.faceOf('title').getSnapshot()).toBe('authoritative title')
  })
  expect(first.binding.eventSource.getSnapshot().change.kind).toBe('replace')
  expect(first.binding.session.getSnapshot().historyEpoch).toBe(epoch)
  expect(first.binding.session.readingPosition?.('chat')?.read()).toEqual({ seq: 3 })
  await mock.streams.opened('session/control', 2)
})

it('sends offline suffix as history, keeps live appends separate, and rewinds the same physical journal with fresh projection watermarks', async ({ mock, start }) => {
  catalog(mock, A)
  let opening = page(0, 1)
  let title = 'before'
  mock.stream(FOLLOW, ([request], stream) => {
    const values = { title, sessionLastTurnAt: 100 + opening.cursor }
    stream.push(followSnapshot({ ...opening, projections: { asOfSeq: opening.cursor, values } }, followRequest(request)))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using first = ctx.sessions.retain(A, { source: 'gateway' })
  await first.ready
  const prefix = first.binding.eventSource.getSnapshot().entries[0]
  first.release()
  opening = page(0, 2)
  using second = ctx.sessions.retain(A, { source: 'gateway' })
  const { session, eventSource } = second.binding
  await second.ready
  expect(eventSource.getSnapshot().change.kind).toBe('history-append')
  expect(eventSource.getSnapshot().entries[0]).toBe(prefix)
  mock.streams.push(FOLLOW, record(3))
  await vi.waitFor(() => { expect(eventSource.getSnapshot().change.kind).toBe('append') })
  mock.streams.push('session/control', { type: 'projection', sessionId: A, seq: 99, changes: [{ key: 'title', val: 'stale watermark' }] })
  await vi.waitFor(() => { expect(session.projections.faceOf('title').getSnapshot()).toBe('stale watermark') })

  mock.streams.push('$events', { type: 'emit', event: 'api-session/activity', args: [A, 250] })
  await vi.waitFor(() => { expect(ctx.sessions.list.getSnapshot().byId[A]?.updatedAt).toBe(250) })

  const beforeBranch = eventSource.getSnapshot().entries
  opening = { ...page(0, 3), records: [record(0), record(1, 'different branch'), record(2), record(3)] }
  title = 'after same-tail branch'
  mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('reconnect changed journal'))
  await vi.waitFor(() => {
    expect(session.projections.faceOf('title').getSnapshot()).toBe('after same-tail branch')
    expect(ctx.sessions.list.getSnapshot().byId[A]?.updatedAt).toBe(103)
    expect(eventSource.getSnapshot().entries.map(item => item.event.seq)).toEqual([0, 1, 2, 3])
    expect(eventSource.getSnapshot().entries[1]).not.toBe(beforeBranch[1])
  })
  expect(eventSource.getSnapshot().change.kind).toBe('replace')
  expect(eventSource.getSnapshot().entries[0]).toBe(prefix)
  await mock.streams.opened('session/control', 2)

  opening = { ...page(0, 1), records: opening.records.slice(0, 2) }
  title = 'after rewind'
  mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('reconnect rewound journal'))
  await vi.waitFor(() => {
    expect(session.projections.faceOf('title').getSnapshot()).toBe('after rewind')
    expect(ctx.sessions.list.getSnapshot().byId[A]?.updatedAt).toBe(101)
    expect(eventSource.getSnapshot().entries.map(item => item.event.seq)).toEqual([0, 1])
  })
  expect(eventSource.getSnapshot().change.kind).toBe('replace')
  expect(eventSource.getSnapshot().entries[0]).toBe(prefix)
  await mock.streams.opened('session/control', 3)
  mock.streams.push(FOLLOW, record(2))
  await vi.waitFor(() => { expect(eventSource.getSnapshot().entries.map(item => item.event.seq)).toEqual([0, 1, 2]) })

  opening = page(0, -1)
  title = 'empty journal'
  mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('reconnect to empty journal'))
  await vi.waitFor(() => {
    expect(eventSource.getSnapshot().entries).toEqual([])
    expect(session.projections.faceOf('title').getSnapshot()).toBe('empty journal')
  })
})

for (const source of ['active relay', 'parked relay', 'local marker']) {
  for (const proof of ['valid', 'same version', 'missing', 'revoked']) {
    it(`hides the rewind candidate until a new version proves its prefix (${source}, ${proof})`, async ({ mock, start }) => {
      const local = source === 'local marker'
      const parked = source === 'parked relay'
      const id = local ? A : PARENT
      const notice = { serverId: ROUTE.serverId, sessionId: id, routeEpoch: ROUTE.routeEpoch }
      const initial = historyValue([
        ev.turnStart(SessionSeq(2), 1), ev.user(SessionSeq(3), 'keep'), ev.turnEnd(SessionSeq(4), 1),
        ev.turnStart(SessionSeq(5), 2), ev.user(SessionSeq(6), 'rewind'), ev.turnEnd(SessionSeq(7), 2),
      ], true)
      const marker = { type: 'event' as const, event: {
        type: 'user/message', seq: 8, time: 8,
        data: { id: 'rewound', content: [], source: { kind: 'dsh-rewind' } },
        surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: [6],
      } }
      const requests: SessionFollowRequest[] = []
      const pending = Promise.withResolvers<undefined>()
      catalog(mock, id)
      mock.stream(FOLLOW, async ([value], stream) => {
        const request = followRequest(value)
        requests.push(request)
        if (requests.length === 1) {
          stream.push({ ...followSnapshot(initial, request), historyVersion: 'v1' })
          return
        }
        await pending.promise
        const tail = { records: [...initial.records.slice(4), marker], hasMore: true }
        stream.push({ ...followSnapshot(tail, request), historyVersion: proof === 'same version' ? 'v1' : 'v2',
          ...(proof === 'missing' ? {} : { previousHistoryVersion: 'v1', unchangedBeforeSeq: 6 }) })
      })
      const { ctx } = await start()
      await ctx.sessions.refresh()
      await emit(mock, 'api-session/history-owner', OWNER)
      if (!local) await emit(mock, 'api-session/history-route', versionedRoute)
      using first = ctx.sessions.retain(id, { source: 'gateway' })
      await first.ready
      const old = first.binding.eventSource.getSnapshot().entries
      const position = first.binding.session.readingPosition?.('chat')
      position?.write({ seq: 3 })
      expect(position?.read()).toEqual({ seq: 3 })
      if (parked) first.release()
      try {
        if (local) {
          mock.streams.push(FOLLOW, marker)
          await mock.streams.drained(FOLLOW)
        } else await emit(mock, 'api-session/history-rewound', notice)
        if (proof === 'revoked' && parked) {
          await emit(mock, 'api-session/history-route', { ...versionedRoute, routeEpoch: 'new', cacheEpoch: 'new', cacheRevision: 2 })
        }
        using reopened = parked ? ctx.sessions.retain(id, { source: 'gateway' }) : undefined
        const { eventSource, session } = (reopened ?? first).binding
        expect(eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([])
        expect(session.getSnapshot().historyAvailability).toBe('unavailable')
        await mock.streams.opened(FOLLOW, 2)
        if (proof === 'revoked' && !parked) {
          if (local) await emit(mock, 'api-session/history-owner', { ...OWNER, ownerEpoch: 'new' })
          else await emit(mock, 'api-session/history-unshared', notice)
          pending.resolve(undefined)
          await mock.streams.drained(FOLLOW)
          expect(eventSource.getSnapshot().entries.some(entry => entry.event.seq < 6)).toBe(false)
          expect(position?.read()).toBeUndefined()
          return
        }
        pending.resolve(undefined)
        await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('confirmed') })
        const entries = eventSource.getSnapshot().entries
        expect(session.readingPosition?.('chat')?.read()).toBeUndefined()
        expect(entries.map(entry => entry.event.seq)).toEqual(proof === 'valid' ? [2, 3, 4, 5, 6, 7, 8] : [6, 7, 8])
        if (proof === 'valid') expect(entries[0]).toBe(old[0])
        if (proof === 'revoked') expect(requests[1]).not.toHaveProperty('knownHistoryVersion')
        else expect(requests[1]).toMatchObject({ knownHistoryVersion: 'v1' })
      } finally { pending.resolve(undefined) }
    })
  }
}

for (const kind of ['page', 'event']) {
  it(`reopens rewound history after a ${kind} without revoking the remote route`, async ({ mock, start }) => {
    catalog(mock, PARENT)
    const requests: SessionFollowRequest[] = []
    let opening = page(2, 4)
    mock.stream(FOLLOW, ([value], stream) => {
      const request = followRequest(value)
      requests.push(request)
      stream.push(followSnapshot(opening, request))
    })
    mock.remote.session.page.mockImplementation(async () => ({
      ok: false, error: Object.assign(new RemoteError('gateway/internal', 'rewound', {}), { code: 'history-version-changed' }),
    }))
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    await emit(mock, 'api-session/history-route', ROUTE)
    using retained = ctx.sessions.retain(PARENT, { source: 'gateway' })
    await retained.ready
    const { session, eventSource } = retained.binding
    const epoch = session.getSnapshot().historyEpoch
    expect(eventSource.getSnapshot().entries.map(({ event }) => event.seq)).toEqual([2, 3, 4])
    opening = page(0, 1)
    if (kind === 'page') await session.loadOlder()
    else {
      const notice = { serverId: ROUTE.serverId, sessionId: PARENT }
      await emit(mock, 'api-session/history-rewound', { ...notice, routeEpoch: 'old-route' })
      expect(session.getSnapshot().historyEpoch).toBe(epoch)
      await emit(mock, 'api-session/history-rewound', { ...notice, routeEpoch: ROUTE.routeEpoch })
      expect(mock.remote.session.page).not.toHaveBeenCalled()
    }
    await vi.waitFor(() => {
      expect(session.getSnapshot().historyEpoch).toBeGreaterThan(epoch ?? 0)
      expect(eventSource.getSnapshot().entries.map(({ event }) => event.seq)).toEqual([0, 1])
    })
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ verifiedHistoryWindow: true, historyRouteEpoch: ROUTE.routeEpoch })
  })
}

it('rejects mismatched authority before displaying the returned records and retries an ordinary open after a route-change failure', async ({ mock, start }) => {
  catalog(mock, PARENT)
  const requests: SessionFollowRequest[] = []
  let answer: 'valid' | 'wrong-header' | 'route-change' = 'valid'
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    if (answer === 'route-change' && request.verifiedHistoryWindow === true) {
      const error = new RemoteError('gateway/internal', 'route changed', {})
      stream.fail(Object.assign(error, { code: 'history-route-changed' }))
      return
    }
    const snapshot = followSnapshot(page(0, 1), request)
    stream.push(answer === 'wrong-header' ? { ...snapshot, header: { ...snapshot.header, id: B } } : snapshot)
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  using first = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await first.ready
  first.release()
  answer = 'wrong-header'
  using wrong = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await wrong.ready
  expect(wrong.binding.session.getSnapshot()).toMatchObject({ openState: 'error', openError: { code: 'gateway/internal' } })
  expect(wrong.binding.eventSource.getSnapshot().entries).toHaveLength(2)
  wrong.release()
  answer = 'route-change'
  using recovering = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await recovering.ready
  await vi.waitFor(() => { expect(recovering.binding.session.getSnapshot()).toMatchObject({ openState: 'open' }) })
  expect(requests.at(-2)).toMatchObject({ historyRouteEpoch: ROUTE.routeEpoch, historyWindowStart: 0 })
  expect(requests.at(-1)?.verifiedHistoryWindow).toBeUndefined()
  expect(recovering.binding.session.readingPosition?.('chat')?.read()).toBeUndefined()
})

it('invalidates a family on unshare and rejects stale route epochs without disturbing the new pairing', async ({ mock, start }) => {
  catalog(mock, PARENT, CHILD)
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    stream.push(followSnapshot(page(0, 1), request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  const address = { childSessionId: CHILD, parentSessionId: PARENT, mode: 'unknown' as const }
  using legacy = ctx.sessions.retain(address, { source: 'gateway' })
  await legacy.ready
  expect(requests.at(-1)?.verifiedHistoryWindow).toBeUndefined()
  legacy.release()
  await emit(mock, 'api-session/history-route', ROUTE)
  using parent = ctx.sessions.retain(PARENT, { source: 'gateway' })
  using child = ctx.sessions.retain(address, { source: 'gateway' })
  await Promise.all([parent.ready, child.ready])
  const revokedPosition = parent.binding.session.readingPosition?.('chat')
  revokedPosition?.write({ seq: 0 })
  child.binding.session.readingPosition?.('chat')?.write({ seq: 1 })
  child.release()
  await emit(mock, 'api-session/history-unshared', { ...ROUTE, sessionId: PARENT })
  expect(parent.binding.session.getSnapshot()).toMatchObject({ openState: 'error', historyAvailability: 'unavailable' })
  expect(parent.binding.eventSource.getSnapshot().entries).toEqual([])
  revokedPosition?.write({ seq: 99 })
  expect(revokedPosition?.read()).toBeUndefined()
  expect(parent.binding.session.readingPosition?.('chat')).toBeUndefined()
  using childAgain = ctx.sessions.retain(address, { source: 'gateway' })
  expect(childAgain.binding.session.readingPosition?.('chat')?.read()).toBeUndefined()
  expect(childAgain.binding.session.getSnapshot().historyAvailability).toBe('unavailable')
  await childAgain.ready
  childAgain.release()

  await emit(mock, 'api-session/history-route', { ...ROUTE, routeEpoch: 'paired-second' })
  using repaired = ctx.sessions.retain(address, { source: 'gateway' })
  expect(repaired.binding.session.getSnapshot().historyAvailability).toBe('unavailable')
  await repaired.ready
  await emit(mock, 'api-session/history-unshared', { ...ROUTE, sessionId: PARENT })
  expect(repaired.binding.session.getSnapshot()).toMatchObject({ openState: 'open', historyAvailability: 'confirmed' })
  expect(requests.at(-1)).toMatchObject({ historyRouteEpoch: 'paired-second' })
})

it('keeps the retained cache charged on reopen and withdraws it on history invalidation', async ({ mock, start }) => {
  catalog(mock, PARENT, B)
  mock.stream(FOLLOW, ([request], stream) => { stream.push(followSnapshot(page(0, 1), followRequest(request))) })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  const usage = ctx.sessionHistoryCache.usage
  expect(usage.getSnapshot()).toEqual({ budgetBytes: 200 * 1024 * 1024, usedBytes: 0, entries: [] })
  const changed = vi.fn()
  const off = usage.subscribe(changed)
  try {
    for (const id of [PARENT, B]) {
      using reference = ctx.sessions.retain(id, { source: 'gateway' })
      await reference.ready
    }
    const populated = usage.getSnapshot()
    expect(populated.entries.map(({ address }) => address)).toEqual([PARENT, B].map(sessionId => ({ kind: 'session', sessionId })))
    expect(populated.usedBytes).toBe(populated.entries.reduce((sum, entry) => sum + entry.estimatedBytes, 0))
    using reopened = ctx.sessions.retain(PARENT, { source: 'gateway' })
    expect(usage.getSnapshot()).toBe(populated)
    await reopened.ready
    reopened.release()
    await Promise.resolve()
    changed.mockClear()
    await emit(mock, 'api-session/history-unshared', { ...ROUTE, sessionId: PARENT })
    expect(changed).toHaveBeenCalled()
    expect(usage.getSnapshot().entries).toEqual(populated.entries.slice(1))
    expect(usage.getSnapshot().usedBytes).toBe(populated.entries[1]?.estimatedBytes)
  } finally {
    off()
  }
})

it('clears active history and cached positions on an addressed permission refusal', async ({ mock, start }) => {
  catalog(mock, A)
  mock.stream(FOLLOW, ([request], stream) => { stream.push(followSnapshot(page(2, 4), followRequest(request))) })
  mock.remote.session.page.mockResolvedValue({ ok: false, error: new RemoteError('remote-access/denied', 'refused', { action: PAGE, reason: 'no-allow' }) })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using first = ctx.sessions.retain(A, { source: 'gateway' })
  await first.ready
  first.binding.session.readingPosition?.('chat')?.write({ seq: 4 })
  await first.binding.session.loadOlder()
  expect(first.binding.session.getSnapshot()).toMatchObject({ openState: 'error', openError: { code: 'remote-access/denied' }, historyAvailability: 'unavailable' })
  expect(first.binding.eventSource.getSnapshot().entries).toEqual([])
  first.release()
  using next = ctx.sessions.retain(A, { source: 'gateway' })
  expect(next.binding.session.readingPosition?.('chat')?.read()).toBeUndefined()
  expect(next.binding.session.getSnapshot().historyAvailability).toBe('unavailable')
  await next.ready
})

it('keeps a verified local feed, title, and position while the socket and replacement baseline are delayed', async ({ mock, start }) => {
  catalog(mock, A, B)
  const carrier = Promise.withResolvers<undefined>()
  const baseline = Promise.withResolvers<undefined>()
  let eventOpens = 0
  mock.stream('$events', async (_args, stream) => {
    if (++eventOpens === 2) await carrier.promise
    stream.push({ type: 'ready', clientId: `history-peer-${String(eventOpens)}`, host: { home: '/home/mock' } })
  })
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, async ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    const opening = page(2, 4)
    if (requests.length > 2) await baseline.promise
    stream.push(followSnapshot({ ...opening, projections: {
      asOfSeq: 4, values: { title: requests.length > 2 ? 'fresh title' : 'first title' },
    } }, request))
  })
  const { ctx, connection } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using first = ctx.sessions.retain(A, { source: 'gateway' })
  using other = ctx.sessions.retain(B, { source: 'gateway' })
  await Promise.all([first.ready, other.ready])
  const { session, eventSource } = first.binding
  const feed = eventSource.getSnapshot()
  const epoch = session.getSnapshot().historyEpoch
  const position = session.readingPosition?.('chat')
  position?.write({ seq: 3, offset: 17 })
  other.release()
  mock.streams.push('session/control', { type: 'projection', sessionId: A, seq: 100, changes: [{ key: 'title', val: 'previous title' }] })
  await mock.streams.drained('session/control')
  expect(session.getSnapshot().mutationAuthority).toBe(OWNER.ownerEpoch)

  connection.reconnect()
  try {
    await vi.waitFor(() => { expect(connection.generation.getSnapshot()).toBeUndefined() })
    expect(session.getSnapshot()).toMatchObject({ historyEpoch: epoch, historyAvailability: 'cached', parkedHistoryOwner: OWNER.ownerEpoch })
    expect(session.getSnapshot().mutationAuthority).toBeUndefined()
    expect(eventSource.getSnapshot()).toBe(feed)
    expect(position?.read()).toEqual({ seq: 3, offset: 17 })
    expect(ctx.sessions.list.getSnapshot().byId[A]?.title).toBe('previous title')
    await session.loadOlder()
    expect(mock.remote.session.page).not.toHaveBeenCalled()
    using selected = ctx.sessions.retain(B, { source: 'gateway' })
    expect(selected.binding.session.getSnapshot().historyAvailability).toBe('cached')
    expect(selected.binding.eventSource.getSnapshot().entries).toHaveLength(3)
    selected.release()
    expect(requests).toHaveLength(2)

    carrier.resolve(undefined)
    await vi.waitFor(() => { expect(connection.generation.getSnapshot()?.id).toBe(2) })
    expect(eventSource.getSnapshot()).toBe(feed)
    expect(session.getSnapshot().parkedHistoryOwner).toBe(OWNER.ownerEpoch)
    expect(ctx.sessions.list.getSnapshot().byId[A]?.title).toBe('previous title')
    expect(requests).toHaveLength(2)
    await emit(mock, 'api-session/history-owner', OWNER)
    await vi.waitFor(() => { expect(requests).toHaveLength(3) })
    expect(requests.at(-1)).toMatchObject({ verifiedHistoryWindow: true, historyWindowStart: 2 })
    expect(session.getSnapshot()).toMatchObject({ parkedHistoryOwner: OWNER.ownerEpoch, promptHistoryOwner: OWNER.ownerEpoch })
    expect(session.getSnapshot().mutationAuthority).toBeUndefined()
    expect(eventSource.getSnapshot()).toBe(feed)
    expect(position?.read()).toEqual({ seq: 3, offset: 17 })
  } finally {
    carrier.resolve(undefined)
    baseline.resolve(undefined)
  }
  await vi.waitFor(() => {
    expect(session.getSnapshot()).toMatchObject({
      historyEpoch: epoch, historyAvailability: 'confirmed', mutationAuthority: OWNER.ownerEpoch, promptHistoryOwner: OWNER.ownerEpoch,
    })
    expect(session.getSnapshot().parkedHistoryOwner).toBeUndefined()
    expect(ctx.sessions.list.getSnapshot().byId[A]?.title).toBe('fresh title')
  })
  expect(eventSource.getSnapshot()).toBe(feed)
  expect(position?.read()).toEqual({ seq: 3, offset: 17 })
})

it('withdraws cached local history, reading positions, and old catalog titles on owner replacement', async ({ mock, start }) => {
  catalog(mock, A, B)
  const baseline = Promise.withResolvers<undefined>()
  let follows = 0
  mock.stream(FOLLOW, async ([value], stream) => {
    const first = ++follows === 1
    if (!first) await baseline.promise
    const opening = page(0, first ? 2 : 1)
    stream.push(followSnapshot({ ...opening, projections: {
      asOfSeq: opening.cursor, values: { title: first ? 'original private title' : 'new owner title' },
    } }, followRequest(value)))
  })
  const { ctx, connection } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using ref = ctx.sessions.retain(A, { source: 'gateway' })
  await ref.ready
  const { session, eventSource } = ref.binding
  const position = session.readingPosition?.('chat')
  position?.write({ seq: 1 })
  const replacement = { ...OWNER, ownerEpoch: 'owner-next' }
  try {
    connection.reconnect()
    await vi.waitFor(() => { expect(connection.generation.getSnapshot()?.id).toBe(2) })
    const list = Promise.withResolvers<Awaited<ReturnType<typeof mock.remote.session.list>>>()
    mock.remote.session.list.mockImplementation(async () => list.promise)
    try {
      await emit(mock, 'api-session/history-owner', replacement)
      expect(session.getSnapshot()).not.toHaveProperty('parkedHistoryOwner')
      expect(session.getSnapshot()).not.toHaveProperty('promptHistoryOwner')
      expect(session.getSnapshot()).not.toHaveProperty('mutationAuthority')
      expect(eventSource.getSnapshot().entries).toEqual([])
      expect(position?.read()).toBeUndefined()
      await vi.waitFor(() => { expect(ctx.sessions.list.getSnapshot().ids).toEqual([]) })
    } finally {
      list.resolve(ok({ items: [] }))
    }
  } finally {
    baseline.resolve(undefined)
  }
  await vi.waitFor(() => { expect(session.getSnapshot().mutationAuthority).toBe(replacement.ownerEpoch) })
  expect(position?.read()).toBeUndefined()
  expect(eventSource.getSnapshot().entries).toHaveLength(2)
})

for (const rejectionScope of ['known generation', 'during outage']) {
  it(`fences HTTP refusal across a frozen and a newer owner generation (${rejectionScope})`, async ({ mock, start }) => {
    catalog(mock, A)
    const reconnectReady = Promise.withResolvers<undefined>()
    let opens = 0
    mock.stream('$events', async (_args, stream) => {
      opens += 1
      if (opens === 2) await reconnectReady.promise
      stream.push({ type: 'ready', clientId: `history-peer-${String(opens)}`, host: { home: '/home/mock' } })
    })
    mock.stream(FOLLOW, ([request], stream) => { stream.push(followSnapshot(page(0, 1), followRequest(request))) })
    const client = await start()
    const { ctx, connection } = client
    await ctx.sessions.refresh()
    await emit(mock, 'api-session/history-owner', OWNER)
    const old = connection.generation.getSnapshot()?.id
    using first = ctx.sessions.retain(A, { source: 'gateway' })
    await first.ready
    first.binding.session.readingPosition?.('chat')?.write({ seq: 1 })
    first.release()
    connection.reconnect()
    await vi.waitFor(() => { expect(connection.generation.getSnapshot()).toBeUndefined() })
    using frozen = ctx.sessions.retain(A, { source: 'gateway' })
    const position = frozen.binding.session.readingPosition?.('chat')
    expect(position?.read()).toEqual({ seq: 1 })
    expect(frozen.binding.session.getSnapshot()).toMatchObject({ historyAvailability: 'cached', parkedHistoryOwner: OWNER.ownerEpoch })
    const rejectedGeneration = rejectionScope === 'known generation' ? old : undefined
    await ctx.parallel('connection/authentication-rejected', { generation: rejectedGeneration, status: 401 })
    expect(position?.read()).toBeUndefined()
    expect(frozen.binding.eventSource.getSnapshot().entries).toEqual([])
    expect(frozen.binding.session.getSnapshot()).not.toHaveProperty('parkedHistoryOwner')
    expect(frozen.binding.session.getSnapshot()).not.toHaveProperty('promptHistoryOwner')
    await vi.waitFor(() => { expect(ctx.sessions.list.getSnapshot().ids).toEqual([]) })
    frozen.release()
    reconnectReady.resolve(undefined)
    await vi.waitFor(() => {
      expect(connection.generation.getSnapshot()?.id).not.toBe(old)
      expect(connection.generation.getSnapshot()).toBeDefined()
    })
    await emit(mock, 'api-session/history-owner', OWNER)
    await ctx.sessions.refresh()
    using second = ctx.sessions.retain(A, { source: 'gateway' })
    expect(second.binding.session.readingPosition?.('chat')?.read()).toBeUndefined()
    expect(second.binding.session.getSnapshot().historyAvailability).toBe('unavailable')
    await second.ready
    second.binding.session.readingPosition?.('chat')?.write({ seq: 0 })
    second.release()
    await ctx.parallel('connection/authentication-rejected', { generation: rejectedGeneration, status: 403 })
    using latest = ctx.sessions.retain(A, { source: 'gateway' })
    expect(latest.binding.session.readingPosition?.('chat')?.read()).toEqual({ seq: 0 })
    expect(latest.binding.session.getSnapshot().historyAvailability).toBe('cached')
    await latest.ready
  })
}

it('does not publish a late page after relay generation replacement', async ({ mock, start }) => {
  catalog(mock, PARENT)
  mock.stream(FOLLOW, ([request], stream) => { stream.push(followSnapshot(page(2, 4), followRequest(request))) })
  const late = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
  mock.remote.session.page.mockReturnValueOnce(late.promise)
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  using ref = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await ref.ready
  const { session, eventSource } = ref.binding
  const position = session.readingPosition?.('chat')
  const epoch = session.getSnapshot().historyEpoch
  position?.write({ seq: 3 })
  const loading = session.loadOlder({ deferConsumption: true })
  await vi.waitFor(() => { expect(mock.log.requests(PAGE)).toHaveLength(1) })
  await emit(mock, 'api-session/history-route', { ...ROUTE, routeEpoch: 'paired-second' })
  await vi.waitFor(() => { expect(mock.log.requests(FOLLOW)).toHaveLength(2) })
  await mock.streams.drained(FOLLOW)
  late.resolve(ok({ ...page(0, 1), cursor: 4 }))
  await loading
  const replacementPosition = session.readingPosition?.('chat')
  expect(session.getSnapshot().historyEpoch).not.toBe(epoch)
  expect(replacementPosition?.read()).toBeUndefined()
  position?.write({ seq: 99 })
  expect(replacementPosition?.read()).toBeUndefined()
  expect(session.consumeOlder()).toBe(false)
  expect(eventSource.getSnapshot().entries.map(item => item.event.seq)).toEqual([2, 3, 4])
  mock.remote.session.page.mockResolvedValueOnce(ok({ ...page(0, 1), cursor: 4 }))
  await session.loadOlder()
  expect(eventSource.getSnapshot().entries.map(item => item.event.seq)).toEqual([0, 1, 2, 3, 4])
})


it('resets only the replaced relay projection sequence space when its new opening rewinds', async ({ mock, start }) => {
  catalog(mock, A, PARENT, CHILD)
  let opening = page(0, 4)
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    const title = opening.cursor === 4 ? 'previous pairing' : 'replacement pairing'
    stream.push(followSnapshot({ ...opening, projections: { asOfSeq: opening.cursor, values: { title } } }, request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  using remote = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await remote.ready
  const { session, eventSource } = remote.binding
  for (const sessionId of [A, PARENT, CHILD]) {
    mock.streams.push('session/control', { type: 'projection', sessionId, seq: 99, changes: [{ key: 'title', val: `cached-${sessionId}` }] })
  }
  await vi.waitFor(() => {
    expect(ctx.sessions.list.getSnapshot().projectionsBySession[CHILD]?.values.title).toBe(`cached-${CHILD}`)
  })
  const oldEpoch = session.getSnapshot().historyEpoch
  opening = page(0, 1)
  await emit(mock, 'api-session/history-route', { ...ROUTE, routeEpoch: 'pairing-replaced' })
  await vi.waitFor(() => {
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', historyAvailability: 'confirmed' })
    expect(session.getSnapshot().historyEpoch).not.toBe(oldEpoch)
    expect(eventSource.getSnapshot().entries).toHaveLength(2)
    expect(session.projections.faceOf('title').getSnapshot()).toBe('replacement pairing')
    expect(ctx.sessions.list.getSnapshot().projectionsBySession[CHILD]?.values.title).toBeUndefined()
    expect(ctx.sessions.list.getSnapshot().projectionsBySession[A]?.values.title).toBe(`cached-${A}`)
  })
})


it('stops active verified relay history on event loss and waits for a renewed route', async ({ mock, start }) => {
  catalog(mock, PARENT)
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    stream.push(followSnapshot(page(0, 1), request))
  })
  const client = await start()
  const { ctx, connection } = client
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  using ref = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await ref.ready
  const { session, eventSource } = ref.binding
  const generation = connection.generation.getSnapshot()?.id
  if (generation === undefined) throw new Error('expected a connected browser')
  await ctx.parallel('connection/history-authorization-ended', { generation })
  expect(eventSource.getSnapshot().entries).toEqual([])
  expect(session.getSnapshot()).toMatchObject({ openState: 'loading', historyAvailability: 'unavailable' })
  connection.reconnect()
  await mock.streams.opened('$events', 2)
  await vi.waitFor(() => { expect(connection.generation.getSnapshot()?.id).toBe(generation + 1) })
  await emit(mock, 'api-session/history-owner', OWNER)
  expect(requests).toHaveLength(1)
  await emit(mock, 'api-session/history-route', { ...ROUTE, routeEpoch: 'renewed-after-loss' })
  await vi.waitFor(() => {
    expect(requests.at(-1)).toMatchObject({ verifiedHistoryWindow: true, historyRouteEpoch: 'renewed-after-loss' })
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', historyAvailability: 'confirmed' })
  })
  expect(requests).toHaveLength(2)
})

it('keeps verified relay history on suspension and reopens it only on the new transport leg', async ({ mock, start }) => {
  catalog(mock, PARENT, A)
  const route = { ...ROUTE, continuityEpoch: 'trusted-pairing' }
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    const opening = page(2, 4)
    stream.push(followSnapshot({ ...opening, projections: { asOfSeq: 4, values: { title: 'relay title' } } }, request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', route)
  using ref = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await ref.ready
  const { session, eventSource } = ref.binding
  const original = eventSource.getSnapshot()
  const epoch = session.getSnapshot().historyEpoch
  const position = session.readingPosition?.('chat')
  position?.write({ seq: 4 })
  const problem = Object.assign(new RemoteError('gateway/internal', 'old route stopped', {}), { code: 'offline' })
  mock.streams.fail(FOLLOW, problem)
  await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('cached') })
  await emit(mock, 'api-session/history-route', { ...route, available: false, suspended: true })
  expect(eventSource.getSnapshot()).toBe(original)
  expect(session.getSnapshot().mutationAuthority).toBeUndefined()
  expect(session.getSnapshot().parkedHistoryOwner).toBeUndefined()
  expect(position?.read()).toEqual({ seq: 4 })
  await vi.waitFor(() => { expect(ctx.sessions.list.getSnapshot().byId[PARENT]?.title).toBe('relay title') })
  await session.loadOlder()
  expect(mock.remote.session.page).not.toHaveBeenCalled()
  expect(requests).toHaveLength(1)

  const next = { ...route, routeEpoch: 'new-transport' }
  await emit(mock, 'api-session/history-route', next)
  await vi.waitFor(() => { expect(session.getSnapshot()).toMatchObject({ historyEpoch: epoch, historyAvailability: 'confirmed' }) })
  expect(eventSource.getSnapshot()).toBe(original)
  expect(requests.at(-1)).toMatchObject({ historyRouteEpoch: next.routeEpoch, historyWindowStart: 2 })
  await emit(mock, 'api-session/history-route', { ...route, available: false })
  expect(eventSource.getSnapshot()).toBe(original)
  expect(position?.read()).toEqual({ seq: 4 })

  await emit(mock, 'api-session/history-route', { ...next, available: false, suspended: true })
  await emit(mock, 'api-session/history-unshared', { ...next, sessionId: PARENT })
  expect(eventSource.getSnapshot().entries).toEqual([])
  expect(position?.read()).toBeUndefined()
})

it('keeps the verified page through a server restart during the first resumed follow', async ({ mock, start }) => {
  catalog(mock, PARENT)
  const route = { ...ROUTE, continuityEpoch: 'stable-pairing' }
  const retry = { ...route, routeEpoch: 'restarting' }
  const resumed = { ...route, routeEpoch: 'resumed' }
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    if (request.historyRouteEpoch === retry.routeEpoch) {
      stream.fail(Object.assign(new RemoteError('gateway/internal', 'restarting', {}), { code: 'server-restart' }))
      return
    }
    stream.push(followSnapshot(page(2, request.historyRouteEpoch === resumed.routeEpoch ? 5 : 4), request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', route)
  using ref = ctx.sessions.retain(PARENT, { source: 'mainView' })
  await ref.ready
  const { session, eventSource } = ref.binding
  const original = eventSource.getSnapshot().entries
  const sizes: number[] = []
  const off = eventSource.subscribe(() => { sizes.push(eventSource.getSnapshot().entries.length) })
  try {
    await emit(mock, 'api-session/history-route', { ...route, available: false, suspended: true })
    await emit(mock, 'api-session/history-route', retry)
    await vi.waitFor(() => {
      expect(requests.at(-1)?.historyRouteEpoch).toBe(retry.routeEpoch)
      expect(session.getSnapshot()).toMatchObject({ historyAvailability: 'cached', historyOffline: true })
    })
    expect(eventSource.getSnapshot().entries).toEqual(original)
    await emit(mock, 'api-session/history-route', resumed)
    await emit(mock, 'api-session/history-route', { ...retry, available: false })
    await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('confirmed') })
    expect(requests.at(-1)).toMatchObject({ historyRouteEpoch: resumed.routeEpoch, historyWindowStart: 2 })
    expect(eventSource.getSnapshot().entries).toHaveLength(4)
    expect(sizes).not.toContain(0)
  } finally {
    off()
  }
  await emit(mock, 'api-session/history-route', { ...resumed, available: false })
  expect(eventSource.getSnapshot().entries).toEqual([])
})

it('exposes prompt authority only after a negotiated ordinary relay opening and pins each dispatch to the live leg', async ({ mock, start }) => {
  catalog(mock, PARENT)
  const owner = { ownerEpoch: 'relay-only-owner', supportsHistoryWindowStart: true }
  const route = { ...ROUTE, continuityEpoch: 'prompt-pairing', supportsExpectedPromptTurn: true }
  const next = { ...route, routeEpoch: 'replacement-transport' }
  const baseline = Promise.withResolvers<undefined>()
  mock.stream(FOLLOW, async ([value], stream) => {
    const request = followRequest(value)
    if (request.historyRouteEpoch === next.routeEpoch) await baseline.promise
    stream.push(followSnapshot(page(0, 1), request))
  })
  mock.remote.session.prompt.mockResolvedValue(ok({ accepted: true }))
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', owner)
  await emit(mock, 'api-session/history-route', route)
  using ref = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await ref.ready
  const { session } = ref.binding
  const identity = JSON.stringify([owner.ownerEpoch, route.serverId, route.continuityEpoch, PARENT])
  expect(session.getSnapshot()).toMatchObject({
    mutationAuthority: owner.ownerEpoch, promptRouteIdentity: identity, promptRouteEpoch: route.routeEpoch,
  })
  const content = [{ type: 'text' as const, text: 'queued' }]
  try {
    await emit(mock, 'api-session/history-route', { ...route, available: false, suspended: true })
    expect(session.getSnapshot()).toMatchObject({ parkedHistoryOwner: owner.ownerEpoch, promptRouteIdentity: identity })
    expect(session.getSnapshot().promptRouteEpoch).toBeUndefined()
    await expect(session.prompt(content, 'queue', undefined, undefined, undefined, route.routeEpoch))
      .resolves.toMatchObject({ ok: false, error: { code: 'prompt-route-mismatch' } })
    expect(mock.remote.session.prompt).not.toHaveBeenCalled()
    await emit(mock, 'api-session/history-route', next)
    expect(session.getSnapshot()).toMatchObject({
      promptRouteIdentity: identity, parkedHistoryOwner: owner.ownerEpoch, promptHistoryOwner: owner.ownerEpoch,
    })
    expect(session.getSnapshot().mutationAuthority).toBeUndefined()
  } finally {
    baseline.resolve(undefined)
  }
  await vi.waitFor(() => { expect(session.getSnapshot().promptRouteEpoch).toBe(next.routeEpoch) })
  await expect(session.prompt(content, 'queue', undefined, undefined, undefined, route.routeEpoch))
    .resolves.toMatchObject({ ok: false, error: { code: 'prompt-route-mismatch' } })
  await expect(session.prompt(content, 'queue', undefined, undefined, undefined, next.routeEpoch)).resolves.toMatchObject({ ok: true })
  expect(mock.remote.session.prompt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedRouteEpoch: next.routeEpoch }), undefined,
  )
  await emit(mock, 'api-session/history-route', { ...next, available: false })
  expect(session.getSnapshot().promptRouteIdentity).toBeUndefined()
  expect(session.getSnapshot().promptHistoryOwner).toBeUndefined()
})

it('allows advanced queue actions only on a live capable relay route with an Inbox revision', async ({ mock, start }) => {
  const inbox = { 'next-turn': [], 'next-step': [], queueActionsVersion: 2 as const, queueRevision: 3 }
  const route = { ...ROUTE, continuityEpoch: 'same-pairing', queueActionsVersion: 1 }
  const upgraded = { ...route, queueActionsVersion: 2 }
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: PARENT, updatedAt: 1, running: false, blank: false, agentAvailable: true,
    projections: { kind: 'sequenced', asOfSeq: 3, values: { inbox } },
  }] }))
  mock.stream(FOLLOW, ([value], stream) => {
    stream.push(followSnapshot({ ...page(0, 3), projections: { asOfSeq: 3, values: { inbox } } }, followRequest(value)))
  })
  mock.remote.session.updateQueueAdvanced.mockResolvedValue(ok({ accepted: true, queueRevision: 4 }))
  mock.remote.session.updateQueue.mockResolvedValue(ok({ accepted: true }))
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', route)
  using ref = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await ref.ready
  const { session } = ref.binding
  const itemId = brandString<MessageId>('item-id')
  const action = { kind: 'transferEdit' as const, transferId: '842e9a8a-5e47-4341-99d0-5730ad9734c9', expectedQueueRevision: 3 }
  expect(session.getSnapshot().queueActionsAvailable).toBeUndefined()
  await expect(session.updateQueue(itemId, action)).resolves.toMatchObject({ ok: false, error: { code: 'session/queue-unsupported' } })
  await expect(session.updateQueue(itemId, { kind: 'remove' })).resolves.toMatchObject({ ok: true })
  const requestId = 'check-queue-draft' as Parameters<typeof session.prompt>[3]
  const probe = () => session.prompt([], 'steer', undefined, requestId, undefined, undefined, 'check')
  await expect(probe()).resolves.toMatchObject({ ok: false, error: { code: 'session/queue-unsupported' } })
  expect(mock.remote.session.prompt).not.toHaveBeenCalled()

  await emit(mock, 'api-session/history-route', upgraded)
  await vi.waitFor(() => { expect(session.getSnapshot().queueActionsAvailable).toBe(true) })
  expect(session.getSnapshot().queueRouteIdentity).toBe(JSON.stringify([ROUTE.serverId, PARENT]))
  await expect(session.updateQueue(itemId, action)).resolves.toMatchObject({ ok: true, value: { queueRevision: 4 } })
  expect(mock.remote.session.updateQueueAdvanced).toHaveBeenCalledExactlyOnceWith({
    sessionId: PARENT, itemId, action, queueRouteEpoch: route.routeEpoch,
  })
  mock.remote.session.prompt.mockResolvedValue(ok({ accepted: true }))
  await expect(probe()).resolves.toMatchObject({ ok: true })
  expect(mock.remote.session.prompt).toHaveBeenCalledExactlyOnceWith({
    sessionId: PARENT, requestId, mode: 'queue', content: [{ type: 'text', text: '' }],
    queueEditDelivery: 'check', expectedRouteEpoch: route.routeEpoch,
  }, undefined)

  await emit(mock, 'api-session/history-route', { ...upgraded, available: false, suspended: true })
  expect(session.getSnapshot().queueActionsAvailable).toBeUndefined()
  await expect(session.updateQueue(itemId, action)).resolves.toMatchObject({ ok: false, error: { code: 'session/queue-unsupported' } })
  expect(mock.remote.session.updateQueueAdvanced).toHaveBeenCalledTimes(1)
})

it('restores cached relay history across a Web carrier change only for matching continuity', async ({ mock, start }) => {
  catalog(mock, PARENT)
  const route = { ...ROUTE, continuityEpoch: 'verified-pairing' }
  const ready = Promise.withResolvers<undefined>()
  let count = 0
  mock.stream('$events', async (_args, stream) => {
    if (++count === 2) await ready.promise
    stream.push({ type: 'ready', clientId: `relay-history-${String(count)}`, host: { home: '/home/mock' } })
  })
  const changed = Promise.withResolvers<undefined>()
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, async ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    if (request.historyRouteEpoch === 'replacement-pairing') await changed.promise
    stream.push(followSnapshot(page(2, 4), request))
  })
  const { ctx, connection } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', route)
  using ref = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await ref.ready
  const { session, eventSource } = ref.binding
  const feed = eventSource.getSnapshot()
  const reading = session.readingPosition?.('chat')
  reading?.write({ seq: 3 })
  try {
    connection.reconnect()
    await vi.waitFor(() => { expect(connection.generation.getSnapshot()).toBeUndefined() })
    expect(session.getSnapshot().historyAvailability).toBe('cached')
    expect(eventSource.getSnapshot()).toBe(feed)
    expect(reading?.read()).toEqual({ seq: 3 })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      ready.resolve(undefined)
      await vi.advanceTimersByTimeAsync(10)
      expect(connection.generation.getSnapshot()?.id).toBe(2)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(requests).toHaveLength(1)
      expect(session.getSnapshot().historyAvailability).toBe('cached')
      await emit(mock, 'api-session/history-owner', OWNER)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(session.getSnapshot().historyAvailability).toBe('cached')
      expect(eventSource.getSnapshot()).toBe(feed)
      await emit(mock, 'api-session/history-route', { ...route, routeEpoch: 'new-web-leg' })
    } finally {
      vi.useRealTimers()
    }
    await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('confirmed') })
    expect(eventSource.getSnapshot()).toBe(feed)
    expect(requests.at(-1)).toMatchObject({ historyRouteEpoch: 'new-web-leg', historyWindowStart: 2 })

    await emit(mock, 'api-session/history-route', { ...route, routeEpoch: 'replacement-pairing', continuityEpoch: 'replacement' })
    expect(eventSource.getSnapshot().entries).toEqual([])
    expect(reading?.read()).toBeUndefined()
    await vi.waitFor(() => { expect(requests.at(-1)?.historyRouteEpoch).toBe('replacement-pairing') })
    expect(requests.at(-1)?.historyWindowStart).toBeUndefined()
  } finally {
    ready.resolve(undefined)
    changed.resolve(undefined)
  }
  await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('confirmed') })
})

it('switches between cached and uncached relay sessions offline and resumes the selected history', async ({ mock, start }) => {
  const unseen = SessionId(`zr~${SERVER}~unseen`)
  catalog(mock, PARENT, unseen)
  const route = { ...ROUTE, continuityEpoch: 'stable-pairing' }
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    stream.push(followSnapshot(page(2, request.historyRouteEpoch === 'resumed' ? 5 : 4), request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', route)
  using first = ctx.sessions.retain(PARENT, { source: 'mainView' })
  await first.ready
  const previous = first.binding.eventSource.getSnapshot().entries
  expect(previous).toHaveLength(3)
  first.binding.session.readingPosition?.('chat')?.write({ seq: 3 })
  await emit(mock, 'api-session/history-route', { ...route, available: false, suspended: true })
  expect(ctx.sessions.binding(PARENT)).toBe(first.binding)
  first.release()
  using missing = ctx.sessions.retain(unseen, { source: 'mainView' })
  expect.soft(missing.binding.session.getSnapshot()).toMatchObject({ historyAvailability: 'unavailable', historyOffline: true })
  expect(missing.binding.eventSource.getSnapshot().entries).toEqual([])
  missing.release()
  using restored = ctx.sessions.retain(PARENT, { source: 'mainView' })
  const { session, eventSource } = restored.binding
  expect.soft(session.getSnapshot()).toMatchObject({ historyAvailability: 'cached', historyOffline: true })
  expect(eventSource.getSnapshot().entries).toEqual(previous)
  expect(session.readingPosition?.('chat')?.read()).toEqual({ seq: 3 })
  expect(requests).toHaveLength(1)
  await emit(mock, 'api-session/history-route', { ...route, routeEpoch: 'resumed' })
  await restored.ready
  expect(requests).toHaveLength(2)
  expect(requests.at(-1)).toMatchObject({ historyRouteEpoch: 'resumed', historyWindowStart: 2 })
  expect(session.getSnapshot().historyAvailability).toBe('confirmed')
  expect(session.getSnapshot()).not.toMatchObject({ historyOffline: true })
  expect(eventSource.getSnapshot().entries).toHaveLength(4)
  expect(eventSource.getSnapshot().entries.slice(0, 3)).toEqual(previous)
})

it('retains suspended relay history until an explicit terminal notice', async ({ mock, start }) => {
  catalog(mock, PARENT, A)
  const route = { ...ROUTE, continuityEpoch: 'current-pairing' }
  mock.stream(FOLLOW, ([value], stream) => {
    const opening = page(0, 1)
    stream.push(followSnapshot({ ...opening, projections: { asOfSeq: 1, values: { title: 'private title' } } }, followRequest(value)))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', route)
  using ref = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await ref.ready
  const { session, eventSource } = ref.binding
  const position = session.readingPosition?.('chat')
  position?.write({ seq: 0 })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await emit(mock, 'api-session/history-route', { ...route, available: false, suspended: true })
    expect(session.getSnapshot().historyAvailability).toBe('cached')
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000)
    expect(session.getSnapshot().historyAvailability).toBe('cached')
    expect(position?.read()).toEqual({ seq: 0 })
    await emit(mock, 'api-session/history-route', { ...route, available: false })

    expect(session.getSnapshot().historyAvailability).toBe('unavailable')
    expect(eventSource.getSnapshot().entries).toEqual([])
    expect(position?.read()).toBeUndefined()
    expect(ctx.sessions.list.getSnapshot().byId[PARENT]).toBeUndefined()
    expect(ctx.sessions.list.getSnapshot().byId[A]).toBeDefined()
  } finally {
    vi.useRealTimers()
  }
})
it('uses ordinary follow after an authenticated reconnect gives no verified route', async ({ mock, start }) => {
  catalog(mock, PARENT)
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    requests.push(request)
    stream.push(followSnapshot(page(0, 1), request))
  })
  const client = await start()
  const { ctx, connection } = client
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  using ref = ctx.sessions.retain(PARENT, { source: 'gateway' })
  await ref.ready
  const { session, eventSource } = ref.binding
  const generation = connection.generation.getSnapshot()?.id
  if (generation === undefined) throw new Error('expected a connected browser')
  await ctx.parallel('connection/history-authorization-ended', { generation })
  expect(eventSource.getSnapshot().entries).toEqual([])
  expect(session.getSnapshot()).toMatchObject({ openState: 'loading', historyAvailability: 'unavailable' })
  connection.reconnect()
  await mock.streams.opened('$events', 2)
  await vi.waitFor(() => { expect(connection.generation.getSnapshot()?.id).toBe(generation + 1) })
  await emit(mock, 'api-session/history-owner', OWNER)
  expect(requests).toHaveLength(1)
  await vi.waitFor(() => {
    expect(requests).toHaveLength(2)
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', historyAvailability: 'confirmed' })
  }, { timeout: 2_000 })
  expect(requests.at(-1)?.verifiedHistoryWindow).toBeUndefined()
  expect(requests.at(-1)?.historyWindowStart).toBeUndefined()
})


it('suspends confirmation for ordinary follow during a carrier retry', async ({ mock, start }) => {
  catalog(mock, A)
  const next = Promise.withResolvers<undefined>()
  let follows = 0
  mock.stream(FOLLOW, async ([value], stream) => {
    if (++follows > 1) await next.promise
    const request = followRequest(value)
    expect(request.verifiedHistoryWindow).toBeUndefined()
    stream.push(followSnapshot(page(2, 4), request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  using ref = ctx.sessions.retain(A, { source: 'gateway' })
  await ref.ready
  const { session, eventSource } = ref.binding
  const previous = eventSource.getSnapshot()
  expect(session.getSnapshot()).toMatchObject({ openState: 'open', historyAvailability: 'confirmed' })
  mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('ordinary follow lost its carrier'))
  try {
    await mock.streams.opened(FOLLOW, 2)
    await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('cached') })
    expect(eventSource.getSnapshot()).toBe(previous)
    await session.loadOlder()
    expect(mock.remote.session.page).not.toHaveBeenCalled()
  } finally {
    next.resolve(undefined)
  }
  await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('confirmed') })
})

it('discards a deferred older page as soon as Assistant requests a fresh opening', async ({ mock, start }) => {
  catalog(mock, A)
  const opening = Promise.withResolvers<undefined>()
  let follows = 0
  mock.stream(FOLLOW, async ([value], stream) => {
    follows += 1
    if (follows === 2) await opening.promise
    stream.push(followSnapshot(page(2, 4), followRequest(value)))
  })
  mock.remote.session.page.mockResolvedValue(ok({ ...page(0, 1), cursor: 4 }))
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  using ref = ctx.sessions.retain(A, { source: 'gateway' })
  await ref.ready
  const { session, eventSource } = ref.binding
  await session.loadOlder({ deferConsumption: true })
  expect(session.getSnapshot().historyLoadStatus).toBe('pendingConsumption')

  try {
    mock.streams.push(FOLLOW, { type: 'assistant-stream', frame: {
      type: 'start', attemptId: 'attempt-one', revision: 1, startedAfterSeq: 4, turn: 1, step: 1,
    } })
    mock.streams.push(FOLLOW, { type: 'assistant-stream', frame: {
      type: 'start', attemptId: 'attempt-two', revision: 2, startedAfterSeq: 4, turn: 1, step: 1,
    } })
    await vi.waitFor(() => { expect(follows).toBe(2) })
    expect(session.getSnapshot()).toMatchObject({ historyAvailability: 'cached', historyLoadStatus: 'idle' })
    expect(session.consumeOlder()).toBe(false)
    expect(eventSource.getSnapshot().entries.map(item => item.event.seq)).toEqual([2, 3, 4])
  } finally {
    opening.resolve(undefined)
  }
  await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('confirmed') })
  await session.loadOlder()
  expect(eventSource.getSnapshot().entries.map(item => item.event.seq)).toEqual([0, 1, 2, 3, 4])
})


it('resets the Child projection and opening when its full parent address changes', async ({ mock, start }) => {
  const replacementParent = SessionId(`zr~${SERVER}~session-replacement-parent`)
  const address = { childSessionId: CHILD, parentSessionId: PARENT, mode: 'unknown' as const }
  catalog(mock, PARENT, CHILD, replacementParent)
  mock.stream(FOLLOW, ([value], stream) => {
    const request = followRequest(value)
    const firstAddress = request.address.kind === 'subagent' && request.address.parentSessionId === PARENT
    const opening = firstAddress ? page(0, 4) : page(0, 1)
    const title = firstAddress ? 'old parent' : 'new parent'
    stream.push(followSnapshot({ ...opening, projections: { asOfSeq: opening.cursor, values: { title } } }, request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', ROUTE)
  using first = ctx.sessions.retain(address, { source: 'gateway' })
  await first.ready
  first.binding.session.readingPosition?.('chat')?.write({ seq: 4 })
  mock.streams.push('session/control', { type: 'projection', sessionId: CHILD, seq: 99, changes: [{ key: 'title', val: 'old parent watermark' }] })
  await vi.waitFor(() => {
    expect(first.binding.session.projections.faceOf('title').getSnapshot()).toBe('old parent watermark')
  })
  first.release()
  using next = ctx.sessions.retain({ ...address, parentSessionId: replacementParent }, { source: 'gateway' })
  expect(next.binding.eventSource.getSnapshot().entries).toEqual([])
  await next.ready
  await vi.waitFor(() => { expect(next.binding.session.projections.faceOf('title').getSnapshot()).toBe('new parent') })
  expect(next.binding.session.readingPosition?.('chat')?.read()).toBeUndefined()
  expect(next.binding.eventSource.getSnapshot().entries).toHaveLength(2)
})
