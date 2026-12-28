// @vitest-environment jsdom
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { ShortcutCommandId, ShortcutFixedInput } from '@deepseek-ai/dsh-client-shortcuts/client'
import { installKeyboard } from '../../shortcuts/src/client/dom.ts'
import { ShortcutRegistry } from '../../shortcuts/src/client/registry.ts'
import { installBookmarkKeys, type BookmarkMove } from '../src/client/bookmarks/keys.ts'

function press(code: string, options: KeyboardEventInit = {}, target: Element = document.body) {
  const event = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...options })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

function setup() {
  const registry = new ShortcutRegistry('web', 'linux')
  const hint = vi.fn<(prefix: string | null, target: Element | null) => void>()
  const move = vi.fn<(direction: BookmarkMove) => void>()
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
  } }, { label: () => 'Bookmarks', enabled, hint, run, move })
  onTestFinished(dispose)
  return { hint, move, run, enabled, conflicts, escape, dispose, registry }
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

it('immediately previews only mark and manager commands, keeping other fast sequences silent', () => {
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
  press('KeyD'); press('KeyG')
  press('KeyD'); press('ShiftLeft', { shiftKey: true }); press('KeyG', { shiftKey: true })
  expect(run.mock.calls.map(([command]) => command)).toEqual([
    'mi', 'mA', "'i", "'A", 'dmi', 'dmA', '[m', ']m', "''", 'm?', 'dg', 'dG',
  ])
  expect(hint.mock.calls.map(([prefix]) => prefix)).toEqual(['m', null, 'm', null, 'm', null])
})

it('keeps the cursor available during command dispatch, even after a long pause', () => {
  vi.useFakeTimers()
  const { hint, run, move } = setup()
  run.mockImplementation(() => { expect(hint).toHaveBeenLastCalledWith('m', document.body) })
  for (const suffix of ['KeyA', 'Slash']) {
    expect(press('KeyM')).toBe(true)
    expect(hint).toHaveBeenLastCalledWith('m', document.body)
    vi.advanceTimersByTime(60000)
    expect(press('ArrowUp')).toBe(true)
    expect(press(suffix, { shiftKey: suffix === 'Slash' })).toBe(true)
    expect(hint).toHaveBeenLastCalledWith(null, document.body)
  }
  expect(run.mock.calls.map(([command]) => command)).toEqual(['ma', 'm?'])
  expect(move).toHaveBeenCalledTimes(2)
})

it('handles movement, including held arrows, exclusively inside m', () => {
  const { move, run, hint } = setup()
  expect(press('ArrowDown')).toBe(false)
  press('KeyM')
  expect(press('KeyM', { repeat: true })).toBe(true)
  for (const code of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']) {
    expect(press(code)).toBe(true)
  }
  press('ShiftLeft', { shiftKey: true })
  expect(press('ArrowUp', { shiftKey: true })).toBe(true)
  expect(press('ArrowDown', { shiftKey: true })).toBe(true)
  expect(press('ArrowDown', { shiftKey: true, repeat: true })).toBe(true)
  expect(move.mock.calls.flat()).toEqual(['up', 'down', 'headingUp', 'headingDown', 'home', 'end', 'pageUp', 'pageDown', 'lineUp', 'lineDown', 'lineDown'])
  expect(run).not.toHaveBeenCalled()
  expect(hint).toHaveBeenCalledOnce()
  expect(press('KeyM')).toBe(true)
  expect(run).toHaveBeenCalledWith('mm', document.body)
  expect(press('ArrowDown')).toBe(false)
})

it('keeps all 52 suffixes and consumes their repeats before transcript navigation commands', () => {
  const { run, registry } = setup()
  const scroll = vi.fn()
  registry.register({
    id: 'conversation.scrollSmallDown' as ShortcutCommandId, label: () => 'Scroll', aliases: [],
    defaults: { 'web:linux': { code: 'KeyJ', modifiers: [] } }, regions: ['page'], modals: [],
    dispatch: 'local', unmodified: 'page-only', allowRepeat: true,
    resolve: () => ({ status: 'handled', run: scroll }),
  })
  for (const letter of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const code = 'Key' + letter.toUpperCase()
    const shiftKey = letter === letter.toUpperCase()
    press('KeyM')
    expect(press(code, { shiftKey })).toBe(true)
    expect(press(code, { shiftKey, repeat: true })).toBe(true)
    expect(run).toHaveBeenLastCalledWith('m' + letter, document.body)
  }
  expect(run).toHaveBeenCalledTimes(52)
  expect(scroll).not.toHaveBeenCalled()
  expect(press('KeyJ')).toBe(true)
  expect(scroll).toHaveBeenCalledOnce()
})

it('cancels on focus change or owner cancellation without unregistering commands', () => {
  const { dispose, run, hint, move } = setup()
  press('KeyM')
  dispose.cancel()
  dispose.cancel()
  expect(hint.mock.calls).toEqual([['m', document.body], [null, document.body]])
  expect(press('End')).toBe(false)
  press('KeyM')
  editor()
  expect(hint).toHaveBeenLastCalledWith(null, document.body)
  expect(press('KeyA')).toBe(false)
  expect(run).not.toHaveBeenCalled()
  expect(move).not.toHaveBeenCalled()
  const transcript = document.createElement('div')
  transcript.tabIndex = -1
  document.body.append(transcript)
  transcript.focus()
  expect(press('KeyM', {}, transcript)).toBe(true)
  transcript.blur()
  expect(hint).toHaveBeenLastCalledWith(null, transcript)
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
  press('KeyA'); press('Quote')
  dispose()
  vi.advanceTimersByTime(2500)
  expect(hint).toHaveBeenCalledTimes(2)
  expect(run).not.toHaveBeenCalled()
})

it('keeps the double-Escape observer idle while cancelling a sequence', () => {
  const { escape, run, hint } = setup()
  press('KeyM')
  expect(press('Escape')).toBe(true)
  expect(hint).toHaveBeenLastCalledWith(null, document.body)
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
  const { run, move, dispose, hint } = setup()
  const target = editor()
  target.textContent = 'draft'
  document.getSelection()?.setBaseAndExtent(target.firstChild!, 1, target.firstChild!, 3)
  expect(press('KeyM', {}, target)).toBe(false)
  expect(press('KeyM', { ctrlKey: true, altKey: true }, target)).toBe(true)
  await Promise.resolve()
  expect(press('Quote', {}, target)).toBe(true)
  expect(press('KeyC', { shiftKey: true }, target)).toBe(true)
  expect(run).toHaveBeenCalledWith("'C", target)
  expect(press('KeyM', { ctrlKey: true, altKey: true }, target)).toBe(true)
  await Promise.resolve()
  expect(press('KeyM', {}, target)).toBe(true)
  expect(hint).toHaveBeenLastCalledWith('m', target)
  expect(press('ArrowDown', { shiftKey: true }, target)).toBe(true)
  expect(move).toHaveBeenCalledWith('lineDown')
  expect(press('KeyJ', {}, target)).toBe(true)
  expect(run).toHaveBeenCalledWith('mj', target)
  expect(press('KeyJ', { repeat: true }, target)).toBe(true)
  expect(press('KeyM', { ctrlKey: true, altKey: true }, target)).toBe(true)
  dispose.cancel()
  await Promise.resolve()
  expect(document.activeElement).toBe(target)
  expect(document.getSelection()?.toString()).toBe('ra')
  expect(press('KeyM', {}, target)).toBe(false)
})

it('deletes each case-sensitive letter once and reserves dm for the longer sequence', () => {
  const { run } = setup()
  for (const letter of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const code = 'Key' + letter.toUpperCase()
    const shiftKey = letter === letter.toUpperCase()
    expect(press('KeyD')).toBe(true)
    expect(press('KeyD', { repeat: true })).toBe(true)
    if (letter === 'm') {
      expect(press('KeyM')).toBe(true)
      expect(press('KeyM', { repeat: true })).toBe(true)
      expect(run).not.toHaveBeenCalled()
    }
    expect(press(code, { shiftKey })).toBe(true)
    expect(press(code, { shiftKey, repeat: true })).toBe(true)
    expect(run).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledWith(letter === 'm' ? 'dmm' : `d${letter}`, document.body)
    run.mockClear()
  }
})

it('never deletes after cancellation, composition or a switch to text input', () => {
  const { run } = setup()
  for (const prefix of [['KeyD'], ['KeyD', 'KeyM']]) {
    for (const cancel of ['Escape', 'IME', 'focus']) {
      for (const key of prefix) expect(press(key)).toBe(true)
      if (cancel === 'Escape') expect(press('Escape')).toBe(true)
      if (cancel === 'IME') press('KeyA', { isComposing: true })
      if (cancel === 'focus') {
        const target = editor()
        expect(press('KeyA', {}, target)).toBe(false)
        expect(press('KeyD', {}, target)).toBe(false)
        target.blur()
      }
      expect(press('KeyA')).toBe(false)
    }
  }
  expect(run).not.toHaveBeenCalled()
})
