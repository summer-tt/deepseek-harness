/** Recovery through the assembled Gateway, Connection, and Session reference services. */
import { createClientTest, TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { ok, type RemoteMock, type StreamHandle } from '@deepseek-ai/dsh-remote-mock'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { expect, onTestFinished, vi } from 'vitest'
import type { SessionFollowRequest } from '../src/types.ts'
import { FOLLOW, followSnapshot } from './remote/session.client.ts'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    mainView: unknown
    recentViews: unknown
    sidechat: unknown
  }
}

const plan = { roster: webApp.closure(['@deepseek-ai/dsh-api-session-controller']) }
const it = createClientTest(plan)
const OWNER = { ownerEpoch: 'window-owner', supportsHistoryWindowStart: true }
const ROUTE = { serverId: 'aabbcc11', routeEpoch: 'one', continuityEpoch: 'pair', available: true }
const recent = { source: 'recentViews' } as const
const main = { source: 'mainView' } as const
const side = { source: 'sidechat' } as const

function fixture(mock: RemoteMock, relay = false) {
  const ids = Array.from({ length: 15 }, (_, i) => SessionId(`${relay ? 'zr~aabbcc11~' : ''}session-${String(i)}`))
  mock.remote.session.list.mockResolvedValue(ok({ items: ids.map(sessionId => ({
    sessionId, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  })) }))
  const openings: { id: SessionId; request: SessionFollowRequest; stream: StreamHandle; publish: () => void }[] = []
  mock.stream(FOLLOW, ([value], stream) => {
    const request = value as SessionFollowRequest
    const { address } = request
    const id = address.kind === 'session' ? address.sessionId : address.childSessionId
    const publish = (): void => { stream.push(followSnapshot({ records: [], hasMore: false }, request)) }
    openings.push({ id, request, stream, publish })
  })
  async function emit(event: string, value: unknown): Promise<void> {
    mock.streams.push('$events', { type: 'emit', event, args: [value] })
    await mock.streams.drained('$events')
  }
  async function publishInitial(count: number): Promise<void> {
    await mock.streams.opened(FOLLOW, count)
    for (const opening of openings.splice(0)) opening.publish()
  }
  return { ids, openings, emit, publishInitial }
}

it('admits every cold view immediately, then budgets physical retries per opening and promotes a retained main view', async ({ mock, start }) => {
  const { ids, openings, publishInitial } = fixture(mock)
  const { ctx } = await start()
  const connection = ctx.get('connection') as ConnectionHandle
  const report = vi.spyOn(connection, 'reportDiagnostic')
  await ctx.sessions.refresh()
  const refs = ids.slice(0, 10).map(id => ctx.sessions.retain(id, recent))
  using tab = ctx.sessions.retain(ids[10]!, side)
  using visible = ctx.sessions.retain(ids[11]!, main)
  await publishInitial(12)
  await Promise.all([...refs, tab, visible].map(ref => ref.ready))
  expect(mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('carrier lost'))).toBe(12)
  await vi.waitFor(() => { expect(openings.map(item => item.id)).toEqual([ids[11], ids[10], ids[0]]) })
  expect(report).toHaveBeenCalledWith({
    event: 'connection.history_recovery', active: 3, queued: 9, mainView: 1, sidechat: 1, recentViews: 10, other: 0, batch: 12, sessions: 12,
  })
  // A healthy replacement stays subscribed after publishing. The next recent view still gets a slot.
  openings[2]!.publish()
  await vi.waitFor(() => { expect(openings[3]?.id).toBe(ids[1]) })
  expect(openings[2]!.stream.signal.aborted).toBe(false)
  expect(refs[0]!.binding.session.getSnapshot().historyAvailability).toBe('confirmed')
  using cold = ctx.sessions.retain(ids[12]!, recent)
  await vi.waitFor(() => { expect(openings[4]?.id).toBe(ids[12]) })
  openings[4]!.publish()
  await cold.ready

  using promoted = ctx.sessions.retain(ids[9]!, main)
  using parked = ctx.sessions.retain(ids[11]!, recent)
  visible.release()
  await vi.waitFor(() => { expect(openings[5]?.id).toBe(ids[9]) })
  expect(openings.filter(item => item.stream.signal.aborted).map(item => item.id)).toEqual([ids[11]])
  expect(promoted.binding).toBe(refs[9]!.binding)
  for (const ref of refs) ref.release()
  parked.release()
  tab.release()
  openings[5]!.publish()
  await vi.waitFor(() => { expect(promoted.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  expect(openings).toHaveLength(6)
  expect(report).toHaveBeenLastCalledWith({
    event: 'connection.history_recovery', active: 0, queued: 0, mainView: 0, sidechat: 0, recentViews: 0, other: 0, batch: 0, sessions: 0,
  })
})

for (const target of ['cold', 'restored']) {
  it(`returns the old main view to the queue when switching to a ${target} session`, async ({ mock, start }) => {
    const { ids, openings, publishInitial } = fixture(mock)
    const { ctx } = await start()
    await ctx.sessions.refresh()
    using visible = ctx.sessions.retain(ids[0]!, main)
    using first = ctx.sessions.retain(ids[1]!, recent)
    using second = ctx.sessions.retain(ids[2]!, recent)
    using third = ctx.sessions.retain(ids[3]!, recent)
    await publishInitial(4)
    await Promise.all([visible, first, second, third].map(ref => ref.ready))
    expect(mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('carrier lost'))).toBe(4)
    await vi.waitFor(() => { expect(openings.map(item => item.id)).toEqual(ids.slice(0, 3)) })
    if (target === 'restored') {
      openings[1]!.publish()
      await vi.waitFor(() => { expect(openings[3]?.id).toBe(ids[3]) })
    }
    using selected = ctx.sessions.retain(ids[target === 'cold' ? 4 : 1]!, main)
    using parked = ctx.sessions.retain(ids[0]!, recent)
    visible.release()
    await vi.waitFor(() => { expect(openings[0]!.stream.signal.aborted).toBe(true) })
    if (target === 'cold') {
      await vi.waitFor(() => { expect(openings[3]?.id).toBe(ids[4]) })
      openings[3]!.publish()
    }
    await selected.ready
    expect(openings.slice(1).every(item => !item.stream.signal.aborted)).toBe(true)
    expect(openings).toHaveLength(4)
    second.release()
    third.release()
    await vi.waitFor(() => { expect(openings.at(-1)?.id).toBe(parked.sessionId) })
  })
}

it('reuses the queued side tab for a command lookup, cancels the last connected owner and frees a failed slot', async ({ mock, start }) => {
  const { ids, openings, emit, publishInitial } = fixture(mock)
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit('api-session/history-owner', OWNER)
  using first = ctx.sessions.retain(ids[0]!, side)
  using second = ctx.sessions.retain(ids[1]!, side)
  using third = ctx.sessions.retain(ids[2]!, side)
  using reserved = ctx.sessions.retain(ids[3]!, { source: 'gateway', connection: false })
  using cancelled = ctx.sessions.retain(ids[3]!, recent)
  using next = ctx.sessions.retain(ids[4]!, recent)
  await publishInitial(5)
  await Promise.all([first, second, third, cancelled, next].map(ref => ref.ready))
  await emit('api-session/history-owner', { ...OWNER, ownerEpoch: 'next' })
  await vi.waitFor(() => { expect(openings.map(item => item.id)).toEqual(ids.slice(0, 2)) })
  const lookup = vi.fn(() => 'commands')
  const result = ctx.sessions.using(ids[2]!, { source: 'controllerOperation' }, lookup)
  cancelled.release()
  expect(reserved.binding.session.getSnapshot().openState).toBe('cold')
  openings[0]!.stream.fail(new RemoteError('gateway/internal', 'failed opening', {}))
  await vi.waitFor(() => { expect(openings[2]?.id).toBe(ids[2]) })
  expect(lookup).not.toHaveBeenCalled()
  expect(first.binding.session.getSnapshot().openState).toBe('error')
  openings[2]!.publish()
  expect(await result).toBe('commands')
  expect(lookup).toHaveBeenCalledOnce()
  await vi.waitFor(() => { expect(openings[3]?.id).toBe(ids[4]) })
  expect(openings.map(item => item.id)).toEqual([ids[0], ids[1], ids[2], ids[4]])
  expect(ctx.sessions.retainInfo(ids[2]!).getSnapshot().referenceCount).toBe(1)
})

it('keeps recent views progressing beside side tabs and drops only a cancelled lookup sharing their wait', async ({ mock, start }) => {
  const { ids, openings, emit, publishInitial } = fixture(mock)
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit('api-session/history-owner', OWNER)
  const refs = ids.slice(0, 8).map((id, i) => ctx.sessions.retain(id, i < 4 ? recent : side))
  await publishInitial(8)
  await Promise.all(refs.map(ref => ref.ready))
  await emit('api-session/history-owner', { ...OWNER, ownerEpoch: 'next' })
  await vi.waitFor(() => { expect(openings.map(item => item.id)).toEqual([ids[4], ids[0]]) })
  const controller = new AbortController()
  const lookup = vi.fn()
  const waiting = ctx.sessions.using(ids[5]!, { source: 'controllerOperation', signal: controller.signal }, lookup)
  controller.abort(new Error('lookup cancelled'))
  await expect(waiting).rejects.toThrow('lookup cancelled')
  expect(ctx.sessions.retainInfo(ids[5]!).getSnapshot().retainedBy).toEqual({ sidechat: 1 })
  for (let i = 0; i < refs.length; i++) {
    await mock.streams.opened(FOLLOW, refs.length + i + 1)
    openings[i]!.publish()
  }
  await vi.waitFor(() => { expect(refs.every(ref => ref.binding.session.getSnapshot().openState === 'open')).toBe(true) })
  expect(lookup).not.toHaveBeenCalled()
  expect(openings.map(item => item.id)).toEqual([ids[4], ids[0], ids[5], ids[1], ids[6], ids[2], ids[7], ids[3]])
  for (const ref of refs) ref.release()
})

it('withdraws queued and active relay openings on another disconnect, then applies only current route grants', async ({ mock, start }) => {
  const { ids, openings, emit, publishInitial } = fixture(mock, true)
  const { ctx, connection } = await start()
  await ctx.sessions.refresh()
  await emit('api-session/history-owner', OWNER)
  await emit('api-session/history-route', ROUTE)
  const refs = ids.slice(0, 6).map(id => ctx.sessions.retain(id, recent))
  await publishInitial(6)
  await Promise.all(refs.map(ref => ref.ready))
  for (const generation of [2, 3]) {
    connection.reconnect()
    await vi.waitFor(() => { expect(connection.generation.getSnapshot()?.id).toBe(generation) })
    await emit('api-session/history-owner', OWNER)
    expect(openings.every(item => item.stream.signal.aborted)).toBe(true)
    const startIndex = openings.length
    const routeEpoch = `leg-${String(generation)}`
    await emit('api-session/history-route', { ...ROUTE, routeEpoch })
    await vi.waitFor(() => { expect(openings).toHaveLength(startIndex + 2) })
    expect(openings.slice(startIndex).map(item => item.request.historyRouteEpoch)).toEqual([routeEpoch, routeEpoch])
  }
  await emit('api-session/history-unshared', { serverId: ROUTE.serverId, routeEpoch: 'leg-3', sessionId: ids[3] })
  openings[2]!.publish()
  await vi.waitFor(() => { expect(openings[4]?.id).toBe(ids[2]) })
  openings[3]!.publish()
  await vi.waitFor(() => { expect(openings[5]?.id).toBe(ids[4]) })
  expect(refs[3]!.binding.session.getSnapshot().openState).toBe('error')
  const withdrawn = await ctx.sessions.using(ids[3]!, { source: 'controllerOperation' }, ref => ref.binding.session.getSnapshot())
  expect(withdrawn).toMatchObject({ openState: 'error', historyAvailability: 'unavailable' })
  await emit('api-session/history-route', { ...ROUTE, routeEpoch: 'leg-3', available: false })
  await vi.waitFor(() => { expect(openings.every(item => item.stream.signal.aborted)).toBe(true) })
  expect(openings).toHaveLength(6)
  for (const ref of refs) {
    expect(ref.binding.session.getSnapshot().historyAvailability).toBe('unavailable')
    if (ref !== refs[3]) ref.release()
  }
  await emit('api-session/history-route', { ...ROUTE, routeEpoch: 'leg-4' })
  await vi.waitFor(() => { expect(openings[6]?.request).toMatchObject({ historyRouteEpoch: 'leg-4', address: { sessionId: ids[3] } }) })
  openings[6]!.publish()
  await vi.waitFor(() => { expect(refs[3]!.binding.session.getSnapshot().historyAvailability).toBe('confirmed') })
  refs[3]!.release()
})

it('keeps budgets independent across windows and aborts only the closing window’s waiting and active work', async ({ mock }) => {
  const { ids, openings, publishInitial } = fixture(mock)
  const left = await TestClient.start(plan, mock)
  onTestFinished(() => left.dispose())
  const right = await TestClient.start(plan, mock)
  onTestFinished(() => right.dispose())
  await Promise.all([left.ctx.sessions.refresh(), right.ctx.sessions.refresh()])
  const first = ids.slice(0, 4).map(id => left.ctx.sessions.retain(id, recent))
  const second = ids.slice(4, 8).map(id => right.ctx.sessions.retain(id, recent))
  await publishInitial(8)
  await Promise.all([...first, ...second].map(ref => ref.ready))
  expect(mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('retry both windows'))).toBe(8)
  await vi.waitFor(() => { expect(openings.map(item => item.id)).toEqual([ids[0], ids[1], ids[4], ids[5]]) })
  await left.dispose()
  expect(openings.map(item => item.stream.signal.aborted)).toEqual([true, true, false, false])
  openings[2]!.publish()
  openings[3]!.publish()
  await vi.waitFor(() => { expect(openings.slice(4).map(item => item.id)).toEqual([ids[6], ids[7]]) })
  for (const ref of second) ref.release()
})
