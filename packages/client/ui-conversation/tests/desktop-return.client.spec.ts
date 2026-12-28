// @vitest-environment jsdom
/** Same-window returns use the real Session Controller, Conversation assembly and Chat view. */
import { createClientTest, TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { DesktopHistoryAllocation, DesktopHistoryNotice } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionDraftRequest, SessionDraftValue, SessionFollowRequest } from '@deepseek-ai/dsh-api-session-controller/types'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { afterEach, expect, vi } from 'vitest'
import { ev, historyValue } from '../../../api/session-controller/tests/event-script.client.ts'
import { FOLLOW, followSnapshot } from '../../../api/session-controller/tests/remote/session.client.ts'

const plan = { roster: webApp.closure(['@deepseek-ai/dsh-client-ui-chat']) }
const it = createClientTest(plan)
const REMOTE = SessionId('zr~abcd1234~first')
const LOCAL = SessionId('local')
const B = SessionId('second')
const C = SessionId('third')
const scope = { serverId: 'abcd1234', cacheEpoch: 'shared', cacheRevision: 1 }
const route = { ...scope, available: true, routeEpoch: 'route', continuityEpoch: 'continuous', historyPageVersion: 4 }
const main = { source: 'mainView', facets: { conversation: true } } as const
const owner = { ownerEpoch: 'owner', supportsHistoryWindowStart: true }

afterEach(() => { vi.unstubAllGlobals() })

async function emit(mock: RemoteMock, event: string, payload: unknown): Promise<void> {
  mock.streams.push('$events', { type: 'emit', event, args: [payload] })
  await mock.streams.drained('$events')
}

function transcript(count: number, bytes: number) {
  return historyValue(Array.from({ length: count }, (_, index) => [
    ev.turnStart(SessionSeq(index * 3), index + 1),
    ev.user(SessionSeq(index * 3 + 1), `prompt ${String(index)} ${'x'.repeat(bytes)}`),
    ev.turnEnd(SessionSeq(index * 3 + 2), index + 1),
  ]).flat(), false)
}

async function setup(mock: RemoteMock, start: () => Promise<TestClient>, options: {
  id?: SessionId
  mode?: 'web' | 'legacy' | 'unversioned'
  data?: ReturnType<typeof transcript>
  report?: (allocation: DesktopHistoryAllocation | undefined) => boolean | Promise<boolean>
} = {}) {
  const id = options.id ?? REMOTE
  const data = options.data ?? transcript(2, 12)
  const paged = options.mode !== 'legacy'
  const listeners = new Set<(message: DesktopHistoryNotice) => void>()
  const barrier = Promise.withResolvers<undefined>()
  let block = false
  let ticket = 0
  const reports = vi.fn((...args: [DesktopHistoryAllocation | undefined]) => options.report?.(...args) ?? true)
  const request = async (command: string, ...args: unknown[]) => {
    if (command === 'renderer') return reports(...args as [DesktopHistoryAllocation | undefined])
    if (command === 'owner') return true
    if (command === 'usage') return { revision: ticket, budgetBytes: 200 * 1024 * 1024, sessionBudgetBytes: 20 * 1024 * 1024, usedBytes: 0, entries: [] }
    if (command === 'open') {
      if (block) await barrier.promise
      return { ticket: ++ticket, ...(paged ? { paged: true } : {}) }
    }
    return undefined
  }
  if (options.mode !== 'web') vi.stubGlobal('dshDesktop', { protocolVersion: 1, historyCache: {
    request,
    subscribe(cb: (notice: DesktopHistoryNotice) => void) { listeners.add(cb); return () => { listeners.delete(cb) } },
  } })
  const items = [id, B, C].map(sessionId => ({
    sessionId, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  }))
  mock.unary('session/list', ok({ items }))
  mock.unary('session/localList', ok({ items: items.filter(row => row.sessionId !== REMOTE) }))
  const draft = ({ sessionId }: SessionDraftRequest): SessionDraftValue => ({
    sessionId, generation: `draft-${sessionId}`, version: 0, updatedAt: 0, document: '', summary: '', attachmentCount: 0, viewers: 1,
  })
  mock.unary('session/readDraft', (request: SessionDraftRequest) => ok(draft(request)))
  mock.stream('session/followDraft', ([request], stream) => { stream.push(draft(request as SessionDraftRequest)) })
  const requests: SessionFollowRequest[] = []
  mock.stream(FOLLOW, async ([value], stream) => {
    const req = value as SessionFollowRequest
    requests.push(req)
    if (block) await barrier.promise
    const isFirst = req.address.kind === 'session' && req.address.sessionId === id
    const frame = followSnapshot(structuredClone(isFirst ? data : transcript(1, 5)), req)
    const historyVersion = isFirst ? 'first-v1' : 'other-v1'
    stream.push(paged && options.mode !== 'unversioned' ? { ...frame, historyVersion } : frame)
  })
  const mount = async (client: TestClient) => {
    const { ctx } = client
    await ctx.sessions.refresh()
    const ui = ctx.uiConversation
    await emit(mock, 'api-session/history-owner', owner)
    await emit(mock, 'api-session/history-route', paged ? route : { ...scope, available: true, routeEpoch: 'legacy' })
    return { ctx, ui }
  }
  const { ctx, ui } = await mount(await start())
  const chat = (ref: SessionReference) => {
    const conversation = ui.binding(ref.binding)
    conversation.activate('chat')
    const value = conversation.target('chat').getSnapshot()
    return value?.order.map(key => value.nodes.get(key)).filter(node => node?.kind === 'user') ?? []
  }
  return {
    ctx, chat, requests, mount, reports,
    pause() { block = true },
    resume() { block = false; barrier.resolve(undefined) },
    notify(notice: DesktopHistoryNotice) { for (const listener of listeners) listener(notice) },
  }
}

for (const id of [REMOTE, LOCAL]) {
  it(`restores the assembled Desktop main view for ${id} before Main and follow answer`, async ({ mock, start }) => {
    const data = transcript(180, 3_200)
    const f = await setup(mock, start, { id, data })
    const { sessions } = f.ctx
    using first = sessions.retain(id, main)
    await first.ready
    expect(f.requests[0]).toMatchObject(id === REMOTE ? { historyRouteEpoch: 'route', remoteHistoryPageVersion: 4 }
      : { localHistoryVersion: true })
    const before = f.chat(first)
    expect(before).toHaveLength(180)
    expect(before.at(-1)?.kind).toBe('user')
    using second = sessions.retain(B, main)
    first.release()
    await second.ready
    expect(sessions.retainInfo(id).getSnapshot().retainedBy.mainView).toBeUndefined()
    f.pause()
    using back = sessions.retain(id, main)
    second.release()
    try {
      const { eventSource, session } = back.binding
      expect(eventSource.getSnapshot().entries.length).toBe(540)
      expect(session.getSnapshot().historyAvailability).not.toBe('unavailable')
      const after = f.chat(back)
      expect(after.length).toBe(before.length)
      expect(after[0]).toBe(before[0])
      expect(after.at(-1)).toBe(before.at(-1))
    } finally { f.resume(); await back.ready }
    expect(f.chat(back)).toHaveLength(180)
  })
}

for (const type of ['version-invalidated', 'retire-document'] as const) {
  it(`withdraws the restored Chat on ${type} while a Desktop reopen is pending`, async ({ mock, start }) => {
    const f = await setup(mock, start)
    const { sessions } = f.ctx
    using first = sessions.retain(REMOTE, main)
    await first.ready
    expect(f.chat(first)).toHaveLength(2)
    using second = sessions.retain(B, main)
    first.release()
    await second.ready
    f.pause()
    using back = sessions.retain(REMOTE, main)
    second.release()
    try {
      expect(f.chat(back).length).toBe(2)
      const acknowledge = vi.fn()
      f.notify(type === 'retire-document' ? { type, scope, sessionId: REMOTE, revision: 1, acknowledge }
        : { type, scope, sessionId: REMOTE })
      expect(back.binding.eventSource.getSnapshot().entries.length).toBe(0)
      expect(f.chat(back).length).toBe(0)
    } finally { f.resume(); await back.ready }
  })
}

for (const reason of ['rewind', 'owner', 'replacement', 'unshare', 'suspended', 'revoked', 'version-invalidated', 'removed'] as const) {
  it(`discards an inactive Desktop view after ${reason}`, async ({ mock, start }) => {
    const f = await setup(mock, start)
    const { sessions } = f.ctx
    using first = sessions.retain(REMOTE, main)
    await first.ready
    expect(f.chat(first)).toHaveLength(2)
    using second = sessions.retain(B, main)
    first.release()
    await second.ready
    const notice = { ...route, sessionId: REMOTE }
    switch (reason) {
      case 'rewind': await emit(mock, 'api-session/history-rewound', notice); break
      case 'unshare':
        await emit(mock, 'api-session/history-unshared', notice)
        // An old list may still contain the withdrawn ID. Only a fresh route can admit it again.
        await sessions.refresh()
        expect(() => sessions.retain(REMOTE, main)).toThrow(`sessions.retain: unknown session ${REMOTE}`)
        await emit(mock, 'api-session/history-route', { ...route, available: false })
        await emit(mock, 'api-session/history-route', {
          ...route, routeEpoch: 'reshared', continuityEpoch: 'reshared', cacheEpoch: 'reshared', cacheRevision: 2,
        })
        break
      case 'removed': await emit(mock, 'api-session/removed', REMOTE); break
      case 'owner':
        await emit(mock, 'api-session/history-owner', { ...owner, ownerEpoch: 'replacement' })
        await emit(mock, 'api-session/history-route', route)
        break
      case 'replacement': await emit(mock, 'api-session/history-route', {
        ...route, cacheRevision: 2, cacheEpoch: 'next', routeEpoch: 'replacement', continuityEpoch: 'next',
      }); break
      case 'suspended': await emit(mock, 'api-session/history-route', { ...route, available: false, suspended: true }); break
      case 'revoked': case 'version-invalidated': f.notify({ type: reason, sessionId: REMOTE, scope }); break
    }
    if (reason === 'unshare' || reason === 'removed' || reason === 'owner') await sessions.refresh()
    f.pause()
    using back = sessions.retain(REMOTE, main)
    second.release()
    try {
      expect(back.binding.eventSource.getSnapshot().entries.length).toBe(0)
      expect(f.chat(back).length).toBe(0)
    } finally {
      f.resume()
      if (reason === 'suspended') await emit(mock, 'api-session/history-route', { ...route, routeEpoch: 'restored' })
      await back.ready
    }
    if (reason === 'unshare') {
      expect(f.requests.at(-1)?.historyRouteEpoch).toBe('reshared')
      expect(f.chat(back)).toHaveLength(2)
    }
  })
}

for (const budget of ['session', 'total'] as const) {
  it(`applies a smaller ${budget} budget to the inactive Desktop view, retaining only a complete tail`, async ({ mock, start }) => {
    const f = await setup(mock, start, { data: transcript(4, 175_000) })
    const { sessions, sessionHistoryCache } = f.ctx
    using first = sessions.retain(REMOTE, main)
    await first.ready
    expect(f.chat(first).length).toBe(4)
    using second = sessions.retain(B, main)
    first.release()
    await second.ready
    sessionHistoryCache.setBudget({ historyCacheSessionMiB: budget === 'session' ? 1 : 20, historyCachePageMiB: budget === 'total' ? 1 : 8 }, 7)
    f.pause()
    using back = sessions.retain(REMOTE, main)
    second.release()
    try {
      const events = back.binding.eventSource.getSnapshot()
      expect(events.entries.length).toBeGreaterThan(0)
      expect(events.entries.length).toBeLessThan(12)
      expect(events.entries[0]?.event.type).toBe('turn/start')
      expect(events.entries.at(-1)?.event.seq).toBe(11)
      expect(events.hasMore).toBe(true)
      expect(f.chat(back).length).toBe(events.entries.length / 3)
    } finally { f.resume(); await back.ready }
  })
}

it('does not publish a Desktop seed when its newest individual record exceeds the budget', async ({ mock, start }) => {
  const data = historyValue([ev.turnStart(SessionSeq(0), 1), ev.user(SessionSeq(1), 'x'.repeat(600_000))], false)
  const f = await setup(mock, start, { data })
  const { sessions, sessionHistoryCache } = f.ctx
  sessionHistoryCache.setBudget({ historyCacheSessionMiB: 1, historyCachePageMiB: 1 }, 8)
  using first = sessions.retain(REMOTE, main)
  await first.ready
  expect(f.chat(first).length).toBe(1)
  using second = sessions.retain(B, main)
  first.release()
  await second.ready
  using back = sessions.retain(REMOTE, main)
  expect(back.binding.eventSource.getSnapshot().entries.length).toBe(0)
  await back.ready
})

for (const mode of ['legacy', 'unversioned', 'gateway', 'older'] as const) {
  it(`keeps ${mode} history out of the most recent Desktop main view`, async ({ mock, start }) => {
    const f = await setup(mock, start, mode === 'legacy' || mode === 'unversioned' ? { mode } : {})
    const { sessions } = f.ctx
    using first = sessions.retain(REMOTE, mode === 'gateway' ? { source: 'gateway', facets: { conversation: true } } : main)
    await first.ready
    expect(f.chat(first)).toHaveLength(2)
    using second = sessions.retain(B, main)
    first.release()
    await second.ready
    if (mode === 'older') {
      using third = sessions.retain(C, main)
      second.release()
      await third.ready
    }
    f.pause()
    using back = sessions.retain(REMOTE, main)
    try {
      expect(back.binding.eventSource.getSnapshot().entries.length).toBe(0)
      expect(f.chat(back).length).toBe(0)
    } finally { f.resume(); await back.ready }
  })
}

it('keeps the existing Web cache and its unconfirmed state until follow returns', async ({ mock, start }) => {
  const f = await setup(mock, start, { mode: 'web' })
  const { sessions } = f.ctx
  using first = sessions.retain(REMOTE, main)
  await first.ready
  const before = f.chat(first)
  using second = sessions.retain(B, main)
  first.release()
  await second.ready
  f.pause()
  using back = sessions.retain(REMOTE, main)
  try {
    expect(back.binding.session.getSnapshot().historyAvailability).toBe('cached')
    expect(f.chat(back).length).toBe(2)
    expect(f.chat(back)[0]).not.toBe(before[0])
  } finally { f.resume(); await back.ready }
})

it('isolates Desktop views between two clients sharing the same owner and remote route', async ({ mock, start }) => {
  const f = await setup(mock, start)
  const peer = await TestClient.start(plan, mock)
  try {
    const other = await f.mount(peer)
    using first = f.ctx.sessions.retain(REMOTE, main)
    await first.ready
    const previous = f.chat(first)
    using second = f.ctx.sessions.retain(B, main)
    first.release()
    await second.ready
    f.pause()
    using foreign = other.ctx.sessions.retain(REMOTE, main)
    using back = f.ctx.sessions.retain(REMOTE, main)
    try {
      expect(foreign.binding.eventSource.getSnapshot().entries.length).toBe(0)
      expect(f.chat(back)[0]).toBe(previous[0])
    } finally {
      f.resume()
      await Promise.all([back.ready, foreign.ready])
    }
  } finally {
    f.resume()
    await peer.dispose()
  }
})

const remoteReport = { address: { kind: 'session', sessionId: REMOTE }, scope }

it('restores Chat without waiting for a pending Renderer allocation report', async ({ mock, start }) => {
  const pending = Promise.withResolvers<boolean>()
  const f = await setup(mock, start, { report: value => value === undefined || pending.promise })
  const { sessions } = f.ctx
  using first = sessions.retain(REMOTE, main)
  await first.ready
  const rows = f.chat(first)
  using second = sessions.retain(B, main)
  first.release()
  try {
    await second.ready
    expect(f.reports).toHaveBeenCalledWith(expect.objectContaining(remoteReport))
    expect(f.reports.mock.calls.at(-1)?.[0]?.estimatedBytes).toBeGreaterThan(0)
    f.pause()
    using back = sessions.retain(REMOTE, main)
    try {
      expect(f.chat(back)[0]).toBe(rows[0])
      expect(back.binding.eventSource.getSnapshot().entries).toHaveLength(6)
    } finally { f.resume(); await back.ready }
  } finally { pending.resolve(true) }
})

for (const result of ['false', 'rejected'] as const) {
  it(`clears the corresponding cached Chat when a Renderer allocation report is ${result}`, async ({ mock, start }) => {
    const f = await setup(mock, start, { report: (value) => {
      if (!value) return true
      return result === 'false' ? false : Promise.reject(new Error('Main refused renderer retention'))
    } })
    const { sessions } = f.ctx
    using first = sessions.retain(REMOTE, main)
    await first.ready
    expect(f.chat(first)).toHaveLength(2)
    using second = sessions.retain(B, main)
    first.release()
    await second.ready
    await (await start()).flush()
    expect(f.reports).toHaveBeenCalledWith(expect.objectContaining(remoteReport))
    f.pause()
    using back = sessions.retain(REMOTE, main)
    try {
      expect(back.binding.eventSource.getSnapshot().entries).toHaveLength(0)
      expect(f.chat(back)).toHaveLength(0)
    } finally { f.resume(); await back.ready }
  })
}

it('withdraws the Renderer allocation report on revocation and ignores the late approval', async ({ mock, start }) => {
  const pending = Promise.withResolvers<boolean>()
  const f = await setup(mock, start, { report: value => value === undefined || pending.promise })
  const { sessions } = f.ctx
  using first = sessions.retain(REMOTE, main)
  await first.ready
  expect(f.chat(first)).toHaveLength(2)
  using second = sessions.retain(B, main)
  first.release()
  try {
    await second.ready
    expect(f.reports).toHaveBeenCalledWith(expect.objectContaining(remoteReport))
    f.reports.mockClear()
    f.notify({ type: 'revoked', scope, sessionId: REMOTE })
  } finally { pending.resolve(true) }
  await (await start()).flush()
  expect(f.reports).toHaveBeenLastCalledWith(undefined)
  f.pause()
  using back = sessions.retain(REMOTE, main)
  try {
    expect(f.chat(back)).toHaveLength(0)
  } finally { f.resume(); await back.ready }
})

it('keeps a later Chat after a stale Renderer allocation report is refused', async ({ mock, start }) => {
  const pending = Promise.withResolvers<boolean>()
  const f = await setup(mock, start, { report: value => value?.scope === undefined || pending.promise })
  const { sessions } = f.ctx
  using first = sessions.retain(REMOTE, main)
  await first.ready
  expect(f.chat(first)).toHaveLength(2)
  using second = sessions.retain(B, main)
  first.release()
  await second.ready
  const rows = f.chat(second)
  expect(rows).toHaveLength(1)
  using third = sessions.retain(C, main)
  second.release()
  try {
    await third.ready
    expect(f.reports).toHaveBeenCalledWith(expect.objectContaining(remoteReport))
  } finally { pending.resolve(false) }
  await (await start()).flush()
  expect(f.reports).toHaveBeenLastCalledWith(expect.objectContaining({ address: { kind: 'session', sessionId: B } }))
  f.pause()
  using back = sessions.retain(B, main)
  try {
    expect(f.chat(back)[0]).toBe(rows[0])
  } finally { f.resume(); await back.ready }
})

const routeChanges = [
  { reason: 'cache epoch', update: { ...route, cacheEpoch: 'new-cache' } },
  { reason: 'cache revision', update: { ...route, cacheRevision: 2 } },
  { reason: 'v4 capability', update: { ...scope, routeEpoch: route.routeEpoch, continuityEpoch: route.continuityEpoch, available: true } },
]

for (const { reason, update } of routeChanges) {
  it(`rejects the Desktop preview after a ${reason} change on the same live route`, async ({ mock, start }) => {
    const f = await setup(mock, start)
    const { sessions, uiConversation } = f.ctx
    using first = sessions.retain(REMOTE, main)
    await first.ready
    expect(f.chat(first)).toHaveLength(2)
    const original = uiConversation.binding(first.binding).snapshot.getSnapshot().history
    using second = sessions.retain(B, main)
    first.release()
    await second.ready
    await emit(mock, 'api-session/history-route', update)
    f.pause()
    using back = sessions.retain(REMOTE, main)
    second.release()
    try {
      const next = uiConversation.binding(back.binding).snapshot.getSnapshot().history
      expect(next?.bindingId).toBeDefined()
      expect(next?.bindingId).not.toBe(original?.bindingId)
      expect(back.binding.eventSource.getSnapshot().entries.length).toBe(0)
      expect(f.chat(back)).toHaveLength(0)
    } finally { f.resume(); await back.ready }
  })
}

const suspended = { ...route, available: false, suspended: true }

it('keeps the displayed Desktop preview across a temporary suspension while Main.open is pending', async ({ mock, start }) => {
  const f = await setup(mock, start)
  const { sessions } = f.ctx
  using first = sessions.retain(REMOTE, main)
  await first.ready
  const original = f.chat(first)
  expect(original).toHaveLength(2)
  using second = sessions.retain(B, main)
  first.release()
  await second.ready
  f.pause()
  using back = sessions.retain(REMOTE, main)
  second.release()
  const { session, eventSource } = back.binding
  const preview = eventSource.getSnapshot()
  const epoch = session.getSnapshot().historyEpoch
  try {
    expect(f.chat(back)[0]).toBe(original[0])
    await emit(mock, 'api-session/history-route', suspended)
    expect(session.getSnapshot()).toMatchObject({ historyAvailability: 'cached', historyOffline: true, historyEpoch: epoch })
    expect(eventSource.getSnapshot()).toBe(preview)
    expect(f.chat(back)).toEqual(original)
    expect(f.requests).toHaveLength(2)
  } finally {
    f.resume()
    await emit(mock, 'api-session/history-route', { ...route, routeEpoch: 'restored' })
  }
  await vi.waitFor(() => { expect(session.getSnapshot().historyAvailability).toBe('confirmed') })
  expect(session.getSnapshot().historyOffline).toBeFalsy()
  expect(f.requests.at(-1)?.historyRouteEpoch).toBe('restored')
  expect(eventSource.getSnapshot().entries).toEqual(preview.entries)
  expect(f.chat(back)).toHaveLength(original.length)
})

for (const { reason, update } of [
  ...routeChanges,
  { reason: 'cache epoch change during suspension', update: { ...suspended, cacheEpoch: 'new-cache' } },
  { reason: 'cache revision change during suspension', update: { ...suspended, cacheRevision: 2 } },
]) {
  it(`withdraws the Desktop preview on ${reason} while Main.open is pending`, async ({ mock, start }) => {
    const f = await setup(mock, start)
    const { sessions, uiConversation } = f.ctx
    using first = sessions.retain(REMOTE, main)
    await first.ready
    const original = f.chat(first)
    expect(original).toHaveLength(2)
    const oldBinding = first.binding
    const oldId = uiConversation.binding(oldBinding).snapshot.getSnapshot().history?.bindingId
    using second = sessions.retain(B, main)
    first.release()
    await second.ready
    f.pause()
    using back = sessions.retain(REMOTE, main)
    second.release()
    try {
      const { session, eventSource } = back.binding
      expect(f.chat(back)[0]).toBe(original[0])
      const view = uiConversation.binding(back.binding)
      const preview = view.snapshot.getSnapshot().history
      expect(preview?.bindingId).toBeDefined()
      expect(preview?.bindingId).not.toBe(oldId)
      expect(preview?.historyEpoch).toBe(session.getSnapshot().historyEpoch)
      expect(() => uiConversation.binding(oldBinding)).toThrow('inactive session')
      if (!update.available) {
        await emit(mock, 'api-session/history-route', suspended)
        expect(f.chat(back)).toHaveLength(2)
      }
      await emit(mock, 'api-session/history-route', update)
      expect(eventSource.getSnapshot().entries.length).toBe(0)
      expect(f.chat(back)).toHaveLength(0)
      expect(session.getSnapshot().historyAvailability).toBe('unavailable')
      expect(session.getSnapshot().historyEpoch).not.toBe(preview?.historyEpoch)
      expect(view.snapshot.getSnapshot().history?.historyEpoch).not.toBe(preview?.historyEpoch)
    } finally {
      f.resume()
      if (!update.available) {
        await emit(mock, 'api-session/history-route', { ...route, cacheEpoch: update.cacheEpoch,
          cacheRevision: update.cacheRevision, routeEpoch: 'restored' })
      }
      await back.ready
    }
  })
}
