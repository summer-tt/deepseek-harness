// @vitest-environment jsdom
/** Queue edit recovery follows the Host hold and never dispatches a write on reconnect. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionFace, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { canEditQueueRow, QueueEditor } from '../src/client/queue/editor.ts'

const itemId = 'editable' as MessageId
const attachment = { attachmentId: 'test-image', mediaType: 'image/png', width: 1, height: 1, bytes: 32 } as ImageAttachmentRef
const original = {
  id: itemId, role: 'user', source: { kind: 'user' }, content: [
    { type: 'text', text: 'before' }, { type: 'image', attachment }, { type: 'text', text: 'after' },
    { type: 'image', attachment }, { type: 'text', text: '' },
  ],
} satisfies UserMessage
const route = 'authorized-lab-session'

function fixture() {
  const inbox = createSnapshotStore<InboxState>({ 'next-turn': [original], 'next-step': [], queueRevision: 1 })
  const initial = {
    sessionId: 's-test' as SessionId, queueActionsAvailable: true as const, queueRouteIdentity: route,
    removed: false, running: true, openState: 'open', openError: null, pendingSubmissions: [],
    historyAvailability: 'confirmed', subagent: null, hasMore: false, historyWasPartial: false,
    historyLoadStatus: 'idle', loadingOlder: false, promptError: null, blank: false, lastAgentError: null,
    promptAttempted: false, awaitingFirstTurn: false,
  } satisfies SessionSnapshot
  const view = createSnapshotStore<SessionSnapshot>(initial)
  const updateQueue = vi.fn<SessionFace['updateQueue']>(async (_itemId, action) => ({
    ok: true,
    value: action.kind === 'beginEdit'
      ? {
        accepted: true, editContent: original.content,
        queueRevision: inbox.getSnapshot().queueEdit === undefined ? 2 : inbox.getSnapshot().queueRevision!,
      }
      : { accepted: true, queueRevision: 5 },
  }))
  const session = {
    sessionId: initial.sessionId, projections: { faceOf: () => inbox },
    subscribe: (listener: () => void) => view.subscribe(listener), getSnapshot: () => view.getSnapshot(),
    canUpdateQueue: () => view.getSnapshot().queueActionsAvailable === true,
    updateQueue,
  } satisfies ConstructorParameters<typeof QueueEditor>[0]['session']
  const onStart = vi.fn()
  const open = () => new QueueEditor({
    session, canBegin: () => true, onStart, loadImage: async () => 'blob:stored',
    encodeImage: async file => ({ type: 'image', data: 'YQ==', mediaType: 'image/png', name: file.name }),
  })
  const publish = (queueRevision: number, held: boolean) => { inbox.set({
    'next-turn': [original], 'next-step': [], queueRevision, ...(held ? { queueEdit: { itemId } } : {}),
  }) }
  return { open, view, updateQueue, publish, onStart, initial }
}

afterEach(() => { sessionStorage.clear(); vi.restoreAllMocks() })

describe('queued message editor', () => {
  it('accepts losslessly editable prompts and rejects offloaded images and non-user sources', () => {
    expect(canEditQueueRow(original)).toBe(true)
    expect(canEditQueueRow({ ...original, content: [{ type: 'image', attachment }] })).toBe(true)
    expect(canEditQueueRow({ ...original, content: [{ type: 'image', attachment, offloaded: true }] })).toBe(false)
    expect(canEditQueueRow({ ...original, source: { kind: 'system-prompt' } })).toBe(false)
    expect(canEditQueueRow({ ...original, content: [{ type: 'text', text: '  ' }] })).toBe(false)
  })

  it('waits for the begin projection and commits edited text with the original image indexes in order', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1, false)).toBe(false)
    expect(f.updateQueue).not.toHaveBeenCalled()
    expect(await editor.begin(itemId, 1, true)).toBe(true)
    expect(f.onStart).toHaveBeenCalledOnce()
    expect(editor.ownsComposer).toBe(true)
    expect(editor.view.getSnapshot()).toMatchObject({ canSettle: false, draft: { itemId } })
    editor.actions.commit()
    expect(f.updateQueue).toHaveBeenCalledOnce()

    f.publish(2, true)
    editor.actions.setText(0, 'changed')
    editor.actions.removeOriginal(3)
    editor.actions.commit()
    await vi.waitFor(() => { expect(f.updateQueue).toHaveBeenCalledTimes(2) })
    const begin = f.updateQueue.mock.calls[0]?.[1]
    if (begin?.kind !== 'beginEdit') throw new Error('Expected beginEdit')
    expect(f.updateQueue).toHaveBeenLastCalledWith(itemId, {
      kind: 'commitEdit', editId: begin.editId, content: [
        { type: 'text', text: 'changed' }, { type: 'queue-image', index: 1 }, { type: 'text', text: 'after' }, { type: 'text', text: '' },
      ],
    })
    await vi.waitFor(() => { expect(editor.view.getSnapshot().draft).toBeUndefined() })
    f.publish(5, false)
    expect(editor.view.getSnapshot()).toEqual({ busy: false, canSettle: false })
    expect(editor.ownsComposer).toBe(false)
    editor.dispose()
  })

  it('resumes a refresh with the same token and saved edits only after an explicit gesture', async () => {
    const f = fixture()
    const first = f.open()
    await first.begin(itemId, 1, true)
    f.publish(3, true)
    first.actions.setText(2, 'resumed after refresh')
    first.actions.removeOriginal(1)
    first.dispose()

    const refreshed = f.open()
    expect(refreshed.view.getSnapshot()).toMatchObject({ ownedItem: itemId })
    expect(refreshed.view.getSnapshot().draft).toBeUndefined()
    expect(f.updateQueue).toHaveBeenCalledOnce()
    await refreshed.begin(itemId, 3, true)
    expect(f.updateQueue.mock.calls[1]?.[1]).toEqual({ ...f.updateQueue.mock.calls[0]?.[1], expectedQueueRevision: 3 })
    expect(refreshed.view.getSnapshot().draft?.blocks).toEqual([
      { type: 'text', index: 0, text: 'before' }, { type: 'text', index: 2, text: 'resumed after refresh' },
      { type: 'image', index: 3, attachment }, { type: 'text', index: 4, text: '' },
    ])
    refreshed.actions.cancel()
    await vi.waitFor(() => { expect(f.updateQueue.mock.calls[2]?.[1].kind).toBe('cancelEdit') })
    refreshed.dispose()
  })

  it('keeps stale edits visible after another window restores the original and blocks every write', async () => {
    const f = fixture()
    const editor = f.open()
    await editor.begin(itemId, 1, true)
    f.publish(2, true)
    editor.actions.setText(2, 'keep this text')
    f.publish(3, false)
    expect(editor.view.getSnapshot()).toMatchObject({ error: 'stale', canSettle: false })
    expect(editor.view.getSnapshot().draft?.blocks).toContainEqual({ type: 'text', index: 2, text: 'keep this text' })
    editor.actions.commit()
    editor.actions.cancel()
    expect(f.updateQueue).toHaveBeenCalledOnce()
    editor.actions.dismiss()
    expect(editor.ownsComposer).toBe(false)
    editor.dispose()
  })

  it('does not dispatch after disconnect, preserves the draft, and requires an explicit send after reconnect', async () => {
    const f = fixture()
    const editor = f.open()
    await editor.begin(itemId, 1, true)
    f.publish(2, true)
    const { queueActionsAvailable: _available, queueRouteIdentity: _identity, ...offline } = f.initial
    f.view.set({ ...offline, historyAvailability: 'cached' })
    editor.actions.commit()
    f.view.set(f.initial)
    expect(f.updateQueue).toHaveBeenCalledOnce()
    expect(editor.view.getSnapshot().draft).toBeDefined()
    editor.actions.commit()
    await vi.waitFor(() => { expect(f.updateQueue.mock.calls[1]?.[1]?.kind).toBe('commitEdit') })
    editor.dispose()
  })

  it('checks an unknown send receipt after refresh and only reuses the existing token', async () => {
    const f = fixture()
    const editor = f.open()
    await editor.begin(itemId, 1, true)
    f.publish(2, true)
    f.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/queue-persistence-uncertain', 'Unknown', { itemId }),
    })
    editor.actions.commit()
    await vi.waitFor(() => { expect(editor.view.getSnapshot()).toMatchObject({ error: 'unknown', retryKind: 'commit' }) })
    editor.actions.cancel()
    expect(f.updateQueue).toHaveBeenCalledTimes(2)
    f.publish(5, false)
    editor.dispose()

    const reloaded = f.open()
    expect(reloaded.view.getSnapshot()).toMatchObject({ error: 'unknown', canCheckResult: true })
    expect(f.updateQueue).toHaveBeenCalledTimes(2)
    reloaded.actions.checkResult()
    const attempted = f.updateQueue.mock.calls[1]?.[1]
    if (attempted?.kind !== 'commitEdit') throw new Error('Expected a commit attempt')
    expect(f.updateQueue.mock.calls[2]).toEqual([itemId, { kind: 'commitEdit', editId: attempted.editId, content: [] }])
    await vi.waitFor(() => { expect(reloaded.view.getSnapshot()).toEqual({ busy: false, canSettle: false }) })
    reloaded.dispose()
  })

  it('retries an unknown cancellation with the same token after its hold disappears', async () => {
    const f = fixture()
    const editor = f.open()
    await editor.begin(itemId, 1, true)
    f.publish(2, true)
    editor.actions.setText(0, 'keep until receipt')
    f.updateQueue.mockRejectedValueOnce(new Error('Disconnected'))
    editor.actions.cancel()
    await vi.waitFor(() => { expect(editor.view.getSnapshot()).toMatchObject({ error: 'unknown', retryKind: 'cancel' }) })
    f.publish(5, false)
    expect(editor.view.getSnapshot().draft?.blocks[0]).toMatchObject({ text: 'keep until receipt' })
    editor.actions.commit()
    expect(f.updateQueue).toHaveBeenCalledTimes(2)
    editor.actions.checkResult()
    expect(f.updateQueue.mock.calls[2]).toEqual(f.updateQueue.mock.calls[1])
    await vi.waitFor(() => { expect(editor.view.getSnapshot()).toEqual({ busy: false, canSettle: false }) })
    editor.dispose()
  })

  it('never offers a previous route’s recoverable hold to a replacement Host', async () => {
    const f = fixture()
    const first = f.open()
    await first.begin(itemId, 1, true)
    f.publish(2, true)
    first.dispose()
    f.view.set({ ...f.initial, queueRouteIdentity: 'replaced' })
    const next = f.open()
    expect(next.view.getSnapshot()).toEqual({ busy: false, canSettle: false })
    expect(await next.begin(itemId, 2, true)).toBe(false)
    expect(f.updateQueue).toHaveBeenCalledOnce()
    next.dispose()
  })
})
