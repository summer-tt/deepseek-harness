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

function mount(upload?: 'syncing' | 'local', offline?: boolean) {
  vi.useFakeTimers()
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1 })
  const draft = { view, legacy: false, retry: vi.fn(async () => {}), resolve: vi.fn(async () => {}), removeMissing: vi.fn() }
  const retryUploads = vi.fn()
  const { container, unmount } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(zh, {})}
    upload={upload} retryUploads={retryUploads} {...(offline === undefined ? {} : { offline })} />)
  const root = container.querySelector<HTMLElement>('[data-draft-status]')!
  const trigger = () => root.querySelector<HTMLButtonElement>('[data-draft-indicator]')!
  const update = (status: View['status'], rest: Partial<View> = {}) => {
    act(() => { view.set({ status, viewers: 1, ...rest }) })
    expect(root.dataset.draftStatus).toBe(status)
  }
  return { root, trigger, update, draft, retryUploads, unmount }
}

function advance(ms: number) { act(() => { vi.advanceTimersByTime(ms) }) }

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

it.each([
  { offline: true, label: '已离线，草稿仅保存在本机' },
  { offline: undefined, label: '草稿仅保存在本机' },
])('distinguishes local draft storage from disconnection (offline $offline)', ({ offline, label }) => {
  const { update, trigger } = mount(undefined, offline)
  update('local')
  advance(5000)
  expect(screen.getByText(label)).toBeTruthy()
  if (offline) {
    expect(screen.queryByText(zh['shared.details'])).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  } else expect(trigger().textContent).toContain(zh['shared.details'])
})

it('reserves no space for normal sync, uploads or transient failures', () => {
  const { root, trigger, update } = mount()
  for (const status of ['synced', 'syncing', 'uploading'] as const) {
    update(status, { viewers: 2 })
    advance(10000)
    expect(root.hidden).toBe(true)
    expect(trigger()).toBeNull()
  }
  update('error')
  advance(4999)
  expect(trigger()).toBeNull()
  update('synced')
  advance(5000)
  expect(trigger()).toBeNull()
})

it('times one recovery across status changes and closes the details after success', async () => {
  const { root, trigger, update, draft } = mount()
  update('syncing', { recovering: true })
  advance(3000)
  update('local', { recovering: true })
  advance(1999)
  expect(trigger()).toBeNull()
  advance(1)
  expect(root.hidden).toBe(false)
  expect(trigger().textContent).toContain(zh['shared.recovering'])
  fireEvent.click(trigger())
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh['shared.retry'] })) })
  expect(draft.retry).toHaveBeenCalledOnce()
  update('synced')
  expect(root.hidden).toBe(true)
  expect(trigger()).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
})

it('keeps a persistent failure actionable after Escape and resets the delay on success', () => {
  const { trigger, update } = mount()
  update('error')
  advance(5000)
  expect(trigger().textContent).toContain(zh['shared.error'])
  expect(trigger().getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(trigger())
  expect(screen.getByRole('status').textContent).toBe(zh['shared.error'])
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(trigger().getAttribute('aria-expanded')).toBe('false')
  update('synced')
  update('local')
  expect(trigger()).toBeNull()
  advance(5000)
  expect(trigger().textContent).toContain(zh['shared.local'])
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

it('retains native upload recovery semantics and cancels the notice timer on unmount', () => {
  const { root, trigger, retryUploads, draft, unmount } = mount('syncing')
  expect(root.hidden).toBe(true)
  advance(5000)
  expect(trigger().textContent).toContain(zh['shared.uploadRetry'])
  fireEvent.click(trigger())
  fireEvent.click(screen.getByRole('button', { name: zh['shared.retry'] }))
  expect(retryUploads).toHaveBeenCalledOnce()
  expect(draft.retry).not.toHaveBeenCalled()
  unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it('cancels outstanding notices on unmount', () => {
  const { update, unmount } = mount()
  update('local')
  unmount()
  expect(vi.getTimerCount()).toBe(0)
})
