// @vitest-environment jsdom
/** Touch-accessible actions and scope isolation in the bookmark manager. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BookmarkManager } from '../src/client/bookmarks/ui/Manager.tsx'
import { en } from '../src/client/bookmarks/ui/locale.ts'
import type { BookmarkAction, BookmarkSnapshot, View } from '../src/client/bookmarks/ui/types.ts'

afterEach(cleanup)

const state: BookmarkSnapshot = {
  sessionId: 'side', open: true, undo: true,
  rows: [
    { id: 'a1', sessionId: 'main', letter: 'a', title: 'Main plan' },
    { id: 'a2', sessionId: 'side', letter: 'a', title: 'Side plan', order: 3 },
    { id: 'C', sessionId: 'side', letter: 'C', title: 'Code', path: 'Workspace / Helper', order: 1 },
    { id: 'B', sessionId: 'old', letter: 'B', title: 'Earlier', status: 'Archived', preview: 'hidden text', restore: true },
  ],
  history: [{ id: 'visit', sessionId: 'old', letter: '', title: 'Previous read' }],
}
const t: View['t'] = key => en[key as keyof typeof en] ?? key
function mount() {
  const dispatch = vi.fn<(action: BookmarkAction) => void>()
  render(<BookmarkManager t={t} state={state} dispatch={dispatch} />)
  return dispatch
}

function click(name: string | RegExp) {
  const button = screen.getByRole('button', { name })
  fireEvent.pointerDown(button)
  fireEvent.click(button)
}

it('scopes local letters, sorts by reading order and navigates a concrete history entry', () => {
  const dispatch = mount()
  expect(screen.getAllByRole('listitem').map(row => row.querySelector('kbd')?.textContent)).toEqual(['C', 'a'])
  expect(screen.queryByText('Main plan')).toBeNull()
  click(/Side plan/u)
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'jump', id: 'a2' })
  click('History')
  click(/Previous read/u)
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'history', id: 'visit' })
  expect(screen.queryByText('Edit')).toBeNull()
})

it('searches across sessions and hides revoked previews from display and search', () => {
  const dispatch = mount()
  click('All')
  const search = screen.getByRole('searchbox')
  fireEvent.change(search, { target: { value: 'helper' } })
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(screen.getByText('Code')).toBeTruthy()
  fireEvent.change(search, { target: { value: 'hidden text' } })
  expect(screen.getByText('No matches')).toBeTruthy()
  fireEvent.change(search, { target: { value: '' } })
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Archived' } })
  expect(screen.queryByText('hidden text')).toBeNull()
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(dispatch).not.toHaveBeenCalled()
  click('Restore and jump')
  expect(dispatch).toHaveBeenCalledWith({ type: 'restore', id: 'B' })
})

it('offers both scopes without a keyboard and names the correct occupied key', () => {
  const dispatch = mount()
  click('Mark this position')
  click(/Replace existing bookmark a · Side plan/u)
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'set', letter: 'a', sessionId: 'side' })
  click('Mark this position')
  click(/Global A/u)
  click('Mark this position K')
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'set', letter: 'K', sessionId: 'side' })
})

it('edits, rebinds, moves and removes a row by id and exposes undo', () => {
  const dispatch = mount()
  const row = screen.getByText('Side plan').closest('li')!
  fireEvent.click(within(row).getByText('Edit'))
  fireEvent.change(screen.getByLabelText('Note'), { target: { value: '  review  ' } })
  click('Save note')
  click('Change letter or scope')
  click(/Global A/u)
  click('Mark this position P')
  click('Move here')
  click('Delete')
  click('Undo')
  expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
    { type: 'note', id: 'a2', note: 'review' }, { type: 'rename', id: 'a2', letter: 'P' },
    { type: 'move', id: 'a2' }, { type: 'delete', id: 'a2' }, { type: 'undo' },
  ])
})
