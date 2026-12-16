import { Context } from '@deepseek-ai/cordis'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Peer } from '@deepseek-ai/dsh-client-connection/src/peer.ts'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { history, HistoryController } from '../src/history/controller.ts'
import { DesktopHistoryVersions } from '../src/history/version.ts'
import SessionController from '../src/index.ts'
import { WebController } from '../src/web/controller.ts'
import { installSessionReadTestServices } from './test-remote.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-rewind': { readonly kind: 'dsh-rewind' }
  }
}

const roots: Context[] = []
const aborters: AbortController[] = []
afterEach(async () => {
  for (const abort of aborters.splice(0)) abort.abort()
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
})
async function fixture() {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  await installSessionReadTestServices(ctx)
  const history = new HistoryController(ctx)
  const web = new WebController(ctx, history, (observation) => { observation[Symbol.dispose]() })
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('history-target'), meta: { cwd: '/history-test' } })
  const abort = new AbortController()
  aborters.push(abort)
  const address = { kind: 'session' as const, sessionId: session.id }
  return { ctx, history, web, session, abort, address }
}

async function rewindFixture() {
  const f = await fixture()
  const versions = new DesktopHistoryVersions(f.ctx, () => {})
  const content = [{ type: 'text' as const, text: 'message' }]
  const append = () => f.session.append('user/message', createUserMessage({ content, source: { kind: 'user' } }),
    { surfaceOp: 'append' }).seq
  const rewind = (startSeq: SessionSeq, ...rest: SessionSeq[]) => f.session.append('user/message',
    createUserMessage({ content, source: { kind: 'dsh-rewind' } }), {
      surfaceOp: { op: 'replace', startSeq, endSeq: rest.at(-1) ?? startSeq }, sourceEventSeqs: [startSeq, ...rest],
    }).seq
  const attest = async (knownHistoryVersion?: string, throughSeq?: SessionSeq) => {
    using observation = await f.ctx.sessionQuery.observeSession(f.session.id)
    const page = await history(observation, { maxMessages: 1, ...(throughSeq === undefined ? {} : { throughSeq }) })
    return await versions.attest(f.session, observation, page, knownHistoryVersion)
  }
  append()
  return { ...f, append, rewind, attest, versions }
}

async function coldFollow(historyOpeningWaitMs?: number, verifiedHistoryWindow = true, maxMessages = 1) {
  const f = await rewindFixture()
  f.append()
  const cold = await f.ctx.sessionQuery.observeSession(f.session.id)
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  await installSessionReadTestServices(ctx)
  const browserPeer = new Peer(ctx, { principal: { kind: 'owner' } })
  const connection = { browserPeer, isBrowserPeer: (peer: Peer) => peer === connection.browserPeer && !peer.signal.aborted }
  ctx.provide('connection', connection as never)
  const readLive = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
  const observe = vi.spyOn(ctx.sessionQuery, 'observeSession').mockResolvedValueOnce({
    ...cold, source: 'prepared', retain: () => ({ ...cold.retain(), source: 'prepared' }),
  })
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const promote = vi.fn(async (lease: typeof cold) => {
    using retained = lease
    started.resolve(undefined)
    await release.promise
    const live = await createLiveSession(ctx, { id: retained.header.id, meta: { cwd: '/new-live' } })
    for (const event of retained.events) {
      if (event.type === 'user/message') live.append('user/message', event.data, { surfaceOp: 'append' })
    }
    live.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'new opening' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' })
  })
  const web = new WebController(ctx, new HistoryController(ctx), promote, historyOpeningWaitMs)
  const stream = web.follow({ address: f.address, activate: true, browserHistoryVersion: true,
    ...(verifiedHistoryWindow ? { verifiedHistoryWindow: true } : {}), maxMessages }, f.abort.signal, browserPeer)[Symbol.asyncIterator]()
  const pending = stream.next()
  await Promise.race([started.promise, pending])
  expect(promote).toHaveBeenCalledOnce()
  return { ctx, id: f.session.id, abort: f.abort, stream, observe, readLive, connection, pending, release() { release.resolve(undefined) } }
}

describe('Cold browser activation', () => {
  afterEach(() => { vi.useRealTimers() })

  it('accepts only integer opening waits from zero through 100 ms', () => {
    expect(SessionController.Config({}).historyOpeningWaitMs).toBe(100)
    for (const historyOpeningWaitMs of [0, 35, 100]) {
      expect(SessionController.Config({ historyOpeningWaitMs }).historyOpeningWaitMs).toBe(historyOpeningWaitMs)
    }
    for (const historyOpeningWaitMs of [-1, 0.5, 101, Number.NaN, Infinity]) {
      expect(() => SessionController.Config({ historyOpeningWaitMs })).toThrow()
    }
  })

  it.each([
    { scenario: 'zero wait', wait: 0, verified: true, messages: 1 },
    { scenario: 'unverified window', wait: 35, verified: false, messages: 1 },
    { scenario: 'complete window', wait: 35, verified: true, messages: 2 },
  ])('opens prepared immediately while activation continues for a $scenario', async ({ wait, verified, messages }) => {
    vi.useFakeTimers()
    const f = await coldFollow(wait, verified, messages)
    try {
      await vi.advanceTimersByTimeAsync(0)
      const result = await Promise.race([f.pending, Promise.resolve('pending')])
      expect(result).toMatchObject({ value: { type: 'snapshot', cursor: 1, header: { cwd: '/history-test' } } })
      expect(result).not.toHaveProperty('value.historyVersion')
      expect(f.observe).toHaveBeenCalledOnce()
      expect(f.ctx.sessions.get(f.id)).toBeUndefined()
    } finally {
      f.release()
      await f.stream.return?.()
    }
  })

  it('withholds the live opening if the browser peer changes during the second read', async () => {
    const f = await coldFollow(35)
    f.observe.mockImplementationOnce(async (id) => {
      const live = await f.readLive(id)
      f.connection.browserPeer = new Peer(f.ctx, { principal: { kind: 'owner' } })
      return live
    })
    f.release()
    const result = await f.pending
    expect(f.observe).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ value: { type: 'snapshot', cursor: 1, header: { cwd: '/history-test' } } })
    expect(result).not.toHaveProperty('value.historyVersion')
    await f.stream.return?.()
  })

  it('shares one deadline across activation and live observation and disposes a late lease', async () => {
    vi.useFakeTimers()
    const f = await coldFollow(35)
    const deferred = Promise.withResolvers<undefined>()
    const dispose = vi.fn()
    f.observe.mockImplementationOnce(async (id) => {
      // A query that ignores cancellation may still return an owned observation after the deadline.
      const live = await f.readLive(id)
      await deferred.promise
      return { ...live, [Symbol.dispose]() { dispose(); live[Symbol.dispose]() } }
    })
    try {
      await vi.advanceTimersByTimeAsync(20)
      f.release()
      await vi.advanceTimersByTimeAsync(14)
      expect(f.observe).toHaveBeenCalledTimes(2)
      expect(await Promise.race([f.pending, Promise.resolve('pending')])).toBe('pending')
      await vi.advanceTimersByTimeAsync(1)
      const result = await Promise.race([f.pending, Promise.resolve('pending')])
      expect(result).toMatchObject({ value: { type: 'snapshot', cursor: 1, header: { cwd: '/history-test' } } })
      expect(result).not.toHaveProperty('value.historyVersion')
      expect(dispose).not.toHaveBeenCalled()
    } finally {
      deferred.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
      await f.stream.return?.()
    }
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('opens the promoted live cut once with its header, projections and browser version', async () => {
    const f = await coldFollow()
    const { pending } = f
    expect(f.ctx.sessions.get(f.id)).toBeUndefined()
    f.release()
    const opening = await pending
    expect(opening).toMatchObject({ done: false, value: {
      type: 'snapshot', header: { cwd: '/new-live' }, cursor: 2, hasMore: true, projections: { asOfSeq: 2 },
      records: [{ event: { seq: 2, type: 'user/message' } }],
    } })
    if (opening.done || opening.value.type !== 'snapshot') throw new Error('Expected the live opening')
    expect(opening.value.historyVersion).toBeTypeOf('string')
    const live = f.ctx.sessions.get(f.id)!
    const next = live.append('turn/start', { turn: 1 })
    expect(await f.stream.next()).toMatchObject({ value: { type: 'event', event: next } })
    await f.stream.return?.()
  })

  it('aborts the opening without waiting for promotion or reading a live cut', async () => {
    vi.useFakeTimers()
    const f = await coldFollow()
    const { pending } = f
    try {
      f.abort.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(f.observe).toHaveBeenCalledOnce()
    } finally {
      f.release()
    }
  })

  it('rechecks the browser peer before acquiring the live opening', async () => {
    const f = await coldFollow()
    const { pending } = f
    f.connection.browserPeer = new Peer(f.ctx, { principal: { kind: 'owner' } })
    f.release()
    const result = await pending
    expect(result).toMatchObject({ value: { type: 'snapshot', header: { cwd: '/history-test' }, cursor: 1 } })
    expect(result).not.toHaveProperty('value.historyVersion')
    expect(f.observe).toHaveBeenCalledOnce()
    await f.stream.return?.()
  })

  it('limits the activation wait and keeps a prepared fallback unversioned', async () => {
    vi.useFakeTimers()
    const f = await coldFollow()
    const { pending } = f
    const early = Symbol('still pending')
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(await Promise.race([pending, Promise.resolve(early)])).toBe(early)
      await vi.advanceTimersByTimeAsync(500)
      const result = await Promise.race([pending, Promise.resolve(early)])
      expect(result).toMatchObject({ value: { type: 'snapshot', header: { cwd: '/history-test' }, cursor: 1,
        hasMore: true, projections: { asOfSeq: 1 }, records: [{ event: { seq: 1 } }] } })
      expect(result).not.toHaveProperty('value.historyVersion')
    } finally {
      f.release()
      await f.stream.return?.()
    }
  })
})

describe('History version reuse', () => {
  it('keeps the version on append and confirms the exclusive rewind target on a new page', async () => {
    const f = await rewindFixture()
    const original = (await f.attest()).historyVersion
    expect(original).toEqual(expect.any(String))
    const target = f.append()
    const last = f.append()
    const appended = await f.attest(original)
    expect(appended.historyVersion).toBe(original)
    expect(appended).not.toHaveProperty('previousHistoryVersion')
    expect(appended).not.toHaveProperty('unchangedBeforeSeq')
    const marker = f.rewind(target, last)
    expect(f.versions.current(f.session.id)).toBeUndefined()
    const fresh = await f.attest(original)
    expect(fresh.historyVersion).toEqual(expect.any(String))
    expect(fresh.historyVersion).not.toBe(original)
    const proof = { previousHistoryVersion: original, unchangedBeforeSeq: target }
    expect(fresh).toMatchObject({ ...proof, cursor: marker })
  })

  it('attaches evidence to private version and range reads only when the caller names the predecessor', async () => {
    const f = await rewindFixture()
    const target = f.append()
    const original = (await f.attest()).historyVersion
    f.rewind(target)
    const fresh = await f.attest()
    const proof = { previousHistoryVersion: original, unchangedBeforeSeq: target, version: fresh.historyVersion }
    expect(f.versions.current(f.session.id, original)).toMatchObject(proof)
    expect(await f.versions.readRange(f.session.id, { startSeq: 0, endSeq: 1 }, original)).toMatchObject({
      ...proof, records: [{ event: { seq: 0 } }],
    })
    expect(f.versions.current(f.session.id)).not.toHaveProperty('previousHistoryVersion')
  })

  it('uses the minimum target since the requested version even across an unobserved rewind', async () => {
    const f = await rewindFixture()
    const early = f.append()
    const later = f.append()
    const original = (await f.attest()).historyVersion
    const firstMarker = f.rewind(later)
    f.rewind(early, firstMarker)
    const replacement = f.append()
    const middle = (await f.attest()).historyVersion
    f.rewind(replacement)
    const latest = await f.attest(original)
    expect(latest).toMatchObject({ previousHistoryVersion: original, unchangedBeforeSeq: early })
    expect(await f.attest(middle)).toMatchObject({
      historyVersion: latest.historyVersion, previousHistoryVersion: middle, unchangedBeforeSeq: replacement,
    })
  })

  it('withholds prefix evidence for an unknown predecessor, missing hint or pre-rewind cut', async () => {
    const f = await rewindFixture()
    const target = f.append()
    const original = (await f.attest()).historyVersion
    f.rewind(target)
    const stale = await f.attest(original, target)
    expect(stale.historyVersion).toBeUndefined()
    const fresh = await f.attest()
    expect(fresh.historyVersion).toEqual(expect.any(String))
    const unrelated = await f.attest('unknown')
    expect(unrelated.historyVersion).toBe(fresh.historyVersion)
    for (const result of [stale, fresh, unrelated, f.versions.current(f.session.id, 'unknown')]) {
      expect(result).toBeDefined()
      expect(result).not.toHaveProperty('previousHistoryVersion')
      expect(result).not.toHaveProperty('unchangedBeforeSeq')
    }
  })

  it('attests Web history only for the authenticated local browser peer', async () => {
    const f = await rewindFixture()
    const browserPeer = new Peer(f.ctx, { principal: { kind: 'owner' } })
    const other = new Peer(f.ctx, { principal: { kind: 'owner' } })
    f.ctx.provide('connection', { isBrowserPeer: (peer: Peer) => peer === browserPeer && !peer.signal.aborted } as never)
    const request = { address: f.address, browserHistoryVersion: true, verifiedHistoryWindow: true } as const
    const { signal } = f.abort
    expect((await f.history.events(request, signal)).historyVersion).toBeUndefined()
    expect((await f.history.events(request, signal, other)).historyVersion).toBeUndefined()
    expect((await f.history.events({ ...request, historyRouteEpoch: 'relay' }, signal, browserPeer)).historyVersion).toBeUndefined()
    expect((await f.history.events(request, signal, browserPeer)).historyVersion).toEqual(expect.any(String))
    const range = { ...request, beforeSeq: 1, throughSeq: 0, maxEvents: 1 }
    await expect(f.history.events(range, signal, other)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await browserPeer.dispose()
    expect((await f.history.events(request, signal, browserPeer)).historyVersion).toBeUndefined()
    await expect(f.history.events(range, signal, browserPeer)).rejects.toMatchObject({ code: 'gateway/bad-request' })
  })

  it.each([
    { window: { maxMessages: 88 }, count: 263 },
    { window: { maxMessages: 88, turnWindow: { minMessages: 1, minTurns: 87 } }, count: 261 },
  ])('keeps the relay version across Desktop page boundaries for browser history $window', async ({ window, count }) => {
    const f = await rewindFixture()
    for (let turn = 1; turn <= 90; turn++) {
      f.session.append('turn/start', { turn })
      f.append()
      f.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const beforeSeq = f.append()
    const request = { address: f.address, remoteHistoryPageVersion: 4, beforeSeq, throughSeq: beforeSeq } as const
    const { signal } = f.abort
    const desktop = await f.history.relayEvents(request, signal, () => true)
    expect(desktop?.historyVersion).toEqual(expect.any(String))
    const ordinary = await f.history.events({ address: f.address, beforeSeq, throughSeq: beforeSeq, ...window }, signal)
    expect(ordinary.records).toHaveLength(count)
    const browser = { ...request, ...window, browserHistoryVersion: true } as const
    const page = await f.history.relayEvents(browser, signal, () => true)
    expect(page).toMatchObject({ historyVersion: desktop?.historyVersion, hasMore: true, cursor: beforeSeq })
    const records = page && 'records' in page ? page.records : []
    expect(records).toHaveLength(count)
    expect(records).toEqual(ordinary.records)
  })

  for (const source of ['local', 'relay']) {
    it(`bounds ${source} browser history by maxEvents across message and Turn boundaries`, async () => {
      const f = await rewindFixture()
      const browserPeer = new Peer(f.ctx, { principal: { kind: 'owner' } })
      f.ctx.provide('connection', { isBrowserPeer: (peer: Peer) => peer === browserPeer && !peer.signal.aborted } as never)
      for (let turn = 1; turn <= 90; turn++) {
        f.session.append('turn/start', { turn })
        f.append()
        f.session.append('turn/end', { turn, reason: { kind: 'completed' } })
      }
      const throughSeq = f.append()
      f.append()
      const request = { address: f.address, browserHistoryVersion: true, throughSeq } as const
      const { signal } = f.abort
      // Zen removes the caller's verification flag when forwarding to the authorized relay.
      const read = (window: { beforeSeq: number; maxMessages: number; maxEvents?: number }) => source === 'local'
        ? f.history.events({ ...request, ...window, verifiedHistoryWindow: true }, signal, browserPeer)
        : f.history.relayEvents({ ...request, ...window, remoteHistoryPageVersion: 4 }, signal, () => true)
      const version = (await read({ beforeSeq: throughSeq + 1, maxMessages: 1 }))?.historyVersion
      expect(version).toEqual(expect.any(String))
      const snapshot = vi.spyOn(f.session, 'readEvents')
      for (const [beforeSeq, maxEvents] of [[259, 256], [throughSeq + 1, 1], [3, 4]] as const) {
        snapshot.mockClear()
        const page = await read({ beforeSeq, maxEvents, maxMessages: maxEvents })
        const first = Math.max(0, beforeSeq - maxEvents)
        expect(snapshot.mock.calls).toEqual([[first, beforeSeq]])
        expect(page).toMatchObject({ cursor: throughSeq, historyVersion: version, hasMore: first > 0 })
        const records = page && 'records' in page ? page.records : []
        expect(records.map(record => record.event.seq)).toEqual(Array.from({ length: beforeSeq - first }, (_, i) => first + i))
      }
    })
  }

  it('rejects maxEvents outside a bounded, verified browser history request', async () => {
    const f = await rewindFixture()
    const bounds = { address: f.address, maxEvents: 1, throughSeq: f.append(), beforeSeq: 1 }
    const browser = { browserHistoryVersion: true, verifiedHistoryWindow: true } as const
    const request = { ...bounds, ...browser }
    const { signal } = f.abort
    await expect(f.history.events({ ...bounds, browserHistoryVersion: true }, signal)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    for (const invalid of [
      ...[0, -1, 1.5, 257].map(maxEvents => ({ ...request, maxEvents })),
      { ...bounds, verifiedHistoryWindow: true } as const,
      { ...browser, address: f.address, maxEvents: 1, beforeSeq: 1 },
      { ...browser, address: f.address, maxEvents: 1, throughSeq: bounds.throughSeq },
      { ...request, beforeSeq: bounds.throughSeq + 2 },
      { ...request, turnWindow: { minMessages: 1, minTurns: 1 } },
    ]) {
      await expect(f.history.events(invalid, signal)).rejects.toMatchObject({ code: 'gateway/bad-request' })
      await expect(f.history.relayEvents({ ...invalid, remoteHistoryPageVersion: 4 }, signal, () => true))
        .rejects.toMatchObject({ code: 'gateway/bad-request' })
    }
  })

  it('withholds browser history when the relay has no authorization or loses it during the read', async () => {
    const f = await rewindFixture()
    const request = { address: f.address, remoteHistoryPageVersion: 4, browserHistoryVersion: true } as const
    const { signal } = f.abort
    const observe = vi.spyOn(f.ctx.sessionQuery, 'observeSession')
    expect(await f.history.relayEvents(request, signal, () => false)).toBeUndefined()
    expect(observe).not.toHaveBeenCalled()
    expect(await f.history.relayEvents(request, signal, () => observe.mock.calls.length === 0)).toBeUndefined()
    expect(observe).toHaveBeenCalledOnce()
  })

  it('returns a fresh relay page only for a verified predecessor and a current authorized cut', async () => {
    const f = await rewindFixture()
    const target = f.append()
    const request = { address: f.address, remoteHistoryPageVersion: 4, verifiedHistoryWindow: true } as const
    const { signal } = f.abort
    const old = await f.history.relayEvents(request, signal, () => true)
    expect(old?.historyVersion).toEqual(expect.any(String))
    const marker = f.rewind(target)
    const conditional = { ...request, throughSeq: marker, beforeSeq: marker + 1, ifRemoteHistoryVersion: old!.historyVersion! }
    expect(await f.history.relayEvents(conditional, signal, () => false)).toBeUndefined()
    expect(await f.history.relayEvents({ ...conditional, ifRemoteHistoryVersion: 'unknown' }, signal, () => true)).toBeUndefined()
    const page = await f.history.relayEvents(conditional, signal, () => true)
    expect(page).toMatchObject({ cursor: marker, previousHistoryVersion: old?.historyVersion, unchangedBeforeSeq: target })
    expect(page?.historyVersion).toBeTypeOf('string')
    expect(page && 'records' in page && page.records.some(record => record.event.seq === marker)).toBe(true)
    expect(page?.historyVersion).not.toBe(old?.historyVersion)
  })
})

describe('HistoryController passive reads', () => {
  it('subscribes without reading an Observation and emits later durable events', async () => {
    const f = await fixture()
    const observe = vi.spyOn(f.ctx.sessionQuery, 'observeSession')
    const stream = f.history.observeEvent({ address: f.address }, f.abort.signal)[Symbol.asyncIterator]()
    expect(await stream.next()).toEqual({ done: false, value: { type: 'ready' } })
    expect(observe).not.toHaveBeenCalled()
    f.session.append('turn/start', { turn: 1 })
    expect(await stream.next()).toMatchObject({ value: { type: 'event', event: { seq: 0 } } })
    f.abort.abort()
    expect(await stream.next()).toMatchObject({ done: true })
  })

  it('subscribes to per-event projection changes without an Observation', async () => {
    const f = await fixture()
    const observe = vi.spyOn(f.ctx.sessionQuery, 'observeSession')
    let receive: Parameters<typeof f.ctx.sessionProjections.onEventChanged>[0] | undefined
    const dispose = vi.fn()
    vi.spyOn(f.ctx.sessionProjections, 'onEventChanged').mockImplementation((callback) => {
      receive = callback
      return dispose
    })
    const stream = f.history.observeProjections({ sessionId: f.session.id }, f.abort.signal)[Symbol.asyncIterator]()
    expect(await stream.next()).toMatchObject({ value: { type: 'ready' } })
    receive?.(f.session, [{ key: 'title', val: 'new title' }, { key: 'goal', val: null }], SessionSeq(0))
    expect(await stream.next()).toEqual({
      done: false,
      value: { type: 'projection', seq: 0, changes: [{ key: 'title', val: 'new title' }, { key: 'goal', val: null }] },
    })
    expect(observe).not.toHaveBeenCalled()
    f.abort.abort()
    expect(await stream.next()).toMatchObject({ done: true })
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('reads newest assistant messages within the exclusive/inclusive interval and detects actual truncation', async () => {
    const f = await fixture()
    f.session.append('turn/start', { turn: 1 })
    const first = f.session.append('assistant/message', {
      turn: 1, step: 1,
      message: createMessage({ role: 'assistant', content: [{ type: 'text', text: 'first' }], source: { kind: 'model', provider: 'p', model: 'm' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    const second = f.session.append('assistant/message', {
      turn: 1, step: 2,
      message: createMessage({ role: 'assistant', content: [{ type: 'text', text: 'second' }], source: { kind: 'model', provider: 'p', model: 'm' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    f.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const observe = vi.spyOn(f.ctx.sessionQuery, 'observeSession')
    const all = await f.history.assistantOutput(f.session.id, -1, 3, 2, f.abort.signal)
    expect(all.records.map(record => record.event.seq)).toEqual([second.seq, first.seq])
    expect(all.truncated).toBe(false)
    const limited = await f.history.assistantOutput(f.session.id, -1, 3, 1, f.abort.signal)
    expect(limited.records.map(record => record.event.seq)).toEqual([second.seq])
    expect(limited.truncated).toBe(true)
    const interval = await f.history.assistantOutput(f.session.id, first.seq, second.seq, 2, f.abort.signal)
    expect(interval.records.map(record => record.event.seq)).toEqual([second.seq])
    expect(observe).toHaveBeenCalledWith(f.session.id, { signal: f.abort.signal, projectionMode: 'none' })
    await expect(f.history.assistantOutput(f.session.id, -1, 9, 2, f.abort.signal)).rejects.toMatchObject({ code: 'gateway/internal' })
  })

  it('issues one version for exact Desktop reads and revokes it synchronously on a rewind marker', async () => {
    const f = await fixture()
    const peer = new Peer(f.ctx, { principal: { kind: 'owner' } })
    const other = new Peer(f.ctx, { principal: { kind: 'owner' } })
    let sampleDuringAppend: () => void = () => {}
    f.ctx.on('session/event', () => { sampleDuringAppend() })
    const revoked = vi.fn()
    const current = f.history.registerDesktopHistory(peer, revoked)
    const request = { address: f.address, localHistoryVersion: true, verifiedHistoryWindow: true } as const
    const text = [{ type: 'text' as const, text: 'original' }]
    const first = f.session.append('user/message', createUserMessage({ content: text, source: { kind: 'user' } }), { surfaceOp: 'append' })
    expect(await current(f.session.id)).toBeUndefined()
    expect((await f.history.events(request, f.abort.signal, other)).historyVersion).toBeUndefined()
    expect((await f.history.events({ ...request, historyRouteEpoch: 'relay' }, f.abort.signal, peer)).historyVersion).toBeUndefined()
    expect((await f.history.events({ address: f.address }, f.abort.signal, peer)).historyVersion).toBeUndefined()

    const stream = f.web.follow(request, f.abort.signal, peer)[Symbol.asyncIterator]()
    const opening = await stream.next()
    if (opening.done || opening.value.type !== 'snapshot') throw new Error('missing Desktop opening')
    const version = opening.value.historyVersion
    expect(version).toEqual(expect.any(String))
    expect(await current(f.session.id)).toEqual({ version, cursor: first.seq, liveCursor: first.seq })
    expect(await current(f.session.id, { startSeq: 0, endSeq: 1 })).toMatchObject({
      version, cursor: first.seq, header: f.session.header, records: [{ type: 'event', event: first }],
    })
    expect(await current(f.session.id, { startSeq: 0, endSeq: 2 })).toBeUndefined()
    expect(await current(f.session.id, { startSeq: 1, endSeq: 1 })).toBeUndefined()
    const ordinary = f.session.append('turn/start', { turn: 1 })
    expect(await current(f.session.id)).toEqual({ version, cursor: first.seq, liveCursor: ordinary.seq })
    expect(await f.history.events(request, f.abort.signal, peer)).toMatchObject({ historyVersion: version, cursor: ordinary.seq })
    expect(revoked).not.toHaveBeenCalled()

    let duringAppend: ReturnType<typeof current> | undefined
    sampleDuringAppend = () => { duringAppend = current(f.session.id) }
    const marker = f.session.append('user/message', createUserMessage({ content: text, source: { kind: 'dsh-rewind' } }), {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq }, sourceEventSeqs: [first.seq],
    })
    expect(duringAppend).toBeDefined()
    expect(await duringAppend).toBeUndefined()
    expect(await current(f.session.id)).toBeUndefined()
    expect(revoked).toHaveBeenCalledExactlyOnceWith(f.session.id)
    expect((await f.history.events({ ...request, throughSeq: ordinary.seq }, f.abort.signal, peer)).historyVersion).toBeUndefined()
    const fresh = await f.history.events(request, f.abort.signal, peer)
    expect(fresh.historyVersion).toEqual(expect.any(String))
    expect(fresh.historyVersion).not.toBe(version)
    expect(await current(f.session.id)).toEqual({ version: fresh.historyVersion, cursor: marker.seq, liveCursor: marker.seq })
    await stream.return?.()
  })

  it('attests private relay pages only while their authorization and rewind cut are current', async () => {
    const f = await fixture()
    const text = [{ type: 'text' as const, text: 'original' }]
    const first = f.session.append('user/message', createUserMessage({ content: text, source: { kind: 'user' } }), { surfaceOp: 'append' })
    const request = { address: f.address, verifiedHistoryWindow: true, remoteHistoryPageVersion: 4 } as const
    const authorized = vi.fn(() => true)
    const page = await f.history.relayEvents(request, f.abort.signal, authorized)
    expect(page?.historyVersion).toBeTypeOf('string')
    expect(page).toMatchObject({ cursor: first.seq })
    expect(authorized).toHaveBeenCalledTimes(2)
    const observe = vi.spyOn(f.ctx.sessionQuery, 'observeSession')
    const conditional = { ...request, throughSeq: first.seq, beforeSeq: first.seq + 1, ifRemoteHistoryVersion: page!.historyVersion! }
    await expect(f.history.relayEvents(conditional, f.abort.signal, authorized)).resolves.toEqual({
      historyVersion: page?.historyVersion, notModified: true,
    })
    expect(observe).not.toHaveBeenCalled()
    expect((await f.history.events({ ...request, localHistoryVersion: true }, f.abort.signal)).historyVersion).toBeUndefined()

    authorized.mockReturnValueOnce(true).mockReturnValueOnce(false)
    await expect(f.history.relayEvents(request, f.abort.signal, authorized)).resolves.toBeUndefined()
    const marker = f.session.append('user/message', createUserMessage({ content: text, source: { kind: 'dsh-rewind' } }), {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq }, sourceEventSeqs: [first.seq],
    })
    await expect(f.history.relayEvents(conditional, f.abort.signal, authorized)).resolves.toBeUndefined()
    await expect(f.history.relayEvents({ ...request, throughSeq: first.seq }, f.abort.signal, authorized)).resolves.toBeUndefined()
    const fresh = await f.history.relayEvents(request, f.abort.signal, authorized)
    expect(fresh?.historyVersion).toBeTypeOf('string')
    expect(fresh).toMatchObject({ cursor: marker.seq })
    expect(fresh?.historyVersion).not.toBe(page?.historyVersion)
  })

  it('bounds an attested relay response to one aligned sequence page and the encoded byte budget', async () => {
    const f = await fixture()
    for (let turn = 1; turn <= 513; turn++) f.session.append('turn/start', { turn })
    const request = { address: f.address, throughSeq: 512, beforeSeq: 500, maxMessages: 1, remoteHistoryPageVersion: 4 } as const
    const page = await f.history.relayEvents(request, f.abort.signal, () => true)
    expect(page?.historyVersion).toBeTypeOf('string')
    expect(page).toMatchObject({ cursor: 512, hasMore: true })
    const records = page !== undefined && 'records' in page ? page.records : undefined
    expect(records).toHaveLength(244)
    expect(records?.[0]?.event.seq).toBe(256)
    expect(records?.at(-1)?.event.seq).toBe(499)
    const snapshot = vi.spyOn(f.session, 'readEvents')
    await expect(f.history.relayEvents({ ...request, beforeSeq: 478 }, f.abort.signal, () => true)).resolves.toMatchObject({
      historyVersion: page?.historyVersion,
    })
    expect(snapshot.mock.calls).toEqual([[256, 478]])
    const oversized = createUserMessage({ content: [{ type: 'text', text: 'x'.repeat(256 * 1024) }], source: { kind: 'user' } })
    f.session.append('user/message', oversized, { surfaceOp: 'append' })
    const latest = { address: f.address, remoteHistoryPageVersion: 4 } as const
    await expect(f.history.relayEvents(latest, f.abort.signal, () => true)).resolves.toBeUndefined()
  })

  it('reads at the observed log end when throughSeq is omitted', async () => {
    const f = await fixture()
    f.session.append('turn/start', { turn: 1 })
    f.session.append('assistant/message', {
      turn: 1, step: 1,
      message: createMessage({ role: 'assistant', content: [{ type: 'text', text: 'latest' }], source: { kind: 'model', provider: 'p', model: 'm' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    const page = await f.history.events({ address: f.address }, f.abort.signal)
    expect(page.cursor).toBe(f.session.seq - 1)
    expect(page.records.at(-1)?.event.seq).toBe(f.session.seq - 1)
  })

  it('keeps the append copy a model-facing replacement shadowed', async () => {
    const f = await fixture()
    f.session.append('turn/start', { turn: 1 })
    const replaced = f.session.append('assistant/message', {
      turn: 1, step: 1,
      message: createMessage({ role: 'assistant', content: [{ type: 'text', text: 'visible' }], source: { kind: 'model', provider: 'p', model: 'm' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    // Compaction rewrites the model-facing surface with a replacement that shadows the original;
    // the human-readable transcript keeps the shadowed append copy.
    const replacement = f.session.append('user/message', createMessage({
      role: 'user', content: [{ type: 'text', text: 'compacted' }], source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: replaced.seq, endSeq: replaced.seq }, sourceEventSeqs: [replaced.seq] })
    const output = await f.history.assistantOutput(f.session.id, -1, replacement.seq, 5, f.abort.signal)
    expect(output.records.map(record => record.event.seq)).toEqual([replaced.seq])
  })

  it('releases the opening Observation when activation has nothing to promote', async () => {
    const f = await fixture()
    const source = await f.ctx.sessionQuery.observeSession(f.session.id)
    const dispose = vi.fn(() => { source[Symbol.dispose]() })
    vi.spyOn(f.ctx.sessionQuery, 'observeSession').mockResolvedValue({ ...source, [Symbol.dispose]: dispose })
    const stream = f.web.follow({ address: f.address, activate: true }, f.abort.signal)[Symbol.asyncIterator]()
    await stream.next()
    f.abort.abort()
    await stream.next()
    expect(dispose).toHaveBeenCalled()
  })

  it('releases an acquired Observation when caller cancellation wins its return', async () => {
    const f = await fixture()
    const source = await f.ctx.sessionQuery.observeSession(f.session.id)
    const dispose = vi.fn(() => { source[Symbol.dispose]() })
    vi.spyOn(f.ctx.sessionQuery, 'observeSession').mockImplementation(async () => {
      f.abort.abort()
      return { ...source, [Symbol.dispose]: dispose }
    })
    await expect(f.history.usingObservation({ sessionId: f.session.id, projection: false }, f.abort.signal)).rejects.toBeDefined()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('maps a non-Error query cancellation to a cancelled Remote error', async () => {
    const f = await fixture()
    // A cross-realm or opaque source may reject with the code alone; the message falls back.
    vi.spyOn(f.ctx.sessionQuery, 'observeSession').mockRejectedValue({ code: 'SESSION_QUERY_ABORTED' })
    await expect(f.history.events({ address: f.address }, f.abort.signal)).rejects.toMatchObject({
      code: 'gateway/cancelled', message: 'Session read was cancelled',
    })
  })

  it('maps missing subagent Follow reads through the Address error', async () => {
    const f = await fixture()
    const stream = f.web.follow({ address: {
      kind: 'subagent', parentSessionId: f.session.id, childSessionId: brandString<SessionId>('missing-child'), mode: 'continuable',
    } }, f.abort.signal)[Symbol.asyncIterator]()
    await expect(stream.next()).rejects.toMatchObject({ code: 'subagent/not-found' })
  })

  it('does not promote a live Session when activation was requested', async () => {
    const f = await fixture()
    const promote = vi.fn()
    const web = new WebController(f.ctx, f.history, promote)
    const stream = web.follow({ address: f.address, activate: true }, f.abort.signal)[Symbol.asyncIterator]()
    expect(await stream.next()).toMatchObject({ value: { type: 'snapshot' } })
    const pending = stream.next()
    f.abort.abort()
    expect(await pending).toMatchObject({ done: true })
    expect(promote).not.toHaveBeenCalled()
  })
})
