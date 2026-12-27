// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as common } from '@deepseek-ai/dsh-client-locale/src/locales/index.ts'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { StashActions, StashRow, StashTarget } from '../src/client/stash.ts'
import { en } from '../src/client/locales.ts'
import { StashControl } from '../src/client/skeleton/StashControl.tsx'

const t = makeTranslate(en, common) as PropsLocale<'conversation'>['t']
const target: StashTarget = { key: 'a', workspaceId: 'repo' as StashTarget['workspaceId'], path: '/repo', host: 'Local', preset: 'Code' }
const remote: StashRow = { source: { ...target, host: 'Remote', key: 'b' }, id: 'one', createdAt: 1, summary: 'Trace',
  attachmentCount: 2, imageCount: 2, preset: 'Review' }
const local: StashRow = { ...remote, source: target, preset: target.preset!, summary: 'Local draft' }

function setup(rows = [remote, local], empty = false) {
  const editor = document.createElement('div')
  editor.tabIndex = 0
  document.body.append(editor)
  editor.focus()
  let invalidate = () => {}
  const actions = {
    target,
    watch: vi.fn<StashActions['watch']>((_rows, _signal, onInvalid) => { invalidate = onInvalid }),
    stash: vi.fn(async () => {}),
    list: vi.fn(async () => ({ rows, total: rows.length, partial: false })),
    preview: vi.fn(async (row: StashRow) => ({ text: `Body ${row.summary}`, files: ['logs.txt'], images: [new Blob(), new Blob()] })),
    restore: vi.fn<StashActions['restore']>().mockResolvedValue(undefined),
    remove: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
  } satisfies StashActions
  let image = 0
  const create = vi.fn(() => `blob:image-${++image}`)
  const revoke = vi.fn()
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = create; static override revokeObjectURL = revoke })
  const editorRef = { current: editor }
  const view = render(<StashControl actions={actions} editorRef={editorRef} t={t} empty={empty} />)
  const shortcut = (extra = {}) => fireEvent.keyDown(editor, { key: 's', ctrlKey: true, ...extra })
  return { editor, editorRef, shortcut, actions, revoke, invalidate: () => { invalidate() }, view }
}

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('Stash composer controls', () => {
  it('only intercepts composer Ctrl+S outside composition and ignores auto-repeat', async () => {
    const { shortcut, actions } = setup()
    fireEvent.keyDown(document.body, { key: 's', ctrlKey: true })
    shortcut({ isComposing: true })
    shortcut({ repeat: true })
    shortcut({ metaKey: true })
    expect(actions.stash).not.toHaveBeenCalled()
    expect(shortcut()).toBe(false)
    await screen.findByText('Draft stashed')
    expect(actions.stash).toHaveBeenCalledOnce()
    expect(actions.list).not.toHaveBeenCalled()
  })

  it('takes the latest matching draft in an empty composer and returns focus', async () => {
    const { editor, shortcut, actions } = setup([local], true)
    shortcut()
    await waitFor(() => { expect(actions.restore).toHaveBeenCalledWith(local, false, expect.anything(), expect.any(Function)) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(editor)
  })

  it('waits for confirmation across targets and Shift+Enter keeps the original', async () => {
    const { shortcut, actions, editor } = setup()
    const replace = vi.fn()
    editor.addEventListener('dsh:composer-draft-replaced', replace)
    shortcut({ shiftKey: true })
    await screen.findByText('Body Trace')
    expect(screen.getByText(/Remote · \/repo · Review/)).toBeTruthy()
    expect(screen.getByText(/^Images: 2 · Remote ·/)).toBeTruthy()
    expect(screen.getByText(/Your current draft/)).toBeTruthy()
    expect(actions.restore).not.toHaveBeenCalled()
    const search = screen.getByRole('searchbox')
    fireEvent.keyDown(search, { key: 'Enter', shiftKey: true })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(actions.restore).toHaveBeenCalledWith(remote, true, expect.anything(), expect.any(Function))
    expect(replace).toHaveBeenCalledOnce()
  })

  it('lists recent drafts on demand, filters across hosts, searches, and selects by source plus id', async () => {
    const { actions } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Browse Stash' }))
    await screen.findByText('Trace')
    expect(actions.list).toHaveBeenCalledWith(false, '', 5, expect.anything())
    expect(actions.preview).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Current workspace'))
    await screen.findByText('Trace')
    expect(actions.list).toHaveBeenLastCalledWith(true, '', 5, expect.anything())
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: 'draft' } })
    await screen.findByText('Body Trace')
    expect(actions.list).toHaveBeenLastCalledWith(true, 'draft', 50, expect.anything())
    for (const node of document.querySelectorAll<HTMLElement>('[data-stash-row]')) node.scrollIntoView = vi.fn()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    await screen.findByText('Body Local draft')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => { expect(actions.restore).toHaveBeenCalledWith(local, false, expect.anything(), expect.any(Function)) })
  })

  it('releases enlarged images and the preview on authorization loss', async () => {
    const { shortcut, invalidate, revoke } = setup()
    shortcut({ altKey: true })
    fireEvent.click(await screen.findByAltText('Image 2'))
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    act(invalidate)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(revoke).toHaveBeenCalledWith('blob:image-1')
    expect(revoke).toHaveBeenCalledWith('blob:image-2')
  })

  it('does not automatically restore from a partial catalog or an obsolete selection', async () => {
    const { shortcut, actions } = setup([local], true)
    actions.list.mockResolvedValueOnce({ rows: [local], total: 1, partial: true })
    shortcut()
    await screen.findByText(/Some sources are unavailable/)
    expect(actions.restore).not.toHaveBeenCalled()
    const pending = Promise.withResolvers<Awaited<ReturnType<StashActions['list']>>>()
    actions.list.mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByText('Current workspace'))
    fireEvent.click(screen.getByText('All'))
    await screen.findByText('Body Local draft')
    await act(async () => {
      pending.resolve({ rows: [remote], total: 1, partial: false })
      await pending.promise
    })
    expect(screen.queryByText('Trace')).toBeNull()
    expect(actions.watch).toHaveBeenCalledTimes(2)
  })

  it('offers a retry after a failed transfer without automatically consuming another item', async () => {
    const { shortcut, actions } = setup()
    actions.restore.mockRejectedValueOnce(new Error('Draft changed'))
    shortcut({ altKey: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Unstash' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByText('Retry'))
    await screen.findByText('Body Trace')
    expect(actions.restore).toHaveBeenCalledOnce()
    expect(actions.remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Unstash' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(actions.restore).toHaveBeenCalledTimes(2)
  })

  it('keeps one preview loaded while composer props change and aborts it on close', async () => {
    const { shortcut, actions, editorRef, view, revoke } = setup()
    shortcut({ altKey: true })
    await screen.findByText('Body Trace')
    view.rerender(<StashControl actions={{ ...actions }} editorRef={editorRef} t={t} empty />)
    expect(actions.preview).toHaveBeenCalledOnce()
    expect(actions.list).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(revoke).toHaveBeenCalledTimes(2)
    expect(actions.watch.mock.calls[0]?.[1].aborted).toBe(true)
  })

  it('requires explicit confirmation for deletion and handles rename separately', async () => {
    const { actions, shortcut } = setup()
    shortcut({ altKey: true })
    fireEvent.click(await screen.findByText('Delete'))
    expect(actions.remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Cancel'))
    fireEvent.click(screen.getByText('Rename'))
    fireEvent.change(screen.getByLabelText('Rename'), { target: { value: 'Example' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => { expect(actions.rename).toHaveBeenCalledWith(remote, 'Example') })
  })

  it('shows attachment progress and cancels an active transfer', async () => {
    const { shortcut, actions } = setup()
    actions.restore.mockImplementation((_row, _keep, signal, progress) => new Promise<void>((resolve) => {
      progress(1, 2)
      signal.addEventListener('abort', () => { resolve() })
    }))
    shortcut({ altKey: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }))
    await screen.findByText(/Transferring attachments: 1 \/ 2/)
    fireEvent.click(screen.getByText('Cancel'))
    await waitFor(() => { expect(actions.restore.mock.calls[0]?.[2].aborted).toBe(true) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
