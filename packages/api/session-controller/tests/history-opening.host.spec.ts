import { Context } from '@deepseek-ai/cordis'
import { Peer } from '@deepseek-ai/dsh-client-connection/src/peer.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HistoryController } from '../src/history/controller.ts'
import { WebController } from '../src/web/controller.ts'
import type { SessionFollowFrame, SessionFollowRequest } from '../src/types.ts'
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
  const session = ctx.sessions.create(SessionId('opening-target'), { meta: { cwd: '/opening-test' } })
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const revoked = vi.fn()
  history.registerDesktopHistory(peer, revoked)
  const abort = new AbortController()
  aborters.push(abort)
  const address = { kind: 'session' as const, sessionId: session.id }
  return { ctx, history, web, session, peer, revoked, abort, address }
}

function append(session: Session, type: string, data: unknown, options?: unknown): void {
  (session.append as unknown as (eventType: string, eventData: unknown, eventOptions?: unknown) => unknown)(
    type, data, options,
  )
}

function seed(session: Session): void {
  append(session, 'fixture/first', { n: 1 })
  append(session, 'user/message', createUserMessage({
    content: [{ type: 'text', text: 'one' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  append(session, 'fixture/middle', { n: 2 })
  append(session, 'user/message', createUserMessage({
    content: [{ type: 'text', text: 'two' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  append(session, 'fixture/last', { n: 3 })
}

/** Read one opening snapshot and release its stream. */
async function opening(
  f: Awaited<ReturnType<typeof fixture>>,
  request: Omit<SessionFollowRequest, 'address'>,
  withPeer = true,
): Promise<Extract<SessionFollowFrame, { type: 'snapshot' }>> {
  const stream = f.web.follow({ address: f.address, ...request }, f.abort.signal, withPeer ? f.peer : undefined)
    [Symbol.asyncIterator]()
  try {
    const frame = await stream.next()
    if (frame.done || frame.value.type !== 'snapshot') throw new Error('expected an opening snapshot')
    return frame.value
  } finally {
    await stream.return?.()
  }
}

describe('Desktop opening acknowledgement', () => {
  it('acknowledges the exact held range and keeps every computed field', async () => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true, assistantStream: true }
    const ordinary = await opening(f, base)
    const version = ordinary.historyVersion
    expect(version).toEqual(expect.any(String))
    expect(ordinary.records.map(record => record.event.seq)).toEqual([0, 1, 2, 3, 4])
    expect(ordinary.cursor).toBe(4)

    const acknowledged = await opening(f, {
      ...base,
      desktopHistoryOpening: { historyVersion: version as string, startSeq: 0, endSeq: 5 },
    })
    expect(acknowledged.records).toEqual([])
    expect(acknowledged.desktopHistoryOpening).toEqual({ historyVersion: version, startSeq: 0, endSeq: 5 })
    expect(acknowledged.cursor).toBe(ordinary.cursor)
    expect(acknowledged.hasMore).toBe(ordinary.hasMore)
    expect(acknowledged.historyVersion).toBe(version)
    expect(acknowledged.header).toEqual(ordinary.header)
    expect(acknowledged.projections).toEqual(ordinary.projections)
    expect(acknowledged.assistantStream).toEqual(ordinary.assistantStream)
  })

  it('acknowledges an exact shared opening only through the authorized relay service', async () => {
    const f = await fixture()
    seed(f.session)
    const request = { address: f.address, assistantStream: true } satisfies SessionFollowRequest
    const initial = f.web.follow(request, f.abort.signal, undefined, () => true)[Symbol.asyncIterator]()
    const first = await initial.next()
    await initial.return?.()
    if (first.done || first.value.type !== 'snapshot' || first.value.historyVersion === undefined) throw new Error('missing relay version')
    const hint = { historyVersion: first.value.historyVersion, startSeq: 0, endSeq: 5 }
    const read = async (authorized: boolean) => {
      const stream = f.web.follow({ ...request, desktopHistoryOpening: hint }, f.abort.signal, undefined, () => authorized)
        [Symbol.asyncIterator]()
      try {
        const frame = await stream.next()
        if (frame.done || frame.value.type !== 'snapshot') throw new Error('missing relay opening')
        return frame.value
      } finally { await stream.return?.() }
    }
    await expect(read(true)).resolves.toMatchObject({ desktopHistoryOpening: hint, records: [] })
    const unavailable = await read(false)
    expect(unavailable.desktopHistoryOpening).toBeUndefined()
    expect(unavailable.records).toHaveLength(5)
  })

  it('keeps an ordinary snapshot when the live cut advances after acquiring its observation', async () => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true }
    const first = await opening(f, base)
    const ordinaryRead = f.ctx.sessionQuery.observeSession.bind(f.ctx.sessionQuery)
    vi.spyOn(f.ctx.sessionQuery, 'observeSession').mockImplementationOnce(async (...args) => {
      const observation = await ordinaryRead(...args)
      append(f.session, 'fixture/racing-append', { n: 4 })
      return observation
    })
    const next = await opening(f, { ...base, desktopHistoryOpening: {
      historyVersion: first.historyVersion as string, startSeq: 0, endSeq: 5,
    } })
    expect(next).toEqual(first)
    expect(f.history.registerDesktopHistory(f.peer, f.revoked)(f.session.id)).toMatchObject({ cursor: 4, liveCursor: 5 })
  })

  it('keeps the ordinary opening when the claim differs in any way', async () => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true }
    const ordinary = await opening(f, base)
    const version = ordinary.historyVersion as string
    const claims = [
      { historyVersion: version, startSeq: 1, endSeq: 5 },
      { historyVersion: version, startSeq: 0, endSeq: 4 },
      { historyVersion: version, startSeq: 0, endSeq: 6 },
      { historyVersion: 'another-version', startSeq: 0, endSeq: 5 },
    ] as const
    for (const desktopHistoryOpening of claims) {
      const page = await opening(f, { ...base, desktopHistoryOpening })
      expect(page).toEqual(ordinary)
    }
  })

  it.each([
    ['a partial range', { startSeq: 2, endSeq: 5 }],
    ['an empty range', { startSeq: 4, endSeq: 4 }],
    ['a reversed range', { startSeq: 5, endSeq: 0 }],
    ['a negative start', { startSeq: -1, endSeq: 5 }],
    ['a fractional bound', { startSeq: 0.5, endSeq: 5 }],
    ['an unsafe bound', { startSeq: 0, endSeq: Number.MAX_SAFE_INTEGER + 1 }],
  ] as const)('ignores %s without failing the opening', async (_name, partial) => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true }
    const ordinary = await opening(f, base)
    const version = ordinary.historyVersion as string
    expect(await opening(f, { ...base, desktopHistoryOpening: { historyVersion: version, ...partial } })).toEqual(ordinary)
  })

  it('ignores a malformed claim value without failing the opening', async () => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true }
    const ordinary = await opening(f, base)
    const values: unknown[] = [
      undefined, null, 'range', 7, [], {},
      { historyVersion: '', startSeq: 0, endSeq: 5 },
      { historyVersion: 5, startSeq: 0, endSeq: 5 },
      { historyVersion: 'x'.repeat(257), startSeq: 0, endSeq: 5 },
      { historyVersion: 'v', startSeq: '0', endSeq: 5 },
    ]
    for (const value of values) {
      const request = { ...base, desktopHistoryOpening: value } as unknown as SessionFollowRequest
      expect(await opening(f, request)).toEqual(ordinary)
    }
  })

  it('never acknowledges without an authorized local Desktop peer', async () => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true }
    const ordinary = await opening(f, base, false)
    expect(ordinary.historyVersion).toBeUndefined()
    const claimed = await opening(f, {
      ...base, desktopHistoryOpening: { historyVersion: 'any', startSeq: 0, endSeq: 5 },
    }, false)
    expect(claimed).toEqual(ordinary)
    expect(claimed.records).toHaveLength(5)
  })

  it('never acknowledges through a relay route or for a Zen Session identity', async () => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = {
      localHistoryVersion: true, verifiedHistoryWindow: true, historyRouteEpoch: 'relay-epoch',
    }
    const ordinary = await opening(f, base)
    expect(ordinary.historyVersion).toBeUndefined()
    expect(await opening(f, {
      ...base, desktopHistoryOpening: { historyVersion: 'any', startSeq: 0, endSeq: 5 },
    })).toEqual(ordinary)

    const zenSession = f.ctx.sessions.create(SessionId('zr~deadbeef~zen-target'), { meta: { cwd: '/zen' } })
    seed(zenSession)
    const zenStream = f.web.follow({
      address: { kind: 'session', sessionId: zenSession.id },
      localHistoryVersion: true,
      verifiedHistoryWindow: true,
      desktopHistoryOpening: { historyVersion: 'any', startSeq: 0, endSeq: 5 },
    }, f.abort.signal, f.peer)[Symbol.asyncIterator]()
    try {
      const frame = await zenStream.next()
      if (frame.done || frame.value.type !== 'snapshot') throw new Error('expected an opening snapshot')
      expect(frame.value.records).toHaveLength(5)
      expect(frame.value.historyVersion).toBeUndefined()
      expect(frame.value.desktopHistoryOpening).toBeUndefined()
    } finally {
      await zenStream.return?.()
    }
  })

  it('acknowledges only the range the ordinary opening would send for this request', async () => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true, maxMessages: 1 }
    const ordinary = await opening(f, base)
    const start = ordinary.records[0]?.event.seq as number
    const end = ordinary.cursor + 1
    expect(start).toBe(3)
    expect(end).toBe(5)
    const acked = await opening(f, { ...base, desktopHistoryOpening: {
      historyVersion: ordinary.historyVersion as string, startSeq: start, endSeq: end,
    } })
    expect(acked).toMatchObject({ records: [], cursor: 4, hasMore: true })

    // A wider claim naming bytes the ordinary opening does not send is not an acknowledgement.
    const wider = await opening(f, { ...base, desktopHistoryOpening: {
      historyVersion: ordinary.historyVersion as string, startSeq: 0, endSeq: end,
    } })
    expect(wider).toEqual(ordinary)
  })

  it('keeps an ordinary opening larger than the warm record budget', async () => {
    const f = await fixture()
    seed(f.session)
    for (let seq = 5; seq < 513; seq++) append(f.session, 'fixture/tail', { seq })
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true }
    const ordinary = await opening(f, base)
    expect(ordinary.records).toHaveLength(513)
    expect(await opening(f, { ...base, desktopHistoryOpening: {
      historyVersion: ordinary.historyVersion as string, startSeq: 0, endSeq: 513,
    } })).toEqual(ordinary)
  })

  it('keeps an ordinary opening larger than the warm application byte budget', async () => {
    const f = await fixture()
    seed(f.session)
    append(f.session, 'fixture/large', { text: '界'.repeat(180_000) })
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true }
    const ordinary = await opening(f, base)
    expect(ordinary.records).toHaveLength(6)
    expect(await opening(f, { ...base, desktopHistoryOpening: {
      historyVersion: ordinary.historyVersion as string, startSeq: 0, endSeq: 6,
    } })).toEqual(ordinary)
  })

  it('drops the acknowledgement once a rewind marker replaces the held generation', async () => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true }
    const first = await opening(f, base)
    const version = first.historyVersion as string
    const claim = { historyVersion: version, startSeq: 0, endSeq: first.cursor + 1 }
    expect((await opening(f, { ...base, desktopHistoryOpening: claim })).records).toEqual([])

    const text = [{ type: 'text' as const, text: 'rewritten' }]
    f.session.append('user/message', createUserMessage({ content: text, source: { kind: 'dsh-rewind' } }), {
      surfaceOp: { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(3) },
      sourceEventSeqs: [SessionSeq(1), SessionSeq(3)],
    })
    const stale = await opening(f, { ...base, desktopHistoryOpening: claim })
    expect(stale.historyVersion).not.toBe(version)
    expect(stale.desktopHistoryOpening).toBeUndefined()
    expect(stale.records.length).toBeGreaterThan(0)
    // The authoritative normal opening still covers pre-marker history plus the marker itself.
    expect(stale.records.map(record => record.event.seq)).toEqual([0, 1, 2, 3, 4, 5])

    const current = { historyVersion: stale.historyVersion as string, startSeq: 0, endSeq: stale.cursor + 1 }
    expect((await opening(f, { ...base, desktopHistoryOpening: current })).records).toEqual([])
  })

  it('does not acknowledge across an incremental append after the held opening', async () => {
    const f = await fixture()
    seed(f.session)
    const base: Omit<SessionFollowRequest, 'address'> = { localHistoryVersion: true, verifiedHistoryWindow: true }
    const first = await opening(f, base)
    const claim = { historyVersion: first.historyVersion as string, startSeq: 0, endSeq: first.cursor + 1 }
    append(f.session, 'fixture/appended', { n: 3 })
    const moved = await opening(f, { ...base, desktopHistoryOpening: claim })
    expect(moved.cursor).toBe(first.cursor + 1)
    expect(moved.desktopHistoryOpening).toBeUndefined()
    expect(moved.records.map(record => record.event.seq)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('leaves the opening of a request without a claim byte-for-byte unchanged', async () => {
    const f = await fixture()
    seed(f.session)
    const ordinary = await opening(f, { localHistoryVersion: true, verifiedHistoryWindow: true })
    expect('desktopHistoryOpening' in ordinary).toBe(false)
    expect(ordinary.records).toHaveLength(5)
  })
})
