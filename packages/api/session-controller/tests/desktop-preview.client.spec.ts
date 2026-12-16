import { setImmediate } from 'node:timers/promises'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { TestClient } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/test-client.ts'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, onTestFinished, vi } from 'vitest'
import type { DesktopHistoryNotice, DesktopHistoryWindow } from '../src/desktop-history-cache.ts'
import type { SessionFollowRequest } from '../src/types.ts'
import { ev, historyValue } from './event-script.client.ts'
import { FOLLOW, followSnapshot } from './remote/session.client.ts'

const it = createClientTest({ roster: webApp.closure(['@deepseek-ai/dsh-api-session-controller']) })
const scope = { serverId: '1234abcd', cacheEpoch: 'paired', cacheRevision: 1 }
const route = { ...scope, available: true, routeEpoch: 'current', historyPageVersion: 4 } as const
const ticket = 17
const paged = { ticket, paged: true, preview: true }

afterEach(() => { vi.unstubAllGlobals() })

async function previewSession(
  mock: RemoteMock, start: () => Promise<TestClient>, remote: boolean,
  options: { checkout?: object; delay?: boolean; warm?: boolean; invalid?: 'address' | 'gap' | 'version' | 'ipc' } = {},
) {
  const id = SessionId(remote ? `zr~${scope.serverId}~preview` : 'preview')
  const address = { kind: 'session' as const, sessionId: id }
  const events = Array.from({ length: 768 }, (_, i) => ev.user(SessionSeq(i), 'x'.repeat(700)))
  const initial = followSnapshot(historyValue(events), { address })
  const preview: DesktopHistoryWindow = {
    header: options.invalid === 'address' ? { ...initial.header, id: SessionId('different') } : initial.header,
    entries: options.invalid === 'gap' ? initial.records.filter(record => record.event.seq !== 300) : initial.records,
    historyVersion: options.invalid === 'version' ? '' : 'cached-version', hasMore: false,
  }
  const delayed = Promise.withResolvers<undefined>()
  onTestFinished(() => { delayed.resolve(undefined) })
  let notify: ((notice: DesktopHistoryNotice) => void) | undefined
  const request = vi.fn(async (command: string, ..._args: unknown[]): Promise<unknown> => {
    if (command === 'owner') return true
    if (command === 'usage') return { revision: 1, budgetBytes: 20 * 1024 * 1024, sessionBudgetBytes: 20 * 1024 * 1024, usedBytes: 0, entries: [] }
    if (command === 'open') return options.checkout ?? paged
    if (options.warm && command === 'candidate') {
      return { historyVersion: 'cached-version', startSeq: 766, endSeq: 768, entries: initial.records.slice(-2) }
    }
    if (options.warm && command === 'verify') return true
    if (command === 'preview') {
      if (options.delay) await delayed.promise
      if (options.invalid === 'ipc') throw new Error('preview unavailable')
      return structuredClone(preview)
    }
    return undefined
  })
  vi.stubGlobal('dshDesktop', { protocolVersion: 1, historyCache: {
    request,
    subscribe(callback: (notice: DesktopHistoryNotice) => void) { notify = callback; return () => { notify = undefined } },
  } })
  mock.remote.session.list.mockResolvedValue(ok({ items: [
    { sessionId: id, agentAvailable: true, blank: false, running: false, updatedAt: 1 },
  ] }))
  const opened = Promise.withResolvers<SessionFollowRequest>()
  const follows: SessionFollowRequest[] = []
  mock.stream(FOLLOW, ([value]) => {
    const followRequest = value as SessionFollowRequest
    follows.push(followRequest)
    opened.resolve(followRequest)
  })
  const { ctx } = await start()
  await ctx.sessions.refresh()
  mock.streams.push('$events', { type: 'emit', event: 'api-session/history-owner', args: [{ ownerEpoch: 'owner', supportsHistoryWindowStart: true }] })
  if (remote) mock.streams.push('$events', { type: 'emit', event: 'api-session/history-route', args: [route] })
  await mock.streams.drained('$events')
  const ref = ctx.sessions.retain(id, { source: 'gateway' })
  onTestFinished(() => { ref.release() })
  const follow = await opened.promise
  const confirm = async (version: string, startSeq = events.length - 2) => {
    const frame = followSnapshot(historyValue(events.slice(startSeq), startSeq > 0), follow)
    const acknowledgement = options.warm && follow.desktopHistoryOpening
    mock.streams.push(FOLLOW, { ...frame, historyVersion: version,
      ...(acknowledgement ? { records: [], desktopHistoryOpening: acknowledgement } : {}) })
    await ref.ready
  }
  const revoke = () => notify?.({ type: 'revoked', sessionId: id, ...(remote ? { scope } : {}) })
  const deliver = async () => {
    delayed.resolve(undefined)
    await setImmediate()
  }
  const snapshot = () => ref.binding.session.getSnapshot().historyAvailability
  const records = () => ref.binding.eventSource.getSnapshot().entries
  return { request, follow, follows, snapshot, records, confirm, revoke, deliver }
}

for (const preview of [true, false]) {
  it(`opens one v4 follow and uses only the advertised ${preview ? 'preview' : 'candidate'} path`, async ({ mock, start }) => {
    const checkout = preview ? paged : { ticket, paged: true }
    const f = await previewSession(mock, start, true, { checkout, delay: true, warm: true })
    const reads = () => f.request.mock.calls.filter(([command]) => ['preview', 'candidate', 'verify'].includes(command))
    expect(f.follows).toHaveLength(1)
    expect(f.follow).toMatchObject({ remoteHistoryPageVersion: 4 })
    if (preview) expect(f.request).toHaveBeenCalledWith('preview', ticket)
    expect(f.snapshot()).toBe('unavailable')
    await f.confirm('cached-version')
    expect(f.snapshot()).toBe('confirmed')
    await f.deliver()
    expect(f.follows).toHaveLength(1)
    expect(f.records().map(entry => entry.event.seq)).toEqual([766, 767])
    if (preview) {
      expect(reads()).toEqual([['preview', ticket]])
      expect(f.follow.desktopHistoryOpening).toBeUndefined()
    } else {
      const opening = { historyVersion: 'cached-version', startSeq: 766, endSeq: 768 }
      expect(reads()).toEqual([['candidate', ticket], ['verify', ticket, opening]])
      expect(f.follow.desktopHistoryOpening).toEqual(opening)
    }
  })
}

for (const remote of [false, true]) {
  it(`presents a large ${remote ? 'relay' : 'local'} preview before the follow confirms its version`, async ({ mock, start }) => {
    const f = await previewSession(mock, start, remote)
    expect(f.request).toHaveBeenCalledWith('preview', ticket)
    expect(f.follow.desktopHistoryOpening).toBeUndefined()
    await vi.waitFor(() => { expect(f.snapshot()).toBe('cached') })
    expect(f.records()).toHaveLength(768)
    expect(f.records()[0]?.event.seq).toBe(0)
    await f.confirm('cached-version')
    expect(f.snapshot()).toBe('confirmed')
    expect(f.records()).toHaveLength(768)
    f.revoke()
    expect(f.snapshot()).toBe('unavailable')
    expect(f.records()).toEqual([])
  })
}

for (const startSeq of [0, 17]) {
  it(`warms the entire confirmed relay opening from offset ${startSeq} in one Main request`, async ({ mock, start }) => {
    const f = await previewSession(mock, start, true, { checkout: { ticket, paged: true } })
    await f.confirm('host-version', startSeq)
    expect(f.snapshot()).toBe('confirmed')
    expect(f.records()).toHaveLength(768 - startSeq)
    expect(f.request.mock.calls.filter(([command]) => command === 'relayWarm')).toEqual([
      ['relayWarm', ticket, { startSeq, endSeq: 768, throughSeq: 767, historyVersion: 'host-version' }],
    ])
  })
}

it('skips relay warming when the same-version preview covers the confirmed opening', async ({ mock, start }) => {
  const f = await previewSession(mock, start, true)
  await vi.waitFor(() => { expect(f.snapshot()).toBe('cached') })
  expect(f.records()).toHaveLength(768)
  await f.confirm('cached-version', 0)
  expect(f.snapshot()).toBe('confirmed')
  expect(f.records()).toHaveLength(768)
  expect(f.request.mock.calls.filter(([command]) => command === 'relayWarm' || command === 'relaySeek')).toEqual([])
})

it('warms the replacement relay version even when the preview covered the same offsets', async ({ mock, start }) => {
  const f = await previewSession(mock, start, true)
  await vi.waitFor(() => { expect(f.snapshot()).toBe('cached') })
  await f.confirm('new-version', 0)
  expect(f.snapshot()).toBe('confirmed')
  expect(f.request).toHaveBeenCalledWith('relayWarm', ticket, { startSeq: 0, endSeq: 768, throughSeq: 767, historyVersion: 'new-version' })
})

it('replaces the preview when the Host returns a different version without prefix evidence', async ({ mock, start }) => {
  const f = await previewSession(mock, start, false)
  expect(f.request).toHaveBeenCalledWith('preview', ticket)
  await vi.waitFor(() => { expect(f.snapshot()).toBe('cached') })
  await f.confirm('new-version')
  expect(f.snapshot()).toBe('confirmed')
  expect(f.records().map(entry => entry.event.seq)).toEqual([766, 767])
})

it('allows a live opening to finish before the preview and ignores its late result', async ({ mock, start }) => {
  const f = await previewSession(mock, start, false, { delay: true })
  expect(f.request).toHaveBeenCalledWith('preview', ticket)
  await f.confirm('new-version')
  expect(f.snapshot()).toBe('confirmed')
  await f.deliver()
  expect(f.snapshot()).toBe('confirmed')
  expect(f.records().map(entry => entry.event.seq)).toEqual([766, 767])
})

it('discards a delayed preview after the relay grant is revoked', async ({ mock, start }) => {
  const f = await previewSession(mock, start, true, { delay: true })
  expect(f.request).toHaveBeenCalledWith('preview', ticket)
  f.revoke()
  await f.deliver()
  expect(f.snapshot()).toBe('unavailable')
  expect(f.records()).toEqual([])
})

for (const invalid of ['address', 'gap', 'version', 'ipc'] as const) {
  it(`continues following without publishing an invalid preview (${invalid})`, async ({ mock, start }) => {
    const f = await previewSession(mock, start, false, { invalid })
    expect(f.request).toHaveBeenCalledWith('preview', ticket)
    await f.deliver()
    expect(f.snapshot()).toBe('unavailable')
    expect(f.records()).toEqual([])
    await f.confirm('new-version')
    expect(f.snapshot()).toBe('confirmed')
    expect(f.records()).toHaveLength(2)
  })
}

for (const checkout of [{ ticket, paged: true }, { ticket, preview: true }]) {
  it(`skips preview without a paged ticket and explicit advertisement ${JSON.stringify(checkout)}`, async ({ mock, start }) => {
    const f = await previewSession(mock, start, false, { checkout })
    expect(f.request.mock.calls.some(([command]) => command === 'preview')).toBe(false)
    expect(f.snapshot()).toBe('unavailable')
    await f.confirm('new-version')
    expect(f.snapshot()).toBe('confirmed')
  })
}
