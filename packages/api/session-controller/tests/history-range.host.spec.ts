/**
 * Which existing read can hand one bounded exact target window to a viewer.
 *
 * The two candidate paths are the ordinary `session/page` read every viewer
 * already has, and the private Desktop receipt read. These tests pin what each
 * one really does about the target offset, the sequence window, the byte
 * budget and an oversized record, so a later deep-anchor candidate builds on
 * measured behaviour instead of an assumption.
 */
import { Context } from '@deepseek-ai/cordis'
import { Peer } from '@deepseek-ai/dsh-client-connection/src/peer.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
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

async function fixture() {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  installSessionReadTestServices(ctx)
  const history = new HistoryController(ctx)
  const web = new WebController(ctx, history, (observation) => { observation[Symbol.dispose]() })
  const session = ctx.sessions.create(SessionId('range-target'), { meta: { cwd: '/range-test' } })
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const revoked = vi.fn()
  const current = history.registerDesktopHistory(peer, revoked)
  const abort = new AbortController()
  aborters.push(abort)
  const address = { kind: 'session' as const, sessionId: session.id }
  return { ctx, history, web, session, peer, revoked, current, abort, address }
}

/** Append one distinguishable filler event. */
function filler(session: Session, n: number): void {
  (session.append as unknown as (type: string, data: unknown) => unknown)('fixture/range', { n })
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
    const slice = vi.spyOn(f.session, 'snapshotEvents')
    const receipt = f.current(f.session.id, { startSeq: 400, endSeq: 402 })
    expect(receipt).toMatchObject({ version })
    expect(seqs(receipt?.records ?? [])).toEqual([400, 401])
    // The target window is the whole read: nothing is copied between the tail and the target.
    expect(slice).toHaveBeenCalledExactlyOnceWith(400, 402)
  })

  it('accepts a 256-seq window and refuses the 257th offset', async () => {
    const f = await fixture()
    seed(f.session, 900)
    await attested(f)
    expect(f.current(f.session.id, { startSeq: 100, endSeq: 356 })?.records).toHaveLength(256)
    expect(f.current(f.session.id, { startSeq: 100, endSeq: 357 })).toBeUndefined()
  })

  it('refuses a target window on an invalid boundary or past the attested cut', async () => {
    const f = await fixture()
    seed(f.session, 40)
    await attested(f)
    const cut = f.session.seq - 1
    expect(f.current(f.session.id, { startSeq: 5, endSeq: 5 })).toBeUndefined()
    expect(f.current(f.session.id, { startSeq: 6, endSeq: 5 })).toBeUndefined()
    expect(f.current(f.session.id, { startSeq: -1, endSeq: 5 })).toBeUndefined()
    expect(f.current(f.session.id, { startSeq: 0, endSeq: cut + 2 })).toBeUndefined()
    expect(f.current(f.session.id, { startSeq: 0.5, endSeq: 5 })).toBeUndefined()
  })

  it('refuses a window whose encoded records exceed the byte budget', async () => {
    const f = await fixture()
    seed(f.session, 10)
    message(f.session, 'x'.repeat(300 * 1024))
    await attested(f)
    const huge = f.session.seq - 1
    expect(f.current(f.session.id, { startSeq: huge, endSeq: huge + 1 })).toBeUndefined()
    // The neighbours of that record stay readable, so the refusal is per window and not a stuck receipt.
    expect(f.current(f.session.id, { startSeq: 0, endSeq: 1 })?.records).toHaveLength(1)
  })

  it('stays unavailable before any read attested the current generation', async () => {
    const f = await fixture()
    seed(f.session, 10)
    expect(f.current(f.session.id)).toBeUndefined()
    expect(f.current(f.session.id, { startSeq: 0, endSeq: 1 })).toBeUndefined()
    const version = await attested(f)
    expect(f.current(f.session.id, { startSeq: 0, endSeq: 1 })).toMatchObject({ version })
  })

  it('withdraws every target window as soon as a rewind marker commits', async () => {
    const f = await fixture()
    // A rewind replaces surface nodes, so the seed must be append-origin messages.
    message(f.session, 'one')
    message(f.session, 'two')
    await attested(f)
    expect(f.current(f.session.id, { startSeq: 0, endSeq: 1 })?.records).toHaveLength(1)
    const firstSeq = SessionSeq(0)
    const target = f.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'rewound' }], source: { kind: 'dsh-rewind' },
    }), { surfaceOp: { op: 'replace', startSeq: firstSeq, endSeq: firstSeq }, sourceEventSeqs: [firstSeq] })
    // The same window that was readable a moment ago is refused, old bytes never resurface.
    expect(f.current(f.session.id, { startSeq: 0, endSeq: 1 })).toBeUndefined()
    expect(f.current(f.session.id)).toBeUndefined()
    expect(f.revoked).toHaveBeenCalledExactlyOnceWith(f.session.id)
    expect((await attested(f))).not.toBeUndefined()
    expect(f.current(f.session.id, { startSeq: target.seq, endSeq: target.seq + 1 })?.records).toHaveLength(1)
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
    const remote = f.ctx.sessions.create(SessionId('zr~deadbeef~remote-target'), { meta: { cwd: '/range-test' } })
    message(remote, 'remote')
    expect(f.current(remote.id, { startSeq: 0, endSeq: 1 })).toBeUndefined()
  })

  it('reaches a reader the ordinary page read cannot, because it requires the private receipt', async () => {
    const f = await fixture()
    seed(f.session, 30)
    // A caller without `localHistoryVersion` gets no version, so no receipt and no range read.
    const plain = await opening(f, { verifiedHistoryWindow: true })
    expect(plain.historyVersion).toBeUndefined()
    expect(f.current(f.session.id)).toBeUndefined()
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
