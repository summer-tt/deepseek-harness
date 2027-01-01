// @vitest-environment jsdom
import { randomUUID, webcrypto } from 'node:crypto'
import type { MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  SessionDraftBlobRequest as BlobRequest, SessionDraftBlobValue, SessionDraftValue as Frame, SessionWriteDraftRequest as Write,
  SessionHistoryRoute, SessionRequestId,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FileUploadValue } from '@deepseek-ai/dsh-client-file-upload/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate, RemoteError, SlotTestRuntime, StaticRemoteAccess } from '@deepseek-ai/dsh-client-test-runtime'
import { InputTriggerService } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { formatSessionIdentityMention, formatSessionReferenceMention } from '@deepseek-ai/dsh-session-reference/grammar'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DraftReference, DraftSnapshot } from '../src/client/contract/draft-editor.ts'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { zh } from '../src/client/locales.ts'
import { queueEditImages } from '../src/client/queue/edit-images.ts'
import { ConversationController } from '../src/client/service.ts'

// jsdom has no IndexedDB; conflict backups must succeed without installing a global fake
// that would also intercept the native file cache used by queue edit images.
vi.mock('../src/client/input/draft-history.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/input/draft-history.ts')>()
  return {
    ...actual,
    saveDraftHistory: vi.fn(async () => {}),
    listDraftHistory: vi.fn(async () => []),
    readDraftHistory: vi.fn(async () => undefined),
  }
})

interface Attachment {
  key: string
  blobId: string
  name: string
  type: string
  size: number
  loaded: number
}
function documentOf(input: string | DraftSnapshot, attachments: Attachment[] = []) {
  const draft = typeof input === 'string' ? { text: input, references: [] } : input
  return draft.text || attachments.length ? JSON.stringify({ draft, attachments }) : ''
}
interface StoredDocument { draft: DraftSnapshot; attachments: Attachment[]; configured?: boolean }
function contents(frame: Write): StoredDocument {
  return frame.document ? JSON.parse(frame.document) as StoredDocument : { draft: { text: '', references: [] }, attachments: [] }
}

/** Independent peer snapshots, including delayed and duplicated frames. No local echo from the fixture. */
function host(text = '', attachments: Attachment[] = [], sessionId = `shared-${randomUUID()}` as SessionId, omitGeneration = false) {
  const generation = randomUUID()
  let current: Frame = {
    sessionId, ...(omitGeneration ? {} : { generation }), version: 4, document: documentOf(text, attachments),
    summary: text, attachmentCount: attachments.length, updatedAt: 1000, viewers: 2,
  }
  const listeners = new Set<(value: Frame) => void>()
  const emit = (frame: Frame) => { for (const listener of listeners) listener(frame) }
  const advance = (patch: Partial<Frame>) => {
    current = { ...current, version: current.version + 1, updatedAt: current.updatedAt + 1, ...patch }
    return current
  }
  type Result = { ok: true; value: Frame } | { ok: false; error: { code: string } }
  const readDraft = vi.fn(async (): Promise<Result> => ({ ok: true, value: current }))
  const writeDraft = vi.fn(async (request: Write): Promise<Result> => {
    if (request.version === current.version && request.sessionId === sessionId) {
      const { document, summary, attachmentCount } = request
      advance({ document, summary, attachmentCount })
    }
    return { ok: true as const, value: current }
  })
  const followDraft = vi.fn(async function* (_request: { sessionId: SessionId }, signal: AbortSignal) {
    const queue: Frame[] = []
    let wake = Promise.withResolvers<undefined>()
    const stop = () => { wake.resolve(undefined) }
    const push = (frame: Frame) => { queue.push(frame); stop() }
    listeners.add(push)
    signal.addEventListener('abort', stop)
    try {
      yield current
      while (!signal.aborted) {
        if (!queue.length) await wake.promise
        wake = Promise.withResolvers<undefined>()
        while (queue.length && !signal.aborted) yield queue.shift()!
      }
    } finally {
      listeners.delete(push)
      signal.removeEventListener('abort', stop)
    }
  })
  type BlobResult = { ok: true; value: SessionDraftBlobValue } | { ok: false; error: { code: string } }
  const draftBlob = vi.fn(async (request: BlobRequest): Promise<BlobResult> => ({ ok: true as const, value: {
    blobId: request.blobId, offset: request.offset + atob(request.data ?? '').length, total: request.total ?? 3,
    ...(request.data === undefined ? { data: 'AQID' } : {}),
  } }))
  return { sessionId, generation, rpc: { readDraft, writeDraft, followDraft, draftBlob }, emit, advance,
    get current() { return current }, get readers() { return listeners.size } }
}

interface OwnerlessConnection {
  inactive?: boolean
  denied?: 'session/prompt' | 'session/follow'
  loading?: boolean
  history?: 'cached' | 'unavailable' | 'absent'
}

async function client(peer: ReturnType<typeof host>, blank = true, origin?: 'side' | 'subagent' | 'unlisted',
  connection?: OwnerlessConnection) {
  const runtime = await SlotTestRuntime.create()
  const id = peer.sessionId
  runtime.fileUpload.upload = vi.fn(async () => ({ ok: true as const, value: {
    receiptId: brandString<FileUploadValue['receiptId']>('local-file'),
    file: { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'notes.txt', bytes: 3 },
  } }))
  runtime.fileUpload.uploadImage = vi.fn(async () => ({ ok: true as const, value: {
    receiptId: brandString<FileUploadValue['receiptId']>('local-image'),
    image: { attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 3, width: 1, height: 1 },
  } }))
  const prompt = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, value: { accepted: true as const } }))
  runtime.remote.provideNamespaces({ session: peer.rpc })
  const summary = origin === 'side' || origin === 'subagent'
    ? { origin, parentId: brandString<SessionId>(id.startsWith('zr~') ? 'zr~1234abcd~parent' : 'parent') } : {}
  await runtime.sessions.add({ id, summary, session: { prompt } })
  const reference = runtime.sessions.retain(id)
  const release = vi.fn(() => { reference.release() })
  onTestFinished(async () => { if (!release.mock.calls.length) release(); await runtime.dispose() })
  await reference.ready
  const promptAccess = createSnapshotStore(connection?.denied !== 'session/prompt')
  const followAccess = createSnapshotStore(connection?.denied !== 'session/follow')
  if (connection) {
    const denied = createSnapshotStore(false)
    vi.spyOn(StaticRemoteAccess.prototype, 'source').mockImplementation((kind, resource, action) => {
      if (kind !== 'session' || resource !== id) return denied
      if (action === 'session/prompt') return promptAccess
      if (action === 'session/follow') return followAccess
      return denied
    })
  }
  await runtime.sessions.updateSessionSnapshot(id, (state) => {
    state.blank = blank
    state.running = !blank
    if (connection) {
      state.openState = connection.loading ? 'loading' : 'open'
      if (connection.history !== 'absent') state.historyAvailability = connection.history ?? 'confirmed'
    }
  })
  if (origin === 'unlisted') runtime.sessions.list.update((list) => { list.ids = []; list.byId = {} })
  const queue = { busy: false }
  const hub = new InputHub(runtime.ctx, makeTranslate(zh, {}), undefined, undefined, () => queue.busy)
  if (!connection) hub.authorizeDraftOwner('local-owner')
  else if (!connection.inactive) hub.beginDraftConnection()
  if (id.startsWith('zr~')) hub.authorizeDraftRoute({ serverId: '1234abcd', routeEpoch: 'route-1', available: true })
  await runtime.ctx.plugin(ConversationController, {
    input: hub, blocks: new ComposerBlockRegistry(), maxConcurrentFileUploads: createSnapshotStore(2),
  }).await()
  const root = runtime.ctx.get('conversation') as ConversationController
  const shell = hub.shellFor(reference.binding)
  return { runtime, id, root, shell, hub, prompt, queue, release, promptAccess, followAccess }
}

afterEach(() => { vi.restoreAllMocks(); localStorage.clear() })

describe('navigation while draft synchronization is suspended', () => {
  async function opened(text = '') {
    const peer = host(text)
    const { shell } = await client(peer)
    await vi.waitFor(() => { expect(peer.readers).toBe(1) })
    return { peer, shell, shared: shell.sharedDraft! }
  }

  it.each(['', 'saved'])('allows only navigation after a confirmed unchanged revision (%s)', async (text) => {
    const { peer, shell, shared } = await opened(text)
    shared.suspend()
    await expect(shared.flushForNavigation()).resolves.toBeUndefined()
    await expect(shared.flush()).rejects.toThrow('Draft unavailable')
    await expect(shared.prepare('queue')).rejects.toThrow('Draft unavailable')
    expect(shell.snapshot.draft).toBe(text)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it.each(['edit', 'delete', 'revoke', 'compose', 'hidden image', 'send', 'conflict'])('protects %s', async (action) => {
    const { peer, shell, shared } = await opened('saved')
    if (action === 'edit') shell.setDraft('edited')
    if (action === 'delete') shell.setDraft('')
    if (action === 'compose') vi.spyOn(shell.editor, 'isComposing').mockReturnValue(true)
    if (action === 'hidden image') shared.hideImages([brandString<Parameters<typeof shared.hideImages>[0][number]>('parked')])
    if (action === 'send') {
      const delivery = (await shared.prepare('queue'))!
      delivery.begin(brandString<Parameters<typeof delivery.begin>[0]>('pending'))
    }
    if (action === 'conflict') {
      shell.setDraft('mine')
      peer.emit(peer.advance({ document: documentOf('theirs') }))
      await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('conflict') })
    }
    if (action === 'revoke') shared.revoke()
    else shared.suspend()
    await expect(shared.flushForNavigation()).rejects.toThrow('Draft unavailable')
  })

  it('protects attachments even when upload has finished', async () => {
    const peer = host()
    const { shell, root, id } = await client(peer)
    await vi.waitFor(() => { expect(peer.readers).toBe(1) })
    const [file] = root.createDrafts(id, [new File(['abc'], 'notes.txt', { type: 'text/plain' })], true)
    expect(shell.addAttachments([file!.id])).toBe(true)
    const shared = shell.sharedDraft!
    await shared.flushForNavigation()
    expect(peer.current.attachmentCount).toBe(1)
    shared.suspend()
    await expect(shared.flushForNavigation()).rejects.toThrow('Draft unavailable')
  })

  it('rejects suspension before the first authorized read', async () => {
    const peer = host()
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
    peer.rpc.readDraft.mockReturnValueOnce(pending.promise)
    const { shell } = await client(peer)
    const shared = shell.sharedDraft!
    shared.suspend()
    pending.resolve({ ok: true, value: peer.current })
    await expect(shared.flushForNavigation()).rejects.toThrow('Draft unavailable')
  })

  it('does not treat undoing an unacknowledged write as a clean revision', async () => {
    const { peer, shell, shared } = await opened()
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.writeDraft>>>()
    peer.rpc.writeDraft.mockReturnValueOnce(pending.promise)
    shell.setDraft('sent to storage')
    const saving = shared.flushForNavigation()
    await vi.waitFor(() => { expect(peer.rpc.writeDraft).toHaveBeenCalledOnce() })
    shell.setDraft('')
    shared.suspend()
    pending.resolve({ ok: true, value: peer.current })
    await expect(saving).rejects.toThrow()
    await expect(shared.flushForNavigation()).rejects.toThrow('Draft unavailable')
  })
})

describe('IME autosave', () => {
  afterEach(() => { vi.useRealTimers() })

  async function editing() {
    const peer = host()
    const editor = await client(peer)
    await vi.waitFor(() => { expect(peer.readers).toBe(1) })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const composing = vi.spyOn(editor.shell.editor, 'isComposing').mockReturnValue(false)
    const preedit = (text: string) => {
      composing.mockReturnValue(true)
      editor.shell.setDraft(text)
    }
    const finish = async (text: string) => {
      editor.shell.setDraft(text)
      composing.mockReturnValue(false)
      editor.shell.sharedDraft!.compositionEnded()
      await vi.advanceTimersByTimeAsync(0)
    }
    const journal = () => Object.keys(localStorage).filter(key => key.includes('.writer.'))
      .map(key => localStorage.getItem(key)).join('')
    return { ...editor, peer, preedit, finish, journal, view: editor.shell.sharedDraft!.view }
  }

  it('journals each committed word immediately but writes only after 400 ms of quiet', async () => {
    const { peer, journal, preedit, finish, view } = await editing()
    for (const [pinyin, word] of [['ni', '你'], ['你hao', '你好'], ['你好shi', '你好世'], ['你好世jie', '你好世界']] as const) {
      preedit(pinyin)
      expect(journal()).not.toContain(pinyin)
      await finish(word)
      expect(journal()).toContain(word)
      await vi.advanceTimersByTimeAsync(200)
    }
    await vi.advanceTimersByTimeAsync(199)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft.text).toBe('你好世界')
    expect(view.getSnapshot().status).toBe('synced')
  })

  it.each([true, false])('keeps an expired save pending during composition, cancelled: %s', async (cancelled) => {
    const { shell, peer, preedit, finish, journal, view } = await editing()
    const statuses: string[] = []
    const unsubscribe = view.subscribe(() => { statuses.push(view.getSnapshot().status) })
    onTestFinished(unsubscribe)
    shell.setDraft('输入')
    await vi.advanceTimersByTimeAsync(100)
    preedit('输入fa')
    await vi.advanceTimersByTimeAsync(500)
    expect(journal()).toContain('输入')
    expect(journal()).not.toContain('输入fa')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect.soft(statuses).not.toContain('error')
    const text = cancelled ? '输入' : '输入法'
    await finish(text)
    await vi.advanceTimersByTimeAsync(400)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft.text).toBe(text)
    expect(view.getSnapshot().status).toBe('synced')
  })

  it('limits continuous typing to one current snapshot at the two-second deadline', async () => {
    const { peer, shell } = await editing()
    for (let n = 1; n <= 10; n++) {
      shell.setDraft('字'.repeat(n))
      await vi.advanceTimersByTimeAsync(n === 10 ? 199 : 200)
    }
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft.text).toBe('字'.repeat(10))
    shell.setDraft('下一轮')
    await vi.advanceTimersByTimeAsync(399)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
  })

  it('waits past the two-second deadline for the final candidate, then saves immediately', async () => {
    const { peer, shell, preedit, finish, view } = await editing()
    shell.setDraft('候选')
    preedit('候选ci')
    await vi.advanceTimersByTimeAsync(2300)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect.soft(view.getSnapshot().status).not.toBe('error')
    await finish('候选词')
    await vi.advanceTimersByTimeAsync(1)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft.text).toBe('候选词')
  })

  it('does not strand an edit when composition is cancelled before the debounce expires', async () => {
    const { shell, peer, preedit, finish } = await editing()
    shell.setDraft('已确认')
    await vi.advanceTimersByTimeAsync(50)
    preedit('已确认abc')
    await finish('已确认')
    await vi.advanceTimersByTimeAsync(400)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft.text).toBe('已确认')
  })

  it.each([false, true])('coalesces edits during a slow write without bypassing recovery, failure: %s', async (failed) => {
    const { shell, peer, journal, view } = await editing()
    const gate = Promise.withResolvers<undefined>()
    peer.rpc.writeDraft.mockImplementationOnce(async ({ document, summary }) => {
      await gate.promise
      if (failed) throw new Error('network failure')
      return { ok: true, value: peer.advance({ document, summary }) }
    })
    shell.setDraft('第一版')
    await vi.advanceTimersByTimeAsync(400)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    for (const word of ['第二版', '第三版', '最终版']) {
      shell.setDraft(word)
      expect(journal()).toContain(word)
      await vi.advanceTimersByTimeAsync(800)
      expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    }
    gate.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    if (failed) {
      expect(view.getSnapshot()).toMatchObject({ recovering: true })
      await vi.advanceTimersByTimeAsync(999)
      expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
    }
    await vi.advanceTimersByTimeAsync(3000)
    expect(peer.rpc.writeDraft.mock.calls.map(([request]) => contents(request).draft.text)).toEqual(['第一版', '最终版'])
    expect(contents(peer.current).draft.text).toBe('最终版')
    expect(view.getSnapshot().status).toBe('synced')
  })

  it('pauses the next write when a slow acknowledgement arrives during a new composition', async () => {
    const { shell, peer, preedit, finish, view } = await editing()
    const gate = Promise.withResolvers<undefined>()
    peer.rpc.writeDraft.mockImplementationOnce(async ({ document, summary }) => {
      await gate.promise
      return { ok: true, value: peer.advance({ document, summary }) }
    })
    shell.setDraft('前')
    await vi.advanceTimersByTimeAsync(400)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    shell.setDraft('前一')
    preedit('前一ju')
    gate.resolve(undefined)
    await vi.advanceTimersByTimeAsync(600)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(view.getSnapshot().status).not.toBe('error')
    await finish('前一句')
    await vi.advanceTimersByTimeAsync(400)
    expect(peer.rpc.writeDraft.mock.calls.map(([request]) => contents(request).draft.text)).toEqual(['前', '前一句'])
    expect(view.getSnapshot().status).toBe('synced')
  })

  it('keeps a real permanent autosave failure visible without a retry loop', async () => {
    const { shell, peer, view, journal } = await editing()
    peer.rpc.writeDraft.mockResolvedValueOnce({ ok: false, error: { code: 'session/invalid-draft' } })
    shell.setDraft('保存失败仍然保留')
    await vi.advanceTimersByTimeAsync(400)
    expect(view.getSnapshot().status).toBe('error')
    expect(journal()).toContain('保存失败仍然保留')
    await vi.advanceTimersByTimeAsync(60000)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
  })

  it('requires an acknowledged revision before sending even inside the debounce interval', async () => {
    const { shell, peer, prompt } = await editing()
    const gate = Promise.withResolvers<undefined>()
    peer.rpc.writeDraft.mockImplementationOnce(async ({ document, summary }) => {
      await gate.promise
      return { ok: true, value: peer.advance({ document, summary }) }
    })
    shell.setDraft('发出这一版')
    shell.submit('queue')
    await vi.advanceTimersByTimeAsync(0)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2300)
    expect(prompt).not.toHaveBeenCalled()
    gate.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
    expect(prompt.mock.calls[0]![0]).toEqual([{ type: 'text', text: '发出这一版' }])
    expect(prompt.mock.calls[0]![7]).toBe(5)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
  })

  it('retries only the draft after a failed strict save, never the requested message', async () => {
    const { shell, peer, prompt, journal } = await editing()
    peer.rpc.writeDraft.mockRejectedValueOnce(new Error('network failure'))
    shell.setDraft('仅保存这一版')
    shell.submit('queue')
    await vi.advanceTimersByTimeAsync(999)
    expect(journal()).toContain('仅保存这一版')
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(prompt).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3000)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
    expect(contents(peer.current).draft.text).toBe('仅保存这一版')
    expect(shell.snapshot.draft).toBe('仅保存这一版')
    expect(prompt).not.toHaveBeenCalled()
  })

  it('rejects explicit saving and submission during preedit without losing the previous committed draft', async () => {
    const { shell, peer, preedit, finish, hub, id, prompt } = await editing()
    shell.setDraft('严格等待')
    preedit('严格等待wen')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    await expect(shell.sharedDraft!.prepare('queue')).rejects.toThrow()
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    await finish('严格等待文字')
    await hub.flushDraft(id)
    expect(contents(peer.current).draft.text).toBe('严格等待文字')
  })

  it('keeps an explicit flush pending until shared attachment bytes and metadata are acknowledged', async () => {
    const { shell, peer, root, hub, id, prompt } = await editing()
    vi.spyOn(queueEditImages, 'write').mockResolvedValue(undefined)
    const gate = Promise.withResolvers<undefined>()
    peer.rpc.draftBlob.mockImplementationOnce(async ({ blobId }) => {
      await gate.promise
      return { ok: true, value: { blobId, offset: 3, total: 3 } }
    })
    const [file] = root.createDrafts(id, [new File(['abc'], 'notes.txt')], true)
    shell.setDraft('附件确认后再保存')
    expect(shell.addAttachments([file!.id])).toBe(true)
    const completed = vi.fn()
    const saved = hub.flushDraft(id).then(completed)
    await vi.waitFor(() => { expect(peer.rpc.draftBlob).toHaveBeenCalledOnce() })
    await vi.advanceTimersByTimeAsync(2400)
    expect(completed).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    expect(contents(peer.current).attachments[0]?.blobId).toBe('')
    gate.resolve(undefined)
    await saved
    expect(completed).toHaveBeenCalledOnce()
    expect(contents(peer.current).attachments[0]?.loaded).toBe(3)
    expect(contents(peer.current).attachments[0]?.blobId).toBe(contents(peer.current).attachments[0]!.key)
    expect(peer.rpc.draftBlob).toHaveBeenCalledOnce()
  })
})

describe('automatic draft recovery', () => {
  afterEach(() => { vi.useRealTimers() })

  async function connected(peer: ReturnType<typeof host>) {
    const editor = await client(peer)
    await vi.waitFor(() => { expect(peer.readers).toBe(1) })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    return editor
  }

  const delays = [1000, 2000, 4000, 8000, 16000, 30000, 30000]

  it('retries a refused reader without disconnecting the draft writer or repeating the initial read', async () => {
    const peer = host('before')
    const refused = Promise.withResolvers<undefined>()
    peer.rpc.followDraft.mockImplementationOnce(async function* () {
      yield peer.current
      await refused.promise
      throw Object.assign(new Error('HTTP 429'), { code: 'too-many-streams' })
    })
    const { shell } = await client(peer)
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('before') })
    vi.useFakeTimers()
    refused.resolve(undefined)
    await vi.advanceTimersByTimeAsync(500)
    expect(peer.rpc.followDraft).toHaveBeenCalledOnce()
    peer.advance({ document: documentOf('after') })
    await vi.advanceTimersByTimeAsync(500)
    expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
    expect(peer.readers).toBe(1)
    expect(shell.snapshot.draft).toBe('after')
  })

  it('pauses a background reader and takes a fresh version when the editor returns', async () => {
    const peer = host('before')
    const { shell } = await connected(peer)
    shell.sharedDraft!.watchChanges(false)
    await vi.advanceTimersByTimeAsync(10)
    expect(peer.readers).toBe(0)
    peer.advance({ document: documentOf('while away') })
    shell.sharedDraft!.watchChanges(true)
    shell.sharedDraft!.watchChanges(true)
    await vi.advanceTimersByTimeAsync(10)
    expect(peer.readers).toBe(1)
    expect(shell.snapshot.draft).toBe('while away')
  })

  it('reopens an interrupted follow stream after one second and picks up peer edits', async () => {
    const peer = host('原文')
    const closed = Promise.withResolvers<undefined>()
    peer.rpc.followDraft.mockImplementationOnce(async function* () {
      yield peer.current
      await closed.promise
    })
    const { shell } = await client(peer)
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('原文') })
    vi.useFakeTimers()
    closed.resolve(undefined)
    await vi.advanceTimersByTimeAsync(999)
    expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
    expect.soft(shell.sharedDraft!.view.getSnapshot().status).toBe('syncing')
    peer.advance({ document: documentOf('另一端修改') })
    await vi.advanceTimersByTimeAsync(1)
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(2)
    expect(peer.readers).toBe(1)
    expect(shell.snapshot.draft).toBe('另一端修改')
    expect(shell.sharedDraft!.view.getSnapshot().status).toBe('synced')
  })

  it('backs off interrupted reads to 30 seconds before opening a single stream', async () => {
    const peer = host('已恢复')
    const first = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
    peer.rpc.readDraft.mockReturnValueOnce(first.promise)
    for (let i = 1; i < delays.length; i++) peer.rpc.readDraft.mockRejectedValueOnce(new Error('network failure'))
    const { shell } = await client(peer)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    first.resolve({ ok: false, error: { code: 'offline' } })
    for (const [index, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(peer.rpc.readDraft).toHaveBeenCalledTimes(index + 1)
      expect(shell.sharedDraft!.view.getSnapshot().status).toBe('local')
      await vi.advanceTimersByTimeAsync(1)
      expect(peer.rpc.readDraft).toHaveBeenCalledTimes(index + 2)
    }
    expect(peer.readers).toBe(1)
    expect(shell.snapshot.draft).toBe('已恢复')
    expect(shell.sharedDraft!.view.getSnapshot().status).toBe('synced')
  })

  it('backs off failed saves, changes status after three failures and resets on success', async () => {
    const peer = host()
    const { shell, id, hub, prompt } = await connected(peer)
    for (let i = 0; i < delays.length; i++) peer.rpc.writeDraft.mockRejectedValueOnce(new Error('connection reset'))
    shell.setDraft('保存原文')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    expect(shell.sharedDraft!.view.getSnapshot()).toMatchObject({ recovering: true, failureKind: 'write' })
    for (const [index, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(index + 1)
      expect.soft(shell.sharedDraft!.view.getSnapshot().status).toBe(index < 2 ? 'syncing' : 'local')
      await vi.advanceTimersByTimeAsync(1)
      expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(index + 2)
    }
    expect(contents(peer.current).draft.text).toBe('保存原文')
    expect(shell.sharedDraft!.view.getSnapshot().status).toBe('synced')
    expect(shell.sharedDraft!.view.getSnapshot().failureKind).toBeUndefined()
    peer.rpc.writeDraft.mockResolvedValueOnce({ ok: false, error: { code: 'offline' } })
    shell.setDraft('下一轮')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(999)
    expect(shell.sharedDraft!.view.getSnapshot().status).toBe('syncing')
    expect(contents(peer.current).draft.text).toBe('保存原文')
    await vi.advanceTimersByTimeAsync(1)
    expect(contents(peer.current).draft.text).toBe('下一轮')
    expect(prompt).not.toHaveBeenCalled()
  })

  it.each([503, 403])('distinguishes gateway/internal HTTP %i when saving', async (status) => {
    const peer = host()
    const { shell, hub, id } = await connected(peer)
    const error = { code: 'gateway/internal',
      message: `client api: session/writeDraft failed: transport failure for /api/session/writeDraft: HTTP ${status}` }
    peer.rpc.writeDraft.mockResolvedValueOnce({ ok: false, error })
    shell.setDraft('等待同步')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(999)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    if (status === 503) {
      expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
      expect(contents(peer.current).draft.text).toBe('等待同步')
      expect(shell.sharedDraft!.view.getSnapshot().status).toBe('synced')
    } else {
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(60000)
      expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
      expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
      expect(peer.current.document).toBe('')
    }
  })

  it('saves a pending edit even after its background subscription is released', async () => {
    const peer = host()
    const { shell, id, hub } = await connected(peer)
    shell.setDraft('still pending')
    shell.sharedDraft!.watchChanges(false)
    await hub.flushDraft(id)
    expect(peer.readers).toBe(0)
    expect(contents(peer.current).draft.text).toBe('still pending')
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
  })

  it('saves the latest edits once without shortening backoff when typing continues', async () => {
    const peer = host()
    const { shell, id, hub } = await connected(peer)
    peer.rpc.writeDraft.mockRejectedValueOnce(new Error('network failure'))
    shell.setDraft('旧内容')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(300)
    shell.setDraft('继续输入')
    await vi.advanceTimersByTimeAsync(699)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(contents(peer.current).draft.text).toBe('继续输入')
    await vi.advanceTimersByTimeAsync(60000)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
  })

  it('detects a remote replacement during backoff before attempting a second write', async () => {
    const peer = host('初始稿')
    const { shell, hub, id, prompt } = await connected(peer)
    peer.rpc.writeDraft.mockRejectedValueOnce(new Error('network failure'))
    shell.setDraft('本地改写')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    peer.advance({ document: documentOf('远端改写') })
    await vi.advanceTimersByTimeAsync(1000)
    expect(shell.sharedDraft!.view.getSnapshot()).toMatchObject({ status: 'conflict',
      conflict: { local: '本地改写', remote: '远端改写' } })
    window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft.text).toBe('远端改写')
    expect(shell.snapshot.draft).toBe('本地改写')
    expect(prompt).not.toHaveBeenCalled()
  })

  it('cancels the pending timer when a manual retry succeeds', async () => {
    const peer = host()
    const { shell, hub, id } = await connected(peer)
    peer.rpc.writeDraft.mockRejectedValueOnce(new Error('network failure'))
    shell.setDraft('手动重试')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(500)
    await shell.sharedDraft!.retry()
    expect(contents(peer.current).draft.text).toBe('手动重试')
    const reads = peer.rpc.readDraft.mock.calls.length
    await vi.advanceTimersByTimeAsync(60000)
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(reads)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
    expect(shell.sharedDraft!.view.getSnapshot().status).toBe('synced')
  })

  it.each(['online', 'pageshow', 'visibilitychange'])('wakes a failed save immediately on %s', async (event) => {
    const peer = host()
    const { shell, hub, id } = await connected(peer)
    peer.rpc.writeDraft.mockRejectedValueOnce(new Error('network failure'))
    shell.setDraft('恢复后保存')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    if (event === 'visibilitychange') {
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      document.dispatchEvent(new Event(event))
      await vi.advanceTimersByTimeAsync(0)
      expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event(event))
    } else window.dispatchEvent(new Event(event))
    await vi.advanceTimersByTimeAsync(0)
    expect(contents(peer.current).draft.text).toBe('恢复后保存')
    await vi.advanceTimersByTimeAsync(60000)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
    expect(peer.readers).toBe(1)
  })

  it('resumes a shared upload at the last confirmed offset with the original blob identity', async () => {
    const peer = host()
    const { shell, hub, id, root, prompt } = await connected(peer)
    vi.spyOn(queueEditImages, 'write').mockResolvedValue(undefined)
    const chunk = 192 * 1024
    const size = chunk + 3
    const [file] = root.createDrafts(id, [new File([new Uint8Array(size)], 'draft.bin')], true)
    peer.rpc.draftBlob.mockImplementationOnce(async request => ({ ok: true, value: {
      blobId: request.blobId, offset: chunk, total: size,
    } })).mockRejectedValueOnce(new Error('network failure'))
    expect(shell.addAttachments([file!.id])).toBe(true)
    await expect(hub.flushDraft(id)).rejects.toThrow()
    const row = contents(peer.current).attachments[0]!
    expect(row).toMatchObject({ loaded: chunk, blobId: '' })
    await vi.advanceTimersByTimeAsync(999)
    expect(peer.rpc.draftBlob).toHaveBeenCalledTimes(2)
    expect.soft(shell.sharedDraft!.view.getSnapshot().status).toBe('syncing')
    await vi.advanceTimersByTimeAsync(1)
    // FileReader finishes on the jsdom event loop, independently of the retry timer.
    await vi.waitFor(() => { expect(contents(peer.current).attachments[0]).toMatchObject({ loaded: size, blobId: row.key }) })
    expect(peer.rpc.draftBlob.mock.calls.map(([request]) => request.offset)).toEqual([0, chunk, chunk])
    expect(peer.rpc.draftBlob.mock.calls[2]![0]).toEqual(peer.rpc.draftBlob.mock.calls[1]![0])
    expect(shell.sharedDraft!.view.getSnapshot().status).toBe('synced')
    expect(prompt).not.toHaveBeenCalled()
  })

  it.each(['file', 'image'])('retries a native legacy %s upload without resubmitting the prompt', async (kind) => {
    const peer = host()
    peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'remote-unsupported' } })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:legacy')
    const { shell, runtime, id, root, prompt } = await client(peer)
    await runtime.flush()
    expect(shell.sharedDraft!.legacy).toBe(true)
    vi.useFakeTimers()
    const image = kind === 'image'
    const upload = image ? vi.mocked(runtime.fileUpload.uploadImage) : vi.mocked(runtime.fileUpload.upload)
    for (let i = 0; i < delays.length; i++) upload.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const bytes = new File([Uint8Array.of(1, 2, 3)], image ? 'pic.png' : 'notes.txt', { type: image ? 'image/png' : 'text/plain' })
    const [file] = root.createDrafts(id, [bytes], true)
    expect(shell.addAttachments([file!.id])).toBe(true)
    for (const [index, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(upload).toHaveBeenCalledTimes(index + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(upload).toHaveBeenCalledTimes(index + 2)
    }
    expect(root.fileUploads.getSnapshot()[file!.id]?.status).toBe('ready')
    expect(peer.rpc.draftBlob).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
  })

  it.each(['session/attachment-invalid', 'remote-access/denied'])('does not retry native upload after %s', async (code) => {
    const peer = host()
    const { runtime, id, root } = await connected(peer)
    const upload = vi.mocked(runtime.fileUpload.upload)
    if (code === 'session/attachment-invalid') upload.mockResolvedValueOnce({ ok: false,
      error: new RemoteError('session/attachment-invalid', 'too large', { reason: 'IMAGE_TOO_LARGE' }) })
    else upload.mockRejectedValueOnce(Object.assign(new Error('upload rejected'), { code }))
    const [file] = root.createDrafts(id, [new File(['abc'], 'notes.txt')], true)
    await vi.advanceTimersByTimeAsync(0)
    expect(root.fileUploads.getSnapshot()[file!.id]?.status).toBe('error')
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(upload).toHaveBeenCalledOnce()
    expect(root.fileUploads.getSnapshot()[file!.id]?.status).toBe('error')
  })

  it('cancels a native upload retry when the attachment is removed', async () => {
    const peer = host()
    const { shell, runtime, id, root } = await connected(peer)
    const upload = vi.mocked(runtime.fileUpload.upload).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const [file] = root.createDrafts(id, [new File(['abc'], 'notes.txt')], true)
    expect(shell.addAttachments([file!.id])).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(upload).toHaveBeenCalledOnce()
    expect(shell.removeAttachment(file!.id)).toBe(true)
    root.releaseDraftAttachment(file!.id)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(upload).toHaveBeenCalledOnce()
    expect(root.fileUploads.getSnapshot()[file!.id]).toBeUndefined()
    expect(peer.rpc.draftBlob).not.toHaveBeenCalled()
  })

  it('keeps a browser-offline edit local until the online event', async () => {
    const peer = host()
    const { shell } = await connected(peer)
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
    shell.setDraft('断网时输入')
    await vi.advanceTimersByTimeAsync(60000)
    expect(shell.sharedDraft!.view.getSnapshot().status).toBe('local')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    online.mockReturnValue(true)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(150)
    expect(contents(peer.current).draft.text).toBe('断网时输入')
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
  })

  it.each(['suspend', 'revoke', 'release', 'denied', 'conflict'])('stops recovery after %s', async (reason) => {
    const peer = host('旧文')
    const { shell, hub, id, release, prompt } = await connected(peer)
    if (reason === 'denied') peer.rpc.writeDraft.mockResolvedValueOnce({ ok: false, error: { code: 'remote-access/denied' } })
    else if (reason === 'conflict') peer.advance({ document: documentOf('远端改写') })
    else peer.rpc.writeDraft.mockRejectedValue(new Error('network failure'))
    shell.setDraft('本地改写')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    if (reason === 'suspend') hub.suspendDraftAuthorization()
    if (reason === 'revoke') hub.resetDraftAuthorization()
    if (reason === 'release') release()
    // Releasing the binding may trigger one final best-effort flush.
    await vi.advanceTimersByTimeAsync(0)
    const writes = peer.rpc.writeDraft.mock.calls.length
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(writes)
    if (reason === 'suspend') expect(shell.sharedDraft!.view.getSnapshot().status).toBe('local')
    if (reason === 'conflict') expect(shell.sharedDraft!.view.getSnapshot().status).toBe('conflict')
    expect(prompt).not.toHaveBeenCalled()
  })

  it('never retries an unconfirmed prompt on timer or browser recovery', async () => {
    const peer = host('只发送一次')
    const { shell, prompt } = await connected(peer)
    prompt.mockRejectedValueOnce(new Error('response lost'))
    shell.submit('queue')
    await vi.waitFor(() => { expect(shell.sharedDraft!.view.getSnapshot().status).toBe('unknown') })
    expect(shell.sharedDraft!.view.getSnapshot().failureKind).toBeUndefined()
    expect(shell.sharedDraft!.view.getSnapshot().manualRetrying).toBeUndefined()
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('pageshow'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(120000)
    expect(prompt).toHaveBeenCalledOnce()
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(shell.sharedDraft!.view.getSnapshot().status).toBe('unknown')
    expect(shell.snapshot.draft).toBe('只发送一次')
  })
})

describe('manual draft retry failure phases', () => {
  afterEach(() => { vi.useRealTimers() })

  async function connected(peer: ReturnType<typeof host>) {
    const editor = await client(peer)
    await vi.waitFor(() => { expect(peer.readers).toBe(1) })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const shared = editor.shell.sharedDraft!
    return { ...editor, shared, view: shared.view }
  }

  async function writeFailed(peer: ReturnType<typeof host>, text = '待重试草稿') {
    const editor = await connected(peer)
    peer.rpc.writeDraft.mockResolvedValueOnce({ ok: false, error: { code: 'session/invalid-draft' } })
    editor.shell.setDraft(text)
    await expect(editor.hub.flushDraft(editor.id)).rejects.toThrow()
    expect(editor.view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'write' })
    expect(editor.view.getSnapshot().manualRetrying).toBeUndefined()
    return { ...editor, text }
  }

  // Yield microtasks without advancing fake timers, so controlled promises, not delays, drive the test.
  async function ticks(count = 40) {
    for (let i = 0; i < count; i++) await Promise.resolve()
  }

  it('classifies an initial read failure as read and clears it after a confirmed manual retry', async () => {
    const peer = host('远端草稿')
    peer.rpc.readDraft.mockResolvedValueOnce({ ok: false, error: { code: 'session/invalid-draft' } })
    const { shell, prompt } = await client(peer)
    const shared = shell.sharedDraft!
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('error') })
    expect(shared.view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'read' })
    expect(shared.view.getSnapshot().manualRetrying).toBeUndefined()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const read = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
    peer.rpc.readDraft.mockReturnValueOnce(read.promise)
    const retry = shared.retry()
    expect(shared.view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'read', manualRetrying: true })
    expect(shared.retry()).toBe(retry)
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(2)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    read.resolve({ ok: true, value: peer.current })
    await retry
    expect(shared.view.getSnapshot()).toMatchObject({ status: 'synced' })
    expect(shared.view.getSnapshot().failureKind).toBeUndefined()
    expect(shared.view.getSnapshot().manualRetrying).toBeUndefined()
    expect(shell.snapshot.draft).toBe('远端草稿')
    expect(prompt).not.toHaveBeenCalled()
  })

  it('keeps the write alert through refresh and pending writes until a manual retry confirms', async () => {
    const peer = host()
    const { shell, prompt, shared, view } = await writeFailed(peer, '保存原文')
    const read = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
    const firstWrite = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.writeDraft>>>()
    const secondWrite = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.writeDraft>>>()
    peer.rpc.readDraft.mockReturnValueOnce(read.promise)
    peer.rpc.writeDraft.mockReturnValueOnce(firstWrite.promise).mockReturnValueOnce(secondWrite.promise)
    const retry = shared.retry()
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'write', manualRetrying: true })
    expect(shared.retry()).toBe(retry)
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(2)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(1)
    read.resolve({ ok: true, value: peer.current })
    await ticks()
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
    // The refresh succeeded, but the write is still unconfirmed.
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'write', manualRetrying: true })
    expect(shared.retry()).toBe(retry)
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(2)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
    // Editing during the retry must neither publish success nor end the retry.
    shell.setDraft('保存原文与追加')
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'write', manualRetrying: true })
    const first = peer.rpc.writeDraft.mock.calls[1]![0]
    firstWrite.resolve({
      ok: true,
      value: peer.advance({ document: first.document, summary: first.summary, attachmentCount: first.attachmentCount }),
    })
    await ticks()
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(3)
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'write', manualRetrying: true })
    const second = peer.rpc.writeDraft.mock.calls[2]![0]
    expect(contents(second).draft.text).toBe('保存原文与追加')
    secondWrite.resolve({
      ok: true,
      value: peer.advance({ document: second.document, summary: second.summary, attachmentCount: second.attachmentCount }),
    })
    await retry
    expect(view.getSnapshot()).toMatchObject({ status: 'synced' })
    expect(view.getSnapshot().failureKind).toBeUndefined()
    expect(view.getSnapshot().manualRetrying).toBeUndefined()
    expect(contents(peer.current).draft.text).toBe('保存原文与追加')
    const counts = { read: peer.rpc.readDraft.mock.calls.length, write: peer.rpc.writeDraft.mock.calls.length }
    await vi.advanceTimersByTimeAsync(60000)
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(counts.read)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(counts.write)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('updates the failure phase in place and allows an immediate retry after each failure', async () => {
    const peer = host()
    const { prompt, shared, view, text } = await writeFailed(peer, '重复失败')
    peer.rpc.readDraft.mockResolvedValueOnce({ ok: false, error: { code: 'session/invalid-draft' } })
    await expect(shared.retry()).rejects.toThrow()
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'read' })
    expect(view.getSnapshot().manualRetrying).toBeUndefined()
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(2)
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    peer.rpc.writeDraft.mockResolvedValueOnce({ ok: false, error: { code: 'session/invalid-draft' } })
    await expect(shared.retry()).rejects.toThrow()
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'write' })
    expect(view.getSnapshot().manualRetrying).toBeUndefined()
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(3)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
    await shared.retry()
    expect(view.getSnapshot()).toMatchObject({ status: 'synced' })
    expect(view.getSnapshot().failureKind).toBeUndefined()
    expect(view.getSnapshot().manualRetrying).toBeUndefined()
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(4)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(3)
    expect(contents(peer.current).draft.text).toBe(text)
    await vi.advanceTimersByTimeAsync(60000)
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(4)
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(3)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('classifies local storage failures and keeps their kind until the retry confirms', async () => {
    const peer = host()
    const { shell, prompt, shared, view } = await connected(peer)
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    shell.setDraft('本地存储失败')
    setItem.mockRestore()
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'storage' })
    expect(view.getSnapshot().manualRetrying).toBeUndefined()
    const read = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
    peer.rpc.readDraft.mockReturnValueOnce(read.promise)
    const retry = shared.retry()
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'storage', manualRetrying: true })
    read.resolve({ ok: true, value: peer.current })
    await retry
    expect(view.getSnapshot()).toMatchObject({ status: 'synced' })
    expect(view.getSnapshot().failureKind).toBeUndefined()
    expect(view.getSnapshot().manualRetrying).toBeUndefined()
    expect(contents(peer.current).draft.text).toBe('本地存储失败')
    expect(prompt).not.toHaveBeenCalled()
  })

  it.each(['denied write', 'authorization reset'] as const)(
    'keeps the access revocation flow without draft failure progress (%s)', async (trigger) => {
      const peer = host('已保存')
      const { shell, hub, id, prompt, shared, view } = await connected(peer)
      if (trigger === 'denied write') {
        peer.rpc.writeDraft.mockResolvedValueOnce({ ok: false, error: { code: 'remote-access/denied' } })
        shell.setDraft('无权保存')
        await expect(hub.flushDraft(id)).rejects.toThrow()
      } else hub.resetDraftAuthorization()
      expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'access' })
      expect(view.getSnapshot().manualRetrying).toBeUndefined()
      expect(shell.snapshot.draft).toBe('')
      const reads = peer.rpc.readDraft.mock.calls.length
      const writes = peer.rpc.writeDraft.mock.calls.length
      await shared.retry()
      expect(peer.rpc.readDraft).toHaveBeenCalledTimes(reads)
      expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(writes)
      expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'access' })
      expect(prompt).not.toHaveBeenCalled()
    })

  it('does not invent read or write phases for an invalid Host draft frame', async () => {
    const peer = host()
    const { shell, hub, id, prompt, shared, view } = await connected(peer)
    peer.rpc.writeDraft.mockResolvedValueOnce({ ok: true, value: { ...peer.current, sessionId: brandString<SessionId>('wrong') } })
    shell.setDraft('非法帧')
    await expect(hub.flushDraft(id)).rejects.toThrow()
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'other' })
    expect(view.getSnapshot().manualRetrying).toBeUndefined()
    await shared.retry()
    expect(view.getSnapshot()).toMatchObject({ status: 'synced' })
    expect(view.getSnapshot().failureKind).toBeUndefined()
    expect(contents(peer.current).draft.text).toBe('非法帧')
    expect(prompt).not.toHaveBeenCalled()
  })

  it.each(['read', 'write'] as const)(
    'ignores a late %s receipt after the lifecycle ends and recovers cleanly', async (phase) => {
      const peer = host()
      const text = phase === 'read' ? '挂起后的草稿' : '写入回执迟到'
      const { shell, hub, prompt, shared, view } = await writeFailed(peer, text)
      const read = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
      const write = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.writeDraft>>>()
      if (phase === 'read') peer.rpc.readDraft.mockReturnValueOnce(read.promise)
      else peer.rpc.writeDraft.mockReturnValueOnce(write.promise)
      const retry = shared.retry()
      if (phase === 'write') await ticks()
      expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(phase === 'write' ? 2 : 1)
      expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'write', manualRetrying: true })
      if (phase === 'read') hub.suspendDraftAuthorization()
      else hub.resetDraftAuthorization()
      expect(view.getSnapshot()).toMatchObject({ status: phase === 'read' ? 'local' : 'error' })
      if (phase === 'write') expect(view.getSnapshot().failureKind).toBe('access')
      else expect(view.getSnapshot().failureKind).toBeUndefined()
      expect(view.getSnapshot().manualRetrying).toBeUndefined()
      if (phase === 'write') expect(shell.snapshot.draft).toBe('')
      if (phase === 'read') read.resolve({ ok: true, value: peer.current })
      else {
        const request = peer.rpc.writeDraft.mock.calls[1]![0]
        write.resolve({
          ok: true,
          value: peer.advance({ document: request.document, summary: request.summary, attachmentCount: request.attachmentCount }),
        })
      }
      await retry.catch(() => {})
      expect(view.getSnapshot()).toMatchObject({ status: phase === 'read' ? 'local' : 'error' })
      expect(view.getSnapshot().manualRetrying).toBeUndefined()
      expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(phase === 'write' ? 2 : 1)
      expect(prompt).not.toHaveBeenCalled()
      peer.rpc.readDraft.mockResolvedValue({ ok: true, value: peer.current })
      hub.authorizeDraftOwner('local-owner')
      await shell.sharedDraft!.flush()
      expect(view.getSnapshot()).toMatchObject({ status: 'synced' })
      expect(view.getSnapshot().failureKind).toBeUndefined()
      expect(view.getSnapshot().manualRetrying).toBeUndefined()
      if (phase === 'read') expect(contents(peer.current).draft.text).toBe(text)
      expect(prompt).not.toHaveBeenCalled()
    })

  it('ends a manual retry on a higher-priority conflict without exposing a failure kind', async () => {
    const peer = host('初始稿')
    const { prompt, shared, view } = await writeFailed(peer, '本地改写')
    const read = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
    peer.rpc.readDraft.mockReturnValueOnce(read.promise)
    const retry = shared.retry()
    expect(view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'write', manualRetrying: true })
    peer.emit(peer.advance({ document: documentOf('远端改写') }))
    await ticks()
    expect(view.getSnapshot()).toMatchObject({ status: 'conflict' })
    expect(view.getSnapshot().failureKind).toBeUndefined()
    expect(view.getSnapshot().manualRetrying).toBeUndefined()
    read.resolve({ ok: true, value: peer.current })
    await retry.catch(() => {})
    expect(view.getSnapshot()).toMatchObject({ status: 'conflict' })
    expect(view.getSnapshot().failureKind).toBeUndefined()
    expect(view.getSnapshot().manualRetrying).toBeUndefined()
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(prompt).not.toHaveBeenCalled()
  })

})

it.each([true, false])('opens the shared input before editing (blank=%s) and writes the exact UTF-16 reference', async (blank) => {
  const peer = host('分析项目')
  const { shell, hub, id } = await client(peer, blank)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('分析项目') })
  expect(hub.hasDraftContent(id)).toBe(true)
  const prefix = '请分析🧭 '
  const mention = '@main.ts'
  const draft: DraftSnapshot = { text: prefix + mention, references: [{ source: 'reference', ref: mention,
    clipboardText: mention, label: 'main.ts', appearance: 'file', offset: prefix.length, length: mention.length }] }
  shell.setDraft(draft)
  expect(shell.draftSnapshot).toEqual(draft)
  await hub.flushDraft(id)
  expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
  const request = peer.rpc.writeDraft.mock.calls[0]![0]
  expect(request).toMatchObject({ sessionId: id, version: 4, attachmentCount: 0 })
  expect(contents(request).draft).toEqual(draft)
  expect(shell.sharedDraft?.view.getSnapshot()).toMatchObject({ status: 'synced', viewers: 2 })
})

it('accepts peer edits without echo, ignoring old and repeated snapshots', async () => {
  const peer = host()
  const { shell, hub, id } = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  const stale = peer.current
  const changed = peer.advance({ document: documentOf('新追问') })
  peer.emit(changed)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('新追问') })
  peer.emit(stale)
  peer.emit(changed)
  await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot().status).toBe('synced') })
  await hub.flushDraft(id)
  expect(shell.snapshot.draft).toBe('新追问')
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it('keeps both conflicting replacements until the user chooses the peer version', async () => {
  const peer = host('初稿')
  const { shell, hub, id, prompt } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('初稿') })
  shell.setDraft('甲替换全文')
  peer.advance({ document: documentOf('乙替换全文') })
  await hub.flushDraft(id).catch(() => {})
  expect(shell.sharedDraft?.view.getSnapshot()).toMatchObject({ status: 'conflict',
    conflict: { local: '甲替换全文', remote: '乙替换全文', sent: false } })
  const previousReveal = shell.sharedDraft!.view.getSnapshot().reveal ?? 0
  shell.submit('queue', 'click')
  expect(shell.sharedDraft!.view.getSnapshot().reveal).toBeGreaterThan(previousReveal)
  expect(shell.notices.getSnapshot()?.text).toBe(zh['shared.conflict'])
  await shell.sharedDraft!.resolve('remote')
  expect(prompt).not.toHaveBeenCalled()
  expect(shell.snapshot.draft).toBe('乙替换全文')
  expect(contents(peer.current).draft.text).toBe('乙替换全文')
})

it('offers only the unsent suffix for explicit recovery after another device sends the base', async () => {
  const peer = host('分析项目')
  const { shell, hub, id, prompt } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('分析项目') })
  peer.rpc.writeDraft.mockRejectedValueOnce(new Error('offline'))
  shell.setDraft('分析项目，只分析，不改代码')
  await hub.flushDraft(id).catch(() => {})
  expect(shell.snapshot.draft).toBe('分析项目，只分析，不改代码')
  expect(shell.sharedDraft?.view.getSnapshot().status).not.toBe('synced')
  peer.emit(peer.advance({ document: '', summary: '', sentVersion: 4 }))
  await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot()).toMatchObject({ status: 'conflict',
    conflict: { local: '分析项目，只分析，不改代码', remote: '', sent: true, addition: '，只分析，不改代码' } }) })
  expect(peer.current.document).toBe('')
  await shell.sharedDraft!.resolve('addition')
  expect(shell.snapshot.draft).toBe('，只分析，不改代码')
  expect(prompt).not.toHaveBeenCalled()
})

it('keeps the queue editor transaction and IME preedit out of shared storage, then saves committed quotes', async () => {
  const peer = host()
  const { shell, hub, id, queue } = await client(peer, false)
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  queue.busy = true
  shell.setDraft('正在修改队列项')
  await hub.flushDraft(id).catch(() => {})
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  shell.setDraft('')
  queue.busy = false
  const composing = vi.spyOn(shell.editor, 'isComposing').mockReturnValue(true)
  shell.setDraft('nihao')
  await hub.flushDraft(id).catch(() => {})
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  composing.mockReturnValue(false)
  shell.setDraft('你好🙂')
  expect(shell.insertQuote('第一行\n第二行')).toBe(true)
  await hub.flushDraft(id)
  expect(contents(peer.current).draft).toEqual(shell.draftSnapshot)
  expect(contents(peer.current).draft.quotes?.[0]?.text).toBe('第一行\n第二行')
})

it.each([['queue', true], ['queue', false], ['steer', false]] as const)(
  'sends %s with the saved version and original request identity (blank=%s)', async (mode, blank) => {
    const peer = host()
    const { shell, prompt } = await client(peer, blank)
    shell.setDraft('立即发送')
    shell.submit(mode)
    await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
    const args = prompt.mock.calls[0]!
    expect(args[0]).toEqual([{ type: 'text', text: '立即发送' }])
    expect(args[1]).toBe(mode)
    expect(args[3]).toBe('test-submission-1')
    expect(args[7]).toBe(5)
    expect(contents(peer.rpc.writeDraft.mock.calls[0]![0]).draft.text).toBe('立即发送')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  },
)

function attachment(name: string, type: string, ready = true): Attachment {
  const key = randomUUID()
  return { key, blobId: ready ? key : '', name, type, size: 3, loaded: ready ? 3 : 1 }
}

it('rehydrates a remote image and file in order with local previews and fresh upload receipts', async () => {
  const rows = [attachment('pic.png', 'image/png'), attachment('notes.txt', 'text/plain')]
  const peer = host('带附件', rows)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:restored')
  const { shell, root, prompt, id } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.attachmentIds).toHaveLength(2) })
  const restored = root.resolveDraftAttachments(shell.snapshot.attachmentIds)
  expect(restored.map(item => item.file.name)).toEqual(['pic.png', 'notes.txt'])
  expect(restored[0]).toMatchObject({ kind: 'image', previewUrl: 'blob:restored' })
  for (const [index, item] of restored.entries()) {
    expect(item.file).toBeInstanceOf(File)
    expect(item.file.size).toBe(3)
    expect(item.id).not.toBe(rows[index]!.blobId)
    await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[item.id]?.status).toBe('ready') })
  }
  expect(peer.rpc.draftBlob.mock.calls.map(([request]) => request.sessionId)).toEqual([id, id])
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  shell.submit('queue')
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
  expect(prompt.mock.calls[0]![0]).toEqual([
    { type: 'file', receiptId: 'local-image' }, { type: 'file', receiptId: 'local-file' }, { type: 'text', text: '带附件' },
  ])
  expect(prompt.mock.calls[0]![7]).toBe(4)
})

describe('draft image receipt reuse', () => {
  const receipt = {
    receiptId: 'local-image', mediaType: 'image/png',
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  }
  async function setup({ capable = true, generation = true, remote = false } = {}) {
    vi.stubGlobal('crypto', webcrypto)
    onTestFinished(() => { vi.unstubAllGlobals() })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local')
    // jsdom has no IndexedDB. Keep local persistence independent of the delayed Host upload.
    vi.spyOn(queueEditImages, 'write').mockResolvedValue(undefined)
    const peer = host('带图', [], remote ? brandString<SessionId>('zr~1234abcd~same-host') : undefined, !generation)
    if (capable) peer.rpc.readDraft.mockImplementation(async () => ({ ok: true, value: { ...peer.current, imageReceiptReuse: true } }))
    const blob = peer.rpc.draftBlob
    const fallback = blob.getMockImplementation()!
    blob.mockImplementation(async request => request.imageReceipt
      ? { ok: true, value: { blobId: request.blobId, offset: 3, total: 3 } } : fallback(request))
    const c = await client(peer)
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('带图') })
    const add = (sessionId = c.id) => {
      const [image] = c.root.createDrafts(sessionId, [new File(['abc'], 'pic.png', { type: 'image/png' })], true)
      expect(c.shell.addAttachments([image!.id])).toBe(true)
      return image!.id
    }
    return { ...c, peer, add, blob, fallback, upload: vi.mocked(c.runtime.fileUpload.uploadImage) }
  }

  it.each([false, true])('reuses the fresh image without copying draft bytes or persisting receipts (remote=%s)', async (remote) => {
    const { peer, add, blob, id, hub, upload } = await setup({ remote })
    add()
    await hub.flushDraft(id)
    const row = contents(peer.current).attachments[0]!
    expect(upload).toHaveBeenCalledOnce()
    expect(blob.mock.calls.map(([request]) => request)).toEqual([{
      sessionId: id, draftGeneration: peer.generation, blobId: row.key, offset: 0, total: 3, imageReceipt: receipt,
    }])
    expect(row).toMatchObject({ loaded: 3, blobId: row.key })
    expect(JSON.stringify(peer.rpc.writeDraft.mock.calls)).not.toContain(receipt.receiptId)
    expect(JSON.stringify(localStorage)).not.toContain(receipt.receiptId)
  })

  it.each(['capability', 'generation'])('sends only chunks to a Host without a confirmed %s', async (missing) => {
    const { add, blob, id, hub } = await setup({ capable: missing !== 'capability', generation: missing !== 'generation' })
    add()
    await hub.flushDraft(id)
    expect(blob).toHaveBeenCalledOnce()
    expect(blob.mock.calls[0]![0]).toMatchObject({ offset: 0, total: 3, data: 'YWJj' })
    expect(blob.mock.calls[0]![0]).not.toHaveProperty('imageReceipt')
  })

  it.each(['other-session', 'zr~1234abcd~other'])('never forwards an upload receipt issued for %s', async (source) => {
    const { root, upload, add, blob, id, hub } = await setup()
    const image = add(brandString<SessionId>(source))
    await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image]?.status).toBe('ready') })
    expect(upload.mock.calls[0]![0]).toBe(source)
    await hub.flushDraft(id)
    expect(blob).toHaveBeenCalledOnce()
    expect(blob.mock.calls[0]![0]).toMatchObject({ sessionId: id, data: 'YWJj' })
    expect(blob.mock.calls[0]![0]).not.toHaveProperty('imageReceipt')
  })

  it.each(['send', 'cancel', 'edit'])('waits for a receipt without sending duplicate bytes or blocking edits (%s)', async (action) => {
    const { peer, shell, prompt, upload, add, blob, runtime } = await setup()
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    const native = upload.getMockImplementation()!
    upload.mockImplementationOnce(async (...args) => { await gate.promise; return native(...args) })
    add()
    shell.submit('queue', 'click')
    expect(shell.snapshot.waitingForAttachments).toBe(true)
    await vi.waitFor(() => { expect(contents(peer.current).attachments[0]?.loaded).toBe(0) })
    if (action === 'cancel') shell.cancelPendingSend()
    if (action === 'edit') {
      shell.setDraft('编辑后')
      await vi.waitFor(() => { expect(contents(peer.current).draft.text).toBe('编辑后') }, { timeout: 3000 })
    }
    expect(blob).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    gate.resolve(undefined)
    await vi.waitFor(() => { expect(contents(peer.current).attachments[0]?.loaded).toBe(3) }, { timeout: 3000 })
    await runtime.flush()
    expect(blob).toHaveBeenCalledOnce()
    expect(blob.mock.calls[0]![0].imageReceipt).toEqual(receipt)
    expect(blob.mock.calls[0]![0]).not.toHaveProperty('data')
    if (action === 'send') {
      await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
      expect(shell.notices.getSnapshot()?.level).not.toBe('error')
      expect(prompt).toHaveBeenCalledOnce()
      expect(prompt.mock.calls[0]![0]).toEqual([{ type: 'file', receiptId: 'local-image' }, { type: 'text', text: '带图' }])
    } else {
      expect(prompt).not.toHaveBeenCalled()
      expect(shell.snapshot.draft).toBe(action === 'edit' ? '编辑后' : '带图')
    }
  })

  it('does not bypass a failed native image upload by writing draft bytes', async () => {
    const { root, add, blob, upload, id, hub, shell, prompt } = await setup()
    upload.mockRejectedValueOnce(new Error('upload failed'))
    const image = add()
    await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image]?.status).toBe('error') })
    await expect(hub.flushDraft(id)).rejects.toThrow()
    expect(blob).not.toHaveBeenCalled()
    expect(shell.snapshot.attachmentIds).toEqual([image])
    expect(prompt).not.toHaveBeenCalled()
  })

  it('synchronizes a retried native upload but waits for another gesture before sending', async () => {
    const { root, add, blob, upload, id, shell, prompt, peer } = await setup()
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    upload.mockImplementationOnce(async () => { await gate.promise; throw new Error('upload failed') })
    const image = add()
    shell.submit('queue', 'enter')
    await vi.waitFor(() => { expect(contents(peer.current).attachments[0]?.loaded).toBe(0) })
    gate.resolve(undefined)
    await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image]?.status).toBe('error') })
    expect(shell.snapshot.waitingForAttachments).not.toBe(true)
    expect(blob).not.toHaveBeenCalled()
    root.retryFileUpload(id, image)
    await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image]?.status).toBe('ready') })
    await vi.waitFor(() => { expect(contents(peer.current).attachments[0]?.loaded).toBe(3) }, { timeout: 2000 })
    expect(blob).toHaveBeenCalledOnce()
    expect(blob.mock.calls[0]![0].imageReceipt).toEqual(receipt)
    expect(prompt).not.toHaveBeenCalled()
    shell.submit('queue', 'click')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
    expect(prompt).toHaveBeenCalledOnce()
    expect(prompt.mock.calls[0]![0]).toEqual([{ type: 'file', receiptId: 'local-image' }, { type: 'text', text: '带图' }])
  })

  it.each(['remove', 'disconnect'])('ignores a late reuse acknowledgement after %s', async (action) => {
    const { peer, root, add, blob, shell, prompt, hub, runtime } = await setup()
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    const respond = blob.getMockImplementation()!
    blob.mockImplementationOnce(async (request) => { await gate.promise; return respond(request) })
    const image = add()
    shell.submit('queue', 'enter')
    await vi.waitFor(() => { expect(blob).toHaveBeenCalledOnce() })
    expect(blob.mock.calls[0]![0].imageReceipt).toEqual(receipt)
    expect(contents(peer.current).attachments[0]).toMatchObject({ loaded: 0, blobId: '' })
    if (action === 'remove') {
      expect(shell.removeAttachment(image)).toBe(true)
      root.releaseDraftAttachment(image)
    } else hub.suspendDraftAuthorization()
    gate.resolve(undefined)
    if (action === 'remove') {
      await hub.flushDraft(peer.sessionId)
      expect(contents(peer.current).attachments).toEqual([])
    }
    await runtime.flush()
    expect(shell.snapshot.waitingForAttachments).not.toBe(true)
    expect(prompt).not.toHaveBeenCalled()
    expect(blob).toHaveBeenCalledOnce()
    expect(peer.rpc.writeDraft.mock.calls.some(([request]) => contents(request).attachments.some(row => row.blobId))).toBe(false)
  })

  it.each(['remote-access/denied', 'session/reuse-conflict', 'session/attachment-invalid'])(
    'does not retry with bytes after %s', async (code) => {
      const { peer, add, blob, id, hub } = await setup()
      blob.mockResolvedValueOnce({ ok: false, error: { code } })
      add()
      await expect(hub.flushDraft(id)).rejects.toMatchObject({ code })
      expect(blob).toHaveBeenCalledOnce()
      expect(blob.mock.calls[0]![0].imageReceipt).toEqual(receipt)
      expect(contents(peer.current).attachments[0]).toMatchObject({ loaded: 0, blobId: '' })
    },
  )

  it.each([
    { offset: 2, total: 3 },
    { offset: 0, total: 4, reuseUnavailable: true as const },
    { offset: 3, total: 3, data: 'YWJj' },
    { offset: 3, total: 3, blobId: 'different' },
  ])('rejects an ambiguous acknowledgement without fallback %j', async (reply) => {
    const { peer, add, blob, id, hub } = await setup()
    blob.mockImplementationOnce(async ({ blobId }) => ({ ok: true, value: { blobId, ...reply } }))
    add()
    await expect(hub.flushDraft(id)).rejects.toThrow()
    expect(blob).toHaveBeenCalledOnce()
    expect(blob.mock.calls[0]![0].imageReceipt).toEqual(receipt)
    expect(contents(peer.current).attachments[0]).toMatchObject({ loaded: 0, blobId: '' })
  })

  it('falls back to original bytes only when the Host explicitly reports an expired receipt', async () => {
    const { peer, add, blob, id, hub, fallback } = await setup()
    blob.mockImplementationOnce(async request => request.imageReceipt
      ? { ok: true, value: { blobId: request.blobId, offset: 0, total: 3, reuseUnavailable: true } } : fallback(request))
    add()
    await hub.flushDraft(id)
    const row = contents(peer.current).attachments[0]!
    const base = { sessionId: id, draftGeneration: peer.generation, blobId: row.key, offset: 0, total: 3 }
    expect(blob.mock.calls.map(([request]) => request)).toEqual([{ ...base, imageReceipt: receipt }, { ...base, data: 'YWJj' }])
    expect(row).toMatchObject({ loaded: 3, blobId: row.key })
  })
})

describe('pending image send', () => {
  async function imageDraft(slower: 'draft' | 'message', count = 1) {
    const peer = host('带图')
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pending')
    const c = await client(peer)
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('带图') })
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    if (slower === 'draft') {
      const send = peer.rpc.draftBlob.getMockImplementation()!
      peer.rpc.draftBlob.mockImplementationOnce(async (request) => { await gate.promise; return send(request) })
    } else {
      const upload = vi.mocked(c.runtime.fileUpload.uploadImage)
      const send = upload.getMockImplementation()!
      upload.mockImplementationOnce(async (...args) => { await gate.promise; return send(...args) })
    }
    const files = Array.from({ length: count }, (_, index) => new File(['abc'], `pic${index}.png`, { type: 'image/png' }))
    const images = c.root.createDrafts(c.id, files, true)
    const image = images[0]!
    expect(c.shell.addAttachments(images.map(item => item.id))).toBe(true)
    const flush = c.hub.flushDraft(c.id).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }))
    await vi.waitFor(() => {
      expect(peer.rpc.draftBlob).toHaveBeenCalledOnce()
      expect(c.root.fileUploads.getSnapshot()[image.id]?.status).toBe(slower === 'draft' ? 'ready' : 'uploading')
      expect(contents(peer.current).attachments[0]?.loaded).toBe(slower === 'draft' ? 0 : 3)
    })
    if (slower === 'draft') expect(c.shell.sharedDraft?.view.getSnapshot().pending).toMatchObject(images.map(({ id }) => ({ id })))
    const finish = async (failure?: Error) => {
      if (failure) gate.reject(failure)
      else gate.resolve(undefined)
      const result = await flush
      if (!result.ok) throw result.error
      await c.runtime.flush()
    }
    return { ...c, peer, images, finish }
  }

  it.each([['draft', 'click'], ['message', 'enter'], ['draft', 'enter'], ['message', 'click']] as const)(
    'waits for the %s upload after %s and sends the confirmed revision once', async (slower, gesture) => {
      const { shell, prompt, peer, finish } = await imageDraft(slower)
      vi.useFakeTimers()
      try {
        shell.submit('queue', gesture)
        shell.submit('queue', 'enter')
        await vi.advanceTimersByTimeAsync(15_000)
      } finally { vi.useRealTimers() }
      expect(shell.notices.getSnapshot()?.level).not.toBe('error')
      expect(shell.snapshot.waitingForAttachments).toBe(true)
      expect(prompt).not.toHaveBeenCalled()
      await finish()
      await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
      expect(prompt).toHaveBeenCalledOnce()
      expect(prompt.mock.calls[0]![0]).toEqual([{ type: 'file', receiptId: 'local-image' }, { type: 'text', text: '带图' }])
      expect(prompt.mock.calls[0]![7]).toBe(peer.current.version)
      expect(prompt.mock.calls[0]![8]).toBe(peer.generation)
    },
  )

  it.each(['cancel', 'edit', 'disconnect'])('drops the original request on %s while a message receipt is pending', async (action) => {
    const { shell, hub, prompt, finish } = await imageDraft('message')
    shell.submit('queue', 'click')
    expect(shell.snapshot.waitingForAttachments).toBe(true)
    if (action === 'cancel') shell.cancelPendingSend()
    else if (action === 'edit') shell.setDraft('不要发送')
    else hub.suspendDraftAuthorization()
    await finish()
    expect(shell.snapshot.waitingForAttachments).not.toBe(true)
    expect(prompt).not.toHaveBeenCalled()
    expect(shell.snapshot.draft).toBe(action === 'edit' ? '不要发送' : '带图')
  })

  it('does not send a remote replacement which arrives during a pending image send', async () => {
    const { shell, peer, prompt, finish } = await imageDraft('message')
    shell.submit('queue', 'enter')
    expect(shell.snapshot.waitingForAttachments).toBe(true)
    peer.emit(peer.advance({ document: documentOf('另一端的正文', contents(peer.current).attachments) }))
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('另一端的正文') })
    await finish()
    expect(shell.snapshot.waitingForAttachments).not.toBe(true)
    expect(prompt).not.toHaveBeenCalled()
    expect(shell.snapshot.draft).toBe('另一端的正文')
  })

  async function pendingSteer() {
    const draft = await imageDraft('message')
    const { runtime, shell, id } = draft
    const events = runtime.sessions.binding(id)!.eventSource as MutableSessionEventSource
    events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } })
    await runtime.sessions.updateSessionSnapshot(id, (state) => { state.blank = false; state.running = true })
    shell.submit('steer', 'click')
    expect(shell.snapshot.waitingForAttachments).toBe(true)
    return { ...draft, events }
  }

  it('binds a delayed image steer to the original turn even with repeated queue gestures', async () => {
    const { shell, prompt, finish } = await pendingSteer()
    shell.submit('queue', 'enter')
    await finish()
    await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
    expect(prompt.mock.calls[0]![1]).toBe('steer')
    expect(prompt.mock.calls[0]![4]).toEqual({ startSeq: SessionSeq(1) })
  })

  it('never steers a pending image into the next turn even if running stays true', async () => {
    const { events, shell, prompt, finish } = await pendingSteer()
    events.append({ type: 'event', event: {
      type: 'turn/end', seq: SessionSeq(2), time: 2, data: { turn: 1, reason: { kind: 'completed' } },
    } })
    events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 3, data: { turn: 2 } } })
    await finish()
    await vi.waitFor(() => { expect(shell.notices.getSnapshot() || prompt.mock.calls.length).toBeTruthy() })
    expect(prompt).not.toHaveBeenCalled()
    expect(shell.notices.getSnapshot()?.text).toBe(zh['shared.turnChanged'])
    expect(shell.snapshot.waitingForAttachments).not.toBe(true)
    expect(shell.snapshot.draft).toBe('带图')
  })

  it.each(['send', 'cancel', 'edit'])('waits for a remote image download and its local receipt before delivery (%s)', async (action) => {
    const peer = host('远端图片', [attachment('remote.png', 'image/png')])
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:remote')
    const gate = Promise.withResolvers<undefined>()
    const download = peer.rpc.draftBlob.getMockImplementation()!
    peer.rpc.draftBlob.mockImplementationOnce(async (request) => { await gate.promise; return download(request) })
    const { shell, prompt, runtime } = await client(peer)
    const receipt = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined); receipt.resolve(undefined) })
    await vi.waitFor(() => { expect(peer.rpc.draftBlob).toHaveBeenCalledOnce() })
    const upload = vi.mocked(runtime.fileUpload.uploadImage)
    const send = upload.getMockImplementation()!
    upload.mockImplementationOnce(async (...args) => { await receipt.promise; return send(...args) })
    expect(shell.snapshot.draft).toBe('远端图片')
    expect(shell.snapshot.attachmentIds).toEqual([])
    shell.submit('queue', 'click')
    expect(prompt).not.toHaveBeenCalled()
    expect(shell.snapshot.waitingForAttachments).toBe(true)
    if (action === 'cancel') shell.cancelPendingSend()
    if (action === 'edit') shell.setDraft('新文字')
    gate.resolve(undefined)
    await vi.waitFor(() => { expect(upload).toHaveBeenCalledOnce() })
    expect(shell.snapshot.waitingForAttachments === true).toBe(action === 'send')
    expect(prompt).not.toHaveBeenCalled()
    receipt.resolve(undefined)
    if (action !== 'send') {
      await runtime.flush()
      expect(prompt).not.toHaveBeenCalled()
      expect(shell.snapshot.draft).toBe(action === 'edit' ? '新文字' : '远端图片')
      return
    }
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
    expect(prompt).toHaveBeenCalledOnce()
    expect(prompt.mock.calls[0]![0]).toEqual([{ type: 'file', receiptId: 'local-image' }, { type: 'text', text: '远端图片' }])
  })

  it('does not send a revised caption even when a delayed shared upload finishes normally', async () => {
    const { shell, peer, prompt, finish } = await imageDraft('draft')
    shell.submit('queue', 'click')
    expect(shell.snapshot.waitingForAttachments).toBe(true)
    shell.setDraft('新文字')
    await finish()
    expect(shell.snapshot.waitingForAttachments).not.toBe(true)
    expect(prompt).not.toHaveBeenCalled()
    expect(contents(peer.current)).toMatchObject({ draft: { text: '新文字' }, attachments: [{ loaded: 3 }] })
  })

  it('cancels on shared upload failure and keeps a successful retry separate from sending', async () => {
    const { shell, peer, prompt, finish, runtime } = await imageDraft('draft')
    shell.submit('queue', 'enter')
    expect(shell.snapshot.waitingForAttachments).toBe(true)
    await expect(finish(new Error('shared upload failed'))).rejects.toThrow('shared upload failed')
    await runtime.flush()
    expect(shell.snapshot.waitingForAttachments).not.toBe(true)
    expect(shell.notices.getSnapshot()?.text).toBe(zh['shared.sendCancelled'])
    await shell.sharedDraft!.retry()
    await runtime.flush()
    expect(contents(peer.current).attachments[0]?.loaded).toBe(3)
    expect(shell.snapshot.draft).toBe('带图')
    expect(prompt).not.toHaveBeenCalled()
  })

  it('ignores a late completion after removing one of two images while waiting', async () => {
    const { shell, peer, prompt, finish, root, images } = await imageDraft('draft', 2)
    shell.submit('queue', 'click')
    expect(shell.snapshot.waitingForAttachments).toBe(true)
    expect(shell.removeAttachment(images[0]!.id)).toBe(true)
    root.releaseDraftAttachment(images[0]!.id)
    await finish()
    expect(shell.snapshot.waitingForAttachments).not.toBe(true)
    expect(shell.snapshot.attachmentIds).toEqual([images[1]!.id])
    expect(contents(peer.current).attachments).toMatchObject([{ name: 'pic1.png', loaded: 3 }])
    expect(prompt).not.toHaveBeenCalled()
  })
})

it('blocks partial sends while the peer only has an upload placeholder', async () => {
  const peer = host('不能漏发', [attachment('notes.txt', 'text/plain', false)])
  const { shell, prompt, hub, id } = await client(peer)
  await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot().pending?.[0]?.missing).toBe(true) })
  expect(hub.hasDraftContent(id)).toBe(true)
  shell.submit('queue')
  expect(shell.notices.getSnapshot()?.text).toBe(zh['shared.missing'])
  await hub.flushDraft(id).catch(() => {})
  expect(prompt).not.toHaveBeenCalled()
  expect(shell.snapshot.draft).toBe('不能漏发')
  expect(peer.rpc.draftBlob).not.toHaveBeenCalled()
})

it('publishes a placeholder before the first bytes and persists stable blob IDs, never browser receipts', async () => {
  const peer = host()
  const { shell, root, id } = await client(peer)
  const [file] = root.createDrafts(id, [new File([Uint8Array.of(1, 2, 3)], 'notes.txt', { type: 'text/plain' })], true)
  expect(shell.addAttachments([file!.id])).toBe(true)
  await vi.waitFor(() => { expect(peer.rpc.draftBlob).toHaveBeenCalled() })
  const first = peer.rpc.writeDraft.mock.calls[0]![0]
  expect(first.attachmentCount).toBe(1)
  expect(peer.rpc.writeDraft.mock.invocationCallOrder[0]!).toBeLessThan(peer.rpc.draftBlob.mock.invocationCallOrder[0]!)
  const row = contents(first).attachments[0]!
  expect(row).toMatchObject({ name: 'notes.txt', blobId: '', loaded: 0, size: 3 })
  expect(peer.rpc.draftBlob.mock.calls[0]![0]).toMatchObject({ sessionId: id, blobId: row.key, offset: 0, total: 3, data: 'AQID' })
  await vi.waitFor(() => { expect(contents(peer.current).attachments[0]).toMatchObject({ blobId: row.key, loaded: 3 }) })
  expect(peer.current.document).not.toContain('local-file')
})

it('stops observing after authorization ends and rejects late updates from the withdrawn owner', async () => {
  const peer = host('旧账号草稿')
  const { shell, hub } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('旧账号草稿') })
  hub.resetDraftAuthorization()
  await vi.waitFor(() => { expect(peer.readers).toBe(0) })
  peer.emit(peer.advance({ document: documentOf('撤权后的新内容') }))
  expect(shell.snapshot.draft).toBe('')
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it('does not revive a removed attachment when its in-flight upload completes', async () => {
  const peer = host()
  const gate = Promise.withResolvers<undefined>()
  peer.rpc.draftBlob.mockImplementationOnce(async (request) => {
    await gate.promise
    return { ok: true, value: { blobId: request.blobId, offset: 3, total: 3 } }
  })
  const { shell, root, id, hub } = await client(peer)
  shell.setDraft('仍需保留')
  const [file] = root.createDrafts(id, [new File([Uint8Array.of(1, 2, 3)], 'notes.txt', { type: 'text/plain' })], true)
  shell.addAttachments([file!.id])
  try {
    await vi.waitFor(() => { expect(peer.rpc.draftBlob).toHaveBeenCalledOnce() })
    expect(shell.removeAttachment(file!.id)).toBe(true)
    root.releaseDraftAttachment(file!.id)
  } finally {
    gate.resolve(undefined)
  }
  await hub.flushDraft(id)
  expect(contents(peer.current)).toMatchObject({ draft: { text: '仍需保留' }, attachments: [] })
  expect(shell.snapshot.attachmentIds).toEqual([])
})

it('preserves input after a lost prompt response and prevents blind resubmission', async () => {
  const peer = host()
  const { shell, prompt, runtime } = await client(peer)
  prompt.mockRejectedValueOnce(new Error('connection lost after admission'))
  shell.setDraft('只发送一次')
  shell.submit('queue')
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
  await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
  expect(shell.snapshot.draft).toBe('只发送一次')
  shell.submit('queue')
  await runtime.flush()
  expect(prompt).toHaveBeenCalledOnce()
})

it('keeps an independent plugin prompt outside the draft submission and follows a subsequent remote send', async () => {
  const peer = host('追问')
  const { runtime, shell, id, prompt } = await client(peer, false)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('追问') })
  const scoped = runtime.sessions.scope(id)!.get('conversation') as ConversationController
  await scoped.send('追问')
  expect(prompt.mock.calls[0]![7]).toBeUndefined()
  expect(shell.snapshot.draft).toBe('追问')
  peer.emit(peer.advance({ document: '', summary: '', sentVersion: 4 }))
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it('syncs two independent editors in both directions without requiring an explicit save', async () => {
  const peer = host()
  const a = await client(peer)
  const b = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(2) })
  a.shell.paste('从 Mac 粘贴')
  await vi.waitFor(() => { expect(contents(peer.current).draft.text).toBe('从 Mac 粘贴') })
  peer.emit(peer.current)
  await vi.waitFor(() => { expect(b.shell.snapshot.draft).toBe('从 Mac 粘贴') })
  b.shell.setDraft('手机补充')
  await vi.waitFor(() => { expect(contents(peer.current).draft.text).toBe('手机补充') })
  peer.emit(peer.current)
  await vi.waitFor(() => { expect(a.shell.snapshot.draft).toBe('手机补充') })
  expect(peer.rpc.writeDraft.mock.calls.map(([request]) => request.version)).toEqual([4, 5])
  expect(a.prompt).not.toHaveBeenCalled()
  expect(b.prompt).not.toHaveBeenCalled()
})

it('reports intermediate shared progress and transfers independently decodable contiguous chunks', async () => {
  const peer = host()
  const { shell, root, id } = await client(peer)
  const size = 192 * 1024 + 7
  const bytes = Uint8Array.from({ length: size }, (_, index) => index % 251)
  const [file] = root.createDrafts(id, [new File([bytes], 'large.bin', { type: 'application/octet-stream' })], true)
  expect(shell.addAttachments([file!.id])).toBe(true)
  await vi.waitFor(() => { expect(contents(peer.current).attachments[0]?.blobId).toBeTruthy() }, { timeout: 2500 })
  const rows = peer.rpc.writeDraft.mock.calls.map(([request]) => contents(request).attachments[0]!)
  expect(rows.some(row => row.loaded > 0 && row.loaded < size && !row.blobId)).toBe(true)
  let copied = 0
  const roundtrip = new Uint8Array(size)
  for (const [request] of peer.rpc.draftBlob.mock.calls) {
    expect(request).toMatchObject({ sessionId: id, blobId: rows[0]!.key, offset: copied })
    const chunk = Uint8Array.from(atob(request.data!), char => char.charCodeAt(0))
    expect(chunk.length).toBeLessThanOrEqual(192 * 1024)
    roundtrip.set(chunk, copied)
    copied += chunk.length
  }
  expect(copied).toBe(size)
  expect(roundtrip.every((byte, index) => byte === bytes[index])).toBe(true)
})

it('keeps text and prevents an incomplete send when the peer blob is unavailable', async () => {
  const peer = host('附上报告', [attachment('notes.txt', 'text/plain')])
  peer.rpc.draftBlob.mockRejectedValue(new Error('blob missing'))
  const { shell, prompt, runtime } = await client(peer)
  await vi.waitFor(() => { expect(peer.rpc.draftBlob).toHaveBeenCalled() })
  await vi.waitFor(() => { expect(['error', 'uploading', 'local']).toContain(shell.sharedDraft?.view.getSnapshot().status) })
  expect(shell.snapshot.draft).toBe('附上报告')
  shell.submit('queue')
  await runtime.flush()
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.current.attachmentCount).toBe(1)
})

it('binds writes, blob reads and uploads to the generation confirmed by the Host', async () => {
  const peer = host('保留附件', [attachment('notes.txt', 'text/plain')])
  const { shell, hub, root, id } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.attachmentIds).toHaveLength(1) })
  const [file] = root.createDrafts(id, [new File([Uint8Array.of(1, 2, 3)], 'next.txt', { type: 'text/plain' })], true)
  expect(shell.addAttachments([file!.id])).toBe(true)
  await hub.flushDraft(id)
  expect(peer.rpc.writeDraft).toHaveBeenCalled()
  const blobs = peer.rpc.draftBlob.mock.calls.map(([request]) => request)
  expect(blobs.some(row => row.data === undefined)).toBe(true)
  expect(blobs.some(row => row.data === 'AQID')).toBe(true)
  for (const request of [...blobs, ...peer.rpc.writeDraft.mock.calls.map(([row]) => row)]) {
    expect.soft(request).toMatchObject({ sessionId: id, draftGeneration: peer.generation })
  }
})

it('submits the generation alongside the saved version and request identity', async () => {
  const peer = host('不要发给同名新会话')
  const { shell, prompt } = await client(peer, false)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('不要发给同名新会话') })
  shell.submit('steer')
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
  expect(prompt.mock.calls[0]![3]).toBe('test-submission-1')
  expect(prompt.mock.calls[0]!.slice(7, 9)).toEqual([4, peer.generation])
})

describe('verified relay draft during a restart', () => {
  const route = { serverId: '1234abcd', routeEpoch: 'verified', available: true, continuityEpoch: 'same-share' }
  const suspended = { ...route, available: false, suspended: true as const }
  const resumed = { ...route, routeEpoch: 'resumed' }

  async function opened(attachments: Attachment[] = [], text = 'saved') {
    const peer = host(text, attachments, `zr~1234abcd~${randomUUID()}` as SessionId)
    const c = await client(peer, false)
    c.hub.authorizeDraftRoute(route)
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe(text) })
    const reopen = async (change?: 'revocation' | 'new continuity' | 'still suspended') => {
      c.release()
      await c.runtime.flush()
      if (change === 'revocation') c.hub.authorizeDraftRoute({ ...route, available: false })
      if (change !== 'still suspended') {
        c.hub.authorizeDraftRoute(change === 'new continuity' ? { ...resumed, continuityEpoch: 'other-share' } : resumed)
      }
      const reference = c.runtime.sessions.retain(c.id)
      onTestFinished(() => { reference.release() })
      await reference.ready
      const next = c.hub.shellFor(reference.binding)
      expect(next).not.toBe(c.shell)
      await c.runtime.flush()
      return next
    }
    return { ...c, peer, reopen }
  }

  it('keeps offline edits while the catalog is temporarily absent and clears them on explicit revocation', async () => {
    const { hub, shell, runtime, peer } = await opened()
    hub.authorizeDraftRoute(suspended)
    shell.setDraft('offline edits')
    runtime.sessions.list.update((list) => { list.ids = []; list.byId = {} })
    await runtime.flush()
    expect(shell.snapshot.draft).toBe('offline edits')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    hub.authorizeDraftRoute({ ...route, available: false })
    expect(shell.snapshot.draft).toBe('')
  })

  it.each(['subagent', 'new owner'])('drops the suspended draft on %s after a catalog gap', async (change) => {
    const { hub, shell, runtime, peer, id } = await opened()
    const row = runtime.sessions.list.getSnapshot().byId[id]!
    if (change === 'new owner') hub.suspendDraftAuthorization()
    else hub.authorizeDraftRoute(suspended)
    shell.setDraft('private edit')
    runtime.sessions.list.update((list) => { list.ids = []; list.byId = {} })
    await runtime.flush()
    expect(shell.snapshot.draft).toBe('private edit')
    if (change === 'new owner') hub.authorizeDraftOwner('another-owner')
    else runtime.sessions.list.update((list) => {
      list.ids.push(id)
      list.byId[id] = { ...row, origin: 'subagent', parentId: brandString<SessionId>('zr~1234abcd~parent') }
    })
    await runtime.flush()
    expect(shell.snapshot.draft).toBe('')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it.each(['revocation', 'new continuity'] as const)('discards detached text on %s before rebinding', async (change) => {
    const { hub, shell, peer, reopen } = await opened()
    hub.authorizeDraftRoute(suspended)
    shell.setDraft('private edit')
    peer.rpc.readDraft.mockClear().mockResolvedValue({ ok: false, error: { code: 'offline' } })
    const next = await reopen(change)
    expect(peer.rpc.readDraft).toHaveBeenCalled()
    expect(next.snapshot.draft).toBe('')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it.each(['typing', 'disconnect', 'revocation'])('protects both files during partial draft restoration on %s', async (action) => {
    const rows = [attachment('note.txt', 'text/plain'), attachment('return.txt', 'text/plain')]
    const peer = host('saved', rows, `zr~1234abcd~${randomUUID()}` as SessionId)
    peer.advance({ version: 7 })
    const { draftBlob, writeDraft } = peer.rpc
    const download = draftBlob.getMockImplementation()!
    const delayed = Promise.withResolvers<undefined>()
    draftBlob.mockImplementationOnce(download).mockImplementationOnce(async (request) => {
      await delayed.promise
      return download(request)
    })
    const { shell, hub, runtime, root } = await client(peer, false)
    hub.authorizeDraftRoute(route)
    await vi.waitFor(() => { expect(draftBlob).toHaveBeenCalledTimes(2) })
    expect(draftBlob.mock.calls.map(([request]) => request.blobId)).toEqual(rows.map(row => row.blobId))
    expect(shell.snapshot.draft).toBe('saved')
    if (action === 'revocation') {
      hub.authorizeDraftRoute({ ...route, available: false })
      delayed.resolve(undefined)
      await runtime.flush()
      expect(shell.snapshot).toMatchObject({ draft: '', attachmentIds: [] })
      expect(writeDraft).not.toHaveBeenCalled()
      return
    }
    if (action === 'disconnect') hub.authorizeDraftRoute(suspended)
    shell.setDraft('saved and appended')
    expect(writeDraft).not.toHaveBeenCalled()
    if (action === 'disconnect') hub.authorizeDraftRoute(resumed)
    delayed.resolve(undefined)
    await vi.waitFor(() => { expect(peer.readers).toBe(1) })
    await shell.sharedDraft!.flush()
    const first = writeDraft.mock.calls[0]![0]
    expect(first).toMatchObject({ version: 7, draftGeneration: peer.generation })
    expect(contents(first).draft.text).toBe('saved and appended')
    expect(contents(first).attachments).toEqual(rows)
    const files = root.resolveDraftAttachments(shell.snapshot.attachmentIds)
    expect(files.map(file => file.file.name)).toEqual(['note.txt', 'return.txt'])
    expect(shell.removeAttachment(files[0]!.id)).toBe(true)
    await shell.sharedDraft!.flush()
    expect(contents(peer.current).attachments).toEqual([rows[1]])
  })

  it.each([false, true])('allows editing a remounted draft before relay recovery (image %s)', async (withImage) => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
    const attachments = withImage ? [attachment('pic.png', 'image/png')] : []
    const { hub, shell, peer, reopen, runtime, root } = await opened(attachments)
    if (withImage) await vi.waitFor(() => {
      expect(shell.snapshot.attachmentIds).toHaveLength(1)
      expect(root.fileUploads.getSnapshot()[shell.snapshot.attachmentIds[0]!]?.status).toBe('ready')
    })
    hub.authorizeDraftRoute(suspended)
    shell.setDraft('before remount')
    for (const rpc of Object.values(peer.rpc)) rpc.mockClear()
    const next = await reopen('still suspended')
    expect(next.snapshot.draft).toBe('before remount')
    next.setDraft('edited before reconnect')
    await runtime.flush()
    expect(next.snapshot.draft).toBe('edited before reconnect')
    for (const rpc of Object.values(peer.rpc)) expect(rpc).not.toHaveBeenCalled()
    hub.authorizeDraftRoute(resumed)
    await next.sharedDraft!.flush()
    expect(contents(peer.current).draft.text).toBe('edited before reconnect')
    expect(contents(peer.current).attachments).toEqual(attachments)
    expect(next.snapshot.attachmentIds).toHaveLength(attachments.length)
    if (withImage) {
      expect(runtime.fileUpload.uploadImage).toHaveBeenCalledOnce()
      expect(peer.rpc.draftBlob.mock.calls.some(([request]) => request.data !== undefined)).toBe(false)
    }
  })

  it.each(['saved', 'offline edits'])('shows %s through a failed read and a delayed retry after remount', async (text) => {
    const { hub, shell, peer, reopen, runtime } = await opened()
    hub.authorizeDraftRoute(suspended)
    if (text !== 'saved') shell.setDraft(text)
    peer.rpc.readDraft.mockClear().mockResolvedValueOnce({ ok: false, error: { code: 'offline' } })
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
    peer.rpc.readDraft.mockReturnValueOnce(pending.promise)
    const next = await reopen()
    expect(peer.rpc.readDraft).toHaveBeenCalled()
    expect(next.snapshot.draft).toBe(text)
    expect(next.sharedDraft!.view.getSnapshot().status).toBe('local')
    next.setDraft(`${text} continued`)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    const retry = next.sharedDraft!.retry()
    await runtime.flush()
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(2)
    expect(next.snapshot.draft).toBe(`${text} continued`)
    pending.resolve({ ok: true, value: peer.current })
    await retry
    await next.sharedDraft!.flush()
    expect(next.snapshot.draft).toBe(`${text} continued`)
    expect(contents(peer.current).draft.text).toBe(`${text} continued`)
  })

  it('discards a parked edit if the delayed read identifies a different generation', async () => {
    const { hub, shell, peer, reopen, runtime } = await opened()
    hub.authorizeDraftRoute(suspended)
    shell.setDraft('private edit')
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
    peer.rpc.readDraft.mockClear().mockReturnValueOnce(pending.promise)
    const next = await reopen()
    expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    pending.resolve({ ok: true, value: peer.advance({ generation: randomUUID(), document: '', summary: '' }) })
    await runtime.flush()
    expect(next.snapshot.draft).toBe('')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it.each(['sent', 'cleared', 'revoked', 'owner changed'])('does not restore %s text when remounted offline', async (action) => {
    const { hub, shell, peer, reopen, prompt } = await opened()
    if (action === 'sent') {
      shell.submit('steer')
      await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce(); expect(shell.snapshot.draft).toBe('') })
    } else if (action === 'cleared') {
      shell.setDraft('')
      await shell.sharedDraft!.flush()
    } else if (action === 'owner changed') hub.authorizeDraftOwner('different-owner')
    else hub.authorizeDraftRoute({ ...route, available: false })
    peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'offline' } })
    const next = await reopen()
    expect(next.snapshot.draft).toBe('')
  })

  describe('online remount', () => {
    type Opened = Awaited<ReturnType<typeof opened>>

    async function settled(c: Opened, shell: Opened['shell'], text: string, rows: readonly Attachment[]) {
      await vi.waitFor(() => {
        const view = shell.sharedDraft!.view.getSnapshot()
        expect(view.conflict).toBeUndefined()
        expect(view).toMatchObject({ status: 'synced' })
        expect(shell.snapshot.draft).toBe(text)
        expect(shell.snapshot.attachmentIds).toHaveLength(rows.length)
        expect(c.root.resolveDraftAttachments(shell.snapshot.attachmentIds).map(item => item.file.name))
          .toEqual(rows.map(row => row.name))
        expect(c.peer.readers).toBe(1)
      })
      for (const id of shell.snapshot.attachmentIds) {
        await vi.waitFor(() => { expect(c.root.fileUploads.getSnapshot()[id]?.status).toBe('ready') })
      }
      expect(shell.sharedDraft!.view.getSnapshot().conflict).toBeUndefined()
    }

    async function detach(c: Opened) {
      c.release()
      await c.runtime.flush()
    }

    async function retain(c: Opened) {
      const reference = c.runtime.sessions.retain(c.id)
      onTestFinished(() => { reference.release() })
      await reference.ready
      const shell = c.hub.shellFor(reference.binding)
      await c.runtime.flush()
      return { reference, shell }
    }

    it.each([
      ['text and two images', 'saved', ['one.png', 'two.png']],
      ['image only', '', ['pic.png']],
      ['text only', 'saved', []],
    ] as const)('keeps %s intact across an online remount', async (_name, text, names) => {
      const rows = names.map(name => attachment(name, 'image/png'))
      const c = await opened(rows, text)
      await settled(c, c.shell, text, rows)
      await detach(c)
      const { shell: next } = await retain(c)
      expect(next).not.toBe(c.shell)
      await settled(c, next, text, rows)
      expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
      expect(c.peer.rpc.draftBlob.mock.calls.every(([request]) => request.data === undefined)).toBe(true)
      expect(c.prompt).not.toHaveBeenCalled()
      expect(contents(c.peer.current)).toEqual({ draft: { text, references: [] }, attachments: rows })
      expect(next.notices.getSnapshot()?.level).not.toBe('error')
    })

    it('waits for a delayed Host read after an online remount without losing the shared image', async () => {
      const rows = [attachment('pic.png', 'image/png')]
      const c = await opened(rows)
      await settled(c, c.shell, 'saved', rows)
      const reads = c.peer.rpc.readDraft.mock.calls.length
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof c.peer.rpc.readDraft>>>()
      onTestFinished(() => { pending.resolve({ ok: true, value: c.peer.current }) })
      c.peer.rpc.readDraft.mockReturnValueOnce(pending.promise)
      await detach(c)
      const { shell: next } = await retain(c)
      expect(next).not.toBe(c.shell)
      expect(c.peer.rpc.readDraft).toHaveBeenCalledTimes(reads + 1)
      expect(next.snapshot.attachmentIds).toEqual([])
      expect(next.sharedDraft!.view.getSnapshot().conflict).toBeUndefined()
      expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
      pending.resolve({ ok: true, value: c.peer.current })
      await settled(c, next, 'saved', rows)
      expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
      expect(c.prompt).not.toHaveBeenCalled()
      expect(contents(c.peer.current)).toEqual({ draft: { text: 'saved', references: [] }, attachments: rows })
    })

    it('keeps the shared images in order across repeated online remounts', async () => {
      const rows = [attachment('one.png', 'image/png'), attachment('two.png', 'image/png')]
      const c = await opened(rows)
      await settled(c, c.shell, 'saved', rows)
      const reads = c.peer.rpc.readDraft.mock.calls.length
      await detach(c)
      let previous = c.shell
      for (const round of [1, 2]) {
        const { reference, shell: next } = await retain(c)
        expect(next).not.toBe(previous)
        await settled(c, next, 'saved', rows)
        previous = next
        if (round < 2) {
          reference.release()
          await c.runtime.flush()
        }
      }
      expect(c.peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
      expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
      expect(c.prompt).not.toHaveBeenCalled()
      expect(contents(c.peer.current)).toEqual({ draft: { text: 'saved', references: [] }, attachments: rows })
    })

    it('adopts remote updates before and after an online remount without conflict or write', async () => {
      const before = [attachment('before.png', 'image/png')]
      const after = [attachment('after.png', 'image/png')]
      const c = await opened(before)
      await settled(c, c.shell, 'saved', before)
      const beforeIds = [...c.shell.snapshot.attachmentIds]
      await detach(c)
      c.peer.advance({ document: documentOf('remote newer', after), summary: 'remote newer', attachmentCount: after.length })
      const { shell: next } = await retain(c)
      expect(next).not.toBe(c.shell)
      await settled(c, next, 'remote newer', after)
      expect(c.root.resolveDraftAttachments(beforeIds)).toEqual([])
      const afterIds = [...next.snapshot.attachmentIds]
      const later = [attachment('later.png', 'image/png')]
      c.peer.emit(c.peer.advance({
        document: documentOf('remote follow-up', later), summary: 'remote follow-up', attachmentCount: later.length,
      }))
      await settled(c, next, 'remote follow-up', later)
      expect(c.root.resolveDraftAttachments(afterIds)).toEqual([])
      expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
      expect(c.prompt).not.toHaveBeenCalled()
      expect(next.sharedDraft!.view.getSnapshot().conflict).toBeUndefined()
    })

    it('releases the old shared image when the Host generation changes to an empty document across an online remount', async () => {
      const rows = [attachment('pic.png', 'image/png')]
      const c = await opened(rows)
      await settled(c, c.shell, 'saved', rows)
      const oldIds = [...c.shell.snapshot.attachmentIds]
      await detach(c)
      c.peer.advance({ generation: randomUUID(), document: '', summary: '', attachmentCount: 0 })
      const { shell: next } = await retain(c)
      expect(next).not.toBe(c.shell)
      await vi.waitFor(() => {
        const view = next.sharedDraft!.view.getSnapshot()
        expect(view.conflict).toBeUndefined()
        expect(view).toMatchObject({ status: 'synced' })
      })
      expect(next.snapshot.draft).toBe('')
      expect(next.snapshot.attachmentIds).toEqual([])
      expect(c.root.resolveDraftAttachments(oldIds)).toEqual([])
      expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
      expect(c.prompt).not.toHaveBeenCalled()
      expect(contents(c.peer.current)).toEqual({ draft: { text: '', references: [] }, attachments: [] })
    })

    it('saves a real edit made before switching away and reopens it online with the image', async () => {
      const rows = [attachment('pic.png', 'image/png')]
      const c = await opened(rows)
      await settled(c, c.shell, 'saved', rows)
      c.shell.setDraft('saved and edited')
      await detach(c)
      await vi.waitFor(() => { expect(contents(c.peer.current).draft.text).toBe('saved and edited') })
      expect(c.peer.rpc.writeDraft).toHaveBeenCalledOnce()
      expect(contents(c.peer.current).attachments).toEqual(rows)
      const { shell: next } = await retain(c)
      expect(next).not.toBe(c.shell)
      await settled(c, next, 'saved and edited', rows)
      await next.sharedDraft!.flush()
      expect(c.peer.rpc.writeDraft).toHaveBeenCalledOnce()
      expect(c.peer.rpc.writeDraft.mock.calls[0]![0]).toMatchObject({ version: 4, draftGeneration: c.peer.generation })
      expect(next.sharedDraft!.view.getSnapshot().conflict).toBeUndefined()
      expect(c.prompt).not.toHaveBeenCalled()
      expect(contents(c.peer.current)).toEqual({ draft: { text: 'saved and edited', references: [] }, attachments: rows })
    })

    it('keeps a real conflict when local typing races the first Host read after an online remount', async () => {
      const c = await opened()
      const reads = c.peer.rpc.readDraft.mock.calls.length
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof c.peer.rpc.readDraft>>>()
      onTestFinished(() => { pending.resolve({ ok: true, value: c.peer.current }) })
      c.peer.rpc.readDraft.mockReturnValueOnce(pending.promise)
      await detach(c)
      const { shell: next } = await retain(c)
      expect(next).not.toBe(c.shell)
      expect(c.peer.rpc.readDraft).toHaveBeenCalledTimes(reads + 1)
      next.setDraft('本地唯一输入')
      const remote = c.peer.advance({ document: documentOf('远端另一段文字'), summary: '远端另一段文字' })
      pending.resolve({ ok: true, value: remote })
      await vi.waitFor(() => {
        expect(next.sharedDraft!.view.getSnapshot()).toMatchObject({
          status: 'conflict',
          conflict: { local: '本地唯一输入', remote: '远端另一段文字', sent: false },
        })
      })
      expect(next.snapshot.draft).toBe('本地唯一输入')
      expect(contents(c.peer.current).draft.text).toBe('远端另一段文字')
      expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
      expect(c.prompt).not.toHaveBeenCalled()
    })

    it('keeps an in-flight image upload under its original key across an online remount', async () => {
      const c = await opened()
      await settled(c, c.shell, 'saved', [])
      const gate = Promise.withResolvers<undefined>()
      onTestFinished(() => { gate.resolve(undefined) })
      const send = c.peer.rpc.draftBlob.getMockImplementation()!
      c.peer.rpc.draftBlob.mockImplementationOnce(async (request) => {
        await gate.promise
        return send(request)
      })
      const [image] = c.root.createDrafts(c.id, [new File([Uint8Array.of(1, 2, 3)], 'uploading.png', { type: 'image/png' })], true)
      expect(c.shell.addAttachments([image!.id])).toBe(true)
      const flushing = c.hub.flushDraft(c.id).catch(() => {})
      await vi.waitFor(() => { expect(c.peer.rpc.draftBlob).toHaveBeenCalledOnce() })
      const placeholder = contents(c.peer.current).attachments[0]!
      expect(placeholder).toMatchObject({ name: 'uploading.png', size: 3, blobId: '', loaded: 0 })
      expect(contents(c.peer.current).draft.text).toBe('saved')
      await detach(c)
      const { shell: next } = await retain(c)
      expect(next).not.toBe(c.shell)
      gate.resolve(undefined)
      await flushing
      await c.runtime.flush()
      await vi.waitFor(() => {
        const view = next.sharedDraft!.view.getSnapshot()
        expect(view.conflict).toBeUndefined()
        expect(view).toMatchObject({ status: 'synced' })
        expect(next.snapshot.draft).toBe('saved')
        expect(next.snapshot.attachmentIds).toHaveLength(1)
        expect(c.root.resolveDraftAttachments(next.snapshot.attachmentIds).map(item => item.file.name)).toEqual(['uploading.png'])
        expect(contents(c.peer.current).attachments).toEqual([{ ...placeholder, blobId: placeholder.key, loaded: 3 }])
      }, { timeout: 3000 })
      expect(next.sharedDraft!.view.getSnapshot().conflict).toBeUndefined()
      expect(c.prompt).not.toHaveBeenCalled()
      const uploads = c.peer.rpc.draftBlob.mock.calls.filter(([request]) => request.data !== undefined)
      expect(uploads.length).toBeGreaterThanOrEqual(1)
      expect(uploads.every(([request]) => request.blobId === placeholder.key)).toBe(true)
      expect(contents(c.peer.current).attachments).toHaveLength(1)
    })

    it.each(['owner', 'route'] as const)('does not restore a shared image after %s revocation across an online remount', async (revocation) => {
      const rows = [attachment('pic.png', 'image/png')]
      const c = await opened(rows)
      await settled(c, c.shell, 'saved', rows)
      const oldIds = [...c.shell.snapshot.attachmentIds]
      await detach(c)
      if (revocation === 'owner') c.hub.resetDraftAuthorization()
      else c.hub.authorizeDraftRoute({ ...route, available: false })
      const reads = c.peer.rpc.readDraft.mock.calls.length
      const { shell: next } = await retain(c)
      expect(next).not.toBe(c.shell)
      await c.runtime.flush()
      expect(next.snapshot.draft).toBe('')
      expect(next.snapshot.attachmentIds).toEqual([])
      expect(c.root.resolveDraftAttachments(oldIds)).toEqual([])
      expect(c.peer.rpc.readDraft).toHaveBeenCalledTimes(reads)
      expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
      expect(c.prompt).not.toHaveBeenCalled()
    })
  })
})

it('isolates unsaved local edits when the same session ID and revision return under another generation', async () => {
  const original = host()
  const old = await client(original)
  await vi.waitFor(() => { expect(original.readers).toBe(1) })
  old.hub.suspendDraftAuthorization()
  old.shell.setDraft('仅属于旧会话的草稿')
  expect(old.shell.snapshot.draft).toBe('仅属于旧会话的草稿')
  const replacement = host('', [], original.sessionId)
  const fresh = await client(replacement)
  await vi.waitFor(() => { expect(replacement.readers).toBe(1) })
  await fresh.hub.flushDraft(fresh.id)
  expect.soft(fresh.shell.snapshot.draft).toBe('')
  expect.soft(replacement.rpc.writeDraft).not.toHaveBeenCalled()
  expect(replacement.current.document).toBe('')
  expect(fresh.prompt).not.toHaveBeenCalled()
})

it('recovers unsaved edits after reopening the same generation under the same owner', async () => {
  const peer = host()
  const old = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  old.hub.suspendDraftAuthorization()
  old.shell.setDraft('重连后保留')
  await vi.waitFor(() => { expect(peer.readers).toBe(0) })
  const reopened = await client(peer)
  await vi.waitFor(() => { expect(reopened.shell.snapshot.draft).toBe('重连后保留') })
  await reopened.hub.flushDraft(reopened.id)
  expect(contents(peer.current).draft.text).toBe('重连后保留')
  expect(reopened.prompt).not.toHaveBeenCalled()
})

it('protects a configured blank and preserves its configured flag through edits, clear and attachment upload', async () => {
  const peer = host()
  peer.advance({ document: JSON.stringify({ draft: { text: '', references: [] }, attachments: [], configured: true }) })
  const { shell, hub, id, root } = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  expect.soft(hub.hasDraftContent(id)).toBe(true)
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  shell.setDraft('临时文字')
  await hub.flushDraft(id)
  expect.soft(contents(peer.current)).toMatchObject({ configured: true, draft: { text: '临时文字' } })
  shell.setDraft('')
  await hub.flushDraft(id)
  expect.soft(contents(peer.current)).toMatchObject({ configured: true, draft: { text: '' } })
  expect.soft(hub.hasDraftContent(id)).toBe(true)
  const [file] = root.createDrafts(id, [new File([Uint8Array.of(1, 2, 3)], 'notes.txt', { type: 'text/plain' })], true)
  shell.addAttachments([file!.id])
  await hub.flushDraft(id)
  expect(contents(peer.current)).toMatchObject({ configured: true, attachments: [{ loaded: 3 }] })
})

it.each(['deleted', 'sent'])('resets the configured flag after the draft was %s', async (action) => {
  const peer = host()
  const frame = peer.advance({ document: JSON.stringify({ draft: { text: '', references: [] }, attachments: [], configured: true }) })
  const { hub, id, shell } = await client(peer)
  await vi.waitFor(() => { expect(hub.hasDraftContent(id)).toBe(true) })
  if (action === 'sent') {
    peer.emit(peer.advance({ document: JSON.stringify({ draft: { text: '首发', references: [] }, attachments: [], configured: true }) }))
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('首发') })
  }
  peer.emit(peer.advance({ document: '', ...(action === 'sent' ? { sentVersion: frame.version + 1 } : {}) }))
  await vi.waitFor(() => { expect(hub.hasDraftContent(id)).toBe(false) })
  shell.setDraft('下一份')
  await hub.flushDraft(id)
  expect(contents(peer.current)).not.toHaveProperty('configured', true)
})

it('migrates an authorized legacy local draft once without resurrecting it after a remote send', async () => {
  const peer = host()
  peer.advance({ version: 0 })
  localStorage.setItem(`dsh.conversation.${peer.sessionId}`, JSON.stringify({ draft: '本地旧稿', view: 'trajectory' }))
  const a = await client(peer)
  await vi.waitFor(() => { expect(a.shell.snapshot.draft).toBe('本地旧稿') })
  await a.hub.flushDraft(a.id)
  expect(contents(peer.current).draft.text).toBe('本地旧稿')
  peer.emit(peer.advance({ sentVersion: peer.current.version, document: '', summary: '' }))
  await vi.waitFor(() => { expect(a.shell.snapshot.draft).toBe('') })
  const b = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(2) })
  await b.hub.flushDraft(b.id)
  expect(b.shell.snapshot.draft).toBe('')
  expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
})

it('preserves both legacy and Host text for review without silently overwriting the Host', async () => {
  const peer = host('已同步的草稿')
  localStorage.setItem(`dsh.conversation.${peer.sessionId}`, JSON.stringify({ draft: '浏览器旧稿' }))
  const { shell, prompt } = await client(peer)
  await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot()).toMatchObject({ status: 'conflict',
    conflict: { local: '浏览器旧稿', remote: '已同步的草稿' } }) })
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  expect(prompt).not.toHaveBeenCalled()
})

it('restores the ordinary follow-up after the queue editor vacates the input', async () => {
  const peer = host('原普通追问')
  const { shell, queue, hub, id } = await client(peer, false)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('原普通追问') })
  queue.busy = true
  shell.adoptDraft('队列项', [])
  shell.setDraft('修改后的队列项')
  queue.busy = false
  shell.adoptDraft('', [])
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('原普通追问') })
  await hub.flushDraft(id)
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it('accepts a new follow-up after a remote send and ignores its delayed empty frame', async () => {
  const peer = host('上一条消息')
  const { shell, hub, id, prompt } = await client(peer, false)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('上一条消息') })
  const sent = peer.advance({ sentVersion: 4, document: '', summary: '' })
  peer.emit(sent)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  shell.setDraft('本次追问')
  await hub.flushDraft(id)
  peer.emit(sent)
  peer.emit({ ...peer.current, viewers: 3 })
  await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot().viewers).toBe(3) })
  expect(shell.snapshot.draft).toBe('本次追问')
  expect(contents(peer.current).draft.text).toBe('本次追问')
  expect(peer.rpc.writeDraft.mock.calls.map(([request]) => request.version)).toEqual([5])
  expect(prompt).not.toHaveBeenCalled()
})

it.each(['command', 'quote'])('keeps nonempty native draft text for a standalone %s chip', async (kind) => {
  const peer = host()
  const { shell, hub, id } = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  if (kind === 'command') {
    shell.setDraft('/goal ')
    expect(shell.beginCommand({ name: 'goal', token: '/goal ', submit: async () => ({ kind: 'success' }) },
      { start: 0, end: '/goal '.length, draftRev: shell.snapshot.draftRev })).toBe(true)
    expect(shell.draftSnapshot.command?.token).toBe('/goal ')
    expect(shell.draftSnapshot.text.trim()).toBe('/goal')
  } else {
    expect(shell.insertQuote('单独引用')).toBe(true)
    expect(shell.draftSnapshot.quotes?.[0]?.text).toBe('单独引用')
    expect(shell.draftSnapshot.text).toContain('单独引用')
  }
  await hub.flushDraft(id)
  expect(hub.hasDraftContent(id)).toBe(true)
  expect(contents(peer.current).draft).toEqual(shell.draftSnapshot)
})

it.each(['', '原文'])('preserves the offline editor journal when a sibling observes its unchanged baseline %j', async (text) => {
  const peer = host(text)
  const a = await client(peer)
  const b = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(2) })
  a.hub.suspendDraftAuthorization()
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  a.shell.setDraft('A 离线补充')
  peer.emit({ ...peer.current, viewers: 1 })
  await vi.waitFor(() => { expect(b.shell.sharedDraft?.view.getSnapshot().viewers).toBe(1) })
  await b.hub.flushDraft(b.id)
  expect(b.shell.snapshot.draft).toBe(text)
  b.hub.suspendDraftAuthorization()
  const reopened = await client(peer)
  await vi.waitFor(() => { expect(reopened.shell.snapshot.draft).toBe('A 离线补充') })
  await reopened.hub.flushDraft(reopened.id)
  expect(contents(peer.current).draft.text).toBe('A 离线补充')
})

it('retains top-level configured when the existing document omits the flag and text is erased', async () => {
  const peer = host('只清除正文')
  peer.advance({ configured: true })
  const { hub, id, shell } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('只清除正文') })
  shell.setDraft('')
  await hub.flushDraft(id)
  expect.soft(hub.hasDraftContent(id)).toBe(true)
  expect(contents(peer.current)).toMatchObject({ configured: true, draft: { text: '' } })
})

it('explicitly retries an unknown submission with its original mode, request, version and generation', async () => {
  const peer = host('确认结果')
  const { shell, prompt, runtime, id } = await client(peer, false)
  // TestSessions always mints an ID. Match native beginSubmission when a retry supplies its original ID.
  const session = runtime.sessions.binding(id)!.session
  const begin = session.beginSubmission.bind(session)
  vi.spyOn(session, 'beginSubmission').mockImplementation(input => input.requestId
    ? { requestId: input.requestId, abandon: () => {} } : begin(input))
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('确认结果') })
  prompt.mockRejectedValueOnce(new Error('connection lost after admission'))
  shell.submit('steer')
  await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
  const reads = peer.rpc.readDraft.mock.calls.length
  await shell.sharedDraft!.retry()
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledTimes(2) })
  expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
  for (const args of prompt.mock.calls) {
    expect(args[1]).toBe('steer')
    expect(args[3]).toBe('test-submission-1')
    expect(args.slice(7, 9)).toEqual([4, peer.generation])
  }
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
})

it('can send the ordinary attachment after the queue editor releases displaced attachments', async () => {
  const peer = host('普通追问', [attachment('notes.txt', 'text/plain')])
  const { shell, queue, root, prompt } = await client(peer, false)
  await vi.waitFor(() => { expect(shell.snapshot.attachmentIds).toHaveLength(1) })
  queue.busy = true
  const displaced = shell.adoptDraft('正在改队列消息', [])!
  expect(displaced).toHaveLength(1)
  root.releaseDraftAttachments(root.resolveDraftAttachments(displaced))
  queue.busy = false
  shell.adoptDraft('', [])
  await vi.waitFor(() => {
    expect(shell.snapshot.draft).toBe('普通追问')
    const restored = root.resolveDraftAttachments(shell.snapshot.attachmentIds)
    expect(restored).toHaveLength(1)
    expect(root.fileUploads.getSnapshot()[restored[0]!.id]?.status).toBe('ready')
  })
  shell.submit('queue')
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
  expect(prompt.mock.calls[0]![0]).toEqual([{ type: 'file', receiptId: 'local-file' }, { type: 'text', text: '普通追问' }])
})

it('does not write a late completion after the Host deleted the pending attachment', async () => {
  const peer = host()
  const gate = Promise.withResolvers<undefined>()
  peer.rpc.draftBlob.mockImplementationOnce(async (request) => {
    await gate.promise
    return { ok: true, value: { blobId: request.blobId, offset: 3, total: 3 } }
  })
  const { root, shell, hub, id, runtime } = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  const [file] = root.createDrafts(id, [new File([Uint8Array.of(1, 2, 3)], 'notes.txt', { type: 'text/plain' })], true)
  shell.addAttachments([file!.id])
  const pending = hub.flushDraft(id).catch(() => {})
  try {
    await vi.waitFor(() => { expect(peer.rpc.draftBlob).toHaveBeenCalledOnce() })
    expect(peer.current.attachmentCount).toBe(1)
    peer.rpc.writeDraft.mockClear()
    peer.emit(peer.advance({ document: '', attachmentCount: 0 }))
    await runtime.flush()
  } finally { gate.resolve(undefined) }
  await pending
  await runtime.flush()
  expect.soft(peer.rpc.writeDraft).not.toHaveBeenCalled()
  expect.soft(shell.snapshot.attachmentIds).toEqual([])
  expect(peer.current.document).toBe('')
})

it('stops a pending editor submission when its save conflicts with a newer Host version', async () => {
  const peer = host('原稿')
  const { shell, prompt, runtime } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('原稿') })
  shell.setDraft('窗口 A')
  peer.advance({ document: documentOf('窗口 B') })
  shell.submit('queue')
  await vi.waitFor(() => { expect(peer.rpc.writeDraft).toHaveBeenCalled() })
  await runtime.flush()
  expect(prompt).not.toHaveBeenCalled()
  expect(contents(peer.current).draft.text).toBe('窗口 B')
  expect(shell.snapshot.draft).toBe('窗口 A')
  expect(shell.sharedDraft?.view.getSnapshot().status).toBe('conflict')
})

it('does not revive an accepted local first prompt on a delayed pre-send frame', async () => {
  const peer = host()
  const { shell, prompt, runtime, hub, id } = await client(peer)
  shell.setDraft('一次首发')
  await hub.flushDraft(id)
  const stale = peer.current
  shell.submit('queue')
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  peer.emit(stale)
  await runtime.flush()
  expect(shell.snapshot.draft).toBe('')
  expect(hub.hasDraftContent(id)).toBe(false)
})

it('blocks subsequent writes after remote-access/denied', async () => {
  const peer = host('已有草稿')
  const { shell, hub, id } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('已有草稿') })
  peer.rpc.writeDraft.mockResolvedValue({ ok: false, error: { code: 'remote-access/denied' } })
  shell.setDraft('撤权时修改')
  await expect(hub.flushDraft(id)).rejects.toThrow()
  shell.setDraft('撤权后修改')
  await hub.flushDraft(id).catch(() => {})
  expect.soft(peer.rpc.writeDraft).toHaveBeenCalledOnce()
  await vi.waitFor(() => { expect(peer.readers).toBe(0) })
})

it('retains the disconnected editor journal when a sibling receives a newer revision without editing', async () => {
  const peer = host('共同基线')
  const a = await client(peer)
  const b = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(2) })
  a.hub.suspendDraftAuthorization()
  a.shell.setDraft('离线窗口的改动')
  peer.emit(peer.advance({ document: documentOf('远端最新版本') }))
  await vi.waitFor(() => { expect(b.shell.snapshot.draft).toBe('远端最新版本') })
  await b.hub.flushDraft(b.id)
  b.hub.suspendDraftAuthorization()
  const reopened = await client(peer)
  await vi.waitFor(() => { expect(reopened.shell.sharedDraft?.view.getSnapshot()).toMatchObject({
    status: 'conflict', conflict: { local: '离线窗口的改动', remote: '远端最新版本' },
  }) })
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it.each(['local', 'Zen'])('sends the first prompt and follow-up of a known %s side session without draft RPCs', async (route) => {
  const peer = host('', [], route === 'Zen' ? `zr~1234abcd~${randomUUID()}` as SessionId : undefined)
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'session/not-found' } })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:side')
  const { shell, runtime, root, prompt, id } = await client(peer, true, 'side')
  await runtime.flush()
  expect(runtime.sessions.list.getSnapshot().byId[id]?.origin).toBe('side')
  expect.soft(peer.rpc.readDraft).not.toHaveBeenCalled()
  for (const [index, text] of ['侧会话首发', '侧会话追问'].entries()) {
    if (index === 1) await runtime.sessions.updateSessionSnapshot(id, (state) => { state.blank = false })
    const file = new File([Uint8Array.of(1, 2, 3)], `${index}.png`, { type: 'image/png' })
    const [image] = root.createDrafts(id, [file], true)
    expect(shell.addAttachments([image!.id])).toBe(true)
    await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image!.id]?.status).toBe('ready') })
    shell.setDraft(text)
    shell.submit('queue')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
    expect(shell.snapshot.attachmentIds).toEqual([])
    expect(prompt).toHaveBeenCalledTimes(index + 1)
    const args = prompt.mock.calls[index]!
    expect(args[0]).toEqual([{ type: 'file', receiptId: 'local-image' }, { type: 'text', text }])
    expect(args[3]).toBe(`test-submission-${index + 1}`)
    expect(args[7]).toBeUndefined()
    expect(args[8]).toBeUndefined()
  }
  expect(runtime.fileUpload.uploadImage).toHaveBeenCalledTimes(2)
  for (const rpc of Object.values(peer.rpc)) expect(rpc).not.toHaveBeenCalled()
})

it('resumes a local side session with text-only prompts after the owner reconnects', async () => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'session/not-found' } })
  const { shell, runtime, hub, prompt, id } = await client(peer, true, 'side')
  await runtime.flush()
  shell.setDraft('首发文字')
  shell.submit('queue')
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  await runtime.sessions.updateSessionSnapshot(id, (state) => { state.blank = false })
  hub.suspendDraftAuthorization()
  hub.authorizeDraftOwner('local-owner')
  await runtime.flush()
  shell.setDraft('重连追问')
  shell.submit('queue')
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  expect(prompt.mock.calls.map(args => args[0])).toEqual([
    [{ type: 'text', text: '首发文字' }], [{ type: 'text', text: '重连追问' }],
  ])
  for (const args of prompt.mock.calls) {
    expect(args[7]).toBeUndefined()
    expect(args[8]).toBeUndefined()
  }
  for (const rpc of Object.values(peer.rpc)) expect(rpc).not.toHaveBeenCalled()
})

it.each(['offline', 'owner revoked', 'route revoked'])('blocks native side session prompts when %s', async (reason) => {
  const peer = host('', [], reason === 'route revoked' ? `zr~1234abcd~${randomUUID()}` as SessionId : undefined)
  const { shell, runtime, hub, prompt } = await client(peer, true, 'side')
  await runtime.flush()
  if (reason === 'offline') hub.suspendDraftAuthorization()
  else if (reason === 'owner revoked') hub.resetDraftAuthorization()
  else hub.authorizeDraftRoute({ serverId: '1234abcd', routeEpoch: 'route-1', available: false })
  shell.setDraft('不可发送')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
  for (const rpc of Object.values(peer.rpc)) expect(rpc).not.toHaveBeenCalled()
})

it('recognizes a side session listed after binding and blocks the same shell once the row disappears', async () => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'session/not-found' } })
  const { runtime, shell, id, prompt } = await client(peer, true, 'unlisted')
  await runtime.flush()
  expect(runtime.sessions.list.getSnapshot().byId[id]).toBeUndefined()
  shell.setDraft('身份未确认')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.readDraft).not.toHaveBeenCalled()
  runtime.sessions.list.update((list) => {
    list.ids.push(id)
    list.byId[id] = { id, origin: 'side', parentId: brandString<SessionId>('parent'), displayTitle: 'Side',
      running: false, blank: true, updatedAt: 1, retainedBy: {} }
  })
  await runtime.flush()
  shell.setDraft('身份已确认')
  shell.submit('queue')
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  expect(prompt).toHaveBeenCalledOnce()
  expect(prompt.mock.calls[0]![0]).toEqual([{ type: 'text', text: '身份已确认' }])
  expect(peer.rpc.readDraft).not.toHaveBeenCalled()
  runtime.sessions.list.update((list) => { list.ids = []; list.byId = {} })
  await runtime.flush()
  shell.setDraft('目录已撤销')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).toHaveBeenCalledOnce()
})

it('does not reuse side session privileges after an owner change and ordinary rebind of the same ID', async () => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'session/not-found' } })
  const { runtime, hub, shell, id, release, prompt } = await client(peer, true, 'side')
  await runtime.flush()
  expect(peer.rpc.readDraft).not.toHaveBeenCalled()
  hub.resetDraftAuthorization()
  release()
  await runtime.sessions.remove(id)
  await runtime.sessions.add({ id, session: { prompt } })
  hub.authorizeDraftOwner('other-owner')
  using reference = runtime.sessions.retain(id)
  await reference.ready
  const ordinary = hub.shellFor(reference.binding)
  expect(ordinary).not.toBe(shell)
  await runtime.flush()
  expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
  ordinary.setDraft('普通会话不可沿用侧会话权限')
  ordinary.submit('queue')
  await runtime.flush()
  expect(ordinary.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
})

it('does not grant a subagent summary the native side session path', async () => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'session/not-found' } })
  const { shell, runtime, prompt } = await client(peer, true, 'subagent')
  await runtime.flush()
  shell.setDraft('子代理不是侧会话')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
})

it('does not infer a side session from session/not-found on an ordinary session', async () => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'session/not-found' } })
  const { shell, runtime, prompt } = await client(peer)
  await runtime.flush()
  expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
  shell.setDraft('不可绕过权限')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

const missingReadDraft = {
  code: 'gateway/invocation-unavailable',
  message: 'typert gateway: session/readDraft: no active Remote method exports this endpoint',
  details: { endpoint: 'session/readDraft' },
}

const missingWebReadDraft = {
  code: 'gateway/internal',
  message: 'client api: session/readDraft failed: transport failure for /api/session/readDraft: HTTP 404',
  details: {},
}

it.each([missingWebReadDraft, missingReadDraft])('ownerless connection sends native text and images only for exact $code', async (error) => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error })
  const owner = JSON.stringify(['other-owner', null, null])
  const key = `dsh.legacy-draft.${JSON.stringify([owner, peer.sessionId])}.writer.${randomUUID()}`
  const old = JSON.stringify({ modified: 123, version: 0, base: '', document: documentOf('另一账户的草稿') })
  localStorage.setItem(key, old)
  const unscoped = `dsh.conversation.${peer.sessionId}`
  const unscopedText = JSON.stringify({ draft: '未绑定的旧草稿' })
  localStorage.setItem(unscoped, unscopedText)
  const read = vi.spyOn(Storage.prototype, 'getItem')
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ownerless')
  const { runtime, shell, root, prompt, id } = await client(peer, true, undefined, {})
  await runtime.flush()
  expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
  expect(shell.snapshot.draft).toBe('')
  const [image] = root.createDrafts(id, [new File([Uint8Array.of(1, 2, 3)], 'pic.png', { type: 'image/png' })], true)
  expect(shell.addAttachments([image!.id])).toBe(true)
  await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image!.id]?.status).toBe('ready') })
  shell.setDraft('临时未发文字')
  expect(Object.values(localStorage).join('')).not.toContain('临时未发文字')
  shell.submit('queue')
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  expect(prompt).toHaveBeenCalledOnce()
  const args = prompt.mock.calls[0]!
  expect(args[0]).toEqual([{ type: 'file', receiptId: 'local-image' }, { type: 'text', text: '临时未发文字' }])
  expect(args[7]).toBeUndefined()
  expect(args[8]).toBeUndefined()
  expect(peer.rpc.followDraft).not.toHaveBeenCalled()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  expect(peer.rpc.draftBlob).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalledWith(key)
  expect(localStorage.getItem(key)).toBe(old)
  expect(localStorage.getItem(unscoped)).toBe(unscopedText)
})

it.each([
  { inactive: true }, { denied: 'session/prompt' }, { denied: 'session/follow' }, { loading: true },
  { history: 'cached' }, { history: 'unavailable' }, { history: 'absent' },
] as const)('ownerless connection does not probe or send without authorization: %j', async (options) => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: missingWebReadDraft })
  const { runtime, shell, prompt } = await client(peer, true, undefined, options)
  await runtime.flush()
  shell.setDraft('不能发送')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.readDraft).not.toHaveBeenCalled()
})

it.each(['Zen', 'subagent'] as const)('ownerless connection excludes %s even with apparent grants', async (kind) => {
  const peer = host('', [], kind === 'Zen' ? `zr~1234abcd~${randomUUID()}` as SessionId : undefined)
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: missingReadDraft })
  const { runtime, shell, prompt } = await client(peer, true, kind === 'subagent' ? kind : undefined, {})
  await runtime.flush()
  shell.setDraft('不能发送')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.readDraft).not.toHaveBeenCalled()
})

it.each([
  { ...missingWebReadDraft, message: 'HTTP 404' }, { ...missingReadDraft, details: { endpoint: 'session/list' } },
  { code: 'remote-unsupported' }, { code: 'gateway/method-not-found' }, { code: 'remote-access/denied' }, { code: 'offline' },
])('ownerless connection rejects an ambiguous or unauthorized probe: %j', async (error) => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error })
  const { shell, runtime, prompt } = await client(peer, true, undefined, {})
  await runtime.flush()
  expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
  shell.setDraft('不能降级')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it('ownerless connection does not adopt shared content or enable native sends after a successful probe', async () => {
  const peer = host('等待身份确认')
  const { shell, runtime, prompt, promptAccess } = await client(peer, true, undefined, {})
  await runtime.flush()
  expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
  expect(shell.snapshot.draft).toBe('')
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: missingWebReadDraft })
  promptAccess.set(false)
  await runtime.flush()
  promptAccess.set(true)
  await runtime.flush()
  shell.setDraft('不可发送')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.followDraft).not.toHaveBeenCalled()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it.each(['prompt', 'follow', 'history'] as const)('ownerless connection keeps unsent input when %s access temporarily disappears', async (grant) => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: missingReadDraft })
  const { id, shell, runtime, prompt, promptAccess, followAccess } = await client(peer, true, undefined, {})
  await runtime.flush()
  expect(shell.sharedDraft?.blocked).toBe(false)
  shell.setDraft('暂时保留')
  const access = grant === 'prompt' ? promptAccess : followAccess
  if (grant === 'history') await runtime.sessions.updateSessionSnapshot(id, (state) => { state.historyAvailability = 'cached' })
  else access.set(false)
  await runtime.flush()
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(shell.snapshot.draft).toBe('暂时保留')
  expect(prompt).not.toHaveBeenCalled()
  if (grant === 'history') await runtime.sessions.updateSessionSnapshot(id, (state) => { state.historyAvailability = 'confirmed' })
  else access.set(true)
  await runtime.flush()
  expect(shell.snapshot.draft).toBe('暂时保留')
  expect(prompt).not.toHaveBeenCalled()
  shell.submit('queue')
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  expect(prompt).toHaveBeenCalledOnce()
  expect(prompt.mock.calls[0]![0]).toEqual([{ type: 'text', text: '暂时保留' }])
})

it.each(['disconnect', 'reset'] as const)('ownerless connection isolates an uploaded image and text across %s', async (event) => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: missingWebReadDraft })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ownerless-uploaded')
  const { shell, runtime, root, hub, id, prompt } = await client(peer, true, undefined, {})
  await runtime.flush()
  expect(shell.sharedDraft?.blocked).toBe(false)
  const [image] = root.createDrafts(id, [new File([Uint8Array.of(1, 2, 3)], 'ready.png', { type: 'image/png' })], true)
  expect(shell.addAttachments([image!.id])).toBe(true)
  shell.setDraft('已上传未提交')
  await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image!.id]?.status).toBe('ready') })
  if (event === 'disconnect') hub.suspendDraftAuthorization()
  else hub.resetDraftAuthorization()
  await runtime.flush()
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(shell.snapshot.draft).toBe(event === 'disconnect' ? '已上传未提交' : '')
  if (event === 'disconnect') {
    expect(root.resolveDraftAttachments([image!.id]).map(entry => entry.file.name)).toEqual(['ready.png'])
  } else expect(shell.snapshot.attachmentIds).toEqual([])
  expect(prompt).not.toHaveBeenCalled()
  hub.beginDraftConnection()
  await runtime.flush()
  expect(shell.snapshot.draft).toBe('')
  expect(shell.snapshot.attachmentIds).toEqual([])
  expect(shell.sharedDraft?.hasContent).toBe(false)
  expect(root.resolveDraftAttachments([image!.id])).toEqual([])
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.draftBlob).not.toHaveBeenCalled()
})

it('ownerless connection rejects a delayed missing-method reply after prompt access is lost', async () => {
  const peer = host()
  const probe = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
  peer.rpc.readDraft.mockReturnValueOnce(probe.promise)
  const { shell, runtime, prompt, promptAccess } = await client(peer, true, undefined, {})
  expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
  promptAccess.set(false)
  probe.resolve({ ok: false, error: missingWebReadDraft })
  await runtime.flush()
  shell.setDraft('迟到的响应')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(prompt).not.toHaveBeenCalled()
})

it('ownerless connection never reuses edits made while the previous connection was still probing', async () => {
  const peer = host()
  const probe = Promise.withResolvers<Awaited<ReturnType<typeof peer.rpc.readDraft>>>()
  peer.rpc.readDraft.mockReturnValueOnce(probe.promise).mockResolvedValue({ ok: false, error: missingReadDraft })
  const { shell, hub, runtime, prompt } = await client(peer, true, undefined, {})
  expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
  shell.setDraft('前一连接待确认的内容')
  hub.suspendDraftAuthorization()
  expect(shell.snapshot.draft).toBe('前一连接待确认的内容')
  hub.beginDraftConnection()
  probe.resolve({ ok: false, error: missingWebReadDraft })
  await runtime.flush()
  expect(peer.rpc.readDraft).toHaveBeenCalledTimes(2)
  expect(shell.snapshot.draft).toBe('')
  expect(prompt).not.toHaveBeenCalled()
})

it('ownerless connection cannot downgrade a previously synchronized session', async () => {
  const peer = host('已确认共享')
  const { shell, hub, runtime, prompt } = await client(peer, true, undefined, { inactive: true })
  hub.authorizeDraftOwner('known-owner')
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  hub.suspendDraftAuthorization()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: missingWebReadDraft })
  hub.beginDraftConnection()
  await runtime.flush()
  shell.setDraft('不允许原生发送')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(shell.sharedDraft?.legacy).toBe(false)
  expect(prompt).not.toHaveBeenCalled()
})

it.each([
  [true, missingReadDraft], [false, missingReadDraft], [true, missingWebReadDraft], [false, missingWebReadDraft],
] as const)('uses unversioned input when the old Host lacks session/readDraft (blank=%s, %j)', async (blank, error) => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error })
  const { shell, prompt, runtime } = await client(peer, blank)
  await runtime.flush()
  shell.setDraft('旧端文字')
  shell.submit('queue')
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
  const args = prompt.mock.calls[0]!
  expect(args[0]).toEqual([{ type: 'text', text: '旧端文字' }])
  expect(args[3]).toBe('test-submission-1')
  expect(args[7]).toBeUndefined()
  expect(args[8]).toBeUndefined()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  expect(peer.rpc.followDraft).not.toHaveBeenCalled()
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
})

it('sends a ready legacy image receipt without requiring a shared blob', async () => {
  const peer = host('', [], `zr~1234abcd~${randomUUID()}` as SessionId)
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'remote-unsupported' } })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:legacy')
  const { shell, root, prompt, id, runtime } = await client(peer)
  await runtime.flush()
  const [image] = root.createDrafts(id, [new File([Uint8Array.of(1, 2, 3)], 'pic.png', { type: 'image/png' })], true)
  expect(shell.addAttachments([image!.id])).toBe(true)
  await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image!.id]?.status).toBe('ready') })
  shell.setDraft('旧端图片')
  shell.submit('queue')
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
  const args = prompt.mock.calls[0]!
  expect(args[0]).toEqual([{ type: 'file', receiptId: 'local-image' }, { type: 'text', text: '旧端图片' }])
  expect(args[7]).toBeUndefined()
  expect(args[8]).toBeUndefined()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  expect(peer.rpc.draftBlob).not.toHaveBeenCalled()
  await vi.waitFor(() => { expect(shell.snapshot.attachmentIds).toEqual([]) })
})

it.each([
  { ...missingWebReadDraft, message: 'HTTP 404' },
  { ...missingWebReadDraft, message: missingWebReadDraft.message.replace('404', '403') },
  { ...missingWebReadDraft, message: missingWebReadDraft.message.replace('404', '500') },
  { ...missingWebReadDraft, message: missingWebReadDraft.message.replace('/api/session/readDraft', '/api/session/allocateBlank') },
  { ...missingWebReadDraft, message: `${missingWebReadDraft.message} from proxy` },
  { ...missingWebReadDraft, code: 'remote-access/denied' },
  { ...missingReadDraft, details: { endpoint: 'session/list' } },
  { ...missingReadDraft, details: {} },
  { ...missingReadDraft, message: 'typert gateway: session/readDraft: service temporarily unavailable' },
  { ...missingReadDraft, code: 'gateway/service-unavailable' },
  { ...missingReadDraft, code: 'gateway/definition-unavailable' },
  { ...missingReadDraft, code: 'remote-access/denied' },
  { code: 'offline', message: 'no peer mux session for 1234abcd', details: {} },
])('does not treat an unrelated failure as an old Host: %j', async (error) => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error })
  const { shell, prompt, runtime } = await client(peer)
  await runtime.flush()
  shell.setDraft('保留文字')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.sharedDraft?.legacy).toBe(false)
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it.each([missingReadDraft, missingWebReadDraft, { code: 'remote-unsupported' }, { code: 'gateway/method-not-found' }])(
  'never downgrades a previously synchronized binding after $code', async (error) => {
    const peer = host('已同步')
    const { shell, hub, prompt, runtime } = await client(peer)
    await vi.waitFor(() => { expect(peer.readers).toBe(1) })
    hub.suspendDraftAuthorization()
    peer.rpc.readDraft.mockResolvedValue({ ok: false, error })
    hub.authorizeDraftOwner('local-owner')
    await runtime.flush()
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(2)
    shell.setDraft('不得降级')
    shell.submit('queue')
    await runtime.flush()
    expect(shell.sharedDraft?.legacy).toBe(false)
    expect(prompt).not.toHaveBeenCalled()
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  },
)

it('keeps unsent legacy input across suspension and requires a fresh read before resuming', async () => {
  const peer = host()
  const unsupported = { ok: false as const, error: { code: 'remote-unsupported' } }
  peer.rpc.readDraft.mockResolvedValue(unsupported)
  const { shell, hub, prompt, runtime } = await client(peer)
  await runtime.flush()
  shell.setDraft('尚未发送')
  hub.suspendDraftAuthorization()
  shell.submit('queue')
  await runtime.flush()
  expect(prompt).not.toHaveBeenCalled()
  const read = Promise.withResolvers<typeof unsupported>()
  peer.rpc.readDraft.mockReturnValueOnce(read.promise)
  hub.authorizeDraftOwner('local-owner')
  try {
    expect(peer.rpc.readDraft).toHaveBeenCalledTimes(2)
    shell.submit('queue')
    await runtime.flush()
    expect(shell.snapshot.phase).toBe('plain')
    expect(prompt).not.toHaveBeenCalled()
  } finally { read.resolve(unsupported) }
  await runtime.flush()
  expect(shell.snapshot.draft).toBe('尚未发送')
  expect(prompt).not.toHaveBeenCalled()
  shell.submit('queue')
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
  expect(prompt.mock.calls[0]![0]).toEqual([{ type: 'text', text: '尚未发送' }])
})

it('syncs unsent text after a Host upgrade and retires only the migrated legacy writer', async () => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValueOnce({ ok: false, error: missingWebReadDraft })
  const { shell, hub, runtime, id, prompt } = await client(peer)
  await runtime.flush()
  expect(shell.sharedDraft?.legacy).toBe(true)
  shell.setDraft('升级前未发送')
  const key = Object.keys(localStorage).find(key => key.startsWith('dsh.legacy-draft.') && key.includes('.writer.'))
  if (!key) throw new Error('Missing legacy writer record')
  const sibling = `${key.slice(0, key.lastIndexOf('.') + 1)}${randomUUID()}`
  const record = localStorage.getItem(key)!
  localStorage.setItem(sibling, record)
  hub.suspendDraftAuthorization()
  hub.authorizeDraftOwner('local-owner')
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  expect(shell.sharedDraft?.legacy).toBe(false)
  expect(shell.snapshot.draft).toBe('升级前未发送')
  await hub.flushDraft(id)
  expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
  expect(peer.rpc.writeDraft.mock.calls[0]![0]).toMatchObject({ version: 4, draftGeneration: peer.generation })
  expect(contents(peer.current).draft.text).toBe('升级前未发送')
  expect(prompt).not.toHaveBeenCalled()
  expect(localStorage.getItem(sibling)).toBe(record)
  expect(localStorage.getItem(key)).toBeNull()
})

it.each(['suspend', 'revoke'])('stops legacy submission on %s during asynchronous adjudication', async (action) => {
  const peer = host('', [], `zr~1234abcd~${randomUUID()}` as SessionId)
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'remote-unsupported' } })
  const { shell, hub, runtime, id, prompt } = await client(peer)
  await runtime.ctx.plugin(InputTriggerService).await()
  await runtime.flush()
  expect(shell.sharedDraft?.legacy).toBe(true)
  const pending = Promise.withResolvers<undefined>()
  const adjudicate = vi.spyOn(hub.inputTriggers(id)!, 'adjudicate').mockReturnValueOnce(pending.promise)
  shell.setDraft('/unclaimed')
  shell.submit('queue')
  try {
    expect(adjudicate).toHaveBeenCalledOnce()
    if (action === 'suspend') hub.suspendDraftAuthorization()
    else hub.authorizeDraftRoute({ serverId: '1234abcd', routeEpoch: 'route-1', available: false })
  } finally { pending.resolve(undefined) }
  await runtime.flush()
  await vi.waitFor(() => { expect(shell.snapshot.phase).toBe('plain') })
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it('revokes the Zen legacy submission path even if the peer still advertises no draft support', async () => {
  const peer = host('', [], `zr~1234abcd~${randomUUID()}` as SessionId)
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'remote-unsupported' } })
  const { shell, hub, prompt, runtime } = await client(peer)
  await runtime.flush()
  expect(shell.sharedDraft?.legacy).toBe(true)
  shell.setDraft('撤权前')
  hub.authorizeDraftRoute({ serverId: '1234abcd', routeEpoch: 'route-1', available: false })
  expect(shell.snapshot.draft).toBe('')
  shell.setDraft('撤权后')
  shell.submit('queue')
  await runtime.flush()
  expect(shell.sharedDraft?.legacy).toBe(false)
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.readDraft).toHaveBeenCalledOnce()
})

it.each([missingReadDraft, { code: 'remote-unsupported' }])('keeps local text without submitting on a $code retry', async (error) => {
  const peer = host()
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error })
  const { shell, prompt, runtime } = await client(peer)
  await runtime.flush()
  shell.setDraft('仅重试草稿')
  await shell.sharedDraft!.retry()
  await runtime.flush()
  expect(shell.snapshot.phase).toBe('plain')
  expect(shell.snapshot.draft).toBe('仅重试草稿')
  expect(shell.sharedDraft?.blocked).toBe(false)
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it('keeps a legacy image through failed upload and failed send, then submits once on explicit retry', async () => {
  const peer = host('', [], `zr~1234abcd~${randomUUID()}` as SessionId)
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'remote-unsupported' } })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retry')
  const { shell, root, prompt, id, runtime } = await client(peer)
  await runtime.flush()
  vi.mocked(runtime.fileUpload.uploadImage).mockRejectedValueOnce(new Error('upload interrupted'))
  const [image] = root.createDrafts(id, [new File([Uint8Array.of(1, 2, 3)], 'pic.png', { type: 'image/png' })], true)
  expect(shell.addAttachments([image!.id])).toBe(true)
  shell.setDraft('重试图文')
  await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image!.id]?.status).toBe('error') })
  shell.submit('queue')
  await runtime.flush()
  expect(prompt).not.toHaveBeenCalled()
  root.retryFileUpload(id, image!.id)
  await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[image!.id]?.status).toBe('ready') })
  expect(prompt).not.toHaveBeenCalled()
  prompt.mockRejectedValueOnce(new Error('send interrupted'))
  shell.submit('queue')
  await vi.waitFor(() => {
    expect(prompt).toHaveBeenCalledOnce()
    expect(shell.snapshot.phase).toBe('plain')
  })
  expect(shell.snapshot.draft).toBe('重试图文')
  expect(shell.snapshot.attachmentIds).toEqual([image!.id])
  shell.submit('queue')
  shell.submit('queue')
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
  expect(prompt).toHaveBeenCalledTimes(2)
  expect(prompt.mock.calls[1]![0]).toEqual([{ type: 'file', receiptId: 'local-image' }, { type: 'text', text: '重试图文' }])
  expect(peer.rpc.draftBlob).not.toHaveBeenCalled()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it.each(['Zen', 'Core'])('uses native submission for an explicit legacy %s remote-unsupported reply', async (target) => {
  const peer = host('', [], target === 'Zen' ? `zr~1234abcd~${randomUUID()}` as SessionId : undefined)
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code: 'remote-unsupported' } })
  const { shell, prompt, runtime } = await client(peer)
  await vi.waitFor(() => { expect(peer.rpc.readDraft).toHaveBeenCalledOnce() })
  await runtime.flush()
  shell.setDraft('旧端原生发送')
  shell.submit('queue')
  await vi.waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })
  const args = prompt.mock.calls[0]!
  expect(args[0]).toEqual([{ type: 'text', text: '旧端原生发送' }])
  expect(args[3]).toBe('test-submission-1')
  expect(args[7]).toBeUndefined()
  expect(args[8]).toBeUndefined()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it.each(['remote-access/denied', 'not-shared'])('never falls back to native submission after %s', async (code) => {
  const peer = host('', [], `zr~1234abcd~${randomUUID()}` as SessionId)
  peer.rpc.readDraft.mockResolvedValue({ ok: false, error: { code } })
  const { shell, prompt, runtime } = await client(peer)
  await vi.waitFor(() => { expect(peer.rpc.readDraft).toHaveBeenCalledOnce() })
  await runtime.flush()
  shell.setDraft('不得越权发送')
  shell.submit('queue')
  await vi.waitFor(() => { expect(shell.snapshot.phase).toBe('plain') })
  expect(prompt).not.toHaveBeenCalled()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

it.each(['unchanged', 'newer'])('clears only the successful slash command revision when the Host draft is %s', async (state) => {
  const peer = host()
  const { shell, hub, id, prompt } = await client(peer)
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  const gate = Promise.withResolvers<undefined>()
  const submit = vi.fn(async () => {
    await gate.promise
    return { kind: 'success' as const }
  })
  shell.setDraft('/command ')
  expect(shell.beginCommand({ name: 'command', token: '/command ', submit },
    { start: 0, end: '/command '.length, draftRev: shell.snapshot.draftRev })).toBe(true)
  await hub.flushDraft(id)
  const submitted = peer.current
  expect(contents(submitted).draft.command?.token).toBe('/command ')
  peer.rpc.writeDraft.mockClear()
  shell.submit('queue')
  try {
    await vi.waitFor(() => { expect(submit).toHaveBeenCalledOnce() })
    if (state === 'newer') peer.emit(peer.advance({ document: documentOf('另一端的新追问') }))
  } finally { gate.resolve(undefined) }
  await vi.waitFor(() => { expect(shell.snapshot.phase).toBe('plain') })
  if (state === 'unchanged') {
    await vi.waitFor(() => { expect(peer.current.document).toBe('') })
    expect(peer.rpc.writeDraft.mock.calls[0]![0]).toMatchObject({ version: submitted.version,
      draftGeneration: peer.generation, sessionId: id, document: '' })
  } else {
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('另一端的新追问') })
    expect(contents(peer.current).draft.text).toBe('另一端的新追问')
    expect(peer.rpc.writeDraft.mock.calls.every(([request]) => request.version === submitted.version)).toBe(true)
  }
  expect(prompt).not.toHaveBeenCalled()
})

it.each(['unchanged', 'edited'] as const)('keeps the original shared image with an %s offline caption across reconnect', async (mode) => {
  const image = attachment('pic.png', 'image/png')
  const peer = host('original', [image])
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:resume')
  const { hub, shell, root, id, prompt } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.attachmentIds).toHaveLength(1) })
  const ids = [...shell.snapshot.attachmentIds]
  const original = root.resolveDraftAttachments(ids)[0]!
  hub.suspendDraftAuthorization()
  await vi.waitFor(() => { expect(peer.readers).toBe(0) })
  if (mode === 'edited') shell.setDraft('edited offline')
  const caption = mode === 'edited' ? 'edited offline' : 'original'
  expect.soft(shell.snapshot).toMatchObject({ draft: caption, attachmentIds: ids })
  expect.soft(root.resolveDraftAttachments(shell.snapshot.attachmentIds)[0]?.file).toBe(original.file)
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  hub.authorizeDraftOwner('local-owner')
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  await hub.flushDraft(id)
  expect(shell.snapshot).toMatchObject({ draft: caption, attachmentIds: ids })
  expect(root.resolveDraftAttachments(shell.snapshot.attachmentIds).map(entry => entry.file.name)).toEqual(['pic.png'])
  expect.soft(contents(peer.current).attachments).toEqual([image])
  expect(contents(peer.current).draft.text).toBe(caption)
  expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(mode === 'edited' ? 1 : 0)
  expect(prompt).not.toHaveBeenCalled()
})

it('saves online edits to the Host when the binding is released before debounce', async () => {
  const peer = host('起点')
  const { shell, release, runtime } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('起点') })
  shell.setDraft('立刻切走前的修改')
  release()
  await runtime.flush()
  await vi.waitFor(() => { expect(contents(peer.current).draft.text).toBe('立刻切走前的修改') })
  expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
})

it('preserves both edits when a peer replaces text during IME composition', async () => {
  const peer = host('原文')
  const { shell, hub, id, runtime } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('原文') })
  const composing = vi.spyOn(shell.editor, 'isComposing').mockReturnValue(true)
  shell.setDraft('zhongwen')
  peer.emit(peer.advance({ document: documentOf('另一端输入') }))
  await runtime.flush()
  expect(shell.snapshot.draft).toBe('zhongwen')
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  composing.mockReturnValue(false)
  shell.setDraft('中文输入')
  await hub.flushDraft(id).catch(() => {})
  await vi.waitFor(() => {
    expect(shell.sharedDraft?.view.getSnapshot()).toMatchObject({ status: 'conflict',
      conflict: { local: '中文输入', remote: '另一端输入' } })
  })
  expect(contents(peer.current).draft.text).toBe('另一端输入')
})

it('prevents resending edited unknown input and retains the suffix when the original is confirmed sent', async () => {
  const peer = host('分析项目')
  const { shell, prompt, runtime } = await client(peer)
  await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('分析项目') })
  prompt.mockRejectedValueOnce(new Error('response lost'))
  shell.submit('queue')
  await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
  shell.setDraft('分析项目，不修改文件')
  shell.submit('queue')
  await runtime.flush()
  expect(prompt).toHaveBeenCalledOnce()
  peer.emit(peer.advance({ document: '', summary: '', sentVersion: 4 }))
  await vi.waitFor(() => {
    expect(shell.sharedDraft?.view.getSnapshot()).toMatchObject({ status: 'conflict',
      conflict: { local: '分析项目，不修改文件', addition: '，不修改文件', sent: true } })
  })
  expect(prompt).toHaveBeenCalledOnce()
  expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
})

describe('trusted directory scope during draft continuity', () => {
  const route: SessionHistoryRoute = {
    serverId: '1234abcd', routeEpoch: 'verified', available: true,
    continuityEpoch: 'same-share', cacheEpoch: 'cache-1', cacheRevision: 1,
  }
  const suspended: SessionHistoryRoute = { ...route, available: false, suspended: true }
  const hostRef = { providerId: 'zen', hostId: '1234abcd' }
  const REFERENCED = brandString<SessionId>('zr~1234abcd~referenced-session')

  function sessionDraft(prefix: string): DraftSnapshot {
    const identity = formatSessionIdentityMention({ sessionId: REFERENCED, label: '参考会话' })
    const context = formatSessionReferenceMention({ sessionId: REFERENCED, label: '参考会话' })
    let text = `${prefix} `
    const references: DraftReference[] = []
    for (const [index, mention] of [identity, context, identity, context].entries()) {
      if (index > 0) text += ' 和 '
      const offset = text.length
      text += mention
      references.push({
        source: 'reference', ref: mention, offset, length: mention.length,
        label: '参考会话', appearance: 'session', clipboardText: mention,
      })
    }
    return { text: `${text} 完成`, references }
  }

  function inputTriggers() {
    return {
      lexicon: createSnapshotStore(new Map<string, readonly string[]>()),
      track: () => {}, openReference: () => false, arbitrate: () => 'pass' as const, onSpace: () => false,
      serializeReference: async (_source: string, ref: string) => ref,
      adjudicate: async () => undefined, resolveClaim: async () => undefined,
    }
  }

  function seedHost(version: 0 | 1) {
    const peer = host('', [], `zr~1234abcd~${randomUUID()}` as SessionId)
    const saved = sessionDraft('已保存')
    peer.advance(version === 1
      ? { version: 1, document: documentOf(saved), summary: saved.text, attachmentCount: 0 }
      : { version: 0, document: '', summary: '', attachmentCount: 0 })
    return { peer, saved }
  }

  async function scoped(peer: ReturnType<typeof host>) {
    const c = await client(peer, false)
    const directory = { scope: 'scope-1' as string | undefined, generation: 1 }
    const changes = createSnapshotStore(0)
    const publish = () => { changes.set(changes.getSnapshot() + 1) }
    c.runtime.ctx.provide('sessionHosts', {
      forSession: (id: SessionId) => id === c.id && directory.scope !== undefined
        ? { ref: hostRef, draftScope: directory.scope } : undefined,
      directory: {
        getSnapshot: () => ({
          hosts: directory.scope === undefined ? []
            : [{ ref: hostRef, generation: directory.generation }],
        }),
        subscribe: (listener: () => void) => changes.subscribe(listener),
      },
    } as never)
    const reads = peer.rpc.readDraft.mock.calls.length
    c.hub.authorizeDraftRoute(route)
    await vi.waitFor(() => {
      expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
      expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('synced')
      expect(peer.readers).toBe(1)
    })
    return { ...c, directory, publish }
  }

  async function suspend(c: Awaited<ReturnType<typeof scoped>>, peer: ReturnType<typeof host>) {
    c.hub.authorizeDraftRoute(suspended)
    await vi.waitFor(() => { expect(peer.readers).toBe(0) })
    c.directory.scope = undefined
  }

  async function resume(c: Awaited<ReturnType<typeof scoped>>, peer: ReturnType<typeof host>, epoch: string) {
    const reads = peer.rpc.readDraft.mock.calls.length
    c.hub.authorizeDraftRoute({ ...route, routeEpoch: epoch })
    await vi.waitFor(() => {
      expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
      expect(peer.readers).toBe(1)
    })
    await c.runtime.flush()
  }

  async function attachFile(c: Awaited<ReturnType<typeof scoped>>) {
    const [file] = c.root.createDrafts(c.id, [new File(['abc'], 'notes.txt', { type: 'text/plain' })], true)
    expect(c.shell.addAttachments([file!.id])).toBe(true)
    await vi.waitFor(() => { expect(c.root.fileUploads.getSnapshot()[file!.id]?.status).toBe('ready') })
    return file!.id
  }

  async function send(c: Awaited<ReturnType<typeof scoped>>, peer: ReturnType<typeof host>, draft: DraftSnapshot, withFile: boolean) {
    const trigger = inputTriggers()
    c.runtime.ctx.provide('inputTriggers', { sessionOf: () => trigger } as never)
    c.shell.submit('queue', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    expect(c.prompt.mock.calls[0]![0]).toEqual([
      ...(withFile ? [{ type: 'file', receiptId: 'local-file' }] : []),
      { type: 'text', text: draft.text },
    ])
    expect(c.prompt.mock.calls[0]![7]).toBe(peer.current.version)
    expect(c.prompt.mock.calls[0]![8]).toBe(peer.generation)
  }

  it.each([[0, 'none'], [0, 'short'], [0, 'long'], [1, 'none'], [1, 'short'], [1, 'long']] as const)(
    'keeps an unsaved version %i draft with four references and an attachment across %s reconnect',
    async (version, mode) => {
      const { peer, saved } = seedHost(version)
      const c = await scoped(peer)
      if (version === 1) expect(c.shell.snapshot.draft).toBe(saved.text)
      const draft = sessionDraft('掉线未保存')
      if (mode !== 'none') await suspend(c, peer)
      c.shell.setDraft(draft)
      const fileId = await attachFile(c)
      if (mode === 'none') await c.shell.sharedDraft!.flush()
      else {
        await resume(c, peer, 'resumed-1')
        expect(c.shell.snapshot.draft).toBe(draft.text)
        expect(c.shell.snapshot.attachmentIds).toEqual([fileId])
        if (mode === 'long') {
          for (const epoch of ['resumed-2', 'resumed-3']) c.hub.authorizeDraftRoute({ ...route, routeEpoch: epoch })
          await c.runtime.flush()
          expect(c.shell.snapshot.draft).toBe(draft.text)
        }
        c.directory.scope = 'scope-1'
        c.hub.authorizeDraftRoute({ ...route, routeEpoch: mode === 'long' ? 'resumed-4' : 'resumed-2' })
        await c.runtime.flush()
        expect(c.shell.snapshot.draft).toBe(draft.text)
        expect(c.shell.snapshot.attachmentIds).toEqual([fileId])
        await c.shell.sharedDraft!.flush()
      }
      expect(peer.rpc.writeDraft).toHaveBeenCalled()
      for (const [request] of peer.rpc.writeDraft.mock.calls) {
        expect(request).toMatchObject({ sessionId: c.id, draftGeneration: peer.generation })
      }
      expect(contents(peer.current).draft).toEqual(draft)
      expect(contents(peer.current).attachments).toHaveLength(1)
      expect(contents(peer.current).attachments[0]).toMatchObject({ name: 'notes.txt', size: 3, loaded: 3 })
      expect(c.shell.draftSnapshot).toEqual(draft)
      await send(c, peer, draft, true)
    },
  )

  it.each([0, 1] as const)('reconciles a committed version %i write whose receipt was lost across a directory gap and sends once', async (version) => {
    const { peer } = seedHost(version)
    const c = await scoped(peer)
    const draft = sessionDraft('回执丢失')
    c.shell.setDraft(draft)
    const original = peer.rpc.writeDraft.getMockImplementation()!
    peer.rpc.writeDraft.mockImplementationOnce(async (request) => {
      await original(request)
      return { ok: false, error: { code: 'offline' } }
    })
    await expect(c.shell.sharedDraft!.flush()).rejects.toThrow('offline')
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft).toEqual(draft)
    await suspend(c, peer)
    await resume(c, peer, 'resumed-1')
    expect(c.shell.snapshot.draft).toBe(draft.text)
    await c.shell.sharedDraft!.flush()
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(peer.current.version).toBe(version + 1)
    await send(c, peer, draft, false)
  })

  it.each(['scope', 'owner', 'host', 'removed', 'side'] as const)(
    'does not reuse a confirmed directory scope across %s', async (change) => {
      const { peer, saved } = seedHost(1)
      const c = await scoped(peer)
      await suspend(c, peer)
      c.shell.setDraft('本地未保存')
      const reads = peer.rpc.readDraft.mock.calls.length
      if (change === 'scope') {
        c.directory.scope = 'scope-2'
        c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1' })
      } else if (change === 'owner') {
        c.hub.authorizeDraftOwner('another-owner')
        c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1' })
      } else if (change === 'host') {
        c.hub.authorizeDraftRoute({ serverId: 'ffffffff', routeEpoch: 'other-1', available: true, continuityEpoch: 'other-share' })
        expect(c.shell.snapshot.draft).toBe('本地未保存')
        expect(peer.rpc.readDraft.mock.calls.length).toBe(reads)
        expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
        return
      } else if (change === 'removed') {
        c.hub.removed(c.id)
        expect(c.shell.snapshot.draft).toBe('')
        expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
        return
      } else {
        const row = c.runtime.sessions.list.getSnapshot().byId[c.id]!
        c.runtime.sessions.list.update((list) => {
          list.byId[c.id] = { ...row, origin: 'side', parentId: brandString<SessionId>('zr~1234abcd~parent') }
        })
        c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1' })
      }
      if (change === 'side') {
        await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
        expect(peer.rpc.readDraft.mock.calls.length).toBe(reads)
      } else {
        await vi.waitFor(() => {
          expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
          expect(c.shell.snapshot.draft).toBe(saved.text)
        })
      }
      expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    },
  )

  it.each(['cacheEpoch', 'cacheRevision', 'continuity', 'no continuity'] as const)(
    'isolates a confirmed directory scope across %s and recovers the journal only after a fresh directory confirmation',
    async (change) => {
      const { peer, saved } = seedHost(1)
      const c = await scoped(peer)
      await suspend(c, peer)
      c.shell.setDraft('本地未保存')
      const reads = peer.rpc.readDraft.mock.calls.length
      const next: SessionHistoryRoute = change === 'cacheEpoch'
        ? { ...route, routeEpoch: 'resumed-1', cacheEpoch: 'cache-2' }
        : change === 'cacheRevision'
          ? { ...route, routeEpoch: 'resumed-1', cacheRevision: 2 }
          : change === 'continuity'
            ? { ...route, routeEpoch: 'resumed-1', continuityEpoch: 'other-share' }
            : { serverId: '1234abcd', routeEpoch: 'fresh', available: true, cacheEpoch: 'cache-1', cacheRevision: 1 }
      c.directory.scope = 'scope-1'
      c.hub.authorizeDraftRoute(next)
      // The route just switched; the directory still returns the previous adapter and must not authorize.
      await c.runtime.flush()
      expect(c.shell.snapshot.draft).toBe('')
      expect(c.shell.sharedDraft!.hasContent).toBe(false)
      expect(peer.rpc.readDraft.mock.calls.length).toBe(reads)
      expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
      c.shell.submit('queue', 'click')
      await c.runtime.flush()
      expect(c.prompt).not.toHaveBeenCalled()
      // A notification whose Host generation did not advance is still the retired adapter.
      c.publish()
      await c.runtime.flush()
      expect(c.shell.snapshot.draft).toBe('')
      expect(peer.rpc.readDraft.mock.calls.length).toBe(reads)
      // The provider publishes a new observation generation with the same formal scope.
      c.directory.generation = 2
      c.publish()
      await vi.waitFor(() => {
        expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
        expect(c.shell.snapshot.draft).toBe('本地未保存')
      })
      expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
      expect(c.shell.snapshot.draft).not.toBe(saved.text)
      await c.shell.sharedDraft!.flush()
      expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
      expect(peer.rpc.writeDraft.mock.calls[0]![0]).toMatchObject({ version: 1, draftGeneration: peer.generation })
      expect(contents(peer.current).draft.text).toBe('本地未保存')
      expect(c.prompt).not.toHaveBeenCalled()
    },
  )

  it('reads only the new scope when the directory rotates after a route replacement', async () => {
    const { peer, saved } = seedHost(1)
    const c = await scoped(peer)
    await suspend(c, peer)
    c.shell.setDraft('本地未保存')
    const reads = peer.rpc.readDraft.mock.calls.length
    c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1', cacheEpoch: 'cache-2' })
    c.directory.scope = 'scope-2'
    c.directory.generation = 2
    c.publish()
    await vi.waitFor(() => {
      expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
      expect(c.shell.snapshot.draft).toBe(saved.text)
    })
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    c.shell.setDraft('新身份编辑')
    await c.shell.sharedDraft!.flush()
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft.text).toBe('新身份编辑')
  })

  it('hides the draft on explicit revocation and refuses a route fallback without a formal directory', async () => {
    const { peer } = seedHost(1)
    const c = await scoped(peer)
    await suspend(c, peer)
    c.shell.setDraft('本地未保存')
    const reads = peer.rpc.readDraft.mock.calls.length
    c.hub.authorizeDraftRoute({ ...route, available: false })
    expect(c.shell.snapshot.draft).toBe('')
    expect(c.shell.sharedDraft!.hasContent).toBe(false)
    c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1' })
    await c.runtime.flush()
    expect(peer.rpc.readDraft.mock.calls.length).toBe(reads)
    expect(c.shell.snapshot.draft).toBe('')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    // Full identical authorization may verify the original identity and generation again.
    c.directory.scope = 'scope-1'
    c.directory.generation = 2
    c.publish()
    await vi.waitFor(() => {
      expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
      expect(c.shell.snapshot.draft).toBe('本地未保存')
    })
    await c.shell.sharedDraft!.flush()
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft.text).toBe('本地未保存')
  })

  it('reads only the re-paired scope after explicit revocation and reauthorization', async () => {
    const { peer, saved } = seedHost(1)
    const c = await scoped(peer)
    await suspend(c, peer)
    c.shell.setDraft('本地未保存')
    const reads = peer.rpc.readDraft.mock.calls.length
    c.hub.authorizeDraftRoute({ ...route, available: false })
    expect(c.shell.snapshot.draft).toBe('')
    c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1' })
    await c.runtime.flush()
    expect(c.shell.snapshot.draft).toBe('')
    expect(peer.rpc.readDraft.mock.calls.length).toBe(reads)
    c.directory.scope = 'scope-2'
    c.directory.generation = 2
    c.publish()
    await vi.waitFor(() => {
      expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
      expect(c.shell.snapshot.draft).toBe(saved.text)
    })
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    c.shell.setDraft('新身份文字')
    await c.shell.sharedDraft!.flush()
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(contents(peer.current).draft.text).toBe('新身份文字')
  })

  it('does not restore a parked formal draft before the directory confirms and generation verifies', async () => {
    const { peer } = seedHost(1)
    const c = await scoped(peer)
    await suspend(c, peer)
    c.shell.setDraft('停放旧编辑')
    c.release()
    await c.runtime.flush()
    c.directory.scope = 'scope-1'
    c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1', cacheEpoch: 'cache-2' })
    const reference = c.runtime.sessions.retain(c.id)
    onTestFinished(() => { reference.release() })
    await reference.ready
    const next = c.hub.shellFor(reference.binding)
    await c.runtime.flush()
    expect(next.snapshot.draft).toBe('')
    const reads = peer.rpc.readDraft.mock.calls.length
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    c.directory.generation = 2
    c.publish()
    await vi.waitFor(() => {
      expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
      expect(next.snapshot.draft).toBe('停放旧编辑')
    })
    await next.sharedDraft!.flush()
    expect(contents(peer.current).draft.text).toBe('停放旧编辑')
  })

  it('prefers journal verification over a parked draft when the Host generation changed', async () => {
    const { peer } = seedHost(1)
    const c = await scoped(peer)
    c.shell.setDraft('旧生成编辑')
    await suspend(c, peer)
    c.release()
    await c.runtime.flush()
    peer.advance({ generation: randomUUID(), document: documentOf('新生成内容'), summary: '新生成内容', attachmentCount: 0 })
    c.directory.scope = 'scope-1'
    c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1', cacheEpoch: 'cache-2' })
    const reference = c.runtime.sessions.retain(c.id)
    onTestFinished(() => { reference.release() })
    await reference.ready
    const next = c.hub.shellFor(reference.binding)
    await c.runtime.flush()
    expect(next.snapshot.draft).toBe('')
    c.directory.generation = 2
    c.publish()
    await vi.waitFor(() => { expect(next.snapshot.draft).toBe('新生成内容') })
    expect(next.snapshot.draft).not.toBe('旧生成编辑')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('verifies a parked formal draft through the journal after remount', async () => {
    const { peer } = seedHost(1)
    const c = await scoped(peer)
    await suspend(c, peer)
    c.shell.setDraft('停放草稿')
    c.release()
    await c.runtime.flush()
    const reads = peer.rpc.readDraft.mock.calls.length
    const reference = c.runtime.sessions.retain(c.id)
    onTestFinished(() => { reference.release() })
    await reference.ready
    const next = c.hub.shellFor(reference.binding)
    await c.runtime.flush()
    expect(next.snapshot.draft).toBe('')
    expect(peer.rpc.readDraft.mock.calls.length).toBe(reads)
    c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1' })
    await vi.waitFor(() => {
      expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
      expect(next.snapshot.draft).toBe('停放草稿')
    })
    await next.sharedDraft!.flush()
    expect(contents(peer.current).draft.text).toBe('停放草稿')
  })

  it('recovers after the directory confirms while the route is suspended and the route returns with a new cache epoch', async () => {
    const { peer } = seedHost(1)
    const c = await scoped(peer)
    await suspend(c, peer)
    c.shell.setDraft('离线编辑')
    c.directory.scope = 'scope-1'
    c.directory.generation = 2
    c.publish()
    await c.runtime.flush()
    expect(c.shell.snapshot.draft).toBe('离线编辑')
    const reads = peer.rpc.readDraft.mock.calls.length
    c.hub.authorizeDraftRoute({ ...route, routeEpoch: 'resumed-1', cacheEpoch: 'cache-2' })
    await vi.waitFor(() => {
      expect(peer.rpc.readDraft.mock.calls.length).toBeGreaterThan(reads)
      expect(c.shell.snapshot.draft).toBe('离线编辑')
    })
    await c.shell.sharedDraft!.flush()
    expect(contents(peer.current).draft.text).toBe('离线编辑')
  })

  it('remembers the required formal directory across a hub restart after revocation without storing draft data', async () => {
    const { peer } = seedHost(1)
    const c = await scoped(peer)
    await suspend(c, peer)
    c.shell.setDraft('本地未保存')
    c.hub.authorizeDraftRoute({ ...route, available: false })
    expect(c.shell.snapshot.draft).toBe('')
    c.release()
    await c.runtime.flush()
    for (const [key, value] of Object.entries(localStorage)) {
      if (!key.startsWith('dsh.composer-draft-formal.')) continue
      expect(value).toBe('1')
      expect(key).not.toContain('本地未保存')
      expect(value).not.toContain('scope-1')
    }
    const reads = peer.rpc.readDraft.mock.calls.length
    const fresh = await client(peer, false)
    await fresh.runtime.flush()
    expect(peer.rpc.readDraft.mock.calls.length).toBe(reads)
    expect(fresh.shell.snapshot.draft).toBe('')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })
})

describe('unknown draft safe leave', () => {
  const TEXT = '带图未知请求'
  const REQUEST_ID = 'request-original-1'

  interface JournalRecord {
    version: number
    base: string
    document: string
    sending?: { requestId: string; mode: 'queue' | 'steer'; version: number; turn?: number }
  }

  function journalOf() {
    const key = Object.keys(localStorage).find(name => name.includes('.writer.'))
    if (key === undefined) throw new Error('Missing draft journal')
    const raw = localStorage.getItem(key)
    if (raw === null) throw new Error('Missing draft journal value')
    return { key, record: JSON.parse(raw) as JournalRecord }
  }

  async function preparedImage(sessionId?: SessionId) {
    const image = attachment('pic.png', 'image/png')
    const peer = host(TEXT, [image], sessionId)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unknown-navigation')
    vi.spyOn(queueEditImages, 'write').mockResolvedValue(undefined)
    const c = await client(peer)
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe(TEXT) })
    await vi.waitFor(() => { expect(c.shell.snapshot.attachmentIds).toHaveLength(1) })
    const events = c.runtime.sessions.binding(c.id)!.eventSource as MutableSessionEventSource
    events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } })
    await c.runtime.sessions.updateSessionSnapshot(c.id, (state) => { state.blank = false; state.running = true })
    const imageId = c.shell.snapshot.attachmentIds[0]!
    await vi.waitFor(() => { expect(c.root.fileUploads.getSnapshot()[imageId]?.status).toBe('ready') })
    return { ...c, peer, image, imageId }
  }

  async function unknownImage(sessionId?: SessionId) {
    const prepared = await preparedImage(sessionId)
    const session = prepared.runtime.sessions.binding(prepared.id)!.session
    vi.spyOn(session, 'beginSubmission').mockImplementation(input => input.requestId
      ? { requestId: input.requestId, abandon: () => {} }
      : { requestId: brandString<SessionRequestId>(REQUEST_ID), abandon: () => {} })
    prepared.prompt.mockRejectedValueOnce(new Error('response lost after admission'))
    prepared.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(prepared.shell.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
    await vi.waitFor(() => { expect(prepared.shell.snapshot.phase).toBe('plain') })
    const sent = prepared.prompt.mock.calls[0]!
    const journal = journalOf()
    expect(sent[1]).toBe('steer')
    expect(sent[3]).toBe(REQUEST_ID)
    expect(sent[4]).toEqual({ startSeq: SessionSeq(1) })
    expect(sent[7]).toBe(4)
    expect(sent[8]).toBe(prepared.peer.generation)
    expect(journal.record.version).toBe(4)
    expect(journal.record.base).toBe(journal.record.document)
    expect(journal.record.sending).toMatchObject({ requestId: REQUEST_ID, mode: 'steer', version: 4, turn: 1 })
    const stored = contents({ document: journal.record.document } as Write)
    expect(stored.draft).toEqual({ text: TEXT, references: [] })
    expect(stored.attachments).toEqual([prepared.image])
    return { ...prepared, sent, journal }
  }

  it('allows safe navigation for a complete persisted unknown image request while strict entry points stay closed', async () => {
    const c = await unknownImage()
    await expect(c.shell.sharedDraft!.flushForNavigation()).resolves.toBeUndefined()
    await expect(c.hub.flushForNavigation(c.id)).resolves.toBeUndefined()
    await expect(c.shell.sharedDraft!.flush()).rejects.toThrow()
    await expect(c.hub.flushDraft(c.id)).rejects.toThrow()
    await expect(c.shell.sharedDraft!.prepare('steer')).rejects.toThrow()
    c.shell.submit('steer', 'click')
    await c.runtime.flush()
    expect(c.prompt).toHaveBeenCalledOnce()
    expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(c.shell.snapshot.draft).toBe(TEXT)
    expect(c.shell.snapshot.attachmentIds).toEqual([c.imageId])
    expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown')
    expect(journalOf().record.sending).toMatchObject({ requestId: REQUEST_ID, mode: 'steer', version: 4, turn: 1 })
    expect(contents(c.peer.current).attachments).toEqual([c.image])
  })

  it('rejects navigation while a real submission is still in flight', async () => {
    const c = await preparedImage()
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof c.prompt>>>()
    onTestFinished(() => { gate.resolve({ ok: true as const, value: { accepted: true as const } }) })
    c.prompt.mockReturnValueOnce(gate.promise)
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    expect(c.shell.snapshot.phase).toBe('sending')
    await expect(c.shell.sharedDraft!.flushForNavigation()).rejects.toThrow()
    await expect(c.hub.flushForNavigation(c.id)).rejects.toThrow()
    gate.resolve({ ok: true as const, value: { accepted: true as const } })
    await vi.waitFor(() => { expect(c.shell.sharedDraft?.view.getSnapshot().status).toBe('synced') })
  })

  it('rejects navigation while an attachment upload is still incomplete', async () => {
    const peer = host()
    vi.spyOn(queueEditImages, 'write').mockResolvedValue(undefined)
    const c = await client(peer)
    await vi.waitFor(() => { expect(peer.readers).toBe(1) })
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    const send = peer.rpc.draftBlob.getMockImplementation()!
    peer.rpc.draftBlob.mockImplementationOnce(async (request) => { await gate.promise; return send(request) })
    const [draft] = c.root.createDrafts(c.id, [new File([Uint8Array.of(1, 2, 3)], 'pic.png', { type: 'image/png' })], true)
    if (draft === undefined) throw new Error('Missing draft attachment')
    expect(c.shell.addAttachments([draft.id])).toBe(true)
    const leaving = c.shell.sharedDraft!.flushForNavigation()
    let settled = false
    void leaving.then(() => { settled = true }, () => { settled = true })
    await vi.waitFor(() => { expect(peer.rpc.draftBlob).toHaveBeenCalledOnce() })
    expect(settled).toBe(false)
    gate.reject(new Error('upload interrupted'))
    await expect(leaving).rejects.toThrow()
    expect(c.shell.snapshot.attachmentIds).toEqual([draft.id])
    expect(c.prompt).not.toHaveBeenCalled()
    expect(contents(peer.current).attachments[0]).toMatchObject({ blobId: '', loaded: 0 })
  })

  it('rejects navigation after the local draft diverges from the persisted Host draft', async () => {
    const c = await unknownImage()
    const hostDocument = c.peer.current.document
    c.shell.setDraft(`${TEXT} 追加`)
    await vi.waitFor(() => {
      expect(JSON.parse(journalOf().record.document) as { draft?: { text?: string } })
        .toMatchObject({ draft: { text: `${TEXT} 追加` } })
    })
    await expect(c.shell.sharedDraft!.flushForNavigation()).rejects.toThrow()
    expect(c.peer.current.document).toBe(hostDocument)
    expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(c.prompt).toHaveBeenCalledOnce()
  })

  it('rejects navigation while the editor is composing', async () => {
    const c = await unknownImage()
    vi.spyOn(c.shell.editor, 'isComposing').mockReturnValue(true)
    await expect(c.shell.sharedDraft!.flushForNavigation()).rejects.toThrow()
    expect(c.shell.snapshot.draft).toBe(TEXT)
    expect(c.prompt).toHaveBeenCalledOnce()
  })

  it('rejects navigation after a newer Host revision turns the draft into a conflict', async () => {
    const c = await unknownImage()
    c.peer.emit(c.peer.advance({ document: documentOf('另一端的改写'), summary: '另一端的改写', attachmentCount: 0 }))
    await vi.waitFor(() => { expect(c.shell.sharedDraft?.view.getSnapshot().status).toBe('conflict') })
    await expect(c.shell.sharedDraft!.flushForNavigation()).rejects.toThrow()
    expect(c.shell.snapshot.draft).toBe(TEXT)
    expect(c.prompt).toHaveBeenCalledOnce()
  })

  it('rejects navigation while a manual retry is still reconciling', async () => {
    const c = await unknownImage()
    const reads = c.peer.rpc.readDraft.mock.calls.length
    const read = Promise.withResolvers<Awaited<ReturnType<typeof c.peer.rpc.readDraft>>>()
    onTestFinished(() => { read.resolve({ ok: true, value: c.peer.current }) })
    c.peer.rpc.readDraft.mockReturnValueOnce(read.promise)
    c.prompt.mockRejectedValueOnce(new Error('still unconfirmed'))
    const retry = c.shell.sharedDraft!.retry()
    await vi.waitFor(() => { expect(c.peer.rpc.readDraft.mock.calls.length).toBe(reads + 1) })
    await expect(c.shell.sharedDraft!.flushForNavigation()).rejects.toThrow()
    read.resolve({ ok: true, value: c.peer.current })
    await retry
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => { expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown') })
    expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('rejects navigation when the unknown request could not be persisted locally', async () => {
    const c = await preparedImage()
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota exceeded') })
    c.prompt.mockRejectedValueOnce(new Error('response lost after admission'))
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.shell.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    setItem.mockRestore()
    expect(Object.keys(localStorage).some(key => key.includes('.writer.'))).toBe(false)
    await expect(c.shell.sharedDraft!.flushForNavigation()).rejects.toThrow()
    expect(c.prompt).toHaveBeenCalledOnce()
    expect(c.shell.snapshot.draft).toBe(TEXT)
    expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('rejects navigation when draft authorization is suspended', async () => {
    const c = await unknownImage()
    c.hub.suspendDraftAuthorization()
    await expect(c.hub.flushForNavigation(c.id)).rejects.toThrow()
    expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown')
    expect(c.prompt).toHaveBeenCalledOnce()
  })

  async function reloadUnknown() {
    const c = await unknownImage()
    const stored = Object.keys(localStorage).flatMap((key) => {
      const value = localStorage.getItem(key)
      return value === null ? [] : [[key, value] as const]
    })
    const firstArgs = c.sent
    c.release()
    await c.runtime.dispose()
    for (const [key, value] of stored) localStorage.setItem(key, value)
    const fresh = await client(c.peer)
    await vi.waitFor(() => { expect(fresh.shell.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
    await vi.waitFor(() => { expect(fresh.shell.snapshot.draft).toBe(TEXT) })
    await vi.waitFor(() => { expect(fresh.shell.snapshot.attachmentIds).toHaveLength(1) })
    expect(fresh.prompt).not.toHaveBeenCalled()
    const imageIds = fresh.shell.snapshot.attachmentIds
    expect(imageIds).toHaveLength(1)
    expect(fresh.root.resolveDraftAttachments(imageIds).map(item => item.file.name)).toEqual(['pic.png'])
    await vi.waitFor(() => { expect(fresh.root.fileUploads.getSnapshot()[imageIds[0]!]?.status).toBe('ready') })
    return { ...fresh, peer: c.peer, firstArgs }
  }

  it('restores the unknown request and image on reload, never resends, and retries with its original identity', async () => {
    const c = await reloadUnknown()
    expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown')
    expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('pageshow'))
    document.dispatchEvent(new Event('visibilitychange'))
    await c.runtime.flush()
    expect(c.prompt).not.toHaveBeenCalled()
    const session = c.runtime.sessions.binding(c.id)!.session
    const begin = session.beginSubmission.bind(session)
    vi.spyOn(session, 'beginSubmission').mockImplementation(input => input.requestId
      ? { requestId: input.requestId, abandon: () => {} } : begin(input))
    await c.shell.sharedDraft!.retry()
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    const args = c.prompt.mock.calls[0]!
    expect(args[1]).toBe('steer')
    expect(args[3]).toBe(REQUEST_ID)
    expect(args[3]).toBe(c.firstArgs[3])
    expect(args[4]).toEqual({ startSeq: SessionSeq(1) })
    expect(args[7]).toBe(4)
    expect(args[8]).toBe(c.peer.generation)
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
  })

  it('allows safe navigation for a complete unknown request restored after reload', async () => {
    const c = await reloadUnknown()
    await expect(c.shell.sharedDraft!.flushForNavigation()).resolves.toBeUndefined()
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('settles a reloaded unknown draft on accepted evidence without resending or writing', async () => {
    const c = await reloadUnknown()
    const imageIds = [...c.shell.snapshot.attachmentIds]
    c.peer.emit(c.peer.advance({ document: '', summary: '', attachmentCount: 0, sentVersion: 4 }))
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
    await vi.waitFor(() => { expect(c.shell.snapshot.attachmentIds).toEqual([]) })
    await vi.waitFor(() => { expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('synced') })
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(c.root.resolveDraftAttachments(imageIds)).toEqual([])
    expect(Object.keys(localStorage).some(key => key.includes('.writer.'))).toBe(false)
  })

  it('coalesces rapid retries of an unknown request into one refresh and one submission', async () => {
    const c = await unknownImage()
    const reads = c.peer.rpc.readDraft.mock.calls.length
    const read = Promise.withResolvers<Awaited<ReturnType<typeof c.peer.rpc.readDraft>>>()
    onTestFinished(() => { read.resolve({ ok: true, value: c.peer.current }) })
    c.peer.rpc.readDraft.mockReturnValue(read.promise)
    const first = c.shell.sharedDraft!.retry()
    await vi.waitFor(() => { expect(c.peer.rpc.readDraft).toHaveBeenCalledTimes(reads + 1) })
    const second = c.shell.sharedDraft!.retry()
    await Promise.resolve()
    expect.soft(c.peer.rpc.readDraft).toHaveBeenCalledTimes(reads + 1)
    expect.soft(second).toBe(first)
    await expect(c.shell.sharedDraft!.flushForNavigation()).rejects.toThrow()
    c.prompt.mockRejectedValueOnce(new Error('still unconfirmed'))
    read.resolve({ ok: true, value: c.peer.current })
    await Promise.allSettled([first, second])
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => { expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown') })
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    expect(c.prompt).toHaveBeenCalledTimes(2)
    expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('keeps navigation blocked while the first retry is still reconciling after a rapid second retry fails', async () => {
    const c = await unknownImage()
    const reads = c.peer.rpc.readDraft.mock.calls.length
    const read = Promise.withResolvers<Awaited<ReturnType<typeof c.peer.rpc.readDraft>>>()
    onTestFinished(() => { read.resolve({ ok: false, error: { code: 'invalid-content' } }) })
    let calls = 0
    c.peer.rpc.readDraft.mockImplementation(async () => {
      calls += 1
      if (calls === 1) return read.promise
      throw new Error('invalid content')
    })
    const first = c.shell.sharedDraft!.retry().catch(() => {})
    const second = c.shell.sharedDraft!.retry().catch(() => {})
    try {
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      expect.soft(c.peer.rpc.readDraft).toHaveBeenCalledTimes(reads + 1)
      await expect(c.shell.sharedDraft!.flushForNavigation()).rejects.toThrow()
      expect(c.prompt).toHaveBeenCalledOnce()
      expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
    } finally {
      read.resolve({ ok: false, error: { code: 'invalid-content' } })
      await Promise.allSettled([first, second])
    }
  })

  it('prevents a second rapid retry from submitting again after the first attempt stays unknown', async () => {
    const c = await unknownImage()
    const firstRead = Promise.withResolvers<Awaited<ReturnType<typeof c.peer.rpc.readDraft>>>()
    const secondRead = Promise.withResolvers<Awaited<ReturnType<typeof c.peer.rpc.readDraft>>>()
    onTestFinished(() => {
      firstRead.resolve({ ok: true, value: c.peer.current })
      secondRead.resolve({ ok: true, value: c.peer.current })
    })
    let call = 0
    c.peer.rpc.readDraft.mockImplementation(async () => {
      call += 1
      return call === 1 ? firstRead.promise : secondRead.promise
    })
    c.prompt.mockRejectedValueOnce(new Error('still unconfirmed'))
    const first = c.shell.sharedDraft!.retry().catch(() => {})
    const second = c.shell.sharedDraft!.retry().catch(() => {})
    firstRead.resolve({ ok: true, value: c.peer.current })
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    secondRead.resolve({ ok: true, value: c.peer.current })
    await new Promise<void>((resolve) => { setTimeout(resolve, 250) })
    expect(c.prompt).toHaveBeenCalledTimes(2)
    await Promise.allSettled([first, second])
  })

  it.each([
    { kind: 'removed', corrupt: (key: string, _record: JournalRecord) => { localStorage.removeItem(key) } },
    { kind: 'invalid JSON', corrupt: (key: string, _record: JournalRecord) => { localStorage.setItem(key, '{') } },
    { kind: 'mismatched request', corrupt: (key: string, record: JournalRecord) => {
      localStorage.setItem(key, JSON.stringify({ ...record, sending: { ...record.sending, requestId: 'other-request' } }))
    } },
    { kind: 'missing request', corrupt: (key: string, record: JournalRecord) => {
      localStorage.setItem(key, JSON.stringify({ version: record.version, base: record.base, document: record.document }))
    } },
  ])('rejects safe navigation when the persisted journal is $kind', async ({ corrupt }) => {
    const c = await unknownImage()
    corrupt(c.journal.key, c.journal.record)
    const stored = localStorage.getItem(c.journal.key)
    await expect(c.shell.sharedDraft!.flushForNavigation()).rejects.toThrow()
    expect(localStorage.getItem(c.journal.key)).toBe(stored)
    expect(c.prompt).toHaveBeenCalledOnce()
    expect(c.peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(c.shell.snapshot.draft).toBe(TEXT)
    expect(c.shell.snapshot.attachmentIds).toEqual([c.imageId])
    expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown')
  })
})
