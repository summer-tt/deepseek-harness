// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { installHeroKeys, rememberHeroComposer } from '../src/client/skeleton/hero-keys.ts'

function setup() {
  document.body.innerHTML = `<main><div data-composer-input contenteditable="true" tabindex="0">draft</div>
    <button data-hero-host></button><button data-hero-workspace></button></main><input>`
  const body = document.querySelector('main')!
  const input = body.querySelector('div')!
  const host = body.querySelector('button')!
  const workspace = body.querySelectorAll('button')[1]!
  const press = (code: string, extras: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { code, key: code, bubbles: true, cancelable: true, ...extras })
    document.activeElement!.dispatchEvent(event)
    return event.defaultPrevented
  }
  for (const button of [host, workspace]) button.onclick = () => {
    button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'))
  }
  input.focus()
  return { body, input, host, workspace, press, dispose: installHeroKeys(body) }
}

afterEach(() => {
  document.body.replaceChildren()
  delete document.documentElement.dataset.platform
})

it('routes physical Mac shortcuts, ignoring composition, repeats, unrelated inputs and overlays', () => {
  document.documentElement.dataset.platform = 'darwin'
  const { host, workspace, press, input, dispose } = setup()
  const ctrl = { ctrlKey: true }
  expect(press('KeyH', { ...ctrl, isComposing: true })).toBe(false)
  expect(press('KeyH', { ...ctrl, shiftKey: true })).toBe(false)
  expect(press('KeyH', { altKey: true, shiftKey: true })).toBe(false)
  expect(press('KeyH', ctrl)).toBe(true)
  expect(press('KeyH', { ...ctrl, repeat: true })).toBe(true)
  expect(host.ariaExpanded).toBe('true')
  expect(press('KeyD', ctrl)).toBe(true)
  expect(host.ariaExpanded).toBe('false')
  expect(workspace.ariaExpanded).toBe('true')
  expect(press('KeyD', ctrl)).toBe(true)
  expect(workspace.ariaExpanded).toBe('false')
  document.querySelector('input')!.focus()
  expect(press('KeyD', ctrl)).toBe(false)
  input.focus()
  document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"></div>')
  expect(press('KeyD', ctrl)).toBe(false)
  document.body.lastElementChild!.remove()
  host.disabled = true
  expect(press('KeyH', ctrl)).toBe(false)
  dispose()
  expect(press('KeyD', ctrl)).toBe(false)
})

it('guards a held confirmation after the menu closes without consuming the next intentional Enter', () => {
  const { press, workspace, dispose } = setup()
  workspace.focus()
  expect(press('KeyD', { altKey: true, shiftKey: true })).toBe(true)
  expect(press('Enter')).toBe(false)
  workspace.click()
  expect(press('Enter', { repeat: true })).toBe(true)
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }))
  expect(press('Enter')).toBe(false)
  dispose()
})

it('keeps backward selection on return and never assigns detached nodes to a replacement editor', () => {
  const { input, body, host, dispose } = setup()
  const selection = document.getSelection()!
  selection.setBaseAndExtent(input.firstChild!, 4, input.firstChild!, 1)
  const restore = rememberHeroComposer(body)
  host.focus()
  selection.removeAllRanges()
  restore()
  expect(document.activeElement).toBe(input)
  expect(selection.toString()).toBe('raf')
  expect(selection.anchorOffset).toBe(4)
  input.textContent = 'x'
  restore()
  expect(selection.toString()).toBe('')
  dispose()
})
