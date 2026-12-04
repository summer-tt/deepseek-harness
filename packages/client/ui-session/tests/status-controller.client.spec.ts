/** Running-state ownership across the real Controller catalog and UI status source. */
import { expect, vi } from 'vitest'
import { RemoteMock, ok } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, remoteDefaultResponses, TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionCompletionReadState, SessionFollowFrame } from '@deepseek-ai/dsh-api-session-controller/types'

const plan = { roster: webApp.closure(['@deepseek-ai/dsh-client-ui-session']) }
const it = createClientTest(plan)
const parentId = 'status-parent' as SessionId
const childId = 'status-child' as SessionId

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
  const ui = client.ctx.uiSession
  await sessions.refresh()
  await sessions.refreshProjections(parentId)
  await client.flush()
  expect(sessions.list.getSnapshot().ids).toEqual([parentId])
  expect(sessions.binding(childId)).toBeUndefined()
  expect(ui.sessionStatus.getSnapshot().get(childId)).toMatchObject({ running: undefined, completionUnread: false })

  mock.streams.push('$events', { type: 'emit', event: 'api-session/status', args: [childId, true] })
  await mock.streams.drained('$events')
  await client.flush()
  expect(ui.sessionStatus.getSnapshot().get(childId)).toMatchObject({ running: true, completionUnread: false })

  mock.streams.push('$events', { type: 'emit', event: 'api-session/activity', args: [parentId, 2] })
  await mock.streams.drained('$events')
  await client.flush()
  expect(sessions.list.getSnapshot().byId[parentId]?.updatedAt).toBe(2)
  expect(ui.sessionStatus.getSnapshot().get(childId)).toMatchObject({ running: true, completionUnread: false })

  mock.streams.push('$events', { type: 'emit', event: 'api-session/status', args: [childId, false] })
  await mock.streams.drained('$events')
  await client.flush()
  expect(ui.sessionStatus.getSnapshot().get(childId)).toMatchObject({ running: false, completionUnread: true })

  using reference = sessions.retain(childId, { source: 'mainView' })
  await reference.ready
  expect(sessions.list.getSnapshot().ids).not.toContain(childId)
  await vi.waitFor(() => {
    expect(ui.sessionStatus.getSnapshot().get(childId)).toMatchObject({ running: false, completionUnread: false })
  })
  reference.release()
  await client.flush()
  expect(ui.sessionStatus.getSnapshot().get(childId)?.completionUnread).toBe(false)
})

it('converges two renderers on the Host read position and ignores delayed acknowledgements for retired receipts', async ({}) => {
  const mock = RemoteMock.create().load(remoteDefaultResponses)
  const endpoint = 'sessionStatus/follow'
  mock.stream(endpoint, (_request, stream) => { stream.push({ type: 'baseline', items: [] }) })
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId: parentId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
  }, {
    sessionId: childId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
  }] }))
  mock.stream('session/follow', (_request, stream) => {
    stream.push({
      type: 'snapshot',
      header: { version: SESSION_FORMAT_VERSION, id: parentId, createdAt: 1, isSeeded: false },
      cursor: -1, records: [], hasMore: false,
      projections: { asOfSeq: -1, values: {} }, assistantStream: { revision: 0 },
    } satisfies SessionFollowFrame)
  })
  const receipt = (seq: number, id = parentId): SessionCompletionReadState => ({
    sessionId: id, completedTurn: seq, failed: false, readTurn: 0, manualUnread: false,
    completion: { seq, token: `receipt-${seq}`, time: seq + 10 }, completionRead: false,
  })
  const first = receipt(2)
  const second = receipt(4)
  const child = receipt(1, childId)
  const response = Promise.withResolvers<ReturnType<typeof ok<{ marked: boolean }>>>()
  mock.remote.sessionStatus.mark.mockImplementationOnce(async () => response.promise)
  mock.remote.sessionStatus.mark.mockResolvedValueOnce(ok({ marked: false }))
  mock.remote.sessionStatus.mark.mockResolvedValue(ok({ marked: true }))
  const left = await TestClient.start(plan, mock)
  try {
    const right = await TestClient.start(plan, mock)
    try {
      await mock.streams.opened(endpoint, 2)
      const leftUi = left.ctx.uiSession
      const rightUi = right.ctx.uiSession
      await Promise.all([left.ctx.sessions.refresh(), right.ctx.sessions.refresh()])
      using reference = left.ctx.sessions.retain(parentId, { source: 'mainView' })
      const binding = await reference.ready
      const snapshot = () => binding.session.getSnapshot()
      expect(snapshot()).toMatchObject({ openState: 'open', historyAvailability: 'confirmed' })
      expect(left.ctx.sessions.list.getSnapshot().byId[parentId]?.retainedBy.mainView).toBe(1)
      expect(left.ctx.remoteAccess.source('session', parentId, 'sessionStatus/mark').getSnapshot()).toBe(true)
      const rows = () => [leftUi, rightUi].map(ui => ui.sessionStatus.getSnapshot())
      const unread = () => rows().map(row => row.get(parentId)?.completionUnread)
      const mark = () => leftUi.markCompletionRead(binding, rows()[0]!.get(parentId)!.unreadCompletion!,
        snapshot().historyEpoch, new AbortController().signal)
      const publish = async (frame: object) => {
        expect(mock.streams.push(endpoint, frame)).toBe(2)
        await mock.streams.drained(endpoint)
        await Promise.all([left.flush(), right.flush()])
      }
      mock.streams.push('$events', { type: 'emit', event: 'api-session/status', args: [childId, true] })
      mock.streams.push('$events', { type: 'emit', event: 'api-session/status', args: [childId, false] })
      await mock.streams.drained('$events')
      await Promise.all([left.flush(), right.flush()])
      expect(rows().map(row => row.get(childId)?.completionUnread)).toEqual([true, true])
      await publish({ type: 'baseline', items: [] })
      expect(rows().map(row => row.get(childId)?.completionUnread)).toEqual([true, true])
      await publish({ type: 'changed', state: first })
      expect(unread()).toEqual([true, true])
      const oldMark = mark()
      await vi.waitFor(() => { expect(mock.remote.sessionStatus.mark).toHaveBeenCalledTimes(1) })
      await publish({ type: 'changed', state: second })
      response.resolve(ok({ marked: true }))
      await oldMark
      expect(unread()).toEqual([true, true])
      await mark()
      expect(mock.remote.sessionStatus.mark).toHaveBeenCalledTimes(2)
      expect(unread()).toEqual([true, true])
      await mark()
      expect(mock.remote.sessionStatus.mark).toHaveBeenCalledTimes(3)
      expect(unread()).toEqual([true, true])
      await publish({ type: 'baseline', items: [child, { ...second, completionRead: true }] })
      expect(unread()).toEqual([false, false])
      expect(rows().map(row => row.get(childId)?.completionUnread)).toEqual([true, true])
      await publish({ type: 'baseline', items: [child, { ...second, completion: null }] })
      expect(rows().map(row => row.get(parentId)?.unreadCompletion)).toEqual([undefined, undefined])
      await publish({ type: 'baseline', items: [] })
      expect(rows().map(row => row.get(childId)?.completionUnread)).toEqual([false, false])
    } finally {
      await right.dispose()
    }
  } finally {
    await left.dispose()
  }
  mock.assertNoUnmatched()
})
