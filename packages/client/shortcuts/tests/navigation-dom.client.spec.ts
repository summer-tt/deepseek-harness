// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { fireEvent } from '@testing-library/dom'
import { installKeyboard } from '../src/client/dom.ts'
import { ShortcutRegistry } from '../src/client/registry.ts'
import type { ShortcutCommandId, ShortcutBinding } from '../src/protocol.ts'

const id = (value: string) => value as ShortcutCommandId
const profiles = ['desktop:macos', 'desktop:windows', 'desktop:linux', 'web:macos', 'web:windows', 'web:linux'] as const
const allProfiles = (binding: ShortcutBinding) =>
  Object.fromEntries(profiles.map(profile => [profile, binding])) as Record<(typeof profiles)[number], ShortcutBinding>

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const press = (target: EventTarget, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

function mount(runtime: 'desktop' | 'web', platform: 'macos' | 'windows' | 'linux', native = false) {
  const registry = new ShortcutRegistry(runtime, platform)
  const fixed = vi.fn()
  dispose = installKeyboard(window, registry, fixed, native)
  return { registry, fixed }
}

const focusComposer = (run: () => void) => ({
  id: id('conversation.focusComposer'), label: () => 'Focus composer', aliases: ['focus composer'],
  defaults: allProfiles({ code: 'KeyI', modifiers: [] }),
  regions: ['page'] as const, modals: [] as const, dispatch: 'local' as const, unmodified: 'page-only' as const,
  resolve: () => ({ status: 'handled' as const, run }),
})

it.each([
  ['desktop', 'macos'], ['desktop', 'windows'], ['desktop', 'linux'],
  ['web', 'macos'], ['web', 'windows'], ['web', 'linux'],
] as const)('dispatches local page-only commands from DOM page targets and protects editable, terminal, and modal targets on %s %s', (runtime, platform) => {
  const { registry } = mount(runtime, platform, runtime === 'desktop' && (platform === 'macos' || platform === 'windows'))
  const run = vi.fn()
  registry.register(focusComposer(run))

  const pageEvent = press(document.body)
  expect(pageEvent.defaultPrevented).toBe(true)
  expect(run).toHaveBeenCalledOnce()

  for (const tag of ['input', 'textarea', 'select']) {
    const control = document.createElement(tag)
    document.body.append(control)
    control.focus()
    const event = press(control)
    expect(event.defaultPrevented).toBe(false)
  }
  for (const value of ['true', '']) {
    const editable = document.createElement('div')
    editable.tabIndex = 0
    editable.setAttribute('contenteditable', value)
    document.body.append(editable)
    editable.focus()
    expect(press(editable).defaultPrevented).toBe(false)
  }
  const terminal = document.createElement('div')
  terminal.className = 'xterm'
  const terminalInput = document.createElement('textarea')
  terminal.append(terminalInput)
  document.body.append(terminal)
  terminalInput.focus()
  expect(press(terminalInput).defaultPrevented).toBe(false)
  expect(run).toHaveBeenCalledOnce()

  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  document.body.append(dialog)
  const modalEvent = press(document.body)
  expect(modalEvent.defaultPrevented).toBe(true)
  expect(run).toHaveBeenCalledOnce()
})

it.each(['macos', 'windows'] as const)('keeps native-owned bindings on the native adapter while dispatching local commands through DOM on Desktop %s', (platform) => {
  const { registry, fixed } = mount('desktop', platform, true)
  const nativeRun = vi.fn()
  const localRun = vi.fn()
  const focusLeftRun = vi.fn()
  registry.register({
    id: id('sidebar.left.toggle'), label: () => 'Toggle sidebar', aliases: [],
    defaults: {
      'desktop:macos': { code: 'KeyB', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyB', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyB', modifiers: ['primary'] },
    },
    regions: ['page', 'editable'], modals: [],
    resolve: () => ({ status: 'handled', run: nativeRun }),
  })
  registry.register(focusComposer(localRun))
  registry.register({
    id: id('layout.focusLeft'), label: () => 'Focus left', aliases: [],
    defaults: { [`desktop:${platform}`]: { code: 'KeyH', modifiers: ['control'] } },
    regions: ['page'], modals: [], dispatch: 'local',
    resolve: () => ({ status: 'handled', run: focusLeftRun }),
  })

  const nativeEvent = press(document.body, { key: 'b', code: 'KeyB', ctrlKey: platform === 'windows', metaKey: platform === 'macos' })
  expect(nativeEvent.defaultPrevented).toBe(false)
  expect(nativeRun).not.toHaveBeenCalled()
  expect(fixed).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'keydown', gesture: expect.objectContaining({ code: 'KeyB' }) }))

  expect(press(document.body).defaultPrevented).toBe(true)
  expect(localRun).toHaveBeenCalledOnce()
  expect(press(document.body, { key: 'h', code: 'KeyH', ctrlKey: true }).defaultPrevented).toBe(true)
  expect(focusLeftRun).toHaveBeenCalledOnce()
  const input = document.createElement('input')
  document.body.append(input)
  input.focus()
  expect(press(input, { key: 'h', code: 'KeyH', ctrlKey: true }).defaultPrevented).toBe(false)
  expect(focusLeftRun).toHaveBeenCalledOnce()
})

it('preserves composition, dead keys, AltGraph, local consumption, and owned repeats for local DOM dispatch', () => {
  const { registry } = mount('web', 'windows')
  const run = vi.fn()
  registry.register(focusComposer(run))

  fireEvent.compositionStart(document.body)
  expect(press(document.body).defaultPrevented).toBe(false)
  fireEvent.compositionEnd(document.body)
  expect(press(document.body).defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()
  expect(press(document.body).defaultPrevented).toBe(true)
  expect(run).toHaveBeenCalledOnce()
  run.mockClear()

  expect(press(document.body, { isComposing: true }).defaultPrevented).toBe(false)
  expect(press(document.body, { keyCode: 229 }).defaultPrevented).toBe(false)
  expect(press(document.body, { key: 'Dead' }).defaultPrevented).toBe(false)
  expect(press(document.body).defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()
  const altGraph = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', bubbles: true, cancelable: true })
  vi.spyOn(altGraph, 'getModifierState').mockReturnValue(true)
  document.body.dispatchEvent(altGraph)
  expect(altGraph.defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()

  document.body.addEventListener('keydown', (event) => { event.preventDefault() }, { once: true })
  expect(press(document.body).defaultPrevented).toBe(true)
  expect(run).not.toHaveBeenCalled()
  expect(press(document.body).defaultPrevented).toBe(true)
  expect(run).toHaveBeenCalledOnce()
  run.mockClear()
  expect(press(document.body, { repeat: true }).defaultPrevented).toBe(true)
  expect(run).not.toHaveBeenCalled()
  expect(press(document.body, { shiftKey: true }).defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()
})
