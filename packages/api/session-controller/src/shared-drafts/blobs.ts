/** Immutable, Session-scoped draft uploads. Byte offsets exclude the size header. */
import { createHash } from 'node:crypto'
import { open, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { z } from 'zod'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionDraftBlobRequest, SessionDraftBlobValue, SessionWriteDraftRequest } from '../types.ts'
import { draftPath, syncParent, type DraftRecord } from './storage.ts'

const CHUNK = 192 * 1024
const HEADER = 8
const key = z.uuid()
const attachment = z.object({
  key, blobId: z.union([key, z.literal('')]), name: z.string(), type: z.string(),
  size: z.int().nonnegative(), loaded: z.int().nonnegative(),
})
const envelope = z.object({ draft: z.object({ text: z.string() }), attachments: z.array(attachment) })

function invalid(): never {
  throw new RemoteError('gateway/bad-request', 'Invalid or incomplete draft attachment', {})
}

/**
 * Parse the draft document and validate attachment counts, unique keys and upload progress.
 * @param value - serialized editor state and declared number of attachments.
 * @returns ordered upload references after validating their identity and progress.
 */
export function attachmentsOf(value: Pick<SessionWriteDraftRequest, 'document' | 'attachmentCount'>): z.infer<typeof attachment>[] {
  let rows: z.infer<typeof attachment>[] = []
  if (value.document !== '') {
    try {
      rows = envelope.parse(JSON.parse(value.document)).attachments
    } catch (_error) {
      // Never include parser diagnostics containing draft text in the response.
      invalid()
    }
  }
  if (rows.length !== value.attachmentCount || new Set(rows.map(row => row.key)).size !== rows.length) invalid()
  for (const row of rows) {
    if (row.loaded > row.size || (row.blobId !== '' && (row.key !== row.blobId || row.loaded !== row.size))) invalid()
  }
  return rows
}

/**
 * Reclaim uploads omitted from the replacement draft, logging any deletion failures.
 * @param directory - private draft storage root.
 * @param previous - last committed draft, including any pending uploads.
 * @param next - replacement already persisted under the same Session lock.
 */
export async function removeUnusedBlobs(directory: string, previous: DraftRecord, next: DraftRecord): Promise<void> {
  const preserved = new Set(attachmentsOf(next).map(row => row.key))
  for (const row of attachmentsOf(previous)) {
    if (preserved.has(row.key)) continue
    try {
      await unlink(`${draftPath(directory, previous.sessionId)}.${row.key}.blob`)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      // The draft commit has succeeded. Do not convert cleanup failure into a failed send.
      console.warn('Could not reclaim an unused Session draft attachment')
    }
  }
}

async function readBytes(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const result = await file.read(bytes, offset, length - offset, position + offset)
    if (result.bytesRead === 0) invalid()
    offset += result.bytesRead
  }
  return bytes
}

async function sizes(file: FileHandle) {
  const total = Number((await readBytes(file, 0, HEADER)).readBigUInt64BE())
  const size = (await file.stat()).size - HEADER
  if (!Number.isSafeInteger(total) || size > total) invalid()
  return { total, size }
}

/**
 * Check completed uploads against their declared sizes and reject unfinished attachments on send.
 * @param directory - private draft storage root.
 * @param value - proposed draft or the accepted revision to submit.
 * @param sending - reject pending placeholders on submission.
 */
export async function verifyBlobs(directory: string,
  value: Pick<SessionWriteDraftRequest, 'sessionId' | 'document' | 'attachmentCount'>, sending: boolean): Promise<void> {
  for (const row of attachmentsOf(value)) {
    if (row.blobId === '') {
      if (sending) invalid()
      continue
    }
    const file = await open(`${draftPath(directory, value.sessionId)}.${row.blobId}.blob`, 'r')
    try {
      const { size, total } = await sizes(file)
      if (size !== total || total !== row.size) invalid()
    } finally { await file.close() }
  }
}

async function upload(path: string, offset: number, total: number, bytes: Uint8Array, authorize: () => void): Promise<number> {
  let file: FileHandle
  try {
    file = await open(path, 'r+')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT') || offset !== 0) throw error
    authorize()
    file = await open(path, 'wx+', 0o600)
  }
  try {
    authorize()
    if ((await file.stat()).size === 0 && offset === 0) {
      const header = Buffer.alloc(HEADER)
      header.writeBigUInt64BE(BigInt(total))
      authorize()
      await file.writeFile(header)
    }
    const existing = await sizes(file)
    if (existing.total !== total || offset > existing.size) invalid()
    // A retry may overlap bytes already persisted before a lost response or a short write.
    const overlap = Math.min(existing.size - offset, bytes.length)
    if (overlap > 0 && !(await readBytes(file, HEADER + offset, overlap)).equals(bytes.subarray(0, overlap))) invalid()
    let written = overlap
    while (written < bytes.length) {
      authorize()
      const result = await file.write(bytes, written, bytes.length - written, HEADER + offset + written)
      if (result.bytesWritten === 0) invalid()
      written += result.bytesWritten
    }
    await file.sync()
    if (offset === 0) await syncParent(path)
    return offset + bytes.length
  } finally { await file.close() }
}

/** Resolve a receipt for this call only. Recheck authorization before each draft write. */
export type ResolveDraftImage = () => Promise<
  | { data: Uint8Array; authorize: () => void; release?: (saved: boolean) => void }
  | { retry: true }
  | undefined
>

/** A lost acknowledgement may outlive the in-memory original. Verify the independent copy before replay. */
async function matchesCopy(path: string, total: number, sha256: string): Promise<boolean> {
  let file: FileHandle
  try {
    file = await open(path, 'r')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
  try {
    const existing = await sizes(file)
    if (existing.total !== total || existing.size !== total) return false
    const hash = createHash('sha256')
    for (let offset = 0; offset < total; offset += CHUNK) {
      hash.update(await readBytes(file, HEADER + offset, Math.min(CHUNK, total - offset)))
    }
    return hash.digest('hex') === sha256
  } finally { await file.close() }
}

/**
 * Copy only a byte-for-byte match of the original file. Normalized images may need a separate upload.
 * @param directory - generation-specific draft directory.
 * @param request - same-Host receipt without inline data.
 * @param row - pending attachment selected under the Session lock.
 * @param resolve - read the staged image for the authorized Session.
 * @returns The completed byte count or an explicit instruction to upload chunks.
 */
export async function reuseImage(directory: string, request: SessionDraftBlobRequest,
  row: z.infer<typeof attachment>, resolve: ResolveDraftImage): Promise<SessionDraftBlobValue> {
  const { sessionId, blobId, offset, total, imageReceipt } = request
  if (!request.draftGeneration || request.data !== undefined || offset !== 0 || total !== row.size || total <= 0
    || !imageReceipt?.receiptId || !/^[0-9a-f]{64}$/.test(imageReceipt.sha256) || imageReceipt.mediaType !== row.type) invalid()
  const path = `${draftPath(directory, sessionId)}.${blobId}.blob`
  const unavailable = { blobId, total, offset: 0, reuseUnavailable: true } as const
  const image = await resolve()
  if (!image) return unavailable
  if ('retry' in image) {
    if (!await matchesCopy(path, total, imageReceipt.sha256)) return unavailable
    return { blobId, total, offset: total }
  }
  let saved = false
  try {
    if (image.data.byteLength !== total || createHash('sha256').update(image.data).digest('hex') !== imageReceipt.sha256) {
      return unavailable
    }
    const next = await upload(path, 0, total, image.data, image.authorize)
    saved = true
    return { blobId, total, offset: next }
  } finally { image.release?.(saved) }
}

/**
 * Transfer one chunk, accepting retried upload bytes only when they match stored bytes.
 * @param directory - private draft storage root.
 * @param request - authorized upload or download at a byte offset.
 * @param signal - revocation signal, omitted for trusted in-process calls.
 * @returns next upload offset or one independent base64 download chunk.
 */
export async function transferBlob(
  directory: string, request: SessionDraftBlobRequest, signal?: AbortSignal,
): Promise<SessionDraftBlobValue> {
  const { sessionId, blobId, offset, total, data } = request
  if (!key.safeParse(blobId).success || !Number.isSafeInteger(offset) || offset < 0) invalid()
  const path = `${draftPath(directory, sessionId)}.${blobId}.blob`
  if (data !== undefined) {
    if (total === undefined || !Number.isSafeInteger(total) || total < 0 || data.length > CHUNK / 3 * 4) invalid()
    const bytes = Buffer.from(data, 'base64')
    if (bytes.toString('base64') !== data || offset + bytes.length > total || (total > 0 && bytes.length === 0)) invalid()
    return { blobId, total, offset: await upload(path, offset, total, bytes, () => signal?.throwIfAborted()) }
  }
  if (total !== undefined) invalid()
  const file = await open(path, 'r')
  try {
    const existing = await sizes(file)
    if (existing.total !== existing.size || offset > existing.size) invalid()
    const bytes = await readBytes(file, HEADER + offset, Math.min(CHUNK, existing.size - offset))
    signal?.throwIfAborted()
    return { blobId, total: existing.total, offset, data: bytes.toString('base64') }
  } finally { await file.close() }
}
