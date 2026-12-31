// @vitest-environment jsdom
import './control-row-dom.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { DraftHistoryEntry } from '../src/client/input/draft-history.ts'
import { DraftResolutionError } from '../src/client/input/draft-resolution.ts'
import type { SharedDraft } from '../src/client/input/shared-draft.ts'
import { en, zh } from '../src/client/locales.ts'
import { DraftHistoryControl, SharedDraftIndicator } from '../src/client/skeleton/InputBar.tsx'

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

function savedDocument(text: string, files: readonly string[] = []): string {
  return JSON.stringify({
    draft: { text, references: [] },
    attachments: files.map((name, index) => ({
      key: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      blobId: '', name, type: 'image/png', size: 4, loaded: 0,
    })),
  })
}

function historyEntry(id: string, createdAt: number, reason: DraftHistoryEntry['reason'],
  document: string, extra: Partial<DraftHistoryEntry> = {}): DraftHistoryEntry {
  return { id, createdAt, reason, document, version: 1, ...extra }
}

function conflictView(rest: Partial<View> = {}): Partial<View> {
  return {
    status: 'conflict', viewers: 1,
    conflict: { local: 'Local draft', remote: 'Host draft', sent: false, localFiles: [], remoteFiles: [], version: 1 },
    ...rest,
  }
}

function appliedUnsyncedError(): DraftResolutionError {
  return new DraftResolutionError('Restored locally; sync pending', 'applied-unsynced')
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

it.each([
  { offline: true, label: zh['shared.offline'] },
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

it('announces a confirmed local copy only after the draft reached local storage', () => {
  const { update, root } = mount(undefined, true)
  update('local')
  expect(root.textContent).toContain(zh['shared.offline'])
  expect(root.textContent).not.toContain(zh['shared.savedOffline'])
  update('local', { localSaved: true })
  expect(root.textContent).toContain(zh['shared.savedOffline'])
  update('error', { localSaved: true, failureKind: 'storage' })
  expect(root.textContent).toContain(zh['shared.errorStorage'])
  expect(root.textContent).not.toContain(zh['shared.savedOffline'])
  update('local', { localSaved: true, historyError: true })
  expect(root.textContent).toContain(zh['shared.historyBackupFailed'])
  expect(root.textContent).not.toContain(zh['shared.savedOffline'])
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

it('groups conflict sides, shows counts and sent risk, and confirms overwriting with an empty local version', async () => {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const resolve = vi.fn(async () => {})
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve, removeMissing: vi.fn(),
    listHistory: vi.fn(async () => []), restoreHistory: vi.fn(async () => {}),
  }
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload={undefined} retryUploads={vi.fn()} />)
  act(() => {
    view.set({
      status: 'conflict', viewers: 1, historyScope: 'scope-a',
      conflict: { local: '', remote: 'Host text', sent: true, localFiles: [], remoteFiles: ['host.png'], version: 3 },
    })
  })
  const panel = container.querySelector<HTMLElement>('[data-draft-panel]')!
  expect(panel.querySelector('[data-draft-panel-status]')?.textContent).toContain(en['shared.sent'])
  expect(panel.querySelector('[data-draft-conflict-sent]')?.textContent).toBe(en['shared.sent'])
  const local = panel.querySelector<HTMLElement>('[data-draft-conflict-local]')!
  expect(local.querySelector('[data-draft-conflict-empty]')?.textContent).toBe(en['shared.localEmpty'])
  expect(local.querySelector('[data-draft-conflict-chars]')?.textContent).toBe('Characters: 0')
  expect(local.querySelector('[data-draft-conflict-files-count]')?.textContent).toBe('Attachments: 0')
  const remote = panel.querySelector<HTMLElement>('[data-draft-conflict-remote]')!
  expect(remote.querySelector('[data-draft-conflict-preview]')?.textContent).toBe('Host text')
  expect(remote.querySelector('[data-draft-conflict-files]')?.textContent).toBe('host.png')
  expect(remote.querySelector('[data-draft-conflict-chars]')?.textContent).toBe('Characters: 9')
  expect(remote.querySelector('[data-draft-conflict-files-count]')?.textContent).toBe('Attachments: 1')
  fireEvent.click(panel.querySelector('button[data-draft-choice="local"]')!)
  expect(resolve).not.toHaveBeenCalled()
  const confirm = panel.querySelector<HTMLElement>('[data-draft-confirm]')!
  expect(confirm.querySelector('[data-draft-confirm-warning]')?.textContent).toContain('9 characters')
  expect(confirm.querySelector('[data-draft-confirm-warning]')?.textContent).toContain('1 attachments')
  fireEvent.click(confirm.querySelector('button[data-draft-confirm-cancel]')!)
  expect(panel.querySelector('[data-draft-confirm]')).toBeNull()
  expect(resolve).not.toHaveBeenCalled()
  fireEvent.click(panel.querySelector('button[data-draft-choice="local"]')!)
  await act(async () => { fireEvent.click(panel.querySelector('button[data-draft-confirm-overwrite]')!) })
  expect(resolve).toHaveBeenCalledWith('local', true)
  expect(screen.getByText(en['shared.resolved'])).toBeTruthy()
})

it('offers the other conflict choices without confirmation and shows explicit empty remote state', async () => {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const resolve = vi.fn(async () => {})
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve, removeMissing: vi.fn(),
    listHistory: vi.fn(async () => []), restoreHistory: vi.fn(async () => {}),
  }
  const focusComposer = vi.fn()
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload={undefined} retryUploads={vi.fn()} focusComposer={focusComposer} />)
  act(() => {
    view.set({
      status: 'conflict', viewers: 1, historyScope: 'scope-a',
      conflict: { local: 'Mine', remote: '', sent: false, localFiles: ['local.png'], remoteFiles: [], version: 1 },
    })
  })
  const panel = container.querySelector<HTMLElement>('[data-draft-panel]')!
  const local = panel.querySelector<HTMLElement>('[data-draft-conflict-local]')!
  expect(local.querySelector('[data-draft-conflict-files]')?.textContent).toBe('local.png')
  const remote = panel.querySelector<HTMLElement>('[data-draft-conflict-remote]')!
  expect(remote.querySelector('[data-draft-conflict-empty]')?.textContent).toBe(en['shared.remoteEmpty'])
  expect(panel.querySelector('button[data-draft-choice="append"]')).toBeNull()
  fireEvent.click(panel.querySelector('button[data-draft-choice="remote"]')!)
  await act(async () => { await Promise.resolve() })
  expect(resolve).toHaveBeenCalledWith('remote')
  expect(screen.getByRole('alert').textContent).toContain(en['shared.resolved'])
  expect(focusComposer).toHaveBeenCalledOnce()
})

it('keeps a failed conflict selection, blocks repeated presses while resolving and retries the same choice', async () => {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const first = Promise.withResolvers<undefined>()
  const resolve = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined)
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve, removeMissing: vi.fn(),
    listHistory: vi.fn(async () => []), restoreHistory: vi.fn(async () => {}),
  }
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload={undefined} retryUploads={vi.fn()} />)
  act(() => { view.set(conflictView({ historyScope: 'scope-a' }) as View) })
  const panel = container.querySelector<HTMLElement>('[data-draft-panel]')!
  const localChoice = panel.querySelector<HTMLButtonElement>('button[data-draft-choice="local"]')!
  await act(async () => { fireEvent.click(localChoice) })
  expect(resolve).toHaveBeenCalledWith('local')
  expect(localChoice.disabled).toBe(true)
  expect(panel.querySelector('[data-draft-resolving]')?.textContent).toContain(en['shared.resolving'])
  fireEvent.click(localChoice)
  expect(resolve).toHaveBeenCalledTimes(1)
  await act(async () => { first.reject(new Error('host rejected')) })
  expect(panel.querySelector('[data-draft-conflict-failed]')?.textContent).toContain(en['shared.failed'])
  expect(panel.querySelector('[data-draft-conflict]')).not.toBeNull()
  expect(localChoice.disabled).toBe(false)
  expect(resolve).toHaveBeenCalledTimes(1)
  await act(async () => { fireEvent.click(panel.querySelector('button[data-draft-conflict-retry]')!) })
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(resolve).toHaveBeenLastCalledWith('local')
})

it('resets the empty overwrite confirmation when the conflict version changes or the panel closes', () => {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve: vi.fn(async () => {}), removeMissing: vi.fn(),
    listHistory: vi.fn(async () => []), restoreHistory: vi.fn(async () => {}),
  }
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload={undefined} retryUploads={vi.fn()} />)
  const emptyLocal = (version: number): View => ({
    status: 'conflict', viewers: 1, historyScope: 'scope-a',
    conflict: { local: '', remote: 'Host text', sent: false, localFiles: [], remoteFiles: [], version },
  })
  act(() => { view.set(emptyLocal(1)) })
  const panel = () => container.querySelector<HTMLElement>('[data-draft-panel]')!
  fireEvent.click(panel().querySelector('button[data-draft-choice="local"]')!)
  expect(panel().querySelector('[data-draft-confirm]')).not.toBeNull()
  act(() => { view.set(emptyLocal(2)) })
  expect(panel().querySelector('[data-draft-confirm]')).toBeNull()
  fireEvent.click(panel().querySelector('button[data-draft-choice="local"]')!)
  expect(panel().querySelector('[data-draft-confirm]')).not.toBeNull()
  fireEvent.click(container.querySelector('button[data-draft-indicator]')!)
  expect(container.querySelector('[data-draft-panel]')).toBeNull()
  fireEvent.click(container.querySelector('button[data-draft-indicator]')!)
  expect(panel().querySelector('[data-draft-confirm]')).toBeNull()
})

it('shows history backup failure and keeps the history entry reachable from the abnormal status panel', async () => {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a', historyError: true })
  const entries = [historyEntry('entry-a', 5000, 'conflict', savedDocument('Saved conflict text'))]
  const listHistory = vi.fn(async () => entries)
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve: vi.fn(async () => {}), removeMissing: vi.fn(),
    listHistory, restoreHistory: vi.fn(async () => {}),
  }
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload={undefined} retryUploads={vi.fn()} />)
  expect(container.querySelector('[data-draft-status]')?.textContent).toContain(en['shared.historyBackupFailed'])
  fireEvent.click(container.querySelector('button[data-draft-indicator]')!)
  const panel = container.querySelector<HTMLElement>('[data-draft-panel]')!
  expect(panel.querySelector('[data-draft-history-error]')?.textContent).toBe(en['shared.historyBackupFailed'])
  fireEvent.click(panel.querySelector('button[data-draft-history-open]')!)
  expect(panel.querySelector('[data-draft-history-loading]')?.textContent).toBe(en['shared.historyLoading'])
  await act(async () => { await Promise.resolve() })
  expect(listHistory).toHaveBeenCalledOnce()
  expect(panel.querySelector('[data-draft-history-item]')?.textContent).toContain('Saved conflict text')
  fireEvent.click(panel.querySelector('button[data-draft-history-back]')!)
  expect(panel.querySelector('[data-draft-history-open]')).not.toBeNull()
})

it('keeps history reachable from the confirmed offline notice', async () => {
  const view = createSnapshotStore<View>({ status: 'local', viewers: 1, historyScope: 'scope-a', localSaved: true })
  const listHistory = vi.fn(async () => [historyEntry('offline', 1000, 'disconnect', savedDocument('Offline saved'))])
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve: vi.fn(async () => {}), removeMissing: vi.fn(),
    listHistory, restoreHistory: vi.fn(async () => {}),
  }
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload={undefined} retryUploads={vi.fn()} offline />)
  expect(container.querySelector('[data-draft-status]')?.textContent).toContain(en['shared.savedOffline'])
  fireEvent.click(container.querySelector('button[data-draft-indicator]')!)
  fireEvent.click(container.querySelector('button[data-draft-history-open]')!)
  await act(async () => { await Promise.resolve() })
  expect(listHistory).toHaveBeenCalledOnce()
  expect(container.querySelector('[data-draft-history-item]')?.textContent).toContain('Offline saved')
})

it('explains why history restore is unavailable while a draft conflict is pending', async () => {
  const entries = [historyEntry('entry', 2000, 'conflict', savedDocument('Saved text'))]
  const { container, view, restoreHistory } = mountHistoryControl({ entries })
  fireEvent.click(screen.getByRole('button', { name: en['shared.history'] }))
  await act(async () => { await Promise.resolve() })
  const restoreButton = () => container.querySelector<HTMLButtonElement>('button[data-draft-history-restore]')!
  expect(restoreButton().disabled).toBe(false)
  act(() => {
    view.set({
      status: 'conflict', viewers: 1, historyScope: 'scope-a',
      conflict: { local: 'Mine', remote: 'Theirs', sent: false, localFiles: [], remoteFiles: [], version: 1 },
    })
  })
  expect(container.querySelector('[data-draft-history-blocked]')?.textContent).toBe(en['shared.historyConflictPending'])
  expect(restoreButton().disabled).toBe(true)
  fireEvent.click(restoreButton())
  expect(restoreHistory).not.toHaveBeenCalled()
  act(() => { view.set({ status: 'synced', viewers: 1, historyScope: 'scope-a' }) })
  expect(container.querySelector('[data-draft-history-blocked]')).toBeNull()
  expect(restoreButton().disabled).toBe(false)
})

it('explains the pending conflict inside the status-panel history view', async () => {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const entries = [historyEntry('saved', 1000, 'conflict', savedDocument('Saved text'))]
  const restoreHistory = vi.fn(async () => {})
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve: vi.fn(async () => {}), removeMissing: vi.fn(),
    listHistory: vi.fn(async () => entries), restoreHistory,
  }
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload={undefined} retryUploads={vi.fn()} />)
  act(() => { view.set(conflictView({ historyScope: 'scope-a' }) as View) })
  const panel = container.querySelector<HTMLElement>('[data-draft-panel]')!
  fireEvent.click(panel.querySelector('button[data-draft-history-open]')!)
  await act(async () => { await Promise.resolve() })
  expect(panel.querySelector('[data-draft-history-blocked]')?.textContent).toBe(en['shared.historyConflictPending'])
  const restore = panel.querySelector<HTMLButtonElement>('button[data-draft-history-restore]')!
  expect(restore.disabled).toBe(true)
  fireEvent.click(restore)
  expect(restoreHistory).not.toHaveBeenCalled()
})

it('keeps the history panel within the viewport side margins', async () => {
  const original = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
  try {
    const { container } = mountHistoryControl({
      entries: [historyEntry('entry', 1200, 'disconnect', savedDocument('Saved text'))],
    })
    fireEvent.click(screen.getByRole('button', { name: en['shared.history'] }))
    await act(async () => { await Promise.resolve() })
    const panel = container.querySelector<HTMLElement>('[data-draft-history-panel]')!
    expect(panel.style.maxWidth).toBe('374px')
    expect(panel.style.left).toBe('8px')
  } finally {
    if (original !== undefined) Object.defineProperty(window, 'innerWidth', original)
    else Reflect.deleteProperty(window, 'innerWidth')
  }
})

function mountHistoryControl(options: {
  entries?: DraftHistoryEntry[]
  list?: () => Promise<DraftHistoryEntry[]>
  restore?: (id: string) => Promise<void>
} = {}) {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const listHistory = vi.fn(options.list ?? (async () => options.entries ?? []))
  const restoreHistory = vi.fn(options.restore ?? (async () => {}))
  const draft = { view, legacy: false, retry: vi.fn(async () => {}), resolve: vi.fn(async () => {}),
    removeMissing: vi.fn(), listHistory, restoreHistory }
  const focusComposer = vi.fn()
  const rendered = render(<DraftHistoryControl draft={draft} t={makeTranslate(en, {})}
    offline={false} focusComposer={focusComposer} />)
  return { ...rendered, view, draft, listHistory, restoreHistory, focusComposer }
}

it('loads toolbar history only on open, sorts newest first and restores with a success notice', async () => {
  const entries = [
    historyEntry('old', 1000, 'disconnect', savedDocument('Old text')),
    historyEntry('new', 3000, 'conflict', savedDocument('New text', ['pic.png'])),
  ]
  const restore = Promise.withResolvers<undefined>()
  const { container, listHistory, restoreHistory, focusComposer } = mountHistoryControl({
    entries, restore: () => restore.promise,
  })
  expect(listHistory).not.toHaveBeenCalled()
  const toggle = screen.getByRole('button', { name: en['shared.history'] })
  expect(toggle.hasAttribute('data-draft-history-toggle')).toBe(true)
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(container.querySelector('[data-draft-history-loading]')?.textContent).toBe(en['shared.historyLoading'])
  await act(async () => { await Promise.resolve() })
  expect(listHistory).toHaveBeenCalledOnce()
  const items = [...container.querySelectorAll<HTMLElement>('[data-draft-history-item]')]
  expect(items.map(item => item.dataset.draftHistoryId)).toEqual(['new', 'old'])
  expect(items[0]!.dataset.draftHistoryReason).toBe('conflict')
  expect(items[0]!.querySelector('[data-draft-history-reason-text]')?.textContent).toBe(en['shared.historyReason.conflict'])
  expect(items[0]!.querySelector('[data-draft-history-preview]')?.textContent).toBe('New text')
  expect(items[0]!.querySelector('[data-draft-history-chars]')?.textContent).toBe('Characters: 8')
  expect(items[0]!.querySelector('[data-draft-history-files]')?.textContent).toBe('Attachments: 1')
  expect(items[0]!.querySelector('[data-draft-history-time]')?.getAttribute('datetime')).toBe(new Date(3000).toISOString())
  const restoreButton = items[0]!.querySelector<HTMLButtonElement>('button[data-draft-history-restore]')!
  expect(restoreButton.value).toBe('new')
  expect(restoreButton.textContent).toBe(en['shared.historyRestore'])
  await act(async () => { fireEvent.click(restoreButton) })
  expect(restoreHistory).toHaveBeenCalledWith('new')
  expect(restoreButton.disabled).toBe(true)
  fireEvent.click(restoreButton)
  expect(restoreHistory).toHaveBeenCalledOnce()
  await act(async () => { restore.resolve(undefined) })
  expect(focusComposer).toHaveBeenCalledOnce()
  expect(container.querySelector('[data-draft-history-panel]')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain(en['shared.historyRestored'])
})

it('drops stale conflict and history results without notifying a changed conflict or a new session', async () => {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const conflictResult = Promise.withResolvers<undefined>()
  const resolve = vi.fn(() => conflictResult.promise)
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve, removeMissing: vi.fn(),
    listHistory: vi.fn(async () => []), restoreHistory: vi.fn(async () => {}),
  }
  const focusComposer = vi.fn()
  const t = makeTranslate(en, {})
  const { container, unmount } = render(<SharedDraftIndicator draft={draft} t={t}
    upload={undefined} retryUploads={vi.fn()} focusComposer={focusComposer} />)
  act(() => {
    view.set(conflictView({
      historyScope: 'scope-a',
      conflict: { local: 'Mine', remote: 'Theirs', sent: false, localFiles: [], remoteFiles: [], version: 1 },
    }) as View)
  })
  await act(async () => { fireEvent.click(container.querySelector('button[data-draft-choice="local"]')!) })
  act(() => {
    view.set(conflictView({
      historyScope: 'scope-a',
      conflict: { local: 'Mine', remote: 'Updated', sent: false, localFiles: [], remoteFiles: [], version: 2 },
    }) as View)
  })
  await act(async () => { conflictResult.resolve(undefined) })
  expect(screen.queryByText(en['shared.resolved'])).toBeNull()
  expect(focusComposer).not.toHaveBeenCalled()
  unmount()
  const secondResult = Promise.withResolvers<undefined>()
  const secondFocus = vi.fn()
  const secondView = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const secondDraft = { ...draft, view: secondView, resolve: vi.fn(() => secondResult.promise) }
  const second = render(<SharedDraftIndicator draft={secondDraft} t={t}
    upload={undefined} retryUploads={vi.fn()} focusComposer={secondFocus} />)
  act(() => {
    secondView.set(conflictView({
      historyScope: 'scope-a',
      conflict: { local: 'Mine', remote: 'Theirs', sent: false, localFiles: [], remoteFiles: [], version: 1 },
    }) as View)
  })
  await act(async () => { fireEvent.click(second.container.querySelector('button[data-draft-choice="local"]')!) })
  second.unmount()
  await act(async () => { secondResult.resolve(undefined) })
  expect(screen.queryByText(en['shared.resolved'])).toBeNull()
  expect(secondFocus).not.toHaveBeenCalled()
  const restoreResult = Promise.withResolvers<undefined>()
  const history = mountHistoryControl({
    entries: [historyEntry('entry', 1000, 'conflict', savedDocument('Saved text'))],
    restore: () => restoreResult.promise,
  })
  fireEvent.click(screen.getByRole('button', { name: en['shared.history'] }))
  await act(async () => { await Promise.resolve() })
  await act(async () => { fireEvent.click(history.container.querySelector('button[data-draft-history-restore]')!) })
  history.unmount()
  await act(async () => { restoreResult.resolve(undefined) })
  expect(screen.queryByText(en['shared.historyRestored'])).toBeNull()
  expect(history.focusComposer).not.toHaveBeenCalled()
})

it('marks missing images, keeps failed restores retryable and recovers from a list failure', async () => {
  const incomplete = historyEntry('incomplete', 4000, 'resolve', savedDocument('With image', ['lost.png']), { missingImageCount: 2 })
  const retryEntry = historyEntry('retry', 3000, 'replace', savedDocument('Retry text'))
  let failing = true
  const list = async (): Promise<DraftHistoryEntry[]> => {
    if (failing) {
      failing = false
      throw new Error('storage unavailable')
    }
    return [retryEntry, incomplete]
  }
  let restoreAttempts = 0
  const restore = async () => {
    restoreAttempts += 1
    if (restoreAttempts === 1) throw new Error('incomplete')
  }
  const { container, listHistory, restoreHistory } = mountHistoryControl({ list, restore })
  fireEvent.click(screen.getByRole('button', { name: en['shared.history'] }))
  await act(async () => { await Promise.resolve() })
  expect(container.querySelector('[data-draft-history-load-failed]')?.textContent).toContain(en['shared.historyFailed'])
  expect(container.querySelector('[data-draft-history-empty]')).toBeNull()
  fireEvent.click(container.querySelector('button[data-draft-history-retry]')!)
  await act(async () => { await Promise.resolve() })
  expect(listHistory).toHaveBeenCalledTimes(2)
  const items = [...container.querySelectorAll<HTMLElement>('[data-draft-history-item]')]
  expect(items.map(item => item.dataset.draftHistoryId)).toEqual(['incomplete', 'retry'])
  const missing = items[0]!.querySelector<HTMLElement>('[data-draft-history-missing]')!
  expect(missing.textContent).toBe('Missing images: 2. This draft cannot be restored.')
  const disabled = items[0]!.querySelector<HTMLButtonElement>('button[data-draft-history-restore]')!
  expect(disabled.disabled).toBe(true)
  fireEvent.click(disabled)
  expect(restoreHistory).not.toHaveBeenCalled()
  const retryButton = items[1]!.querySelector<HTMLButtonElement>('button[data-draft-history-restore]')!
  fireEvent.click(retryButton)
  await act(async () => { await Promise.resolve() })
  const retried = [...container.querySelectorAll<HTMLElement>('[data-draft-history-item]')][1]!
  expect(retried.querySelector('[data-draft-history-restore-failed]')?.textContent).toBe(en['shared.historyRestoreFailed'])
  expect(retried.querySelector('[data-draft-history-restore-failed]')?.textContent).toContain('not replaced')
  expect(container.querySelector('[data-restore-pending]')).toBeNull()
  expect(retried.querySelector('button[data-draft-history-restore]')).not.toBeNull()
  fireEvent.click(retried.querySelector<HTMLButtonElement>('button[data-draft-history-restore]')!)
  await act(async () => { await Promise.resolve() })
  expect(restoreHistory).toHaveBeenCalledTimes(2)
  expect(container.querySelector('[data-draft-history-panel]')).toBeNull()
})

it('shows the empty history state and unreadable snapshots without hiding them', async () => {
  const { unmount } = mountHistoryControl({ entries: [] })
  fireEvent.click(screen.getByRole('button', { name: en['shared.history'] }))
  await act(async () => { await Promise.resolve() })
  expect(screen.getByText(en['shared.historyEmpty']).hasAttribute('data-draft-history-empty')).toBe(true)
  unmount()
  const broken = historyEntry('broken', 2000, 'restore', '{"draft":')
  const { container } = mountHistoryControl({ entries: [broken] })
  fireEvent.click(screen.getByRole('button', { name: en['shared.history'] }))
  await act(async () => { await Promise.resolve() })
  const preview = container.querySelector('[data-draft-history-preview]')!
  expect(preview.textContent).toBe(en['shared.historyUnreadable'])
  expect(preview.hasAttribute('data-draft-history-corrupt')).toBe(true)
  expect(container.querySelector<HTMLButtonElement>('button[data-draft-history-restore]')!.disabled).toBe(true)
})

it('closes the history panel on Escape with focus return, outside pointer and authorization changes', async () => {
  const entries = [historyEntry('entry', 1000, 'disconnect', savedDocument('Saved text'))]
  const { container, view } = mountHistoryControl({ entries })
  const toggle = screen.getByRole('button', { name: en['shared.history'] })
  fireEvent.click(toggle)
  await act(async () => { await Promise.resolve() })
  const restore = container.querySelector<HTMLButtonElement>('button[data-draft-history-restore]')!
  restore.focus()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(container.querySelector('[data-draft-history-panel]')).toBeNull()
  expect(document.activeElement).toBe(toggle)
  fireEvent.click(toggle)
  await act(async () => { await Promise.resolve() })
  fireEvent.pointerDown(document.body)
  expect(container.querySelector('[data-draft-history-panel]')).toBeNull()
  fireEvent.click(toggle)
  await act(async () => { await Promise.resolve() })
  act(() => { view.set({ status: 'synced', viewers: 1, historyScope: 'scope-b' }) })
  expect(container.querySelector('[data-draft-history-panel]')).toBeNull()
  act(() => { view.set({ status: 'synced', viewers: 1 }) })
  expect(screen.queryByRole('button', { name: en['shared.history'] })).toBeNull()
})

it('shows dedicated capacity guidance instead of generic errors when conflict resolution exceeds history capacity', async () => {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const conflict = { local: 'Mine', remote: 'Theirs', sent: false, localFiles: ['a.png'], remoteFiles: ['b.png'], version: 1 }
  let attempts = 0
  const resolve = vi.fn(async () => {
    attempts += 1
    if (attempts === 1) {
      view.set({ status: 'conflict', viewers: 1, historyScope: 'scope-a', historyLimit: true, historyError: true, conflict })
      throw new Error('limit')
    }
    view.set({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  })
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve, removeMissing: vi.fn(),
    listHistory: vi.fn(async () => []), restoreHistory: vi.fn(async () => {}),
  }
  const t = makeTranslate(en, {})
  const focusComposer = vi.fn()
  const { container } = render(<SharedDraftIndicator draft={draft} t={t}
    upload={undefined} retryUploads={vi.fn()} focusComposer={focusComposer} />)
  act(() => { view.set({ status: 'conflict', viewers: 1, historyScope: 'scope-a', conflict }) })
  await act(async () => { fireEvent.click(container.querySelector('button[data-draft-choice="local"]')!) })
  expect(resolve).toHaveBeenCalledOnce()
  const panel = container.querySelector<HTMLElement>('[data-draft-panel]')!
  const limit = panel.querySelector<HTMLElement>('[data-draft-conflict-limit]')!
  expect(limit.textContent).toBe(en['shared.historyLimit'])
  expect(limit.textContent).toContain('local history capacity limit')
  expect(limit.textContent).toContain('was not written')
  expect(limit.textContent).toContain('Keep this window open')
  expect(panel.querySelector('[data-draft-conflict-failed]')).toBeNull()
  expect(panel.querySelector('[data-draft-history-error]')).toBeNull()
  expect(screen.queryByText(en['shared.failed'])).toBeNull()
  expect(screen.queryByText(en['shared.historyBackupFailed'])).toBeNull()
  const retry = screen.getByRole('button', { name: en['shared.retry'] })
  await act(async () => { fireEvent.click(retry) })
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(container.querySelector('[data-draft-panel]')).toBeNull()
  expect(screen.getByText(en['shared.resolved'])).toBeTruthy()
  expect(focusComposer).toHaveBeenCalledOnce()
})

it('shows capacity guidance on the status bar and history panel without generic backup errors', async () => {
  const view = createSnapshotStore<View>({
    status: 'synced', viewers: 1, historyScope: 'scope-a', historyLimit: true, historyError: true,
  })
  const entries = [historyEntry('entry', 1000, 'conflict', savedDocument('Saved text'))]
  const restoreHistory = vi.fn(async () => { throw new Error('limit') })
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve: vi.fn(async () => {}), removeMissing: vi.fn(),
    listHistory: vi.fn(async () => entries), restoreHistory,
  }
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload={undefined} retryUploads={vi.fn()} />)
  const root = container.querySelector<HTMLElement>('[data-draft-status]')!
  expect(root.hidden).toBe(false)
  expect(root.textContent).toContain(en['shared.historyLimit'])
  expect(root.textContent).not.toContain(en['shared.historyBackupFailed'])
  fireEvent.click(container.querySelector('button[data-draft-indicator]')!)
  const panel = container.querySelector<HTMLElement>('[data-draft-panel]')!
  expect(panel.querySelector('[data-draft-history-limit]')?.textContent).toBe(en['shared.historyLimit'])
  expect(panel.querySelector('[data-draft-history-error]')).toBeNull()
  fireEvent.click(panel.querySelector('button[data-draft-history-open]')!)
  await act(async () => { await Promise.resolve() })
  expect(panel.querySelector('[data-draft-history-limit]')?.textContent).toBe(en['shared.historyLimit'])
  expect(panel.querySelector('[data-draft-history-error]')).toBeNull()
  fireEvent.click(panel.querySelector('button[data-draft-history-restore]')!)
  await act(async () => { await Promise.resolve() })
  expect(restoreHistory).toHaveBeenCalledOnce()
  expect(panel.querySelector('[data-draft-history-restore-failed]')).toBeNull()
  expect(panel.querySelector('[data-draft-history-limit]')).not.toBeNull()
  expect(panel.querySelector<HTMLButtonElement>('button[data-draft-history-restore]')!.disabled).toBe(false)
})

it('shows capacity guidance in the toolbar history panel', async () => {
  const { container, view } = mountHistoryControl({
    entries: [historyEntry('entry', 1000, 'conflict', savedDocument('Saved text'))],
  })
  fireEvent.click(screen.getByRole('button', { name: en['shared.history'] }))
  await act(async () => { await Promise.resolve() })
  act(() => { view.set({ status: 'synced', viewers: 1, historyScope: 'scope-a', historyLimit: true }) })
  expect(container.querySelector('[data-draft-history-limit]')?.textContent).toBe(en['shared.historyLimit'])
})

it('closes history after local adoption and keeps a persistent sync-pending prompt with combined retry', async () => {
  const view = createSnapshotStore<View>({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  const entries = [historyEntry('entry', 2000, 'conflict', savedDocument('Restored text', ['red.png']))]
  const restoreHistory = vi.fn(async () => {
    view.set({ status: 'error', viewers: 1, historyScope: 'scope-a', restorePending: true, failureKind: 'write' })
    throw appliedUnsyncedError()
  })
  const gate = Promise.withResolvers<undefined>()
  const retry = vi.fn(async () => {
    await gate.promise
    view.set({ status: 'synced', viewers: 1, historyScope: 'scope-a' })
  })
  const retryUploads = vi.fn()
  const focusComposer = vi.fn()
  const draft = {
    view, legacy: false, retry, resolve: vi.fn(async () => {}), removeMissing: vi.fn(),
    listHistory: vi.fn(async () => entries), restoreHistory,
  }
  const t = makeTranslate(en, {})
  const { container } = render(<>
    <SharedDraftIndicator draft={draft} t={t} upload={undefined} retryUploads={retryUploads} focusComposer={focusComposer} />
    <DraftHistoryControl draft={draft} t={t} offline={false} focusComposer={focusComposer} />
  </>)
  fireEvent.click(screen.getByRole('button', { name: en['shared.history'] }))
  await act(async () => { await Promise.resolve() })
  await act(async () => { fireEvent.click(container.querySelector('button[data-draft-history-restore]')!) })
  expect(restoreHistory).toHaveBeenCalledOnce()
  expect(container.querySelector('[data-draft-history-panel]')).toBeNull()
  expect(screen.queryByText(en['shared.historyRestored'])).toBeNull()
  expect(container.querySelector('[data-draft-history-restore-failed]')).toBeNull()
  const root = container.querySelector<HTMLElement>('[data-draft-status]')!
  expect(root.hidden).toBe(false)
  expect(root.hasAttribute('data-restore-pending')).toBe(true)
  expect(root.textContent).toContain(en['shared.restorePending'])
  expect(root.textContent).not.toMatch(/restore failed|current draft was kept|synced|HTTP 422|gateway\/|RPC|Error:/i)
  expect(focusComposer).toHaveBeenCalledOnce()
  fireEvent.click(container.querySelector('button[data-draft-indicator]')!)
  const panel = container.querySelector<HTMLElement>('[data-draft-panel]')!
  expect(panel.querySelector('[data-draft-panel-status]')?.textContent).toContain(en['shared.restorePending'])
  const retryButton = panel.querySelector<HTMLButtonElement>('button[data-draft-restore-retry]')!
  expect(retryButton.closest('[data-draft-restore-pending]')).not.toBeNull()
  expect(retryButton.textContent).toBe(en['shared.retrySync'])
  expect(panel.querySelector('button[data-draft-retry]')).toBeNull()
  await act(async () => { fireEvent.click(retryButton) })
  expect(retryUploads).toHaveBeenCalledOnce()
  expect(retry).toHaveBeenCalledOnce()
  expect(restoreHistory).toHaveBeenCalledOnce()
  expect(retryButton.disabled).toBe(true)
  expect(retryButton.getAttribute('aria-busy')).toBe('true')
  fireEvent.click(retryButton)
  expect(retry).toHaveBeenCalledOnce()
  await act(async () => { gate.resolve(undefined) })
  expect(container.querySelector('[data-restore-pending]')).toBeNull()
  expect(container.querySelector('[data-draft-panel]')).toBeNull()
  expect(root.hidden).toBe(true)
})

it('closes the status-panel history view on local adoption and yields to conflicts or revoked access', async () => {
  const view = createSnapshotStore<View>({
    status: 'error', viewers: 1, historyScope: 'scope-a', failureKind: 'write', reveal: 1,
  })
  const entries = [historyEntry('entry', 2000, 'conflict', savedDocument('Restored text'))]
  const restoreHistory = vi.fn(async () => {
    view.set({ status: 'error', viewers: 1, historyScope: 'scope-a', restorePending: true, failureKind: 'write' })
    throw appliedUnsyncedError()
  })
  const draft = {
    view, legacy: false, retry: vi.fn(async () => {}), resolve: vi.fn(async () => {}), removeMissing: vi.fn(),
    listHistory: vi.fn(async () => entries), restoreHistory,
  }
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload={undefined} retryUploads={vi.fn()} />)
  const panel = container.querySelector<HTMLElement>('[data-draft-panel]')!
  fireEvent.click(panel.querySelector('button[data-draft-history-open]')!)
  await act(async () => { await Promise.resolve() })
  await act(async () => { fireEvent.click(panel.querySelector('button[data-draft-history-restore]')!) })
  expect(restoreHistory).toHaveBeenCalledOnce()
  expect(container.querySelector('[data-draft-panel]')).toBeNull()
  expect(screen.queryByText(en['shared.historyRestored'])).toBeNull()
  const root = container.querySelector<HTMLElement>('[data-draft-status]')!
  expect(root.hasAttribute('data-restore-pending')).toBe(true)
  expect(root.textContent).toContain(en['shared.restorePending'])
  act(() => {
    view.set({
      status: 'conflict', viewers: 1, historyScope: 'scope-a', restorePending: true,
      conflict: { local: 'Mine', remote: 'Theirs', sent: false, localFiles: [], remoteFiles: [], version: 1 },
    })
  })
  expect(root.hasAttribute('data-restore-pending')).toBe(false)
  expect(root.textContent).toContain(en['shared.conflict'])
  expect(container.querySelector('[data-draft-restore-pending]')).toBeNull()
  act(() => { view.set({ status: 'error', viewers: 1, historyScope: 'scope-a', restorePending: true, failureKind: 'write' }) })
  expect(root.hasAttribute('data-restore-pending')).toBe(true)
  act(() => { view.set({ status: 'synced', viewers: 1, restorePending: true }) })
  expect(root.hasAttribute('data-restore-pending')).toBe(false)
  expect(root.hidden).toBe(true)
})

it('retries native upload errors while uploading and never applies history twice', async () => {
  const view = createSnapshotStore<View>({
    status: 'uploading', viewers: 1, historyScope: 'scope-a', restorePending: true, failureKind: 'write',
  })
  const retry = vi.fn(async () => { view.set({ status: 'synced', viewers: 1, historyScope: 'scope-a' }) })
  const retryUploads = vi.fn()
  const restoreHistory = vi.fn(async () => { throw new Error('must not restore again') })
  const draft = {
    view, legacy: false, retry, resolve: vi.fn(async () => {}), removeMissing: vi.fn(),
    listHistory: vi.fn(async () => []), restoreHistory,
  }
  const { container } = render(<SharedDraftIndicator draft={draft} t={makeTranslate(en, {})}
    upload="syncing" retryUploads={retryUploads} />)
  const root = container.querySelector<HTMLElement>('[data-draft-status]')!
  expect(root.hasAttribute('data-restore-pending')).toBe(true)
  expect(root.textContent).toContain(en['shared.restorePending'])
  fireEvent.click(container.querySelector('button[data-draft-indicator]')!)
  const button = container.querySelector<HTMLButtonElement>('button[data-draft-restore-retry]')!
  expect(button.disabled).toBe(false)
  await act(async () => { fireEvent.click(button) })
  expect(retryUploads).toHaveBeenCalledOnce()
  expect(retry).toHaveBeenCalledOnce()
  expect(restoreHistory).not.toHaveBeenCalled()
  expect(screen.queryByText(en['shared.historyRestored'])).toBeNull()
  expect(root.hasAttribute('data-restore-pending')).toBe(false)
})
