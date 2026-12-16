/**
 * Which existing read can hand one bounded exact target window to a viewer.
 *
 * The two candidate paths are the ordinary `session/page` read every viewer
 * already has, and the private Desktop receipt read. These tests pin what each
 * one really does about the target offset, the sequence window, the byte
 * budget and an oversized record, so a later deep-anchor candidate builds on
 * measured behaviour instead of an assumption.
 */
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { Peer } from '@deepseek-ai/dsh-client-connection/src/peer.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HistoryController } from '../src/history/controller.ts'
import { WebController } from '../src/web/controller.ts'
import type { SessionFollowFrame, SessionFollowRequest, SessionHistoryRecord } from '../src/types.ts'
import { installSessionReadTestServices } from './test-remote.ts'

const roots: Context[] = []
const aborters: AbortController[] = []
afterEach(async () => {
  for (const abort of aborters.splice(0)) abort.abort()
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
})

async function fixture(cwd = '/range-test') {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  await installSessionReadTestServices(ctx)
  const history = new HistoryController(ctx)
  const web = new WebController(ctx, history, (observation) => { observation[Symbol.dispose]() })
  const session = await createLiveSession(ctx, { id: SessionId('range-target'), meta: { cwd } })
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const revoked = vi.fn()
  const current = history.registerDesktopHistory(peer, revoked)
  const abort = new AbortController()
  aborters.push(abort)
  const address = { kind: 'session' as const, sessionId: session.id }
  return { ctx, history, web, session, peer, revoked, current, abort, address }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'fixture/range': { n: number }
  }
}

function filler(session: Session, n: number): void {
  session.append('fixture/range', { n })
}

/** Append a user message carrying `text`. */
function message(session: Session, text: string): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

/** Seed `count` filler events followed by one message event. */
function seed(session: Session, count: number): void {
  for (let n = 0; n < count; n++) filler(session, n)
  message(session, 'tail')
}

/** Read one opening snapshot and release its stream. */
async function opening(
  f: Awaited<ReturnType<typeof fixture>>,
  request: Omit<SessionFollowRequest, 'address'>,
): Promise<Extract<SessionFollowFrame, { type: 'snapshot' }>> {
  const stream = f.web.follow({ address: f.address, ...request }, f.abort.signal, f.peer)[Symbol.asyncIterator]()
  try {
    const frame = await stream.next()
    if (frame.done || frame.value.type !== 'snapshot') throw new Error('expected an opening snapshot')
    return frame.value
  } finally {
    await stream.return?.()
  }
}

/** Attest one exact Desktop receipt, which every private range read requires. */
async function attested(f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const page = await opening(f, { localHistoryVersion: true, verifiedHistoryWindow: true, maxMessages: 1 })
  if (page.historyVersion === undefined) throw new Error('expected an attested history version')
  return page.historyVersion
}

const seqs = (records: readonly SessionHistoryRecord[]): number[] => records.map(record => record.event.seq)

describe('private Desktop receipt range', () => {
  it('reads exactly the requested target window and never expands from the tail', async () => {
    const f = await fixture()
    seed(f.session, 900)
    const version = await attested(f)
    const slice = vi.spyOn(f.session, 'readEvents')
    const receipt = await f.current(f.session.id, { startSeq: 400, endSeq: 402 })
    expect(receipt).toMatchObject({ version })
    expect(seqs(receipt?.records ?? [])).toEqual([400, 401])
    // The target window is the whole read: nothing is copied between the tail and the target.
    expect(slice).toHaveBeenCalledExactlyOnceWith(400, 402)
  })

  it.each(['rewind', 'peer disposal'])('withholds a pending private read after %s', async (change) => {
    const f = await fixture()
    message(f.session, 'original')
    await attested(f)
    const held = Promise.withResolvers<undefined>()
    const entered = Promise.withResolvers<undefined>()
    const read = f.session.readEvents.bind(f.session)
    vi.spyOn(f.session, 'readEvents').mockImplementationOnce(async (...args) => {
      const events = await read(...args)
      entered.resolve(undefined)
      await held.promise
      return events
    })
    const pending = f.current(f.session.id, { startSeq: 0, endSeq: 1 })
    await entered.promise
    try {
      if (change === 'rewind') {
        const seq = SessionSeq(0)
        f.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'replacement' }], source: { kind: 'dsh-rewind' },
        }), { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
      } else {
        await f.peer.dispose()
      }
    } finally {
      held.resolve(undefined)
    }
    expect(await pending).toBeUndefined()
  })

  it('accepts a 256-seq window and refuses the 257th offset', async () => {
    const f = await fixture()
    seed(f.session, 900)
    await attested(f)
    expect((await f.current(f.session.id, { startSeq: 100, endSeq: 356 }))?.records).toHaveLength(256)
    expect(await f.current(f.session.id, { startSeq: 100, endSeq: 357 })).toBeUndefined()
  })

  it('refuses a target window on an invalid boundary or past the attested cut', async () => {
    const f = await fixture()
    seed(f.session, 40)
    await attested(f)
    const cut = f.session.seq - 1
    expect(await f.current(f.session.id, { startSeq: 5, endSeq: 5 })).toBeUndefined()
    expect(await f.current(f.session.id, { startSeq: 6, endSeq: 5 })).toBeUndefined()
    expect(await f.current(f.session.id, { startSeq: -1, endSeq: 5 })).toBeUndefined()
    expect(await f.current(f.session.id, { startSeq: 0, endSeq: cut + 2 })).toBeUndefined()
    expect(await f.current(f.session.id, { startSeq: 0.5, endSeq: 5 })).toBeUndefined()
  })

  it('refuses a window whose encoded records exceed the byte budget', async () => {
    const f = await fixture()
    seed(f.session, 10)
    message(f.session, 'x'.repeat(300 * 1024))
    await attested(f)
    const huge = f.session.seq - 1
    expect(await f.current(f.session.id, { startSeq: huge, endSeq: huge + 1 })).toBeUndefined()
    // The neighbours of that record stay readable, so the refusal is per window and not a stuck receipt.
    expect((await f.current(f.session.id, { startSeq: 0, endSeq: 1 }))?.records).toHaveLength(1)
  })

  it('stays unavailable before any read attested the current generation', async () => {
    const f = await fixture()
    seed(f.session, 10)
    expect(await f.current(f.session.id)).toBeUndefined()
    expect(await f.current(f.session.id, { startSeq: 0, endSeq: 1 })).toBeUndefined()
    const version = await attested(f)
    expect(await f.current(f.session.id, { startSeq: 0, endSeq: 1 })).toMatchObject({ version })
  })

  it('withdraws every target window as soon as a rewind marker commits', async () => {
    const f = await fixture()
    // A rewind replaces surface nodes, so the seed must be append-origin messages.
    message(f.session, 'one')
    message(f.session, 'two')
    await attested(f)
    expect((await f.current(f.session.id, { startSeq: 0, endSeq: 1 }))?.records).toHaveLength(1)
    const firstSeq = SessionSeq(0)
    const target = f.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'rewound' }], source: { kind: 'dsh-rewind' },
    }), { surfaceOp: { op: 'replace', startSeq: firstSeq, endSeq: firstSeq }, sourceEventSeqs: [firstSeq] })
    // The same window that was readable a moment ago is refused, old bytes never resurface.
    expect(await f.current(f.session.id, { startSeq: 0, endSeq: 1 })).toBeUndefined()
    expect(await f.current(f.session.id)).toBeUndefined()
    expect(f.revoked).toHaveBeenCalledExactlyOnceWith(f.session.id)
    expect((await attested(f))).not.toBeUndefined()
    expect((await f.current(f.session.id, { startSeq: target.seq, endSeq: target.seq + 1 }))?.records).toHaveLength(1)
  })

  it('refuses a relay-scoped or non-canonical address even with the private reader', async () => {
    const f = await fixture()
    seed(f.session, 10)
    await attested(f)
    // The page read attests only plain local addresses: a relay request keeps its ordinary answer.
    const relay = await f.history.events(
      { address: f.address, localHistoryVersion: true, verifiedHistoryWindow: true, historyRouteEpoch: 'relay-epoch' },
      f.abort.signal, f.peer,
    )
    expect(relay.historyVersion).toBeUndefined()
    const remote = await createLiveSession(f.ctx, { id: SessionId('zr~deadbeef~remote-target'), meta: { cwd: '/range-test' } })
    message(remote, 'remote')
    expect(await f.current(remote.id, { startSeq: 0, endSeq: 1 })).toBeUndefined()
  })

  it('reaches a reader the ordinary page read cannot, because it requires the private receipt', async () => {
    const f = await fixture()
    seed(f.session, 30)
    // A caller without `localHistoryVersion` gets no version, so no receipt and no range read.
    const plain = await opening(f, { verifiedHistoryWindow: true })
    expect(plain.historyVersion).toBeUndefined()
    expect(await f.current(f.session.id)).toBeUndefined()
  })
})

describe('private history chunks', () => {
  function decodeChunk(chunk: unknown): Buffer {
    if (!chunk || typeof chunk !== 'object' || !('data' in chunk) || typeof chunk.data !== 'string') throw new Error('missing data')
    const part = Buffer.from(chunk.data, 'base64')
    expect(part.toString('base64') === chunk.data).toBe(true)
    expect(part.length).toBeGreaterThan(0)
    expect(part.length).toBeLessThanOrEqual(192 * 1024)
    return part
  }

  async function largePage(cwd?: string) {
    const f = await fixture(cwd)
    message(f.session, 'start')
    message(f.session, '🔍数据'.repeat(110_000))
    message(f.session, 'last')
    const version = await attested(f)
    const range = { startSeq: 0, endSeq: 3 }
    const request = { address: f.address, remoteHistoryPageVersion: 4, beforeSeq: 3, throughSeq: 2 } as const
    const local = (historyChunk?: { offset: number; version?: string }) => {
      const slice = historyChunk === undefined ? range : { ...range, historyChunk }
      return f.current(f.session.id, slice)
    }
    const relay = (historyChunk?: { offset: number; version?: string }, authorized = () => true) => {
      const options = historyChunk === undefined ? request : { ...request, historyChunk }
      return f.history.relayEvents(options, f.abort.signal, authorized)
    }
    return { ...f, version, local, relay }
  }

  it('keeps large reads bounded for callers without chunk support and leaves ordinary pages intact', async () => {
    const f = await largePage()
    expect(await f.local()).toBeUndefined()
    expect(await f.relay()).toBeUndefined()
    const request = { address: f.address, remoteHistoryPageVersion: 4, beforeSeq: 1, throughSeq: 2, historyChunk: { offset: 0 } } as const
    const small = await f.history.relayEvents(request, f.abort.signal, () => true)
    expect(small).toMatchObject({ historyVersion: f.version, records: [{ event: { seq: 0 } }] })
    expect(small).not.toHaveProperty('historyChunk')
    const same = { ...request, beforeSeq: 3, ifRemoteHistoryVersion: f.version }
    expect(await f.history.relayEvents(same, f.abort.signal, () => true)).toEqual({ historyVersion: f.version, notModified: true })
  })

  it('refuses a history header that alone exceeds the wire budget on both chunk transports', async () => {
    const f = await largePage('/' + '文'.repeat(90_000))
    expect(Buffer.byteLength(JSON.stringify(f.session.header))).toBeGreaterThan(256 * 1024)
    expect(await f.local({ offset: 0 })).toBeUndefined()
    expect(await f.relay({ offset: 0 })).toBeUndefined()
  })

  it.each(['local', 'relay'] as const)('delivers a complete %s page with a single oversized event in bounded chunks', async (kind) => {
    const f = await largePage()
    const ordinary = await f.history.events({ address: f.address }, f.abort.signal)
    const encoded = Buffer.from(JSON.stringify(ordinary.records))
    const sha256 = createHash('sha256').update(encoded).digest('hex')
    expect(encoded.length).toBeGreaterThan(1024 * 1024)
    const slices = vi.spyOn(f.session, 'readEvents')
    const parts: Buffer[] = []
    let offset = 0
    while (offset < encoded.length) {
      const chunk = offset === 0 ? { offset } : { offset, version: f.version }
      const value = await f[kind](chunk)
      expect(value).toBeDefined()
      if (!value || !('historyChunk' in value) || !value.historyChunk) throw new Error('missing history chunk')
      const { historyChunk } = value
      expect(value).toMatchObject({ header: { id: f.session.id }, cursor: 2, ...(kind === 'local'
        ? { version: f.version, liveCursor: 2 } : { historyVersion: f.version, hasMore: false }) })
      expect(value).not.toHaveProperty('records')
      expect(historyChunk).toMatchObject({ offset, totalBytes: encoded.length, sha256 })
      const reply = kind === 'local' ? { type: 'history-version', requestId: Number.MAX_SAFE_INTEGER, ...value } : value
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(256 * 1024)
      const part = decodeChunk(historyChunk)
      parts.push(part)
      offset += part.length
    }
    expect(parts.length).toBeGreaterThan(1)
    expect(slices).toHaveBeenCalledExactlyOnceWith(0, 3)
    expect(Buffer.concat(parts).equals(encoded)).toBe(true)
    expect(await f[kind]({ offset, version: f.version })).toBeUndefined()
  })

  it('requires the same authorized generation throughout a chunked read', async () => {
    const f = await largePage()
    const first = await f.relay({ offset: 0 })
    if (!first || !('historyChunk' in first) || !first.historyChunk) throw new Error('missing history chunk')
    const offset = decodeChunk(first.historyChunk).length
    const next = { offset, version: f.version }
    for (const read of [f.local, f.relay]) {
      expect(await read({ offset })).toBeUndefined()
      expect(await read({ offset, version: 'unrelated' })).toBeUndefined()
      expect(await read({ offset: -1, version: f.version })).toBeUndefined()
      expect(await read({ offset: 0.5, version: f.version })).toBeUndefined()
    }
    expect(await f.relay(next, () => false)).toBeUndefined()
    const observe = vi.spyOn(f.ctx.sessionQuery, 'observeSession')
    expect(await f.relay(next, () => observe.mock.calls.length === 0)).toBeUndefined()
    const target = SessionSeq(1)
    f.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'rewound' }], source: { kind: 'dsh-rewind' },
    }), { surfaceOp: { op: 'replace', startSeq: target, endSeq: target }, sourceEventSeqs: [target] })
    expect(await attested(f)).not.toBe(f.version)
    expect(await f.local(next)).toBeUndefined()
    expect(await f.relay(next)).toBeUndefined()
  })
})

describe('ordinary page read at a deep target', () => {
  it('ends the page at the requested offset without walking from the tail', async () => {
    const f = await fixture()
    seed(f.session, 900)
    const cut = f.session.seq - 1
    const page = await f.history.events(
      { address: f.address, beforeSeq: 402, throughSeq: cut, maxMessages: 50 },
      f.abort.signal,
    )
    expect(page.cursor).toBe(cut)
    expect(seqs(page.records).at(-1)).toBe(401)
    expect(seqs(page.records).every(seq => seq < 402)).toBe(true)
  })

  it('materializes the whole prefix even for a page near the target', async () => {
    const f = await fixture()
    seed(f.session, 900)
    const cut = f.session.seq - 1
    const slice = vi.spyOn(f.session, 'snapshotEvents')
    await f.history.events({ address: f.address, beforeSeq: 402, throughSeq: cut, maxMessages: 50 }, f.abort.signal)
    // The scan stops at the target, but the log read behind it still starts at offset 0.
    expect(slice).toHaveBeenCalledWith(0, cut + 1)
  })

  it('carries an oversized record in full because this read has no byte budget', async () => {
    const f = await fixture()
    seed(f.session, 10)
    message(f.session, 'y'.repeat(300 * 1024))
    const huge = f.session.seq - 1
    const cut = f.session.seq - 1
    const page = await f.history.events(
      { address: f.address, beforeSeq: huge + 1, throughSeq: cut, maxMessages: 1 },
      f.abort.signal,
    )
    const text = JSON.stringify(page.records.map(record => record.event)).length
    expect(seqs(page.records)).toEqual([huge])
    expect(text).toBeGreaterThan(256 * 1024)
  })
})
