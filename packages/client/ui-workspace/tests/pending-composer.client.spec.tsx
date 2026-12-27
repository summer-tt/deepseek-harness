// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { zh } from '../src/client/locales.ts'
import { LOCAL_HOST_REF } from '../src/client/session-hosts.ts'
import { PendingComposer } from '../src/client/PendingComposer.tsx'
import { toolbarPreview } from '../src/client/hero-toolbar.ts'
import type { HeroInput } from '../src/client/pending-hero.ts'

afterEach(cleanup)

function setup() {
  const input: HeroInput = { text: '', files: [], selection: [0, 0] }
  const readInput = vi.fn(() => input)
  const pending = { title: 'Project', workspace: 'main' as WorkspaceId, host: LOCAL_HOST_REF, failed: false }
  const props = {
    readInput, composing: vi.fn(), picking: vi.fn(), retry: vi.fn(), back: vi.fn(), t: makeTranslate(zh, commonZh),
    usePendingHero: <S,>(selector: (state: typeof pending) => S) => selector(pending),
    pendingLayout: { bar: '', card: '', editor: '', controls: '', attach: '', send: '', placeholder: 'Write', addImages: 'Images' },
  }
  const component = (draftAvailable = true) => <PendingComposer {...props} draftAvailable={draftAvailable}>Ready</PendingComposer>
  const view = render(component())
  const field = screen.getByRole('textbox')
  const type = (value: string) => fireEvent.change(field, { target: { value } })
  const enter = (options = {}) => fireEvent.keyDown(field, { key: 'Enter', ...options })
  const button = (name: string) => screen.getByRole('button', { name })
  return { ...props, field, input, type, enter, button, pending, render: (ready = true) => { view.rerender(component(ready)) } }
}

it('focuses the local draft and lets the user cancel a queued message by keyboard or button', () => {
  const { field, input, type, enter, button, back, render } = setup()
  expect(document.activeElement).toBe(field)
  expect(screen.getByPlaceholderText('Write')).toBe(field)
  expect(field.closest('[data-pending-hero]')).toBe(field.closest('[data-composer-card]'))
  type(' hello ')
  enter()
  expect(input.sendRequested).toBe(true)
  expect(field.hasAttribute('readonly')).toBe(true)
  expect(screen.getByRole('status').textContent).toBe(zh['hero.queued'])
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(input.sendRequested).toBe(false)
  expect(back).not.toHaveBeenCalled()
  fireEvent.click(button(zh['hero.queue']))
  expect(input.sendRequested).toBe(true)
  fireEvent.click(button(zh['hero.cancel']))
  expect(input.sendRequested).toBe(false)
  expect(input.text).toBe(' hello ')
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(back).toHaveBeenCalledOnce()
  render(false)
  expect(screen.getByText('Ready')).toBeTruthy()
})

it('keeps connection details off the controls row while preserving the return action', () => {
  const { button, back, field } = setup()
  const dot = button(zh['hero.connecting'])
  expect(dot.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(dot)
  expect(dot.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByRole('textbox')).toBe(field)
  fireEvent.click(button(zh['hero.return']))
  expect(back).toHaveBeenCalledOnce()
})

it('only retains closed toolbar visuals without actions, session ids or draft text', () => {
  const action = vi.fn()
  const prior = render(<div data-conversation-variant="main" data-conversation-session="previous">
    <div data-composer-card="">
      <div data-composer-input="">private draft</div>
      <div data-hero-modes=""><button type="button" onClick={action} id="old">Permission</button></div>
      <div data-hero-controls=""><button type="button">Model</button><div role="menu">other models</div></div>
    </div>
  </div>)
  expect(toolbarPreview('other')).toBeUndefined()
  const preview = toolbarPreview('previous')!
  prior.unmount()
  const view = render(<div inert>{preview.modes}{preview.controls}</div>)
  expect(view.container.textContent).toBe('PermissionModel')
  expect(document.getElementById('old')).toBeNull()
  fireEvent.click(screen.getByText('Permission'))
  expect(action).not.toHaveBeenCalled()
})

it('leaves composition, modified Enter, blank text and commands for the editor', () => {
  const { field, input, composing, type, enter, button } = setup()
  type(' ')
  enter()
  type(' /help')
  enter()
  expect(button(zh['hero.queue']).hasAttribute('disabled')).toBe(true)
  fireEvent.compositionStart(field)
  type('消息')
  enter()
  fireEvent.compositionEnd(field)
  expect(composing.mock.calls).toEqual([[true], [false]])
  expect(enter({ shiftKey: true })).toBe(true)
  enter({ isComposing: true })
  enter({ keyCode: 229 })
  enter({ repeat: true })
  expect(input.sendRequested).toBeFalsy()
})

it('preserves selected and pasted images for confirmation and ignores late selections after navigation', () => {
  const { field, input, type, enter, button, picking, readInput } = setup()
  type('describe')
  const picker = document.querySelector<HTMLInputElement>('input[type=file]')!
  const image = new File(['image'], 'sample.png', { type: 'image/png' })
  fireEvent.click(button('Images'))
  expect(picking).toHaveBeenLastCalledWith(input, true)
  fireEvent(picker, new Event('cancel'))
  expect(picking).toHaveBeenLastCalledWith(input, false)
  fireEvent.click(button('Images'))
  fireEvent.change(picker, { target: { files: [image] } })
  expect(picking).toHaveBeenLastCalledWith(input, false)
  enter()
  expect(input.sendRequested).toBeFalsy()
  expect(input.files).toEqual([image])
  fireEvent.click(button('sample.png ×'))
  expect(input.files).toEqual([])
  fireEvent.paste(field, { clipboardData: { files: [image] } })
  expect(input.files).toEqual([image])
  fireEvent.click(button('Images'))
  readInput.mockReturnValue({ ...input, files: [] })
  fireEvent.change(picker, { target: { files: [image] } })
  expect(input.files).toEqual([image])
  expect(readInput().files).toEqual([])
})

it('reflects a failed connection without losing text and allows retry or return', () => {
  const { field, input, type, enter, pending, render, button, retry, back } = setup()
  type('message')
  enter()
  pending.failed = true
  delete input.sendRequested
  render()
  expect(field.hasAttribute('readonly')).toBe(false)
  expect(screen.getByDisplayValue('message')).toBe(field)
  expect(screen.getByRole('status').textContent).toBe(zh['hero.paused'])
  enter()
  expect(input.sendRequested).toBeFalsy()
  fireEvent.click(button(zh['hero.retry']))
  fireEvent.click(button(zh['hero.return']))
  expect(retry).toHaveBeenCalledOnce()
  expect(back).toHaveBeenCalledOnce()
})
