import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionInputShell } from './facade.ts'
import type { DraftAttachmentId } from '../contract/input.ts'
import { SharedFiles, type AttachmentRegistry } from './shared-files.ts'
import { DraftRetry, temporaryDraftFailure } from './draft-retry.ts'
import { decode, encode, merge } from './shared-document.ts'
import type { Document, DraftFrame, DraftRemote, SharedFile } from './shared-document.ts'
import {
  DraftHistoryError, listDraftHistory, readDraftHistory, saveDraftHistory, saveDraftHistoryBatch,
  type DraftHistoryEntry, type DraftHistoryReason,
} from './draft-history.ts'
import {
  DraftResolutionError, createConflict, refreshConflictRemote, resolveConflict,
  type DraftResolutionChoice, type FrozenConflict,
} from './draft-resolution.ts'
import { readConversationDraft } from '../stores.ts'
import type { StashRow, StashTarget } from '../stash.ts'
import { recoverUnstash, restoreDraft, stashDraft, type StashTransfer } from './stash-transfer.ts'
import type { SteerRefusal, SteerUnavailableReason } from './conditional-steer.ts'

const SAVE_DELAY = 400
const MAX_SAVE_DELAY = 2000
const HISTORY_DEDUPE_WINDOW = 24 * 60 * 60 * 1000

function summaryOf(doc: Document): string {
  return doc.draft.text.trim().split('\n', 1)[0]?.slice(0, 120) ?? ''
}

// Explicit callers must still wait for a confirmed revision. Waiting is not a transport failure.
class DraftPending extends Error {}
// A Host response failed local draft validation rather than the read or write transport.
class InvalidDraft extends Error {}

interface Conflict {
  local: string
  remote: string
  sent: boolean
  addition?: string
  localFiles: string[]
  remoteFiles: string[]
  version?: number
}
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
  historyScope?: string
  historyError?: boolean
  historyLimit?: boolean
  resolving?: boolean
  localSaved?: boolean
  restorePending?: boolean
}
interface ResolutionState {
  readonly choice: DraftResolutionChoice | undefined
  readonly conflict: FrozenConflict | undefined
  readonly confirmEmpty: boolean
  readonly remoteVersion: number | undefined
  readonly remoteDocument: string | undefined
  readonly startDocument: string
  readonly created: DraftAttachmentId[]
  readonly owner: string | undefined
  readonly scope: string | undefined
  readonly generation: string | undefined
  readonly writer: string
  readonly controller: AbortController
  lastConfirmed: DraftFrame | undefined
}
interface HistoryCapture {
  readonly reason: DraftHistoryReason
  readonly document: string
  readonly rows: readonly SharedFile[]
  readonly version: number
  readonly copies?: ReadonlyMap<string, Blob>
}
interface ProtectionEntry {
  readonly reason: DraftHistoryReason
  readonly document: string
  readonly version: number
  readonly copies: ReadonlyMap<string, Blob>
}
interface Journal {
  modified: number
  version: number
  base: string
  document: string
  sending?: Pending
}
/** Verified relay route captured for one conditional steer; absent for local targets. */
export interface PromptRouteCapture {
  readonly remote: boolean
  readonly identity?: string
  readonly epoch?: string
}

function normalizedPromptRoute(value: unknown): PromptRouteCapture | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const route = value as { readonly remote?: unknown; readonly identity?: unknown; readonly epoch?: unknown }
  return {
    remote: route.remote === true,
    ...(typeof route.identity === 'string' ? { identity: route.identity } : {}),
    ...(typeof route.epoch === 'string' ? { epoch: route.epoch } : {}),
  }
}

function samePromptRoute(left: unknown, right: unknown): boolean {
  const a = normalizedPromptRoute(left)
  const b = normalizedPromptRoute(right)
  return a === undefined ? b === undefined
    : b !== undefined && a.remote === b.remote && a.identity === b.identity && a.epoch === b.epoch
}

interface Pending {
  requestId: SessionRequestId
  mode: 'queue' | 'steer'
  version: number
  turn?: SessionSeq
  route?: PromptRouteCapture
}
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
/** Original attachment keys retained from a disposed binding under the same draft identity. */
export interface SharedAttachmentBindings {
  readonly owner: string
  readonly scope: string
  readonly generation: string
  readonly keys: ReadonlyMap<DraftAttachmentId, string>
}
/** Binds one submission to a synchronized revision and records its request ID and outcome. */
export interface DraftDelivery {
  version: number
  turn?: SessionSeq
  draftGeneration?: string
  requestId?: SessionRequestId
  /** Verified relay route fenced for this conditional steer; absent for local and non-conditional sends. */
  route?: PromptRouteCapture
  begin(id: SessionRequestId): void
  accepted(): void
  failed(unknown: boolean, reason?: SteerUnavailableReason): void
}

/** A single writer for the lifetime of one native Session binding. Full snapshots
 * can skip versions. A new authorization must re-read the Host before resuming. */
export class SharedDraft {
  /** Observable synchronization status, viewer count and pending file or conflict details. */
  readonly view = createSnapshotStore<View>({ status: 'syncing', viewers: 0 })
  private local = decode('')
  private base: Pick<DraftFrame, 'version' | 'document'> = { version: -1, document: '' }
  private latest: DraftFrame | undefined
  private conflict: FrozenConflict | undefined
  private resolution: ResolutionState | undefined
  private historyError = false
  private historyLimit = false
  private restorePending = false
  private journalSaved: { scope: string; document: string } | undefined
  private historySaved: { scope: string; document: string } | undefined
  private historyLast: { scope: string; document: string; at: number } | undefined
  private historyQueue: Promise<void> = Promise.resolve()
  private lastStatus: View['status'] = 'syncing'
  private stashConfirm = false
  private scope: string | undefined
  private writer: string = randomUUID()
  private recovered: { key: string; raw: string } | undefined
  private owner: string | undefined
  private controller: AbortController | undefined
  private writing: Promise<void> = Promise.resolve()
  private serialActive = 0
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
  private reconciling = false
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
  private pendingBindings: SharedAttachmentBindings | undefined
  private handoffKeys: ReadonlyMap<DraftAttachmentId, string> | undefined
  /** Lifetime of the currently authorized draft connection, including native uploads. */
  get authorizationSignal(): AbortSignal | undefined { return this.controller?.signal }
  /** Whether this binding adopted a parked writer or validated Host document. */
  get opened(): boolean { return this.initialized || this.base.version >= 0 }
  /** Whether this binding was disposed and can no longer restore or release owned previews. */
  get closed(): boolean { return this.stopped }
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
  get hasContent(): boolean { return !!encode(this.local) || !!this.conflict?.remote.document }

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
      && !this.sending && !this.conflict && !this.resolution && !this.hiddenImages.length
      && (this.legacy || this.base.version >= 0)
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
    if (this.resolution) return 'transferring'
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
   * Capture the live attachment keys of a shared draft for its replacement binding.
   * @returns The draft identity and browser attachment keys, or undefined when none can be restored.
   */
  captureBindings(): SharedAttachmentBindings | undefined {
    if (this.stopped || this.legacy || this.owner === undefined || !this.scope || !this.files.generation
      || this.base.version < 0) return undefined
    const keys = new Map<DraftAttachmentId, string>()
    for (const row of this.local.attachments) {
      const [id] = this.files.ids([row])
      if (id) keys.set(id, row.key)
    }
    if (!keys.size) return undefined
    return { owner: this.owner, scope: this.scope, generation: this.files.generation, keys }
  }

  /**
   * Accept original attachment keys for the first Host read of this fresh binding.
   * @param bindings - Identity and keys captured from a disposed binding.
   * @returns Whether this binding will verify and restore them after the Host read.
   */
  holdBindings(bindings: SharedAttachmentBindings): boolean {
    if (this.stopped || this.legacy || !this.controller || this.owner === undefined || this.pendingBindings
      || this.initialized || this.base.version >= 0 || this.scope !== undefined || this.local.attachments.length) {
      return false
    }
    this.pendingBindings = bindings
    return true
  }

  /**
   * Hand bindings accepted by this binding to a replacement when it detaches before adoption.
   * @returns The retained bindings and their browser IDs, or undefined when none await adoption.
   */
  takePendingBindings(): SharedAttachmentBindings | undefined {
    if (this.stopped) return undefined
    const pending = this.pendingBindings
    if (pending) {
      this.pendingBindings = undefined
      return pending
    }
    if (!this.handoffKeys || this.owner === undefined || !this.scope || !this.files.generation) return undefined
    const keys = this.handoffKeys
    this.handoffKeys = undefined
    this.files.unstaged(keys.values())
    return { owner: this.owner, scope: this.scope, generation: this.files.generation, keys }
  }

  private adoptPendingBindings(frame: DraftFrame): void {
    const bindings = this.pendingBindings
    if (!bindings) return
    this.pendingBindings = undefined
    if (this.owner !== bindings.owner || this.scope !== bindings.scope || frame.generation !== bindings.generation) {
      this.files.release([...bindings.keys.keys()])
      return
    }
    this.files.restoreBindings(bindings.keys, true)
    this.handoffKeys = bindings.keys
  }

  private settleHandoff(): void {
    const keys = this.handoffKeys
    if (!keys) return
    this.handoffKeys = undefined
    this.files.dropUnadopted(keys, this.local.attachments)
  }

  private releasePendingBindings(): void {
    const bindings = this.pendingBindings
    this.pendingBindings = undefined
    this.handoffKeys = undefined
    if (bindings) this.files.release([...bindings.keys.keys()])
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
    // A legacy document cannot verify shared draft keys; only bindings-free local images stay in the composer.
    const dropped = this.handoffKeys !== undefined
    this.releasePendingBindings()
    if (dropped) this.files.clear()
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
    this.adoptPendingBindings(frame)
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
    this.captureDisconnect()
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
  suspend(): void { this.pause(true) }

  private pause(capture: boolean): void {
    if (capture) this.captureDisconnect()
    this.reconnectAllowed = false
    this.disconnect()
    this.recovery.clear()
    this.failureKind = undefined
    this.show('local')
  }

  private disconnect(): void {
    this.resolution = undefined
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
    this.captureRevoke()
    this.pause(false)
    clearTimeout(this.compositionTimer)
    this.compositionTimer = undefined
    this.scope = undefined
    this.owner = undefined
    this.hiddenImages = []
    this.recovered = this.streamed = undefined
    this.sending = undefined
    this.shell.clearSteerRefusal()
    this.legacy = false
    this.checkingLegacy = false
    this.downloading = false
    this.latest = undefined
    this.conflict = undefined
    this.resolution = undefined
    this.historyError = false
    this.historyLimit = false
    this.restorePending = false
    this.journalSaved = undefined
    this.historySaved = undefined
    this.historyLast = undefined
    this.unconfirmedWriteVersion = undefined
    this.local = decode('')
    this.base = { version: -1, document: '' }
    if (!this.shell.editingQueue) this.display(this.local)
    this.files.clear()
    this.releasePendingBindings()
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
      if (this.controller && !this.sending && !this.conflict && !this.resolution && (this.dirty || this.incomplete)) await this.flush()
    } catch { /* The journal already holds the unsynchronized content. */ }
    finally {
      this.suspend()
      this.files.clear()
      this.releasePendingBindings()
    }
  }

  /**
   * Retain temporarily hidden images when capturing composer changes.
   * @param ids - Parked image IDs, or an empty list when the images are restored.
   */
  hideImages(ids: readonly DraftAttachmentId[]): void { this.hiddenImages = ids }

  private serial(task: () => Promise<void>): Promise<void> {
    this.serialActive += 1
    const result = this.writing.then(task)
    this.writing = result.then(
      () => { this.serialActive -= 1 },
      () => { this.serialActive -= 1 },
    )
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

  private save(): boolean {
    if (!this.scope) return true
    try {
      const key = `${this.scope}.writer.${this.writer}`
      if (this.dirty || this.conflict || this.sending || this.local.attachments.some(row => !row.blobId && this.files.has(row))) {
        const record: Journal = { modified: Date.now(), version: this.base.version, base: this.base.document, document: encode(this.local),
          ...(this.sending ? { sending: this.sending } : {}) }
        localStorage.setItem(key, JSON.stringify(record))
        this.journalSaved = { scope: this.scope, document: record.document }
      } else {
        localStorage.removeItem(key)
        this.journalSaved = undefined
      }
      if (this.recovered && this.recovered.key !== key && localStorage.getItem(this.recovered.key) === this.recovered.raw) {
        localStorage.removeItem(this.recovered.key)
      }
      this.recovered = undefined
      if (!this.sessionId.startsWith('zr~')) localStorage.setItem(`dsh.draft-migrated.${this.sessionId}`, '1')
      this.storageError = false
      if (this.failureKind === 'storage' && this.manualRetry === undefined) this.failureKind = undefined
      return true
    } catch {
      this.storageFailed()
      return false
    }
  }

  private show(status: View['status']): void {
    this.lastStatus = status
    if (status === 'synced' && this.dirty) status = 'syncing'
    if (status === 'synced' && this.restorePending && !this.dirty && !this.incomplete && !this.conflict
      && !this.sending && !this.storageError && this.controller !== undefined) this.restorePending = false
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
    const flags = {
      ...(this.historyScopeValue !== undefined ? { historyScope: this.historyScopeValue } : {}),
      ...(this.historyError ? { historyError: true } : {}),
      ...(this.historyLimit ? { historyLimit: true } : {}),
      ...(this.resolution ? { resolving: true } : {}),
      ...(this.localSaved ? { localSaved: true } : {}),
      ...(this.restorePending ? { restorePending: true } : {}),
    }
    if (this.conflict) {
      const frozen = this.conflict
      const sent = (frozen.remote.frame.sentVersion ?? -1) >= Math.max(0, frozen.base.version)
      const local = decode(frozen.local.document)
      const remote = decode(frozen.remote.document)
      this.view.set({ status: 'conflict', viewers, reveal: this.reveal, conflict: {
        local: local.draft.text, remote: remote.draft.text, sent,
        localFiles: frozen.local.files.map(f => f.name), remoteFiles: frozen.remote.files.map(f => f.name),
        ...(frozen.additionText !== undefined ? { addition: frozen.additionText } : {}),
        version: frozen.remote.frame.version,
      }, ...flags })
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
      ...flags,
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
    if (!this.controller || this.conflict || this.resolution || this.sending || this.recovery.pending) return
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
    if (this.stopped || signal.aborted || this.sending || this.conflict || this.resolution || this.legacy) return
    this.cancelSave()
    this.recovery.schedule(() => {
      if (this.stopped || signal.aborted || this.sending || this.conflict || this.resolution) return
      if (this.busy) { this.deferSave(signal); return }
      const attempt = ++this.autoAttempt
      this.autoRetrying = true
      // Reconcile lost acknowledgements and concurrent edits before continuing. Never call submit here.
      void this.refresh(signal).then(() => {
        if (this.autoAttempt !== attempt) return
        if (signal.aborted || this.sending || this.conflict || this.resolution || this.busy) {
          this.endAutoRetry()
          if (!signal.aborted && !this.sending && !this.conflict && !this.resolution) this.deferSave(signal)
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
    this.journalSaved = undefined
    this.historySaved = undefined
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
    if (this.conflict) {
      if (frame.version > this.conflict.remote.frame.version) {
        refreshConflictRemote(this.conflict, frame)
        this.reveal += 1
      }
      this.show('conflict')
      return
    }
    if (this.sending && frame.sentVersion === this.sending.version) this.sending = undefined
    if (this.sending && frame.version > this.sending.version) {
      // A newer accepted revision cannot prove what happened to this particular input.
      this.enterConflict(frame)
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
    } else if (!this.dirty) {
      if (await this.replaceClean(frame, remote, signal) !== 'adopted') return
    } else if (frame.version !== this.base.version) {
      const sent = (frame.sentVersion ?? -1) >= Math.max(0, this.base.version)
      const merged = sent || (this.base.version < 0 && frame.document) ? undefined
        : merge(decode(this.base.document), this.local, remote)
      if (!merged) {
        this.enterConflict(frame)
        return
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
    this.settleHandoff()
  }

  private async replaceClean(frame: DraftFrame, remote: Document, signal: AbortSignal): Promise<'adopted' | 'conflict' | 'aborted'> {
    const previous = this.local
    const previousDocument = encode(previous)
    const previousContent = previous.draft.text !== '' || previous.attachments.length > 0
    const remoteContent = remote.draft.text !== '' || remote.attachments.length > 0
    const sent = (frame.sentVersion ?? -1) >= Math.max(0, this.base.version)
    if (previousContent && !remoteContent && !sent && !this.stashConfirm) {
      const copies = this.files.copies(previous.attachments)
      const placeholderOnly = previous.attachments.length > 0 && copies.size === 0 && previous.draft.text === ''
      if (!placeholderOnly) {
        let protectedOk = previous.attachments.every(row => copies.has(row.key))
        if (!protectedOk) {
          this.markHistoryError()
        } else if (this.scope) {
          try {
            await this.protectHistory(this.scope, [{
              reason: 'replace', document: previousDocument, version: this.base.version, copies,
            }])
          } catch {
            if (signal.aborted || this.controller?.signal !== signal || this.stopped) return 'aborted'
            protectedOk = false
          }
        } else {
          protectedOk = false
          this.markHistoryError()
        }
        if (signal.aborted || this.controller?.signal !== signal || this.stopped) return 'aborted'
        const currentDocument = encode(this.local)
        if (currentDocument !== previousDocument) {
          if (currentDocument === frame.document) {
            this.display(remote)
            this.local = remote
            this.base = frame
            return 'adopted'
          }
          this.enterConflict(frame)
          return 'conflict'
        }
        if (!protectedOk) {
          this.enterConflict(frame)
          return 'conflict'
        }
      }
    } else if (previousContent && remoteContent) {
      const copies = this.files.copies(previous.attachments)
      // A clean replacement is already confirmed on the Host; skip incomplete attachment snapshots
      // instead of reporting a backup failure for an intermediate remote frame.
      if (previous.attachments.every(row => copies.has(row.key))) {
        void this.captureHistory('replace', previousDocument, previous.attachments, this.base.version, copies).catch(() => {})
      }
    }
    this.display(remote)
    this.local = remote
    this.base = frame
    return 'adopted'
  }

  private enterConflict(frame: DraftFrame): void {
    this.latest = frame
    if (this.conflict) {
      if (frame.version > this.conflict.remote.frame.version) {
        refreshConflictRemote(this.conflict, frame)
        this.reveal += 1
        this.show('conflict')
      }
      return
    }
    const copies = this.files.copies(this.local.attachments)
    this.conflict = createConflict({
      base: { version: this.base.version, document: this.base.document },
      local: { document: encode(this.local), copies },
      remote: frame,
      owner: this.owner,
      scope: this.scope,
      generation: this.files.generation,
      writer: this.writer,
    })
    this.endManualRetry()
    this.endAutoRetry()
    this.failureKind = undefined
    this.save()
    const frozen = this.conflict
    void this.captureHistory('conflict', frozen.local.document, frozen.local.files, frozen.base.version,
      frozen.local.copies).catch(() => {})
    this.show('conflict')
  }

  /**
   * Apply the user's conflict resolution against the frozen conflicting Host revision.
   * @param choice - Keep either side, append the local document or append only its additions.
   * @param confirmEmpty - Whether the user confirmed replacing a non-empty Host version with an empty local draft.
   * @returns A promise that resolves after Host confirmation, attachment completion and local save.
   */
  async resolve(choice: DraftResolutionChoice, confirmEmpty = false): Promise<void> {
    const conflict = this.conflict
    const controller = this.controller
    if (!conflict) throw new DraftResolutionError('No draft conflict', 'conflict')
    if (this.resolution) throw new DraftResolutionError('Draft resolution in progress', 'busy')
    if (!controller || controller.signal.aborted || this.legacy) {
      throw new DraftResolutionError('Draft unavailable', 'unavailable')
    }
    if (this.busy) throw new DraftResolutionError('Draft busy', 'busy')
    if (conflict.owner !== this.owner || conflict.scope !== this.scope || conflict.generation !== this.files.generation
      || conflict.writer !== this.writer) throw new DraftResolutionError('Conflict identity changed', 'unavailable')
    resolveConflict(conflict, choice, confirmEmpty)
    const context: ResolutionState = {
      choice, conflict, confirmEmpty, remoteVersion: conflict.remote.frame.version,
      remoteDocument: conflict.remote.document, startDocument: encode(this.local), created: [],
      owner: this.owner, scope: this.scope,
      generation: this.files.generation, writer: this.writer, controller, lastConfirmed: undefined,
    }
    this.cancelSave()
    this.resolution = context
    this.show('conflict')
    try {
      await this.serial(async () => {
        this.assertResolution(context)
        await this.commitResolution(context)
      })
      if (this.controller !== controller || this.owner !== context.owner || this.scope !== context.scope) {
        throw new DraftResolutionError('Draft authorization changed', 'superseded')
      }
    } catch (error) {
      if (this.resolution === context) {
        this.resolution = undefined
        if (this.scope) {
          this.files.release(context.created)
          this.files.trim(this.scope, this.local.attachments)
        }
        this.settleResolutionFailure(context)
      }
      throw error
    }
  }

  private assertResolution(context: ResolutionState): void {
    if (this.stopped) throw new DraftResolutionError('Draft closed', 'unavailable')
    context.controller.signal.throwIfAborted()
    if (this.resolution !== context || this.controller !== context.controller || this.owner !== context.owner
      || this.scope !== context.scope || this.files.generation !== context.generation || this.writer !== context.writer
      || (context.conflict !== undefined && (this.conflict !== context.conflict
        || this.conflict.remote.frame.version !== context.remoteVersion
        || this.conflict.remote.document !== context.remoteDocument))) {
      throw new DraftResolutionError('Draft authorization changed', 'superseded')
    }
  }

  private assertInputUnchanged(context: ResolutionState): void {
    if (encode(this.local) !== context.startDocument) {
      throw new DraftResolutionError('Draft changed during resolution', 'changed')
    }
  }

  private settleResolutionFailure(context: ResolutionState): void {
    const conflict = context.conflict
    if (!conflict) return
    const confirmed = context.lastConfirmed
    if (confirmed && confirmed.version > conflict.remote.frame.version) {
      refreshConflictRemote(conflict, confirmed)
      this.reveal += 1
    }
    this.failureKind = undefined
    if (this.conflict === conflict) {
      this.save()
      this.show('conflict')
    }
  }

  private async commitResolution(context: ResolutionState): Promise<void> {
    const conflict = context.conflict
    const choice = context.choice
    const scope = context.scope
    const signal = context.controller.signal
    if (!conflict || !choice || !scope) throw new DraftResolutionError('Draft unavailable', 'unavailable')
    this.assertInputUnchanged(context)
    const target = resolveConflict(conflict, choice, context.confirmEmpty)
    const targetDocument = encode(target)
    const currentDocument = encode(this.local)
    const currentCopies = this.files.copies(this.local.attachments)
    const frozenLocalDocument = conflict.local.document
    const frozenRemoteDocument = conflict.remote.document
    const protect: HistoryCapture[] = []
    if (choice === 'remote') {
      if (frozenLocalDocument && frozenLocalDocument !== targetDocument) {
        protect.push({ reason: 'resolve', document: frozenLocalDocument, rows: conflict.local.files,
          version: conflict.base.version, copies: conflict.local.copies })
      }
    } else if (choice === 'local' && frozenRemoteDocument && frozenRemoteDocument !== targetDocument) {
      protect.push({ reason: 'resolve', document: frozenRemoteDocument, rows: conflict.remote.files,
        version: conflict.remote.frame.version })
    }
    if (currentDocument && currentDocument !== frozenLocalDocument && currentDocument !== targetDocument) {
      protect.push({ reason: 'resolve', document: currentDocument, rows: this.local.attachments,
        version: this.base.version, copies: currentCopies })
    }
    await this.protectVersions(protect, context, signal)
    this.assertResolution(context)
    this.assertInputUnchanged(context)
    const prepared = await this.prepareResolutionAttachments(context, target)
    this.assertResolution(context)
    this.assertInputUnchanged(context)
    const state: { document: Document; confirmed: DraftFrame } = {
      document: prepared, confirmed: conflict.remote.frame,
    }
    const identity = this.files.identity
    const summary = summaryOf(prepared)
    if (choice === 'remote' || encode(prepared) === frozenRemoteDocument) {
      // The chosen document already matches Host intent: revalidate without creating a revision.
      const reply = await this.rpc.readDraft({ sessionId: this.sessionId }, signal)
      this.assertResolution(context)
      if (!reply.ok) this.failure(reply.error, signal)
      const frame = this.validate(reply.value)
      context.lastConfirmed = frame
      if (frame.document !== encode(prepared)) throw new DraftResolutionError('Remote draft changed', 'superseded')
      state.confirmed = frame
      this.assertInputUnchanged(context)
    } else {
      const result = await this.rpc.writeDraft({ sessionId: this.sessionId, ...identity,
        version: conflict.remote.frame.version, document: encode(prepared), summary,
        attachmentCount: prepared.attachments.length }, signal)
      this.assertResolution(context)
      if (!result.ok) this.failure(result.error, signal)
      const frame = this.validate(result.value)
      context.lastConfirmed = frame
      if (frame.document !== encode(prepared)) throw new DraftResolutionError('Remote draft changed', 'superseded')
      state.confirmed = frame
      this.assertInputUnchanged(context)
    }
    for (let index = 0; index < state.document.attachments.length; index += 1) {
      await this.uploadResolutionRow(context, state, index, signal)
      this.assertResolution(context)
      this.assertInputUnchanged(context)
    }
    this.assertInputUnchanged(context)
    if (state.confirmed.document !== encode(state.document)) {
      context.lastConfirmed = state.confirmed
      throw new DraftResolutionError('Draft confirmation mismatch', 'superseded')
    }
    const before = {
      local: this.local,
      base: this.base,
      sending: this.sending,
      unconfirmed: this.unconfirmedWriteVersion,
      consumed: this.consumedCommand,
    }
    this.local = state.document
    this.base = state.confirmed
    if (!this.latest || state.confirmed.version >= this.latest.version) this.latest = state.confirmed
    this.conflict = undefined
    this.sending = undefined
    this.unconfirmedWriteVersion = undefined
    this.consumedCommand = false
    this.failureKind = undefined
    this.endManualRetry()
    this.endAutoRetry()
    if (!this.save()) {
      this.local = before.local
      this.base = before.base
      this.sending = before.sending
      this.unconfirmedWriteVersion = before.unconfirmed
      this.consumedCommand = before.consumed
      this.conflict = conflict
      throw new DraftResolutionError('Draft local save failed', 'unavailable')
    }
    this.resolution = undefined
    this.display(state.document)
    this.files.trim(scope, state.document.attachments)
    this.handoffKeys = undefined
    if (this.historyLimit) this.historyLimit = false
    this.show('synced')
  }

  private async protectVersions(entries: readonly HistoryCapture[], context: ResolutionState,
    signal: AbortSignal): Promise<void> {
    const scope = context.scope
    if (!scope) return
    const prepared: ProtectionEntry[] = []
    for (const entry of entries) {
      if (!entry.document) continue
      const available = entry.copies
      let copies: ReadonlyMap<string, Blob>
      if (available !== undefined && entry.rows.every(row => available.has(row.key))) {
        copies = available
      } else {
        await this.ensureProtectionFiles(entry.rows, context, signal)
        const live = this.files.copies(entry.rows)
        const combined = new Map<string, Blob>(available ?? [])
        for (const [key, blob] of live) combined.set(key, blob)
        copies = await this.completeHistoryCopies(scope, entry.document, entry.rows, combined, context, signal) ?? live
      }
      const missing = entry.rows.filter(row => !copies.has(row.key))
      if (missing.length) {
        this.markHistoryError()
        throw new DraftResolutionError('Missing attachment copy', 'missing')
      }
      prepared.push({ reason: entry.reason, document: entry.document, version: entry.version, copies })
    }
    if (prepared.length === 0) return
    await this.protectHistory(scope, prepared)
    this.assertResolution(context)
  }

  private async completeHistoryCopies(scope: string, document: string, rows: readonly SharedFile[],
    available: ReadonlyMap<string, Blob>, context?: ResolutionState, signal?: AbortSignal): Promise<Map<string, Blob> | undefined> {
    const check = (): void => {
      signal?.throwIfAborted()
      if (!context) return
      this.assertResolution(context)
      this.assertInputUnchanged(context)
    }
    check()
    const complete = new Map<string, Blob>()
    for (const row of rows) {
      const blob = available.get(row.key)
      if (blob !== undefined && blob.size === row.size) complete.set(row.key, blob)
    }
    if (complete.size === rows.length) return complete
    const entries = await listDraftHistory(scope)
    check()
    for (const entry of entries) {
      if (entry.document !== document || entry.missingImageCount !== undefined) continue
      let stored: Awaited<ReturnType<typeof readDraftHistory>>
      try {
        stored = await readDraftHistory(scope, entry.id)
      } catch (error) {
        if (error instanceof DraftHistoryError && (error.code === 'incomplete' || error.code === 'integrity')) continue
        throw error
      }
      check()
      if (!stored || stored.entry.document !== document) continue
      const candidate = new Map(complete)
      for (const row of rows) {
        if (candidate.get(row.key)?.size === row.size) continue
        const blob = stored.copies.get(row.key)
        if (!blob || blob.size !== row.size) {
          candidate.clear()
          break
        }
        candidate.set(row.key, blob)
      }
      if (candidate.size === rows.length) return candidate
    }
    return undefined
  }

  private async ensureProtectionFiles(rows: readonly SharedFile[], context: ResolutionState, signal: AbortSignal): Promise<void> {
    const scope = context.scope
    if (!scope) return
    for (const row of rows) {
      if (this.files.has(row) || !row.blobId) continue
      try {
        await this.files.restore(scope, row, signal, () => true)
      } catch (error) {
        throw new DraftResolutionError('Missing attachment', 'missing', { cause: error })
      }
      this.assertResolution(context)
    }
  }

  private async prepareResolutionAttachments(context: ResolutionState, target: Document): Promise<Document> {
    const scope = context.scope
    const signal = context.controller.signal
    if (!scope) throw new DraftResolutionError('Draft unavailable', 'unavailable')
    const remoteKeys = new Set(context.conflict?.remote.files.map(row => row.key) ?? [])
    const frozenCopies = context.conflict?.local.copies
    const rows: SharedFile[] = []
    for (const row of target.attachments) {
      if (context.choice === 'remote' || remoteKeys.has(row.key)) {
        if (!this.files.has(row) && row.blobId) {
          try {
            await this.files.restore(scope, row, signal, () => true)
          } catch (error) {
            throw new DraftResolutionError('Missing attachment', 'missing', { cause: error })
          }
          this.assertResolution(context)
          this.assertInputUnchanged(context)
        }
        if (!this.files.has(row)) {
          if (!row.blobId) throw new DraftResolutionError('Attachment pending', 'pending')
          throw new DraftResolutionError('Missing attachment', 'missing')
        }
        rows.push(row)
      } else {
        if (!this.files.has(row)) {
          const frozen = frozenCopies?.get(row.key)
          if (frozen && frozen.size === row.size) {
            const temporary: SharedFile = { ...row, blobId: row.key, loaded: row.size }
            this.files.adoptCopies([temporary], new Map([[row.key, frozen]]))
            if (this.files.has(temporary)) {
              for (const id of this.files.ids([temporary])) context.created.push(id)
            }
          } else if (row.blobId) {
            try {
              await this.files.restore(scope, row, signal, () => true)
            } catch (error) {
              throw new DraftResolutionError('Missing attachment', 'missing', { cause: error })
            }
            this.assertResolution(context)
            this.assertInputUnchanged(context)
          }
        }
        if (!this.files.has(row)) throw new DraftResolutionError('Missing attachment', 'missing')
        rows.push(this.files.fresh(scope, row))
      }
    }
    return { ...target, attachments: rows }
  }

  private async uploadResolutionRow(context: ResolutionState, state: { document: Document; confirmed: DraftFrame },
    index: number, signal: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const row = state.document.attachments[index]
      if (!row || row.blobId) return
      this.assertResolution(context)
      this.assertInputUnchanged(context)
      if (!this.files.has(row)) throw new DraftResolutionError('Missing attachment', 'missing')
      const upload = await this.files.upload(row, signal, () => true, async (loaded) => {
        this.assertResolution(context)
        this.assertInputUnchanged(context)
        const rows = state.document.attachments.map((item, i) => i === index
          ? { ...item, loaded, blobId: loaded === item.size ? item.key : '' } : item)
        const next = encode({ ...state.document, attachments: rows })
        const reply = await this.rpc.writeDraft({
          sessionId: this.sessionId, ...this.files.identity, version: state.confirmed.version,
          document: next, summary: summaryOf(state.document), attachmentCount: rows.length,
        }, signal)
        this.assertResolution(context)
        if (!reply.ok) this.failure(reply.error, signal)
        const host = this.validate(reply.value)
        context.lastConfirmed = host
        if (host.document !== next) throw new DraftResolutionError('Remote draft changed', 'superseded')
        state.confirmed = host
        state.document = { ...state.document, attachments: rows }
        this.assertInputUnchanged(context)
      })
      if (!upload) {
        const updated = state.document.attachments[index]
        if (!updated?.blobId || !this.files.has(updated)) {
          throw new DraftResolutionError('Attachment upload incomplete', 'pending')
        }
        return
      }
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => {
          try {
            signal.throwIfAborted()
          } catch (error) {
            reject(error instanceof Error ? error : new DraftResolutionError('Draft unavailable', 'unavailable', { cause: error }))
          }
        }
        if (signal.aborted) { abort(); return }
        signal.addEventListener('abort', abort, { once: true })
        upload.done.then(
          () => { signal.removeEventListener('abort', abort); resolve() },
          (error: unknown) => {
            signal.removeEventListener('abort', abort)
            reject(error instanceof Error ? error : new DraftResolutionError('Draft upload failed', 'unavailable', { cause: error }))
          },
        )
      })
      this.assertResolution(context)
      this.assertInputUnchanged(context)
    }
    const updated = state.document.attachments[index]
    if (!updated?.blobId || !this.files.has(updated)) {
      throw new DraftResolutionError('Attachment upload incomplete', 'pending')
    }
  }

  private get historyScopeValue(): string | undefined {
    return this.scope !== undefined && this.owner !== undefined && !this.legacy && this.controller !== undefined
      ? this.scope : undefined
  }

  private get localSaved(): boolean {
    const scope = this.scope
    const document = encode(this.local)
    if (!scope || !document || this.storageError) return false
    if (this.local.attachments.length === 0 && this.journalSaved?.scope === scope && this.journalSaved.document === document) {
      return true
    }
    return this.historySaved?.scope === scope && this.historySaved.document === document
  }

  private republish(): void { this.show(this.lastStatus) }

  private writeHistory(scope: string, reason: DraftHistoryReason, document: string, version: number,
    copies: ReadonlyMap<string, Blob>): Promise<void> {
    if (!document) return Promise.resolve()
    const run = this.historyQueue.then(() => this.persistHistory(scope, reason, document, version, copies))
    this.historyQueue = run.then(() => {}, () => {})
    return run
  }

  private async persistHistory(scope: string, reason: DraftHistoryReason, document: string, version: number,
    copies: ReadonlyMap<string, Blob>): Promise<void> {
    const last = this.historyLast
    if (last?.scope === scope && last.document === document && Date.now() - last.at < HISTORY_DEDUPE_WINDOW) return
    try {
      const rows = decode(document).attachments
      let complete = copies
      if (rows.some((row) => {
        const blob = copies.get(row.key)
        return blob === undefined || blob.size !== row.size
      })) {
        complete = await this.completeHistoryCopies(scope, document, rows, copies) ?? copies
      }
      await saveDraftHistory(scope, { reason, document, version, writer: this.writer }, complete)
      this.noteHistorySaved(scope, [document])
    } catch (error) {
      this.noteHistoryFailure(scope, error)
      throw error
    }
  }

  private protectHistory(scope: string, entries: readonly ProtectionEntry[]): Promise<void> {
    const prepared = entries.filter(entry => entry.document !== '')
    if (prepared.length === 0) return Promise.resolve()
    const run = this.historyQueue.then(() => this.persistProtection(scope, prepared))
    this.historyQueue = run.then(() => {}, () => {})
    return run
  }

  private async persistProtection(scope: string, entries: readonly ProtectionEntry[]): Promise<void> {
    try {
      if (entries.length === 1) {
        const [single] = entries
        if (single) {
          await saveDraftHistory(scope, {
            reason: single.reason, document: single.document, version: single.version, writer: this.writer,
          }, single.copies)
        }
      } else {
        await saveDraftHistoryBatch(scope, entries.map(entry => ({
          entry: { reason: entry.reason, document: entry.document, version: entry.version, writer: this.writer },
          copies: entry.copies,
        })))
      }
      this.noteHistorySaved(scope, entries.map(entry => entry.document))
    } catch (error) {
      this.noteHistoryFailure(scope, error)
      throw error
    }
  }

  private noteHistorySaved(scope: string, documents: readonly string[]): void {
    if (this.scope !== scope) return
    const last = documents[documents.length - 1]
    if (last === undefined) return
    const current = encode(this.local)
    const chosen = documents.includes(current) ? current : last
    const changed = this.historySaved?.scope !== scope || this.historySaved.document !== chosen
    this.historySaved = { scope, document: chosen }
    this.historyLast = { scope, document: last, at: Date.now() }
    const cleared = this.historyError || this.historyLimit
    this.historyError = false
    this.historyLimit = false
    if (changed || cleared) this.republish()
  }

  private noteHistoryFailure(scope: string, error: unknown): void {
    if (this.scope !== scope) return
    this.historySaved = undefined
    if (error instanceof DraftHistoryError && error.code === 'limit') {
      this.historyLimit = true
      this.historyError = false
    } else {
      this.historyError = true
      this.historyLimit = false
    }
    this.republish()
  }

  private markHistoryError(): void {
    this.historySaved = undefined
    this.historyError = true
    this.historyLimit = false
    this.republish()
  }

  private captureHistory(reason: DraftHistoryReason, document: string, rows: readonly SharedFile[], version: number,
    copies?: ReadonlyMap<string, Blob>): Promise<void> {
    const scope = this.scope
    if (this.historyScopeValue === undefined || !document || !scope) return Promise.resolve()
    return this.writeHistory(scope, reason, document, version, copies ?? this.files.copies(rows))
  }

  private signalAborted(signal: AbortSignal): boolean { return signal.aborted }

  private captureDisconnect(): void {
    const scope = this.scope
    if (!scope || this.legacy || this.owner === undefined) return
    const document = encode(this.local)
    if (!document) return
    if (!this.dirty && !this.conflict && !this.sending && !this.incomplete) return
    const copies = this.files.copies(this.local.attachments)
    void this.writeHistory(scope, 'disconnect', document, this.base.version, copies).catch(() => {})
  }

  private captureRevoke(): void {
    const scope = this.scope
    if (!scope || this.legacy || this.owner === undefined) return
    const document = encode(this.local)
    if (!document) return
    const copies = this.files.copies(this.local.attachments)
    void this.writeHistory(scope, 'revoke', document, this.base.version, copies).catch(() => {})
  }

  private recordHistoryFailure(context: ResolutionState, error: unknown): void {
    const scope = context.scope
    if (!scope || this.scope !== scope || this.controller !== context.controller) return
    if (error instanceof DraftHistoryError && error.code === 'incomplete') return
    this.markHistoryError()
  }

  /**
   * List locally stored snapshots for the currently authorized draft scope.
   * @returns Retained snapshots newest first, with missing attachment counts when bytes are incomplete.
   */
  async listHistory(): Promise<DraftHistoryEntry[]> {
    const controller = this.controller
    const scope = this.scope
    if (!controller || controller.signal.aborted || !scope || this.legacy) {
      throw new DraftResolutionError('History unavailable', 'unavailable')
    }
    try {
      await this.historyQueue
      if (this.controller !== controller || this.scope !== scope || this.signalAborted(controller.signal)) {
        throw new DraftResolutionError('Draft authorization changed', 'unavailable')
      }
      const entries = await listDraftHistory(scope)
      if (this.controller !== controller || this.scope !== scope || this.signalAborted(controller.signal)) {
        throw new DraftResolutionError('Draft authorization changed', 'unavailable')
      }
      if (this.historyError) {
        this.historyError = false
        this.republish()
      }
      return entries
    } catch (error) {
      if (error instanceof DraftResolutionError) throw error
      if (this.controller === controller && this.scope === scope) {
        this.markHistoryError()
      }
      throw error
    }
  }

  /**
   * Restore a locally stored snapshot as a new local edit after protecting the selected history and current input.
   * Rejects with a `DraftResolutionError` whose reason is `applied-unsynced` when the restored draft was adopted
   * locally but synchronization could not be confirmed.
   * @param id - Snapshot identifier returned by listHistory.
   * @returns A promise that resolves after the current input is protected, the restored draft is adopted, and sync is confirmed.
   */
  async restoreHistory(id: string): Promise<void> {
    const controller = this.controller
    const scope = this.scope
    if (!controller || controller.signal.aborted || !scope || this.legacy) {
      throw new DraftResolutionError('History unavailable', 'unavailable')
    }
    if (this.base.version < 0) throw new DraftResolutionError('Draft unavailable', 'unavailable')
    if (this.conflict) throw new DraftResolutionError('Draft conflict pending', 'conflict')
    if (this.resolution) throw new DraftResolutionError('Draft resolution in progress', 'busy')
    if (this.sending) throw new DraftResolutionError('Draft send pending', 'busy')
    if (this.transferring) throw new DraftResolutionError('Draft transferring', 'busy')
    if (this.busy) throw new DraftResolutionError('Draft busy', 'busy')
    const context: ResolutionState = {
      choice: undefined, conflict: undefined, confirmEmpty: false, remoteVersion: undefined, remoteDocument: undefined,
      startDocument: encode(this.local), created: [], owner: this.owner, scope, generation: this.files.generation,
      writer: this.writer, controller, lastConfirmed: undefined,
    }
    const previousStatus = this.lastStatus
    this.cancelSave()
    this.resolution = context
    this.show('syncing')
    try {
      await this.serial(async () => {
        this.assertResolution(context)
        let record
        try {
          record = await readDraftHistory(scope, id)
        } catch (error) {
          this.recordHistoryFailure(context, error)
          throw error
        }
        this.assertResolution(context)
        this.assertInputUnchanged(context)
        if (!record) throw new DraftResolutionError('History entry unavailable', 'missing')
        const doc = decode(record.entry.document)
        for (const row of doc.attachments) {
          const blob = record.copies.get(row.key)
          if (!blob || blob.size !== row.size) {
            throw new DraftResolutionError('Missing attachment', 'missing')
          }
        }
        const currentDocument = context.startDocument
        const protect: HistoryCapture[] = [{
          reason: 'restore', document: record.entry.document, rows: doc.attachments,
          version: record.entry.version, copies: record.copies,
        }]
        if (currentDocument) {
          const copies = this.files.copies(this.local.attachments)
          protect.push({ reason: 'restore', document: currentDocument, rows: this.local.attachments,
            version: this.base.version, copies })
        }
        await this.protectVersions(protect, context, controller.signal)
        this.assertResolution(context)
        this.assertInputUnchanged(context)
        const tempRows: SharedFile[] = []
        const tempCopies = new Map<string, Blob>()
        for (const row of doc.attachments) {
          const blob = record.copies.get(row.key)
          if (!blob || blob.size !== row.size) throw new DraftResolutionError('Missing attachment', 'missing')
          const tempKey = randomUUID()
          tempRows.push({ ...row, key: tempKey, blobId: tempKey, loaded: row.size })
          tempCopies.set(tempKey, blob)
        }
        const staged: SharedFile[] = []
        try {
          this.files.adoptCopies(tempRows, tempCopies)
          for (const row of tempRows) {
            if (!this.files.has(row)) throw new DraftResolutionError('Cannot restore attachment', 'missing')
            staged.push(this.files.fresh(scope, row))
          }
          if (staged.some(row => !this.files.has(row))) {
            throw new DraftResolutionError('Cannot restore attachments', 'missing')
          }
        } catch (error) {
          this.files.release([...new Set(this.files.ids([...tempRows, ...staged]))])
          this.files.trim(scope, this.local.attachments)
          throw error
        }
        const nextDoc: Document = { ...doc, attachments: staged }
        const beforeLocal = this.local
        this.local = nextDoc
        if (!this.save()) {
          this.local = beforeLocal
          this.files.release(this.files.ids(staged))
          this.files.trim(scope, beforeLocal.attachments)
          throw new DraftResolutionError('Draft local save failed', 'unavailable')
        }
        this.display(nextDoc)
        this.files.trim(scope, staged)
      })
    } catch (error) {
      if (this.resolution === context) {
        this.resolution = undefined
        this.show(previousStatus)
      }
      throw error
    }
    if (this.resolution !== context) throw new DraftResolutionError('Draft authorization changed', 'superseded')
    this.resolution = undefined
    this.restorePending = true
    this.show(this.controller ? 'syncing' : 'local')
    try {
      await this.flush()
    } catch (error) {
      if (this.scope === scope && this.controller === controller) {
        this.restorePending = true
        this.republish()
      }
      if (error instanceof DraftResolutionError && error.reason === 'applied-unsynced') throw error
      throw new DraftResolutionError('Draft restored locally but not synchronized', 'applied-unsynced', { cause: error })
    }
    if (this.historyLimit) {
      this.historyLimit = false
      this.republish()
    }
  }

  /**
   * Drop an attachment only if it still lacks a local file and the draft can be edited.
   * @param key - Stable key of the missing attachment.
   */
  removeMissing(key: string): void {
    if (this.busy || this.sending || this.conflict || this.resolution) return
    this.local = { ...this.local, attachments: this.local.attachments.filter(row => row.key !== key || this.files.has(row)) }
    this.save()
    this.schedule()
  }

  /** True only while both the live editor and its journal match the last confirmed revision. */
  get confirmedEditor(): boolean {
    const { version, document } = this.base
    if (!this.owner || !this.scope || this.legacy || this.stopped || this.storageError || this.recovered) return false
    if (version < 0 || this.latest?.version !== version || (this.streamed?.version ?? -1) > version
      || (this.unconfirmedWriteVersion ?? -1) >= version || this.conflict || this.resolution || this.sending
      || this.retrying) return false
    if (this.busy || this.queue || this.shell.adopting || this.applying || this.compositionTimer !== undefined
      || this.shell.snapshot.phase !== 'plain') return false
    if (this.hiddenImages.length || this.shell.snapshot.attachmentIds.length || this.local.attachments.length) return false
    // Compare both the journal and the live editor. An empty editor can be an unsaved deletion.
    return !this.dirty && encode({ ...this.local, draft: this.shell.draftSnapshot }) === document
  }

  /**
   * Leave an unchanged shared editor during suspension, or a stable unknown submission whose
   * confirmed revision, attachments and request journal are complete, without granting submission authority.
   * @returns The strict save unless a confirmed revision covers the entire editor or the unknown request is fully persisted.
   */
  async flushForNavigation(): Promise<void> {
    this.shell.cancelPendingSend()
    if (!this.controller && this.confirmedEditor) return
    if (this.canLeaveUnknown()) return
    if (this.controller && this.submitting) throw new DraftPending('Draft not synchronized')
    await this.flush()
    if (this.submitting) throw new DraftPending('Draft not synchronized')
  }

  private get submitting(): boolean {
    const phase = this.shell.snapshot.phase
    return this.retrying || this.reconciling || this.shell.snapshot.sendingAttempt !== undefined
      || phase === 'adjudicating' || phase === 'submitting' || phase === 'sending'
      || this.shell.snapshot.waitingForAttachments === true
  }

  /**
   * Whether a stable unknown submission can be left without writing.
   * The confirmed revision must still hold the complete local document and persisted request.
   */
  private canLeaveUnknown(): boolean {
    const sending = this.sending
    const controller = this.controller
    if (!sending || this.retrying || !controller || controller.signal.aborted || this.legacy || this.stopped) return false
    if (this.owner === undefined || !this.scope || !this.files.generation || this.checkingLegacy) return false
    if (this.storageError || this.recovered || this.conflict || this.resolution || this.transferring) return false
    if (this.manualRetry !== undefined || this.reconciling || this.autoRetrying || this.recovery.pending
      || this.admission.pending) return false
    if (this.busy || this.queue || this.applying || this.shell.adopting || this.compositionTimer !== undefined) return false
    if (this.downloading || this.incomplete || this.receipts.size > 0 || this.serialActive > 0) return false
    if (this.hiddenImages.length > 0 || this.shell.snapshot.waitingForAttachments) return false
    const version = this.base.version
    const document = encode(this.local)
    if (version < 0 || sending.version !== version || !document || this.dirty || this.base.document !== document) return false
    if (this.latest?.version !== version || this.latest.document !== document
      || this.latest.generation !== this.files.generation) return false
    if ((this.streamed?.version ?? -1) > version || (this.unconfirmedWriteVersion ?? -1) >= version) return false
    if (this.view.getSnapshot().status !== 'unknown') return false
    const attachmentIds = this.shell.snapshot.attachmentIds
    const attachments = this.local.attachments
    if (attachments.length !== attachmentIds.length) return false
    if (this.files.ids(attachments).some((id, index) => id !== attachmentIds[index])) return false
    if (attachments.some(row => !row.blobId || row.loaded !== row.size)) return false
    if (encode({ ...this.local, draft: this.shell.draftSnapshot }) !== document) return false
    return this.persistedUnknown(sending)
  }

  private persistedUnknown(sending: Pending): boolean {
    const scope = this.scope
    if (!scope) return false
    let raw: string | null
    try {
      raw = localStorage.getItem(`${scope}.writer.${this.writer}`)
    } catch (error) {
      this.storageFailed()
      throw error
    }
    if (!raw) return false
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { return false }
    if (parsed === null || typeof parsed !== 'object') return false
    const record = parsed as Partial<Journal>
    if (record.version !== this.base.version || record.base !== this.base.document
      || record.document !== encode(this.local)) return false
    const stored: unknown = record.sending
    if (stored === null || typeof stored !== 'object') return false
    const pending = stored as Partial<Pending>
    return pending.requestId === sending.requestId && pending.mode === sending.mode
      && pending.version === sending.version && pending.turn === sending.turn
      && samePromptRoute(pending.route, sending.route)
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
    if (this.resolution) throw new DraftPending('Draft conflict resolution in progress')
    await this.ready
    signal.throwIfAborted()
    if (this.legacy) {
      if (this.storageError || this.incomplete) throw new Error('Local draft incomplete')
      return
    }
    const waiting: { done: Promise<void>; key: string }[] = []
    await this.serial(async () => {
      signal.throwIfAborted()
      if (this.resolution) throw new DraftPending('Draft conflict resolution in progress')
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
   * @param cancel - Optional cancellation until commit dispatch.
   */
  async stash(target: StashTarget, cancel?: AbortSignal): Promise<void> {
    if (!this.shell.snapshot.draft && !this.shell.snapshot.attachmentIds.length) throw new Error('Empty draft')
    await this.transfer(target, cancel, stashDraft)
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
          signal.throwIfAborted()
          check()
          const { draft } = await send()
          authorization.throwIfAborted()
          if (!draft || draft.version <= version) throw new Error('Invalid Stash receipt')
          const frame = this.validate(draft)
          // An explicit replacement must not silently merge keystrokes entered while the RPC was pending.
          if (this.dirty && frame.document !== encode(this.local)) {
            this.enterConflict(frame)
            return
          }
          if (copies?.size && !this.stopped && !this.busy) this.files.adoptCopies(decode(frame.document).attachments, copies)
          this.stashConfirm = true
          try {
            await this.receive(frame, authorization)
          } finally {
            this.stashConfirm = false
          }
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
   * @param route - Verified relay route captured at the submission gesture, or undefined when not shared.
   * @returns Revision and outcome callbacks, or undefined for an authorized legacy binding.
   */
  async prepare(mode: 'queue' | 'steer', target?: SessionSeq, route?: PromptRouteCapture): Promise<DraftDelivery | undefined> {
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
    // A retry keeps its original route. The current authorized target decides
    // whether it is remote, so a legacy or malformed record can never turn a
    // remote retry into a local send that skips verification.
    const storedRoute = retry === undefined ? undefined : normalizedPromptRoute(retry.route)
    const fencedRoute = retry === undefined
      ? route
      : route?.remote === true
        ? storedRoute?.remote === true ? storedRoute : { remote: true }
        : storedRoute?.remote === true ? storedRoute : route
    const remoteRoute = fencedRoute?.remote === true ? fencedRoute : undefined
    this.retrying = false
    if (!signal || (this.latest?.version ?? -1) > version || !this.base.document || this.dirty || this.incomplete
      || (retry && (retry.version !== version || retry.mode !== mode))) throw new Error('Draft changed before submission')
    const refusalFor = (reason: SteerUnavailableReason): SteerRefusal => {
      const route = this.shell.steerRoute
      return {
        reason,
        ...(route.identity === undefined ? {} : { identity: route.identity }),
        ...(route.epoch === undefined ? {} : { epoch: route.epoch }),
        ...(turn === undefined ? {} : { turn }),
        attachments: [...this.shell.snapshot.attachmentIds],
      }
    }
    return {
      version, ...this.files.identity, ...(retry ? { requestId: retry.requestId } : {}), ...(turn === undefined ? {} : { turn }),
      ...(remoteRoute === undefined ? {} : { route: remoteRoute }),
      begin: (requestId) => {
        signal.throwIfAborted()
        if (this.dirty || this.base.version !== version || this.latest?.version !== version) throw new Error('Draft changed before submission')
        this.endManualRetry()
        this.endAutoRetry()
        this.shell.clearSteerRefusal()
        this.sending = {
          requestId, version, mode,
          ...(turn === undefined ? {} : { turn }),
          ...(remoteRoute === undefined ? {} : { route: remoteRoute }),
        }
        this.save()
      },
      accepted: () => {
        if (signal.aborted || this.sending?.version !== version) return
        this.shell.clearSteerRefusal()
        this.sending = undefined
        this.base = { version: version + 1, document: '' }
        this.local = decode('')
        if (this.scope) this.files.trim(this.scope, [])
        this.save()
        this.show('synced')
      },
      failed: (unknown, reason) => {
        if (signal.aborted) return
        if (!unknown) this.sending = undefined
        if (!unknown && reason !== undefined) this.shell.recordSteerRefusal(refusalFor(reason))
        else this.shell.clearSteerRefusal()
        this.save()
        if (unknown) this.show('unknown')
        else if (reason === undefined) this.show('error')
        else this.show(this.controller ? 'synced' : 'local')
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
    if (this.sending) return this.startManualRetry(entry => this.retrySubmission(entry, signal))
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

  private async retrySubmission(entry: ManualRetry, signal: AbortSignal): Promise<void> {
    this.reconciling = true
    try {
      this.recovery.clear(false)
      try { await this.refresh(signal) } catch (error) { this.saveFailed(signal, error, 'read'); throw error }
      if (this.manualRetry !== entry || signal.aborted) return
      if (this.sending && !this.dirty && !this.conflict && this.sending.version === this.base.version) {
        this.retrying = true
        this.shell.submit(this.sending.mode)
      } else if (!this.sending && !this.conflict) await this.flush()
    } finally {
      this.reconciling = false
    }
  }
}
