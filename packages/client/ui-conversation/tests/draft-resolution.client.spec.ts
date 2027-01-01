// @vitest-environment jsdom
import { randomUUID, webcrypto } from 'node:crypto'
import type {
  SessionDraftBlobRequest as BlobRequest, SessionDraftBlobValue, SessionDraftValue as Frame, SessionWriteDraftRequest as Write,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FileUploadValue } from '@deepseek-ai/dsh-client-file-upload/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DraftSnapshot } from '../src/client/contract/draft-editor.ts'
import { DraftResolutionError } from '../src/client/input/draft-resolution.ts'
import { readDraftHistory, saveDraftHistory } from '../src/client/input/draft-history.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { encode } from '../src/client/input/shared-document.ts'
import type { SharedFiles } from '../src/client/input/shared-files.ts'
import { queueEditImages } from '../src/client/queue/edit-images.ts'
import { ConversationController } from '../src/client/service.ts'

interface Attachment {
  key: string
  blobId: string
  name: string
  type: string
  size: number
  loaded: number
}

function draftDocument(text: string, attachments: Attachment[] = []): string {
  return encode({ draft: { text, references: [] }, attachments })
}

function documentOf(input: string | DraftSnapshot, attachments: Attachment[] = []) {
  const draft = typeof input === 'string' ? { text: input, references: [] } : input
  return draft.text || attachments.length ? JSON.stringify({ draft, attachments }) : ''
}

function contents(frame: Write) {
  return frame.document
    ? JSON.parse(frame.document) as { draft: DraftSnapshot; attachments: Attachment[]; configured?: boolean }
    : { draft: { text: '', references: [] }, attachments: [] }
}

function attachment(name: string, type: string, ready = true): Attachment {
  const key = randomUUID()
  return { key, blobId: ready ? key : '', name, type, size: 3, loaded: ready ? 3 : 1 }
}

function host(text = '', attachments: Attachment[] = [], sessionId = `zr~1234abcd~${randomUUID()}` as SessionId) {
  const generation = randomUUID()
  let current: Frame = {
    sessionId, generation, version: 4, document: documentOf(text, attachments),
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

async function client(peer: ReturnType<typeof host>) {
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
  await runtime.sessions.add({ id, summary: {}, session: { prompt } })
  const reference = runtime.sessions.retain(id)
  const release = vi.fn(() => { reference.release() })
  onTestFinished(async () => { if (!release.mock.calls.length) release(); await runtime.dispose() })
  await reference.ready
  await runtime.sessions.updateSessionSnapshot(id, (state) => {
    state.blank = false
    state.running = true
    state.openState = 'open'
    state.historyAvailability = 'confirmed'
  })
  const queue = { busy: false }
  const hub = new InputHub(runtime.ctx, makeTranslate({}, {}), undefined, undefined, () => queue.busy)
  hub.authorizeDraftOwner('local-owner')
  if (id.startsWith('zr~')) hub.authorizeDraftRoute({ serverId: '1234abcd', routeEpoch: 'route-1', available: true })
  await runtime.ctx.plugin(ConversationController, {
    input: hub, blocks: new ComposerBlockRegistry(), maxConcurrentFileUploads: createSnapshotStore(2),
  }).await()
  const root = runtime.ctx.get('conversation') as ConversationController
  const shell = hub.shellFor(reference.binding)
  return { runtime, id, root, shell, hub, prompt, queue, release }
}

// Minimal IndexedDB double for the draft-history stores. Requests run in queued microtasks
// against shared in-memory records; a failed put rejects the history transaction.
interface FakeRecord { key: unknown; value: unknown }
interface FakeStore { keyPath: string | string[]; records: Map<string, FakeRecord> }

function valueKey(value: unknown, keyPath: string | string[]): unknown {
  const record = value as Record<string, unknown>
  return Array.isArray(keyPath) ? keyPath.map(part => record[part]) : record[keyPath]
}

class FakeTransaction {
  oncomplete: (() => void) | null = null
  onabort: (() => void) | null = null
  error: unknown = null
  private aborted = false

  constructor(private readonly factory: FakeIndexedDB, private readonly stores: Map<string, FakeStore>,
    private readonly names: readonly string[]) {
    queueMicrotask(() => { if (!this.aborted) this.oncomplete?.() })
  }

  objectStore(name: string) {
    if (!this.names.includes(name)) throw new Error('store not in transaction')
    const store = this.stores.get(name)
    if (!store) throw new Error('missing store')
    const request = (operation: 'put' | 'getAll' | 'getAllKeys' | 'delete', work: () => unknown) => {
      const result: Record<string, unknown> = {}
      queueMicrotask(() => {
        void (async () => {
          if (this.aborted) return
          try {
            if (operation === 'put') {
              this.factory.putStarted += 1
              if (this.factory.putWait) await this.factory.putWait
            }
            if (operation === 'put' && this.factory.putError !== undefined) throw this.factory.putError
            result.result = work()
            ;(result.onsuccess as (() => void) | undefined)?.()
          } catch (error) {
            result.error = error
            ;(result.onerror as (() => void) | undefined)?.()
          }
        })()
      })
      return result
    }
    return {
      getAll: () => request('getAll', () => [...store.records.values()].map(record => record.value)),
      getAllKeys: () => request('getAllKeys', () => [...store.records.values()].map(record => record.key)),
      put: (value: unknown) => request('put', () => {
        const key = valueKey(value, store.keyPath)
        store.records.set(JSON.stringify(key), { key, value })
        return key
      }),
      delete: (key: unknown) => request('delete', () => { store.records.delete(JSON.stringify(key)) }),
    }
  }

  abort(): void {
    if (this.aborted) return
    this.aborted = true
    queueMicrotask(() => { this.onabort?.() })
  }
}

class FakeIndexedDB {
  readonly databases = new Map<string, { stores: Map<string, FakeStore> }>()
  putError: unknown
  putWait: Promise<void> | undefined
  putStarted = 0
  openError: unknown
  openCalls = 0

  open(name: string, _version = 1) {
    this.openCalls += 1
    const request: Record<string, unknown> = {}
    queueMicrotask(() => {
      if (this.openError !== undefined) {
        request.error = this.openError
        ;(request.onerror as (() => void) | undefined)?.()
        return
      }
      let database = this.databases.get(name)
      if (!database) {
        database = { stores: new Map() }
        this.databases.set(name, database)
      }
      const state = database
      const connection = {
        objectStoreNames: { contains: (store: string) => state.stores.has(store) },
        createObjectStore: (store: string, options?: { keyPath?: string | string[] }) => {
          state.stores.set(store, { keyPath: options?.keyPath ?? '', records: new Map() })
          return {}
        },
        transaction: (names: string | string[]) => new FakeTransaction(this, state.stores, Array.isArray(names) ? names : [names]),
        close: () => {},
      }
      request.result = connection
      ;(request.onupgradeneeded as (() => void) | undefined)?.()
      ;(request.onsuccess as (() => void) | undefined)?.()
    })
    return request
  }
}

let indexed: FakeIndexedDB

function historyRecords(): FakeRecord[] {
  const records = indexed.databases.get('dsh-draft-history')?.stores.get('entries')?.records
  return records ? [...records.values()] : []
}

beforeEach(() => {
  indexed = new FakeIndexedDB()
  vi.stubGlobal('indexedDB', indexed)
  vi.spyOn(queueEditImages, 'write').mockResolvedValue(undefined)
  vi.spyOn(queueEditImages, 'read').mockResolvedValue(undefined)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

async function opened(text = '', attachments: Attachment[] = []) {
  const peer = host(text, attachments)
  const c = await client(peer)
  await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe(text) })
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  return { ...c, peer, shared: c.shell.sharedDraft! }
}

async function conflicted(local = '本地改写', remote = '远端改写', initial = '初稿') {
  const details = await opened(initial)
  details.shell.setDraft(local)
  details.peer.emit(details.peer.advance({ document: documentOf(remote) }))
  await vi.waitFor(() => { expect(details.shared.view.getSnapshot().status).toBe('conflict') })
  return details
}

async function receiptOpened(text = '', nativeBytes?: Uint8Array) {
  vi.stubGlobal('crypto', webcrypto)
  const peer = host(text)
  const read = peer.rpc.readDraft.getMockImplementation()!
  peer.rpc.readDraft.mockImplementation(async () => {
    const reply = await read()
    return reply.ok ? { ok: true as const, value: { ...reply.value, imageReceiptReuse: true as const } } : reply
  })
  const stored = new Map<string, Uint8Array>()
  const blobCalls: BlobRequest[] = []
  const fallbackBlob = peer.rpc.draftBlob.getMockImplementation()!
  peer.rpc.draftBlob.mockImplementation(async (request: BlobRequest) => {
    blobCalls.push(request)
    if (request.imageReceipt) {
      const total = request.total ?? 0
      if (nativeBytes !== undefined) stored.set(request.blobId, nativeBytes)
      return { ok: true as const, value: { blobId: request.blobId, offset: total, total } }
    }
    if (request.data === undefined) return fallbackBlob(request)
    const chunk = Uint8Array.from(atob(request.data), byte => byte.charCodeAt(0))
    const previous = stored.get(request.blobId) ?? new Uint8Array(0)
    const merged = new Uint8Array(previous.length + chunk.length)
    merged.set(previous)
    merged.set(chunk, previous.length)
    stored.set(request.blobId, merged)
    return { ok: true as const, value: {
      blobId: request.blobId, offset: merged.length, total: request.total ?? merged.length,
    } }
  })
  const c = await client(peer)
  await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe(text) })
  await vi.waitFor(() => { expect(peer.readers).toBe(1) })
  return { ...c, peer, shared: c.shell.sharedDraft!, stored, blobCalls,
    uploadImage: vi.mocked(c.runtime.fileUpload.uploadImage) }
}

describe('frozen conflict candidates', () => {
  it('freezes the first local and remote candidates and ignores duplicate frames', async () => {
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写')
    expect(shared.view.getSnapshot()).toMatchObject({
      status: 'conflict', conflict: { local: '本地改写', remote: '远端改写', sent: false, version: peer.current.version },
    })
    const initial = shared.view.getSnapshot()
    peer.emit(peer.current)
    await vi.waitFor(() => { expect(shared.view.getSnapshot().conflict?.version).toBe(initial.conflict?.version) })
    shell.setDraft('冲突后的新输入')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('冲突后的新输入') })
    expect(shared.view.getSnapshot().conflict).toMatchObject({ local: '本地改写', remote: '远端改写' })
    peer.emit({ ...peer.current, document: documentOf('同版本不同内容') })
    await Promise.resolve()
    expect(shared.view.getSnapshot().conflict).toMatchObject({ local: '本地改写', remote: '远端改写' })
    peer.emit(peer.advance({ document: documentOf('更新的远端') }))
    await vi.waitFor(() => {
      expect(shared.view.getSnapshot()).toMatchObject({
        conflict: { local: '本地改写', remote: '更新的远端', version: peer.current.version },
      })
    })
    expect(shared.view.getSnapshot().reveal).toBeGreaterThan(initial.reveal ?? 0)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('freezes the local candidate for a direct write conflict', async () => {
    const { peer, shell, hub, id } = await opened('初稿')
    shell.setDraft('本地并发')
    peer.advance({ document: documentOf('远端并发') })
    await hub.flushDraft(id).catch(() => {})
    expect(shell.snapshot.draft).toBe('本地并发')
    expect(shell.sharedDraft?.view.getSnapshot()).toMatchObject({
      status: 'conflict', conflict: { local: '本地并发', remote: '远端并发', version: peer.current.version },
    })
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
  })

  it('uses the frozen local snapshot when the user keeps editing during a conflict', async () => {
    const { peer, shell, shared } = await conflicted('冻结的本地', '远端', '基线')
    shell.setDraft('继续编辑')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('继续编辑') })
    expect(shared.view.getSnapshot().conflict?.local).toBe('冻结的本地')
    await shared.resolve('local')
    expect(shell.snapshot.draft).toBe('冻结的本地')
    expect(contents(peer.current).draft.text).toBe('冻结的本地')
    await vi.waitFor(async () => {
      const entries = await shared.listHistory()
      expect(entries.some(entry => entry.reason === 'resolve' && entry.document === draftDocument('继续编辑'))).toBe(true)
    })
  })
})

describe('conflict resolution', () => {
  it.each([
    ['local', '本地改写'],
    ['remote', '远端改写'],
    ['append', '远端改写\n本地改写'],
  ] as const)('resolves with %s and confirms the Host revision', async (choice, expected) => {
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写', '基线')
    const before = peer.current.version
    await shared.resolve(choice)
    expect(shell.snapshot.draft).toBe(expected)
    expect(contents(peer.current).draft.text).toBe(expected)
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(shared.view.getSnapshot().conflict).toBeUndefined()
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    if (choice === 'remote') {
      expect(peer.current.version).toBe(before)
      expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    } else {
      expect(peer.current.version).toBe(before + 1)
      const request = peer.rpc.writeDraft.mock.calls[0]![0]
      expect(request.version).toBe(before)
      expect(contents(request).draft.text).toBe(expected)
    }
  })

  it('offers only the frozen unsent suffix for the addition choice', async () => {
    const { shared } = await conflicted('本地改写', '远端改写', '基线')
    await expect(shared.resolve('addition')).rejects.toMatchObject({ reason: 'addition' })
    expect(shared.view.getSnapshot().status).toBe('conflict')

    const second = await opened('分析项目')
    second.shell.setDraft('分析项目，只分析')
    second.peer.emit(second.peer.advance({ document: '', summary: '', sentVersion: 4 }))
    await vi.waitFor(() => { expect(second.shared.view.getSnapshot().status).toBe('conflict') })
    await second.shared.resolve('addition')
    expect(second.shell.snapshot.draft).toBe('，只分析')
    expect(contents(second.peer.current).draft.text).toBe('，只分析')
    expect(second.prompt).not.toHaveBeenCalled()
  })

  it('requires confirmation before an empty local draft replaces a non-empty Host version', async () => {
    const { peer, shell, shared } = await conflicted('', '远端内容', '基线')
    expect(shared.view.getSnapshot().conflict).toMatchObject({ local: '', remote: '远端内容', version: peer.current.version })
    await expect(shared.resolve('local')).rejects.toMatchObject({ reason: 'confirm-empty' })
    expect(shared.view.getSnapshot().status).toBe('conflict')
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shared.view.getSnapshot().conflict?.local).toBe('')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(contents(peer.current).draft.text).toBe('远端内容')
    await shared.resolve('local', true)
    expect(shell.snapshot.draft).toBe('')
    expect(peer.current.document).toBe('')
    expect(peer.current.version).toBe(6)
    expect(shared.view.getSnapshot().status).toBe('synced')
  })

  it('allows lossless append without history storage while refusing unprotected overwrites', async () => {
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写', '基线')
    vi.stubGlobal('indexedDB', undefined)
    shared.revoke()
    expect(shell.snapshot.draft).toBe('')
    void peer

    const lossless = await conflicted('追加内容', '远端内容', '基线')
    vi.stubGlobal('indexedDB', undefined)
    await lossless.shared.resolve('append')
    expect(lossless.shell.snapshot.draft).toBe('远端内容\n追加内容')
    expect(contents(lossless.peer.current).draft.text).toBe('远端内容\n追加内容')

    const blocked = await conflicted('本地改写', '远端改写', '基线')
    vi.stubGlobal('indexedDB', undefined)
    await expect(blocked.shared.resolve('remote')).rejects.toMatchObject({ code: 'unavailable' })
    expect(blocked.shared.view.getSnapshot()).toMatchObject({ status: 'conflict', historyError: true })
    expect(blocked.shell.snapshot.draft).toBe('本地改写')
    expect(blocked.peer.rpc.writeDraft).not.toHaveBeenCalled()
    await expect(blocked.shared.resolve('local')).rejects.toMatchObject({ code: 'unavailable' })
    expect(blocked.shell.snapshot.draft).toBe('本地改写')
    expect(blocked.peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('rejects duplicate resolution attempts and ordinary flushes while resolving', async () => {
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写', '基线')
    const original = peer.rpc.writeDraft.getMockImplementation()!
    const gate = Promise.withResolvers<undefined>()
    peer.rpc.writeDraft.mockImplementationOnce(async (request) => { await gate.promise; return original(request) })
    const resolving = shared.resolve('local')
    await vi.waitFor(() => { expect(shared.view.getSnapshot().resolving).toBe(true) })
    await expect(shared.resolve('local')).rejects.toMatchObject({ reason: 'busy' })
    await expect(shared.flush()).rejects.toThrow('Draft conflict resolution in progress')
    expect(shared.blockReason).toBe('conflict')
    shell.submit('queue')
    await Promise.resolve()
    expect(shared.view.getSnapshot().resolving).toBe(true)
    await vi.waitFor(() => { expect(peer.rpc.writeDraft).toHaveBeenCalledOnce() })
    shell.setDraft('解析期间输入')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('解析期间输入') })
    gate.resolve(undefined)
    await expect(resolving).rejects.toMatchObject({ reason: 'changed' })
    expect(shared.view.getSnapshot().status).toBe('conflict')
    expect(shell.snapshot.draft).toBe('解析期间输入')
    expect(shared.view.getSnapshot().conflict).toMatchObject({
      local: '本地改写', remote: '本地改写', version: peer.current.version,
    })
    await shared.resolve('remote')
    expect(shell.snapshot.draft).toBe('本地改写')
    expect(shared.view.getSnapshot().status).toBe('synced')
  })

  it('keeps the choice retryable after a failed conditional write without sending', async () => {
    const { peer, shell, shared, prompt } = await conflicted('本地改写', '远端改写', '基线')
    peer.rpc.writeDraft.mockRejectedValueOnce(new Error('offline'))
    await expect(shared.resolve('local')).rejects.toThrow('offline')
    expect(shared.view.getSnapshot().status).toBe('conflict')
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shared.view.getSnapshot().conflict).toMatchObject({ local: '本地改写', remote: '远端改写' })
    expect(shell.snapshot.draft).toBe('本地改写')
    expect(contents(peer.current).draft.text).toBe('远端改写')
    expect(prompt).not.toHaveBeenCalled()
    await shared.resolve('local')
    expect(contents(peer.current).draft.text).toBe('本地改写')
    expect(peer.current.version).toBe(6)
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(prompt).not.toHaveBeenCalled()
  })

  it('keeps the conflict retryable when the local journal cannot be removed', async () => {
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写', '基线')
    const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => { throw new Error('storage full') })
    await expect(shared.resolve('local')).rejects.toMatchObject({ reason: 'unavailable' })
    remove.mockRestore()
    expect(shared.view.getSnapshot().status).toBe('conflict')
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shell.snapshot.draft).toBe('本地改写')
    expect(contents(peer.current).draft.text).toBe('本地改写')
    await shared.resolve('remote')
    expect(shell.snapshot.draft).toBe('本地改写')
    expect(shared.view.getSnapshot().status).toBe('synced')
  })

  it.each(['remote', 'local'] as const)('invalidates the old %s choice when the Host advanced concurrently', async (choice) => {
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写', '基线')
    peer.advance({ document: documentOf('另一设备的更新') })
    const versionBefore = shared.view.getSnapshot().conflict?.version
    await expect(shared.resolve(choice)).rejects.toMatchObject({ reason: 'superseded' })
    expect(shared.view.getSnapshot()).toMatchObject({
      status: 'conflict',
      conflict: { local: '本地改写', remote: '另一设备的更新', version: peer.current.version },
    })
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shared.view.getSnapshot().conflict?.version).toBeGreaterThan(versionBefore ?? 0)
    expect(shell.snapshot.draft).toBe('本地改写')
    await shared.resolve(choice)
    expect(contents(peer.current).draft.text).toBe(choice === 'remote' ? '另一设备的更新' : '本地改写')
    expect(shared.view.getSnapshot().status).toBe('synced')
  })

  it('discards a late resolution result after an identity change and never commits it', async () => {
    const { peer, shell, shared, hub } = await conflicted('本地改写', '远端改写', '基线')
    const oldScope = shared.view.getSnapshot().historyScope
    const gate = Promise.withResolvers<undefined>()
    peer.rpc.writeDraft.mockImplementationOnce(async () => {
      await gate.promise
      return { ok: true as const, value: { ...peer.current, version: 99, document: draftDocument('旧授权结果') } }
    })
    const resolving = shared.resolve('local')
    await vi.waitFor(() => { expect(peer.rpc.writeDraft).toHaveBeenCalledOnce() })
    hub.authorizeDraftOwner('another-owner')
    hub.authorizeDraftRoute({ serverId: '1234abcd', routeEpoch: 'route-2', available: true })
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('远端改写') })
    gate.resolve(undefined)
    await expect(resolving).rejects.toThrow()
    expect(shell.snapshot.draft).toBe('远端改写')
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(shared.view.getSnapshot().conflict).toBeUndefined()
    expect(shared.view.getSnapshot().historyScope).toBeDefined()
    expect(shared.view.getSnapshot().historyScope).not.toBe(oldScope)
  })
})

describe('attachments during conflict resolution', () => {
  async function uploadingImage(putError?: Error) {
    const { peer, shell, shared, root, hub, id, runtime } = await opened('')
    if (putError) indexed.putError = putError
    const gate = Promise.withResolvers<undefined>()
    const original = peer.rpc.draftBlob.getMockImplementation()!
    peer.rpc.draftBlob.mockImplementationOnce(async (request) => {
      await gate.promise
      return original(request)
    })
    const [file] = root.createDrafts(id, [new File(['abc'], 'pic.png', { type: 'image/png' })], true)
    shell.addAttachments([file!.id])
    const pending = hub.flushDraft(id).catch(() => {})
    await vi.waitFor(() => { expect(peer.rpc.draftBlob).toHaveBeenCalledOnce() })
    return { peer, shell, shared, root, hub, id, runtime, gate, pending }
  }

  async function withLocalAttachment(local = '本地图文', remote = '远端文字') {
    const details = await opened('基线')
    const [file] = details.root.createDrafts(details.id, [new File(['abc'], 'notes.txt', { type: 'text/plain' })], true)
    details.shell.addAttachments([file!.id])
    details.shell.setDraft(local)
    details.peer.emit(details.peer.advance({ document: documentOf(remote) }))
    await vi.waitFor(() => { expect(details.shared.view.getSnapshot().status).toBe('conflict') })
    expect(details.shared.view.getSnapshot().conflict?.localFiles).toEqual(['notes.txt'])
    return details
  }

  it('keeps the local original file and uploads it under a fresh key', async () => {
    const { peer, shell, shared, root } = await withLocalAttachment()
    await shared.resolve('local')
    expect(contents(peer.current).draft.text).toBe('本地图文')
    const rows = contents(peer.current).attachments
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: 'notes.txt', type: 'text/plain', size: 3, loaded: 3 })
    expect(rows[0]!.blobId).toBe(rows[0]!.key)
    expect(peer.rpc.draftBlob.mock.calls.some(([request]) => request.data === 'YWJj' && request.blobId === rows[0]!.key)).toBe(true)
    const restored = root.resolveDraftAttachments(shell.snapshot.attachmentIds)
    expect(restored).toHaveLength(1)
    expect(restored[0]!.file.name).toBe('notes.txt')
    expect(await restored[0]!.file.text()).toBe('abc')
    expect(shared.view.getSnapshot().status).toBe('synced')
  })

  it('backs up a local original image that is still uploading before a remote clear', async () => {
    const { peer, shell, shared, gate, pending, runtime } = await uploadingImage()
    peer.emit(peer.advance({ document: '', attachmentCount: 0 }))
    gate.resolve(undefined)
    await pending
    await vi.waitFor(() => { expect(shell.snapshot.attachmentIds).toEqual([]) })
    await vi.waitFor(async () => {
      const entries = await shared.listHistory()
      const entry = entries.find(item => item.reason === 'replace')
      expect(entry).toBeDefined()
      expect(JSON.parse(entry!.document) as { attachments: Attachment[] }).toMatchObject({
        attachments: [{ name: 'pic.png', type: 'image/png', size: 3 }],
      })
    })
    expect(peer.current.document).toBe('')
    expect(shared.view.getSnapshot().status).toBe('synced')
    await runtime.flush()
  })

  it('keeps an uploading local image in a conflict when a remote clear cannot be backed up', async () => {
    const { peer, shell, shared, gate, pending, runtime } = await uploadingImage(new Error('quota'))
    peer.emit(peer.advance({ document: '', attachmentCount: 0 }))
    gate.resolve(undefined)
    await pending
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('conflict') })
    expect(shared.view.getSnapshot()).toMatchObject({
      historyError: true, conflict: { local: '', localFiles: ['pic.png'], remote: '', version: peer.current.version },
    })
    expect(shell.snapshot.attachmentIds).toHaveLength(1)
    expect(peer.current.document).toBe('')
    await runtime.flush()
  })

  it('rebinds a removed local attachment from the frozen conflict copy', async () => {
    const { peer, shell, shared, root } = await withLocalAttachment()
    const scope = shared.view.getSnapshot().historyScope!
    const files = Reflect.get(shared, 'files') as SharedFiles
    files.trim(scope, [])
    await shared.resolve('local')
    const rows = contents(peer.current).attachments
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: 'notes.txt', type: 'text/plain', size: 3, loaded: 3 })
    expect(peer.rpc.draftBlob.mock.calls.some(([request]) => request.data === 'YWJj' && request.blobId === rows[0]!.key)).toBe(true)
    const restored = root.resolveDraftAttachments(shell.snapshot.attachmentIds)
    expect(restored).toHaveLength(1)
    expect(await restored[0]!.file.text()).toBe('abc')
    expect(shared.view.getSnapshot().status).toBe('synced')
  })

  it('releases rebinding drafts when resolution fails before applying', async () => {
    const { peer, shell, shared, root } = await withLocalAttachment()
    const scope = shared.view.getSnapshot().historyScope!
    const files = Reflect.get(shared, 'files') as SharedFiles
    files.trim(scope, [])
    const release = vi.spyOn(root, 'releaseDraftAttachment')
    peer.rpc.writeDraft.mockRejectedValueOnce(new Error('offline'))
    await expect(shared.resolve('local')).rejects.toThrow('offline')
    expect(shell.snapshot.draft).toBe('本地图文')
    expect(shared.view.getSnapshot().status).toBe('conflict')
    expect(shared.view.getSnapshot().conflict).toMatchObject({ localFiles: ['notes.txt'], remote: '远端文字' })
    expect(release).toHaveBeenCalled()
    await shared.resolve('local')
    const rows = contents(peer.current).attachments
    expect(rows).toHaveLength(1)
    expect(rows[0]!.blobId).toBe(rows[0]!.key)
    expect(shell.snapshot.draft).toBe('本地图文')
  })

  it('waits for incomplete remote attachments and downloads confirmed bytes on remote resolution', async () => {
    const { peer, shell, shared } = await opened('基线')
    const remoteRow = attachment('pic.png', 'image/png', false)
    shell.setDraft('本地')
    peer.emit(peer.advance({ document: documentOf('远端图文', [remoteRow]), attachmentCount: 1 }))
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('conflict') })
    await expect(shared.resolve('remote')).rejects.toMatchObject({ reason: 'pending' })
    expect(shared.view.getSnapshot().status).toBe('conflict')
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    const ready = { ...remoteRow, blobId: remoteRow.key, loaded: 3 }
    peer.emit(peer.advance({ document: documentOf('远端图文', [ready]), attachmentCount: 1 }))
    await vi.waitFor(() => {
      expect(shared.view.getSnapshot().conflict).toMatchObject({ remote: '远端图文', version: peer.current.version })
    })
    await shared.resolve('remote')
    expect(shell.snapshot.draft).toBe('远端图文')
    expect(shell.snapshot.attachmentIds).toHaveLength(1)
    expect(peer.rpc.draftBlob).toHaveBeenCalledWith(expect.objectContaining({ blobId: remoteRow.key }), expect.any(AbortSignal))
    expect(contents(peer.current).attachments).toEqual([ready])
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('keeps the conflict and reports backup failure when a local attachment cannot be copied', async () => {
    const peer = host('基线')
    const probe = await client(peer)
    await vi.waitFor(() => { expect(probe.shell.sharedDraft?.view.getSnapshot().historyScope).toBeDefined() })
    const scope = probe.shell.sharedDraft!.view.getSnapshot().historyScope!
    peer.advance({ version: 5, document: documentOf('远端改写') })
    const missing = attachment('lost.png', 'image/png', false)
    localStorage.setItem(`${scope}.writer.seed`, JSON.stringify({
      modified: Date.now() + 1000, version: 4, base: draftDocument('基线'),
      document: draftDocument('本地改写', [missing]),
    }))
    const { shell, runtime } = await client(peer)
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('本地改写') })
    await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot().status).toBe('conflict') })
    await vi.waitFor(() => { expect(shell.sharedDraft?.view.getSnapshot().historyError).toBe(true) })
    const shared = shell.sharedDraft!
    expect(shared.view.getSnapshot().conflict).toMatchObject({ local: '本地改写', localFiles: ['lost.png'], remote: '远端改写' })
    await expect(shared.resolve('local')).rejects.toMatchObject({ reason: 'missing' })
    expect(shared.view.getSnapshot().status).toBe('conflict')
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shell.snapshot.draft).toBe('本地改写')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(contents(peer.current).draft.text).toBe('远端改写')
    await runtime.flush()
  })
})

describe('legacy conflict recovery', () => {
  type HistoryCase = 'complete' | 'missing' | 'corrupt' | 'expired' | 'other-scope' | 'different-key'

  async function legacyConflict(history: HistoryCase) {
    const peer = host('基线')
    const probe = await client(peer)
    await vi.waitFor(() => { expect(probe.shell.sharedDraft?.view.getSnapshot().historyScope).toBeDefined() })
    const scope = probe.shell.sharedDraft!.view.getSnapshot().historyScope!
    const localKey = randomUUID()
    const localRow: Attachment = { key: localKey, blobId: '', name: 'pic.png', type: 'image/png', size: 3, loaded: 0 }
    const localDocument = draftDocument('', [localRow])
    const localFile = new File([new Uint8Array([7, 8, 9])], 'pic.png', { type: 'image/png' })
    const hostRow = attachment('pic.png', 'image/png')
    peer.advance({ version: 5, document: documentOf('远端图文', [hostRow]), summary: '远端图文', attachmentCount: 1 })
    if (history !== 'missing') {
      if (history === 'different-key') {
        const otherKey = randomUUID()
        await saveDraftHistory(scope, {
          reason: 'conflict', document: draftDocument('', [{ ...localRow, key: otherKey }]), version: -1, writer: 'seed',
        }, new Map([[otherKey, localFile]]))
      } else {
        const target = history === 'other-scope'
          ? `dsh.shared-draft.${JSON.stringify(['other-owner', peer.sessionId, peer.generation])}` : scope
        await saveDraftHistory(target, { reason: 'conflict', document: localDocument, version: -1, writer: 'seed' },
          new Map([[localKey, localFile]]))
        if (history === 'corrupt') {
          const records = indexed.databases.get('dsh-draft-history')!.stores.get('blobs')!.records
          for (const [id, record] of records) {
            const value = record.value as { scope: string; key: string; size: number; blob: Blob }
            records.set(id, { ...record, value: {
              ...value, size: 2, blob: new File([new Uint8Array([7, 8])], 'pic.png', { type: 'image/png' }),
            } })
          }
        }
        if (history === 'expired') {
          const records = indexed.databases.get('dsh-draft-history')!.stores.get('entries')!.records
          for (const [id, record] of records) {
            records.set(id, { ...record, value: {
              ...(record.value as Record<string, unknown>), createdAt: Date.now() - 25 * 60 * 60 * 1000,
            } })
          }
        }
      }
    }
    const journalKey = `${scope}.writer.seed`
    localStorage.setItem(journalKey, JSON.stringify({
      modified: Date.now() + 1000, version: -1, base: '', document: localDocument,
    }))
    const reloaded = await client(peer)
    const shell = reloaded.shell
    const shared = shell.sharedDraft!
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('conflict') })
    return { peer, scope, localKey, localDocument, hostRow, journalKey, prompt: reloaded.prompt, root: reloaded.root, shell, shared }
  }

  it('recovers the complete historical image when explicitly choosing the Host version after reload', async () => {
    const { peer, scope, localKey, localDocument, hostRow, journalKey, prompt, root, shell, shared } =
      await legacyConflict('complete')
    expect(shared.view.getSnapshot().conflict).toMatchObject({
      local: '', remote: '远端图文', localFiles: ['pic.png'], remoteFiles: ['pic.png'],
    })
    await shared.resolve('remote')
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('synced') })
    expect(shared.view.getSnapshot().conflict).toBeUndefined()
    expect(shared.view.getSnapshot().historyError).toBeUndefined()
    expect(shell.snapshot.draft).toBe('远端图文')
    expect(shell.snapshot.attachmentIds).toHaveLength(1)
    const restored = root.resolveDraftAttachments(shell.snapshot.attachmentIds)
    expect(restored.map(item => item.file.name)).toEqual(['pic.png'])
    expect(await restored[0]!.file.text()).toBe(String.fromCharCode(1, 2, 3))
    expect(peer.rpc.draftBlob).toHaveBeenCalledWith(
      expect.objectContaining({ blobId: hostRow.key, offset: 0 }), expect.any(AbortSignal),
    )
    expect(peer.rpc.draftBlob.mock.calls.every(([request]) => request.data === undefined)).toBe(true)
    expect(peer.rpc.draftBlob.mock.calls.some(([request]) => request.blobId === localKey)).toBe(false)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(peer.current.version).toBe(5)
    expect(contents(peer.current).draft.text).toBe('远端图文')
    expect(prompt).not.toHaveBeenCalled()
    const backup = (await shared.listHistory()).find(entry => entry.document === localDocument)
    expect(backup).toBeDefined()
    expect(backup!.missingImageCount).toBeUndefined()
    const stored = await readDraftHistory(scope, backup!.id)
    expect(stored?.copies.get(localKey)?.size).toBe(3)
    expect(localStorage.getItem(journalKey)).toBeNull()
    expect(Object.keys(localStorage).filter(key => key.startsWith(`${scope}.writer.`))).toEqual([])
  })

  it.each(['missing', 'corrupt', 'expired', 'other-scope', 'different-key'] as const)(
    'keeps input protected when the historical image copy is %s', async (history) => {
      const { peer, shell, shared, prompt } = await legacyConflict(history)
      expect(shared.view.getSnapshot().conflict).toMatchObject({
        local: '', remote: '远端图文', localFiles: ['pic.png'], remoteFiles: ['pic.png'],
      })
      await expect(shared.resolve('remote')).rejects.toThrow()
      expect(shared.view.getSnapshot().status).toBe('conflict')
      expect(shared.view.getSnapshot().resolving).toBeUndefined()
      expect(shared.view.getSnapshot().conflict).toMatchObject({
        local: '', remote: '远端图文', localFiles: ['pic.png'],
      })
      expect(shell.snapshot.draft).toBe('')
      expect(shell.snapshot.attachmentIds).toEqual([])
      expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
      expect(contents(peer.current).draft.text).toBe('远端图文')
      expect(prompt).not.toHaveBeenCalled()
    },
  )
})

describe('local draft history integration', () => {
  it('protects a clean non-empty draft before a non-send remote clear', async () => {
    const { peer, shell, shared } = await opened('已同步内容')
    peer.emit(peer.advance({ document: '' }))
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
    expect(shared.view.getSnapshot().status).toBe('synced')
    await vi.waitFor(async () => {
      const entries = await shared.listHistory()
      expect(entries.some(entry => entry.reason === 'replace' && entry.document === draftDocument('已同步内容'))).toBe(true)
    })
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('treats a configured-only remote frame as clearing content and protects the previous draft', async () => {
    const { peer, shell, shared } = await opened('本地文字')
    const configured = JSON.stringify({ draft: { text: '', references: [] }, attachments: [], configured: true })
    peer.emit(peer.advance({ document: configured }))
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
    expect(peer.current.document).toBe(configured)
    await vi.waitFor(async () => {
      const entries = await shared.listHistory()
      expect(entries.some(entry => entry.reason === 'replace' && entry.document === draftDocument('本地文字'))).toBe(true)
    })
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(shared.view.getSnapshot().conflict).toBeUndefined()
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('clears without history capture for an accepted remote send', async () => {
    const { peer, shell, shared } = await opened('已发送内容')
    peer.emit(peer.advance({ sentVersion: 4, document: '', summary: '' }))
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('') })
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(shared.view.getSnapshot().conflict).toBeUndefined()
    expect(historyRecords()).toHaveLength(0)
  })

  it('keeps the non-empty draft in a conflict when a remote clear cannot be protected', async () => {
    const { peer, shell, shared } = await opened('唯一副本')
    indexed.putError = new Error('quota')
    peer.emit(peer.advance({ document: '' }))
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('conflict') })
    expect(shared.view.getSnapshot()).toMatchObject({ historyError: true, conflict: { local: '唯一副本', remote: '' } })
    expect(shell.snapshot.draft).toBe('唯一副本')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    indexed.putError = undefined
    await shared.resolve('local')
    expect(shell.snapshot.draft).toBe('唯一副本')
    expect(contents(peer.current).draft.text).toBe('唯一副本')
    expect(shared.view.getSnapshot().status).toBe('synced')
  })

  it('conflicts when the user edits while a remote clear waits for protection', async () => {
    const { peer, shell, shared } = await opened('基线')
    const gate = Promise.withResolvers<undefined>()
    indexed.putWait = gate.promise
    const started = indexed.putStarted
    peer.emit(peer.advance({ document: '' }))
    await vi.waitFor(() => { expect(indexed.putStarted).toBeGreaterThan(started) })
    shell.setDraft('等待期间输入')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('等待期间输入') })
    indexed.putWait = undefined
    gate.resolve(undefined)
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('conflict') })
    expect(shared.view.getSnapshot().conflict).toMatchObject({ local: '等待期间输入', remote: '' })
    expect(shell.snapshot.draft).toBe('等待期间输入')
    expect(historyRecords().some(record => (record.value as Record<string, unknown>).document === draftDocument('基线'))).toBe(true)
  })

  it('abandons a remote clear when authorization is revoked during protection', async () => {
    const { peer, shell, shared } = await opened('基线')
    const gate = Promise.withResolvers<undefined>()
    indexed.putWait = gate.promise
    const started = indexed.putStarted
    peer.emit(peer.advance({ document: '' }))
    await vi.waitFor(() => { expect(indexed.putStarted).toBeGreaterThan(started) })
    shared.revoke()
    indexed.putWait = undefined
    gate.resolve(undefined)
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('error') })
    expect(shell.snapshot.draft).toBe('')
    expect(shared.view.getSnapshot().historyScope).toBeUndefined()
  })

  it('captures conflict and resolve snapshots with the writer and exposes the authorized scope', async () => {
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写', '基线')
    const scope = shared.view.getSnapshot().historyScope
    expect(scope).toMatch(/^dsh\.shared-draft\./)
    await vi.waitFor(() => { expect(historyRecords()).toHaveLength(1) })
    const saved = historyRecords()[0]!.value as Record<string, unknown>
    expect(saved).toMatchObject({ reason: 'conflict', document: draftDocument('本地改写'), version: 4 })
    expect(typeof saved.writer).toBe('string')
    shell.setDraft('冲突后补充')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('冲突后补充') })
    await shared.resolve('remote')
    await vi.waitFor(() => { expect(historyRecords()).toHaveLength(2) })
    const entries = await shared.listHistory()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ reason: 'resolve', document: draftDocument('冲突后补充') })
    expect(entries[0]!.createdAt).toBeGreaterThanOrEqual(entries[1]!.createdAt)
    expect(entries.every(entry => entry.missingImageCount === undefined)).toBe(true)
    expect(entries.every(entry => typeof entry.writer === 'string')).toBe(true)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('restores a history snapshot after protecting the current input and syncs without sending', async () => {
    const { peer, shell, shared, prompt } = await opened('当前稿')
    const scope = shared.view.getSnapshot().historyScope!
    await saveDraftHistory(scope, { reason: 'conflict', document: draftDocument('历史稿'), version: 4, writer: 'seed' }, new Map())
    const entries = await shared.listHistory()
    expect(entries).toHaveLength(1)
    await shared.restoreHistory(entries[0]!.id)
    expect(shell.snapshot.draft).toBe('历史稿')
    expect(contents(peer.current).draft.text).toBe('历史稿')
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(prompt).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      const saved = historyRecords().map(record => record.value as Record<string, unknown>)
      expect(saved.some(entry => entry.reason === 'restore' && entry.document === draftDocument('当前稿'))).toBe(true)
    })
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
  })

  it('restores history images with verified copies and fresh unuploaded keys', async () => {
    const { peer, shell, shared, root } = await opened('原稿')
    const scope = shared.view.getSnapshot().historyScope!
    const key = randomUUID()
    const row: Attachment = { key, blobId: key, name: 'pic.png', type: 'image/png', size: 3, loaded: 3 }
    const blob = new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' })
    await saveDraftHistory(scope, { reason: 'conflict', document: draftDocument('带图历史', [row]), version: 4, writer: 'seed' },
      new Map([[key, blob]]))
    const entries = await shared.listHistory()
    expect(entries[0]!.missingImageCount).toBeUndefined()
    await shared.restoreHistory(entries[0]!.id)
    expect(shell.snapshot.draft).toBe('带图历史')
    expect(shell.snapshot.attachmentIds).toHaveLength(1)
    const rows = contents(peer.current).attachments
    expect(rows).toHaveLength(1)
    expect(rows[0]!.key).not.toBe(key)
    expect(rows[0]!.blobId).toBe(rows[0]!.key)
    expect(rows[0]).toMatchObject({ name: 'pic.png', type: 'image/png', size: 3, loaded: 3 })
    expect(peer.rpc.draftBlob.mock.calls.some(([request]) => request.blobId === rows[0]!.key && request.data === 'AQID')).toBe(true)
    const restored = root.resolveDraftAttachments(shell.snapshot.attachmentIds)
    expect(restored[0]!.file.size).toBe(3)
  })

  it('rejects restore when the Host changed during synchronization and keeps the conflict', async () => {
    const { peer, shell, shared, prompt } = await opened('原稿')
    const scope = shared.view.getSnapshot().historyScope!
    await saveDraftHistory(scope, { reason: 'conflict', document: draftDocument('历史稿'), version: 4, writer: 'seed' }, new Map())
    const entries = await shared.listHistory()
    peer.advance({ document: documentOf('另一设备改写') })
    await expect(shared.restoreHistory(entries[0]!.id)).rejects.toMatchObject({ reason: 'applied-unsynced' })
    expect(shared.view.getSnapshot()).toMatchObject({
      status: 'conflict', restorePending: true, conflict: { local: '历史稿', remote: '另一设备改写' },
    })
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shell.snapshot.draft).toBe('历史稿')
    expect(shared.view.getSnapshot().conflict).toMatchObject({ local: '历史稿', remote: '另一设备改写' })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('keeps the current draft and history entry when a stored image is missing', async () => {
    const { shell, shared } = await opened('当前输入')
    const scope = shared.view.getSnapshot().historyScope!
    const key = randomUUID()
    const row: Attachment = { key, blobId: key, name: 'pic.png', type: 'image/png', size: 3, loaded: 3 }
    const blob = new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' })
    await saveDraftHistory(scope, { reason: 'conflict', document: draftDocument('历史图文', [row]), version: 4, writer: 'seed' },
      new Map([[key, blob]]))
    indexed.databases.get('dsh-draft-history')!.stores.get('blobs')!.records.clear()
    const entries = await shared.listHistory()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.missingImageCount).toBe(1)
    await expect(shared.restoreHistory(entries[0]!.id)).rejects.toMatchObject({ code: 'incomplete' })
    expect(shell.snapshot.draft).toBe('当前输入')
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    const after = await shared.listHistory()
    expect(after).toHaveLength(1)
    expect(after[0]!.missingImageCount).toBe(1)
  })

  it('restores the same latest snapshot without creating another record or Host revision', async () => {
    const { peer, shell, shared } = await opened('同稿')
    const scope = shared.view.getSnapshot().historyScope!
    await saveDraftHistory(scope, { reason: 'conflict', document: draftDocument('同稿'), version: 4, writer: 'seed' }, new Map())
    const before = await shared.listHistory()
    expect(before).toHaveLength(1)
    await shared.restoreHistory(before[0]!.id)
    const after = await shared.listHistory()
    expect(after).toHaveLength(1)
    expect(after[0]!.id).toBe(before[0]!.id)
    expect(after[0]).toMatchObject({ reason: 'restore', document: draftDocument('同稿') })
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(shell.snapshot.draft).toBe('同稿')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('keeps a restored image pending when native upload is rejected and retries the real upload', async () => {
    const png = Uint8Array.from({ length: 154 }, (_, index) => (index * 7) % 256)
    const { peer, shell, shared, root, prompt, stored, blobCalls, uploadImage } = await receiptOpened('原稿', png)
    const scope = shared.view.getSnapshot().historyScope!
    const historyKey = randomUUID()
    const historyRow: Attachment = {
      key: historyKey, blobId: historyKey, name: 'red.png', type: 'image/png', size: png.length, loaded: png.length,
    }
    await saveDraftHistory(scope, { reason: 'replace', document: draftDocument('带图历史', [historyRow]), version: 4, writer: 'seed' },
      new Map([[historyKey, new File([png], 'red.png', { type: 'image/png' })]]))
    const before = await shared.listHistory()
    expect(before).toHaveLength(1)
    const selectedId = before[0]!.id
    uploadImage.mockRejectedValueOnce(new Error('uploadFileBinary rejected'))

    let failure: unknown
    try {
      await shared.restoreHistory(selectedId)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(DraftResolutionError)
    expect(failure).toMatchObject({ reason: 'applied-unsynced' })
    expect((failure as DraftResolutionError).cause).toBeDefined()
    expect(shell.snapshot.draft).toBe('带图历史')
    expect(shell.snapshot.attachmentIds).toHaveLength(1)
    const restoredId = shell.snapshot.attachmentIds[0]!
    expect(root.fileUploads.getSnapshot()[restoredId]).toMatchObject({ status: 'error', message: 'uploadFileBinary rejected' })
    expect(shared.view.getSnapshot()).toMatchObject({ status: 'uploading', restorePending: true })
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shared.view.getSnapshot().historyLimit).toBeUndefined()
    const placeholder = contents(peer.current)
    expect(placeholder.draft.text).toBe('带图历史')
    expect(placeholder.attachments).toHaveLength(1)
    expect(placeholder.attachments[0]).toMatchObject({ name: 'red.png', type: 'image/png', size: 154, loaded: 0, blobId: '' })
    expect(placeholder.attachments[0]!.key).not.toBe(historyKey)
    const freshKey = placeholder.attachments[0]!.key
    expect(uploadImage).toHaveBeenCalledOnce()
    expect(blobCalls).toHaveLength(0)
    await vi.waitFor(async () => {
      const entries = await shared.listHistory()
      expect(entries).toHaveLength(2)
      expect(entries.find(entry => entry.id === selectedId)).toMatchObject({
        reason: 'restore', document: draftDocument('带图历史', [historyRow]),
      })
      expect(entries.some(entry => entry.document === draftDocument('原稿'))).toBe(true)
      expect(entries.filter(entry => (JSON.parse(entry.document) as { draft: DraftSnapshot }).draft.text === '带图历史'))
        .toHaveLength(1)
    })
    const historyCount = historyRecords().length

    uploadImage.mockRejectedValueOnce(new Error('uploadFileBinary rejected twice'))
    root.retryFileUpload(peer.sessionId, restoredId)
    await expect(shared.retry()).rejects.toThrow()
    expect(uploadImage).toHaveBeenCalledTimes(2)
    expect(blobCalls).toHaveLength(0)
    expect(shared.view.getSnapshot().restorePending).toBe(true)
    expect(contents(peer.current).attachments[0]).toMatchObject({ key: freshKey, loaded: 0, blobId: '' })

    shell.setDraft('带图历史\n晚到编辑')
    expect(shell.snapshot.draft).toBe('带图历史\n晚到编辑')
    root.retryFileUpload(peer.sessionId, restoredId)
    await shared.retry()
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('synced') })
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
    expect(shell.snapshot.draft).toBe('带图历史\n晚到编辑')
    const final = contents(peer.current)
    expect(final.draft.text).toBe('带图历史\n晚到编辑')
    expect(final.attachments).toHaveLength(1)
    expect(final.attachments[0]).toMatchObject({
      key: freshKey, blobId: freshKey, loaded: 154, size: 154, name: 'red.png', type: 'image/png',
    })
    const receipts = blobCalls.filter(call => call.imageReceipt !== undefined)
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      blobId: freshKey, offset: 0, total: 154, imageReceipt: { receiptId: 'local-image', mediaType: 'image/png' },
    })
    expect(stored.get(freshKey)).toEqual(png)
    expect(historyRecords()).toHaveLength(historyCount)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('keeps the restored draft pending when Host writeDraft fails and retries current content without sending', async () => {
    const { peer, shell, shared, prompt } = await opened('当前稿')
    const scope = shared.view.getSnapshot().historyScope!
    await saveDraftHistory(scope, { reason: 'conflict', document: draftDocument('历史稿'), version: 4, writer: 'seed' }, new Map())
    const entries = await shared.listHistory()
    const selectedId = entries[0]!.id
    peer.rpc.writeDraft.mockRejectedValueOnce(new Error('writeDraft failed'))
    let failure: unknown
    try {
      await shared.restoreHistory(selectedId)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(DraftResolutionError)
    expect(failure).toMatchObject({ reason: 'applied-unsynced' })
    expect((failure as DraftResolutionError).cause).toBeInstanceOf(Error)
    expect(((failure as DraftResolutionError).cause as Error).message).toBe('writeDraft failed')
    expect(shared.view.getSnapshot()).toMatchObject({ status: 'error', failureKind: 'write', restorePending: true })
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shell.snapshot.draft).toBe('历史稿')
    expect(contents(peer.current).draft.text).toBe('当前稿')
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(historyRecords()).toHaveLength(2)

    shell.setDraft('历史稿\n晚到编辑')
    await shared.retry()
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('synced') })
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
    expect(shell.snapshot.draft).toBe('历史稿\n晚到编辑')
    expect(contents(peer.current).draft.text).toBe('历史稿\n晚到编辑')
    expect(peer.rpc.writeDraft).toHaveBeenCalledTimes(2)
    await vi.waitFor(async () => {
      const after = await shared.listHistory()
      expect(after).toHaveLength(2)
      expect(after.find(entry => entry.id === selectedId)).toMatchObject({ reason: 'restore', document: draftDocument('历史稿') })
      expect(after.some(entry => entry.document === draftDocument('当前稿'))).toBe(true)
    })
    expect(historyRecords()).toHaveLength(2)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('keeps a restored image pending when draftBlob fails and re-uploads the same fresh key on retry', async () => {
    const { peer, shell, shared, prompt } = await opened('原稿')
    const scope = shared.view.getSnapshot().historyScope!
    const key = randomUUID()
    const row: Attachment = { key, blobId: key, name: 'pic.png', type: 'image/png', size: 3, loaded: 3 }
    const blob = new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' })
    await saveDraftHistory(scope, { reason: 'conflict', document: draftDocument('带图历史', [row]), version: 4, writer: 'seed' },
      new Map([[key, blob]]))
    const entries = await shared.listHistory()
    const defaultBlob = peer.rpc.draftBlob.getMockImplementation()!
    const blobCalls: BlobRequest[] = []
    peer.rpc.draftBlob.mockImplementation(async (request) => {
      blobCalls.push(request)
      if (blobCalls.length === 1) throw new Error('draft blob rejected')
      return defaultBlob(request)
    })
    let failure: unknown
    try {
      await shared.restoreHistory(entries[0]!.id)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(DraftResolutionError)
    expect(failure).toMatchObject({ reason: 'applied-unsynced' })
    expect(shared.view.getSnapshot().restorePending).toBe(true)
    expect(shell.snapshot.draft).toBe('带图历史')
    const placeholder = contents(peer.current)
    expect(placeholder.draft.text).toBe('带图历史')
    expect(placeholder.attachments[0]).toMatchObject({ loaded: 0, blobId: '', size: 3, name: 'pic.png' })
    const freshKey = placeholder.attachments[0]!.key
    expect(blobCalls).toHaveLength(1)
    expect(blobCalls[0]).toMatchObject({ blobId: freshKey, offset: 0, total: 3, data: 'AQID' })
    expect(blobCalls[0]!.imageReceipt).toBeUndefined()

    await shared.retry()
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('synced') })
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
    expect(blobCalls).toHaveLength(2)
    expect(blobCalls[1]).toMatchObject({ blobId: freshKey, offset: 0, total: 3, data: 'AQID' })
    expect(contents(peer.current).attachments[0]).toMatchObject({ key: freshKey, blobId: freshKey, loaded: 3 })
    expect(historyRecords()).toHaveLength(2)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('waits for resumeAfterUpload and clears restorePending only after late edits are confirmed', async () => {
    const png = Uint8Array.from({ length: 154 }, (_, index) => index)
    const { peer, shell, shared, prompt, blobCalls, uploadImage } = await receiptOpened('原稿', png)
    const scope = shared.view.getSnapshot().historyScope!
    const historyKey = randomUUID()
    const historyRow: Attachment = {
      key: historyKey, blobId: historyKey, name: 'red.png', type: 'image/png', size: png.length, loaded: png.length,
    }
    await saveDraftHistory(scope, { reason: 'replace', document: draftDocument('带图历史', [historyRow]), version: 4, writer: 'seed' },
      new Map([[historyKey, new File([png], 'red.png', { type: 'image/png' })]]))
    const entries = await shared.listHistory()
    const gate = Promise.withResolvers<undefined>()
    uploadImage.mockImplementationOnce(async () => {
      await gate.promise
      return { ok: true as const, value: {
        receiptId: brandString<FileUploadValue['receiptId']>('local-image'),
        image: { attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 154, width: 1, height: 1 },
      } }
    })
    const restoring = shared.restoreHistory(entries[0]!.id)
    await vi.waitFor(() => { expect(contents(peer.current).attachments[0]).toMatchObject({ loaded: 0, blobId: '' }) })
    expect(shared.view.getSnapshot().restorePending).toBe(true)
    expect(shell.snapshot.draft).toBe('带图历史')
    const freshKey = contents(peer.current).attachments[0]!.key
    shell.setDraft('带图历史\n等待中编辑')
    expect(shell.snapshot.draft).toBe('带图历史\n等待中编辑')
    gate.resolve(undefined)
    await restoring
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('synced') })
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
    expect(contents(peer.current).draft.text).toBe('带图历史\n等待中编辑')
    expect(contents(peer.current).attachments[0]).toMatchObject({ key: freshKey, blobId: freshKey, loaded: 154 })
    expect(uploadImage).toHaveBeenCalledOnce()
    expect(blobCalls.filter(call => call.imageReceipt !== undefined)).toHaveLength(1)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('protects the selected history and replacing input together and rejects an over-capacity restore before adopting', async () => {
    const { peer, shell, shared, root, id, prompt, blobCalls } = await receiptOpened('baseline')
    const scope = shared.view.getSnapshot().historyScope!
    const bytes = new Uint8Array(7 * 1024 * 1024)
    const historyRows: Attachment[] = []
    const historyCopies = new Map<string, Blob>()
    for (let index = 0; index < 10; index += 1) {
      const key = randomUUID()
      historyRows.push({ key, blobId: key, name: `history${index}.png`, type: 'image/png',
        size: bytes.length, loaded: bytes.length })
      historyCopies.set(key, new File([bytes], `history${index}.png`, { type: 'image/png' }))
    }
    await saveDraftHistory(scope, { reason: 'replace', document: draftDocument('history 70', historyRows), version: 3, writer: 'seed' },
      historyCopies)
    const before = await shared.listHistory()
    expect(before).toHaveLength(1)
    const files = root.createDrafts(id, Array.from({ length: 10 }, (_, index) =>
      new File([bytes], `current${index}.png`, { type: 'image/png' })), true)
    expect(shell.addAttachments(files.map(file => file.id))).toBe(true)
    expect(shell.snapshot.attachmentIds).toHaveLength(10)
    shell.setDraft('current 70')
    const blobKeysBefore = [...indexed.databases.get('dsh-draft-history')!.stores.get('blobs')!.records.keys()]
    expect(blobKeysBefore).toHaveLength(10)

    await expect(shared.restoreHistory(before[0]!.id)).rejects.toMatchObject({ code: 'limit' })
    expect(shared.view.getSnapshot().historyLimit).toBe(true)
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
    expect(shell.snapshot.draft).toBe('current 70')
    expect(shell.snapshot.attachmentIds).toHaveLength(10)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(peer.current.document).toBe(documentOf('baseline'))
    expect(await shared.listHistory()).toEqual(before)
    expect([...indexed.databases.get('dsh-draft-history')!.stores.get('blobs')!.records.keys()]).toEqual(blobKeysBefore)

    for (const key of [...shell.snapshot.attachmentIds]) shell.removeAttachment(key)
    shell.setDraft('current text')
    await shared.restoreHistory(before[0]!.id)
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('synced') })
    expect(shared.view.getSnapshot().historyLimit).toBeUndefined()
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
    expect(shell.snapshot.draft).toBe('history 70')
    expect(shell.snapshot.attachmentIds).toHaveLength(10)
    const after = await shared.listHistory()
    expect(after).toHaveLength(2)
    expect(after.find(entry => entry.id === before[0]!.id)).toMatchObject({
      reason: 'restore', document: draftDocument('history 70', historyRows),
    })
    expect(after.some(entry => entry.document === draftDocument('current text'))).toBe(true)
    const host = contents(peer.current)
    expect(host.draft.text).toBe('history 70')
    expect(host.attachments).toHaveLength(10)
    expect(host.attachments.every(row =>
      row.blobId === row.key && row.loaded === bytes.length && row.size === bytes.length)).toBe(true)
    expect(blobCalls.filter(call => call.imageReceipt !== undefined)).toHaveLength(10)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('clears restorePending and hides restored data when authorization is revoked after adoption', async () => {
    const { peer, shell, shared, prompt } = await opened('当前稿')
    const scope = shared.view.getSnapshot().historyScope!
    await saveDraftHistory(scope, { reason: 'conflict', document: draftDocument('历史稿'), version: 4, writer: 'seed' }, new Map())
    const entries = await shared.listHistory()
    peer.rpc.writeDraft.mockRejectedValueOnce(new Error('writeDraft failed'))
    await expect(shared.restoreHistory(entries[0]!.id)).rejects.toMatchObject({ reason: 'applied-unsynced' })
    expect(shared.view.getSnapshot().restorePending).toBe(true)
    shared.revoke()
    expect(shell.snapshot.draft).toBe('')
    expect(shared.view.getSnapshot().historyScope).toBeUndefined()
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
    await expect(shared.retry()).resolves.toBeUndefined()
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(prompt).not.toHaveBeenCalled()
  })

  it('hides a pending restore whose upload is in flight when authorization is revoked', async () => {
    const png = Uint8Array.from({ length: 154 }, (_, index) => index)
    const { peer, shell, shared, uploadImage } = await receiptOpened('原稿', png)
    const scope = shared.view.getSnapshot().historyScope!
    const historyKey = randomUUID()
    const historyRow: Attachment = {
      key: historyKey, blobId: historyKey, name: 'red.png', type: 'image/png', size: png.length, loaded: png.length,
    }
    await saveDraftHistory(scope, { reason: 'replace', document: draftDocument('带图历史', [historyRow]), version: 4, writer: 'seed' },
      new Map([[historyKey, new File([png], 'red.png', { type: 'image/png' })]]))
    const entries = await shared.listHistory()
    const gate = Promise.withResolvers<undefined>()
    uploadImage.mockImplementationOnce(async () => {
      await gate.promise
      return { ok: true as const, value: {
        receiptId: brandString<FileUploadValue['receiptId']>('local-image'),
        image: { attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 154, width: 1, height: 1 },
      } }
    })
    const restoring = shared.restoreHistory(entries[0]!.id)
    await vi.waitFor(() => { expect(contents(peer.current).attachments[0]).toMatchObject({ loaded: 0, blobId: '' }) })
    expect(shared.view.getSnapshot().restorePending).toBe(true)
    shared.revoke()
    expect(shell.snapshot.draft).toBe('')
    expect(shared.view.getSnapshot().historyScope).toBeUndefined()
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
    gate.resolve(undefined)
    await expect(restoring).rejects.toMatchObject({ reason: 'applied-unsynced' })
    expect(peer.rpc.writeDraft).toHaveBeenCalledOnce()
    expect(shell.snapshot.draft).toBe('')
    expect(shared.view.getSnapshot().restorePending).toBeUndefined()
  })

  it('rejects destructive resolution when local backup fails and retries after recovery', async () => {
    const { peer, shell, shared } = await opened('基线')
    indexed.putError = new Error('quota')
    shell.setDraft('本地改写')
    peer.emit(peer.advance({ document: documentOf('远端改写') }))
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('conflict') })
    await vi.waitFor(() => { expect(shared.view.getSnapshot().historyError).toBe(true) })
    await expect(shared.resolve('remote')).rejects.toMatchObject({ code: 'transaction' })
    expect(shared.view.getSnapshot()).toMatchObject({ status: 'conflict', historyError: true })
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shared.view.getSnapshot().conflict).toMatchObject({ local: '本地改写', remote: '远端改写' })
    expect(shell.snapshot.draft).toBe('本地改写')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    indexed.putError = undefined
    await shared.resolve('remote')
    expect(shell.snapshot.draft).toBe('远端改写')
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(shared.view.getSnapshot().historyError).toBeUndefined()
  })

  it('skips blank and consecutive duplicate captures and makes no history noise for clean reads', async () => {
    const clean = await opened('已同步')
    expect(await clean.shared.listHistory()).toHaveLength(0)
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写', '基线')
    await vi.waitFor(() => { expect(historyRecords()).toHaveLength(1) })
    const before = await shared.listHistory()
    expect(before).toHaveLength(1)
    await shared.resolve('remote')
    await vi.waitFor(async () => {
      const entries = await shared.listHistory()
      expect(entries).toHaveLength(1)
      expect(entries[0]!.id).toBe(before[0]!.id)
      expect(entries[0]).toMatchObject({ reason: 'resolve', document: draftDocument('本地改写') })
    })
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(shell.snapshot.draft).toBe('远端改写')
  })

  it('re-saves a single protected version instead of trusting stale memory evidence', async () => {
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写', '基线')
    await vi.waitFor(() => { expect(historyRecords()).toHaveLength(1) })
    const stores = indexed.databases.get('dsh-draft-history')!.stores
    stores.get('entries')!.records.clear()
    stores.get('blobs')!.records.clear()
    expect(await shared.listHistory()).toHaveLength(0)
    await shared.resolve('remote')
    await vi.waitFor(async () => {
      const entries = await shared.listHistory()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ reason: 'resolve', document: draftDocument('本地改写') })
    })
    expect(shell.snapshot.draft).toBe('远端改写')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
  })

  it('aborts a batched protection when the input changes while it is waiting', async () => {
    const { peer, shell, shared } = await conflicted('本地改写', '远端改写', '基线')
    shell.setDraft('第一轮编辑')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('第一轮编辑') })
    const gate = Promise.withResolvers<undefined>()
    indexed.putWait = gate.promise
    const started = indexed.putStarted
    const resolving = shared.resolve('local')
    await vi.waitFor(() => { expect(indexed.putStarted).toBeGreaterThan(started) })
    shell.setDraft('第二轮编辑')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('第二轮编辑') })
    indexed.putWait = undefined
    gate.resolve(undefined)
    await expect(resolving).rejects.toMatchObject({ reason: 'changed' })
    expect(shared.view.getSnapshot().status).toBe('conflict')
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shell.snapshot.draft).toBe('第二轮编辑')
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(contents(peer.current).draft.text).toBe('远端改写')
  })

  it('rejects two 70 MiB versions together, keeps Host and history, and retries after reducing attachments', async () => {
    const { peer, shell, shared, root, id } = await opened('baseline')
    const scope = shared.view.getSnapshot().historyScope!
    await saveDraftHistory(scope, { reason: 'replace', document: draftDocument('older history'), version: 3, writer: 'seed' }, new Map())
    const attach = (label: string) => {
      const bytes = new Uint8Array(7 * 1024 * 1024)
      const files = root.createDrafts(id, Array.from({ length: 10 }, (_, i) =>
        new File([bytes], `${label}${i}.png`, { type: 'image/png' })), true)
      expect(shell.addAttachments(files.map(file => file.id))).toBe(true)
      expect(shell.snapshot.attachmentIds).toHaveLength(10)
    }
    attach('before')
    shell.setDraft('frozen draft')
    peer.emit(peer.advance({ document: documentOf('remote') }))
    await vi.waitFor(() => { expect(shared.view.getSnapshot().status).toBe('conflict') })
    await vi.waitFor(async () => {
      const entries = await shared.listHistory()
      expect(entries).toHaveLength(2)
      const entry = entries.find(item => (JSON.parse(item.document) as { draft: DraftSnapshot }).draft.text === 'frozen draft')
      expect(entry).toBeDefined()
      const document = JSON.parse(entry!.document) as { draft: DraftSnapshot; attachments: Attachment[] }
      expect(document.draft.text).toBe('frozen draft')
      expect(document.attachments).toHaveLength(10)
    })
    for (const key of [...shell.snapshot.attachmentIds]) shell.removeAttachment(key)
    attach('after')
    shell.setDraft('edited draft')
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe('edited draft') })
    expect(shell.snapshot.attachmentIds).toHaveLength(10)
    const beforeEntries = await shared.listHistory()
    const blobRecords = indexed.databases.get('dsh-draft-history')!.stores.get('blobs')!.records
    const beforeBlobs = [...blobRecords.keys()]
    expect(beforeBlobs).toHaveLength(10)
    const beforeBlobSizes = [...blobRecords.values()].map(record => (record.value as { size: number }).size)

    indexed.openError = new Error('open failed')
    await expect(shared.listHistory()).rejects.toMatchObject({ code: 'unavailable' })
    expect(shared.view.getSnapshot().historyError).toBe(true)
    indexed.openError = undefined

    await expect(shared.resolve('remote')).rejects.toMatchObject({ code: 'limit' })
    expect(shared.view.getSnapshot()).toMatchObject({
      status: 'conflict', historyLimit: true, conflict: { local: 'frozen draft', remote: 'remote' },
    })
    expect(shared.view.getSnapshot().resolving).toBeUndefined()
    expect(shared.view.getSnapshot().historyError).toBeUndefined()
    expect(shell.snapshot.draft).toBe('edited draft')
    expect(shell.snapshot.attachmentIds).toHaveLength(10)
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(peer.current.document).toBe(documentOf('remote'))
    expect(await shared.listHistory()).toEqual(beforeEntries)
    expect([...blobRecords.keys()]).toEqual(beforeBlobs)
    expect([...blobRecords.values()].map(record => (record.value as { size: number }).size)).toEqual(beforeBlobSizes)

    for (const key of [...shell.snapshot.attachmentIds]) shell.removeAttachment(key)
    indexed.openError = new Error('open failed')
    await expect(shell.sharedDraft!.resolve('remote')).rejects.toMatchObject({ code: 'unavailable' })
    expect(shared.view.getSnapshot()).toMatchObject({ status: 'conflict', historyError: true })
    expect(shared.view.getSnapshot().historyLimit).toBeUndefined()
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    expect(peer.current.document).toBe(documentOf('remote'))
    expect(historyRecords()).toHaveLength(2)
    indexed.openError = undefined

    await shell.sharedDraft!.resolve('remote')
    expect(shell.snapshot.draft).toBe('remote')
    expect(contents(peer.current).draft.text).toBe('remote')
    expect(shared.view.getSnapshot().status).toBe('synced')
    expect(shared.view.getSnapshot().historyLimit).toBeUndefined()
    expect(shared.view.getSnapshot().historyError).toBeUndefined()
    expect(peer.rpc.writeDraft).not.toHaveBeenCalled()
    await vi.waitFor(async () => {
      const entries = await shared.listHistory()
      expect(entries).toHaveLength(3)
      const texts = entries.map(entry => (JSON.parse(entry.document) as { draft: DraftSnapshot }).draft.text)
      expect(texts).toContain('older history')
      expect(texts).toContain('frozen draft')
      expect(texts).toContain('edited draft')
    })
  })

  it('hides history scope while suspended or revoked and restores it only for the same owner', async () => {
    const { shared } = await conflicted('本地改写', '远端改写', '基线')
    const scope = shared.view.getSnapshot().historyScope!
    const owner = (JSON.parse(scope.slice('dsh.shared-draft.'.length)) as [string])[0]
    await vi.waitFor(() => { expect(historyRecords()).toHaveLength(1) })
    shared.suspend()
    expect(shared.view.getSnapshot().historyScope).toBeUndefined()
    await expect(shared.listHistory()).rejects.toMatchObject({ reason: 'unavailable' })
    expect(historyRecords()).toHaveLength(1)
    shared.authorize(owner)
    await vi.waitFor(() => { expect(shared.view.getSnapshot().historyScope).toBe(scope) })
    expect(await shared.listHistory()).toHaveLength(1)
    shared.revoke()
    expect(shared.view.getSnapshot().historyScope).toBeUndefined()
    expect(shared.view.getSnapshot().historyError).toBeUndefined()
    await expect(shared.listHistory()).rejects.toMatchObject({ reason: 'unavailable' })
  })

  it('captures a protective snapshot before revoking the visible draft', async () => {
    const { shell, shared } = await opened('已同步')
    shared.suspend()
    shell.setDraft('撤权前输入')
    shared.revoke()
    expect(shell.snapshot.draft).toBe('')
    await vi.waitFor(() => { expect(historyRecords()).toHaveLength(1) })
    expect(historyRecords()[0]!.value).toMatchObject({ reason: 'revoke', document: draftDocument('撤权前输入') })
  })

  it('reports localSaved only for confirmed persistence of the current non-empty document', async () => {
    const { shell, shared, root, id } = await opened('已同步')
    expect(shared.view.getSnapshot().localSaved).toBeUndefined()
    shared.suspend()
    shell.setDraft('本机文本')
    await vi.waitFor(() => { expect(shared.view.getSnapshot().localSaved).toBe(true) })
    shell.setDraft('')
    await vi.waitFor(() => { expect(shared.view.getSnapshot().localSaved).toBeUndefined() })
    shell.setDraft('带图草稿')
    const [file] = root.createDrafts(id, [new File(['abc'], 'pic.png', { type: 'image/png' })], true)
    shell.addAttachments([file!.id])
    await vi.waitFor(() => { expect(shared.view.getSnapshot().pending?.length).toBe(1) })
    expect(shared.view.getSnapshot().localSaved).toBeUndefined()
    shared.suspend()
    await vi.waitFor(() => { expect(shared.view.getSnapshot().localSaved).toBe(true) })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('storage full') })
    shell.setDraft('写入失败')
    await vi.waitFor(() => { expect(shared.view.getSnapshot().localSaved).toBeUndefined() })
    expect(shared.view.getSnapshot().status).toBe('error')
  })
})
