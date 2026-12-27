// @vitest-environment jsdom
import './control-row-dom.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SharedDraft } from '../src/client/input/shared-draft.ts'
import { zh } from '../src/client/locales.ts'
import { SharedDraftIndicator } from '../src/client/skeleton/InputBar.tsx'

type View = ReturnType<SharedDraft['view']['getSnapshot']>

function mount(upload?: 'syncing' | 'local') {
  vi.useFakeTimers()
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1 })
  const draft = { view, legacy: false, retry: vi.fn(async () => {}), resolve: vi.fn(async () => {}), removeMissing: vi.fn() }
  const retryUploads = vi.fn()
  const { container, unmount } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(zh, {})}
    upload={upload} retryUploads={retryUploads} />)
  const root = container.querySelector<HTMLElement>('[data-draft-status]')!
  const trigger = screen.getByRole('button')
  const update = (status: View['status'], rest: Partial<View> = {}) => {
    act(() => { view.set({ status, viewers: 1, ...rest }) })
    expect(root.dataset.draftStatus).toBe(status)
  }
  return { root, trigger, update, draft, retryUploads, unmount }
}

function advance(ms: number) { act(() => { vi.advanceTimersByTime(ms) }) }

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('keeps green for 500 ms across writes and uploads while reporting pending work immediately', () => {
  const { root, trigger, update } = mount()
  update('syncing')
  expect(root.dataset.draftTone).toBe('synced')
  expect(trigger.getAttribute('aria-label')).toBe(zh['shared.syncing'])
  advance(250)
  update('syncing', { viewers: 2 })
  advance(249)
  expect(root.dataset.draftTone).toBe('synced')
  update('uploading')
  advance(1)
  expect(root.dataset.draftTone).toBe('uploading')
  update('synced')
  expect(root.dataset.draftTone).toBe('synced')
  for (let i = 0; i < 3; i++) {
    update('syncing')
    advance(499)
    expect(root.dataset.draftTone).toBe('synced')
    update('synced')
    expect(root.dataset.draftTone).toBe('synced')
  }
  advance(1000)
  expect(root.dataset.draftTone).toBe('synced')
})

it('keeps manually opened details live and lets the user retry during the progress delay', async () => {
  const { root, trigger, update, draft } = mount()
  fireEvent.click(trigger)
  update('syncing', { recovering: true })
  expect(screen.getByRole('status').textContent).toBe(zh['shared.recovering'])
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh['shared.retry'] })) })
  expect(draft.retry).toHaveBeenCalledOnce()
  update('local', { recovering: true })
  expect(root.dataset.draftTone).toBe('local')
  fireEvent.keyDown(document, { key: 'Escape' })
  update('syncing', { recovering: true })
  expect(root.dataset.draftTone).toBe('neutral')
  update('local')
  expect(screen.queryByRole('status')).toBeNull()
  advance(1000)
  expect(root.dataset.draftTone).toBe('local')
})

it('keeps sync failures silent until explicitly opened and preserves manual retry', async () => {
  const { root, trigger, update, draft } = mount()
  update('syncing')
  advance(400)
  update('error')
  expect(root.dataset.draftTone).toBe('error')
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(trigger.getAttribute('aria-label')).toBe(zh['shared.error'])
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
  advance(600)
  expect(screen.queryByText(zh['shared.error'])).toBeNull()
  fireEvent.click(trigger)
  expect(screen.getByRole('status').textContent).toBe(zh['shared.error'])
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh['shared.retry'] })) })
  expect(draft.retry).toHaveBeenCalledOnce()
  fireEvent.click(trigger)
  update('syncing', { recovering: true })
  update('error')
  expect(screen.queryByRole('status')).toBeNull()
  update('synced')
  update('error')
  expect(screen.queryByRole('status')).toBeNull()
})

it('still prompts for delivery decisions and conflicts but closes automatic details on sync failure', () => {
  const { update } = mount()
  update('unknown')
  expect(screen.getByRole('button', { name: zh['shared.retrySend'] })).toBeTruthy()
  update('conflict', { conflict: { local: 'left', remote: 'right', sent: false, localFiles: [], remoteFiles: [] } })
  expect(screen.getByRole('button', { name: zh['shared.discard'] })).toBeTruthy()
  update('error')
  expect(screen.queryByRole('status')).toBeNull()
})

it('allows removal of missing files immediately without hiding them behind the progress delay', () => {
  const { root, update, draft } = mount()
  update('uploading', { pending: [{ name: 'notes', key: 'a', size: 1, loaded: 0, missing: true }] })
  expect(root.dataset.draftTone).toBe('local')
  fireEvent.click(screen.getByRole('button', { name: zh['shared.remove'] }))
  expect(draft.removeMissing).toHaveBeenCalledWith('a')
})

it('retains native upload recovery semantics and cancels the pending color change on unmount', () => {
  const { root, trigger, retryUploads, draft, unmount } = mount('syncing')
  expect(root.dataset.draftTone).toBe('neutral')
  expect(trigger.getAttribute('aria-label')).toBe(zh['shared.uploadRetry'])
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('button', { name: zh['shared.retry'] }))
  expect(retryUploads).toHaveBeenCalledOnce()
  expect(draft.retry).not.toHaveBeenCalled()
  unmount()
  expect(vi.getTimerCount()).toBe(0)
})
