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

const failureCopies = [
  { kind: 'read', copy: zh['shared.errorRead'] },
  { kind: 'write', copy: zh['shared.errorWrite'] },
  { kind: 'storage', copy: zh['shared.errorStorage'] },
  { kind: 'access', copy: zh['shared.errorAccess'] },
  { kind: 'other', copy: zh['shared.error'] },
  { kind: undefined, copy: zh['shared.error'] },
] as const

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })

it.each(failureCopies)('maps $kind failures to the matching copy and keeps it while retrying', ({ kind, copy }) => {
  const { root, trigger, update } = mount()
  const failureKind = kind === undefined ? {} : { failureKind: kind }
  update('error', failureKind)
  advance(4999)
  expect(trigger()).toBeNull()
  advance(1)
  const text = trigger().textContent
  expect(text).toContain(copy)
  if (kind === 'read') expect(text).not.toContain(zh['shared.errorWrite'])
  else if (kind === 'write') expect(text).not.toContain(zh['shared.errorRead'])
  else {
    expect(text).not.toContain(zh['shared.errorRead'])
    expect(text).not.toContain(zh['shared.errorWrite'])
  }
  fireEvent.click(trigger())
  expect(screen.getByRole('status').textContent).toContain(copy)
  fireEvent.keyDown(document, { key: 'Escape' })
  update('error', { ...failureKind, manualRetrying: true })
  expect(root.hidden).toBe(false)
  expect(root.dataset.draftTone).toBe('error')
  expect(trigger().textContent).toContain(copy)
  expect(trigger().textContent).toContain(zh['shared.retrying'])
})

it('resets the first-failure delay after success', () => {
  const { trigger, update } = mount()
  update('error', { failureKind: 'write' })
  advance(5000)
  expect(trigger().textContent).toContain(zh['shared.errorWrite'])
  update('synced')
  expect(trigger()).toBeNull()
  update('error', { failureKind: 'read' })
  advance(4999)
  expect(trigger()).toBeNull()
  advance(1)
  expect(trigger().textContent).toContain(zh['shared.errorRead'])
})

it('keeps the red bar, open details and progress through a manual retry', async () => {
  const { root, trigger, update, draft } = mount()
  const pending = Promise.withResolvers<undefined>()
  draft.retry.mockReturnValue(pending.promise)
  update('error', { failureKind: 'write' })
  advance(5000)
  fireEvent.click(trigger())
  const idle = button(zh['shared.retry'])
  expect(idle.disabled).toBe(false)
  expect(idle.getAttribute('aria-busy')).toBeNull()
  expect(screen.getByRole('status').textContent).toContain(zh['shared.errorWrite'])
  await act(async () => { fireEvent.click(idle) })
  expect(draft.retry).toHaveBeenCalledOnce()

  update('error', { failureKind: 'write', manualRetrying: true })
  expect(root.hidden).toBe(false)
  expect(root.dataset.draftTone).toBe('error')
  expect(root.hasAttribute('data-draft-retrying')).toBe(true)
  expect(trigger().textContent).toContain(zh['shared.errorWrite'])
  expect(trigger().textContent).toContain(zh['shared.retrying'])
  expect(trigger().getAttribute('aria-expanded')).toBe('true')
  const panel = screen.getByRole('status').parentElement!
  expect(trigger().getAttribute('aria-controls')).toBe(panel.id)
  expect(screen.getAllByText(zh['shared.retrying'])).toHaveLength(1)
  expect(screen.getAllByRole('status')).toHaveLength(1)
  expect(screen.getByRole('status').textContent).toContain(zh['shared.errorWrite'])
  const progress = trigger().querySelector('[data-draft-progress]')!
  expect(progress.textContent).toContain(zh['shared.retrying'])
  expect(progress.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
  const busy = button(zh['shared.retry'])
  expect(busy.disabled).toBe(true)
  expect(busy.getAttribute('aria-busy')).toBe('true')
  expect(busy.textContent).toContain(zh['shared.retry'])
  fireEvent.click(busy)
  expect(draft.retry).toHaveBeenCalledOnce()

  trigger().focus()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('status')).toBeNull()
  expect(root.hidden).toBe(false)
  expect(trigger().textContent).toContain(zh['shared.errorWrite'])
  expect(trigger().textContent).toContain(zh['shared.retrying'])
  expect(trigger().getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(trigger())
  fireEvent.click(trigger())
  expect(button(zh['shared.retry']).disabled).toBe(true)

  await act(async () => { pending.resolve(undefined) })
  update('synced')
  expect(root.hidden).toBe(true)
  expect(trigger()).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
  expect(root.hasAttribute('data-draft-retrying')).toBe(false)
  expect(screen.queryByText(zh['shared.retrying'])).toBeNull()
})

it('keeps retry progress through automatic status changes and updates in place after another failure', async () => {
  const { root, trigger, update, draft } = mount()
  const first = Promise.withResolvers<undefined>()
  draft.retry.mockReturnValueOnce(first.promise)
  update('error', { failureKind: 'read' })
  advance(5000)
  fireEvent.click(trigger())
  await act(async () => { fireEvent.click(button(zh['shared.retry'])) })
  expect(draft.retry).toHaveBeenCalledOnce()

  update('error', { failureKind: 'read', manualRetrying: true })
  const triggerNode = trigger()
  const panelNode = screen.getByRole('status').parentElement!
  for (const status of ['syncing', 'synced'] as const) {
    update(status, { failureKind: 'read', manualRetrying: true })
    expect(root.hidden).toBe(false)
    expect(root.dataset.draftTone).toBe('error')
    expect(trigger()).toBe(triggerNode)
    expect(trigger().textContent).toContain(zh['shared.errorRead'])
    expect(trigger().textContent).toContain(zh['shared.retrying'])
    expect(screen.getByRole('status').textContent).toContain(zh['shared.errorRead'])
    expect(button(zh['shared.retry']).disabled).toBe(true)
  }

  // The read was confirmed but the write is still pending: the original alert and progress remain.
  update('error', { failureKind: 'write', manualRetrying: true })
  expect(trigger().textContent).toContain(zh['shared.errorWrite'])
  expect(trigger().textContent).toContain(zh['shared.retrying'])
  expect(screen.getByRole('status').textContent).toContain(zh['shared.errorWrite'])

  await act(async () => { first.reject(new Error('write failed')) })
  update('error', { failureKind: 'write' })
  expect(root.hidden).toBe(false)
  expect(root.hasAttribute('data-draft-retrying')).toBe(false)
  expect(trigger()).toBe(triggerNode)
  expect(screen.getByRole('status').parentElement).toBe(panelNode)
  expect(trigger().textContent).toContain(zh['shared.errorWrite'])
  expect(trigger().textContent).not.toContain(zh['shared.retrying'])
  const retry = button(zh['shared.retry'])
  expect(retry.disabled).toBe(false)
  expect(retry.getAttribute('aria-busy')).toBeNull()

  const second = Promise.withResolvers<undefined>()
  draft.retry.mockReturnValueOnce(second.promise)
  await act(async () => { fireEvent.click(retry) })
  expect(draft.retry).toHaveBeenCalledTimes(2)
  update('error', { failureKind: 'write', manualRetrying: true })
  expect(button(zh['shared.retry']).disabled).toBe(true)
  await act(async () => { second.resolve(undefined) })
  update('synced')
  expect(root.hidden).toBe(true)
  expect(trigger()).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
})

it('shows manual retry progress immediately without waiting for the notice delay', () => {
  const { root, trigger, update } = mount()
  update('error', { failureKind: 'write', manualRetrying: true })
  expect(root.hidden).toBe(false)
  expect(root.dataset.draftTone).toBe('error')
  expect(trigger().textContent).toContain(zh['shared.errorWrite'])
  expect(trigger().textContent).toContain(zh['shared.retrying'])
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.click(trigger())
  expect(screen.getByRole('status').textContent).toContain(zh['shared.errorWrite'])
  const retry = button(zh['shared.retry'])
  expect(retry.disabled).toBe(true)
  expect(retry.getAttribute('aria-busy')).toBe('true')
  expect(screen.getAllByText(zh['shared.retrying'])).toHaveLength(1)
})

it('keeps conflict and unconfirmed delivery above any failure kind', () => {
  for (const { kind, copy } of failureCopies) {
    const { root, update, unmount } = mount()
    const failureKind = kind === undefined ? {} : { failureKind: kind }
    update('conflict', { ...failureKind, conflict: { local: 'left', remote: 'right', sent: false, localFiles: [], remoteFiles: [] } })
    expect(screen.getByRole('status').textContent).toContain(zh['shared.conflict'])
    expect(screen.queryByText(copy)).toBeNull()
    expect(screen.queryByText(zh['shared.retrying'])).toBeNull()
    expect(screen.getByRole('button', { name: zh['shared.discard'] })).toBeTruthy()
    update('unknown', failureKind)
    expect(screen.getByRole('status').textContent).toContain(zh['shared.unknown'])
    expect(screen.queryByText(copy)).toBeNull()
    expect(screen.queryByText(zh['shared.retrying'])).toBeNull()
    expect(screen.getByRole('button', { name: zh['shared.retrySend'] })).toBeTruthy()
    expect(root.hidden).toBe(false)
    unmount()
  }
})

it('keeps the offline notice non-actionable even with a read failure kind', () => {
  const { root, trigger, update, draft } = mount(undefined, true)
  update('error', { failureKind: 'read' })
  expect(root.hidden).toBe(false)
  expect(trigger().textContent).toContain(zh['shared.errorRead'])
  expect(trigger().textContent).not.toContain(zh['shared.retrying'])
  fireEvent.click(trigger())
  expect(screen.getByRole('status').textContent).toContain(zh['shared.errorRead'])
  expect(screen.queryByRole('button', { name: zh['shared.retry'] })).toBeNull()
  expect(draft.retry).not.toHaveBeenCalled()
})

it('drops stale retry progress and receipts when the session indicator remounts', async () => {
  vi.useFakeTimers()
  const viewA = createSnapshotStore<View>({ status: 'synced', viewers: 1 })
  const viewB = createSnapshotStore<View>({ status: 'synced', viewers: 1 })
  const pending = Promise.withResolvers<undefined>()
  const draftA = {
    view: viewA, legacy: false, retry: vi.fn(async () => { await pending.promise }),
    resolve: vi.fn(async () => {}), removeMissing: vi.fn(),
  }
  const draftB = { ...draftA, view: viewB, retry: vi.fn(async () => {}) }
  const t = makeTranslate(zh, {})
  const indicator = (key: string, draft: typeof draftA) => <SharedDraftIndicator key={key} draft={draft} t={t}
    upload={undefined} retryUploads={vi.fn()} />
  const { container, rerender } = render(indicator('a', draftA))
  act(() => { viewA.set({ status: 'error', viewers: 1, failureKind: 'write' }) })
  advance(5000)
  fireEvent.click(container.querySelector<HTMLButtonElement>('[data-draft-indicator]')!)
  await act(async () => { fireEvent.click(button(zh['shared.retry'])) })
  act(() => { viewA.set({ status: 'error', viewers: 1, failureKind: 'write', manualRetrying: true }) })
  expect(screen.getByText(zh['shared.retrying'])).toBeTruthy()
  rerender(indicator('b', draftB))
  expect(screen.queryByText(zh['shared.retrying'])).toBeNull()
  expect(screen.queryByText(zh['shared.errorWrite'])).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
  expect(container.querySelector<HTMLElement>('[data-draft-status]')!.hidden).toBe(true)
  await act(async () => { pending.resolve(undefined) })
  expect(screen.queryByText(zh['shared.retrying'])).toBeNull()
  expect(screen.queryByText(zh['shared.errorWrite'])).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
  expect(draftB.retry).not.toHaveBeenCalled()
})
