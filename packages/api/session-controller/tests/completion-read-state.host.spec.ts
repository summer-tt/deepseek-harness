import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { PeerId, PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { expect, it, onTestFinished } from 'vitest'
import { SessionCompletionReads } from '../src/completion-read-state.ts'
import { HistoryController } from '../src/history/controller.ts'
import type { SessionCompletionReadFrame, SessionCompletionReadState } from '../src/types.ts'
import { installSessionReadTestServices } from './test-remote.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'completion-test-guest': { readonly kind: 'completion-test-guest' }
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-rewind': { readonly kind: 'dsh-rewind' }
  }
}

const profileFile = 'session-completion-reads.json'
const sessionId = SessionId('completion-read-state')

async function setup(directory?: string) {
  const ctx = new Context()
  const abort = new AbortController()
  onTestFinished(async () => { abort.abort(); await ctx.fiber.dispose() })
  if (directory !== undefined) {
    ctx.provide('profileContext', {
      name: 'test', dir: directory, patchPath: '', installAnchor: '', cwd: directory, home: directory,
      startedBundles: [], overlays: [], telemetryDisabledEnv: undefined,
    })
  }
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(RemoteAccessService)
  installSessionReadTestServices(ctx)
  await ctx.plugin(SessionCompletionReads, new HistoryController(ctx))
  await ctx.plugin(TypertGateway)
  const peer = (id: string, principal: PeerScope['principal'] = { kind: 'owner' }): PeerScope => ({
    id: id as PeerId, ctx, principal, interactions: 'answer', signal: abort.signal, dispose: () => Promise.resolve(),
  })
  const a = peer('first')
  const b = peer('second')
  const follow = async (owner = a) => {
    const stream = await ctx.typertGateway.stream({ peer: owner, namespace: 'sessionStatus', method: 'follow', args: {} })
    return (stream as AsyncIterable<SessionCompletionReadFrame>)[Symbol.asyncIterator]()
  }
  const mark = (completionToken: string, owner = b, id = sessionId) => ctx.typertGateway.invoke({
    peer: owner, namespace: 'sessionStatus', method: 'mark', args: { sessionId: id, completionToken },
  })
  const guest = peer('guest', { kind: 'completion-test-guest' })
  return { ctx, a, b, guest, follow, mark, stop: async () => { abort.abort(); await ctx.fiber.dispose() } }
}

async function changed(stream: AsyncIterator<SessionCompletionReadFrame>): Promise<SessionCompletionReadState> {
  const frame = (await stream.next()).value as SessionCompletionReadFrame
  if (frame.type !== 'changed') throw new Error('expected a completion change')
  return frame.state
}

it('shares an exact completion between owner peers and rejects delayed, foreign, and rewound marks', async () => {
  const f = await setup()
  const session = f.ctx.sessions.create(sessionId, { meta: { cwd: '/fixture' } })
  const first = await f.follow(f.a)
  const second = await f.follow(f.b)
  expect((await first.next()).value).toEqual({ type: 'baseline', items: [] })
  await second.next()
  const user = session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('turn/start', { turn: 1 })
  const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const unread = await changed(first)
  const old = unread.completion!.token
  expect(unread).toMatchObject({ sessionId, completedTurn: 1, completionRead: false, completion: { seq: end.seq, time: end.time } })
  expect(await changed(second)).toEqual(unread)
  await expect(f.mark(old, f.guest)).rejects.toMatchObject({ code: 'remote-access/denied' })
  await expect(f.follow(f.guest).then(stream => stream.next())).rejects.toMatchObject({ code: 'remote-access/denied' })
  expect(await f.mark(old, f.b, SessionId('foreign'))).toEqual({ marked: false })
  expect(await f.mark(old)).toEqual({ marked: true })
  expect(await changed(first)).toMatchObject({ completion: { token: old }, completionRead: true })
  expect(await changed(second)).toMatchObject({ completionRead: true })
  expect(await f.mark(old)).toEqual({ marked: true })
  session.append('turn/start', { turn: 2 })
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const next = await changed(first)
  expect(next).toMatchObject({ completionRead: false, completedTurn: 2 })
  expect(await f.mark(old)).toEqual({ marked: false })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'rewind' }], source: { kind: 'dsh-rewind' } }),
    { surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: user.seq }, sourceEventSeqs: [user.seq] })
  expect(await changed(first)).toMatchObject({ completion: null, completionRead: false })
  expect(await f.mark(next.completion!.token)).toEqual({ marked: false })
})

it('does not carry an old completion across a newly created Session with the same id', async () => {
  const f = await setup()
  const original = f.ctx.sessions.prepare(sessionId, { meta: { cwd: '/fixture', createdAt: 100 } })
  const detach = f.ctx.sessions.enter(original)
  f.ctx.sessions.announce(original)
  const stream = await f.follow()
  await stream.next()
  original.append('turn/start', { turn: 1 })
  original.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const token = (await changed(stream)).completion!.token
  detach()
  f.ctx.sessions.create(sessionId, { meta: { cwd: '/fixture', createdAt: 200 } })
  expect(await changed(stream)).toMatchObject({ completion: null })
  expect(await f.mark(token)).toEqual({ marked: false })
})

it('restores an exact read and ignores a sidecar receipt missing from history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-completion-read-state-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const first = await setup(directory)
  const session = first.ctx.sessions.create(sessionId, { meta: { cwd: '/fixture' } })
  const stream = await first.follow()
  await stream.next()
  session.append('turn/start', { turn: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const token = (await changed(stream)).completion!.token
  expect(await first.mark(token)).toEqual({ marked: true })
  const events = session.snapshotEvents()
  const header = session.header
  await first.stop()
  const saved = JSON.parse(await readFile(join(directory, profileFile), 'utf8')) as { items: { seq: number }[] }
  const second = await setup(directory)
  second.ctx.sessions.create(sessionId, { meta: header, seed: events })
  const restored = await second.follow()
  expect((await restored.next()).value).toEqual({ type: 'baseline', items: [] })
  expect(await changed(restored)).toMatchObject({ completion: { token }, completionRead: true })
  await second.stop()
  saved.items[0]!.seq = SessionSeq(events.length + 1)
  await writeFile(join(directory, profileFile), JSON.stringify(saved))
  const third = await setup(directory)
  third.ctx.sessions.create(sessionId, { meta: header, seed: events })
  expect((await (await third.follow()).next()).value).toEqual({ type: 'baseline', items: [] })
  expect(await third.mark(token)).toEqual({ marked: false })
})
