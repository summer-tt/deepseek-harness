import { Context } from '@deepseek-ai/cordis'
import { Peer } from '@deepseek-ai/dsh-client-connection/src/peer.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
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
  await installSessionReadTestServices(ctx)
  const history = new HistoryController(ctx)
  const web = new WebController(ctx, history, (observation) => { observation[Symbol.dispose]() })
  const session = await createLiveSession(ctx, { id: SessionId('opening-target'), meta: { cwd: '/opening-test' } })
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const revoked = vi.fn()
  history.registerDesktopHistory(peer, revoked)
  const abort = new AbortController()
  aborters.push(abort)
  const address = { kind: 'session' as const, sessionId: session.id }
  return { ctx, history, web, session, peer, revoked, abort, address }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'fixture/first': { n: number }
    'fixture/middle': { n: number }
    'fixture/last': { n: number }
    'fixture/source': Record<string, never>
    'fixture/new': { n?: number; i?: number }
    'fixture/large': { text: string }
    'fixture/racing-append': { n: number }
    'fixture/tail': { seq: number }
    'fixture/appended': { n: number }
  }
}

function seed(session: Session): void {
  session.append('fixture/first', { n: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'one' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('fixture/middle', { n: 2 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'two' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('fixture/last', { n: 3 })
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

describe('Web incremental opening', () => {
  const base = { browserHistoryVersion: true, verifiedHistoryWindow: true, assistantStream: true } as const

  async function verifiedBrowser() {
    const f = await fixture()
    const browserPeer = new Peer(f.ctx, { principal: { kind: 'owner' } })
    f.ctx.provide('connection', { isBrowserPeer: (peer: Peer) => peer === browserPeer && !peer.signal.aborted } as never)
    return { ...f, peer: browserPeer }
  }

  async function browserFixture(maxMessages?: number) {
    const browser = await verifiedBrowser()
    seed(browser.session)
    const request = maxMessages === undefined ? base : { ...base, maxMessages }
    return holdWindow(browser, request)
  }

  async function holdWindow(browser: Awaited<ReturnType<typeof verifiedBrowser>>, request: Omit<SessionFollowRequest, 'address'>) {
    const first = await opening(browser, request)
    const historyWindowStart = first.records[0]?.event.seq
    if (!first.historyVersion || historyWindowStart === undefined) throw new Error('expected a verified browser opening')
    const offer = { ...request, historyWindowStart, knownHistoryVersion: first.historyVersion, knownHistoryEndSeq: first.cursor + 1 }
    return { browser, request, offer, first }
  }

  async function turnWindowWithEarlierSource(maxMessages: number) {
    const browser = await verifiedBrowser()
    const { session } = browser
    session.append('fixture/source', {})
    const source = SessionSeq(0)
    for (const turn of [1, 2]) {
      session.append('turn/start', { turn })
      for (let i = 0; i < 25; i++) {
        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: `input ${turn}/${i}` }], source: { kind: 'user' },
        }), { surfaceOp: 'append', ...(turn === 1 && i === 0 ? { sourceEventSeqs: [source] } : {}) })
      }
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const held = await holdWindow(browser, { ...base, maxMessages, turnWindow: { minMessages: 50, minTurns: 2 } })
    expect(held.first.records[0]?.event).toMatchObject({ type: 'turn/start', seq: 1 })
    expect(held.first.records[1]?.event).toMatchObject({ type: 'user/message', sourceEventSeqs: [source] })
    expect(held.first.hasMore).toBe(true)
    return held
  }

  it.each([0, 1])('reopens a turn window citing an earlier source with only the overlap and %i new events', async (added) => {
    const { browser, offer, first } = await turnWindowWithEarlierSource(500)
    if (added) browser.session.append('fixture/new', {})
    const delta = await opening(browser, offer)
    expect(delta.records.map(record => record.event.seq)).toEqual(added ? [first.cursor, first.cursor + 1] : [first.cursor])
    expect(delta.records[0]).toEqual(first.records.at(-1))
    expect(delta).toMatchObject({
      historyVersion: first.historyVersion, knownHistoryEndSeq: first.cursor + 1, cursor: first.cursor + added, hasMore: true,
    })
  })

  it('falls back when an append makes the cited message the cutoff and brings its earlier source into the page', async () => {
    const { browser, request, offer } = await turnWindowWithEarlierSource(51)
    browser.session.append('turn/start', { turn: 3 })
    browser.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'next' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const reply = await opening(browser, offer)
    expect(reply).not.toHaveProperty('knownHistoryEndSeq')
    expect(reply.records[0]?.event).toMatchObject({ type: 'fixture/source', seq: 0 })
    expect(reply.hasMore).toBe(false)
    expect(reply).toEqual(await opening(browser, request))
  })

  it.each([0, 2])('reads only the overlap and %i appended events, retaining the current metadata', async (added) => {
    const { browser, offer } = await browserFixture()
    for (let i = 0; i < added; i++) browser.session.append('fixture/new', { i })
    const full = await opening(browser, base)
    const reads = vi.spyOn(browser.session, 'readEvents')
    const delta = await opening(browser, offer)
    expect.soft(reads.mock.calls.some(([start]) => (start ?? 0) < offer.knownHistoryEndSeq - 1)).toBe(false)
    expect(delta).toEqual({
      ...full, knownHistoryEndSeq: offer.knownHistoryEndSeq, hasMore: true,
      records: full.records.slice(offer.knownHistoryEndSeq - 1),
    })
  })

  it.each(['local', 'authorized v4 relay'])('reads a nonzero window through the first unseen append via %s', async (route) => {
    const { browser } = await browserFixture()
    const relay = route !== 'local'
    const request = relay ? { maxMessages: 1, assistantStream: true, remoteHistoryPageVersion: 4 } as const : { ...base, maxMessages: 1 }
    const read = async (hint: {
      historyWindowStart?: number
      knownHistoryVersion?: string
      knownHistoryEndSeq?: number
    } = {}, authorized = true) => {
      const stream = browser.web.follow({ ...request, address: browser.address, ...hint }, browser.abort.signal,
        relay ? undefined : browser.peer, relay ? () => authorized : undefined)[Symbol.asyncIterator]()
      try {
        const frame = await stream.next()
        if (frame.done || frame.value.type !== 'snapshot') throw new Error('expected a follow snapshot')
        return frame.value
      } finally { await stream.return?.() }
    }
    const held = await read()
    expect(held.records.map(item => item.event.seq)).toEqual([3, 4])
    if (!held.historyVersion) throw new Error('expected a verified history version')
    const hint = { historyWindowStart: 3, knownHistoryVersion: held.historyVersion, knownHistoryEndSeq: 5 }
    browser.session.append('fixture/new', { n: 4 })
    const reads = vi.spyOn(browser.session, 'readEvents')
    const delta = await read(hint)
    expect.soft(reads.mock.calls.some(([start]) => (start ?? 0) < 4)).toBe(false)
    expect(delta).toMatchObject({ historyVersion: held.historyVersion, knownHistoryEndSeq: 5, hasMore: true, cursor: 5 })
    expect(delta.records.map(item => item.event.seq)).toEqual([4, 5])
    if (relay) expect(await read(hint, false)).toEqual(await read({}, false))
  })

  it('keeps the complete opening when the browser offer is incomplete, stale or outside the live cut', async () => {
    const { browser, offer } = await browserFixture()
    const full = await opening(browser, base)
    const { knownHistoryVersion, knownHistoryEndSeq, historyWindowStart } = offer
    for (const request of [
      { ...base, knownHistoryVersion, historyWindowStart },
      { ...base, knownHistoryEndSeq, historyWindowStart },
      { ...base, knownHistoryVersion, knownHistoryEndSeq },
      { ...offer, knownHistoryVersion: 'another-version' },
      { ...offer, historyWindowStart: 1 },
      ...[-1, 0, 1, 3.5, knownHistoryEndSeq + 1, Number.MAX_SAFE_INTEGER + 1].map(end => ({ ...offer, knownHistoryEndSeq: end })),
    ]) expect(await opening(browser, request)).toEqual(full)
    expect(await opening(browser, offer, false)).toEqual(await opening(browser, base, false))
    const unverified = { ...offer, historyRouteEpoch: 'remote' }
    expect(await opening(browser, unverified)).toEqual(await opening(browser, { ...base, historyRouteEpoch: 'remote' }))
  })

  it.each(['new message', 'wider message window', '257 new events'])(
    'falls back when the previous overlap no longer fits the opening policy (%s)', async (change) => {
      const { browser, offer } = await browserFixture(1)
      expect(offer).toMatchObject({ historyWindowStart: 3, knownHistoryEndSeq: 5 })
      if (change === 'new message') {
        browser.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'third message' }], source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      } else if (change === '257 new events') {
        for (let i = 0; i < 257; i++) browser.session.append('fixture/new', { i })
      }
      const maxMessages = change === 'wider message window' ? 2 : 1
      const reply = await opening(browser, { ...offer, maxMessages })
      expect(reply).not.toHaveProperty('knownHistoryEndSeq')
      expect(reply).toEqual(await opening(browser, { ...base, historyWindowStart: 3, maxMessages }))
    },
  )

  it('falls back to a complete opening for an overlap larger than 512 KiB', async () => {
    const { browser, offer } = await browserFixture()
    browser.session.append('fixture/large', { text: '界'.repeat(180_000) })
    const held = await opening(browser, base)
    browser.session.append('fixture/new', { n: 6 })
    const full = await opening(browser, base)
    const request = { ...offer, knownHistoryEndSeq: held.cursor + 1 }
    expect(await opening(browser, request)).toEqual(full)
  })

  it('sends the complete authoritative opening after a rewind even with a known prefix', async () => {
    const { browser, offer } = await browserFixture()
    browser.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'revised' }], source: { kind: 'dsh-rewind' },
    }), {
      surfaceOp: { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(3) },
      sourceEventSeqs: [SessionSeq(1), SessionSeq(3)],
    })
    const full = await opening(browser, { ...base, knownHistoryVersion: offer.knownHistoryVersion })
    expect(full.historyVersion).not.toBe(offer.knownHistoryVersion)
    expect(full.records).toHaveLength(6)
    expect(await opening(browser, offer)).toEqual(full)
  })
})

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
      f.session.append('fixture/racing-append', { n: 4 })
      return observation
    })
    const next = await opening(f, { ...base, desktopHistoryOpening: {
      historyVersion: first.historyVersion as string, startSeq: 0, endSeq: 5,
    } })
    expect(next).toEqual(first)
    expect(await f.history.registerDesktopHistory(f.peer, f.revoked)(f.session.id)).toMatchObject({ cursor: 4, liveCursor: 5 })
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
      const request = { ...base, desktopHistoryOpening: value } as Omit<SessionFollowRequest, 'address'>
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

    const zenSession = await createLiveSession(f.ctx, { id: SessionId('zr~deadbeef~zen-target'), meta: { cwd: '/zen' } })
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
    for (let seq = 5; seq < 513; seq++) f.session.append('fixture/tail', { seq })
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
    f.session.append('fixture/large', { text: '界'.repeat(180_000) })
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
    f.session.append('fixture/appended', { n: 3 })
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
