// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { zh } from '../src/client/locales.ts'
import { LOCAL_HOST_REF, type SessionHostDirectory, type SessionHostInfo } from '../src/client/session-hosts.ts'
import { PendingComposer } from '../src/client/PendingComposer.tsx'
import type { HeroInput } from '../src/client/pending-hero.ts'
import { toolbarPreview } from '../src/client/hero-toolbar.ts'

afterEach(() => { cleanup(); vi.useRealTimers() })

const renderOpeningBar: ComponentProps<typeof PendingComposer>['renderOpeningBar'] = draft => !draft ? 'Ready' : (
  <div data-pending-hero="" data-composer-card="">
    {draft.files.map((file, i) => <button key={i} onClick={() => { draft.removeFile(i) }}>{file.name} ×</button>)}
    {draft.renderStatus()}
    <textarea autoFocus placeholder={draft.placeholder} defaultValue={draft.input.text} readOnly={draft.input.sendRequested}
      onChange={(event) => { draft.input.text = event.currentTarget.value; draft.onEdit() }}
      onKeyDown={draft.onKey} onCompositionStart={() => { draft.onComposition(true) }}
      onCompositionEnd={() => { draft.onComposition(false) }}
      onPaste={(event) => { draft.onFiles(Array.from(event.clipboardData.files)) }} />
    {draft.renderControls(() => { screen.getByRole('textbox').focus() })}
  </div>
)

function setup(host = LOCAL_HOST_REF) {
  const input: HeroInput = { text: '', files: [], selection: [0, 0] }
  const readInput = vi.fn(() => input)
  const pending = { title: 'Project', workspace: 'main' as WorkspaceId, host, failed: false }
  const target: SessionHostInfo = { ref: host, label: 'Project Host', phase: 'ready', generation: 1, capabilities: { connectBlank: true } }
  let directory: SessionHostDirectory = { hosts: [target], pendingProviders: [] }
  const props = {
    renderOpeningBar,
    readInput, composing: vi.fn(), picking: vi.fn(), retry: vi.fn(), back: vi.fn(), t: makeTranslate(zh, commonZh),
    usePendingHero: <S,>(selector: (state: typeof pending) => S) => selector(pending),
    useHeroHosts: <S,>(selector: (state: SessionHostDirectory) => S) => selector(directory),
    pendingLayout: { bar: '', card: '', editor: '', controls: '', attach: '', send: '', placeholder: 'Write', addImages: 'Images' },
  }
  const component = (draftAvailable = true) => <PendingComposer {...props} draftAvailable={draftAvailable} />
  const view = render(component())
  const field = screen.getByRole('textbox')
  const type = (value: string) => fireEvent.change(field, { target: { value } })
  const enter = (options = {}) => fireEvent.keyDown(field, { key: 'Enter', ...options })
  const button = (name: string) => screen.getByRole('button', { name })
  const setHostPhase = (phase: SessionHostInfo['phase']) => {
    directory = { hosts: [{ ...target, phase }], pendingProviders: [] }
    view.rerender(component())
  }
  return {
    ...props, field, input, type, enter, button, pending, setHostPhase,
    render: (ready = true) => { view.rerender(component(ready)) },
  }
}

it.each(['keyboard', 'button'])('blocks pending Hero queue by %s before the disconnected Host reports failure', (method) => {
  const { field, input, type, enter, button, pending, setHostPhase } = setup({ providerId: 'zen', hostId: 'edge' })
  type('original')
  const queue = () => button(zh['hero.queue'])
  expect(queue().hasAttribute('disabled')).toBe(false)
  setHostPhase('offline')
  expect(pending.failed).toBe(false)
  type('offline edits')
  expect.soft(queue().hasAttribute('disabled')).toBe(true)
  if (method === 'keyboard') enter()
  else fireEvent.click(queue())
  expect(input.sendRequested).toBeFalsy()
  expect(field.hasAttribute('readonly')).toBe(false)
  setHostPhase('ready')
  expect(screen.getByDisplayValue('offline edits')).toBe(field)
  expect(input.sendRequested).toBeFalsy()
  enter()
  expect(input.sendRequested).toBe(true)
})

it('offers return on slow connections without a dot or replacing the opening editor', () => {
  vi.useFakeTimers()
  const { button, back, field } = setup()
  expect(screen.queryByRole('button', { name: zh['hero.connecting'] })).toBeNull()
  expect(screen.queryByRole('button', { name: zh['hero.return'] })).toBeNull()
  act(() => { vi.advanceTimersByTime(5000) })
  expect(screen.getByRole('textbox')).toBe(field)
  fireEvent.click(button(zh['hero.return']))
  expect(back).toHaveBeenCalledOnce()
})

it('keeps only toolbar dimensions from the selected Session', () => {
  render(<div data-conversation-variant="main" data-conversation-session="previous">
    <div data-composer-card="">
      <div data-composer-input="">private draft</div>
      <div data-hero-modes=""><button type="button" id="old">Permission</button></div>
      <div data-hero-controls=""><button type="button">Model</button></div>
    </div>
  </div>)
  expect(toolbarPreview('other')).toBeUndefined()
  const empty = { width: 0, height: 0, buttons: [] }
  expect(toolbarPreview('previous')).toEqual({ modes: empty, controls: empty })
})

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

it('leaves composition, modified Enter, blank text and commands for the editor', () => {
  const { field, input, composing, type, enter, button } = setup()
  type(' ')
  enter()
  type(' /help')
  enter()
  expect(screen.getByRole('status').textContent).toBe(zh['hero.confirmWhenReady'])
  expect(button(zh['hero.queue']).hasAttribute('disabled')).toBe(true)
  fireEvent.compositionStart(field)
  type('消息')
  enter()
  fireEvent.compositionEnd(field)
  expect(composing.mock.calls).toEqual([[true], [false]])
  expect(enter({ shiftKey: true })).toBe(true)
  enter({ isComposing: true })
  enter({ repeat: true })
  expect(input.sendRequested).toBeFalsy()
})

it('explains plain Enter without scheduling accelerated delivery or swallowing Shift+Enter', () => {
  const { input, type, enter } = setup()
  type('hello')
  expect(enter({ metaKey: true })).toBe(false)
  expect(enter({ ctrlKey: true })).toBe(false)
  expect(enter({ shiftKey: true })).toBe(true)
  expect(input.sendRequested).toBeFalsy()
  expect(screen.getByRole('status').textContent).toBe(zh['hero.plainEnter'])
  type('updated')
  expect(screen.getByRole('status').textContent).toBe(zh['hero.connecting'])
  enter()
  expect(input.sendRequested).toBe(true)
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
  expect(screen.getByRole('status').textContent).toBe(zh['hero.confirmWhenReady'])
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
