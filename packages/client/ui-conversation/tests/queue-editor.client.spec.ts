// @vitest-environment jsdom
/** A queued message reaches the ordinary composer only through an explicit gesture and keeps the queue protocol. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionFace, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { canEditQueueRow, QueueEditor } from '../src/client/queue/editor.ts'
import { queueEditImages } from '../src/client/queue/edit-images.ts'
import type { DraftQuote } from '../src/client/contract/draft-editor.ts'
import type { DraftAttachmentId } from '../src/client/contract/input.ts'

const itemId = 'editable' as MessageId
const attachment = { attachmentId: 'test-image', mediaType: 'image/png', width: 1, height: 1, bytes: 32 } as ImageAttachmentRef
const original = {
  id: itemId, role: 'user', source: { kind: 'user' }, content: [
    { type: 'text', text: 'before' }, { type: 'image', attachment }, { type: 'text', text: 'after' },
    { type: 'image', attachment }, { type: 'text', text: '' },
  ],
} satisfies UserMessage

const DOCUMENT = 'before\nafter\n'
const KEY = 'dsh.queue-edit.v3:s-test'

/** Wait for the recovery record to persist the given picked-image count. */
async function settled(picked: number): Promise<void> {
  await vi.waitFor(() => {
    const raw = sessionStorage.getItem(KEY)
    if (raw === null) throw new Error('no recovery record')
    const record = JSON.parse(raw) as { picked?: number; imageRevision?: string }
    if (record.picked !== picked || (picked > 0) !== (record.imageRevision !== undefined)) throw new Error('record not settled')
  })
}

function fixture(message: UserMessage = original) {
  const inbox = createSnapshotStore<InboxState>({ 'next-turn': [message], 'next-step': [], queueRevision: 1 })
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
    return { ok: true, value: { accepted: true, queueRevision: 2, editContent: message.content } }
  })
  const prompt = vi.fn<SessionFace['prompt']>(async () => ({ ok: true, value: { accepted: true } }))
  const session = {
    sessionId: initial.sessionId, projections: { faceOf: () => inbox },
    subscribe: (listener: () => void) => view.subscribe(listener), getSnapshot: () => view.getSnapshot(),
    canUpdateQueue: () => view.getSnapshot().queueActionsAvailable === true,
    updateQueue, prompt,
    readAttachment: async (ref: ImageAttachmentRef) => ({ ok: true as const, value: { attachment: ref, data: Uint8Array.of(97) } }),
    beginSubmission: vi.fn((input: Parameters<SessionFace['beginSubmission']>[0]) => ({ requestId: input.requestId!, abandon: () => {} })),
  } satisfies ConstructorParameters<typeof QueueEditor>[0]['session']
  const onStart = vi.fn()
  const allowed = { transfer: true, prompt: true }
  const turn = { active: 10 as SessionSeq | undefined }
  const files = new Map<string, readonly File[]>()
  // The resident composer this edit adopts into.
  const composer = { text: '', quotes: undefined as readonly DraftQuote[] | undefined, images: [] as { id: DraftAttachmentId; file: File }[] }
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of listeners) listener() }
  const released: DraftAttachmentId[][] = []
  /** Rail ids whose upload settled; anything else still uploads. */
  const ready = new Set<string>()
  const write = vi.fn(async (id: string, value: readonly File[]) => { files.set(id, value) })
  const open = () => new QueueEditor({
    session, canBegin: () => true, onStart,
    canTransfer: () => allowed.transfer, canPrompt: () => allowed.prompt, activeTurn: () => turn.active,
    // The ordinary draft-attachment serialization: images encode, files cite receipts.
    serializeAttachments: async ids => ids.map(id => ready.has(id)
      ? { type: 'file' as const, receiptId: `receipt-${id}` }
      : (() => { throw new Error('conversation.serializeDraftAttachments: one or more files have not finished uploading') })()),
    adopt: (draft) => {
      const displaced = composer.images.map(image => image.id)
      composer.text = draft.text
      composer.quotes = draft.quotes
      composer.images = [...draft.images.map((image, index) => ({
        id: `adopted-${String(index)}` as DraftAttachmentId, file: image.file,
      })), ...draft.picked.map((file, index) => ({
        id: `picked-${String(index)}` as DraftAttachmentId, file,
      }))]
      notify()
      // The row's own images and the restored picks are both seated, by origin.
      const ids = composer.images.map(image => image.id)
      return { adopted: ids.slice(0, draft.images.length), restored: ids.slice(draft.images.length), displaced }
    },
    release: (ids) => { released.push([...ids]) },
    vacate: (ids) => { released.push([...ids]); composer.text = ''; composer.images = [] },
    composer: () => ({
      text: composer.text,
      ...composer.quotes === undefined ? {} : { quotes: composer.quotes },
      attachmentIds: composer.images.map(image => image.id),
      images: composer.images,
    }),
    observe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    imageStorage: {
      read: async id => files.get(id), write, clear: async (id) => { files.delete(id) },
    },
  })
  return {
    open, write, view, beginSubmission: session.beginSubmission, updateQueue, prompt, onStart, initial,
    allowed, turn, composer, notify, released, files, ready,
  }
}

afterEach(() => { sessionStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('queue edit image storage', () => {
  it('preserves the browser failure when IndexedDB refuses to open', async () => {
    const error = new DOMException('Storage disabled', 'SecurityError')
    const request = { error, onerror: () => {} }
    vi.stubGlobal('indexedDB', { open: () => request })
    const reading = queueEditImages.read('revision')
    request.onerror()
    await expect(reading).rejects.toMatchObject({
      name: 'ConversationError', code: 'CONVERSATION_IMAGE_STORAGE_UNAVAILABLE', cause: error,
    })
  })

  it('keeps the same storage failure code if the browser denies access synchronously', async () => {
    const error = new DOMException('Storage disabled', 'SecurityError')
    vi.stubGlobal('indexedDB', { open: () => { throw error } })
    await expect(queueEditImages.read('revision')).rejects.toMatchObject({
      name: 'ConversationError', code: 'CONVERSATION_IMAGE_STORAGE_UNAVAILABLE', cause: error,
    })
  })

  it('reports an aborted write with its cause and closes the database', async () => {
    const error = new DOMException('Storage full', 'QuotaExceededError')
    const close = vi.fn()
    const transaction = {
      error, onabort: () => {},
      objectStore: () => ({ put: () => { queueMicrotask(() => { transaction.onabort() }) } }),
    }
    const request = { result: { close, transaction: () => transaction }, onsuccess: () => {} }
    vi.stubGlobal('indexedDB', { open: () => request })
    const writing = queueEditImages.write('revision', [new File(['data'], 'picked.png')])
    request.onsuccess()
    await expect(writing).rejects.toMatchObject({
      name: 'ConversationError', code: 'CONVERSATION_IMAGE_TRANSACTION_FAILED', cause: error,
    })
    expect(close).toHaveBeenCalledOnce()
  })
})

describe('queued message editor', () => {
  it('accepts losslessly editable prompts and rejects attachments it cannot resend', () => {
    expect(canEditQueueRow(original)).toBe(true)
    expect(canEditQueueRow({ ...original, content: [{ type: 'image', attachment }] })).toBe(true)
    expect(canEditQueueRow({ ...original, content: [{ type: 'image', attachment, offloaded: true }] })).toBe(false)
    // A stored generic file has no client read path and no surviving receipt.
    expect(canEditQueueRow({ ...original, content: [{ type: 'file', attachment: {
      attachmentId: AttachmentId('stored'), name: 'report.pdf', bytes: 9,
    } }] })).toBe(false)
    expect(canEditQueueRow({ ...original, content: [{ type: 'text', text: '  ' }] })).toBe(false)
  })

  it('adopts the transferred content into the composer and discards the draft that was there', async () => {
    const f = fixture()
    f.composer.text = 'The draft that must be discarded'
    f.composer.images = [{ id: 'old-image' as DraftAttachmentId, file: new File(['x'], 'old.png') }]
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(true)
    const action = f.updateQueue.mock.calls[0]?.[1]
    expect(action?.kind).toBe('transferEdit')
    // The adopted document is the original text blocks, and both original images are in the rail.
    expect(f.composer.text).toBe(DOCUMENT)
    expect(f.composer.images).toHaveLength(2)
    // The replaced draft's attachments are released, not retained beside the adoption.
    expect(f.released).toEqual([['old-image']])
    expect(editor.ownsComposer).toBe(true)
    expect(f.prompt).not.toHaveBeenCalled()
    editor.dispose()
  })

  it('requires both permissions before extracting a queued prompt', async () => {
    const f = fixture()
    const editor = f.open()
    f.allowed.prompt = false
    expect(await editor.begin(itemId, 1)).toBe(false)
    f.allowed.prompt = true
    f.allowed.transfer = false
    expect(await editor.begin(itemId, 1)).toBe(false)
    expect(f.updateQueue).not.toHaveBeenCalled()
    editor.dispose()
  })

  it.each(['unchanged', 'plain', 'shifted'])('tracks explicit quotes through edit recovery and steer (%s)', async (edit) => {
    const shell = '🙂\n> continuation'
    const markdown = '> first\n> second'
    const content = [
      { type: 'text' as const, text: shell },
      { type: 'text' as const, text: markdown, quoteRanges: [{ start: 0, end: markdown.length }] },
    ]
    const f = fixture({ ...original, content })
    const first = f.open()
    expect(await first.begin(itemId, 1)).toBe(true)
    const quote = { offset: shell.length + 1, length: markdown.length, text: 'first\nsecond' }
    expect(f.composer.quotes).toEqual([quote])
    if (edit === 'plain') f.composer.quotes = undefined
    if (edit === 'shifted') {
      f.composer.text = 'a' + markdown
      f.composer.quotes = [{ ...quote, offset: 1 }]
    }
    f.notify()
    const saved = f.composer.quotes
    first.dispose()
    f.composer.text = ''
    f.composer.quotes = undefined
    const refreshed = f.open()
    refreshed.actions.recover()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().active).toBe(true) })
    expect(f.composer.quotes).toEqual(saved)
    refreshed.actions.send('steer')
    await vi.waitFor(() => { expect(refreshed.ownsComposer).toBe(false) })
    const prefix = edit === 'shifted' ? 'a\n\n' : shell + '\n'
    const text = prefix + markdown
    const prompt = edit === 'plain' ? { text } : { text, quoteRanges: [{ start: prefix.length, end: text.length }] }
    expect(f.prompt.mock.calls[0]?.[0]).toStrictEqual(edit === 'unchanged' ? content : [{ type: 'text', ...prompt }])
    expect(f.beginSubmission).toHaveBeenCalledWith(expect.objectContaining({ mode: 'steer', ...prompt }))
    if (edit === 'plain') expect(f.beginSubmission.mock.calls[0]?.[0]).not.toHaveProperty('quoteRanges')
    refreshed.dispose()
  })

  it('delivers an untouched transfer with its original blocks, repeats, and empty text', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(true)
    editor.actions.send()
    await vi.waitFor(() => { expect(editor.ownsComposer).toBe(false) })
    const [content, mode, , id, turn, , delivery] = f.prompt.mock.calls[0] ?? []
    expect(content).toEqual([
      { type: 'text', text: 'before' }, { type: 'image', mediaType: 'image/png', data: 'YQ==' },
      { type: 'text', text: 'after' }, { type: 'image', mediaType: 'image/png', data: 'YQ==' },
      { type: 'text', text: '' },
    ])
    expect([mode, turn, delivery]).toEqual(['queue', undefined, 'send'])
    expect(id).toBeTruthy()
    editor.dispose()
  })

  it('delivers an edited draft as native ordering: surviving originals, new images, then text', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(true)
    f.composer.text = 'rewritten'
    // The user dropped one of the two original images and picked a new one.
    f.composer.images = [f.composer.images[0]!, { id: 'new' as DraftAttachmentId, file: new File(['b'], 'new.png', { type: 'image/png' }) }]
    f.ready.add('new')
    f.notify()
    editor.actions.send()
    await vi.waitFor(() => { expect(editor.ownsComposer).toBe(false) })
    expect(f.prompt.mock.calls[0]?.[0]).toEqual([
      { type: 'image', mediaType: 'image/png', data: 'YQ==' },
      { type: 'file', receiptId: 'receipt-new' },
      { type: 'text', text: 'rewritten' },
    ])
    editor.dispose()
  })

  it('explicitly recovers an unknown extraction with the original token and revision', async () => {
    const f = fixture()
    f.updateQueue.mockRejectedValueOnce(new Error('Lost transport'))
    const first = f.open()
    await first.begin(itemId, 1)
    first.dispose()
    const refreshed = f.open()
    expect(refreshed.view.getSnapshot().recovery).toBe('transfer')
    expect(f.updateQueue).toHaveBeenCalledOnce()
    refreshed.actions.recover()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().active).toBe(true) })
    expect(f.updateQueue.mock.calls[1]?.[1]).toEqual({ ...f.updateQueue.mock.calls[0]?.[1], receiptOnly: true })
    expect(f.prompt).not.toHaveBeenCalled()
    refreshed.dispose()
  })

  it('restores the user\'s edits and picked images after a reload', async () => {
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:preview', revokeObjectURL: () => {} })
    const f = fixture()
    const first = f.open()
    await first.begin(itemId, 1)
    f.composer.text = 'kept'
    f.composer.images = [...f.composer.images, { id: 'new' as DraftAttachmentId, file: new File(['b'], 'added.png', { type: 'image/png' }) }]
    f.notify()
    await settled(1)
    first.dispose()
    const refreshed = f.open()
    expect(refreshed.view.getSnapshot().recovery).toBe('draft')
    refreshed.actions.recover()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().active).toBe(true) })
    expect(f.updateQueue.mock.calls[1]?.[1]).toEqual({ ...f.updateQueue.mock.calls[0]?.[1], receiptOnly: true })
    expect(f.composer.text).toBe('kept')
    expect(f.composer.images).toHaveLength(3)
    refreshed.dispose()
  })

  it('keeps typing while a picked image is saving and never restores an image removed later', async () => {
    const f = fixture()
    const editor = f.open()
    await editor.begin(itemId, 1)
    const image = new File(['image'], 'keep.png', { type: 'image/png' })
    f.composer.images.push({ id: 'picked' as DraftAttachmentId, file: image })
    f.notify()
    f.composer.text = 'latest'
    f.notify()
    await f.write.mock.results[0]!.value
    expect(JSON.parse(sessionStorage.getItem(KEY)!)).toMatchObject({ text: 'latest', picked: 1 })
    expect(f.files.size).toBe(1)
    f.composer.images.pop()
    f.notify()
    expect(JSON.parse(sessionStorage.getItem(KEY)!)).toMatchObject({ text: 'latest', picked: 0 })
    expect(f.files.size).toBe(0)
    editor.dispose()
  })

  it.each(['replace', 'remove'])('ignores a late image write after %s', async (action) => {
    const f = fixture()
    const editor = f.open()
    await editor.begin(itemId, 1)
    const ready = Promise.withResolvers<undefined>()
    f.write.mockImplementationOnce(async (id, files) => { await ready.promise; f.files.set(id, files) })
    const picked = (id: string) => ({ id: id as DraftAttachmentId, file: new File([id], id, { type: 'image/png' }) })
    f.composer.images.push(picked('old'))
    f.notify()
    f.composer.images.pop()
    if (action === 'replace') f.composer.images.push(picked('new'))
    f.notify()
    ready.resolve(undefined)
    await f.write.mock.results[0]!.value
    expect([...f.files.values()].flat().map(file => file.name)).toEqual(action === 'replace' ? ['new'] : [])
    expect(JSON.parse(sessionStorage.getItem(KEY)!)).toMatchObject({ picked: action === 'replace' ? 1 : 0 })
    editor.dispose()
  })

  it('refuses delivery when the reload could not restore the picked images', async () => {
    const f = fixture()
    const first = f.open()
    await first.begin(itemId, 1)
    f.composer.images = [...f.composer.images, { id: 'new' as DraftAttachmentId, file: new File(['b'], 'added.png') }]
    f.notify()
    await settled(1)
    first.dispose()
    // The images record is gone while its intent still expects one picked image.
    f.files.clear()
    const refreshed = f.open()
    refreshed.actions.recover()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().lostImages).toBe(true) })
    expect(refreshed.view.getSnapshot().canSend).toBe(false)
    refreshed.actions.dismissMissingImages()
    expect(refreshed.view.getSnapshot().lostImages).toBe(false)
    refreshed.dispose()
  })

  it('does not auto-send after reconnect and retries Steer only with the original request and turn', async () => {
    const f = fixture()
    const editor = f.open()
    await editor.begin(itemId, 1)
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
    await first.begin(itemId, 1)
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

  it('keeps a saved edit when receipt-only recovery finds no transfer in the Session', async () => {
    const f = fixture()
    const first = f.open()
    await first.begin(itemId, 1)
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

  it('leaves the composer empty on discard and never restores the dropped draft', async () => {
    const f = fixture()
    f.composer.text = 'The draft that must be discarded'
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(true)
    expect(f.composer.text).toBe(DOCUMENT)
    editor.actions.discard()
    expect(editor.ownsComposer).toBe(false)
    expect(f.composer.text).toBe('')
    expect(f.composer.images).toHaveLength(0)
    // The dropped draft is gone from storage as well, so a reload cannot revive it.
    expect(sessionStorage.getItem(KEY)).toBeNull()
    editor.dispose()
  })

  it('leaves the composer empty after a confirmed send', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(true)
    editor.actions.send()
    await vi.waitFor(() => { expect(editor.ownsComposer).toBe(false) })
    expect(f.composer.text).toBe('')
    expect(f.composer.images).toHaveLength(0)
    expect(sessionStorage.getItem(KEY)).toBeNull()
    editor.dispose()
  })

  it('refuses delivery when the queue route changed and never degrades into an ordinary prompt', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(true)
    // The verified route identity changed under the held edit, as a relay switch does.
    f.view.set({ ...f.initial, queueRouteIdentity: 'other-host-session' })
    editor.actions.send()
    await vi.waitFor(() => { expect(editor.view.getSnapshot().canSend).toBe(false) })
    expect(f.prompt).not.toHaveBeenCalled()
    // The document stays held by the queue edit, so no ordinary sink can claim it.
    expect(editor.ownsComposer).toBe(true)
    expect(f.composer.text).toBe(DOCUMENT)
    expect(sessionStorage.getItem(KEY)).not.toBeNull()
    editor.dispose()
  })

  it('does not take the composer\'s submission gesture while a recovery is in flight', async () => {
    const f = fixture()
    const first = f.open()
    await first.begin(itemId, 1)
    first.dispose()
    // A saved edit awaiting an explicit gesture, with the retry now resolving.
    let release: (() => void) | undefined
    f.updateQueue.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => { resolve({ ok: true, value: { accepted: true, queueRevision: 2, editContent: original.content } }) }
    }))
    // A reload starts with an empty composer: the saved edit is only a record.
    f.composer.text = ''
    f.composer.images = []
    const refreshed = f.open()
    expect(refreshed.view.getSnapshot().recovery).toBe('draft')
    refreshed.actions.recover()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().busy).toBe(true) })
    // While the retry resolves nothing of the edit occupies the composer, so an
    // ordinary draft typed now keeps the composer's own submission gesture.
    expect(refreshed.ownsComposer).toBe(false)
    expect(f.composer.text).toBe('')
    release?.()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().active).toBe(true) })
    // Once adopted, the edit owns the gesture again.
    expect(refreshed.ownsComposer).toBe(true)
    refreshed.dispose()
  })

  it('delivers a generic file picked during the edit instead of dropping it', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(true)
    // A regular file picked into the native rail, uploaded and ready.
    f.composer.images = [...f.composer.images, { id: 'report' as DraftAttachmentId, file: new File(['pdf'], 'report.pdf') }]
    f.ready.add('report')
    f.notify()
    editor.actions.send()
    await vi.waitFor(() => { expect(editor.ownsComposer).toBe(false) })
    expect(f.prompt.mock.calls[0]?.[0]).toEqual([
      { type: 'image', mediaType: 'image/png', data: 'YQ==' },
      { type: 'image', mediaType: 'image/png', data: 'YQ==' },
      { type: 'file', receiptId: 'receipt-report' },
      { type: 'text', text: DOCUMENT },
    ])
  })

  it('refuses to deliver while a picked file upload has not settled', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(true)
    // The upload of this file is still in flight, so it has no receipt yet.
    f.composer.images = [...f.composer.images, { id: 'pending' as DraftAttachmentId, file: new File(['x'], 'pending.pdf') }]
    f.notify()
    editor.actions.send()
    await vi.waitFor(() => { expect(editor.view.getSnapshot().busy).toBe(false) })
    expect(f.prompt).not.toHaveBeenCalled()
    // The edit keeps its document so the user can finish or retry the upload.
    expect(editor.ownsComposer).toBe(true)
    expect(f.composer.images).toHaveLength(3)
    editor.dispose()
  })

  it('delivers restored picked images after a reload alongside the originals', async () => {
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:preview', revokeObjectURL: () => {} })
    const f = fixture()
    const first = f.open()
    expect(await first.begin(itemId, 1)).toBe(true)
    // Add an image while editing, with its upload settled.
    f.composer.images = [...f.composer.images, { id: 'added' as DraftAttachmentId, file: new File(['b'], 'added.png', { type: 'image/png' } ) }]
    f.ready.add('added')
    f.notify()
    await settled(1)
    first.dispose()
    // A reload starts empty; the edit is only a record plus its stored images.
    f.composer.text = ''
    f.composer.images = []
    const refreshed = f.open()
    expect(refreshed.view.getSnapshot().recovery).toBe('draft')
    refreshed.actions.recover()
    await vi.waitFor(() => { expect(refreshed.view.getSnapshot().active).toBe(true) })
    // Both the original images and the restored pick sit in the rail.
    expect(f.composer.images).toHaveLength(3)
    // The restored pick keeps a rail id its upload never registered, so mark it ready.
    const restoredId = f.composer.images.at(-1)!.id
    f.ready.add(restoredId)
    f.composer.text = 'Edited'
    f.notify()
    refreshed.actions.send()
    await vi.waitFor(() => { expect(refreshed.ownsComposer).toBe(false) })
    // The restored image is delivered, not silently excluded as an adopted original.
    expect(f.prompt.mock.calls[0]?.[0]).toEqual([
      { type: 'image', mediaType: 'image/png', data: 'YQ==' },
      { type: 'image', mediaType: 'image/png', data: 'YQ==' },
      { type: 'file', receiptId: `receipt-${restoredId}` },
      { type: 'text', text: 'Edited' },
    ])
    // The stored image record is cleared once the edit ends, and the reload did
    // not mint a second record for the same restored images.
    await vi.waitFor(() => { expect([...f.files.keys()]).toEqual([]) })
  })

  it('does not deliver when the transfer receipt is missing', async () => {
    const f = fixture()
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(true)
    // The Host no longer holds the token: the row's fate is unknown.
    f.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/queue-edit-receipt-not-found', 'No transfer', { itemId }),
    })
    editor.actions.send()
    await vi.waitFor(() => { expect(editor.view.getSnapshot().busy).toBe(false) })
    // Nothing may be admitted while the queue row's fate is unknown.
    expect(f.prompt).not.toHaveBeenCalled()
    expect(editor.view.getSnapshot().error).toBe('transfer-missing')
    // The document stays, so the edit can be retried or discarded explicitly.
    expect(editor.ownsComposer).toBe(true)
    editor.dispose()
  })

  it('keeps the ordinary draft when the transfer fails, releasing only the new images', async () => {
    const f = fixture()
    f.composer.text = 'Ordinary draft to keep'
    f.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/queue-unsupported', 'Unsupported', {}),
    })
    const editor = f.open()
    expect(await editor.begin(itemId, 1)).toBe(false)
    expect(f.composer.text).toBe('Ordinary draft to keep')
    expect(f.released).toHaveLength(0)
    expect(editor.ownsComposer).toBe(false)
    editor.dispose()
  })
})
