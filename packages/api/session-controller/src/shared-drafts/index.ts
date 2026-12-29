/** Host coordination of unsent Session input, independent of the Session log. */
import { createHash } from 'node:crypto'
import { watch } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type {
  SessionDraftBlobRequest, SessionDraftBlobValue, SessionDraftRequest, SessionDraftSummary,
  SessionDraftValue, SessionPromptRequest, SessionPromptValue, SessionRequestId, SessionWriteDraftRequest,
} from '../types.ts'
import { attachmentsOf, removeUnusedBlobs, reuseImage, transferBlob, verifyBlobs, type ResolveDraftImage } from './blobs.ts'
import { draftPath, loadRecord, saveRecord, type DraftRecord } from './storage.ts'

type Submission = Pick<SessionPromptRequest, 'sessionId' | 'draftVersion' | 'requestId' | 'content'>
  & Partial<Pick<SessionPromptRequest, 'mode' | 'expectedTurn'>>

function conflict(sessionId: SessionId): never {
  throw new RemoteError('session/reuse-conflict', 'Refresh the Session draft before submitting.', { sessionId })
}

function uncertain(sessionId: SessionId): never {
  throw new RemoteError('session/prompt-persistence-uncertain', 'Draft submission could not be confirmed.', { sessionId })
}

/** One active store per Session controller. The directory may be shared by local Host processes. */
export class SharedDraftStore {
  private readonly operations = new Map<SessionId, Promise<void>>()
  private readonly subscribers = new Map<SessionId, Set<() => void>>()

  constructor(
    private readonly directory: string,
    private readonly hasReceipt: (id: SessionId, requestId: SessionRequestId) => Promise<boolean>,
  ) {}

  private async locked<T>(id: SessionId, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.operations.get(id) ?? Promise.resolve()
    const result = previous.then(async () => {
      signal?.throwIfAborted()
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      return withFileLock(draftPath(this.directory, id), run, signal === undefined ? {} : { signal })
    })
    const settled = result.then(() => undefined, () => undefined)
    this.operations.set(id, settled)
    try { return await result } finally {
      if (this.operations.get(id) === settled) this.operations.delete(id)
    }
  }

  private summary(record: DraftRecord): SessionDraftSummary {
    const { sessionId, version, updatedAt, attachmentCount, summary, title } = record
    return { sessionId, version, updatedAt, attachmentCount, summary, viewers: this.subscribers.get(sessionId)?.size ?? 0,
      ...record.configured ? { configured: true } : {},
      ...title === undefined ? {} : { title } }
  }

  private snapshot(record: DraftRecord): SessionDraftValue {
    const sentVersion = record.accepted.at(-1)?.version
    return { ...this.summary(record), document: record.document, ...sentVersion === undefined ? {} : { sentVersion } }
  }

  private notify(id: SessionId): void {
    this.subscribers.get(id)?.forEach((wake) => { wake() })
  }

  private async commit(previous: DraftRecord, record: DraftRecord, signal?: AbortSignal): Promise<DraftRecord> {
    attachmentsOf(previous)
    await saveRecord(this.directory, record, signal)
    this.notify(record.sessionId)
    if (previous.attachmentCount > 0) await removeUnusedBlobs(this.directory, previous, record)
    return record
  }

  private async receipt(id: SessionId, request: SessionRequestId): Promise<boolean> {
    try { return await this.hasReceipt(id, request) } catch (_error) { return uncertain(id) }
  }

  private async settle(record: DraftRecord, accepted: boolean): Promise<DraftRecord> {
    const { pending, ...original } = record
    if (pending === undefined) return original
    if (!accepted) {
      await saveRecord(this.directory, original)
      return original
    }
    try {
      return await this.commit(record, { sessionId: record.sessionId, version: record.version + 1, updatedAt: Date.now(),
        document: '', summary: '', attachmentCount: 0, accepted: [...record.accepted, pending] })
    } catch (_error) { return uncertain(record.sessionId) }
  }

  private async recover(id: SessionId): Promise<DraftRecord> {
    const record = await loadRecord(this.directory, id)
    if (record.pending === undefined) return record
    return this.settle(record, await this.receipt(id, record.pending.requestId))
  }

  /** Serialize a portable draft replacement with native saves, uploads and submissions. */
  replaceFromStash(id: SessionId, signal: AbortSignal,
    replace: (current: DraftRecord) => Promise<DraftRecord | undefined>): Promise<SessionDraftValue | undefined> {
    return this.locked(id, async () => {
      const current = await this.recover(id)
      const next = await replace(current)
      if (!next) return undefined
      if (next !== current) {
        this.notify(id)
        if (current.attachmentCount) await removeUnusedBlobs(this.directory, current, next)
      }
      return this.snapshot(next)
    }, signal)
  }

  /**
   * Read the latest draft and check the native receipt if a send was interrupted.
   * @param request - authorized Session.
   * @returns a complete snapshot, reconciling interrupted sends under the writer lock.
   */
  async readDraft(request: SessionDraftRequest): Promise<SessionDraftValue> {
    const { sessionId } = request
    let record = await loadRecord(this.directory, sessionId)
    if (record.pending !== undefined) record = await this.locked(sessionId, () => this.recover(sessionId))
    return this.snapshot(record)
  }

  /**
   * Invalidate pending edits and submissions based on an earlier Session configuration.
   * @param sessionId - Session whose model, permissions or preset changed.
   * @param blank - preserve explicit choices even without input before the first turn.
   */
  configurationChanged(sessionId: SessionId, blank: boolean): Promise<void> {
    return this.locked(sessionId, async () => {
      const current = await this.recover(sessionId)
      if (!blank && current.document === '') return
      const next: DraftRecord = { ...current, version: current.version + 1, updatedAt: Date.now() }
      if (blank) {
        next.configured = true
        if (next.document === '') {
          next.document = JSON.stringify({ draft: { text: '', references: [] }, attachments: [], configured: true })
        }
      }
      await this.commit(current, next)
    })
  }

  /**
   * Apply a versioned edit under the Session lock after checking uploaded attachments.
   * @param request - replacement with the last observed version. Empty document deletes the draft.
   * @param signal - optional revocation signal checked immediately before publication.
   * @returns the committed snapshot or the current winner on conflict.
   */
  writeDraft(request: SessionWriteDraftRequest, signal?: AbortSignal): Promise<SessionDraftValue> {
    const { sessionId, document, summary, title, attachmentCount, version } = request
    return this.locked(sessionId, async () => {
      const current = await this.recover(sessionId)
      if (current.version !== version) return this.snapshot(current)
      await verifyBlobs(this.directory, request, false)
      const next: DraftRecord = { sessionId, version: version + 1, updatedAt: Date.now(), document, attachmentCount,
        summary: document === '' ? '' : summary, accepted: current.accepted }
      const retainedTitle = title ?? current.title
      if (document !== '' && retainedTitle) next.title = retainedTitle
      if (document !== '' && current.configured) next.configured = true
      if (current.document === next.document && current.summary === next.summary && current.title === next.title) {
        return this.snapshot(current)
      }
      return this.snapshot(await this.commit(current, next, signal))
    }, signal)
  }

  /**
   * Collect one summary per distinct Session with a nonempty draft document.
   * @param ids - authorized workspace members only.
   * @returns nonempty summaries ordered by edit time without changing the timestamps.
   */
  async listDrafts(ids: Iterable<SessionId>): Promise<SessionDraftSummary[]> {
    const result: SessionDraftSummary[] = []
    for (const sessionId of new Set(ids)) {
      const { document, sentVersion: _sentVersion, ...summary } = await this.readDraft({ sessionId })
      if (document !== '') result.push(summary)
    }
    return result.sort((left, right) => right.updatedAt - left.updatedAt)
  }

  /**
   * Watch for changes to the stored revision or the number of local subscribers.
   * @param request - authorized Session.
   * @param signal - closes the subscription and releases presence even while suspended at yield.
   * @returns initial and replacement snapshots. Slow readers skip superseded versions.
   */
  async *followDraft(request: SessionDraftRequest, signal: AbortSignal): AsyncGenerator<SessionDraftValue, void> {
    const { sessionId } = request
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    if (signal.aborted) return
    const filename = `${basename(draftPath(this.directory, sessionId))}.json`
    let change = Promise.withResolvers<void>()
    const wake = () => { change.resolve() }
    const watcher = watch(this.directory, { persistent: false }, (_event, name) => {
      if (name === null || name === filename) wake()
    })
    let failure: Error | undefined
    watcher.on('error', (error) => { failure = error; wake() })
    const listeners = this.subscribers.get(sessionId) ?? new Set<() => void>()
    this.subscribers.set(sessionId, listeners)
    listeners.add(wake)
    this.notify(sessionId)
    const close = () => {
      if (!listeners.delete(wake)) return
      watcher.close()
      signal.removeEventListener('abort', close)
      if (listeners.size === 0) this.subscribers.delete(sessionId)
      this.notify(sessionId)
      wake()
    }
    signal.addEventListener('abort', close, { once: true })
    let previous: SessionDraftValue | undefined
    try {
      while (!signal.aborted) {
        change = Promise.withResolvers<void>()
        if (failure !== undefined) throw failure
        const value = await this.readDraft(request)
        if (!listeners.has(wake)) break
        if (previous?.version !== value.version || previous.viewers !== value.viewers) {
          previous = value
          yield value
        }
        await change.promise
      }
    } finally { close() }
  }

  /**
   * Serialize attachment transfers with edits and restrict downloads to the current draft.
   * @param request - upload bytes, copy a staged image or read a chunk of a completed attachment.
   * @param signal - optional revocation signal checked before each write.
   * @param resolve - call-local image lookup under the draft lock. Without it receipt requests fail.
   * @returns the accepted offset or downloaded chunk.
   */
  draftBlob(request: SessionDraftBlobRequest, signal?: AbortSignal, resolve?: ResolveDraftImage): Promise<SessionDraftBlobValue> {
    return this.locked(request.sessionId, async () => {
      if (request.imageReceipt !== undefined) {
        const record = await this.recover(request.sessionId)
        const row = attachmentsOf(record).find(item => item.key === request.blobId)
        if (!row || row.blobId !== '' || !resolve) conflict(request.sessionId)
        return reuseImage(this.directory, request, row, resolve)
      }
      if (request.data === undefined) {
        const record = await this.recover(request.sessionId)
        if (!attachmentsOf(record).some(row => row.blobId === request.blobId)) conflict(request.sessionId)
      }
      return transferBlob(this.directory, request, signal)
    }, signal)
  }

  /**
   * Submit a draft once per request ID and clear it after confirming acceptance.
   * @param request - versioned native prompt identity and payload.
   * @param submit - admit under the lock and resolve only once the native receipt is durable.
   * @returns the receipt for this exact operation, including after restart or a lost response.
   */
  send(request: Submission, submit: () => Promise<SessionPromptValue>): Promise<SessionPromptValue> {
    const { sessionId, requestId, draftVersion, content } = request
    return this.locked(sessionId, async () => {
      const current = await this.recover(sessionId)
      const digest = createHash('sha256').update(JSON.stringify([request.mode ?? 'queue', request.expectedTurn, content])).digest('hex')
      const prior = current.accepted.find(entry => entry.requestId === requestId)
      if (prior !== undefined) {
        if (prior.version !== draftVersion || prior.digest !== digest) conflict(sessionId)
        return { accepted: true }
      }
      if (draftVersion === undefined || draftVersion !== current.version || !current.document || !requestId
        || content.length === 0 || content.filter(part => part.type !== 'text').length !== current.attachmentCount) conflict(sessionId)
      await verifyBlobs(this.directory, this.snapshot(current), true)
      if (await this.receipt(sessionId, requestId)) conflict(sessionId)
      const reserved = { ...current, pending: { requestId, version: draftVersion, digest } }
      await saveRecord(this.directory, reserved)
      try {
        await submit()
      } catch (error) {
        if (!await this.receipt(sessionId, requestId)) {
          await this.settle(reserved, false)
          throw error
        }
      }
      await this.settle(reserved, true)
      return { accepted: true }
    })
  }
}
