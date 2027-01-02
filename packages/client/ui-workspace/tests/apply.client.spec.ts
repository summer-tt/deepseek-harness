import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { MenuRegistry } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/registry.ts'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type {
  ISessions, SessionListState, SessionReference, SessionSnapshot, SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionCreateError, SessionForkError } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ClientRemote, WorkspaceBaseline } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConnectionGeneration, ConnectionState } from '@deepseek-ai/dsh-client-connection/client'
import type { WorkspaceId, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { HostObservable, PropsRenderSlots, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { RemoteError, StaticRemoteAccess, syncedConfig, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { WorkspaceBrowserInjected, WorkspacePickerInjected } from '@deepseek-ai/dsh-client-ui-workspace/client'
import {
  type ArchiveSessionInjected, menuOpenStateFactory, type PinSessionInjected,
  type RowToastInjected, type SessionArchiveConfirmInjected, type SessionRenameDialogInjected,
  type WorkspaceViewStoreHandle,
} from '../src/client/contract/slots.ts'
import { WorkspaceBrowser } from '../src/client/rows/WorkspaceBrowser.tsx'
import { ArchiveSessionRowButton, SessionArchiveConfirmDialog } from '../src/client/session-actions/ArchiveSession.tsx'
import { PinSessionRowButton } from '../src/client/session-actions/PinSession.tsx'
import { SessionRenameDialog } from '../src/client/session-actions/RenameSession.tsx'
import { RowActionToast } from '../src/client/session-actions/RowActionToast.tsx'
import type { ArchiveToastInjected, ToastDisplayInjected } from '../src/client/contract/toast.ts'
import { WorkspacePicker } from '../src/client/WorkspacePicker.tsx'
import { FLAT_SESSION_ORDER_KEY } from '../src/client/stores.ts'
import { UNGROUPED_KEY } from '../src/client/tree.ts'
import { SECTION_HOOK_CONTEXT, SECTION_INJECT } from './section-scroller.client.ts'
import { provideSessionStatus } from './session-status.client.ts'
import { createLocalSessionHost } from '../src/client/local-session-host.ts'
import type { createDraftPicker } from '../src/client/draft-picker.ts'
import type { HeroHostInjected } from '../src/client/HeroHost.tsx'
import type { UiWorkspaceService } from '../src/client/navigation.ts'
import { NavigationHistory } from '../src/client/navigation-history.ts'
import { HostOpenAttempts } from '../src/client/host-open-attempts.ts'
import { createSessionHostRegistry, type SessionHostNavigationAttempt } from '../src/client/session-hosts.ts'

const sid = (id: string) => id as SessionId
const summary = (id: string, updatedAt: number): SessionSummary => ({
  id: sid(id), displayTitle: id, running: false, blank: false, updatedAt, retainedBy: {},
})
const sessionState = (items: readonly SessionSummary[]): SessionListState => ({
  ids: items.map(item => item.id),
  byId: Object.fromEntries(items.map(item => [item.id, item])),
  phase: 'ready',
  projectionsBySession: {},
})
const workspace = (id: string, sessionIds: readonly string[]): WorkspaceView => ({
  workspaceId: id as WorkspaceId, path: `/projects/${id}`, title: id,
  sessionIds: sessionIds.map(sid), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
})
const workspaceState = (
  items: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[] = [],
  pinnedSessionIds: readonly SessionId[] = [],
): WorkspaceSnapshot => ({
  items, archivedSessionIds, pinnedSessionIds, state: 'idle', phase: 'ready', error: null,
})

const ALLOWED: HostObservable<boolean> = createSnapshotStore(true)

async function bench(access: 'fake' | 'static' = 'fake') {
  const ctx = new Context()
  const commands = new Map<string, ShortcutCommand>()
  ctx.provide('shortcuts', {
    register: (command: ShortcutCommand) => {
      commands.set(command.id, command)
      return () => { commands.delete(command.id) }
    },
    catalog: createSnapshotStore([]),
  })
  const menuRegistry = new MenuRegistry(vi.fn())
  onTestFinished(() => { menuRegistry.dispose() })
  ctx.provide('contextMenus', { register: menuRegistry.register.bind(menuRegistry), resolve: menuRegistry.resolve.bind(menuRegistry), active: createSnapshotStore(null), open: vi.fn(), close: vi.fn() } as never)
  ctx.provide('uiConversation', {})
  const status = provideSessionStatus(ctx)
  await ctx.plugin(SlotRegistry).await()
  const accessSource = vi.fn((_kind: string, _id: string, _action: string): HostObservable<boolean> => ALLOWED)
  const stopGuard = vi.fn()
  const whenResourceAccess = vi.fn((): () => void => stopGuard)
  if (access === 'static') new StaticRemoteAccess(ctx)
  else ctx.provide('remoteAccess', { source: accessSource, whenAccess: vi.fn(() => () => {}), whenResourceAccess })
  const create = vi.fn(async (input: { name: string } | { path: string }) => ({
    workspaceId: 'ws-new' as never,
    path: 'name' in input ? `/projects/${input.name}` : input.path,
    title: 'new', sessionIds: [], createdAt: '0', updatedAt: '0',
  }))
  const rename = vi.fn(async () => ({}))
  const selectPanel = vi.fn()
  ctx.provide('layout', { selectPanel, beginNavigation: () => new AbortController().signal })
  const search = vi.fn(async () => ({
    ok: true as const,
    value: { items: [{ sessionId: 'session' as never, snippet: 'match' }], hasMore: false },
  }))
  const renameSession = vi.fn(async (title: string) => ({ ok: true, value: { title, seq: 1 } }))
  const history = createSnapshotStore<Pick<SessionSnapshot, 'openState' | 'subagent'>>({ openState: 'open', subagent: null })
  const session = { rename: renameSession, getSnapshot: () => history.getSnapshot() }
  const binding = vi.fn((_id: string) => ({ session }))
  const retainedIds = new Map<string, number>()
  const scope = vi.fn((id: string) => retainedIds.has(id) ? ctx : undefined)
  const sessionOf = vi.fn((owner: Context) => owner === ctx ? session : undefined)
  const retain = vi.fn((target: string) => {
    const resolved = binding(target)
    retainedIds.set(target, (retainedIds.get(target) ?? 0) + 1)
    let active = true
    const release = vi.fn(() => {
      if (!active) return
      active = false
      const count = retainedIds.get(target)! - 1
      if (count === 0) retainedIds.delete(target)
      else retainedIds.set(target, count)
    })
    return {
      sessionId: target,
      binding: resolved,
      ready: Promise.resolve(resolved),
      release,
      [Symbol.dispose]: release,
    } as unknown as SessionReference
  })
  const using = vi.fn(async (
    target: string,
    _options: unknown,
    operation: (reference: SessionReference) => unknown,
  ) => await operation(retain(target)))
  const fork = vi.fn<ISessions['fork']>(async () => sid('forked'))
  const pinSession = vi.fn(async () => undefined)
  const unpinSession = vi.fn(async () => undefined)
  // The Host snapshots the injected hooks derive from and a pin's order write
  // reads at completion; a test replaces them whole, so an unchanged snapshot
  // keeps its identity between reads.
  let workspaceSnapshot = workspaceState([])
  let sessionSnapshot = sessionState([])
  const subscribe = () => () => {}
  const workspacesSubscribe = vi.fn(subscribe)
  const initializeDefault = vi.fn(async (): Promise<WorkspaceView | undefined> => undefined)
  ctx.provide('workspaces', {
    list: { getSnapshot: () => workspaceSnapshot, subscribe: workspacesSubscribe },
    create,
    initializeDefault,
    rename,
    delete: vi.fn(async () => undefined),
    insertBefore: vi.fn(async () => undefined),
    archiveSession: vi.fn(async () => undefined),
    unarchiveSession: vi.fn(async () => undefined),
    archiveAllSessions: vi.fn(async (): Promise<readonly SessionId[]> => []),
    pinSession,
    unpinSession,
    insertSessionBefore: vi.fn(async () => ({})),
  } as never)
  ctx.provide('sessions', {
    list: { getSnapshot: () => sessionSnapshot, subscribe },
    create: vi.fn(async () => 'created' as never),
    retain,
    using,
    search,
    searchResultLimit: 20,
    binding,
    scope,
    sessionOf,
    subagentAddress: vi.fn(() => undefined),
    refreshProjections: vi.fn(() => Promise.resolve()),
    fork,
  } as never)
  const pickDirectory = vi.fn(() => Promise.resolve({ ok: true as const, value: '/projects/picked' }))
  const directoryPicker = { pick: pickDirectory }
  const remote = new TestRemote(ctx)
  Object.assign(remote, { directoryPicker })
  ctx.provide('remote.directoryPicker', directoryPicker as never)
  const locale = new LocaleRuntime(ctx)
  // These specs assert the shipped Chinese copy. There is no jsdom `window`
  // in this lane, so browser-language detection never runs and the locale
  // comes from FALLBACK_LOCALE (en): state the asserted locale explicitly.
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  return {
    ctx, slots: ctx.get('slots') as SlotRegistry, locale, create, rename, commands, accessSource,
    whenResourceAccess, stopGuard, status, remote,
    retain, using, selectPanel, search, renameSession, binding, fork, pickDirectory, pinSession, unpinSession,
    workspacesSubscribe, initializeDefault, history, scope, sessionOf,
    setWorkspaces: (snapshot: WorkspaceSnapshot): void => { workspaceSnapshot = snapshot },
    setSessions: (snapshot: SessionListState): void => { sessionSnapshot = snapshot },
  }
}

type HoleName = 'sidebar.workspaces' | 'conversation.hero.workspace' | 'conversation.hero.draftTarget' | 'conversation.empty.workspace' | 'shell.overlay'

const MENU_ITEM = 'sidebar.workspaces.session.menu.item'
const ROW_ACTION = 'sidebar.workspaces.session.row.action'
type RowListName = typeof MENU_ITEM | typeof ROW_ACTION | 'shell.overlay' | 'conversation.hero.draftTarget'

/** Declare any subset of the holes with a single root registration ('root' is a single slot); the overlay is a list. */
function declare(slots: SlotRegistry, ...names: HoleName[]): () => void {
  const children = Object.fromEntries([...names, 'contextMenu.content', 'contextMenu.icon'].map(name => [
    name, {
      kind: name === 'shell.overlay' ? 'list' : name === 'conversation.hero.draftTarget' ? 'hoc'
        : name.startsWith('contextMenu.') ? 'keyed' : 'single',
      scope: 'root',
      ...name === 'contextMenu.icon' ? { inline: true } : {},
      ...name === 'sidebar.workspaces' ? { inject: SECTION_INJECT } : {} },
  ]))
  return slots.register({ name: 'root', children } as never, () => null)
}

/** Own the sidebar declaration independently of the frame-wide overlay in lifecycle tests. */
function SidebarDeclarationOwner({ renderSlot }: PropsRenderSlots<'sidebar.workspaces'>) {
  return renderSlot('sidebar.workspaces', { wide: true, expandSidebar: () => {} }, { hookContext: SECTION_HOOK_CONTEXT })
}

/** The one entry registered under `id` in a list. */
function entry(slots: SlotRegistry, key: RowListName, id: string): StoredEntry {
  const found = slots.entries(key).find(candidate => candidate.options.id === id)
  if (found === undefined) throw new Error(`no ${key} entry ${id}`)
  return found
}

/** An entry's injected face; the shipped factories ignore the positional store actions. */
function faceOf(registration: StoredEntry): object {
  if (registration.inject === undefined) throw new Error(`entry ${String(registration.options.id)} declares no inject face`)
  return registration.inject()
}

/** Select the registered data action, preserving the same captured row owner as pointer triggers. */
function sessionMenuActions(ctx: Context) {
  const select = (id: string, sessionId: SessionId, displayTitle = ''): void => {
    const menu = ctx.contextMenus.resolve({ kind: 'session', value: { sessionId, displayTitle } })
    expect(menu.source.getSnapshot().some(item => item.id === id)).toBe(true)
    menu.select(id)
  }
  return {
    forkSession: (sessionId: SessionId) => { select('session.fork/fork', sessionId) },
    requestSessionRename: (sessionId: SessionId, title: string) => { select('session.rename/rename', sessionId, title) },
    copySessionId: async (sessionId: SessionId) => { select('session.id/copy', sessionId); await settled() },
    toggleRead: (sessionId: SessionId) => { select('session.read-state/mark', sessionId) },
  }
}

/** The viewing-store instance the browser's declared handle hands the renderer. */
function viewInstance(slots: SlotRegistry) {
  const browser = slots.entries('sidebar.workspaces')[0]!
  if (browser.store === undefined) throw new Error('the browser entry declares no viewing store')
  return (browser.store as WorkspaceViewStoreHandle).create()
}

/** Let the injected callbacks' Host-call chains settle: one macrotask drains every pending microtask. */
const settled = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

describe('ordinary blank allocation and shared drafts', () => {
  const work = workspace('work', ['archived', 'other-preset', 'A', 'B', 'C'])
  const workspaceId = work.workspaceId
  const request = { workspaceId, openRequestId: 'open-1', agentPreset: 'coder' }

  async function navigationBench() {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    const flushDraft = vi.fn(async (_id: SessionId): Promise<void> => {})
    const initialize = vi.fn(() => 'applied')
    b.ctx.provide('conversation', { flushDraft, hasDraftContent: (id: SessionId) => id === 'original', input: { requestDraftInitialization: initialize } } as never)
    const allocateBlank = vi.fn(async (_request: { workspaceId: WorkspaceId; openRequestId: string }) => sid('B'))
    const create = vi.fn(async (input: { sessionId?: SessionId }) => input.sessionId ?? sid('new'))
    Object.assign(b.ctx.sessions, { allocateBlank, create })
    let navigation = new AbortController()
    Object.assign(b.ctx.layout, { beginNavigation: () => {
      navigation.abort()
      navigation = new AbortController()
      return navigation.signal
    } })
    const row = { sessionId: sid('A'), version: 4, generation: 'generation-a', updatedAt: 42, summary: 'draft A', attachmentCount: 1, viewers: 1 }
    const doc = { ...row, document: JSON.stringify({ text: 'draft A', attachments: ['one'] }) }
    const listDrafts = vi.fn(async (_request: { workspaceId: WorkspaceId }) => ({ ok: true, value: { items: [row] } }))
    const readDraft = vi.fn(async ({ sessionId }: { sessionId: SessionId }) => ({ ok: true, value: { ...doc, sessionId } }))
    const writeDraft = vi.fn(async (input: Partial<typeof doc>) => ({ ok: true, value: { ...doc, ...input, version: 5 } }))
    b.remote.provideNamespaces({ session: {
      listDrafts, readDraft, writeDraft, localList: async () => ({ ok: true, value: { items: [] } }),
    } })
    b.binding.mockImplementation(id => ({
      sessionId: sid(id), session: { rename: b.renameSession, getSnapshot: () => ({
        openState: 'open' as const, historyAvailability: 'confirmed', subagent: null, blank: id !== 'C',
        pendingSubmissions: [], removed: false, running: id === 'C',
      }) },
    }))
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 0 })).await()
    b.setWorkspaces(workspaceState([work], [sid('archived')]))
    b.setSessions(sessionState(work.sessionIds.map(id => ({
      ...summary(id, 1), blank: id !== 'C', cwd: work.path,
      projectionValues: { agentPreset: id === 'other-preset' ? 'other' : 'coder' },
    }))))
    const ui = b.ctx.uiWorkspace
    return { ...b, ui, allocateBlank, create, initialize, flushDraft, listDrafts, readDraft, writeDraft, row, doc }
  }

  it('preserves the first compatible candidate and coalesces concurrent plugin connections per preset', async () => {
    const b = await navigationBench()
    const connect = (agentPreset: string) => b.ui.connectWorkspace(workspaceId, { agentPreset })
    await expect(Promise.all([connect('coder'), connect('coder'), connect('other')])).resolves.toEqual(['A', 'A', 'other-preset'])
    expect(b.create.mock.calls).toEqual([
      [{ workspaceId, sessionId: 'A', agentPreset: 'coder' }],
      [{ workspaceId, sessionId: 'other-preset', agentPreset: 'other' }],
    ])
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.retain).not.toHaveBeenCalled()
  })

  it('allows an unprojected preset in the public candidate order and refreshes the declined blank', async () => {
    const b = await navigationBench()
    const refresh = vi.spyOn(b.ctx.sessions, 'refreshProjections')
    b.setSessions(sessionState([
      { ...summary('A', 1), blank: true, cwd: work.path },
      { ...summary('B', 2), blank: true, cwd: work.path, projectionValues: { agentPreset: 'coder' } },
    ]))
    b.create.mockResolvedValueOnce(sid('replacement'))
    await expect(b.ui.connectWorkspace(workspaceId, { agentPreset: 'coder' })).resolves.toBe('replacement')
    expect(b.create).toHaveBeenCalledExactlyOnceWith({ workspaceId, sessionId: 'A', agentPreset: 'coder' })
    expect(refresh).toHaveBeenCalledExactlyOnceWith('A')
  })

  it('keeps the active plugin opener when a previous registration is disposed', async () => {
    const b = await navigationBench()
    const previous = vi.fn(() => true)
    const current = vi.fn(() => true)
    const dispose = b.ui.registerNewSessionDraft!(previous)
    const stop = b.ui.registerNewSessionDraft!(current)
    dispose()
    b.ui.startSession(workspaceId)
    expect(previous).not.toHaveBeenCalled()
    expect(current).toHaveBeenCalledExactlyOnceWith(workspaceId)
    expect(b.create).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    stop()
  })

  it('ignores a released opener when New starts without a Workspace', async () => {
    const b = await navigationBench()
    const opener = vi.fn(() => true)
    const dispose = b.ui.registerNewSessionDraft!(opener)
    b.ui.startSession()
    expect(opener).toHaveBeenCalledExactlyOnceWith(undefined)
    opener.mockClear()
    dispose()
    dispose()
    b.selectPanel.mockClear()
    b.ui.startSession()
    expect(opener).not.toHaveBeenCalled()
    await vi.waitFor(() => { expect(b.selectPanel).toHaveBeenCalledWith(null) })
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
  })

  it('keeps a re-registered same opener until its own handle is released, then allocates one native blank', async () => {
    const b = await navigationBench()
    const opener = vi.fn(() => true)
    const first = b.ui.registerNewSessionDraft!(opener)
    const second = b.ui.registerNewSessionDraft!(opener)
    first()
    first()
    b.ui.startSession(workspaceId)
    expect(opener).toHaveBeenCalledExactlyOnceWith(workspaceId)
    opener.mockClear()
    second()
    second()
    b.ui.startSession(workspaceId)
    expect(opener).not.toHaveBeenCalled()
    await vi.waitFor(() => { expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['B']) })
    expect(b.allocateBlank).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ workspaceId }), expect.any(AbortSignal),
    )
    expect(b.create).not.toHaveBeenCalled()
  })

  it.each(['append', 'keep', 'replace'] as const)('retains plugin draft initialization policy %s and opener precedence', async (whenDraftExists) => {
    const b = await navigationBench()
    const opener = vi.fn(() => true)
    const dispose = b.ui.registerNewSessionDraft!(opener)
    b.ui.startSession(workspaceId)
    expect(opener).toHaveBeenCalledExactlyOnceWith(workspaceId)
    expect(b.create).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    const options = { prompt: 'from plugin', whenDraftExists, clearPreviousDraft: true }
    b.ui.startSession(workspaceId, { ...options, agentPreset: 'coder' })
    await vi.waitFor(() => { expect(b.initialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'A' }), options) })
    expect(opener).toHaveBeenCalledOnce()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A'])
    dispose()
  })

  it('allocates a separate ordinary blank for interactive New and coalesces repeated clicks', async () => {
    const b = await navigationBench()
    const pending = Promise.withResolvers<SessionId>()
    b.allocateBlank.mockReturnValueOnce(pending.promise)
    b.ui.startSession(workspaceId)
    b.ui.startSession(workspaceId)
    pending.resolve(sid('B'))
    await vi.waitFor(() => { expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['B']) })
    expect(b.allocateBlank).toHaveBeenCalledOnce()
    expect(b.allocateBlank.mock.calls[0]?.[0].workspaceId).toBe(workspaceId)
    expect(b.allocateBlank.mock.calls[0]?.[0].openRequestId).toMatch(/\S/)
    expect(b.create).not.toHaveBeenCalled()
    expect(b.initialize).not.toHaveBeenCalled()
  })

  it('saves A before allocating B, then saves B and returns to A even when A now has history', async () => {
    const b = await navigationBench()
    b.ui.openSession(sid('A'))
    const saved = Promise.withResolvers<undefined>()
    b.flushDraft.mockReturnValueOnce(saved.promise)
    const opening = b.ui.saveDraftAndStart!()
    await vi.waitFor(() => { expect(b.flushDraft).toHaveBeenCalledWith('A') })
    expect(b.allocateBlank).not.toHaveBeenCalled()
    saved.resolve(undefined)
    await opening
    expect(b.allocateBlank.mock.calls[0]?.[0]).toMatchObject({ workspaceId })
    b.setSessions(sessionState([summary('A', 2), summary('B', 3)]))
    await b.ui.returnToDraft!()
    expect(b.flushDraft.mock.calls.map(([id]) => id)).toEqual(['A', 'B'])
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A', 'B', 'A'])
    expect(b.create).not.toHaveBeenCalled()
    expect(b.initialize).not.toHaveBeenCalled()
  })

  it('keeps the current Session on failed save without allocating or clearing its input', async () => {
    const b = await navigationBench()
    b.ui.openSession(sid('A'))
    b.flushDraft.mockRejectedValueOnce(new Error('not saved'))
    await expect(b.ui.saveDraftAndStart!()).rejects.toThrow()
    expect(b.flushDraft).toHaveBeenCalledWith('A')
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.scope('A')).toBe(b.ctx)
    expect(b.initialize).not.toHaveBeenCalled()
  })

  it('opens a running follow-up draft by exact ID without creating another Session', async () => {
    const b = await navigationBench()
    await b.ui.openDraft!(sid('C'), workspaceId)
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['C'])
    expect(b.create).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    await expect(b.ui.openDraft!(sid('C'), 'other' as WorkspaceId)).rejects.toThrow()
    expect(b.retain).toHaveBeenCalledOnce()
  })

  it('shows a sent notice and opens the original conversation without restoring sent input', async () => {
    const b = await navigationBench()
    declare(b.slots, 'shell.overlay')
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const sent = { ...b.doc, sessionId: sid('C'), version: 5, sentVersion: 4, document: '', summary: '', attachmentCount: 0 }
    b.readDraft.mockResolvedValueOnce({ ok: true, value: sent })
    await b.ui.openDraft!(sid('C'), workspaceId)
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['C'])
    expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'draftSent' })
    expect(b.initialize).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it.each([undefined, 2])('refuses a deleted draft even after an earlier send at version %s', async (sentVersion) => {
    const b = await navigationBench()
    b.ui.openSession(sid('A'))
    const deleted = { ...b.doc, sessionId: sid('C'), version: 5, sentVersion, document: '', summary: '', attachmentCount: 0 }
    b.readDraft.mockResolvedValueOnce({ ok: true, value: deleted })
    await expect(b.ui.openDraft!(sid('C'), workspaceId)).rejects.toThrow()
    expect(b.scope('A')).toBe(b.ctx)
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A'])
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('never lets a slow save replace a later explicit navigation', async () => {
    const b = await navigationBench()
    b.ui.openSession(sid('A'))
    const saved = Promise.withResolvers<undefined>()
    b.flushDraft.mockReturnValueOnce(saved.promise)
    const opening = b.ui.saveDraftAndStart!().catch(() => {})
    await vi.waitFor(() => { expect(b.flushDraft).toHaveBeenCalledWith('A') })
    b.ui.openSession(sid('C'))
    saved.resolve(undefined)
    await opening
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A', 'C'])
    expect(b.scope('C')).toBe(b.ctx)
  })

  it('does not substitute a new blank when access to the requested draft has been revoked', async () => {
    const b = await navigationBench()
    b.ui.openSession(sid('A'))
    b.accessSource.mockImplementation((_kind, id) => createSnapshotStore(id !== 'C'))
    await expect(b.ui.openDraft!(sid('C'), workspaceId)).rejects.toThrow()
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A'])
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
  })

  it('preserves A after a failed allocation and allows a retry before returning to A', async () => {
    const b = await navigationBench()
    b.ui.openSession(sid('A'))
    b.allocateBlank.mockRejectedValueOnce(new Error('response lost'))
    await expect(b.ui.saveDraftAndStart!()).rejects.toThrow()
    expect(b.scope('A')).toBe(b.ctx)
    await b.ui.saveDraftAndStart!()
    expect(b.allocateBlank).toHaveBeenCalledTimes(2)
    expect(b.allocateBlank.mock.calls[0]?.[0].openRequestId).toMatch(/\S/)
    expect(b.allocateBlank.mock.calls[1]?.[0].openRequestId).toEqual(b.allocateBlank.mock.calls[0]?.[0].openRequestId)
    await b.ui.returnToDraft!()
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A', 'B', 'A'])
  })

  it('uses a fresh open request after explicit not-shared refusal', async () => {
    const b = await navigationBench()
    b.ui.openSession(sid('A'))
    // Zen supplies its own wire code outside Core's RemoteErrorDetailsMap.
    const rpcError = new RemoteError('gateway/internal', 'access revoked', {})
    Object.assign(rpcError, { code: 'not-shared' })
    const refused = new SessionCreateError(rpcError, undefined)
    b.allocateBlank.mockRejectedValueOnce(refused)
    await expect(b.ui.saveDraftAndStart!()).rejects.toThrow()
    expect(b.scope('A')).toBe(b.ctx)
    await b.ui.saveDraftAndStart!()
    const ids = b.allocateBlank.mock.calls.map(([input]) => input.openRequestId)
    expect(ids).toEqual([expect.stringMatching(/\S/), expect.stringMatching(/\S/)])
    expect(ids[1]).not.toBe(ids[0])
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A', 'B'])
  })

  it('refuses to return to a reallocated A with the same Session ID and version', async () => {
    const b = await navigationBench()
    b.ui.openSession(sid('A'))
    await b.ui.saveDraftAndStart!()
    b.readDraft.mockResolvedValueOnce({ ok: true, value: { ...b.doc, generation: 'reassigned' } })
    await expect(b.ui.returnToDraft!()).rejects.toThrow()
    expect(b.scope('B')).toBe(b.ctx)
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A', 'B'])
    expect(b.initialize).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
    expect(b.allocateBlank).toHaveBeenCalledOnce()
  })

  it('lists only the selected Workspace and renames a version without losing the document or attachments', async () => {
    const b = await navigationBench()
    await expect(b.ui.listDrafts!(workspaceId)).resolves.toEqual([b.row])
    expect(b.listDrafts.mock.calls[0]).toContainEqual({ workspaceId })
    await b.ui.renameDraft!(sid('A'), 4, 'renamed')
    expect(b.writeDraft.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'A', version: 4, document: b.doc.document, title: 'renamed', summary: 'draft A', attachmentCount: 1,
    })
    expect(b.retain).not.toHaveBeenCalled()
  })

  it.each(['rename', 'delete'])('checks the draft generation before %s and forwards it to the Host', async (operation) => {
    const b = await navigationBench()
    const update = (generation: string) => operation === 'rename'
      ? b.ui.renameDraft!(sid('A'), 4, 'renamed', generation)
      : b.ui.deleteDraft!(sid('A'), 4, generation)
    await expect(update('previous')).rejects.toThrow()
    expect(b.writeDraft).not.toHaveBeenCalled()
    await update(b.row.generation)
    expect(b.writeDraft.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'A', version: 4, draftGeneration: b.row.generation })
  })

  it('rejects stale draft deletion and clears only the current input on a matching version', async () => {
    const b = await navigationBench()
    const archive = vi.spyOn(b.ctx.workspaces, 'archiveSession')
    await expect(b.ui.deleteDraft!(sid('C'), 3)).rejects.toThrow()
    expect(b.writeDraft).not.toHaveBeenCalled()
    await b.ui.deleteDraft!(sid('C'), 4)
    expect(b.writeDraft.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'C', version: 4, document: '', attachmentCount: 0 })
    expect(archive).not.toHaveBeenCalled()
  })

  it('saves and returns to a Host-confirmed configuration-only draft without reporting it as sent', async () => {
    const b = await navigationBench()
    declare(b.slots, 'shell.overlay')
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    // configurationChanged persists a structured document even when the editable text is empty.
    const document = JSON.stringify({ draft: { text: '', references: [] }, attachments: [], configured: true })
    const configured = { ...b.doc, configured: true, document, summary: '', attachmentCount: 0 }
    b.readDraft.mockResolvedValue({ ok: true, value: configured })
    b.ui.openSession(sid('A'))
    await b.ui.saveDraftAndStart!()
    expect(b.readDraft.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'A' })
    await b.ui.returnToDraft!()
    expect(b.readDraft.mock.calls.at(-1)?.[0]).toMatchObject({ sessionId: 'A', draftGeneration: configured.generation })
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A', 'B', 'A'])
    expect(toast.hooks.toast.getSnapshot()?.kind).not.toBe('draftSent')
    expect(b.initialize).not.toHaveBeenCalled()
  })

  it('does not allocate when the latest Host read no longer confirms a configuration-only draft', async () => {
    const b = await navigationBench()
    const cleared = { ...b.doc, configured: false, document: '', summary: '', attachmentCount: 0 }
    b.readDraft.mockResolvedValueOnce({ ok: true, value: cleared })
    b.ui.openSession(sid('A'))
    await expect(b.ui.saveDraftAndStart!()).rejects.toThrow()
    expect(b.readDraft).toHaveBeenCalledOnce()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.scope('A')).toBe(b.ctx)
  })

  it('keeps a later explicit selection when a delayed return reads the original draft', async () => {
    const b = await navigationBench()
    b.ui.openSession(sid('A'))
    await b.ui.saveDraftAndStart!()
    b.readDraft.mockClear()
    const read = Promise.withResolvers<Awaited<ReturnType<typeof b.readDraft>>>()
    b.readDraft.mockReturnValueOnce(read.promise)
    const returning = b.ui.returnToDraft!().catch(() => {})
    await vi.waitFor(() => { expect(b.readDraft).toHaveBeenCalledOnce() })
    expect(b.readDraft.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'A', draftGeneration: b.doc.generation })
    b.ui.openSession(sid('C'))
    read.resolve({ ok: true, value: b.doc })
    await returning
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A', 'B', 'C'])
    expect(b.scope('C')).toBe(b.ctx)
  })

  async function multiHostBench(ownership: 'remote' | 'local' | 'ambiguous' = 'remote', pending = false) {
    const b = await navigationBench()
    declare(b.slots, 'shell.overlay', 'conversation.hero.draftTarget')
    b.ctx.provide('connection', {
      generation: createSnapshotStore({ id: 1, host: { home: '/projects' } }), state: createSnapshotStore('connected'),
    } as never)
    b.remote.provideNamespaces({
      workspace: { async *followLocal() {
        yield { type: 'baseline', value: workspaceState([workspace(ownership === 'remote' ? 'other-local' : 'work', [])]) }
      } },
      agentPresets: {}, models: {}, permissionPresets: {},
    })
    await vi.waitFor(() => { expect(b.ctx.get('sessionHosts')).toBeDefined() })
    const hosts = b.ctx.sessionHosts
    const ref = { providerId: 'zen', hostId: 'cdev-a' }
    const readWorkspaces = vi.fn(async () => ({ items: [work], archivedSessionIds: [], pinnedSessionIds: [] }))
    const readAgentPresets = vi.fn(async () => ({ presets: [] as { id: string; isDefault: boolean; name?: string; broken?: string }[] }))
    const connectBlank = vi.fn(async (_request: { workspaceId: WorkspaceId; openRequestId: string }) => ({ sessionId: sid('B') }))
    const host = { ...hosts.local, ref, readWorkspaces, readAgentPresets, connectBlank }
    const discovery = (generation: number): { phase: 'ready'; hosts: { ref: typeof ref; label: string; generation: number; phase: 'ready' | 'offline'; capabilities: { connectBlank: boolean } }[] } => ({
      phase: 'ready', hosts: [
        { ref, label: 'cdev-a', generation, phase: 'ready', capabilities: { connectBlank: true } },
      ],
    })
    const directory = createSnapshotStore<ReturnType<typeof discovery> | { phase: 'loading' }>(
      pending ? { phase: 'loading' as const } : discovery(1))
    const unregister = hosts.registerProvider({
      id: 'zen', resolve: () => host, hosts: directory,
      hostForWorkspace: id => ownership !== 'local' && id === workspaceId ? ref.hostId : undefined,
      hostForSession: id => ownership !== 'local' && work.sessionIds.includes(id) ? ref.hostId : undefined,
    })
    onTestFinished(unregister)
    const overlay = faceOf(entry(b.slots, 'shell.overlay', 'workspace.drafts')) as ReturnType<typeof createDraftPicker>
    return { ...b, overlay, ref, host, readWorkspaces, readAgentPresets, connectBlank, unregister,
      suspend: () => { directory.set({ phase: 'loading' }) },
      revokeCreation: () => {
        directory.set({ ...discovery(1), hosts: [{ ...discovery(1).hosts[0]!, capabilities: { connectBlank: false } }] })
      },
      offline: () => { directory.set({ ...discovery(1), hosts: [{ ...discovery(1).hosts[0]!, phase: 'offline' as const }] }) },
      reconnect: () => { directory.set(discovery(2)) } }
  }

  it('matches Stash sources across Hosts and presets by absolute Workspace path only', async () => {
    const b = await multiHostBench()
    const directory = b.ctx.stashDirectory
    const signal = new AbortController().signal
    const other = { ...workspace('peer-work', []), path: work.path, title: 'Renamed' }
    const ref = { providerId: 'peer', hostId: 'cdev-b' }
    const host = { ...b.ctx.sessionHosts.local, ref, readWorkspaces: async () => workspaceState([other]) }
    const incomplete = vi.fn()
    const first = directory.sources(sid('A'), false, signal, incomplete)
    const unregister = b.ctx.sessionHosts.registerProvider({
      id: ref.providerId, resolve: () => host, hostForWorkspace: id => id === other.workspaceId ? ref.hostId : undefined,
      hosts: createSnapshotStore({ phase: 'ready' as const, hosts: [
        { ref, label: 'cdev-b', generation: 1, phase: 'ready' as const, capabilities: { connectBlank: false } },
      ] }),
    })
    onTestFinished(unregister)
    await first
    expect(incomplete).toHaveBeenCalledOnce()
    expect(directory.target(sid('missing'))).toBeUndefined()
    expect(directory.target(sid('A'))).toMatchObject({ host: 'cdev-a', workspaceId, path: work.path, preset: 'coder' })
    expect(directory.target(sid('other-preset'))?.preset).toBe('other')
    const all = await directory.sources(sid('C'), false, signal)
    expect(all.map(row => row.workspaceId)).toEqual(['other-local', 'work', 'peer-work'])
    expect((await directory.sources(sid('other-preset'), true, signal)).map(row => row.workspaceId)).toEqual(['work', 'peer-work'])
    const invalidate = vi.fn()
    directory.watch(all, signal, invalidate)
    unregister()
    expect(invalidate).toHaveBeenCalledOnce()
    expect(all.filter(row => directory.current(row)).map(row => row.workspaceId)).toEqual(['other-local', 'work'])
  })

  it('marks a failed Stash directory read as partial without leaking denied workspaces', async () => {
    const b = await multiHostBench()
    const directory = b.ctx.stashDirectory
    const signal = new AbortController().signal
    const partial = vi.fn()
    b.accessSource.mockImplementation((_kind, id) => id === 'other-local' ? createSnapshotStore(false) : ALLOWED)
    expect((await directory.sources(sid('A'), false, signal, partial)).map(row => row.workspaceId)).toEqual(['work'])
    expect(partial).not.toHaveBeenCalled()
    b.readWorkspaces.mockRejectedValueOnce(new Error('disconnected'))
    await expect(directory.sources(sid('A'), false, signal, partial)).resolves.toEqual([])
    expect(partial).toHaveBeenCalledOnce()
  })

  it('invalidates displayed Stash targets on revocation and drops retired Host connections', async () => {
    const b = await multiHostBench()
    const grant = createSnapshotStore(true)
    b.accessSource.mockImplementation((kind, id, action) => kind === 'workspace' && id === workspaceId
      && action === 'session/draftStash' ? grant : ALLOWED)
    const directory = b.ctx.stashDirectory
    const target = directory.target(sid('A'))!
    const invalidate = vi.fn()
    const closed = new AbortController()
    const stale = vi.fn()
    directory.watch([target], closed.signal, stale)
    closed.abort()
    directory.watch([target], new AbortController().signal, invalidate)
    grant.set(false)
    expect(invalidate).toHaveBeenCalledOnce()
    expect(stale).not.toHaveBeenCalled()
    expect(directory.target(sid('A'))).toBeUndefined()
    grant.set(true)
    b.suspend()
    expect(directory.target(sid('A'))).toBeUndefined()
    b.reconnect()
    expect(directory.current(target)).toBe(false)
    expect(directory.target(sid('A'))).toBeDefined()
  })

  it('discards Stash reads after reconnect and releases cancelled waits even when a provider stalls', async () => {
    const b = await multiHostBench()
    const directory = b.ctx.stashDirectory
    const controller = new AbortController()
    b.readWorkspaces.mockImplementation(() => new Promise(() => {}))
    const pending = directory.sources(sid('A'), false, controller.signal)
    b.reconnect()
    await expect(pending).resolves.toEqual([])
    const cancelled = directory.sources(sid('A'), true, controller.signal)
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  })

  it.each(['local', 'ambiguous'] as const)('does not query merged drafts for a remote picker with %s Workspace ownership', async (ownership) => {
    const b = await multiHostBench(ownership)
    const hosts = b.ctx.sessionHosts
    await hosts.local.readWorkspaces(new AbortController().signal)
    expect(hosts.forWorkspace(workspaceId)).toBe(ownership === 'local' ? hosts.local : undefined)
    b.ui.showDrafts!()
    b.overlay.selectDraftTarget(b.ref, workspaceId)
    await vi.waitFor(() => { expect(b.readWorkspaces).toHaveBeenCalled() })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(b.listDrafts).not.toHaveBeenCalled()
    expect(b.readDraft).not.toHaveBeenCalled()
    expect(b.overlay.hooks.draftOptions.getSnapshot().rows ?? []).toEqual([])
  })

  it('removes the picker summary and preview when session/follow access is revoked', async () => {
    const b = await multiHostBench()
    const grant = createSnapshotStore(true)
    b.accessSource.mockImplementation((_kind, id, action) => id === 'A' && action === 'session/follow' ? grant : ALLOWED)
    b.ui.showDrafts!()
    b.overlay.selectDraftTarget(b.ref, workspaceId)
    const options = b.overlay.hooks.draftOptions
    await vi.waitFor(() => {
      expect(options.getSnapshot().rows?.[0]?.summary).toBe('draft A')
      expect(options.getSnapshot().previews?.['A']).toBeDefined()
    })
    grant.set(false)
    expect(options.getSnapshot().rows?.some(row => row.sessionId === sid('A')) ?? false).toBe(false)
    expect(options.getSnapshot().previews?.['A']).toBeUndefined()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(options.getSnapshot().rows?.some(row => row.sessionId === sid('A')) ?? false).toBe(false)
  })

  it('refuses creation after a Host generation change during flush even with the same adapter', async () => {
    const b = await multiHostBench()
    b.ui.openSession(sid('A'))
    const flush = Promise.withResolvers<undefined>()
    b.flushDraft.mockReturnValueOnce(flush.promise)
    const opening = b.ui.saveDraftAndStart!()
    await vi.waitFor(() => { expect(b.flushDraft).toHaveBeenCalledWith('A') })
    b.reconnect()
    flush.resolve(undefined)
    await expect(opening).rejects.toThrow()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.scope('A')).toBe(b.ctx)
  })

  it.each(['multi-Host', 'pending provider'] as const)('shows the sessionless Hero without guessing a recent Workspace with %s', async (mode) => {
    const b = await multiHostBench('local', mode === 'pending provider')
    await b.ctx.sessionHosts.local.readWorkspaces(new AbortController().signal)
    expect(b.ctx.sessionHosts.forWorkspace(workspaceId)).toBe(b.ctx.sessionHosts.local)
    b.ui.openSession(sid('unmapped'))
    b.selectPanel.mockClear()
    b.ui.startSession()
    await settled()
    expect(b.overlay.hooks.draftPicker.getSnapshot()).toBeNull()
    expect(b.selectPanel).toHaveBeenCalledWith(null)
    expect(b.scope('unmapped')).toBeUndefined()
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['unmapped'])
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.initialize).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('keeps an unmapped Session when flushing its draft before the sessionless Hero fails', async () => {
    const b = await multiHostBench()
    b.ui.openSession(sid('unmapped'))
    b.flushDraft.mockRejectedValueOnce(new Error('save failed'))
    b.ui.startSession()
    await settled()
    expect(b.scope('unmapped')).toBeDefined()
    expect(b.flushDraft).toHaveBeenCalledExactlyOnceWith('unmapped')
    expect(b.overlay.hooks.draftPicker.getSnapshot()).toBeNull()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('switches Hero Workspaces through the exact Host without adopting the previous draft', async () => {
    const b = await multiHostBench()
    b.setWorkspaces(workspaceState([workspace('other-local', ['original']), work]))
    b.ui.openSession(sid('original'))
    const adopt = vi.fn()
    const ui = b.ui as UiWorkspaceService
    await ui.openHeroWorkspace(workspaceId, adopt)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'draftKept' })
    expect(b.flushDraft).toHaveBeenCalledExactlyOnceWith('original')
    expect(b.connectBlank).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId }), expect.any(AbortSignal))
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['original', 'B'])
    expect(adopt).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.initialize).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('tracks the active editor, focuses it on repeated New and returns to it from a conversation', async () => {
    const b = await multiHostBench()
    const state = createSnapshotStore({ draft: '', attachmentIds: [], draftRev: 0 })
    const focus = vi.fn()
    Object.assign(b.ctx.conversation.input, { for: () => ({ state, focus }) })
    b.readDraft.mockResolvedValue({ ok: true, value: { ...b.doc,
      document: JSON.stringify({ draft: { text: 'keep me', references: [] }, attachments: [] }) } })
    b.ui.openSession(sid('A'))
    await settled()
    state.set({ draft: 'keep me', attachmentIds: [], draftRev: 1 })
    b.ui.startSession()
    expect(focus).toHaveBeenCalledOnce()
    b.ui.openSession(sid('C'))
    b.ui.startSession()
    await settled()
    expect(b.readDraft).toHaveBeenCalledOnce()
    expect(b.readDraft.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'A' })
    expect(b.scope('A')).toBeDefined()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('restores an explicitly selected preset and refuses to silently replace a removed preset', async () => {
    const b = await multiHostBench()
    const ui = b.ui as UiWorkspaceService
    b.readAgentPresets.mockResolvedValue({ presets: [
      { id: 'coder', isDefault: false },
      { id: 'broken-preset', isDefault: false, broken: 'composition failed' },
    ] })
    ui.openSession(sid('A'))
    ui.rememberHeroPreset(sid('A'), 'minimal')
    // Only the currently displayed blank accepts manual preset memory.
    ui.rememberHeroPreset(sid('C'), 'coder')
    expect(ui.fallbackHost.getSnapshot()).toBeUndefined()
    ui.openSession(sid('C'))
    ui.startSession()
    await settled()
    expect(ui.fallbackHost.getSnapshot()).toMatchObject({ host: b.ref, choice: { workspace: workspaceId } })
    expect(ui.fallbackHost.getSnapshot()?.choice?.presets.map(item => item.id)).toEqual(['coder'])
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    ui.startSession(workspaceId, { agentPreset: 'minimal' })
    expect(ui.fallbackHost.getSnapshot()).toBeUndefined()
    await settled()

    ui.openSession(sid('C'))
    ui.rememberHeroPreset(sid('C'), 'minimal')
    // Remember coder again on a blank so the remembered preset becomes available in the roster.
    ui.openSession(sid('A'))
    ui.rememberHeroPreset(sid('A'), 'coder')
    ui.openSession(sid('C'))
    b.readAgentPresets.mockResolvedValue({ presets: [{ id: 'coder', isDefault: false }] })
    ui.startSession()
    await settled()
    expect(ui.fallbackHost.getSnapshot()).toBeUndefined()
    expect(b.connectBlank).toHaveBeenCalledWith(expect.objectContaining({ workspaceId, agentPreset: 'coder' }), expect.any(AbortSignal))
  })

  it('resumes the last active draft with attachments and skips whitespace and configuration alone', async () => {
    const b = await multiHostBench()
    const owner = b.ctx.sessionHosts.resolve(b.ref)!
    const drafts = vi.spyOn(NavigationHistory.prototype, 'drafts').mockReturnValue(['other-preset', 'A'].map(id => ({
      id: sid(id), workspaceId, host: b.ref, ...(owner.draftScope ? { scope: owner.draftScope } : {}),
    })))
    onTestFinished(() => { drafts.mockRestore() })
    b.readDraft.mockImplementation(async ({ sessionId }) => ({ ok: true, value: { ...b.doc, sessionId,
      document: sessionId === 'other-preset'
        ? JSON.stringify({ draft: { text: '  ', references: [] }, configured: true, attachments: [] })
        : JSON.stringify({ draft: { text: '', references: [] }, attachments: [{ key: 'image-1' }] }) } }))
    b.ui.openSession(sid('C'))
    b.ui.startSession()
    await settled()
    expect(b.readDraft.mock.calls.map(([request]) => request.sessionId)).toEqual(['other-preset', 'A'])
    expect(b.scope('A')).toBeDefined()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('never steals a later selection while reading an active draft', async () => {
    const b = await multiHostBench()
    const owner = b.ctx.sessionHosts.resolve(b.ref)!
    const drafts = vi.spyOn(NavigationHistory.prototype, 'drafts').mockReturnValue([{ id: sid('A'), workspaceId, host: b.ref,
      ...(owner.draftScope ? { scope: owner.draftScope } : {}) }])
    onTestFinished(() => { drafts.mockRestore() })
    const delayed = Promise.withResolvers<Awaited<ReturnType<typeof b.readDraft>>>()
    b.readDraft.mockReturnValueOnce(delayed.promise)
    b.ui.openSession(sid('C'))
    b.ui.startSession()
    expect(b.readDraft).toHaveBeenCalledOnce()
    b.ui.openSession(sid('B'))
    delayed.resolve({ ok: true, value: { ...b.doc,
      document: JSON.stringify({ draft: { text: 'draft A', references: [] }, attachments: [] }) } })
    await settled()
    expect(b.scope('B')).toBeDefined()
    expect(b.scope('A')).toBeUndefined()
  })

  it('keeps a remembered remote Host when its remembered Workspace is gone and retries when that Host is offline', async () => {
    const b = await multiHostBench()
    const target = rememberWorkspace(b)
    const ui = b.ui as UiWorkspaceService
    Object.assign(b.ctx.conversation.input, { adoptHero: () => true })
    const other = workspace('other-local', ['local-only'])
    b.setWorkspaces(workspaceState([other]))
    b.setSessions(sessionState([summary('local-only', 5)]))
    ui.startSession()
    await settled()
    expect(ui.fallbackHost.getSnapshot()).toMatchObject({ host: b.ref })
    expect(ui.fallbackHost.getSnapshot()?.retry).toBeUndefined()
    expect(ui.fallbackHost.getSnapshot()?.choice).toBeUndefined()
    expect(ui.hero.current).toBeUndefined()
    expect(b.retain).not.toHaveBeenCalled()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
    expect(target.host).toEqual(b.ref)

    b.offline()
    ui.startSession()
    await settled()
    expect(ui.fallbackHost.getSnapshot()).toEqual({ host: b.ref, retry: true })
    expect(ui.hero.current).toBeUndefined()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()

    // Retry re-runs New: once the Workspace is back and the Host is ready, it opens the remembered target.
    b.reconnect()
    b.setWorkspaces(workspaceState([work]))
    ui.startSession()
    await settled()
    expect(ui.fallbackHost.getSnapshot()).toBeUndefined()
    expect(b.connectBlank).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId }), expect.any(AbortSignal))
    expect(b.scope('B')).toBeDefined()
    expect(ui.hero.current).toBeUndefined()
  })

  function rememberWorkspace(b: Awaited<ReturnType<typeof multiHostBench>>) {
    const owner = b.ctx.sessionHosts.forWorkspace(workspaceId) ?? b.ctx.sessionHosts.resolve(b.ref)!
    const target = { host: owner.ref, workspaceId,
      ...(owner.draftScope ? { scope: owner.draftScope } : {}) }
    const last = vi.spyOn(NavigationHistory.prototype, 'last').mockReturnValue(target)
    onTestFinished(() => { last.mockRestore() })
    return target
  }

  it.each(['remote', 'pending provider'] as const)('flushes the old draft before independent New on the remembered Workspace owner with %s', async (mode) => {
    const pending = mode === 'pending provider'
    const b = await multiHostBench(pending ? 'local' : 'remote', pending)
    await b.ctx.sessionHosts.local.readWorkspaces(new AbortController().signal)
    const recent = workspace('more-recent', ['latest'])
    rememberWorkspace(b)
    b.setWorkspaces(workspaceState([recent, work]))
    b.setSessions(sessionState([summary('latest', 100), summary('A', 1), summary('B', 2)]))
    b.ui.openSession(sid('A'))
    const flush = Promise.withResolvers<undefined>()
    b.flushDraft.mockReturnValueOnce(flush.promise)
    b.ui.startSession()
    b.ui.startSession()
    await settled()
    expect(b.overlay.hooks.draftPicker.getSnapshot()).toBeNull()
    expect(b.flushDraft).toHaveBeenCalledExactlyOnceWith('A')
    expect(b.scope('A')).toBe(b.ctx)
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    flush.resolve(undefined)
    await vi.waitFor(() => { expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A', 'B']) })
    const allocate = pending ? b.allocateBlank : b.connectBlank
    const openRequestId = allocate.mock.calls[0]?.[0].openRequestId
    expect(openRequestId).toMatch(/\S/)
    expect(allocate).toHaveBeenCalledExactlyOnceWith({ workspaceId, openRequestId }, expect.any(AbortSignal))
    expect(pending ? b.connectBlank : b.allocateBlank).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
    expect(b.initialize).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('previews the current or explicit Workspace without looking up unrelated Session summaries', async () => {
    const b = await multiHostBench()
    rememberWorkspace(b)
    const ui = b.ui as UiWorkspaceService
    Object.assign(b.ctx.conversation.input, { adoptHero: () => true })
    b.setWorkspaces(workspaceState([work, workspace('more-recent', ['latest'])]))
    const state = sessionState([summary('A', 1), summary('latest', 100)])
    const latest = state.byId[sid('latest')]
    const readLatest = vi.fn(() => latest)
    Object.defineProperty(state.byId, sid('latest'), { get: readLatest, enumerable: true })
    b.setSessions(state)
    ui.openSession(sid('A'))
    readLatest.mockClear()
    ui.startSession()
    expect(ui.hero.view.getSnapshot()).toMatchObject({ host: b.ref, workspace: workspaceId })
    ui.startSession(workspaceId)
    expect(readLatest).not.toHaveBeenCalled()
    ui.returnFromHero()
    await settled()
    expect(b.connectBlank).not.toHaveBeenCalled()
  })

  it('starts the verified Host request in the same event for a confirmed draft and coalesces repeated New', async () => {
    const b = await multiHostBench()
    rememberWorkspace(b)
    const ui = b.ui as UiWorkspaceService
    const canLeaveImmediately = vi.fn(() => true)
    Object.assign(b.ctx.conversation.input, { adoptHero: () => true, canLeaveImmediately })
    ui.openSession(sid('A'))
    ui.startSession()
    expect(canLeaveImmediately).toHaveBeenCalledExactlyOnceWith('A')
    expect(b.connectBlank).toHaveBeenCalledOnce()
    ui.startSession()
    await settled()
    expect(b.connectBlank).toHaveBeenCalledOnce()
    expect(b.flushDraft).not.toHaveBeenCalled()
    expect(ui.hero.current).toBeUndefined()
  })

  it('previews the exact remote target before flush, retaining both editors through composition and repeated New', async () => {
    const b = await multiHostBench()
    rememberWorkspace(b)
    const ui = b.ui as UiWorkspaceService
    const flush = Promise.withResolvers<undefined>()
    const adoptHero = vi.fn(() => true)
    Object.assign(b.ctx.conversation.input, { adoptHero })
    const flushForNavigation = vi.fn(() => flush.promise)
    Object.assign(b.ctx.conversation, { flushForNavigation })
    ui.openSession(sid('A'))
    ui.startSession()
    expect(ui.hero.view.getSnapshot()).toMatchObject({ host: b.ref, workspace: workspaceId })
    const pending = ui.hero.current!
    pending.input.text = 'first'
    ui.hero.composing(true)
    ui.startSession()
    expect(ui.hero.current).toBe(pending)
    await settled()
    expect(flushForNavigation).toHaveBeenCalledExactlyOnceWith('A')
    expect(b.connectBlank).not.toHaveBeenCalled()
    flush.resolve(undefined)
    await settled()
    expect(b.scope('A')).toBeDefined()
    expect(b.scope('B')).toBeDefined()
    expect(adoptHero).not.toHaveBeenCalled()
    pending.input.text = 'first input'
    ui.hero.picking(pending.input, true)
    ui.hero.composing(false)
    await settled()
    expect(adoptHero).not.toHaveBeenCalled()
    ui.hero.picking(pending.input, false)
    await settled()
    expect(b.connectBlank).toHaveBeenCalledOnce()
    expect(adoptHero).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'B' }), pending.input)
    expect(ui.hero.current).toBeUndefined()
    expect(b.scope('A')).toBeUndefined()
  })

  it('keeps local input on failure and ignores a late allocation after returning to the prior editor', async () => {
    const b = await multiHostBench()
    rememberWorkspace(b)
    const ui = b.ui as UiWorkspaceService
    const adoptHero = vi.fn(() => true)
    Object.assign(b.ctx.conversation.input, { adoptHero })
    ui.openSession(sid('A'))
    b.flushDraft.mockRejectedValueOnce(new Error('Draft unavailable'))
    ui.startSession()
    ui.hero.current!.input.text = 'pending'
    ui.hero.current!.input.sendRequested = true
    await settled()
    expect(ui.hero.view.getSnapshot()?.failed).toBe(true)
    expect(ui.hero.current?.input.sendRequested).toBeUndefined()
    expect(b.connectBlank).not.toHaveBeenCalled()
    const late = Promise.withResolvers<{ sessionId: SessionId }>()
    b.connectBlank.mockReturnValueOnce(late.promise)
    ui.retryHero()
    await settled()
    expect(b.connectBlank).toHaveBeenCalledOnce()
    ui.hero.current!.input.sendRequested = true
    ui.returnFromHero()
    late.resolve({ sessionId: sid('B') })
    await settled()
    expect(b.scope('A')).toBeDefined()
    expect(b.scope('B')).toBeUndefined()
    expect(adoptHero).not.toHaveBeenCalled()
    ui.startSession()
    expect(ui.hero.current?.input.text).toBe('pending')
    expect(ui.hero.current?.input.sendRequested).toBeUndefined()
    ui.returnFromHero()
  })

  it('waits for the selected provider to reconnect before resuming a typed Hero', async () => {
    const b = await multiHostBench()
    rememberWorkspace(b)
    const ui = b.ui as UiWorkspaceService
    const adoptHero = vi.fn(() => true)
    Object.assign(b.ctx.conversation.input, { adoptHero })
    ui.openSession(sid('A'))
    ui.startSession()
    ui.hero.current!.input.text = 'keep through reconnect'
    b.suspend()
    await settled()
    expect(ui.hero.view.getSnapshot()?.failed).toBe(true)
    expect(b.connectBlank).not.toHaveBeenCalled()
    b.reconnect()
    await settled()
    expect(b.connectBlank).toHaveBeenCalledOnce()
    expect(adoptHero).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'B' }),
      expect.objectContaining({ text: 'keep through reconnect' }))
  })

  it('keeps the original Session and draft when the flush for global New fails', async () => {
    const b = await multiHostBench()
    rememberWorkspace(b)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    b.ui.openSession(sid('A'))
    b.flushDraft.mockRejectedValueOnce(new Error('save failed'))
    b.ui.startSession()
    await settled()
    expect(b.overlay.hooks.draftPicker.getSnapshot()).toBeNull()
    expect(b.flushDraft).toHaveBeenCalledExactlyOnceWith('A')
    expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'createFailed' })
    expect(b.scope('A')).toBe(b.ctx)
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['A'])
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.initialize).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it.each(['ambiguous', 'scope', 'owner', 'revoked'] as const)('offers manual selection for a stale global New target: %s', async (why) => {
    const b = await multiHostBench(why === 'ambiguous' ? 'ambiguous' : why === 'owner' ? 'local' : 'remote')
    const target = rememberWorkspace(b)
    target.host = b.ref
    if (why === 'scope') Object.assign(b.host, { draftScope: 'paired-again' })
    if (why === 'revoked') b.revokeCreation()
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    await b.ctx.sessionHosts.local.readWorkspaces(new AbortController().signal)
    if (why === 'ambiguous') expect(b.ctx.sessionHosts.forWorkspace(workspaceId)).toBeUndefined()
    if (why === 'owner') expect(b.ctx.sessionHosts.forWorkspace(workspaceId)).toBe(b.ctx.sessionHosts.local)
    b.ui.openSession(sid('A'))
    b.ui.startSession()
    await settled()
    expect(toast.hooks.toast.getSnapshot()).toBeNull()
    expect(b.flushDraft).toHaveBeenCalledExactlyOnceWith('A')
    expect((b.ui as UiWorkspaceService).fallbackHost.getSnapshot()).toEqual({ host: target.host })
    expect((b.ui as UiWorkspaceService).hero.current).toBeUndefined()
    expect(b.overlay.hooks.draftPicker.getSnapshot()).toBeNull()
    expect(b.scope('A')).toBeUndefined()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('rechecks a loading owner once before restoring the same target after reconnect', async () => {
    const b = await multiHostBench()
    rememberWorkspace(b)
    b.suspend()
    const lookup = vi.spyOn(b.ctx.sessionHosts, 'forWorkspace').mockReturnValueOnce(undefined)
    onTestFinished(() => { lookup.mockRestore() })
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof b.readWorkspaces>>>()
    b.readWorkspaces.mockReturnValueOnce(pending.promise)
    b.ui.openSession(sid('A'))
    b.ui.startSession()
    b.ui.startSession()
    expect(b.readWorkspaces).not.toHaveBeenCalled()
    b.reconnect()
    await settled()
    expect(b.readWorkspaces).toHaveBeenCalledOnce()
    expect(b.connectBlank).not.toHaveBeenCalled()
    pending.resolve({ items: [work], archivedSessionIds: [], pinnedSessionIds: [] })
    await settled()
    expect(b.connectBlank).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId }), expect.any(AbortSignal))
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.scope('B')).toBeDefined()
  })

  it.each(['local', 'remote'] as const)('remembers the explicit %s binding after an invalid choice and a return to chat', async (where) => {
    const b = await multiHostBench(where)
    const ui = b.ui as UiWorkspaceService
    const host = where === 'local' ? b.ctx.sessionHosts.local : b.host
    const allocate = where === 'local' ? b.allocateBlank : b.connectBlank
    const last = vi.spyOn(NavigationHistory.prototype, 'last')
    onTestFinished(() => { last.mockRestore() })
    last.mockReturnValue({ host: host.ref, workspaceId, scope: 'obsolete' })
    ui.openSession(sid('C'))
    ui.startSession()
    await settled()
    expect(ui.fallbackHost.getSnapshot()).toEqual({ host: host.ref })
    last.mockRestore()
    expect(allocate).not.toHaveBeenCalled()
    ui.startSession(workspaceId)
    await settled()
    expect(b.scope('B')).toBeDefined()
    expect(allocate).toHaveBeenCalledOnce()
    expect(ui.fallbackHost.getSnapshot()).toBeUndefined()
    b.readAgentPresets.mockResolvedValue({ presets: [{ id: 'coder', isDefault: false }] })
    vi.spyOn(b.ctx.sessionHosts.local, 'readAgentPresets').mockResolvedValue({ presets: [{ id: 'coder', isDefault: false }] })
    ui.openSession(sid('C'))
    ui.startSession()
    ui.startSession()
    await settled()
    expect(b.scope('B')).toBeDefined()
    expect(allocate).toHaveBeenCalledTimes(2)
    expect(where === 'local' ? b.connectBlank : b.allocateBlank).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('leaves a timed-out ownership lookup at manual selection even after its late reply', async () => {
    const b = await multiHostBench()
    rememberWorkspace(b)
    const lookup = vi.spyOn(b.ctx.sessionHosts, 'forWorkspace').mockReturnValueOnce(undefined)
    onTestFinished(() => { lookup.mockRestore() })
    const read = Promise.withResolvers<Awaited<ReturnType<typeof b.readWorkspaces>>>()
    b.readWorkspaces.mockReturnValueOnce(read.promise)
    b.ui.openSession(sid('C'))
    b.ui.startSession()
    await vi.waitFor(() => {
      expect((b.ui as UiWorkspaceService).fallbackHost.getSnapshot()).toEqual({ host: b.ref })
    }, { timeout: 2000 })
    read.resolve({ items: [work], archivedSessionIds: [], pinnedSessionIds: [] })
    await settled()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it.each(['reconnect', 'scope', 'other window', 'unavailable', 'navigate'] as const)(
    'does not allocate from an obsolete preset read after %s', async (change) => {
      const b = await multiHostBench()
      const target = Object.assign(rememberWorkspace(b), { preset: 'coder' })
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof b.readAgentPresets>>>()
      b.readAgentPresets.mockReturnValueOnce(pending.promise)
      const ui = b.ui as UiWorkspaceService
      ui.openSession(sid('A'))
      ui.startSession()
      expect(b.readAgentPresets).toHaveBeenCalledOnce()
      if (change === 'reconnect') b.reconnect()
      if (change === 'scope') Object.assign(b.host, { draftScope: 'new' })
      if (change === 'other window') vi.mocked(NavigationHistory.prototype.last).mockReturnValue({ ...target, preset: 'other' })
      if (change === 'navigate') ui.openSession(sid('C'))
      if (change === 'unavailable') pending.reject(new Error('disconnected'))
      else pending.resolve({ presets: [{ id: 'coder', isDefault: false }] })
      await settled()
      expect(b.connectBlank).not.toHaveBeenCalled()
      expect(b.allocateBlank).not.toHaveBeenCalled()
      expect(b.writeDraft).not.toHaveBeenCalled()
      if (change === 'navigate') {
        expect(b.scope('C')).toBeDefined()
        expect(ui.fallbackHost.getSnapshot()).toBeUndefined()
      } else {
        expect(ui.fallbackHost.getSnapshot()).toEqual({ host: b.ref })
        expect(b.flushDraft).toHaveBeenCalledExactlyOnceWith('A')
      }
    },
  )

  it('keeps newer input in the current conversation while saving for manual selection', async () => {
    const b = await multiHostBench()
    Object.assign(rememberWorkspace(b), { scope: 'old-pairing' })
    const state = createSnapshotStore({ draft: 'before', attachmentIds: ['image'], draftRev: 1 })
    Object.assign(b.ctx.conversation.input, { for: () => ({ state }) })
    const flush = Promise.withResolvers<undefined>()
    b.flushDraft.mockReturnValueOnce(flush.promise)
    b.ui.openSession(sid('C'))
    b.ui.startSession()
    expect(b.flushDraft).toHaveBeenCalledExactlyOnceWith('C')
    state.set({ draft: 'after', attachmentIds: ['image', 'second'], draftRev: 2 })
    flush.resolve(undefined)
    await settled()
    expect(b.scope('C')).toBeDefined()
    expect(state.getSnapshot()).toMatchObject({ draft: 'after', attachmentIds: ['image', 'second'] })
    expect(b.writeDraft).not.toHaveBeenCalled()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('keeps the current Session if saving fails before manual target selection', async () => {
    const b = await multiHostBench()
    Object.assign(rememberWorkspace(b), { scope: 'old-pairing' })
    b.ui.openSession(sid('A'))
    b.flushDraft.mockRejectedValueOnce(new Error('save failed'))
    b.ui.startSession()
    await settled()
    expect(b.flushDraft).toHaveBeenCalledExactlyOnceWith('A')
    expect(b.scope('A')).toBeDefined()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('opens draft management explicitly without exposing creation or loading preset options', async () => {
    const b = await multiHostBench()
    const { overlay } = b
    b.ui.showDrafts!()
    expect(overlay.hooks.draftPicker.getSnapshot()).toEqual(expect.any(Object))
    overlay.selectDraftTarget(b.ref, workspaceId)
    await vi.waitFor(() => { expect(overlay.hooks.draftOptions.getSnapshot().rows).toEqual([b.row]) })
    expect(b.readWorkspaces).toHaveBeenCalledOnce()
    expect(b.readAgentPresets).not.toHaveBeenCalled()
    expect(overlay).not.toHaveProperty('readTargets')
    expect(overlay).not.toHaveProperty('createOnHost')
    expect(b.connectBlank).not.toHaveBeenCalled()
    overlay.closeDrafts()
    expect(overlay.hooks.draftPicker.getSnapshot()).toBeNull()
  })

  it.each(['local', 'ambiguous'] as const)('excludes %s and unclaimed Workspaces from remote Hero choices', async (ownership) => {
    const b = await multiHostBench(ownership)
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const signal = new AbortController().signal
    await b.ctx.sessionHosts.local.readWorkspaces(signal)
    b.readWorkspaces.mockResolvedValueOnce({ items: [work, workspace('unclaimed', [])], archivedSessionIds: [], pinnedSessionIds: [] })
    const targets = await hero.readTargets(b.ref, signal)
    expect(targets.items).toEqual([])
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it.each(['local', 'ambiguous'] as const)('rejects explicit remote Hero creation with %s Workspace ownership', async (ownership) => {
    const b = await multiHostBench(ownership)
    const hosts = b.ctx.sessionHosts
    await hosts.local.readWorkspaces(new AbortController().signal)
    expect(hosts.forWorkspace(workspaceId)).toBe(ownership === 'local' ? hosts.local : undefined)
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    await expect(hero.createOnHost(b.ref, workspaceId)).rejects.toThrow()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
    expect(b.retain).not.toHaveBeenCalled()
  })

  it('ignores the previous connection’s workspaces after the same Host reconnects', async () => {
    const b = await multiHostBench()
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const request = hero.switchHost(b.ref, new AbortController().signal)
    b.reconnect()
    await expect(request).rejects.toThrow()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('rejects a late Hero Workspace list when the selected Host is unregistered', async () => {
    const b = await multiHostBench()
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const signal = new AbortController().signal
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof b.readWorkspaces>>>()
    b.readWorkspaces.mockReturnValueOnce(pending.promise)
    const targets = hero.readTargets(b.ref, signal)
    expect(b.readWorkspaces).toHaveBeenCalledOnce()
    b.unregister()
    pending.resolve({ items: [work], archivedSessionIds: [], pinnedSessionIds: [] })
    await expect(targets).rejects.toThrow()
    await expect(hero.readTargets(b.ref, signal)).rejects.toThrow()
    expect(b.readWorkspaces).toHaveBeenCalledOnce()
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('opens an owned workspace directly when switching Host and never falls back to local', async () => {
    const b = await multiHostBench()
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const signal = new AbortController().signal
    b.readWorkspaces.mockResolvedValueOnce({ items: [], archivedSessionIds: [], pinnedSessionIds: [] })
    await expect(hero.switchHost(b.ref, signal)).rejects.toThrow()
    expect(b.connectBlank).not.toHaveBeenCalled()
    await hero.switchHost(b.ref, signal)
    expect(b.connectBlank).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId }), expect.any(AbortSignal))
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('shares speculative reads and previews an owned Host before allocation, preserving its input', async () => {
    const b = await multiHostBench()
    const ui = b.ui as UiWorkspaceService
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const allocation = Promise.withResolvers<{ sessionId: SessionId }>()
    b.connectBlank.mockReturnValueOnce(allocation.promise)
    const adoptHero = vi.fn(() => true)
    Object.assign(b.ctx.conversation.input, { adoptHero, canLeaveImmediately: () => true })
    ui.openSession(sid('A'))
    hero.prefetchHost!(b.ref)
    hero.prefetchHost!(b.ref)
    expect(b.connectBlank).not.toHaveBeenCalled()
    await hero.switchHost(b.ref, new AbortController().signal)
    expect(b.readWorkspaces).toHaveBeenCalledOnce()
    expect(b.flushDraft).not.toHaveBeenCalled()
    expect(ui.hero.current?.host).toEqual(b.ref)
    const input = ui.hero.current!.input
    input.text = 'peer only'
    allocation.resolve({ sessionId: sid('B') })
    await settled()
    expect(adoptHero).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'B' }), input)
    expect(ui.hero.current).toBeUndefined()
  })

  it('reuses a completed read only for the same Host scope and generation', async () => {
    const b = await multiHostBench()
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    Object.assign(b.host, { draftScope: 'one' })
    hero.prefetchHost!(b.ref)
    await settled()
    hero.prefetchHost!(b.ref)
    expect(b.readWorkspaces).toHaveBeenCalledOnce()
    Object.assign(b.host, { draftScope: 'two' })
    hero.prefetchHost!(b.ref)
    await settled()
    expect(b.readWorkspaces).toHaveBeenCalledTimes(2)
    b.reconnect()
    hero.prefetchHost!(b.ref)
    await settled()
    expect(b.readWorkspaces).toHaveBeenCalledTimes(3)
    expect(b.connectBlank).not.toHaveBeenCalled()
  })

  it('discards warmed rows on reconnect and checks the outgoing draft concurrently', async () => {
    const b = await multiHostBench()
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    Object.assign(b.ctx.conversation.input, { adoptHero: () => true })
    b.ui.openSession(sid('A'))
    hero.prefetchHost!(b.ref)
    await settled()
    b.reconnect()
    b.readWorkspaces.mockReturnValueOnce(new Promise(() => {}))
    b.flushDraft.mockRejectedValueOnce(new Error('save failed'))
    await expect(hero.switchHost(b.ref, new AbortController().signal)).rejects.toThrow('save failed')
    expect(b.readWorkspaces).toHaveBeenCalledTimes(2)
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.scope('A')).toBeDefined()
  })

  async function pendingLocalHero(restore?: { isDefault: boolean; actual: string | undefined }) {
    const b = await multiHostBench('local')
    const target = rememberWorkspace(b)
    if (restore) {
      Object.assign(target, { preset: 'coder' })
      vi.spyOn(b.ctx.sessionHosts.local, 'readAgentPresets').mockResolvedValue({
        presets: [{ id: 'coder', isDefault: restore.isDefault }],
      })
      const bind = b.binding.getMockImplementation()!
      b.binding.mockImplementation((id) => {
        const binding = bind(id)
        Object.assign(binding.session, { projections: { faceOf: () => ({ getSnapshot: () => restore.actual }) } })
        return binding
      })
    }
    const ui = b.ui as UiWorkspaceService
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const adoptHero = vi.fn(() => true)
    const allocation = Promise.withResolvers<SessionId>()
    b.allocateBlank.mockReturnValueOnce(allocation.promise)
    Object.assign(b.ctx.conversation.input, { adoptHero })
    await b.ctx.sessionHosts.local.readWorkspaces(new AbortController().signal)
    ui.openSession(sid('A'))
    ui.startSession()
    if (restore) await settled()
    const input = ui.hero.current!.input
    input.text = 'local only'
    input.selection = [1, 5]
    input.sendRequested = true
    await settled()
    expect(b.allocateBlank).toHaveBeenCalledOnce()
    return { ...b, ui, hero, input, adoptHero, allocation }
  }

  it('keeps the remembered default after repeated cancellation and a late peer reply', async () => {
    const b = await pendingLocalHero({ isDefault: true, actual: 'coder' })
    expect(b.allocateBlank.mock.calls[0]![0]).not.toHaveProperty('agentPreset')
    const late = Promise.withResolvers<Awaited<ReturnType<typeof b.readWorkspaces>>>()
    b.readWorkspaces.mockReturnValueOnce(late.promise)
    const controller = new AbortController()
    const switching = b.hero.switchHost(b.ref, controller.signal)
    controller.abort()
    await expect(switching).rejects.toThrow()
    b.readWorkspaces.mockRejectedValueOnce(new Error('offline'))
    await expect(b.hero.switchHost(b.ref, new AbortController().signal)).rejects.toThrow('offline')
    expect(b.input.sendRequested).toBeUndefined()
    b.allocation.resolve(sid('B'))
    await settled()
    late.resolve({ items: [work], archivedSessionIds: [], pinnedSessionIds: [] })
    await settled()
    expect(b.adoptHero).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'B' }), b.input)
    expect(b.ui.hero.current).toBeUndefined()
    expect(b.allocateBlank).toHaveBeenCalledOnce()
    expect(b.connectBlank).not.toHaveBeenCalled()
  })

  it.each(['other', undefined])('retains unsent input when the allocated default resolves to %s', async (actual) => {
    const b = await pendingLocalHero({ isDefault: true, actual })
    b.allocation.resolve(sid('B'))
    await settled()
    expect(b.ui.hero.view.getSnapshot()?.failed).toBe(true)
    expect(b.ui.hero.current?.input.text).toBe('local only')
    expect(b.input.sendRequested).toBeUndefined()
    expect(b.adoptHero).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('still names a remembered preset that is no longer the default', async () => {
    const b = await pendingLocalHero({ isDefault: false, actual: 'coder' })
    expect(b.allocateBlank.mock.calls[0]![0]).toHaveProperty('agentPreset', 'coder')
    b.ui.returnFromHero()
    b.allocation.resolve(sid('B'))
    await settled()
    expect(b.adoptHero).not.toHaveBeenCalled()
  })

  it('leaves a synchronous explicit selection in charge when publishing an automatic preview', async () => {
    const b = await multiHostBench('local')
    const ui = b.ui as UiWorkspaceService
    Object.assign(rememberWorkspace(b), { preset: 'coder' })
    const local = b.ctx.sessionHosts.local
    vi.spyOn(local, 'readAgentPresets').mockResolvedValue({ presets: [{ id: 'coder', isDefault: true }] })
    Object.assign(b.ctx.conversation.input, { adoptHero: () => true })
    await local.readWorkspaces(new AbortController().signal)
    ui.openSession(sid('A'))
    const stop = ui.hero.view.subscribe(() => {
      if (!ui.hero.current?.automatic) return
      stop()
      ui.hero.begin(workspaceId, 'explicit', local, 'coder')
    })
    onTestFinished(stop)
    ui.startSession()
    await settled()
    expect(ui.hero.current?.automatic).toBe(false)
    expect(b.allocateBlank).not.toHaveBeenCalled()
    ui.retryHero()
    await settled()
    expect(b.allocateBlank.mock.calls[0]![0]).toHaveProperty('agentPreset', 'coder')
  })

  it('does not restore a local default after the roster is invalidated during navigation', async () => {
    const b = await multiHostBench('local')
    const ui = b.ui as UiWorkspaceService
    Object.assign(rememberWorkspace(b), { preset: 'coder' })
    const local = b.ctx.sessionHosts.local
    const roster = Promise.withResolvers<Awaited<ReturnType<typeof local.readAgentPresets>>>()
    const read = vi.spyOn(local, 'readAgentPresets').mockReturnValueOnce(roster.promise)
    Object.assign(b.ctx.conversation.input, { adoptHero: () => true })
    await local.readWorkspaces(new AbortController().signal)
    ui.openSession(sid('A'))
    ui.startSession()
    await settled()
    expect(read).toHaveBeenCalledOnce()
    ui.openSession(sid('C'))
    roster.resolve({ presets: [{ id: 'coder', isDefault: true }] })
    await settled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(ui.hero.current).toBeUndefined()
  })

  it('waits for the current Host menu even if a previous menu closes late', async () => {
    const b = await pendingLocalHero()
    delete b.input.sendRequested
    const first = b.hero.holdHostMenu!()!
    const second = b.hero.holdHostMenu!()!
    first()
    b.allocation.resolve(sid('B'))
    await settled()
    expect(b.adoptHero).not.toHaveBeenCalled()
    expect(b.ui.hero.current?.input).toBe(b.input)
    second()
    await settled()
    expect(b.adoptHero).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'B' }), b.input)
  })

  it.each(['offline', 'timeout', 'cancel', 'unavailable'])('keeps a pending local draft and cancels queued delivery on a %s Host switch', async (failure) => {
    const b = await pendingLocalHero()
    const controller = new AbortController()
    if (failure === 'unavailable') b.suspend()
    else if (failure === 'cancel') b.readWorkspaces.mockReturnValueOnce(new Promise(() => {}))
    else b.readWorkspaces.mockRejectedValueOnce(new Error(failure))
    const switching = b.hero.switchHost(b.ref, controller.signal)
    if (failure === 'cancel') controller.abort()
    await expect(switching).rejects.toThrow()
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    expect(toast.hooks.toast.getSnapshot()?.kind).toBe('sendCancelled')
    expect(b.ui.hero.current?.input).toBe(b.input)
    expect(b.input.sendRequested).toBeUndefined()
    expect(b.ui.hero.view.getSnapshot()?.failed).toBe(false)
    b.allocation.resolve(sid('B'))
    await settled()
    expect(b.adoptHero).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'B' }), b.input)
    expect(b.input).toMatchObject({ text: 'local only', selection: [1, 5] })
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).toHaveBeenCalledOnce()
  })

  it('prioritizes a newer selection when the original allocation completes during the directory read', async () => {
    const b = await pendingLocalHero()
    Object.assign(b.host, { renderWorkspaceAdder: () => null })
    const rows = Promise.withResolvers<Awaited<ReturnType<typeof b.readWorkspaces>>>()
    b.readWorkspaces.mockReturnValueOnce(rows.promise)
    const switching = b.hero.switchHost(b.ref, new AbortController().signal)
    expect(b.input.sendRequested).toBeUndefined()
    b.allocation.resolve(sid('B'))
    await settled()
    expect(b.adoptHero).not.toHaveBeenCalled()
    rows.resolve({ items: [], archivedSessionIds: [], pinnedSessionIds: [] })
    await switching
    expect(b.adoptHero).not.toHaveBeenCalled()
    expect(b.ui.emptyHero.getSnapshot()?.host).toEqual(b.ref)
    expect(b.connectBlank).not.toHaveBeenCalled()
  })

  it('keeps the original allocation alive if an explicit Workspace check on the same Host fails', async () => {
    const b = await multiHostBench()
    rememberWorkspace(b)
    const ui = b.ui as UiWorkspaceService
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const adoptHero = vi.fn(() => true)
    const allocation = Promise.withResolvers<{ sessionId: SessionId }>()
    b.connectBlank.mockReturnValueOnce(allocation.promise)
    Object.assign(b.ctx.conversation.input, { adoptHero })
    ui.openSession(sid('A'))
    ui.startSession()
    await settled()
    const input = ui.hero.current!.input
    input.text = 'stay here'
    await expect(hero.createOnHost(b.ref, workspace('missing', []).workspaceId)).rejects.toThrow()
    expect(ui.hero.current?.input).toBe(input)
    allocation.resolve({ sessionId: sid('B') })
    await settled()
    expect(adoptHero).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'B' }), input)
    expect(b.connectBlank).toHaveBeenCalledOnce()
  })

  it('cancels a stale check on a subsequent selection or invalidated connection without waiting for a reply', async () => {
    const b = await pendingLocalHero()
    const never = new Promise<Awaited<ReturnType<typeof b.readWorkspaces>>>(() => {})
    b.readWorkspaces.mockReturnValue(never)
    const first = b.hero.switchHost(b.ref, new AbortController().signal)
    const second = b.hero.createOnHost(b.ref, workspaceId)
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    b.suspend()
    await expect(second).rejects.toThrow()
    expect(b.ui.hero.current?.input).toBe(b.input)
    expect(b.connectBlank).not.toHaveBeenCalled()
    b.ui.returnFromHero()
    b.allocation.resolve(sid('B'))
    await settled()
    expect(b.adoptHero).not.toHaveBeenCalled()
  })

  it('keeps a first-workspace picker sessionless and resumes the original input without resending', async () => {
    const b = await pendingLocalHero()
    Object.assign(b.host, { renderWorkspaceAdder: () => null })
    b.readWorkspaces.mockResolvedValueOnce({ items: [], archivedSessionIds: [], pinnedSessionIds: [] })
    await b.hero.switchHost(b.ref, new AbortController().signal)
    expect(b.hero.hooks.emptyHero.getSnapshot()?.host).toEqual(b.ref)
    expect(b.ui.hero.current).toBeUndefined()
    b.allocation.resolve(sid('B'))
    await settled()
    expect(b.adoptHero).not.toHaveBeenCalled()
    b.hero.returnFromEmpty()
    expect(b.ui.hero.current?.input).toBe(b.input)
    expect(b.input.sendRequested).toBeUndefined()
    expect(b.hero.hooks.emptyHero.getSnapshot()).toBeNull()
    await settled()
    expect(b.adoptHero).toHaveBeenCalledOnce()
    expect(b.allocateBlank).toHaveBeenCalledOnce()
    expect(b.connectBlank).not.toHaveBeenCalled()
  })

  it('keeps the current editor if its draft cannot be saved before opening an empty Host', async () => {
    const b = await multiHostBench()
    Object.assign(b.host, { renderWorkspaceAdder: () => null })
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    b.ui.openSession(sid('A'))
    b.flushDraft.mockRejectedValueOnce(new Error('save failed'))
    b.readWorkspaces.mockResolvedValueOnce({ items: [], archivedSessionIds: [], pinnedSessionIds: [] })
    await expect(hero.switchHost(b.ref, new AbortController().signal)).rejects.toThrow('save failed')
    expect(hero.hooks.emptyHero.getSnapshot()).toBeNull()
    expect(b.scope('A')).toBeDefined()
    expect(b.connectBlank).not.toHaveBeenCalled()
  })

  it('ignores an allocation reply when the Host menu is dismissed during creation', async () => {
    const b = await multiHostBench()
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const allocation = Promise.withResolvers<{ sessionId: SessionId }>()
    b.connectBlank.mockReturnValueOnce(allocation.promise)
    const lifetime = new AbortController()
    const switching = hero.switchHost(b.ref, lifetime.signal)
    await settled()
    expect(b.connectBlank).toHaveBeenCalledOnce()
    lifetime.abort()
    await expect(switching).rejects.toMatchObject({ name: 'AbortError' })
    allocation.resolve({ sessionId: sid('B') })
    await settled()
    expect(b.retain).not.toHaveBeenCalled()
  })

  it('requires an explicit first Workspace before creating a blank on an empty remote Host', async () => {
    const b = await multiHostBench()
    Object.assign(b.host, { renderWorkspaceAdder: () => null })
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const signal = new AbortController().signal
    b.ui.openSession(sid('A'))
    for (let step = 0; step < 2; step++) {
      b.readWorkspaces.mockResolvedValueOnce({ items: [], archivedSessionIds: [], pinnedSessionIds: [] })
      await hero.switchHost(b.ref, signal)
      expect(hero.hooks.emptyHero.getSnapshot()?.host).toEqual(b.ref)
      expect(b.connectBlank).not.toHaveBeenCalled()
      expect(b.allocateBlank).not.toHaveBeenCalled()
      if (step === 0) {
        hero.returnFromEmpty()
        expect(hero.hooks.emptyHero.getSnapshot()).toBeNull()
        expect(b.scope('A')).toBeDefined()
      }
    }
    await hero.createOnHost(b.ref, workspaceId)
    expect(b.connectBlank).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId }), expect.any(AbortSignal))
    expect(hero.hooks.emptyHero.getSnapshot()).toBeNull()
    expect(b.scope('B')).toBeDefined()
  })

  it('parks pending input on its original target before a workspace switch', async () => {
    const b = await multiHostBench()
    const ui = b.ui as UiWorkspaceService
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const local = b.ctx.sessionHosts.local
    const original = workspace('other-local', [])
    ui.hero.begin(original.workspaceId, original.title, local)
    const input = ui.hero.current!.input
    input.text = 'pending draft'
    input.selection = [3, 5]
    const retry = vi.spyOn(ui, 'retryHero').mockImplementation(() => {})
    await hero.createOnHost(b.ref, workspaceId, 'coder')
    expect(retry).toHaveBeenCalledOnce()
    expect(ui.hero.current?.preset).toBe('coder')
    expect(ui.hero.current?.workspace).toBe(workspaceId)
    expect(ui.hero.current?.input.text).toBe('')
    ui.hero.finish()
    ui.hero.begin(original.workspaceId, original.title, local)
    expect(ui.hero.current?.input).toBe(input)
    expect(input.text).toBe('pending draft')
    expect(input.selection).toEqual([3, 5])
  })

  it('drops a delayed workspace response after leaving the Hero', async () => {
    const b = await multiHostBench()
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    const controller = new AbortController()
    const request = hero.switchHost(b.ref, controller.signal)
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    expect(b.connectBlank).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('routes the explicit Hero Workspace and preset to the selected Host only', async () => {
    const b = await multiHostBench()
    const { overlay, ref, connectBlank, unregister } = b
    const hero = faceOf(entry(b.slots, 'conversation.hero.draftTarget', 'workspace.hero-host')) as HeroHostInjected
    b.ui.startSession()
    await settled()
    // No history and no remembered target: local Host with no preselected Workspace.
    const ui = b.ui as UiWorkspaceService
    expect(overlay.hooks.draftPicker.getSnapshot()).toBeNull()
    expect(ui.hero.current).toBeUndefined()
    expect(ui.emptyHero.getSnapshot()).toBeNull()
    expect(b.retain).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(connectBlank).not.toHaveBeenCalled()
    const targets = await hero.readTargets(ref, new AbortController().signal)
    expect(targets.items).toEqual([work])
    expect(b.readWorkspaces).toHaveBeenCalledOnce()
    expect(b.readAgentPresets).not.toHaveBeenCalled()
    await hero.createOnHost(ref, workspaceId, 'coder')
    expect(connectBlank).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId, agentPreset: 'coder' }), expect.any(AbortSignal))
    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(['B'])
    expect(b.allocateBlank).not.toHaveBeenCalled()
    expect(overlay.hooks.draftPicker.getSnapshot()).toBeNull()
    unregister()
    await expect(hero.createOnHost(ref, workspaceId)).rejects.toThrow()
    expect(b.create).not.toHaveBeenCalled()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('refreshes local ownership on connection readiness and ignores both late lists from an old generation', async () => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    const generation = createSnapshotStore<ConnectionGeneration | undefined>(undefined)
    b.ctx.provide('connection', { generation, state: createSnapshotStore('connected') } as never)
    const delayed = Promise.withResolvers<undefined>()
    const followLocal = vi.fn(async function* () {
      const id = generation.getSnapshot()?.id
      if (id === 2) await delayed.promise
      yield { type: 'baseline', value: workspaceState([workspace(`work-${id}`, [`session-${id}`])]) }
    })
    const localList = vi.fn(async () => {
      const id = generation.getSnapshot()?.id
      if (id === 2) await delayed.promise
      return { ok: true, value: { items: [{ sessionId: sid(`session-${id}`) }] } }
    })
    b.remote.provideNamespaces({ workspace: { followLocal }, session: { localList } })
    const local = createLocalSessionHost(b.ctx, b.ctx.sessions)
    const { localOwnership } = local
    const hosts = createSessionHostRegistry({ ...local, coordinator: { connectHostWorkspace: vi.fn() } })
    onTestFinished(() => { hosts.dispose() })
    const published: number[] = []
    onTestFinished(hosts.directory.subscribe(() => {
      for (const id of [1, 2, 3]) {
        if (hosts.forSession(sid(`session-${id}`)) === hosts.local
          && hosts.forWorkspace(`work-${id}` as WorkspaceId) === hosts.local) published.push(id)
      }
    }))
    const owns = (id: number) => [
      localOwnership.hostForSession!(sid(`session-${id}`)),
      localOwnership.hostForWorkspace!(`work-${id}` as WorkspaceId),
    ]
    const connect = (id: number) => { generation.set({ id, host: { home: '/projects' } }) }
    expect(owns(1)).toEqual([false, false])
    connect(1)
    await vi.waitFor(() => { expect(owns(1)).toEqual([true, true]) })
    generation.set(undefined)
    expect(owns(1)).toEqual([false, false])
    connect(2)
    await vi.waitFor(() => {
      expect(localList).toHaveBeenCalledTimes(2)
      expect(followLocal).toHaveBeenCalledTimes(2)
    })
    connect(3)
    await vi.waitFor(() => { expect(owns(3)).toEqual([true, true]) })
    delayed.resolve(undefined)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(owns(2)).toEqual([false, false])
    expect(owns(3)).toEqual([true, true])
    expect(published).toContain(1)
    expect(published).toContain(3)
    expect(published).not.toContain(2)
  })

  it('confirms an ungrouped plugin Session via refreshed localList without claiming remote rows', async () => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    b.ctx.provide('connection', {
      generation: createSnapshotStore({ id: 1, host: { home: '/projects' } }), state: createSnapshotStore('connected'),
    } as never)
    const list = createSnapshotStore(sessionState([summary('existing', 0)]))
    Object.assign(b.ctx.sessions, { list })
    const added = Promise.withResolvers<undefined>()
    const localList = vi.fn(async () => {
      const items = [{ sessionId: sid('existing') }]
      if (list.getSnapshot().ids.includes(sid('plugin'))) {
        await added.promise
        items.push({ sessionId: sid('plugin') })
      }
      return { ok: true, value: { items } }
    })
    b.remote.provideNamespaces({
      workspace: { async *followLocal() { yield { type: 'baseline', value: workspaceState([]) } } },
      session: { localList },
    })
    const { localOwnership } = createLocalSessionHost(b.ctx, b.ctx.sessions)
    const owns = (id: string) => localOwnership.hostForSession!(sid(id))
    await vi.waitFor(() => { expect(owns('existing')).toBe(true) })
    localList.mockClear()
    list.set(sessionState([summary('existing', 0), summary('plugin', 1), summary('remote', 1)]))
    await vi.waitFor(() => { expect(localList).toHaveBeenCalled() })
    expect(owns('plugin')).toBe(false)
    expect(owns('remote')).toBe(false)
    added.resolve(undefined)
    await vi.waitFor(() => { expect(owns('plugin')).toBe(true) })
    expect(owns('remote')).toBe(false)
  })

  describe('legacy local directories', () => {
    const endpoint = 'workspace/followLocal'
    const gatewayMessage = 'typert gateway: workspace/followLocal: no active Remote method exports this endpoint'
    const webMessage = 'client api: session/localList failed: transport failure for /api/session/localList: HTTP 404'
    const missingWorkspace = new RemoteError('gateway/invocation-unavailable', gatewayMessage, { endpoint })
    const missingSession = new RemoteError('gateway/internal', webMessage, {})
    const remoteId = 'zr~1234abcd~A'
    const native = workspace('work', ['A', 'archived'])
    const virtual = { ...workspace('zr~1234abcd~work', [remoteId, 'foreign']), path: work.path, title: work.title }
    const mixed = { ...workspace('mixed', ['ambiguous', 'zr~malformed']), path: work.path, title: work.title }

    async function directory(workspaceError: Error | null = missingWorkspace, sessionError: Error | null = missingSession) {
      const b = await bench()
      onTestFinished(() => b.ctx.fiber.dispose())
      const generation = createSnapshotStore<ConnectionGeneration | undefined>({ id: 1, host: { home: '/projects' } })
      b.ctx.provide('connection', { generation, state: createSnapshotStore('connected') } as never)
      const allocateBlank = vi.fn(async () => sid('new'))
      const connectLocalBlank = vi.fn(async ({ sessionId }: { sessionId: SessionId }) => sessionId)
      const sessionCreate = vi.fn()
      Object.assign(b.ctx.sessions, { allocateBlank, connectLocalBlank, create: sessionCreate })
      b.binding.mockImplementation(() => undefined as never)
      const follow = vi.fn(async function* () {
        yield { type: 'baseline', value: {
          items: [virtual, mixed, native], archivedSessionIds: [sid(remoteId), sid('archived')],
          pinnedSessionIds: [sid('A'), sid('zr~malformed')], deferredRelayServers: ['1234abcd'],
        } }
      })
      const row = (id: string) => ({
        sessionId: sid(id), cwd: work.path, blank: true, running: false, agentAvailable: false, updatedAt: 1,
        projections: { values: { agentPreset: 'coder' } },
      })
      const list = vi.fn(async () => ({ ok: true, value: {
        items: [remoteId, 'zr~malformed', 'foreign', 'ambiguous', 'archived', 'ungrouped', 'A'].map(row),
      } }))
      const create = vi.fn()
      b.remote.provideNamespaces({
        workspace: { follow, async *followLocal() {
          if (workspaceError) throw workspaceError
          yield { type: 'baseline', value: workspaceState([native], [sid('archived')]) }
        } },
        session: { list, create, localList: async () => sessionError
          ? { ok: false, error: sessionError } : { ok: true, value: { items: [row('A')] } } },
      })
      const { local, localOwnership } = createLocalSessionHost(b.ctx, b.ctx.sessions)
      const signal = new AbortController().signal
      const restore = (id: string) => local.connectBlank({ ...request, resumeSessionId: sid(id) }, signal)
      await settled()
      expect(create).not.toHaveBeenCalled()
      return {
        local, localOwnership, signal, restore, follow, list, allocateBlank, connectLocalBlank, create, sessionCreate, generation,
      }
    }

    it('discovers only native IDs and removes relay metadata even when titles and paths coincide', async () => {
      const b = await directory()
      const owns = b.localOwnership
      expect(owns.hostForWorkspace!(workspaceId)).toBe(true)
      expect(owns.hostForSession!(sid('A'))).toBe(true)
      for (const item of [mixed, virtual]) expect(owns.hostForWorkspace!(item.workspaceId)).toBe(false)
      for (const id of [remoteId, 'zr~malformed', 'foreign', 'ambiguous']) expect(owns.hostForSession!(sid(id))).toBe(false)
      await expect(b.local.readWorkspaces(b.signal)).resolves.toEqual({
        items: [native], archivedSessionIds: [sid('archived')], pinnedSessionIds: [sid('A')],
      })
      expect(b.follow).toHaveBeenCalled()
      expect(b.list).toHaveBeenCalled()
    })

    it('allocates once for an explicit native Workspace and never adopts a matching blank', async () => {
      const b = await directory()
      await expect(b.local.connectBlank(request, b.signal)).resolves.toEqual({ sessionId: 'new' })
      for (const item of [virtual, mixed, workspace('unknown', [])]) {
        await expect(b.local.connectBlank({ ...request, workspaceId: item.workspaceId }, b.signal)).rejects.toThrow()
      }
      expect(b.allocateBlank).toHaveBeenCalledExactlyOnceWith(request, b.signal)
      expect(b.connectLocalBlank).not.toHaveBeenCalled()
      expect(b.sessionCreate).not.toHaveBeenCalled()
      expect(b.create).not.toHaveBeenCalled()
    })

    it('restores only the exact native member, never creating for a missing or ineligible candidate', async () => {
      const b = await directory()
      for (const id of [remoteId, 'foreign', 'ambiguous', 'ungrouped', 'archived', 'missing']) {
        await expect(b.restore(id)).rejects.toThrow()
      }
      await expect(b.restore('A')).resolves.toEqual({ sessionId: 'A' })
      expect(b.connectLocalBlank).toHaveBeenCalledExactlyOnceWith({ workspaceId, sessionId: 'A', agentPreset: 'coder' }, b.signal)
      expect(b.allocateBlank).not.toHaveBeenCalled()
      expect(b.sessionCreate).not.toHaveBeenCalled()
      expect(b.create).not.toHaveBeenCalled()
    })

    it('falls back only for the missing session directory and never replaces unavailable exact recovery with create', async () => {
      const b = await directory(null)
      const unavailable = new RemoteError('gateway/internal',
        'client api: session/connectLocalBlank failed: transport failure for /api/session/connectLocalBlank: HTTP 404', {})
      b.connectLocalBlank.mockRejectedValueOnce(unavailable)
      await expect(b.restore('A')).rejects.toThrow(unavailable.message)
      expect(b.follow).not.toHaveBeenCalled()
      expect(b.list).toHaveBeenCalled()
      expect(b.connectLocalBlank).toHaveBeenCalledOnce()
      expect(b.allocateBlank).not.toHaveBeenCalled()
      expect(b.sessionCreate).not.toHaveBeenCalled()
      expect(b.create).not.toHaveBeenCalled()
    })

    it('does not use a legacy workspace baseline received after disconnect', async () => {
      const b = await directory(missingWorkspace, null)
      const original = b.follow.getMockImplementation()!
      b.follow.mockImplementationOnce(async function* () {
        b.generation.set(undefined)
        yield* original()
      })
      await expect(b.local.connectBlank(request, b.signal)).rejects.toThrow()
      expect(b.generation.getSnapshot()).toBeUndefined()
      expect(b.localOwnership.hostForWorkspace!(workspaceId)).toBe(false)
      expect(b.list).not.toHaveBeenCalled()
      expect(b.allocateBlank).not.toHaveBeenCalled()
    })

    it.each([
      new RemoteError('remote-access/denied', 'revoked', { action: endpoint, reason: 'no-allow' }),
      new RemoteError('gateway/internal', 'offline', {}),
      new RemoteError('gateway/invocation-unavailable', gatewayMessage, { endpoint: 'workspace/follow' }),
      new RemoteError('gateway/invocation-unavailable', 'temporarily unavailable', { endpoint }),
      new Error(gatewayMessage),
    ])('does not substitute workspace.follow on $message', async (error) => {
      const b = await directory(error, null)
      await expect(b.local.connectBlank(request, b.signal)).rejects.toThrow()
      expect(b.follow).not.toHaveBeenCalled()
      expect(b.allocateBlank).not.toHaveBeenCalled()
    })

    it.each([
      new RemoteError('remote-access/denied', 'revoked', { action: 'session/localList', reason: 'no-allow' }),
      new RemoteError('gateway/internal', 'offline', {}),
      new RemoteError('gateway/internal', 'HTTP 404', {}),
      new RemoteError('gateway/internal', webMessage.replace('404', '503'), {}),
      new RemoteError('gateway/internal', webMessage.replace('/api/session/localList', '/api/session/list'), {}),
    ])('does not substitute session.list or create on $message', async (error) => {
      const b = await directory(null, error)
      await expect(b.restore('A')).rejects.toThrow()
      expect(b.list).not.toHaveBeenCalled()
      expect(b.connectLocalBlank).not.toHaveBeenCalled()
      expect(b.allocateBlank).not.toHaveBeenCalled()
      expect(b.sessionCreate).not.toHaveBeenCalled()
      expect(b.create).not.toHaveBeenCalled()
    })
  })

  describe('legacy model and preset directories', () => {
    const provider = { id: 'native', name: 'Same', models: [{ id: 'model', name: 'Model' }] }
    const failure = { id: 'broken', name: 'Broken', message: 'offline' }
    const preset = { id: 'coder', name: 'Coder', isDefault: true }
    const virtualProvider = 'zr~1234abcd~native'
    const virtualPreset = 'zr~1234abcd~coder'
    const models = {
      default: { provider: provider.id, model: 'model', reasoningEffort: 'high' },
      groups: [provider], routableProviders: [provider.id], failures: [failure],
    }
    const presets = { presets: [preset] }
    const mergedModels = {
      ...models, groups: [{ ...provider, id: virtualProvider }, provider],
      routableProviders: [virtualProvider, provider.id], failures: [failure, { ...failure, id: 'zr~1234abcd~broken' }],
    }
    const mergedPresets = { presets: [{ ...preset, id: virtualPreset, isDefault: false }, preset] }
    const web = (endpoint: string) => new RemoteError('gateway/internal',
      `client api: ${endpoint} failed: transport failure for /api/${endpoint}: HTTP 404`, {})
    const gateway = (endpoint: string, detail = endpoint) => new RemoteError('gateway/invocation-unavailable',
      `typert gateway: ${endpoint}: no active Remote method exports this endpoint`, { endpoint: detail })

    async function catalogBench(error?: (endpoint: string) => Error) {
      const b = await bench()
      onTestFinished(() => b.ctx.fiber.dispose())
      b.ctx.provide('connection', {
        generation: createSnapshotStore({ id: 1, host: { home: '/projects' } }), state: createSnapshotStore('connected'),
      } as never)
      const catalog = vi.fn(async () => ({ ok: true, value: mergedModels }))
      const list = vi.fn(async () => ({ ok: true, value: mergedPresets }))
      b.remote.provideNamespaces({
        workspace: { async *followLocal() { yield { type: 'baseline', value: workspaceState([work]) } } },
        session: { localList: async () => ({ ok: true, value: { items: [] } }) },
        models: { catalog, localCatalog: async () => error
          ? { ok: false, error: error('models/localCatalog') } : { ok: true, value: models } },
        agentPresets: { list, localList: async () => error
          ? { ok: false, error: error('agentPresets/localList') } : { ok: true, value: presets } },
      })
      const { local } = createLocalSessionHost(b.ctx, b.ctx.sessions)
      return { local, catalog, list, signal: new AbortController().signal }
    }

    it('uses native catalogs when both local methods succeed', async () => {
      const b = await catalogBench()
      await expect(b.local.readModels(b.signal)).resolves.toEqual(models)
      await expect(b.local.readAgentPresets(b.signal)).resolves.toEqual(presets)
      expect(b.catalog).not.toHaveBeenCalled()
      expect(b.list).not.toHaveBeenCalled()
    })

    const missing = [{ source: 'HTTP 404', error: web }, { source: 'gateway', error: gateway }]
    it.each(missing)('filters virtual groups, routes and failures on $source method absence', async ({ error }) => {
      const b = await catalogBench(error)
      await expect(b.local.readModels(b.signal)).resolves.toEqual(models)
      expect(b.catalog).toHaveBeenCalledOnce()
    })

    it.each(missing)('filters virtual preset IDs despite identical names on $source method absence', async ({ error }) => {
      const b = await catalogBench(error)
      await expect(b.local.readAgentPresets(b.signal)).resolves.toEqual(presets)
      expect(b.list).toHaveBeenCalledOnce()
    })

    it('rejects a virtual default provider instead of choosing the first native route', async () => {
      const b = await catalogBench(web)
      b.catalog.mockResolvedValueOnce({ ok: true, value: {
        ...mergedModels, default: { ...models.default, provider: virtualProvider },
      } })
      await expect(b.local.readModels(b.signal)).rejects.toThrow()
      expect(b.catalog).toHaveBeenCalledOnce()
    })

    it('rejects a virtual default preset instead of silently changing the default', async () => {
      const b = await catalogBench(gateway)
      b.list.mockResolvedValueOnce({ ok: true, value: { presets: [
        { ...preset, id: virtualPreset }, { ...preset, isDefault: false },
      ] } })
      await expect(b.local.readAgentPresets(b.signal)).rejects.toThrow()
      expect(b.list).toHaveBeenCalledOnce()
    })

    it.each([
      (endpoint: string) => new RemoteError('remote-access/denied', 'revoked', { action: endpoint, reason: 'no-allow' }),
      () => new RemoteError('gateway/internal', 'HTTP 404', {}),
      (endpoint: string) => gateway(endpoint, 'session/localList'),
      () => web('session/localList'),
      (endpoint: string) => new RemoteError('gateway/internal', web(endpoint).message.replace('404', '503'), {}),
    ])('never reads merged catalogs for denial or ambiguous failure %#', async (error) => {
      const b = await catalogBench(error)
      await expect(b.local.readModels(b.signal)).rejects.toThrow()
      await expect(b.local.readAgentPresets(b.signal)).rejects.toThrow()
      expect(b.catalog).not.toHaveBeenCalled()
      expect(b.list).not.toHaveBeenCalled()
    })

    it('rejects virtual presets before allocating a native Session', async () => {
      const b = await localHost()
      await expect(b.local.connectBlank({ ...request, agentPreset: virtualPreset }, new AbortController().signal)).rejects.toThrow()
      expect(b.allocateBlank).not.toHaveBeenCalled()
      expect(b.connectLocalBlank).not.toHaveBeenCalled()
    })
  })

  async function localHost() {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    const generation = createSnapshotStore<ConnectionGeneration | undefined>({ id: 1, host: { home: '/projects' } })
    b.ctx.provide('connection', { generation, state: createSnapshotStore('connected') } as never)
    const allocateBlank = vi.fn(async () => sid('B'))
    const connectLocalBlank = vi.fn(async () => sid('A'))
    Object.assign(b.ctx.sessions, { allocateBlank, connectLocalBlank })
    const localList = vi.fn(async () => ({ ok: true, value: { items: [
      { sessionId: 'A', cwd: work.path, blank: true, projections: { values: { agentPreset: 'coder' } } },
    ] } }))
    b.binding.mockImplementation(() => undefined as never)
    b.remote.provideNamespaces({
      workspace: { async *followLocal() { yield { type: 'baseline', value: workspaceState([work]) } } },
      session: { localList },
    })
    const { local } = createLocalSessionHost(b.ctx, b.ctx.sessions)
    return { local, generation, allocateBlank, connectLocalBlank, localList }
  }

  it('delegates ordinary local opens to the allocator without adopting the first cached blank', async () => {
    const b = await localHost()
    const signal = new AbortController().signal
    await expect(b.local.connectBlank(request, signal)).resolves.toEqual({ sessionId: 'B' })
    expect(b.allocateBlank).toHaveBeenCalledExactlyOnceWith(request, signal)
    expect(b.connectLocalBlank).not.toHaveBeenCalled()
  })

  it('reuses a known local route only for New and leaves authorization to the live allocator', async () => {
    const b = await localHost()
    const signal = new AbortController().signal
    await b.local.readWorkspaces(signal)
    const read = vi.spyOn(b.local, 'readWorkspaces')
    b.allocateBlank.mockRejectedValueOnce(new Error('access revoked'))
    await expect(b.local.connectBlank(request, signal)).rejects.toThrow('access revoked')
    expect(read).not.toHaveBeenCalled()
    expect(b.allocateBlank).toHaveBeenCalledOnce()
    await expect(b.local.connectBlank({ ...request, resumeSessionId: sid('A') }, signal)).resolves.toEqual({ sessionId: 'A' })
    expect(read).toHaveBeenCalledOnce()
    await expect(b.local.connectBlank({ ...request, workspaceId: workspace('unknown', []).workspaceId }, signal)).rejects.toThrow()
    expect(read).toHaveBeenCalledTimes(2)
    expect(b.allocateBlank).toHaveBeenCalledOnce()
  })

  it('keeps explicit recovery exact and refuses a replacement ID', async () => {
    const b = await localHost()
    const signal = new AbortController().signal
    const restore = { ...request, resumeSessionId: sid('A') }
    await expect(b.local.connectBlank(restore, signal)).resolves.toEqual({ sessionId: 'A' })
    b.connectLocalBlank.mockResolvedValueOnce(sid('B'))
    await expect(b.local.connectBlank(restore, signal)).rejects.toThrow()
    expect(b.allocateBlank).not.toHaveBeenCalled()
  })

  it('rejects a late allocation when the connection changes, without falling back to local creation', async () => {
    const b = await localHost()
    b.allocateBlank.mockImplementationOnce(async () => {
      b.generation.set({ id: 2, host: { home: '/projects' } })
      return sid('B')
    })
    await expect(b.local.connectBlank(request, new AbortController().signal)).rejects.toThrow()
    expect(b.allocateBlank).toHaveBeenCalledOnce()
    expect(b.connectLocalBlank).not.toHaveBeenCalled()
  })

  it('joins concurrent opens and permits a same-ID retry after a lost response', async () => {
    const opens = new HostOpenAttempts()
    const signal = new AbortController().signal
    const connectBlank = vi.fn(async () => ({ sessionId: sid('B') })).mockRejectedValueOnce(new Error('response lost'))
    const attempt = { request, host: { connectBlank } } as unknown as SessionHostNavigationAttempt
    const first = opens.connect(attempt, signal)
    expect(opens.connect(attempt, signal)).toBe(first)
    expect(() => opens.connect({ ...attempt, request: { ...request, agentPreset: 'different' } }, signal)).toThrow()
    await expect(first).rejects.toThrow('response lost')
    await expect(opens.connect(attempt, signal)).resolves.toEqual({ sessionId: 'B' })
    expect(connectBlank).toHaveBeenCalledTimes(2)
    expect(connectBlank).toHaveBeenLastCalledWith(request, signal)
  })
})

describe('ui-workspace apply', () => {
  it('declares the services it drives', () => {
    expect(inject).toEqual(['contextMenus',
      'slots', 'sessions', 'workspaces', 'locale', 'remote', 'remote.directoryPicker', 'layout', 'shortcuts', 'remoteAccess',
      'uiSession', 'uiSession.sessionStatus',
    ])
  })

  it('keeps legacy navigation usable and mounts explicit Host RPCs only in their own fiber', async () => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    const fiber = b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 }))
    await fiber.await()
    expect(typeof b.ctx.uiWorkspace.connectWorkspace).toBe('function')
    expect(b.ctx.get('sessionHosts')).toBeUndefined()

    const generation = createSnapshotStore<ConnectionGeneration | undefined>({ id: 1, host: { home: '/projects' } })
    const state = createSnapshotStore<ConnectionState | undefined>('connected')
    b.ctx.provide('connection', { generation, state } as never)
    const baseline: WorkspaceBaseline = {
      items: [workspace('w1', [])], archivedSessionIds: [], pinnedSessionIds: [],
    }
    const frames = async function* () { yield { type: 'baseline' as const, value: baseline } }
    const followLocal = vi.fn<ClientRemote['workspace']['followLocal']>(
      () => frames() as unknown as ReturnType<ClientRemote['workspace']['followLocal']>,
    )
    const follow = vi.fn()
    const provide = await b.ctx.plugin((scope) => {
      const faces = {
        workspace: { followLocal, follow }, session: { localList: async () => ({ ok: true, value: { items: [] } }) },
        agentPresets: {}, models: {}, permissionPresets: {},
      }
      Object.assign(b.remote, faces)
      for (const [name, face] of Object.entries(faces)) {
        scope.provide(`remote.${name}`, face)
      }
    }).await()

    await vi.waitFor(() => { expect(b.ctx.get('sessionHosts')).toBeDefined() })
    const registry = b.ctx.get('sessionHosts')
    if (registry === undefined) throw new Error('explicit Host capability is not active')
    const signal = new AbortController().signal
    // Ignore the independent connection-ready refresh when checking this explicit read.
    followLocal.mockClear()
    await expect(registry.local.readWorkspaces(signal)).resolves.toEqual(baseline)
    expect(followLocal).toHaveBeenCalledExactlyOnceWith(signal)
    expect(follow).not.toHaveBeenCalled()
    await provide.dispose()
    await vi.waitFor(() => { expect(b.ctx.get('sessionHosts')).toBeUndefined() })
    expect(typeof b.ctx.uiWorkspace.connectWorkspace).toBe('function')
  })

  it('publishes the Workspace access Hook over the remoteAccess service', async () => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    const provideRoot = vi.spyOn(b.slots, 'provideRoot')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const keyed = provideRoot.mock.calls.map(([contribution]) => contribution.keyedHooks?.['workspaceAccess']).find(Boolean)
    // `useWorkspaceAccess(workspaceId, action)` reads the Workspace resource's answer; a call without an action names no source.
    expect(keyed?.('w1', 'workspace/follow')).toBe(ALLOWED)
    expect(b.accessSource).toHaveBeenCalledWith('workspace', 'w1', 'workspace/follow')
    expect(keyed?.('w1')).toBeUndefined()
    // `whenAccess` follows the same Workspace resource through the service's resource form.
    const guarded = vi.fn(() => () => {})
    expect(b.ctx.uiWorkspace.whenAccess('w1' as WorkspaceId, 'workspace/follow', guarded)).toBe(b.stopGuard)
    expect(b.whenResourceAccess).toHaveBeenCalledWith('workspace', 'w1', 'workspace/follow', guarded)
  })

  it('hangs Workspace-guarded effects on the calling plugin, so they leave when it unloads', async () => {
    const b = await bench('static')
    onTestFinished(() => b.ctx.fiber.dispose())
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const dispose = vi.fn()
    const caller = b.ctx.plugin({
      inject: ['uiWorkspace'],
      apply: (callerCtx: Context) => { callerCtx.uiWorkspace.whenAccess('w1' as WorkspaceId, 'workspace/follow', () => dispose) },
    })
    await caller.await()
    expect(dispose).not.toHaveBeenCalled()
    await caller.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('reports a default Workspace creation failure through the shared notice overlay', async () => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    b.initializeDefault.mockRejectedValueOnce(new Error('denied'))
    declare(b.slots, 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const face = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    await vi.waitFor(() => {
      expect(face.hooks.toast.getSnapshot()).toMatchObject({ kind: 'defaultWorkspaceFailed' })
    })
    face.dismissToast()
    expect(face.hooks.toast.getSnapshot()).toBeNull()
  })

  it('registers browser and pickers for declarations arriving before or after apply', async () => {
    const before = await bench()
    declare(before.slots, 'sidebar.workspaces')
    await before.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    expect(before.slots.entries('sidebar.workspaces')[0]!.component).toBe(WorkspaceBrowser)
    // Copy rides the standard locale seat: the entry declares the namespace
    // and apply registered both dictionaries.
    expect(before.slots.entries('sidebar.workspaces')[0]!.locale).toBe('workspace')
    expect(before.locale.bind('workspace')('session.new')).toBe('新会话')

    const after = await bench()
    await after.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    declare(after.slots, 'sidebar.workspaces', 'conversation.hero.workspace', 'conversation.empty.workspace', 'shell.overlay')
    await Promise.resolve()
    expect(after.slots.entries('conversation.hero.workspace')[0]!.component).toBe(WorkspacePicker)
    // The row actions follow the browser's own declaration, whenever it lands.
    expect(after.slots.entries(MENU_ITEM)).toHaveLength(0)
    expect(after.slots.entries(ROW_ACTION)).toHaveLength(2)
    expect(after.slots.entries('shell.overlay')).toHaveLength(3)
  })

  it('declares the two Session row lists and registers the shipped actions and overlay surfaces into them', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    // The menu list binds the row's open state into every entry's hook; the
    // hover-button list carries no common face.
    expect(b.slots.spec(MENU_ITEM)).toEqual({
      kind: 'list', scope: 'root', inject: { hooks: { menuOpenState: menuOpenStateFactory, shortcuts: b.ctx.shortcuts.catalog } },
    })
    expect(b.slots.spec(ROW_ACTION)).toEqual({ kind: 'list', scope: 'root' })
    expect(b.slots.spec('sidebar.workspace.row.identity')).toEqual({ kind: 'single', scope: 'root' })
    expect(b.slots.spec('sidebar.session.row.trailing')).toEqual({ kind: 'list', scope: 'root', inline: true })
    expect(b.slots.spec('sidebar.session.row.leading')).toEqual({ kind: 'list', scope: 'root', inline: true })

    const rows = (key: RowListName) => b.slots.entries(key)
      .map(registration => [registration.options.id, registration.options.order, registration.component, registration.locale])
    expect(rows(MENU_ITEM)).toEqual([])
    expect(rows(ROW_ACTION)).toEqual([
      ['archive', 100, ArchiveSessionRowButton, 'workspace'],
      ['pin', 200, PinSessionRowButton, 'workspace'],
    ])
    expect(rows('shell.overlay')).toEqual([
      ['workspace.session-rename', undefined, SessionRenameDialog, 'workspace'],
      ['workspace.session-archive', undefined, SessionArchiveConfirmDialog, 'workspace'],
      ['workspace.row-toast', undefined, RowActionToast, undefined],
    ])
    // Only archive notice entries share the browser's viewing store.
    const browser = b.slots.entries('sidebar.workspaces')[0]!
    expect(browser.store).toBeDefined()
    expect(viewInstance(b.slots)).toBe(viewInstance(b.slots))
    const rowToastEntry = entry(b.slots, 'shell.overlay', 'workspace.row-toast')
    expect(rowToastEntry.store).toBeUndefined()
    expect(b.slots.entries('workspace.toast').map(row => row.options.key)).toEqual([
      'readingFailed',
      'sessionIdCopied', 'sessionIdCopyFailed', 'pinFailed', 'unpinFailed', 'archivedNotOpenable',
      'defaultWorkspaceFailed', 'shortcutForkFailed', 'createFailed', 'draftSent', 'draftKept', 'sendCancelled', 'forkRequiresOpen', 'archived', 'stoppedAndArchived',
      'workspaceSessionsArchived', 'workspaceSessionsActive', 'workspaceSessionsArchiveFailed',
    ])
    for (const registration of b.slots.entries('workspace.toast')) {
      expect(registration.locale).toBe('workspace')
      expect(registration.store).toBe(['archived', 'stoppedAndArchived', 'workspaceSessionsArchived'].includes(String(registration.options.key)) ? browser.store : undefined)
    }
    for (const registration of [...b.slots.entries(MENU_ITEM), ...b.slots.entries(ROW_ACTION), ...b.slots.entries('shell.overlay')]) {
      if (registration === rowToastEntry) continue
      expect(registration.store).toBeUndefined()
    }
    // Each share raises its own notices inside its callbacks.
    for (const id of ['pin', 'archive']) {
      expect(faceOf(entry(b.slots, ROW_ACTION, id))).not.toHaveProperty('notify')
    }
  })

  it('marks cold Sessions silently and reports only failed writes', async () => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const action = sessionMenuActions(b.ctx)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const menu = b.ctx.contextMenus.resolve({ kind: 'session', value: { sessionId: sid('cold'), displayTitle: 'Cold' } })
    const readAction = () => menu.source.getSnapshot().find(item => item.id === 'session.read-state/mark')
    expect(readAction()?.disabled).toBe(false)
    b.status.readingReady.set(false)
    expect(readAction()?.disabled).toBe(true)
    menu.dispose()
    b.status.readingReady.set(true)
    for (const unread of [true, false]) {
      b.status.setUnread(sid('cold'), !unread)
      b.status.mark.mockResolvedValueOnce(undefined)
      action.toggleRead(sid('cold'))
      await Promise.resolve()
      expect(b.status.mark).toHaveBeenLastCalledWith(sid('cold'), unread)
      expect(toast.hooks.toast.getSnapshot()).toBeNull()
    }
    b.status.table.set(new Map())
    action.toggleRead(sid('cold'))
    await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'readingFailed' }) })
    expect(b.status.mark).toHaveBeenLastCalledWith(sid('cold'), true)
    expect(b.retain).not.toHaveBeenCalled()
    expect(b.binding).not.toHaveBeenCalled()
  })

  it.each([true, false])('copies an ID directly without loading its Session (clipboard accepted: %s)', async (accepted) => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const action = sessionMenuActions(b.ctx)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const writeText = vi.fn(async () => {
      if (!accepted) throw new Error('clipboard denied')
    })
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    // This spec has no DOM; give the fallback a document without execCommand so a refused write stays refused.
    vi.stubGlobal('document', {})
    onTestFinished(() => { vi.unstubAllGlobals() })
    await action.copySessionId(sid('cold-session'))
    expect(writeText).toHaveBeenCalledExactlyOnceWith('cold-session')
    expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: accepted ? 'sessionIdCopied' : 'sessionIdCopyFailed' })
    expect(b.retain).not.toHaveBeenCalled()
    expect(b.using).not.toHaveBeenCalled()
    expect(b.binding).not.toHaveBeenCalled()
  })

  it('publishes shortcut fork failures through the same latest-notice source as row actions', async () => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    declare(b.slots, 'shell.overlay')
    const removeBrowser = b.slots.register({
      name: 'shell.overlay', id: 'test-sidebar-owner',
      children: { 'sidebar.workspaces': { kind: 'single', scope: 'root', inject: SECTION_INJECT } },
    }, SidebarDeclarationOwner)
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    b.setSessions(sessionState([{ ...summary('source', 1), retainedBy: { mainView: 1 } }]))
    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warning.mockRestore() })
    const invoke = () => {
      const resolution = b.commands.get('session.fork')!.resolve({ region: 'page', modal: null, target: null })
      if (resolution.status !== 'handled') throw new Error('the source must be available')
      resolution.run()
    }

    browser.notifyArchivedNotOpenable()
    expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'archivedNotOpenable' })
    b.fork.mockRejectedValueOnce(new SessionForkError(
      new RemoteError('session/fork-unavailable', 'no completed turn', { sessionId: sid('source') }), sid('source'),
    ))
    invoke()
    await vi.waitFor(() => {
      expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'shortcutForkFailed', reason: 'unavailable' })
    })
    expect(b.fork).toHaveBeenCalledExactlyOnceWith({ sessionId: sid('source'), increaseTitle: true, onCreated: expect.any(Function) as (childId: SessionId) => void })
    expect(warning).not.toHaveBeenCalled()
    const unavailable = toast.hooks.toast.getSnapshot()
    b.fork.mockRejectedValueOnce(new Error('connection closed'))
    invoke()
    await vi.waitFor(() => {
      expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'shortcutForkFailed', reason: 'failed' })
    })
    expect(toast.hooks.toast.getSnapshot()).not.toBe(unavailable)
    expect(warning).toHaveBeenCalledExactlyOnceWith('session fork rejected:', expect.any(Error))
    const failure = toast.hooks.toast.getSnapshot()
    removeBrowser()
    expect(b.slots.entries('sidebar.workspaces')).toEqual([])
    expect(entry(b.slots, 'shell.overlay', 'workspace.row-toast').component).toBe(RowActionToast)
    expect(toast.hooks.toast.getSnapshot()).toBe(failure)
    browser.notifyArchivedNotOpenable()
    expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'archivedNotOpenable' })
    toast.dismissToast()
    expect(toast.hooks.toast.getSnapshot()).toBeNull()
    expect(browser).not.toHaveProperty('dismissForkError')
  })

  it('derives the pinned and archived Sets from the Workspace snapshot, rebuilt only when it changes', async () => {
    const b = await bench()
    b.setWorkspaces(workspaceState([workspace('alpha', ['one', 'two'])], [sid('two')], [sid('one')]))
    declare(b.slots, 'sidebar.workspaces')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const pin = faceOf(entry(b.slots, ROW_ACTION, 'pin')) as PinSessionInjected
    const pinButton = faceOf(entry(b.slots, ROW_ACTION, 'pin')) as PinSessionInjected
    const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
    const pinned = pin.hooks.pinned.getSnapshot()
    const archived = pin.hooks.archived.getSnapshot()
    expect(pinned).toEqual(new Set(['one']))
    expect(archived).toEqual(new Set(['two']))
    // One source per set, shared by every entry and held while the snapshot stands.
    expect(pin.hooks.pinned.getSnapshot()).toBe(pinned)
    expect(pinButton.hooks.pinned.getSnapshot()).toBe(pinned)
    expect(archive.hooks.archived.getSnapshot()).toBe(archived)
    // Subscriptions ride the Workspace Controller's list source.
    const listener = vi.fn()
    const unsubscribe = pin.hooks.pinned.subscribe(listener)
    expect(b.workspacesSubscribe).toHaveBeenCalledWith(listener)
    unsubscribe()

    b.setWorkspaces(workspaceState([workspace('alpha', ['one', 'two'])], [], [sid('one'), sid('two')]))
    expect(pin.hooks.pinned.getSnapshot()).toEqual(new Set(['one', 'two']))
    expect(pin.hooks.pinned.getSnapshot()).not.toBe(pinned)
    expect(archive.hooks.archived.getSnapshot()).toEqual(new Set())
  })

  it('pins through the navigation service, which fronts the Session in its group and the flat list of the browser view', async () => {
    const b = await bench()
    b.setWorkspaces(workspaceState([workspace('alpha', ['one', 'two', 'three'])]))
    b.setSessions(sessionState([summary('one', 3), summary('two', 2), summary('three', 1)]))
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const view = viewInstance(b.slots)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    expect(view.getSnapshot().sessionOrderByAccount).toEqual({})

    const pin = faceOf(entry(b.slots, ROW_ACTION, 'pin')) as PinSessionInjected
    pin.pinSession(sid('three'))
    expect(b.pinSession).toHaveBeenCalledWith('three')
    await vi.waitFor(() => {
      expect(view.getSnapshot().sessionOrderByAccount).toEqual({
        alpha: ['three', 'one', 'two'],
        [UNGROUPED_KEY]: [],
        [FLAT_SESSION_ORDER_KEY]: ['three', 'one', 'two'],
      })
    })
    // The saved positions lead without leaving Last updated, and a successful pin raises no notice.
    expect(view.getSnapshot().orderBy).toBe('updated')
    expect(toast.hooks.toast.getSnapshot()).toBeNull()

    // The hover button's face is the same behavior.
    const pinButton = faceOf(entry(b.slots, ROW_ACTION, 'pin')) as PinSessionInjected
    pinButton.pinSession(sid('one'))
    expect(b.pinSession).toHaveBeenLastCalledWith('one')
    await vi.waitFor(() => {
      expect(view.getSnapshot().sessionOrderByAccount.alpha).toEqual(['one', 'three', 'two'])
    })

    // Unpin leaves the saved orders as they are.
    const before = view.getSnapshot().sessionOrderByAccount
    pin.unpinSession(sid('one'))
    expect(b.unpinSession).toHaveBeenCalledWith('one')
    await settled()
    expect(view.getSnapshot().sessionOrderByAccount).toBe(before)
    expect(toast.hooks.toast.getSnapshot()).toBeNull()
  })

  it('raises the pin and unpin failure notices and writes no order', async () => {
    const b = await bench()
    b.setWorkspaces(workspaceState([workspace('alpha', ['one'])]))
    b.setSessions(sessionState([summary('one', 1)]))
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const view = viewInstance(b.slots)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const pin = faceOf(entry(b.slots, ROW_ACTION, 'pin')) as PinSessionInjected

    b.pinSession.mockRejectedValueOnce(new Error('pin wire down'))
    pin.pinSession(sid('one'))
    await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'pinFailed', seq: 1 }) })
    b.unpinSession.mockRejectedValueOnce(new Error('unpin wire down'))
    pin.unpinSession(sid('one'))
    await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'unpinFailed', seq: 2 }) })
    expect(view.getSnapshot().sessionOrderByAccount).toEqual({})
  })

  it('archives through the navigation service and raises the archived notice; Host rejections are console diagnostics', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const archiveSession = vi.spyOn(b.ctx.uiWorkspace, 'archiveSession').mockResolvedValue(undefined)
    const unarchiveSession = vi.spyOn(b.ctx.uiWorkspace, 'unarchiveSession').mockResolvedValue(undefined)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected

    archive.archiveSession(sid('one'))
    expect(archiveSession).toHaveBeenCalledWith('one')
    await vi.waitFor(() => {
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archived', sessionId: 'one', seq: 1 })
    })
    // The menu row's face is the same behavior; a restore raises no notice.
    const archiveRow = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
    archiveRow.unarchiveSession(sid('one'))
    expect(unarchiveSession).toHaveBeenCalledWith('one')
    await settled()
    expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archived', sessionId: 'one', seq: 1 })

    const archiveRejection = new Error('archive exploded')
    const unarchiveRejection = new Error('unarchive exploded')
    archiveSession.mockRejectedValueOnce(archiveRejection)
    unarchiveSession.mockRejectedValueOnce(unarchiveRejection)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      archive.archiveSession(sid('two'))
      await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('session archive rejected:', archiveRejection) })
      archive.unarchiveSession(sid('two'))
      await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('session unarchive rejected:', unarchiveRejection) })
    } finally {
      warn.mockRestore()
    }
    // A rejected archive raises no notice.
    expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archived', sessionId: 'one', seq: 1 })
  })

  it('turns the Host\'s running-work refusal into the stop-and-archive confirmation, which archives with stopActivity', async () => {
    const b = await bench()
    b.setSessions(sessionState([{ ...summary('busy', 3), displayTitle: 'Busy session' }]))
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const activity = [{ kind: 'turn' as const }, { kind: 'job' as const, items: [{ id: 'bash-1', label: 'pnpm run build' }] }]
    const refusal = Object.assign(new Error('workspace session archive failed: workspace/session-active: active'), {
      name: 'WorkspaceArchiveError',
      rpcError: new RemoteError('workspace/session-active', 'active', { sessionId: sid('busy'), activity }),
    })
    const archiveSession = vi.spyOn(b.ctx.uiWorkspace, 'archiveSession')
      .mockRejectedValueOnce(refusal)
      .mockResolvedValueOnce(undefined)
    const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
    const confirm = faceOf(entry(b.slots, 'shell.overlay', 'workspace.session-archive')) as SessionArchiveConfirmInjected
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      archive.archiveSession(sid('busy'))
      await vi.waitFor(() => {
        expect(confirm.hooks.archiveRequest.getSnapshot()).toEqual({ sessionId: 'busy', displayTitle: 'Busy session', activity })
      })
      // The refusal is a question, not a diagnostic, and nothing is archived yet.
      expect(warn).not.toHaveBeenCalled()
      expect(toast.hooks.toast.getSnapshot()).toBeNull()
      expect(archiveSession).toHaveBeenCalledWith('busy')

      // Cancelling settles the request; confirming asks the Host to stop the work.
      confirm.settleSessionArchive()
      expect(confirm.hooks.archiveRequest.getSnapshot()).toBeNull()
      await confirm.stopAndArchiveSession(sid('busy'))
      expect(archiveSession).toHaveBeenLastCalledWith('busy', { stopActivity: true })
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'stoppedAndArchived', sessionId: 'busy', seq: 1 })
    } finally {
      warn.mockRestore()
    }
  })

  it('the notice share takes the notice down, undoes an archive, and shows the archived rows', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const unarchiveSession = vi.spyOn(b.ctx.uiWorkspace, 'unarchiveSession').mockResolvedValue(undefined)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    const view = viewInstance(b.slots)

    // The browser raises the not-openable notice into the same entry, and the source notifies.
    expect(toast.hooks.toast.getSnapshot()).toBeNull()
    const noticed = vi.fn()
    const unsubscribe = toast.hooks.toast.subscribe(noticed)
    browser.notifyArchivedNotOpenable()
    expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archivedNotOpenable', seq: 1 })
    expect(noticed).toHaveBeenCalledOnce()
    toast.dismissToast()
    expect(toast.hooks.toast.getSnapshot()).toBeNull()
    unsubscribe()

    expect(view.getSnapshot().archivedFilter).toBe('default')
    const archived = b.slots.entries('workspace.toast').find(row => row.options.key === 'archived')!
    const archiveDisplay = faceOf(archived) as ArchiveToastInjected
    archiveDisplay.filterAction({ kind: 'archived', sessionId: sid('one'), seq: 1 }, b.locale.bind('workspace'), toast.dismissToast).onClick()
    expect(view.getSnapshot().archivedFilter).toBe('show')

    archiveDisplay.display({ kind: 'archived', sessionId: sid('one'), seq: 1 }, b.locale.bind('workspace'), toast.dismissToast).actions![0]!.onClick()
    expect(unarchiveSession).toHaveBeenCalledWith('one')
    // A rejected undo is a console diagnostic.
    const rejection = new Error('unarchive exploded')
    unarchiveSession.mockRejectedValueOnce(rejection)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      archiveDisplay.display({ kind: 'archived', sessionId: sid('two'), seq: 2 }, b.locale.bind('workspace'), toast.dismissToast).actions![0]!.onClick()
      await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('session unarchive rejected:', rejection) })
    } finally {
      warn.mockRestore()
    }
  })

  it('routes fork and rename through their shares, the rename dialog, and the browser face', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const unarchiveSession = vi.spyOn(b.ctx.uiWorkspace, 'unarchiveSession').mockResolvedValue(undefined)

    // Fork goes through the navigation service, which leaves the child unselected.
    const forkSession = vi.spyOn(b.ctx.uiWorkspace, 'forkSession')
    const fork = sessionMenuActions(b.ctx)
    using source = b.ctx.sessions.retain(sid('session'), { source: 'controllerOperation' })
    await source.ready
    b.retain.mockClear()
    fork.forkSession('session' as never)
    await forkSession.mock.results[0]!.value
    const [request] = b.fork.mock.calls[0]!
    const { onCreated, ...payload } = request
    expect(payload).toEqual({ sessionId: 'session', increaseTitle: true, allowMigration: false })
    expect(onCreated).toBeTypeOf('function')
    expect(b.retain).not.toHaveBeenCalled()
    expect(b.selectPanel).not.toHaveBeenCalled()

    // The rename row raises the request the dialog entry reads; settling clears it.
    const rename = sessionMenuActions(b.ctx)
    const dialog = faceOf(entry(b.slots, 'shell.overlay', 'workspace.session-rename')) as SessionRenameDialogInjected
    expect(dialog.hooks.renameRequest.getSnapshot()).toBeNull()
    const requested = vi.fn()
    const unsubscribeRequest = dialog.hooks.renameRequest.subscribe(requested)
    rename.requestSessionRename('session' as never, 'Old title')
    expect(dialog.hooks.renameRequest.getSnapshot()).toEqual({ sessionId: 'session', currentTitle: 'Old title' })
    expect(requested).toHaveBeenCalled()
    unsubscribeRequest()
    dialog.settleSessionRename()
    expect(dialog.hooks.renameRequest.getSnapshot()).toBeNull()
    // The dialog's rename hop reaches the Session face and rethrows a business error.
    await dialog.renameSession('session' as never, 'renamed session')
    expect(b.using).toHaveBeenCalledWith('session', { source: 'workspaceOperation' }, expect.any(Function))
    expect(b.renameSession).toHaveBeenCalledWith('renamed session')
    b.renameSession.mockResolvedValueOnce({
      ok: false, error: new RemoteError('gateway/internal', 'title write failed', {}),
    } as never)
    await expect(dialog.renameSession('session' as never, 'again')).rejects.toThrow('title write failed')

    // The browser raises the same rename request from a title double-click,
    // restores from its search results, and carries none of the row verbs itself.
    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    browser.requestSessionRename('session' as never, 'Row title')
    expect(dialog.hooks.renameRequest.getSnapshot()).toEqual({ sessionId: 'session', currentTitle: 'Row title' })
    for (const verb of ['forkSession', 'archiveSession', 'pinSession', 'unpinSession', 'renameSession', 'undoArchive', 'showArchived']) {
      expect(browser).not.toHaveProperty(verb)
    }
    await browser.unarchiveSession('session' as never)
    expect(unarchiveSession).toHaveBeenCalledWith('session')
  })

  it.each(['absent', 'cold', 'loading', 'error', 'closed'] as const)(
    'forks a %s source without opening it locally', async (state) => {
      const b = await bench()
      onTestFinished(() => b.ctx.fiber.dispose())
      declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
      await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
      if (state !== 'absent') {
        const source = b.ctx.sessions.retain(sid('source'), { source: 'controllerOperation' })
        onTestFinished(() => { source.release() })
        await source.ready
        b.history.set({ openState: state === 'closed' ? 'open' : state, subagent: null })
        if (state === 'closed') source.release()
      }
      b.retain.mockClear()
      const fork = sessionMenuActions(b.ctx)
      const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected

      expect(() => { fork.forkSession(sid('source')) }).not.toThrow()
      await vi.waitFor(() => { expect(b.fork).toHaveBeenCalledOnce() })

      const [request] = b.fork.mock.calls[0]!
      const { onCreated, ...payload } = request
      expect(payload).toEqual({ sessionId: 'source', increaseTitle: true, allowMigration: false })
      expect(onCreated).toBeTypeOf('function')
      expect(toast.hooks.toast.getSnapshot()).toBeNull()
      expect(b.retain).not.toHaveBeenCalled()
      expect(b.selectPanel).not.toHaveBeenCalled()
    },
  )

  it('offers to open a source only after the Host refuses migration and never retries the fork', async () => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    b.fork.mockRejectedValueOnce(new SessionForkError(
      new RemoteError('session/migration-required', 'migration required', { sessionId: sid('source') }),
      sid('source'),
    ))
    const fork = sessionMenuActions(b.ctx)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected

    fork.forkSession(sid('source'))
    await vi.waitFor(() => {
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'forkRequiresOpen', sessionId: 'source', seq: 1 })
    })

    expect(b.fork).toHaveBeenCalledOnce()
    expect(b.retain).not.toHaveBeenCalled()
    expect(b.selectPanel).not.toHaveBeenCalled()
    toast.dismissToast()
    ;(faceOf(b.slots.entries('workspace.toast').find(row => row.options.key === 'forkRequiresOpen')!) as ToastDisplayInjected<'forkRequiresOpen'>)
      .display({ kind: 'forkRequiresOpen', sessionId: sid('source'), seq: 1 }, b.locale.bind('workspace'), toast.dismissToast).actions![0]!.onClick()
    expect(b.retain).toHaveBeenCalledExactlyOnceWith('source', { source: 'mainView', facets: { conversation: true } })
    expect(b.selectPanel).toHaveBeenCalledExactlyOnceWith(null)
    expect(b.fork).toHaveBeenCalledOnce()
  })

  it.each(['before the notice', 'after the notice'] as const)(
    'keeps a fork source archived %s closed when its Toast action requests opening', async (timing) => {
      const b = await bench()
      onTestFinished(() => b.ctx.fiber.dispose())
      b.setSessions(sessionState([summary('source', 1)]))
      if (timing === 'before the notice') b.setWorkspaces(workspaceState([], [sid('source')]))
      declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
      await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
      b.fork.mockRejectedValueOnce(new SessionForkError(
        new RemoteError('session/migration-required', 'migration required', { sessionId: sid('source') }),
        sid('source'),
      ))
      const fork = sessionMenuActions(b.ctx)
      const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
      fork.forkSession(sid('source'))
      await vi.waitFor(() => {
        expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'forkRequiresOpen', sessionId: 'source', seq: 1 })
      })
      if (timing === 'after the notice') b.setWorkspaces(workspaceState([], [sid('source')]))

      toast.dismissToast()
      ;(faceOf(b.slots.entries('workspace.toast').find(row => row.options.key === 'forkRequiresOpen')!) as ToastDisplayInjected<'forkRequiresOpen'>)
        .display({ kind: 'forkRequiresOpen', sessionId: sid('source'), seq: 1 }, b.locale.bind('workspace'), toast.dismissToast).actions![0]!.onClick()

      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archivedNotOpenable', seq: 2 })
      expect(b.retain).not.toHaveBeenCalled()
      expect(b.fork).toHaveBeenCalledOnce()
      expect(b.selectPanel).not.toHaveBeenCalled()
    },
  )

  it('forks opened read-only subagent history without selecting its child', async () => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    using source = b.ctx.sessions.retain(sid('source'), { source: 'controllerOperation' })
    await source.ready
    b.history.set({ openState: 'open', subagent: {
      address: { parentSessionId: sid('parent'), childSessionId: sid('source'), mode: 'one-shot' },
    } })
    b.retain.mockClear()
    const fork = sessionMenuActions(b.ctx)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected

    fork.forkSession(sid('source'))
    await vi.waitFor(() => { expect(b.fork).toHaveBeenCalledOnce() })

    const [request] = b.fork.mock.calls[0]!
    const { onCreated, ...payload } = request
    expect(payload).toEqual({ sessionId: 'source', increaseTitle: true, allowMigration: false })
    expect(onCreated).toBeTypeOf('function')
    expect(toast.hooks.toast.getSnapshot()).toBeNull()
    expect(b.retain).not.toHaveBeenCalled()
    expect(b.selectPanel).not.toHaveBeenCalled()
  })

  it.each(['ordinary', 'other-remote', 'unwrapped-migration'] as const)('keeps a fork failure silent after rejection (%s)', async (kind) => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    using source = b.ctx.sessions.retain(sid('source'), { source: 'controllerOperation' })
    await source.ready
    b.retain.mockClear()
    const error = kind === 'ordinary'
      ? new Error('fork failed')
      : kind === 'other-remote'
        ? new SessionForkError(
          new RemoteError('session/fork-unavailable', 'no completed turn', { sessionId: sid('source') }),
          sid('source'),
        )
        : new RemoteError('session/migration-required', 'migration required', { sessionId: sid('source') })
    b.fork.mockRejectedValueOnce(error)
    const forkSession = vi.spyOn(b.ctx.uiWorkspace, 'forkSession')
    const fork = sessionMenuActions(b.ctx)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected

    fork.forkSession(sid('source'))
    expect(forkSession).toHaveBeenCalledOnce()
    await expect(forkSession.mock.results[0]!.value).rejects.toBe(error)

    expect(toast.hooks.toast.getSnapshot()).toBeNull()
    expect(b.fork).toHaveBeenCalledOnce()
    expect(b.retain).not.toHaveBeenCalled()
    expect(b.selectPanel).not.toHaveBeenCalled()
  })

  it('routes browser actions and picker creation to the services', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const startSession = vi.spyOn(b.ctx.uiWorkspace, 'startSession').mockImplementation(() => undefined)

    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    // The browser share delegates to the shared Session navigation action.
    browser.startSession('ws' as never)
    expect(startSession).toHaveBeenLastCalledWith('ws', undefined)
    browser.startSession()
    expect(startSession).toHaveBeenLastCalledWith(undefined, undefined)
    browser.startSession(undefined, { clearPreviousDraft: false })
    expect(startSession).toHaveBeenLastCalledWith(undefined, { clearPreviousDraft: false })
    browser.open('session' as never)
    expect(b.retain).toHaveBeenCalledWith('session', { source: 'mainView', facets: { conversation: true } })
    const signal = new AbortController().signal
    await expect(browser.searchSessions('match', signal)).resolves.toEqual({
      items: [{ sessionId: 'session', snippet: 'match' }],
      hasMore: false,
    })
    expect(b.search).toHaveBeenCalledWith('match', signal)
    expect(browser.searchResultLimit).toBe(20)
    await browser.renameWorkspace('ws' as never, 'renamed')
    expect(b.rename).toHaveBeenCalledWith('ws', 'renamed')
    await browser.createWorkspace({ path: '/tmp/browser-project' })
    expect(b.create).toHaveBeenCalledWith({ path: '/tmp/browser-project' })

    const picker = faceOf(b.slots.entries('conversation.hero.workspace')[0]!) as WorkspacePickerInjected
    await picker.createWorkspace({ path: '/tmp/project' })
    expect(b.create).toHaveBeenCalledWith({ path: '/tmp/project' })
  })

  it('declares the browser child slots and reports directory-flow occupancy per surface', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    // Registration declared the child holes (declaration = render authorization).
    expect(b.slots.spec('sidebar.workspaces.directoryFlow')).toMatchObject({ kind: 'single' })
    expect(b.slots.spec('conversation.hero.workspace.directoryFlow')).toMatchObject({ kind: 'single' })

    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    const picker = faceOf(b.slots.entries('conversation.hero.workspace')[0]!) as WorkspacePickerInjected
    expect(browser.hooks.directoryFlow.getSnapshot()).toBe(false)
    expect(browser.hooks.hostInfo.getSnapshot()).toMatchObject({ home: undefined })
    expect(picker.hooks.directoryFlow.getSnapshot()).toBe(false)
    // A flow occupant flips exactly its own surface, and the source notifies.
    const notified = vi.fn()
    const unsubscribe = browser.hooks.directoryFlow.subscribe(notified)
    const dispose = b.slots.register({ name: 'sidebar.workspaces.directoryFlow' } as never, () => null)
    expect(browser.hooks.directoryFlow.getSnapshot()).toBe(true)
    expect(picker.hooks.directoryFlow.getSnapshot()).toBe(false)
    await Promise.resolve()
    expect(notified).toHaveBeenCalled()
    dispose()
    expect(browser.hooks.directoryFlow.getSnapshot()).toBe(false)
    unsubscribe()
  })

  it('registers the reusable picker Factory and its own directory-flow hole without an outside declaration', async () => {
    const b = await bench()
    const fiber = b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 }))
    await fiber.await()
    expect(b.slots.snapshot('factory:workspace.picker')).toMatchObject([{
      type: 'factory',
      name: 'workspace.picker',
      scope: 'root',
      children: [{ type: 'slot', name: 'workspace.picker.directoryFlow', kind: 'single', scope: 'root', occupants: [] }],
    }])
    expect(b.slots.spec('workspace.picker.directoryFlow')).toEqual({ kind: 'single', scope: 'root' })
    // The hole is independent of the hero and sidebar declarations, which stay absent here.
    expect(b.slots.spec('conversation.hero.workspace.directoryFlow')).toBeUndefined()
    expect(b.slots.spec('sidebar.workspaces.directoryFlow')).toBeUndefined()
    // Registry-contribution disposal proof: the definition and its hole leave with the fiber.
    await fiber.dispose()
    expect(b.slots.snapshot('factory:workspace.picker')).toEqual([])
    expect(b.slots.spec('workspace.picker.directoryFlow')).toBeUndefined()
  })

  it('rejects the browser search callback on a Session Controller business error', async () => {
    const b = await bench()
    b.search.mockImplementationOnce(async () => ({
      ok: false,
      error: new RemoteError('gateway/internal', 'index unavailable', {}),
    }) as never)
    declare(b.slots, 'sidebar.workspaces')
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    await expect(browser.searchSessions('needle', new AbortController().signal))
      .rejects.toThrow('index unavailable')
  })

  it('unregisters every entry on teardown', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace', 'conversation.empty.workspace', 'shell.overlay')
    const fiber = b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 }))
    await fiber.await()
    expect(b.slots.entries(MENU_ITEM)).toHaveLength(0)
    expect(b.slots.entries(ROW_ACTION)).toHaveLength(2)
    expect(b.slots.entries('shell.overlay')).toHaveLength(3)
    await fiber.dispose()
    expect(b.slots.entries('sidebar.workspaces')).toHaveLength(0)
    expect(b.slots.entries('conversation.hero.workspace')).toHaveLength(0)
    // The row lists collapse with the browser declaration; the overlay list
    // (declared by the shell) keeps no ui-workspace entry behind.
    expect(b.slots.spec(MENU_ITEM)).toBeUndefined()
    expect(b.slots.entries(MENU_ITEM)).toHaveLength(0)
    expect(b.slots.entries(ROW_ACTION)).toHaveLength(0)
    expect(b.slots.entries('shell.overlay')).toHaveLength(0)
    expect(b.slots.entries('workspace.toast')).toHaveLength(0)
    expect(b.slots.snapshot('factory:workspace.toast.content')).toEqual([])
    expect(b.slots.snapshot('factory:workspace.picker')).toEqual([])
  })
})

it('keeps one archive notice for queued cleanup and replaces it on failure', async () => {
  const b = await bench()
  declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
  await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
  vi.spyOn(b.ctx.uiWorkspace, 'archiveSession').mockResolvedValue(undefined)
  const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
  const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
  b.ctx.on('workspace/archive-notice', async (_id, next) => {
    await next()
    return { text: '已归档，工作树将被清理', tone: 'success' }
  })
  archive.archiveSession(sid('one'))
  await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'archived', message: '已归档，工作树将被清理', seq: 1 }) })
  b.setWorkspaces(workspaceState([], [sid('one')]))
  b.ctx.emit('workspace/archive-followup-failed', sid('one'), '已归档，工作树清理失败')
  expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'archived', message: '已归档，工作树清理失败', tone: 'warning', seq: 2 })
  b.setWorkspaces(workspaceState([]))
  b.ctx.emit('workspace/archive-followup-failed', sid('one'), 'late failure')
  expect(toast.hooks.toast.getSnapshot()?.seq).toBe(2)
})

it('returns to the ordinary archive notice when a queued cleanup settles without acting', async () => {
  const b = await bench()
  declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
  await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
  vi.spyOn(b.ctx.uiWorkspace, 'archiveSession').mockResolvedValue(undefined)
  const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
  const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
  b.ctx.on('workspace/archive-notice', async (_id, next) => {
    await next()
    return { text: '已归档，工作树将被清理', tone: 'success' }
  })
  archive.archiveSession(sid('one'))
  await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'archived', message: '已归档，工作树将被清理', seq: 1 }) })
  b.setWorkspaces(workspaceState([], [sid('one')]))
  b.ctx.emit('workspace/archive-followup-settled', sid('one'))
  const settled = toast.hooks.toast.getSnapshot()
  expect(settled).toMatchObject({ kind: 'archived', seq: 2 })
  expect(settled).not.toHaveProperty('message')
  b.setWorkspaces(workspaceState([]))
  b.ctx.emit('workspace/archive-followup-settled', sid('one'))
  expect(toast.hooks.toast.getSnapshot()?.seq).toBe(2)
})

it('falls back to the ordinary notice when a follow-up notice provider fails', async () => {
  const b = await bench()
  declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
  await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
  vi.spyOn(b.ctx.uiWorkspace, 'archiveSession').mockResolvedValue(undefined)
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const failure = new Error('notice unavailable')
  b.ctx.on('workspace/archive-notice', () => { throw failure })
  const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
  const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
  archive.archiveSession(sid('one'))
  await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archived', sessionId: 'one', seq: 1 }) })
  expect(warning).toHaveBeenCalledWith('session archive notice unavailable:', failure)
  warning.mockRestore()
})

it('captures Workspace menu requests, rechecks mutable access, and withdraws registrations on unload', async () => {
  const b = await bench()
  b.setWorkspaces(workspaceState([workspace('alpha', [])]))
  declare(b.slots, 'sidebar.workspaces')
  const fiber = b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 }))
  await fiber.await()
  const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
  const target = { kind: 'workspace' as const, value: { workspaceId: 'alpha' as WorkspaceId, path: '/projects/alpha', displayTitle: 'Alpha' } }
  const menu = b.ctx.contextMenus.resolve(target)
  await menu.ready
  expect(menu.source.getSnapshot().map(item => item.id))
    .toEqual(['workspace.rename/rename', 'workspace.archiveAllSessions/archiveAllSessions', 'workspace.delete/delete'])
  menu.select('workspace.rename/rename')
  expect(browser.hooks.workspaceActionRequest.getSnapshot()).toEqual({ action: 'rename', workspaceId: 'alpha', displayTitle: 'Alpha', storedTitle: 'alpha' })
  browser.settleWorkspaceAction()
  const removed = b.ctx.contextMenus.resolve(target)
  await removed.ready
  b.setWorkspaces(workspaceState([]))
  removed.select('workspace.delete/delete')
  expect(browser.hooks.workspaceActionRequest.getSnapshot()).toBeNull()
  b.setWorkspaces(workspaceState([workspace('alpha', [])]))
  const denied = b.ctx.contextMenus.resolve(target)
  await denied.ready
  b.accessSource.mockReturnValueOnce(createSnapshotStore(false))
  denied.select('workspace.delete/delete')
  expect(browser.hooks.workspaceActionRequest.getSnapshot()).toBeNull()
  const deletion = b.ctx.contextMenus.resolve(target)
  await deletion.ready
  deletion.select('workspace.delete/delete')
  expect(browser.hooks.workspaceActionRequest.getSnapshot()?.action).toBe('delete')
  const pending = b.ctx.contextMenus.resolve(target)
  await pending.ready
  await fiber.dispose()
  expect(pending.source.getSnapshot()).toEqual([])
})

it('archives a Workspace\'s Sessions from its menu and reports the outcome', async () => {
  const b = await bench()
  b.setWorkspaces(workspaceState([workspace('alpha', ['one', 'two']), workspace('beta', ['old'])], [sid('old')]))
  declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
  await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 })).await()
  const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
  const archiveAll = vi.spyOn(b.ctx.uiWorkspace, 'archiveAllSessions').mockResolvedValue([sid('one'), sid('two')])
  const target = (id: string) => ({ kind: 'workspace' as const, value: { workspaceId: id as WorkspaceId, path: `/projects/${id}`, displayTitle: id } })
  const itemOf = async (id: string) => {
    const menu = b.ctx.contextMenus.resolve(target(id))
    await menu.ready
    return { menu, item: menu.source.getSnapshot().find(entry => entry.id === 'workspace.archiveAllSessions/archiveAllSessions') }
  }

  // A Workspace whose members are all archived offers the action disabled.
  expect((await itemOf('beta')).item).toMatchObject({ label: '归档所有会话', disabled: true })
  const alpha = await itemOf('alpha')
  expect(alpha.item).toMatchObject({ disabled: false })
  const announced = vi.fn()
  b.ctx.on('workspace/sessions-archived', announced)
  alpha.menu.select('workspace.archiveAllSessions/archiveAllSessions')
  expect(archiveAll).toHaveBeenCalledWith('alpha')
  await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'workspaceSessionsArchived', count: 2 }) })
  expect(announced).toHaveBeenCalledWith([sid('one'), sid('two')])
  // Nothing archived announces nothing.
  archiveAll.mockResolvedValueOnce([])
  ;(await itemOf('alpha')).menu.select('workspace.archiveAllSessions/archiveAllSessions')
  await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'workspaceSessionsArchived', count: 0 }) })
  expect(announced).toHaveBeenCalledTimes(1)

  const refusal = Object.assign(new Error('workspace session archive failed: workspace/sessions-active'), {
    name: 'WorkspaceArchiveError',
    rpcError: new RemoteError('workspace/sessions-active', 'active', {
      workspaceId: 'alpha' as WorkspaceId, sessions: [{ sessionId: sid('one'), activity: [] }, { sessionId: sid('two'), activity: [] }],
    }),
  })
  archiveAll.mockRejectedValueOnce(refusal)
  ;(await itemOf('alpha')).menu.select('workspace.archiveAllSessions/archiveAllSessions')
  await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'workspaceSessionsActive', count: 2 }) })

  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const failure = new Error('carrier lost')
  archiveAll.mockRejectedValueOnce(failure)
  ;(await itemOf('alpha')).menu.select('workspace.archiveAllSessions/archiveAllSessions')
  await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toMatchObject({ kind: 'workspaceSessionsArchiveFailed' }) })
  expect(warning).toHaveBeenCalledWith('workspace sessions archive rejected:', failure)
  const otherArchiveError = Object.assign(new Error('missing'), {
    name: 'WorkspaceArchiveError', rpcError: new RemoteError('workspace/not-found', 'gone', { workspaceId: 'alpha' as WorkspaceId }),
  })
  archiveAll.mockRejectedValueOnce(otherArchiveError)
  ;(await itemOf('alpha')).menu.select('workspace.archiveAllSessions/archiveAllSessions')
  await vi.waitFor(() => { expect(warning).toHaveBeenCalledWith('workspace sessions archive rejected:', otherArchiveError) })
  warning.mockRestore()

  // Without the endpoint grant the action is absent.
  b.accessSource.mockImplementation((_kind, _id, action) => createSnapshotStore(action !== 'workspace/archiveAllSessions'))
  expect((await itemOf('alpha')).item).toBeUndefined()
})

describe('archive resume preference assembly', () => {
  it.each([
    ['old Host omitting the field', { recentViewLimit: 0 }, true],
    ['explicit true', { recentViewLimit: 0, resumeAfterArchive: true }, true],
    ['explicit false', { recentViewLimit: 0, resumeAfterArchive: false }, false],
  ] as const)('applies the real synced config to archive return (%s)', async (_name, values, resumes) => {
    const b = await bench()
    onTestFinished(() => b.ctx.fiber.dispose())
    await b.ctx.plugin({ inject: [...inject], apply }, syncedConfig(values)).await()
    await settled()
    const work = workspace('work', ['recent', 'current'])
    b.setSessions(sessionState([summary('recent', 1), summary('current', 2)]))
    b.ctx.uiWorkspace.openSession(sid('recent'))
    b.ctx.uiWorkspace.openSession(sid('current'))
    b.setWorkspaces(workspaceState([work]))
    b.retain.mockClear()

    await b.ctx.uiWorkspace.archiveSession(sid('current'))
    await settled()

    expect(b.retain.mock.calls.map(([id]) => id)).toEqual(resumes ? [sid('recent')] : [])
    expect(b.scope(sid('current'))).toBeUndefined()
    expect(b.scope(sid('recent'))).toBe(resumes ? b.ctx : undefined)
  })
})
