// @vitest-environment jsdom
/** The conversationNavigation service and the Conversation command ownership it replaces. */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SlotTestRuntime, stubConfigForm, syncedConfig, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import type {
  ShortcutCatalogEntry, ShortcutCommand, ShortcutFixedCatalogEntry, ShortcutFixedCommand, Shortcuts,
} from '@deepseek-ai/dsh-client-shortcuts/client'
import { initialShortcutConfig } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { ShortcutConfigSnapshot } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ConversationFocusTarget } from '../src/client/focus-targets.ts'

usePinnedBrowserLanguages('zh-CN')

const SID = 'session-main' as SessionId
const SIDE_SID = 'session-side' as SessionId

type NavigationIntent = 'composer' | 'scroll' | 'transcript'

/** Live facts about one mounted occurrence used by the navigation plugin. */
interface ConversationDescription {
  readonly scrollport?: HTMLElement
  readonly paneId?: string
  readonly tabId?: string
  readonly composerAvailable: boolean
  readonly hero: boolean
}

/** New Conversation Client service contract asserted by this RED suite. */
interface ConversationNavigationService {
  getSnapshot(): readonly ConversationFocusTarget[]
  resolve(target: Element | null, intent: NavigationIntent): ConversationFocusTarget | undefined
  scrollBy(view: ConversationFocusTarget, pixels: number): boolean
  focusTranscript(view: ConversationFocusTarget): boolean
  describe(view: ConversationFocusTarget): ConversationDescription | undefined
  focusComposer(view: ConversationFocusTarget): boolean
}

interface Bench {
  readonly runtime: SlotTestRuntime
  readonly navigation: ConversationNavigationService | undefined
  readonly registeredCommands: readonly string[]
  readonly fixedCommands: readonly string[]
  readonly feature: Awaited<ReturnType<SlotTestRuntime['mount']>>
  readonly registerTarget: (sessionId: SessionId | undefined, target: ConversationFocusTarget) => () => void
}

async function bench(): Promise<Bench> {
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  const developerTools = createSnapshotStore(true)
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async (_workspaceId: unknown, beforeOpen: (id: SessionId) => void) => {
      beforeOpen(SID)
    }),
    openSession: vi.fn(),
  } as never)
  runtime.ctx.provide('configForms', {
    developerTools: { enabled: developerTools }, get: () => stubConfigForm().scope,
  } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  const registeredCommands: string[] = []
  const fixedCommands: string[] = []
  const catalog = createSnapshotStore<readonly ShortcutCatalogEntry[]>([])
  const fixedCatalog = createSnapshotStore<readonly ShortcutFixedCatalogEntry[]>([])
  const config = createSnapshotStore<ShortcutConfigSnapshot>({ ...initialShortcutConfig(), status: 'ready' })
  const shortcuts = {
    catalog,
    config,
    fixedCatalog,
    stopSequenceMs: 500,
    register(command: ShortcutCommand) {
      registeredCommands.push(command.id)
      return () => {
        const index = registeredCommands.indexOf(command.id)
        if (index >= 0) registeredCommands.splice(index, 1)
      }
    },
    registerFixed(command: ShortcutFixedCommand) {
      fixedCommands.push(command.id)
      return () => {
        const index = fixedCommands.indexOf(command.id)
        if (index >= 0) fixedCommands.splice(index, 1)
      }
    },
    observeFixedInput(_listener: Parameters<Shortcuts['observeFixedInput']>[0]) {
      return () => {}
    },
    describeBinding(_binding: Parameters<Shortcuts['describeBinding']>[0]) {
      return { binding: null, keys: [], issue: null, conflicts: [] }
    },
  } satisfies Pick<Shortcuts, 'catalog' | 'config' | 'fixedCatalog' | 'stopSequenceMs' | 'register' | 'registerFixed' | 'observeFixedInput' | 'describeBinding'>
  runtime.ctx.provide('shortcuts', shortcuts)
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.root.declare({
    'main': { kind: 'keyed', scope: 'root' },
    'settings.general.group.interaction.item': { kind: 'list', scope: 'root' },
  }, (_props: { renderSlot?: unknown }) => null)
  const feature = await runtime.mount(
    { inject: [...inject], apply },
    syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }),
  )
  runtime.renderRoot()
  const definition = runtime.factoryOf('conversation.content')
  const injectContent = (sessionId: SessionId | undefined): Record<string, unknown> => {
    const injectFactory = definition.inject
    if (injectFactory === undefined) throw new Error('conversation.content has no inject function')
    return Reflect.apply(injectFactory, undefined, [sessionId])
  }
  const navigation = runtime.ctx.get('conversationNavigation') as ConversationNavigationService | undefined
  return {
    runtime,
    navigation,
    registeredCommands,
    fixedCommands,
    feature,
    registerTarget: (sessionId, target) => {
      const register = injectContent(sessionId)['registerConversationTarget']
      expect(register).toBeTypeOf('function')
      if (typeof register !== 'function') throw new Error('conversation.content did not inject registerConversationTarget')
      return Reflect.apply(register, undefined, [target])
    },
  }
}

async function addSession(runtime: SlotTestRuntime, id: SessionId) {
  await runtime.sessions.add({ id })
  const reference = runtime.sessions.retain(id)
  await reference.ready
  return reference
}

function element(tag: string, attributes: Record<string, string> = {}): HTMLElement {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
  return node
}

interface Occurrence {
  readonly content: HTMLDivElement
  readonly body: HTMLDivElement
  readonly scroll: HTMLDivElement
  readonly transcript: HTMLDivElement
  readonly composer: HTMLDivElement
  readonly editor: HTMLDivElement
  readonly card: HTMLDivElement
}

function occurrence(
  parent: Element,
  variant: 'main' | 'embedded',
  sessionId: SessionId | undefined,
  attributes: Record<string, string> = {},
): Occurrence {
  const content = element('div', {
    'data-conversation-content': '',
    'data-conversation-variant': variant,
    'data-conversation-region': 'chat',
    ...(sessionId === undefined ? {} : { 'data-conversation-session': sessionId }),
    ...attributes,
  }) as HTMLDivElement
  const body = element('div', { tabindex: '0' }) as HTMLDivElement
  const scroll = element('div', { 'data-conversation-scroll': '', tabindex: '-1' }) as HTMLDivElement
  Object.defineProperties(scroll, {
    clientHeight: { configurable: true, value: 400 },
    scrollHeight: { configurable: true, value: 2000 },
  })
  scroll.scrollTop = 800
  const transcript = element('div', { tabindex: '0' }) as HTMLDivElement
  const composer = element('div', {
    'data-composer-seat': '', 'data-composer-region': 'composer', 'data-conversation-region': 'composer',
  }) as HTMLDivElement
  const editor = element('div', { 'data-composer-input': '', contenteditable: 'true', tabindex: '0' }) as HTMLDivElement
  const card = element('div', { 'data-composer-card': '', tabindex: '-1' }) as HTMLDivElement
  card.append(editor)
  composer.append(card)
  scroll.append(body, transcript, composer)
  content.append(scroll)
  parent.append(content)
  return { content, body, scroll, transcript, composer, editor, card }
}

interface Layout {
  readonly sidebar: HTMLElement
  readonly sidebarButton: HTMLButtonElement
  readonly rightbar: HTMLElement
  readonly main: Occurrence
  readonly sidechat: Occurrence
  readonly sidePane: HTMLElement
  readonly sideButton: HTMLButtonElement
  readonly filesButton: HTMLButtonElement
}

function layout(): Layout {
  document.body.replaceChildren()
  const sidebar = element('aside', { 'data-sidebar': '' })
  const sidebarButton = element('button') as HTMLButtonElement
  sidebar.append(sidebarButton)
  const rightbar = element('div', { 'data-rightbar-col': '' })
  const sidePane = element('section', { 'data-dockkit-pane': 'sidechat' })
  const sideHeader = element('header', { 'data-dockkit-strip': 'sidechat' })
  const sideButton = element('button') as HTMLButtonElement
  sideHeader.append(sideButton)
  const sideTab = element('div', { 'data-sidebar-right-tab': 'side-tab' })
  sidePane.append(sideHeader, sideTab)
  const filesPane = element('section', { 'data-dockkit-pane': 'files' })
  const filesButton = element('button') as HTMLButtonElement
  filesPane.append(filesButton)
  document.body.append(sidebar, rightbar)
  const main = occurrence(document.body, 'main', SID)
  rightbar.append(sidePane, filesPane)
  const sidechat = occurrence(sideTab, 'embedded', SIDE_SID)
  return { sidebar, sidebarButton, rightbar, main, sidechat, sidePane, sideButton, filesButton }
}

function requireNavigation(b: Bench): ConversationNavigationService {
  expect(b.navigation).toBeDefined()
  if (b.navigation === undefined) throw new Error('conversationNavigation service was not provided')
  return b.navigation
}

afterEach(() => { document.body.replaceChildren() })

describe('conversationNavigation mounted instances', () => {
  it('provides the service for the plugin lifetime and tracks registered occurrences', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    expect(navigation.getSnapshot()).toEqual([])

    const l = layout()
    const announceMain = vi.fn()
    const announceSide = vi.fn()
    const mainTarget: ConversationFocusTarget = {
      variant: 'main', content: l.main.content, sessionId: SID, announceUnavailable: announceMain,
    }
    const sideTarget: ConversationFocusTarget = {
      variant: 'embedded', content: l.sidechat.content, sessionId: SID, announceUnavailable: announceSide,
    }

    const disposeMain = b.registerTarget(SID, mainTarget)
    const disposeSide = b.registerTarget(SID, sideTarget)
    const snapshot = navigation.getSnapshot()
    expect(snapshot).toHaveLength(2)
    expect(snapshot.map(view => ({
      variant: view.variant,
      content: view.content,
      sessionId: view.sessionId,
      announceUnavailable: view.announceUnavailable,
    }))).toEqual([
      { variant: 'main', content: l.main.content, sessionId: SID, announceUnavailable: announceMain },
      { variant: 'embedded', content: l.sidechat.content, sessionId: SID, announceUnavailable: announceSide },
    ])

    disposeMain()
    expect(navigation.getSnapshot().map(view => view.content)).toEqual([l.sidechat.content])
    disposeMain()
    expect(navigation.getSnapshot().map(view => view.content)).toEqual([l.sidechat.content])
    disposeSide()
    expect(navigation.getSnapshot()).toEqual([])

    await b.feature.dispose()
    expect(b.runtime.ctx.get('conversationNavigation')).toBeUndefined()
  })

  it('preserves sessionless focusComposer and announceUnavailable callbacks on the exposed instance', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    const hero = occurrence(document.body, 'main', undefined, { 'data-content-phase': 'hero' })
    const status = element('div', { role: 'status', 'aria-live': 'polite', 'data-conversation-shortcut-status': '' })
    hero.content.append(status)
    const focusComposer = vi.fn((): boolean => {
      hero.editor.focus()
      return document.activeElement === hero.editor
    })
    const announceUnavailable = vi.fn((message: string): void => { status.textContent = message })
    const heroTarget: ConversationFocusTarget = {
      variant: 'main', content: hero.content, focusComposer, announceUnavailable,
    }
    b.registerTarget(undefined, heroTarget)

    const [entry] = navigation.getSnapshot()
    expect(entry?.focusComposer).toBeTypeOf('function')
    expect(entry?.announceUnavailable).toBeTypeOf('function')
    expect(navigation.resolve(hero.body, 'composer')).toBe(entry)
    expect(navigation.resolve(hero.body, 'scroll')).toBe(entry)
    expect(navigation.resolve(document.body, 'composer')).toBeUndefined()
    entry?.focusComposer?.()
    expect(document.activeElement).toBe(hero.editor)
    expect(focusComposer).toHaveBeenCalledOnce()
    entry?.announceUnavailable?.('Composer unavailable')
    expect(status.textContent).toBe('Composer unavailable')
    expect(announceUnavailable).toHaveBeenCalledWith('Composer unavailable')

    b.registerTarget(SID, { variant: 'embedded', content: l.sidechat.content, sessionId: SID })
    const sessionEntry = navigation.getSnapshot().find(view => view.content === l.sidechat.content)
    expect(sessionEntry?.focusComposer).toBeUndefined()
    expect(sessionEntry?.announceUnavailable).toBeUndefined()
  })
})

describe('conversationNavigation target resolution', () => {
  it('resolves composer and scroll owners with the existing focus-target rules', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    const mainEntryTarget: ConversationFocusTarget = {
      variant: 'main', content: l.main.content, sessionId: SID, announceUnavailable: vi.fn(),
    }
    const sideEntryTarget: ConversationFocusTarget = {
      variant: 'embedded', content: l.sidechat.content, sessionId: SID, announceUnavailable: vi.fn(),
    }
    b.registerTarget(SID, mainEntryTarget)
    b.registerTarget(SID, sideEntryTarget)
    const [mainEntry, sideEntry] = navigation.getSnapshot()

    expect(navigation.resolve(l.main.body, 'composer')).toBe(mainEntry)
    expect(navigation.resolve(l.main.body, 'scroll')).toBe(mainEntry)
    expect(navigation.resolve(l.sidechat.body, 'composer')).toBe(sideEntry)
    expect(navigation.resolve(l.sidechat.body, 'scroll')).toBe(sideEntry)

    expect(navigation.resolve(l.sidebarButton, 'composer')).toBe(mainEntry)
    expect(navigation.resolve(l.sidebarButton, 'scroll')).toBeUndefined()
    expect(navigation.resolve(l.sideButton, 'composer')).toBe(sideEntry)
    expect(navigation.resolve(l.sideButton, 'scroll')).toBe(sideEntry)
    expect(navigation.resolve(l.filesButton, 'composer')).toBeUndefined()
    expect(navigation.resolve(l.filesButton, 'scroll')).toBeUndefined()

    const cardButton = element('button', { type: 'button', tabindex: '0' }) as HTMLButtonElement
    l.main.card.append(cardButton)
    cardButton.focus()
    expect(navigation.resolve(cardButton, 'composer')).toBe(mainEntry)
    expect(navigation.resolve(cardButton, 'scroll')).toBeUndefined()

    l.main.editor.focus()
    expect(navigation.resolve(l.main.editor, 'composer')).toBeUndefined()
    expect(navigation.resolve(l.main.editor, 'scroll')).toBe(mainEntry)

    const terminal = element('div', { class: 'xterm' })
    const iframe = element('iframe')
    const overlay = element('div', { 'data-composer-overlay': '' })
    const menu = element('div', { 'data-menu-popup': '' })
    const modal = element('div', { role: 'dialog', 'aria-modal': 'true' })
    l.main.content.append(terminal, iframe, overlay, menu, modal)
    const overlayButton = element('button')
    overlay.append(overlayButton)
    const menuButton = element('button')
    menu.append(menuButton)
    const modalButton = element('button')
    modal.append(modalButton)
    const detached = element('button')
    for (const target of [terminal, iframe, overlayButton, menuButton, modalButton, detached]) {
      expect(navigation.resolve(target, 'composer')).toBeUndefined()
      expect(navigation.resolve(target, 'scroll')).toBeUndefined()
    }

    document.body.tabIndex = -1
    document.body.focus()
    expect(navigation.resolve(document.body, 'composer')).toBe(mainEntry)
    expect(navigation.resolve(document.body, 'scroll')).toBe(mainEntry)
    l.main.content.setAttribute('hidden', '')
    expect(navigation.resolve(document.body, 'composer')).toBeUndefined()
    expect(navigation.resolve(document.body, 'scroll')).toBeUndefined()
    l.main.content.removeAttribute('hidden')
    const secondMain = occurrence(document.body, 'main', 'session-other' as SessionId)
    const disposeSecond = b.registerTarget('session-other' as SessionId, {
      variant: 'main', content: secondMain.content, sessionId: 'session-other' as SessionId,
    })
    expect(navigation.resolve(document.body, 'composer')).toBeUndefined()
    expect(navigation.resolve(document.body, 'scroll')).toBeUndefined()
    disposeSecond()
    expect(navigation.resolve(document.body, 'composer')).toBe(mainEntry)
  })

  it('resolves transcript intent only from the focused, visible transcript of a mounted occurrence', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    b.registerTarget(SID, { variant: 'main', content: l.main.content, sessionId: SID })
    b.registerTarget(SIDE_SID, { variant: 'embedded', content: l.sidechat.content, sessionId: SIDE_SID })
    const [mainEntry, sideEntry] = navigation.getSnapshot()

    l.main.transcript.focus()
    expect(navigation.resolve(l.main.transcript, 'transcript')).toBe(mainEntry)
    l.sidechat.scroll.focus()
    expect(navigation.resolve(l.sidechat.scroll, 'transcript')).toBe(sideEntry)

    l.main.body.focus()
    expect(navigation.resolve(l.main.transcript, 'transcript')).toBeUndefined()
    l.main.editor.focus()
    expect(navigation.resolve(l.main.editor, 'transcript')).toBeUndefined()

    const transcriptButton = element('button', { tabindex: '0' })
    l.main.transcript.append(transcriptButton)
    transcriptButton.focus()
    expect(navigation.resolve(transcriptButton, 'transcript')).toBeUndefined()
    expect(navigation.resolve(transcriptButton, 'scroll')).toBe(mainEntry)

    l.main.transcript.focus()
    l.main.scroll.setAttribute('hidden', '')
    expect(navigation.resolve(l.main.transcript, 'transcript')).toBeUndefined()
    l.main.scroll.removeAttribute('hidden')
    expect(navigation.resolve(l.main.transcript, 'transcript')).toBe(mainEntry)

    const hero = occurrence(document.body, 'main', undefined, { 'data-content-phase': 'hero' })
    const disposeHero = b.registerTarget(undefined, { variant: 'main', content: hero.content })
    hero.scroll.focus()
    expect(navigation.resolve(hero.scroll, 'transcript')).toBeUndefined()
    disposeHero()
  })
})

describe('conversationNavigation instance actions', () => {
  it('scrolls a mounted visible occurrence by signed pixels and announces the manual scroll intent', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    const disposeMain = b.registerTarget(SID, { variant: 'main', content: l.main.content, sessionId: SID })
    const disposeSide = b.registerTarget(SIDE_SID, { variant: 'embedded', content: l.sidechat.content, sessionId: SIDE_SID })
    const [mainEntry, sideEntry] = navigation.getSnapshot()
    const intent = vi.fn()
    const sideIntent = vi.fn()
    l.main.scroll.addEventListener('dsh:conversation-scroll-intent', intent)
    l.sidechat.scroll.addEventListener('dsh:conversation-scroll-intent', sideIntent)

    expect(navigation.scrollBy(mainEntry!, 48)).toBe(true)
    expect(l.main.scroll.scrollTop).toBe(848)
    expect(intent).toHaveBeenCalledTimes(1)
    expect(navigation.scrollBy(mainEntry!, -1000)).toBe(true)
    expect(l.main.scroll.scrollTop).toBe(0)
    expect(navigation.scrollBy(mainEntry!, 10000)).toBe(true)
    expect(l.main.scroll.scrollTop).toBe(1600)
    expect(l.sidechat.scroll.scrollTop).toBe(800)
    expect(intent).toHaveBeenCalledTimes(3)

    l.sidechat.content.setAttribute('hidden', '')
    expect(navigation.scrollBy(sideEntry!, 48)).toBe(false)
    expect(l.sidechat.scroll.scrollTop).toBe(800)
    expect(sideIntent).not.toHaveBeenCalled()
    l.sidechat.content.removeAttribute('hidden')
    expect(navigation.scrollBy(sideEntry!, 48)).toBe(true)
    expect(l.sidechat.scroll.scrollTop).toBe(848)
    expect(sideIntent).toHaveBeenCalledTimes(1)

    disposeSide()
    expect(navigation.scrollBy(sideEntry!, 48)).toBe(false)
    expect(l.sidechat.scroll.scrollTop).toBe(848)
    disposeMain()
    l.main.content.remove()
    expect(navigation.scrollBy(mainEntry!, 48)).toBe(false)
    expect(l.main.scroll.scrollTop).toBe(1600)
    expect(intent).toHaveBeenCalledTimes(3)
    expect(sideIntent).toHaveBeenCalledTimes(1)
  })

  it('carries the upward distance beyond the top edge on the scroll-intent event', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    const disposeMain = b.registerTarget(SID, { variant: 'main', content: l.main.content, sessionId: SID })
    const [mainEntry] = navigation.getSnapshot()
    const events: Event[] = []
    l.main.scroll.addEventListener('dsh:conversation-scroll-intent', (event) => { events.push(event) })
    const detailOf = (event: Event | undefined): unknown =>
      event !== undefined && 'detail' in event ? (event as CustomEvent).detail : undefined

    l.main.scroll.scrollTop = 800
    expect(navigation.scrollBy(mainEntry!, -500)).toBe(true)
    expect(l.main.scroll.scrollTop).toBe(300)
    expect(detailOf(events.at(-1))).toBeUndefined()

    l.main.scroll.scrollTop = 100
    expect(navigation.scrollBy(mainEntry!, -500)).toBe(true)
    expect(l.main.scroll.scrollTop).toBe(0)
    expect(detailOf(events.at(-1))).toEqual({ upwardOverscroll: 400 })

    l.main.scroll.scrollTop = 200
    expect(navigation.scrollBy(mainEntry!, -200)).toBe(true)
    expect(l.main.scroll.scrollTop).toBe(0)
    expect(detailOf(events.at(-1))).toBeUndefined()

    l.main.scroll.scrollTop = 0
    expect(navigation.scrollBy(mainEntry!, -48)).toBe(true)
    expect(detailOf(events.at(-1))).toEqual({ upwardOverscroll: 48 })

    l.main.scroll.scrollTop = 800
    expect(navigation.scrollBy(mainEntry!, 48)).toBe(true)
    expect(l.main.scroll.scrollTop).toBe(848)
    expect(detailOf(events.at(-1))).toBeUndefined()
    expect(events).toHaveLength(5)
    expect('detail' in events[0]!).toBe(false)
    disposeMain()
  })

  it('refuses to scroll an unmounted, detached, or transcript-less occurrence', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    const disposeMain = b.registerTarget(SID, { variant: 'main', content: l.main.content, sessionId: SID })
    const [mainEntry] = navigation.getSnapshot()
    const intent = vi.fn()
    l.main.scroll.addEventListener('dsh:conversation-scroll-intent', intent)
    disposeMain()
    expect(navigation.scrollBy(mainEntry!, 48)).toBe(false)
    l.main.content.remove()
    expect(navigation.scrollBy(mainEntry!, 48)).toBe(false)
    expect(l.main.scroll.scrollTop).toBe(800)
    expect(intent).not.toHaveBeenCalled()

    const orphan = element('div', { 'data-conversation-content': '', 'data-conversation-variant': 'main' })
    document.body.append(orphan)
    const disposeOrphan = b.registerTarget(undefined, { variant: 'main', content: orphan })
    const [orphanEntry] = navigation.getSnapshot()
    expect(navigation.scrollBy(orphanEntry!, 48)).toBe(false)
    disposeOrphan()
  })

  it('clamps fractional and short-content pixel steps at both scroll edges', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    const disposeMain = b.registerTarget(SID, { variant: 'main', content: l.main.content, sessionId: SID })
    const [mainEntry] = navigation.getSnapshot()
    const scroll = l.main.scroll
    const setMetrics = (clientHeight: number, scrollHeight = 2000): void => {
      Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: clientHeight })
      Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: scrollHeight })
    }
    const step = (pixels: number, from: number): number => {
      scroll.scrollTop = from
      expect(navigation.scrollBy(mainEntry!, pixels)).toBe(true)
      return scroll.scrollTop
    }

    // Fixed 48px steps are independent of viewport height and clamp at both edges.
    setMetrics(401)
    expect(step(-48, 800)).toBe(752)
    setMetrics(600)
    expect(step(48, 800)).toBe(848)
    setMetrics(400)
    expect(step(-48, 20)).toBe(0)
    expect(step(48, 1590)).toBe(1600)

    // Half-page pixel amounts clamp at both edges and preserve fractional viewport heights.
    expect(step(200, 800)).toBe(1000)
    expect(step(-200, 800)).toBe(600)
    expect(step(-200, 50)).toBe(0)
    expect(step(-200, 0)).toBe(0)
    expect(step(200, 1500)).toBe(1600)
    expect(step(200, 1600)).toBe(1600)
    expect(step(-200, 1600)).toBe(1400)
    setMetrics(401)
    expect(step(200.5, 800)).toBe(1000.5)
    expect(step(-200.5, 800)).toBe(599.5)

    // Short content stays at 0, including exact-height and zero-height viewports.
    setMetrics(400, 300)
    expect(step(200, 0)).toBe(0)
    expect(step(-48, 0)).toBe(0)
    setMetrics(400, 400)
    expect(step(-200, 0)).toBe(0)
    setMetrics(0, 1000)
    expect(step(0, 0)).toBe(0)
    disposeMain()
  })

  it('focuses the transcript only for a mounted visible occurrence', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    const disposeMain = b.registerTarget(SID, { variant: 'main', content: l.main.content, sessionId: SID })
    b.registerTarget(SIDE_SID, { variant: 'embedded', content: l.sidechat.content, sessionId: SIDE_SID })
    const [mainEntry] = navigation.getSnapshot()

    l.main.body.focus()
    expect(navigation.focusTranscript(mainEntry!)).toBe(true)
    expect(document.activeElement).toBe(l.main.scroll)

    l.main.editor.focus()
    l.main.content.setAttribute('hidden', '')
    expect(navigation.focusTranscript(mainEntry!)).toBe(false)
    expect(document.activeElement).toBe(l.main.editor)
    l.main.content.removeAttribute('hidden')

    disposeMain()
    l.main.editor.focus()
    expect(navigation.focusTranscript(mainEntry!)).toBe(false)
    expect(document.activeElement).toBe(l.main.editor)
    expect(document.activeElement).not.toBe(l.sidechat.scroll)

    const hero = occurrence(document.body, 'main', undefined, { 'data-content-phase': 'hero' })
    const disposeHero = b.registerTarget(undefined, { variant: 'main', content: hero.content })
    const heroEntry = navigation.getSnapshot().find(view => view.content === hero.content)
    hero.body.focus()
    expect(navigation.focusTranscript(heroEntry!)).toBe(false)
    expect(document.activeElement).toBe(hero.body)
    disposeHero()
  })
})

describe('conversationNavigation view description', () => {
  it('reports scrollport, rightbar ownership, composer availability, and hero state for valid views', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    const disposeMain = b.registerTarget(SID, {
      variant: 'main', content: l.main.content, sessionId: SID,
    })
    const disposeSide = b.registerTarget(SIDE_SID, {
      variant: 'embedded', content: l.sidechat.content, sessionId: SIDE_SID,
    })
    const [mainEntry, sideEntry] = navigation.getSnapshot()

    const mainWithoutSession = navigation.describe(mainEntry!)
    expect(mainWithoutSession).toMatchObject({
      scrollport: l.main.scroll, hero: false, composerAvailable: false,
    })
    expect(mainWithoutSession?.paneId).toBeUndefined()
    expect(mainWithoutSession?.tabId).toBeUndefined()
    const sideWithoutSession = navigation.describe(sideEntry!)
    expect(sideWithoutSession).toMatchObject({
      scrollport: l.sidechat.scroll, paneId: 'sidechat', tabId: 'side-tab',
      hero: false, composerAvailable: false,
    })

    await addSession(b.runtime, SID)
    await addSession(b.runtime, SIDE_SID)
    expect(navigation.describe(mainEntry!)?.composerAvailable).toBe(true)
    expect(navigation.describe(sideEntry!)?.composerAvailable).toBe(true)

    l.main.editor.setAttribute('contenteditable', 'false')
    expect(navigation.describe(mainEntry!)?.composerAvailable).toBe(false)
    l.main.editor.setAttribute('contenteditable', 'true')
    l.main.editor.setAttribute('aria-disabled', 'true')
    expect(navigation.describe(mainEntry!)?.composerAvailable).toBe(false)
    l.main.editor.removeAttribute('aria-disabled')
    l.main.editor.setAttribute('hidden', '')
    expect(navigation.describe(mainEntry!)?.composerAvailable).toBe(false)
    l.main.editor.removeAttribute('hidden')
    l.main.editor.remove()
    expect(navigation.describe(mainEntry!)?.composerAvailable).toBe(false)
    l.main.card.append(l.main.editor)
    expect(navigation.describe(mainEntry!)?.composerAvailable).toBe(true)

    const floatPane = element('div', { 'data-dockkit-float': 'subagent-pane' })
    document.body.append(floatPane)
    const floatOccurrence = occurrence(floatPane, 'embedded', SIDE_SID, { 'data-content-phase': 'active' })
    const disposeFloat = b.registerTarget(SIDE_SID, {
      variant: 'embedded', content: floatOccurrence.content, sessionId: SIDE_SID,
    })
    const floatEntry = navigation.getSnapshot().find(view => view.content === floatOccurrence.content)
    const floatDescription = navigation.describe(floatEntry!)
    expect(floatDescription).toMatchObject({
      scrollport: floatOccurrence.scroll, paneId: 'subagent-pane', hero: false, composerAvailable: true,
    })
    expect(floatDescription?.tabId).toBeUndefined()
    disposeFloat()

    const focusHeroComposer = vi.fn(() => true)
    const hero = occurrence(document.body, 'main', undefined, { 'data-content-phase': 'hero' })
    const disposeHero = b.registerTarget(undefined, {
      variant: 'main', content: hero.content, focusComposer: focusHeroComposer,
    })
    const heroEntry = navigation.getSnapshot().find(view => view.content === hero.content)
    const heroDescription = navigation.describe(heroEntry!)
    expect(heroDescription).toMatchObject({ hero: true, composerAvailable: true })
    expect(heroDescription?.paneId).toBeUndefined()
    expect(heroDescription?.tabId).toBeUndefined()
    expect(focusHeroComposer).not.toHaveBeenCalled()
    disposeHero()

    const plainHero = occurrence(document.body, 'main', undefined, { 'data-content-phase': 'hero' })
    const disposePlainHero = b.registerTarget(undefined, { variant: 'main', content: plainHero.content })
    const plainHeroEntry = navigation.getSnapshot().find(view => view.content === plainHero.content)
    expect(navigation.describe(plainHeroEntry!)?.composerAvailable).toBe(false)
    disposePlainHero()

    l.main.content.setAttribute('hidden', '')
    expect(navigation.describe(mainEntry!)).toBeUndefined()
    l.main.content.removeAttribute('hidden')
    expect(navigation.describe(mainEntry!)).toBeDefined()
    disposeMain()
    expect(navigation.describe(mainEntry!)).toBeUndefined()

    const detached = occurrence(document.body, 'main', SID, { 'data-content-phase': 'active' })
    const disposeDetached = b.registerTarget(SID, {
      variant: 'main', content: detached.content, sessionId: SID,
    })
    const detachedEntry = navigation.getSnapshot().find(view => view.content === detached.content)
    detached.content.remove()
    expect(navigation.describe(detachedEntry!)).toBeUndefined()
    disposeDetached()
    disposeSide()
  })
})

describe('conversationNavigation composer focus', () => {
  it('runs only a mounted sessionless Hero callback and rejects hidden or unregistered views', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    document.body.replaceChildren()
    const sidebar = element('aside', { 'data-sidebar': '' })
    const sidebarButton = element('button') as HTMLButtonElement
    sidebar.append(sidebarButton)
    document.body.append(sidebar)
    const hero = occurrence(document.body, 'main', undefined, { 'data-content-phase': 'hero' })
    const focusComposer = vi.fn((): boolean => {
      hero.editor.focus()
      return document.activeElement === hero.editor
    })
    const disposeHero = b.registerTarget(undefined, {
      variant: 'main', content: hero.content, focusComposer,
    })
    const heroEntry = navigation.getSnapshot().find(view => view.content === hero.content)

    const scope = vi.spyOn(b.runtime.sessions, 'scope')
    expect(navigation.resolve(sidebarButton, 'composer')).toBe(heroEntry)
    expect(navigation.focusComposer(heroEntry!)).toBe(true)
    expect(scope).not.toHaveBeenCalled()
    scope.mockRestore()
    expect(focusComposer).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(hero.editor)

    hero.content.setAttribute('hidden', '')
    expect(navigation.focusComposer(heroEntry!)).toBe(false)
    expect(focusComposer).toHaveBeenCalledOnce()
    hero.content.removeAttribute('hidden')

    disposeHero()
    expect(navigation.focusComposer(heroEntry!)).toBe(false)
    expect(focusComposer).toHaveBeenCalledOnce()

    const plainHero = occurrence(document.body, 'main', undefined, { 'data-content-phase': 'hero' })
    const disposePlainHero = b.registerTarget(undefined, { variant: 'main', content: plainHero.content })
    const plainHeroEntry = navigation.getSnapshot().find(view => view.content === plainHero.content)
    expect(navigation.focusComposer(plainHeroEntry!)).toBe(false)
    disposePlainHero()
  })

  it('focuses a retained Session composer only while its binding, visibility, and editor remain valid', async () => {
    const b = await bench()
    const navigation = requireNavigation(b)
    const l = layout()
    const reference = await addSession(b.runtime, SID)
    const scope = b.runtime.sessions.scope(SID)
    if (scope === undefined) throw new Error('expected retained Session scope')
    const conversation = scope.get('conversation') as {
      input: { for(session: typeof scope): { focus(): void } }
    }
    expect(conversation).toBeDefined()
    const focus = vi.spyOn(conversation.input.for(scope), 'focus')
    const disposeMain = b.registerTarget(SID, {
      variant: 'main', content: l.main.content, sessionId: SID,
    })
    const [mainEntry] = navigation.getSnapshot()

    expect(navigation.describe(mainEntry!)?.composerAvailable).toBe(true)
    expect(navigation.focusComposer(mainEntry!)).toBe(true)
    expect(focus).toHaveBeenCalledOnce()

    l.main.editor.setAttribute('contenteditable', 'false')
    expect(navigation.focusComposer(mainEntry!)).toBe(false)
    l.main.editor.setAttribute('contenteditable', 'true')
    l.main.editor.setAttribute('aria-disabled', 'true')
    expect(navigation.focusComposer(mainEntry!)).toBe(false)
    l.main.editor.removeAttribute('aria-disabled')
    l.main.editor.setAttribute('hidden', '')
    expect(navigation.focusComposer(mainEntry!)).toBe(false)
    l.main.editor.removeAttribute('hidden')
    l.main.editor.remove()
    expect(navigation.focusComposer(mainEntry!)).toBe(false)
    expect(focus).toHaveBeenCalledOnce()
    l.main.card.append(l.main.editor)
    expect(navigation.focusComposer(mainEntry!)).toBe(true)
    expect(focus).toHaveBeenCalledTimes(2)

    disposeMain()
    expect(navigation.focusComposer(mainEntry!)).toBe(false)
    expect(focus).toHaveBeenCalledTimes(2)

    const missing = occurrence(document.body, 'main', 'session-missing' as SessionId, { 'data-content-phase': 'active' })
    const disposeMissing = b.registerTarget('session-missing' as SessionId, {
      variant: 'main', content: missing.content, sessionId: 'session-missing' as SessionId,
    })
    const missingEntry = navigation.getSnapshot().find(view => view.content === missing.content)
    expect(navigation.describe(missingEntry!)?.composerAvailable).toBe(false)
    expect(navigation.focusComposer(missingEntry!)).toBe(false)
    expect(focus).toHaveBeenCalledTimes(2)
    disposeMissing()

    const second = occurrence(document.body, 'main', SID, { 'data-content-phase': 'active' })
    const disposeSecond = b.registerTarget(SID, {
      variant: 'main', content: second.content, sessionId: SID,
    })
    const secondEntry = navigation.getSnapshot().find(view => view.content === second.content)
    reference.release()
    await b.runtime.flush()
    expect(b.runtime.sessions.scope(SID)).toBeUndefined()
    expect(navigation.focusComposer(secondEntry!)).toBe(false)
    expect(focus).toHaveBeenCalledTimes(2)
    disposeSecond()
  })
})

describe('conversation command registration ownership', () => {
  it('stops registering migrated conversation commands while retaining response.stop', async () => {
    const b = await bench()
    expect(b.registeredCommands).toContain('response.stop')
    expect(b.registeredCommands.filter(id => id.startsWith('conversation.'))).toEqual([])
    expect(b.fixedCommands).not.toContain('conversation.focusTranscript')
  })
})
