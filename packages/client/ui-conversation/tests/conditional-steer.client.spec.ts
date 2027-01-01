// @vitest-environment jsdom
/**
 * Conditional steer through the production shared-draft direct-send path:
 * verified route capture, route and capability fencing, definite versus
 * uncertain failure classification, and unknown-retry identity preservation.
 */
import { randomUUID } from 'node:crypto'
import type {
  BeginSubmissionInput, MutableSessionEventSource, SessionFace, SessionSnapshot,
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
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { zh } from '../src/client/locales.ts'
import { queueEditImages } from '../src/client/queue/edit-images.ts'
import { ConversationController } from '../src/client/service.ts'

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

function documentOf(text: string, attachments: Attachment[] = []): string {
  return text || attachments.length ? JSON.stringify({ draft: { text, references: [] }, attachments }) : ''
}

/** Independent Host draft frames with no local echo. */
function host(text = '', attachments: Attachment[] = [], sessionId = `shared-${randomUUID()}` as SessionId) {
  const generation = randomUUID()
  let current: Frame = {
    sessionId, generation, version: 4, document: documentOf(text, attachments),
    summary: text, attachmentCount: attachments.length, updatedAt: 1000, viewers: 2,
  }
  const listeners = new Set<(value: Frame) => void>()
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
  const acceptSent = (version: number | undefined) => {
    if (version !== undefined && version === current.version) {
      advance({ document: '', summary: '', attachmentCount: 0 })
    }
  }
  return {
    sessionId, generation, rpc: { readDraft, writeDraft, followDraft, draftBlob }, advance, acceptSent,
    get current() { return current },
    get readers() { return listeners.size },
  }
}

const DEFAULT_ROUTE: SessionHistoryRoute = {
  serverId: '1234abcd', routeEpoch: 'route-1', available: true,
  continuityEpoch: 'paired-continuity', supportsExpectedPromptTurn: true,
}
const INCAPABLE_ROUTE: SessionHistoryRoute = {
  serverId: '1234abcd', routeEpoch: 'route-1', available: true, continuityEpoch: 'paired-continuity',
}
const OWNER = 'local-owner' as NonNullable<SessionSnapshot['promptHistoryOwner']>

interface ClientOptions {
  readonly text?: string
  readonly remote?: boolean
  readonly route?: SessionHistoryRoute
  /** Omit the Session's prompt-route fields even when the draft route advertises support. */
  readonly withheld?: boolean
  /** Reuse a Host draft fixture across a page reload. */
  readonly peer?: ReturnType<typeof host>
}

async function client(options: ClientOptions = {}) {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:draft-image')
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
  vi.spyOn(queueEditImages, 'write').mockResolvedValue(undefined)
  const remote = options.remote === true
  const peer = options.peer ?? host(options.text ?? '', [],
    (remote ? `zr~1234abcd~${randomUUID()}` : `local-${randomUUID()}`) as SessionId)
  const id = peer.sessionId
  const route = remote ? options.route ?? DEFAULT_ROUTE : undefined
  const runtime = await SlotTestRuntime.create()
  runtime.remote.provideNamespaces({ session: peer.rpc })
  runtime.fileUpload.upload = vi.fn(async () => ({ ok: true as const, value: {
    receiptId: brandString<FileUploadValue['receiptId']>('local-file'),
    file: { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'notes.txt', bytes: 3 },
  } }))
  runtime.fileUpload.uploadImage = vi.fn(async () => ({ ok: true as const, value: {
    receiptId: brandString<FileUploadValue['receiptId']>('local-image'),
    image: {
      attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png' as const,
      bytes: 3, width: 1, height: 1,
    },
  } }))
  const begun: BeginSubmissionInput[] = []
  const begunSignal = Promise.withResolvers<BeginSubmissionInput>()
  let requestSeq = 0
  const beginSubmission = vi.fn((input: BeginSubmissionInput) => {
    const requestId = input.requestId ?? `request-${++requestSeq}` as SessionRequestId
    const submission = { ...input, requestId }
    begun.push(submission)
    begunSignal.resolve(submission)
    return { requestId, abandon: vi.fn() }
  })
  type PromptArgs = Parameters<SessionFace['prompt']>
  type PromptResult = Awaited<ReturnType<SessionFace['prompt']>>
  const prompt = vi.fn(async (...args: PromptArgs): Promise<PromptResult> => {
    const currentEpoch = runtime.sessions.binding(id)?.session.getSnapshot().promptRouteEpoch
    if (args[5] !== undefined && args[5] !== currentEpoch) {
      return {
        ok: false,
        error: new RemoteError('prompt-route-mismatch', 'verified prompt route changed before dispatch', { sessionId: id }) as never,
      }
    }
    peer.acceptSent(args[7])
    return { ok: true, value: { accepted: true } }
  })
  const capable = remote && route !== undefined && route.available
    && route.supportsExpectedPromptTurn === true && route.continuityEpoch !== undefined
    && options.withheld !== true
  const snapshot: Partial<Omit<SessionSnapshot, 'sessionId'>> = {
    blank: false,
    running: true,
    ...capable ? {
      mutationAuthority: OWNER,
      promptHistoryOwner: OWNER,
      promptRouteIdentity: JSON.stringify([OWNER, route.serverId, route.continuityEpoch, id]),
      promptRouteEpoch: route.routeEpoch,
    } : {},
  }
  await runtime.sessions.add({ id, snapshot, session: { prompt, beginSubmission } })
  const reference = runtime.sessions.retain(id)
  onTestFinished(async () => {
    reference.release()
    await runtime.dispose()
  })
  await reference.ready
  const queue = { busy: false }
  const hub = new InputHub(runtime.ctx, makeTranslate(zh, {}), undefined, undefined, () => queue.busy)
  hub.authorizeDraftOwner(OWNER)
  if (route !== undefined) hub.authorizeDraftRoute(route)
  await runtime.ctx.plugin(ConversationController, {
    input: hub, blocks: new ComposerBlockRegistry(), maxConcurrentFileUploads: createSnapshotStore(2),
  }).await()
  const root = runtime.ctx.get('conversation') as ConversationController
  const shell = hub.shellFor(reference.binding)
  if ((options.text ?? '') !== '') {
    await vi.waitFor(() => { expect(shell.snapshot.draft).toBe(options.text) })
  }
  return { runtime, id, peer, prompt, begun, begunSignal, root, shell, hub, queue, reference }
}

type Client = Awaited<ReturnType<typeof client>>

function startTurn(c: Client, seq: number): void {
  const events = c.runtime.sessions.binding(c.id)!.eventSource as MutableSessionEventSource
  events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(seq), time: 1, data: { turn: 1 } } })
}

function createImage(c: Client) {
  const [image] = c.root.createDrafts(c.id, [
    new File([Uint8Array.of(1, 2, 3)], 'shot.png', { type: 'image/png' }),
  ], true)
  if (image === undefined) throw new Error('image draft missing')
  expect(c.shell.addAttachments([image.id])).toBe(true)
  return image
}

async function readyImage(c: Client) {
  const image = createImage(c)
  await vi.waitFor(() => { expect(c.root.fileUploads.getSnapshot()[image.id]?.status).toBe('ready') })
  return image
}

function call(c: Client, index: number) {
  const value = c.prompt.mock.calls[index]
  if (value === undefined) throw new Error(`prompt call ${index} missing`)
  return value
}

function failure(code: string, message: string): RemoteError {
  return new RemoteError(code as never, message, {} as never)
}

async function switchRoute(c: Client, routeEpoch: string): Promise<void> {
  c.hub.authorizeDraftRoute({ ...DEFAULT_ROUTE, routeEpoch })
  await c.runtime.sessions.updateSessionSnapshot(c.id, (state) => { state.promptRouteEpoch = routeEpoch })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('shared draft conditional steer', () => {
  it('sends an uploaded-image steer once with the verified route epoch and target turn', async () => {
    const c = await client({ remote: true, text: '带图插话' })
    startTurn(c, 7)
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const version = c.peer.current.version
    expect(c.peer.current.attachmentCount).toBe(1)
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    const args = call(c, 0)
    expect(args[0]).toEqual([{ type: 'file', receiptId: 'local-image' }, { type: 'text', text: '带图插话' }])
    expect(args[1]).toBe('steer')
    expect(args[3]).toBe(c.begun[0]?.requestId)
    expect(args[4]).toEqual({ startSeq: SessionSeq(7) })
    expect(args[5]).toBe('route-1')
    expect(args[6]).toBeUndefined()
    expect(args[7]).toBe(version)
    expect(args[8]).toBe(c.peer.generation)
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
  })

  it('does not retarget a conditional steer whose route changes during the paint yield', async () => {
    const c = await client({ remote: true, text: '等待绘制' })
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    startTurn(c, 9)
    const realSetTimeout = globalThis.setTimeout
    let paintFallback: (() => void) | undefined
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => {
      if (ms === 100) {
        paintFallback = fn
        return 0
      }
      return realSetTimeout(fn, ms)
    })
    c.shell.submit('steer', 'click')
    await c.begunSignal.promise
    await switchRoute(c, 'route-2')
    expect(paintFallback).toBeDefined()
    paintFallback?.()
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    const args = call(c, 0)
    expect(args[4]).toEqual({ startSeq: SessionSeq(9) })
    expect(args[5]).toBe('route-1')
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    expect(c.shell.snapshot.draft).toBe('等待绘制')
    expect(c.shell.sharedDraft!.view.getSnapshot().status).not.toBe('unknown')
  })

  it('never uses a stale route epoch when the route switches during a pending upload', async () => {
    const c = await client({ remote: true, text: '等待上传' })
    startTurn(c, 5)
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    const upload = vi.mocked(c.runtime.fileUpload.uploadImage)
    const original = upload.getMockImplementation()!
    upload.mockImplementationOnce(async (...args) => { await gate.promise; return original(...args) })
    const image = createImage(c)
    const flushing = c.hub.flushDraft(c.id)
    await vi.waitFor(() => {
      expect(upload).toHaveBeenCalledOnce()
      expect(c.root.fileUploads.getSnapshot()[image.id]?.status).toBe('uploading')
    })
    c.shell.submit('steer', 'click')
    expect(c.shell.snapshot.waitingForAttachments).toBe(true)
    await switchRoute(c, 'route-2')
    gate.resolve(undefined)
    await flushing.catch(() => {})
    await c.runtime.flush()
    await vi.waitFor(() => { expect(c.shell.snapshot.waitingForAttachments).not.toBe(true) })
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    await c.runtime.flush()
    const calls = c.prompt.mock.calls
    expect(calls.length).toBeLessThanOrEqual(1)
    if (calls[0] !== undefined) expect(calls[0][5]).toBe('route-1')
    expect(c.shell.snapshot.draft).toBe('等待上传')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    expect(c.shell.sharedDraft!.view.getSnapshot().status).not.toBe('unknown')
  })

  it('drops a delayed conditional steer when its target turn changes during the upload', async () => {
    const c = await client({ remote: true, text: '目标轮次' })
    startTurn(c, 5)
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    const upload = vi.mocked(c.runtime.fileUpload.uploadImage)
    const original = upload.getMockImplementation()!
    upload.mockImplementationOnce(async (...args) => { await gate.promise; return original(...args) })
    createImage(c)
    const flushing = c.hub.flushDraft(c.id).catch(() => {})
    await vi.waitFor(() => { expect(upload).toHaveBeenCalledOnce() })
    const events = c.runtime.sessions.binding(c.id)!.eventSource as MutableSessionEventSource
    c.shell.submit('steer', 'click')
    expect(c.shell.snapshot.waitingForAttachments).toBe(true)
    events.append({ type: 'event', event: {
      type: 'turn/end', seq: SessionSeq(5), time: 2, data: { turn: 1, reason: { kind: 'completed' } },
    } })
    events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(6), time: 3, data: { turn: 2 } } })
    gate.resolve(undefined)
    await flushing
    await c.runtime.flush()
    await vi.waitFor(() => { expect(c.shell.snapshot.waitingForAttachments).not.toBe(true) })
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.shell.snapshot.draft).toBe('目标轮次')
    expect(c.shell.notices.getSnapshot()?.text).toBe(zh['shared.turnChanged'])
    expect(c.shell.sharedDraft!.view.getSnapshot().status).not.toBe('unknown')
  })

  it.each([
    { name: 'the route lacks conditional steering support', route: INCAPABLE_ROUTE, withheld: false },
    { name: 'the Session has no verified prompt route epoch', route: DEFAULT_ROUTE, withheld: true },
  ])('does not degrade a remote conditional steer when $name', async ({ route, withheld }) => {
    const c = await client({ remote: true, text: '无法确认路由', route, withheld })
    startTurn(c, 4)
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    await c.runtime.flush()
    const calls = c.prompt.mock.calls
    expect(calls.length).toBeLessThanOrEqual(1)
    expect(c.shell.snapshot.draft).toBe('无法确认路由')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    const view = c.shell.sharedDraft!.view.getSnapshot()
    expect(view.status).not.toBe('unknown')
    expect(c.shell.sharedDraft!.blockReason).not.toBe('unknown')
    expect(c.shell.notices.getSnapshot()?.level === 'error' || view.status === 'error').toBe(true)
  })
})

describe('shared draft send failure classification', () => {
  it.each([
    { code: 'session/prompt-turn-unavailable', message: 'original turn ended' },
    { code: 'prompt-route-mismatch', message: 'verified route changed' },
    { code: 'expected-turn-unsupported', message: 'relay cannot enforce expected turn' },
  ])('clears the unconfirmed send for a proven pre-admission refusal ($code)', async ({ code, message }) => {
    const c = await client({ text: '保留文本' })
    startTurn(c, 3)
    const image = await readyImage(c)
    await c.shell.sharedDraft!.flush()
    c.prompt.mockResolvedValueOnce({ ok: false, error: failure(code, message) } as never)
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    await c.runtime.flush()
    expect(c.shell.snapshot.draft).toBe('保留文本')
    expect(c.shell.snapshot.attachmentIds).toContain(image.id)
    expect(c.shell.sharedDraft!.view.getSnapshot().status).not.toBe('unknown')
    expect(c.shell.sharedDraft!.blockReason).not.toBe('unknown')
    c.shell.setDraft('修改后的文本')
    expect(c.shell.snapshot.draft).toBe('修改后的文本')
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledTimes(2) })
    expect(call(c, 1)[0]).toEqual([
      { type: 'file', receiptId: 'local-image' },
      { type: 'text', text: '修改后的文本' },
    ])
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
  })

  it('keeps the request identity, turn, version and route across an explicit retry after an uncertain send', async () => {
    const c = await client({ remote: true, text: '结果未知' })
    startTurn(c, 7)
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    c.prompt.mockRejectedValueOnce(new Error('request timed out'))
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    await vi.waitFor(() => { expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown') })
    expect(c.shell.sharedDraft!.blockReason).toBe('unknown')
    expect(c.shell.snapshot.draft).toBe('结果未知')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    const first = call(c, 0)
    expect(first[5]).toBe('route-1')
    c.shell.submit('steer', 'click')
    await c.runtime.flush()
    expect(c.prompt).toHaveBeenCalledOnce()
    await c.shell.sharedDraft!.retry()
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledTimes(2) })
    const second = call(c, 1)
    expect(second[1]).toBe('steer')
    expect(second[3]).toBe(first[3])
    expect(second[4]).toEqual({ startSeq: SessionSeq(7) })
    expect(second[5]).toBe('route-1')
    expect(second[7]).toBe(first[7])
    expect(second[8]).toBe(first[8])
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
  })

  it('keeps prior uncertainty when a retry is refused before dispatch after the route changes', async () => {
    const c = await client({ remote: true, text: '保留未知' })
    startTurn(c, 7)
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    c.prompt.mockRejectedValueOnce(new Error('connection lost before response'))
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    await vi.waitFor(() => { expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown') })
    const first = call(c, 0)
    expect(first[5]).toBe('route-1')
    await switchRoute(c, 'route-2')
    await c.shell.sharedDraft!.retry()
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    await c.runtime.flush()
    const retried = c.prompt.mock.calls.slice(1)
    expect(retried.length).toBeLessThanOrEqual(1)
    for (const args of retried) expect(args[5]).toBe('route-1')
    expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown')
    expect(c.shell.sharedDraft!.blockReason).toBe('unknown')
    expect(c.shell.snapshot.draft).toBe('保留未知')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    await switchRoute(c, 'route-1')
    await c.shell.sharedDraft!.retry()
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
    const last = c.prompt.mock.calls.at(-1)
    if (last === undefined) throw new Error('retry prompt missing')
    expect(last[3]).toBe(first[3])
    expect(last[4]).toEqual({ startSeq: SessionSeq(7) })
    expect(last[5]).toBe('route-1')
    expect(last[7]).toBe(first[7])
    expect(last[8]).toBe(first[8])
  })

  it('prefers an observed echo over a later failure without duplicating the send', async () => {
    const c = await client({ text: '先回显' })
    const receipt = Promise.withResolvers<Awaited<ReturnType<SessionFace['prompt']>>>()
    c.prompt.mockImplementationOnce(() => receipt.promise)
    c.shell.submit('queue', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    expect(c.begun).toHaveLength(1)
    c.begun[0]!.onAccept?.()
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
    receipt.reject(new Error('connection lost after acceptance'))
    await c.runtime.flush()
    expect(c.prompt).toHaveBeenCalledOnce()
    expect(c.shell.snapshot.draft).toBe('')
    expect(c.shell.sharedDraft!.view.getSnapshot().status).not.toBe('unknown')
    expect(c.shell.sharedDraft!.blockReason).not.toBe('unknown')
  })
})

describe('legacy persisted unknown journal', () => {
  it('recovers an old remote unknown journal without a route, allows leaving, and never retargets the current route', async () => {
    const first = await client({ remote: true, text: '旧版未知' })
    startTurn(first, 7)
    await readyImage(first)
    await first.shell.sharedDraft!.flush()
    first.prompt.mockRejectedValueOnce(new Error('response lost after admission'))
    first.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(first.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown') })
    await vi.waitFor(() => { expect(first.shell.snapshot.phase).toBe('plain') })
    expect(first.prompt).toHaveBeenCalledOnce()
    const key = Object.keys(localStorage).find(name => name.includes('.writer.'))
    if (key === undefined) throw new Error('missing draft journal')
    const raw = localStorage.getItem(key)
    if (raw === null) throw new Error('missing draft journal value')
    const record = JSON.parse(raw) as {
      version: number
      base: string
      document: string
      modified: number
      sending?: { requestId: string; mode: 'queue' | 'steer'; version: number; turn?: number; route?: unknown }
    }
    if (record.sending === undefined) throw new Error('missing persisted sending record')
    const legacySending = {
      requestId: record.sending.requestId,
      mode: record.sending.mode,
      version: record.sending.version,
      ...(record.sending.turn === undefined ? {} : { turn: record.sending.turn }),
    }
    expect(Object.keys(legacySending)).not.toContain('route')
    localStorage.setItem(key, JSON.stringify({ ...record, sending: legacySending }))
    const stored = Object.keys(localStorage).flatMap((name) => {
      const value = localStorage.getItem(name)
      return value === null ? [] : [[name, value] as const]
    })
    const writes = first.peer.rpc.writeDraft.mock.calls.length
    first.reference.release()
    await first.runtime.dispose()
    for (const [name, value] of stored) localStorage.setItem(name, value)

    const restored = await client({ remote: true, text: '旧版未知', peer: first.peer })
    await vi.waitFor(() => { expect(restored.shell.sharedDraft?.view.getSnapshot().status).toBe('unknown') })
    await vi.waitFor(() => { expect(restored.shell.snapshot.draft).toBe('旧版未知') })
    await vi.waitFor(() => { expect(restored.shell.snapshot.attachmentIds).toHaveLength(1) })
    const imageIds = restored.shell.snapshot.attachmentIds
    expect(restored.root.resolveDraftAttachments(imageIds).map(item => item.file.name)).toEqual(['shot.png'])
    await vi.waitFor(() => { expect(restored.root.fileUploads.getSnapshot()[imageIds[0]!]?.status).toBe('ready') })
    expect(restored.prompt).not.toHaveBeenCalled()
    expect(restored.peer.rpc.writeDraft.mock.calls.length).toBe(writes)

    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('pageshow'))
    document.dispatchEvent(new Event('visibilitychange'))
    await restored.runtime.flush()
    expect(restored.prompt).not.toHaveBeenCalled()
    await expect(restored.shell.sharedDraft!.flushForNavigation()).resolves.toBeUndefined()
    await expect(restored.hub.flushForNavigation(restored.id)).resolves.toBeUndefined()

    await switchRoute(restored, 'route-2')
    await restored.shell.sharedDraft!.retry()
    await vi.waitFor(() => { expect(restored.shell.snapshot.phase).toBe('plain') })
    await restored.runtime.flush()
    expect(restored.prompt).not.toHaveBeenCalled()
    expect(restored.peer.rpc.writeDraft.mock.calls.length).toBe(writes)
    expect(restored.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown')
    expect(restored.shell.sharedDraft!.blockReason).toBe('unknown')
    expect(restored.shell.snapshot.draft).toBe('旧版未知')
    expect(restored.shell.snapshot.attachmentIds).toEqual(imageIds)
  })
})

describe('local shared draft behavior', () => {
  it('keeps local conditional steer and ordinary queue sends free of relay fields', async () => {
    const c = await client({ text: '本地插话' })
    startTurn(c, 9)
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const version = c.peer.current.version
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    const first = call(c, 0)
    expect(first[0]).toEqual([
      { type: 'file', receiptId: 'local-image' },
      { type: 'text', text: '本地插话' },
    ])
    expect(first[1]).toBe('steer')
    expect(first[4]).toEqual({ startSeq: SessionSeq(9) })
    expect(first[5]).toBeUndefined()
    expect(first[6]).toBeUndefined()
    expect(first[7]).toBe(version)
    expect(first[8]).toBe(c.peer.generation)
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
    c.shell.setDraft('普通排队')
    c.shell.submit('queue', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledTimes(2) })
    const second = call(c, 1)
    expect(second[0]).toEqual([{ type: 'text', text: '普通排队' }])
    expect(second[1]).toBe('queue')
    expect(second[4]).toBeUndefined()
    expect(second[5]).toBeUndefined()
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
  })
})
