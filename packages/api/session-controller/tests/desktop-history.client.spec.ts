/** Desktop cache checkout through the normal Session reference and verified follow. */
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { afterEach, expect, vi } from 'vitest'
import type {
  DesktopHistoryCommands, DesktopHistoryNotice, DesktopHistoryScope, DesktopHistoryWindow,
} from '../src/desktop-history-cache.ts'
import type { SessionAddress, SessionFollowRequest } from '../src/types.ts'
import { DesktopHistoryPool } from '../../../../apps/desktop/src/history-cache.ts'
import { ev, historyValue } from './event-script.client.ts'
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
