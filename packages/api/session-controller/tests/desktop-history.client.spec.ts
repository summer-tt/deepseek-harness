/** Desktop cache checkout through the normal Session reference and verified follow. */
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { TestClient } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/test-client.ts'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { afterEach, expect, vi } from 'vitest'
import type {
  DesktopHistoryCommands, DesktopHistoryNotice, DesktopHistoryScope, DesktopHistoryWindow,
} from '../src/desktop-history-cache.ts'
import type { SessionAddress, SessionFollowRequest, SessionHistoryRoute, SessionPageRequest } from '../src/types.ts'
import { paginate, pageRecords } from '../src/history.ts'
import type { Session } from '../src/client/sessions/session.ts'
import { DesktopHistoryPool } from '../../../../apps/desktop/src/history-cache.ts'
import { entries, ev, historyValue } from './event-script.client.ts'
import { assertExactHistory } from './exact-history.client.ts'
import { FOLLOW, followSnapshot } from './remote/session.client.ts'

const it = createClientTest({ roster: webApp.closure(['@deepseek-ai/dsh-api-session-controller']) })
const ID = SessionId('desktop-session')
const OWNER = { ownerEpoch: 'desktop-owner', supportsHistoryWindowStart: true }
const opening = historyValue([ev.turnStart(SessionSeq(0), 1), ev.turnEnd(SessionSeq(1), 1)], false)
const requests: SessionFollowRequest[] = []

afterEach(() => { vi.unstubAllGlobals(); requests.length = 0 })

function cache() {
  let seed: DesktopHistoryWindow | undefined
  let nextTicket = 0
  let listener: ((notice: DesktopHistoryNotice) => void) | undefined
  const request = vi.fn((command: keyof DesktopHistoryCommands, ...args: unknown[]): unknown => {
    if (command === 'owner') return true
    if (command === 'open') return { ticket: ++nextTicket, ...(seed === undefined ? {} : { window: structuredClone(seed) }) }
    if (command === 'release') {
      const value = args[1] as DesktopHistoryWindow | undefined
      if (value !== undefined) seed = structuredClone(value)
    }
    if (command === 'usage') return { revision: nextTicket, budgetBytes: 1_048_576, sessionBudgetBytes: 1_048_576, usedBytes: 0, entries: [] }
    return undefined
  })
  vi.stubGlobal('dshDesktop', { protocolVersion: 1, historyCache: {
    request: async (command: keyof DesktopHistoryCommands, ...args: unknown[]) => request(command, ...args),
    subscribe(callback: (notice: DesktopHistoryNotice) => void) { listener = callback; return () => { listener = undefined } },
  } })
  return { request, seed: () => seed, notify: (notice: DesktopHistoryNotice) => { listener?.(notice) } }
}

async function authorize(mock: RemoteMock): Promise<void> {
  mock.streams.push('$events', { type: 'emit', event: 'api-session/history-owner', args: [OWNER] })
  await mock.streams.drained('$events')
}

it('keeps a warm seed unconfirmed until the new follow and restores its own reading position', async ({ mock, start }) => {
  const pool = cache()
  const continuation = Promise.withResolvers<undefined>()
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, async ([value], stream) => {
    const request = value as SessionFollowRequest
    requests.push(request)
    if (requests.length > 1) await continuation.promise
    stream.push(followSnapshot(opening, request))
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  expect(ctx.sessionHistoryCache.scope).toBe('desktop-app')
  using first = ctx.sessions.retain(ID, { source: 'gateway' })
  await first.ready
  first.binding.session.readingPosition?.('chat')?.write({ seq: 1 })
  first.release()
  await vi.waitFor(() => { expect(pool.seed()?.entries).toHaveLength(2) })
  using second = ctx.sessions.retain(ID, { source: 'gateway' })
  try {
    await vi.waitFor(() => { expect(second.binding.session.getSnapshot().historyAvailability).toBe('cached') })
    expect(second.binding.session.readingPosition?.('chat')?.read()).toEqual({ seq: 1 })
    await second.binding.session.loadOlder()
    expect(mock.remote.session.page).not.toHaveBeenCalled()
    expect(requests[1]).toMatchObject({ verifiedHistoryWindow: true, historyWindowStart: 0 })
    continuation.resolve(undefined)
    await second.ready
    expect(second.binding.session.getSnapshot().historyAvailability).toBe('confirmed')
    pool.notify({ type: 'revoked', sessionId: ID })
    expect(second.binding.session.getSnapshot().historyAvailability).toBe('unavailable')
    expect(second.binding.eventSource.getSnapshot().entries).toEqual([])
    expect(second.binding.session.readingPosition?.('chat')?.read()).toBeUndefined()
  } finally { continuation.resolve(undefined) }
})

async function relayDesktop(mock: RemoteMock, start: () => Promise<TestClient>, opening: 'warm' | 'cold' | 'unversioned' = 'warm') {
  const desktop = cache()
  const id = SessionId('zr~1234abcd~remote-session')
  const route = { serverId: '1234abcd', routeEpoch: 'verified', available: true, cacheEpoch: 'paired', cacheRevision: 1,
    historyPageVersion: 4 } as const
  mock.remote.session.list.mockResolvedValue(ok({ items: [
    { sessionId: id, agentAvailable: true, blank: false, running: false, updatedAt: 1 },
  ] }))
  const version = 'host-before-rewind'
  const state = { version: opening === 'unversioned' ? undefined : version, delayed: false }
  const cachedOpening = { startSeq: 400, endSeq: 401, historyVersion: version,
    entries: pageRecords([ev.turnStart(SessionSeq(400), 1)]) }
  mock.stream(FOLLOW, ([value], stream) => {
    const follow = value as SessionFollowRequest
    requests.push(follow)
    const frame = followSnapshot(historyValue([ev.turnStart(SessionSeq(400), 1)], true), follow)
    stream.push(follow.desktopHistoryOpening === undefined ? { ...frame, historyVersion: state.version } : {
      ...frame, records: [], desktopHistoryOpening: follow.desktopHistoryOpening, historyVersion: version,
    })
  })
  const answer = { startSeq: 254, endSeq: 258, historyVersion: version,
    entries: pageRecords([254, 255, 256, 257].map(seq => ev.turnStart(SessionSeq(seq), 1))) }
  const late = Promise.withResolvers<typeof answer>()
  const request = desktop.request.getMockImplementation()!
  desktop.request.mockImplementation((command, ...args) => {
    if (command === 'open') return { ...request(command, ...args) as object, paged: true }
    if (command === 'candidate') return opening === 'warm' ? cachedOpening : undefined
    if (command === 'verify') return true
    if (command !== 'relaySeek') return request(command, ...args)
    const range = args[1] as { startSeq: number; endSeq: number }
    if (range.startSeq === 0) {
      if (range.endSeq > 32) return undefined
      return { ...range, historyVersion: version, entries: pageRecords([
        ev.turnStart(SessionSeq(0), 1), ev.user(SessionSeq(1), 'first turn'), ev.turnEnd(SessionSeq(2), 1),
        ...Array.from({ length: 29 }, (_, index) => ev.turnStart(SessionSeq(3 + index), index + 2)),
      ]) }
    }
    if (range.endSeq === 400) return { ...range, historyVersion: answer.historyVersion,
      entries: pageRecords(Array.from({ length: 144 }, (_, index) => ev.turnStart(SessionSeq(256 + index), 1))) }
    return state.delayed ? late.promise : answer
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  mock.streams.push('$events', { type: 'emit', event: 'api-session/history-route', args: [route] })
  await mock.streams.drained('$events')
  return { state, desktop, id, route, version, late, answer, ctx, retained: ctx.sessions.retain(id, { source: 'gateway' }) }
}

it('keeps consumed relay pages across a same-version reconnect and remembers the displayed head without a warm seed', async ({ mock, start }) => {
  const { retained, id, ctx } = await relayDesktop(mock, start, 'cold')
  using ref = retained
  await ref.ready
  const { session, eventSource } = ref.binding
  await session.loadOlder()
  const displayed = eventSource.getSnapshot().entries
  expect(displayed[0]?.event.seq).toBe(256)
  mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('reconnect with a narrower opening'))
  await mock.streams.opened(FOLLOW, 2)
  await mock.streams.drained(FOLLOW)
  expect(eventSource.getSnapshot().entries).toHaveLength(145)
  expect(eventSource.getSnapshot().entries[0]).toBe(displayed[0])
  ref.release()
  using next = ctx.sessions.retain(id, { source: 'gateway' })
  await next.ready
  expect(requests.at(-1)?.historyWindowStart).toBe(256)
  expect(mock.remote.session.page).not.toHaveBeenCalled()
})

it('reads a Desktop-only relay preview while offline without following and clears it on revocation', async ({ mock, start }) => {
  const desktop = cache()
  const id = SessionId('zr~1234abcd~desktop-only')
  const scope = { serverId: '1234abcd', cacheEpoch: 'paired', cacheRevision: 1 }
  const route = { ...scope, routeEpoch: 'verified', available: true, continuityEpoch: 'same-owner', historyPageVersion: 4 }
  const header = { ...followSnapshot(opening, { address: { kind: 'session', sessionId: id } }).header, id }
  const base = desktop.request.getMockImplementation()!
  const client = {}
  const pool = new DesktopHistoryPool(() => {})
  pool.reset(OWNER.ownerEpoch)
  let accepted = false
  let previewTicket: number | undefined
  desktop.request.mockImplementation((command, ...args) => {
    if (command === 'owner') {
      accepted = pool.authorize(client, String(args[0]))
      return accepted
    }
    if (command === 'route') {
      pool.route(client, args[0] as SessionHistoryRoute)
      return undefined
    }
    if (command === 'release') {
      pool.release(client, Number(args[0]), undefined, false)
      return undefined
    }
    if (command === 'open') {
      const checkout = pool.open(client, args[0] as SessionAddress, args[1] as DesktopHistoryScope | undefined)
      if (!checkout?.paged) return undefined
      previewTicket = checkout.ticket
      return { ...checkout, preview: true }
    }
    if (command === 'preview' && previewTicket !== undefined && args[0] === previewTicket) {
      return { header, historyVersion: 'saved', entries: opening.records, hasMore: false }
    }
    return base(command, ...args)
  })
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: id, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, ([value]) => { requests.push(value as SessionFollowRequest) })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  expect(accepted).toBe(true)
  for (const current of [route, { ...route, available: false, suspended: true }]) {
    mock.streams.push('$events', { type: 'emit', event: 'api-session/history-route', args: [current] })
    await mock.streams.drained('$events')
  }
  using ref = ctx.sessions.retain(id, { source: 'mainView' })
  const { session, eventSource } = ref.binding
  await vi.waitFor(() => { expect(desktop.request).toHaveBeenCalledWith('preview', expect.any(Number)) })
  await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('cached') })
  expect(eventSource.getSnapshot().entries).toHaveLength(2)
  expect(requests).toHaveLength(0)
  desktop.notify({ type: 'revoked', sessionId: id, scope })
  expect(session.getSnapshot().historyAvailability).toBe('unavailable')
  expect(eventSource.getSnapshot().entries).toEqual([])
})

for (const relay of [false, true]) {
  it(`seeks a ${relay ? 'Zen' : 'local'} Desktop preview through its Main ticket before follow replies`, async ({ mock, start }) => {
    const desktop = cache()
    const id = relay ? SessionId('zr~1234abcd~remote-session') : ID
    const scope = { serverId: '1234abcd', cacheEpoch: 'paired', cacheRevision: 1 }
    const historyVersion = 'preview-version'
    const tail = historyValue([ev.turnStart(SessionSeq(400), 11)], true)
    const address = { kind: 'session', sessionId: id } as const
    const header = { ...followSnapshot(tail, { address }).header, id }
    const preview = Promise.withResolvers<undefined>()
    const follow = Promise.withResolvers<undefined>()
    const late = Promise.withResolvers<undefined>()
    const ticket = 31
    const read = relay ? 'relaySeek' : 'seek'
    const base = desktop.request.getMockImplementation()!
    const answer = (startSeq: number) => ({
      header, historyVersion, startSeq, endSeq: startSeq + 4,
      entries: pageRecords([ev.turnStart(SessionSeq(startSeq), 2), ev.user(SessionSeq(startSeq + 1), 'earlier question'),
        ev.assistant(SessionSeq(startSeq + 2), 2, 'earlier answer'), ev.turnEnd(SessionSeq(startSeq + 3), 2)]),
    })
    desktop.request.mockImplementation((command, ...args) => {
      if (command === 'open') return { ticket, paged: true, preview: true }
      if (command === 'preview' && args[0] === ticket) {
        return preview.promise.then(() => ({ header, historyVersion, entries: tail.records, hasMore: true }))
      }
      if (command === read && args[0] === ticket) {
        const { startSeq } = args[1] as { startSeq: number }
        return startSeq === 80 ? late.promise.then(() => answer(startSeq)) : answer(startSeq)
      }
      return base(command, ...args)
    })
    mock.remote.session.list.mockResolvedValue(ok({ items: [{
      sessionId: id, agentAvailable: true, blank: false, running: false, updatedAt: 1,
    }] }))
    mock.stream(FOLLOW, async ([value], stream) => {
      await follow.promise
      stream.push({ ...followSnapshot(tail, value as SessionFollowRequest), header, historyVersion })
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await authorize(mock)
    if (relay) {
      mock.streams.push('$events', { type: 'emit', event: 'api-session/history-route', args: [{
        ...scope, routeEpoch: 'verified', available: true, historyPageVersion: 4,
      }] })
      await mock.streams.drained('$events')
    }
    using ref = ctx.sessions.retain(id, { source: 'gateway' })
    const { session, eventSource } = ref.binding
    try {
      assertExactHistory(session)
      await vi.waitFor(() => { expect(desktop.request).toHaveBeenCalledWith('preview', ticket) })
      expect(await session.seekHistory(40, 44)).toBeUndefined()
      expect(desktop.request.mock.calls.some(([cmd]) => cmd === read)).toBe(false)
      preview.resolve(undefined)
      await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('cached') })
      const result = await session.seekHistory(40, 44)
      expect(result?.entries.map(entry => entry.event.seq)).toEqual([40, 41, 42, 43])
      expect(result && session.holdsSeekAuthority(result.authority)).toBe(true)
      expect(desktop.request).toHaveBeenCalledWith(read, ticket, {
        startSeq: 40, endSeq: 44, ...(relay ? { throughSeq: 400 } : { historyVersion }),
      })
      expect(eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([400])
      expect(mock.remote.session.page).not.toHaveBeenCalled()
      const pending = session.seekHistory(80, 84)
      await vi.waitFor(() => { expect(desktop.request).toHaveBeenCalledWith(read, ticket, expect.objectContaining({ startSeq: 80 })) })
      desktop.notify({ type: 'revoked', sessionId: id, ...(relay ? { scope } : {}) })
      late.resolve(undefined)
      expect(await pending).toBeUndefined()
      expect(result && session.holdsSeekAuthority(result.authority)).toBe(false)
      expect(await session.seekHistory(40, 44)).toBeUndefined()
    } finally {
      preview.resolve(undefined)
      follow.resolve(undefined)
      late.resolve(undefined)
    }
  })
}

it('seeks remote anchors through Main and rejects a late result after rewind', async ({ mock, start }) => {
  const { state, desktop, id, route, version, late, answer, retained } = await relayDesktop(mock, start)
  using ref = retained
  await ref.ready
  const { session } = ref.binding
  assertExactHistory(session)
  expect(ref.binding.eventSource.getSnapshot().entries.map(({ event }) => event.seq)).toEqual([400])
  expect(desktop.request).toHaveBeenCalledWith('verify', expect.any(Number), { startSeq: 400, endSeq: 401, historyVersion: version })
  expect(desktop.request.mock.calls.some(([command]) => command === 'relayWarm')).toBe(false)
  const window = await session.seekHistory(254, 258)
  expect(window?.entries.map(({ event }) => event.seq)).toEqual([254, 255, 256, 257])
  expect(window && session.holdsSeekAuthority(window.authority)).toBe(true)
  expect(desktop.request).toHaveBeenCalledWith('relaySeek', expect.any(Number), { startSeq: 254, endSeq: 258, throughSeq: 400 })
  await session.loadOlder()
  expect(desktop.request).toHaveBeenCalledWith('relaySeek', expect.any(Number), { startSeq: 256, endSeq: 400, throughSeq: 400 })
  expect(ref.binding.eventSource.getSnapshot().entries.map(({ event }) => event.seq)).toEqual(
    Array.from({ length: 145 }, (_, index) => 256 + index),
  )
  const deep = await session.seekHistory(0, 256)
  expect(deep?.entries).toHaveLength(32)
  expect(deep && session.holdsSeekAuthority(deep.authority)).toBe(true)
  expect(desktop.request).toHaveBeenCalledWith('relaySeek', expect.any(Number), { startSeq: 0, endSeq: 32, throughSeq: 400 })
  expect(mock.remote.session.page).not.toHaveBeenCalled()
  state.delayed = true
  const pending = session.seekHistory(254, 258)
  mock.streams.push('$events', { type: 'emit', event: 'api-session/history-rewound', args: [{
    serverId: route.serverId, routeEpoch: route.routeEpoch, sessionId: id,
  }] })
  await mock.streams.drained('$events')
  late.resolve(answer)
  await expect(pending).resolves.toBeUndefined()
  expect(window && session.holdsSeekAuthority(window.authority)).toBe(false)
})

for (const kind of ['seek', 'page'] as const) {
  it(`rejects a different first relay ${kind} version after a confirmed opening`, async ({ mock, start }) => {
    const { desktop, answer, retained } = await relayDesktop(mock, start, kind === 'seek' ? 'warm' : 'cold')
    using ref = retained
    await ref.ready
    const { session } = ref.binding
    assertExactHistory(session)
    expect(desktop.request.mock.calls.some(([cmd]) => cmd === 'verify')).toBe(kind === 'seek')
    answer.historyVersion = 'different'
    if (kind === 'seek') expect(await session.seekHistory(254, 258)).toBeUndefined()
    else await session.loadOlder()
    await mock.streams.opened(FOLLOW, 2)
    await mock.streams.drained(FOLLOW)
    expect(mock.log.requests(FOLLOW)).toHaveLength(2)
    expect(session.getSnapshot().historyAvailability).toBe('confirmed')
    expect(ref.binding.eventSource.getSnapshot().entries.map(({ event }) => event.seq)).toEqual([400])
  })
}

it('retires old relay reads on a new opening without rejecting appends or unversioned Hosts', async ({ mock, start }) => {
  const { state, answer, late, retained } = await relayDesktop(mock, start, 'unversioned')
  using ref = retained
  await ref.ready
  const { session } = ref.binding
  assertExactHistory(session)
  const first = await session.seekHistory(254, 258)
  expect(first && session.holdsSeekAuthority(first.authority)).toBe(true)
  state.delayed = true
  const pending = session.seekHistory(254, 258)
  state.version = 'new-generation'
  mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('new relay generation'))
  await vi.waitFor(() => { expect(mock.log.requests(FOLLOW)).toHaveLength(2) })
  await mock.streams.drained(FOLLOW)
  expect(first && session.holdsSeekAuthority(first.authority)).toBe(false)
  late.resolve(answer)
  expect(await pending).toBeUndefined()
  state.delayed = false
  answer.historyVersion = state.version
  const current = await session.seekHistory(254, 258)
  expect(current && session.holdsSeekAuthority(current.authority)).toBe(true)
  for (const row of entries([ev.user(SessionSeq(401), 'append')])) mock.streams.push(FOLLOW, row)
  await mock.streams.drained(FOLLOW)
  expect(ref.binding.eventSource.getSnapshot().entries.at(-1)?.event.seq).toBe(401)
  expect(current && session.holdsSeekAuthority(current.authority)).toBe(true)
  expect(mock.log.requests(FOLLOW)).toHaveLength(2)
})

it('releases an unconfirmed binding without sending an inactive history window', async ({ mock, start }) => {
  const pool = cache()
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.stream(FOLLOW, () => {})
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using reference = ctx.sessions.retain(ID, { source: 'gateway' })
  await vi.waitFor(() => { expect(pool.request).toHaveBeenCalledWith('open', { kind: 'session', sessionId: ID }, undefined) })
  reference.release()
  await vi.waitFor(() => { expect(pool.request).toHaveBeenCalledWith('release', 1, undefined, false) })
  expect(pool.seed()).toBeUndefined()
})

for (const { cause, beforeBaseline } of [
  { cause: 'authentication rejection', beforeBaseline: false },
  { cause: 'account sign-out on the same Host', beforeBaseline: false },
  { cause: 'authentication rejection', beforeBaseline: true },
  { cause: 'account sign-out on the same Host', beforeBaseline: true },
]) {
  it(`reopens after ${cause} ${beforeBaseline ? 'before' : 'after'} the first baseline`, async ({ mock, start }) => {
    const healthy = {}
    const rejected = {}
    let receive: ((notice: DesktopHistoryNotice) => void) | undefined
    const pool = new DesktopHistoryPool((notice) => { queueMicrotask(() => { receive?.(notice) }) })
    pool.reset(OWNER.ownerEpoch)
    expect(pool.authorize(rejected, OWNER.ownerEpoch)).toBe(true)
    vi.stubGlobal('dshDesktop', { protocolVersion: 1, historyCache: {
      async request(command: keyof DesktopHistoryCommands, ...args: unknown[]) {
        if (command === 'owner') return pool.authorize(healthy, String(args[0]))
        if (command === 'open') return structuredClone(pool.open(healthy, args[0] as SessionAddress, args[1] as DesktopHistoryScope | undefined))
        if (command === 'release') {
          pool.release(healthy, Number(args[0]), args[1] as DesktopHistoryWindow | undefined, args[2] === true)
        }
        if (command === 'usage') return pool.usage(healthy)
        return undefined
      },
      subscribe(callback: (notice: DesktopHistoryNotice) => void) {
        receive = callback
        return () => { receive = undefined }
      },
    } })
    mock.remote.session.list.mockResolvedValue(ok({ items: [{
      sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
    }] }))
    const lateBaseline = Promise.withResolvers<undefined>()
    let finishesLate: Promise<void> | undefined
    mock.stream(FOLLOW, ([value], stream) => {
      const request = value as SessionFollowRequest
      requests.push(request)
      const next = requests.length === 1 ? opening
        : historyValue([ev.turnStart(SessionSeq(0), 1), ev.user(SessionSeq(1), 'after reconnect'), ev.turnEnd(SessionSeq(2), 1)], false)
      if (beforeBaseline && requests.length === 1) {
        finishesLate = lateBaseline.promise.then(() => { stream.push(followSnapshot(next, request)) })
        return finishesLate
      }
      stream.push(followSnapshot(next, request))
      return undefined
    })
    const { ctx } = await start()
    await ctx.sessions.refresh()
    await authorize(mock)
    using reference = ctx.sessions.retain(ID, { source: 'gateway' })
    if (beforeBaseline) await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    else await reference.ready
    const { session, eventSource } = reference.binding
    expect(session.getSnapshot().historyAvailability).toBe(beforeBaseline ? 'unavailable' : 'confirmed')
    if (cause === 'authentication rejection') pool.withdraw(rejected)
    else pool.reset(OWNER.ownerEpoch)
    await mock.streams.opened('$events', 2)
    expect(session.getSnapshot().historyAvailability).toBe('unavailable')
    expect(eventSource.getSnapshot().entries).toEqual([])
    await authorize(mock)
    await vi.waitFor(() => {
      expect(session.getSnapshot().historyAvailability).toBe('confirmed')
      expect(eventSource.getSnapshot().entries).toHaveLength(3)
    })
    lateBaseline.resolve(undefined)
    await finishesLate
    expect(eventSource.getSnapshot().entries).toHaveLength(3)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ verifiedHistoryWindow: true })
    expect(requests[1]?.historyWindowStart).toBeUndefined()
    reference.release()
    await vi.waitFor(() => { expect(pool.usage(healthy).entries).toHaveLength(1) })
  })
}

/** Forty three-record Turns give several older pages at the Client's own page profile. */
function olderScript(turns: number): SessionEvent[] {
  const events: SessionEvent[] = []
  let seq = 0
  for (let turn = 1; turn <= turns; turn += 1) {
    events.push(ev.turnStart(SessionSeq(seq++), turn))
    for (let step = 0; step < 3; step += 1) {
      events.push(ev.user(SessionSeq(seq++), `u${String(turn)}-${String(step)}`))
      events.push(ev.assistant(SessionSeq(seq++), turn, `a${String(turn)}-${String(step)}`, step))
    }
    events.push(ev.turnEnd(SessionSeq(seq++), turn))
  }
  return events
}

/**
 * Serve the real Main-process pool through the product preload bridge and count what crosses
 * the private Host channel: canonical range reads, plus Host `session/page` calls by the caller.
 */
function pooledDesktop(events: readonly SessionEvent[]) {
  const reads: { readonly startSeq: number; readonly endSeq: number }[] = []
  const clients = new Map<string, object>()
  const notices = new Map<string, (notice: DesktopHistoryNotice) => void>()
  const pool = new DesktopHistoryPool((notice) => {
    for (const receive of notices.values()) queueMicrotask(() => { receive(notice) })
  })
  pool.reset(OWNER.ownerEpoch)
  pool.setHistoryVersionReader(async (id, range) => {
    expect(id).toBe(ID)
    const cursor = events.at(-1)?.seq ?? -1
    if (range === undefined) return { version: 'v1', cursor }
    reads.push(range)
    return { version: 'v1', cursor, window: {
      header: followSnapshot(opening, { address: { kind: 'session', sessionId: ID } }).header,
      entries: pageRecords(events).slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
    } }
  })
  const bridge = (name: 'first' | 'second') => {
    const client = {}
    clients.set(name, client)
    expect(pool.authorize(client, OWNER.ownerEpoch)).toBe(true)
    return {
      request: async (command: keyof DesktopHistoryCommands, ...args: unknown[]): Promise<unknown> => {
        if (command === 'open') return pool.open(client, args[0] as SessionAddress, args[1] as DesktopHistoryScope | undefined)
        if (command === 'retain') {
          await pool.retain(client, Number(args[0]), args[1] as never)
          return undefined
        }
        if (command === 'page') return pool.page(client, Number(args[0]), args[1] as never)
        if (command === 'seek') return pool.seek(client, Number(args[0]), args[1] as never)
        if (command === 'release') {
          pool.release(client, Number(args[0]), args[1] as DesktopHistoryWindow | undefined, args[2] === true)
          return undefined
        }
        if (command === 'usage') return pool.usage(client)
        if (command === 'owner') return true
        return undefined
      },
      subscribe(callback: (notice: DesktopHistoryNotice) => void) {
        notices.set(name, callback)
        return () => { notices.delete(name) }
      },
    }
  }
  const windows = { first: bridge('first'), second: bridge('second') }
  const selected = { current: windows.first }
  const served = { corrupt: false }
  vi.stubGlobal('dshDesktop', { protocolVersion: 1, historyCache: {
    request: async (command: keyof DesktopHistoryCommands, ...args: unknown[]) => {
      const value = await selected.current.request(command, ...args)
      if (command !== 'page' || !served.corrupt || value === undefined) return value
      // A cache page whose offsets no longer cover the declared range must be a miss, never rows.
      const page = value as DesktopHistoryWindow
      const [head, ...rest] = page.entries
      if (head === undefined) return page
      return { ...page, entries: [{ ...head, event: { ...head.event, seq: head.event.seq + 1000 } }, ...rest] }
    },
    subscribe: (callback: (notice: DesktopHistoryNotice) => void) => selected.current.subscribe(callback),
  } })
  return {
    pool, reads, served,
    deliver: (notice: DesktopHistoryNotice): void => { notices.get('first')?.(notice) },
    use: (name: 'first' | 'second'): void => { selected.current = windows[name] },
  }
}

/**
 * Script the Host side of one Desktop Session: a bounded tail opening and message-aligned
 * `session/page` answers produced by the real Host paginator.
 */
function hostSession(
  mock: RemoteMock,
  events: readonly SessionEvent[],
  onFollow?: (stream: { push(frame: unknown): void }) => void,
) {
  const counter = { pages: 0, expandOpening: true }
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: ID, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }] }))
  mock.remote.session.page.mockImplementation(async (request: SessionPageRequest) => {
    counter.pages += 1
    const cursor = events.at(-1)?.seq ?? -1
    const page = paginate(events,
      request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq),
      request.maxMessages ?? 200, SessionSeq(request.throughSeq ?? cursor), request.turnWindow)
    return ok({ cursor: (request.throughSeq ?? cursor) as never, records: pageRecords(page.events),
      hasMore: page.hasMore, historyVersion: 'v1' })
  })
  mock.stream(FOLLOW, ([value], stream) => {
    const request = value as SessionFollowRequest
    requests.push(request)
    const start = counter.expandOpening && request.historyWindowStart !== undefined
      ? request.historyWindowStart : Math.max(0, events.length - 16)
    stream.push({ ...followSnapshot({ cursor: events.length - 1,
      records: pageRecords(events).slice(start), hasMore: start > 0 } as never, request), historyVersion: 'v1' })
    // Hands the still-open live follow to the case, which is how appended rows reach the
    // product after the opening has been accepted.
    onFollow?.(stream)
  })
  return counter
}

/**
 * Open one window, pull one older page, and report its rows against what the action cost:
 * Host `session/page` calls and private canonical range reads.
 */
function pullOlderPage(
  ctx: TestClient['ctx'],
  desktop: ReturnType<typeof pooledDesktop>,
  host: { pages: number },
  name: 'first' | 'second',
) {
  return async () => {
    desktop.use(name)
    desktop.reads.length = 0
    const pagesBefore = host.pages
    using reference = ctx.sessions.retain(ID, { source: 'gateway' })
    await reference.ready
    const before = reference.binding.eventSource.getSnapshot().entries.map(({ event }) => event.seq)
    await reference.binding.session.loadOlder()
    await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().historyLoadStatus).toBe('idle') })
    await vi.waitFor(() => { expect(reference.binding.eventSource.getSnapshot().entries.length).toBeGreaterThan(before.length) })
    const rows = reference.binding.eventSource.getSnapshot().entries.map(({ event }) => event.seq)
    // The compared payload is the complete canonical wire entry: same offsets are not the same page.
    const entries = structuredClone(reference.binding.eventSource.getSnapshot().entries)
    const result = { rows, entries, hostPages: host.pages - pagesBefore, canonicalReads: structuredClone(desktop.reads) }
    reference.release()
    await new Promise(resolve => setTimeout(resolve, 50))
    return result
  }
}

it('requests the displayed head when the same local Desktop window reopens at the tail', async ({ mock, start }) => {
  const events = olderScript(40)
  pooledDesktop(events)
  const host = hostSession(mock, events)
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using first = ctx.sessions.retain(ID, { source: 'gateway' })
  await first.ready
  expect(requests[0]?.historyWindowStart).toBeUndefined()
  await first.binding.session.loadOlder()
  const displayed = first.binding.eventSource.getSnapshot().entries
  expect(displayed.length).toBeGreaterThan(16)
  first.release()
  using next = ctx.sessions.retain(ID, { source: 'gateway' })
  await next.ready
  expect(requests[1]?.historyWindowStart).toBe(displayed[0]!.event.seq)
  expect(next.binding.eventSource.getSnapshot().entries).toEqual(displayed)
  expect(host.pages).toBe(1)
})

it('shares a confirmed older page between Main clients when the Host declines to expand the opening', async ({ mock, start }) => {
  const events = olderScript(40)
  const desktop = pooledDesktop(events)
  const host = hostSession(mock, events)
  host.expandOpening = false
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  const olderPage = (name: 'first' | 'second') => pullOlderPage(ctx, desktop, host, name)

  const cold = await olderPage('first')()
  expect(cold.hostPages).toBe(1)
  expect(cold.canonicalReads.length).toBeGreaterThan(0)

  const warm = await olderPage('second')()
  expect(warm.hostPages).toBe(0)
  expect(warm.canonicalReads).toEqual([])
  expect(warm.rows).toEqual(cold.rows)
  expect(warm.entries).toEqual(cold.entries)

  const replay = await olderPage('first')()
  expect(replay.hostPages).toBe(0)
  expect(replay.canonicalReads).toEqual([])
  expect(replay.rows).toEqual(cold.rows)
  expect(replay.entries).toEqual(cold.entries)
}, 30_000)

it('falls back to the Host when a cached page no longer covers the requested range', async ({ mock, start }) => {
  const events = olderScript(40)
  const desktop = pooledDesktop(events)
  const host = hostSession(mock, events)
  host.expandOpening = false
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  const olderPage = (name: 'first' | 'second') => pullOlderPage(ctx, desktop, host, name)

  // A retained page that no longer covers the declared range must be a miss, not visible rows.
  const cold = await olderPage('first')()
  expect(cold.hostPages).toBe(1)
  desktop.served.corrupt = true
  const corrupt = await olderPage('second')()
  expect(corrupt.hostPages).toBe(1)
  expect(corrupt.rows).toEqual(cold.rows)
  expect(corrupt.entries).toEqual(cold.entries)
  desktop.served.corrupt = false
  const repaired = await olderPage('second')()
  expect(repaired.hostPages).toBe(0)
  expect(repaired.rows).toEqual(cold.rows)
  expect(repaired.entries).toEqual(cold.entries)
}, 30_000)

it('clears the renderer history when Main invalidates the pooled version', async ({ mock, start }) => {
  const events = olderScript(20)
  const desktop = pooledDesktop(events)
  hostSession(mock, events)
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using retained = ctx.sessions.retain(ID, { source: 'gateway' })
  await retained.ready
  const session = retained.binding.session
  assertExactHistory(session)
  const latest = events.at(-1)!.seq
  const window = await session.seekHistory(latest - 1, latest + 1)
  expect(window).toBeDefined()
  const { authority } = window!
  expect(session.holdsSeekAuthority({ ...authority, address: { kind: 'session', sessionId: ID } })).toBe(true)
  expect(session.holdsSeekAuthority({ ...authority, address: { kind: 'session', sessionId: SessionId('other-route') } })).toBe(false)
  expect(session.holdsSeekAuthority({ ...authority, binding: { ...authority.binding } })).toBe(false)
  expect(session.holdsSeekAuthority({ ...authority, historyVersion: 'stale' })).toBe(false)
  const before = session.getSnapshot().historyEpoch!

  const cleared = Promise.withResolvers<number | undefined>()
  const unsubscribe = session.subscribe(() => {
    const snapshot = session.getSnapshot()
    if (snapshot.historyAvailability === 'unavailable') cleared.resolve(snapshot.historyEpoch)
  })
  try {
    desktop.pool.invalidateHistoryVersion(ID)
    await expect(cleared.promise).resolves.toBe(before + 1)
    expect(session.holdsSeekAuthority(window!.authority)).toBe(false)
    await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('confirmed') })
  } finally { unsubscribe() }
}, 30_000)

it('coalesces openings until the bounded renderer removal wait finishes', async ({ mock, start }) => {
  const events = olderScript(20)
  pooledDesktop(events)
  hostSession(mock, events)
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using retained = ctx.sessions.retain(ID, { source: 'gateway' })
  await retained.ready
  const session = retained.binding.session as Session
  const done = Promise.withResolvers<undefined>()
  const follows = requests.length

  const clearedEpoch = session.invalidateDesktopHistoryVersion(false, done.promise)
  const pending = session.open()
  expect(session.open()).toBe(pending)
  expect(clearedEpoch).toBe(session.getSnapshot().historyEpoch)
  expect(session.getSnapshot().historyAvailability).toBe('unavailable')
  await Promise.resolve()
  expect(requests).toHaveLength(follows)

  done.resolve(undefined)
  await pending
  expect(requests).toHaveLength(follows + 1)
  expect(session.getSnapshot().historyAvailability).toBe('confirmed')

  const superseded = Promise.withResolvers<undefined>()
  session.invalidateDesktopHistoryVersion(false, superseded.promise)
  const oldOpening = session.open()
  await session.resync()
  expect(requests).toHaveLength(follows + 2)
  superseded.resolve(undefined)
  await oldOpening
  expect(requests).toHaveLength(follows + 2)
  expect(session.getSnapshot().historyAvailability).toBe('confirmed')

  const unavailable = Promise.withResolvers<undefined>()
  session.invalidateDesktopHistoryVersion(false, unavailable.promise)
  const recovering = session.open()
  unavailable.reject(new Error('renderer disconnected'))
  await recovering
  expect(requests).toHaveLength(follows + 3)
  expect(session.getSnapshot().historyAvailability).toBe('confirmed')

  const missing = Promise.withResolvers<undefined>()
  session.invalidateDesktopHistoryVersion(false, missing.promise)
  await session.open()
  expect(requests).toHaveLength(follows + 4)
  expect(session.getSnapshot().historyAvailability).toBe('confirmed')
}, 30_000)

it('routes the preload retirement to the current binding observer and acknowledges it once', async ({ mock, start }) => {
  const events = olderScript(20)
  const desktop = pooledDesktop(events)
  hostSession(mock, events)
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using retained = ctx.sessions.retain(ID, { source: 'gateway' })
  await retained.ready
  const session = retained.binding.session as Session
  const replaced = vi.fn()
  const removeOld = session.observeDesktopHistoryRetirement(replaced)
  const acknowledged = vi.fn()
  let confirm: (() => void) | undefined
  const removeCurrent = session.observeDesktopHistoryRetirement((revision, apply, acknowledge) => {
    expect(revision).toBe(42)
    const epoch = apply()
    expect(epoch).toBe(session.getSnapshot().historyEpoch)
    expect(apply()).toBe(epoch)
    confirm = acknowledge
  })
  removeOld()
  const follows = requests.length
  const notice = { type: 'retire-document', sessionId: ID, revision: 42, acknowledge: acknowledged } as const
  desktop.deliver({ ...notice, scope: { serverId: '12345678', cacheEpoch: 'stale', cacheRevision: 1 } })
  expect(confirm).toBeUndefined()
  expect(session.getSnapshot().historyAvailability).toBe('confirmed')
  session.releaseDesktopHistory(false)
  desktop.deliver(notice)
  const reopening = session.open()
  expect(replaced).not.toHaveBeenCalled()
  expect(requests).toHaveLength(follows)
  expect(confirm).toBeDefined()
  confirm?.()
  confirm?.()
  await reopening
  expect(acknowledged).toHaveBeenCalledOnce()
  expect(requests).toHaveLength(follows + 1)

  removeCurrent()
  desktop.deliver({ ...notice, revision: 43 })
  await session.open()
  expect(acknowledged).toHaveBeenCalledOnce()
  expect(requests).toHaveLength(follows + 2)
}, 30_000)

it('clamps a near-tail exact window to the attested cut', async ({ mock, start }) => {
  // 300 turns put the tail far past a 256-record lookahead, so a fixed cap would overshoot.
  const events = olderScript(20)
  const desktop = pooledDesktop(events)
  hostSession(mock, events)
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using retained = ctx.sessions.retain(ID, { source: 'gateway' })
  await retained.ready
  const session = retained.binding.session
  assertExactHistory(session)
  expect(session.getSnapshot().historyAvailability).toBe('confirmed')
  const cut = (events.at(-1)?.seq ?? -1) + 1
  // An anchor near the tail: the fixed lookahead would run past the attested cut.
  const anchor = cut - 20
  desktop.reads.length = 0
  const window = await session.seekHistory(anchor, anchor + 256)
  // The request is answered, and every offset in it is inside what the Session attested.
  expect(window).toBeDefined()
  expect(window!.endSeq).toBe(cut)
  expect(window!.entries.every(entry => entry.event.seq < cut)).toBe(true)
  expect(desktop.reads).toEqual([{ startSeq: anchor, endSeq: cut }])
  // Past the cut there is nothing to attest, so the request is refused before any read.
  desktop.reads.length = 0
  expect(await session.seekHistory(cut, cut + 8)).toBeUndefined()
  expect(desktop.reads).toEqual([])
}, 30_000)

it('keeps the accepted cut when the live follow appends past it', async ({ mock, start }) => {
  const events = olderScript(20)
  const desktop = pooledDesktop(events)
  const appended = [
    ev.user(SessionSeq(events.length), 'appended-1'),
    ev.assistant(SessionSeq(events.length + 1), 21, 'appended-2'),
  ]
  const live: { push(frame: unknown): void }[] = []
  hostSession(mock, events, (stream) => { live.push(stream) })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await authorize(mock)
  using retained = ctx.sessions.retain(ID, { source: 'gateway' })
  await retained.ready
  const session = retained.binding.session
  assertExactHistory(session)
  expect(session.getSnapshot().historyAvailability).toBe('confirmed')
  const accepted = (events.at(-1)?.seq ?? -1) + 1
  // The live follow is still open, so these rows arrive after the opening was accepted.
  for (const record of entries(appended)) live.at(-1)?.push(record)
  // The appended rows are observed past the cut the opening attested.
  await vi.waitFor(() => {
    const tail = retained.binding.eventSource.getSnapshot().entries.at(-1)?.event.seq ?? -1
    expect(tail).toBeGreaterThanOrEqual(appended.at(-1)?.seq ?? 0)
  })
  desktop.reads.length = 0
  // A near-tail anchor plus the caller's lookahead must be answered against the cut the Host
  // accepted for this version, not against the rows that arrived afterwards.
  const anchor = accepted - 6
  const window = await session.seekHistory(anchor, anchor + 256)
  expect(window).toBeDefined()
  expect(window!.endSeq).toBe(accepted)
  expect(desktop.reads).toEqual([{ startSeq: anchor, endSeq: accepted }])
}, 30_000)
