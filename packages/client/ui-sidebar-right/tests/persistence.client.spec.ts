/** Per-Session layout recovery precedes resource-body rendering. */
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { getPane, type FloatRect, type LayoutState, type PaneId, type PaneNode, type SplitId, type TabId } from '@deepseek-ai/dsh-client-ui-dockkit/client'
import { createSidebarRightStore } from '../src/client/stores.ts'
import { createSidebarRightController } from '../src/client/service.ts'
import { SidebarRightTabRegistry } from '../src/client/tab-registry.ts'
import { pageAddress } from '../src/client/contract/seed.ts'
import { readSidebarLayout, sidebarPersistence, writeSidebarLayout } from '../src/client/persistence.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function storage() {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  })
  return values
}

const sessionId = 'first' as SessionId
const seed = () => ({ kind: 'guide', title: 'Start' })

it('restores current layout independently by Session with a fresh undo history', () => {
  storage()
  const handle = createSidebarRightStore(seed)
  const first = handle.create(sessionId)
  let file!: TabId
  first.actions.openContent(sessionId, { kind: 'text', contentId: 'file:a', title: 'a' }, (id) => { file = id })
  first.actions.splitPane(sessionId)
  let floating!: TabId
  first.actions.openContent(sessionId, { kind: 'text', contentId: 'file:b', title: 'b' }, (id) => { floating = id })
  first.actions.floatTab(sessionId, floating, { x: 20, y: 30, width: 480, height: 320 })
  const layout = first.getSnapshot().bySession[sessionId]!.layout
  const split = Object.values(layout.nodes).find(node => node.kind === 'split')!
  first.actions.resizeSplit(sessionId, split.id, [0.3, 0.7])
  first.actions.focusTab(sessionId, file)
  first.actions.setMode(sessionId, 'fullscreen')
  const second = handle.create('second')
  second.actions.open('second')
  const saved = first.getSnapshot()
  const restored = createSidebarRightStore(seed).create(sessionId)
  const recovered = { bySession: { [sessionId]: { ...saved.bySession[sessionId], history: { entries: [], cursor: 0 } } } }
  expect(restored.getSnapshot()).toEqual(recovered)
  expect(createSidebarRightStore(seed).create('second').getSnapshot()).toEqual(second.getSnapshot())
  expect(createSidebarRightStore(seed).create('new').getSnapshot()).toEqual({ bySession: {} })
  restored.actions.undo(sessionId)
  restored.actions.redo(sessionId)
  expect(restored.getSnapshot()).toEqual(recovered)
  restored.actions.setExpanded(sessionId, false)
  expect(createSidebarRightStore(seed).create(sessionId).getSnapshot().bySession[sessionId]!.layout.expanded).toBe(false)
  restored.clearPersisted()
  expect(createSidebarRightStore(seed).create(sessionId).getSnapshot()).toEqual({ bySession: {} })
  expect(createSidebarRightStore(seed).create('second').getSnapshot()).toEqual(second.getSnapshot())
})

it('keeps a fullscreen ledger page active before its plugin registers, without restoring transient content', () => {
  storage()
  const first = createSidebarRightStore(seed).create(sessionId)
  first.actions.openContent(sessionId, { kind: 'preview', contentId: 'sidebar://preview/content/tmp', title: 'Transient' }, () => {})
  let ledger!: TabId
  first.actions.openContent(sessionId, { kind: 'dsh-ledger', contentId: 'sidebar://dsh-ledger', title: '任务台账' }, (id) => { ledger = id })
  first.actions.setMode(sessionId, 'fullscreen')
  const layout = createSidebarRightStore(seed).create(sessionId).getSnapshot().bySession[sessionId]!.layout
  expect(layout).toMatchObject({ expanded: true, mode: 'fullscreen' })
  expect(layout.nodes[layout.activePaneId]).toMatchObject({ activeTabId: ledger, tabs: [ledger] })
  expect(layout.tabs[ledger]).toMatchObject({ kind: 'dsh-ledger', contentId: 'sidebar://dsh-ledger' })
})

it('removes transient occurrences from docked and floating layouts before restoring a Session', () => {
  storage()
  const first = createSidebarRightStore(seed).create(sessionId)
  const open = (contentId: string, destination: 'sidebar' | 'float') => {
    first.actions.openContent(sessionId, { kind: 'preview', contentId, title: contentId, destination }, () => {})
  }
  open('sidebar://preview', 'sidebar')
  open('sidebar://preview/content/summary', 'sidebar')
  open('sidebar://preview/content/diagram', 'float')
  const restored = createSidebarRightStore(seed).create(sessionId).getSnapshot().bySession[sessionId]!.layout
  expect(Object.values(restored.tabs).map(tab => tab.contentId)).toEqual(['sidebar://preview'])
  expect(restored.floats).toEqual([])
  expect(restored.expanded).toBe(true)
  const active = restored.nodes[restored.activePaneId]
  expect(active?.kind === 'pane' && active.activeTabId).toBe(Object.values(restored.tabs)[0]!.id)
})

it('collapses a restored sidebar whose only tab was transient', () => {
  storage()
  const first = createSidebarRightStore(seed).create(sessionId)
  first.actions.openContent(sessionId, { kind: 'preview', contentId: 'sidebar://preview/content/1', title: 'Summary', destination: 'sidebar' }, () => {})
  first.actions.setMode(sessionId, 'fullscreen')
  const restored = createSidebarRightStore(seed).create(sessionId).getSnapshot().bySession[sessionId]!
  expect(restored.layout).toMatchObject({ expanded: false, mode: 'push', tabs: {}, floats: [] })
  expect(restored.history.entries).toHaveLength(0)
})

const legacyBookmarks = () => ({ kind: 'bookmarks', contentId: pageAddress('bookmarks'), title: 'Bookmarks' })

const paneId = (value: string): PaneId => brandString<PaneId>(value)
const tabId = (value: string): TabId => brandString<TabId>(value)

function saveRawLayout(session: string, layout: unknown, minted = 50): void {
  const saved = { bySession: { [session]: { minted, layout } } }
  localStorage.setItem(`${sidebarPersistence}.${session}`, JSON.stringify(saved))
}

function dockPane(id: string, tabs: string[], activeTabId?: string): PaneNode {
  return { kind: 'pane', id: paneId(id), host: 'dock', tabs: tabs.map(tabId), activeTabId: activeTabId === undefined ? undefined : tabId(activeTabId), rect: undefined }
}

function floatPane(id: string, tab: string, rect: FloatRect): PaneNode {
  return { kind: 'pane', id: paneId(id), host: 'float', tabs: [tabId(tab)], activeTabId: tabId(tab), rect }
}

it('removes legacy bookmarks page tabs while preserving neighbouring, unknown-plugin and floating tabs', () => {
  storage()
  const first = createSidebarRightStore(seed).create(sessionId)
  const openTab = (kind: string, contentId = pageAddress(kind), destination?: 'sidebar' | 'float') => {
    let id!: TabId
    first.actions.openContent(sessionId, {
      kind, contentId, title: kind, ...destination === undefined ? {} : { destination },
    }, (opened) => { id = opened })
    return id
  }
  const terminal = openTab('terminal')
  const rootBookmark = openTab('bookmarks')
  const floatedBookmark = openTab('bookmarks', pageAddress('bookmarks'), 'float')
  const unknownFloat = openTab('unknown-plugin', pageAddress('unknown-plugin'), 'float')
  const similarKind = openTab('bookmarks-like')
  const customAddress = openTab('bookmarks', `${pageAddress('bookmarks')}/instance-1`)
  const otherKindSameAddress = openTab('plugin-bookmarks', pageAddress('bookmarks'))
  let splitPaneId: PaneId | undefined
  first.actions.splitPane(sessionId, undefined, (id) => { splitPaneId = id })
  if (splitPaneId === undefined) throw new Error('expected a split pane id')
  const splitSeed = getPane(first.getSnapshot().bySession[sessionId]!.layout, splitPaneId)
  const splitBookmark = openTab('bookmarks')
  let transientPreview!: TabId
  first.actions.openContent(sessionId, { kind: 'bookmarks', contentId: `${pageAddress('bookmarks')}/content/preview`, title: 'Preview' }, (id) => { transientPreview = id })

  const restoredSurface = createSidebarRightStore(seed).create(sessionId).getSnapshot().bySession[sessionId]!
  const restored = restoredSurface.layout
  expect(restoredSurface.history.entries).toHaveLength(0)
  expect(restored.tabs[rootBookmark]).toBeUndefined()
  expect(restored.tabs[floatedBookmark]).toBeUndefined()
  expect(restored.tabs[splitBookmark]).toBeUndefined()
  expect(restored.tabs[transientPreview]).toBeUndefined()
  expect(Object.values(restored.tabs).map(tab => tab.id).sort()).toEqual(
    [terminal, unknownFloat, similarKind, customAddress, otherKindSameAddress, ...splitSeed.tabs].map(String).sort(),
  )
  expect(Object.values(restored.nodes).some(node => node.kind === 'pane' && node.tabs.includes(floatedBookmark))).toBe(false)
  expect(restored.floats).toHaveLength(1)
  const unknownFloatId = restored.floats[0]
  const unknownFloatPane = unknownFloatId === undefined ? undefined : restored.nodes[unknownFloatId]
  expect(unknownFloatPane).toMatchObject({ host: 'float', tabs: [unknownFloat] })
  expect(restored.expanded).toBe(true)
  expect(restored.nodes[restored.activePaneId]).toMatchObject({ kind: 'pane', host: 'dock' })
  for (const node of Object.values(restored.nodes)) {
    if (node.kind !== 'pane') continue
    expect(node.tabs).toContain(node.activeTabId)
  }
  const activePane = restored.nodes[restored.activePaneId]
  if (activePane?.kind !== 'pane' || activePane.activeTabId === undefined) throw new Error('expected an active docked tab')
  expect(activePane.tabs).toContain(activePane.activeTabId)

  expect(readSidebarLayout(sessionId)).toEqual(restoredSurface)
  writeSidebarLayout(sessionId, restoredSurface)
  expect(readSidebarLayout(sessionId)).toEqual(restoredSurface)
})

it('falls back to a valid active tab and pane when legacy bookmarks held focus in a split', () => {
  storage()
  const terminalTab = { id: tabId('tab2'), kind: 'terminal', contentId: pageAddress('terminal'), title: 'Terminal' }
  const bookmarkTab = { id: tabId('tab3'), ...legacyBookmarks() }
  const layout: LayoutState = {
    nodes: {
      [paneId('pane1')]: dockPane('pane1', ['tab2'], 'tab2'),
      [paneId('pane4')]: dockPane('pane4', ['tab3'], 'tab3'),
      [brandString<SplitId>('split5')]: {
        kind: 'split', id: brandString<SplitId>('split5'), axis: 'row',
        children: [paneId('pane1'), paneId('pane4')], sizes: [0.4, 0.6],
      },
    },
    tabs: { [terminalTab.id]: terminalTab, [bookmarkTab.id]: bookmarkTab },
    rootId: brandString<SplitId>('split5'),
    floats: [],
    activePaneId: paneId('pane4'),
    expanded: true,
    mode: 'fullscreen',
  }
  saveRawLayout(sessionId, layout, 10)

  const restoredSurface = createSidebarRightStore(seed).create(sessionId).getSnapshot().bySession[sessionId]!
  const restored = restoredSurface.layout
  expect(restored.nodes[paneId('pane4')]).toBeUndefined()
  expect(restored.nodes[brandString<SplitId>('split5')]).toBeUndefined()
  expect(restored).toMatchObject({ rootId: 'pane1', activePaneId: 'pane1', expanded: true, mode: 'fullscreen' })
  expect(restored.nodes[paneId('pane1')]).toMatchObject({ kind: 'pane', host: 'dock', tabs: ['tab2'], activeTabId: 'tab2' })
  expect(Object.values(restored.tabs)).toEqual([terminalTab])
})

it('selects a surviving neighbour tab when an active legacy bookmarks tab shares its pane', () => {
  storage()
  const firstBookmark = { id: tabId('tab900'), ...legacyBookmarks() }
  const lastBookmark = { id: tabId('tab901'), ...legacyBookmarks() }
  const terminalTab = { id: tabId('tab2'), kind: 'terminal', contentId: pageAddress('terminal'), title: 'Terminal' }
  const layout: LayoutState = {
    nodes: { [paneId('pane1')]: dockPane('pane1', ['tab900', 'tab2', 'tab901'], 'tab901') },
    tabs: { [firstBookmark.id]: firstBookmark, [terminalTab.id]: terminalTab, [lastBookmark.id]: lastBookmark },
    rootId: paneId('pane1'),
    floats: [],
    activePaneId: paneId('pane1'),
    expanded: true,
    mode: 'push',
  }
  saveRawLayout(sessionId, layout, 901)
  const restored = createSidebarRightStore(seed).create(sessionId).getSnapshot().bySession[sessionId]!.layout
  expect(Object.keys(restored.tabs)).toEqual(['tab2'])
  expect(restored.nodes[paneId('pane1')]).toMatchObject({ tabs: ['tab2'], activeTabId: 'tab2' })
  expect(restored.activePaneId).toBe(paneId('pane1'))
})

it('collapses legacy bookmarks-only layouts in docked, fullscreen and floating-only combinations without reseeding', () => {
  storage()
  const session = 'only-bookmarks'
  const bookmark = { id: tabId('tab2'), ...legacyBookmarks() }
  const scenarios: { layout: LayoutState }[] = [
    {
      layout: {
        nodes: { [paneId('pane1')]: dockPane('pane1', ['tab2'], 'tab2') },
        tabs: { [bookmark.id]: bookmark },
        rootId: paneId('pane1'), floats: [], activePaneId: paneId('pane1'), expanded: true, mode: 'fullscreen',
      },
    },
    {
      layout: {
        nodes: {
          [paneId('pane1')]: dockPane('pane1', []),
          [paneId('float3')]: floatPane('float3', 'tab2', { x: 20, y: 30, width: 400, height: 300 }),
        },
        tabs: { [bookmark.id]: bookmark },
        rootId: paneId('pane1'), floats: [paneId('float3')], activePaneId: paneId('float3'), expanded: true, mode: 'fullscreen',
      },
    },
  ]
  for (const [index, scenario] of scenarios.entries()) {
    const scope = `${session}-${index}`
    saveRawLayout(scope, scenario.layout, 7)
    let previous: ReturnType<typeof readSidebarLayout>
    for (let round = 0; round < 2; round++) {
      const restored = createSidebarRightStore(seed).create(scope).getSnapshot().bySession[scope]!
      expect(restored).toMatchObject({ history: { entries: [], cursor: 0 }, minted: 7 })
      expect(restored.layout).toMatchObject({ expanded: false, mode: 'push', tabs: {}, floats: [] })
      expect(Object.values(restored.layout.nodes)).toHaveLength(1)
      expect(getPane(restored.layout, restored.layout.rootId).tabs).toEqual([])
      expect(getPane(restored.layout, restored.layout.rootId).activeTabId).toBeUndefined()
      expect(getPane(restored.layout, restored.layout.activePaneId).host).toBe('dock')
      if (previous !== undefined) expect(restored).toEqual(previous)
      previous = restored
      writeSidebarLayout(scope, restored)
    }
  }
})

it('keeps layouts without legacy bookmarks page tabs unchanged', () => {
  storage()
  const first = createSidebarRightStore(seed).create(sessionId)
  first.actions.openContent(sessionId, { kind: 'bookmarks', contentId: `${pageAddress('bookmarks')}/custom`, title: 'Custom' }, () => {})
  first.actions.openContent(sessionId, { kind: 'plugin-bookmarks', contentId: pageAddress('bookmarks'), title: 'Plugin' }, () => {})
  const before = readSidebarLayout(sessionId)
  const after = readSidebarLayout(sessionId)
  expect(after).toBeDefined()
  expect(after).toEqual(before)
  expect(Object.values(after?.layout.tabs ?? {}).map(tab => tab.kind).sort()).toEqual(['bookmarks', 'plugin-bookmarks'])
})

it('pins restored records during adoption before the first render or store mutation', async () => {
  storage()
  const first = createSidebarRightStore(seed).create(sessionId)
  let file!: TabId
  const address = 'dsh-resource://file/session/first/a.txt'
  first.actions.openContent(sessionId, { kind: 'text', contentId: address, title: 'a' }, (id) => { file = id })
  const ctx = new Context()
  const pin = vi.fn()
  const { controller, adopt } = createSidebarRightController(new SidebarRightTabRegistry(ctx), pin, {
    autoFullscreen: () => false,
    openWithFocus: (_sessionId, open) => { open() },
    closeWithFocus: (_sessionId, _paneId, close) => { close() },
  })
  expect(controller.tabsIn(sessionId)).toEqual([])
  const restored = createSidebarRightStore(seed).create(sessionId)
  const release = adopt(sessionId, restored)
  try {
    const occurrence = controller.tabDomain.occurrence(sessionId, { id: file })
    expect(controller.tabsIn(sessionId)).toEqual([{ id: file, kind: 'text', contentId: address, title: 'a' }])
    expect(pin).toHaveBeenCalledWith(address, occurrence.signal)
    expect(occurrence.navigation.getSnapshot().address).toBe(address)
    restored.actions.closeTab(sessionId, file)
    expect(occurrence.signal.aborted).toBe(true)
  } finally {
    release()
    controller.tabDomain.dispose()
    await ctx.fiber.dispose()
  }
})

it('starts from an empty layout when stored JSON is corrupt and keeps working when storage rejects writes', () => {
  const values = storage()
  values.set(`dsh.sidebar-right.v1.${sessionId}`, '{broken')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const instance = createSidebarRightStore(seed).create(sessionId)
  expect(instance.getSnapshot()).toEqual({ bySession: {} })
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Storage full') })
  instance.actions.setExpanded(sessionId, true)
  expect(instance.getSnapshot().bySession[sessionId]!.layout.expanded).toBe(true)
})
