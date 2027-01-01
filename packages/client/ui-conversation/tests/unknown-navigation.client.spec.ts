// @vitest-environment jsdom
import { randomUUID } from 'node:crypto'
import type {
  MutableSessionEventSource, SessionFace, SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  SessionDraftBlobRequest as BlobRequest, SessionDraftBlobValue, SessionDraftValue as Frame,
  SessionHistoryRoute, SessionRequestId, SessionWriteDraftRequest as Write,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FileUploadValue } from '@deepseek-ai/dsh-client-file-upload/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate, RemoteError, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DraftSnapshot } from '../src/client/contract/draft-editor.ts'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { zh } from '../src/client/locales.ts'
import { queueEditImages } from '../src/client/queue/edit-images.ts'
import { ConversationController } from '../src/client/service.ts'

const OWNER = 'local-owner' as NonNullable<SessionSnapshot['promptHistoryOwner']>
const ROUTE: SessionHistoryRoute = {
  serverId: '1234abcd', routeEpoch: 'route-1', available: true,
  continuityEpoch: 'paired-continuity', supportsExpectedPromptTurn: true,
}
const routeIdentityFor = (id: SessionId): string => JSON.stringify([OWNER, ROUTE.serverId, ROUTE.continuityEpoch, id])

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

function attachment(name: string, type: string, ready = true): Attachment {
  const key = randomUUID()
  return { key, blobId: ready ? key : '', name, type, size: 3, loaded: ready ? 3 : 1 }
}

/** Independent Host draft snapshots, including delayed and duplicated frames. */
function host(sessionId: SessionId, text = '', attachments: Attachment[] = []) {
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
  const readDraft = vi.fn(async (_request: { sessionId: SessionId; draftGeneration?: string },
    _signal?: AbortSignal): Promise<Result> => ({ ok: true, value: current }))
  const writeDraft = vi.fn(async (request: Write, _signal?: AbortSignal): Promise<Result> => {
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
  const draftBlob = vi.fn(async (request: BlobRequest, _signal?: AbortSignal): Promise<BlobResult> => ({
    ok: true as const,
    value: {
      blobId: request.blobId, offset: request.offset + atob(request.data ?? '').length, total: request.total ?? 3,
      ...(request.data === undefined ? { data: 'AQID' } : {}),
    },
  }))
  return {
    sessionId, generation, rpc: { readDraft, writeDraft, followDraft, draftBlob }, emit, advance,
    get current() { return current }, get readers() { return listeners.size },
  }
}

/** Route draft RPCs to the selected Session's independent Host draft. */
function routed(peers: ReturnType<typeof host>[]) {
  const byId = new Map(peers.map(peer => [peer.sessionId, peer]))
  const peerFor = (request: { sessionId: SessionId }) => {
    const peer = byId.get(request.sessionId)
    if (peer === undefined) throw new Error(`Unknown Session ${request.sessionId}`)
    return peer
  }
  return {
    readDraft: vi.fn(async (request: { sessionId: SessionId; draftGeneration?: string }, signal?: AbortSignal) =>
      peerFor(request).rpc.readDraft(request, signal)),
    writeDraft: vi.fn(async (request: Write, signal?: AbortSignal) =>
      peerFor(request).rpc.writeDraft(request, signal)),
    followDraft: vi.fn(async function* (request: { sessionId: SessionId }, signal: AbortSignal) {
      yield* peerFor(request).rpc.followDraft(request, signal)
    }),
    draftBlob: vi.fn(async (request: BlobRequest, signal?: AbortSignal) =>
      peerFor(request).rpc.draftBlob(request, signal)),
  }
}

async function bench() {
  const runtime = await SlotTestRuntime.create()
  vi.spyOn(queueEditImages, 'write').mockResolvedValue(undefined)
  vi.spyOn(queueEditImages, 'read').mockResolvedValue(undefined)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unknown-navigation')
  const idA = brandString<SessionId>(`zr~1234abcd~${randomUUID()}`)
  const idB = brandString<SessionId>(`zr~1234abcd~${randomUUID()}`)
  const peerA = host(idA, '带图旧请求', [attachment('pic.png', 'image/png')])
  const peerB = host(idB)
  const promptFor = (id: SessionId) => vi.fn(async (...args: Parameters<SessionFace['prompt']>) => {
    const currentEpoch = runtime.sessions.binding(id)?.session.getSnapshot().promptRouteEpoch
    if (args[5] !== undefined && args[5] !== currentEpoch) {
      return {
        ok: false as const,
        error: new RemoteError('prompt-route-mismatch', 'verified prompt route changed before dispatch', { sessionId: id }) as never,
      }
    }
    return { ok: true as const, value: { accepted: true as const } }
  })
  const promptA = promptFor(idA)
  const promptB = promptFor(idB)
  runtime.fileUpload.upload = vi.fn(async () => ({ ok: true as const, value: {
    receiptId: brandString<FileUploadValue['receiptId']>('local-file'),
    file: { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'notes.txt', bytes: 3 },
  } }))
  runtime.fileUpload.uploadImage = vi.fn(async () => ({ ok: true as const, value: {
    receiptId: brandString<FileUploadValue['receiptId']>('local-image'),
    image: { attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 3, width: 1, height: 1 },
  } }))
  runtime.remote.provideNamespaces({ session: routed([peerA, peerB]) })
  await runtime.sessions.add({
    id: idA, summary: {},
    snapshot: {
      blank: false, running: true,
      mutationAuthority: OWNER, promptHistoryOwner: OWNER,
      promptRouteIdentity: routeIdentityFor(idA), promptRouteEpoch: ROUTE.routeEpoch,
    },
    session: { prompt: promptA },
  })
  await runtime.sessions.add({
    id: idB, summary: {},
    snapshot: {
      blank: true, running: false,
      mutationAuthority: OWNER, promptHistoryOwner: OWNER,
      promptRouteIdentity: routeIdentityFor(idB), promptRouteEpoch: ROUTE.routeEpoch,
    },
    session: { prompt: promptB },
  })
  const hub = new InputHub(runtime.ctx, makeTranslate(zh, {}))
  hub.authorizeDraftOwner(OWNER)
  hub.authorizeDraftRoute(ROUTE)
  await runtime.ctx.plugin(ConversationController, {
    input: hub, blocks: new ComposerBlockRegistry(), maxConcurrentFileUploads: createSnapshotStore(2),
  }).await()
  const root = runtime.ctx.get('conversation') as ConversationController
  onTestFinished(async () => { await runtime.dispose() })
  const retain = async (id: SessionId) => {
    const reference = runtime.sessions.retain(id, { source: 'mainView', facets: { conversation: true } })
    await reference.ready
    onTestFinished(() => { reference.release() })
    return reference
  }
  const refA = await retain(idA)
  const shellA = hub.shellFor(refA.binding)
  await vi.waitFor(() => { expect(shellA.snapshot.draft).toBe('带图旧请求') })
  await vi.waitFor(() => { expect(shellA.snapshot.attachmentIds).toHaveLength(1) })
  await vi.waitFor(() => { expect(peerA.readers).toBe(1) })
  const imageId = shellA.snapshot.attachmentIds[0]!
  await vi.waitFor(() => { expect(root.fileUploads.getSnapshot()[imageId]?.status).toBe('ready') })
  return { runtime, hub, root, idA, idB, peerA, peerB, promptA, promptB, refA, shellA, imageId, retain }
}

async function openUnknown(b: Awaited<ReturnType<typeof bench>>) {
  const events = b.runtime.sessions.binding(b.idA)!.eventSource as MutableSessionEventSource
  events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } })
  const session = b.runtime.sessions.binding(b.idA)!.session
  vi.spyOn(session, 'beginSubmission').mockImplementation(input => input.requestId
    ? { requestId: input.requestId, abandon: () => {} }
    : { requestId: brandString<SessionRequestId>('request-original-1'), abandon: () => {} })
  b.promptA.mockRejectedValueOnce(new Error('response lost after admission'))
  b.shellA.submit('steer', 'click')
  await vi.waitFor(() => { expect(b.shellA.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
  await vi.waitFor(() => { expect(b.shellA.snapshot.phase).toBe('plain') })
  const snapshot = b.runtime.sessions.binding(b.idA)!.session.getSnapshot()
  expect(snapshot.promptRouteIdentity).toBe(routeIdentityFor(b.idA))
  expect(snapshot.promptRouteEpoch).toBe(ROUTE.routeEpoch)
  const sent = b.promptA.mock.calls[0]
  if (sent === undefined) throw new Error('Missing prompt call')
  expect(sent[5]).toBe(ROUTE.routeEpoch)
  return sent
}

afterEach(() => { vi.restoreAllMocks(); localStorage.clear() })

describe('unknown draft navigation between Sessions', () => {
  it('leaves a safe unknown request for a new Session and restores its identity and image on return', async () => {
    const b = await bench()
    const firstArgs = await openUnknown(b)
    const oldIds = [...b.shellA.snapshot.attachmentIds]
    expect(oldIds).toEqual([b.imageId])
    await b.hub.flushForNavigation(b.idA)

    const refB = await b.retain(b.idB)
    const shellB = b.hub.shellFor(refB.binding)
    await vi.waitFor(() => { expect(shellB.sharedDraft?.view.getSnapshot().status).toBe('synced') })
    b.refA.release()
    await b.runtime.flush()
    expect(b.runtime.sessions.retainInfo(b.idA).getSnapshot()).toMatchObject({ referenceCount: 0 })
    expect(b.runtime.sessions.binding(b.idA)).toBeUndefined()
    expect(b.root.resolveDraftAttachments(oldIds).map(item => item.file.name)).toEqual(['pic.png'])

    expect(shellB.snapshot.draft).toBe('')
    expect(shellB.snapshot.attachmentIds).toEqual([])
    shellB.setDraft('新会话输入')
    shellB.submit('queue')
    await vi.waitFor(() => { expect(b.promptB).toHaveBeenCalledOnce() })
    expect(b.promptB.mock.calls[0]![0]).toEqual([{ type: 'text', text: '新会话输入' }])
    await vi.waitFor(() => { expect(shellB.snapshot.draft).toBe('') })
    expect(b.promptA).toHaveBeenCalledOnce()
    expect(b.peerA.rpc.writeDraft).not.toHaveBeenCalled()

    refB.release()
    await b.runtime.flush()
    const refA = await b.retain(b.idA)
    const shellA = b.hub.shellFor(refA.binding)
    await vi.waitFor(() => { expect(shellA.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
    await vi.waitFor(() => { expect(shellA.snapshot.draft).toBe('带图旧请求') })
    expect(shellA.snapshot.attachmentIds).toEqual(oldIds)
    expect(b.root.resolveDraftAttachments(shellA.snapshot.attachmentIds).map(item => item.file.name)).toEqual(['pic.png'])
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('pageshow'))
    await b.runtime.flush()
    expect(b.promptA).toHaveBeenCalledOnce()
    expect(b.peerA.rpc.writeDraft).not.toHaveBeenCalled()

    const session = b.runtime.sessions.binding(b.idA)!.session
    const begin = session.beginSubmission.bind(session)
    vi.spyOn(session, 'beginSubmission').mockImplementation(input => input.requestId
      ? { requestId: input.requestId, abandon: () => {} } : begin(input))
    await shellA.sharedDraft!.retry()
    await vi.waitFor(() => { expect(b.promptA).toHaveBeenCalledTimes(2) })
    const retryArgs = b.promptA.mock.calls[1]!
    expect(retryArgs[1]).toBe('steer')
    expect(retryArgs[3]).toBe('request-original-1')
    expect(retryArgs[3]).toBe(firstArgs[3])
    expect(retryArgs[4]).toEqual({ startSeq: SessionSeq(1) })
    expect(retryArgs[5]).toBe(ROUTE.routeEpoch)
    expect(retryArgs.slice(7, 9)).toEqual([4, b.peerA.generation])
    await vi.waitFor(() => { expect(shellA.snapshot.draft).toBe('') })
  })

  it('keeps a new Session independent and restores a released unknown draft without auto-resend', async () => {
    const b = await bench()
    await openUnknown(b)
    const oldIds = [...b.shellA.snapshot.attachmentIds]
    b.refA.release()
    await b.runtime.flush()
    expect(b.runtime.sessions.retainInfo(b.idA).getSnapshot()).toMatchObject({ referenceCount: 0 })
    expect(b.runtime.sessions.binding(b.idA)).toBeUndefined()
    expect(b.root.resolveDraftAttachments(oldIds).map(item => item.file.name)).toEqual(['pic.png'])

    const refB = await b.retain(b.idB)
    const shellB = b.hub.shellFor(refB.binding)
    await vi.waitFor(() => { expect(shellB.sharedDraft?.view.getSnapshot().status).toBe('synced') })
    expect(shellB.snapshot.draft).toBe('')
    expect(shellB.snapshot.attachmentIds).toEqual([])
    shellB.setDraft('新会话输入')
    shellB.submit('queue')
    await vi.waitFor(() => { expect(b.promptB).toHaveBeenCalledOnce() })
    expect(b.promptB.mock.calls[0]![0]).toEqual([{ type: 'text', text: '新会话输入' }])
    await vi.waitFor(() => { expect(shellB.snapshot.draft).toBe('') })
    expect(b.promptA).toHaveBeenCalledOnce()
    refB.release()
    await b.runtime.flush()

    const refA = await b.retain(b.idA)
    const shellA = b.hub.shellFor(refA.binding)
    await vi.waitFor(() => { expect(shellA.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
    await vi.waitFor(() => { expect(shellA.snapshot.draft).toBe('带图旧请求') })
    expect(shellA.snapshot.attachmentIds).toEqual(oldIds)
    expect(b.root.resolveDraftAttachments(shellA.snapshot.attachmentIds).map(item => item.file.name)).toEqual(['pic.png'])
    expect(b.promptA).toHaveBeenCalledOnce()
    expect(b.peerA.rpc.writeDraft).not.toHaveBeenCalled()

    const session = b.runtime.sessions.binding(b.idA)!.session
    const begin = session.beginSubmission.bind(session)
    vi.spyOn(session, 'beginSubmission').mockImplementation(input => input.requestId
      ? { requestId: input.requestId, abandon: () => {} } : begin(input))
    await shellA.sharedDraft!.retry()
    await vi.waitFor(() => { expect(b.promptA).toHaveBeenCalledTimes(2) })
    const retryArgs = b.promptA.mock.calls[1]!
    expect(retryArgs[1]).toBe('steer')
    expect(retryArgs[3]).toBe('request-original-1')
    expect(retryArgs[4]).toEqual({ startSeq: SessionSeq(1) })
    expect(retryArgs[5]).toBe(ROUTE.routeEpoch)
    expect(retryArgs.slice(7, 9)).toEqual([4, b.peerA.generation])
    await vi.waitFor(() => { expect(shellA.snapshot.draft).toBe('') })
  })

  it('refuses navigation leave when the unknown draft lost its route authorization', async () => {
    const b = await bench()
    await openUnknown(b)
    b.hub.suspendDraftAuthorization()
    await expect(b.hub.flushForNavigation(b.idA)).rejects.toThrow()
    expect(b.runtime.sessions.binding(b.idA)).toBeDefined()
    expect(b.promptA).toHaveBeenCalledOnce()
  })
})
