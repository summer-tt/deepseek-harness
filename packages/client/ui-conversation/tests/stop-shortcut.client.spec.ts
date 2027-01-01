// @vitest-environment jsdom
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type { ShortcutCommand, ShortcutContext, ShortcutFixedInput, ShortcutGesture, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import { makeTranslate, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { ShortcutRegistry } from '../../shortcuts/src/client/registry.ts'
import { installKeyboard } from '../../shortcuts/src/client/dom.ts'
import type { ShortcutBinding, ShortcutCommandId, ShortcutConfigSnapshot } from '../../shortcuts/src/protocol.ts'
import { UiConversation } from '../src/client/conversation/assembly.ts'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { ConversationController } from '../src/client/service.ts'
import { installStopShortcut } from '../src/client/stop-shortcut.ts'
import { zh } from '../src/client/locales.ts'

const disposers: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  document.body.replaceChildren()
  vi.useRealTimers()
})

const stopId = 'response.stop' as ShortcutCommandId
const navigatorDefaults: ShortcutCommand['defaults'] = {
  'desktop:macos': { code: 'KeyD', modifiers: ['control', 'shift'] },
  'desktop:windows': { code: 'KeyD', modifiers: ['control', 'shift'] },
  'desktop:linux': { code: 'KeyD', modifiers: ['control', 'shift'] },
  'web:macos': { code: 'KeyX', modifiers: ['primary', 'alt'] },
  'web:windows': { code: 'KeyX', modifiers: ['primary', 'alt'] },
  'web:linux': { code: 'KeyX', modifiers: ['primary', 'alt'] },
}

type Shell = 'desktop' | 'web'
type Platform = 'macos' | 'windows' | 'linux'

const contributionProfiles = [
  { shell: 'desktop', platform: 'macos', keys: ['⌃', '⇧', 'D'], key: 'KeyD',
    binding: { code: 'KeyD', modifiers: ['control', 'shift'] }, init: { ctrlKey: true, shiftKey: true } },
  { shell: 'desktop', platform: 'windows', keys: ['Ctrl', '+', 'Shift', '+', 'D'], key: 'KeyD',
    binding: { code: 'KeyD', modifiers: ['control', 'shift'] }, init: { ctrlKey: true, shiftKey: true } },
  { shell: 'desktop', platform: 'linux', keys: ['Ctrl', 'Shift', 'D'], key: 'KeyD',
    binding: { code: 'KeyD', modifiers: ['control', 'shift'] }, init: { ctrlKey: true, shiftKey: true } },
  { shell: 'web', platform: 'macos', keys: ['⌥', '⌘', 'X'], key: 'KeyX',
    binding: { code: 'KeyX', modifiers: ['alt', 'meta'] }, init: { altKey: true, metaKey: true } },
  { shell: 'web', platform: 'windows', keys: ['Ctrl', '+', 'Alt', '+', 'X'], key: 'KeyX',
    binding: { code: 'KeyX', modifiers: ['control', 'alt'] }, init: { ctrlKey: true, altKey: true } },
  { shell: 'web', platform: 'linux', keys: ['Ctrl', 'Alt', 'X'], key: 'KeyX',
    binding: { code: 'KeyX', modifiers: ['control', 'alt'] }, init: { ctrlKey: true, altKey: true } },
] as const satisfies readonly {
  shell: Shell
  platform: Platform
  keys: readonly string[]
  key: string
  binding: ShortcutBinding
  init: KeyboardEventInit
}[]

type BenchShortcuts = Pick<Shortcuts, 'register' | 'catalog' | 'config' | 'fixedCatalog' | 'stopSequenceMs'
  | 'observeFixedInput' | 'registerFixed'> & { contributeDefaults: NonNullable<Shortcuts['contributeDefaults']> }

interface BenchOptions {
  legacyInput?: 'before' | 'after'
}

async function bench(shell: Shell = 'desktop', platform: Platform = 'linux', options: BenchOptions = {}) {
  const runtime = await SlotTestRuntime.create()
  disposers.push(() => runtime.dispose())
  const cancel = vi.fn(() => Promise.resolve({ ok: true as const, value: { accepted: true as const } }))
  await runtime.sessions.add({ id: 's1', snapshot: { running: true }, session: { cancel }, events: [
    { type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } },
  ] })
  const reference = runtime.sessions.retain('s1' as SessionId)
  await reference.ready
  disposers.push(() => { reference.release() })
  const hub = new InputHub(runtime.ctx, makeTranslate(zh, {}))
  const fiber = runtime.ctx.plugin(ConversationController, {
    input: hub, blocks: new ComposerBlockRegistry(), maxConcurrentFileUploads: createSnapshotStore(2),
  })
  await fiber.await()
  const conversation = new UiConversation(runtime.ctx, runtime.sessions)
  const registry = new ShortcutRegistry(shell, platform)
  const keys = vi.fn()
  const stop = (sessionId: SessionId): void => {
    const scoped = runtime.sessions.scope(sessionId)!.get('conversation') as ConversationController
    void scoped.cancel()
  }
  const fixedListeners = new Set<(input: ShortcutFixedInput) => void>()
  const deliverFixed = (input: ShortcutFixedInput): void => {
    let consumed = false
    for (const listener of [...fixedListeners]) {
      if (!fixedListeners.has(listener)) continue
      listener(input.type === 'reset' ? input : { ...input,
        gesture: { ...input.gesture, defaultPrevented: input.gesture.defaultPrevented || consumed },
        consume: () => { consumed = true; input.consume() } })
    }
  }
  let stopSequenceMs = 500
  const shortcuts: BenchShortcuts = {
    register: command => registry.register(command),
    catalog: registry.catalog,
    config: registry.config,
    fixedCatalog: registry.fixedCatalog,
    get stopSequenceMs() { return stopSequenceMs },
    observeFixedInput: (listener) => {
      fixedListeners.add(listener)
      return () => { fixedListeners.delete(listener) }
    },
    registerFixed: command => registry.registerFixed(command),
    contributeDefaults: (id, defaults) => registry.contributeDefaults(id, defaults),
  }
  const legacy = { focusSwitch: vi.fn() }
  const installLegacyInput = (): void => {
    disposers.push(shortcuts.registerFixed({
      id: 'legacy.focus' as ShortcutCommandId, label: () => 'Legacy focus', keys: ['Esc'],
      bindings: [{ code: 'Escape', modifiers: [] }], group: 'input',
    }), shortcuts.observeFixedInput((input) => {
      if (input.type === 'reset') return
      const { gesture, context } = input
      if (gesture.code !== 'Escape' || gesture.repeat || gesture.composing || gesture.defaultPrevented
        || gesture.control || gesture.alt || gesture.shift || gesture.meta || context.modal !== null
        || context.region !== 'editable' || !(context.target instanceof Element)
        || !context.target.matches('[data-composer-input]')) return
      legacy.focusSwitch()
      input.consume()
    }))
  }
  if (options.legacyInput === 'before') installLegacyInput()
  const dispose = installStopShortcut(shortcuts, runtime.sessions,
    binding => conversation.binding(binding).openTurn, runtime.ctx.uiSession, stop, () => 'Stop', keys)
  disposers.push(dispose, installKeyboard(window, registry, deliverFixed, shell === 'desktop' && platform !== 'linux'))
  if (options.legacyInput === 'after') installLegacyInput()
  const root = document.createElement('div')
  root.dataset.conversationSession = 's1'
  root.dataset.conversationRegion = 'chat'
  root.tabIndex = -1
  document.body.append(root)
  const input = document.createElement('textarea')
  input.dataset.conversationRegion = 'composer'
  input.dataset.composerInput = ''
  root.append(input)
  input.focus()
  const send = (code: string, init: KeyboardEventInit = {}, target: Element = input): boolean =>
    target.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...init }))
  const press = (overrides: Partial<ShortcutGesture> = {}, context: Partial<ShortcutContext> = {}) => {
    const consume = vi.fn()
    registry.dispatch({ code: 'KeyD', control: true, alt: false, shift: true,
      meta: false, repeat: false, composing: false, defaultPrevented: false, ...overrides },
    { region: 'editable', modal: null, target: input, ...context }, consume)
    return consume
  }
  const fixedKey = (gesture: Partial<ShortcutGesture> = {}, context: Partial<ShortcutContext> = {}) => {
    const consume = vi.fn()
    deliverFixed({ type: 'keydown', gesture: { code: 'Escape', control: false, alt: false, shift: false,
      meta: false, repeat: false, composing: false, defaultPrevented: false, ...gesture },
    context: { region: 'editable', modal: null, target: input, ...context }, consume })
    return consume
  }
  const configureDocument = (overrides: Record<string, ShortcutBinding | null>,
    status: ShortcutConfigSnapshot['status'] = 'ready') => {
    registry.configure({ ...registry.config.getSnapshot(),
      revision: JSON.stringify({ overrides, status }) as ShortcutConfigSnapshot['revision'],
      status, error: status === 'unreadable' ? 'invalid' : null,
      document: { schemaVersion: 1, profiles: { [`${shell}:${platform}`]: overrides } } })
  }
  const configure = (binding: ShortcutBinding | null) => configureDocument({ [stopId]: binding })
  const reset = () => configureDocument({})
  const setStatus = (status: ShortcutConfigSnapshot['status']) => configureDocument({}, status)
  const contribute = (defaults: ShortcutCommand['defaults'] = navigatorDefaults) => {
    const off = shortcuts.contributeDefaults(stopId, defaults)
    disposers.push(off)
    return off
  }
  const entry = () => registry.catalog.getSnapshot().find(row => row.id === stopId)
  return { runtime, cancel, input, root, reference, press, send, fixedKey, dispose, registry, shortcuts, keys,
    legacy, configure, reset, setStatus, contribute, entry,
    setStopSequenceMs: (value: number) => { stopSequenceMs = value },
    events: reference.binding.eventSource as MutableSessionEventSource }
}

type StopBench = Awaited<ReturnType<typeof bench>>
const modeTransitions: readonly [string, (b: StopBench) => void][] = [
  ['temporary contribution', (b) => { const remove = b.contribute(); remove() }],
  ['explicit disable and reset', (b) => { b.configure(null); b.reset() }],
  ['unreadable configuration', (b) => { b.setStatus('unreadable'); b.setStatus('ready') }],
  ['input-group single Escape owner mount and unmount', (b) => {
    const release = b.shortcuts.registerFixed({ id: 'other.focus' as ShortcutCommandId, label: () => 'Other focus',
      keys: ['Esc'], bindings: [{ code: 'Escape', modifiers: [] }], group: 'input' })
    release()
  }],
]

describe('configurable stop routing', () => {
  it.each(['linux', 'macos', 'windows'] as const)('routes Desktop Control+Shift+D once from the composer on %s', async (platform) => {
    const b = await bench('desktop', platform)
    b.contribute()
    b.input.value = 'draft'
    b.input.setSelectionRange(1, 3)
    const send = (code: string, options: KeyboardEventInit = {}) => b.input.dispatchEvent(new KeyboardEvent('keydown', {
      code, bubbles: true, cancelable: true, ...options,
    }))
    send('Escape')
    send('Escape')
    expect(b.cancel).not.toHaveBeenCalled()
    expect(send('KeyD', { ctrlKey: true, shiftKey: true })).toBe(false)
    send('KeyD', { ctrlKey: true, shiftKey: true, repeat: true })
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(b.input)
    expect([b.input.value, b.input.selectionStart, b.input.selectionEnd]).toEqual(['draft', 1, 3])
  })

  it.each(['linux', 'macos', 'windows'] as const)('routes Web Mod+Alt+X to the focused transcript on %s', async (platform) => {
    const b = await bench('web', platform)
    b.contribute()
    b.root.focus()
    b.root.scrollTop = 240
    expect(b.root.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyX', bubbles: true, cancelable: true,
      altKey: true, metaKey: platform === 'macos', ctrlKey: platform !== 'macos' }))).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(b.root)
    expect(b.root.scrollTop).toBe(240)
  })

  it('updates the live tooltip and dispatch after rebinding, clearing and disposal', async () => {
    const b = await bench()
    b.contribute()
    expect(b.registry.fixedCatalog.getSnapshot()).toEqual([])
    expect(b.entry()).toMatchObject({ binding: { code: 'KeyD', modifiers: ['control', 'shift'] },
      modified: false, issue: null, conflicts: [], keys: ['Ctrl', 'Shift', 'D'] })
    expect(b.keys).toHaveBeenLastCalledWith(['Ctrl', 'Shift', 'D'])
    b.configure({ code: 'KeyS', modifiers: ['alt'] })
    expect(b.keys).toHaveBeenLastCalledWith(['Alt', 'S'])
    expect(b.press()).not.toHaveBeenCalled()
    const rebound = { code: 'KeyS', control: false, shift: false, alt: true }
    expect(b.press(rebound)).toHaveBeenCalledOnce()
    b.configure(null)
    expect(b.entry()).toMatchObject({ binding: null, modified: true, keys: [] })
    expect(b.keys).toHaveBeenLastCalledWith([])
    expect(b.press(rebound)).not.toHaveBeenCalled()
    b.dispose()
    expect(b.registry.catalog.getSnapshot()).toEqual([])
    expect(b.keys).toHaveBeenLastCalledWith([])
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('ignores composition, local consumption, stale focus, nested foreign sessions and protected controls', async () => {
    const b = await bench()
    b.contribute()
    b.press({ composing: true })
    b.press({ defaultPrevented: true })
    b.press({}, { modal: 'settings' })
    b.press({}, { region: 'terminal' })
    b.press({}, { source: 'webview' })
    b.press({}, { source: 'iframe' })
    b.root.focus()
    b.press()
    b.input.focus()
    for (const attribute of ['data-approval-key', 'inert', 'data-menu-popup']) {
      b.root.setAttribute(attribute, '')
      expect(b.press()).not.toHaveBeenCalled()
      b.root.removeAttribute(attribute)
    }
    b.input.removeAttribute('data-composer-input')
    expect(b.press()).not.toHaveBeenCalled()
    b.input.dataset.composerInput = ''
    b.input.dataset.conversationSession = 's2'
    expect(b.press()).not.toHaveBeenCalled()
    expect(b.cancel).not.toHaveBeenCalled()
  })

  it('blocks pending interaction only for the focused Session', async () => {
    const b = await bench()
    b.contribute()
    const publish = b.runtime.ctx.uiSession.registerPendingInteraction<SessionPendingInteractionBase>(() => 0)
    const remove = publish({ kind: 'approval', key: 'request-a', sessionId: 's1' as SessionId }, async () => {})
    expect(b.press()).not.toHaveBeenCalled()
    remove()
    const other = publish({ kind: 'approval', key: 'request-other', sessionId: 's2' as SessionId }, async () => {})
    b.press()
    expect(b.cancel).toHaveBeenCalledOnce()
    other()
  })

  it('requires a live, running Session and an open turn', async () => {
    const b = await bench()
    b.contribute()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.running = false })
    expect(b.press()).not.toHaveBeenCalled()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.running = true })
    b.events.append({ type: 'event', event: { type: 'turn/end', seq: SessionSeq(2), time: 2,
      data: { turn: 1, reason: { kind: 'completed' } } } })
    expect(b.press()).not.toHaveBeenCalled()
    b.events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 3, data: { turn: 2 } } })
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.removed = true })
    expect(b.press()).not.toHaveBeenCalled()
    expect(b.cancel).not.toHaveBeenCalled()
  })

  it('uses the existing stop path for continuable children and excludes one-shot children', async () => {
    const b = await bench()
    b.contribute()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.subagent = { address: { parentSessionId: 'parent' as SessionId,
        childSessionId: 's1' as SessionId, mode: 'one-shot' } }
    })
    expect(b.press()).not.toHaveBeenCalled()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.subagent = { address: { parentSessionId: 'parent' as SessionId,
        childSessionId: 's1' as SessionId, mode: 'continuable' } }
    })
    b.press()
    expect(b.cancel).toHaveBeenCalledOnce()
  })
})

describe('native double Escape fallback', () => {
  it('stops with two Escape presses when no effective binding exists', async () => {
    const b = await bench()
    expect(b.registry.definitions()).toEqual([{ id: stopId, defaults: {}, dispatch: 'local' }])
    expect(b.entry()).toMatchObject({ binding: null, modified: false, issue: null, conflicts: [],
      keys: ['Esc', 'Esc'] })
    expect(b.entry()?.aria).toBeUndefined()
    expect(b.registry.fixedCatalog.getSnapshot().some(row => row.id === stopId)).toBe(false)
    expect(b.keys).toHaveBeenLastCalledWith(['Esc', 'Esc'])
    b.input.value = 'draft'
    b.input.setSelectionRange(1, 3)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(b.input)
    expect([b.input.value, b.input.selectionStart, b.input.selectionEnd]).toEqual(['draft', 1, 3])
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledTimes(2)
    b.root.focus()
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.cancel).toHaveBeenCalledTimes(3)
  })

  it('reads stopSequenceMs at each first press and expires an unfinished sequence', async () => {
    const b = await bench()
    vi.useFakeTimers()
    b.setStopSequenceMs(100)
    expect(b.send('Escape')).toBe(false)
    vi.advanceTimersByTime(100)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(b.send('Escape')).toBe(false)
    vi.advanceTimersByTime(101)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledTimes(2)
    b.setStopSequenceMs(500)
    expect(b.send('Escape')).toBe(false)
    vi.advanceTimersByTime(300)
    b.setStopSequenceMs(100)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledTimes(3)
    expect(b.send('Escape')).toBe(false)
    vi.advanceTimersByTime(101)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledTimes(3)
  })

  it('invalidates a pending press on non-eligible keys and gestures', async () => {
    const b = await bench()
    const invalidations: (() => void)[] = [
      () => { b.send('KeyA') },
      () => { b.send('Escape', { repeat: true }) },
      () => { b.send('Escape', { ctrlKey: true }) },
      () => { b.send('Escape', { altKey: true }) },
      () => { b.send('Escape', { shiftKey: true }) },
      () => { b.send('Escape', { metaKey: true }) },
      () => {
        b.input.dispatchEvent(new Event('compositionstart', { bubbles: true }))
        b.send('Escape')
        b.input.dispatchEvent(new Event('compositionend', { bubbles: true }))
        b.input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
      },
      () => {
        b.input.addEventListener('keydown', event => event.preventDefault(), { once: true })
        b.send('Escape')
      },
    ]
    for (const invalidate of invalidations) {
      expect(b.send('Escape')).toBe(false)
      invalidate()
      expect(b.send('Escape')).toBe(false)
      expect(b.cancel).not.toHaveBeenCalled()
      expect(b.send('Escape')).toBe(false)
      expect(b.cancel).toHaveBeenCalledOnce()
      b.cancel.mockClear()
    }
  })

  it('clears the pending press on focus movement, pointer input, blur and modal transitions', async () => {
    const b = await bench()
    const expectNextTwoStop = (target: Element = b.input) => {
      expect(b.send('Escape', {}, target)).toBe(false)
      expect(b.cancel).not.toHaveBeenCalled()
      expect(b.send('Escape', {}, target)).toBe(false)
      expect(b.cancel).toHaveBeenCalledOnce()
      b.cancel.mockClear()
    }
    const child = document.createElement('div')
    child.tabIndex = -1
    b.root.append(child)
    b.root.focus()
    expect(b.send('Escape', {}, b.root)).toBe(false)
    child.focus()
    child.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    expectNextTwoStop(child)
    expect(b.send('Escape', {}, child)).toBe(false)
    child.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expectNextTwoStop(child)
    expect(b.send('Escape', {}, child)).toBe(false)
    window.dispatchEvent(new Event('blur'))
    expectNextTwoStop(child)
    b.input.focus()
    expect(b.send('Escape')).toBe(false)
    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    modal.dataset.shortcutModal = 'settings'
    document.body.append(modal)
    await Promise.resolve()
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
    modal.remove()
    await Promise.resolve()
    b.input.focus()
    expectNextTwoStop(b.input)
  })

  it('excludes protected controls, terminal, non-composer inputs, stale focus and foreign sessions', async () => {
    const b = await bench()
    const rejected = (target: Element = b.input) => {
      expect(b.send('Escape', {}, target)).toBe(true)
      expect(b.send('Escape', {}, target)).toBe(true)
      expect(b.cancel).not.toHaveBeenCalled()
    }
    for (const [attribute, value] of [['data-approval-key', ''], ['inert', ''], ['data-menu-popup', ''],
      ['role', 'menu']] as const) {
      b.root.setAttribute(attribute, value)
      b.input.focus()
      rejected(b.input)
      b.root.removeAttribute(attribute)
    }
    const terminal = document.createElement('div')
    terminal.className = 'xterm'
    terminal.tabIndex = -1
    b.root.append(terminal)
    terminal.focus()
    rejected(terminal)
    terminal.remove()
    b.input.removeAttribute('data-composer-input')
    b.input.focus()
    rejected(b.input)
    b.input.dataset.composerInput = ''
    b.root.focus()
    rejected(b.input)
    b.input.focus()
    b.input.dataset.conversationSession = 's2'
    rejected(b.input)
    delete b.input.dataset.conversationSession
    for (const tag of ['iframe', 'webview'] as const) {
      const frame = document.createElement(tag)
      const inner = document.createElement('div')
      inner.tabIndex = -1
      frame.append(inner)
      b.root.append(frame)
      inner.focus()
      rejected(inner)
      frame.remove()
    }
    const approval = document.createElement('div')
    approval.tabIndex = -1
    approval.setAttribute('data-approval-key', '')
    b.root.append(approval)
    approval.focus()
    rejected(approval)
    approval.remove()
    b.input.focus()
    expect(b.send('Escape')).toBe(false)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('retains the first press across same-turn step updates', async () => {
    const b = await bench()
    expect(b.send('Escape')).toBe(false)
    b.events.append({ type: 'event', event: { type: 'step/start', seq: SessionSeq(2), time: 2,
      data: { turn: 1, step: 1 } } })
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('does not combine presses across turn changes', async () => {
    const b = await bench()
    expect(b.send('Escape')).toBe(false)
    b.events.append({ type: 'event', event: { type: 'turn/end', seq: SessionSeq(2), time: 2,
      data: { turn: 1, reason: { kind: 'completed' } } } })
    b.events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 3,
      data: { turn: 2 } } })
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('clears the first press when the Session stops running and restarts', async () => {
    const b = await bench()
    expect(b.send('Escape')).toBe(false)
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.running = false })
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.running = true })
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('does not arm after the Session is removed', async () => {
    const b = await bench()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.removed = true })
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
  })

  it('clears the first press when the subagent mode changes', async () => {
    const b = await bench()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.subagent = { address: { parentSessionId: 'parent' as SessionId,
        childSessionId: 's1' as SessionId, mode: 'continuable' } }
    })
    expect(b.send('Escape')).toBe(false)
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.subagent = { address: { parentSessionId: 'parent' as SessionId,
        childSessionId: 's1' as SessionId, mode: 'one-shot' } }
    })
    expect(b.send('Escape')).toBe(true)
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.subagent = { address: { parentSessionId: 'parent' as SessionId,
        childSessionId: 's1' as SessionId, mode: 'continuable' } }
    })
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('does not combine a press across a replacement Session binding', async () => {
    const b = await bench()
    expect(b.send('Escape')).toBe(false)
    b.reference.release()
    const next = b.runtime.sessions.retain('s1' as SessionId)
    disposers.push(() => { next.release() })
    await next.ready
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('clears the first press when a pending interaction appears and ignores other Sessions', async () => {
    const b = await bench()
    const publish = b.runtime.ctx.uiSession.registerPendingInteraction<SessionPendingInteractionBase>(() => 0)
    expect(b.send('Escape')).toBe(false)
    const remove = publish({ kind: 'approval', key: 'request-a', sessionId: 's1' as SessionId }, async () => {})
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
    remove()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    b.cancel.mockClear()
    expect(b.send('Escape')).toBe(false)
    const other = publish({ kind: 'approval', key: 'request-other', sessionId: 's2' as SessionId }, async () => {})
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    other()
  })

  it('does not arm without a live binding or an open turn', async () => {
    const b = await bench()
    b.root.dataset.conversationSession = 'missing'
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
    b.root.dataset.conversationSession = 's1'
    b.events.replace([], false)
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
    b.events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 3, data: { turn: 2 } } })
    expect(b.send('Escape')).toBe(false)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('clears pending sequence, timer and observers on disposal', async () => {
    const b = await bench()
    vi.useFakeTimers()
    const before = vi.getTimerCount()
    expect(b.send('Escape')).toBe(false)
    expect(vi.getTimerCount()).toBeGreaterThan(before)
    b.dispose()
    expect(vi.getTimerCount()).toBe(before)
    expect(b.keys).toHaveBeenLastCalledWith([])
    expect(b.registry.catalog.getSnapshot()).toEqual([])
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
    b.keys.mockClear()
    b.configure(null)
    expect(b.keys).not.toHaveBeenCalled()
  })
})

describe('stop preference compatibility', () => {
  it.each(contributionProfiles)('uses the contributed $shell:$platform binding and restores double Escape after removal', async (profile) => {
    const b = await bench(profile.shell, profile.platform)
    const remove = b.contribute()
    expect(b.entry()).toMatchObject({ binding: profile.binding, modified: false, issue: null, conflicts: [],
      keys: profile.keys })
    expect(b.keys).toHaveBeenLastCalledWith(profile.keys)
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
    const target = profile.shell === 'web' ? b.root : b.input
    target.focus()
    expect(b.send(profile.key, profile.init, target)).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    remove()
    expect(b.entry()).toMatchObject({ binding: null, modified: false, issue: null, conflicts: [],
      keys: ['Esc', 'Esc'] })
    expect(b.entry()?.aria).toBeUndefined()
    expect(b.keys).toHaveBeenLastCalledWith(['Esc', 'Esc'])
    target.focus()
    expect(b.send('Escape', {}, target)).toBe(false)
    expect(b.send('Escape', {}, target)).toBe(false)
    expect(b.cancel).toHaveBeenCalledTimes(2)
  })

  it('treats an explicit disable as removing the contribution and double Escape until reset', async () => {
    const b = await bench()
    b.contribute()
    b.configure(null)
    expect(b.entry()).toMatchObject({ binding: null, modified: true, issue: null, conflicts: [], keys: [] })
    expect(b.keys).toHaveBeenLastCalledWith([])
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.send('KeyD', { ctrlKey: true, shiftKey: true })).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
    b.reset()
    expect(b.entry()).toMatchObject({ binding: { code: 'KeyD', modifiers: ['control', 'shift'] },
      modified: false, issue: null, conflicts: [], keys: ['Ctrl', 'Shift', 'D'] })
    expect(b.keys).toHaveBeenLastCalledWith(['Ctrl', 'Shift', 'D'])
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.send('KeyD', { ctrlKey: true, shiftKey: true })).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('restores double Escape after an explicit disable is reset without a contribution', async () => {
    const b = await bench()
    b.configure(null)
    expect(b.entry()).toMatchObject({ binding: null, modified: true, keys: [] })
    expect(b.keys).toHaveBeenLastCalledWith([])
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).not.toHaveBeenCalled()
    b.reset()
    expect(b.entry()).toMatchObject({ binding: null, modified: false, keys: ['Esc', 'Esc'] })
    expect(b.keys).toHaveBeenLastCalledWith(['Esc', 'Esc'])
    expect(b.send('Escape')).toBe(false)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('honors user overrides, rejects illegal or conflicting bindings and resets to the effective entry', async () => {
    const b = await bench()
    b.contribute()
    b.configure({ code: 'KeyS', modifiers: ['alt'] })
    expect(b.entry()).toMatchObject({ binding: { code: 'KeyS', modifiers: ['alt'] }, modified: true,
      issue: null, conflicts: [], keys: ['Alt', 'S'] })
    expect(b.keys).toHaveBeenLastCalledWith(['Alt', 'S'])
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.send('KeyS', { altKey: true })).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    b.configure({ code: 'Escape', modifiers: [] })
    expect(b.entry()).toMatchObject({ binding: { code: 'Escape', modifiers: [] }, modified: true,
      issue: 'modifier-required', conflicts: [] })
    expect(b.keys).toHaveBeenLastCalledWith([])
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).toHaveBeenCalledOnce()
    b.reset()
    expect(b.entry()).toMatchObject({ binding: { code: 'KeyD', modifiers: ['control', 'shift'] },
      modified: false, issue: null, conflicts: [], keys: ['Ctrl', 'Shift', 'D'] })
    b.configure({ code: 'KeyS', modifiers: ['alt'] })
    b.shortcuts.registerFixed({ id: 'other.altS' as ShortcutCommandId, label: () => 'Other', keys: ['Alt', 'S'],
      bindings: [{ code: 'KeyS', modifiers: ['alt'] }], group: 'input' })
    expect(b.entry()).toMatchObject({ binding: { code: 'KeyS', modifiers: ['alt'] }, modified: true,
      issue: null, conflicts: ['other.altS'] })
    expect(b.keys).toHaveBeenLastCalledWith([])
    b.root.focus()
    expect(b.send('KeyS', { altKey: true }, b.root)).toBe(false)
    b.input.focus()
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.cancel).toHaveBeenCalledOnce()
    b.reset()
    expect(b.entry()).toMatchObject({ binding: { code: 'KeyD', modifiers: ['control', 'shift'] },
      modified: false, issue: null, conflicts: [], keys: ['Ctrl', 'Shift', 'D'] })
    expect(b.keys).toHaveBeenLastCalledWith(['Ctrl', 'Shift', 'D'])
    expect(b.send('Escape')).toBe(true)
    expect(b.send('Escape')).toBe(true)
    expect(b.send('KeyD', { ctrlKey: true, shiftKey: true })).toBe(false)
    expect(b.cancel).toHaveBeenCalledTimes(2)
  })

  it('gates the double Escape fallback on ready configuration', async () => {
    const b = await bench()
    for (const status of ['loading', 'unreadable'] as const) {
      b.setStatus(status)
      expect(b.entry()).toMatchObject({ binding: null, modified: false, keys: [] })
      expect(b.keys).toHaveBeenLastCalledWith([])
      expect(b.send('Escape')).toBe(true)
      expect(b.send('Escape')).toBe(true)
      expect(b.cancel).not.toHaveBeenCalled()
    }
    b.setStatus('ready')
    expect(b.entry()).toMatchObject({ binding: null, modified: false, keys: ['Esc', 'Esc'] })
    expect(b.keys).toHaveBeenLastCalledWith(['Esc', 'Esc'])
    expect(b.send('Escape')).toBe(false)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it.each(modeTransitions)('clears the pending press when %s happens between two Escapes', async (_name, between) => {
    const b = await bench()
    expect(b.send('Escape')).toBe(false)
    between(b)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('hides the fallback tooltip while another ordinary Escape holder blocks double Escape', async () => {
    const b = await bench('desktop', 'macos')
    expect(b.keys).toHaveBeenLastCalledWith(['Esc', 'Esc'])
    const release = b.registry.register({ id: 'other.escape' as ShortcutCommandId, label: () => 'Other', aliases: [],
      defaults: { 'desktop:macos': { code: 'Escape', modifiers: [] } }, regions: ['page', 'editable'], modals: [],
      dispatch: 'local', resolve: () => ({ status: 'handled', run: () => {} }) })
    expect(b.keys).toHaveBeenLastCalledWith([])
    b.root.focus()
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.cancel).not.toHaveBeenCalled()
    release()
    expect(b.keys).toHaveBeenLastCalledWith(['Esc', 'Esc'])
    b.root.focus()
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('does not treat an Escape carrying a secondCode as a single press', async () => {
    const b = await bench()
    expect(b.send('Escape')).toBe(false)
    expect(b.fixedKey({ secondCode: 'KeyA' })).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it('keeps a legal double Escape across unrelated catalog and fixed-catalog refreshes', async () => {
    const b = await bench()
    expect(b.send('Escape')).toBe(false)
    b.registry.refreshLabels()
    b.shortcuts.registerFixed({ id: 'other.enter' as ShortcutCommandId, label: () => 'Other', keys: ['Enter'],
      bindings: [{ code: 'Enter', modifiers: [] }], group: 'input' })
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it.each(['before', 'after'] as const)('yields input-region Escape to an input-group fixed command (%s)', async (order) => {
    const b = await bench('desktop', 'linux', { legacyInput: order })
    expect(b.legacy.focusSwitch).not.toHaveBeenCalled()
    expect(b.send('Escape')).toBe(false)
    expect(b.send('Escape')).toBe(false)
    expect(b.legacy.focusSwitch).toHaveBeenCalledTimes(2)
    expect(b.cancel).not.toHaveBeenCalled()
    b.root.focus()
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(b.legacy.focusSwitch).toHaveBeenCalledTimes(2)
  })

  it.each(['menus', 'approval'] as const)('does not treat %s Escape reservations as input ownership', async (group) => {
    const b = await bench()
    b.shortcuts.registerFixed({ id: `fixed.${group}` as ShortcutCommandId, label: () => group, keys: ['Esc'],
      bindings: [{ code: 'Escape', modifiers: [] }], group })
    expect(b.send('Escape')).toBe(false)
    expect(b.send('Escape')).toBe(false)
    expect(b.cancel).toHaveBeenCalledOnce()
  })

  it.each([
    ['ordinary Escape', { code: 'Escape', modifiers: [] }, false],
    ['overlapping chord', { code: 'Escape', secondCode: 'KeyA', modifiers: [] }, true],
  ] as const)('does not preempt an enabled ordinary %s binding', async (_name, binding, passThrough) => {
    const b = await bench('desktop', 'macos')
    const other = vi.fn()
    b.registry.register({ id: 'other.escape' as ShortcutCommandId, label: () => 'Other', aliases: [],
      defaults: { 'desktop:macos': binding }, regions: ['page', 'editable'], modals: [], dispatch: 'local',
      resolve: () => ({ status: 'handled', run: other }) })
    b.root.focus()
    expect(b.send('Escape', {}, b.root)).toBe(passThrough)
    expect(b.send('Escape', {}, b.root)).toBe(passThrough)
    expect(other).toHaveBeenCalledTimes(passThrough ? 0 : 2)
    expect(b.cancel).not.toHaveBeenCalled()
  })

  it('does not preempt the user binding that replaces double Escape', async () => {
    const b = await bench('desktop', 'macos')
    b.configure({ code: 'Escape', modifiers: [] })
    b.root.focus()
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.send('Escape', {}, b.root)).toBe(false)
    expect(b.cancel).toHaveBeenCalledTimes(2)
  })
})
