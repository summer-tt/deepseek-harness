import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionDraftBlobRequest } from '@deepseek-ai/dsh-api-session-controller/types'
import type { DraftAttachmentId } from '../contract/input.ts'
import type { ComposerAttachment } from '../contract/slots.ts'
import { queueEditImages as files } from '../queue/edit-images.ts'
import type { DraftRemote, SharedFile } from './shared-document.ts'

const CHUNK = 192 * 1024
/** In-memory ownership check result for the current message image. */
export type ImageUpload =
  | { status: 'uploading'; done: Promise<void> }
  | { status: 'error' }
  | ({ status: 'ready' } & Omit<NonNullable<SessionDraftBlobRequest['imageReceipt']>, 'sha256'>)

/** Browser attachment operations needed to stage, look up and release composer files. */
export interface AttachmentRegistry {
  imageUpload?(id: SessionId, attachment: ComposerAttachment, signal: AbortSignal): ImageUpload | undefined
  createDrafts(id: SessionId, files: readonly File[], uploadImages: boolean): readonly ComposerAttachment[]
  resolveDraftAttachments(ids: readonly DraftAttachmentId[]): readonly ComposerAttachment[]
  releaseDraftAttachment(id: DraftAttachmentId): void
}

/**
 * Encode a single bounded draft upload chunk for the wire.
 * @param blob - Slice of the original file.
 * @returns Base64 body without the URL prefix.
 */
export function encodeChunk(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => { resolve((reader.result as string).split(',')[1] ?? '') }
    reader.onerror = () => { reject(reader.error ?? new Error('Failed to read attachment')) }
    reader.readAsDataURL(blob)
  })
}

/** Stable draft IDs never cross into the live upload registry as receipts. */
export class SharedFiles {
  /** Host generation associated with this session's draft, when supplied. */
  generation: string | undefined
  /** Advertised by the authorized Host when the shared draft is opened. */
  imageReceiptReuse = false
  /** Request fields that restrict draft operations to the known generation. */
  get identity() { return this.generation ? { draftGeneration: this.generation } : {} }
  private readonly live = new Map<string, ComposerAttachment>()
  private readonly staged = new Set<string>()
  private readonly cached = new Set<string>()
  constructor(private readonly sessionId: SessionId, private readonly rpc: DraftRemote,
    private readonly registry: () => AttachmentRegistry, private readonly storageFailure: () => void) {}

  /**
   * Reconcile the composer selection with stable attachment keys.
   * @param ids - Selected browser attachment IDs, including temporarily hidden images.
   * @param previous - Existing rows in draft order.
   * @param scope - Local storage namespace for new files, if available.
   * @returns Selected and unresolved rows followed by newly registered files.
   */
  capture(ids: readonly DraftAttachmentId[], previous: SharedFile[], scope: string | undefined): SharedFile[] {
    const selected = new Set(ids)
    const next = previous.filter((row) => {
      const entry = this.live.get(row.key)
      // A download can finish before the editor has adopted the restored batch.
      return !entry || this.staged.has(row.key) || selected.has(entry.id)
    })
    const known = new Set(next.map(row => this.live.get(row.key)?.id))
    for (const item of this.registry().resolveDraftAttachments(ids.filter(id => !known.has(id)))) {
      const key = randomUUID()
      this.live.set(key, item)
      const { name, size, type } = item.file
      next.push({ key, name, type, size, blobId: '', loaded: 0 })
      if (scope) this.cache(scope, key, item.file)
    }
    return next
  }

  /**
   * Schedule a local recovery copy unless this key is already cached or being written.
   * @param scope - Draft storage namespace.
   * @param key - Stable attachment key.
   * @param file - Browser file to persist.
   */
  cache(scope: string, key: string, file: File): void {
    if (this.cached.has(key)) return
    this.cached.add(key)
    void files.write(`${scope}.${key}`, [file]).catch(() => { this.cached.delete(key); this.storageFailure() })
  }

  /**
   * Check the in-memory attachment mapping.
   * @param row - Shared attachment to look up.
   * @returns Whether the row has a local composer attachment.
   */
  has(row: SharedFile): boolean { return this.live.has(row.key) }

  /**
   * Capture the current browser files for the given attachment rows synchronously.
   * @param rows - Shared attachment rows to preserve.
   * @returns Original browser files keyed by stable attachment key; rows without a live file are omitted.
   */
  copies(rows: readonly SharedFile[]): ReadonlyMap<string, Blob> {
    const copies = new Map<string, Blob>()
    for (const row of rows) {
      const attachment = this.live.get(row.key)
      if (attachment) copies.set(row.key, attachment.file)
    }
    return copies
  }

  /** Only files presented to the editor can be removed by a changed selection.
   * @param rows - Attachment rows adopted by the editor.
   */
  presented(rows: SharedFile[]): void {
    for (const row of rows) this.staged.delete(row.key)
  }

  /** Restore the original upload keys for previews retained by the same page.
   * @param keys - Shared draft keys indexed by browser attachment ID.
   * @param staged - Whether the restored keys await display by the document.
   */
  restoreBindings(keys: ReadonlyMap<DraftAttachmentId, string>, staged = false): void {
    for (const item of this.registry().resolveDraftAttachments([...keys.keys()])) {
      const key = keys.get(item.id)
      if (!key) continue
      this.live.set(key, item)
      if (staged) this.staged.add(key)
    }
  }

  /**
   * Stop tracking restorations transferred to another binding.
   * @param keys - Shared attachment keys no longer owned by this binding.
   */
  unstaged(keys: Iterable<string>): void {
    for (const key of keys) this.staged.delete(key)
  }

  /**
   * Release handoff previews that the adopted document does not include.
   * @param keys - Handoff browser attachment IDs and original shared keys.
   * @param rows - Attachments adopted by the document.
   */
  dropUnadopted(keys: ReadonlyMap<DraftAttachmentId, string>, rows: readonly SharedFile[]): void {
    const adopted = new Set(rows.map(row => row.key))
    for (const [id, key] of keys) {
      if (adopted.has(key)) continue
      this.staged.delete(key)
      this.live.delete(key)
      this.cached.delete(key)
      this.registry().releaseDraftAttachment(id)
    }
  }

  /**
   * Restage files whose browser IDs were released during queue adoption.
   * @param rows - Attachments of the draft being restored after the queue edit.
   */
  rebind(rows: SharedFile[]): void {
    for (const row of rows) {
      const previous = this.live.get(row.key)
      if (!previous || this.registry().resolveDraftAttachments([previous.id]).length) continue
      const [item] = this.registry().createDrafts(this.sessionId, [previous.file], true)
      if (item) this.live.set(row.key, item)
    }
  }

  /**
   * Assign a new key after conflict resolution and reuse the local file if available.
   * @param scope - Draft storage namespace for the new recovery copy.
   * @param row - Attachment whose previous upload no longer applies.
   * @returns A copy with a fresh key, no blob ID and zero upload progress.
   */
  fresh(scope: string, row: SharedFile): SharedFile {
    const attachment = this.live.get(row.key)
    const key = randomUUID()
    if (attachment) {
      this.live.set(key, attachment)
      this.cache(scope, key, attachment.file)
    }
    return { ...row, key, blobId: '', loaded: 0 }
  }

  /**
   * Resolve shared keys to local composer IDs.
   * @param rows - Attachments in draft order.
   * @returns Browser IDs in the same order, skipping unresolved rows.
   */
  ids(rows: SharedFile[]): DraftAttachmentId[] {
    return rows.flatMap(row => this.live.get(row.key)?.id ?? [])
  }

  /**
   * Release displaced composer attachments from the browser registry.
   * @param ids - Browser IDs to release.
   */
  release(ids: readonly DraftAttachmentId[]): void {
    for (const id of ids) this.registry().releaseDraftAttachment(id)
  }

  /**
   * Reuse just-transferred bytes only after the destination acknowledges the fresh keys.
   * @param rows - Attachments in the committed document, which may have advanced during retry.
   * @param copies - Original bytes indexed by destination upload ID, never by source ID.
   */
  adoptCopies(rows: SharedFile[], copies: ReadonlyMap<string, Blob>): void {
    for (const row of rows) {
      const blob = copies.get(row.key)
      if (!blob || blob.size !== row.size || row.blobId !== row.key || this.has(row)) continue
      const file = new File([blob], row.name, { type: row.type })
      const [item] = this.registry().createDrafts(this.sessionId, [file], true)
      if (item) this.live.set(row.key, item)
    }
  }

  private releaseStaged(key: string): void {
    if (!this.staged.delete(key)) return
    const item = this.live.get(key)
    if (item) this.registry().releaseDraftAttachment(item.id)
  }

  /** Release downloads the shell never adopted, keeping persisted files intact. */
  clear(): void {
    for (const key of this.staged) this.releaseStaged(key)
    this.live.clear()
    this.cached.clear()
  }

  /**
   * Remove obsolete live bindings and request deletion of their recovery copies.
   * @param scope - Draft storage namespace to clean up.
   * @param rows - Attachments to retain.
   */
  trim(scope: string, rows: SharedFile[]): void {
    for (const key of this.live.keys()) {
      if (rows.some(row => row.key === key)) continue
      this.releaseStaged(key)
      this.live.delete(key)
      this.cached.delete(key)
      void files.clear(`${scope}.${key}`).catch(() => {})
    }
  }

  /**
   * Stage an attachment from a matching local copy or download its confirmed Host blob.
   * @param scope - Draft storage namespace to search first.
   * @param row - File metadata and optional completed blob ID.
   * @param signal - Cancels restoration when synchronization stops.
   * @param current - Checks whether the draft still includes the attachment.
   * @returns A promise that also resolves if the row is stale or no file source is available.
   */
  async restore(scope: string, row: SharedFile, signal: AbortSignal, current: () => boolean): Promise<void> {
    if (this.has(row)) return
    const stored = await files.read(`${scope}.${row.key}`).catch(() => undefined)
    signal.throwIfAborted()
    if (!current()) return
    let file = stored?.[0]
    if (!file || file.name !== row.name || file.size !== row.size || file.type !== row.type) {
      if (!row.blobId) return
      const parts: Uint8Array<ArrayBuffer>[] = []
      let offset = 0
      do {
        const reply = await this.rpc.draftBlob({ sessionId: this.sessionId, ...this.identity, blobId: row.blobId, offset }, signal)
        signal.throwIfAborted()
        if (!current()) return
        if (!reply.ok) throw Object.assign(new Error('Draft attachment download failed'), reply.error)
        if (reply.value.blobId !== row.blobId || reply.value.total !== row.size
          || reply.value.offset !== offset || reply.value.data === undefined) throw new Error('Invalid draft attachment')
        const chunk = Uint8Array.from(atob(reply.value.data), c => c.charCodeAt(0))
        if (chunk.length > CHUNK || offset + chunk.length > row.size || (row.size && !chunk.length)) throw new Error('Invalid attachment chunk')
        parts.push(chunk)
        offset += chunk.length
      } while (offset < row.size)
      file = new File(parts, row.name, { type: row.type })
    }
    if (!current() || this.has(row)) return
    const [item] = this.registry().createDrafts(this.sessionId, [file], true)
    if (!item) throw new Error('Cannot stage draft attachment')
    this.live.set(row.key, item)
    this.staged.add(row.key)
  }

  private async reuse(row: SharedFile, attachment: ComposerAttachment, signal: AbortSignal, current: () => boolean,
    progress: (loaded: number) => Promise<void>): Promise<boolean | { done: Promise<void> }> {
    const draftGeneration = this.generation
    if (!this.imageReceiptReuse || !draftGeneration || row.loaded !== 0 || attachment.kind !== 'image' || !('subtle' in crypto)) return false
    const upload = this.registry().imageUpload?.(this.sessionId, attachment, signal)
    if (!upload) return false
    if (upload.status === 'uploading') return upload
    // Leave the placeholder incomplete. A native retry can later supply the receipt.
    if (upload.status === 'error') return true
    const file = attachment.file
    if (row.size !== file.size || row.type !== upload.mediaType || !upload.receiptId) throw new Error('Image upload changed')
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    const check = () => {
      signal.throwIfAborted()
      if (!current()) return false
      const live = this.registry().imageUpload?.(this.sessionId, attachment, signal)
      if (this.live.get(row.key) !== attachment || this.generation !== draftGeneration
        || live?.status !== 'ready' || live.receiptId !== upload.receiptId || attachment.file !== file) {
        throw new Error('Image authorization changed')
      }
      return true
    }
    if (!check()) return true
    const response = await this.rpc.draftBlob({ sessionId: this.sessionId, draftGeneration, blobId: row.key,
      offset: 0, total: file.size, imageReceipt: { receiptId: upload.receiptId, mediaType: upload.mediaType, sha256 } }, signal)
    if (!check()) return true
    if (!response.ok) throw Object.assign(new Error('Draft image reuse failed'), response.error)
    const result = response.value
    if (result.blobId !== row.key || result.total !== file.size || result.data !== undefined
      || result.offset !== (result.reuseUnavailable === true ? 0 : file.size)) throw new Error('Image reuse was not confirmed')
    if (result.reuseUnavailable === true) return false
    await progress(file.size)
    return true
  }

  /**
   * Reuse an authorized message image or resume chunked upload at the last confirmed byte offset.
   * @param row - Attachment key and upload progress.
   * @param signal - Cancels the transfer when synchronization stops.
   * @param current - Checks whether the attachment is still needed before and after each request.
   * @param progress - Persists the confirmed byte count before the next chunk.
   * @returns A native upload to await outside the draft writer, or nothing after transfer or removal.
   */
  async upload(row: SharedFile, signal: AbortSignal, current: () => boolean,
    progress: (loaded: number) => Promise<void>): Promise<{ done: Promise<void> } | undefined> {
    const attachment = this.live.get(row.key)
    if (!attachment || !current()) return
    const reuse = await this.reuse(row, attachment, signal, current, progress)
    if (typeof reuse !== 'boolean') return reuse
    if (reuse) return
    const file = attachment.file
    let offset = row.loaded
    do {
      const end = Math.min(file.size, offset + CHUNK)
      const data = await encodeChunk(file.slice(offset, end))
      signal.throwIfAborted()
      if (!current()) return
      const response = await this.rpc.draftBlob({
        sessionId: this.sessionId, ...this.identity, blobId: row.key, offset, total: file.size, data,
      }, signal)
      signal.throwIfAborted()
      if (!current()) return
      if (!response.ok) throw Object.assign(new Error('Draft attachment upload failed'), response.error)
      if (response.value.blobId !== row.key || response.value.offset !== end || response.value.total !== file.size
        || response.value.reuseUnavailable !== undefined) {
        throw new Error('Attachment upload was not confirmed')
      }
      offset = end
      await progress(offset)
    } while (offset < file.size)
  }
}
