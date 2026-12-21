/** Messages file-reference admission, bounded recovery and request-wide inline fallback. */
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment/types'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { createAssistantMessage, createToolResultMessage, LlmError, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { DeepSeekFileId } from '../src/file-id.ts'
import { DeepSeekFileStore, MAX_IMAGE_BYTES } from '../src/file-store.ts'
import { resolveAdapterOptions } from '../src/config.ts'
import type { Options as Config } from '../src/config.ts'
import { DeepSeekAdapter } from '../src/adapter.ts'
import { prepareImages } from '../src/images.ts'
import { refuseListedModel, resolveListedCatalog } from '../src/listed-catalog.ts'
import { parseModelListing } from '../src/listing.ts'
import type { DeepSeekAdapterOptions } from '../src/types.ts'
import { providerErrorDetail } from '../src/transport.ts'
import { chunks, options, prepareExtensions, sse, textEvents, user, requestImageStore } from './helpers.ts'

const model = 'deepseek-flash'
const ref: ImageAttachmentRef = { attachmentId: brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`), width: 1, height: 1, mediaType: 'image/png', bytes: 3 }
const second = { ...ref, attachmentId: brandString<AttachmentId>(`sha256:${'c'.repeat(64)}`) }
const version = (attachment: ImageAttachmentRef): RequestImageAttachment => ({
  attachment, variantId: brandString<ImageVariantId>(`sha256:${(attachment === ref ? 'b' : 'd').repeat(64)}`),
  data: Uint8Array.of(1, 2, 3), bytes: 3, mediaType: 'image/png', width: 1, height: 1, depth: 'uchar', space: 'srgb', hasAlpha: false,
})
const request = (refs = [ref]) => options({ model, messages: [{ ...user(), content: refs.map(attachment => ({ type: 'image' as const, attachment })) }] })
const success = () => new Response(sse(textEvents), { headers: { 'content-type': 'text/event-stream' } })
function body(init: RequestInit | undefined): string {
  if (typeof init?.body !== 'string') throw new Error('expected a JSON request body')
  return init.body
}
const rejected = (message: string, status = 400) => new Response(JSON.stringify({ error: { type: 'invalid_request_error', message } }), { status })
function harness(config: Config = {}, revoked?: AbortSignal, admit?: DeepSeekAdapterOptions['admit']) {
  const ensureUploaded = vi.fn<DeepSeekFileStore['ensureUploaded']>(async image => ({
    record: { fileId: brandString<DeepSeekFileId>(image.attachment.attachmentId === ref.attachmentId ? 'file-a' : 'file-b') }, uploaded: false,
  } as Awaited<ReturnType<DeepSeekFileStore['ensureUploaded']>>))
  const invalidate = vi.fn<DeepSeekFileStore['invalidate']>(async () => {})
  const files = Object.assign(new DeepSeekFileStore(), { ensureUploaded, invalidate })
  const readImageRequest = vi.fn(async (attachment: ImageAttachmentRef) => version(attachment))
  // The codec and remote upload are the expensive boundaries; request projection and recovery stay real.
  const attachments = requestImageStore(readImageRequest)
  const prepare = vi.fn(prepareExtensions)
  const connect = vi.fn(async () => resolveAdapterOptions(Object.assign({ baseURL: 'https://gateway.example/custom' }, config)))
  const resolveAuth = vi.fn(async () => ({ headers: { 'x-api-key': 'test-key' }, ...revoked === undefined ? {} : { revoked } }))
  const adapter = new DeepSeekAdapter({
    options: () => resolveAdapterOptions({ baseURL: 'https://gateway.example/custom', ...config }),
    connect, ...admit === undefined ? {} : { admit }, resolveAuth,
    resolveUserId: () => 'test-user' as AnonymousUserId, resolveAttachments: () => attachments,
    resolveImageAccess: () => ({ readonlyPath: '/workspace/image.png' }), resolveFiles: () => files, prepareExtensions: prepare,
  })
  return { adapter, ensureUploaded, invalidate, readImageRequest, prepare, connect, resolveAuth }
}
afterEach(() => { vi.unstubAllGlobals() })

describe('Messages image batch preflight', () => {
  it.each([
    [{ client_requirements: { 'deepseek-harness': { min_version: '99.0.0' } } }, 'CLIENT_UPGRADE_REQUIRED'],
    [{ client_requirements: { 'deepseek-harness': { min_version: 'unknown' } } }, 'MODEL_UNSUPPORTED'],
  ])('honors a cached listing refusal before reading images or contacting the provider (%j)', async (fields, code) => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('unexpected network request'))
    vi.stubGlobal('fetch', fetchImpl)
    const catalog = resolveListedCatalog({
      listing: parseModelListing({ data: [{ id: model, api_capabilities: { anthropic_messages: {} }, ...fields }] }).entries,
      supported: resolveAdapterOptions({}).models,
      overrides: {},
      routeMaxTokens: 1_000,
      clientVersion: '0.2.2-rc.5',
    })
    // Resolution retains built-in model metadata even when the listing refuses the route.
    expect(catalog.resolution.find(entry => entry.id === model)?.inputModalities).toContain('image')
    const h = harness({ models: [...catalog.resolution] }, undefined, (_connection, target) => {
      refuseListedModel(target, catalog.refusals.get(target))
    })

    await expect(h.adapter.assertImageBatch('deepseek-official', model, [ref], new AbortController().signal))
      .rejects.toMatchObject({ code })
    expect(h.readImageRequest).not.toHaveBeenCalled()
    expect(h.connect).not.toHaveBeenCalled()
    expect(h.resolveAuth).not.toHaveBeenCalled()
    expect(h.ensureUploaded).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('checks the declared model, count, and exact raw bytes without connecting or uploading', async () => {
    const h = harness({
      models: [{ id: model, inputModalities: ['text', 'image'], imagePixelBudget: 10_000, imageTargetBytes: 9 }],
      maxImagesPerRequest: 2, maxRequestFilesBytes: 6, maxInlineRequestImageBytes: 1,
      imageOffloadCountQuantum: 1, imageOffloadByteQuantum: 1, inlineImageOffloadByteQuantum: 1,
    })
    const source = { ...ref, width: 200, height: 200, bytes: 100 }
    const signal = new AbortController().signal
    const check = (target: string, refs: readonly ImageAttachmentRef[]) => h.adapter.assertImageBatch('deepseek-official', target, refs, signal)

    await expect(check('text-model', [source])).rejects.toMatchObject({ code: 'IMAGE_BATCH_UNSUPPORTED' })
    await expect(check(model, [source, source, source])).rejects.toMatchObject({
      code: 'IMAGE_BATCH_LIMIT_EXCEEDED',
      message: expect.stringContaining('3 images. The target route allows at most 2 images (maxImagesPerRequest)') as string,
    })
    expect(h.readImageRequest).not.toHaveBeenCalled()
    await expect(check(model, [source, source])).resolves.toBeUndefined()
    expect(h.readImageRequest).toHaveBeenCalledExactlyOnceWith(source, {
      width: 100, height: 100, maxImageBytes: MAX_IMAGE_BYTES, imageTargetBytes: 9,
    }, signal)
    h.readImageRequest.mockResolvedValueOnce({ ...version(ref), bytes: 4, data: Uint8Array.of(1, 2, 3, 4) })
    await expect(check(model, [source, source])).rejects.toMatchObject({
      code: 'IMAGE_BATCH_LIMIT_EXCEEDED',
      message: expect.stringContaining('8 raw bytes. The target route allows at most 6 raw bytes (maxRequestFilesBytes)') as string,
    })
    expect(h.connect).not.toHaveBeenCalled()
    expect(h.resolveAuth).not.toHaveBeenCalled()
    expect(h.ensureUploaded).not.toHaveBeenCalled()
  })

  it('checks the inline budget when an exact request version cannot use Files', async () => {
    const bytes = MAX_IMAGE_BYTES + 1
    const inlineBytes = Math.ceil(bytes / 3) * 4
    const h = harness({ maxRequestFilesBytes: bytes + 3, maxInlineRequestImageBytes: inlineBytes + 3, imageOffloadByteQuantum: 1 })
    h.readImageRequest.mockImplementation(async attachment => attachment === ref
      ? { ...version(attachment), bytes }
      : version(attachment))
    const signal = new AbortController().signal
    await expect(h.adapter.assertImageBatch('deepseek-official', model, [ref], signal)).resolves.toBeUndefined()
    await expect(h.adapter.assertImageBatch('deepseek-official', model, [ref, second], signal)).rejects.toMatchObject({
      code: 'IMAGE_BATCH_LIMIT_EXCEEDED',
      message: expect.stringContaining(`at most ${inlineBytes + 3} base64 bytes (maxInlineRequestImageBytes)`) as string,
    })
    expect(h.ensureUploaded).not.toHaveBeenCalled()
  })
})

describe('Messages Files requests', () => {
  it.each([undefined, 1] as const)('bounds concurrent uploads and preserves wire order with concurrency %s', async (limit) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => success())
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness(limit === undefined ? {} : { fileUploadConcurrency: limit })
    const images = ['a', 'b', 'c', 'd'].map(digit => ({ ...ref, attachmentId: brandString<AttachmentId>(`sha256:${digit.repeat(64)}`) }))
    const gates = images.map(() => ({ started: Promise.withResolvers<undefined>(), finish: Promise.withResolvers<undefined>() }))
    const resolve = h.ensureUploaded.getMockImplementation()!
    h.ensureUploaded.mockImplementation(async (...args) => {
      const index = images.indexOf(args[0].attachment)
      gates[index]!.started.resolve(undefined)
      await gates[index]!.finish.promise
      const result = await resolve(...args)
      return { ...result, record: { ...result.record, fileId: brandString<DeepSeekFileId>(`file-${index}`) } }
    })
    const stream = chunks(h.adapter.stream(request([...images, images[0]!])))
    const parallel = limit ?? 3
    try {
      await gates[parallel - 1]!.started.promise
      expect(h.ensureUploaded).toHaveBeenCalledTimes(parallel)
      gates[parallel - 1]!.finish.resolve(undefined)
      await gates[parallel]!.started.promise
    } finally {
      for (const gate of gates) gate.finish.resolve(undefined)
      await stream
    }
    expect(h.ensureUploaded).toHaveBeenCalledTimes(4)
    expect([...body(fetchImpl.mock.calls[0]![1]).matchAll(/"file_id":"(file-\d+)"/gu)].map(match => match[1]))
      .toEqual(['file-0', 'file-1', 'file-2', 'file-3', 'file-0'])
  })

  it('cancels sibling uploads and leaves queued images for inline fallback', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => success())
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness()
    const images = ['a', 'b', 'c', 'd'].map(digit => ({ ...ref, attachmentId: brandString<AttachmentId>(`sha256:${digit.repeat(64)}`) }))
    const aborted = Promise.withResolvers<undefined>()
    const succeed = h.ensureUploaded.getMockImplementation()!
    h.ensureUploaded
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async (...args) => {
        await aborted.promise
        return succeed(...args)
      })
      .mockImplementationOnce(async (_version, _connection, _policy, signal) => new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => {
          aborted.resolve(undefined)
          reject(new Error('cancelled'))
        }, { once: true })
      }))
    await chunks(h.adapter.stream(request(images)))
    expect(h.ensureUploaded).toHaveBeenCalledTimes(3)
    expect(body(fetchImpl.mock.calls[0]![1]).match(/"type":"base64"/gu)).toHaveLength(4)
  })

  it('keeps nested tool-result images in order and sends only Files ids with the beta header', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => success())
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness()
    const callId = brandString<ToolCallId>('image-tool')
    const messages = [user(), createAssistantMessage({ source: { provider: 'deepseek-official', model }, content: [{ type: 'tool-call', id: callId, name: 'read_image', arguments: '{}' }] }),
      createToolResultMessage({ callId, isError: false, content: [{ type: 'image', attachment: ref }, { type: 'image', attachment: ref }] })]
    await chunks(h.adapter.stream(options({ model, messages })))
    expect(h.readImageRequest).toHaveBeenCalledTimes(1)
    expect(h.ensureUploaded).toHaveBeenCalledWith(
      expect.anything(), { baseURL: 'https://gateway.example/custom', headers: { 'x-api-key': 'test-key' } },
      expect.anything(), expect.any(AbortSignal), expect.any(Object),
    )
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe('https://gateway.example/custom/v1/messages')
    expect(new Headers(init?.headers).get('anthropic-beta')).toBe('files-api-2025-04-14')
    const payload = JSON.parse(body(init)) as { messages: { content: unknown[] }[] }
    expect(payload.messages[2]?.content[0]).toMatchObject({ type: 'tool_result', content: [
      { type: 'text', text: expect.stringContaining('/workspace/image.png') as string }, { type: 'image', source: { type: 'file', file_id: 'file-a' } },
      { type: 'text' }, { type: 'image', source: { type: 'file', file_id: 'file-a' } },
    ] })
    expect(body(init)).not.toContain('base64')
  })

  it('invalidates the named stale id once and prepares extensions for each HTTP attempt', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(rejected('file-a expired')).mockImplementation(async () => success())
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness()
    await chunks(h.adapter.stream(request([ref, second])))
    expect(h.invalidate).toHaveBeenCalledExactlyOnceWith([{ variantId: version(ref).variantId, fileId: 'file-a' }], expect.objectContaining({}))
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(h.prepare).toHaveBeenCalledTimes(2)
    expect(h.ensureUploaded).toHaveBeenCalledTimes(4)
  })

  it('invalidates all referenced mappings when the provider identifies no particular stale id, then fails after one retry', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => rejected('file id not found'))
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness()
    await expect(chunks(h.adapter.stream(request([ref, second])))).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(h.invalidate.mock.calls.map(call => call[0].length)).toEqual([2, 2])
    expect(fetchImpl.mock.calls.every(call => !body(call[1]).includes('base64'))).toBe(true)
  })

  it('attributes normalized-image rejection without retrying its bytes as inline', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => rejected('invalid image file-a'))
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness()
    await expect(chunks(h.adapter.stream(request()))).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('message 1, image 1') as string })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(h.invalidate).not.toHaveBeenCalled()
  })

  it('switches every retained image to inline after a partial upload failure', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => success())
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness()
    h.ensureUploaded
      .mockResolvedValueOnce({ record: { fileId: brandString<DeepSeekFileId>('file-a') }, uploaded: true } as Awaited<ReturnType<DeepSeekFileStore['ensureUploaded']>>)
      .mockRejectedValueOnce(new LlmError('quota exhausted', 'FILES_API'))
    await chunks(h.adapter.stream(request([ref, second])))
    const init = fetchImpl.mock.calls[0]?.[1]
    expect(body(init).match(/"type":"base64"/gu)).toHaveLength(2)
    expect(body(init)).not.toContain('file_id')
    expect(new Headers(init?.headers).has('anthropic-beta')).toBe(false)
    expect(h.prepare).toHaveBeenCalledTimes(1)
  })

  it('applies the tighter inline byte budget only after Files resolution fails', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => success())
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness({
      maxInlineRequestImageBytes: 4, inlineImageOffloadByteQuantum: 1, maxImagesPerRequest: 2, imageOffloadCountQuantum: 1,
    })
    const original = request([ref, second])
    const saved = JSON.stringify(original.messages)
    await chunks(h.adapter.stream(original))
    expect(body(fetchImpl.mock.calls[0]?.[1]).match(/"file_id"/gu)).toHaveLength(2)
    h.ensureUploaded.mockRejectedValueOnce(new Error('offline'))
    await expect(chunks(h.adapter.stream(original))).rejects.toMatchObject({ failure: { code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages: 1 } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    h.ensureUploaded.mockRejectedValueOnce(new Error('offline'))
    await chunks(h.adapter.stream(options({ model, messages: [{ ...user(), content: [
      { type: 'image', attachment: ref, offloaded: true }, { type: 'image', attachment: second },
    ] }] })))
    const fallback = body(fetchImpl.mock.calls[1]?.[1])
    expect(fallback.match(/"type":"base64"/gu)).toHaveLength(1)
    expect(fallback).toContain('image omitted to fit request image limits')
    expect(JSON.stringify(original.messages)).toBe(saved)
  })

  it('reads and prices only the retained occurrences selected by the logged offload', async () => {
    vi.stubGlobal('fetch', async () => success())
    const h = harness({ maxRequestFilesBytes: 3, imageOffloadByteQuantum: 1, maxImagesPerRequest: 2, imageOffloadCountQuantum: 1 })
    const images = [{ type: 'image' as const, attachment: ref, offloaded: true as const }, { type: 'image' as const, attachment: second }]
    await chunks(h.adapter.stream(options({ model, messages: [{ ...user(), content: images }] })))
    expect(h.readImageRequest).toHaveBeenCalledExactlyOnceWith(second, expect.anything(), expect.any(AbortSignal))
    expect(h.adapter.imageRequestPricing('deepseek-official', model).priceImages(images).map(image => image.visualTokens)).toEqual([0, expect.any(Number)])
  })

  it.each([
    { maxRequestFilesBytes: 5, imageOffloadByteQuantum: 1, maxImagesPerRequest: 2, imageOffloadCountQuantum: 1 },
    { maxRequestFilesBytes: 100, imageOffloadByteQuantum: 1, maxImagesPerRequest: 1, imageOffloadCountQuantum: 1 },
  ])('requires durable offload of repeated occurrences before upload for %j', async (config) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => success())
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness(config)
    const original = request([ref, ref])
    const saved = JSON.stringify(original.messages)
    await expect(chunks(h.adapter.stream(original))).rejects.toMatchObject({ failure: { code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages: 1 } })
    expect(h.readImageRequest).toHaveBeenCalledTimes(1)
    expect(h.ensureUploaded).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(JSON.stringify(original.messages)).toBe(saved)
  })

  it('uses exact prepared bytes when the durable reference fits the Files budget', async () => {
    const h = harness({ maxRequestFilesBytes: 3, imageOffloadByteQuantum: 1, imageOffloadCountQuantum: 1 })
    h.readImageRequest.mockResolvedValue({ ...version(ref), bytes: 4, data: Uint8Array.of(1, 2, 3, 4) })
    await expect(chunks(h.adapter.stream(request()))).rejects.toMatchObject({ failure: { code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages: 1 } })
    expect(h.ensureUploaded).not.toHaveBeenCalled()
  })

  it('projects nested logged offloads without an attachment service or a vision model', async () => {
    const messages = [createToolResultMessage({ callId: brandString<ToolCallId>('offloaded'), isError: false, content: [
      { type: 'image', attachment: ref, offloaded: true },
    ] })]
    const prepared = await prepareImages(messages, resolveAdapterOptions({}), 'text-model', undefined,
      () => ({ readonlyPath: '/workspace/image.png' }), new AbortController().signal)
    expect(prepared.versions.size).toBe(0)
    expect(prepared.messages[0]?.content).toMatchObject([
      { type: 'text', text: expect.stringContaining('image omitted to fit request image limits') as string },
    ])
    expect(JSON.stringify(prepared.messages)).toContain('/workspace/image.png')
    expect(messages[0]?.content).toMatchObject([{ type: 'image', offloaded: true }])
  })

  it('falls back when the Files deadline expires but never converts caller cancellation into another request', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => success())
    vi.stubGlobal('fetch', fetchImpl)
    const h = harness({ filesApiTimeoutMs: 20 })
    let entered!: () => void
    let resolveStarted = new Promise<void>((resolve) => { entered = resolve })
    h.ensureUploaded.mockImplementation(async (_version, _connection, _policy, signal) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => {
        const reason: unknown = signal!.reason
        reject(reason instanceof Error ? reason : new Error('upload aborted'))
      }, { once: true })
      entered()
    }))
    await chunks(h.adapter.stream(request()))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    resolveStarted = new Promise<void>((resolve) => { entered = resolve })
    const controller = new AbortController()
    const ongoing = chunks(h.adapter.stream({ ...request(), signal: controller.signal }))
    const result = expect(ongoing).rejects.toMatchObject({ code: 'ABORTED' })
    await resolveStarted
    controller.abort()
    await result
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('ends a pending upload with its withdrawn credential and sends no request', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => success())
    vi.stubGlobal('fetch', fetchImpl)
    const withdrawn = new AbortController()
    const h = harness({}, withdrawn.signal)
    const uploading = Promise.withResolvers<undefined>()
    h.ensureUploaded.mockImplementation(async (_version, _connection, _policy, signal) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => { reject(new Error('upload aborted', { cause: signal!.reason })) }, { once: true })
      uploading.resolve(undefined)
    }))
    const result = expect(chunks(h.adapter.stream(request()))).rejects.toMatchObject({ code: 'TRANSPORT' })
    await uploading.promise
    withdrawn.abort()
    await result
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('classifies Files recovery only from provider error fields', () => {
    expect(providerErrorDetail({ extra: 'file-a expired', error: { message: 'invalid request' } })).toBe('invalid request')
    expect(providerErrorDetail({ error: { code: 'file_not_found', type: 'invalid_request_error', message: 'missing' } })).toBe('file_not_found invalid_request_error missing')
    expect(providerErrorDetail({ error: 'file-a expired' })).toBe('')
    expect(providerErrorDetail(null)).toBe('')
  })
})
