/**
 * Session Controller Client apply inside the assembled client: Remote events
 * arriving as emit frames on the `$events` stream, the control stream over
 * the real Connection, and Agent Context identity through the Typert registry.
 */
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, type TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { isTypertOwnedValue } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, vi, type MockInstance } from 'vitest'
import { ClientSessions } from '../src/client/sessions/service.ts'
import type { SessionListValue } from '../src/types.ts'

const SELF = '@deepseek-ai/dsh-api-session-controller'
const ROSTER = webApp.closure([SELF])
const it = createClientTest({ roster: ROSTER })
const EVENTS = '$events'
const CONTROL = 'session/control'
const BASELINE = { type: 'baseline', value: { projections: {} } }
/** The first client boot pays the cold module transform of the cone. */
const COLD_BOOT_TIMEOUT_MS = 60_000

const sid = (value: string): SessionId => value as SessionId

afterEach(() => {
  vi.restoreAllMocks()
})

async function bench(start: () => Promise<TestClient>) {
  const client = await start()
  return { client, sessions: client.ctx.sessions as ClientSessions }
}

/** Deliver one Remote event the way the Host forwards it: an emit frame on the `$events` stream, consumed by the client. */
async function emit(mock: RemoteMock, event: string, ...args: unknown[]): Promise<void> {
  mock.streams.push(EVENTS, { type: 'emit', event, args })
  await mock.streams.drained(EVENTS)
}

function baselines(accept: MockInstance): number {
  return accept.mock.calls.filter(([frame]) => (frame as { type: string }).type === 'baseline').length
}

describe('Session Controller Client apply', () => {
  for (const visible of [true, false]) it(`checks live sidechat ownership at refusal (visible=${visible})`, async ({ mock, start }) => {
    const id = sid('zr~11223344~side')
    const { client, sessions } = await bench(start)
    const relieved = vi.fn()
    const off = client.ctx.on('session/stream-pressure', relieved)
    try {
      await emit(mock, 'api-session/added', { agentAvailable: true, sessionId: id, updatedAt: 1, running: false, blank: false })
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().ids).toContain(id) })
      using cached = sessions.retain(id, { source: 'sidechat', connection: false })
      expect(mock.log.requests('session/follow')).toHaveLength(0)
      mock.stream('session/follow', (_args, stream) => { stream.push({ type: 'stream-pressure' }) })
      using background = sessions.retain(id, { source: 'recentViews', connection: !visible })
      using tab = sessions.retain(id, { source: 'sidechat', connection: visible })
      expect(sessions.retainInfo(id).getSnapshot().connectedBy).toEqual(visible ? { sidechat: 1 } : { recentViews: 1 })
      await vi.waitFor(() => { expect(mock.log.requests('session/follow')).toHaveLength(1) })
      await mock.streams.drained('session/follow')
      expect(relieved).toHaveBeenCalledTimes(visible ? 1 : 0)
      expect(cached.binding).toBe(tab.binding)
      expect(background.binding).toBe(tab.binding)
    } finally { off() }
  }, COLD_BOOT_TIMEOUT_MS)

  it('routes a refused relay opening to the foreground owner without publishing a journal frame', async ({ mock, start }) => {
    const id = sid('zr~11223344~incoming')
    mock.stream('session/follow', (_args, stream) => {
      stream.push({ type: 'stream-pressure' })
      stream.push({ type: 'stream-pressure' })
    })
    const { client, sessions } = await bench(start)
    const relieved = vi.fn()
    const off = client.ctx.on('session/stream-pressure', relieved)
    try {
      await emit(mock, 'api-session/added', { agentAvailable: true, sessionId: id, updatedAt: 1, running: false, blank: true })
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().ids).toContain(id) })
      using ref = sessions.retain(id, { source: 'mainView' })
      await vi.waitFor(() => { expect(relieved).toHaveBeenCalledExactlyOnceWith(id) })
      expect(ref.binding.session.getSnapshot().openState).toBe('loading')
    } finally { off() }
  }, COLD_BOOT_TIMEOUT_MS)

  it('routes Remote events from the $events stream into the object layer and runs handleConnected once per generation', async ({ mock, start }) => {
    const connected = vi.spyOn(ClientSessions.prototype, 'handleConnected')
    const error = vi.spyOn(ClientSessions.prototype, 'handleSessionError')
    const { client, sessions } = await bench(start)
    // The first generation's `connection/reset` already ran it; apply itself saw no Host yet.
    await vi.waitFor(() => { expect(connected).toHaveBeenCalledOnce() })

    await emit(mock, 'api-session/added', { agentAvailable: true, sessionId: sid('session-1'), updatedAt: 1, running: false, blank: true })
    await vi.waitFor(() => {
      expect(sessions.list.getSnapshot().byId[sid('session-1')]).toMatchObject({ running: false, updatedAt: 1 })
    })

    await emit(mock, 'api-session/status', sid('session-1'), true)
    await emit(mock, 'api-session/activity', sid('session-1'), 9)
    await emit(mock, 'api-session/error', sid('session-1'), 'agent failed')
    await emit(mock, 'api-session/title-refreshed', sid('session-1'), { kind: 'sequenced', asOfSeq: 12, values: { title: 'BDF' } })
    await vi.waitFor(() => {
      expect(sessions.list.getSnapshot().byId[sid('session-1')]).toMatchObject({ running: true, updatedAt: 9, title: 'BDF' })
    })
    expect(error).toHaveBeenCalledWith(sid('session-1'), 'agent failed')

    await emit(mock, 'api-session/removed', sid('session-1'))
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().byId[sid('session-1')]).toBeUndefined() })

    client.connection.reconnect()
    await mock.streams.opened(EVENTS, 2)
    await vi.waitFor(() => { expect(connected).toHaveBeenCalledTimes(2) })
  }, COLD_BOOT_TIMEOUT_MS)

  it('negotiates snapshots per event stream and restores a missing Session before confirmation finishes', async ({ mock, start }) => {
    const id = sid('zr~11223344~first')
    const clientIds = ['97101d2a-491e-45ab-bbe1-30796704816d', '379bf572-ab1b-4795-b6a6-20b2e3af3922']
    let opens = 0
    mock.stream(EVENTS, (_args, stream) => {
      stream.push({ type: 'ready', clientId: clientIds[opens++], host: { home: '/home/mock' } })
    })
    const list = mock.remote.session.list
    const offer = ok({ items: [], deferredRelayServers: ['11223344'], relaySnapshotVersion: 1 as const })
    const confirmation = Promise.withResolvers<RemoteResult<SessionListValue>>()
    list.mockResolvedValue(offer).mockResolvedValueOnce(offer).mockReturnValueOnce(confirmation.promise)
    const { client, sessions } = await bench(start)
    const initial = { incrementalRelay: true }
    const confirm = (index: number) => ({ ...initial, relaySnapshotVersion: 1, relayEventClientId: clientIds[index] })
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })
    expect(list.mock.calls.map(([request]) => request)).toEqual([initial, confirm(0)])
    expect(sessions.list.getSnapshot().phase).toBe('ready')
    const snapshot = { serverId: '11223344', revision: 8, complete: true, changedSessionIds: [], items: [
      { sessionId: id, updatedAt: 8, blank: false, agentAvailable: false, running: false },
    ] }
    await emit(mock, 'api-session/relay-snapshot', snapshot)
    expect(sessions.list.getSnapshot().ids).toContain(id)
    confirmation.resolve(offer)
    await sessions.refresh()
    expect(list.mock.calls.at(-1)?.[0]).toEqual(confirm(0))
    await emit(mock, 'api-session/removed', id)
    await emit(mock, 'api-session/relay-snapshot', snapshot)
    expect(sessions.list.getSnapshot().ids).not.toContain(id)
    await emit(mock, 'api-session/relay-snapshot', { ...snapshot, revision: 9 })
    expect(sessions.list.getSnapshot().ids).toContain(id)
    client.connection.reconnect()
    await mock.streams.opened(EVENTS, 2)
    await vi.waitFor(() => { expect(list.mock.calls.slice(-2).map(([request]) => request)).toEqual([initial, confirm(1)]) })
    await emit(mock, 'api-session/relay-snapshot', { ...snapshot, revision: 1, items: [] })
    expect(sessions.list.getSnapshot().ids).not.toContain(id)
  })

  it('restores catalog and retained children after a lost status without adding them to the roster', async ({ mock, start }) => {
    const serverId = '11223344'
    const parent = sid('zr~11223344~parent')
    const child = sid('zr~11223344~child')
    const retained = sid('zr~11223344~retained')
    const clientId = '97101d2a-491e-45ab-bbe1-30796704816d'
    mock.stream(EVENTS, (_args, stream) => {
      stream.push({ type: 'ready', clientId, host: { home: '/home/mock' } })
    })
    const list = mock.remote.session.list
    list.mockResolvedValue(ok({ items: [], deferredRelayServers: [serverId], relaySnapshotVersion: 1, relaySyncVersion: 1 }))
    const { sessions } = await bench(start)
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })
    using ref = sessions.retain({ parentSessionId: parent, childSessionId: retained, mode: 'continuable' },
      { source: 'gateway', connection: false })
    await ref.ready
    sessions.handleControlFrame({ type: 'projection', sessionId: parent, seq: 1,
      changes: [{ key: 'subagentCatalog', val: [{ id: child, createdAt: 1, mode: 'continuable' }] }] })
    const row = (id: SessionId) => sessions.list.getSnapshot().byId[id]
    expect(row(child)).not.toHaveProperty('agentAvailable')
    expect(row(retained)).not.toHaveProperty('agentAvailable')
    const state = { serverId, relayEventClientId: clientId, requiresRoute: false, state: 'pending' }
    const items = [child, retained].map(sessionId => ({ sessionId, parentSessionId: parent, origin: 'subagent',
      updatedAt: 10, running: true, blank: false, agentAvailable: true }))
    const baseline = { serverId, relayEventClientId: clientId, relaySyncVersion: 1, revision: 1,
      complete: true, items, changedSessionIds: [] }
    await emit(mock, 'api-session/relay-snapshot', baseline)
    expect(row(child)).toMatchObject({ running: true, agentAvailable: true })
    expect(ref.binding.session.getSnapshot().running).toBe(true)
    using acquired = sessions.retain(child, { source: 'gateway', connection: false })
    await acquired.ready
    expect(acquired.binding.session.getSnapshot().running).toBe(true)
    acquired.release()
    expect(sessions.binding(child)).toBeUndefined()
    for (const id of [child, retained]) await emit(mock, 'api-session/status', id, true)
    await emit(mock, 'api-session/relay-sync-state', state)
    const idle = items.map(item => ({ ...item, running: false, agentAvailable: false }))
    await emit(mock, 'api-session/relay-snapshot', { ...baseline, revision: 2, items: idle })
    await emit(mock, 'api-session/status', child, true, { relayRevision: 1 })
    expect(sessions.list.getSnapshot().ids).toEqual([])
    expect(ref.binding.session.getSnapshot().running).toBe(false)
    for (const id of [child, retained]) {
      expect(row(id)).toMatchObject({ running: false, agentAvailable: false, parentId: parent })
      await emit(mock, 'api-session/status', id, true)
      expect(row(id)).toMatchObject({ running: true, agentAvailable: true })
    }
    expect(ref.binding.session.getSnapshot().running).toBe(true)
  })

  it('withdraws child status from retained, catalog and listed rows until the address is authorized again', async ({ mock, start }) => {
    const serverId = '11223344'
    const parent = sid('zr~11223344~parent')
    const retained = sid('zr~11223344~retained')
    const listed = sid('zr~11223344~listed')
    const catalog = sid('zr~11223344~catalog')
    const other = sid('zr~11223344~other')
    const relayEventClientId = '97101d2a-491e-45ab-bbe1-30796704816d'
    mock.stream(EVENTS, (_args, stream) => {
      stream.push({ type: 'ready', clientId: relayEventClientId, host: { home: '/home/mock' } })
    })
    const list = mock.remote.session.list
    list.mockResolvedValue(ok({ items: [], deferredRelayServers: [serverId], relaySnapshotVersion: 1, relaySyncVersion: 1 }))
    const { sessions } = await bench(start)
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })
    const route = { serverId, routeEpoch: 'one', available: true }
    await emit(mock, 'api-session/history-owner', { ownerEpoch: 'local-owner', supportsHistoryWindowStart: true })
    await emit(mock, 'api-session/history-route', route)
    using ref = sessions.retain({ parentSessionId: parent, childSessionId: retained, mode: 'continuable' },
      { source: 'gateway', connection: false })
    await ref.ready
    const child = (sessionId: SessionId) => ({ sessionId, origin: 'subagent', running: true, agentAvailable: true, updatedAt: 1, blank: false })
    await emit(mock, 'api-session/added', { ...child(listed), parentSessionId: parent })
    await emit(mock, 'api-session/added', child(other))
    sessions.handleControlFrame({ type: 'projection', sessionId: parent, seq: 1,
      changes: [{ key: 'subagentCatalog', val: [{ id: catalog, createdAt: 1, mode: 'continuable' }] }] })
    const row = (id: SessionId) => sessions.list.getSnapshot().byId[id]
    for (const id of [catalog, retained]) {
      await emit(mock, 'api-session/status', id, true)
      expect(row(id)?.running).toBe(true)
      await emit(mock, 'api-session/history-unshared', { ...route, sessionId: id })
      await emit(mock, 'api-session/status', id, true)
      expect(row(id)).toBeUndefined()
    }
    expect(ref.binding.session.getSnapshot().running).toBe(false)
    const next = { ...route, routeEpoch: 'two' }
    await emit(mock, 'api-session/history-route', next)
    const snapshot = { serverId, relayEventClientId, relaySyncVersion: 1, revision: 1, routeEpoch: next.routeEpoch,
      complete: true, items: [child(retained), child(listed), child(other)], changedSessionIds: [] }
    await emit(mock, 'api-session/relay-snapshot', snapshot)
    expect(ref.binding.session.getSnapshot().running).toBe(true)
    expect(row(listed)?.running).toBe(true)
    await emit(mock, 'api-session/history-unshared', { ...next, sessionId: parent })
    for (const id of [listed, retained]) await emit(mock, 'api-session/status', id, true)
    await emit(mock, 'api-session/relay-snapshot', { ...snapshot, revision: 2 })
    expect(row(retained)).toBeUndefined()
    expect(row(listed)).toBeUndefined()
    expect(ref.binding.session.getSnapshot().running).toBe(false)
    using reopened = sessions.retain({ parentSessionId: parent, childSessionId: listed, mode: 'continuable' },
      { source: 'gateway', connection: false })
    await reopened.ready
    expect(reopened.binding.session.getSnapshot().running).toBe(false)
    await sessions.refresh()
    expect(reopened.binding.session.getSnapshot().running).toBe(false)
    await emit(mock, 'api-session/history-route', { ...route, routeEpoch: 'three' })
    const items = [child(retained), child(listed), { ...child(other), running: false }]
    await emit(mock, 'api-session/relay-snapshot', { ...snapshot, revision: 3, routeEpoch: 'three', items })
    expect(row(retained)).toBeUndefined()
    expect(row(listed)).toBeUndefined()
    expect(row(other)?.running).toBe(false)
    expect(ref.binding.session.getSnapshot().running).toBe(false)
    await emit(mock, 'api-session/relay-snapshot', { ...snapshot, revision: 4, routeEpoch: 'three',
      items: [child(other), ...[retained, listed].map(id => ({ ...child(id), parentSessionId: parent }))] })
    expect(row(retained)?.running).toBe(true)
    expect(row(listed)?.running).toBe(true)
    expect(ref.binding.session.getSnapshot().running).toBe(true)
    expect(reopened.binding.session.getSnapshot().running).toBe(true)
  })

  it('keeps a failed relay list retryable until this window applies a route-bound snapshot', async ({ mock, start }) => {
    const serverId = '11223344'
    const relayEventClientId = '97101d2a-491e-45ab-bbe1-30796704816d'
    const id = sid(`zr~${serverId}~first`)
    mock.stream(EVENTS, (_args, stream) => {
      stream.push({ type: 'ready', clientId: relayEventClientId, host: { home: '/home/mock' } })
    })
    const list = mock.remote.session.list
    const headers = { incrementalRelay: true, relayEventClientId, relaySnapshotVersion: 1, relaySyncVersion: 1 }
    list.mockResolvedValue(ok({
      items: [], deferredRelayServers: [serverId], relaySnapshotVersion: 1, relaySyncVersion: 1, relaySyncServers: [serverId],
    }))
    const { client } = await bench(start)
    const sessions = client.ctx.sessions
    await vi.waitFor(() => { expect(list.mock.calls.map(([request]) => request)).toEqual([{ incrementalRelay: true }, headers]) })
    const row = { sessionId: id, updatedAt: 8, blank: false, agentAvailable: false, running: false }
    const state = { serverId, relayEventClientId, requiresRoute: true }
    const current = () => sessions.list.getSnapshot().byId[id]
    await emit(mock, 'api-session/history-owner', { ownerEpoch: 'local-owner', supportsHistoryWindowStart: true })
    await emit(mock, 'api-session/added', { ...row, titleSnapshot: { asOfSeq: 1, title: 'early' } })
    expect(current()?.title).toBeUndefined()
    expect(current()?.titleState).toBe('syncing')
    await emit(mock, 'api-session/relay-sync-state', { ...state, state: 'failed' })
    expect(current()?.titleState).toBe('failed')
    if (sessions.retryTitleSync === undefined) throw new Error('missing title retry on ClientSessions')
    sessions.retryTitleSync(id)
    expect(list.mock.calls.at(-1)?.[0]).toEqual({ ...headers, relaySyncServerId: serverId })
    await emit(mock, 'api-session/relay-sync-state', { ...state, state: 'pending' })
    expect(current()?.titleState).toBe('syncing')
    const routeEpoch = 'route-1'
    await emit(mock, 'api-session/history-route', { serverId, routeEpoch, available: true, continuityEpoch: 'same' })
    expect(list.mock.calls.filter(([request]) => request.relaySyncServerId === serverId)).toHaveLength(2)
    expect(current()?.titleState).toBe('syncing')
    const snapshot = { serverId, relayEventClientId, relaySyncVersion: 1, routeEpoch, revision: 1,
      complete: true, items: [{ ...row, titleSnapshot: { asOfSeq: 1, title: 'confirmed' } }], changedSessionIds: [] }
    await emit(mock, 'api-session/relay-snapshot', snapshot)
    expect(current()).toMatchObject({ title: 'confirmed', titleState: 'ready' })
    expect(list.mock.calls.at(-1)?.[0]).toEqual({ ...headers, relaySyncAck: { serverId, revision: 1, routeEpoch, result: 'applied' } })
    await emit(mock, 'api-session/relay-sync-state', { ...state, state: 'revoked', relayEventClientId: 'other-window' })
    expect(current()?.title).toBe('confirmed')
    await emit(mock, 'api-session/relay-sync-state', { ...state, state: 'revoked' })
    expect(current()).toBeUndefined()
    await emit(mock, 'api-session/relay-snapshot', { ...snapshot, revision: 2 })
    expect(list.mock.calls.at(-1)?.[0].relaySyncAck?.result).toBe('unauthorized')
    expect(current()).toBeUndefined()
  })

  it('leaves snapshot companion events to other consumers even without the matching snapshot', async ({ mock, start }) => {
    const { client, sessions } = await bench(start)
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().phase).toBe('ready') })
    const id = sid('zr~11223344~first')
    await emit(mock, 'api-session/added', { sessionId: id, updatedAt: 3, running: false, blank: false, agentAvailable: true })
    const removed = vi.spyOn(sessions, 'handleSessionRemoved')
    const status = vi.spyOn(sessions, 'handleSessionStatus')
    const companion = { relayRevision: 7 }
    const observed = vi.fn()
    const off = client.ctx.remote.$on('api-session/removed', observed)
    try {
      await emit(mock, 'api-session/status', id, true, companion)
      await emit(mock, 'api-session/removed', id, companion)
      expect(observed).toHaveBeenCalledWith(id, companion)
      expect(removed).not.toHaveBeenCalled()
      expect(status).not.toHaveBeenCalled()
      expect(sessions.list.getSnapshot().byId[id]?.running).toBe(false)
      await emit(mock, 'api-session/status', id, true)
      await emit(mock, 'api-session/removed', id)
      expect(status).toHaveBeenCalledExactlyOnceWith(id, true)
      expect(removed).toHaveBeenCalledExactlyOnceWith(id)
    } finally {
      off()
    }
  })

  it('runs handleConnected at apply when the Host is already connected, as a reload of the row does', async ({ start }) => {
    const connected = vi.spyOn(ClientSessions.prototype, 'handleConnected')
    const { client } = await bench(start)
    await vi.waitFor(() => { expect(connected).toHaveBeenCalledOnce() })
    const initialCacheService = client.ctx.get('sessionHistoryCache')
    expect(typeof initialCacheService?.setBudget).toBe('function')
    await client.reload(SELF)
    expect(typeof client.ctx.get('sessionHistoryCache')?.setBudget).toBe('function')
    expect(client.ctx.get('sessionHistoryCache')).not.toBe(initialCacheService)
    expect(connected).toHaveBeenCalledTimes(2)
    await client.unload(SELF)
    expect(client.ctx.get('sessionHistoryCache')).toBeUndefined()
    initialCacheService?.setBudget({ historyCacheSessionMiB: 1, historyCachePageMiB: 1 })
  })

  it('keeps immediate control projections when the ready notification follows their baseline', async ({ mock, start }) => {
    const connected = vi.spyOn(ClientSessions.prototype, 'handleConnected')
    const sessionId = sid('immediate-baseline')
    mock.remote.session.list.mockResolvedValue(ok({ items: [{
      sessionId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
    }] }))
    let projection = { asOfSeq: 20, values: { title: 'Before restart' } }
    mock.stream(CONTROL, (_args, stream) => {
      stream.push({ type: 'baseline', value: { projections: { [sessionId]: projection } } })
    })
    const { client, sessions } = await bench(start)
    await vi.waitFor(() => {
      expect(sessions.list.getSnapshot().byId[sessionId]?.title).toBe('Before restart')
    })
    client.ctx.emit('connection/reset')
    await client.flush()
    expect(sessions.list.getSnapshot().byId[sessionId]?.title).toBe('Before restart')

    projection = { asOfSeq: 1, values: { title: 'After restart' } }
    client.connection.reconnect()
    await vi.waitFor(() => {
      expect(sessions.list.getSnapshot().byId[sessionId]?.title).toBe('After restart')
    })

    await client.unload(SELF)
    client.connection.reconnect()
    await mock.streams.opened(EVENTS, 3)
    await vi.waitFor(() => { expect(client.connection.generation.getSnapshot()?.id).toBe(3) })
    expect(connected).toHaveBeenCalledTimes(2)
  })

  it('accepts the control baseline, retries a carrier loss once, and reports a second opening snapshot as a protocol failure', async ({ mock, start }) => {
    const accept = vi.spyOn(ClientSessions.prototype, 'handleControlFrame')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await start()
    await vi.waitFor(() => { expect(baselines(accept)).toBe(1) })
    expect(accept).toHaveBeenCalledWith(BASELINE)

    // One immediate retry while the Host is available reopens the stream, whose script pushes the baseline again.
    mock.streams.fail(CONTROL, new RemoteStreamCarrierError('generation lost'))
    await vi.waitFor(() => { expect(baselines(accept)).toBe(2) })
    expect(mock.log.streams(CONTROL)).toHaveLength(2)

    mock.streams.push(CONTROL, BASELINE)
    await vi.waitFor(() => {
      expect(logged).toHaveBeenCalledWith(
        '[session-controller] control stream failed:',
        expect.objectContaining({ message: 'session control stream emitted more than one opening snapshot' }),
      )
    })
  })

  it('materializes Host-addressed Agent scopes before the Session list arrives', async ({ mock, start }) => {
    const list = Promise.withResolvers<RemoteResult<SessionListValue>>()
    mock.remote.session.list.mockReturnValueOnce(list.promise)
    const { client, sessions } = await bench(start)
    const adapter = client.ctx.typert.contexts.getClient('agent')
    const first = adapter?.resolve(sid('agent-early'))
    const second = adapter?.resolve(sid('agent-early'))
    if (!isTypertOwnedValue(first) || !isTypertOwnedValue(second)) throw new Error('expected owned Contexts')
    using firstOwner = first
    using secondOwner = second
    expect(sessions.scopeOf(firstOwner.value)).toBe(sid('agent-early'))
    expect(secondOwner.value).toBe(firstOwner.value)
    expect(sessions.retainInfo(sid('agent-early')).getSnapshot()).toEqual({ referenceCount: 2, retainedBy: { gateway: 2 } })
    expect(mock.log.requests('session/follow')).toHaveLength(0)
    list.resolve(ok({ items: [] }))
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().phase).toBe('ready') })
    expect(sessions.scope(sid('agent-early'))).toBe(firstOwner.value)
  })

  it('projects Agent Context identity in both directions and withdraws the adapter when the row unloads', async ({ mock, start }) => {
    const { client, sessions } = await bench(start)
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().phase).toBe('ready') })

    await emit(mock, 'api-session/added', { agentAvailable: true, sessionId: sid('agent-1'), updatedAt: 1, running: false, blank: true })
    expect(sessions.scope(sid('agent-1'))).toBeUndefined()
    using reference = sessions.retainAgentScope(sid('agent-1'))
    const scoped = reference.binding.ctx
    const adapter = client.ctx.typert.contexts.getClient('agent')
    expect(adapter?.identity(client.ctx)).toBeUndefined()
    expect(adapter?.identity(scoped)).toBe(sid('agent-1'))
    const resolved = adapter?.resolve(sid('agent-1'))
    if (!isTypertOwnedValue(resolved)) throw new Error('expected invocation ownership')
    using invocation = resolved
    expect(invocation.value).toBe(scoped)

    await client.unload(SELF)
    expect(client.ctx.typert.contexts.getClient('agent')).toBeUndefined()
  })

  it('waits for a Host generation before retrying the control stream', async ({ mock, start }) => {
    const accept = vi.spyOn(ClientSessions.prototype, 'handleControlFrame')
    const hostBack = Promise.withResolvers<undefined>()
    let opens = 0
    // The second $events generation stays unready until the test lets the Host answer.
    mock.stream(EVENTS, (_args, stream) => {
      opens += 1
      const ready = { type: 'ready', clientId: `mock-client-${String(opens)}`, host: { home: '/home/mock' } }
      if (opens === 1) stream.push(ready)
      else void hostBack.promise.then(() => { stream.push(ready) })
    })
    const client = await start()
    await vi.waitFor(() => { expect(baselines(accept)).toBe(1) })

    client.connection.reconnect()
    await mock.streams.opened(EVENTS, 2)
    expect(client.connection.generation.getSnapshot()).toBeUndefined()

    mock.streams.fail(CONTROL, new RemoteStreamCarrierError('offline'))
    await client.flush()
    expect(baselines(accept)).toBe(1)
    expect(mock.log.streams(CONTROL)).toHaveLength(1)

    hostBack.resolve(undefined)
    await vi.waitFor(() => { expect(baselines(accept)).toBe(2) })
    expect(client.connection.generation.getSnapshot()).toMatchObject({ id: 2 })
  })
})
