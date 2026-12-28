// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { BookmarkPosition } from '../src/bookmark-types.ts'
import { createBookmarkRouter } from '../src/client/bookmarks/route.ts'

const sid = (value: string) => value as SessionId
const root = sid('root')
const child = sid('side /')
const agent = sid('agent')
const from = sid('from')
const position = (sessionId: SessionId, ownerId?: SessionId): BookmarkPosition => ({
  sessionId, seq: 1, offset: 0, key: 'row', fingerprint: 'x', variant: ownerId ? 'embedded' : 'main',
  ...ownerId ? { ownerId } : {},
})

function setup() {
  let main: SessionId | undefined = from
  let active = { id: 'old', kind: 'file', contentId: 'file' }
  let expanded = false
  let fullscreen = false
  let nav = new AbortController()
  const archived = new Set<SessionId>()
  const denied = new Set<string>()
  const rows = {
    [root]: {}, [from]: {}, [child]: { origin: 'side', parentId: root }, [agent]: { origin: 'subagent', parentId: child },
    fork: { parentId: root }, replacement: { parentId: root, origin: 'rewind' },
    cycle: { origin: 'side', parentId: sid('cycle') }, orphan: { origin: 'side' },
  }
  const address = { childSessionId: agent, parentSessionId: child, mode: 'one-shot' }
  const flush = vi.fn(() => Promise.resolve())
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: null }) },
    beginNavigation() { nav.abort(); nav = new AbortController(); return nav.signal },
  }
  const services: Record<string, object> = {
    workspaces: { list: { getSnapshot: () => ({ phase: 'ready', archivedSessionIds: [...archived] }) } },
    remoteAccess: { source: (_kind: string, id: string, action: string) => ({ getSnapshot: () => !denied.has(`${action}-${id}`) }) },
    layout, conversation: { input: {}, flushForNavigation: flush, hasDraftContent: () => true },
  }
  const unarchive = vi.fn((id: SessionId) => { archived.delete(id); return Promise.resolve() })
  const open = vi.fn((target: SessionId | typeof address) => {
    nav.abort()
    main = typeof target === 'string' ? target : target.childSessionId
  })
  const sidebar = {
    mounted: { getSnapshot: () => main }, active: () => active, openTabs: { getSnapshot: () => [{ tabId: active.id }] },
    openResource: vi.fn((contentId: string, { kind }: { kind: string }) => {
      active = { contentId, kind, id: 'new' }
      expanded = true
    }),
    isExpanded: () => expanded, toggleExpanded: () => { expanded = !expanded },
    isFullscreen: () => fullscreen, exitFullscreen: () => { fullscreen = false }, enterFullscreen: () => { fullscreen = true },
    close: vi.fn(), focus: vi.fn((id: string) => { active = { ...active, id } }),
  }
  const context = {
    sessions: { list: { getSnapshot: () => ({ byId: rows }) }, subagentAddress: (id: SessionId) => id === agent ? address : undefined },
    get: (name: string) => services[name], uiWorkspace: { unarchiveSession: unarchive, openSession: open }, sidebarRight: sidebar,
  }
  const router = createBookmarkRouter(context as never)
  const controller = new AbortController()
  const clearArchived = () => { main = undefined; nav.abort() }
  return { router, clearArchived, sidebar, open, flush, unarchive, archived, address, denied, controller, signal: controller.signal }
}

describe('bookmark routes', () => {
  it('uses only ownership edges, rejects incomplete paths and never unarchives on open', async () => {
    const { router, archived, signal, unarchive, open } = setup()
    archived.add(root)
    expect(router.status(root)).toBe('archived')
    expect(router.status(child)).toBe('ancestor')
    expect(router.status(agent)).toBe('ancestor')
    for (const key of ['fork', 'replacement']) expect(router.status(sid(key))).toBe('ok')
    for (const key of ['cycle', 'orphan', 'missing']) expect(router.status(sid(key))).toBe('unavailable')
    expect(await router.open(position(agent), signal)).toEqual({ status: 'ancestor' })
    expect(unarchive).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it('checks the whole restore path before the first change and restores only requested ancestors', async () => {
    const { router, archived, signal, unarchive, denied } = setup()
    archived.add(child).add(root).add(agent)
    denied.add(`workspace/unarchiveSession-${child}`)
    expect(await router.restore(child, signal)).toBe('denied')
    expect(unarchive).not.toHaveBeenCalled()
    denied.clear()
    expect(await router.restore(child, signal)).toBe('ok')
    expect(unarchive.mock.calls).toEqual([[root], [child]])
    expect(router.status(agent)).toBe('archived')
  })

  it('opens the local child with its direct address, then rolls back when cancelled', async () => {
    const { router, signal, open, address, controller, flush } = setup()
    const route = await router.open(position(agent), signal)
    expect(flush).toHaveBeenCalledWith(from)
    expect(open).toHaveBeenCalledWith(address)
    expect(route).toMatchObject({ status: 'ok', variant: 'main' })
    controller.abort()
    expect(router.mainId()).toBe(from)
  })

  it('reuses the saved sidebar owner and preserves an unused side conversation during rollback', async () => {
    const { router, sidebar, signal } = setup()
    const route = await router.open(position(child, root), signal)
    expect(sidebar.openResource).toHaveBeenCalledWith('dsh-resource://sidechat/session/side%20%2F', { kind: 'sidechat' })
    if (route.status !== 'ok') throw new Error(route.status)
    expect(route.variant).toBe('embedded')
    route.rollback()
    expect(sidebar.focus).toHaveBeenCalledWith('old')
    expect(sidebar.close).not.toHaveBeenCalled()
    expect(sidebar.isExpanded()).toBe(false)
    expect(router.mainId()).toBe(from)
  })

  it('uses a distinct owner and direct parent for an embedded nested subagent', async () => {
    const { router, sidebar, signal, controller } = setup()
    const route = await router.open(position(agent, root), signal)
    expect(sidebar.active().contentId).toBe('dsh-resource://subagentchat/session/agent?parent=side+%2F&mode=one-shot')
    if (route.status !== 'ok') throw new Error(route.status)
    expect(route.current()).toBe(true)
    route.commit()
    controller.abort()
    expect(router.mainId()).toBe(root)
  })

  it('does not overwrite another navigation or commit after a late archive', async () => {
    const { router, signal, archived, open } = setup()
    const route = await router.open(position(agent), signal)
    if (route.status !== 'ok') throw new Error(route.status)
    archived.add(root)
    expect(route.current()).toBe(false)
    open(sid('fork'))
    route.rollback()
    expect(router.mainId()).toBe('fork')
  })

  it('rolls back an invalidated route even after the Workspace clears the archived main view', async () => {
    const { router, signal, archived, clearArchived } = setup()
    const route = await router.open(position(root), signal)
    if (route.status !== 'ok') throw new Error(route.status)
    archived.add(root)
    clearArchived()
    expect(route.current()).toBe(false)
    route.rollback()
    expect(router.mainId()).toBe(from)
  })

  it('restores the prior fullscreen sidebar when the target is invalidated', async () => {
    const { router, sidebar, signal, archived } = setup()
    sidebar.enterFullscreen()
    const route = await router.open(position(agent), signal)
    if (route.status !== 'ok') throw new Error(route.status)
    expect(sidebar.isFullscreen()).toBe(false)
    archived.add(root)
    expect(route.current()).toBe(false)
    route.rollback()
    expect(sidebar.isFullscreen()).toBe(true)
    expect(router.mainId()).toBe(from)
  })

  it('blocks a failed save and rechecks ancestor access after saving', async () => {
    const { router, signal, flush, open, denied } = setup()
    flush.mockRejectedValueOnce(new Error('conflict'))
    expect(await router.open(position(root), signal)).toEqual({ status: 'draft' })
    flush.mockImplementationOnce(() => { denied.add('session/follow-root'); return Promise.resolve() })
    expect(await router.open(position(agent), signal)).toEqual({ status: 'denied' })
    expect(open).not.toHaveBeenCalled()
  })

  it('cancels a draft wait without opening the target', async () => {
    const { router, signal, controller, flush, open } = setup()
    flush.mockReturnValue(new Promise(() => {}))
    const pending = router.open(position(root), signal)
    controller.abort()
    expect(await pending).toEqual({ status: 'cancelled' })
    expect(open).not.toHaveBeenCalled()
  })
})
