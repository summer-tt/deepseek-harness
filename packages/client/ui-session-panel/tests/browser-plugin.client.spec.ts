// @vitest-environment jsdom
/**
 * ui-session-panel plugin halves: the browser entry's dictionaries, fold
 * control Factory, header toggle, panel, Environment section, and project row
 * against the real SlotRegistry, the inject faces those entries receive, the
 * unified section roster projection, the `sessionPanelActivities` service and both
 * the panel activity lists and Session island it derives, fiber teardown
 * removing every contribution (HMR safety), and the inert node entry.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { StaticUiResponsive, stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ShortcutRegistry } from '../../shortcuts/src/client/registry.ts'
import { apply, inject } from '../src/client/index.ts'
import {
  SessionPanelActivityHub,
  type SessionPanelActivity, type SessionPanelActivityItem, type SessionPanelActivityItemStatus,
} from '../src/client/activities.ts'
import { islandSource } from '../src/client/island.ts'
import type { ProjectRowInjected, SessionPanelInjected, SessionPanelToggleInjected } from '../src/client/slots.ts'
import { apply as applyNode } from '../src/index.ts'

const SID = 'session-1' as SessionId
const commandId = 'session.panel.toggle'

/**
 * An activity source the test drives: `publish` reports one activity per given
 * status for a Session the service observes, `publishRows` publishes arbitrary
 * rich rows, and `released` records each Session whose reports ended.
 */
function activityFixture(id: string, over: Partial<SessionPanelActivity> = {}) {
  const stores = new Map<SessionId, ReturnType<typeof createSnapshotStore<readonly SessionPanelActivityItem[]>>>()
  const released = vi.fn<(sessionId: SessionId) => void>()
  const storeOf = (sessionId: SessionId) => {
    let store = stores.get(sessionId)
    if (store === undefined) {
      store = createSnapshotStore<readonly SessionPanelActivityItem[]>([])
      stores.set(sessionId, store)
    }
    return store
  }
  const observe = vi.fn<SessionPanelActivity['observe']>((sessionId) => {
    const store = storeOf(sessionId)
    return {
      getSnapshot: () => store.getSnapshot(),
      subscribe: (listener) => {
        const off = store.subscribe(listener)
        return () => {
          off()
          released(sessionId)
        }
      },
    }
  })
  return {
    activity: { id, title: () => id, observe, ...over } satisfies SessionPanelActivity,
    released,
    publish: (sessionId: SessionId, ...statuses: SessionPanelActivityItemStatus[]): void => {
      storeOf(sessionId).set(statuses.map((status, index) => ({ id: `${id}-${index}`, status, text: `${id} ${index}` })))
    },
    publishItems: (sessionId: SessionId, items: readonly SessionPanelActivityItem[]): void => {
      storeOf(sessionId).set(items)
    },
  }
}

/** Let the registry's batched ledger notifications reach the plugin's subscriptions. */
const flush = (): Promise<void> => new Promise((resolve) => { queueMicrotask(() => { queueMicrotask(resolve) }) })

afterEach(() => {
  document.body.replaceChildren()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Boot the browser half over a real slot tree that declares the header utilities and the Chat aside. */
async function bench(registry = new ShortcutRegistry('web', 'linux')) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const current = createSnapshotStore<{ key: SessionId | undefined }>({ key: SID })
  const panelInfo = createSnapshotStore<{ activePanelId: string | null }>({ activePanelId: null })
  ctx.provide('shortcuts', registry)
  ctx.provide('uiSession', { adapter: { current } })
  ctx.provide('layout', { panelInfo })
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      'conversation.chat.aside': { kind: 'single', scope: 'session' },
    },
  } as never, () => null)
  const host = { home: '/Users/me', isLoopback: true }
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false } as never)
  ctx.provide('remote', { $on: () => () => {}, $host: host } as never)
  ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  await ctx.plugin(StaticUiResponsive).await()
  ctx.locale.setLocale('zh')
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, fiber, host, registry, current, panelInfo }
}

/** Inject face of one registration, called for the test Session. */
function faceOf(ctx: Context, slot: string, id: string | undefined): unknown {
  const entry = ctx.slots.entries(slot as never).find(candidate => candidate.options.id === id)
  const face = entry?.inject as ((sessionId: SessionId) => unknown) | undefined
  if (face === undefined) throw new Error(`${slot} entry ${id ?? '(single)'} registered no inject face`)
  return face(SID)
}

type PreparedPanelToggle = undefined
  | { readonly status: 'blocked'; readonly reason: string }
  | { readonly status: 'handled'; readonly run: () => void }

interface SessionPanelNavigation {
  prepareToggle(target: Element | null): PreparedPanelToggle
}

const unavailableReason = {
  zh: '切换到「对话」视图后可显示会话面板',
  en: 'Switch to the Chat view to show the session panel',
}

function navigationOf(ctx: Context): SessionPanelNavigation {
  const service = ctx.get('sessionPanelNavigation')
  if (service === undefined) throw new Error('expected sessionPanelNavigation')
  return service
}

function panelOf(ctx: Context): SessionPanelInjected {
  return faceOf(ctx, 'conversation.chat.aside', undefined) as SessionPanelInjected
}

function visibilityOf(ctx: Context): ReturnType<SessionPanelInjected['hooks']['visibility']['getSnapshot']> {
  return panelOf(ctx).hooks.visibility.getSnapshot()
}

function attachProbe(ctx: Context, sessionId: SessionId = SID, probe = 'main') {
  const panel = panelOf(ctx)
  const attach = panel.createProbeRef(sessionId, probe)
  attach(document.createElement('span'))
  return { panel, attach }
}

function stubRoom(width: number): void {
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly report: ResizeObserverCallback) {}
    observe(target: Element) { this.report([{ target, contentRect: { width } } as ResizeObserverEntry], this) }
    unobserve() {}
    disconnect() {}
  })
}

function handledRun(prepared: PreparedPanelToggle): () => void {
  expect(prepared).toMatchObject({ status: 'handled' })
  if (prepared?.status !== 'handled') throw new Error('expected handled panel toggle')
  return prepared.run
}

describe('Session panel keyboard command ownership', () => {
  it('leaves session.panel.toggle unregistered for its consumer and never removes the consumer command', async () => {
    const registry = new ShortcutRegistry('web', 'linux')
    const { ctx, fiber } = await bench(registry)
    attachProbe(ctx)
    const toggle = faceOf(ctx, 'conversation.session.header.utilities', 'session-panel') as SessionPanelToggleInjected
    expect(toggle.hooks.shortcuts).toBe(registry.catalog)
    const row = () => registry.catalog.getSnapshot().find(entry => entry.id === commandId)
    expect(row()).toBeUndefined()
    const gesture = { code: 'BracketRight', control: true, alt: true, shift: false, meta: false,
      repeat: false, composing: false, defaultPrevented: false }
    const consume = vi.fn()
    expect(registry.dispatch(gesture, { source: 'keyboard', region: 'page', modal: null, target: document.body }, consume).status).toBe('pass')
    expect(consume).not.toHaveBeenCalled()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: null })

    const navigation = navigationOf(ctx)
    const dispose = registry.register({
      id: commandId as ShortcutCommandId,
      label: () => 'Toggle session panel',
      aliases: [],
      defaults: { 'web:linux': { code: 'BracketRight', modifiers: ['primary', 'alt'] } },
      regions: ['page', 'editable'],
      modals: [],
      dispatch: 'local',
      resolve: ({ target }) => navigation.prepareToggle(target) ?? { status: 'pass' },
    })
    expect(row()).toMatchObject({ label: 'Toggle session panel', dispatch: 'local' })
    expect(registry.dispatch(gesture, { source: 'keyboard', region: 'page', modal: null, target: document.body }, consume).status).toBe('handled')
    expect(consume).toHaveBeenCalledOnce()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: SID })

    await fiber.dispose()
    expect(row()).toBeDefined()
    dispose()
    expect(row()).toBeUndefined()
  })
})

describe('sessionPanelNavigation.prepareToggle', () => {
  it('flips the docking preference through the same state as the header toggle', async () => {
    stubRoom(1)
    const { ctx } = await bench()
    attachProbe(ctx)
    const navigation = navigationOf(ctx)
    handledRun(navigation.prepareToggle(document.body))()
    expect(visibilityOf(ctx)).toEqual({ pinned: false, overlay: null })
    const toggle = faceOf(ctx, 'conversation.session.header.utilities', 'session-panel') as SessionPanelToggleInjected
    toggle.toggle(SID)
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: null })
    handledRun(navigation.prepareToggle(document.body))()
    expect(visibilityOf(ctx)).toEqual({ pinned: false, overlay: null })
  })

  it('opens and closes the captured Session overlay when the Chat has no room to dock', async () => {
    const { ctx } = await bench()
    attachProbe(ctx)
    const navigation = navigationOf(ctx)
    handledRun(navigation.prepareToggle(null))()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: SID })
    handledRun(navigation.prepareToggle(document.body))()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: null })
  })

  it('reports the localized unavailable reason while no Chat View shows the Session', async () => {
    const { ctx } = await bench()
    const navigation = navigationOf(ctx)
    expect(navigation.prepareToggle(document.body)).toEqual({ status: 'blocked', reason: unavailableReason.zh })
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: null })
    ctx.locale.setLocale('en')
    expect(navigation.prepareToggle(document.body)).toEqual({ status: 'blocked', reason: unavailableReason.en })
    const { attach } = attachProbe(ctx)
    expect(navigation.prepareToggle(document.body)).toMatchObject({ status: 'handled' })
    attach(null)
    expect(navigation.prepareToggle(document.body)).toEqual({ status: 'blocked', reason: unavailableReason.en })
  })

  it('follows the current main Session and skips absent Sessions and other main panels', async () => {
    const { ctx, current, panelInfo } = await bench()
    const navigation = navigationOf(ctx)
    const other = 'session-2' as SessionId
    attachProbe(ctx, other, 'other')
    current.set({ key: other })
    handledRun(navigation.prepareToggle(document.body))()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: other })
    panelInfo.set({ activePanelId: 'settings' })
    expect(navigation.prepareToggle(document.body)).toBeUndefined()
    panelInfo.set({ activePanelId: null })
    current.set({ key: undefined })
    expect(navigation.prepareToggle(document.body)).toBeUndefined()
    current.set({ key: SID })
    panelInfo.set({ activePanelId: 'settings' })
    expect(navigation.prepareToggle(document.body)).toBeUndefined()
  })

  it('accepts the main composer and page targets while protecting editing targets and protected views', async () => {
    const { ctx } = await bench()
    const { attach } = attachProbe(ctx)
    const navigation = navigationOf(ctx)
    document.body.innerHTML = `
      <div data-conversation-content data-conversation-variant="main"><div data-composer-input contenteditable="true"></div></div>
      <div data-conversation-variant="embedded"><div data-composer-input contenteditable="true"></div></div>
      <div data-sidebar-right-session><div data-composer-input contenteditable="true"></div></div>
      <input><textarea></textarea><select></select><div id="plain-editor" contenteditable="true"></div>
      <div id="plaintext-editor" contenteditable="plaintext-only"></div>
      <div id="empty-editor" contenteditable=""></div>
      <div id="static-editor" contenteditable="false"><span id="in-static"></span></div>
      <div class="xterm"></div><iframe></iframe><webview></webview>
      <div data-composer-overlay><span id="in-overlay"></span></div>
      <div data-menu-popup><span id="in-menu-popup"></span></div>
      <div role="menu"><span id="in-menu"></span></div>
      <div role="dialog" aria-modal="true"><span id="in-dialog"></span></div>
      <div inert><span id="in-inert"></span></div>`
    const mainComposer = document.querySelector('[data-conversation-variant="main"] [data-composer-input]')!
    handledRun(navigation.prepareToggle(mainComposer))()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: SID })
    expect(navigation.prepareToggle(document.body)).toMatchObject({ status: 'handled' })
    expect(navigation.prepareToggle(null)).toMatchObject({ status: 'handled' })
    for (const selector of ['#static-editor', '#in-static']) {
      const target = document.querySelector(selector)
      expect(target, selector).not.toBeNull()
      expect(navigation.prepareToggle(target), selector).toMatchObject({ status: 'handled' })
    }
    for (const selector of [
      '[data-conversation-variant="embedded"] [data-composer-input]',
      '[data-sidebar-right-session] [data-composer-input]',
      'input', 'textarea', 'select', '#plain-editor', '#plaintext-editor', '#empty-editor',
      '.xterm', 'iframe', 'webview',
      '#in-overlay', '#in-menu-popup', '#in-menu', '#in-dialog', '#in-inert',
    ]) {
      const target = document.querySelector(selector)
      expect(target, selector).not.toBeNull()
      expect(navigation.prepareToggle(target), selector).toBeUndefined()
    }
    attach(null)
    expect(navigation.prepareToggle(document.querySelector('#in-dialog'))).toBeUndefined()
    expect(navigation.prepareToggle(document.body)).toEqual({ status: 'blocked', reason: unavailableReason.zh })
  })

  it('ignores detached targets even when they match the main composer', async () => {
    const { ctx } = await bench()
    attachProbe(ctx)
    const navigation = navigationOf(ctx)
    expect(navigation.prepareToggle(document.createElement('div'))).toBeUndefined()
    const detachedComposer = document.createElement('div')
    detachedComposer.setAttribute('data-composer-input', '')
    detachedComposer.setAttribute('contenteditable', 'true')
    expect(navigation.prepareToggle(detachedComposer)).toBeUndefined()
  })

  it('keeps a prepared toggle inert when its target becomes inert before it runs', async () => {
    const { ctx } = await bench()
    attachProbe(ctx)
    const navigation = navigationOf(ctx)
    const inertContainer = document.createElement('div')
    const inertTarget = document.createElement('span')
    inertContainer.append(inertTarget)
    document.body.append(inertContainer)
    const inertRun = handledRun(navigation.prepareToggle(inertTarget))
    inertContainer.setAttribute('inert', '')
    inertRun()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: null })
  })

  it('keeps a prepared toggle inert when its target leaves the document before it runs', async () => {
    const { ctx } = await bench()
    attachProbe(ctx)
    const navigation = navigationOf(ctx)
    const removedTarget = document.createElement('div')
    document.body.append(removedTarget)
    const removeRun = handledRun(navigation.prepareToggle(removedTarget))
    removedTarget.remove()
    removeRun()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: null })
  })

  it('invalidates a prepared toggle when the Session, mount or active main panel changes before it runs', async () => {
    const { ctx, current, panelInfo } = await bench()
    const { attach } = attachProbe(ctx)
    const navigation = navigationOf(ctx)
    const other = 'session-2' as SessionId
    attachProbe(ctx, other, 'other')

    const sessionRun = handledRun(navigation.prepareToggle(document.body))
    current.set({ key: other })
    sessionRun()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: null })

    current.set({ key: SID })
    const panelRun = handledRun(navigation.prepareToggle(document.body))
    panelInfo.set({ activePanelId: 'settings' })
    panelRun()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: null })

    panelInfo.set({ activePanelId: null })
    const mountRun = handledRun(navigation.prepareToggle(document.body))
    attach(null)
    mountRun()
    expect(visibilityOf(ctx)).toEqual({ pinned: true, overlay: null })
  })

  it('withdraws the service and prepared actions on unload and serves a fresh toggle after remount', async () => {
    const { ctx, fiber } = await bench()
    const { panel, attach } = attachProbe(ctx)
    const visibility = () => panel.hooks.visibility.getSnapshot()
    const navigation = navigationOf(ctx)
    const staleRun = handledRun(navigation.prepareToggle(document.body))
    await fiber.dispose()
    await vi.waitFor(() => { expect(ctx.get('sessionPanelNavigation')).toBeUndefined() })
    expect(() => { staleRun() }).not.toThrow()
    expect(visibility()).toEqual({ pinned: true, overlay: null })
    attach(null)

    const reloaded = ctx.plugin({ inject: [...inject], apply })
    await reloaded.await()
    const fresh = navigationOf(ctx)
    expect(fresh).not.toBe(navigation)
    const { panel: freshPanel } = attachProbe(ctx)
    handledRun(fresh.prepareToggle(document.body))()
    expect(freshPanel.hooks.visibility.getSnapshot()).toEqual({ pinned: true, overlay: SID })
  })

  it('keeps navigation state per Client instead of sharing one module singleton', async () => {
    const first = await bench()
    const second = await bench()
    const firstProbe = attachProbe(first.ctx)
    const secondProbe = attachProbe(second.ctx)
    const firstNavigation = navigationOf(first.ctx)
    const secondNavigation = navigationOf(second.ctx)
    expect(firstNavigation).not.toBe(secondNavigation)
    handledRun(firstNavigation.prepareToggle(document.body))()
    expect(firstProbe.panel.hooks.visibility.getSnapshot()).toEqual({ pinned: true, overlay: SID })
    expect(secondProbe.panel.hooks.visibility.getSnapshot()).toEqual({ pinned: true, overlay: null })
    handledRun(secondNavigation.prepareToggle(document.body))()
    expect(secondProbe.panel.hooks.visibility.getSnapshot()).toEqual({ pinned: true, overlay: SID })
  })
})

describe('ui-session-panel browser half', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['slots', 'locale', 'remote', 'uiResponsive', 'shortcuts', 'uiSession', 'layout'])
  })

  it('registers the fold control and row details Factories, the toggle first among the header utilities, the panel in the Chat aside, the Environment section, and the project row', async () => {
    const { ctx } = await bench()
    expect(ctx.slots.snapshot('factory:conversation.session.panel.fold')).toHaveLength(1)
    expect(ctx.slots.snapshot('factory:conversation.session.panel.details')).toHaveLength(1)
    const toggle = ctx.slots.entries('conversation.session.header.utilities').find(entry => entry.options.id === 'session-panel')
    expect(toggle?.options.order).toBe(-10)
    const iconRegistered = vi.fn(() => () => {})
    ctx.slots.inject('conversation.session.panel.activity.icon', iconRegistered)
    expect(iconRegistered).toHaveBeenCalledOnce()
    expect(ctx.slots.entries('conversation.chat.aside')).toHaveLength(1)
    const section = ctx.slots.entries('conversation.session.panel.section').find(entry => entry.options.id === 'environment')
    expect(section?.options.order).toBe(0)
    expect(ctx.slots.entries('conversation.session.panel.environment.row').map(entry => entry.options.id)).toEqual(['project'])
  })

  it('hands the toggle the room to dock the panel tracks, and both the shared visibility', async () => {
    const { ctx, fiber } = await bench()
    const toggle = faceOf(ctx, 'conversation.session.header.utilities', 'session-panel') as SessionPanelToggleInjected
    const panel = faceOf(ctx, 'conversation.chat.aside', undefined) as SessionPanelInjected
    expect(toggle.hooks.visibility).toBe(panel.hooks.visibility)
    const attach = panel.createProbeRef(SID, 'main')
    attach(document.createElement('span'))
    expect(panel.hooks.probes.getSnapshot().get('main')).toBe(false)
    expect(toggle.hooks.dockable.getSnapshot().get(SID)).toBe(false)
    toggle.toggle(SID)
    expect(panel.hooks.visibility.getSnapshot()).toEqual({ pinned: true, overlay: SID })
    panel.closeOverlay(SID)
    expect(panel.hooks.visibility.getSnapshot().overlay).toBeNull()
    toggle.toggle(SID)
    // Disposing the plugin withdraws the probe and stops the open overlay from following the room to dock.
    await fiber.dispose()
    expect(toggle.hooks.dockable.getSnapshot().has(SID)).toBe(false)
    attach(null)
    expect(panel.hooks.visibility.getSnapshot().overlay).toBe(SID)
  })

  it('projects the unified section roster (slots + activity sources) in the active locale and keeps it stable between changes', async () => {
    const { ctx } = await bench()
    const panel = faceOf(ctx, 'conversation.chat.aside', undefined) as SessionPanelInjected
    const roster = panel.hooks.sections
    const first = roster.getSnapshot()
    expect(first).toEqual([{ id: 'environment', label: '环境', kind: 'slot' }])
    expect(roster.getSnapshot()).toBe(first)
    const listener = vi.fn()
    const off = roster.subscribe(listener)
    ctx.locale.setLocale('en')
    expect(listener).toHaveBeenCalled()
    expect(roster.getSnapshot()).toEqual([{ id: 'environment', label: 'Environment', kind: 'slot' }])

    const jobs = activityFixture('jobs', { order: 300, title: () => ctx.locale.getSnapshot().active === 'en' ? 'Jobs' : '后台任务' })
    const disposeJobs = ctx.sessionPanelActivities.register(jobs.activity)
    expect(roster.getSnapshot()).toEqual([
      { id: 'environment', label: 'Environment', kind: 'slot' },
      { id: 'jobs', label: 'Jobs', kind: 'activity' },
    ])

    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const dispose = ctx.slots.register({ name: 'conversation.session.panel.section', id: 'untitled', order: 5 }, () => null)
    expect(roster.getSnapshot()).toEqual([
      { id: 'environment', label: 'Environment', kind: 'slot' },
      { id: 'jobs', label: 'Jobs', kind: 'activity' },
    ])
    roster.getSnapshot()
    expect(error).toHaveBeenCalledTimes(1)
    ctx.locale.setLocale('zh')
    expect(roster.getSnapshot()).toEqual([
      { id: 'environment', label: '环境', kind: 'slot' },
      { id: 'jobs', label: '后台任务', kind: 'activity' },
    ])
    expect(error).toHaveBeenCalledTimes(1)
    dispose()
    disposeJobs()
    off()
  })

  it('moves custom and activity sections together, keeping Environment first', async () => {
    const { ctx } = await bench()
    const panel = faceOf(ctx, 'conversation.chat.aside', undefined) as SessionPanelInjected
    const ids = (): string[] => panel.hooks.sections.getSnapshot().map(section => section.id)
    const disposers = [
      ctx.slots.register({ name: 'conversation.session.panel.section', id: 'change-requests', order: 100, label: 'CRs' }, () => null),
      ctx.sessionPanelActivities.register(activityFixture('subagents', { order: 200 }).activity),
      ctx.sessionPanelActivities.register(activityFixture('jobs', { order: 300 }).activity),
    ]
    expect(ids()).toEqual(['environment', 'change-requests', 'subagents', 'jobs'])
    panel.moveSection('jobs', 'change-requests', 'before')
    expect(ids()).toEqual(['environment', 'jobs', 'change-requests', 'subagents'])
    panel.moveSection('environment', 'subagents', 'after')
    expect(ids()).toEqual(['environment', 'jobs', 'change-requests', 'subagents'])
    for (const dispose of disposers) dispose()
  })

  it('provides the sessionPanelActivities service and withdraws it with the fiber', async () => {
    const { ctx, fiber } = await bench()
    expect(ctx.get('sessionPanelActivities')).toBeDefined()
    await fiber.dispose()
    await vi.waitFor(() => { expect(ctx.get('sessionPanelActivities')).toBeUndefined() })
  })

  it('shares observations between toggle and panel, filters showOnIsland: false from the island, and compares activity details by value', async () => {
    const { ctx, fiber } = await bench()
    const toggle = faceOf(ctx, 'conversation.session.header.utilities', 'session-panel') as SessionPanelToggleInjected
    const panel = faceOf(ctx, 'conversation.chat.aside', undefined) as SessionPanelInjected
    const parts = (sessionId = SID) => toggle.hooks.island.getSnapshot().get(sessionId)
    const terminal = activityFixture('terminal', { order: 400 })
    const jobs = activityFixture('jobs', { order: 300 })
    const subagents = activityFixture('subagents', { order: 200 })
    const tasks = activityFixture('shared-tasks', { order: 250, showOnIsland: false })
    const disposers = [
      ctx.sessionPanelActivities.register(terminal.activity),
      ctx.sessionPanelActivities.register(jobs.activity),
      ctx.sessionPanelActivities.register(subagents.activity),
      ctx.sessionPanelActivities.register(tasks.activity),
    ]
    await flush()
    // Nothing is observed until a Session's toggle or panel mounts.
    expect(toggle.hooks.island.getSnapshot().size).toBe(0)
    expect(panel.hooks.activityItems.getSnapshot().size).toBe(0)
    expect(jobs.activity.observe).not.toHaveBeenCalled()
    const releaseToggle = toggle.watchIsland(SID)
    const releasePanel = panel.watchActivityItems(SID)
    expect(jobs.activity.observe).toHaveBeenCalledTimes(1)
    expect(jobs.activity.observe).toHaveBeenCalledWith(SID)
    // Island parts follow section order and omit showOnIsland: false activities.
    expect(parts()).toEqual([
      { id: 'subagents', title: 'subagents', count: 0 },
      { id: 'jobs', title: 'jobs', count: 0 },
      { id: 'terminal', title: 'terminal', count: 0 },
    ])
    // Only running and attention count on the island; waiting and settled do not; panel activity items receive every activity.
    jobs.publish(SID, 'running', 'attention', 'waiting', 'done', 'failed', 'canceled', 'inactive')
    subagents.publish(SID, 'running', 'running', 'running')
    tasks.publish(SID, 'running', 'waiting')
    expect(parts()?.map(part => part.count)).toEqual([3, 2, 0])
    expect(panel.hooks.activityItems.getSnapshot().get(SID)?.get('shared-tasks')).toHaveLength(2)
    // Fallback state-change timestamps are stamped when omitted and preserved while status stays unchanged.
    const stamped = panel.hooks.activityItems.getSnapshot().get(SID)?.get('jobs')?.[0]?.time
    expect(typeof stamped).toBe('number')

    // Value-equal rich items (action, details, description, usage) do not notify listeners.
    const itemListener = vi.fn()
    const offItems = panel.hooks.activityItems.subscribe(itemListener)
    const gotoA = (): void => {}
    const gotoB = (): void => {}
    const item = (over: Partial<SessionPanelActivityItem> = {}): SessionPanelActivityItem => ({
      id: 'rich',
      status: 'running',
      text: 'build',
      time: 100,
      action: { kind: 'goto', onClick: gotoA },
      details: {
        title: 'Build',
        statusText: 'Running',
        description: ['bash'],
        usage: { tokens: 1_000, durationMs: 500 },
      },
      ...over,
    })
    const firstItem = item()
    terminal.publishItems(SID, [firstItem])
    expect(itemListener).toHaveBeenCalledTimes(1)
    const snap = panel.hooks.activityItems.getSnapshot()
    expect(panel.hooks.activityItems.getSnapshot()).toBe(snap)
    // Same object reference and identical nested values both keep the cached snapshot without notifying.
    terminal.publishItems(SID, [firstItem])
    terminal.publishItems(SID, [item()])
    expect(itemListener).toHaveBeenCalledTimes(1)
    // Changing nested action, description, statusText, or usage notifies.
    terminal.publishItems(SID, [item({ action: { kind: 'goto', onClick: gotoB } })])
    expect(itemListener).toHaveBeenCalledTimes(2)
    terminal.publishItems(SID, [item({ action: { kind: 'expand' } })])
    expect(itemListener).toHaveBeenCalledTimes(3)
    terminal.publishItems(SID, [item({ action: { kind: 'expand' } })])
    expect(itemListener).toHaveBeenCalledTimes(3)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Build', description: ['sh'] } })])
    expect(itemListener).toHaveBeenCalledTimes(4)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Build', description: ['zsh'] } })])
    expect(itemListener).toHaveBeenCalledTimes(5)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Build', description: ['zsh'] } })])
    expect(itemListener).toHaveBeenCalledTimes(5)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Build', description: ['sh', 'extra'] } })])
    expect(itemListener).toHaveBeenCalledTimes(6)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Build', description: undefined } })])
    expect(itemListener).toHaveBeenCalledTimes(7)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Other' } })])
    expect(itemListener).toHaveBeenCalledTimes(8)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Other', statusText: 'Done' } })])
    expect(itemListener).toHaveBeenCalledTimes(9)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Other', statusText: 'Done', usage: { durationMs: 1_000 } } })])
    expect(itemListener).toHaveBeenCalledTimes(10)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Other', statusText: 'Done', usage: { durationMs: 2_000 } } })])
    expect(itemListener).toHaveBeenCalledTimes(11)
    terminal.publishItems(SID, [item({ action: undefined, details: { title: 'Other', statusText: 'Done', usage: undefined } })])
    expect(itemListener).toHaveBeenCalledTimes(12)
    terminal.publishItems(SID, [item({ action: undefined, details: undefined })])
    expect(itemListener).toHaveBeenCalledTimes(13)
    // Value-equal contextMenu targets deduplicate; changing kind, value, or presence notifies.
    const targetA = { kind: 'session' as const, value: { sessionId: SID, displayTitle: 'One' } }
    terminal.publishItems(SID, [item({ contextMenu: targetA })])
    expect(itemListener).toHaveBeenCalledTimes(14)
    terminal.publishItems(SID, [item({ contextMenu: { kind: 'session', value: { sessionId: SID, displayTitle: 'One' } } })])
    expect(itemListener).toHaveBeenCalledTimes(14)
    terminal.publishItems(SID, [item({ contextMenu: { kind: 'session', value: { sessionId: SID, displayTitle: 'Two' } } })])
    expect(itemListener).toHaveBeenCalledTimes(15)
    terminal.publishItems(SID, [item({ contextMenu: { kind: 'url', value: { sessionId: SID, url: 'https://example.test' } } })])
    expect(itemListener).toHaveBeenCalledTimes(16)
    terminal.publishItems(SID, [item({ contextMenu: undefined })])
    expect(itemListener).toHaveBeenCalledTimes(17)
    terminal.publishItems(SID, [item({ contextMenu: undefined, weight: 0.5 })])
    expect(itemListener).toHaveBeenCalledTimes(18)
    // Mixing explicit and omitted timestamps reuses the fallback stamp until status changes.
    terminal.publishItems(SID, [
      { id: 'explicit', status: 'running', text: 'e', time: 50 },
      { id: 'fallback', status: 'running', text: 'f' },
    ])
    const fallbackAt = panel.hooks.activityItems.getSnapshot().get(SID)?.get('terminal')?.[1]?.time
    expect(typeof fallbackAt).toBe('number')
    terminal.publishItems(SID, [
      { id: 'explicit', status: 'running', text: 'e', time: 50 },
      { id: 'fallback', status: 'running', text: 'f' },
    ])
    expect(panel.hooks.activityItems.getSnapshot().get(SID)?.get('terminal')?.[1]?.time).toBe(fallbackAt)
    // Registering and removing an activity notifies subscribed item listeners.
    const extraDispose = ctx.sessionPanelActivities.register(activityFixture('extra').activity)
    expect(itemListener).toHaveBeenCalledTimes(20)
    extraDispose()
    expect(itemListener).toHaveBeenCalledTimes(21)
    terminal.publishItems(SID, [])
    offItems()

    // Island stability when counts stay equal despite status swap: no listener fires and the snapshot stays identical.
    const published = toggle.hooks.island.getSnapshot()
    const islandListener = vi.fn()
    const offIsland = toggle.hooks.island.subscribe(islandListener)
    jobs.publish(SID, 'attention', 'running', 'waiting', 'done', 'failed', 'canceled', 'inactive')
    expect(islandListener).not.toHaveBeenCalled()
    expect(toggle.hooks.island.getSnapshot()).toBe(published)
    subagents.publish(SID, 'running', 'done', 'done')
    expect(islandListener).toHaveBeenCalledTimes(1)
    expect(parts()?.map(part => part.count)).toEqual([1, 2, 0])

    // Reader reorder updates island order and notifies subscribed island listeners.
    panel.moveSection('jobs', 'environment', 'after')
    await flush()
    expect(islandListener).toHaveBeenCalledTimes(2)
    expect(parts()?.map(part => part.id)).toEqual(['jobs', 'subagents', 'terminal'])
    offIsland()

    // Releasing one holder keeps observations open until the last holder releases.
    releaseToggle()
    expect(jobs.released).not.toHaveBeenCalled()
    const other = toggle.watchIsland('session-2' as SessionId)
    const sidMapBefore = panel.hooks.activityItems.getSnapshot().get(SID)
    expect(sidMapBefore).toBeDefined()
    // Updating an unrelated Session keeps this Session's inner map reference stable.
    jobs.publish('session-2' as SessionId, 'running')
    expect(panel.hooks.activityItems.getSnapshot().get(SID)).toBe(sidMapBefore)
    releasePanel()
    releasePanel()
    expect(jobs.released).toHaveBeenCalledExactlyOnceWith(SID)
    expect([...toggle.hooks.island.getSnapshot().keys()]).toEqual(['session-2'])
    expect(parts('session-2' as SessionId)?.map(part => part.count)).toEqual([1, 0, 0])
    other()
    expect(toggle.hooks.island.getSnapshot().size).toBe(0)
    // Unloading the plugin ends the reports of a hold that is still open.
    toggle.watchIsland(SID)
    await fiber.dispose()
    expect(jobs.released).toHaveBeenLastCalledWith(SID)
    expect(terminal.released).toHaveBeenLastCalledWith(SID)
    for (const dispose of disposers) dispose()
  })

  it('derives standalone island snapshots with or without a section roster and shares one upstream subscription across listeners', () => {
    const hub = new SessionPanelActivityHub()
    const solo = activityFixture('solo')
    const off = hub.register(solo.activity)
    const release = hub.hold(SID)
    const cachedActivities = hub.registeredActivities.getSnapshot()
    expect(hub.registeredActivities.getSnapshot()).toBe(cachedActivities)
    const cachedItems = hub.items.getSnapshot()
    expect(hub.items.getSnapshot()).toBe(cachedItems)
    const standaloneIsland = islandSource(hub)
    expect(standaloneIsland.getSnapshot().get(SID)).toEqual([{ id: 'solo', title: 'solo', count: 0 }])
    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const offA = standaloneIsland.subscribe(listenerA)
    const offB = standaloneIsland.subscribe(listenerB)
    solo.publish(SID, 'running')
    expect(listenerA).toHaveBeenCalledTimes(1)
    expect(listenerB).toHaveBeenCalledTimes(1)
    // Detaching one listener keeps the second active; repeated unsubscribe is a no-op.
    offA()
    offA()
    solo.publish(SID, 'running', 'running')
    expect(listenerA).toHaveBeenCalledTimes(1)
    expect(listenerB).toHaveBeenCalledTimes(2)
    offB()

    const customSections = {
      getSnapshot: () => [{ id: 'named', label: 'Named', kind: 'activity' as const }],
      subscribe: () => () => {},
    }
    const boundHub = new SessionPanelActivityHub()
    boundHub.register(activityFixture('unlisted').activity)
    boundHub.register(activityFixture('named').activity)
    boundHub.hold(SID)
    const boundIsland = islandSource(boundHub, customSections)
    expect(boundIsland.getSnapshot().get(SID)?.map(part => part.id)).toEqual(['named', 'unlisted'])
    off()
    release()
    hub.dispose()
    boundHub.dispose()
  })

  it('stamps omitted time with the clock, advances it only on status change, and preserves explicit null and string labels without stamping', () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const hub = new SessionPanelActivityHub()
    const src = activityFixture('tasks')
    const off = hub.register(src.activity)
    const release = hub.hold(SID)

    src.publishItems(SID, [
      { id: 'explicit', status: 'running', text: 'e', time: 50_000 },
      { id: 'omitted', status: 'running', text: 'o' },
      { id: 'void', status: 'running', text: 'v', time: null },
      { id: 'custom', status: 'waiting', text: 'c', time: 'in 5m' },
    ])
    const first = hub.items.getSnapshot().get(SID)?.get('tasks')
    expect(first?.map(item => [item.id, item.time])).toEqual([
      ['explicit', 50_000],
      ['omitted', 100_000],
      ['void', null],
      ['custom', 'in 5m'],
    ])

    // Advancing the clock without a status change keeps the original fallback stamp and leaves null and strings unstamped.
    vi.setSystemTime(150_000)
    src.publishItems(SID, [
      { id: 'explicit', status: 'running', text: 'e', time: 50_000 },
      { id: 'omitted', status: 'running', text: 'o' },
      { id: 'void', status: 'running', text: 'v', time: null },
      { id: 'custom', status: 'waiting', text: 'c', time: 'in 5m' },
    ])
    const second = hub.items.getSnapshot().get(SID)?.get('tasks')
    expect(second?.map(item => [item.id, item.time])).toEqual([
      ['explicit', 50_000],
      ['omitted', 100_000],
      ['void', null],
      ['custom', 'in 5m'],
    ])

    // Changing status advances the fallback stamp to the new clock, while null and string labels stay verbatim.
    src.publishItems(SID, [
      { id: 'explicit', status: 'done', text: 'e', time: 140_000 },
      { id: 'omitted', status: 'done', text: 'o' },
      { id: 'void', status: 'done', text: 'v', time: null },
      { id: 'custom', status: 'running', text: 'c', time: '2/5' },
    ])
    const third = hub.items.getSnapshot().get(SID)?.get('tasks')
    expect(third?.map(item => [item.id, item.time])).toEqual([
      ['explicit', 140_000],
      ['omitted', 150_000],
      ['void', null],
      ['custom', '2/5'],
    ])

    // When every item carries an explicit timestamp, string, or null (fast path), the array is returned unchanged without copying.
    const allExplicit: readonly SessionPanelActivityItem[] = [
      { id: 'explicit', status: 'done', text: 'e', time: 140_000 },
      { id: 'void', status: 'done', text: 'v', time: null },
      { id: 'custom', status: 'running', text: 'c', time: '2/5' },
    ]
    src.publishItems(SID, allExplicit)
    expect(hub.items.getSnapshot().get(SID)?.get('tasks')).toBe(allExplicit)

    off()
    release()
    hub.dispose()
    vi.useRealTimers()
  })

  it('shows no count for an activity that reports no number, and reads each title in the active locale', async () => {
    const { ctx } = await bench()
    const toggle = faceOf(ctx, 'conversation.session.header.utilities', 'session-panel') as SessionPanelToggleInjected
    const shell = activityFixture('shell', { uncounted: true, title: () => ctx.locale.getSnapshot().active === 'en' ? 'Terminal' : '终端' })
    const dispose = ctx.sessionPanelActivities.register(shell.activity)
    const release = toggle.watchIsland(SID)
    expect(toggle.hooks.island.getSnapshot().get(SID)).toEqual([{ id: 'shell', title: '终端', count: 0 }])
    shell.publish(SID, 'running')
    expect(toggle.hooks.island.getSnapshot().get(SID)).toEqual([{ id: 'shell', title: '终端', count: undefined }])
    ctx.locale.setLocale('en')
    await flush()
    expect(toggle.hooks.island.getSnapshot().get(SID)?.map(part => part.title)).toEqual(['Terminal'])
    dispose()
    release()
  })

  it('starts only the reports of an activity that joins, ends only those of one that leaves, and refuses a taken id', async () => {
    const { ctx } = await bench()
    const toggle = faceOf(ctx, 'conversation.session.header.utilities', 'session-panel') as SessionPanelToggleInjected
    const ids = (): string[] | undefined => toggle.hooks.island.getSnapshot().get(SID)?.map(part => part.id)
    const first = activityFixture('first')
    const second = activityFixture('second')
    const disposeFirst = ctx.sessionPanelActivities.register(first.activity)
    const release = toggle.watchIsland(SID)
    expect(first.activity.observe).toHaveBeenCalledTimes(1)
    const disposeSecond = ctx.sessionPanelActivities.register(second.activity)
    expect(second.activity.observe).toHaveBeenCalledWith(SID)
    expect(first.activity.observe).toHaveBeenCalledTimes(1)
    expect(first.released).not.toHaveBeenCalled()
    expect(ids()).toEqual(['first', 'second'])
    expect(() => ctx.sessionPanelActivities.register(activityFixture('second').activity)).toThrow('sessionPanelActivities: activity "second" is already registered')
    disposeFirst()
    expect(first.released).toHaveBeenCalledExactlyOnceWith(SID)
    expect(second.released).not.toHaveBeenCalled()
    expect(ids()).toEqual(['second'])
    const disposeFirstAgain = ctx.sessionPanelActivities.register(first.activity)
    expect(first.activity.observe).toHaveBeenCalledTimes(2)
    expect(ids()).toEqual(['second', 'first'])
    disposeFirst()
    expect(ids()).toEqual(['second', 'first'])
    expect(first.released).toHaveBeenCalledTimes(1)
    disposeFirstAgain()
    expect(first.released).toHaveBeenCalledTimes(2)
    disposeSecond()
    expect(ids()).toEqual([])
    release()
  })

  it('notifies subscribers once with the complete snapshot even when subscribe fires synchronously', async () => {
    const { ctx } = await bench()
    const toggle = faceOf(ctx, 'conversation.session.header.utilities', 'session-panel') as SessionPanelToggleInjected
    const syncActivity = (id: string) => ({
      id,
      title: () => id,
      observe: () => {
        let items: readonly SessionPanelActivityItem[] = []
        return {
          getSnapshot: () => items,
          subscribe: (listener) => {
            items = [{ id: `${id}-0`, status: 'running', text: `${id} 0` }]
            listener()
            return () => {}
          },
        }
      },
    } satisfies SessionPanelActivity)
    const disposeFirst = ctx.sessionPanelActivities.register(syncActivity('first'))
    const disposeSecond = ctx.sessionPanelActivities.register(syncActivity('second'))
    const snapshots: (readonly string[] | undefined)[] = []
    const off = toggle.hooks.island.subscribe(() => {
      snapshots.push(toggle.hooks.island.getSnapshot().get(SID)?.map(part => `${part.id}:${part.count}`))
    })
    const release = toggle.watchIsland(SID)
    expect(snapshots).toEqual([['first:1', 'second:1']])
    const disposeThird = ctx.sessionPanelActivities.register(syncActivity('third'))
    expect(snapshots).toEqual([['first:1', 'second:1'], ['first:1', 'second:1', 'third:1']])
    off()
    release()
    disposeThird()
    disposeSecond()
    disposeFirst()
  })

  it('releases open observations once on disposal and ignores late releases, disposals, or post-disposal holds', async () => {
    const { ctx, fiber } = await bench()
    const toggle = faceOf(ctx, 'conversation.session.header.utilities', 'session-panel') as SessionPanelToggleInjected
    const jobs = activityFixture('jobs')
    const disposeJobs = ctx.sessionPanelActivities.register(jobs.activity)
    const release = toggle.watchIsland(SID)
    await fiber.dispose()
    expect(jobs.released).toHaveBeenCalledExactlyOnceWith(SID)
    release()
    disposeJobs()
    expect(jobs.released).toHaveBeenCalledExactlyOnceWith(SID)
    const lateRelease = toggle.watchIsland(SID)
    expect(jobs.activity.observe).toHaveBeenCalledTimes(1)
    lateRelease()
  })

  it('gives the project row the Host facts and follows connection resets', async () => {
    const { ctx, host } = await bench()
    const row = faceOf(ctx, 'conversation.session.panel.environment.row', 'project') as ProjectRowInjected
    expect(row.hooks.host.getSnapshot()).toBe(host)
    const listener = vi.fn()
    const off = row.hooks.host.subscribe(listener)
    ctx.emit('connection/reset' as never)
    expect(listener).toHaveBeenCalledTimes(1)
    off()
  })

  it('updates observed items when an item icon changes', async () => {
    const { ctx } = await bench()
    const apps = activityFixture('apps')
    ctx.sessionPanelActivities.register(apps.activity)
    const panel = faceOf(ctx, 'conversation.chat.aside', undefined) as SessionPanelInjected
    const release = panel.watchActivityItems(SID)
    const listener = vi.fn()
    const off = panel.hooks.activityItems.subscribe(listener)
    apps.publishItems(SID, [{ id: 'app-1', status: 'running', text: 'Notes' }])
    expect(listener).toHaveBeenCalledTimes(1)
    apps.publishItems(SID, [{ id: 'app-1', status: 'running', text: 'Notes', icon: 'data:image/png;base64,AAAA' }])
    expect(listener).toHaveBeenCalledTimes(2)
    expect(panel.hooks.activityItems.getSnapshot().get(SID)?.get('apps')?.[0]?.icon).toBe('data:image/png;base64,AAAA')
    apps.publishItems(SID, [{ id: 'app-1', status: 'running', text: 'Notes', icon: 'data:image/png;base64,AAAA' }])
    expect(listener).toHaveBeenCalledTimes(2)
    off()
    release()
  })

  it('removes every contribution with the fiber (HMR safety)', async () => {
    const { ctx, fiber } = await bench()
    await fiber.dispose()
    expect(ctx.slots.snapshot('factory:conversation.session.panel.fold')).toHaveLength(0)
    expect(ctx.slots.snapshot('factory:conversation.session.panel.details')).toHaveLength(0)
    expect(ctx.slots.entries('conversation.session.header.utilities')).toHaveLength(0)
    expect(ctx.slots.entries('conversation.chat.aside')).toHaveLength(0)
    expect(ctx.slots.entries('conversation.session.panel.section')).toHaveLength(0)
  })
})

describe('ui-session-panel node half', () => {
  it('contributes no host behavior', () => {
    expect(applyNode).not.toThrow()
  })
})
