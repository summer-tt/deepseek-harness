// @vitest-environment jsdom
/**
 * Conditional steer through the production shared-draft direct-send path:
 * verified route capture, route and capability fencing, definite versus
 * uncertain failure classification, and unknown-retry identity preservation.
 */
import { randomUUID } from 'node:crypto'
import { createElement } from 'react'
import './control-row-dom.ts'
import type {
  BeginSubmissionInput, MutableSessionEventSource, SessionFace, SessionListState, SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  SessionDraftBlobRequest as BlobRequest, SessionDraftBlobValue, SessionDraftValue as Frame,
  SessionHistoryRoute, SessionRequestId, SessionWriteDraftRequest as Write,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FileUploadValue } from '@deepseek-ai/dsh-client-file-upload/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, conversationSnapshot, makeTranslate, RemoteError, responsiveHooks,
  SlotTestRuntime, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { InputTriggerLauncher } from '../src/client/contract/input.ts'
import type { QueueEditView } from '../src/client/contract/queue-edit.ts'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { createComposerFileIntake } from '../src/client/input/file-intake.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { en, zh } from '../src/client/locales.ts'
import { queueEditImages } from '../src/client/queue/edit-images.ts'
import { ConversationController } from '../src/client/service.ts'
import { InputBar } from '../src/client/skeleton/InputBar.tsx'
import type { InputBarProps } from '../src/client/skeleton/InputBar.tsx'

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

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']
const ZERO_RECT = (): DOMRect => ({ top: 0, bottom: 0 }) as DOMRect
Range.prototype.getBoundingClientRect = ZERO_RECT

afterEach(() => {
  cleanup()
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
  ])('classifies a remote conditional steer refusal as capability when $name', async ({ route, withheld }) => {
    const c = await client({ remote: true, text: '无法确认路由', route, withheld })
    startTurn(c, 4)
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    await c.runtime.flush()
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.shell.snapshot.draft).toBe('无法确认路由')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    const view = c.shell.sharedDraft!.view.getSnapshot()
    expect(view.status).toBe('synced')
    expect(c.shell.sharedDraft!.blockReason).toBeUndefined()
    expect(c.shell.steerRefusal.getSnapshot()?.reason).toBe('capability')
  })

  it('refuses a remote attachment steer with no active turn instead of dispatching best-effort steer', async () => {
    const c = await client({ remote: true, text: '轮次结束' })
    const image = await readyImage(c)
    await c.shell.sharedDraft!.flush()
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    await c.runtime.flush()
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.shell.snapshot.draft).toBe('轮次结束')
    expect(c.shell.snapshot.attachmentIds).toContain(image.id)
    expect(c.shell.sharedDraft!.view.getSnapshot().status).not.toBe('unknown')
    expect(c.shell.steerRefusal.getSnapshot()?.reason).toBe('turn')
  })
})

describe('shared draft send failure classification', () => {
  it.each([
    { code: 'expected-turn-unsupported', message: 'relay cannot enforce expected turn', reason: 'capability' },
    { code: 'prompt-route-mismatch', message: 'verified route changed', reason: 'route' },
    { code: 'session/prompt-turn-unavailable', message: 'original turn ended', reason: 'turn' },
  ] as const)('classifies a remote conditional steer refusal ($code) as $reason and keeps the draft', async ({ code, message, reason }) => {
    const c = await client({ remote: true, text: '保留图文' })
    startTurn(c, 7)
    const image = await readyImage(c)
    await c.shell.sharedDraft!.flush()
    c.prompt.mockResolvedValueOnce({ ok: false, error: failure(code, message) } as never)
    c.shell.submit('steer', 'click')
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    await c.runtime.flush()
    expect(c.shell.snapshot.draft).toBe('保留图文')
    expect(c.shell.snapshot.attachmentIds).toContain(image.id)
    expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('synced')
    expect(c.shell.steerRefusal.getSnapshot()?.reason).toBe(reason)
    expect(c.shell.sharedDraft!.blockReason).toBeUndefined()
  })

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
    c.shell.submit('queue', 'click')
    await c.runtime.flush()
    expect(c.prompt).toHaveBeenCalledOnce()
    expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown')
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

interface BarOptions {
  readonly busyEnter?: 'queue' | 'steer'
  readonly t?: InputBarProps['t']
  readonly mobile?: boolean
  readonly deniedEndpoints?: readonly string[]
}

function barPropsFor(c: Client, options: BarOptions = {}) {
  const binding = c.runtime.sessions.binding(c.id)
  if (binding === undefined) throw new Error('missing session binding')
  const busyEnter = createSnapshotStore<'queue' | 'steer'>(options.busyEnter ?? 'steer')
  const stopShortcut = createSnapshotStore<readonly string[]>(['Ctrl', 'Shift', 'D'])
  const onlineOutboxSend = createSnapshotStore<SessionRequestId | undefined>(undefined)
  const offlineStaging = createSnapshotStore(false)
  const queueEdit = createSnapshotStore<QueueEditView>({
    active: false, busy: false, canSend: false, canSteer: false, lostImages: false,
  })
  const menuLauncher = createSnapshotStore<InputTriggerLauncher | null>(null)
  const props: InputBarProps = {
    usePanelInfo: selector => selector({ activePanelId: null }),
    sessionId: c.id,
    SessionProvider: ({ children }) => children,
    useSession: bindSnapshotSelector(binding.session),
    useConversation: bindSnapshotSelector(createSnapshotStore(conversationSnapshot())),
    useSessionStatus: bindSnapshotSelector(createSnapshotStore(new Map())),
    useSessionRetainInfo: () => undefined,
    useResource,
    useSessions: bindSnapshotSelector(createSnapshotStore<SessionListState>({
      ids: [], byId: {}, phase: 'ready', projectionsBySession: {},
    })),
    useWorkspaces: bindSnapshotSelector(createSnapshotStore({
      items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    })),
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks({ mobile: options.mobile ?? false }),
    ...themeHooks(),
    useAccess: endpoint => !(options.deniedEndpoints ?? []).includes(endpoint),
    useProjection: ((key: string, selector: (value: unknown) => unknown = value => value) =>
      selector(key === 'inbox' ? { 'next-turn': [], 'next-step': [] } : undefined)),
    useInput: bindSnapshotSelector(c.shell.state),
    inputActions: c.shell.actions,
    keyboard: c.shell,
    useOfflineStaging: bindSnapshotSelector(offlineStaging),
    useOnlineOutboxSend: bindSnapshotSelector(onlineOutboxSend),
    useQueueEdit: bindSnapshotSelector(queueEdit),
    addFiles: () => null,
    useFileUploads: bindSnapshotSelector(c.root.fileUploads),
    retryFileUpload: undefined,
    registerFileIntake: createComposerFileIntake(),
    removeAttachment: (id) => { if (c.shell.removeAttachment(id)) c.root.releaseDraftAttachment(id) },
    resolveDraftAttachments: ids => c.root.resolveDraftAttachments(ids),
    toggleCommandMenu: vi.fn(),
    useBusyEnter: bindSnapshotSelector(busyEnter),
    retry: vi.fn(),
    useStopShortcut: bindSnapshotSelector(stopShortcut),
    useNotices: bindSnapshotSelector(c.shell.notices),
    useLexicon: bindSnapshotSelector(c.shell.lexicon),
    useMenuLauncher: bindSnapshotSelector(menuLauncher),
    stop: vi.fn(),
    t: options.t ?? makeTranslate(zh, commonZh),
    renderSlot: (() => null) as never,
    renderSlotChain: (_key, _owner, slotOptions) => slotOptions?.fallback,
    variant: 'composer',
    occurrence: 'main',
  }
  return { props, busyEnter, queueEdit }
}

async function mountBar(c: Client, options: BarOptions = {}) {
  const built = barPropsFor(c, options)
  const view = render(createElement(InputBar, built.props))
  const input = view.container.querySelector<HTMLDivElement>('[data-composer-input]')
  if (input === null) throw new Error('missing composer input')
  return { ...built, view, input }
}

type Bar = Awaited<ReturnType<typeof mountBar>>

function steerHint(bar: Bar): HTMLElement | null {
  return bar.view.container.querySelector<HTMLElement>('[data-steer-hint]')
}

function steerQueueButton(bar: Bar): HTMLButtonElement | null {
  return bar.view.container.querySelector<HTMLButtonElement>('[data-steer-queue]')
}

function expectedSteerText(reason: 'capability' | 'route' | 'turn'): string {
  switch (reason) {
    case 'capability': return zh['steer.unavailable.capability']
    case 'route': return zh['steer.unavailable.route']
    case 'turn': return zh['steer.unavailable.turn']
  }
}

describe('composer conditional-steer hint', () => {
  it('updates the composer turn state only when an event changes the latest turn boundary', async () => {
    const c = await client({ remote: true, text: '流式轮次' })
    startTurn(c, 1)
    const updates: string[] = []
    const unsubscribe = c.shell.steerTurn.subscribe(() => {
      updates.push(c.shell.steerTurn.getSnapshot().phase)
    })
    onTestFinished(unsubscribe)
    const events = c.runtime.sessions.binding(c.id)!.eventSource as MutableSessionEventSource
    for (let index = 0; index < 20; index += 1) {
      events.append({ type: 'event', event: {
        type: 'step/start', seq: SessionSeq(100 + index), time: 1, data: { turn: 1, step: index + 1 },
      } })
    }
    expect(updates).toEqual([])
    events.append({ type: 'event', event: {
      type: 'turn/end', seq: SessionSeq(2), time: 2, data: { turn: 1, reason: { kind: 'completed' } },
    } })
    expect(updates).toEqual(['ended'])
    events.append({ type: 'event', event: {
      type: 'step/end', seq: SessionSeq(3), time: 3, data: { turn: 1, step: 1 },
    } })
    expect(updates).toEqual(['ended'])
    events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(4), time: 4, data: { turn: 2 } } })
    expect(updates).toEqual(['ended', 'active'])
    expect(c.shell.steerTurn.getSnapshot()).toEqual({ phase: 'active', seq: SessionSeq(4) })
  })

  it('shows the capability hint and queues only from the explicit button while preserving focus', async () => {
    const c = await client({ remote: true, route: INCAPABLE_ROUTE, text: '带图消息' })
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c, { busyEnter: 'steer' })
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
    expect(bar.view.getByText(zh['steer.unavailable.capability'])).toBeTruthy()
    const button = steerQueueButton(bar)
    expect(button?.disabled).toBe(false)
    expect(button?.textContent).toBe(zh['input.send.queue'])
    bar.input.focus()
    expect(document.activeElement).toBe(bar.input)
    fireEvent.mouseDown(button!)
    expect(document.activeElement).toBe(bar.input)
    fireEvent.click(button!)
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    const args = call(c, 0)
    expect(args[1]).toBe('queue')
    expect(args[4]).toBeUndefined()
    expect(args[5]).toBeUndefined()
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
    await vi.waitFor(() => { expect(steerHint(bar)).toBeNull() })
    expect(c.shell.snapshot.attachmentIds).toEqual([])
    expect(document.activeElement).toBe(bar.input)
  })

  it('shows the route hint while the verified route epoch is missing and clears it on recovery', async () => {
    const c = await client({ remote: true, text: '路由确认' })
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    await c.runtime.sessions.updateSessionSnapshot(c.id, (state) => { delete state.promptRouteEpoch })
    const bar = await mountBar(c)
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('route') })
    expect(bar.view.getByText(zh['steer.unavailable.route'])).toBeTruthy()
    expect(steerQueueButton(bar)?.disabled).toBe(false)
    await switchRoute(c, 'route-1')
    await vi.waitFor(() => { expect(steerHint(bar)).toBeNull() })
    expect(steerQueueButton(bar)).toBeNull()
  })

  it('shows the turn hint after the active turn ends and clears it when attachments are removed', async () => {
    const c = await client({ remote: true, text: '原轮次' })
    startTurn(c, 1)
    const events = c.runtime.sessions.binding(c.id)!.eventSource as MutableSessionEventSource
    events.append({ type: 'event', event: {
      type: 'turn/end', seq: SessionSeq(2), time: 2, data: { turn: 1, reason: { kind: 'completed' } },
    } })
    const image = await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c)
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('turn') })
    expect(bar.view.getByText(zh['steer.unavailable.turn'])).toBeTruthy()
    act(() => { bar.props.removeAttachment?.(image.id) })
    await vi.waitFor(() => { expect(steerHint(bar)).toBeNull() })
  })

  it('keeps steer preference across repeated Enter and queues only when the explicit button is clicked', async () => {
    const c = await client({ remote: true, route: INCAPABLE_ROUTE, text: '连续回车' })
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c, { busyEnter: 'steer' })
    await vi.waitFor(() => { expect(steerQueueButton(bar)?.disabled).toBe(false) })
    bar.input.focus()
    fireEvent.keyDown(bar.input, { key: 'Enter' })
    fireEvent.keyDown(bar.input, { key: 'Enter' })
    await c.runtime.flush()
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.shell.snapshot.draft).toBe('连续回车')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    expect(document.activeElement).toBe(bar.input)
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
    expect(steerQueueButton(bar)?.disabled).toBe(false)
    fireEvent.click(steerQueueButton(bar)!)
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    expect(call(c, 0)[1]).toBe('queue')
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
  })

  it.each([
    { busyEnter: 'queue' as const, gesture: { key: 'Enter' } },
    { busyEnter: 'steer' as const, gesture: { key: 'Enter', ctrlKey: true } },
  ])('keeps the busy-Enter preference and complementary shortcut ($busyEnter)', async ({ busyEnter, gesture }) => {
    const c = await client({ remote: true, route: INCAPABLE_ROUTE, text: '偏好路径' })
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c, { busyEnter })
    await vi.waitFor(() => { expect(steerQueueButton(bar)?.disabled).toBe(false) })
    fireEvent.keyDown(bar.input, gesture)
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    expect(call(c, 0)[1]).toBe('queue')
  })

  it.each([
    { code: 'expected-turn-unsupported', message: 'relay cannot enforce expected turn', reason: 'capability' as const },
    { code: 'prompt-route-mismatch', message: 'verified route changed', reason: 'route' as const },
    { code: 'session/prompt-turn-unavailable', message: 'original turn ended', reason: 'turn' as const },
  ])('shows the $reason hint after a definite refusal ($code) without silent queueing', async ({ code, message, reason }) => {
    const c = await client({ remote: true, text: '拒绝分类' })
    startTurn(c, 7)
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c, { busyEnter: 'steer' })
    expect(steerHint(bar)).toBeNull()
    c.prompt.mockResolvedValueOnce({ ok: false, error: failure(code, message) } as never)
    bar.input.focus()
    fireEvent.keyDown(bar.input, { key: 'Enter' })
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    await vi.waitFor(() => { expect(c.shell.snapshot.phase).toBe('plain') })
    expect(call(c, 0)[1]).toBe('steer')
    expect(c.shell.snapshot.draft).toBe('拒绝分类')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe(reason) })
    expect(bar.view.getByText(expectedSteerText(reason))).toBeTruthy()
    expect(steerQueueButton(bar)?.disabled).toBe(false)
    expect(c.prompt).toHaveBeenCalledOnce()
    fireEvent.click(steerQueueButton(bar)!)
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledTimes(2) })
    const queued = call(c, 1)
    expect(queued[1]).toBe('queue')
    expect(queued[4]).toBeUndefined()
    expect(queued[5]).toBeUndefined()
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
  })

  it('keeps the capability hint through draft sync failure and disables queueing until recovery', async () => {
    const c = await client({ remote: true, route: INCAPABLE_ROUTE, text: '同步失败' })
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c)
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
    expect(steerQueueButton(bar)?.disabled).toBe(false)
    c.peer.rpc.writeDraft.mockRejectedValueOnce(new Error('rejected'))
    act(() => { c.shell.setDraft('同步失败改') })
    await expect(c.shell.sharedDraft!.flush()).rejects.toThrow('rejected')
    await vi.waitFor(() => { expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('error') })
    expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability')
    expect(bar.view.getByText(zh['steer.unavailable.capability'])).toBeTruthy()
    expect(steerQueueButton(bar)?.disabled).toBe(true)
    fireEvent.click(steerQueueButton(bar)!)
    await c.runtime.flush()
    expect(c.prompt).not.toHaveBeenCalled()
    await c.shell.sharedDraft!.flush()
    await vi.waitFor(() => { expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('synced') })
    await vi.waitFor(() => { expect(steerQueueButton(bar)?.disabled).toBe(false) })
  })

  it('keeps the capability hint when an attachment upload fails and disables queueing', async () => {
    const c = await client({ remote: true, route: INCAPABLE_ROUTE, text: '上传失败' })
    const upload = vi.mocked(c.runtime.fileUpload.uploadImage)
    upload.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) })
    const image = createImage(c)
    await vi.waitFor(() => { expect(c.root.fileUploads.getSnapshot()[image.id]?.status).toBe('error') })
    const bar = await mountBar(c)
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
    expect(bar.view.getByText(zh['steer.unavailable.capability'])).toBeTruthy()
    await vi.waitFor(() => { expect(steerQueueButton(bar)?.disabled).toBe(true) })
    fireEvent.click(steerQueueButton(bar)!)
    await c.runtime.flush()
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.shell.snapshot.attachmentIds).toEqual([image.id])
  })

  it('hides the queue action for an unknown result and retries with the original request identity', async () => {
    const c = await client({ remote: true, text: '未知结果' })
    startTurn(c, 7)
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c, { busyEnter: 'steer' })
    c.prompt.mockRejectedValueOnce(new Error('connection lost'))
    bar.input.focus()
    fireEvent.keyDown(bar.input, { key: 'Enter' })
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    await vi.waitFor(() => { expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('unknown') })
    expect(c.shell.snapshot.draft).toBe('未知结果')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    expect(steerHint(bar)).toBeNull()
    expect(steerQueueButton(bar)).toBeNull()
    const first = call(c, 0)
    act(() => { c.shell.submit('queue', 'click') })
    await c.runtime.flush()
    expect(c.prompt).toHaveBeenCalledOnce()
    await vi.waitFor(() => {
      expect(bar.view.container.querySelector('[data-draft-retry]')).not.toBeNull()
    })
    fireEvent.click(bar.view.container.querySelector('[data-draft-retry]')!)
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledTimes(2) })
    const retried = call(c, 1)
    expect(retried[1]).toBe('steer')
    expect(retried[3]).toBe(first[3])
    expect(retried[4]).toEqual({ startSeq: SessionSeq(7) })
    expect(retried[5]).toBe('route-1')
    expect(retried[7]).toBe(first[7])
    expect(retried[8]).toBe(first[8])
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
  })

  it('withdraws the hint and queue action when draft authorization is lost and restores them on reauthorization', async () => {
    const c = await client({ remote: true, route: INCAPABLE_ROUTE, text: '授权丢失' })
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c)
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
    expect(steerQueueButton(bar)?.disabled).toBe(false)
    act(() => { c.hub.suspendDraftAuthorization() })
    await vi.waitFor(() => { expect(steerHint(bar)).toBeNull() })
    expect(steerQueueButton(bar)).toBeNull()
    act(() => {
      c.hub.authorizeDraftOwner(OWNER)
      c.hub.authorizeDraftRoute(DEFAULT_ROUTE)
    })
    await vi.waitFor(() => { expect(c.shell.sharedDraft!.view.getSnapshot().status).toBe('synced') })
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
    await vi.waitFor(() => { expect(steerQueueButton(bar)?.disabled).toBe(false) })
  })

  it('keeps the hint out of local sessions, command drafts and queue edits', async () => {
    const local = await client({ text: '本地会话' })
    await readyImage(local)
    await local.shell.sharedDraft!.flush()
    const localBar = await mountBar(local)
    expect(steerHint(localBar)).toBeNull()
    const remote = await client({ remote: true, route: INCAPABLE_ROUTE, text: '远端会话' })
    await readyImage(remote)
    await remote.shell.sharedDraft!.flush()
    const bar = await mountBar(remote)
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
    act(() => { remote.shell.setDraft('/help') })
    await vi.waitFor(() => { expect(steerHint(bar)).toBeNull() })
    act(() => { remote.shell.setDraft('远端会话') })
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
    act(() => { bar.queueEdit.set({ active: true, busy: false, canSend: false, canSteer: false, lostImages: false }) })
    await vi.waitFor(() => { expect(steerHint(bar)).toBeNull() })
    act(() => { bar.queueEdit.set({ active: false, busy: false, canSend: false, canSteer: false, lostImages: false }) })
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
  })

  it('cancels a pending upload steer on turn change and reports the interruption', async () => {
    const c = await client({ remote: true, text: '等待上传换轮' })
    startTurn(c, 5)
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    const upload = vi.mocked(c.runtime.fileUpload.uploadImage)
    const original = upload.getMockImplementation()!
    upload.mockImplementationOnce(async (...args) => { await gate.promise; return original(...args) })
    createImage(c)
    const flushing = c.hub.flushDraft(c.id).catch(() => {})
    await vi.waitFor(() => { expect(upload).toHaveBeenCalledOnce() })
    const bar = await mountBar(c, { busyEnter: 'steer' })
    bar.input.focus()
    fireEvent.keyDown(bar.input, { key: 'Enter' })
    expect(c.shell.snapshot.waitingForAttachments).toBe(true)
    const events = c.runtime.sessions.binding(c.id)!.eventSource as MutableSessionEventSource
    act(() => {
      events.append({ type: 'event', event: {
        type: 'turn/end', seq: SessionSeq(5), time: 2, data: { turn: 1, reason: { kind: 'completed' } },
      } })
      events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(6), time: 3, data: { turn: 2 } } })
    })
    gate.resolve(undefined)
    await flushing
    await c.runtime.flush()
    await vi.waitFor(() => { expect(c.shell.snapshot.waitingForAttachments).not.toBe(true) })
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.shell.snapshot.draft).toBe('等待上传换轮')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    expect(c.shell.notices.getSnapshot()?.text).toBe(zh['shared.turnChanged'])
    expect(bar.view.getByRole('alert').textContent).toContain(zh['shared.turnChanged'])
    expect(steerHint(bar)).toBeNull()
  })

  it('keeps feedback when the target turn ends during upload and the session becomes idle', async () => {
    const c = await client({ remote: true, text: '上传后空闲' })
    startTurn(c, 5)
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    const upload = vi.mocked(c.runtime.fileUpload.uploadImage)
    const original = upload.getMockImplementation()!
    upload.mockImplementationOnce(async (...args) => { await gate.promise; return original(...args) })
    createImage(c)
    const flushing = c.hub.flushDraft(c.id).catch(() => {})
    await vi.waitFor(() => { expect(upload).toHaveBeenCalledOnce() })
    const bar = await mountBar(c, { busyEnter: 'steer' })
    fireEvent.keyDown(bar.input, { key: 'Enter' })
    expect(c.shell.snapshot.waitingForAttachments).toBe(true)
    const events = c.runtime.sessions.binding(c.id)!.eventSource as MutableSessionEventSource
    act(() => {
      events.append({ type: 'event', event: {
        type: 'turn/end', seq: SessionSeq(5), time: 2, data: { turn: 1, reason: { kind: 'completed' } },
      } })
    })
    await c.runtime.sessions.updateSessionSnapshot(c.id, (state) => { state.running = false })
    gate.resolve(undefined)
    await flushing
    await c.runtime.flush()
    await vi.waitFor(() => { expect(c.shell.snapshot.waitingForAttachments).not.toBe(true) })
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.shell.snapshot.draft).toBe('上传后空闲')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    expect(bar.view.getByRole('alert').textContent).toContain(zh['shared.turnChanged'])
    expect(steerHint(bar)).toBeNull()
    await vi.waitFor(() => { expect(c.root.fileUploads.getSnapshot()[c.shell.snapshot.attachmentIds[0]!]?.status).toBe('ready') })
    fireEvent.click(bar.view.container.querySelector('button[aria-label="发送消息"]')!)
    await vi.waitFor(() => { expect(c.prompt).toHaveBeenCalledOnce() })
    expect(call(c, 0)[1]).toBe('queue')
    await vi.waitFor(() => { expect(c.shell.snapshot.draft).toBe('') })
  })

  it('cancels a pending upload steer and clears the stale hint when switching sessions', async () => {
    const c = await client({ remote: true, route: INCAPABLE_ROUTE, text: '切会话保留' })
    startTurn(c, 5)
    const gate = Promise.withResolvers<undefined>()
    onTestFinished(() => { gate.resolve(undefined) })
    const upload = vi.mocked(c.runtime.fileUpload.uploadImage)
    const original = upload.getMockImplementation()!
    upload.mockImplementationOnce(async (...args) => { await gate.promise; return original(...args) })
    createImage(c)
    const flushing = c.hub.flushDraft(c.id).catch(() => {})
    await vi.waitFor(() => { expect(upload).toHaveBeenCalledOnce() })
    const bar = await mountBar(c, { busyEnter: 'steer' })
    fireEvent.keyDown(bar.input, { key: 'Enter' })
    expect(c.shell.snapshot.waitingForAttachments).toBe(true)
    const local = await client({ text: '另一个会话' })
    const next = barPropsFor(local)
    act(() => { bar.view.rerender(createElement(InputBar, next.props)) })
    expect(c.shell.snapshot.waitingForAttachments).not.toBe(true)
    gate.resolve(undefined)
    await flushing
    await c.runtime.flush()
    expect(c.prompt).not.toHaveBeenCalled()
    expect(c.shell.snapshot.draft).toBe('切会话保留')
    expect(c.shell.snapshot.attachmentIds).toHaveLength(1)
    expect(steerHint(bar)).toBeNull()
    expect(steerQueueButton(bar)).toBeNull()
  })

  it('announces an idle classified steer failure once in localized copy without replaying it', async () => {
    const c = await client({ remote: true, text: '空闲错误' })
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c)
    vi.useFakeTimers()
    try {
      const error = {
        op: 'send' as const,
        error: new RemoteError('session/prompt-turn-unavailable', 'raw backend message', {
          sessionId: c.id, startSeq: SessionSeq(7),
        }),
      }
      await act(async () => {
        await c.runtime.sessions.updateSessionSnapshot(c.id, (state) => {
          state.running = false
          state.promptError = error
        })
      })
      const alert = bar.view.getByRole('alert')
      expect(alert.textContent).toBe(zh['steer.unavailable.turn'])
      expect(bar.view.queryByText(/raw backend message/)).toBeNull()
      act(() => { vi.advanceTimersByTime(4000) })
      expect(bar.view.queryByRole('alert')).toBeNull()
      await act(async () => {
        await c.runtime.sessions.updateSessionSnapshot(c.id, (state) => { state.running = true })
      })
      expect(bar.view.queryByRole('alert')).toBeNull()
      expect(steerHint(bar)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders localized English copy with a focusable queue button on a narrow mobile composer', async () => {
    const c = await client({ remote: true, route: INCAPABLE_ROUTE, text: 'English hint' })
    await readyImage(c)
    await c.shell.sharedDraft!.flush()
    const bar = await mountBar(c, { mobile: true, t: makeTranslate(en, commonEn) })
    await vi.waitFor(() => { expect(steerHint(bar)?.getAttribute('data-steer-hint')).toBe('capability') })
    expect(bar.view.getByText(en['steer.unavailable.capability'])).toBeTruthy()
    const button = steerQueueButton(bar)
    expect(button?.textContent).toBe(en['input.send.queue'])
    expect(button?.disabled).toBe(false)
    expect(button?.tagName).toBe('BUTTON')
  })

})
