// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DraftEditor, type DraftEditorProps } from '../src/client/input/editor/DraftEditor.tsx'

Range.prototype.getBoundingClientRect = () => new DOMRect()
afterEach(() => { cleanup(); vi.useRealTimers() })

function setup() {
  const onComposition = vi.fn()
  const onFiles = vi.fn()
  const onKey = vi.fn()
  const opening: NonNullable<DraftEditorProps['opening']> = {
    input: { text: 'abcd', selection: [1, 3] }, files: [], label: 'Message', placeholder: 'Message',
    onComposition, onFiles, onKey, onFocus: vi.fn(), onEdit: vi.fn(),
    renderControls: () => null, renderStatus: () => null, removeFile: vi.fn(),
  }
  const view = render(<DraftEditor classNames={{}} opening={opening} editor={null} scrollRef={null}
    editable editorDisabled={false} phase="inert" placeholderText="Message" ariaLabel="Message"
    placeholderSessionId={undefined} renderSlotChain={(_key, _owner, options) => options?.fallback}
    workspaceTrigger={false} workspacePickerOpen={false} onWorkspaceKeyDown={vi.fn()} hint={null} showPlaceholder={false} />)
  return { ...view, input: opening.input, field: screen.getByRole('textbox'), onComposition, onFiles, onKey }
}

it('pastes clipboard text over the selection alongside one copy of the image', () => {
  const { field, input, onFiles } = setup()
  const text = field.querySelector('[data-lexical-text]')!.firstChild!
  const selection = field.ownerDocument.getSelection()!
  selection.setBaseAndExtent(text, 1, text, 3)
  expect(selection.toString()).toBe('bc')
  const file = new File(['image'], 'sample.png', { type: 'image/png' })
  const getData = vi.fn(() => '图')
  expect(fireEvent.paste(field, { clipboardData: { files: [file], getData } })).toBe(false)
  expect(getData).toHaveBeenCalledWith('text/plain')
  expect(input.text).toBe('a图d')
  expect(input.selection).toEqual([2, 2])
  expect(field.textContent).toBe('a图d')
  expect(onFiles.mock.calls).toEqual([[[file]]])
  input.sendRequested = true
  fireEvent.paste(field, { clipboardData: { files: [file], getData } })
  expect(field.textContent).toBe('a图d')
  expect(onFiles).toHaveBeenCalledOnce()
})

it('honors a backward selection made immediately before mixed paste, before selectionchange', () => {
  const { field, input, onFiles } = setup()
  const file = new File(['image'], 'sample.png', { type: 'image/png' })
  const text = field.querySelector('[data-lexical-text]')!.firstChild!
  const selection = field.ownerDocument.getSelection()!
  selection.setBaseAndExtent(text, 3, text, 2)
  expect(selection.toString()).toBe('c')
  expect(input.selection).toEqual([1, 3])
  fireEvent.paste(field, { clipboardData: { files: [file], getData: () => '粘贴' } })
  expect(input.text).toBe('ab粘贴d')
  expect(input.selection).toEqual([4, 4])
  expect(field.textContent).toBe('ab粘贴d')
  expect(onFiles.mock.calls).toEqual([[[file]]])
})

it('records a moved caret before focus leaves for a toolbar button', () => {
  const { field, input } = setup()
  const text = field.querySelector('[data-lexical-text]')!.firstChild!
  field.ownerDocument.getSelection()!.collapse(text, 3)
  fireEvent.blur(field)
  expect(input.selection).toEqual([3, 3])
  expect(input.text).toBe('abcd')
})

it('keeps the selection and document on an image-only paste', () => {
  const { field, input, onFiles } = setup()
  const file = new File(['image'], 'sample.png', { type: 'image/png' })
  fireEvent.paste(field, { clipboardData: { files: [file], getData: () => '' } })
  expect(input.text).toBe('abcd')
  expect(input.selection).toEqual([1, 3])
  expect(onFiles.mock.calls).toEqual([[[file]]])
})

it('reserves late Enter and Escape for the IME until the pending draft can transfer', () => {
  vi.useFakeTimers()
  const { field, onKey, onComposition, input } = setup()
  const enter = (options = {}) => fireEvent.keyDown(field, { key: 'Enter', ...options })
  enter({ keyCode: 229 })
  enter({ isComposing: true })
  fireEvent.compositionStart(field)
  fireEvent.compositionEnd(field)
  expect(enter()).toBe(true)
  act(() => { vi.advanceTimersByTime(9) })
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(onComposition.mock.calls).toEqual([[true]])
  expect(onKey).not.toHaveBeenCalled()
  expect(input.text).toBe('abcd')
  act(() => { vi.advanceTimersByTime(1) })
  expect(onComposition.mock.calls).toEqual([[true], [false]])
  enter()
  expect(onKey).toHaveBeenCalledOnce()
})

it('does not release a new composition on an earlier timer and clears the hold on disposal', () => {
  vi.useFakeTimers()
  const { field, unmount, onComposition } = setup()
  fireEvent.compositionStart(field)
  fireEvent.compositionEnd(field)
  fireEvent.compositionStart(field)
  act(() => { vi.advanceTimersByTime(20) })
  expect(onComposition.mock.calls).toEqual([[true], [true]])
  fireEvent.compositionEnd(field)
  unmount()
  act(() => { vi.advanceTimersByTime(20) })
  expect(onComposition.mock.calls).toEqual([[true], [true], [false]])
})
