import { setImmediate } from 'node:timers/promises'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-remotes/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHeroTargets } from '../src/client/hero-targets.ts'
import { chooseHeroWorkspace } from '../src/client/navigation.ts'
import {
  LOCAL_HOST_ID,
  LOCAL_HOST_REF,
  CORE_PROVIDER_ID,
  SessionHostRegistry,
  SessionHostRegistryError,
  createSessionHostRegistry,
  provideSessionHosts,
  type SessionHost,
  type SessionHostConnectOptions,
  type SessionHostConnectSignals,
  type SessionHostDiscovery,
  type SessionHostInfo,
  type SessionHostLocalInfo,
  type SessionHostNavigationAttempt,
  type SessionHostNavigationCoordinator,
  type SessionHostProvider,
  type SessionHostRef,
} from '../src/client/session-hosts.ts'

const sid = (id: string): SessionId => brandString<SessionId>(id)
const wid = (id: string): WorkspaceId => id as WorkspaceId

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks()
})

type SessionHostRegistryOptions = ConstructorParameters<typeof SessionHostRegistry>[0]

function deferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await setImmediate()
}

function fakeHost(ref: SessionHostRef): SessionHost {
  return {
    ref,
    readWorkspaces: vi.fn(async () => { throw new Error('unused readWorkspaces') }),
    readAgentPresets: vi.fn(async () => { throw new Error('unused readAgentPresets') }),
    readModels: vi.fn(async () => { throw new Error('unused readModels') }),
    readPermissions: vi.fn(async () => { throw new Error('unused readPermissions') }),
    connectBlank: vi.fn(async () => ({ sessionId: sid('created') })),
  }
}

describe('Hero Workspace policy', () => {
  const rows = ['first', 'second', 'foreign'].map((name, index) => ({
    workspaceId: wid(name), title: name, path: `/project/${name}`, sessionIds: [sid(name), sid('unrelated')],
    createdAt: `2026-01-0${index + 1}`, updatedAt: '2026-01-04',
  }))
  const sessions = {
    [sid('first')]: { updatedAt: Date.parse('2026-01-10'), title: 'private' },
    [sid('unrelated')]: { updatedAt: Date.parse('2026-01-11') },
    [sid('foreign')]: { updatedAt: Date.parse('2026-01-15') },
  }
  function setup(selectWorkspace?: SessionHost['selectWorkspace']) {
    const owner = { ...fakeHost(info('p', 'h').ref), ...(selectWorkspace && { selectWorkspace }) }
    const revision = new AbortController()
    const hosts = {
      forWorkspace: (id: WorkspaceId) => id === wid('foreign') ? undefined : owner,
      forSession: (id: SessionId) => id === sid('unrelated') ? undefined : owner,
      readLifetime: () => revision.signal,
    }
    return { revision, owner, hosts }
  }

  it('passes only matching candidate IDs and timestamps, with no live Session objects', () => {
    const select = vi.fn(() => wid('second'))
    const { hosts, owner } = setup(select)
    expect(chooseHeroWorkspace(hosts, owner, rows, sessions)).toBe(wid('second'))
    expect(select).toHaveBeenCalledWith([
      { workspaceId: 'first', createdAt: '2026-01-01', sessionIds: ['first'] },
      { workspaceId: 'second', createdAt: '2026-01-02', sessionIds: [] },
    ], { first: { updatedAt: Date.parse('2026-01-10') } })
  })

  it('keeps explicit choice ahead of the policy, and keeps the default on older adapters', () => {
    const select = vi.fn(() => wid('first'))
    const { hosts, owner } = setup(select)
    expect(chooseHeroWorkspace(hosts, owner, rows, sessions, wid('second'))).toBe(wid('second'))
    expect(select).not.toHaveBeenCalled()
    const old = setup()
    expect(chooseHeroWorkspace(old.hosts, old.owner, rows.slice(0, 2), {})).toBe(wid('second'))
  })

  it.each([undefined, wid('missing'), wid('foreign')])('rejects an unavailable policy result %s', (id) => {
    const { hosts, owner } = setup(() => id)
    expect(chooseHeroWorkspace(hosts, owner, rows, sessions)).toBeUndefined()
  })

  it('does not commit a result after synchronous revocation or retry a failed policy', () => {
    const revoked = setup(() => { revoked.revision.abort(); return wid('first') })
    expect(chooseHeroWorkspace(revoked.hosts, revoked.owner, rows, sessions)).toBeUndefined()
    const select = vi.fn(() => { throw new Error('unavailable') })
    const { hosts, owner } = setup(select)
    expect(() => chooseHeroWorkspace(hosts, owner, rows, sessions)).toThrow('unavailable')
    expect(select).toHaveBeenCalledTimes(1)
  })
})

function info(
  providerId: string,
  hostId: string,
  overrides: Partial<Omit<SessionHostInfo, 'ref'>> = {},
): SessionHostInfo {
  return {
    ref: { providerId, hostId },
    label: overrides.label ?? `${providerId}/${hostId}`,
    phase: overrides.phase ?? 'ready',
    generation: overrides.generation ?? 1,
    capabilities: overrides.capabilities ?? { connectBlank: true },
  }
}

function createProvider(
  id: string,
  discovery: SessionHostDiscovery = { phase: 'ready', hosts: [] },
) {
  const store = createSnapshotStore<SessionHostDiscovery>(discovery)
  const implementations = new Map<string, SessionHost>()
  for (const host of discovery.hosts ?? []) {
    if (host.ref.providerId === id) implementations.set(host.ref.hostId, fakeHost(host.ref))
  }
  const resolve = vi.fn((hostId: string): SessionHost | undefined => implementations.get(hostId))
  const hostForSession = vi.fn((_sessionId: SessionId): string | undefined => undefined)
  const hostForWorkspace = vi.fn((_workspaceId: WorkspaceId): string | undefined => undefined)
  const provider: SessionHostProvider = { id, hosts: store, resolve, hostForSession, hostForWorkspace }
  return { provider, store, implementations, resolve, hostForSession, hostForWorkspace }
}

function createCoordinator(
  handler?: (
    attempt: SessionHostNavigationAttempt,
    signals: SessionHostConnectSignals,
  ) => Promise<SessionId>,
) {
  const calls: {
    readonly attempt: SessionHostNavigationAttempt
    readonly signals: SessionHostConnectSignals
  }[] = []
  const connectHostWorkspace = vi.fn((
    attempt: SessionHostNavigationAttempt,
    signals: SessionHostConnectSignals,
  ): Promise<SessionId> => {
    calls.push({ attempt, signals })
    return handler === undefined ? Promise.resolve(sid('created-session')) : handler(attempt, signals)
  })
  const coordinator: SessionHostNavigationCoordinator = { connectHostWorkspace }
  return { coordinator, connectHostWorkspace, calls }
}

function createRegistry(
  coordinator: SessionHostNavigationCoordinator = createCoordinator().coordinator,
  options: {
    readonly local?: SessionHost
    readonly localInfo?: SessionHostRegistryOptions['localInfo']
    readonly localOwnership?: SessionHostRegistryOptions['localOwnership']
  } = {},
): { readonly registry: SessionHostRegistry; readonly local: SessionHost } {
  const local = options.local ?? fakeHost(LOCAL_HOST_REF)
  const registry = new SessionHostRegistry({
    local,
    coordinator,
    ...(options.localInfo === undefined ? {} : { localInfo: options.localInfo }),
    ...(options.localOwnership === undefined ? {} : { localOwnership: options.localOwnership }),
  })
  cleanups.push(() => { registry.dispose() })
  return { registry, local }
}

describe('SessionHostRegistry directory and Providers', () => {
  it('keeps the built-in core/local host and publishes one stable directory source', () => {
    const { coordinator } = createCoordinator()
    const local = fakeHost(LOCAL_HOST_REF)
    const registry = new SessionHostRegistry({ local, coordinator })
    cleanups.push(() => { registry.dispose() })

    expect(registry.local).toBe(local)
    expect(registry.resolve(LOCAL_HOST_REF)).toBe(local)
    expect(registry.forSession(sid('local-session'))).toBeUndefined()
    expect(registry.forWorkspace(wid('local-workspace'))).toBeUndefined()
    expect(registry.directory.getSnapshot()).toEqual({
      hosts: [{
        ref: LOCAL_HOST_REF,
        label: 'Local',
        phase: 'ready',
        generation: 1,
        capabilities: { connectBlank: true },
      }],
      pendingProviders: [],
    })
    const first = registry.directory.getSnapshot()
    expect(registry.directory.getSnapshot()).toBe(first)
  })

  it('rejects a local adapter with a foreign ref', () => {
    const { coordinator } = createCoordinator()
    const foreign = fakeHost({ providerId: 'other', hostId: LOCAL_HOST_ID })
    expect(() => new SessionHostRegistry({ local: foreign, coordinator }))
      .toThrow(SessionHostRegistryError)
    try {
      new SessionHostRegistry({ local: foreign, coordinator })
    } catch (error) {
      expect(error).toMatchObject({ code: 'session-host/invalid-request' })
    }
  })

  it('publishes local info changes, retains offline entries, and retires only target-changing revisions', async () => {
    const wait = new AbortController()
    const pending = deferred<SessionId>()
    const { coordinator, calls } = createCoordinator(() => pending.promise)
    const localStore = createSnapshotStore<SessionHostLocalInfo>({
      label: 'Local',
      phase: 'ready',
      generation: 1,
      capabilities: { connectBlank: true },
    })
    const { registry } = createRegistry(coordinator, { localInfo: localStore })
    const listener = vi.fn()
    const unsubscribe = registry.directory.subscribe(listener)
    cleanups.push(unsubscribe)

    const attempt = registry.connectHostWorkspace(
      { host: LOCAL_HOST_REF, workspaceId: wid('w1') },
      { openRequestId: 'req-local', signal: wait.signal },
    )
    expect(calls).toHaveLength(1)
    const targetSignal = calls[0]?.signals.target
    expect(targetSignal?.aborted).toBe(false)

    localStore.set({
      label: 'This Device',
      phase: 'ready',
      generation: 1,
      capabilities: { connectBlank: true },
    })
    expect(registry.directory.getSnapshot().hosts[0]?.label).toBe('This Device')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(targetSignal?.aborted).toBe(false)

    localStore.set({
      label: 'This Device',
      phase: 'ready',
      generation: 2,
      capabilities: { connectBlank: true },
    })
    expect(targetSignal?.aborted).toBe(true)
    await expect(attempt).rejects.toMatchObject({
      name: 'SessionHostRegistryError',
      code: 'session-host/target-changed',
    })
    expect(registry.directory.getSnapshot().hosts[0]?.generation).toBe(2)
    expect(listener).toHaveBeenCalledTimes(2)

    pending.resolve(sid('late'))
    await flush()

    localStore.set({
      label: 'This Device',
      phase: 'unavailable',
      generation: 2,
      capabilities: { connectBlank: true },
    })
    expect(registry.directory.getSnapshot().hosts[0]?.phase).toBe('unavailable')
    expect(registry.resolve(LOCAL_HOST_REF)).toBe(registry.local)
    await expect(registry.connectHostWorkspace(
      { host: LOCAL_HOST_REF, workspaceId: wid('w1') },
      { openRequestId: 'req-unavailable' },
    )).rejects.toMatchObject({ code: 'session-host/unavailable' })
  })

  it('retires a pending Hero read when the same adapter and generation are registered again', async () => {
    const { registry } = createRegistry()
    const peer = info('remote', 'peer')
    const bundle = createProvider('remote', { phase: 'ready', hosts: [peer] })
    const remove = registry.registerProvider(bundle.provider)
    const rows = { items: [], archivedSessionIds: [], pinnedSessionIds: [] }
    const pending = deferred<typeof rows>()
    const read = vi.fn((_ref: SessionHostRef, _signal: AbortSignal) => Promise.resolve(rows))
    read.mockReturnValueOnce(pending.promise)
    const window = new AbortController()
    const targets = createHeroTargets(registry, () => ({ ...rows, phase: 'ready', state: 'idle', error: null }), read, window.signal)
    targets.prefetch(peer.ref)
    const selection = targets.select(peer.ref, window.signal)
    expect(read).toHaveBeenCalledTimes(1)
    remove()
    expect(read.mock.calls[0]?.[1].aborted).toBe(true)
    cleanups.push(registry.registerProvider(bundle.provider))
    await expect(selection).rejects.toMatchObject({ code: 'session-host/target-changed' })
    await expect(targets.select(peer.ref, window.signal)).resolves.toEqual(rows)
    expect(read).toHaveBeenCalledTimes(2)
    pending.resolve(rows)
    await flush()
    expect(registry.resolve(peer.ref)).toBe(bundle.implementations.get('peer'))
  })

  it('tracks pending Providers and retains the last valid host list on loading or error', () => {
    const { coordinator } = createCoordinator()
    const { registry } = createRegistry(coordinator)
    const bundle = createProvider('remote', { phase: 'loading' })
    const dispose = registry.registerProvider(bundle.provider)
    cleanups.push(dispose)

    expect(registry.directory.getSnapshot().pendingProviders).toEqual(['remote'])
    expect(registry.directory.getSnapshot().hosts.map(host => host.ref)).toEqual([LOCAL_HOST_REF])

    const host = info('remote', 'h1')
    bundle.implementations.set('h1', fakeHost(host.ref))
    bundle.store.set({ phase: 'loading', hosts: [host] })
    expect(registry.directory.getSnapshot().pendingProviders).toEqual(['remote'])
    expect(registry.directory.getSnapshot().hosts).toHaveLength(2)
    expect(registry.resolve(host.ref)).toBe(bundle.implementations.get('h1'))

    const listener = vi.fn()
    const unsubscribe = registry.directory.subscribe(listener)
    cleanups.push(unsubscribe)
    bundle.store.set({ phase: 'loading', hosts: [info('remote', 'h1')] })
    expect(listener).not.toHaveBeenCalled()

    bundle.store.set({ phase: 'error', error: 'discovery failed' })
    expect(registry.directory.getSnapshot().pendingProviders).toEqual([])
    expect(registry.directory.getSnapshot().hosts.map(item => item.ref)).toEqual([LOCAL_HOST_REF, host.ref])

    bundle.store.set({ phase: 'ready', hosts: [] })
    expect(registry.directory.getSnapshot().hosts.map(item => item.ref)).toEqual([LOCAL_HOST_REF])
    expect(registry.resolve(host.ref)).toBeUndefined()

    bundle.store.set({ phase: 'error', error: 'still failed', hosts: [host] })
    expect(registry.directory.getSnapshot().hosts).toHaveLength(2)
  })

  it('keeps equal hostIds distinct across Providers', () => {
    const { coordinator } = createCoordinator()
    const { registry, local } = createRegistry(coordinator)
    const remoteHostInfo = info('remote', LOCAL_HOST_ID)
    const remote = createProvider('remote', { phase: 'ready', hosts: [remoteHostInfo] })
    const remoteHost = remote.implementations.get(LOCAL_HOST_ID)
    expect(remoteHost).toBeDefined()
    const disposeRemote = registry.registerProvider(remote.provider)
    cleanups.push(disposeRemote)

    expect(registry.resolve(LOCAL_HOST_REF)).toBe(local)
    expect(registry.resolve({ providerId: 'remote', hostId: LOCAL_HOST_ID })).toBe(remoteHost)
    expect(registry.directory.getSnapshot().hosts.map(host => host.ref)).toEqual([
      LOCAL_HOST_REF,
      { providerId: 'remote', hostId: LOCAL_HOST_ID },
    ])

    const otherHost = info('remote', 'h1')
    remote.implementations.set('h1', fakeHost(otherHost.ref))
    remote.store.set({ phase: 'ready', hosts: [otherHost] })
    expect(registry.directory.getSnapshot().hosts.map(host => host.ref)).toEqual([
      LOCAL_HOST_REF,
      { providerId: 'remote', hostId: 'h1' },
    ])
    expect(registry.resolve(otherHost.ref)).toBe(remote.implementations.get('h1'))
  })

  it('rejects duplicate or reserved Provider ids and makes the disposer idempotent', () => {
    const { coordinator } = createCoordinator()
    const { registry } = createRegistry(coordinator)
    const first = createProvider('remote', { phase: 'ready', hosts: [info('remote', 'h1')] })
    const second = createProvider('remote', { phase: 'ready', hosts: [] })

    expect(() => registry.registerProvider({ ...first.provider, id: '' }))
      .toThrow(SessionHostRegistryError)
    expect(() => registry.registerProvider({ ...first.provider, id: CORE_PROVIDER_ID }))
      .toThrow(SessionHostRegistryError)

    const disposeFirst = registry.registerProvider(first.provider)
    expect(() => registry.registerProvider(second.provider)).toThrow(SessionHostRegistryError)
    expect(registry.directory.getSnapshot().hosts.map(host => host.ref))
      .toContainEqual({ providerId: 'remote', hostId: 'h1' })

    disposeFirst()
    disposeFirst()
    expect(registry.resolve({ providerId: 'remote', hostId: 'h1' })).toBeUndefined()
    expect(registry.directory.getSnapshot().hosts.map(host => host.ref)).toEqual([LOCAL_HOST_REF])

    const disposeSecond = registry.registerProvider(second.provider)
    cleanups.push(disposeSecond)
    disposeFirst()
    expect(registry.resolve({ providerId: 'remote', hostId: 'h1' })).toBeUndefined()
    expect(registry.directory.getSnapshot().pendingProviders).toEqual([])
  })

  it('publishes pending Providers in registration order', () => {
    const { coordinator } = createCoordinator()
    const { registry } = createRegistry(coordinator)
    const one = createProvider('one', { phase: 'loading' })
    const two = createProvider('two', { phase: 'loading' })
    const disposeOne = registry.registerProvider(one.provider)
    const disposeTwo = registry.registerProvider(two.provider)
    cleanups.push(disposeOne, disposeTwo)
    expect(registry.directory.getSnapshot().pendingProviders).toEqual(['one', 'two'])
    one.store.set({ phase: 'ready', hosts: [] })
    expect(registry.directory.getSnapshot().pendingProviders).toEqual(['two'])
    disposeTwo()
    expect(registry.directory.getSnapshot().pendingProviders).toEqual([])
  })

  it('rolls back the Provider entry and hook when registration throws', () => {
    const { coordinator } = createCoordinator()
    const { registry } = createRegistry(coordinator)
    const broken: SessionHostProvider = {
      id: 'remote',
      hosts: {
        getSnapshot: () => ({ phase: 'ready', hosts: [] }),
        subscribe: () => { throw new Error('subscribe failed') },
      },
      resolve: () => undefined,
    }
    expect(() => registry.registerProvider(broken)).toThrow('subscribe failed')
    expect(registry.directory.getSnapshot().pendingProviders).toEqual([])
    expect(registry.directory.getSnapshot().hosts.map(host => host.ref)).toEqual([LOCAL_HOST_REF])

    const replacement = createProvider('remote', { phase: 'loading' })
    const dispose = registry.registerProvider(replacement.provider)
    cleanups.push(dispose)
    expect(registry.directory.getSnapshot().pendingProviders).toEqual(['remote'])
  })
})

describe('SessionHostRegistry resolve and ownership', () => {
  it('resolves only listed implementations and lets offline entries stay displayable', () => {
    const { coordinator } = createCoordinator()
    const { registry } = createRegistry(coordinator)
    const hostInfo = info('remote', 'h1')
    const bundle = createProvider('remote', { phase: 'ready', hosts: [hostInfo] })
    const host = bundle.implementations.get('h1')
    expect(host).toBeDefined()
    const dispose = registry.registerProvider(bundle.provider)
    cleanups.push(dispose)

    expect(registry.resolve(hostInfo.ref)).toBe(host)
    expect(registry.resolve({ providerId: 'remote', hostId: 'missing' })).toBeUndefined()
    expect(registry.resolve({ providerId: 'unknown', hostId: 'h1' })).toBeUndefined()
    expect(registry.resolve({ providerId: '', hostId: 'h1' })).toBeUndefined()

    bundle.store.set({ phase: 'ready', hosts: [info('remote', 'h1', { phase: 'offline', generation: 4 })] })
    expect(registry.resolve(hostInfo.ref)).toBe(host)

    bundle.resolve.mockImplementationOnce(() => { throw new Error('resolve failed') })
    expect(registry.resolve(hostInfo.ref)).toBeUndefined()
    bundle.resolve.mockImplementationOnce(() => fakeHost({ providerId: 'other', hostId: 'h1' }))
    expect(registry.resolve(hostInfo.ref)).toBeUndefined()

    bundle.store.set({ phase: 'ready', hosts: [] })
    expect(registry.resolve(hostInfo.ref)).toBeUndefined()

    dispose()
    expect(registry.resolve(hostInfo.ref)).toBeUndefined()
  })

  it('resolves unique verified ownership and treats ambiguity, failure, and absence as unknown', () => {
    const { coordinator } = createCoordinator()
    const localSession = sid('local-session')
    const localWorkspace = wid('local-workspace')
    const remoteSession = sid('remote-session')
    const bothSession = sid('both-session')
    const twoProvidersSession = sid('two-providers-session')
    const missingHostSession = sid('missing-host-session')
    const throwingProviderSession = sid('throwing-provider-session')
    const throwingLocalSession = sid('throwing-local-session')
    const localThrowsProviderClaimsSession = sid('local-throws-provider-claims')
    const { registry, local } = createRegistry(coordinator, {
      localOwnership: {
        hostForSession: (sessionId) => {
          if (sessionId === throwingLocalSession || sessionId === localThrowsProviderClaimsSession) {
            throw new Error('local lookup failed')
          }
          return sessionId === localSession || sessionId === bothSession
        },
        hostForWorkspace: workspaceId => workspaceId === localWorkspace,
      },
    })

    const remoteInfo = info('remote', 'h1')
    const remote = createProvider('remote', { phase: 'ready', hosts: [remoteInfo] })
    const remoteHost = remote.implementations.get('h1')
    expect(remoteHost).toBeDefined()
    remote.hostForSession.mockImplementation((sessionId) => {
      if (sessionId === throwingProviderSession) throw new Error('provider lookup failed')
      if (sessionId === remoteSession
        || sessionId === bothSession
        || sessionId === twoProvidersSession
        || sessionId === localThrowsProviderClaimsSession) return 'h1'
      if (sessionId === missingHostSession) return 'missing'
      return undefined
    })
    remote.hostForWorkspace.mockImplementation(
      workspaceId => (workspaceId === wid('remote-workspace') ? 'h1' : undefined),
    )
    const disposeRemote = registry.registerProvider(remote.provider)
    cleanups.push(disposeRemote)

    const other = createProvider('other', {
      phase: 'ready',
      hosts: [info('other', 'h1')],
    })
    other.hostForSession.mockImplementation(sessionId => (sessionId === twoProvidersSession ? 'h1' : undefined))
    const disposeOther = registry.registerProvider(other.provider)
    cleanups.push(disposeOther)

    expect(registry.forSession(localSession)).toBe(local)
    expect(registry.forSession(remoteSession)).toBe(remoteHost)
    expect(registry.forWorkspace(localWorkspace)).toBe(local)
    expect(registry.forWorkspace(wid('remote-workspace'))).toBe(remoteHost)
    expect(registry.forSession(bothSession)).toBeUndefined()
    expect(registry.forSession(twoProvidersSession)).toBeUndefined()
    expect(registry.forSession(missingHostSession)).toBeUndefined()
    expect(registry.forSession(throwingProviderSession)).toBeUndefined()
    expect(registry.forSession(throwingLocalSession)).toBeUndefined()
    expect(registry.forSession(localThrowsProviderClaimsSession)).toBe(remoteHost)
    expect(registry.forSession(sid('nobody'))).toBeUndefined()

    remote.store.set({ phase: 'ready', hosts: [] })
    expect(registry.forSession(remoteSession)).toBeUndefined()
    expect(registry.forSession(localSession)).toBe(local)

    disposeRemote()
    expect(registry.forSession(remoteSession)).toBeUndefined()
  })

  it('uses the last verified Host when a Provider is replaced during the same lookup', () => {
    const { registry } = createRegistry()
    const shared = info('remote', 'h1')
    const first = createProvider('remote', { phase: 'ready', hosts: [shared] })
    const replacement = createProvider('remote', { phase: 'ready', hosts: [shared] })
    const observer = createProvider('observer')
    first.hostForSession.mockReturnValue('h1')
    replacement.hostForSession.mockReturnValue('h1')
    const remove = registry.registerProvider(first.provider)
    observer.hostForSession.mockImplementationOnce(() => {
      remove()
      cleanups.push(registry.registerProvider(replacement.provider))
      return undefined
    })
    cleanups.push(registry.registerProvider(observer.provider))

    const session = sid('shared')
    expect(registry.forSession(session)).toBe(replacement.implementations.get('h1'))
    expect(first.hostForSession).toHaveBeenCalledWith(session)
    expect(replacement.hostForSession).toHaveBeenCalledWith(session)
    replacement.hostForSession.mockReturnValue(undefined)
    expect(registry.forSession(session)).toBeUndefined()
  })

  it('checks every Provider after conflicting claims and rechecks ownership after revocation and unload', () => {
    const { registry } = createRegistry()
    const calls: string[] = []
    const register = (id: string) => {
      const bundle = createProvider(id, { phase: 'ready', hosts: [info(id, 'h1')] })
      bundle.hostForWorkspace.mockImplementation(() => {
        calls.push(id)
        return 'h1'
      })
      const remove = registry.registerProvider(bundle.provider)
      cleanups.push(remove)
      return { ...bundle, remove }
    }
    const first = register('first')
    const second = register('second')
    const third = register('third')
    const workspace = wid('shared')
    expect(registry.forWorkspace(workspace)).toBeUndefined()
    expect(calls).toEqual(['first', 'second', 'third'])
    expect(third.resolve).toHaveBeenCalledWith('h1')

    first.hostForWorkspace.mockReturnValue(undefined)
    second.remove()
    expect(registry.forWorkspace(workspace)).toBe(third.implementations.get('h1'))
    third.remove()
    expect(registry.forWorkspace(workspace)).toBeUndefined()
  })

  it('does not treat a Provider failure as local ownership', () => {
    const { coordinator } = createCoordinator()
    const localCalls = vi.fn(() => false)
    const { registry } = createRegistry(coordinator, {
      localOwnership: { hostForSession: localCalls, hostForWorkspace: () => false },
    })
    const remote = createProvider('remote', { phase: 'ready', hosts: [info('remote', 'h1')] })
    remote.hostForSession.mockImplementation(() => { throw new Error('mapping failed') })
    const dispose = registry.registerProvider(remote.provider)
    cleanups.push(dispose)

    expect(registry.forSession(sid('unknown'))).toBeUndefined()
    expect(localCalls).toHaveBeenCalled()
  })
})

describe('SessionHostRegistry connectHostWorkspace', () => {
  it('delegates an exact request to the coordinator and returns its SessionId', async () => {
    const pending: ReturnType<typeof deferred<SessionId>>[] = []
    const { coordinator, calls } = createCoordinator(() => {
      const entry = deferred<SessionId>()
      pending.push(entry)
      return entry.promise
    })
    const { registry } = createRegistry(coordinator)
    const remoteInfo = info('remote', 'h1')
    const remote = createProvider('remote', { phase: 'ready', hosts: [remoteInfo] })
    const remoteHost = remote.implementations.get('h1')
    const dispose = registry.registerProvider(remote.provider)
    cleanups.push(dispose)

    const wait = new AbortController()
    const workspaceId = wid('w1')
    const options: SessionHostConnectOptions = {
      openRequestId: 'req-1',
      signal: wait.signal,
      resumeSessionId: sid('blank-1'),
      agentPreset: 'review',
    }
    const attemptPromise = registry.connectHostWorkspace({ host: remoteInfo.ref, workspaceId }, options)
    expect(calls).toHaveLength(1)
    const call = calls[0]
    expect(call?.attempt.target).toEqual({ host: remoteInfo.ref, workspaceId })
    expect(call?.attempt.host).toBe(remoteHost)
    expect(call?.attempt.info).toEqual(remoteInfo)
    expect(call?.attempt.request).toEqual({
      openRequestId: 'req-1',
      workspaceId,
      resumeSessionId: sid('blank-1'),
      agentPreset: 'review',
    })
    expect(call?.attempt.options).toBe(options)
    expect(call?.signals.wait).toBe(wait.signal)
    expect(call?.signals.target).toBeInstanceOf(AbortSignal)
    expect(call?.signals.target.aborted).toBe(false)
    expect(typeof call?.signals.assertCurrent).toBe('function')
    expect(() => call?.signals.assertCurrent()).not.toThrow()

    pending[0]?.resolve(sid('connected-1'))
    await expect(attemptPromise).resolves.toBe(sid('connected-1'))

    const second = registry.connectHostWorkspace({ host: remoteInfo.ref, workspaceId }, {
      openRequestId: 'req-2',
    })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.attempt.request).toEqual({ openRequestId: 'req-2', workspaceId })
    expect(calls[1]?.attempt.request).not.toHaveProperty('resumeSessionId')
    expect(calls[1]?.attempt.request).not.toHaveProperty('agentPreset')
    expect(calls[1]?.signals.wait).toBeUndefined()
    expect(calls[1]?.signals.target).toBe(calls[0]?.signals.target)
    pending[1]?.resolve(sid('connected-2'))
    await expect(second).resolves.toBe(sid('connected-2'))

    const localAttempt = registry.connectHostWorkspace(
      { host: LOCAL_HOST_REF, workspaceId: wid('w-local') },
      { openRequestId: 'req-local' },
    )
    expect(calls[2]?.attempt.host).toBe(registry.local)
    pending[2]?.resolve(sid('local-session'))
    await expect(localAttempt).resolves.toBe(sid('local-session'))
  })

  it('propagates coordinator failure without falling back to another Host', async () => {
    const failure = new Error('host rejected create')
    const { coordinator, calls } = createCoordinator(() => Promise.reject(failure))
    const { registry } = createRegistry(coordinator)
    const remoteInfo = info('remote', 'h1')
    const remote = createProvider('remote', { phase: 'ready', hosts: [remoteInfo] })
    const dispose = registry.registerProvider(remote.provider)
    cleanups.push(dispose)

    await expect(registry.connectHostWorkspace(
      { host: remoteInfo.ref, workspaceId: wid('w1') },
      { openRequestId: 'req-fail' },
    )).rejects.toBe(failure)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.attempt.target.host).toEqual(remoteInfo.ref)
  })

  it('rejects invalid requests and non-active or unconfirmed Hosts before invoking the coordinator', async () => {
    const { coordinator, calls } = createCoordinator()
    const { registry } = createRegistry(coordinator)
    const bundle = createProvider('remote', { phase: 'ready', hosts: [info('remote', 'h1')] })
    const dispose = registry.registerProvider(bundle.provider)
    cleanups.push(dispose)
    const target = { host: { providerId: 'remote', hostId: 'h1' }, workspaceId: wid('w1') }

    await expect(registry.connectHostWorkspace(target, {} as unknown as SessionHostConnectOptions))
      .rejects.toMatchObject({ code: 'session-host/invalid-request' })
    await expect(registry.connectHostWorkspace(target, { openRequestId: '' }))
      .rejects.toMatchObject({ code: 'session-host/invalid-request' })
    await expect(registry.connectHostWorkspace(
      { host: { providerId: 'remote', hostId: 'missing' }, workspaceId: wid('w1') },
      { openRequestId: 'req' },
    )).rejects.toMatchObject({ code: 'session-host/unknown' })
    await expect(registry.connectHostWorkspace(
      { host: LOCAL_HOST_REF, workspaceId: wid('w1') },
      { openRequestId: 'req' },
    )).resolves.toBe(sid('created-session'))
    expect(calls).toHaveLength(1)
    calls.splice(0)

    for (const [phase, code] of [
      ['connecting', 'session-host/connecting'],
      ['offline', 'session-host/offline'],
      ['unavailable', 'session-host/unavailable'],
    ] as const) {
      bundle.store.set({ phase: 'ready', hosts: [info('remote', 'h1', { phase })] })
      await expect(registry.connectHostWorkspace(target, { openRequestId: `req-${phase}` }))
        .rejects.toMatchObject({ code })
    }

    bundle.store.set({
      phase: 'ready',
      hosts: [info('remote', 'h1', { capabilities: { connectBlank: false } })],
    })
    await expect(registry.connectHostWorkspace(target, { openRequestId: 'req-unsupported' }))
      .rejects.toMatchObject({ code: 'session-host/unsupported' })

    const wait = new AbortController()
    const reason = new Error('already cancelled')
    wait.abort(reason)
    bundle.store.set({ phase: 'ready', hosts: [info('remote', 'h1')] })
    await expect(registry.connectHostWorkspace(target, { openRequestId: 'req-aborted', signal: wait.signal }))
      .rejects.toBe(reason)
    expect(calls).toHaveLength(0)
  })

  it('rejects an empty SessionId returned by the coordinator', async () => {
    const { coordinator } = createCoordinator(() => Promise.resolve('' as SessionId))
    const { registry } = createRegistry(coordinator)
    await expect(registry.connectHostWorkspace(
      { host: LOCAL_HOST_REF, workspaceId: wid('w1') },
      { openRequestId: 'req-empty' },
    )).rejects.toMatchObject({ code: 'session-host/invalid-result' })
  })

  it('keeps wait cancellation separate from the shared target signal and post-commit result', async () => {
    const pending = deferred<SessionId>()
    const { coordinator, calls } = createCoordinator(() => pending.promise)
    const { registry } = createRegistry(coordinator)
    const wait = new AbortController()

    const attempt = registry.connectHostWorkspace(
      { host: LOCAL_HOST_REF, workspaceId: wid('w1') },
      { openRequestId: 'req-wait', signal: wait.signal },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]?.signals.wait).toBe(wait.signal)
    expect(calls[0]?.signals.target.aborted).toBe(false)

    wait.abort(new Error('superseded navigation'))
    expect(calls[0]?.signals.target.aborted).toBe(false)
    pending.resolve(sid('committed-after-wait-abort'))
    await expect(attempt).resolves.toBe(sid('committed-after-wait-abort'))
  })

  it('accepts a coordinator result when the final layout commit aborted the layout wait token', async () => {
    const layout = new AbortController()
    const { coordinator } = createCoordinator((_attempt, signals) => {
      expect(signals.wait).toBe(layout.signal)
      // Simulates layout.selectPanel(null) synchronously aborting its own navigation token.
      layout.abort(new Error('layout switched'))
      return Promise.resolve(sid('opened-after-switch'))
    })
    const { registry } = createRegistry(coordinator)

    await expect(registry.connectHostWorkspace(
      { host: LOCAL_HOST_REF, workspaceId: wid('w1') },
      { openRequestId: 'req-commit', signal: layout.signal },
    )).resolves.toBe(sid('opened-after-switch'))
  })

  it('shares one stable target revision signal across waiters and keeps it alive after a waiter releases', async () => {
    const business = deferred<SessionId>()
    const firstWait = new AbortController()
    let firstSignals: SessionHostConnectSignals | undefined
    let calls = 0
    const { coordinator, calls: coordinatorCalls } = createCoordinator((_attempt, signals) => {
      calls += 1
      if (calls === 1) {
        firstSignals = signals
        return new Promise<SessionId>((_resolve, reject) => {
          signals.wait?.addEventListener('abort', () => {
            reject(new Error('first waiter cancelled'))
          }, { once: true })
        })
      }
      return business.promise
    })
    const { registry } = createRegistry(coordinator)
    const remoteInfo = info('remote', 'h1')
    const remote = createProvider('remote', { phase: 'ready', hosts: [remoteInfo] })
    const dispose = registry.registerProvider(remote.provider)
    cleanups.push(dispose)
    const target = { host: remoteInfo.ref, workspaceId: wid('w1') }

    const first = registry.connectHostWorkspace(target, {
      openRequestId: 'shared-request',
      signal: firstWait.signal,
    })
    const second = registry.connectHostWorkspace(target, { openRequestId: 'shared-request' })
    expect(coordinatorCalls).toHaveLength(2)
    const secondSignals = coordinatorCalls[1]?.signals
    expect(secondSignals?.target).toBe(firstSignals?.target)
    expect(firstSignals?.target.aborted).toBe(false)

    firstWait.abort(new Error('first navigation superseded'))
    await expect(first).rejects.toThrow('first waiter cancelled')
    expect(firstSignals?.target.aborted).toBe(false)

    dispose()
    expect(firstSignals?.target.aborted).toBe(true)
    await expect(second).rejects.toMatchObject({ code: 'session-host/target-changed' })
    business.resolve(sid('late-shared-result'))
    await flush()
  })

  it('retires target revisions when Provider host generation, phase, capability, listing, or implementation changes', async () => {
    const pending: ReturnType<typeof deferred<SessionId>>[] = []
    const { coordinator, calls } = createCoordinator(() => {
      const entry = deferred<SessionId>()
      pending.push(entry)
      return entry.promise
    })
    const { registry } = createRegistry(coordinator)
    const firstInfo = info('remote', 'h1', { generation: 1 })
    const bundle = createProvider('remote', { phase: 'ready', hosts: [firstInfo] })
    const dispose = registry.registerProvider(bundle.provider)
    cleanups.push(dispose)
    const target = { host: firstInfo.ref, workspaceId: wid('w1') }

    const generationAttempt = registry.connectHostWorkspace(target, { openRequestId: 'req-gen' })
    const generationSignal = calls[0]?.signals.target
    bundle.store.set({ phase: 'ready', hosts: [info('remote', 'h1', { generation: 2 })] })
    expect(generationSignal?.aborted).toBe(true)
    await expect(generationAttempt).rejects.toMatchObject({ code: 'session-host/target-changed' })
    pending[0]?.resolve(sid('late-generation-result'))
    await flush()

    const phaseAttempt = registry.connectHostWorkspace(target, { openRequestId: 'req-phase' })
    const phaseSignal = calls[1]?.signals.target
    expect(phaseSignal).not.toBe(generationSignal)
    bundle.store.set({ phase: 'ready', hosts: [info('remote', 'h1', { generation: 2, phase: 'offline' })] })
    expect(phaseSignal?.aborted).toBe(true)
    await expect(phaseAttempt).rejects.toMatchObject({ code: 'session-host/target-changed' })

    bundle.store.set({ phase: 'ready', hosts: [info('remote', 'h1', { generation: 2 })] })
    const implementationAttempt = registry.connectHostWorkspace(target, { openRequestId: 'req-impl' })
    const implementationSignal = calls[2]?.signals.target
    const replacement = fakeHost({ providerId: 'remote', hostId: 'h1' })
    bundle.implementations.set('h1', replacement)
    bundle.store.set({ phase: 'ready', hosts: [info('remote', 'h1', { generation: 2 })] })
    expect(implementationSignal?.aborted).toBe(true)
    await expect(implementationAttempt).rejects.toMatchObject({ code: 'session-host/target-changed' })

    const replacementAttempt = registry.connectHostWorkspace(target, { openRequestId: 'req-replacement' })
    const replacementCall = calls[3]
    expect(replacementCall?.attempt.host).toBe(replacement)
    expect(replacementCall?.signals.target).not.toBe(implementationSignal)
    pending[3]?.resolve(sid('replacement-result'))
    await expect(replacementAttempt).resolves.toBe(sid('replacement-result'))
  })

  it('treats retained entries during Provider loading or error as display-only and retires their target revisions', async () => {
    const pending: ReturnType<typeof deferred<SessionId>>[] = []
    const { coordinator, calls } = createCoordinator(() => {
      const entry = deferred<SessionId>()
      pending.push(entry)
      return entry.promise
    })
    const { registry } = createRegistry(coordinator)
    const hostInfo = info('remote', 'h1')
    const bundle = createProvider('remote', { phase: 'ready', hosts: [hostInfo] })
    const remoteHost = bundle.implementations.get('h1')
    const dispose = registry.registerProvider(bundle.provider)
    cleanups.push(dispose)
    const target = { host: hostInfo.ref, workspaceId: wid('w1') }

    const live = registry.connectHostWorkspace(target, { openRequestId: 'req-live' })
    const liveSignal = calls[0]?.signals.target
    expect(liveSignal?.aborted).toBe(false)

    bundle.store.set({ phase: 'loading', hosts: [info('remote', 'h1')] })
    expect(liveSignal?.aborted).toBe(true)
    await expect(live).rejects.toMatchObject({ code: 'session-host/target-changed' })
    expect(registry.directory.getSnapshot().hosts.map(host => host.ref)).toContainEqual(hostInfo.ref)
    expect(registry.resolve(hostInfo.ref)).toBe(remoteHost)
    await expect(registry.connectHostWorkspace(target, { openRequestId: 'req-loading' }))
      .rejects.toMatchObject({ code: 'session-host/connecting' })
    expect(calls).toHaveLength(1)

    bundle.store.set({ phase: 'error', error: 'unreachable' })
    expect(registry.directory.getSnapshot().hosts.map(host => host.ref)).toContainEqual(hostInfo.ref)
    await expect(registry.connectHostWorkspace(target, { openRequestId: 'req-error' }))
      .rejects.toMatchObject({ code: 'session-host/unavailable' })
    expect(calls).toHaveLength(1)

    bundle.store.set({ phase: 'ready', hosts: [info('remote', 'h1')] })
    const recovered = registry.connectHostWorkspace(target, { openRequestId: 'req-recovered' })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.signals.target).not.toBe(liveSignal)
    pending[1]?.resolve(sid('recovered-session'))
    await expect(recovered).resolves.toBe(sid('recovered-session'))
    pending[0]?.resolve(sid('late-live-result'))
    await flush()
  })

  it('lets the coordinator assert the current target implementation before committing even without a discovery update', async () => {
    const pending = deferred<SessionId>()
    let captured: SessionHostConnectSignals | undefined
    const { coordinator, calls } = createCoordinator((_attempt, signals) => {
      captured = signals
      return pending.promise
    })
    const { registry } = createRegistry(coordinator)
    const hostInfo = info('remote', 'h1')
    const bundle = createProvider('remote', { phase: 'ready', hosts: [hostInfo] })
    const dispose = registry.registerProvider(bundle.provider)
    cleanups.push(dispose)
    const target = { host: hostInfo.ref, workspaceId: wid('w1') }

    const attempt = registry.connectHostWorkspace(target, { openRequestId: 'req-assert' })
    expect(captured).toBeDefined()
    expect(() => captured?.assertCurrent()).not.toThrow()

    // Implementation swapped without publishing a new discovery snapshot.
    const replacement = fakeHost(hostInfo.ref)
    bundle.implementations.set('h1', replacement)
    let assertError: unknown
    try {
      captured?.assertCurrent()
    } catch (error) {
      assertError = error
    }
    expect(assertError).toBeInstanceOf(SessionHostRegistryError)
    expect(assertError).toMatchObject({ code: 'session-host/target-changed' })
    expect(captured?.target.aborted).toBe(true)
    await expect(attempt).rejects.toMatchObject({ code: 'session-host/target-changed' })

    const next = registry.connectHostWorkspace(target, { openRequestId: 'req-new-impl' })
    expect(calls[1]?.attempt.host).toBe(replacement)
    pending.resolve(sid('new-implementation-session'))
    await expect(next).resolves.toBe(sid('new-implementation-session'))
  })

  it('does not collide target revisions when Provider or host ids contain NUL characters', async () => {
    const pending: ReturnType<typeof deferred<SessionId>>[] = []
    const { coordinator, calls } = createCoordinator(() => {
      const entry = deferred<SessionId>()
      pending.push(entry)
      return entry.promise
    })
    const { registry } = createRegistry(coordinator)
    const firstInfo = info('p\u0000x', 'h')
    const secondInfo = info('p', 'x\u0000h')
    const first = createProvider(firstInfo.ref.providerId, { phase: 'ready', hosts: [firstInfo] })
    const second = createProvider(secondInfo.ref.providerId, { phase: 'ready', hosts: [secondInfo] })
    const disposeFirst = registry.registerProvider(first.provider)
    const disposeSecond = registry.registerProvider(second.provider)
    cleanups.push(disposeFirst, disposeSecond)

    const firstAttempt = registry.connectHostWorkspace(
      { host: firstInfo.ref, workspaceId: wid('w1') },
      { openRequestId: 'req-nul-first' },
    )
    const firstSignal = calls[0]?.signals.target
    const secondAttempt = registry.connectHostWorkspace(
      { host: secondInfo.ref, workspaceId: wid('w2') },
      { openRequestId: 'req-nul-second' },
    )
    const secondSignal = calls[1]?.signals.target
    expect(firstSignal).not.toBe(secondSignal)
    expect(firstSignal?.aborted).toBe(false)
    expect(secondSignal?.aborted).toBe(false)

    disposeFirst()
    expect(firstSignal?.aborted).toBe(true)
    expect(secondSignal?.aborted).toBe(false)
    await expect(firstAttempt).rejects.toMatchObject({ code: 'session-host/target-changed' })
    pending[1]?.resolve(sid('second-session'))
    await expect(secondAttempt).resolves.toBe(sid('second-session'))
    pending[0]?.resolve(sid('late-first-session'))
    await flush()
  })

  it('retires local target revisions when local generation or phase changes but not on label changes', async () => {
    const pending: ReturnType<typeof deferred<SessionId>>[] = []
    const { coordinator, calls } = createCoordinator(() => {
      const entry = deferred<SessionId>()
      pending.push(entry)
      return entry.promise
    })
    const localStore = createSnapshotStore<SessionHostLocalInfo>({
      label: 'Local',
      phase: 'ready',
      generation: 1,
      capabilities: { connectBlank: true },
    })
    const { registry } = createRegistry(coordinator, { localInfo: localStore })
    const target = { host: LOCAL_HOST_REF, workspaceId: wid('w1') }

    const first = registry.connectHostWorkspace(target, { openRequestId: 'req-local-label' })
    const firstSignal = calls[0]?.signals.target
    localStore.set({
      label: 'Renamed',
      phase: 'ready',
      generation: 1,
      capabilities: { connectBlank: true },
    })
    expect(firstSignal?.aborted).toBe(false)
    pending[0]?.resolve(sid('label-ok'))
    await expect(first).resolves.toBe(sid('label-ok'))

    const second = registry.connectHostWorkspace(target, { openRequestId: 'req-local-phase' })
    const secondSignal = calls[1]?.signals.target
    localStore.set({
      label: 'Renamed',
      phase: 'connecting',
      generation: 1,
      capabilities: { connectBlank: true },
    })
    expect(secondSignal?.aborted).toBe(true)
    await expect(second).rejects.toMatchObject({ code: 'session-host/target-changed' })
  })

  it('withdraws the directory with its Cordis owner and restores local navigation on remount', async () => {
    const root = new Context()
    const { coordinator, calls } = createCoordinator()
    const local = fakeHost(LOCAL_HOST_REF)
    const mount = () => root.plugin({ apply: (scope: Context) => { provideSessionHosts(scope, { local, coordinator }) } })
    try {
      const owner = mount()
      await owner.await()
      const first = root.get('sessionHosts')!
      const lifetime = first.readLifetime(local)
      expect(lifetime?.aborted).toBe(false)
      await owner.dispose()
      expect(lifetime?.aborted).toBe(true)
      expect(root.get('sessionHosts')).toBeUndefined()
      await mount().await()
      const second = root.get('sessionHosts')!
      expect(second).not.toBe(first)
      expect(second.readLifetime(local)?.aborted).toBe(false)
      await second.connectHostWorkspace({ host: LOCAL_HOST_REF, workspaceId: wid('w') }, { openRequestId: 'remount' })
      expect(calls).toHaveLength(1)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('exposes the Registry as a Cordis-discoverable capability without navigation wiring', async () => {
    const { coordinator } = createCoordinator()
    const { registry } = createRegistry(coordinator)
    const ctx = new Context()
    ctx.provide('sessionHosts', registry)
    expect(ctx.get('sessionHosts')).toBe(registry)
    await ctx.fiber.dispose()
  })

  it('constructs with the factory helper', () => {
    const { coordinator } = createCoordinator()
    const local = fakeHost(LOCAL_HOST_REF)
    const registry = createSessionHostRegistry({ local, coordinator })
    cleanups.push(() => { registry.dispose() })
    expect(registry.local).toBe(local)
    expect(registry.directory.getSnapshot().hosts.map(host => host.ref)).toEqual([LOCAL_HOST_REF])
  })
})
