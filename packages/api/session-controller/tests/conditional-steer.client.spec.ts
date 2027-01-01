/** Conditional steer route pinning and direct-send payloads through the assembled Gateway client. */
import { createClientTest, webApp, type ClientTestFixtures } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { expect, onTestFinished, vi } from 'vitest'
import type { SessionFollowRequest, SessionHistoryRoute, SessionRequestId } from '../src/types.ts'
import { FOLLOW, followSnapshot } from './remote/session.client.ts'
import { historyValue, plainTurn } from './event-script.client.ts'

const it = createClientTest({ roster: webApp.closure(['@deepseek-ai/dsh-api-session-controller']) })
const LOCAL = SessionId('conditional-local')
const SERVER = 'aabb0011'
const REMOTE = SessionId(`zr~${SERVER}~conditional-remote`)
const OWNER = {
  ownerEpoch: 'conditional-owner',
  supportsHistoryWindowStart: true,
  supportsExpectedPromptTurn: true,
} as const
const ROUTE: SessionHistoryRoute = {
  serverId: SERVER,
  routeEpoch: 'paired-first',
  available: true,
  continuityEpoch: 'paired-continuity',
  supportsExpectedPromptTurn: true,
}
const CONTENT = [{ type: 'text' as const, text: '带图插话' }]

async function emit(mock: RemoteMock, event: string, value: unknown): Promise<void> {
  mock.streams.push('$events', { type: 'emit', event, args: [value] })
  await mock.streams.drained('$events')
}

function catalog(mock: RemoteMock, ...ids: SessionId[]): void {
  mock.remote.session.list.mockResolvedValue(ok({ items: ids.map(sessionId => ({
    sessionId, agentAvailable: true, blank: false, running: false, updatedAt: 1,
  })) }))
}

function follow(mock: RemoteMock): void {
  mock.stream(FOLLOW, ([value], stream) => {
    const request = value as SessionFollowRequest
    stream.push(followSnapshot(historyValue(plainTurn(SessionSeq(0), 1, 'hi', 'done')), request))
  })
}

async function remoteSession(
  mock: RemoteMock,
  start: ClientTestFixtures['start'],
  route: SessionHistoryRoute = ROUTE,
) {
  catalog(mock, REMOTE)
  follow(mock)
  mock.remote.session.prompt.mockResolvedValue(ok({ accepted: true }))
  const { ctx } = await start()
  await ctx.sessions.refresh()
  await emit(mock, 'api-session/history-owner', OWNER)
  await emit(mock, 'api-session/history-route', route)
  const reference = ctx.sessions.retain(REMOTE, { source: 'gateway' })
  onTestFinished(() => { reference.release() })
  await reference.ready
  return { ctx, session: reference.binding.session }
}

it('sends a conditional steer once with the exact turn and verified relay route epoch', async ({ mock, start }) => {
  const { session } = await remoteSession(mock, start)
  const requestId = 'remote-request' as SessionRequestId
  const result = await session.prompt(CONTENT, 'steer', undefined, requestId, { startSeq: SessionSeq(7) },
    ROUTE.routeEpoch, undefined, 4, 'generation-1')
  expect(result).toEqual({ ok: true, value: { accepted: true } })
  expect(mock.remote.session.prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    sessionId: REMOTE,
    requestId,
    mode: 'steer',
    content: CONTENT,
    expectedTurn: { startSeq: SessionSeq(7) },
    expectedRouteEpoch: ROUTE.routeEpoch,
    draftVersion: 4,
    draftGeneration: 'generation-1',
  }), undefined)
})

it('omits relay-only fields for a direct local conditional steer', async ({ mock, start }) => {
  catalog(mock, LOCAL)
  follow(mock)
  mock.remote.session.prompt.mockResolvedValue(ok({ accepted: true }))
  const { ctx } = await start()
  await ctx.sessions.refresh()
  const reference = ctx.sessions.retain(LOCAL, { source: 'gateway' })
  onTestFinished(() => { reference.release() })
  await reference.ready
  const session = reference.binding.session
  const requestId = 'local-request' as SessionRequestId
  const result = await session.prompt(CONTENT, 'steer', undefined, requestId, { startSeq: SessionSeq(3) },
    undefined, undefined, 5, 'generation-local')
  expect(result).toEqual({ ok: true, value: { accepted: true } })
  expect(mock.remote.session.prompt).toHaveBeenCalledOnce()
  const request = mock.remote.session.prompt.mock.calls[0]![0]
  expect(request).toMatchObject({
    sessionId: LOCAL,
    requestId,
    mode: 'steer',
    content: CONTENT,
    expectedTurn: { startSeq: SessionSeq(3) },
    draftVersion: 5,
    draftGeneration: 'generation-local',
  })
  expect(Object.keys(request)).not.toContain('expectedRouteEpoch')
  expect(mock.remote.session.prompt.mock.calls[0]![1]).toBeUndefined()
})

it('refuses a stale or missing route epoch locally and forwards only on the replacement route', async ({ mock, start }) => {
  const { session } = await remoteSession(mock, start)
  await expect(session.prompt(CONTENT, 'steer', undefined, 'first-request' as SessionRequestId,
    { startSeq: SessionSeq(7) }, ROUTE.routeEpoch)).resolves.toEqual({ ok: true, value: { accepted: true } })
  expect(mock.remote.session.prompt).toHaveBeenCalledOnce()
  const next = { ...ROUTE, routeEpoch: 'paired-second' }
  await emit(mock, 'api-session/history-route', next)
  await vi.waitFor(() => { expect(session.getSnapshot().promptRouteEpoch).toBe(next.routeEpoch) })
  await expect(session.prompt(CONTENT, 'steer', undefined, 'stale-request' as SessionRequestId,
    { startSeq: SessionSeq(7) }, ROUTE.routeEpoch)).resolves.toMatchObject({
    ok: false, error: { code: 'prompt-route-mismatch' },
  })
  expect(mock.remote.session.prompt).toHaveBeenCalledOnce()
  await emit(mock, 'api-session/history-route', { ...next, available: false, suspended: true })
  await vi.waitFor(() => { expect(session.getSnapshot().promptRouteEpoch).toBeUndefined() })
  await expect(session.prompt(CONTENT, 'steer', undefined, 'missing-request' as SessionRequestId,
    { startSeq: SessionSeq(7) }, next.routeEpoch)).resolves.toMatchObject({
    ok: false, error: { code: 'prompt-route-mismatch' },
  })
  expect(mock.remote.session.prompt).toHaveBeenCalledOnce()
  await emit(mock, 'api-session/history-route', { ...next, routeEpoch: 'paired-third' })
  await vi.waitFor(() => { expect(session.getSnapshot().promptRouteEpoch).toBe('paired-third') })
  await expect(session.prompt(CONTENT, 'steer', undefined, 'third-request' as SessionRequestId,
    { startSeq: SessionSeq(7) }, 'paired-third')).resolves.toEqual({ ok: true, value: { accepted: true } })
  expect(mock.remote.session.prompt).toHaveBeenCalledTimes(2)
  expect(mock.remote.session.prompt.mock.calls[1]![0]).toMatchObject({
    requestId: 'third-request',
    expectedTurn: { startSeq: SessionSeq(7) },
    expectedRouteEpoch: 'paired-third',
  })
})

it('withholds prompt route authority from a route without conditional steering support', async ({ mock, start }) => {
  const incapable: SessionHistoryRoute = {
    serverId: SERVER, routeEpoch: 'paired-incapable', available: true, continuityEpoch: 'paired-continuity',
  }
  const { session } = await remoteSession(mock, start, incapable)
  expect(session.getSnapshot().promptRouteEpoch).toBeUndefined()
  await expect(session.prompt(CONTENT, 'steer', undefined, 'incapable-request' as SessionRequestId,
    { startSeq: SessionSeq(7) }, incapable.routeEpoch)).resolves.toMatchObject({
    ok: false, error: { code: 'prompt-route-mismatch' },
  })
  expect(mock.remote.session.prompt).not.toHaveBeenCalled()
})
