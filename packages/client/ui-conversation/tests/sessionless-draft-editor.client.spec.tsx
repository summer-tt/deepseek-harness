// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionlessDraftEditorHandle } from '../src/client/contract/draft-editor.ts'
import { SessionlessDraftEditor } from '../src/client/input/editor/SessionlessDraftEditor.tsx'

afterEach(cleanup)
Range.prototype.getBoundingClientRect = () => new DOMRect()

it('restores an inline reference with serialized caret offsets and text', async () => {
  const clipboardText = '@[A session](dsh-session:ImFiYyI)'
  const text = `Compare ${clipboardText}\nwith this.`
  const handle: { current: SessionlessDraftEditorHandle | null } = { current: null }
  const onTextChange = vi.fn()
  const view = render(<SessionlessDraftEditor text={text} references={[{
    offset: 8, length: clipboardText.length, label: 'A session', clipboardText,
  }]} handle={handle} editable placeholder="Write a message" onTextChange={onTextChange} onSelectionChange={() => {}} />)
  const editor = view.getByRole('textbox')
  expect(editor.textContent).toBe('Compare A sessionwith this.')
  expect(editor.querySelector('[data-composer-chip="session"]')).toBeTruthy()
  expect(handle.current?.read().text).toBe(text)
  await act(() => {
    handle.current?.focus()
    handle.current?.select(8 + clipboardText.length)
  })
  expect(handle.current?.read()).toMatchObject({ text, start: 8 + clipboardText.length, end: 8 + clipboardText.length })
  expect(onTextChange).not.toHaveBeenCalled()
})

it('renders a completion update and addresses both sides of a leading chip', async () => {
  const clipboardText = '@[Remote](dsh-session:InpyfnJlbW90ZSI)'
  const handle: { current: SessionlessDraftEditorHandle | null } = { current: null }
  const onTextChange = vi.fn()
  const props = { handle, editable: true, placeholder: '', onTextChange, onSelectionChange: () => {} }
  const view = render(<SessionlessDraftEditor {...props} text="@remote further" references={[]} />)
  const editor = view.getByRole('textbox')
  await act(() => { handle.current?.focus() })
  const text = `${clipboardText} further`
  view.rerender(<SessionlessDraftEditor {...props} text={text} references={[{
    offset: 0, length: clipboardText.length, label: 'Remote', clipboardText,
  }]} />)
  expect(editor.textContent).toBe('Remote further')
  await act(() => { handle.current?.select(0) })
  expect(handle.current?.read()).toMatchObject({ text, start: 0, end: 0 })
  await act(() => { handle.current?.select(clipboardText.length) })
  expect(handle.current?.read()).toMatchObject({ text, start: clipboardText.length, end: clipboardText.length })
  expect(onTextChange).not.toHaveBeenCalled()
})
