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
import { installTurnShortcuts } from '../../ui-chat/src/client/turn-shortcuts.ts'
import { installConversationFocusShortcuts } from '../src/client/focus-shortcuts.ts'
import type { ConversationFocusTarget } from '../src/client/focus-targets.ts'
import { registerComposerKeymap } from '../src/client/input/editor/keymap.ts'
import { DraftEditorRuntime } from '../src/client/input/editor/runtime.ts'

const labels = {
  focusComposer: () => 'Focus composer', scrollHalfPageUp: () => 'Half page up',
  scrollHalfPageDown: () => 'Half page down', composerUnavailable: () => 'Composer unavailable',
}
const keySpecs = {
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
  seat.append(root); scroll.append(seat); content.append(frame, scroll); parent.append(content)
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
    content, scroll, root, frame,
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
  const scope = { get: (name: string) => name === 'conversation' ? { input: { for: () => ({ focus }) } } : undefined }
  const sessions = { scope: vi.fn((id: SessionId) => id === 'session-main' ? scope : undefined) } as unknown as ISessions
  const navigations: [string, string][] = []
  const targets = new Set<ChatTurnTarget>([
    { element: main.frame, occurrence: 'main', navigate: (command) => { navigations.push(['main', command]) } },
    { element: embedded.frame, occurrence: 'embedded', navigate: (command) => { navigations.push(['embedded', command]) } },
  ])
  const registry = new ShortcutRegistry(runtime, platform)
  const disposers = [
    installConversationFocusShortcuts(registry, sessions, () => [main.target, embedded.target], labels),
    installTurnShortcuts(registry, targets, key => key),
  ]
  const early = beforeKeyboard?.(window)
  const disposeKeyboard = installKeyboard(window, registry, undefined,
    runtime === 'desktop' && (platform === 'macos' || platform === 'windows'))
  onTestFinished(() => { disposeKeyboard(); for (const dispose of disposers.reverse()) dispose(); early?.() })
  const configure = (bindings: Record<string, ShortcutBinding | null>) => {
    registry.configure({ ...registry.config.getSnapshot(), revision: `revision-${String(++revision)}` as ShortcutConfigSnapshot['revision'],
      document: { schemaVersion: 1, profiles: { [`${runtime}:${platform}`]: bindings } } })
  }
  return { main, embedded, focus, navigations, configure }
}

describe('composer-focused navigation shortcuts', () => {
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
