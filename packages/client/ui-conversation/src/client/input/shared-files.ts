import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DraftAttachmentId } from '../contract/input.ts'
import type { ComposerAttachment } from '../contract/slots.ts'
import { queueEditImages as files } from '../queue/edit-images.ts'
import type { DraftRemote, SharedFile } from './shared-document.ts'

const CHUNK = 192 * 1024
export interface AttachmentRegistry {
  createDrafts(id: SessionId, files: readonly File[], uploadImages: boolean): readonly ComposerAttachment[]
  resolveDraftAttachments(ids: readonly DraftAttachmentId[]): readonly ComposerAttachment[]
  releaseDraftAttachment(id: DraftAttachmentId): void
}

function encodeChunk(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => { resolve((reader.result as string).split(',')[1] ?? '') }
    reader.onerror = () => { reject(reader.error ?? new Error('Failed to read attachment')) }
    reader.readAsDataURL(blob)
  })
}

/** Stable draft IDs never cross into the live upload registry as receipts. */
export class SharedFiles {
  generation: string | undefined
  get identity() { return this.generation ? { draftGeneration: this.generation } : {} }
  private readonly live = new Map<string, ComposerAttachment>()
  private readonly cached = new Set<string>()
  constructor(private readonly sessionId: SessionId, private readonly rpc: DraftRemote,
    private readonly registry: () => AttachmentRegistry, private readonly storageFailure: () => void) {}

  capture(ids: readonly DraftAttachmentId[], previous: SharedFile[], scope: string | undefined): SharedFile[] {
    const selected = new Set(ids)
    const next = previous.filter((row) => {
      const entry = this.live.get(row.key)
      return !entry || selected.has(entry.id)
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

  cache(scope: string, key: string, file: File): void {
    if (this.cached.has(key)) return
    this.cached.add(key)
    void files.write(`${scope}.${key}`, [file]).catch(() => { this.cached.delete(key); this.storageFailure() })
  }

  has(row: SharedFile): boolean { return this.live.has(row.key) }

  /** Queue adoption releases displaced browser IDs, so stage new local IDs and receipts on return. */
  rebind(rows: SharedFile[]): void {
    for (const row of rows) {
      const previous = this.live.get(row.key)
      if (!previous || this.registry().resolveDraftAttachments([previous.id]).length) continue
      const [item] = this.registry().createDrafts(this.sessionId, [previous.file], true)
      if (item) this.live.set(row.key, item)
    }
  }

  fresh(scope: string, row: SharedFile): SharedFile {
    const attachment = this.live.get(row.key)
    const key = randomUUID()
    if (attachment) {
      this.live.set(key, attachment)
      this.cache(scope, key, attachment.file)
    }
    return { ...row, key, blobId: '', loaded: 0 }
  }

  ids(rows: SharedFile[]): DraftAttachmentId[] {
    return rows.flatMap(row => this.live.get(row.key)?.id ?? [])
  }

  release(ids: readonly DraftAttachmentId[]): void {
    for (const id of ids) this.registry().releaseDraftAttachment(id)
  }

  clear(): void { this.live.clear(); this.cached.clear() }

  trim(scope: string, rows: SharedFile[]): void {
    for (const key of this.live.keys()) {
      if (rows.some(row => row.key === key)) continue
      this.live.delete(key)
      this.cached.delete(key)
      void files.clear(`${scope}.${key}`).catch(() => {})
    }
  }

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
        if (!reply.ok || reply.value.blobId !== row.blobId || reply.value.total !== row.size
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
  }

  async upload(row: SharedFile, signal: AbortSignal, current: () => boolean, progress: (loaded: number) => Promise<void>): Promise<void> {
    const file = this.live.get(row.key)?.file
    if (!file) return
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
      if (!response.ok || response.value.blobId !== row.key || response.value.offset !== end || response.value.total !== file.size) {
        throw new Error('Attachment upload was not confirmed')
      }
      offset = end
      await progress(offset)
    } while (offset < file.size)
  }
}
