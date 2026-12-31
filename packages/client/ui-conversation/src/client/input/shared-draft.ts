import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionInputShell } from './facade.ts'
import type { DraftAttachmentId } from '../contract/input.ts'
import { SharedFiles, type AttachmentRegistry } from './shared-files.ts'
import { DraftRetry, temporaryDraftFailure } from './draft-retry.ts'
import { additions, append, decode, encode, merge } from './shared-document.ts'
import type { Document, DraftFrame, DraftRemote } from './shared-document.ts'
import { readConversationDraft } from '../stores.ts'
import type { StashRow, StashTarget } from '../stash.ts'
import { recoverUnstash, restoreDraft, stashDraft, type StashTransfer } from './stash-transfer.ts'

const SAVE_DELAY = 400
const MAX_SAVE_DELAY = 2000

// Explicit callers must still wait for a confirmed revision. Waiting is not a transport failure.
class DraftPending extends Error {}
// A Host response failed local draft validation rather than the read or write transport.
class InvalidDraft extends Error {}

interface Conflict { local: string; remote: string; sent: boolean; addition?: string; localFiles: string[]; remoteFiles: string[] }
type FailureKind = 'read' | 'write' | 'storage' | 'access' | 'other'
interface ManualRetry { promise: Promise<void> }
interface View {
  reveal?: number
  recovering?: boolean
  pending?: { id?: DraftAttachmentId; name: string; key: string; loaded: number; size: number; missing: boolean }[]
  status: 'synced' | 'syncing' | 'local' | 'conflict' | 'uploading' | 'unknown' | 'error'
  failureKind?: FailureKind
  manualRetrying?: boolean
  viewers: number
  conflict?: Conflict
}
type Choice = 'remote' | 'local' | 'append' | 'addition'
interface Journal {
  modified: number
  version: number
  base: string
  document: string
  sending?: Pending
}
interface Pending { requestId: SessionRequestId; mode: 'queue' | 'steer'; version: number; turn?: SessionSeq }
/** A suspended writer handed to a replacement binding in the same page. */
export interface ParkedDraft {
  owner: string
  scope: string
  generation: string
  writer: string
  base: Pick<DraftFrame, 'version' | 'document'>
  document: string
  keys: ReadonlyMap<DraftAttachmentId, string>
}
/** Binds one submission to a synchronized revision and records its request ID and outcome. */
export interface DraftDelivery {
  version: number
  turn?: SessionSeq
  draftGeneration?: string
  requestId?: SessionRequestId
  begin(id: SessionRequestId): void
  accepted(): void
  failed(unknown: boolean): void
}

/** A single writer for the lifetime of one native Session binding. Full snapshots
 * can skip versions. A new authorization must re-read the Host before resuming. */
export class SharedDraft {
  /** Observable synchronization status, viewer count and pending file or conflict details. */
  readonly view = createSnapshotStore<View>({ status: 'syncing', viewers: 0 })
  private local = decode('')
  private base: Pick<DraftFrame, 'version' | 'document'> = { version: -1, document: '' }
  private latest: DraftFrame | undefined
  private conflict: DraftFrame | undefined
  private scope: string | undefined
  private writer: string = randomUUID()
  private recovered: { key: string; raw: string } | undefined
  private owner: string | undefined
  private controller: AbortController | undefined
  private writing: Promise<void> = Promise.resolve()
  private readonly receipts = new Map<Promise<void>, Promise<void>>()
  // A local undo can match the base while a write against that base is still unacknowledged.
  private unconfirmedWriteVersion: number | undefined
  private ready: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private compositionTimer: ReturnType<typeof setTimeout> | undefined
  private saveDeadline: number | undefined
  private readonly recovery = new DraftRetry()
  private readonly admission = new DraftRetry()
  private reader: AbortController | undefined
  private watching = true
  private initialized = false
  private reconnectAllowed = false
  private applying = false
  private queue = false
  private stopped = false
  private storageError = false
  private failureKind: FailureKind | undefined
  private manualRetry: ManualRetry | undefined
  private autoRetrying = false
  private autoAttempt = 0
  private readonly unsubscribe: () => void
  private readonly files: SharedFiles
  private sending: Pending | undefined
  private retrying = false
  private downloading = false
  private streamed: DraftFrame | undefined
  private consumedCommand = false
  private checkingLegacy = false
  private nativeProbe: AbortController | undefined
  private sharedAvailable = false
  private side = false
  /** Lifetime of the currently authorized draft connection, including native uploads. */
  get authorizationSignal(): AbortSignal | undefined { return this.controller?.signal }
  private hiddenImages: readonly DraftAttachmentId[] = []
  /** True for native side conversations and Hosts without shared draft support. */
  legacy = false

  private readonly stashRecovery = new DraftRetry()
  private transferring = false
  private reveal = 0

  constructor(private readonly sessionId: SessionId, private readonly shell: SessionInputShell, private readonly rpc: DraftRemote,
    registry: () => AttachmentRegistry, private readonly ctx?: Context,
    private readonly retryGate?: { host: string; pending: Set<string> }) {
    this.files = new SharedFiles(sessionId, rpc, registry, () => { this.storageFailed() })
    this.unsubscribe = shell.state.subscribe(() => { this.change() })
  }

  /** Whether the local document or a conflicting Host document has content or configuration. */
  get hasContent(): boolean { return !!encode(this.local) || !!this.conflict?.document }

  /** Only shared, nonempty documents can be reopened through the Host draft API. */
  get returnGeneration(): string | undefined {
    return !this.legacy && this.hasContent ? this.files.generation : undefined
  }

  /** Read the destination baseline without flushing or replacing another writer's draft. */
  async prepareHero(): Promise<void> {
    const signal = this.controller?.signal
    if (!signal) throw new Error('Draft unavailable')
    await this.ready
    signal.throwIfAborted()
    if (!this.canAdoptHero) throw new DraftPending('Draft not synchronized')
  }

  get canAdoptHero(): boolean {
    return !this.blocked && !this.hasContent && !this.busy && !this.dirty && !this.storageError
      && !this.sending && !this.conflict && !this.hiddenImages.length && (this.legacy || this.base.version >= 0)
  }
  /** Whether a conflict, pending send, suspended connection or incomplete attachment prevents submission. */
  get blocked(): boolean {
    return this.blockReason !== undefined
  }
  /** Reopen a dismissed comparison after an explicit submission gesture. */
  revealConflict(): void {
    if (!this.conflict) return
    this.reveal += 1
    this.show('conflict')
  }
  /** Make retry immediately accessible after an explicit send failed to synchronize. */
  revealFailure(): void {
    const view = this.view.getSnapshot()
    if (view.recovering || view.status === 'error') this.view.set({ ...view, reveal: ++this.reveal })
  }
  /** Only locally available, unconfirmed bytes can be flushed on behalf of a send. */
  get blockReason() {
    if (this.conflict) return 'conflict'
    if (this.sending && !this.retrying) return 'unknown'
    if (this.transferring) return 'transferring'
    if (!this.controller || this.checkingLegacy) return 'connecting'
    if (this.downloading) return 'downloading'
    if (this.local.attachments.some(row => !this.files.has(row))) return 'missing'
    if (this.incomplete) return 'uploading'
    return undefined
  }
  private get incomplete(): boolean {
    return this.downloading || this.local.attachments.some(row => (!this.legacy && !row.blobId) || !this.files.has(row))
  }
  private get dirty(): boolean { return encode(this.local) !== this.base.document }
  private get busy(): boolean {
    return this.shell.editingQueue || this.shell.editor.isComposing() || !['plain', 'claimed'].includes(this.shell.snapshot.phase)
  }

  /** Retain a verified writer only while synchronization is suspended. */
  park(): ParkedDraft | undefined {
    const generation = this.files.generation
    if (this.controller || !this.owner || !generation || !this.scope || this.legacy || this.base.version < 0
      || this.sending || this.conflict || this.busy || !this.local.draft.text) return undefined
    const keys = new Map<DraftAttachmentId, string>()
    for (const row of this.local.attachments) {
      const [id] = this.files.ids([row])
      if (id) keys.set(id, row.key)
    }
    return { owner: this.owner, scope: this.scope, generation, writer: this.writer, base: this.base, document: encode(this.local), keys }
  }

  /** Resume local editing without enabling RPC or starting a new reader.
   * @param parked - Writer from the same retained route and Session.
   * @returns Whether the replacement shell adopted the writer.
   */
  restoreParked(parked: ParkedDraft): boolean {
    if (this.owner || this.stopped || this.busy || this.hasContent) return false
    this.owner = parked.owner
    this.writer = parked.writer
    this.files.generation = parked.generation
    this.files.restoreBindings(parked.keys)
    this.scope = parked.scope
    this.base = parked.base
    this.local = decode(parked.document)
    this.display(this.local)
    this.show('local')
    return true
  }

  /**
   * Connect under the supplied authorization, revoking any previous owner's draft first.
   * @param owner - Authorization identity used to scope local recovery records.
   * @param side - Whether the authorized catalog identifies this binding as a side conversation.
   */
  authorize(owner: string, side = false): void {
    if (this.stopped) return
    if (this.nativeOnly) this.revoke()
    this.nativeProbe?.abort()
    this.nativeProbe = undefined
    if (this.owner && (owner !== this.owner || side !== this.side)) this.revoke()
    if (this.controller && this.owner === owner) return
    this.owner = owner
    this.side = side
    this.connect()
  }

  private connect(): void {
    this.reconnectAllowed = false
    this.recovery.clear(false)
    this.checkingLegacy = this.legacy
    const controller = this.controller = new AbortController()
    const signal = controller.signal
    this.ready = this.open(signal).catch((error: unknown) => { this.offline(signal, error) })
  }

  private lacksDraftRead(error: { code: string; message?: string; details?: { endpoint?: string } }, nativeOnly = false): boolean {
    if (!nativeOnly && (error.code === 'remote-unsupported' || error.code === 'gateway/method-not-found')) return true
    // Unregistered HTTP routes never reach the native Gateway. Match only
    // the read probe, never a generic 404, failed write or relay interruption.
    if (this.sessionId.startsWith('zr~')) return false
    return (error.code === 'gateway/internal'
      && error.message === 'client api: session/readDraft failed: transport failure for /api/session/readDraft: HTTP 404')
      || (error.code === 'gateway/invocation-unavailable' && error.details?.endpoint === 'session/readDraft'
        && error.message === 'typert gateway: session/readDraft: no active Remote method exports this endpoint')
  }

  /** Whether this binding has only in-memory input, without an authenticated storage owner. */
  get nativeOnly(): boolean { return this.legacy && this.owner === undefined }

  /** Discard even pending input without an owner before looking at a new connection. */
  beginConnection(): void {
    if (this.owner !== undefined) return
    this.sharedAvailable = false
    this.revoke()
  }

  /**
   * Probe from an authorized, live ordinary binding on Hosts predating history-owner.
   * Never adopt a successful response or start a journal without an owner.
   * @param live - Current history and prompt grants are both valid on this connection.
   */
  probeNative(live: boolean): void {
    if (this.stopped || this.owner !== undefined || this.sessionId.startsWith('zr~')) return
    if (!live) {
      if (this.nativeProbe || this.controller) this.suspend()
      return
    }
    if (this.controller || this.nativeProbe || this.sharedAvailable) return
    const probe = this.nativeProbe = new AbortController()
    void this.rpc.readDraft({ sessionId: this.sessionId }, probe.signal).then((result) => {
      if (probe.signal.aborted || this.stopped) return
      if (result.ok) {
        this.sharedAvailable = true
        return
      }
      if (!this.lacksDraftRead(result.error, true)) return
      this.controller = probe
      this.legacy = true
      this.base = { version: 0, document: '' }
      this.show('local')
    }).catch(() => { if (!probe.signal.aborted) { this.failureKind = 'read'; this.show('error') } })
  }

  private async openLocal(signal: AbortSignal): Promise<void> {
    this.legacy = true
    this.scope = `dsh.legacy-draft.${JSON.stringify([this.owner, this.sessionId])}`
    this.base = { version: 0, document: '' }
    if (!this.dirty) this.recover({ sessionId: this.sessionId, version: 0, updatedAt: 0,
      document: '', summary: '', attachmentCount: 0, viewers: 0 })
    await this.restoreFiles(signal)
    signal.throwIfAborted()
    this.checkingLegacy = false
    this.save()
    this.show('local')
  }

  private async open(signal: AbortSignal): Promise<void> {
    if (this.side) return this.openLocal(signal)
    const result = await this.rpc.readDraft({ sessionId: this.sessionId }, signal)
    signal.throwIfAborted()
    if (!result.ok) {
      if ((!this.scope || this.legacy) && this.lacksDraftRead(result.error)) return this.openLocal(signal)
      return this.failure(result.error, signal)
    }
    if (this.legacy) {
      // Move this writer's pending edits to the versioned journal only after a
      // successful read. save() removes the original only after storing its replacement.
      if (this.scope && this.dirty) {
        const key = `${this.scope}.writer.${this.writer}`
        try {
          const raw = localStorage.getItem(key)
          if (raw) this.recovered = { key, raw }
        } catch { this.storageFailed() }
      }
      this.legacy = false
      this.checkingLegacy = false
      this.scope = undefined
      this.base = { version: -1, document: '' }
    }
    const frame = this.validate(result.value)
    this.files.generation = frame.generation
    this.files.imageReceiptReuse = frame.imageReceiptReuse === true
    this.scope = `dsh.shared-draft.${JSON.stringify([this.owner, this.sessionId, frame.generation])}`
    if (this.base.version < 0 && !this.dirty) this.recover(frame)
    await this.receive(frame, signal)
    signal.throwIfAborted()
    this.initialized = true
    this.startReader()
    this.recoverStash(signal)
  }

  /** Pause only the remote subscription. The writer keeps its own lifetime and version checks.
   * @param active - Whether an editor still needs live peer changes.
   */
  watchChanges(active: boolean): void {
    if (this.watching === active) return
    this.watching = active
    if (active) this.startReader()
    else this.stopReader()
  }

  private stopReader(): void {
    this.admission.clear()
    this.reader?.abort()
    this.reader = undefined
  }

  private startReader(retry = false): void {
    if (!this.watching || !this.initialized || this.reader || this.stopped || !this.controller) return
    const gate = retry ? this.retryGate : undefined
    if (gate?.pending.has(gate.host)) {
      this.admission.schedule(() => { this.startReader(true) }, true)
      return
    }
    this.reader = new AbortController()
    const signal = this.reader.signal
    let waiting = !!gate
    const release = () => {
      if (!gate || !waiting) return
      waiting = false
      gate.pending.delete(gate.host)
      signal.removeEventListener('abort', release)
    }
    if (gate) {
      gate.pending.add(gate.host)
      signal.addEventListener('abort', release, { once: true })
    }
    void this.follow(signal, this.controller.signal, release).finally(release)
  }

  private recoverStash(signal: AbortSignal): void {
    if (!this.ctx || !this.scope || !this.files.generation || signal.aborted || this.stopped) return
    void recoverUnstash(this.ctx, this.sessionId, this.scope, this.files.generation, signal).then(() => {
      if (!signal.aborted) this.stashRecovery.clear()
    }, () => {
      if (!signal.aborted) this.stashRecovery.schedule(() => { this.recoverStash(signal) })
    })
  }

  private async follow(signal: AbortSignal, owner: AbortSignal, admitted: () => void): Promise<void> {
    try {
      for await (const frame of this.rpc.followDraft({ sessionId: this.sessionId, ...this.files.identity }, signal)) {
        if (signal.aborted) return
        const valid = this.validate(frame)
        admitted()
        this.admission.clear()
        if (!this.streamed || valid.version >= this.streamed.version) this.streamed = valid
        await this.serial(() => this.receive(valid, owner))
      }
    } catch (error) {
      if (signal.aborted) return
      if (error && typeof error === 'object' && 'code' in error && error.code === 'too-many-streams') {
        this.reader = undefined
        this.admission.schedule(() => { this.startReader(true) }, true)
        this.show('syncing')
        if (!this.admission.prolonged) this.ctx?.emit('session/stream-pressure', this.sessionId)
        return
      }
      this.offline(signal, error)
      return
    }
    this.offline(signal)
  }

  private validate(frame: DraftFrame): DraftFrame {
    if (this.scope && this.files.generation !== frame.generation) {
      this.revoke()
      throw new InvalidDraft('Draft generation changed')
    }
    if (frame.sessionId !== this.sessionId || !Number.isSafeInteger(frame.version) || frame.version < 0) {
      throw new InvalidDraft('Invalid draft identity')
    }
    const doc = decode(frame.document)
    if (frame.configured && frame.document) doc.configured = true
    if (doc.attachments.length !== frame.attachmentCount) throw new InvalidDraft('Invalid attachment count')
    return { ...frame, document: encode(doc) }
  }

  private failure(error: { code: string; message?: string }, signal: AbortSignal): never {
    const { code } = error
    if (!signal.aborted && ['not-shared', 'forbidden', 'session/not-found', 'gateway/forbidden', 'remote-access/denied',
      'session/unsupported', 'gateway/method-not-found', 'forbidden-method'].includes(code)) this.revoke()
    throw Object.assign(new Error(error.message ?? code), { code })
  }

  private offline(signal: AbortSignal, error?: unknown): void {
    if (signal.aborted) return
    this.disconnect()
    this.reconnectAllowed = !!this.owner && !this.stopped
    if (error !== undefined) this.failureKind = error instanceof InvalidDraft ? 'other' : 'read'
    if (error !== undefined && !temporaryDraftFailure(error)) {
      this.recovery.clear()
      this.show('error')
      return
    }
    if (this.reconnectAllowed) this.recovery.schedule(() => { this.autoRetrying = true; this.autoAttempt += 1; this.connect() })
    this.show('local')
  }

  /** Cancel timers and active requests while retaining local edits for reconnection. */
  suspend(): void {
    this.reconnectAllowed = false
    this.disconnect()
    this.recovery.clear()
    this.failureKind = undefined
    this.show('local')
  }

  private disconnect(): void {
    this.initialized = false
    this.endManualRetry()
    this.endAutoRetry()
    this.files.imageReceiptReuse = false
    this.stopReader()
    this.stashRecovery.clear()
    this.nativeProbe?.abort()
    this.nativeProbe = undefined
    this.recovery.clear(false)
    this.cancelSave()
    this.controller?.abort()
    this.controller = undefined
    this.downloading = false
    this.ready = undefined
    this.writing = Promise.resolve()
  }

  /** Suspend synchronization and forget the owner's in-memory draft without replacing a queue edit. */
  revoke(): void {
    this.suspend()
    clearTimeout(this.compositionTimer)
    this.compositionTimer = undefined
    this.scope = undefined
    this.owner = undefined
    this.hiddenImages = []
    this.recovered = this.streamed = undefined
    this.sending = undefined
    this.legacy = false
    this.checkingLegacy = false
    this.downloading = false
    this.latest = this.conflict = undefined
    this.unconfirmedWriteVersion = undefined
    this.local = decode('')
    this.base = { version: -1, document: '' }
    if (!this.shell.editingQueue) this.display(this.local)
    this.files.clear()
    this.failureKind = 'access'
    this.show('error')
  }

  /**
   * Stop observing input and attempt a final save when no send or conflict is pending.
   * @returns A promise that resolves after suspension even if the final save fails.
   */
  async dispose(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.compositionTimer)
    this.compositionTimer = undefined
    this.cancelSave()
    this.unsubscribe()
    try {
      // Detach the DOM immediately, but let the current owner finish its pending save.
      if (this.controller && !this.sending && !this.conflict && (this.dirty || this.incomplete)) await this.flush()
    } catch { /* The journal already holds the unsynchronized content. */ }
    finally {
      this.suspend()
      this.files.clear()
    }
  }

  /**
   * Retain temporarily hidden images when capturing composer changes.
   * @param ids - Parked image IDs, or an empty list when the images are restored.
   */
  hideImages(ids: readonly DraftAttachmentId[]): void { this.hiddenImages = ids }

  private serial(task: () => Promise<void>): Promise<void> {
    const result = this.writing.then(task)
    this.writing = result.catch(() => {})
    return result
  }

  private recover(frame: DraftFrame): void {
    if (!this.scope) return
    try {
      // Keep each window's unconfirmed edits independent, even when it goes offline.
      const prefix = `${this.scope}.writer.`
      let latest: Journal | undefined
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (!key?.startsWith(prefix)) continue
        const raw = localStorage.getItem(key)
        if (!raw) continue
        const candidate = JSON.parse(raw) as Journal
        if (!latest || candidate.modified > latest.modified) {
          latest = candidate
          this.recovered = { key, raw }
        }
      }
      if (latest) {
        const record = latest
        if (!Number.isSafeInteger(record.version) || record.version > frame.version) throw new Error('Wrong draft generation')
        this.base = { version: record.version, document: encode(decode(record.base)) }
        this.sending = record.sending
        this.local = decode(record.document)
        this.display(this.local)
      } else if (!this.sessionId.startsWith('zr~') && !localStorage.getItem(`dsh.draft-migrated.${this.sessionId}`)) {
        // Earlier local drafts had no revision. Never import an unscoped Zen draft.
        const draft = readConversationDraft(this.sessionId)
        if (draft.text) {
          this.local = { draft, attachments: [] }
          this.display(this.local)
        }
      }
    } catch { this.storageFailed() }
  }

  private save(): void {
    if (!this.scope) return
    try {
      const key = `${this.scope}.writer.${this.writer}`
      if (this.dirty || this.conflict || this.sending || this.local.attachments.some(row => !row.blobId && this.files.has(row))) {
        const record: Journal = { modified: Date.now(), version: this.base.version, base: this.base.document, document: encode(this.local),
          ...(this.sending ? { sending: this.sending } : {}) }
        localStorage.setItem(key, JSON.stringify(record))
      } else localStorage.removeItem(key)
      if (this.recovered && this.recovered.key !== key && localStorage.getItem(this.recovered.key) === this.recovered.raw) {
        localStorage.removeItem(this.recovered.key)
      }
      this.recovered = undefined
      if (!this.sessionId.startsWith('zr~')) localStorage.setItem(`dsh.draft-migrated.${this.sessionId}`, '1')
      this.storageError = false
      if (this.failureKind === 'storage' && this.manualRetry === undefined) this.failureKind = undefined
    } catch { this.storageFailed() }
  }

  private show(status: View['status']): void {
    if (status === 'synced' && this.dirty) status = 'syncing'
    if (status === 'synced' || this.conflict || this.sending) this.cancelSave()
    if (this.controller && (this.conflict || this.sending || (status === 'synced' && !this.incomplete && !this.dirty))) this.recovery.clear()
    if (status === 'synced' || status === 'error' || this.storageError || this.sending || this.conflict
      || (this.legacy && status === 'local')) this.autoRetrying = false
    const recovering = (this.recovery.pending || this.admission.pending || this.autoRetrying)
      && !this.storageError && !this.sending && !this.conflict
    if (recovering) status = !this.latest || this.base.version < 0 || this.recovery.prolonged
      || this.admission.prolonged || !navigator.onLine ? 'local' : 'syncing'
    const viewers = this.latest?.viewers ?? 0
    const pending = this.local.attachments.filter(row => (!this.legacy && !row.blobId) || !this.files.has(row))
      .map((row) => {
        const [id] = this.files.ids([row])
        return { ...row, ...(id ? { id } : {}), missing: !this.downloading && !id }
      })
    if (this.conflict) {
      const sent = (this.conflict.sentVersion ?? -1) >= Math.max(0, this.base.version)
      const extra = additions(decode(this.base.document), this.local)
      const remote = decode(this.conflict.document)
      this.view.set({ status: 'conflict', viewers, reveal: this.reveal, conflict: {
        local: this.local.draft.text, remote: remote.draft.text, sent,
        localFiles: this.local.attachments.map(f => f.name), remoteFiles: remote.attachments.map(f => f.name),
        ...(extra ? { addition: extra.draft.text } : {}),
      } })
      return
    }
    const manual = this.manualRetry
    let next: View['status']
    if (this.sending) next = 'unknown'
    else if (this.storageError || (manual !== undefined && this.failureKind !== undefined)) next = 'error'
    else if (status === 'synced' && this.incomplete) next = 'uploading'
    else next = status
    if (next === 'synced' || (this.legacy && next === 'local' && !this.storageError && !this.incomplete)) {
      this.failureKind = undefined
    }
    let failureKind: FailureKind | undefined
    if (!this.sending) {
      if (this.storageError) failureKind = 'storage'
      else if (next === 'error') failureKind = this.failureKind ?? 'other'
      else if (next !== 'synced') failureKind = this.failureKind
    }
    this.view.set({
      status: next, viewers, pending,
      ...(recovering ? { recovering } : {}),
      ...(failureKind !== undefined ? { failureKind } : {}),
      ...(manual !== undefined && next !== 'unknown' ? { manualRetrying: true } : {}),
    })
  }

  private display(doc: Document): void {
    if (this.stopped) return
    this.applying = true
    try {
      const ids = this.files.ids(doc.attachments)
      const displaced = this.shell.adoptDraft(doc.draft, ids, this.downloading && ids.length === doc.attachments.length)
      if (displaced) this.files.presented(doc.attachments)
      if (displaced?.length) this.files.release(displaced.filter(id => !ids.includes(id)))
    } finally { this.applying = false }
  }

  private async restoreFiles(signal: AbortSignal): Promise<void> {
    const scope = this.scope
    if (!scope || this.stopped) return
    const rows = this.local.attachments
    if (!rows.some(row => !this.files.has(row))) return
    this.downloading = true
    this.show('uploading')
    try {
      for (const row of rows) {
        await this.files.restore(scope, row, signal, () => this.local.attachments.some(item => item.key === row.key))
        signal.throwIfAborted()
      }
      if (!this.busy) this.display(this.local)
    } finally { if (!signal.aborted) this.downloading = false }
  }

  private change(): void {
    if (this.applying || this.stopped || this.shell.adopting) return
    if (this.downloading && this.shell.snapshot.waitingForAttachments) return
    if (this.shell.editingQueue) { this.queue = true; return }
    if (this.busy) return
    if (this.queue) {
      this.queue = false
      if (!this.shell.snapshot.draft && !this.shell.snapshot.attachmentIds.length) {
        this.files.rebind(this.local.attachments)
        this.display(this.local)
        this.resume()
        return
      }
    }
    const draft = this.shell.draftSnapshot
    const visible = this.shell.snapshot.attachmentIds
    const ids = this.hiddenImages.length ? [...new Set([...visible, ...this.hiddenImages])] : visible
    const attachments = this.files.capture(ids, this.local.attachments, this.scope)
    const candidate = { ...this.local, draft, attachments }
    if (this.consumedCommand && !candidate.draft.text && !candidate.attachments.length && this.latest
      && this.latest.version > this.base.version) {
      this.resume()
      return
    }
    if (draft.text) this.consumedCommand = false
    if (encode(candidate) === encode(this.local)) { this.resume(); return }
    this.local = candidate
    this.save()
    if (this.legacy) {
      if (this.scope) this.files.trim(this.scope, attachments)
      this.show('local')
      return
    }
    if (this.latest && this.latest.version > this.base.version && !this.conflict) {
      this.resume()
      return
    }
    this.schedule()
  }

  /** Mark the command as consumed so clearing its input can yield to a newer Host revision. */
  commandSucceeded(): void { this.consumedCommand = true }

  /** Defer capture until the editor has applied the final IME composition update. */
  compositionEnded(): void {
    if (this.stopped) return
    clearTimeout(this.compositionTimer)
    this.compositionTimer = setTimeout(() => {
      this.compositionTimer = undefined
      this.change()
    }, 0)
  }

  private resume(): void {
    const signal = this.controller?.signal
    const frame = this.latest
    if (signal && frame && frame.version > this.base.version && !this.conflict) {
      void this.serial(() => this.receive(frame, signal)).catch((error: unknown) => { this.offline(signal, error) })
    } else if (this.saveDeadline !== undefined && this.timer === undefined) {
      // A cancelled composition may leave the document unchanged but its previous save overdue.
      this.schedule()
    }
  }

  private cancelSave(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.saveDeadline = undefined
  }

  private schedule(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.controller && !navigator.onLine && !this.legacy) this.deferSave(this.controller.signal)
    if (this.stopped) return
    this.show(this.controller ? 'syncing' : 'local')
    if (!this.controller || this.conflict || this.sending || this.recovery.pending) return
    const now = Date.now()
    this.saveDeadline ??= now + MAX_SAVE_DELAY
    const delay = Math.max(0, Math.min(SAVE_DELAY, this.saveDeadline - now))
    const timer = setTimeout(() => {
      // An in-flight save drains later edits or starts backoff. Never queue another write behind it.
      void this.writing.then(() => {
        if (this.timer !== timer) return
        this.timer = undefined
        if (this.busy || this.compositionTimer !== undefined || this.base.version < 0) return
        void this.flush().catch(() => {})
      })
    }, delay)
    this.timer = timer
  }

  private deferSave(signal: AbortSignal): void {
    if (this.stopped || signal.aborted || this.sending || this.conflict || this.legacy) return
    this.cancelSave()
    this.recovery.schedule(() => {
      if (this.stopped || signal.aborted || this.sending || this.conflict) return
      if (this.busy) { this.deferSave(signal); return }
      const attempt = ++this.autoAttempt
      this.autoRetrying = true
      // Reconcile lost acknowledgements and concurrent edits before continuing. Never call submit here.
      void this.refresh(signal).then(() => {
        if (this.autoAttempt !== attempt) return
        if (signal.aborted || this.sending || this.conflict || this.busy) {
          this.endAutoRetry()
          if (!signal.aborted && !this.sending && !this.conflict) this.deferSave(signal)
          return
        }
        if (this.dirty || this.incomplete) void this.flush().catch(() => {})
      }, (error: unknown) => { if (this.autoAttempt === attempt) this.saveFailed(signal, error, 'read') })
    })
  }

  private saveFailed(signal: AbortSignal, error: unknown, kind: FailureKind): void {
    if (signal.aborted || this.conflict) return
    this.endManualRetry()
    this.endAutoRetry()
    this.failureKind = error instanceof InvalidDraft ? 'other' : kind
    if (temporaryDraftFailure(error)) this.deferSave(signal)
    else { this.cancelSave(); this.recovery.clear() }
    this.show('error')
  }

  private endManualRetry(): void { this.manualRetry = undefined }

  private endAutoRetry(): void {
    this.autoAttempt += 1
    this.autoRetrying = false
  }

  private storageFailed(): void {
    this.storageError = true
    this.failureKind = 'storage'
    this.endManualRetry()
    this.endAutoRetry()
    if (!this.sending) this.show('error')
  }

  private async receive(frame: DraftFrame, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (frame.version < Math.max(this.base.version, this.latest?.version ?? -1)) return
    this.latest = frame
    if (this.busy) return
    if (this.sending && frame.sentVersion === this.sending.version) this.sending = undefined
    if (this.sending && frame.version > this.sending.version) {
      // A newer accepted revision cannot prove what happened to this particular input.
      this.conflict = frame
      this.endManualRetry()
      this.failureKind = undefined
      this.save()
      this.show('conflict')
      return
    }
    if (this.consumedCommand && frame.version > this.base.version && !this.shell.snapshot.draft
      && !this.shell.snapshot.attachmentIds.length) {
      this.local = decode(this.base.document)
      this.consumedCommand = false
    }
    const remote = decode(frame.document)
    if (frame.document === encode(this.local)) {
      this.base = frame
      this.conflict = undefined
    } else if (!this.dirty && !this.conflict) {
      this.display(remote)
      this.local = remote
      this.base = frame
    } else if (frame.version !== this.base.version) {
      const sent = (frame.sentVersion ?? -1) >= Math.max(0, this.base.version)
      const merged = sent || this.conflict || (this.base.version < 0 && frame.document) ? undefined
        : merge(decode(this.base.document), this.local, remote)
      if (!merged) {
        this.conflict = frame
        this.endManualRetry()
        this.failureKind = undefined
        this.show('conflict')
      } else {
        if (encode(merged) !== encode(this.local)) this.display(merged)
        this.local = merged
        this.base = frame
      }
    }
    await this.restoreFiles(signal)
    signal.throwIfAborted()
    this.save()
    if (this.dirty || this.local.attachments.some(row => !row.blobId && this.files.has(row))) this.schedule()
    else this.show('synced')
  }

  /**
   * Apply the user's conflict resolution against the conflicting Host revision.
   * @param choice - Keep either side, append the local document or append only its additions.
   * @returns A promise for restoration and saving, or immediate completion if the choice cannot be applied.
   */
  async resolve(choice: Choice): Promise<void> {
    const frame = this.conflict
    if (!frame || !this.controller || this.busy) return
    const remote = decode(frame.document)
    const extra = additions(decode(this.base.document), this.local)
    if (choice === 'addition' && !extra) return
    const doc = choice === 'remote' ? remote : choice === 'local' ? this.local : append(remote, choice === 'addition' && extra ? extra : this.local)
    const scope = this.scope
    this.sending = undefined
    if (scope && choice !== 'remote') {
      doc.attachments = doc.attachments.map(row => remote.attachments.some(item => item.key === row.key)
        ? row : this.files.fresh(scope, row))
    }
    this.display(doc)
    this.base = frame
    this.local = doc
    this.conflict = undefined
    await this.restoreFiles(this.controller.signal)
    this.save()
    await this.flush()
  }

  /**
   * Drop an attachment only if it still lacks a local file and the draft can be edited.
   * @param key - Stable key of the missing attachment.
   */
  removeMissing(key: string): void {
    if (this.busy || this.sending || this.conflict) return
    this.local = { ...this.local, attachments: this.local.attachments.filter(row => row.key !== key || this.files.has(row)) }
    this.save()
    this.schedule()
  }

  /** True only while both the live editor and its journal match the last confirmed revision. */
  get confirmedEditor(): boolean {
    const { version, document } = this.base
    if (!this.owner || !this.scope || this.legacy || this.stopped || this.storageError || this.recovered) return false
    if (version < 0 || this.latest?.version !== version || (this.streamed?.version ?? -1) > version
      || (this.unconfirmedWriteVersion ?? -1) >= version || this.conflict || this.sending || this.retrying) return false
    if (this.busy || this.queue || this.shell.adopting || this.applying || this.compositionTimer !== undefined
      || this.shell.snapshot.phase !== 'plain') return false
    if (this.hiddenImages.length || this.shell.snapshot.attachmentIds.length || this.local.attachments.length) return false
    // Compare both the journal and the live editor. An empty editor can be an unsaved deletion.
    return !this.dirty && encode({ ...this.local, draft: this.shell.draftSnapshot }) === document
  }

  /**
   * Leave an unchanged shared editor during suspension without granting submission authority.
   * @returns The strict save unless a confirmed revision still covers the entire editor.
   */
  async flushForNavigation(): Promise<void> {
    this.shell.cancelPendingSend()
    if (!this.controller && this.confirmedEditor) return
    await this.flush()
  }

  /** Re-enter the writer only after native upload settles. Edits and deletion can commit meanwhile. */
  private resumeAfterUpload(done: Promise<void>, key: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const existing = this.receipts.get(done)
    if (existing) return existing
    const wake = Promise.withResolvers<void>()
    const changed = () => {
      if (this.stopped || this.conflict || !this.local.attachments.some(row => row.key === key && !row.blobId)) wake.resolve()
    }
    const unsubscribe = this.view.subscribe(changed)
    const aborted = () => { wake.resolve() }
    signal.addEventListener('abort', aborted)
    changed()
    const next = Promise.race([done, wake.promise]).then(() => {
      unsubscribe()
      signal.removeEventListener('abort', aborted)
      this.receipts.delete(done)
      signal.throwIfAborted()
      if (this.stopped) throw new DraftPending('Draft closed')
      return this.flush()
    })
    this.receipts.set(done, next)
    return next
  }

  /**
   * Write pending revisions and attachment progress, or check local storage in legacy mode.
   * @returns A promise that rejects if the draft cannot be saved or remains incomplete.
   */
  async flush(): Promise<void> {
    const signal = this.controller?.signal
    if (!signal) throw new Error('Draft unavailable')
    await this.ready
    signal.throwIfAborted()
    if (this.legacy) {
      if (this.storageError || this.incomplete) throw new Error('Local draft incomplete')
      return
    }
    const waiting: { done: Promise<void>; key: string }[] = []
    await this.serial(async () => {
      signal.throwIfAborted()
      if (this.conflict || this.base.version < 0 || this.shell.editor.isComposing() || this.compositionTimer !== undefined
        || (this.sending && !this.retrying)) {
        throw new DraftPending('Draft not synchronized')
      }
      this.cancelSave()
      const write = async () => {
        while (this.dirty) {
          if (this.shell.editor.isComposing() || this.compositionTimer !== undefined) {
            this.schedule()
            throw new DraftPending('Draft not synchronized')
          }
          const doc = this.local
          const document = encode(doc)
          this.unconfirmedWriteVersion = this.base.version
          const result = await this.rpc.writeDraft({ sessionId: this.sessionId, ...this.files.identity, version: this.base.version,
            document, summary: doc.draft.text.trim().split('\n', 1)[0]?.slice(0, 120) ?? '', attachmentCount: doc.attachments.length }, signal)
          signal.throwIfAborted()
          if (!result.ok) return this.failure(result.error, signal)
          const frame = this.validate(result.value)
          if (frame.document !== document) {
            if (this.consumedCommand && !this.local.draft.text && !this.local.attachments.length) {
              this.local = decode(this.base.document)
              this.consumedCommand = false
            }
            await this.receive(frame, signal)
            throw new DraftPending('The draft was edited elsewhere')
          }
          this.latest = this.base = frame
          this.unconfirmedWriteVersion = undefined
          this.consumedCommand = false
          this.save()
        }
      }
      await write()
      for (const row of this.local.attachments) {
        if (row.blobId || !this.files.has(row)) continue
        const current = () => this.local.attachments.some(item => item.key === row.key)
          && (!this.streamed || this.streamed.version <= this.base.version
            || decode(this.streamed.document).attachments.some(item => item.key === row.key))
        const upload = await this.files.upload(row, signal, current, async (loaded) => {
          this.local = { ...this.local, attachments: this.local.attachments.map(item => item.key === row.key
            ? { ...item, loaded, blobId: loaded === item.size ? item.key : '' } : item) }
          this.save()
          await write()
          this.show('syncing')
        })
        if (upload) waiting.push({ done: upload.done, key: row.key })
      }
      if (this.scope) this.files.trim(this.scope, this.local.attachments)
      this.show('synced')
      if (waiting.length && !this.stopped) return
      if (this.incomplete || (this.sending && !this.retrying)) throw new DraftPending('Draft is pending')
    }).catch((error: unknown) => {
      if (!(error instanceof DraftPending)) this.saveFailed(signal, error, 'write')
      throw error
    })
    signal.throwIfAborted()
    if (waiting.length) await Promise.all(waiting.map(({ done, key }) => this.resumeAfterUpload(done, key, signal)))
  }

  /**
   * Move the complete active input into its workspace's Stash.
   * @param target - Authorized workspace and preset at invocation.
   */
  async stash(target: StashTarget): Promise<void> {
    if (!this.shell.snapshot.draft && !this.shell.snapshot.attachmentIds.length) throw new Error('Empty draft')
    await this.transfer(target, undefined, stashDraft)
  }

  /**
   * Restore a snapshot to this session while protecting any existing draft.
   * @param row - Selected Stash and original route.
   * @param keep - Apply without consuming the source.
   * @param target - Authorized destination at invocation.
   * @param signal - Cancels the operation until commit dispatch.
   * @param progress - Completed and total attachment counts.
   */
  async restoreStash(row: StashRow, keep: boolean, target: StashTarget, signal: AbortSignal,
    progress: (done: number, total: number) => void): Promise<void> {
    await this.transfer(target, signal, t => restoreDraft(t, row, keep, progress))
  }

  private async transfer(target: StashTarget, cancel: AbortSignal | undefined, run: (t: StashTransfer) => Promise<void>) {
    const authorization = this.controller?.signal
    const ctx = this.ctx
    if (!ctx || !authorization || this.transferring || this.legacy) throw new Error('Stash unavailable')
    const signal = cancel ? AbortSignal.any([cancel, authorization]) : authorization
    const { draftRev, attachmentIds } = this.shell.snapshot
    const checkEditor = () => {
      signal.throwIfAborted()
      const directory = ctx.get('stashDirectory')
      const current = directory?.target(this.sessionId)
      const state = this.shell.snapshot
      if (!directory?.current(target) || current?.key !== target.key || current.preset !== target.preset
        || this.legacy || this.stopped || this.busy || this.queue || this.conflict || this.sending || this.retrying
        || this.hiddenImages.length || this.shell.adopting || this.applying || this.compositionTimer !== undefined
        || draftRev !== state.draftRev || attachmentIds.length !== state.attachmentIds.length
        || attachmentIds.some((id, i) => id !== state.attachmentIds[i])) throw new DraftPending('Draft changed')
    }
    checkEditor()
    this.transferring = true
    try {
      await this.flush()
      const version = this.base.version
      const { scope } = this
      const draftGeneration = this.files.generation
      if (!scope || !draftGeneration) throw new DraftPending('Draft unavailable')
      const confirmed = this.local
      if (this.dirty || encode({ ...confirmed, draft: this.shell.draftSnapshot }) !== this.base.document
        || confirmed.attachments.length !== attachmentIds.length
        || this.files.ids(confirmed.attachments).some((id, i) => id !== attachmentIds[i])) {
        throw new DraftPending('Draft not synchronized')
      }
      const check = () => {
        checkEditor()
        if (this.local !== confirmed || this.incomplete || this.storageError || this.base.version !== version
          || this.latest?.version !== version || (this.streamed?.version ?? -1) > version
          || (this.unconfirmedWriteVersion ?? -1) >= version) {
          throw new DraftPending('Draft not synchronized')
        }
      }
      check()
      await run({ ctx, target, authorization, signal, sessionId: this.sessionId, version, scope, draftGeneration,
        check, commit: (send, copies) => this.serial(async () => {
          check()
          const { draft } = await send()
          authorization.throwIfAborted()
          if (!draft || draft.version <= version) throw new Error('Invalid Stash receipt')
          const frame = this.validate(draft)
          // An explicit replacement must not silently merge keystrokes entered while the RPC was pending.
          if (this.dirty && frame.document !== encode(this.local)) {
            this.latest = this.conflict = frame
            this.endManualRetry()
            this.failureKind = undefined
            this.save()
            this.show('conflict')
            return
          }
          if (copies?.size && !this.stopped && !this.busy) this.files.adoptCopies(decode(frame.document).attachments, copies)
          await this.receive(frame, authorization)
          if (!this.dirty && !this.conflict && this.base.version === frame.version) this.files.trim(scope, this.local.attachments)
        }) })
    } catch (error) {
      this.recoverStash(authorization)
      throw error
    } finally { this.transferring = false }
  }

  /**
   * Flush and verify the draft revision before handing it to the submission path.
   * @param mode - Requested delivery mode, which must match the original mode on retry.
   * @param target - Active turn captured before an image steer was serialized.
   * @returns Revision and outcome callbacks, or undefined for an authorized legacy binding.
   */
  async prepare(mode: 'queue' | 'steer', target?: SessionSeq): Promise<DraftDelivery | undefined> {
    const authorization = this.controller?.signal
    if (!authorization || this.checkingLegacy) throw new Error('Draft unavailable')
    await this.ready
    authorization.throwIfAborted()
    if (this.legacy && !this.blocked) return undefined
    await this.flush()
    authorization.throwIfAborted()
    const signal = this.controller?.signal
    const version = this.base.version
    const retry = this.retrying ? this.sending : undefined
    const turn = retry ? retry.turn : target
    this.retrying = false
    if (!signal || (this.latest?.version ?? -1) > version || !this.base.document || this.dirty || this.incomplete
      || (retry && (retry.version !== version || retry.mode !== mode))) throw new Error('Draft changed before submission')
    return {
      version, ...this.files.identity, ...(retry ? { requestId: retry.requestId } : {}), ...(turn === undefined ? {} : { turn }),
      begin: (requestId) => {
        signal.throwIfAborted()
        if (this.dirty || this.base.version !== version || this.latest?.version !== version) throw new Error('Draft changed before submission')
        this.endManualRetry()
        this.endAutoRetry()
        this.sending = { requestId, version, mode, ...(turn === undefined ? {} : { turn }) }
        this.save()
      },
      accepted: () => {
        if (signal.aborted || this.sending?.version !== version) return
        this.sending = undefined
        this.base = { version: version + 1, document: '' }
        this.local = decode('')
        if (this.scope) this.files.trim(this.scope, [])
        this.save()
        this.show('synced')
      },
      failed: (unknown) => {
        if (signal.aborted) return
        if (!unknown) this.sending = undefined
        this.save()
        this.show(unknown ? 'unknown' : 'error')
        this.resume()
      },
    }
  }

  private async refresh(signal: AbortSignal): Promise<void> {
    const reply = await this.rpc.readDraft({ sessionId: this.sessionId }, signal)
    signal.throwIfAborted()
    if (!reply.ok) return this.failure(reply.error, signal)
    await this.serial(() => {
      signal.throwIfAborted()
      return this.receive(this.validate(reply.value), signal)
    })
    signal.throwIfAborted()
  }

  /**
   * Recheck the Host before resubmitting an unchanged pending revision or flushing unsaved edits.
   * @returns A promise covering reconciliation and any flush, without waiting for a resubmitted prompt's receipt.
   */
  retry(): Promise<void> {
    if (this.manualRetry) return this.manualRetry.promise
    if (!this.controller && this.owner && !this.stopped && this.reconnectAllowed) {
      return this.startManualRetry(entry => this.reconnectAndFlush(entry))
    }
    const signal = this.controller?.signal
    if (!signal || this.busy) return Promise.resolve()
    if (this.legacy) return this.startManualRetry(() => this.retryLegacy(signal))
    if (this.sending) return this.retrySubmission(signal)
    return this.startManualRetry(entry => this.retryShared(entry, signal))
  }

  private startManualRetry(run: (entry: ManualRetry) => Promise<void>): Promise<void> {
    const prior = this.view.getSnapshot()
    if (this.failureKind === undefined && prior.failureKind !== undefined) this.failureKind = prior.failureKind
    const entry: ManualRetry = { promise: Promise.resolve() }
    this.manualRetry = entry
    this.endAutoRetry()
    this.show(this.legacy ? 'local' : 'syncing')
    const promise = run(entry).then(
      () => { this.settleManualRetry(entry) },
      (error: unknown) => { this.settleManualRetry(entry, error); throw error },
    )
    entry.promise = promise
    return promise
  }

  private settleManualRetry(entry: ManualRetry, error?: unknown): void {
    if (this.manualRetry !== entry) return
    this.manualRetry = undefined
    if (error === undefined) {
      const confirmed = !this.storageError && !this.conflict && !this.sending
        && (this.legacy ? !this.incomplete : !!this.controller && this.base.version >= 0 && !this.dirty && !this.incomplete)
      if (confirmed) {
        this.failureKind = undefined
        this.show(this.legacy ? 'local' : 'synced')
      } else if (this.failureKind !== undefined || this.conflict || this.sending || this.storageError) {
        this.show('error')
      } else if (this.legacy) this.show('local')
      else if (this.incomplete) this.show('uploading')
      else this.show('syncing')
      return
    }
    if (error instanceof DraftPending || (error instanceof Error && error.name === 'AbortError')) {
      if (this.failureKind !== undefined) this.show('error')
      else if (!this.legacy && this.dirty) this.show('syncing')
      else this.show('local')
      return
    }
    this.failureKind = 'other'
    this.show('error')
  }

  private async reconnectAndFlush(entry: ManualRetry): Promise<void> {
    this.connect()
    const ready = this.ready
    await ready
    if (this.manualRetry !== entry) return
    const signal = this.controller?.signal
    if (!signal) return
    signal.throwIfAborted()
    if (this.sending || this.conflict) return
    await this.flush()
  }

  private async retryLegacy(signal: AbortSignal): Promise<void> {
    this.save()
    await this.restoreFiles(signal)
    signal.throwIfAborted()
    this.show('local')
    await this.flush()
  }

  private async retryShared(entry: ManualRetry, signal: AbortSignal): Promise<void> {
    this.recovery.clear(false)
    try { await this.refresh(signal) } catch (error) { this.saveFailed(signal, error, 'read'); throw error }
    if (this.manualRetry !== entry) return
    signal.throwIfAborted()
    if (this.sending || this.conflict) return
    await this.flush()
  }

  private async retrySubmission(signal: AbortSignal): Promise<void> {
    this.recovery.clear(false)
    try { await this.refresh(signal) } catch (error) { this.saveFailed(signal, error, 'read'); throw error }
    if (this.sending && !this.dirty && !this.conflict && this.sending.version === this.base.version) {
      this.retrying = true
      this.shell.submit(this.sending.mode)
    } else if (!this.sending && !this.conflict) await this.flush()
  }
}
