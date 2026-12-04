import { Context } from '@deepseek-ai/cordis'
import { Peer } from '@deepseek-ai/dsh-client-connection/src/peer.ts'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HistoryController } from '../src/history/controller.ts'
import { WebController } from '../src/web/controller.ts'
import { installSessionReadTestServices } from './test-remote.ts'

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
  installSessionReadTestServices(ctx)
  const history = new HistoryController(ctx)
  const web = new WebController(ctx, history, (observation) => { observation[Symbol.dispose]() })
  const session = ctx.sessions.create(SessionId('history-target'), { meta: { cwd: '/history-test' } })
  const abort = new AbortController()
  aborters.push(abort)
  const address = { kind: 'session' as const, sessionId: session.id }
  return { ctx, history, web, session, abort, address }
}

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
    expect(current(f.session.id)).toBeUndefined()
    expect((await f.history.events(request, f.abort.signal, other)).historyVersion).toBeUndefined()
    expect((await f.history.events({ ...request, historyRouteEpoch: 'relay' }, f.abort.signal, peer)).historyVersion).toBeUndefined()
    expect((await f.history.events({ address: f.address }, f.abort.signal, peer)).historyVersion).toBeUndefined()

    const stream = f.web.follow(request, f.abort.signal, peer)[Symbol.asyncIterator]()
    const opening = await stream.next()
    const version = opening.value?.type === 'snapshot' ? opening.value.historyVersion : undefined
    expect(version).toEqual(expect.any(String))
    expect(current(f.session.id)).toEqual({ version, cursor: first.seq, liveCursor: first.seq })
    expect(current(f.session.id, { startSeq: 0, endSeq: 1 })).toMatchObject({
      version, cursor: first.seq, header: f.session.header, records: [{ type: 'event', event: first }],
    })
    expect(current(f.session.id, { startSeq: 0, endSeq: 2 })).toBeUndefined()
    expect(current(f.session.id, { startSeq: 1, endSeq: 1 })).toBeUndefined()
    const ordinary = f.session.append('turn/start', { turn: 1 })
    expect(current(f.session.id)).toEqual({ version, cursor: first.seq, liveCursor: ordinary.seq })
    expect(await f.history.events(request, f.abort.signal, peer)).toMatchObject({ historyVersion: version, cursor: ordinary.seq })
    expect(revoked).not.toHaveBeenCalled()

    let duringAppend: ReturnType<typeof current>
    sampleDuringAppend = () => { duringAppend = current(f.session.id) }
    const marker = f.session.append('user/message', createUserMessage({ content: text, source: { kind: 'dsh-rewind' } }), {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq }, sourceEventSeqs: [first.seq],
    })
    expect(duringAppend).toBeUndefined()
    expect(current(f.session.id)).toBeUndefined()
    expect(revoked).toHaveBeenCalledExactlyOnceWith(f.session.id)
    expect((await f.history.events({ ...request, throughSeq: ordinary.seq }, f.abort.signal, peer)).historyVersion).toBeUndefined()
    const fresh = await f.history.events(request, f.abort.signal, peer)
    expect(fresh.historyVersion).toEqual(expect.any(String))
    expect(fresh.historyVersion).not.toBe(version)
    expect(current(f.session.id)).toEqual({ version: fresh.historyVersion, cursor: marker.seq, liveCursor: marker.seq })
    await stream.return?.()
  })

  it('attests private relay pages only while their authorization and rewind cut are current', async () => {
    const f = await fixture()
    const text = [{ type: 'text' as const, text: 'original' }]
    const first = f.session.append('user/message', createUserMessage({ content: text, source: { kind: 'user' } }), { surfaceOp: 'append' })
    const request = { address: f.address, verifiedHistoryWindow: true, remoteHistoryPageVersion: 4 } as const
    const authorized = vi.fn(() => true)
    const page = await f.history.relayEvents(request, f.abort.signal, authorized)
    expect(page).toMatchObject({ historyVersion: expect.any(String), cursor: first.seq })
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
    expect(fresh).toMatchObject({ historyVersion: expect.any(String), cursor: marker.seq })
    expect(fresh?.historyVersion).not.toBe(page?.historyVersion)
  })

  it('bounds an attested relay response to one aligned sequence page and the encoded byte budget', async () => {
    const f = await fixture()
    for (let turn = 1; turn <= 513; turn++) f.session.append('turn/start', { turn })
    const request = { address: f.address, throughSeq: 512, beforeSeq: 500, maxMessages: 1, remoteHistoryPageVersion: 4 } as const
    const page = await f.history.relayEvents(request, f.abort.signal, () => true)
    expect(page).toMatchObject({ historyVersion: expect.any(String), cursor: 512, hasMore: true })
    const records = page !== undefined && 'records' in page ? page.records : undefined
    expect(records).toHaveLength(244)
    expect(records?.[0]?.event.seq).toBe(256)
    expect(records?.at(-1)?.event.seq).toBe(499)
    const snapshot = vi.spyOn(f.session, 'snapshotEvents')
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
      kind: 'subagent', parentSessionId: f.session.id, childSessionId: SessionId('missing-child'), mode: 'continuable',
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
