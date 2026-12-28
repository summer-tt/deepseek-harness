// @vitest-environment jsdom
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { ShortcutCommandId, ShortcutFixedInput } from '@deepseek-ai/dsh-client-shortcuts/client'
import { installKeyboard } from '../../shortcuts/src/client/dom.ts'
import { ShortcutRegistry } from '../../shortcuts/src/client/registry.ts'
import { installBookmarkKeys } from '../src/client/bookmarks/keys.ts'

function press(code: string, options: KeyboardEventInit = {}, target: Element = document.body) {
  const event = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...options })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

function setup() {
  const registry = new ShortcutRegistry('web', 'linux')
  const hint = vi.fn()
  const run = vi.fn<(command: string, target: Element | null) => void>()
  const enabled = vi.fn(() => true)
  const escape = vi.fn()
  const conflicts: ShortcutCommandId[] = []
  const dispose = installBookmarkKeys({ shortcuts: {
    register: command => registry.register(command),
    describeBinding: () => ({ conflicts, keys: [], issue: null, binding: null }),
    observeFixedInput(listener) {
      return installKeyboard(window, registry, (input: ShortcutFixedInput) => {
        if (input.type === 'keydown' && input.gesture.code === 'Escape' && !input.gesture.defaultPrevented) escape()
        listener(input)
      })
    },
  } }, { label: () => 'Bookmarks', enabled, hint, run })
  onTestFinished(dispose)
  return { hint, run, enabled, conflicts, escape, dispose, registry }
}

function editor() {
  const element = document.createElement('div')
  element.setAttribute('contenteditable', 'true')
  element.dataset.composerInput = ''
  element.tabIndex = 0
  document.body.append(element)
  element.focus()
  return element
}

afterEach(() => {
  document.body.replaceChildren()
  vi.useRealTimers()
})

it('routes marks, jumps, deletes, traversal and help without opening the hint for fast input', () => {
  const { run, hint } = setup()
  for (const code of ['KeyM', 'Quote', 'KeyD']) {
    expect(press(code)).toBe(true)
    if (code === 'KeyD') press('KeyM')
    press('KeyI')
    press(code)
    if (code === 'KeyD') press('KeyM')
    press('ShiftLeft', { shiftKey: true })
    press('KeyA', { shiftKey: true })
  }
  for (const code of ['BracketLeft', 'BracketRight']) { press(code); press('KeyM') }
  press('Quote'); press('Quote')
  press('KeyM'); press('Slash', { shiftKey: true })
  expect(run.mock.calls.map(([command]) => command)).toEqual([
    'mi', 'mA', "'i", "'A", 'dmi', 'dmA', '[m', ']m', "''", 'm?',
  ])
  expect(hint).not.toHaveBeenCalled()
})

it('delays help, expires inactive prefixes and clears timers on disposal', () => {
  vi.useFakeTimers()
  const { hint, run, dispose } = setup()
  press('KeyD'); press('KeyM')
  vi.advanceTimersByTime(349)
  expect(hint).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(hint).toHaveBeenCalledWith('dm', document.body)
  vi.advanceTimersByTime(1650)
  expect(hint).toHaveBeenLastCalledWith(null, document.body)
  press('KeyA'); press('KeyM')
  dispose()
  vi.advanceTimersByTime(2500)
  expect(hint).toHaveBeenCalledTimes(2)
  expect(run).not.toHaveBeenCalled()
})

it('keeps the double-Escape observer idle while cancelling a sequence', () => {
  const { escape, run } = setup()
  press('KeyM')
  expect(press('Escape')).toBe(true)
  press('KeyA')
  expect(escape).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  press('Escape')
  expect(escape).toHaveBeenCalledOnce()
})

it('leaves ordinary typing, reserved prefixes and protected UI alone', () => {
  const { run, conflicts, enabled } = setup()
  document.body.innerHTML = '<input><textarea></textarea><div class="xterm"></div><div class="cm-editor"></div><button></button>'
  for (const target of document.body.children) expect(press('KeyM', {}, target)).toBe(false)
  conflicts.push('custom' as ShortcutCommandId)
  expect(press('KeyM')).toBe(false)
  conflicts.pop()
  enabled.mockReturnValue(false)
  expect(press('KeyM')).toBe(false)
  enabled.mockReturnValue(true)
  press('KeyM')
  document.body.innerHTML = '<div role="dialog" aria-modal="true"></div>'
  expect(press('KeyA')).toBe(false)
  expect(press('Quote')).toBe(false)
  expect(run).not.toHaveBeenCalled()
})

it('drops pending input on pointer, blur, IME, modified or locally handled gestures', () => {
  const { run } = setup()
  for (const reset of [
    () => document.dispatchEvent(new Event('pointerdown')),
    () => window.dispatchEvent(new Event('blur')),
    () => document.dispatchEvent(new CompositionEvent('compositionstart')),
    () => press('KeyA', { ctrlKey: true }),
    () => press('KeyA', { isComposing: true }),
    () => {
      document.body.addEventListener('keydown', (e) => { e.preventDefault() }, { once: true })
      press('KeyA')
    },
  ]) {
    expect(press('KeyM')).toBe(true)
    reset()
    press('KeyA')
    document.dispatchEvent(new CompositionEvent('compositionend'))
    press('Space')
  }
  expect(run).not.toHaveBeenCalled()
})

it('does not transfer temporary input to another composer or leave it armed after disposal', async () => {
  const { run, dispose, registry } = setup()
  const first = editor()
  const trigger = { ctrlKey: true, altKey: true }
  expect(press('KeyM', trigger, first)).toBe(true)
  const second = editor()
  await Promise.resolve()
  expect(press('KeyM', {}, second)).toBe(false)
  expect(press('KeyM', trigger, second)).toBe(true)
  await Promise.resolve()
  expect(press('KeyM', {}, second)).toBe(true)
  expect(press('Escape', {}, second)).toBe(true)
  expect(press('KeyA', {}, second)).toBe(false)
  expect(press('KeyM', trigger, second)).toBe(true)
  dispose()
  await Promise.resolve()
  expect(registry.catalog.getSnapshot()).toEqual([])
  expect(press('KeyM', {}, second)).toBe(false)
  expect(run).not.toHaveBeenCalled()
})

it('temporarily accepts one command in a focused composer without moving focus or changing its selection', async () => {
  const { run } = setup()
  const target = editor()
  target.textContent = 'draft'
  document.getSelection()?.setBaseAndExtent(target.firstChild!, 1, target.firstChild!, 3)
  expect(press('KeyM', {}, target)).toBe(false)
  expect(press('KeyM', { ctrlKey: true, altKey: true }, target)).toBe(true)
  await Promise.resolve()
  expect(press('Quote', {}, target)).toBe(true)
  expect(press('KeyC', { shiftKey: true }, target)).toBe(true)
  expect(run).toHaveBeenCalledWith("'C", target)
  expect(document.activeElement).toBe(target)
  expect(document.getSelection()?.toString()).toBe('ra')
  expect(press('KeyM', {}, target)).toBe(false)
})
