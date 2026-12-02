// @vitest-environment jsdom
/** The browser only transfers or sends a queued draft in response to an explicit gesture. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionFace, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { canEditQueueRow, QueueEditor } from '../src/client/queue/editor.ts'

const itemId = 'editable' as MessageId
const attachment = { attachmentId: 'test-image', mediaType: 'image/png', width: 1, height: 1, bytes: 32 } as ImageAttachmentRef
const original = {
  id: itemId, role: 'user', source: { kind: 'user' }, content: [
    { type: 'text', text: 'before' }, { type: 'image', attachment }, { type: 'text', text: 'after' },
    { type: 'image', attachment }, { type: 'text', text: '' },
  ],
} satisfies UserMessage

function fixture() {
  const inbox = createSnapshotStore<InboxState>({ 'next-turn': [original], 'next-step': [], queueRevision: 1 })
  const initial = {
    sessionId: 's-test' as SessionId, queueActionsAvailable: true as const, queueRouteIdentity: 'host-session',
    removed: false, running: true, openState: 'open', openError: null, pendingSubmissions: [],
    historyAvailability: 'confirmed', subagent: null, hasMore: false, historyWasPartial: false,
    historyLoadStatus: 'idle', loadingOlder: false, promptError: null, blank: false, lastAgentError: null,
    promptAttempted: false, awaitingFirstTurn: false,
  } satisfies SessionSnapshot
  const view = createSnapshotStore<SessionSnapshot>(initial)
  const updateQueue = vi.fn<SessionFace['updateQueue']>(async () => {
    inbox.set({ 'next-turn': [], 'next-step': [], queueRevision: 2 })
    return { ok: true, value: { accepted: true, queueRevision: 2, editContent: original.content } }
  })
  const prompt = vi.fn<SessionFace['prompt']>(async () => ({ ok: true, value: { accepted: true } }))
  const session = {
    sessionId: initial.sessionId, projections: { faceOf: () => inbox },
    subscribe: (listener: () => void) => view.subscribe(listener), getSnapshot: () => view.getSnapshot(),
    canUpdateQueue: () => view.getSnapshot().queueActionsAvailable === true,
    updateQueue, prompt,
    readAttachment: async (ref: ImageAttachmentRef) => ({ ok: true as const, value: { attachment: ref, data: Uint8Array.of(97) } }),
    beginSubmission: (input: Parameters<SessionFace['beginSubmission']>[0]) => ({ requestId: input.requestId!, abandon: () => {} }),
  } satisfies ConstructorParameters<typeof QueueEditor>[0]['session']
  const onStart = vi.fn()
  const allowed = { transfer: true, prompt: true }
  const turn = { active: 10 as SessionSeq | undefined }
  const files = new Map<string, readonly File[]>()
  const open = () => new QueueEditor({
    session, canBegin: () => true, onStart, loadImage: async () => 'blob:stored',
    canTransfer: () => allowed.transfer, canPrompt: () => allowed.prompt, activeTurn: () => turn.active,
    encodeImage: async file => ({ type: 'image', data: 'Yg==', mediaType: 'image/png', name: file.name }),
    imageStorage: {
      read: async id => files.get(id), write: async (id, value) => { files.set(id, value) }, clear: async (id) => { files.delete(id) },
    },
  })
  return { open, view, updateQueue, prompt, onStart, initial, allowed, turn }
}

afterEach(() => { sessionStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('queued message editor', () => {
  it('accepts losslessly editable prompts and rejects offloaded images', () => {
    expect(canEditQueueRow(original)).toBe(true)
    expect(canEditQueueRow({ ...original, content: [{ type: 'image', attachment }] })).toBe(true)
    expect(canEditQueueRow({ ...original, content: [{ type: 'image', attachment, offloaded: true }] })).toBe(false)
    expect(canEditQueueRow({ ...original, content: [{ type: 'text', text: '  ' }] })).toBe(false)
  })

  it('requires both permissions and confirmation before extracting a queued prompt', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1, false)).toBe(false)
    f.allowed.prompt = false
    expect(await editor.begin(itemId, 1, true)).toBe(false)
    f.allowed.prompt = true
    f.allowed.transfer = false
    expect(await editor.begin(itemId, 1, true)).toBe(false)
    expect(f.updateQueue).not.toHaveBeenCalled()
    f.allowed.transfer = true
    expect(await editor.begin(itemId, 1, true)).toBe(true)
    const action = f.updateQueue.mock.calls[0]?.[1]
    expect(action?.kind).toBe('transferEdit')
    expect(editor.ownsComposer).toBe(true)
    expect(f.prompt).not.toHaveBeenCalled()
    editor.actions.discard()
    expect(editor.ownsComposer).toBe(false)
    expect(f.updateQueue).toHaveBeenCalledOnce()
    editor.dispose()
  })

  it('sends ordered edited text and original image bytes as an ordinary Follow-up', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1, true)).toBe(true)
    editor.actions.setText(0, 'changed')
    editor.actions.removeOriginal(3)
    editor.actions.send()
    await vi.waitFor(() => { expect(editor.ownsComposer).toBe(false) })
    const [content, mode, , id, turn, , delivery] = f.prompt.mock.calls[0] ?? []
    expect(content).toEqual([
      { type: 'text', text: 'changed' }, { type: 'image', mediaType: 'image/png', data: 'YQ==' },
      { type: 'text', text: 'after' }, { type: 'text', text: '' },
    ])
    expect([mode, turn, delivery]).toEqual(['queue', undefined, 'send'])
    expect(id).toBeTruthy()
    editor.dispose()
  })

  it('explicitly recovers an unknown extraction with the original token and revision', async () => {
    const f = fixture()
    f.updateQueue.mockRejectedValueOnce(new Error('Lost transport'))
    const first = f.open()
    await first.begin(itemId, 1, true)
    first.dispose()
    const refreshed = f.open()
    expect(refreshed.view.getSnapshot().recovery).toBe('transfer')
    expect(f.updateQueue).toHaveBeenCalledOnce()
    refreshed.actions.recover()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().draft).toBeDefined() })
    expect(f.updateQueue.mock.calls[1]?.[1]).toEqual({ ...f.updateQueue.mock.calls[0]?.[1], receiptOnly: true })
    expect(f.prompt).not.toHaveBeenCalled()
    refreshed.dispose()
  })

  it('recovers a transferred draft using receipt-only lookup and retains edited text and picked images', async () => {
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:preview', revokeObjectURL: () => {} })
    const f = fixture()
    const first = f.open()
    await first.begin(itemId, 1, true)
    first.actions.setText(2, 'kept')
    first.actions.addImages([new File(['b'], 'added.png', { type: 'image/png' })])
    await vi.waitFor(() => { expect(first.view.getSnapshot().draft?.images).toHaveLength(1) })
    first.dispose()
    const refreshed = f.open()
    expect(refreshed.view.getSnapshot().recovery).toBe('draft')
    refreshed.actions.recover()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().draft?.images).toHaveLength(1) })
    expect(f.updateQueue.mock.calls[1]?.[1]).toEqual({ ...f.updateQueue.mock.calls[0]?.[1], receiptOnly: true })
    refreshed.actions.send()
    await vi.waitFor(() => { expect(refreshed.ownsComposer).toBe(false) })
    expect(f.prompt.mock.calls[0]?.[0]).toContainEqual({ type: 'text', text: 'kept' })
    expect(f.prompt.mock.calls[0]?.[0].at(-1)).toEqual({ type: 'image', mediaType: 'image/png', data: 'Yg==', name: 'added.png' })
    refreshed.dispose()
  })

  it('does not auto-send after reconnect and retries Steer only with the original request and turn', async () => {
    const f = fixture()
    const editor = f.open()
    await editor.begin(itemId, 1, true)
    f.prompt.mockRejectedValueOnce(new Error('Lost reply'))
    editor.actions.send('steer')
    await vi.waitFor(() => { expect(editor.view.getSnapshot()).toMatchObject({ delivery: 'unknown', busy: false }) })
    f.view.set({ ...f.initial, historyAvailability: 'cached' })
    editor.actions.send('queue')
    f.turn.active = 20 as SessionSeq
    f.view.set(f.initial)
    expect(f.prompt).toHaveBeenCalledOnce()
    editor.actions.send('queue')
    await vi.waitFor(() => { expect(editor.ownsComposer).toBe(false) })
    expect(f.prompt.mock.calls[1]).toEqual(f.prompt.mock.calls[0])
    expect(f.prompt.mock.calls[0]?.slice(4)).toEqual([{ startSeq: 10 }, undefined, 'send'])
    editor.dispose()
  })

  it('checks a possibly accepted send after reload without admitting an empty prompt', async () => {
    const f = fixture()
    const first = f.open()
    await first.begin(itemId, 1, true)
    f.prompt.mockRejectedValueOnce(new Error('Lost reply'))
    first.actions.send()
    await vi.waitFor(() => { expect(first.view.getSnapshot()).toMatchObject({ delivery: 'unknown', busy: false }) })
    first.dispose()
    const refreshed = f.open()
    expect(f.prompt).toHaveBeenCalledOnce()
    refreshed.actions.checkResult()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().recovery).toBeUndefined() })
    expect(f.prompt.mock.calls[1]).toEqual([[], 'queue', undefined, f.prompt.mock.calls[0]?.[3], undefined, undefined, 'check'])
    refreshed.dispose()
  })

  it('preserves a saved draft when receipt-only recovery finds no transfer in the Session', async () => {
    const f = fixture()
    const first = f.open()
    await first.begin(itemId, 1, true)
    first.dispose()
    f.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/queue-item-not-found', 'Missing transfer', { itemId }),
    })
    const refreshed = f.open()
    refreshed.actions.recover()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot()).toMatchObject({ recovery: 'draft', error: 'begin', busy: false }) })
    expect(f.prompt).not.toHaveBeenCalled()
    refreshed.dispose()
  })
})
