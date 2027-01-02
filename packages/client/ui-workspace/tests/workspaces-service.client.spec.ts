import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore, windowViewStorage, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { afterEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest'
import type {
  ISessions, SessionListState, SessionReference, SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionCreateError } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type {
  IWorkspaces, WorkspaceId, WorkspaceSnapshot, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ClientRemote, DirectoryListing } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LayoutController } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { DraftInitializationOptions, SessionInputResolver } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { RowToast } from '../src/client/contract/slots.ts'
import { DirectoryBrowseError, UiWorkspaceService } from '../src/client/navigation.ts'
import { NavigationHistory } from '../src/client/navigation-history.ts'
import { createSessionHostRegistry, LOCAL_HOST_REF, type SessionHost, type SessionHostNavigationAttempt } from '../src/client/session-hosts.ts'
import { en, zh } from '../src/client/locales.ts'
import { createWorkspaceViewStore, FLAT_SESSION_ORDER_KEY } from '../src/client/stores.ts'
import { UNGROUPED_KEY } from '../src/client/tree.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const sid = (id: string): SessionId => brandString<SessionId>(id)
const wid = (id: string): WorkspaceId => id as WorkspaceId

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function persistSelection(selection: {
  readonly sessionId?: SessionId
  readonly subagentAddress?: SubagentAddress
}): Map<string, string> {
  const backing = new Map([['dsh.sessions.current', JSON.stringify(selection)]])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value) },
    removeItem: (key: string) => { backing.delete(key) },
  })
  return backing
}

function workspace(
  id: string,
  sessionIds: readonly SessionId[] = [],
  createdAt = '2026-01-01T00:00:00.000Z',
): WorkspaceView {
  return {
    workspaceId: wid(id),
    path: `/w/${id}`,
    title: id,
    sessionIds,
    createdAt,
    updatedAt: createdAt,
  }
}

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(id),
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt: 0,
    ...overrides,
    retainedBy: overrides.retainedBy ?? {},
  }
}

function sessionState(
  summaries: readonly SessionSummary[] = [],
  phase: SessionListState['phase'] = 'ready',
): SessionListState {
  return {
    ids: summaries.map(item => item.id),
    byId: Object.fromEntries(summaries.map(item => [item.id, item])),
    phase,
    projectionsBySession: {},
  }
}

function workspaceState(
  items: WorkspaceSnapshot['items'] = [],
  archivedSessionIds: readonly SessionId[] = [],
  phase: WorkspaceSnapshot['phase'] = 'ready',
): WorkspaceSnapshot {
  return {
    items,
    archivedSessionIds,
    pinnedSessionIds: [],
    phase,
    state: phase === 'ready' ? 'idle' : 'loading',
    error: null,
  }
}

class MutableSource<T> {
  private readonly listeners = new Set<() => void>()

  constructor(private value: T) {}

  getSnapshot(): T {
    return this.value
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  set(value: T): void {
    this.value = value
    for (const listener of [...this.listeners]) listener()
  }

  update(update: (value: T) => T): void {
    this.set(update(this.value))
  }

  listenersSnapshot(): readonly (() => void)[] {
    return [...this.listeners]
  }
}

interface RetainedSession {
  readonly reference: SessionReference
  readonly release: ReturnType<typeof vi.fn<() => void>>
}

class FakeSessions implements ISessions {
  readonly list: MutableSource<SessionListState>
  readonly create: ReturnType<typeof vi.fn<ISessions['create']>>
  readonly fork = vi.fn<ISessions['fork']>(async () => sid('forked'))
  readonly retained: RetainedSession[] = []
  readonly refreshProjections = vi.fn<ISessions['refreshProjections']>(() => Promise.resolve())
  readonly retain = vi.fn<ISessions['retain']>((target) => {
    const release = vi.fn<() => void>()
    const sessionId = typeof target === 'string' ? target : target.childSessionId
    const binding = { sessionId } as SessionReference['binding']
    const reference: SessionReference = {
      sessionId,
      binding,
      ready: Promise.resolve(binding),
      release,
      [Symbol.dispose]: release,
    }
    this.retained.push({ reference, release })
    return reference
  })
  readonly subagentAddress = vi.fn<ISessions['subagentAddress']>()
  readonly binding = vi.fn<ISessions['binding']>(sessionId =>
    this.retained.findLast(item => item.reference.sessionId === sessionId
      && item.release.mock.calls.length === 0)?.reference.binding)
  declare readonly using: ISessions['using']
  declare readonly retainInfo: ISessions['retainInfo']
  declare readonly searchResultLimit: ISessions['searchResultLimit']
  declare readonly refresh: ISessions['refresh']
  declare readonly search: ISessions['search']
  declare readonly scope: ISessions['scope']
  declare readonly scopeOf: ISessions['scopeOf']
  declare readonly sessionOf: ISessions['sessionOf']

  constructor(initial: SessionListState) {
    this.list = new MutableSource(initial)
    this.create = vi.fn<ISessions['create']>(async options =>
      options?.sessionId ?? sid(`created-${String(options?.workspaceId ?? 'none')}`))
  }
}

class FakeWorkspaces implements IWorkspaces {
  readonly initializeDefault = vi.fn<IWorkspaces['initializeDefault']>(async () => undefined)
  readonly list: MutableSource<WorkspaceSnapshot>
  readonly archiveCalls: SessionId[] = []
  readonly unarchiveCalls: SessionId[] = []
  onArchive: IWorkspaces['archiveSession'] = async (sessionId) => {
    this.list.update(state => ({
      ...state,
      archivedSessionIds: [...state.archivedSessionIds, sessionId],
    }))
  }

  onUnarchive: IWorkspaces['unarchiveSession'] = async (sessionId) => {
    this.list.update(state => ({
      ...state,
      archivedSessionIds: state.archivedSessionIds.filter(id => id !== sessionId),
    }))
  }

  readonly archiveAllSessions = vi.fn<IWorkspaces['archiveAllSessions']>(async () => [])
  declare readonly create: IWorkspaces['create']
  declare readonly rename: IWorkspaces['rename']
  declare readonly delete: IWorkspaces['delete']
  declare readonly insertBefore: IWorkspaces['insertBefore']
  declare readonly insertSessionBefore: IWorkspaces['insertSessionBefore']
  readonly pinCalls: SessionId[] = []
  readonly unpinCalls: SessionId[] = []
  onPin: IWorkspaces['pinSession'] = async (sessionId) => {
    this.list.update(state => ({
      ...state,
      pinnedSessionIds: [sessionId, ...state.pinnedSessionIds.filter(id => id !== sessionId)],
    }))
  }

  constructor(initial: WorkspaceSnapshot) {
    this.list = new MutableSource(initial)
  }

  archiveSession(sessionId: SessionId): Promise<void> {
    this.archiveCalls.push(sessionId)
    return this.onArchive(sessionId)
  }

  unarchiveSession(sessionId: SessionId): Promise<void> {
    this.unarchiveCalls.push(sessionId)
    return this.onUnarchive(sessionId)
  }

  pinSession(sessionId: SessionId): Promise<void> {
    this.pinCalls.push(sessionId)
    return this.onPin(sessionId)
  }

  async unpinSession(sessionId: SessionId): Promise<void> {
    this.unpinCalls.push(sessionId)
    this.list.update(state => ({
      ...state,
      pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
    }))
  }
}

const listing: DirectoryListing = {
  path: '/home/u',
  home: '/home/u',
  crumbs: [{ name: '/', path: '/', hidden: false }],
  entries: [{ name: 'project', path: '/home/u/project', hidden: false }],
  truncated: false,
}

/** The directory-picking Remote namespace, recorded and scripted per case. */
class FakeDirectoryPicker {
  readonly calls: { method: string; payload: unknown }[] = []

  onPick: () => Promise<RemoteResult<string | null>> = () => Promise.resolve({ ok: true, value: null })
  onList: () => Promise<RemoteResult<DirectoryListing>> = () => Promise.resolve({ ok: true, value: listing })
  onCreateDirectory: () => Promise<RemoteResult<string>> =
    () => Promise.resolve({ ok: true, value: '/home/u/new' })

  readonly remote: ClientRemote['directoryPicker'] = {
    pick: () => this.record('pick', {}, this.onPick()),
    list: (path?: string) => this.record('list', { path }, this.onList()),
    createDirectory: (path: string, name: string) =>
      this.record('createDirectory', { path, name }, this.onCreateDirectory()),
  }

  callsOf(method: string): unknown[] {
    return this.calls.filter(call => call.method === method).map(call => call.payload)
  }

  private record<T>(method: string, payload: unknown, result: Promise<T>): Promise<T> {
    this.calls.push({ method, payload })
    return result
  }
}

interface BenchOptions {
  readonly conversation?: boolean
  readonly configureWorkspaces?: (workspaces: FakeWorkspaces) => void
  readonly workspaces?: WorkspaceSnapshot
  readonly sessions?: SessionListState
  readonly configureSessions?: (sessions: FakeSessions) => void
  readonly recentViewLimit?: number
  readonly resumeAfterArchive?: ObservableSnapshot<boolean | undefined>
}

function bench(options: BenchOptions = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('en')
  ctx.effect(() => locale.register('workspace', { en, zh }))
  ctx.provide('locale', locale)
  const requestDraftInitialization = vi.fn<SessionInputResolver['requestDraftInitialization']>(() => 'applied')
  if (options.conversation !== false) ctx.provide('conversation', { input: { requestDraftInitialization } })
  const layout = new LayoutController({
    selectPanel: vi.fn(), retainMainPanels: vi.fn(),
    setSidebar: vi.fn(), toggleSidebar: vi.fn(), setViewportWidth: vi.fn(),
    setRightbar: vi.fn(), openRightbar: vi.fn(), closeRightbar: vi.fn(),
  }, () => true, createSnapshotStore({ activePanelId: null }))
  const selectPanel = vi.spyOn(layout, 'selectPanel')
  ctx.provide('layout', layout)
  ctx.effect(() => () => { layout.dispose() })
  const directoryPicker = new FakeDirectoryPicker()
  const workspaces = new FakeWorkspaces(options.workspaces ?? workspaceState([], [], 'pending'))
  const sessions = new FakeSessions(options.sessions ?? sessionState([], 'pending'))
  options.configureWorkspaces?.(workspaces)
  options.configureSessions?.(sessions)
  const view = createWorkspaceViewStore().create()
  const notify = vi.fn<(toast: RowToast) => void>()
  const status = new MutableSource<SessionStatusSnapshot>(new Map())
  ctx.provide('uiSession', { sessionStatus: status } as never)
  const authorized = createSnapshotStore(true)
  ctx.provide('remoteAccess', { source: () => authorized } as never)
  const uiWorkspace = new UiWorkspaceService(
    ctx,
    directoryPicker.remote,
    workspaces,
    sessions,
    view.actions,
    notify,
    createSnapshotStore<number | undefined>(options.recentViewLimit ?? 10),
    undefined,
    options.resumeAfterArchive,
  )
  return {
    ctx, directoryPicker, sessions, uiWorkspace, workspaces, layout, selectPanel, view,
    notify, requestDraftInitialization, status, authorized,
  }
}

function resumeOption(resume: boolean | undefined) {
  return resume === undefined ? {} : { resumeAfterArchive: createSnapshotStore<boolean | undefined>(resume) }
}

function lastOpening(open: MockInstance<UiWorkspaceService['openWorkspace']>): Promise<void> {
  const result = open.mock.results.at(-1)
  if (result?.type !== 'return') throw new Error('startSession did not start Workspace navigation')
  return result.value
}

function hostAttempt(connectBlank: SessionHost['connectBlank']): SessionHostNavigationAttempt {
  const target = { host: { providerId: 'fixture', hostId: 'remote' }, workspaceId: wid('w1') }
  const options = { openRequestId: 'host-open-1' }
  const host: SessionHost = {
    ref: target.host,
    readWorkspaces: vi.fn(), readAgentPresets: vi.fn(), readModels: vi.fn(), readPermissions: vi.fn(),
    connectBlank,
  }
  return {
    target, host, options, request: { workspaceId: target.workspaceId, ...options },
    info: { ref: host.ref, label: 'Fixture', phase: 'ready', generation: 3, capabilities: { connectBlank: true } },
  }
}

function heldHostSession(sessionId: SessionId, ready: SessionReference['ready']) {
  const release = vi.fn()
  return {
    sessionId, ready, release, [Symbol.dispose]: release,
    get binding(): SessionReference['binding'] { throw new Error('tests must wait for the binding') },
  } satisfies SessionReference
}

function confirmedHostSession(sessionId: SessionId): SessionReference['binding'] {
  return {
    sessionId, session: { getSnapshot: () => ({
      blank: true, pendingSubmissions: [], openState: 'open', historyAvailability: 'confirmed', subagent: null, removed: false,
    }) },
  } as unknown as SessionReference['binding']
}

describe('startup with interactive allocation', () => {
  function delayedStartup() {
    persistSelection({})
    const b = bench({ configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank: vi.fn() }) } })
    const original = workspace('original')
    const added = workspace('work-new', [], '2026-01-02T00:00:00.000Z')
    vi.spyOn(NavigationHistory.prototype, 'last').mockReturnValue({ host: LOCAL_HOST_REF, workspaceId: original.workspaceId })
    const directory = Promise.withResolvers<WorkspaceSnapshot>()
    const readWorkspaces = vi.fn(() => directory.promise)
    const connectBlank = vi.fn<SessionHost['connectBlank']>(async () => ({ sessionId: sid('A') }))
    const local = { ...hostAttempt(connectBlank).host, ref: LOCAL_HOST_REF, readWorkspaces }
    const hosts = createSessionHostRegistry({ local, localOwnership: { hostForWorkspace: () => true }, coordinator: b.uiWorkspace })
    b.ctx.provide('sessionHosts', hosts)
    b.ctx.effect(() => () => { hosts.dispose() })
    b.sessions.retain.mockImplementation((target) => {
      const id = typeof target === 'string' ? target : target.childSessionId
      return heldHostSession(id, Promise.resolve(confirmedHostSession(id)))
    })
    b.workspaces.list.set(workspaceState([original]))
    b.sessions.list.set(sessionState([]))
    expect(readWorkspaces).toHaveBeenCalledOnce()
    return { ...b, original, added, directory, connectBlank }
  }

  it('does not steal an explicit New when the startup local directory resolves later', async () => {
    const b = delayedStartup()
    b.workspaces.list.set(workspaceState([b.added, b.original]))
    b.uiWorkspace.startSession(b.added.workspaceId)
    await setImmediate()
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(['A'])
    b.connectBlank.mockResolvedValueOnce({ sessionId: sid('B') })
    b.directory.resolve(workspaceState([b.added, b.original]))
    await setImmediate()
    expect(b.connectBlank).toHaveBeenCalledOnce()
    expect(b.connectBlank.mock.calls[0]?.[0].workspaceId).toBe(b.added.workspaceId)
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(['A'])
  })

  it.each(['Web', 'Desktop'])('leaves the Workspace unselected on %s startup without a remembered target', async (platform) => {
    persistSelection({})
    if (platform === 'Desktop') vi.stubGlobal('dshDesktop', { windowRestore: { id: 'window-empty', layout: true } })
    const allocateBlank = vi.fn(async () => sid('unexpected'))
    const b = bench({ configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) } })
    const remote = hostAttempt(vi.fn()).host
    const local = { ...remote, ref: LOCAL_HOST_REF }
    const connectHostWorkspace = vi.fn(async () => sid('selected'))
    b.ctx.provide('sessionHosts', {
      local, connectHostWorkspace,
      directory: createSnapshotStore({ pendingProviders: [], hosts: [local, remote].map(({ ref }) => ({
        ref, label: ref.hostId, phase: 'ready', generation: 1, capabilities: { connectBlank: true },
      })) }),
      forWorkspace: (id: WorkspaceId) => id === wid('local') ? local : id === wid('remote') ? remote : undefined,
      resolve: (ref: SessionHost['ref']) => ref.providerId === 'core' ? local : remote,
    } as never)
    b.workspaces.list.set(workspaceState([workspace('remote', [sid('recent')]), workspace('local', [sid('older')])]))
    b.sessions.list.set(sessionState([summary('recent', { updatedAt: 10 }), summary('older', { updatedAt: 1 })]))
    await setImmediate()
    expect(connectHostWorkspace).not.toHaveBeenCalled()
    expect(b.sessions.retain).not.toHaveBeenCalled()
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(allocateBlank).not.toHaveBeenCalled()
  })

  it('restores the remembered local target on startup instead of an unrelated recent local Workspace', async () => {
    persistSelection({})
    const allocateBlank = vi.fn(async () => sid('unexpected'))
    const b = bench({ configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) } })
    const target = workspace('remembered')
    const newer = workspace('newer', [], '2026-02-02T00:00:00.000Z')
    const connectBlank = vi.fn<SessionHost['connectBlank']>(async () => ({ sessionId: sid('remembered-blank') }))
    const local = { ...hostAttempt(connectBlank).host, ref: LOCAL_HOST_REF, readWorkspaces: vi.fn(async () => workspaceState([target])) }
    const last = vi.spyOn(NavigationHistory.prototype, 'last').mockReturnValue({ host: LOCAL_HOST_REF, workspaceId: target.workspaceId })
    onTestFinished(() => { last.mockRestore() })
    const hosts = createSessionHostRegistry({
      local, localOwnership: { hostForWorkspace: id => id === target.workspaceId || id === newer.workspaceId }, coordinator: b.uiWorkspace,
    })
    b.ctx.provide('sessionHosts', hosts)
    b.ctx.effect(() => () => { hosts.dispose() })
    b.sessions.retain.mockImplementation((target) => {
      const id = typeof target === 'string' ? target : target.childSessionId
      return heldHostSession(id, Promise.resolve(confirmedHostSession(id)))
    })
    b.workspaces.list.set(workspaceState([newer, { ...target, createdAt: '2026-01-02T00:00:00.000Z' }]))
    b.sessions.list.set(sessionState([]))
    await vi.waitFor(() => { expect(connectBlank).toHaveBeenCalledOnce() })
    expect(connectBlank.mock.calls[0]?.[0].workspaceId).toBe(target.workspaceId)
    expect(connectBlank.mock.calls[0]?.[0].workspaceId).not.toBe(newer.workspaceId)
  })

  it('does not choose a newly added Workspace from a delayed startup directory', async () => {
    const b = delayedStartup()
    b.workspaces.list.set(workspaceState([b.added, b.original]))
    b.directory.resolve(workspaceState([b.added, b.original]))
    await setImmediate()
    expect(b.connectBlank).toHaveBeenCalledOnce()
    expect(b.connectBlank.mock.calls[0]?.[0].workspaceId).toBe(b.original.workspaceId)
  })

  it('never substitutes a different Workspace ID with the same title and path during startup', async () => {
    const b = delayedStartup()
    const replacement = { ...b.original, workspaceId: wid('replacement') }
    b.workspaces.list.set(workspaceState([replacement]))
    b.directory.resolve(workspaceState([replacement]))
    await setImmediate()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(b.sessions.retain).not.toHaveBeenCalled()
  })

  it('allows another New after the startup Session has already been selected', async () => {
    const b = delayedStartup()
    b.directory.resolve(workspaceState([b.original]))
    await setImmediate()
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(['A'])
    b.connectBlank.mockResolvedValueOnce({ sessionId: sid('B') })
    b.uiWorkspace.startSession(b.original.workspaceId)
    await setImmediate()
    expect(b.connectBlank).toHaveBeenCalledTimes(2)
    expect(b.connectBlank.mock.calls[1]?.[0].openRequestId).not.toBe(b.connectBlank.mock.calls[0]?.[0].openRequestId)
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(['A', 'B'])
  })

  it('joins an outstanding startup allocation when New targets the same local Workspace', async () => {
    const b = delayedStartup()
    const allocation = Promise.withResolvers<{ sessionId: SessionId }>()
    b.connectBlank.mockReturnValueOnce(allocation.promise).mockResolvedValueOnce({ sessionId: sid('B') })
    b.directory.resolve(workspaceState([b.original]))
    await setImmediate()
    expect(b.connectBlank).toHaveBeenCalledOnce()
    b.uiWorkspace.startSession(b.original.workspaceId)
    await setImmediate()
    allocation.resolve({ sessionId: sid('A') })
    await setImmediate()
    expect(b.connectBlank).toHaveBeenCalledOnce()
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(['A'])
  })

  it.each(['blank', 'history', 'manual', 'panel', 'picker', 'disposed', 'archived', 'removed'])('handles a late session/follow grant after both lists are ready (%s)', async (state) => {
    const saved = sid('saved')
    const manual = sid('manual')
    persistSelection({ sessionId: saved })
    const allocateBlank = vi.fn(async () => sid('unexpected'))
    const b = bench({ configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) } })
    const grant = createSnapshotStore(false)
    Object.assign(b.ctx.remoteAccess, {
      source: (kind: string, id: SessionId, action: string) =>
        kind === 'session' && id === saved && action === 'session/follow' ? grant : b.authorized,
    })
    const members = [workspace('w1', [saved, manual])]
    b.workspaces.list.set(workspaceState(members))
    b.sessions.list.set(sessionState([summary('saved', { blank: state !== 'history', cwd: '/w/w1' }), summary('manual')]))
    await setImmediate()
    expect(b.sessions.retain).not.toHaveBeenCalled()
    if (state === 'manual') b.uiWorkspace.openSession(manual)
    if (state === 'panel') b.layout.selectPanel('other-panel' as MainPanelId)
    if (state === 'picker') b.uiWorkspace.showDrafts()
    if (state === 'disposed') await b.ctx.fiber.dispose()
    if (state === 'archived') {
      b.workspaces.list.set(workspaceState(members, [saved]))
      b.workspaces.list.set(workspaceState(members))
    }
    if (state === 'removed') {
      b.sessions.list.set(sessionState([summary('manual')]))
      b.sessions.list.set(sessionState([summary('saved'), summary('manual')]))
    }
    // No directory update follows the grant. A one-shot catalog read cannot recover the selection.
    grant.set(true)
    await setImmediate()
    const expected = state === 'manual' ? [manual] : state === 'blank' || state === 'history' ? [saved] : []
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(expected)
    grant.set(false)
    grant.set(true)
    await setImmediate()
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(expected)
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(allocateBlank).not.toHaveBeenCalled()
    expect(b.requestDraftInitialization).not.toHaveBeenCalled()
  })

  it.each(['immediate-grant', 'late-grant', 'manual', 'panel', 'active-draft', 'last-target'])('restores a late Zen blank on Web reload while startup owns navigation (%s)', async (state) => {
    const saved = sid('zr~1234abcd~session-saved')
    const manual = sid('local-session')
    persistSelection({ sessionId: saved })
    if (state === 'active-draft') {
      vi.spyOn(NavigationHistory.prototype, 'drafts').mockReturnValue([{ id: manual, host: LOCAL_HOST_REF, workspaceId: wid('work') }])
    }
    if (state === 'last-target') {
      vi.spyOn(NavigationHistory.prototype, 'last').mockReturnValue({ host: LOCAL_HOST_REF, workspaceId: wid('work') })
    }
    const allocateBlank = vi.fn(async () => sid('unexpected'))
    const b = bench({ configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) } })
    const local = workspace('work', [manual])
    const localRow = summary(manual, { blank: true, cwd: local.path })
    if (state === 'late-grant') b.authorized.set(false)
    b.workspaces.list.set(workspaceState([local]))
    b.sessions.list.set(sessionState([localRow]))
    await setImmediate()
    expect(b.sessions.retain).not.toHaveBeenCalled()
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(allocateBlank).not.toHaveBeenCalled()
    if (state === 'manual') b.uiWorkspace.openSession(manual)
    if (state === 'panel') b.layout.selectPanel('other-panel' as MainPanelId)
    const remote = workspace('zr~1234abcd~work', [saved])
    b.workspaces.list.set(workspaceState([local, remote]))
    await setImmediate()
    b.sessions.list.set(sessionState([localRow, summary(saved, { blank: true, cwd: remote.path })]))
    await setImmediate()
    if (state === 'late-grant') {
      expect(b.sessions.retain).not.toHaveBeenCalled()
      b.authorized.set(true)
      await setImmediate()
    }
    const expected = state === 'manual' ? [manual] : state === 'panel' ? [] : [saved]
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(expected)
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(allocateBlank).not.toHaveBeenCalled()
    expect(b.requestDraftInitialization).not.toHaveBeenCalled()
  })

  it.each(['restore', 'manual', 'panel'])('waits for the Desktop Host, Workspace and grant across a disconnect (%s)', async (state) => {
    persistSelection({})
    vi.stubGlobal('dshDesktop', { windowRestore: { id: `window-${state}`, layout: true } })
    const storage = windowViewStorage()!
    const id = sid('zr~1234abcd~remote')
    const manual = sid('local')
    const remote = workspace('zr~1234abcd~work', [id])
    const connectBlank = vi.fn()
    const { host, info } = hostAttempt(connectBlank)
    const saved = { sessionId: id, workspaceId: remote.workspaceId, host: host.ref }
    storage.setItem('dsh.sessions.current', JSON.stringify(saved))
    const b = bench()
    b.workspaces.list.set(workspaceState([workspace('wrong', [id])]))
    b.sessions.list.set(sessionState([summary(id), summary(manual)]))
    const directory = createSnapshotStore({ pendingProviders: [] as string[], hosts: [info] })
    const owner = vi.fn(() => host)
    b.ctx.provide('sessionHosts', { directory, forSession: owner } as never)
    await setImmediate()
    expect(b.sessions.retain).not.toHaveBeenCalled()
    directory.set({ pendingProviders: [], hosts: [{ ...info, phase: 'offline' }] })
    b.workspaces.list.set(workspaceState([remote]))
    expect(b.sessions.retain).not.toHaveBeenCalled()
    b.sessions.list.set(sessionState([summary(manual)]))
    expect(JSON.parse(storage.getItem('dsh.sessions.current')!)).toEqual(saved)
    if (state === 'manual') b.uiWorkspace.openSession(manual)
    if (state === 'panel') b.layout.selectPanel('other-panel' as MainPanelId)
    b.authorized.set(false)
    owner.mockReturnValue({ ...host, ref: LOCAL_HOST_REF })
    b.sessions.list.set(sessionState([summary(id), summary(manual)]))
    directory.set({ pendingProviders: [], hosts: [info] })
    const expected = state === 'manual' ? [manual] : []
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(expected)
    owner.mockReturnValue(host)
    directory.set({ pendingProviders: [], hosts: [{ ...info, generation: 5 }] })
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(expected)
    b.authorized.set(true)
    await setImmediate()
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(state === 'restore' ? [id] : expected)
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(connectBlank).not.toHaveBeenCalled()
  })

  it('delays the Desktop waiting notice and drops the saved target when the user cancels', () => {
    persistSelection({})
    vi.stubGlobal('dshDesktop', { windowRestore: { id: 'window-cancel', layout: true } })
    const storage = windowViewStorage()!
    const id = sid('waiting')
    storage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: id }))
    vi.useFakeTimers()
    try {
      const b = bench()
      expect(b.uiWorkspace.waitingSession.getSnapshot()).toBeNull()
      vi.advanceTimersByTime(600)
      expect(b.uiWorkspace.waitingSession.getSnapshot()).not.toBeNull()
      b.uiWorkspace.openSessionDraft()
      expect(b.uiWorkspace.waitingSession.getSnapshot()).toBeNull()
      expect(JSON.parse(storage.getItem('dsh.sessions.current')!)).toEqual({})
      b.workspaces.list.set(workspaceState([workspace('w1', [id])]))
      b.sessions.list.set(sessionState([summary(id)]))
      expect(b.sessions.retain).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('records a late Desktop location and keeps the window layout separate from legacy preferences', async () => {
    const legacy = persistSelection({})
    vi.stubGlobal('dshDesktop', { windowRestore: { id: 'window-a', layout: true } })
    const storage = windowViewStorage()!
    const b = bench()
    const id = sid('early')
    b.uiWorkspace.openSession(id)
    const { host, info } = hostAttempt(vi.fn())
    const directory = createSnapshotStore({ pendingProviders: [], hosts: [info] })
    b.ctx.provide('sessionHosts', { directory, forSession: () => host } as never)
    b.workspaces.list.set(workspaceState([workspace('w1', [id])]))
    await setImmediate()
    expect(JSON.parse(storage.getItem('dsh.sessions.current')!)).toEqual({ sessionId: id, workspaceId: 'w1', host: host.ref })
    b.view.actions.setGroupExpanded('w1', false)
    expect(createWorkspaceViewStore().create().getSnapshot().groupExpansion).toEqual({ w1: false })
    expect(legacy.has('dsh.workspace.view.v5')).toBe(false)
  })

  it.each(['available', 'revoked', 'archived', 'missing'])('restores a saved blank only by exact identity when %s', async (state) => {
    const id = sid('saved')
    persistSelection({ sessionId: id })
    const allocateBlank = vi.fn(async () => sid('unexpected'))
    const b = bench({ configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) } })
    if (state === 'revoked') b.authorized.set(false)
    b.workspaces.list.set(workspaceState([workspace('w1', [id])], state === 'archived' ? [id] : []))
    b.sessions.list.set(sessionState(state === 'missing' ? [] : [summary('saved', { blank: true, cwd: '/w/w1' })]))
    await setImmediate()
    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual(state === 'available' ? [id] : [])
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(allocateBlank).not.toHaveBeenCalled()
    expect(b.requestDraftInitialization).not.toHaveBeenCalled()
  })

  it.each([true, false])('never automatically allocates on a recent remote Workspace (local available: %s)', async (hasLocal) => {
    persistSelection({})
    const allocateBlank = vi.fn(async () => sid('unexpected'))
    const b = bench({ configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) } })
    const remote = hostAttempt(vi.fn()).host
    const localWorkspaces = hasLocal ? [workspace('local', [sid('older')])] : []
    const local = {
      ...remote, ref: { providerId: 'core', hostId: 'local' },
      readWorkspaces: vi.fn(async () => workspaceState(localWorkspaces)),
    }
    const connectHostWorkspace = vi.fn(async () => sid('selected'))
    b.ctx.provide('sessionHosts', {
      local, connectHostWorkspace,
      directory: createSnapshotStore({ pendingProviders: [], hosts: [local, remote].map(({ ref }) => ({
        ref, label: ref.hostId, phase: 'ready', generation: 1, capabilities: { connectBlank: true },
      })) }),
      forWorkspace: (id: WorkspaceId) => id === wid('remote') ? remote : local,
      resolve: (ref: SessionHost['ref']) => ref.providerId === 'core' ? local : remote,
    } as never)
    b.workspaces.list.set(workspaceState([workspace('remote', [sid('recent')]), ...localWorkspaces]))
    b.sessions.list.set(sessionState([summary('recent', { updatedAt: 10 }), summary('older', { updatedAt: 1 })]))
    await setImmediate()
    expect(connectHostWorkspace).not.toHaveBeenCalled()
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(allocateBlank).not.toHaveBeenCalled()
  })
})

describe('explicit Host navigation', () => {
  it('waits for one exact binding and does not mistake its own panel commit for cancellation', async () => {
    const restored = sid('previous-session')
    persistSelection({ sessionId: restored })
    const b = bench({ sessions: sessionState([], 'pending') })
    const sessionId = sid('bound-draft')
    const ready = Promise.withResolvers<SessionReference['binding']>()
    const reference = heldHostSession(sessionId, ready.promise)
    b.sessions.retain.mockReturnValueOnce(reference)
    const attempt = hostAttempt(vi.fn(async () => ({ sessionId })))
    const opening = b.uiWorkspace.connectHostWorkspace(attempt, {
      wait: undefined, target: new AbortController().signal, assertCurrent: () => {},
    })
    await vi.waitFor(() => { expect(b.sessions.retain).toHaveBeenCalledOnce() })
    // Baselines arriving during the explicit navigation cannot restore the previous view over it.
    b.workspaces.list.set(workspaceState([workspace('w1', [restored])]))
    b.sessions.list.set(sessionState([summary('previous-session')]))
    expect(b.selectPanel).not.toHaveBeenCalled()
    ready.resolve(confirmedHostSession(sessionId))
    await expect(opening).resolves.toBe(sessionId)
    expect(b.selectPanel).toHaveBeenCalledExactlyOnceWith(null)
    expect(b.sessions.retain).toHaveBeenCalledOnce()
    expect(reference.release).not.toHaveBeenCalled()
  })

  it('shares creation across another click without carrying over the first navigation', async () => {
    const b = bench()
    const sessionId = sid('shared-blank')
    const connected = Promise.withResolvers<{ sessionId: SessionId }>()
    const connectBlank = vi.fn(() => connected.promise)
    const attempt = hostAttempt(connectBlank)
    const target = new AbortController().signal
    const signals = { wait: undefined, target, assertCurrent: () => {} }
    const first = b.uiWorkspace.connectHostWorkspace(attempt, signals)
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' })
    const second = b.uiWorkspace.connectHostWorkspace(attempt, signals)
    b.sessions.retain.mockReturnValueOnce(heldHostSession(sessionId, Promise.resolve(confirmedHostSession(sessionId))))
    await rejected
    expect(target.aborted).toBe(false)
    connected.resolve({ sessionId })
    await expect(second).resolves.toBe(sessionId)
    expect(connectBlank).toHaveBeenCalledExactlyOnceWith(attempt.request, target)
    expect(b.selectPanel).toHaveBeenCalledOnce()
  })

  it.each(['user cancel', 'Host rotation', 'Session revocation'] as const)('releases the pending binding on %s', async (cause) => {
    const b = bench()
    const sessionId = sid('binding-not-ready')
    const ready = Promise.withResolvers<SessionReference['binding']>()
    const reference = heldHostSession(sessionId, ready.promise)
    b.sessions.retain.mockReturnValueOnce(reference)
    const attempt = hostAttempt(vi.fn(async () => ({ sessionId })))
    const target = new AbortController()
    const wait = new AbortController()
    const opening = b.uiWorkspace.connectHostWorkspace(attempt, { wait: wait.signal, target: target.signal, assertCurrent: () => {} })
    const rejected = expect(opening).rejects.toBeDefined()
    await vi.waitFor(() => { expect(b.sessions.retain).toHaveBeenCalledOnce() })
    if (cause === 'user cancel') wait.abort()
    else if (cause === 'Host rotation') target.abort()
    else b.authorized.set(false)
    await rejected
    ready.resolve(confirmedHostSession(sessionId))
    expect(reference.release).toHaveBeenCalledOnce()
    expect(b.selectPanel).not.toHaveBeenCalled()
  })
})

describe('UiWorkspaceService', () => {
  it('prepares and selects the default Workspace after both startup baselines', async () => {
    const b = bench({ configureWorkspaces: (workspaces) => {
      workspaces.initializeDefault.mockImplementation(async () => {
        const item = workspace('default')
        workspaces.list.set(workspaceState([item]))
        return item
      })
    } })
    expect(b.workspaces.initializeDefault).not.toHaveBeenCalled()
    b.sessions.list.set(sessionState())
    expect(b.workspaces.initializeDefault).not.toHaveBeenCalled()
    b.workspaces.list.set(workspaceState())
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('created-default'), { source: 'mainView', facets: { conversation: true } })
    })
    expect(b.workspaces.initializeDefault).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal))
    expect(b.sessions.create).toHaveBeenCalledWith({ workspaceId: wid('default'), useModelPreferences: true })
    expect(b.notify).not.toHaveBeenCalled()
  })

  it('leaves an ineligible empty installation without a Session or failure notice', async () => {
    const b = bench({ workspaces: workspaceState(), sessions: sessionState() })
    await setImmediate()
    b.workspaces.list.set(workspaceState())
    b.sessions.list.set(sessionState())
    await setImmediate()
    expect(b.workspaces.initializeDefault).toHaveBeenCalledOnce()
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(b.notify).not.toHaveBeenCalled()
  })

  it('requires explicit selection when the startup Session list contains history', async () => {
    const b = bench({ workspaces: workspaceState(), sessions: sessionState([summary('history')]) })
    await setImmediate()
    expect(b.workspaces.initializeDefault).not.toHaveBeenCalled()
    expect(b.sessions.create).not.toHaveBeenCalled()
  })

  it('publishes a startup directory failure once without creating a Session', async () => {
    const b = bench({ workspaces: workspaceState(), sessions: sessionState(), configureWorkspaces: (workspaces) => {
      workspaces.initializeDefault.mockRejectedValueOnce(new Error('denied'))
    } })
    await vi.waitFor(() => { expect(b.notify).toHaveBeenCalledExactlyOnceWith({ kind: 'defaultWorkspaceFailed' }) })
    b.workspaces.list.set(workspaceState())
    await setImmediate()
    expect(b.workspaces.initializeDefault).toHaveBeenCalledOnce()
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(b.notify).toHaveBeenCalledExactlyOnceWith({ kind: 'defaultWorkspaceFailed' })
  })

  it.each(['session', 'panel', 'disposal'] as const)('cancels startup directory preparation after %s navigation', async (kind) => {
    const pending = Promise.withResolvers<WorkspaceView>()
    const b = bench({ workspaces: workspaceState(), sessions: sessionState(), configureWorkspaces: (workspaces) => {
      workspaces.initializeDefault.mockReturnValueOnce(pending.promise)
    } })
    if (kind === 'session') b.uiWorkspace.openSession(sid('manual'))
    else if (kind === 'panel') b.layout.selectPanel('other-panel' as MainPanelId)
    else await b.ctx.fiber.dispose()
    expect(b.workspaces.initializeDefault.mock.calls[0]![0]?.aborted).toBe(true)
    pending.resolve(workspace('default'))
    await setImmediate()
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(b.sessions.retain.mock.calls.map(args => args[0])).toEqual(kind === 'session' ? [sid('manual')] : [])
    expect(b.notify).not.toHaveBeenCalled()
  })

  it.each(['session', 'panel', 'disposal'] as const)('suppresses a startup directory failure after %s navigation', async (kind) => {
    const pending = Promise.withResolvers<WorkspaceView>()
    const b = bench({ workspaces: workspaceState(), sessions: sessionState(), configureWorkspaces: (workspaces) => {
      workspaces.initializeDefault.mockReturnValueOnce(pending.promise)
    } })
    if (kind === 'session') b.uiWorkspace.openSession(sid('manual'))
    else if (kind === 'panel') b.layout.selectPanel('other-panel' as MainPanelId)
    else await b.ctx.fiber.dispose()
    pending.reject(new Error('late failure'))
    await setImmediate()
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(b.notify).not.toHaveBeenCalled()
  })

  it.each([false, true])('reports Session failure without a directory error and retains the Workspace (superseded: %s)', async (superseded) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const created = Promise.withResolvers<SessionId>()
    const b = bench({ workspaces: workspaceState(), sessions: sessionState(), configureWorkspaces: (workspaces) => {
      workspaces.initializeDefault.mockImplementationOnce(async () => {
        const item = workspace('default')
        workspaces.list.set(workspaceState([item]))
        return item
      })
    }, configureSessions: (sessions) => { sessions.create.mockReturnValueOnce(created.promise) } })
    await vi.waitFor(() => { expect(b.sessions.create).toHaveBeenCalledOnce() })
    if (superseded) b.layout.selectPanel('other-panel' as MainPanelId)
    const failure = new Error('session failed')
    created.reject(failure)
    await vi.waitFor(() => {
      expect(warning).toHaveBeenCalledExactlyOnceWith('initial Session restoration failed:', failure)
    })
    expect(b.workspaces.list.getSnapshot().items).toEqual([workspace('default')])
    expect(b.notify).not.toHaveBeenCalled()
    expect(b.sessions.retain).not.toHaveBeenCalled()
  })

  it('retains an explicit main target before revealing its Conversation', () => {
    const b = bench()
    b.uiWorkspace.openSession(sid('target'))
    expect(b.selectPanel).toHaveBeenCalledWith(null)
    expect(b.sessions.retain).toHaveBeenCalledWith(sid('target'), { source: 'mainView', facets: { conversation: true } })
    expect(b.sessions.refreshProjections).not.toHaveBeenCalled()
    expect(b.uiWorkspace.sidebarRevealSource.getSnapshot()).toBeUndefined()
  })

  it('publishes only the latest successful opt-in reveal in this window', () => {
    const { uiWorkspace, sessions, selectPanel } = bench()
    const otherWindow = bench().uiWorkspace
    const read = uiWorkspace.sidebarRevealSource.getSnapshot
    const published = vi.fn(() => {
      expect(selectPanel).toHaveBeenLastCalledWith(null)
    })
    const stop = uiWorkspace.sidebarRevealSource.subscribe(published)

    uiWorkspace.openSession(sid('previous'), { revealInSidebar: true })
    const previous = read()!
    uiWorkspace.openSession(sid('target'), { revealInSidebar: true })
    const current = read()!
    expect(current.sessionId).toBe('target')
    expect(published).toHaveBeenCalledTimes(2)
    expect(otherWindow.sidebarRevealSource.getSnapshot()).toBeUndefined()

    sessions.retain.mockImplementationOnce(() => { throw new Error('open failed') })
    expect(() => { uiWorkspace.openSession(sid('failed'), { revealInSidebar: true }) }).toThrow('open failed')
    expect(read()).toBe(current)
    expect(uiWorkspace.consumeSidebarReveal(previous)).toBe(false)
    expect(uiWorkspace.consumeSidebarReveal(current)).toBe(true)
    expect(read()).toBeUndefined()

    uiWorkspace.openSession(sid('pending'), { revealInSidebar: true })
    uiWorkspace.openSession(sid('manual'))
    expect(read()).toBeUndefined()
    uiWorkspace.openSession(sid('pending'), { revealInSidebar: true })
    uiWorkspace.openSessionDraft()
    expect(read()).toBeUndefined()
    stop()
  })

  it('keeps a left Session as a recent view until navigation returns to it or disposes', async () => {
    const b = bench({ sessions: sessionState([summary('a'), summary('b'), summary('blank', { blank: true })]) })
    const live = (): SessionId[] => b.sessions.retained
      .filter(item => item.release.mock.calls.length === 0)
      .map(item => item.reference.sessionId)
    b.uiWorkspace.openSession(sid('a'))
    b.uiWorkspace.openSession(sid('b'))
    expect(b.sessions.retain).toHaveBeenLastCalledWith(sid('a'), { source: 'recentViews' })
    expect(live()).toEqual([sid('b'), sid('a')])
    b.uiWorkspace.openSession(sid('a'))
    expect(live()).toEqual([sid('a'), sid('b')])
    b.uiWorkspace.openSession(sid('blank'))
    b.uiWorkspace.openSession(sid('b'))
    expect(live()).toEqual([sid('a'), sid('b')])
    await b.ctx.fiber.dispose()
    expect(live()).toEqual([])
  })

  it('keeps ten recent views when the main view returns to one and ignores reselecting the current Session', () => {
    const ids = Array.from({ length: 12 }, (_, index) => `r${index}`)
    const b = bench({ sessions: sessionState(ids.map(id => summary(id))) })
    const recent = (): SessionId[] => b.sessions.retained
      .filter(item => item.release.mock.calls.length === 0 && b.sessions.retain.mock.calls[b.sessions.retained.indexOf(item)]?.[1].source === 'recentViews')
      .map(item => item.reference.sessionId)
    for (const id of ids.slice(0, 11)) b.uiWorkspace.openSession(sid(id))
    expect(recent()).toHaveLength(10)
    expect(recent()).not.toContain(sid('r10'))
    b.uiWorkspace.openSession(sid('r5'))
    expect(recent()).toHaveLength(10)
    expect(recent()).toContain(sid('r10'))
    expect(recent()).not.toContain(sid('r5'))
    const calls = b.sessions.retain.mock.calls.length
    b.uiWorkspace.openSession(sid('r5'))
    expect(b.sessions.retain.mock.calls.slice(calls)).toEqual([[sid('r5'), { source: 'mainView', facets: { conversation: true } }]])
    expect(recent()).toHaveLength(10)
  })

  it('returns to a recent view through the same generation without reopening its history', async () => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
      clear: () => { storage.clear() },
    })
    const runtime = await SlotTestRuntime.create()
    const sessions = runtime.sessions
    const opened = vi.fn()
    await sessions.add({ id: 'a', initialOpen: opened })
    await sessions.add({ id: 'b' })
    const b = bench()
    runtime.ctx.provide('layout', b.layout)
    const owner = runtime.ctx.isolate('uiWorkspace').isolate('uiSession')
    owner.provide('uiSession', { sessionStatus: b.status } as never)
    const uiWorkspace = new UiWorkspaceService(
      owner, b.directoryPicker.remote, b.workspaces, sessions, b.view.actions, b.notify,
      createSnapshotStore<number | undefined>(10),
    )
    uiWorkspace.openSession(sid('a'))
    const binding = sessions.binding('a')
    expect(sessions.retainInfo(sid('a')).getSnapshot().retainedFacets?.conversation).toBe(1)
    uiWorkspace.openSession(sid('b'))
    expect(sessions.binding('a')).toBe(binding)
    expect(sessions.retainInfo(sid('a')).getSnapshot().retainedFacets?.conversation).toBeUndefined()
    uiWorkspace.openSession(sid('a'))
    expect(sessions.binding('a')).toBe(binding)
    expect(sessions.retainInfo(sid('a')).getSnapshot().retainedFacets?.conversation).toBe(1)
    expect(opened).toHaveBeenCalledOnce()
    await runtime.dispose()
    expect(sessions.retainInfo(sid('a')).getSnapshot().referenceCount).toBe(0)
  })

  it('reconciles recent views from Session and Workspace list changes until disposal', async () => {
    const b = bench({ sessions: sessionState([summary('a'), summary('b'), summary('c')]) })
    const live = (id: string): boolean => b.sessions.retained.some((item, index) => item.reference.sessionId === sid(id)
      && item.release.mock.calls.length === 0 && b.sessions.retain.mock.calls[index]?.[1].source === 'recentViews')
    b.uiWorkspace.openSession(sid('a'))
    b.uiWorkspace.openSession(sid('b'))
    b.uiWorkspace.openSession(sid('c'))
    expect(live('a') && live('b')).toBe(true)
    b.workspaces.list.update(state => ({ ...state, archivedSessionIds: [sid('a')] }))
    expect(live('a')).toBe(false)
    b.sessions.list.set(sessionState([summary('c')]))
    expect(live('b')).toBe(false)
    b.status.set(new Map([[sid('c'), { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false }]]))
    await b.ctx.fiber.dispose()
    expect(b.sessions.list.listenersSnapshot()).toHaveLength(0)
    expect(b.workspaces.list.listenersSnapshot()).toHaveLength(0)
    expect(b.status.listenersSnapshot()).toHaveLength(0)
  })

  it('keeps the current panel when retaining the target fails', () => {
    const b = bench()
    b.sessions.retain.mockImplementationOnce(() => { throw new Error('open failed') })
    expect(() => { b.uiWorkspace.openSession(sid('target')) }).toThrow('open failed')
    expect(b.selectPanel).not.toHaveBeenCalled()
  })

  it('releases a newly retained target when Workspace preparation throws', async () => {
    const b = bench({
      workspaces: workspaceState([workspace('a')]),
      sessions: sessionState([], 'pending'),
    })
    b.uiWorkspace.openSession(sid('current'))
    const failure = new Error('preparation failed')

    await expect(b.uiWorkspace.openWorkspace(wid('a'), () => { throw failure })).rejects.toBe(failure)

    expect(b.sessions.retained.map(item => item.reference.sessionId)).toEqual([sid('current'), sid('created-a')])
    expect(b.sessions.retained[0]!.release).not.toHaveBeenCalled()
    expect(b.sessions.retained[1]!.release).toHaveBeenCalledOnce()
  })

  it('opens only the latest Workspace when creation finishes out of order', async () => {
    const b = bench({ workspaces: workspaceState([workspace('a'), workspace('b')]) })
    const first = Promise.withResolvers<SessionId>()
    const second = Promise.withResolvers<SessionId>()
    b.sessions.create.mockImplementation(options => options?.workspaceId === wid('a') ? first.promise : second.promise)
    const prepareA = vi.fn()
    const prepareB = vi.fn()
    const openingA = b.uiWorkspace.openWorkspace(wid('a'), prepareA)
    const openingB = b.uiWorkspace.openWorkspace(wid('b'), prepareB)
    second.resolve(sid('newer'))
    await openingB
    first.resolve(sid('older'))
    await openingA
    expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('newer'), { source: 'mainView', facets: { conversation: true } })
    expect(prepareB).toHaveBeenCalledExactlyOnceWith(sid('newer'))
    expect(prepareA).not.toHaveBeenCalled()
  })

  it('does not reopen a Workspace after a later panel or Session navigation', async () => {
    for (const panel of [true, false]) {
      const b = bench({ workspaces: workspaceState([workspace('a')]) })
      const created = Promise.withResolvers<SessionId>()
      b.sessions.create.mockReturnValueOnce(created.promise)
      const opening = b.uiWorkspace.openWorkspace(wid('a'))
      if (panel) b.layout.selectPanel('other-panel' as MainPanelId)
      else b.uiWorkspace.openSession(sid('chosen'))
      created.resolve(sid('late'))
      await opening
      expect(b.sessions.retain.mock.calls.map(args => args[0])).toEqual(panel ? [] : [sid('chosen')])
    }
  })

  it('does not deliver pending Workspace and fork targets after disposal', async () => {
    for (const kind of ['workspace', 'fork'] as const) {
      const b = bench({ workspaces: workspaceState([workspace('a')]) })
      const created = Promise.withResolvers<SessionId>()
      b.sessions.create.mockReturnValueOnce(created.promise)
      b.sessions.fork.mockReturnValueOnce(created.promise)
      const pending = kind === 'workspace' ? b.uiWorkspace.openWorkspace(wid('a')) : b.uiWorkspace.forkSession(sid('source'))
      await b.ctx.fiber.dispose()
      created.resolve(sid('late'))
      await pending
      expect(b.sessions.retain).not.toHaveBeenCalled()
    }
  })

  it.each(['disposal', 'a later navigation'] as const)('keeps a creation refused after %s silent', async (kind) => {
    const b = bench({ workspaces: workspaceState([workspace('a')]) })
    const created = Promise.withResolvers<SessionId>()
    b.sessions.create.mockReturnValueOnce(created.promise)
    const pending = b.uiWorkspace.openWorkspace(wid('a'))
    if (kind === 'disposal') await b.ctx.fiber.dispose()
    else b.uiWorkspace.openSession(sid('elsewhere'))
    created.reject(new Error('late refusal'))
    await expect(pending).rejects.toThrow('late refusal')
    expect(b.notify).not.toHaveBeenCalled()
  })

  it('ignores a rejected startup selection and stale catalog callbacks after disposal', async () => {
    const created = Promise.withResolvers<SessionId>()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const b = bench({
      workspaces: workspaceState([workspace('a')], [], 'ready'),
      sessions: sessionState([], 'pending'),
      configureSessions: (sessions) => { sessions.create.mockReturnValue(created.promise) },
    })
    const staleReconcile = b.sessions.list.listenersSnapshot()[0]!
    b.sessions.list.set(sessionState())
    await b.ctx.fiber.dispose()
    staleReconcile()
    created.reject(new Error('late failure'))
    await Promise.resolve()

    expect(warning).not.toHaveBeenCalled()
  })

  it('does not run startup selection after a main Session was chosen while catalogs loaded', () => {
    const b = bench()
    b.uiWorkspace.openSession(sid('chosen'))

    b.workspaces.list.set(workspaceState([workspace('a')]))
    b.sessions.list.set(sessionState())

    expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('chosen'), { source: 'mainView', facets: { conversation: true } })
    expect(b.sessions.create).not.toHaveBeenCalled()
  })

  it('forks with title increment without selecting or retaining the child, and rejects failure', async () => {
    const b = bench()
    b.uiWorkspace.openSession(sid('source'))
    b.sessions.retain.mockClear()
    b.selectPanel.mockClear()
    await b.uiWorkspace.forkSession(sid('source'))
    expect(b.sessions.fork).toHaveBeenCalledWith({ sessionId: sid('source'), increaseTitle: true, onCreated: expect.any(Function) as (childId: SessionId) => void })
    expect(b.sessions.retain).not.toHaveBeenCalled()
    b.sessions.fork.mockRejectedValueOnce(new Error('fork failed'))
    await expect(b.uiWorkspace.forkSession(sid('source'))).rejects.toThrow('fork failed')
    expect(b.sessions.retain).not.toHaveBeenCalled()
    expect(b.selectPanel).not.toHaveBeenCalled()
    expect(b.sessions.retained[0]!.release).not.toHaveBeenCalled()
  })

  it.each([undefined, false, true])('forwards migration permission %s without retaining or selecting a Session', async (allowMigration) => {
    const b = bench()
    const onCreated = vi.fn<(childId: SessionId) => void>()
    b.sessions.fork.mockImplementationOnce(async (options) => {
      options.onCreated?.(sid('forked'))
      return sid('forked')
    })
    const options = allowMigration === undefined ? undefined : { allowMigration }

    await expect(b.uiWorkspace.forkSession(sid('source'), onCreated, options)).resolves.toBe(sid('forked'))

    expect(b.sessions.fork).toHaveBeenCalledExactlyOnceWith({
      sessionId: sid('source'), increaseTitle: true, onCreated: expect.any(Function) as (childId: SessionId) => void,
      ...allowMigration === undefined ? {} : { allowMigration },
    })
    expect(onCreated).toHaveBeenCalledExactlyOnceWith(sid('forked'))
    expect(b.sessions.retain).not.toHaveBeenCalled()
    expect(b.selectPanel).not.toHaveBeenCalled()
  })

  it.each([
    ['its Workspace', 'a'],
    ['Ungrouped', ''],
  ])('saves a Manual fork child directly above its source in %s and the flat list', async (_name, key) => {
    const members = [sid('one'), sid('source'), sid('three')]
    const b = bench({
      workspaces: workspaceState(key === '' ? [] : [workspace(wid('a'), members)]),
      sessions: sessionState([
        summary('one', { updatedAt: 3 }), summary('source', { updatedAt: 2 }), summary('three', { updatedAt: 1 }),
      ]),
    })
    b.view.actions.setOrderBy('manual', { [key]: members, [FLAT_SESSION_ORDER_KEY]: members })
    b.sessions.fork.mockImplementationOnce(async (options) => {
      options.onCreated?.(sid('forked'))
      return sid('forked')
    })

    await b.uiWorkspace.forkSession(sid('source'))

    expect(b.view.getSnapshot().sessionOrderByAccount).toMatchObject({
      [key]: ['one', 'forked', 'source', 'three'],
      [FLAT_SESSION_ORDER_KEY]: ['one', 'forked', 'source', 'three'],
    })
  })

  function manualForkBench(options: { pinned?: readonly SessionId[]; flat?: boolean } = {}) {
    const members = [sid('one'), sid('source'), sid('three')]
    const workspaces = workspaceState([workspace(wid('a'), members)])
    const b = bench({
      workspaces: { ...workspaces, pinnedSessionIds: options.pinned ?? [] },
      sessions: sessionState([
        summary('one', { updatedAt: 3 }), summary('source', { updatedAt: 2 }), summary('three', { updatedAt: 1 }),
      ]),
    })
    b.view.actions.setOrderBy('manual', { a: members, [FLAT_SESSION_ORDER_KEY]: members })
    b.sessions.fork.mockImplementationOnce(async (options) => {
      options.onCreated?.(sid('forked'))
      return sid('forked')
    })
    return b
  }

  it('forwards an event cut and places the child above its source', async () => {
    const b = manualForkBench()
    const onCreated = vi.fn<(childId: SessionId) => void>()

    await b.uiWorkspace.forkSession(sid('source'), onCreated, { atSeq: 7 })

    expect(b.sessions.fork).toHaveBeenCalledWith(expect.objectContaining({ sessionId: sid('source'), atSeq: 7 }))
    expect(onCreated).toHaveBeenCalledExactlyOnceWith(sid('forked'))
    expect(b.view.getSnapshot().sessionOrderByAccount.a).toEqual(['one', 'forked', 'source', 'three'])
  })

  it('leads the ordinary rows with a fork of a pinned source in the saved order', async () => {
    const b = manualForkBench({ pinned: [sid('source')] })

    await b.uiWorkspace.forkSession(sid('source'))

    expect(b.view.getSnapshot().sessionOrderByAccount.a).toEqual(['one', 'forked', 'source', 'three'])
  })

  it('keeps a fork position that an order already saves', async () => {
    const b = manualForkBench()
    b.view.actions.setSessionOrder('a', ['forked', 'one', 'source', 'three'], {})

    await b.uiWorkspace.forkSession(sid('source'))

    expect(b.view.getSnapshot().sessionOrderByAccount).toMatchObject({
      a: ['forked', 'one', 'source', 'three'],
      [FLAT_SESSION_ORDER_KEY]: ['one', 'forked', 'source', 'three'],
    })
  })

  it('moves a fork child that is already a member above its source', async () => {
    const b = manualForkBench()
    b.workspaces.list.set(workspaceState([workspace(wid('a'), [sid('one'), sid('source'), sid('three'), sid('forked')])]))
    b.sessions.list.set(sessionState([
      summary('one', { updatedAt: 3 }), summary('source', { updatedAt: 2 }), summary('three', { updatedAt: 1 }),
      summary('forked', { updatedAt: 4 }),
    ]))

    await b.uiWorkspace.forkSession(sid('source'))

    expect(b.view.getSnapshot().sessionOrderByAccount.a).toEqual(['one', 'forked', 'source', 'three'])
  })

  it('leaves an order that does not list the source to the supplementation rule', async () => {
    const b = manualForkBench()
    b.view.actions.setSessionOrder('a', ['one', 'three'], {})
    b.view.actions.setSessionOrder(FLAT_SESSION_ORDER_KEY, ['one', 'three'], {})
    b.sessions.list.set(sessionState([summary('one', { updatedAt: 3 }), summary('three', { updatedAt: 1 })]))

    await b.uiWorkspace.forkSession(sid('source'))

    expect(b.view.getSnapshot().sessionOrderByAccount[FLAT_SESSION_ORDER_KEY]).toEqual(['one', 'three'])
  })

  it.each(['disposal', 'pending Workspace list'] as const)('does not save a fork position after %s', async (kind) => {
    const b = manualForkBench()
    const created = Promise.withResolvers<SessionId>()
    b.sessions.fork.mockReset()
    b.sessions.fork.mockImplementationOnce(async (options) => {
      const childId = await created.promise
      options.onCreated?.(childId)
      return childId
    })
    const before = b.view.getSnapshot().sessionOrderByAccount
    const forking = b.uiWorkspace.forkSession(sid('source'))
    if (kind === 'disposal') await b.ctx.fiber.dispose()
    else b.workspaces.list.set(workspaceState([], [], 'pending'))
    created.resolve(sid('forked'))
    await forking

    expect(b.view.getSnapshot().sessionOrderByAccount).toEqual(before)
  })

  it('leaves Last updated without a saved order when a fork completes', async () => {
    const b = bench({
      workspaces: workspaceState([workspace(wid('a'), [sid('source')])]),
      sessions: sessionState([summary('source')]),
    })
    b.sessions.fork.mockImplementationOnce(async (options) => {
      options.onCreated?.(sid('forked'))
      return sid('forked')
    })

    await b.uiWorkspace.forkSession(sid('source'))

    expect(b.view.getSnapshot()).toMatchObject({ orderBy: 'updated', sessionOrderByAccount: {} })
  })

  it('does not supersede a pending Workspace selection when a sidebar fork completes', async () => {
    const b = bench({ workspaces: workspaceState([workspace('a')]) })
    const created = Promise.withResolvers<SessionId>()
    b.sessions.create.mockReturnValueOnce(created.promise)
    const opening = b.uiWorkspace.openWorkspace(wid('a'))
    await b.uiWorkspace.forkSession(sid('source'))
    created.resolve(sid('chosen'))
    await opening
    expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('chosen'), { source: 'mainView', facets: { conversation: true } })
  })

  it('pins on the Host, then leads the Session in its group and flat saved orders; unpin leaves them', async () => {
    const b = bench({
      workspaces: workspaceState([workspace(wid('a'), [sid('one'), sid('two'), sid('three')])]),
      sessions: sessionState([summary('one', { updatedAt: 3 }), summary('two', { updatedAt: 2 }), summary('three', { updatedAt: 1 })]),
    })
    b.view.actions.setSessionOrder('a', ['one', 'two', 'three'], {})
    await b.uiWorkspace.pinSession(sid('three'))
    expect(b.workspaces.pinCalls).toEqual([sid('three')])
    expect(b.view.getSnapshot().sessionOrderByAccount).toMatchObject({
      a: ['three', 'one', 'two'],
      [FLAT_SESSION_ORDER_KEY]: ['three', 'one', 'two'],
    })
    // Unpin is a Host fact only: the saved positions do not move.
    await b.uiWorkspace.unpinSession(sid('three'))
    expect(b.workspaces.unpinCalls).toEqual([sid('three')])
    expect(b.view.getSnapshot().sessionOrderByAccount.a).toEqual(['three', 'one', 'two'])
    // A rejected pin writes no order.
    b.workspaces.onPin = async () => { throw new Error('pin failed') }
    await expect(b.uiWorkspace.pinSession(sid('one'))).rejects.toThrow('pin failed')
    expect(b.view.getSnapshot().sessionOrderByAccount.a).toEqual(['three', 'one', 'two'])
  })

  it('keeps newer saved orders when a pending pin completes', async () => {
    const b = bench({
      workspaces: workspaceState([workspace('a', [sid('one'), sid('two'), sid('three')])]),
      sessions: sessionState([summary('one', { updatedAt: 3 }), summary('two', { updatedAt: 2 }), summary('three', { updatedAt: 1 })]),
    })
    const pending = Promise.withResolvers<undefined>()
    const hostPin = b.workspaces.onPin
    b.workspaces.onPin = async (sessionId) => { await pending.promise; await hostPin(sessionId) }
    const pin = b.uiWorkspace.pinSession(sid('three'))
    b.view.actions.setSessionOrder('a', ['two', 'one', 'three'], {})
    b.view.actions.setSessionOrder(FLAT_SESSION_ORDER_KEY, ['two', 'one', 'three'], {})
    pending.resolve(undefined)
    await pin
    expect(b.view.getSnapshot().sessionOrderByAccount).toMatchObject({
      a: ['three', 'two', 'one'],
      [FLAT_SESSION_ORDER_KEY]: ['three', 'two', 'one'],
    })
  })

  it('uses the membership current at completion when a Workspace disappears during a pending pin', async () => {
    const b = bench({
      workspaces: workspaceState([workspace('a', [sid('one'), sid('two')])]),
      sessions: sessionState([summary('one', { updatedAt: 2 }), summary('two', { updatedAt: 1 })]),
    })
    const pending = Promise.withResolvers<undefined>()
    const hostPin = b.workspaces.onPin
    b.workspaces.onPin = async (sessionId) => { await pending.promise; await hostPin(sessionId) }
    const pin = b.uiWorkspace.pinSession(sid('two'))
    b.workspaces.list.update(state => ({ ...state, items: [] }))
    pending.resolve(undefined)
    await pin
    expect(b.view.getSnapshot().sessionOrderByAccount).not.toHaveProperty('a')
    expect(b.view.getSnapshot().sessionOrderByAccount).toMatchObject({
      [UNGROUPED_KEY]: ['two', 'one'],
      [FLAT_SESSION_ORDER_KEY]: ['two', 'one'],
    })
  })

  it('keeps saved Workspace members whose summaries are temporarily missing when pinning in Last updated', async () => {
    const b = bench({
      workspaces: workspaceState([workspace('a', [sid('one'), sid('two'), sid('three')])]),
      sessions: sessionState([summary('one', { updatedAt: 3 }), summary('two', { updatedAt: 2 }), summary('three', { updatedAt: 1 })]),
    })
    await b.uiWorkspace.pinSession(sid('one'))
    expect(b.view.getSnapshot().sessionOrderByAccount.a).toEqual(['one', 'two', 'three'])
    b.sessions.list.set(sessionState([summary('one', { updatedAt: 3 }), summary('three', { updatedAt: 1 })]))
    await b.uiWorkspace.pinSession(sid('three'))
    expect(b.view.getSnapshot().orderBy).toBe('updated')
    expect(b.view.getSnapshot().sessionOrderByAccount.a).toEqual(['three', 'one', 'two'])
  })

  it('reuses only an unarchived member blank and coalesces concurrent creation', async () => {
    const b = bench({
      sessions: sessionState([
        summary('stray', { blank: true, cwd: '/w/a' }),
        summary('blank', { blank: true, cwd: '/w/a' }),
        summary('archived', { blank: true, cwd: '/w/b' }),
      ], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('blank')]), workspace('b', [sid('archived')])], [sid('archived')]),
    })
    await expect(b.uiWorkspace.connectWorkspace(wid('a'))).resolves.toBe(sid('blank'))
    expect(b.sessions.create).toHaveBeenCalledExactlyOnceWith({ workspaceId: wid('a'), sessionId: sid('blank') })
    b.sessions.create.mockClear()
    b.sessions.retain.mockClear()
    const created = Promise.withResolvers<SessionId>()
    b.sessions.create.mockReturnValue(created.promise)
    const first = b.uiWorkspace.connectWorkspace(wid('b'))
    const second = b.uiWorkspace.connectWorkspace(wid('b'))
    expect(b.sessions.create).toHaveBeenCalledOnce()
    created.resolve(sid('new'))
    await expect(Promise.all([first, second])).resolves.toEqual([sid('new'), sid('new')])
    await expect(b.uiWorkspace.connectWorkspace(wid('missing'))).rejects.toThrow('unknown workspace')
    expect(b.sessions.retain).not.toHaveBeenCalled()
  })

  it('returns New Session to the Workspace blank that holds its unsent draft', async () => {
    const b = bench({
      sessions: sessionState([summary('blank', { blank: true, cwd: '/w/a' })], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('blank')])]),
    })
    b.uiWorkspace.startSession(wid('a'))
    await vi.waitFor(() => {
      expect(b.sessions.create).toHaveBeenCalledExactlyOnceWith({ workspaceId: wid('a'), sessionId: sid('blank') })
    })
    await vi.waitFor(() => { expect(b.sessions.retain).toHaveBeenCalledWith(sid('blank'), expect.anything()) })
  })

  it('reuses any blank without a requested preset and only a matching blank with one', async () => {
    const b = bench({
      sessions: sessionState([
        summary('creator', { blank: true, cwd: '/w/a', projectionValues: { agentPreset: 'cordis' } }),
        summary('plain', { blank: true, cwd: '/w/a', projectionValues: { agentPreset: 'standard' } }),
      ], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('creator'), sid('plain')])]),
    })
    await expect(b.uiWorkspace.connectWorkspace(wid('a'))).resolves.toBe(sid('creator'))
    await expect(b.uiWorkspace.connectWorkspace(wid('a'), { agentPreset: 'standard' })).resolves.toBe(sid('plain'))
    await expect(b.uiWorkspace.connectWorkspace(wid('a'), { agentPreset: 'ptc' })).resolves.toBe(sid('created-a'))
    expect(b.sessions.create.mock.calls).toEqual([
      [{ workspaceId: wid('a'), sessionId: sid('creator') }],
      [{ workspaceId: wid('a'), sessionId: sid('plain'), agentPreset: 'standard' }],
      [{ workspaceId: wid('a'), agentPreset: 'ptc', useModelPreferences: true }],
    ])
  })

  it('reports a refused explicit Session creation through the Workspace notice', async () => {
    const b = bench({ workspaces: workspaceState([workspace('a')]), sessions: sessionState() })
    // Startup restoration creates its own Session first and stays quiet on failure (pinned above).
    await vi.waitFor(() => { expect(b.sessions.retain).toHaveBeenCalledOnce() })
    b.sessions.retain.mockClear()
    expect(b.notify).not.toHaveBeenCalled()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const refused = new SessionCreateError(new RemoteError(
      'agent-preset/invalid',
      'agent-presets: preset "broken" failed to mount: row "workflow-ptc" names a plugin that cannot be resolved',
      { agentPreset: 'broken', reason: 'row "workflow-ptc" names a plugin that cannot be resolved' },
    ), undefined)
    b.sessions.create.mockRejectedValueOnce(refused)
    b.uiWorkspace.startSession(wid('a'))
    await vi.waitFor(() => {
      expect(b.notify).toHaveBeenCalledExactlyOnceWith({
        kind: 'createFailed',
        message: 'agent-preset/invalid: agent-presets: preset "broken" failed to mount: row "workflow-ptc" names a plugin that cannot be resolved',
      })
    })
    expect(warning).toHaveBeenCalledExactlyOnceWith('new session failed:', refused)
    expect(b.sessions.retain).not.toHaveBeenCalled()

    // The hero picker reaches the same creation through openWorkspace; a
    // failure that is not a Host refusal keeps its own message.
    b.sessions.create.mockRejectedValueOnce(new Error('create failed'))
    await expect(b.uiWorkspace.openWorkspace(wid('a'))).rejects.toThrow('create failed')
    expect(b.notify).toHaveBeenLastCalledWith({ kind: 'createFailed', message: 'create failed' })
    b.sessions.create.mockRejectedValueOnce('rejected without an Error')
    await expect(b.uiWorkspace.openWorkspace(wid('a'))).rejects.toBe('rejected without an Error')
    expect(b.notify).toHaveBeenLastCalledWith({ kind: 'createFailed', message: 'rejected without an Error' })
    expect(b.notify).toHaveBeenCalledTimes(3)
  })

  it('uses only an explicit Workspace or the recent-Workspace policy for new Sessions', async () => {
    const current = summary('current', { cwd: '/w/current-home', updatedAt: 1 })
    const recent = summary('recent', { cwd: '/w/recent-home', updatedAt: 2 })
    const b = bench({
      sessions: sessionState([current, recent]),
      workspaces: workspaceState([
        workspace('old'),
        workspace('current-home', [current.id]),
        workspace('recent-home', [recent.id]),
      ]),
    })
    b.uiWorkspace.startSession(wid('old'))
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenLastCalledWith(sid('created-old'), { source: 'mainView', facets: { conversation: true } })
    })
    b.uiWorkspace.openSession(current.id)
    b.uiWorkspace.startSession()
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenCalledWith(sid('created-current-home'), { source: 'mainView', facets: { conversation: true } })
    })
    // Leaving a non-blank Session keeps it as a recent view after the new main view is retained.
    expect(b.sessions.retain).toHaveBeenLastCalledWith(current.id, { source: 'recentViews' })
    const recentOnly = bench({
      sessions: sessionState([current, recent]),
      workspaces: workspaceState([
        workspace('current-home', [current.id]),
        workspace('recent-home', [recent.id]),
      ]),
    })
    recentOnly.uiWorkspace.startSession()
    await vi.waitFor(() => {
      expect(recentOnly.sessions.retain).toHaveBeenLastCalledWith(sid('created-recent-home'), { source: 'mainView', facets: { conversation: true } })
    })
    b.sessions.create.mockRejectedValueOnce(new Error('create failed'))
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    b.uiWorkspace.startSession(wid('recent-home'))
    await vi.waitFor(() => { expect(warning).toHaveBeenCalledWith('new session failed:', expect.any(Error)) })
    const empty = bench()
    empty.uiWorkspace.startSession()
    expect(empty.selectPanel).toHaveBeenCalledWith(null)

    const missingMember = bench({
      sessions: sessionState(),
      workspaces: workspaceState([
        workspace('older', [sid('missing')], '2026-01-01T00:00:00.000Z'),
        workspace('newer', [], '2026-02-01T00:00:00.000Z'),
      ]),
    })
    missingMember.uiWorkspace.startSession()
    await vi.waitFor(() => {
      expect(missingMember.sessions.create).toHaveBeenCalledWith({ workspaceId: wid('newer'), useModelPreferences: true })
    })
  })

  it('opens nothing when a New Session request has no Workspace to open', () => {
    const b = bench()

    b.uiWorkspace.startSession()

    expect(b.selectPanel).toHaveBeenCalledWith(null)
  })

  it('opens an interactive draft without creating a Session and releases it on later navigation', async () => {
    const b = bench({ workspaces: workspaceState([workspace('a')]) })
    b.uiWorkspace.openSession(sid('previous'))
    const previous = b.sessions.retained[0]!
    let draft: AbortSignal | undefined
    const open = vi.fn(() => {
      draft = b.uiWorkspace.openSessionDraft()
      return true
    })
    const unregister = b.uiWorkspace.registerNewSessionDraft(open)

    b.uiWorkspace.startSession()

    expect(open).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(previous.release).toHaveBeenCalledOnce()
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(draft?.aborted).toBe(false)

    const opening = vi.spyOn(b.uiWorkspace, 'openWorkspace')
    b.uiWorkspace.startSession(wid('a'), { prompt: 'prefilled' })
    await lastOpening(opening)
    expect(draft?.aborted).toBe(true)
    expect(open).toHaveBeenCalledOnce()

    unregister()
    b.uiWorkspace.startSession(wid('a'))
    await lastOpening(opening)
    expect(open).toHaveBeenCalledOnce()
  })

  describe('startSession draft initialization', () => {
    it.each<{ name: string; options: DraftInitializationOptions }>([
      { name: 'plain text', options: { prompt: '草稿 🧭\nsecond line', clearPreviousDraft: true } },
      { name: 'empty text', options: { prompt: '' } },
      { name: 'clear without prompt', options: { clearPreviousDraft: true } },
      { name: 'replace without prompt', options: { whenDraftExists: 'replace' } },
      { name: 'appended text', options: { prompt: 'next', whenDraftExists: 'append' } },
      { name: 'reference-like text', options: { prompt: '🧭 @notes.md' } },
    ])('prepares $name on the retained target before replacing the current selection', async ({ options }) => {
      const backing = persistSelection({})
      const b = bench({ workspaces: workspaceState([workspace('a')]) })
      const opening = vi.spyOn(b.uiWorkspace, 'openWorkspace')
      b.uiWorkspace.openSession(sid('previous'))
      const previous = b.sessions.retained[0]!
      b.selectPanel.mockClear()
      b.sessions.create.mockResolvedValueOnce(sid('actual-target'))
      b.requestDraftInitialization.mockImplementation((binding) => {
        const target = b.sessions.retained[1]!
        expect(binding).toBe(target.reference.binding)
        expect(binding.sessionId).toBe(sid('actual-target'))
        expect(target.release).not.toHaveBeenCalled()
        expect(previous.release).not.toHaveBeenCalled()
        expect(JSON.parse(backing.get('dsh.sessions.current')!)).toEqual({ sessionId: sid('previous') })
        expect(b.selectPanel).not.toHaveBeenCalled()
        return 'applied'
      })

      b.uiWorkspace.startSession(wid('a'), options)
      await lastOpening(opening)

      expect(b.requestDraftInitialization).toHaveBeenCalledExactlyOnceWith(b.sessions.retained[1]!.reference.binding, options)
      expect(b.sessions.binding).toHaveBeenCalledExactlyOnceWith(sid('actual-target'))
      expect(previous.release).toHaveBeenCalledOnce()
      expect(b.sessions.retained[1]!.release).not.toHaveBeenCalled()
      expect(JSON.parse(backing.get('dsh.sessions.current')!)).toEqual({ sessionId: sid('actual-target') })
      expect(b.notify).not.toHaveBeenCalled()
    })

    it.each<DraftInitializationOptions | undefined>([
      undefined, {}, { clearPreviousDraft: false }, { whenDraftExists: 'append' }, { clearPreviousDraft: true, whenDraftExists: 'keep' },
    ])('does not invoke the draft API for options that cannot change text %j', async (options) => {
      const b = bench({ workspaces: workspaceState([workspace('a')]) })
      const opening = vi.spyOn(b.uiWorkspace, 'openWorkspace')

      b.uiWorkspace.startSession(wid('a'), options)
      if (options === undefined) await vi.waitFor(() => { expect(b.sessions.retain).toHaveBeenCalledOnce() })
      else await lastOpening(opening)

      expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('created-a'), { source: 'mainView', facets: { conversation: true } })
      expect(b.sessions.binding).not.toHaveBeenCalled()
      expect(b.requestDraftInitialization).not.toHaveBeenCalled()
      expect(b.notify).not.toHaveBeenCalled()
    })

    it('opens the retained target when its draft is preserved', async () => {
      const backing = persistSelection({})
      const b = bench({ workspaces: workspaceState([workspace('a')]) })
      const opening = vi.spyOn(b.uiWorkspace, 'openWorkspace')
      b.uiWorkspace.openSession(sid('previous'))
      b.requestDraftInitialization.mockReturnValue('preserved')

      b.uiWorkspace.startSession(wid('a'), { prompt: 'keep the existing draft' })
      await lastOpening(opening)

      expect(b.requestDraftInitialization).toHaveBeenCalledExactlyOnceWith(
        b.sessions.retained[1]!.reference.binding, { prompt: 'keep the existing draft' },
      )
      expect(b.sessions.retained[0]!.release).toHaveBeenCalledOnce()
      expect(b.sessions.retained[1]!.release).not.toHaveBeenCalled()
      expect(JSON.parse(backing.get('dsh.sessions.current')!)).toEqual({ sessionId: sid('created-a') })
      expect(b.notify).not.toHaveBeenCalled()
    })

    it('captures prompt text and clear intent before asynchronous Session creation', async () => {
      const b = bench({ workspaces: workspaceState([workspace('a')]) })
      const created = Promise.withResolvers<SessionId>()
      b.sessions.create.mockReturnValueOnce(created.promise)
      const opening = vi.spyOn(b.uiWorkspace, 'openWorkspace')
      const options = {
        prompt: '🧭 @notes.md',
        clearPreviousDraft: true,
      }
      const expected = { ...options }
      b.uiWorkspace.startSession(wid('a'), options)
      const completion = lastOpening(opening)
      expect(b.sessions.create).toHaveBeenCalledOnce()
      expect(b.requestDraftInitialization).not.toHaveBeenCalled()

      options.clearPreviousDraft = false
      options.prompt = 'caller replaced the prompt'
      created.resolve(sid('captured'))
      await completion

      expect(b.requestDraftInitialization).toHaveBeenCalledExactlyOnceWith(
        b.sessions.retained[0]!.reference.binding, expected,
      )
      expect(b.requestDraftInitialization.mock.calls[0]![1]).not.toBe(options)
    })

    it.each(['workspace', 'session', 'panel', 'disposal'] as const)(
      'never initializes a pending target superseded by %s', async (kind) => {
        const b = bench({ workspaces: workspaceState([workspace('a'), workspace('b')]) })
        const created = Promise.withResolvers<SessionId>()
        b.sessions.create.mockReturnValueOnce(created.promise)
        const opening = vi.spyOn(b.uiWorkspace, 'openWorkspace')
        b.uiWorkspace.startSession(wid('a'), { prompt: 'late draft' })
        const completion = lastOpening(opening)
        expect(b.sessions.create).toHaveBeenCalledOnce()
        expect(b.requestDraftInitialization).not.toHaveBeenCalled()

        if (kind === 'workspace') {
          b.uiWorkspace.startSession(wid('b'), { prompt: 'chosen draft' })
          await lastOpening(opening)
        } else if (kind === 'session') b.uiWorkspace.openSession(sid('chosen'))
        else if (kind === 'panel') b.layout.selectPanel('other-panel' as MainPanelId)
        else await b.ctx.fiber.dispose()
        created.resolve(sid('late'))
        await completion

        expect(b.sessions.retained.some(item => item.reference.sessionId === sid('late'))).toBe(false)
        expect(b.sessions.binding).not.toHaveBeenCalledWith(sid('late'))
        if (kind === 'workspace') {
          expect(b.requestDraftInitialization).toHaveBeenCalledExactlyOnceWith(
            b.sessions.retained[0]!.reference.binding, { prompt: 'chosen draft' },
          )
        } else expect(b.requestDraftInitialization).not.toHaveBeenCalled()
        expect(b.notify).not.toHaveBeenCalled()
      },
    )

    it.each(['blocked', 'missing conversation', 'missing binding'] as const)(
      'keeps the previous selection and releases the target after %s', async (failure) => {
        const backing = persistSelection({})
        const b = bench({ workspaces: workspaceState([workspace('a')]), conversation: failure !== 'missing conversation' })
        const opening = vi.spyOn(b.uiWorkspace, 'openWorkspace')
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        b.uiWorkspace.openSession(sid('previous'))
        b.selectPanel.mockClear()
        b.requestDraftInitialization.mockReturnValue('blocked')
        if (failure === 'missing binding') b.sessions.binding.mockReturnValueOnce(undefined)

        b.uiWorkspace.startSession(wid('a'), { prompt: 'unsent' })
        await expect(lastOpening(opening)).rejects.toThrow('Could not fill the draft. Please try again shortly.')

        expect(b.notify).toHaveBeenCalledExactlyOnceWith({
          kind: 'createFailed', message: 'Could not fill the draft. Please try again shortly.',
        })
        expect(warning).toHaveBeenCalledExactlyOnceWith('new session failed:', expect.any(Error))
        expect(b.sessions.retained[0]!.release).not.toHaveBeenCalled()
        expect(b.sessions.retained[1]!.release).toHaveBeenCalledOnce()
        expect(b.sessions.binding(sid('created-a'))).toBeUndefined()
        expect(JSON.parse(backing.get('dsh.sessions.current')!)).toEqual({ sessionId: sid('previous') })
        expect(b.selectPanel).not.toHaveBeenCalled()
        expect(b.requestDraftInitialization).toHaveBeenCalledTimes(failure === 'blocked' ? 1 : 0)
      },
    )

    it('requests a Workspace without clearing the current selection when no Workspace is available', () => {
      const backing = persistSelection({})
      const b = bench()
      b.uiWorkspace.openSession(sid('ungrouped'))
      b.selectPanel.mockClear()

      b.uiWorkspace.startSession(undefined, { prompt: 'unsent' })

      expect(b.notify).toHaveBeenCalledExactlyOnceWith({ kind: 'createFailed', message: 'Choose a workspace first.' })
      expect(b.sessions.create).not.toHaveBeenCalled()
      expect(b.requestDraftInitialization).not.toHaveBeenCalled()
      expect(b.sessions.retained[0]!.release).not.toHaveBeenCalled()
      expect(JSON.parse(backing.get('dsh.sessions.current')!)).toEqual({ sessionId: sid('ungrouped') })
      expect(b.selectPanel).not.toHaveBeenCalled()
    })

    it('reports an unknown explicit Workspace without preparing a draft or changing selection', async () => {
      const backing = persistSelection({})
      const b = bench()
      const opening = vi.spyOn(b.uiWorkspace, 'openWorkspace')
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      b.uiWorkspace.openSession(sid('previous'))
      b.selectPanel.mockClear()

      b.uiWorkspace.startSession(wid('missing'), { prompt: 'unsent' })
      await expect(lastOpening(opening)).rejects.toThrow('unknown workspace missing')

      expect(b.notify).toHaveBeenCalledExactlyOnceWith({
        kind: 'createFailed', message: 'uiWorkspace.connectWorkspace: unknown workspace missing',
      })
      expect(warning).toHaveBeenCalledExactlyOnceWith('new session failed:', expect.any(Error))
      expect(b.requestDraftInitialization).not.toHaveBeenCalled()
      expect(b.sessions.retained).toHaveLength(1)
      expect(b.sessions.retained[0]!.release).not.toHaveBeenCalled()
      expect(JSON.parse(backing.get('dsh.sessions.current')!)).toEqual({ sessionId: sid('previous') })
      expect(b.selectPanel).not.toHaveBeenCalled()
    })
  })

  it('releases a prepared Workspace target when synchronous preparation supersedes it', async () => {
    const b = bench({ workspaces: workspaceState([workspace('a')]) })

    await b.uiWorkspace.openWorkspace(wid('a'), () => {
      b.uiWorkspace.openSession(sid('override'))
    })

    expect(b.sessions.retained.map(item => item.reference.sessionId)).toEqual([
      sid('created-a'), sid('override'),
    ])
    expect(b.sessions.retained[0]!.release).toHaveBeenCalledOnce()
    expect(b.sessions.retained[1]!.release).not.toHaveBeenCalled()
  })

  it('opens the most recent Workspace after both startup catalogs become ready', async () => {
    const b = bench()
    b.workspaces.list.set(workspaceState([
      workspace('newest', [], '2026-03-01T00:00:00.000Z'),
      workspace('same-time', [], '2026-03-01T00:00:00.000Z'),
      workspace('older', [], '2026-01-01T00:00:00.000Z'),
    ]))
    b.sessions.list.set(sessionState())
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenCalledWith(sid('created-newest'), { source: 'mainView', facets: { conversation: true } })
    })
  })

  it('uses catalog order for Workspace connects without reading the saved selection', async () => {
    persistSelection({ sessionId: sid('saved') })
    const b = bench({
      sessions: sessionState([
        summary('first', { blank: true, cwd: '/w/a' }),
        summary('saved', { blank: true, cwd: '/w/a' }),
      ], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('first'), sid('saved')])]),
    })
    await expect(b.uiWorkspace.connectWorkspace(wid('a'))).resolves.toBe(sid('first'))
  })

  it.each([
    { archived: true, cwd: '/w/a' },
    { archived: false, cwd: '/other' },
  ])('does not reclaim an ineligible saved blank: %j', async ({ archived, cwd }) => {
    persistSelection({ sessionId: sid('saved') })
    const b = bench({
      sessions: sessionState([summary('saved', { blank: true, cwd })]),
      workspaces: workspaceState([workspace('a', [sid('saved')])], archived ? [sid('saved')] : []),
    })
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('created-a'), { source: 'mainView', facets: { conversation: true } })
    })
    expect(b.sessions.create).toHaveBeenCalledExactlyOnceWith({ workspaceId: wid('a'), useModelPreferences: true })
  })

  it('restores a secondary window’s navigation without reading or overwriting the primary selection', () => {
    const primary = persistSelection({ sessionId: sid('primary') })
    const secondary = new Map<string, string>()
    vi.stubGlobal('dshDesktop', { isSecondaryWindow: true })
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => secondary.get(key) ?? null,
      setItem: (key: string, value: string) => { secondary.set(key, value) },
    })
    const options = {
      sessions: sessionState([summary('primary'), summary('secondary')]),
      workspaces: workspaceState(),
    }
    const first = bench(options)
    expect(first.sessions.retain).not.toHaveBeenCalled()
    first.uiWorkspace.openSession(sid('secondary'))
    const reloaded = bench(options)
    expect(reloaded.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('secondary'), { source: 'mainView', facets: { conversation: true } })
    expect(JSON.parse(primary.get('dsh.sessions.current')!)).toEqual({ sessionId: sid('primary') })
  })

  it('restores a saved ungrouped blank directly', () => {
    persistSelection({ sessionId: sid('saved') })
    const b = bench({
      sessions: sessionState([summary('saved', { blank: true })]),
      workspaces: workspaceState(),
    })
    expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('saved'), { source: 'mainView', facets: { conversation: true } })
    expect(b.sessions.create).not.toHaveBeenCalled()
  })

  it('reclaims the saved blank before opening history, even when another blank is listed first', async () => {
    persistSelection({ sessionId: sid('saved') })
    const acquired = Promise.withResolvers<SessionId>()
    const b = bench({
      sessions: sessionState([
        summary('other', { blank: true, cwd: '/w/a' }),
        summary('saved', { blank: true, cwd: '/w/a' }),
      ]),
      workspaces: workspaceState([workspace('a', [sid('other'), sid('saved')])]),
      configureSessions: (sessions) => { sessions.create.mockReturnValue(acquired.promise) },
    })
    await vi.waitFor(() => {
      expect(b.sessions.create).toHaveBeenCalledExactlyOnceWith({ workspaceId: wid('a'), sessionId: sid('saved') })
    })
    expect(b.sessions.retain).not.toHaveBeenCalled()
    acquired.resolve(sid('saved'))
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('saved'), { source: 'mainView', facets: { conversation: true } })
    })
  })

  it.each(['saved', 'workspace'])('opens the Session the Host returns for the selected %s blank', async (source) => {
    if (source === 'saved') persistSelection({ sessionId: sid('held') })
    const b = bench({
      sessions: sessionState([
        summary('held', { blank: true, cwd: '/w/a' }),
        summary('free', { blank: true, cwd: '/w/a' }),
      ], source === 'saved' ? 'ready' : 'pending'),
      workspaces: workspaceState([workspace('a', [sid('held'), sid('free')])]),
      configureSessions: (sessions) => { sessions.create.mockResolvedValueOnce(sid('created-a')) },
    })
    if (source === 'saved') {
      await vi.waitFor(() => {
        expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('created-a'), { source: 'mainView', facets: { conversation: true } })
      })
    } else {
      await expect(b.uiWorkspace.connectWorkspace(wid('a'))).resolves.toBe(sid('created-a'))
    }
    expect(b.sessions.create.mock.calls).toEqual([[{ workspaceId: wid('a'), sessionId: sid('held') }]])
  })

  it('reloads the projections of a blank the Host declined so a stale blank row is corrected', async () => {
    const b = bench({
      sessions: sessionState([summary('stale', { blank: true, cwd: '/w/a' })], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('stale')])]),
      configureSessions: (sessions) => { sessions.create.mockResolvedValueOnce(sid('fresh')) },
    })

    await expect(b.uiWorkspace.connectWorkspace(wid('a'))).resolves.toBe(sid('fresh'))

    expect(b.sessions.refreshProjections).toHaveBeenCalledExactlyOnceWith(sid('stale'))
  })

  it('leaves the projections of a reused blank to its own follow', async () => {
    const b = bench({
      sessions: sessionState([summary('blank', { blank: true, cwd: '/w/a' })], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('blank')])]),
    })

    await expect(b.uiWorkspace.connectWorkspace(wid('a'))).resolves.toBe(sid('blank'))

    expect(b.sessions.refreshProjections).not.toHaveBeenCalled()
  })

  it('reports a failed projection reload of a declined blank without failing the connection', async () => {
    const failure = new Error('projection reader crashed')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const b = bench({
      sessions: sessionState([summary('stale', { blank: true, cwd: '/w/a' })], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('stale')])]),
      configureSessions: (sessions) => {
        sessions.create.mockResolvedValueOnce(sid('fresh'))
        sessions.refreshProjections.mockRejectedValueOnce(failure)
      },
    })

    await expect(b.uiWorkspace.connectWorkspace(wid('a'))).resolves.toBe(sid('fresh'))

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledExactlyOnceWith('declined blank Session projection reload failed:', failure)
    })
  })

  it('restores a saved blank under the preset it recorded', async () => {
    persistSelection({ sessionId: sid('saved') })
    const b = bench({
      sessions: sessionState([summary('saved', { blank: true, cwd: '/w/a', projectionValues: { agentPreset: 'ptc' } })]),
      workspaces: workspaceState([workspace('a', [sid('saved')])]),
    })
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('saved'), { source: 'mainView', facets: { conversation: true } })
    })
    expect(b.sessions.create.mock.calls).toEqual([[{ workspaceId: wid('a'), sessionId: sid('saved'), agentPreset: 'ptc' }]])
  })

  it('restores a saved blank under the preset its log recorded when the listed value lags', async () => {
    persistSelection({ sessionId: sid('saved') })
    const b = bench({
      sessions: sessionState([summary('saved', { blank: true, cwd: '/w/a', projectionValues: { agentPreset: 'standard' } })]),
      workspaces: workspaceState([workspace('a', [sid('saved')])]),
      configureSessions: (sessions) => {
        sessions.refreshProjections.mockImplementation(async (id) => {
          sessions.list.update(state => ({
            ...state,
            byId: { ...state.byId, [id]: { ...state.byId[id]!, projectionValues: { agentPreset: 'ptc' } } },
          }))
        })
      },
    })
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('saved'), { source: 'mainView', facets: { conversation: true } })
    })
    expect(b.sessions.refreshProjections).toHaveBeenCalledExactlyOnceWith(sid('saved'))
    expect(b.sessions.create.mock.calls).toEqual([[{ workspaceId: wid('a'), sessionId: sid('saved'), agentPreset: 'ptc' }]])
  })

  it.each(['agent-preset/not-found', 'agent-preset/invalid'] as const)(
    'restores a saved blank under the default when its recorded preset fails with %s',
    async (code) => {
      persistSelection({ sessionId: sid('saved') })
      const b = bench({
        sessions: sessionState([summary('saved', { blank: true, cwd: '/w/a', projectionValues: { agentPreset: 'liangshen' } })]),
        workspaces: workspaceState([workspace('a', [sid('saved')])]),
        configureSessions: (sessions) => {
          const refusal = code === 'agent-preset/not-found'
            ? new RemoteError(code, 'unknown preset', { agentPreset: 'liangshen', available: ['standard'] })
            : new RemoteError(code, 'activation failed', { agentPreset: 'liangshen', reason: 'activation failed' })
          sessions.create.mockRejectedValueOnce(new SessionCreateError(refusal, sid('saved')))
        },
      })
      await vi.waitFor(() => {
        expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('saved'), { source: 'mainView', facets: { conversation: true } })
      })
      expect(b.sessions.create.mock.calls).toEqual([
        [{ workspaceId: wid('a'), sessionId: sid('saved'), agentPreset: 'liangshen' }],
        [{ workspaceId: wid('a'), sessionId: sid('saved') }],
      ])
      expect(b.notify).not.toHaveBeenCalled()
    },
  )

  it('does not retry a saved blank restoration refused for another reason', async () => {
    persistSelection({ sessionId: sid('saved') })
    const refused = new SessionCreateError(new RemoteError('gateway/internal', 'read failed', {}), sid('saved'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const b = bench({
      sessions: sessionState([summary('saved', { blank: true, cwd: '/w/a', projectionValues: { agentPreset: 'ptc' } })]),
      workspaces: workspaceState([workspace('a', [sid('saved')])]),
      configureSessions: (sessions) => { sessions.create.mockRejectedValueOnce(refused) },
    })
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('initial Session restoration failed:', refused) })
    expect(b.sessions.create).toHaveBeenCalledOnce()
    expect(b.sessions.retain).not.toHaveBeenCalled()
  })

  it('requests the New Session preset from the Host with the reusable blank', async () => {
    const b = bench({
      sessions: sessionState([summary('blank', { blank: true, cwd: '/w/a' })], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('blank')])]),
    })
    b.uiWorkspace.startSession(wid('a'), { agentPreset: 'ptc' })
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('blank'), { source: 'mainView', facets: { conversation: true } })
    })
    expect(b.sessions.create).toHaveBeenCalledExactlyOnceWith({ workspaceId: wid('a'), sessionId: sid('blank'), agentPreset: 'ptc' })
  })

  it('coalesces only Workspace connections that request the same preset', async () => {
    const acquired = Promise.withResolvers<SessionId>()
    const b = bench({
      sessions: sessionState([summary('blank', { blank: true, cwd: '/w/a' })], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('blank')])]),
      configureSessions: (sessions) => { sessions.create.mockReturnValue(acquired.promise) },
    })
    const plain = b.uiWorkspace.connectWorkspace(wid('a'))
    const creator = b.uiWorkspace.connectWorkspace(wid('a'), { agentPreset: 'ptc' })
    const again = b.uiWorkspace.connectWorkspace(wid('a'), { agentPreset: 'ptc' })
    expect(b.sessions.create.mock.calls).toEqual([
      [{ workspaceId: wid('a'), sessionId: sid('blank') }],
      [{ workspaceId: wid('a'), sessionId: sid('blank'), agentPreset: 'ptc' }],
    ])
    acquired.resolve(sid('blank'))
    await expect(Promise.all([plain, creator, again])).resolves.toEqual([sid('blank'), sid('blank'), sid('blank')])
  })

  it('does not join an earlier Workspace connection that a different preset request superseded', async () => {
    const earliest = Promise.withResolvers<SessionId>()
    const b = bench({
      sessions: sessionState([summary('blank', { blank: true, cwd: '/w/a' })], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('blank')])]),
      configureSessions: (sessions) => { sessions.create.mockReturnValueOnce(earliest.promise) },
    })
    const plain = b.uiWorkspace.connectWorkspace(wid('a'))
    const creator = b.uiWorkspace.connectWorkspace(wid('a'), { agentPreset: 'ptc' })
    const latest = b.uiWorkspace.connectWorkspace(wid('a'))
    expect(b.sessions.create.mock.calls).toEqual([
      [{ workspaceId: wid('a'), sessionId: sid('blank') }],
      [{ workspaceId: wid('a'), sessionId: sid('blank'), agentPreset: 'ptc' }],
      [{ workspaceId: wid('a'), sessionId: sid('blank') }],
    ])
    earliest.resolve(sid('blank'))
    await expect(Promise.all([plain, creator, latest])).resolves.toEqual([sid('blank'), sid('blank'), sid('blank')])
  })

  it.each(['workspace', 'panel'])('does not let saved blank restoration replace a later %s navigation', async (target) => {
    persistSelection({ sessionId: sid('saved') })
    const acquired = Promise.withResolvers<SessionId>()
    const created = Promise.withResolvers<SessionId>()
    const acquisitionDone = vi.fn()
    const b = bench({
      sessions: sessionState([summary('saved', { blank: true, cwd: '/w/a' })]),
      workspaces: workspaceState([workspace('a', [sid('saved')]), workspace('b')]),
      configureSessions: (sessions) => {
        sessions.create.mockImplementation(options => options?.sessionId === sid('saved')
          ? acquired.promise.then((id) => { acquisitionDone(); return id }) : created.promise)
      },
    })
    const opening = target === 'workspace' ? b.uiWorkspace.openWorkspace(wid('b')) : undefined
    if (target === 'panel') b.layout.selectPanel('other-panel' as MainPanelId)
    acquired.resolve(sid('saved'))
    await vi.waitFor(() => { expect(acquisitionDone).toHaveBeenCalledOnce() })
    expect(b.sessions.retain).not.toHaveBeenCalled()
    created.resolve(sid('created-b'))
    await opening
    expect(b.sessions.retain.mock.calls.map(([id]) => id)).toEqual(target === 'workspace' ? [sid('created-b')] : [])
  })

  it('coalesces overlapping blank acquisitions before starting history', async () => {
    const acquired = Promise.withResolvers<SessionId>()
    const b = bench({
      sessions: sessionState([summary('blank', { blank: true, cwd: '/w/a' })], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('blank')])]),
      configureSessions: (sessions) => { sessions.create.mockReturnValue(acquired.promise) },
    })
    const first = b.uiWorkspace.connectWorkspace(wid('a'))
    const second = b.uiWorkspace.connectWorkspace(wid('a'))
    expect(b.sessions.create).toHaveBeenCalledOnce()
    acquired.resolve(sid('blank'))
    await expect(Promise.all([first, second])).resolves.toEqual([sid('blank'), sid('blank')])
  })

  it.each([
    new Error('filesystem denied'),
    'failed transport',
    new SessionCreateError(new RemoteError('gateway/internal', 'read failed', {}), sid('blank')),
  ])('does not replace a blank after a non-contention failure: %s', async (error) => {
    const b = bench({
      sessions: sessionState([summary('blank', { blank: true, cwd: '/w/a' })], 'pending'),
      workspaces: workspaceState([workspace('a', [sid('blank')])]),
      configureSessions: (sessions) => { sessions.create.mockRejectedValue(error) },
    })
    await expect(b.uiWorkspace.connectWorkspace(wid('a'))).rejects.toBe(error)
    expect(b.sessions.create).toHaveBeenCalledOnce()
    expect(b.sessions.retain).not.toHaveBeenCalled()
  })

  it('waits for a new catalog before retrying failed startup blank acquisition', async () => {
    persistSelection({ sessionId: sid('blank') })
    const failure = new Error('read failed')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const b = bench({
      sessions: sessionState([summary('blank', { blank: true, cwd: '/w/a' })]),
      workspaces: workspaceState([workspace('a', [sid('blank')])]),
      configureSessions: (sessions) => { sessions.create.mockRejectedValueOnce(failure) },
    })
    await vi.waitFor(() => {
      expect(warning).toHaveBeenCalledWith('initial Session restoration failed:', failure)
    })
    expect(b.sessions.retain).not.toHaveBeenCalled()
    b.sessions.list.set(b.sessions.list.getSnapshot())
    await vi.waitFor(() => {
      expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(sid('blank'), { source: 'mainView', facets: { conversation: true } })
    })
  })

  it('keeps an explicit creation failure visible after a failed startup and a catalog update', async () => {
    const startupFailure = new Error('startup failed')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const creating = Promise.withResolvers<undefined>()
    const created = Promise.withResolvers<SessionId>()
    const b = bench({
      sessions: sessionState(),
      workspaces: workspaceState([workspace('a')]),
      configureSessions: (sessions) => {
        sessions.create.mockRejectedValueOnce(startupFailure).mockImplementationOnce(() => {
          creating.resolve(undefined)
          return created.promise
        })
      },
    })
    await vi.waitFor(() => {
      expect(warning).toHaveBeenCalledExactlyOnceWith('initial Session restoration failed:', startupFailure)
    })

    b.uiWorkspace.startSession(wid('a'))
    await creating.promise
    b.sessions.list.set(sessionState([summary('creating', { blank: true, cwd: '/w/a' })]))
    created.reject(new Error('creation refused'))

    await vi.waitFor(() => {
      expect(b.notify).toHaveBeenCalledExactlyOnceWith({ kind: 'createFailed', message: 'creation refused' })
    })
    expect(b.sessions.create).toHaveBeenCalledTimes(2)
    expect(b.sessions.retain).not.toHaveBeenCalled()
    expect(warning.mock.calls).toEqual([
      ['initial Session restoration failed:', startupFailure],
      ['new session failed:', expect.any(Error)],
    ])
  })

  it('settles empty startup without creating a Session on later catalog updates', () => {
    const b = bench({ sessions: sessionState(), workspaces: workspaceState() })
    b.workspaces.list.set(workspaceState([workspace('a')]))
    expect(b.sessions.create).not.toHaveBeenCalled()
  })

  it('clears a selected blank archived by a catalog update without reconnecting', () => {
    const b = bench()
    b.uiWorkspace.openSession(sid('blank'))
    b.workspaces.list.set(workspaceState([workspace('a', [sid('blank')])], [sid('blank')]))
    expect(b.sessions.retained[0]!.release).toHaveBeenCalledOnce()
    expect(b.sessions.create).not.toHaveBeenCalled()
  })

  it('does not let a pending startup Workspace replace a manual Session selection', async () => {
    const created = Promise.withResolvers<SessionId>()
    const b = bench({
      workspaces: workspaceState([workspace('a')]),
      sessions: sessionState(),
      configureSessions: (sessions) => { sessions.create.mockReturnValue(created.promise) },
    })
    b.uiWorkspace.openSession(sid('chosen'))

    created.resolve(sid('automatic'))
    await b.uiWorkspace.connectWorkspace(wid('a'))

    expect(b.sessions.retain.mock.calls.map(([target]) => target)).toEqual([sid('chosen')])
  })

  it('keeps a chosen panel and pending navigation when initial connection finishes', async () => {
    const created = Promise.withResolvers<SessionId>()
    const b = bench({
      workspaces: workspaceState([workspace('a')]),
      sessions: sessionState(),
      configureSessions: (sessions) => { sessions.create.mockReturnValueOnce(created.promise) },
    })
    const panel = 'other-panel' as MainPanelId
    b.layout.selectPanel(panel)
    const navigation = b.layout.beginNavigation()
    created.resolve(sid('restored'))
    await b.uiWorkspace.connectWorkspace(wid('a'))
    expect(b.sessions.retained).toHaveLength(0)
    expect(b.selectPanel.mock.calls).toEqual([[panel]])
    expect(navigation.aborted).toBe(false)
  })

  it('keeps a chosen panel when the saved target becomes discoverable', () => {
    const saved = sid('saved')
    persistSelection({ sessionId: saved })
    const b = bench({ workspaces: workspaceState(), sessions: sessionState([], 'pending') })
    const panel = 'other-panel' as MainPanelId
    b.layout.selectPanel(panel)
    b.sessions.list.set(sessionState([summary('saved')]))
    expect(b.sessions.retained[0]!.reference.sessionId).toBe(saved)
    expect(b.selectPanel.mock.calls).toEqual([[panel]])
  })

  it('restores a persisted subagent address without a parent catalog', () => {
    const address: SubagentAddress = {
      parentSessionId: sid('parent'),
      childSessionId: sid('child'),
      mode: 'continuable',
    }
    persistSelection({ sessionId: address.childSessionId, subagentAddress: address })

    const b = bench({
      workspaces: workspaceState(),
      sessions: sessionState(),
    })

    expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(address, { source: 'mainView', facets: { conversation: true } })
    expect(b.sessions.refreshProjections).not.toHaveBeenCalled()
  })

  it('persists a catalog-resolved address after string subagent navigation', () => {
    const address: SubagentAddress = {
      parentSessionId: sid('parent'),
      childSessionId: sid('child'),
      mode: 'continuable',
    }
    const backing = persistSelection({})
    const b = bench({
      configureSessions: (sessions) => { sessions.subagentAddress.mockReturnValue(address) },
    })

    b.uiWorkspace.openSession(address.childSessionId)

    expect(JSON.parse(backing.get('dsh.sessions.current')!)).toEqual({
      sessionId: address.childSessionId,
      subagentAddress: address,
    })
  })

  it('reports and retries a failed persisted Session restoration', async () => {
    const failure = new Error('restore failed')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const sessions = sessionState([summary('saved')])
    persistSelection({ sessionId: sid('saved') })
    const b = bench({
      workspaces: workspaceState(),
      sessions,
      configureSessions: (face) => {
        face.retain.mockImplementationOnce(() => { throw failure })
      },
    })

    await vi.waitFor(() => {
      expect(warning).toHaveBeenCalledWith('initial Session restoration failed:', failure)
    })
    b.sessions.list.set(sessions)

    expect(b.sessions.retain).toHaveBeenCalledTimes(2)
    expect(b.sessions.retained).toHaveLength(1)
    expect(b.sessions.retained[0]!.reference.sessionId).toBe(sid('saved'))
  })

  it.each([undefined, true] as const)('returns through visited conversations across Workspaces, skipping blanks, archived, offline and denied rows (resume: %s)', async (resume) => {
    const offline = sid('offline-session')
    const b = bench(resumeOption(resume))
    Object.assign(b.ctx.remoteAccess, {
      source: (_kind: string, id: SessionId) => id === sid('denied') ? createSnapshotStore(false) : b.authorized,
    })
    b.sessions.list.set(sessionState([
      summary('old'), summary('recent'), summary('current'), summary('draft', { blank: true }),
      summary('offline-session'), summary('denied'), summary('side'), summary('archived-early'),
    ]))
    const rows = [workspace('a', [sid('old'), sid('recent'), sid('archived-early'), sid('denied')]),
      workspace('b', [sid('draft'), sid('current'), offline, sid('side')])]
    b.workspaces.list.set(workspaceState(rows, [sid('archived-early')]))
    const local = { ...hostAttempt(vi.fn()).host, ref: { providerId: 'fixture', hostId: 'up' } }
    const down = { ...hostAttempt(vi.fn()).host, ref: { providerId: 'fixture', hostId: 'down' } }
    const directory = createSnapshotStore({
      pendingProviders: [] as string[],
      hosts: [
        { ref: local.ref, label: 'up', phase: 'ready' as const, generation: 3, capabilities: { connectBlank: true } },
        { ref: down.ref, label: 'down', phase: 'offline' as const, generation: 3, capabilities: { connectBlank: true } },
      ],
    })
    b.ctx.provide('sessionHosts', {
      directory,
      forSession: (id: SessionId) => id === offline ? down : local,
    } as never)
    for (const id of ['old', 'recent', 'offline-session', 'denied', 'draft', 'current']) {
      b.uiWorkspace.openSession(sid(id))
    }
    b.workspaces.list.set(workspaceState(rows, [sid('recent'), sid('archived-early')]))
    b.workspaces.onArchive = async () => { b.workspaces.list.set(workspaceState(rows, [sid('recent'), sid('current'), sid('archived-early')])) }
    await b.uiWorkspace.archiveSession(sid('current'))
    expect(b.sessions.retain.mock.calls.filter(([, options]) => options.source === 'mainView').map(([id]) => id))
      .toEqual(['old', 'recent', 'offline-session', 'denied', 'draft', 'current', 'old'])

    // Archiving another conversation keeps the current page.
    await b.uiWorkspace.archiveSession(sid('side'))
    expect(b.sessions.retain.mock.calls.filter(([, options]) => options.source === 'mainView').at(-1)?.[0]).toBe(sid('old'))
    expect(b.sessions.retained.findLast(item => item.reference.sessionId === sid('old'))?.release).not.toHaveBeenCalled()
  })

  it.each([undefined, true] as const)('returns across Hosts to the most recent accessible conversation in visit order (resume: %s)', async (resume) => {
    const localConversation = sid('local-conversation')
    const peerConversation = sid('zr~1234abcd~peer-conversation')
    const current = sid('zr~1234abcd~current')
    const local = { ...hostAttempt(vi.fn()).host, ref: LOCAL_HOST_REF }
    const peerRef = { providerId: 'zen', hostId: 'peer' }
    const peer = { ...local, ref: peerRef }
    const directory = createSnapshotStore({
      pendingProviders: [] as string[],
      hosts: [
        { ref: LOCAL_HOST_REF, label: 'Local', phase: 'ready' as const, generation: 1, capabilities: { connectBlank: true } },
        { ref: peerRef, label: 'Peer', phase: 'ready' as const, generation: 1, capabilities: { connectBlank: true } },
      ],
    })
    const b = bench(resumeOption(resume))
    b.ctx.provide('sessionHosts', {
      directory,
      forSession: (id: SessionId) => id === localConversation || id === sid('subagent') ? local : peer,
    } as never)
    const localWorkspace = { ...workspace('local-work', [localConversation, sid('subagent')]), path: '/w/local-work' }
    const peerWorkspace = { ...workspace('zr~1234abcd~peer-work', [peerConversation, current]), path: '/w/peer-work' }
    b.workspaces.list.set(workspaceState([localWorkspace, peerWorkspace]))
    b.sessions.list.set(sessionState([
      summary(localConversation), summary(peerConversation), summary(current), summary('subagent', { origin: 'subagent' }),
    ]))
    for (const id of [peerConversation, localConversation, peerConversation, sid('subagent'), current]) b.uiWorkspace.openSession(id)
    await b.uiWorkspace.archiveSession(current)
    expect(b.sessions.retain.mock.calls.filter(([, options]) => options.source === 'mainView').at(-1)?.[0]).toBe(peerConversation)

    // Archiving the peer conversation falls back across to the local Host's conversation.
    await b.uiWorkspace.archiveSession(peerConversation)
    expect(b.sessions.retain.mock.calls.filter(([, options]) => options.source === 'mainView').at(-1)?.[0]).toBe(localConversation)
  })

  it.each([undefined, true] as const)('opens the remembered target after archiving the last accessible conversation when a target exists (resume: %s)', async (resume) => {
    persistSelection({ sessionId: sid('current') })
    const allocateBlank = vi.fn(async () => sid('allocated'))
    const b = bench({ ...resumeOption(resume), configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) } })
    const target = workspace('remembered')
    const connectBlank = vi.fn<SessionHost['connectBlank']>(async () => ({ sessionId: sid('remembered-blank') }))
    const local = { ...hostAttempt(connectBlank).host, ref: LOCAL_HOST_REF, readWorkspaces: vi.fn(async () => workspaceState([target])) }
    const last = vi.spyOn(NavigationHistory.prototype, 'last').mockReturnValue({ host: LOCAL_HOST_REF, workspaceId: target.workspaceId })
    onTestFinished(() => { last.mockRestore() })
    const hosts = createSessionHostRegistry({
      local, localOwnership: { hostForWorkspace: id => id === target.workspaceId }, coordinator: b.uiWorkspace,
    })
    b.ctx.provide('sessionHosts', hosts)
    b.ctx.effect(() => () => { hosts.dispose() })
    b.sessions.retain.mockImplementation((target) => {
      const id = typeof target === 'string' ? target : target.childSessionId
      return heldHostSession(id, Promise.resolve(confirmedHostSession(id)))
    })
    const listedTarget = workspace('remembered', [sid('current')])
    b.workspaces.list.set(workspaceState([listedTarget]))
    b.sessions.list.set(sessionState([summary('current', { cwd: target.path })]))
    await setImmediate()
    expect(b.sessions.retain.mock.calls[0]?.[0]).toBe(sid('current'))
    expect(connectBlank).not.toHaveBeenCalled()
    await b.uiWorkspace.archiveSession(sid('current'))
    await vi.waitFor(() => { expect(connectBlank).toHaveBeenCalledOnce() })
    expect(connectBlank.mock.calls[0]?.[0]).toMatchObject({ workspaceId: target.workspaceId })
  })

  it('leaves the Hero without auto-resuming after archiving the last accessible conversation with no history', async () => {
    persistSelection({})
    const allocateBlank = vi.fn(async () => sid('allocated'))
    const b = bench({ configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) } })
    b.workspaces.list.set(workspaceState([workspace('w1', [sid('current')])]))
    b.sessions.list.set(sessionState([summary('current')]))
    b.uiWorkspace.openSession(sid('current'))
    b.sessions.create.mockClear()
    b.sessions.retain.mockClear()
    await b.uiWorkspace.archiveSession(sid('current'))
    await setImmediate()
    expect(b.sessions.retain).not.toHaveBeenCalledWith(sid('current'), expect.anything())
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(allocateBlank).not.toHaveBeenCalled()
    expect(b.sessions.retained.some(item => item.reference.sessionId === sid('current') && item.release.mock.calls.length === 0)).toBe(false)
  })

  it('prioritizes exact Desktop restoreWindow recovery of a saved blank over cross-window drafts and last target', async () => {
    persistSelection({})
    vi.stubGlobal('dshDesktop', { windowRestore: { id: 'window-exact', layout: true } })
    const storage = windowViewStorage()!
    const saved = sid('saved-blank')
    const draft = sid('active-draft')
    storage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: saved }))
    vi.spyOn(NavigationHistory.prototype, 'drafts').mockReturnValue([{ id: draft, host: LOCAL_HOST_REF, workspaceId: wid('w1') }])
    vi.spyOn(NavigationHistory.prototype, 'last').mockReturnValue({ host: LOCAL_HOST_REF, workspaceId: wid('w2') })
    const allocateBlank = vi.fn(async () => sid('unexpected'))
    const b = bench({ configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) } })
    b.workspaces.list.set(workspaceState([workspace('w1', [saved, draft]), workspace('w2')]))
    b.sessions.list.set(sessionState([summary('saved-blank', { blank: true, cwd: '/w/w1' }), summary('active-draft', { blank: true, cwd: '/w/w1' })]))
    await setImmediate()
    expect(b.sessions.retain).toHaveBeenCalledExactlyOnceWith(saved, { source: 'mainView', facets: { conversation: true } })
    expect(b.sessions.create).not.toHaveBeenCalled()
    expect(allocateBlank).not.toHaveBeenCalled()
  })

  it('clears a selected Session when an external archive snapshot arrives', () => {
    const b = bench()
    b.uiWorkspace.openSession(sid('current'))

    b.workspaces.list.set(workspaceState([], [sid('current')]))

    expect(b.sessions.retained[0]!.release).toHaveBeenCalledOnce()
    expect(b.selectPanel).toHaveBeenCalledTimes(2)
  })

  it('clears a selected Session after archiving it without an intervening snapshot', async () => {
    const b = bench()
    b.workspaces.onArchive = async () => {}
    b.uiWorkspace.openSession(sid('current'))

    await b.uiWorkspace.archiveSession(sid('current'))

    expect(b.sessions.retained[0]!.release).toHaveBeenCalledOnce()
    expect(b.selectPanel).toHaveBeenCalledTimes(2)
  })

  it('forwards archive commands and preserves failures', async () => {
    const idle = sid('idle')
    const b = bench()

    await b.uiWorkspace.archiveSession(idle)
    expect(b.workspaces.archiveCalls).toEqual([idle])

    b.workspaces.onArchive = () => Promise.reject(new Error('archive rejected'))
    await expect(b.uiWorkspace.archiveSession(idle)).rejects.toThrow('archive rejected')
    expect(b.workspaces.archiveCalls).toEqual([idle, idle])
  })

  it.each([undefined, false, true] as const)('clears the selection only when a Workspace archive includes the selected Session (resume: %s)', async (resume) => {
    const b = bench(resumeOption(resume))
    b.uiWorkspace.openSession(sid('current'))
    b.workspaces.archiveAllSessions.mockResolvedValueOnce([sid('other')])
    await expect(b.uiWorkspace.archiveAllSessions(wid('alpha'))).resolves.toEqual(['other'])
    expect(b.sessions.retained[0]!.release).not.toHaveBeenCalled()

    b.workspaces.archiveAllSessions.mockResolvedValueOnce([sid('current')])
    await b.uiWorkspace.archiveAllSessions(wid('alpha'))
    expect(b.workspaces.archiveAllSessions).toHaveBeenLastCalledWith('alpha')
    expect(b.sessions.retained[0]!.release).toHaveBeenCalledOnce()
    // With nothing selected the archive leaves the selection alone.
    await b.uiWorkspace.archiveAllSessions(wid('alpha'))
  })

  it('forwards unarchive commands and preserves failures', async () => {
    const idle = sid('idle')
    const b = bench()

    await b.uiWorkspace.unarchiveSession(idle)
    expect(b.workspaces.unarchiveCalls).toEqual([idle])

    b.workspaces.onUnarchive = () => Promise.reject(new Error('unarchive rejected'))
    await expect(b.uiWorkspace.unarchiveSession(idle)).rejects.toThrow('unarchive rejected')
    expect(b.workspaces.unarchiveCalls).toEqual([idle, idle])
  })

  it('passes directory operations to the Host and preserves structured browse failures', async () => {
    const b = bench()
    b.directoryPicker.onPick = () => Promise.resolve({ ok: true, value: '/w/alpha' })
    await expect(b.uiWorkspace.pickDirectory()).resolves.toBe('/w/alpha')
    b.directoryPicker.onPick = () => Promise.resolve({ ok: true, value: null })
    await expect(b.uiWorkspace.pickDirectory()).resolves.toBeNull()
    expect(b.directoryPicker.callsOf('pick')).toEqual([{}, {}])

    await expect(b.uiWorkspace.listDirectory()).resolves.toEqual(listing)
    await expect(b.uiWorkspace.listDirectory('/home/u')).resolves.toEqual(listing)
    expect(b.directoryPicker.callsOf('list')).toEqual([{ path: undefined }, { path: '/home/u' }])
    await expect(b.uiWorkspace.createDirectory('/home/u', 'new')).resolves.toBe('/home/u/new')
    expect(b.directoryPicker.callsOf('createDirectory')).toEqual([{ path: '/home/u', name: 'new' }])
    b.directoryPicker.onPick = () => Promise.resolve({
      ok: false, error: new RemoteError('gateway/internal', 'no chooser', {}),
    })
    await expect(b.uiWorkspace.pickDirectory()).rejects.toThrow('directory picker failed: no chooser')
    b.directoryPicker.onList = () => Promise.resolve({
      ok: false, error: new RemoteError('directory-picker/unreadable', 'denied', { path: '/private' }),
    })
    const listFailure = b.uiWorkspace.listDirectory('/private')
    await expect(listFailure).rejects.toBeInstanceOf(DirectoryBrowseError)
    await expect(listFailure).rejects.toMatchObject({ rpcError: { code: 'directory-picker/unreadable' } })
    b.directoryPicker.onCreateDirectory = () => Promise.resolve({
      ok: false, error: new RemoteError('directory-picker/exists', 'taken', { path: '/home/u/new' }),
    })
    await expect(b.uiWorkspace.createDirectory('/home/u', 'new')).rejects.toMatchObject({
      rpcError: { code: 'directory-picker/exists' },
    })
  })

  describe('archive return preference', () => {
    const mainViewRetains = (b: ReturnType<typeof bench>) => b.sessions.retain.mock.calls
      .filter(([, options]) => options.source === 'mainView')
      .map(([target]) => target)

    function preferenceBench(resume: boolean | undefined) {
      const resumeAfterArchive = createSnapshotStore<boolean | undefined>(resume)
      const allocateBlank = vi.fn(async () => sid('allocated'))
      const b = bench({
        recentViewLimit: 0,
        resumeAfterArchive,
        configureSessions: (sessions) => { Object.assign(sessions, { allocateBlank }) },
      })
      return { ...b, resumeAfterArchive, allocateBlank }
    }

    function selectionBench(resume: boolean | undefined) {
      const b = preferenceBench(resume)
      const work = workspace('work', [sid('recent'), sid('current'), sid('peer'), sid('other')])
      b.sessions.list.set(sessionState([summary('recent'), summary('current'), summary('peer'), summary('other')]))
      b.uiWorkspace.openSession(sid('recent'))
      b.uiWorkspace.openSession(sid('current'))
      b.workspaces.list.set(workspaceState([work, workspace('beta', [sid('peer')])]))
      return { ...b, work }
    }

    it.each([false, true])('governs single, batch and external archive triggers when resume is %s', async (resume) => {
      const forget = vi.spyOn(NavigationHistory.prototype, 'forget')
      const previous = vi.spyOn(NavigationHistory.prototype, 'previous')
      onTestFinished(() => { forget.mockRestore(); previous.mockRestore() })
      for (const trigger of ['single', 'batch', 'external'] as const) {
        forget.mockClear()
        previous.mockClear()
        const b = selectionBench(resume)
        const current = b.sessions.retained.findLast(item => item.reference.sessionId === sid('current'))!
        b.sessions.retain.mockClear()
        b.sessions.create.mockClear()
        b.allocateBlank.mockClear()
        if (trigger === 'single') await b.uiWorkspace.archiveSession(sid('current'))
        else if (trigger === 'batch') {
          b.workspaces.archiveAllSessions.mockResolvedValueOnce([sid('current'), sid('peer')])
          await b.uiWorkspace.archiveAllSessions(wid('work'))
        } else b.workspaces.list.set(workspaceState([b.work], [sid('current')]))
        await setImmediate()

        expect(forget.mock.calls.map(([id]) => id)).toEqual(trigger === 'batch' ? [sid('current'), sid('peer')] : [sid('current')])
        expect(previous.mock.calls.length).toBe(resume ? 1 : 0)
        expect(current.release).toHaveBeenCalledOnce()
        expect(b.sessions.create).not.toHaveBeenCalled()
        expect(b.allocateBlank).not.toHaveBeenCalled()
        expect(mainViewRetains(b)).toEqual(resume ? [sid('recent')] : [])
        if (trigger === 'external') {
          const retained = b.sessions.retain.mock.calls.length
          b.workspaces.list.set({ ...b.workspaces.list.getSnapshot() })
          b.workspaces.list.set(b.workspaces.list.getSnapshot())
          await setImmediate()
          expect(b.sessions.retain.mock.calls.length).toBe(retained)
          expect(previous.mock.calls.length).toBe(resume ? 1 : 0)
        }
      }
    })

    it.each([
      [undefined, false],
      [false, true],
      [true, false],
      [false, undefined],
    ] as const)('applies a hot resume update %s -> %s only to the next archive', async (initial, next) => {
      const b = selectionBench(initial)
      const current = b.sessions.retained.findLast(item => item.reference.sessionId === sid('current'))!
      b.sessions.retain.mockClear()
      b.sessions.create.mockClear()
      b.allocateBlank.mockClear()
      b.resumeAfterArchive.set(next)
      await setImmediate()
      expect(current.release).not.toHaveBeenCalled()
      expect(b.sessions.retain).not.toHaveBeenCalled()
      expect(b.sessions.create).not.toHaveBeenCalled()
      expect(b.allocateBlank).not.toHaveBeenCalled()

      await b.uiWorkspace.archiveSession(sid('current'))
      await setImmediate()
      expect(current.release).toHaveBeenCalledOnce()
      expect(mainViewRetains(b)).toEqual(next === false ? [] : [sid('recent')])
      expect(b.sessions.create).not.toHaveBeenCalled()
      expect(b.allocateBlank).not.toHaveBeenCalled()
    })

    it('clears the view, forgets archived history and preserves other sessions when resume is disabled', async () => {
      const b = selectionBench(false)
      const forget = vi.spyOn(NavigationHistory.prototype, 'forget')
      onTestFinished(() => { forget.mockRestore() })
      const current = b.sessions.retained.findLast(item => item.reference.sessionId === sid('current'))!
      b.sessions.retain.mockClear()
      b.sessions.create.mockClear()
      b.allocateBlank.mockClear()
      await b.uiWorkspace.archiveSession(sid('other'))
      await setImmediate()
      expect(current.release).not.toHaveBeenCalled()
      expect(b.sessions.retain).not.toHaveBeenCalled()

      await b.uiWorkspace.archiveSession(sid('current'))
      await setImmediate()
      expect(forget.mock.calls.map(([id]) => id)).toEqual([sid('current')])
      expect(current.release).toHaveBeenCalledOnce()
      expect(mainViewRetains(b)).toEqual([])
      expect(b.allocateBlank).not.toHaveBeenCalled()

      await b.uiWorkspace.unarchiveSession(sid('current'))
      b.resumeAfterArchive.set(true)
      b.uiWorkspace.openSession(sid('peer'))
      b.sessions.retain.mockClear()
      await b.uiWorkspace.archiveSession(sid('peer'))
      await setImmediate()
      expect(mainViewRetains(b)).toEqual([sid('recent')])
    })

    it.each([false, true])('keeps a manual selection made while an archive is pending when resume is %s', async (resume) => {
      const b = selectionBench(resume)
      const archived = Promise.withResolvers<undefined>()
      b.workspaces.onArchive = async (sessionId) => {
        await archived.promise
        b.workspaces.list.update(state => ({
          ...state,
          archivedSessionIds: [...state.archivedSessionIds, sessionId],
        }))
      }
      const opening = b.uiWorkspace.archiveSession(sid('current'))
      b.uiWorkspace.openSession(sid('peer'))
      b.sessions.retain.mockClear()
      b.sessions.create.mockClear()
      b.allocateBlank.mockClear()
      archived.resolve(undefined)
      await opening
      await setImmediate()
      const manual = b.sessions.retained.findLast(item => item.reference.sessionId === sid('peer'))!
      expect(manual.release).not.toHaveBeenCalled()
      expect(b.sessions.retain).not.toHaveBeenCalled()
      expect(b.sessions.create).not.toHaveBeenCalled()
      expect(b.allocateBlank).not.toHaveBeenCalled()
    })

    it.each(['draft', 'remembered'] as const)('does not open or allocate a %s fallback when resume is explicitly false', async (fallback) => {
      const b = preferenceBench(false)
      const work = workspace('work', [sid('draft'), sid('current')])
      b.sessions.list.set(sessionState([
        summary('draft', { blank: true, cwd: work.path }),
        summary('current', { cwd: work.path }),
      ]))
      b.uiWorkspace.openSession(sid('current'))
      b.workspaces.list.set(workspaceState([work]))
      const readDraft = vi.fn(async ({ sessionId }: { sessionId: SessionId }) => ({
        ok: true as const,
        value: {
          sessionId, version: 4, generation: 'g', updatedAt: 1, title: 'draft',
          document: JSON.stringify({ draft: { text: 'keep', references: [] }, attachments: [] }),
          summary: 'keep', attachmentCount: 0,
        },
      }))
      b.ctx.provide('remote.session', { readDraft } as never)
      const fallbackSource = fallback === 'draft'
        ? vi.spyOn(NavigationHistory.prototype, 'drafts').mockReturnValue([
          { id: sid('draft'), workspaceId: work.workspaceId, host: LOCAL_HOST_REF },
        ])
        : vi.spyOn(NavigationHistory.prototype, 'last').mockReturnValue({ host: LOCAL_HOST_REF, workspaceId: work.workspaceId })
      onTestFinished(() => { fallbackSource.mockRestore() })
      b.sessions.retain.mockClear()
      b.sessions.create.mockClear()
      b.allocateBlank.mockClear()

      await b.uiWorkspace.archiveSession(sid('current'))
      await setImmediate()

      expect(fallbackSource).not.toHaveBeenCalled()
      expect(readDraft).not.toHaveBeenCalled()
      expect(b.sessions.retain).not.toHaveBeenCalled()
      expect(b.sessions.create).not.toHaveBeenCalled()
      expect(b.allocateBlank).not.toHaveBeenCalled()
    })
  })
})
