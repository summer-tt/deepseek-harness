// @vitest-environment jsdom
/** Composer-focused navigation through real shortcut registration, the composer editor, and DOM dispatch. */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { fireEvent } from '@testing-library/dom'
import { $getRoot, $getSelection, $isRangeSelection } from 'lexical'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { installKeyboard } from '../../shortcuts/src/client/dom.ts'
import { ShortcutRegistry } from '../../shortcuts/src/client/registry.ts'
import type { ShortcutBinding, ShortcutConfigSnapshot } from '../../shortcuts/src/protocol.ts'
import type { ChatTurnTarget } from '../../ui-chat/src/client/contract/slots.ts'
import { installTranscriptJumps, installTurnShortcuts } from '../../ui-chat/src/client/turn-shortcuts.ts'
import { installConversationFocusShortcuts, installTranscriptKeys } from '../src/client/focus-shortcuts.ts'
import type { ConversationFocusTarget } from '../src/client/focus-targets.ts'
import { registerComposerKeymap } from '../src/client/input/editor/keymap.ts'
import { DraftEditorRuntime } from '../src/client/input/editor/runtime.ts'

const labels = {
  focusComposer: () => 'Focus composer', scrollHalfPageUp: () => 'Half page up',
  scrollHalfPageDown: () => 'Half page down', composerUnavailable: () => 'Composer unavailable',
  focusTranscriptLeft: () => 'Focus main transcript', focusTranscriptRight: () => 'Focus right transcript',
  scrollSmallUp: () => 'Scroll up slightly', scrollSmallDown: () => 'Scroll down slightly',
}
const keySpecs = {
  escape: ['Escape', 'Escape'], h: ['KeyH', 'h'], l: ['KeyL', 'l'],
  e: ['KeyE', 'e'], y: ['KeyY', 'y'], g: ['KeyG', 'g'],
  u: ['KeyU', 'u'], d: ['KeyD', 'd'], j: ['KeyJ', 'j'], k: ['KeyK', 'k'], i: ['KeyI', 'i'],
  up: ['ArrowUp', 'ArrowUp'], down: ['ArrowDown', 'ArrowDown'], home: ['Home', 'Home'], end: ['End', 'End'],
} as const
const press = (target: Element, key: keyof typeof keySpecs, modifiers: KeyboardEventInit = {}) => {
  const [code, name] = keySpecs[key]
  const event = new KeyboardEvent('keydown', { code, key: name, bubbles: true, cancelable: true, ...modifiers })
  target.dispatchEvent(event)
  return event
}
const el = (tag: string, attrs: Record<string, string> = {}) => {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value)
  return node
}
function modelButton(parent: Element, attributes: Record<string, string> = {}, options: {
  type?: string | null
  disabled?: boolean
} = {}) {
  const button = document.createElement('button')
  if (options.type !== null) button.setAttribute('type', options.type ?? 'button')
  for (const [name, value] of Object.entries(attributes)) button.setAttribute(name, value)
  if (options.disabled === true) button.disabled = true
  button.tabIndex = 0
  parent.append(button)
  return button
}
const prevented = (events: readonly KeyboardEvent[]) => events.map(event => event.defaultPrevented)
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks() })

function occurrence(variant: 'main' | 'embedded', sessionId: string, parent: Element) {
  const content = el('div', { 'data-conversation-content': '', 'data-conversation-variant': variant, 'data-conversation-region': 'chat' })
  const frame = document.createElement('div')
  const scroll = el('div', { 'data-conversation-scroll': '' })
  scroll.tabIndex = -1
  Object.defineProperties(scroll, { clientHeight: { configurable: true, value: 400 }, scrollHeight: { configurable: true, value: 2000 } })
  scroll.scrollTop = 800
  const seat = el('div', { 'data-composer-seat': '', 'data-composer-region': 'composer', 'data-conversation-region': 'composer' })
  const root = el('div', { 'data-composer-input': '', contenteditable: 'true' })
  root.tabIndex = 0
  const card = el('div', { 'data-composer-card': '', tabindex: '-1' })
  card.append(root); seat.append(card); scroll.append(frame, seat); content.append(scroll); parent.append(content)
  const runtime: DraftEditorRuntime = new DraftEditorRuntime({ onUpdate: () => { runtime.refreshProjection() },
    quoteLabels: () => ({ remove: 'Remove quote' }), openReference: () => false, lexicon: () => new Map(), resolveLexicon: () => undefined })
  const dispose = runtime.register()
  runtime.editor.setRootElement(root)
  onTestFinished(() => { dispose(); runtime.editor.setRootElement(null) })
  onTestFinished(registerComposerKeymap(runtime.editor, {
    arbitrate: () => 'pass', space: () => false, dismissPopup: () => {}, recallHistory: () => false,
    canSubmit: () => false, submit: () => {}, intakeFiles: () => {}, pasteText: () => {},
  }))
  const select = (start: number, end: number): void => {
    runtime.editor.update(() => {
      const text = $getRoot().getAllTextNodes()[0]
      if (text !== undefined) text.select(start, end)
    }, { discrete: true })
  }
  runtime.setDraft('keep draft')
  select(2, 6)
  return {
    content, scroll, root, frame, card,
    caret: (offset: number) => { root.focus(); select(offset, offset) },
    target: { variant, content, sessionId: sessionId as SessionId } satisfies ConversationFocusTarget,
    draft: () => runtime.editor.getEditorState().read(() => $getRoot().getTextContent()),
    selection: () => runtime.editor.getEditorState().read(() => {
      const selected = $getSelection()
      return $isRangeSelection(selected)
        ? { anchor: selected.anchor.offset, focus: selected.focus.offset, text: selected.getTextContent() } : null
    }),
  }
}

let revision = 0
function bench(runtime: 'desktop' | 'web' = 'desktop', platform: 'macos' | 'windows' | 'linux' = 'linux',
  beforeKeyboard?: (win: Window) => () => void) {
  document.body.replaceChildren()
  if (Range.prototype.getBoundingClientRect === undefined) {
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() })
    onTestFinished(() => { Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect') })
  }
  const main = occurrence('main', 'session-main', document.body)
  const embedded = occurrence('embedded', 'session-embedded', document.body)
  const focus = vi.fn()
  const embeddedFocus = vi.fn()
  const scopeFor = (spy: ReturnType<typeof vi.fn>) => ({
    get: (name: string) => name === 'conversation' ? { input: { for: () => ({ focus: spy }) } } : undefined,
  })
  const mainScope = scopeFor(focus)
  const embeddedScope = scopeFor(embeddedFocus)
  const sessions = {
    scope: vi.fn((id: SessionId) => id === 'session-main' ? mainScope : id === 'session-embedded' ? embeddedScope : undefined),
  } as unknown as ISessions
  const navigations: [string, string][] = []
  const targets = new Set<ChatTurnTarget>([
    { element: main.frame, occurrence: 'main', navigate: (command) => { navigations.push(['main', command]) },
      jumpToEdge: (edge) => { navigations.push(['main', edge]) } },
    { element: embedded.frame, occurrence: 'embedded', navigate: (command) => { navigations.push(['embedded', command]) },
      jumpToEdge: (edge) => { navigations.push(['embedded', edge]) } },
  ])
  const registry = new ShortcutRegistry(runtime, platform)
  const mounted = () => [main.target, embedded.target]
  const sidebar = { isExpanded: () => true, commandTarget: () => ({ paneId: 'right', tabId: 'active' }) }
  const fixed = new Set<NonNullable<Parameters<typeof installKeyboard>[2]>>()
  const keys = {
    observeFixedInput(callback: NonNullable<Parameters<typeof installKeyboard>[2]>) {
      fixed.add(callback)
      return () => { fixed.delete(callback) }
    },
    describeBinding: () => ({ binding: null, issue: null, keys: [], conflicts: [] }),
  }
  const disposers = [
    installTranscriptJumps(keys, targets),
    installTranscriptKeys({
      ...keys,
      registerFixed: command => registry.registerFixed(command),
    }, mounted, () => 'Focus transcript'),
    installConversationFocusShortcuts(registry, sessions, mounted, labels, () => sidebar),
    installTurnShortcuts(registry, targets, key => key),
  ]
  const early = beforeKeyboard?.(window)
  const disposeKeyboard = installKeyboard(window, registry, (input) => { for (const callback of fixed) callback(input) },
    runtime === 'desktop' && (platform === 'macos' || platform === 'windows'))
  onTestFinished(() => { disposeKeyboard(); for (const dispose of disposers.reverse()) dispose(); early?.() })
  const configure = (bindings: Record<string, ShortcutBinding | null>) => {
    registry.configure({ ...registry.config.getSnapshot(), revision: `revision-${String(++revision)}` as ShortcutConfigSnapshot['revision'],
      document: { schemaVersion: 1, profiles: { [`${runtime}:${platform}`]: bindings } } })
  }
  return { main, embedded, focus, embeddedFocus, navigations, configure, sidebar }
}

describe('composer-focused navigation shortcuts', () => {
  it('requires two distinct g presses in one focused transcript and cancels on timeout or focus change', () => {
    const { main, embedded, navigations } = bench()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10)
    main.root.focus()
    expect(press(main.root, 'g', { shiftKey: true }).defaultPrevented).toBe(false)
    main.scroll.focus()
    press(main.scroll, 'g')
    press(main.scroll, 'g', { repeat: true })
    press(main.scroll, 'g')
    clock.mockReturnValue(3010)
    press(main.scroll, 'g')
    embedded.scroll.focus()
    press(embedded.scroll, 'g')
    expect(navigations).toEqual([])
    press(embedded.scroll, 'g')
    press(embedded.scroll, 'g', { shiftKey: true })
    expect(navigations).toEqual([['embedded', 'start'], ['embedded', 'end']])
  })

  it.each(['macos', 'windows', 'linux'] as const)('repeats only small scrolls in the focused Desktop conversation on %s', (platform) => {
    const { main, embedded } = bench('desktop', platform)
    embedded.root.focus()
    expect(press(embedded.root, 'e', { ctrlKey: true }).defaultPrevented).toBe(false)
    // Lexical may handle Control+Y as redo. Neither key may scroll the conversation.
    press(embedded.root, 'y', { ctrlKey: true })
    expect(embedded.scroll.scrollTop).toBe(800)
    for (const key of ['j', 'k', 'h', 'l'] as const) expect(press(embedded.root, key).defaultPrevented).toBe(false)
    const intent = vi.fn()
    embedded.scroll.addEventListener('dsh:conversation-scroll-intent', intent)
    expect(press(embedded.root, 'escape').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(embedded.scroll)
    expect(intent).not.toHaveBeenCalled()
    for (let i = 0; i < 5; i++) expect(press(embedded.scroll, 'j', { repeat: i > 0 }).defaultPrevented).toBe(true)
    expect(embedded.scroll.scrollTop).toBe(1040)
    press(embedded.scroll, 'k')
    press(embedded.scroll, 'k', { repeat: true })
    press(embedded.scroll, 'u', { ctrlKey: true, repeat: true })
    press(embedded.scroll, 'd', { ctrlKey: true, repeat: true })
    expect(intent).toHaveBeenCalledTimes(7)
    expect([main.scroll.scrollTop, embedded.scroll.scrollTop]).toEqual([800, 944])
    press(embedded.scroll, 'e', { ctrlKey: true })
    press(embedded.scroll, 'e', { ctrlKey: true, repeat: true })
    expect(embedded.scroll.scrollTop).toBe(1040)
    press(embedded.scroll, 'y', { ctrlKey: true })
    expect([main.scroll.scrollTop, embedded.scroll.scrollTop]).toEqual([800, 992])
    expect(document.activeElement).toBe(embedded.scroll)
    expect(embedded.draft()).toBe('keep draft')
  })

  it.each(['macos', 'windows', 'linux'] as const)('uses bare keys in the active Web transcript on %s', (platform) => {
    const { main, embedded, embeddedFocus, sidebar } = bench('web', platform)
    const keys = platform === 'macos' ? { metaKey: true, altKey: true } : { ctrlKey: true, altKey: true }
    main.root.focus()
    expect(press(main.root, 'e', keys).defaultPrevented).toBe(false)
    expect(press(main.root, 'y', keys).defaultPrevented).toBe(false)
    press(main.root, 'escape')
    expect(document.activeElement).toBe(main.scroll)
    expect(press(main.scroll, 'j').defaultPrevented).toBe(true)
    expect(main.scroll.scrollTop).toBe(848)
    press(main.scroll, 'k')
    expect(main.scroll.scrollTop).toBe(800)
    embedded.content.dataset.dockkitPane = 'right'
    embedded.content.dataset.sidebarRightTab = 'other'
    press(main.scroll, 'l')
    expect(document.activeElement).toBe(main.scroll)
    embedded.content.dataset.sidebarRightTab = 'active'
    sidebar.isExpanded = () => false
    press(main.scroll, 'l')
    expect(document.activeElement).toBe(main.scroll)
    sidebar.isExpanded = () => true
    press(main.scroll, 'l')
    expect(document.activeElement).toBe(embedded.scroll)
    press(embedded.scroll, 'i')
    expect(embeddedFocus).toHaveBeenCalledOnce()
    press(embedded.scroll, 'h')
    expect(document.activeElement).toBe(main.scroll)
  })

  it('leaves Escape to composition, local controls and the Hero', () => {
    const { main } = bench()
    main.root.focus()
    for (const options of [{ repeat: true }, { shiftKey: true }, { isComposing: true }]) press(main.root, 'escape', options)
    expect(document.activeElement).toBe(main.root)
    main.root.addEventListener('keydown', (event) => { event.preventDefault() }, { once: true })
    press(main.root, 'escape')
    expect(document.activeElement).toBe(main.root)
    main.content.dataset.contentPhase = 'hero'
    press(main.root, 'escape')
    expect(document.activeElement).toBe(main.root)
  })

  it('respects remapping, unbinding and other input owners', () => {
    const { main, configure } = bench()
    const input = el('input')
    const terminal = el('div', { class: 'xterm' })
    main.content.append(input, terminal)
    for (const target of [input, terminal]) {
      expect(press(target, 'e', { ctrlKey: true }).defaultPrevented).toBe(false)
      expect(press(target, 'y', { ctrlKey: true }).defaultPrevented).toBe(false)
    }
    configure({ 'conversation.scrollSmallDown': { code: 'KeyJ', modifiers: ['alt'] }, 'conversation.scrollSmallUp': null })
    for (const key of ['e', 'y'] as const) expect(press(document.body, key, { ctrlKey: true }).defaultPrevented).toBe(false)
    expect(press(document.body, 'j', { altKey: true }).defaultPrevented).toBe(false)
    main.scroll.focus()
    expect(press(main.scroll, 'k').defaultPrevented).toBe(false)
    press(main.scroll, 'j', { altKey: true })
    expect(main.scroll.scrollTop).toBe(848)
  })

  it.each(['macos', 'windows', 'linux'] as const)(
    'runs composer scroll and turn navigation in the owning conversation on desktop %s', (platform) => {
      const b = bench('desktop', platform)
      const selection = b.main.selection()
      expect(selection).toEqual({ anchor: 2, focus: 6, text: 'ep d' })
      expect(b.embedded.selection()).toEqual(selection)
      b.main.root.focus()
      expect(prevented([press(b.main.root, 'd', { ctrlKey: true }), press(b.main.root, 'up', { ctrlKey: true })]))
        .toEqual([true, true])
      expect([b.main.scroll.scrollTop, b.embedded.scroll.scrollTop]).toEqual([1000, 800])
      expect(b.navigations).toEqual([['main', 'previous']])
      expect([b.main.draft(), b.main.selection()]).toEqual(['keep draft', selection])
      b.embedded.root.focus()
      expect(prevented([press(b.embedded.root, 'u', { ctrlKey: true }), press(b.embedded.root, 'down', { ctrlKey: true })]))
        .toEqual([true, true])
      expect([b.embedded.scroll.scrollTop, b.main.scroll.scrollTop]).toEqual([600, 1000])
      expect(b.navigations).toEqual([['main', 'previous'], ['embedded', 'next']])
      expect([b.embedded.draft(), b.embedded.selection()]).toEqual(['keep draft', selection])
    },
  )
  it.each(['macos', 'windows', 'linux'] as const)(
    'keeps existing Web default bindings in the focused composer on web %s', (platform) => {
      const b = bench('web', platform)
      const primary = platform === 'macos' ? { metaKey: true } : { ctrlKey: true }
      b.main.root.focus()
      press(b.main.root, 'u', { ctrlKey: true }); press(b.main.root, 'up', { ctrlKey: true })
      expect([b.main.scroll.scrollTop, b.navigations]).toEqual([800, []])
      const defaults = [
        press(b.main.root, 'u', { ...primary, altKey: true }), press(b.main.root, 'd', { ...primary, altKey: true }),
        press(b.main.root, 'up', { ...primary, shiftKey: true }), press(b.main.root, 'down', { ...primary, shiftKey: true }),
        press(b.main.root, 'home', { ...primary, shiftKey: true }), press(b.main.root, 'end', { ...primary, shiftKey: true }),
      ]
      expect(prevented(defaults)).toEqual([true, true, true, true, true, true])
      expect([b.main.scroll.scrollTop, b.navigations]).toEqual([800,
        [['main', 'previous'], ['main', 'next'], ['main', 'first'], ['main', 'last']]])
    },
  )
  it.each(['macos', 'windows', 'linux'] as const)(
    'navigates first and last turns from the focused main and embedded composer on desktop %s', (platform) => {
      const b = bench('desktop', platform)
      const selection = b.main.selection()
      b.main.root.focus()
      expect(prevented([press(b.main.root, 'home', { ctrlKey: true }), press(b.main.root, 'end', { ctrlKey: true })]))
        .toEqual([true, true])
      expect(b.navigations).toEqual([['main', 'first'], ['main', 'last']])
      expect([b.main.draft(), b.main.selection()]).toEqual(['keep draft', selection])
      b.embedded.root.focus()
      expect(prevented([press(b.embedded.root, 'end', { ctrlKey: true }), press(b.embedded.root, 'home', { ctrlKey: true })]))
        .toEqual([true, true])
      expect(b.navigations).toEqual([['main', 'first'], ['main', 'last'], ['embedded', 'last'], ['embedded', 'first']])
      expect([b.embedded.draft(), b.embedded.selection()]).toEqual(['keep draft', selection])
      b.main.root.focus()
      for (const key of ['home', 'end'] as const) press(b.main.root, key)
      expect(b.navigations).toHaveLength(4)
    },
  )
  it.each(['body', 'documentElement'] as const)(
    'navigates main-session turns and half pages from %s focus', (focus) => {
      const b = bench('desktop', 'linux')
      const selection = b.main.selection()
      const target = focus === 'body' ? document.body : document.documentElement
      expect(prevented([press(target, 'home', { ctrlKey: true }), press(target, 'd', { ctrlKey: true })]))
        .toEqual([true, true])
      expect([b.main.scroll.scrollTop, b.navigations]).toEqual([1000, [['main', 'first']]])
      expect(prevented([press(target, 'end', { ctrlKey: true }), press(target, 'u', { ctrlKey: true })]))
        .toEqual([true, true])
      expect([b.main.scroll.scrollTop, b.navigations]).toEqual([800, [['main', 'first'], ['main', 'last']]])
      expect(prevented([press(target, 'up', { ctrlKey: true }), press(target, 'down', { ctrlKey: true })]))
        .toEqual([true, true])
      expect(b.navigations).toEqual([['main', 'first'], ['main', 'last'], ['main', 'previous'], ['main', 'next']])
      expect(b.embedded.scroll.scrollTop).toBe(800)
      expect([b.main.draft(), b.main.selection()]).toEqual(['keep draft', selection])
    },
  )
  it('navigates main-session turns and half pages after background focus becomes active', () => {
    const b = bench('desktop', 'linux')
    b.main.root.focus()
    document.body.tabIndex = -1
    document.body.focus()
    expect(document.activeElement).toBe(document.body)
    expect(prevented([
      press(document.activeElement as Element, 'home', { ctrlKey: true }),
      press(document.activeElement as Element, 'd', { ctrlKey: true }),
    ])).toEqual([true, true])
    expect([b.main.scroll.scrollTop, b.navigations]).toEqual([1000, [['main', 'first']]])
    expect(press(document.activeElement as Element, 'i').defaultPrevented).toBe(true)
    expect(b.focus).toHaveBeenCalledOnce()
  })
  it.each(['body', 'documentElement'] as const)(
    'focuses the unique main composer with i from %s focus', (focus) => {
      const b = bench('desktop', 'linux')
      const selection = b.main.selection()
      const target = focus === 'body' ? document.body : document.documentElement
      expect(press(target, 'i').defaultPrevented).toBe(true)
      expect(b.focus).toHaveBeenCalledOnce()
      expect([b.main.draft(), b.main.selection()]).toEqual(['keep draft', selection])
    },
  )
  it('does not focus a disabled main composer from document background i', () => {
    const b = bench('desktop', 'linux')
    b.main.root.setAttribute('contenteditable', 'false')
    press(document.body, 'i')
    expect(b.focus).not.toHaveBeenCalled()
    b.main.root.setAttribute('contenteditable', 'true')
    b.main.root.setAttribute('aria-disabled', 'true')
    press(document.body, 'i')
    expect(b.focus).not.toHaveBeenCalled()
  })
  it.each(['main', 'embedded'] as const)(
    'focuses the %s composer from its ordinary composer-card button with i', (variant) => {
      const b = bench('desktop', 'linux')
      const selection = b.main.selection()
      const owner = variant === 'main' ? b.main : b.embedded
      const other = variant === 'main' ? b.embedded : b.main
      const button = variant === 'main'
        ? modelButton(owner.card)
        : modelButton(owner.card, { 'aria-haspopup': 'dialog', 'aria-expanded': 'false' })
      button.focus()
      expect(prevented([
        press(button, 'u', { ctrlKey: true }), press(button, 'd', { ctrlKey: true }),
        press(button, 'up', { ctrlKey: true }), press(button, 'down', { ctrlKey: true }),
        press(button, 'home', { ctrlKey: true }), press(button, 'end', { ctrlKey: true }),
      ])).toEqual([false, false, false, false, false, false])
      expect([b.main.scroll.scrollTop, b.embedded.scroll.scrollTop, b.navigations]).toEqual([800, 800, []])
      expect(press(button, 'i').defaultPrevented).toBe(true)
      expect(variant === 'main' ? b.focus : b.embeddedFocus).toHaveBeenCalledOnce()
      expect(variant === 'main' ? b.embeddedFocus : b.focus).not.toHaveBeenCalled()
      expect([owner.draft(), owner.selection()]).toEqual(['keep draft', selection])
      expect([other.draft(), other.selection()]).toEqual(['keep draft', selection])
    },
  )
  it('focuses from plain and closed-menu composer-card buttons', () => {
    const b = bench('desktop', 'linux')
    const selection = b.main.selection()
    const buttons = [
      modelButton(b.main.card),
      modelButton(b.main.card, { 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }),
      modelButton(b.main.card, { 'aria-haspopup': 'menu', 'aria-expanded': 'false' }),
    ]
    for (const button of buttons) {
      button.focus()
      expect(press(button, 'i').defaultPrevented).toBe(true)
    }
    expect(b.focus).toHaveBeenCalledTimes(3)
    expect([b.main.draft(), b.main.selection()]).toEqual(['keep draft', selection])
  })
  it('protects expanded, non-ordinary, overlaid, modal, terminal, editor-internal, and IME model buttons', () => {
    const b = bench('desktop', 'linux')
    const nonButton = el('div', { role: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', tabindex: '0' })
    b.main.card.append(nonButton)
    const controls: HTMLElement[] = [
      modelButton(b.main.card, { 'aria-expanded': 'true' }),
      modelButton(b.main.card, { 'aria-haspopup': 'menu', 'aria-expanded': 'true' }),
      modelButton(b.main.card, {}, { type: 'submit' }),
      modelButton(b.main.card, {}, { type: 'reset' }),
      modelButton(b.main.card, {}, { type: null }),
      modelButton(b.main.card, {}, { disabled: true }),
      nonButton,
    ]
    const overlay = el('div', { 'data-composer-overlay': '' })
    b.main.card.append(overlay)
    const terminal = el('div', { class: 'xterm' })
    b.main.card.append(terminal)
    const editorButton = modelButton(b.main.root)
    controls.push(modelButton(overlay), modelButton(terminal), editorButton)
    for (const control of controls) {
      control.focus()
      expect(press(control, 'i').defaultPrevented, control.outerHTML.slice(0, 120)).toBe(false)
    }
    expect(b.focus).not.toHaveBeenCalled()

    const menu = el('div', { 'data-menu-popup': '' })
    const menuButton = modelButton(menu)
    b.main.card.append(menu)
    menuButton.focus()
    press(menuButton, 'i')
    expect(b.focus).not.toHaveBeenCalled()
    menu.remove()

    const modal = el('div', { role: 'dialog', 'aria-modal': 'true' })
    document.body.append(modal)
    const modalButton = modelButton(b.main.card)
    modalButton.focus()
    press(modalButton, 'i')
    expect(b.focus).not.toHaveBeenCalled()
    modal.remove()

    fireEvent.compositionStart(modalButton)
    expect(press(modalButton, 'i').defaultPrevented).toBe(false)
    expect(b.focus).not.toHaveBeenCalled()
    fireEvent.compositionEnd(modalButton)
    fireEvent.keyUp(modalButton)
    expect(press(modalButton, 'i').defaultPrevented).toBe(true)
    expect(b.focus).toHaveBeenCalledOnce()
    editorButton.remove()
  })
  it('honors customized and cleared bindings while leaving keys to the target and history', () => {
    const b = bench('desktop', 'linux')
    const targetKeys: string[] = []
    const historyKeys: string[] = []
    b.main.root.addEventListener('keydown', (event) => { targetKeys.push(event.code) })
    const history = (event: KeyboardEvent): void => {
      if (!event.defaultPrevented && event.ctrlKey && (event.code === 'ArrowUp' || event.code === 'ArrowDown')) {
        historyKeys.push(event.code)
      }
    }
    window.addEventListener('keydown', history, true)
    onTestFinished(() => { window.removeEventListener('keydown', history, true) })
    b.main.caret(0)
    const boundUp = press(b.main.root, 'up', { ctrlKey: true })
    b.main.caret(10)
    const boundDown = press(b.main.root, 'down', { ctrlKey: true })
    expect([boundUp.defaultPrevented, boundDown.defaultPrevented]).toEqual([true, true])
    expect([b.navigations, historyKeys, targetKeys]).toEqual([[['main', 'previous'], ['main', 'next']], [], []])
    b.navigations.length = 0
    b.configure({
      'conversation.scrollHalfPageDown': { code: 'KeyJ', modifiers: ['alt'] },
      'chat.turn.previous': { code: 'KeyK', modifiers: ['alt'] },
    })
    b.main.root.focus()
    expect(prevented([press(b.main.root, 'd', { ctrlKey: true }), press(b.main.root, 'up', { ctrlKey: true })]))
      .toEqual([false, false])
    expect([b.main.scroll.scrollTop, b.navigations]).toEqual([800, []])
    expect([historyKeys, targetKeys]).toEqual([['ArrowUp'], ['KeyD', 'ArrowUp']])
    expect(prevented([press(b.main.root, 'j', { altKey: true }), press(b.main.root, 'k', { altKey: true })]))
      .toEqual([true, true])
    expect([b.main.scroll.scrollTop, b.navigations]).toEqual([1000, [['main', 'previous']]])
    expect([historyKeys, targetKeys]).toEqual([['ArrowUp'], ['KeyD', 'ArrowUp']])
    b.configure({ 'conversation.scrollHalfPageDown': null, 'chat.turn.previous': null })
    expect(prevented([press(b.main.root, 'd', { ctrlKey: true }), press(b.main.root, 'up', { ctrlKey: true })]))
      .toEqual([false, false])
    expect([b.main.scroll.scrollTop, b.navigations]).toEqual([1000, [['main', 'previous']]])
    expect([historyKeys, targetKeys]).toEqual([['ArrowUp', 'ArrowUp'], ['KeyD', 'ArrowUp', 'KeyD', 'ArrowUp']])
  })
  it('prefers bound shortcuts over target preventDefault and respects an earlier window default', () => {
    const b = bench('desktop', 'linux', (win) => {
      const early = (event: KeyboardEvent): void => { if (event.code === 'KeyU' && event.ctrlKey) event.preventDefault() }
      win.addEventListener('keydown', early, true)
      return () => { win.removeEventListener('keydown', early, true) }
    })
    const seen: string[] = []
    const consume = (event: KeyboardEvent): void => { seen.push(event.code); event.preventDefault() }
    b.main.root.addEventListener('keydown', consume)
    onTestFinished(() => { b.main.root.removeEventListener('keydown', consume) })
    b.main.root.focus()
    expect(press(b.main.root, 'u', { ctrlKey: true }).defaultPrevented).toBe(true)
    expect([b.main.scroll.scrollTop, b.navigations]).toEqual([800, []])
    seen.length = 0
    expect(press(b.main.root, 'up', { ctrlKey: true }).defaultPrevented).toBe(true)
    expect([b.main.scroll.scrollTop, b.navigations, seen]).toEqual([800, [['main', 'previous']], []])
  })
  it('keeps other editables, terminals, disabled inputs, first/last keys, and unmodified focus key protected', () => {
    const b = bench('desktop', 'windows')
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    const ordinary = Object.assign(document.createElement('div'), { tabIndex: 0 })
    ordinary.setAttribute('contenteditable', 'true')
    const terminal = Object.assign(document.createElement('div'), { tabIndex: 0 })
    terminal.setAttribute('class', 'xterm')
    const disabled = Object.assign(document.createElement('div'), { tabIndex: 0 })
    disabled.setAttribute('data-composer-input', '')
    disabled.setAttribute('contenteditable', 'false')
    const sidebar = el('aside', { 'data-sidebar': '' })
    const sidebarButton = document.createElement('button')
    sidebar.append(sidebarButton)
    const outside = document.createElement('button')
    document.body.append(sidebar, outside)
    b.main.content.append(input, textarea, select, ordinary, terminal, disabled)
    for (const target of [input, textarea, select, ordinary, terminal, disabled, sidebarButton, outside]) {
      target.focus()
      for (const key of ['u', 'd', 'up', 'down', 'home', 'end'] as const) {
        expect(press(target, key, { ctrlKey: true }).defaultPrevented).toBe(false)
      }
      if (target !== sidebarButton) expect(press(target, 'i').defaultPrevented).toBe(false)
    }
    expect(b.focus).not.toHaveBeenCalled()
    b.main.root.focus()
    for (const key of ['up', 'down', 'home', 'end'] as const) press(b.main.root, key)
    expect(b.navigations).toEqual([])
    expect(press(b.main.root, 'i').defaultPrevented).toBe(false)
    expect(b.focus).not.toHaveBeenCalled()
    const page = document.createElement('button')
    b.main.content.append(page)
    page.focus()
    expect(press(page, 'i').defaultPrevented).toBe(true)
    expect(b.focus).toHaveBeenCalledOnce()
    const targetKeys: string[] = []
    b.main.root.addEventListener('keydown', (event) => { targetKeys.push(event.code) })
    b.main.root.focus()
    b.configure({ 'conversation.scrollHalfPageDown': { code: 'KeyJ', modifiers: [] } })
    expect(press(b.main.root, 'j').defaultPrevented).toBe(false)
    b.configure({ 'conversation.scrollHalfPageDown': { code: 'KeyJ', modifiers: ['shift'] } })
    expect(press(b.main.root, 'j', { shiftKey: true }).defaultPrevented).toBe(false)
    expect([b.main.scroll.scrollTop, b.navigations, targetKeys]).toEqual([800, [], ['KeyJ', 'KeyJ']])
    const modal = el('div', { role: 'dialog', 'aria-modal': 'true' })
    b.main.content.append(modal)
    b.main.root.focus()
    press(b.main.root, 'u', { ctrlKey: true }); press(b.main.root, 'up', { ctrlKey: true })
    expect([b.main.scroll.scrollTop, b.navigations]).toEqual([800, []])
  })
  it('keeps IME composition protected and restores composer shortcuts afterwards', () => {
    const b = bench('desktop', 'linux')
    b.main.root.focus()
    fireEvent.compositionStart(b.main.root)
    expect([press(b.main.root, 'u', { ctrlKey: true }).defaultPrevented, b.main.scroll.scrollTop]).toEqual([false, 800])
    fireEvent.compositionEnd(b.main.root)
    fireEvent.keyUp(b.main.root)
    expect([press(b.main.root, 'd', { ctrlKey: true, isComposing: true }).defaultPrevented, b.main.scroll.scrollTop])
      .toEqual([false, 800])
    expect([press(b.main.root, 'u', { ctrlKey: true }).defaultPrevented, b.main.scroll.scrollTop]).toEqual([true, 600])
    fireEvent.compositionStart(document.body)
    expect(press(document.body, 'i').defaultPrevented).toBe(false)
    expect(b.focus).not.toHaveBeenCalled()
    fireEvent.compositionEnd(document.body)
    fireEvent.keyUp(document.body)
    expect(press(document.body, 'i').defaultPrevented).toBe(true)
    expect(b.focus).toHaveBeenCalledOnce()
  })
})
