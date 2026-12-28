// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { $createTextNode, $getRoot, $isElementNode, getNearestEditorFromDOMNode } from 'lexical'
import type { SessionlessDraftEditorHandle } from '../src/client/contract/draft-editor.ts'
import { SessionlessDraftEditor } from '../src/client/input/editor/SessionlessDraftEditor.tsx'

afterEach(cleanup)
Range.prototype.getBoundingClientRect = () => new DOMRect()

it('changes only one occurrence, opens by stable ID and removes a session without leaking its address', async () => {
  const wire = '@[A session](dsh-session-id:ImFiYyI)'
  const context = '@[A session](dsh-session:ImFiYyI)'
  const text = `${wire} and ${wire}`
  const handle: { current: SessionlessDraftEditorHandle | null } = { current: null }
  const open = vi.fn()
  const view = render(<SessionlessDraftEditor text={text} references={[0, wire.length + 5].map(offset => ({
    offset, length: wire.length, label: 'A session', clipboardText: wire,
  }))} handle={handle} editable placeholder="" onTextChange={() => {}} onSelectionChange={() => {}}
  sessionActions={{ t: key => key, open }} />)
  const click = async (action: string) => {
    fireEvent.click(view.getAllByRole('button', { name: /A session/ })[1]!)
    fireEvent.click(await view.findByText(`sessionChip.${action}`))
  }
  expect(view.getByRole('textbox').textContent).toBe('A session and A session')
  await click('context')
  expect(handle.current?.read().text).toBe(`${wire} and ${context}`)
  expect(view.getByTitle('A session · sessionChip.context')).toBeTruthy()
  await click('open')
  expect(open).toHaveBeenCalledWith('abc')
  await click('identity')
  expect(handle.current?.read().text).toBe(text)
  await click('remove')
  expect(handle.current?.read().text).toBe(`${wire} and `)
})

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
  await act(async () => {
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
  await act(async () => { handle.current?.focus() })
  const text = `${clipboardText} further`
  view.rerender(<SessionlessDraftEditor {...props} text={text} references={[{
    offset: 0, length: clipboardText.length, label: 'Remote', clipboardText,
  }]} />)
  expect(editor.textContent).toBe('Remote further')
  await act(async () => { handle.current?.select(0) })
  expect(handle.current?.read()).toMatchObject({ text, start: 0, end: 0 })
  await act(async () => { handle.current?.select(clipboardText.length) })
  expect(handle.current?.read()).toMatchObject({ text, start: clipboardText.length, end: clipboardText.length })
  expect(onTextChange).not.toHaveBeenCalled()
})

it('renders native file and folder chips beside a session chip without changing the wire text', async () => {
  const prompt = '@./ext-src/ @"/data/design notes.md" @[Remote](dsh-session:ImFiYyI)'
  const folder = { offset: 0, length: 11, label: 'ext-src/', clipboardText: '@./ext-src/', appearance: 'folder' as const }
  const fileText = '@"/data/design notes.md"'
  const file = { offset: 12, length: fileText.length, label: 'design notes.md', clipboardText: fileText, appearance: 'file' as const }
  const sessionText = '@[Remote](dsh-session:ImFiYyI)'
  const references = [{ offset: prompt.indexOf(sessionText), length: sessionText.length, label: 'Remote', clipboardText: sessionText }]
  const handle: { current: SessionlessDraftEditorHandle | null } = { current: null }
  const onTextChange = vi.fn()
  const props = { text: prompt, references, handle, editable: true, placeholder: '', onTextChange, onSelectionChange: () => {} }
  const view = render(<SessionlessDraftEditor {...props} />)
  const editor = view.getByRole('textbox')
  expect(editor.querySelector('[data-composer-chip="reference"] [title="ext-src/"]')).toBeNull()
  view.rerender(<SessionlessDraftEditor {...props} fileReferences={[folder, file]} />)
  expect(editor.querySelector('[data-composer-chip="reference"] [title="ext-src/"]')?.textContent).toBe('ext-src/')
  expect(editor.querySelector('[data-composer-chip="reference"] [title="design notes.md"]')?.textContent).toBe('design notes.md')
  expect(editor.querySelector('[data-composer-chip="session"]')?.textContent).toBe('Remote')
  const icons = [...editor.querySelectorAll('[data-composer-chip="reference"] svg')]
  expect(icons).toHaveLength(2)
  expect(icons[0]?.innerHTML).not.toBe(icons[1]?.innerHTML)
  await act(async () => { handle.current?.focus(); handle.current?.select(file.offset + file.length) })
  expect(handle.current?.read()).toMatchObject({ text: prompt, start: file.offset + file.length, end: file.offset + file.length })
  expect(onTextChange).not.toHaveBeenCalled()
  const lexical = getNearestEditorFromDOMNode(editor)
  expect(lexical).not.toBeNull()
  await act(async () => lexical?.update(() => {
    const paragraph = $getRoot().getFirstChildOrThrow()
    if (!$isElementNode(paragraph)) throw new Error('Expected a paragraph')
    paragraph.getFirstChildOrThrow().insertBefore($createTextNode('See '))
  }, { discrete: true }))
  const shifted = [folder, file].map(reference => ({ ...reference, offset: reference.offset + 4 }))
  expect(onTextChange).toHaveBeenLastCalledWith(`See ${prompt}`, shifted)
  view.rerender(<SessionlessDraftEditor {...props} text={`See ${prompt}`} fileReferences={shifted}
    references={references.map(reference => ({ ...reference, offset: reference.offset + 4 }))} />)
  await act(async () => lexical?.update(() => {
    const paragraph = $getRoot().getFirstChildOrThrow()
    if (!$isElementNode(paragraph)) throw new Error('Expected a paragraph')
    paragraph.getChildren()[1]?.remove()
  }, { discrete: true }))
  expect(onTextChange).toHaveBeenLastCalledWith(`See ${prompt.slice(folder.length)}`, [{ ...file, offset: file.offset + 4 - folder.length }])
})

it('redecorates a restored skill when the target catalog changes without rewriting the draft', async () => {
  const text = '/rebase-us @notes.md more'
  const file = { offset: 11, length: 9, label: 'notes.md', clipboardText: '@notes.md', appearance: 'file' as const }
  const handle: { current: SessionlessDraftEditorHandle | null } = { current: null }
  const onTextChange = vi.fn()
  const props = { text, references: [], fileReferences: [file], handle, editable: true, placeholder: '', onTextChange, onSelectionChange: () => {} }
  const view = render(<SessionlessDraftEditor {...props} />)
  const editor = view.getByRole('textbox')
  const mark = () => editor.querySelector('[data-composer-text-ref]')
  const chip = editor.querySelector('[data-composer-chip="reference"]')
  expect(chip).not.toBeNull()
  expect(mark()).toBeNull()
  await act(async () => { handle.current?.focus(); handle.current?.select(4) })
  await act(async () => {
    view.rerender(<SessionlessDraftEditor {...props} referenceLexicon={new Map([['/', ['rebase-us']]])} />)
  })
  expect(mark()?.textContent).toBe('/rebase-us')
  expect(handle.current?.read()).toMatchObject({ text, start: 4, end: 4 })
  await act(async () => {
    view.rerender(<SessionlessDraftEditor {...props} referenceLexicon={new Map([['/', ['other-host-skill']]])} />)
  })
  expect(mark()).toBeNull()
  expect(editor.querySelector('[data-composer-chip="reference"]')).toBe(chip)
  expect(handle.current?.read()).toMatchObject({ text, start: 4, end: 4 })
  expect(onTextChange).not.toHaveBeenCalled()
})
