/** Exact reading acknowledgements over the Gateway and across profile restarts. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as atomic from '@deepseek-ai/dsh-atomic-write'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import { SessionId, type Session, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import Projections from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import Typert from '@deepseek-ai/dsh-typert-registry'
import { expect, it, onTestFinished, vi } from 'vitest'
import SessionStatusService from '../src/index.ts'
import type { SessionReadAction, SessionReadFrame, SessionReadState } from '../src/types.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'reading-guest': { readonly kind: 'reading-guest' }
  }
}

const id = SessionId('completion-test')
const profileFile = 'session-completion-reads.json'

async function profile() {
  const directory = await mkdtemp(join(tmpdir(), 'session-status-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function setup(directory?: string) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  if (directory !== undefined) {
    ctx.provide('profileContext', {
      name: 'test', dir: directory, patchPath: '', installAnchor: '', cwd: directory, home: directory,
      startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
    })
  }
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(Projections)
  await ctx.plugin(Typert)
  await ctx.plugin(RemoteAccess)
  const stat = vi.fn(async (_sessionId: SessionId): Promise<object | undefined> => undefined)
  const open = vi.fn<SessionPersistence['open']>()
  ctx.provide('sessionPersistence', { stat, open } as never)
  await ctx.plugin(SessionStatusService)
  await ctx.plugin(TypertGateway)
  const left = new Peer(ctx, { principal: { kind: 'owner' } })
  const right = new Peer(ctx, { principal: { kind: 'owner' } })
  const guest = new Peer(ctx, { principal: { kind: 'reading-guest' } })
  const follow = async (peer = left) => {
    const source = await ctx.typertGateway.stream({ peer, namespace: 'sessionStatus', method: 'follow', args: {} })
    const iterator = (source as AsyncIterable<SessionReadFrame>)[Symbol.asyncIterator]()
    const initial = (await iterator.next()).value as SessionReadFrame
    if (initial.type !== 'baseline') throw new Error('missing reading baseline')
    const changed = async (): Promise<SessionReadState> => {
      const change = (await iterator.next()).value as SessionReadFrame
      if (change.type !== 'changed') throw new Error('expected reading change')
      return change.state
    }
    return { items: initial.items, changed, close: () => iterator.return?.() }
  }
  const baseline = async () => {
    const stream = await follow()
    await stream.close()
    return stream.items
  }
  const mark = (action: SessionReadAction, peer = right, sessionId = id) => ctx.typertGateway.invoke({
    peer, namespace: 'sessionStatus', method: 'mark', args: { sessionId, action },
  })
  return { ctx, left, right, guest, follow, baseline, mark, stat, open }
}

function end(session: Session, turn = 1) {
  session.append('turn/start', { turn })
  return session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function message(kind: string): UserMessage {
  return { id: kind as UserMessage['id'], role: 'user', source: { kind } as UserMessage['source'], content: [{ type: 'text', text: kind }] }
}

function acknowledge(state: SessionReadState): SessionReadAction {
  return { type: 'acknowledge', throughTurn: state.completedTurn, completionToken: state.completion!.token }
}

it('shares exact completions between owner peers and rejects foreign, revoked, and rewound acknowledgements', async () => {
  const f = await setup()
  const session = await createLiveSession(f.ctx, { id })
  const foreign = await createLiveSession(f.ctx, { id: SessionId('foreign') })
  const left = await f.follow(f.left)
  const right = await f.follow(f.right)
  expect(left.items).toEqual([])
  expect(right.items).toEqual([])
  const user = session.append('user/message', message('user'), { surfaceOp: 'append' })
  const first = end(session)
  const unread = await left.changed()
  expect(unread).toMatchObject({ sessionId: id, completedTurn: 1, readTurn: 0, completion: { seq: first.seq, time: first.time } })
  expect(await right.changed()).toEqual(unread)
  const old = acknowledge(unread)
  await expect(f.mark(old, f.guest)).rejects.toMatchObject({ code: 'remote-access/denied' })
  await expect(f.follow(f.guest)).rejects.toMatchObject({ code: 'remote-access/denied' })
  await f.mark(old, f.right, foreign.id)
  expect(await f.baseline()).toEqual([unread])
  await f.mark(old)
  expect(await left.changed()).toEqual({ ...unread, readTurn: 1 })
  expect(await right.changed()).toEqual({ ...unread, readTurn: 1 })
  await f.mark(old)
  end(session, 2)
  const second = await left.changed()
  expect(second).toMatchObject({ completedTurn: 2, readTurn: 1 })
  await f.mark(old)
  expect(await f.baseline()).toEqual([second])
  session.append('user/message', message('dsh-rewind'),
    { surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: user.seq }, sourceEventSeqs: [user.seq] })
  expect(await left.changed()).toEqual({ sessionId: id, completedTurn: 0, readTurn: 0, failed: false, manualUnread: false })
  await f.mark(acknowledge(second))
  end(session)
  const redo = await left.changed()
  expect(redo.completion?.token).not.toBe(unread.completion?.token)
  expect(redo).toMatchObject({ completedTurn: 1, readTurn: 0 })
  await f.mark(old)
  await f.mark({ type: 'acknowledge', throughTurn: 1 })
  expect(await f.baseline()).toEqual([redo])
  await f.mark(acknowledge(redo))
  expect(await left.changed()).toEqual({ ...redo, readTurn: 1 })
  await Promise.all([left.close(), right.close()])
})

it('does not carry an old completion across a newly created Session with the same id', async () => {
  const f = await setup()
  const stream = await f.follow()
  const original = f.ctx.plugin({ inject: ['sessions'], async apply(ctx: Context) {
    end(await createLiveSession(ctx, { id, meta: { createdAt: 100 } }))
  } })
  await original
  const old = acknowledge(await stream.changed())
  await original.dispose()
  const replacement = await createLiveSession(f.ctx, { id, meta: { createdAt: 200 } })
  expect(await stream.changed()).toMatchObject({ completedTurn: 0, readTurn: 0 })
  end(replacement)
  const fresh = await stream.changed()
  await f.mark(old)
  expect(await f.baseline()).toEqual([fresh])
  await stream.close()
})

it('restores an exact version-1 read and ignores receipts missing from history', async () => {
  const directory = await profile()
  const file = join(directory, profileFile)
  const first = await setup(directory)
  const session = await createLiveSession(first.ctx, { id })
  const last = end(session)
  const [unread] = await first.baseline()
  await first.mark(acknowledge(unread!))
  const seed = await session.readEvents()
  const meta = session.header
  await first.ctx.fiber.dispose()
  const legacy = { sessionId: id, createdAt: meta.createdAt, seq: last.seq, time: last.time, turn: 1,
    reason: 'completed', token: unread!.completion!.token, read: true }
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ version: 1, items: [legacy] })
  await writeFile(file, JSON.stringify({ version: 1, items: [legacy] }))
  const second = await setup(directory)
  await createLiveSession(second.ctx, { id, meta, seed })
  const restored = await second.follow()
  expect(restored.items).toEqual([])
  expect(await restored.changed()).toEqual({ ...unread, readTurn: 1 })
  await restored.close()
  await second.ctx.fiber.dispose()
  await writeFile(file, JSON.stringify({ version: 1, items: [{ ...legacy, seq: seed.length + 1 }] }))
  const third = await setup(directory)
  await createLiveSession(third.ctx, { id, meta, seed })
  await third.mark(acknowledge(unread!))
  expect(await third.baseline()).toEqual([])
})

it('preserves a manual reminder without a completion and verifies cold receipts against the latest own turn', async () => {
  const directory = await profile()
  const first = await setup(directory)
  const session = await createLiveSession(first.ctx, { id })
  const manual = await createLiveSession(first.ctx, { id: SessionId('manual') })
  end(session)
  await first.mark({ type: 'unread' }, first.left, manual.id)
  const items = await first.baseline()
  const seed = await session.readEvents()
  await first.ctx.fiber.dispose()
  const second = await setup(directory)
  const close = vi.fn(async () => {})
  const read = vi.fn(async (offset: number) => ({ events: seed.slice(offset) }))
  second.open.mockResolvedValue({ header: session.header, inheritedEventCount: 0, read, [Symbol.asyncDispose]: close } as never)
  second.stat.mockResolvedValue({ header: manual.header })
  const stream = await second.follow()
  expect(stream.items).toEqual([])
  expect([await stream.changed(), await stream.changed()]).toEqual(expect.arrayContaining([...items]))
  expect(read).toHaveBeenCalledWith(1, undefined, { signal: expect.any(AbortSignal) as AbortSignal })
  expect(close).toHaveBeenCalledOnce()
  await stream.close()
})

it('rejects receipts from another Session lifetime, inherited prefix, wrong event, or a superseded turn', async () => {
  const directory = await profile()
  const f = await setup(directory)
  const ids = ['lifetime', 'inherited', 'time', 'reason', 'turn', 'newer'].map(SessionId)
  const items = ids.map(sessionId => ({ sessionId, createdAt: 1, seq: 1, time: 2, turn: 1,
    reason: 'completed', token: '2c47df93-32a8-46e1-a516-5bc869489eaf', read: true }))
  await writeFile(join(directory, profileFile), JSON.stringify({ version: 1, items }))
  const close = vi.fn(async () => {})
  f.open.mockImplementation(async (sessionId) => {
    const events = [{ type: 'turn/end', seq: 1, time: sessionId === 'time' ? 3 : 2,
      data: { turn: sessionId === 'turn' ? 2 : 1, reason: { kind: sessionId === 'reason' ? 'blocked' : 'completed' } } }]
    if (sessionId === 'newer') events.push({ ...events[0]!, seq: 3 })
    return { header: { id: sessionId, createdAt: sessionId === 'lifetime' ? 2 : 1 },
      inheritedEventCount: sessionId === 'inherited' ? 2 : 0,
      read: async () => ({ events }), [Symbol.asyncDispose]: close } as never
  })
  // A mark waits for recovery to finish even when no stored record produces a change.
  await createLiveSession(f.ctx, { id })
  await f.mark({ type: 'read', throughTurn: 0 })
  expect(await f.baseline()).toEqual([])
  expect(close).toHaveBeenCalledTimes(ids.length)
})

it('preserves unreadable profile data and refuses to replace it with a partial snapshot', async () => {
  const directory = await profile()
  const file = join(directory, profileFile)
  const invalid = JSON.stringify({ version: 1, items: [{ sessionId: id, token: 'bad' }] })
  await writeFile(file, invalid)
  const f = await setup(directory)
  await createLiveSession(f.ctx, { id })
  const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  await expect(f.mark({ type: 'unread' })).rejects.toMatchObject({ code: 'session-status/unavailable' })
  expect(await f.baseline()).toEqual([])
  expect(await readFile(file, 'utf8')).toBe(invalid)
})

it('publishes a mark only after a successful atomic write and keeps the old record on failure', async () => {
  const directory = await profile()
  const f = await setup(directory)
  const session = await createLiveSession(f.ctx, { id })
  end(session)
  await f.mark({ type: 'unread' })
  const [before] = await f.baseline()
  const mark = { type: 'read', throughTurn: 1, completionToken: before!.completion!.token } as const
  const write = vi.spyOn(atomic, 'writeFileAtomic')
  onTestFinished(() => { write.mockRestore() })
  write.mockRejectedValueOnce(new Error('disk full'))
  await expect(f.mark(mark)).rejects.toMatchObject({ code: 'session-status/unavailable' })
  expect(await f.baseline()).toEqual([before])
  expect(JSON.parse(await readFile(join(directory, profileFile), 'utf8'))).toMatchObject({ items: [{ read: false, manualUnread: true }] })
  await f.mark(mark)
  expect(await f.baseline()).toEqual([{ ...before, readTurn: 1, manualUnread: false }])
})

it('keeps a newer completion in memory and on disk when a same-turn acknowledgement finishes late', async () => {
  const directory = await profile()
  const f = await setup(directory)
  const session = await createLiveSession(f.ctx, { id })
  end(session)
  await f.mark({ type: 'unread' })
  const [before] = await f.baseline()
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const persist = atomic.writeFileAtomic
  const write = vi.spyOn(atomic, 'writeFileAtomic').mockImplementationOnce(async (...args) => {
    started.resolve(undefined)
    await release.promise
    await persist(...args)
  })
  onTestFinished(() => { write.mockRestore() })
  const pending = f.mark(acknowledge(before!))
  await started.promise
  try {
    expect(await f.baseline()).toEqual([before])
    end(session)
  } finally {
    release.resolve(undefined)
    await pending
  }
  const [after] = await f.baseline()
  expect(after).toMatchObject({ completedTurn: 1, readTurn: 0, manualUnread: true })
  expect(after?.completion?.token).not.toBe(before?.completion?.token)
  await f.ctx.fiber.dispose()
  expect(JSON.parse(await readFile(join(directory, profileFile), 'utf8'))).toMatchObject({
    items: [{ token: after!.completion!.token, read: false, manualUnread: true }],
  })
})

it('keeps the manual reminder when a new turn ends before the first reader opens after restart', async () => {
  const directory = await profile()
  const first = await setup(directory)
  const old = await createLiveSession(first.ctx, { id })
  end(old)
  await first.mark({ type: 'unread' })
  const seed = await old.readEvents()
  await first.ctx.fiber.dispose()
  const second = await setup(directory)
  const session = await createLiveSession(second.ctx, { id, meta: old.header, seed })
  end(session, 2)
  const [current] = await second.baseline()
  await second.mark(acknowledge(current!))
  expect(await second.baseline()).toMatchObject([{ completedTurn: 2, readTurn: 2, manualUnread: true }])
  expect(JSON.parse(await readFile(join(directory, profileFile), 'utf8'))).toMatchObject({
    items: [{ token: current!.completion!.token, manualUnread: true }],
  })
})

it('does not overwrite a live redo while cold validation is pending', async () => {
  const directory = await profile()
  const first = await setup(directory)
  const old = await createLiveSession(first.ctx, { id })
  end(old)
  const [unread] = await first.baseline()
  await first.mark(acknowledge(unread!))
  const seed = await old.readEvents()
  await first.ctx.fiber.dispose()
  const second = await setup(directory)
  const started = Promise.withResolvers<undefined>()
  const pending = Promise.withResolvers<{ events: readonly SessionEvent[] }>()
  second.open.mockResolvedValue({ header: old.header, inheritedEventCount: 0, [Symbol.asyncDispose]: async () => {},
    read: () => { started.resolve(undefined); return pending.promise } } as never)
  const stream = await second.follow()
  await started.promise
  try {
    const current = await createLiveSession(second.ctx, { id, meta: old.header, seed })
    end(current)
  } finally {
    pending.resolve({ events: seed })
  }
  const update = await stream.changed()
  await second.mark(acknowledge(unread!))
  expect(update.completion?.token).not.toBe(unread!.completion?.token)
  expect(await second.baseline()).toEqual([update])
  expect(update.readTurn).toBe(0)
  await stream.close()
})
