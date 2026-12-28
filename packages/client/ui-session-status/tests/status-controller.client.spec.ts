/** Session status across the real Controller catalog, ui-session pending interactions, and the status service. */
import { expect, onTestFinished, vi } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { ok, RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, remoteDefaultResponses, TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { SessionReadFrame, SessionReadState } from '../src/types.ts'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionFollowFrame } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '../src/client/index.ts'

const plan = { roster: webApp.closure(['@deepseek-ai/dsh-client-ui-session-status']) }
const it = createClientTest(plan)
const parentId = 'status-parent' as SessionId
const childId = 'status-child' as SessionId

it('publishes one status snapshot for a burst of reading changes and keeps the latest state per session', async ({ mock, start }) => {
  const endpoint = 'sessionStatus/follow'
  const record = (sessionId: SessionId, readTurn: number) => ({
    sessionId, completedTurn: 1, failed: false, readTurn, manualUnread: false,
  })
  mock.stream(endpoint, (_request, stream) => {
    stream.push({ type: 'baseline', items: [record(parentId, 1)] })
  })
  const client = await start()
  const status = client.ctx.uiSession.sessionStatus
  await vi.waitFor(() => { expect(status.readingReady.getSnapshot()).toBe(true) })
  const changed = vi.fn()
  const unsubscribe = status.subscribe(changed)
  onTestFinished(() => { unsubscribe() })
  for (const state of [record(parentId, 0), record(childId, 0), record(parentId, 1)]) {
    mock.streams.push(endpoint, { type: 'changed', state })
  }
  await mock.streams.drained(endpoint)
  await vi.waitFor(() => {
    expect(status.getSnapshot().get(parentId)?.completionUnread).toBe(false)
    expect(status.getSnapshot().get(childId)?.completionUnread).toBe(true)
  })
  expect(changed).toHaveBeenCalledTimes(1)
})

it('drops pending reading changes superseded by a replacement baseline in the same burst', async ({ mock, start }) => {
  const endpoint = 'sessionStatus/follow'
  const stale = { sessionId: parentId, completedTurn: 1, failed: true, readTurn: 0, manualUnread: false }
  mock.stream(endpoint, (_request, stream) => { stream.push({ type: 'baseline', items: [] }) })
  const client = await start()
  const status = client.ctx.uiSession.sessionStatus
  await vi.waitFor(() => { expect(status.readingReady.getSnapshot()).toBe(true) })
  const observed: boolean[] = []
  const unsubscribe = status.subscribe(() => { observed.push(status.getSnapshot().has(parentId)) })
  onTestFinished(() => { unsubscribe() })
  mock.streams.push(endpoint, { type: 'changed', state: stale })
  mock.streams.push(endpoint, { type: 'baseline', items: [{ ...stale, sessionId: childId }] })
  mock.streams.push(endpoint, { type: 'changed', state: { ...stale, sessionId: childId, readTurn: 1 } })
  await mock.streams.drained(endpoint)
  await vi.waitFor(() => { expect(status.getSnapshot().get(childId)?.completionUnread).toBe(false) })
  expect(status.getSnapshot().has(parentId)).toBe(false)
  expect(observed).not.toContain(true)
})

it('reports a failed completion as an error reminder until it is read', async ({ mock, start }) => {
  const record = (turn: number, readTurn: number, failed = false) => ({
    sessionId: parentId, completedTurn: turn, failed, readTurn, manualUnread: false,
  })
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: parentId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
  }] }))
  mock.stream('sessionStatus/follow', (_request, stream) => {
    stream.push({ type: 'baseline', items: [record(1, 0, true)] })
  })
  const client = await start()
  const sessions = client.ctx.sessions
  const status = () => client.ctx.uiSession.sessionStatus.getSnapshot().get(parentId)
  await sessions.refresh()
  await vi.waitFor(() => { expect(status()).toMatchObject({ completionUnread: true, completionFailed: true }) })

  mock.streams.push('sessionStatus/follow', { type: 'changed', state: record(2, 0) })
  await mock.streams.drained('sessionStatus/follow')
  await vi.waitFor(() => { expect(status()).toMatchObject({ completionUnread: true, completionFailed: false }) })

  mock.streams.push('sessionStatus/follow', { type: 'changed', state: record(2, 2, true) })
  await mock.streams.drained('sessionStatus/follow')
  await vi.waitFor(() => { expect(status()).toMatchObject({ completionUnread: false, completionFailed: false }) })

  mock.streams.push('sessionStatus/follow', { type: 'changed', state: record(3, 2, true) })
  await mock.streams.drained('sessionStatus/follow')
  await vi.waitFor(() => { expect(status()).toMatchObject({ completionUnread: true, completionFailed: true }) })

  mock.streams.push('sessionStatus/follow', { type: 'changed', state: record(3, 3, true) })
  await mock.streams.drained('sessionStatus/follow')
  await vi.waitFor(() => { expect(status()).toMatchObject({ completionUnread: false, completionFailed: false }) })
})

it('preserves unlisted child status through metadata updates and main view acknowledgement', async ({ mock, start }) => {
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: parentId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
  }] }))
  mock.remote.session.projections.mockResolvedValue(ok({
    kind: 'sequenced',
    asOfSeq: 0,
    values: { subagentCatalog: [{ id: childId, createdAt: 1, mode: 'continuable', label: 'Child' }] },
  }))
  mock.stream('session/follow', (_request, stream) => {
    stream.push({
      type: 'snapshot',
      header: { version: SESSION_FORMAT_VERSION, id: childId, createdAt: 1, isSeeded: false,
        parentSession: parentId, origin: 'subagent' },
      cursor: -1, records: [], hasMore: false,
      projections: { asOfSeq: -1, values: {} }, assistantStream: { revision: 0 },
    } satisfies SessionFollowFrame)
  })
  const client = await start()
  const sessions = client.ctx.sessions
  const status = client.ctx.uiSession.sessionStatus
  await sessions.refresh()
  await sessions.refreshProjections(parentId)
  await client.flush()
  expect(sessions.list.getSnapshot().ids).toEqual([parentId])
  expect(sessions.binding(childId)).toBeUndefined()
  expect(status.getSnapshot().get(childId)).toMatchObject({ running: undefined, completionUnread: false })

  mock.streams.push('$events', { type: 'emit', event: 'api-session/status', args: [childId, true] })
  await mock.streams.drained('$events')
  await client.flush()
  expect(status.getSnapshot().get(childId)).toMatchObject({ running: true, completionUnread: false })

  mock.streams.push('$events', { type: 'emit', event: 'api-session/activity', args: [parentId, 2] })
  await mock.streams.drained('$events')
  await client.flush()
  expect(sessions.list.getSnapshot().byId[parentId]?.updatedAt).toBe(2)
  expect(status.getSnapshot().get(childId)).toMatchObject({ running: true, completionUnread: false })

  mock.streams.push('$events', { type: 'emit', event: 'api-session/status', args: [childId, false] })
  await mock.streams.drained('$events')
  await client.flush()
  mock.streams.push('sessionStatus/follow', { type: 'changed', state: {
    sessionId: childId, completedTurn: 1, failed: false, readTurn: 0, manualUnread: false,
  } })
  await mock.streams.drained('sessionStatus/follow')
  await client.flush()
  await vi.waitFor(() => {
    expect(status.getSnapshot().get(childId)).toMatchObject({ running: false, completionUnread: true })
  })

  using reference = sessions.retain(childId, { source: 'mainView', facets: { conversation: true } })
  await reference.ready
  expect(sessions.list.getSnapshot().ids).not.toContain(childId)
  mock.streams.push('sessionStatus/follow', { type: 'changed', state: {
    sessionId: childId, completedTurn: 1, failed: false, readTurn: 1, manualUnread: false,
  } })
  await mock.streams.drained('sessionStatus/follow')
  await vi.waitFor(() => {
    expect(status.getSnapshot().get(childId)).toMatchObject({ running: false, completionUnread: false })
  })
  reference.release()
  await client.flush()
  expect(status.getSnapshot().get(childId)?.completionUnread).toBe(false)
})

it('converges two renderers on authoritative marks despite a delayed read of the same turn before rewind', async ({}) => {
  const mock = RemoteMock.create().load(remoteDefaultResponses)
  const endpoint = 'sessionStatus/follow'
  mock.stream(endpoint, (_request, stream) => { stream.push({ type: 'baseline', items: [] }) })
  mock.remote.session.list.mockResolvedValue(ok({ items: [parentId, childId].map(sessionId => ({
    sessionId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
  })) }))
  mock.stream('session/follow', (_request, stream) => {
    stream.push({
      type: 'snapshot',
      header: { version: SESSION_FORMAT_VERSION, id: parentId, createdAt: 1, isSeeded: false },
      cursor: -1, records: [], hasMore: false,
      projections: { asOfSeq: -1, values: {} }, assistantStream: { revision: 0 },
    } satisfies SessionFollowFrame)
  })
  const receipt = (seq: number, sessionId = parentId): SessionReadState => ({
    sessionId, completedTurn: 1, failed: false, readTurn: 0, manualUnread: false,
    completion: { seq, token: `receipt-${String(seq)}`, time: seq + 10 },
  })
  const first = receipt(2)
  const redo = receipt(4)
  const child = receipt(1, childId)
  const response = Promise.withResolvers<ReturnType<typeof ok<undefined>>>()
  mock.remote.sessionStatus.mark.mockImplementationOnce(() => response.promise)
  mock.remote.sessionStatus.mark.mockResolvedValue(ok(undefined))
  const left = await TestClient.start(plan, mock)
  onTestFinished(() => left.dispose())
  const right = await TestClient.start(plan, mock)
  onTestFinished(() => right.dispose())
  const clients = [left, right]
  await mock.streams.opened(endpoint, 2)
  await Promise.all(clients.map(client => client.ctx.sessions.refresh()))
  using reference = left.ctx.sessions.retain(parentId, { source: 'mainView' })
  const binding = await reference.ready
  expect(binding.session.getSnapshot()).toMatchObject({ openState: 'open', historyAvailability: 'confirmed' })
  expect(left.ctx.remoteAccess.source('session', parentId, 'sessionStatus/mark').getSnapshot()).toBe(true)
  const unread = (id = parentId) => clients.map(client => client.ctx.uiSession.sessionStatus.getSnapshot().get(id)?.completionUnread)
  const publish = async (frame: SessionReadFrame) => {
    expect(mock.streams.push(endpoint, frame)).toBe(2)
    await mock.streams.drained(endpoint)
    await Promise.all(clients.map(client => client.flush()))
  }
  await publish({ type: 'changed', state: child })
  await publish({ type: 'changed', state: first })
  await vi.waitFor(() => {
    expect(unread()).toEqual([true, true])
    expect(unread(childId)).toEqual([true, true])
  })
  const pending = left.ctx.uiSession.sessionStatus.mark(parentId, false)
  try {
    await vi.waitFor(() => { expect(mock.remote.sessionStatus.mark).toHaveBeenCalledWith(parentId,
      { type: 'read', throughTurn: 1, completionToken: first.completion!.token }) })
    await publish({ type: 'changed', state: redo })
  } finally {
    response.resolve(ok(undefined))
    await pending
  }
  expect(unread()).toEqual([true, true])
  await right.ctx.uiSession.sessionStatus.mark(parentId, false)
  expect(mock.remote.sessionStatus.mark).toHaveBeenLastCalledWith(parentId,
    { type: 'read', throughTurn: 1, completionToken: redo.completion!.token })
  expect(unread()).toEqual([true, true])
  await publish({ type: 'baseline', items: [child, { ...redo, readTurn: 1 }] })
  expect(unread()).toEqual([false, false])
  expect(unread(childId)).toEqual([true, true])
  await publish({ type: 'changed', state: { sessionId: parentId, completedTurn: 0, failed: false, readTurn: 0, manualUnread: false } })
  await vi.waitFor(() => { expect(unread()).toEqual([false, false]) })
  await publish({ type: 'baseline', items: [] })
  expect(unread(childId)).toEqual([false, false])
  expect(clients.every(client => client.ctx.uiSession.sessionStatus.readingReady.getSnapshot())).toBe(true)
  mock.assertNoUnmatched()
})

it('reports the effective ui-session pending interaction as the same request object', async ({ start }) => {
  const client = await start()
  const status = client.ctx.uiSession.sessionStatus
  const publish = client.ctx.uiSession.registerPendingInteraction<SessionPendingInteractionBase>(() => 0)
  const request = { key: 'approval:1', kind: 'approval', sessionId: parentId }
  const remove = publish(request, async () => {})
  expect(status.getSnapshot().get(parentId)?.pendingInteraction).toBe(request)
  remove()
  expect(status.getSnapshot().get(parentId)?.pendingInteraction).toBeUndefined()
})

it('applies ordered whole-record reading changes after the baseline', async ({ mock, start }) => {
  const record = (completedTurn: number, readTurn: number) => ({
    sessionId: parentId, completedTurn, failed: false, readTurn, manualUnread: false,
  })
  mock.stream('sessionStatus/follow', (_request, stream) => {
    stream.push({ type: 'baseline', items: [record(1, 0)] })
  })
  const client = await start()
  const status = client.ctx.uiSession.sessionStatus
  await vi.waitFor(() => { expect(status.getSnapshot().get(parentId)?.completionUnread).toBe(true) })
  expect(status.readingReady.getSnapshot()).toBe(true)
  mock.streams.push('sessionStatus/follow', { type: 'changed', state: record(2, 2) })
  await mock.streams.drained('sessionStatus/follow')
  await vi.waitFor(() => { expect(status.getSnapshot().get(parentId)?.completionUnread).toBe(false) })
})

it('publishes relay child running state only through the Controller list', async ({ mock, start }) => {
  const relayParent = 'zr~11223344~parent' as SessionId
  const relayChild = 'zr~11223344~child' as SessionId
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: relayParent, updatedAt: 1, running: false, blank: false, agentAvailable: true,
  }] }))
  mock.remote.session.projections.mockResolvedValue(ok({
    kind: 'sequenced', asOfSeq: 0,
    values: { subagentCatalog: [{ id: relayChild, createdAt: 1, mode: 'continuable', label: 'Child' }] },
  }))
  const client = await start()
  const sessions = client.ctx.sessions
  const status = client.ctx.uiSession.sessionStatus
  await sessions.refresh()
  await sessions.refreshProjections(relayParent)
  await client.flush()
  expect(sessions.list.getSnapshot().byId[relayChild]).toBeDefined()
  expect(status.getSnapshot().get(relayChild)?.running).toBeUndefined()

  mock.streams.push('$events', { type: 'emit', event: 'api-session/status', args: [relayChild, true] })
  await mock.streams.drained('$events')
  await vi.waitFor(() => { expect(status.getSnapshot().get(relayChild)?.running).toBe(true) })
})

it('retains reminders after a stream ends, replaces the reconnect baseline, and reports terminal failure', async ({ mock, start }) => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => { report.mockRestore() })
  let generation = 0
  mock.stream('sessionStatus/follow', (_request, stream) => {
    generation++
    stream.push({ type: 'baseline', items: [{
      sessionId: parentId, completedTurn: generation, failed: generation === 2, readTurn: 0,
      manualUnread: false,
    }] })
    if (generation === 1) stream.end()
    else stream.fail(new RemoteError('session-status/unavailable', 'Reading storage unavailable', {}))
  })
  const client = await start()
  const status = client.ctx.uiSession.sessionStatus
  await vi.waitFor(() => {
    expect(status.getSnapshot().get(parentId)).toMatchObject({ completionUnread: true, completionFailed: true })
    expect(status.readingReady.getSnapshot()).toBe(false)
  })
  expect(generation).toBe(2)
  await expect(status.mark(parentId, false)).rejects.toThrow('Reload the page')
  expect(report).toHaveBeenCalledWith(expect.stringContaining('Reminders could not be synchronized'), expect.any(Error))
})
