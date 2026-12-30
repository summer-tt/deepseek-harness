// Sessions remain resident after creation so their open Remote sources keep running off-screen.

import type { Context } from '@deepseek-ai/cordis'
import { notifySubscribers } from '@deepseek-ai/dsh-client-store'
import type { InboxState, InboxTarget } from '@deepseek-ai/dsh-agent/types'
import { base64ToBytes, randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import { SessionLogOffset, SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { isDurableEntry, tailPageStart } from './buffered-pages.ts'
import { SessionEventStream } from '../transport.ts'
import type { SessionJournalChange } from '../transport.ts'
import type {
  PromptContentPart,
  QueueAction,
  SessionAddress,
  SessionAssistantStreamBaseline,
  SessionProjectionBaseline,
  SessionPromptRequest,
  SessionRequestId,
  SessionUpdateQueueValue,
  SessionWireHeader,
} from '../../types.ts'
import type {
  BeginSubmissionInput, PendingSubmissionRetirement, SessionFace, SessionReadingPosition, SubmissionHandle,
} from '../contract/session.ts'
import type {
  HistoryAvailability, OpenState, PendingSubmission, PromptError, SessionSnapshot,
} from '../contract/snapshot.ts'
import { MutableSessionEventSource } from '../contract/events.ts'
import type {
  SessionEventLike, SessionLiveEventEntry,
} from '../contract/events.ts'
import { Notifier } from './notifier.ts'
import { isRemoteFailure } from '@deepseek-ai/dsh-api-gateway/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { historyEntries, sameHistoryValue } from './history-records.ts'
import {
  DESKTOP_HISTORY_PAGE_SIZE, type DesktopHistoryOpening, type DesktopHistoryStagedOpening,
} from '../../desktop-history-cache.ts'
import {
  desktopHistoryScope, desktopHistorySeed,
  type DesktopHistoryBinding, type DesktopHistoryClient, type SeekHistoryAuthority, type SeekHistoryWindow,
} from './desktop-history.ts'
import { historyServer, type DurableHistoryWindow, type HistoryAuthorization, type SessionHistoryCache } from './history-cache.ts'
import type { HistoryRecovery } from './history-recovery.ts'
import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionRemotes } from './remotes.ts'
import { ProjectionValueStore } from './projection-store.ts'
import type { ProjectionsBaseline } from './projection-store.ts'
import { resolvedClientTimeZone } from '../time-zone.ts'
import {
  ClientAssistantStream,
  type ClientAssistantStreamResult,
} from './assistant-stream.ts'

function projectionsBaseline(value: SessionProjectionBaseline): ProjectionsBaseline {
  return {
    ...value,
    asOfSeq: value.asOfSeq === -1 ? -1 : SessionSeq(value.asOfSeq),
  }
}

/** Minimum message count for ordinary history windows. */
export const PAGE_MESSAGES = 50

// A re-established event stream may need to relay a fresh Zen route notice before compatibility follow resumes.
const RELAY_HISTORY_AUTHORIZATION_GRACE_MS = 500
const DESKTOP_HISTORY_REMOVAL_WAIT_MS = 2_000

const HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 } }

/** Minimum messages per page while a turn jump loops backwards. */
export const JUMP_PAGE_MESSAGES = 200

const JUMP_PAGE_OPTIONS = {
  ...HISTORY_PAGE_OPTIONS,
  turnWindow: { ...HISTORY_PAGE_OPTIONS.turnWindow, minMessages: JUMP_PAGE_MESSAGES },
}

interface PendingHistory {
  beforeSeq: SessionLogOffset
  hasMore: boolean
  readonly pages: (readonly SessionLiveEventEntry[])[]
}

interface OlderHistoryRequest {
  readonly generation: number
  readonly beforeSeq: SessionLogOffset
  page: { readonly entries: readonly SessionLiveEventEntry[]; readonly hasMore: boolean } | null
  consuming: boolean
  promise?: Promise<void>
}

/** Manager-owned observers of a Session object's local state edges. */
export interface SessionOptions {
  /** Catalog-discovered address selecting non-activating subagent transport. */
  address?: SubagentAddress
  /**
   * Publish each accepted prompt to the Manager, including after this Session
   * object is replaced. Acceptance converts display state, but does not
   * establish that a turn started or reached durable history.
   */
  onEngaged?(session: Session): void
  /**
   * Manager-owned projection value store to adopt (frames route through the
   * manager and values outlive instantiation); omitted, the Session owns a
   * private store (bare object-layer construction).
   */
  projections?: ProjectionValueStore
  /** Capability scoped to the Manager's current authorization and this exact resident binding. */
  history?: {
    readonly recovery?: HistoryRecovery
    assertFollow?(): void
    readonly desktop?: DesktopHistoryClient
    seekCache?(): Pick<SessionHistoryCache, 'canSeek' | 'watchSeekAccess' | 'readSeek' | 'retainSeek'> | undefined
    authorization(address: SessionAddress): HistoryAuthorization | undefined
    presentation(address: SessionAddress): HistoryAuthorization | undefined
    read(address: SessionAddress, grant: HistoryAuthorization): DurableHistoryWindow | undefined
    displayedStart?(address: SessionAddress): number | undefined
    rewind?(retain: boolean): void
    rewindCandidate?(address: SessionAddress, retire?: boolean): DurableHistoryWindow | undefined
    readPosition(address: SessionAddress, key: string): unknown
    writePosition(address: SessionAddress, key: string, value: unknown): void
    invalidate(address: SessionAddress, grant: HistoryAuthorization | undefined, error: RemoteFailure): void
    resetProjections(): void
  }
}

/**
 * Owns a session's event window, lifecycle state, and observable
 * snapshot. React bindings remain outside this data layer. Features see only
 * the {@link SessionFace} slice (ISession verbs + the snapshot source); the
 * remaining public members are Session Controller internals.
 */
export class Session implements SessionFace {
  // ---- Window and derived state (all private; the snapshot is the only read API) ----
  private baseSeq = SessionLogOffset(0)
  private displayedStart: number | undefined
  private hasMore = false
  private historyWasPartial = false
  private openState: OpenState = 'cold'
  private historyAvailability: HistoryAvailability = 'unavailable'
  private durableEntries: SessionLiveEventEntry[] = []
  private consumedPages: (readonly SessionLiveEventEntry[])[] = []
  private historyHeader: SessionWireHeader | undefined
  private historyEpoch = 0
  private historyGrant: HistoryAuthorization | undefined
  private historyConfirmed = false
  private desktopHistoryBinding: DesktopHistoryBinding | undefined
  private previewTicket: number | undefined
  private historyViewKey: object | undefined
  private cachedTailComplete = false
  private desktopJournalReplaced = false
  private desktopHistoryVersion: string | undefined
  private remoteSeekVersion: string | undefined
  private desktopHistoryCompatibility = false
  private openingAuthorization: HistoryAuthorization | undefined
  /**
   * Exclusive cut the Host accepted for the current version, or undefined.
   *
   * Recorded once per installed window from the opening the Host itself delivered, so a read
   * can name a bound without materialising the window or trusting rows appended afterwards.
   */
  private acceptedCut: { readonly historyVersion: string; readonly endSeq: number } | undefined
  private suspendedOpening: PromiseWithResolvers<void> | undefined
  private historyFollowPaused: 'local' | 'relay' | 'continuous-relay' | undefined
  private historyFallbackTimer: ReturnType<typeof setTimeout> | undefined
  private openError: RemoteFailure | null = null
  private openPromise: Promise<void> | null = null
  /** Bumped by stream replacement to invalidate an in-flight doOpen. Stale
   *  passes drop all writes once the generation moves on. */
  private openGeneration = 0
  private get loadingOlder(): boolean { return this.historyLoadStatus === 'loading' }
  private historyLoadStatus: SessionSnapshot['historyLoadStatus'] = 'idle'
  private olderRequest: OlderHistoryRequest | null = null
  /** Shared low-water target of the running jump loop; null when no jump is paging. */
  private jumpTargetSeq: SessionSeq | null = null
  /** The running jump loop's completion, shared by retargeting callers. */
  private jumpPromise: Promise<void> | null = null
  private pendingHistory: PendingHistory | null = null
  private readonly stopObservingInbox: () => void
  private readonly assistantStream = new ClientAssistantStream()
  private running = false
  private address: SubagentAddress | undefined
  /**
   * Sticky send marker, private input of the composerPhase derivation: set
   * when the Host accepts a prompt, never reset — the blank → engaging edge of
   * the phase machine (see ComposerPhase).
   */
  private promptAttempted = false
  /** A first accepted prompt stays in the engaging phase until its turn is observable. */
  private firstPromptPendingTurn = false
  /** New Session display state; unknown bare sessions begin conservatively blank. */
  private blankBit = true
  private removed = false
  private promptError: PromptError | null = null
  private lastAgentError: string | null = null
  /** Local submission echoes, insertion-ordered, including those the Host has not accepted yet. */
  private pendingSubmissions: readonly PendingSubmission[] = []
  /** The accepted echoes, published as SessionSnapshot.pendingSubmissions; rebuilt when one is accepted or removed. */
  private acceptedSubmissions: readonly PendingSubmission[] = []
  /** Per-echo settlement state; `retiring` latches the first observation so a
   *  Inbox projection and its durable event cannot both retire one echo. */
  private readonly submissionSettlements = new Map<SessionRequestId, {
    readonly placement: PendingSubmission['placement']
    /** Latest received Inbox position; null means removed from that queue. */
    receipt?: {
      readonly target: InboxTarget
      readonly seq: number
      readonly index: number | null
      readonly attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[]
    }
    /** Durable admission may precede the Inbox projection acknowledging its claim. */
    admitted?: readonly (ImageAttachmentRef | FileAttachmentRef)[]
    /** Whether the Host accepted the prompt; the echo is published only from then on. */
    accepted: boolean
    readonly onAccept?: (() => void) | undefined
    readonly onRetire?: ((retirement: PendingSubmissionRetirement) => void) | undefined
    retiring: boolean
  }>()
  /** Owns the addressed page/follow lifecycle while this Session is open. */
  private events: SessionEventStream | undefined

  /**
   * Per-session projection value store (push model; see the session-projection
   * subsystem page, docs/subsystems/session-projection.md): finished whole
   * values computed on the Host, seeded by the tail page's
   * projections block and updated by Session Controller control frames;
   * Host-sequenced writes merge under higher-seq-wins and cached list blocks
   * yield to them (projection-store.ts). Keys are read via `projections.faceOf(key)`
   * (the useProjection resolution face); the conversation snapshot never
   * carries projection values, and no client-side domain folding exists.
   * Manager-owned when constructed through SessionManager (frames route and
   * the store outlives instantiation, the title-snapshot precedent); a bare
   * construction gets a private store.
   */
  readonly projections: ProjectionValueStore

  /** Contiguous history and live tail consumed by Conversation assembly. */
  readonly eventSource = new MutableSessionEventSource()
  private snapshotCache: SessionSnapshot
  private readonly notifier: Notifier
  /**
   * Agent-scoped cordis context, bound once by ClientSessions when it
   * mints the scope (the client mirror of the host Agent's loopCtx). The
   * Session dispatches its own scoped events through it; undefined means
   * unbound (bare object-layer construction) or already pruned — both skip
   * dispatch-dependent behavior rather than fail.
   */
  private actx: Context | undefined

  /**
   * @param sessionId - Host session identity (client sessions are always Host-born).
   * @param remote - generated Remote namespaces this session calls.
   * @param options - optional manager-owned state observers.
   */
  constructor(
    readonly sessionId: SessionId,
    private readonly remote: SessionRemotes,
    private readonly options: SessionOptions = {},
  ) {
    this.projections = options.projections ?? new ProjectionValueStore()
    this.address = options.address
    this.notifier = new Notifier(() => {
      this.snapshotCache = this.buildSnapshot()
    })
    this.snapshotCache = this.buildSnapshot()
    this.stopObservingInbox = this.projections.faceOf('inbox').subscribe(() => {
      this.observeSubmissionInbox()
      if ((this.snapshotCache.queueActionsAvailable === true) !== this.canUpdateQueue()) this.notifier.markDirty()
    })
  }

  /**
   * Bind the Agent-scoped context minted by ClientSessions (single write;
   * a second bind is a wiring error and throws). Direction stays one-way at
   * this binding boundary: consumers still reach the Session via `sessions.sessionOf`,
   * while the Session holds its own dispatch point (host Agent.loopCtx
   * mirror).
   * @param actx - the agent's scoped context.
   */
  bindScope(actx: Context): void {
    if (this.actx !== undefined) throw new Error(`session ${this.sessionId} already has a bound scope`)
    this.actx = actx
  }

  /** Release the bound scope at prune time (a later rebind accompanies a freshly minted scope). */
  unbindScope(): void {
    this.actx = undefined
  }

  // ---- Operations ----

  /**
   * Register one local submission echo (see the ISession declaration). The
   * echo reconciles against Host events from now on, but it enters the
   * snapshot only once the prompt receipt or an Inbox row carrying its
   * request id shows that the Host accepted it.
   * @param input - echo content and the optional settlement callback.
   * @returns the request identity for {@link prompt} plus the pre-prompt abandon path.
   */
  beginSubmission(input: BeginSubmissionInput): SubmissionHandle {
    const requestId = input.requestId ?? randomUUID() as SessionRequestId
    if (this.submissionSettlements.has(requestId)) {
      throw /* plain-error: A request ID can own only one pending echo. */ new Error('Session submission already registered')
    }
    const placement: PendingSubmission['placement'] = this.running ? input.mode === 'steer' ? 'steering' : 'queued' : 'transcript'
    this.pendingSubmissions = [...this.pendingSubmissions, {
      requestId,
      placement,
      time: Date.now(),
      text: input.text,
      ...input.quoteRanges === undefined ? {} : { quoteRanges: input.quoteRanges },
      attachments: input.attachments,
    }]
    const settlement = { placement, accepted: false, onAccept: input.onAccept, onRetire: input.onRetire, retiring: false }
    this.submissionSettlements.set(requestId, settlement)
    return {
      requestId,
      abandon: () => {
        if (this.submissionSettlements.get(requestId) === settlement) this.retireFailedSubmission(requestId)
      },
    }
  }

  /**
   * Send (queue/steer passed through 1:1); failures land in the snapshot's
   * promptError. The Host can hold the prompt at its admission stage, so the
   * call can stay open; the echo appears and the blank → engaging edge flips
   * only once the Host accepts the prompt.
   * @param content - text, browser-owned temporary image uploads, and staged-file receipts.
   * @param mode - queue appends after the current turn; steer interrupts it.
   * @param signal - optional caller cancellation for the complete admission round-trip.
   * @param requestId - identity from {@link beginSubmission}; a failed identified prompt retires its echo.
   * @param expectedTurn - require this exact Turn to remain active for a conditional steer.
   * @param expectedRouteEpoch - fence this remote dispatch to a current, verified relay transport.
   * @param queueEditDelivery - durable send or receipt-only check for a transferred queue draft.
   * @returns the prompt result (also mirrored into promptError on failure).
   */
  async prompt(
    content: PromptContentPart[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    requestId?: SessionRequestId,
    expectedTurn?: SessionPromptRequest['expectedTurn'],
    expectedRouteEpoch?: string,
    queueEditDelivery?: SessionPromptRequest['queueEditDelivery'],
    draftVersion?: number,
    draftGeneration?: string,
  ): Promise<RemoteResult<{ accepted: true }>> {
    if (queueEditDelivery !== undefined && (requestId === undefined || !this.canUpdateQueue())) {
      if (requestId !== undefined && queueEditDelivery === 'send') this.retireFailedSubmission(requestId)
      return { ok: false, error: new RemoteError('session/queue-unsupported', 'The current Session route cannot deliver this queue draft.', {}) }
    }
    const currentRoute = queueEditDelivery === undefined ? this.promptAuthority().promptRouteEpoch : this.queueRouteEpoch()
    if (expectedRouteEpoch !== undefined && currentRoute !== expectedRouteEpoch) {
      if (requestId !== undefined && queueEditDelivery !== 'check') this.retireFailedSubmission(requestId)
      return { ok: false, error: new RemoteError('prompt-route-mismatch', 'verified prompt route changed before dispatch', { sessionId: this.sessionId }) }
    }
    if (queueEditDelivery !== undefined) expectedRouteEpoch ??= currentRoute
    if (queueEditDelivery === 'check' && requestId !== undefined) {
      return this.remote.session.prompt({
        // A Core that ignores the new flag rejects this content instead of continuing a failed turn.
        sessionId: this.sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: '' }], queueEditDelivery,
        ...(expectedRouteEpoch === undefined ? {} : { expectedRouteEpoch }),
      }, signal)
    }
    this.promptError = null
    this.lastAgentError = null
    // Before the first await, so a turn observed ahead of the receipt clears it.
    const firstPrompt = this.blankBit && !this.firstPromptPendingTurn
    if (firstPrompt) this.firstPromptPendingTurn = true
    const submission = requestId === undefined ? undefined : this.submissionSettlements.get(requestId)
    let result: RemoteResult<{ accepted: true }>
    if (this.address === undefined) {
      const clientTimeZone = resolvedClientTimeZone()
      result = await this.remote.session.prompt({
        requestId: requestId ?? randomUUID() as SessionRequestId,
        sessionId: this.sessionId,
        mode,
        content,
        clientTimeZone,
        ...(expectedTurn === undefined ? {} : { expectedTurn }),
        ...(expectedRouteEpoch === undefined ? {} : { expectedRouteEpoch }),
        ...(queueEditDelivery === undefined ? {} : { queueEditDelivery }),
        ...(draftVersion === undefined ? {} : { draftVersion }),
        ...(draftGeneration === undefined ? {} : { draftGeneration }),
      }, signal)
    } else if (expectedTurn !== undefined) {
      result = { ok: false, error: new RemoteError('gateway/bad-request', 'conditional steering requires an ordinary Session', {}) }
    } else if (content.some(part => part.type === 'file')) {
      result = {
        ok: false,
        error: new RemoteError(
          'subagent/attachment-invalid',
          'subagent continuation does not accept files',
          { reason: 'SUBAGENT_FILE_UNSUPPORTED' },
        ),
      }
    } else {
      // The preceding branch rejects file parts before the narrower subagent
      // wire type is used; this array is not filtered or reordered.
      const routedContent = content as Exclude<PromptContentPart, { readonly type: 'file' }>[]
      const routed = await this.remote.subagents.prompt({
        requestId: requestId ?? randomUUID() as SessionRequestId,
        childSessionId: this.address.childSessionId,
        delivery: mode,
        content: routedContent,
        clientTimeZone: resolvedClientTimeZone(),
      }, signal)
      result = routed.ok ? { ok: true, value: { accepted: true } } : routed
    }
    if (!result.ok) {
      if (submission?.accepted === true && queueEditDelivery === undefined) return { ok: true, value: { accepted: true } }
      // Rejection must leave a first prompt blank and eligible for workspace reuse.
      if (firstPrompt) this.firstPromptPendingTurn = false
      if (requestId !== undefined) this.retireFailedSubmission(requestId)
      if (result.error.code !== 'prompt-route-mismatch') this.promptError = { op: 'send', error: result.error }
      this.notifier.markDirty()
      return result
    }
    this.acceptPrompt(requestId)
    return result
  }

  /**
   * Apply the Host's acceptance of one prompt: publish its echo, move a blank
   * Session to engaging, and tell the submitter. The prompt receipt and an
   * Inbox row carrying the prompt's request id both prove acceptance.
   * Whichever arrives first publishes the echo; a later proof for an echo
   * still pending changes nothing.
   * @param requestId - identity from {@link beginSubmission}; absent for a prompt sent without an echo.
   */
  private acceptPrompt(requestId: SessionRequestId | undefined): void {
    const settlement = requestId === undefined ? undefined : this.submissionSettlements.get(requestId)
    if (settlement?.accepted === true) return
    if (settlement !== undefined) {
      settlement.accepted = true
      this.refreshAcceptedSubmissions()
    }
    this.promptAttempted = true
    this.blankBit = false
    this.notifier.markDirty()
    this.options.onEngaged?.(this)
    settlement?.onAccept?.()
  }

  /**
   * Resolve one stored image into browser-consumable bytes using this Session's gateway permission scope.
   * @param attachment - complete image reference from the folded session log.
   * @returns the supplied reference after storage verification, and decoded bytes.
   */
  async readAttachment(
    attachment: ImageAttachmentRef,
  ): Promise<RemoteResult<{ attachment: ImageAttachmentRef; data: Uint8Array<ArrayBuffer> }>> {
    const result = await this.remote.session.attachment({
      sessionId: this.sessionId,
      attachment,
    })
    if (!result.ok) return result
    return { ok: true, value: { attachment: result.value.attachment, data: base64ToBytes(result.value.data) } }
  }

  /** Whether the live session can apply advanced queue actions. */
  canUpdateQueue(): boolean {
    const inbox = this.projections.values().inbox
    if (this.removed || this.address !== undefined || this.openState !== 'open'
      || this.historyAvailability !== 'confirmed' || inbox?.queueActionsVersion !== 2 || inbox.queueRevision === undefined) return false
    return historyServer(this.sessionAddress()) === undefined || this.queueRouteEpoch() !== undefined
  }

  /** Apply one operation to a still-pending queue occurrence. */
  async updateQueue(itemId: MessageId, action: QueueAction): Promise<RemoteResult<SessionUpdateQueueValue>> {
    if (action.kind === 'edit' || action.kind === 'remove' || action.kind === 'steer') {
      return this.remote.session.updateQueue({ sessionId: this.sessionId, itemId, action })
    }
    if (!this.canUpdateQueue()) {
      return { ok: false, error: new RemoteError('session/queue-unsupported', 'The current Session route cannot update this queue.', {}) }
    }
    const queueRouteEpoch = this.queueRouteEpoch()
    return this.remote.session.updateQueueAdvanced({
      sessionId: this.sessionId, itemId, action,
      ...(queueRouteEpoch === undefined ? {} : { queueRouteEpoch }),
    })
  }

  private queueRouteEpoch(): string | undefined {
    const opening = this.openingAuthorization
    const route = opening?.route
    if (route?.queueActionsVersion !== 2 || !route.available) return undefined
    if (this.options.history?.authorization(this.sessionAddress()) !== opening) return undefined
    return route.routeEpoch
  }

  /**
   * Stop the active turn while the Host preserves pending inbox work; failures
   * land in promptError (same error-strip display slot). A subagent address
   * routes through `subagents.interruptByUser`, authorized on the target Session
   * without requiring a live parent Agent.
   * @returns the cancel result.
   */
  async cancel(): Promise<RemoteResult<{ accepted: true }>> {
    const address = this.address
    const result = address !== undefined
      ? await this.remote.subagents.interruptByUser(address.childSessionId)
      : await this.remote.session.cancel({ sessionId: this.sessionId })
    if (!result.ok) {
      this.promptError = { op: 'stop', error: result.error }
      this.notifier.markDirty()
    }
    return result
  }

  /**
   * Rename: contract session.rename 1:1. On success settle the 'title'
   * projection cell from the response's `{title, seq}` under the store's
   * higher-seq-wins rule (the push frame arriving later is a no-op replay),
   * so the list row and any useProjection('title') reader update without
   * waiting for the control-stream projection update.
   * @param title - raw title text (the host normalizes acceptance).
   * @returns the rename result (normalized accepted title + title event seq).
   */
  async rename(title: string): Promise<RemoteResult<{ title: string; seq: SessionSeq }>> {
    const epoch = this.projections.epoch
    const result = await this.remote.session.rename({ sessionId: this.sessionId, title })
    if (!result.ok) return result
    const seq = SessionSeq(result.value.seq)
    if (this.projections.epoch === epoch) this.projections.apply('title', result.value.title, seq)
    return { ok: true, value: { title: result.value.title, seq } }
  }

  /**
   * Execute one slash-command line against this session's agent — pure
   * admission semantics (the host executor durably logs the lifecycle;
   * outcomes render as flow nodes, never as a response echo).
   * @param line - the full command line, leading slash included.
   * @returns the admission result.
   */
  async command(line: string): Promise<RemoteResult<{ matched: boolean }>> {
    const result = await this.remote.commands.execute(this.sessionId, line, [])
    if (!result.ok) return result
    return { ok: true, value: { matched: result.value !== undefined } }
  }

  /** First open: pull the tail page (idempotent — in-flight/already-open returns the existing promise). */
  open(): Promise<void> {
    if (this.openState === 'open' || this.historyFollowPaused === 'relay') return Promise.resolve()
    if (this.openPromise !== null) return this.openPromise
    const address = this.sessionAddress()
    const presentation = this.options.history?.presentation(address)
    if (this.openState === 'cold' && presentation !== undefined) {
      const seed = this.options.history?.read(address, presentation)
      if (seed !== undefined) this.installHistorySeed(seed, presentation)
    }
    if (this.historyFollowPaused !== undefined || (presentation !== undefined
      && this.options.history?.authorization(address) === undefined)) {
      this.historyFollowPaused ??= presentation?.route === undefined ? 'local' : 'continuous-relay'
      this.openState = 'loading'
      this.notifier.markDirty()
      if (this.suspendedOpening === undefined && this.historyAvailability === 'unavailable' && presentation !== undefined) {
        void this.checkoutDesktopHistory(this.openGeneration)
      }
      return (this.suspendedOpening ??= Promise.withResolvers<void>()).promise
    }
    const promise = this.doOpen(this.openGeneration).finally(() => {
      // Identity-guarded: a superseded open must not null out the promise resync just started.
      if (this.openPromise === promise) this.openPromise = null
    })
    this.openPromise = promise
    return promise
  }

  /** @inheritdoc */
  async loadOlder(options?: { deferConsumption?: boolean }): Promise<void> {
    const request = this.prepareOlder()
    await request?.promise
    if (request !== null && this.olderRequest === request
      && (!options?.deferConsumption || request.page?.entries.length === 0)) this.consumeOlder()
  }

  private prepareOlder(): OlderHistoryRequest | null {
    if (this.olderRequest !== null) return this.olderRequest
    const events = this.events
    if (this.openState !== 'open' || this.historyAvailability !== 'confirmed' || !this.hasMore || this.loadingOlder || events === undefined) return null
    const request: OlderHistoryRequest = {
      generation: this.openGeneration,
      beforeSeq: this.baseSeq,
      page: null,
      consuming: false,
    }
    this.olderRequest = request
    this.historyLoadStatus = 'loading'
    this.notifier.markDirty()
    request.promise = (async () => {
      try {
        await events.prepend({ beforeSeq: request.beforeSeq, ...HISTORY_PAGE_OPTIONS })
        if (this.olderRequest !== request) return
        if (request.generation !== this.openGeneration || request.beforeSeq !== this.baseSeq) return
        const page = request.page
        const first = page?.entries[0]
        this.historyLoadStatus = page === null || (first === undefined ? page.hasMore : first.event.seq >= request.beforeSeq)
          ? 'error' : 'pendingConsumption'
      } catch (error) {
        if (this.olderRequest !== request) return
        request.page = null
        void this.handleHistoryFailure(error)
        if (this.olderRequest !== request) return
        this.historyLoadStatus = 'error'
        if (!isRemoteFailure(error)) console.error('[session-controller] loadOlder failed:', error)
      } finally {
        if (this.olderRequest === request) {
          if (this.historyLoadStatus === 'error') this.olderRequest = null
          this.notifier.markDirty()
        }
      }
    })()
    return request
  }

  /** @inheritdoc */
  consumeOlder(): boolean {
    const request = this.olderRequest
    if (request === null || request.consuming || this.historyLoadStatus !== 'pendingConsumption' || request.page === null) return false
    if (this.openState !== 'open' || request.generation !== this.openGeneration
      || request.beforeSeq !== this.baseSeq) {
      this.clearOlderHistory()
      return false
    }
    const page = request.page
    // Retain the request through synchronous feed notification so subscribers cannot reenter consumption.
    request.consuming = true
    try {
      this.prependWindow(page.entries, page.hasMore)
      return true
    } catch (error) {
      if (this.olderRequest === request) this.historyLoadStatus = 'error'
      throw error
    } finally {
      if (this.olderRequest === request) {
        this.olderRequest = null
        if (this.historyLoadStatus !== 'error') this.historyLoadStatus = 'idle'
      }
      this.notifier.markDirty()
    }
  }

  private clearOlderHistory(): void {
    this.olderRequest = null
    this.pendingHistory = null
    this.jumpTargetSeq = null
    this.jumpPromise = null
    this.historyLoadStatus = 'idle'
    this.notifier.markDirty()
  }

  /** Jump loader: page backwards until the window covers seq (see ISession.loadThrough). */
  loadThrough(seq: SessionSeq): Promise<void> {
    this.consumeOlder()
    if (this.olderRequest !== null) return Promise.resolve()
    if (this.openState !== 'open' || this.historyAvailability !== 'confirmed' || !this.hasMore || this.baseSeq <= seq) return Promise.resolve()
    if (this.jumpPromise !== null) {
      // Retarget the running loop to the lowest requested seq.
      this.jumpTargetSeq = SessionSeq(Math.min(this.jumpTargetSeq ?? seq, seq))
      return this.jumpPromise
    }
    // A plain single-page pull owns the busy flag; the jump does not queue
    // behind it (the caller retries once it settles) and must leave no
    // target behind — only the loop's finally clears that field, and no
    // loop starts here.
    if (this.loadingOlder) return Promise.resolve()
    const events = this.events
    if (events === undefined) return Promise.resolve()
    const pending: PendingHistory = {
      beforeSeq: this.baseSeq,
      hasMore: this.hasMore,
      pages: [],
    }
    this.pendingHistory = pending
    this.jumpTargetSeq = seq
    this.historyLoadStatus = 'loading'
    this.notifier.markDirty()
    // Stale-pass guard (the doOpen pattern): a resync mid-loop replaces the
    // stream generation; this pass then stops instead of paging the new
    // generation toward its old target.
    const generation = this.openGeneration
    this.jumpPromise = (async () => {
      try {
        while (this.jumpTargetSeq !== null && pending.beforeSeq > this.jumpTargetSeq) {
          if (generation !== this.openGeneration) return
          const before = pending.beforeSeq
          await events.prepend({ beforeSeq: before, ...JUMP_PAGE_OPTIONS })
          if (generation !== this.openGeneration || this.pendingHistory !== pending) return
          // No-progress guard: an empty or dropped page that still claims more
          // history must end the loop, not spin it.
          if (pending.beforeSeq >= before) {
            if (pending.hasMore) this.historyLoadStatus = 'error'
            return
          }
          if (!pending.hasMore) return
        }
      } catch (error) {
        if (generation === this.openGeneration && this.pendingHistory === pending) {
          void this.handleHistoryFailure(error)
          if (this.pendingHistory === pending) this.historyLoadStatus = 'error'
        }
        if (!isRemoteFailure(error)) {
          console.error('[session-controller] loadThrough failed:', error)
        }
      } finally {
        if (this.pendingHistory === pending) {
          this.jumpTargetSeq = null
          this.jumpPromise = null
          this.pendingHistory = null
          if (this.historyLoadStatus === 'loading') this.historyLoadStatus = 'idle'
          if (generation === this.openGeneration && pending.pages.length > 0) {
            this.prependWindow(pending.pages.reverse().flat(), pending.hasMore)
          }
          this.notifier.markDirty()
        }
      }
    })()
    return this.jumpPromise
  }

  /**
   * Rebuild an opened history source after address replacement.
   *  Invalidates any in-flight open first; projection state belongs to the independently
   *  reconnecting control stream and remains untouched.
   * @param beforeOpen Optional bounded wait for the renderer to commit removal.
   */
  async resync(beforeOpen?: Promise<void>): Promise<void> {
    if (this.openState === 'cold') return // never opened: no window to rebuild (doOpen flips to 'loading' synchronously, so cold implies no in-flight open)
    const generation = ++this.openGeneration
    this.clearOlderHistory()
    const events = this.events
    this.events = undefined
    const closing = events?.dispose()
    this.openState = 'loading'
    this.openError = null
    this.notifier.markDirty()
    let removal: Promise<void> | undefined
    if (beforeOpen !== undefined) {
      const release = Promise.withResolvers<void>()
      const deadline = setTimeout(release.resolve, DESKTOP_HISTORY_REMOVAL_WAIT_MS)
      const endWait = (): void => {
        clearTimeout(deadline)
        release.resolve()
      }
      void beforeOpen.then(endWait, endWait)
      removal = release.promise
    }
    const reopening = Promise.all([closing, removal]).then(() => {
      if (this.openPromise !== reopening || generation !== this.openGeneration) return
      this.openPromise = null
      return this.open()
    })
    this.openPromise = reopening
    try { await reopening }
    finally { if (this.openPromise === reopening) this.openPromise = null }
  }

  // ---- Subscription API (useSyncExternalStore direct wiring) ----

  /**
   * uSES subscription entry.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Cached Session snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getSnapshot(): SessionSnapshot {
    this.notifier.ensureFresh()
    return this.snapshotCache
  }

  // ---- Manager-only entry points (@internal; never called by the UI) ----

  /**
   * Running-bit relay from the host stream (list entry and snapshot stay consistent).
   * @param running - the new running state.
   */
  handleRunning(running: boolean): void {
    // Running converts display state without establishing durable turn history.
    if (running && this.blankBit) {
      this.blankBit = false
      this.notifier.markDirty()
    }
    if (running) this.firstPromptPendingTurn = false
    if (this.running === running) return
    this.running = running
    this.notifier.markDirty()
  }

  /**
   * Install or clear the catalog-discovered transport address. A changed
   * address rebuilds an already-open window through its new history route.
   * @param address - direct parent/child address, or undefined for ordinary transport.
   */
  configureSubagent(address: SubagentAddress | undefined): void {
    const same = this.address?.parentSessionId === address?.parentSessionId
      && this.address?.childSessionId === address?.childSessionId
      && this.address?.mode === address?.mode
    this.address = address
    if (!same) {
      if (this.options.history !== undefined) this.discardHistory()
      if (this.openState !== 'cold') void this.resync()
    }
    this.notifier.markDirty()
  }

  /**
   * Apply the Manager's effective display blank, further reconciled with the
   * current `sessionListMetadata` projection. Local send attempts and current
   * running state prevent re-blanking; an earlier false summary alone does not.
   * The Manager retains acceptance and earlier running observations across
   * Session-object replacement.
   * @param blank - New Session display state after Manager reconciliation.
   */
  handleBlank(blank: boolean): void {
    blank = blank && this.projections.values().sessionListMetadata?.blank !== false
    if (blank === this.blankBit) return
    if (blank && (this.promptAttempted || this.running)) return
    this.blankBit = blank
    this.notifier.markDirty()
  }

  /**
   * Reconcile a resident Session with its current Host roster entry. A returning
   * Host can list the same identity again without sending a separate status event.
   * @param blank - effective display blank from the Manager.
   * @param running - current running state from the roster.
   */
  handleListed(blank: boolean, running: boolean): void {
    this.handleRemoved(false)
    this.handleRunning(running)
    this.handleBlank(blank)
  }

  /**
   * Set `SessionSnapshot.removed`; the resident instance is retained.
   * @param removed - whether the Host Session list omits this Session.
   */
  handleRemoved(removed: boolean): void {
    if (this.removed === removed) return
    this.removed = removed
    this.notifier.markDirty()
  }

  /**
   * `api-session/error` relay: the outlet for live failures with no turn position.
   * @param message - the stringified error.
   */
  handleAgentError(message: string): void {
    this.lastAgentError = message
    this.notifier.markDirty()
  }

  /**
   * Keep only the last page visible and buffer the older entries in the event stream, so paging back returns them
   * without a request. Applies only to an open window longer than one page with no paging in progress.
   */
  bufferOlder(): void {
    // A page that arrived but was not consumed joins the window first, so no remounted view finds it waiting.
    this.consumeOlder()
    const events = this.events
    if (this.openState !== 'open' || events === undefined || this.olderRequest !== null || this.pendingHistory !== null) return
    const { entries } = this.eventSource.getSnapshot()
    const start = tailPageStart(entries, HISTORY_PAGE_OPTIONS.turnWindow)
    const first = entries[start]
    const older = entries.slice(0, start)
    if (first === undefined || older.length === 0 || !older.every(isDurableEntry)) return
    events.bufferOlder(older, first.event.seq, this.hasMore)
    // Move the prefix to the journal buffer. Returning it later must not duplicate it in the retained window.
    this.durableEntries = this.durableWindow().slice(start)
    this.consumedPages = []
    this.baseSeq = SessionLogOffset(first.event.seq)
    this.displayedStart = this.baseSeq
    this.hasMore = true
    this.historyWasPartial = true
    this.eventSource.replace(entries.slice(start), true, this.historyEpoch)
    this.notifier.markDirty()
  }

  /**
   * Close the event connection and drop the window while keeping the Session object, including pending
   * submission echoes; the next `open()` connects as the first open did.
   * @returns when the Remote iterator has completed teardown.
   */
  async disconnect(): Promise<void> {
    if (this.openState === 'cold') return
    this.openGeneration++
    this.clearOlderHistory()
    const events = this.events
    this.events = undefined
    this.openPromise = null
    this.openState = 'cold'
    this.openError = null
    this.cancelHistoryFallback()
    this.finishSuspendedOpening()
    this.historyFollowPaused = undefined
    this.discardHistory()
    this.notifier.markDirty()
    await events?.dispose()
  }

  /**
   * Stop the Session's live Remote source.
   * @returns when the Remote iterator has completed teardown.
   */
  async dispose(): Promise<void> {
    this.releaseDesktopHistory(false)
    this.readingPositionFlushers.clear()
    this.finishSuspendedOpening()
    this.cancelHistoryFallback()
    this.stopObservingInbox()
    this.stopObservingSeekAccess?.()
    // Unsettled echoes retire as failed so their owners can restore or
    // release browser resources; admitted echoes keep their observed outcome.
    for (const [requestId, settlement] of [...this.submissionSettlements]) {
      if (settlement.admitted !== undefined) this.scheduleObservedRetirement(requestId, settlement.admitted)
      else this.retireFailedSubmission(requestId)
    }
    this.openGeneration++
    this.openPromise = null
    this.clearOlderHistory()
    const events = this.events
    this.events = undefined
    await events?.dispose()
  }

  private readonly readingPositionFlushers = new Set<() => void>()

  /** @inheritdoc */
  registerReadingPositionFlush(flush: () => void): () => void {
    this.readingPositionFlushers.add(flush)
    return () => { this.readingPositionFlushers.delete(flush) }
  }

  /** Finish pending reading samples before the Manager withdraws this binding. */
  flushReadingPositions(): void {
    notifySubscribers(this.readingPositionFlushers, '[session-controller] reading position')
    this.readingPositionFlushers.clear()
  }

  private reopenAtTail = false

  /** @inheritdoc */
  readingPosition(key: string): SessionReadingPosition | undefined {
    const history = this.options.history
    const grant = this.historyGrant
    if (history === undefined || grant === undefined) return undefined
    const address = this.sessionAddress()
    const epoch = this.historyEpoch
    const current = (): boolean => this.historyEpoch === epoch && history.presentation(address) === grant
    return {
      read: () => current() ? history.readPosition(address, key) : undefined,
      write: (value, options) => {
        if (!current()) return
        if (options) this.reopenAtTail = options.atTail
        history.writePosition(address, key, value)
      },
    }
  }

  /**
   * Expose confirmed history for retention when this view closes.
   * @returns Confirmed durable blocks for synchronous admission under the receiving cache's budget.
   */
  releasedHistory(): {
    grant: HistoryAuthorization
    window: DurableHistoryWindow
    older: readonly DurableHistoryWindow['entries'][]
    displayedStart: number | undefined
    atTail: boolean
  } | undefined {
    if (!this.historyConfirmed || this.historyGrant === undefined || this.historyHeader === undefined) return undefined
    const atTail = this.reopenAtTail && this.desktopHistoryVersion !== undefined && this.address === undefined
    const window: DurableHistoryWindow = {
      header: this.historyHeader, entries: this.durableEntries, hasMore: this.hasMore || (atTail && this.consumedPages.length > 0),
      ...(this.desktopHistoryVersion === undefined ? {} : { historyVersion: this.desktopHistoryVersion }),
    }
    const complete = this.running && window.historyVersion !== undefined && this.historyAvailability === 'confirmed'
      && this.options.history?.desktop === undefined && this.matchesHistoryView(window)
    return {
      grant: this.historyGrant, older: this.consumedPages, atTail,
      displayedStart: atTail ? this.durableEntries[0]?.event.seq : this.displayedStart,
      window: complete ? { ...window, cachedTailComplete: true } : window,
    }
  }

  /**
   * Check Desktop retention authority when releasing a main view.
   * @returns Whether this live versioned checkout can supply a Renderer preview.
   */
  canRetainRendererHistory(): boolean {
    return !this.removed && this.address === undefined && this.historyAvailability === 'confirmed' && !!this.desktopHistoryVersion
      && this.desktopHistoryBinding?.paged === true && this.options.history?.desktop?.available(this.desktopHistoryBinding) === true
      && this.options.history.authorization(this.sessionAddress()) !== undefined
  }

  /**
   * Identify a whole settled feed after the byte limit has selected the retainable records.
   * @param retained Accepted history suffix from the departing Session.
   * @returns An identity for an intact feed, or undefined for cropped or transient content.
   */
  retainHistoryView(retained: DurableHistoryWindow): object | undefined {
    if (!this.matchesHistoryView(retained)) return undefined
    this.historyViewKey = {}
    return this.historyViewKey
  }

  private matchesHistoryView(retained: DurableHistoryWindow): boolean {
    const visible = this.eventSource.getSnapshot()
    return this.acceptedSubmissions.length === 0 && visible.historyEpoch === this.historyEpoch && visible.hasMore === retained.hasMore
      && retained.entries[0]?.event.seq === Number(this.baseSeq) && visible.entries.length === retained.entries.length
      && visible.entries.every((entry, i) => entry === retained.entries[i])
  }

  /**
   * Transfer the current view identity once when a Conversation binding enters or leaves.
   * @returns An opaque Renderer-local key or undefined when a fresh assembly is required.
   */
  takeHistoryViewKey(): object | undefined {
    const key = this.historyViewKey
    this.historyViewKey = undefined
    return key
  }

  /**
   * Finish the main-process checkout for this Session.
   * @param retain Whether the inactive pool may retain the latest confirmed durable suffix.
   */
  releaseDesktopHistory(retain: boolean): void {
    const binding = this.desktopHistoryBinding
    if (binding === undefined) return
    this.desktopHistoryBinding = undefined
    this.previewTicket = undefined
    const window = retain && binding.paged !== true ? this.releasedHistory()?.window : undefined
    this.options.history?.desktop?.release(binding, window, this.desktopJournalReplaced, this.consumedPages)
    this.desktopJournalReplaced = false
  }

  /**
   * Read the one warm opening this binding may offer to its next follow.
   * @param binding Checkout the opening belongs to.
   * @param generation Open pass that asked for it.
   * @param events Stream that will carry the hint.
   * @returns A staged body only while this exact binding, pass, and stream are still current.
   */
  private async desktopHistoryCandidate(
    binding: DesktopHistoryBinding, generation: number, events: SessionEventStream,
  ): Promise<DesktopHistoryStagedOpening | undefined> {
    const desktop = this.options.history?.desktop
    if (desktop === undefined || this.desktopHistoryBinding !== binding
      || generation !== this.openGeneration || this.events !== events) return undefined
    if (binding.preview || (this.historyAvailability === 'cached' && this.desktopHistoryVersion)) return undefined
    const staged = await desktop.candidate(binding)
    return staged === undefined || this.desktopHistoryBinding !== binding
      || generation !== this.openGeneration || this.events !== events ? undefined : staged
  }

  private async checkoutDesktopHistory(generation: number): Promise<void> {
    const history = this.options.history
    if (history?.desktop === undefined || this.desktopHistoryBinding !== undefined) return
    const desktop = history.desktop
    const address = this.sessionAddress()
    const live = history.authorization(address)
    const grant = history.presentation(address)
    if (grant === undefined) return
    // A retained grant can authorize a local preview, never a follow or remote seek.
    const checkout = live ?? grant
    const result = await desktop.open(address, checkout)
    if (result === undefined) return
    const binding: DesktopHistoryBinding = {
      ticket: result.ticket, address, scope: desktopHistoryScope(checkout.route), ...(result.paged === true ? { paged: true } : {}),
      ...(result.paged && result.preview ? { preview: true } : {}),
    }
    if (generation !== this.openGeneration || history.authorization(address) !== live || history.presentation(address) !== grant) {
      desktop.release(binding)
      return
    }
    this.desktopHistoryBinding = binding
    const seed = desktopHistorySeed(result)
    if (seed !== undefined && this.historyAvailability === 'unavailable' && history.rewindCandidate?.(address) === undefined) {
      this.installHistorySeed(seed, grant)
    } else if (result.paged && result.preview && this.historyAvailability === 'unavailable'
      && history.rewindCandidate?.(address) === undefined) {
      void desktop.preview(binding).then((window) => {
        if (window && generation === this.openGeneration && this.desktopHistoryBinding === binding
          && this.historyAvailability === 'unavailable' && this.openState === 'loading' && desktop.available(binding)
          && history.authorization(address) === live && history.presentation(address) === grant
          && history.rewindCandidate?.(address) === undefined) {
          this.previewTicket = binding.ticket
          this.installHistorySeed(window, grant)
        }
      })
    }
  }

  private historyRetirementObserver: Parameters<NonNullable<SessionFace['observeDesktopHistoryRetirement']>>[0] | undefined

  observeDesktopHistoryRetirement(observer: Parameters<NonNullable<SessionFace['observeDesktopHistoryRetirement']>>[0]): () => void {
    this.historyRetirementObserver = observer
    return () => {
      if (this.historyRetirementObserver === observer) this.historyRetirementObserver = undefined
    }
  }

  /**
   * Apply an acknowledged notice on this binding. The observer must register before applying.
   * @param revision Main-process retirement revision.
   * @param acknowledge Confirm removal after the renderer commits.
   */
  retireDesktopHistory(revision: number, acknowledge: () => void): void {
    const completion = Promise.withResolvers<undefined>()
    const notice = { applied: false, accepting: true, epoch: undefined as number | undefined }
    const apply = (): number | undefined => {
      if (!notice.accepting) return undefined
      if (!notice.applied) {
        notice.applied = true
        notice.epoch = this.clearDesktopHistory(false, completion.promise)
      }
      return notice.epoch
    }
    try {
      this.historyRetirementObserver?.(revision, apply, () => {
        if (notice.epoch === undefined) return
        notice.epoch = undefined
        completion.resolve(undefined)
        acknowledge()
      })
    } finally {
      notice.accepting = false
      if (!notice.applied) {
        this.clearDesktopHistory(false)
        completion.resolve(undefined)
      }
    }
  }

  /** Clear visible and parked history while preserving the authenticated route. */
  invalidateRewoundHistory(): Promise<void> {
    this.options.history?.rewind?.(true)
    this.discardHistory()
    return this.resync()
  }

  /**
   * Drop version-bound presentation and retry under the current local Host grant.
   * @param compatibility Whether the Host omitted a version on an exact older response.
   * @param beforeOpen Optional bounded wait for the renderer to commit removal.
   * @returns The epoch that cleared the old history, or undefined if the session did not apply the notice.
   */
  invalidateDesktopHistoryVersion(compatibility = false, beforeOpen?: Promise<void>): number | undefined {
    if (this.desktopHistoryBinding?.paged !== true
      && !(this.options.history?.desktop !== undefined && this.historyAvailability === 'cached' && this.desktopHistoryVersion)) return
    return this.clearDesktopHistory(compatibility, beforeOpen)
  }

  private clearDesktopHistory(compatibility: boolean, beforeOpen?: Promise<void>): number {
    if (!compatibility) this.options.history?.rewind?.(true)
    this.desktopHistoryCompatibility ||= compatibility
    this.options.history?.resetProjections()
    this.discardHistory()
    const clearedEpoch = this.historyEpoch
    void this.resync(beforeOpen).catch((error: unknown) => { console.error('[session-controller] history version resync failed:', error) })
    return clearedEpoch
  }

  /** Recheck the exact binding and address captured before dispatch, including on a relay retry. */
  private ownsSeek(read: Omit<SeekHistoryAuthority, 'historyVersion'>): boolean {
    const preview = this.openState === 'loading' && this.historyAvailability === 'cached' && !!this.desktopHistoryVersion
      && this.desktopHistoryBinding?.paged === true && this.historyGrant !== undefined
      && this.options.history?.presentation(read.address) === this.historyGrant
      && this.options.history.authorization(read.address) !== undefined
    return (preview || (this.openState === 'open' && this.historyAvailability === 'confirmed')) && !this.desktopHistoryCompatibility
      && this.openGeneration === read.generation && this.desktopHistoryBinding === read.binding
      && (read.remoteHistoryEpoch === undefined || read.remoteHistoryEpoch === this.historyEpoch)
      && sameHistoryValue(this.sessionAddress(), read.address) && this.options.history?.desktop?.available(read.binding) === true
  }

  private seekRevision = 0
  private browserHistoryBinding = { browser: true } as const
  private stopObservingSeekAccess: (() => void) | undefined

  holdsSeekAuthority(authority: SeekHistoryAuthority): boolean {
    if (authority.binding === this.browserHistoryBinding) {
      const history = this.options.history
      const address = authority.address
      const live = history?.authorization(address)
      return !this.removed && address.kind === 'session' && this.address === undefined && address.sessionId === this.sessionId
        && this.openGeneration === authority.generation && this.historyEpoch === authority.remoteHistoryEpoch
        && this.desktopHistoryVersion === authority.historyVersion && this.historyGrant !== undefined
        && live !== undefined && history?.presentation(address) === this.historyGrant && history.seekCache?.()?.canSeek(address) === true
        && (this.historyAvailability === 'confirmed' ? this.openingAuthorization === live : this.historyAvailability === 'cached')
    }
    const version = authority.remoteHistoryEpoch === undefined ? this.desktopHistoryVersion : this.remoteSeekVersion
    return version === authority.historyVersion && this.ownsSeek(authority)
  }

  private browserSeekAuthority(startSeq: number, endSeq: number): SeekHistoryAuthority | undefined {
    const historyVersion = this.desktopHistoryVersion
    if (!historyVersion || !Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)
      || startSeq < 0 || endSeq <= startSeq || endSeq - startSeq > DESKTOP_HISTORY_PAGE_SIZE) return undefined
    const authority = {
      generation: this.openGeneration, binding: this.browserHistoryBinding, address: this.sessionAddress(),
      remoteHistoryEpoch: this.historyEpoch, historyVersion,
    }
    if (!this.holdsSeekAuthority(authority)) return undefined
    this.stopObservingSeekAccess ??= this.options.history?.seekCache?.()?.watchSeekAccess(this.sessionId, () => {
      this.retireBrowserSeek()
    })
    return authority
  }

  private retireBrowserSeek(): void {
    this.browserHistoryBinding = { browser: true }
    this.seekRevision++
    this.notifier.markDirty()
  }

  /** @inheritdoc */
  peekHistory(startSeq: number, endSeq: number): SeekHistoryWindow | undefined {
    const authority = this.browserSeekAuthority(startSeq, endSeq)
    if (!authority) return undefined
    const { address, historyVersion } = authority
    const entries = this.options.history?.seekCache?.()?.readSeek(address, historyVersion, startSeq, endSeq)
    return entries && { authority, entries, startSeq, endSeq, historyVersion }
  }

  private async seekBrowserHistory(startSeq: number, endSeq: number): Promise<SeekHistoryWindow | undefined> {
    const events = this.events
    const cut = this.acceptedCut
    const confirmed = (): boolean => this.openState === 'open' && this.historyAvailability === 'confirmed'
    if (!events || !cut || !confirmed()) return undefined
    const authority = this.browserSeekAuthority(startSeq, endSeq)
    if (!authority || cut.historyVersion !== authority.historyVersion || startSeq >= cut.endSeq) return undefined
    const { address, historyVersion } = authority
    endSeq = Math.min(endSeq, cut.endSeq)
    const cache = this.options.history?.seekCache?.()
    const cached = cache?.readSeek(address, historyVersion, startSeq, endSeq)
    if (cached) return { authority, entries: cached, startSeq, endSeq, historyVersion }
    let entries: readonly SessionLiveEventEntry[] | undefined
    try {
      entries = await events.seek(startSeq, endSeq, cut.endSeq - 1, historyVersion)
    } catch (error) {
      if (this.holdsSeekAuthority(authority)) await this.handleHistoryFailure(error)
      return undefined
    }
    if (!entries || !this.holdsSeekAuthority(authority) || !confirmed()) return undefined
    cache?.retainSeek(address, historyVersion, entries)
    return { authority, entries, startSeq, endSeq, historyVersion }
  }

  private acceptRelayVersion(version: string): boolean {
    if (this.remoteSeekVersion !== undefined && this.remoteSeekVersion !== version) {
      void this.invalidateRewoundHistory()
      return false
    }
    this.remoteSeekVersion = version
    return true
  }

  async seekHistory(startSeq: number, endSeq: number): Promise<SeekHistoryWindow | undefined> {
    const binding = this.desktopHistoryBinding
    const desktop = this.options.history?.desktop
    if (desktop === undefined) return this.seekBrowserHistory(startSeq, endSeq)
    if (binding === undefined) return undefined
    const read = {
      generation: this.openGeneration, binding, address: this.sessionAddress(),
      ...(binding.scope === undefined ? {} : { remoteHistoryEpoch: this.historyEpoch }),
    }
    if (!this.ownsSeek(read)) return undefined
    const version = this.desktopHistoryVersion
    const window = binding.scope === undefined
      ? await desktop.localWindow(binding, startSeq, endSeq, version, this.acceptedCut)
      : await desktop.relayWindow(binding, startSeq, endSeq, this.durableEntries.at(-1)?.event.seq, () => this.ownsSeek(read))
    if (window === undefined || !this.ownsSeek(read)) return undefined
    const { historyVersion } = window
    if (this.historyAvailability === 'cached' && this.desktopHistoryVersion !== historyVersion) return undefined
    const valid = binding.scope === undefined ? this.desktopHistoryVersion === historyVersion : this.acceptRelayVersion(historyVersion)
    if (!valid) return undefined
    return {
      entries: historyEntries(window.entries), startSeq: window.startSeq, endSeq: window.endSeq, historyVersion,
      authority: { ...read, historyVersion },
    }
  }

  /**
   * Read the binding identity used for history ownership.
   * @returns the exact ordinary or direct subagent address of this binding.
   */
  historyAddress(): SessionAddress { return this.sessionAddress() }

  /**
   * Reopen under a replacement grant or ordinary compatibility route. An old verified generation cannot publish again.
   * @param previous - grant known before the change.
   * @param connected - whether a new physical follow may start.
   */
  historyAuthorizationChanged(previous: HistoryAuthorization | undefined, connected: boolean): void {
    this.cancelHistoryFallback()
    const address = this.sessionAddress()
    const grant = this.options.history?.presentation(address)
    const current = this.options.history?.authorization(address)
    if (this.historyGrant !== undefined && this.historyGrant !== grant) this.discardHistory()
    if (this.historyGrant === undefined || current === undefined || this.historyFollowPaused !== undefined) {
      this.releaseDesktopHistory(false)
    }
    if (this.openState === 'cold') return
    if (grant !== undefined && this.historyAvailability === 'unavailable') {
      const seed = this.options.history?.read(address, grant)
      if (seed !== undefined) this.installHistorySeed(seed, grant)
    }
    if (connected && (current !== undefined || grant === undefined)) {
      this.resumeHistoryOpening()
      return
    }
    if (grant !== undefined && this.historyAvailability !== 'unavailable') {
      this.pauseHistoryPagination()
      const durable = this.durableWindow()
      const visible = this.eventSource.getSnapshot().entries
      if (visible.length !== durable.length || visible.some((entry, index) => entry !== durable[index])) {
        this.eventSource.replace(this.assistantStream.replace(durable), this.hasMore, this.historyEpoch)
      }
    }
    if (previous?.route === undefined) this.historyFollowPaused = 'local'
    else this.historyFollowPaused = grant === undefined ? 'relay' : 'continuous-relay'
    this.openGeneration++
    const events = this.events
    this.events = undefined
    this.openPromise = null
    this.openState = 'loading'
    void events?.dispose()
    this.notifier.markDirty()
  }

  /** Discard local presentation when a replacement Host cannot confirm its owner. */
  resumeWithoutLocalAuthority(): void {
    if (this.historyFollowPaused !== 'local') return
    this.discardHistory()
    this.resumeHistoryOpening()
  }

  private resumeHistoryOpening(): void {
    const waiting = this.suspendedOpening
    this.suspendedOpening = undefined
    this.historyFollowPaused = undefined
    const opening = this.resync()
    if (waiting !== undefined) void opening.then(waiting.resolve, waiting.reject)
  }

  /** Give a replacement relay event carrier time to announce its route before compatibility follow. */
  resumeHistoryFollow(): void {
    if (this.historyFollowPaused === 'relay' && this.historyFallbackTimer === undefined) {
      this.historyFallbackTimer = setTimeout(() => {
        this.historyFallbackTimer = undefined
        this.historyFollowPaused = undefined
        void this.open()
      }, RELAY_HISTORY_AUTHORIZATION_GRACE_MS)
    }
  }

  /** Cancel compatibility recovery when its authenticated event carrier ends. */
  cancelHistoryFallback(): void {
    clearTimeout(this.historyFallbackTimer)
    this.historyFallbackTimer = undefined
  }

  private finishSuspendedOpening(): void {
    this.suspendedOpening?.resolve(undefined)
    this.suspendedOpening = undefined
  }

  /**
   * Remove visible history and stop the current follow after an access refusal.
   * @param failure - definitive access failure of this address or route.
   */
  revokeHistory(failure: RemoteFailure): void {
    this.cancelHistoryFallback()
    this.finishSuspendedOpening()
    this.historyFollowPaused = undefined
    this.discardHistory()
    if (this.openState === 'cold') return
    this.openGeneration++
    const events = this.events
    this.events = undefined
    this.openPromise = null
    this.openError = failure
    this.openState = 'error'
    void events?.dispose()
    this.notifier.markDirty()
  }

  private installHistorySeed(seed: DurableHistoryWindow, grant: HistoryAuthorization): void {
    this.historyGrant = grant
    this.historyViewKey = seed.viewKey
    this.cachedTailComplete = seed.viewKey !== undefined || seed.cachedTailComplete === true
    this.historyHeader = seed.header
    this.desktopHistoryVersion = seed.historyVersion
    this.historyConfirmed = false
    this.durableEntries = [...seed.entries]
    this.consumedPages = []
    this.baseSeq = SessionLogOffset(seed.entries[0]?.event.seq ?? 0)
    this.hasMore = seed.hasMore
    this.historyWasPartial ||= seed.hasMore
    this.historyAvailability = 'cached'
    this.eventSource.replace(seed.entries, seed.hasMore, this.historyEpoch)
    this.notifier.markDirty()
  }

  private discardHistory(): void {
    this.releaseDesktopHistory(false)
    this.historyEpoch++
    this.openingAuthorization = undefined
    this.historyGrant = undefined
    this.historyHeader = undefined
    this.historyViewKey = undefined
    this.reopenAtTail = false
    this.displayedStart = undefined
    this.acceptedCut = undefined
    this.desktopHistoryVersion = undefined
    this.remoteSeekVersion = undefined
    this.historyConfirmed = false
    this.historyAvailability = 'unavailable'
    this.assistantStream.replace([])
    this.durableEntries = []
    this.consumedPages = []
    this.hasMore = false
    this.baseSeq = SessionLogOffset(0)
    this.clearOlderHistory()
    const visible = this.eventSource.getSnapshot()
    if (visible.entries.length > 0 || visible.hasMore) this.eventSource.replace([], false)
  }

  private durableWindow(): readonly SessionLiveEventEntry[] {
    if (this.consumedPages.length === 0) return this.durableEntries
    return [...this.consumedPages].reverse().flat().concat(this.durableEntries)
  }

  private handleHistoryFailure(error: unknown): Promise<void> | undefined {
    if (!isRemoteFailure(error)) return
    const code: string = error.code
    const grant = this.events?.requestAuthority
    if (code === 'history-version-changed' && this.openState === 'open') return this.invalidateRewoundHistory()
    if (code === 'history-route-changed' && grant?.route !== undefined && grant.route.continuityEpoch === undefined && this.options.history !== undefined) {
      const address = this.sessionAddress()
      // A terminal iterator cannot restart. Replace its logical owner before the Manager handles the old route.
      const events = this.events
      this.events = undefined
      this.openGeneration++
      this.openPromise = null
      this.openState = 'loading'
      this.discardHistory()
      void events?.dispose()
      this.options.history.invalidate(address, grant, error)
      return this.open()
    }
    this.options.history?.invalidate(this.sessionAddress(), grant, error)
    return undefined
  }

  // ---- Private ----

  /** @param generation - openGeneration at launch; stale passes cannot publish after replacement. */
  private async doOpen(generation: number): Promise<void> {
    let cold = this.openState === 'cold'
    this.openState = 'loading'
    this.openError = null
    this.notifier.markDirty()
    if (this.options.history?.desktop !== undefined) {
      await this.checkoutDesktopHistory(generation)
      if (generation !== this.openGeneration) return
    }
    const desktop = this.options.history?.desktop
    const binding = this.desktopHistoryBinding
    const recovery = this.options.history?.recovery
    let opening: AbortSignal | undefined
    // The opening callback closes over this stream, so its type is fixed before it is built.
    const source = (): string => {
      const owners = this.actx?.get('sessions')?.retainInfo(this.sessionId).getSnapshot().connectedBy
      return ['mainView', 'sidechat', 'pendingHero', 'sidebarView', 'recentViews'].find(key => owners && Object.hasOwn(owners, key)) ?? 'other'
    }
    const events: SessionEventStream = new SessionEventStream(this.remote, this.sessionAddress(), {
      ...(/^zr~[0-9a-f]{8}~/u.test(this.sessionId) && this.actx && { relayAdmission: {
        source,
        relieve: () => {
          if (generation === this.openGeneration && this.events === events && ['mainView', 'sidechat', 'pendingHero', 'sidebarView'].includes(source())) {
            this.actx?.emit('session/stream-pressure', this.sessionId)
          }
        },
      } }),
      beforeFollow: (signal) => {
        this.options.history?.assertFollow?.()
        // The Gateway can retry a physical follow without going through Session.open again.
        if (cold) {
          cold = false
          return undefined
        }
        opening = signal
        return recovery?.acquire(this.sessionId, signal, () => { events.restart() })
      },
      ...(desktop === undefined || binding?.scope === undefined || binding.paged !== true ? {} : {
        readRelayPage: async (throughSeq, endSeq) => {
          const startSeq = Math.floor((endSeq - 1) / DESKTOP_HISTORY_PAGE_SIZE) * DESKTOP_HISTORY_PAGE_SIZE
          const epoch = this.historyEpoch
          const page = await desktop.relaySeek(binding, { startSeq, endSeq, throughSeq })
          if (page === undefined || this.desktopHistoryBinding !== binding || generation !== this.openGeneration
            || this.historyEpoch !== epoch || this.events !== events) return undefined
          if (!this.acceptRelayVersion(page.historyVersion)) return undefined
          return { records: page.entries, hasMore: startSeq > 0 }
        },
      }),
      ...(desktop === undefined || binding?.paged !== true || (binding.scope === undefined && this.desktopHistoryCompatibility)
        ? {} : { desktopHistory: {
          versionLost: (compatibility) => {
            if (generation === this.openGeneration && this.events === events) this.invalidateDesktopHistoryVersion(compatibility)
          },
          read: async (request, throughSeq, version) => {
            if (this.desktopHistoryBinding !== binding) return undefined
            const page = await desktop.page(binding, request, throughSeq, version)
            return page === undefined || this.desktopHistoryBinding !== binding
              ? undefined : { records: page.entries, hasMore: page.hasMore }
          },
          opening: async (): Promise<DesktopHistoryStagedOpening | undefined> =>
            this.desktopHistoryCandidate(binding, generation, events),
          // Re-read permission at publication time: a revocation can arrive after the hint.
          available: (): boolean => this.desktopHistoryBinding === binding
          && generation === this.openGeneration && this.events === events && desktop.available(binding),
          revalidate: (opening: DesktopHistoryOpening): Promise<boolean> =>
            this.desktopHistoryBinding === binding && generation === this.openGeneration && this.events === events
              ? desktop.verify(binding, opening) : Promise.resolve(false),
        } }),
      history: () => {
        const authorization = this.options.history?.authorization(this.sessionAddress())
        if (authorization === undefined) return undefined
        const address = this.sessionAddress()
        const held = this.historyGrant !== undefined && this.historyGrant === this.options.history?.presentation(address)
        const candidate = this.options.history?.rewindCandidate?.(address)
        if (candidate?.historyVersion !== undefined) return { authorization, version: candidate.historyVersion, rewound: true }
        const start = this.displayedStart ?? this.options.history?.displayedStart?.(address)
          ?? (held && this.durableEntries.length > 0 ? this.baseSeq : undefined)
        return {
          authorization, ...(start === undefined ? {} : { start }),
          ...(held && this.desktopHistoryVersion !== undefined ? { version: this.desktopHistoryVersion } : {}),
        }
      },
      priorWindow: (version, rewound) => {
        if (rewound) {
          const candidate = this.options.history?.rewindCandidate?.(this.sessionAddress())
          return candidate?.historyVersion === version ? candidate : undefined
        }
        if (this.desktopHistoryVersion !== version || this.historyHeader === undefined || this.historyGrant === undefined
          || this.historyGrant !== this.options.history?.presentation(this.sessionAddress())) return undefined
        return { header: this.historyHeader, entries: this.durableWindow() }
      },
      forgetVersion: () => {
        if (generation !== this.openGeneration || this.events !== events) return
        this.desktopHistoryVersion = undefined
        this.retireBrowserSeek()
      },
      rewound: () => {
        if (generation !== this.openGeneration || this.events !== events) return
        void this.invalidateRewoundHistory().catch((error: unknown) => {
          console.error('[session-controller] rewind history resync failed:', error)
        })
      },
      carrierFailed: () => { this.pauseHistoryPagination() },
      // Runs before the stream accepts the generation and moves its cursor. A staged window
      // that lost its permission here must not commit, or the rejected cursor would become
      // the baseline the ordinary fallback is measured against.
      admitOpening: (page) => {
        if (generation !== this.openGeneration || this.events !== events) return false
        if (page.staged !== true || this.stagedStillAllowed()) return true
        // The opening is refused before it can commit, so the stream is still uncommitted and
        // can wait for an admitted one. Withdrawing the hint makes the next answer the Host's.
        events.retireWarmOpening()
        return false
      },
      publish: (change) => {
        if (generation !== this.openGeneration || this.events !== events) return
        this.acceptEventChange(change)
        if (change.type === 'replace' && opening !== undefined) {
          recovery?.release(opening)
          opening = undefined
        }
      },
      failed: (error) => {
        this.failEventStream(events, generation, error)
      },
    })
    this.events = events
    try {
      await events.open(HISTORY_PAGE_OPTIONS)
      if (generation !== this.openGeneration || this.events !== events) {
        await this.openPromise
        return
      }
      this.openState = 'open'
    } catch (error) {
      if (generation !== this.openGeneration || this.events !== events) {
        await this.openPromise
        return
      }
      if (!isRemoteFailure(error)) throw error
      await this.handleHistoryFailure(error)
      if (generation !== this.openGeneration || this.events !== events) return
      this.events = undefined
      this.openState = 'error'
      this.openError = error
    } finally {
      if (generation === this.openGeneration) this.notifier.markDirty()
    }
  }

  /** Apply one contiguous journal update already reconciled by the Remote stream. */
  private acceptEventChange(change: SessionJournalChange): void {
    switch (change.type) {
      case 'replace':
        this.installWindow(
          change.entries,
          change.hasMore,
          change.page.projections === undefined ? undefined : projectionsBaseline(change.page.projections),
          change.page.assistantStream,
          change.page,
        )
        return
      case 'prepend':
        this.retainDesktopHistory(change.entries, change.page.historyVersion)
        if (this.olderRequest !== null) {
          this.olderRequest.page = { entries: change.entries, hasMore: change.hasMore }
        } else this.prependWindow(change.entries, change.hasMore)
        return
      case 'append':
        this.durableEntries.push(change.entry)
        this.publishAssistantEntry(this.assistantStream.acceptDurable(change.entry))
        return
      case 'assistant-stream':
        this.publishAssistantEntry(this.assistantStream.acceptFrame(change.frame))
    }
  }

  /**
   * Re-read, synchronously, everything a staged window depends on.
   * The stream validated its own awaits, but this callback runs later and is the last point
   * before the held records become visible.
   * @returns Whether this Session still holds the binding and permission the body came from.
   */
  private stagedStillAllowed(): boolean {
    const binding = this.desktopHistoryBinding
    const desktop = this.options.history?.desktop
    return binding !== undefined && desktop !== undefined && desktop.available(binding)
  }

  /** Replace the complete contiguous window and apply page-owned projection metadata. */
  private installWindow(
    entries: readonly SessionLiveEventEntry[],
    hasMore: boolean,
    projections: ProjectionsBaseline | undefined,
    assistantStream: SessionAssistantStreamBaseline | undefined,
    page: Extract<SessionJournalChange, { type: 'replace' | 'prepend' }>['page'],
  ): void {
    const versionChanged = this.desktopHistoryVersion !== undefined && page.historyVersion !== undefined
      && this.desktopHistoryVersion !== page.historyVersion
    const prior = page.authority && (this.desktopHistoryVersion === undefined || this.desktopHistoryVersion === page.historyVersion)
      ? this.durableWindow() : []
    const before = this.eventSource.getSnapshot()
    const reconciled = page.authority && this.historyHeader !== undefined && page.header !== undefined
      ? reconcileHistory(prior, this.historyHeader, entries, page.header)
      : { entries, continuity: 'shared', sharedPrefix: 0 }
    if (versionChanged) {
      this.displayedStart = undefined
      this.options.history?.rewind?.(false)
    }
    if (versionChanged || reconciled.continuity !== 'shared') {
      if (reconciled.continuity === 'branched' && page.authorization !== undefined) this.desktopJournalReplaced = true
      if (this.options.history !== undefined) this.options.history.resetProjections()
      else this.projections.clear()
    }
    // A page used for gap repair shares the physical grant, but only a follow opening establishes it.
    const grant = page.authorization === undefined ? undefined : this.options.history?.presentation(this.sessionAddress())
    // A v4 follow and its private pages attest the same journal. Even on the same
    // route, a replacement must fence pending reads unless it proves continuity.
    const relay = this.desktopHistoryBinding?.scope !== undefined
    if (versionChanged || grant !== this.historyGrant
      || (relay && (page.historyVersion === undefined || page.historyVersion !== this.remoteSeekVersion))) {
      this.historyEpoch++
    }
    if (relay) this.remoteSeekVersion = page.historyVersion
    this.historyGrant = grant
    this.openingAuthorization = page.authorization
    this.historyViewKey = undefined
    this.historyHeader = page.header ?? (page.authorization === undefined ? undefined : this.historyHeader)
    this.desktopHistoryVersion = page.historyVersion
    this.retainDesktopHistory(entries, page.historyVersion)
    // Only an opening the Host itself delivered teaches Main a range a later open may replace.
    const accepted = page.acceptedOpening
    const binding = this.desktopHistoryBinding
    const tail = entries.at(-1)?.event.seq
    if (page.authority && page.staged !== true && binding?.scope !== undefined && tail !== undefined) {
      const startSeq = entries[0]?.event.seq ?? tail
      const held = binding.ticket === this.previewTicket && page.historyVersion !== undefined && !versionChanged
        && reconciled.continuity === 'shared' && prior[0]?.event.seq === startSeq && prior.at(-1)?.event.seq === tail
      if (!held) this.options.history?.desktop?.relayWarm(binding, {
        startSeq, endSeq: tail + 1, throughSeq: tail,
        ...(page.historyVersion === undefined ? {} : { historyVersion: page.historyVersion }),
      })
    }
    this.previewTicket = undefined
    // A window installed without an accepted opening - a gap repair, or a follow that carried
    // no version - says nothing new about the cut. Keeping the previous one is what lets a read
    // stay bounded after such a window lands; a changed version still drops it.
    if (accepted !== undefined && accepted.historyVersion === page.historyVersion) {
      this.acceptedCut = { historyVersion: page.historyVersion, endSeq: accepted.endSeq }
    } else if (this.acceptedCut?.historyVersion !== page.historyVersion) {
      this.acceptedCut = undefined
    }
    if (page.authority && accepted !== undefined && binding?.paged === true && binding.scope === undefined
      && accepted.historyVersion === page.historyVersion) {
      this.options.history?.desktop?.adopt(binding, accepted)
    }
    this.options.history?.rewindCandidate?.(this.sessionAddress(), true)
    this.historyConfirmed = page.authorization !== undefined
    this.cachedTailComplete = false
    this.historyAvailability = 'confirmed'
    this.durableEntries = [...reconciled.entries]
    this.consumedPages = []
    const visible = this.assistantStream.replace(reconciled.entries, assistantStream)
    this.clearOlderHistory()
    this.baseSeq = SessionLogOffset(entries[0]?.event.seq ?? 0)
    this.hasMore = hasMore
    if (entries.length > 0) this.rememberDisplayedStart()
    this.historyWasPartial ||= hasMore
    if (visible.some(entry => entry.event.type === 'turn/start')) this.firstPromptPendingTurn = false
    if (projections !== undefined) this.projections.seed(projections)
    const priorVisibleIsDurable = before.entries.length === prior.length
      && before.entries.every((entry, index) => entry === prior[index])
    if (page.authority && before.historyEpoch === this.historyEpoch && reconciled.continuity === 'shared' && priorVisibleIsDurable
      && visible.length === entries.length && before.hasMore === hasMore && reconciled.sharedPrefix === prior.length) {
      if (entries.length > prior.length) this.eventSource.appendHistory(reconciled.entries.slice(prior.length))
    } else this.eventSource.replace(visible, hasMore, this.historyEpoch)
    // A new follow baseline replaces confirmed optimistic inputs with Host-owned rows.
    // Receipt-backed inputs are accepted, not failed, even if their history is outside this window.
    if (projections !== undefined) {
      for (const [requestId, { receipt }] of this.submissionSettlements) {
        if (receipt !== undefined && receipt.seq <= projections.asOfSeq) {
          this.scheduleObservedRetirement(requestId, receipt.attachments)
        }
      }
    }
    for (const entry of visible) this.observeSubmissionEvent(entry.event)
    if (projections !== undefined) {
      const inbox = projections.values.inbox as InboxState | undefined
      for (const target of ['next-turn', 'next-step'] as const) {
        this.observeSubmissionInsertions(target, inbox?.[target] ?? [], 0, projections.asOfSeq)
      }
    }
    this.notifier.markDirty()
  }

  private retainDesktopHistory(entries: readonly SessionLiveEventEntry[], historyVersion: string | undefined): void {
    const binding = this.desktopHistoryBinding
    const start = entries[0]?.event.seq
    const tail = entries.at(-1)?.event.seq
    if (binding?.paged === true && binding.scope === undefined && start !== undefined && tail !== undefined && historyVersion !== undefined
      && historyVersion === this.desktopHistoryVersion) {
      this.options.history?.desktop?.retain(binding, historyVersion, start, tail + 1)
    }
  }

  private pauseHistoryPagination(): void {
    if (this.historyAvailability === 'confirmed') this.historyAvailability = 'cached'
    this.clearOlderHistory()
  }

  private publishAssistantEntry(result: ClientAssistantStreamResult): void {
    if (result?.type === 'rebaseline') {
      const events = this.events
      if (events !== undefined) {
        this.pauseHistoryPagination()
        events.restart()
      }
      return
    }
    if (result?.type === 'settlement') {
      this.eventSource.settleAssistant(result.attemptId, result.entry)
      this.observeSubmissionEvent(result.entry.event)
      this.notifier.markDirty()
      return
    }
    if (result?.type === 'abandonment') {
      this.eventSource.settleAssistant(result.attemptId)
      this.notifier.markDirty()
      return
    }
    if (result?.type === 'publish') {
      const changed = this.appendLive(result.entry)
      if (result.retireAttemptId !== undefined) this.eventSource.settleAssistant(result.retireAttemptId)
      if (changed || result.retireAttemptId !== undefined) this.notifier.markDirty()
    } else if (result?.type === 'transient') {
      // A live chunk changes no SessionSnapshot field; the event feed alone publishes it.
      this.eventSource.append(result.entry)
    }
  }

  private rememberDisplayedStart(): void {
    if (this.historyGrant === undefined) return
    const previous = this.displayedStart ?? this.options.history?.displayedStart?.(this.sessionAddress())
    this.displayedStart = Math.min(this.baseSeq, previous ?? this.baseSeq)
  }

  /** Prepend one stream-validated history page. */
  private prependWindow(entries: readonly SessionLiveEventEntry[], hasMore: boolean): void {
    if (this.pendingHistory !== null) {
      const pending = this.pendingHistory
      pending.beforeSeq = entries[0] === undefined ? pending.beforeSeq : SessionLogOffset(entries[0].event.seq)
      pending.hasMore = hasMore
      pending.pages.push(entries)
      return
    }
    this.baseSeq = entries[0] === undefined ? this.baseSeq : SessionLogOffset(entries[0].event.seq)
    this.hasMore = hasMore
    if (entries.length > 0) this.rememberDisplayedStart()
    this.historyWasPartial ||= hasMore
    if (entries.length > 0) this.consumedPages.push(entries)
    this.eventSource.prepend(entries, hasMore)
  }

  /** Append one stream-validated live event. */
  private appendLive(entry: SessionLiveEventEntry): boolean {
    const event = entry.event
    const awaitingFirstTurn = this.firstPromptPendingTurn
    if (event.type === 'turn/start') this.firstPromptPendingTurn = false
    this.eventSource.append(entry)
    // After the feed append: the conversation assembly's animation frame is
    // registered by the feed subscribers above, so the echo-retirement frame
    // scheduled here always runs after the durable node became renderable.
    this.observeSubmissionEvent(event)
    return awaitingFirstTurn !== this.firstPromptPendingTurn
  }

  /** Observe durable acceptance even when insertion and claim share one projection notification. */
  private observeSubmissionEvent(event: SessionEventLike): void {
    if (this.submissionSettlements.size === 0) return
    if (event.type === 'agent/inbox/spliced') {
      const { target, start, removedCount = 0, inserted, outcome } = event.data
      for (const [requestId, settlement] of this.submissionSettlements) {
        const receipt = settlement.receipt
        if (receipt?.target !== target || receipt.index === null || receipt.seq >= event.seq) continue
        const removed = receipt.index >= start && receipt.index < start + removedCount
        if (removed && outcome === 'canceled') this.retireFailedSubmission(requestId)
        else settlement.receipt = {
          ...receipt,
          seq: event.seq,
          index: removed ? null : receipt.index < start ? receipt.index : receipt.index + inserted.length - removedCount,
        }
      }
      this.observeSubmissionInsertions(target, inserted, start, event.seq)
      // A queued echo waits for the inbox projection the queue dock renders, which can arrive after this
      // event; retiring it here would empty the dock for a frame. A claim in the same projection notification
      // still retires it through the durable user message.
      for (const message of inserted) this.observeSubmissionMessage(message, false, false)
      return
    }
    if (event.type === 'request/context' || event.type === 'turn/end') {
      for (const [requestId, settlement] of this.submissionSettlements) {
        if (settlement.admitted === undefined && settlement.receipt?.index === null
          && settlement.receipt.seq < event.seq) this.retireFailedSubmission(requestId)
      }
      return
    }
    if (event.type === 'user/message') this.observeSubmissionMessage(event.data, true)
  }

  private observeSubmissionInsertions(target: InboxTarget, messages: readonly UserMessage[], start: number, seq: number): void {
    for (const [index, message] of messages.entries()) {
      const source = message.source
      if (source.kind !== 'user' || !('rpcId' in source)) continue
      const settlement = this.submissionSettlements.get(source.rpcId)
      if (settlement === undefined || settlement.retiring || (settlement.receipt?.seq ?? -1) > seq) continue
      // Either proof accepts a prompt; an Inbox row can reach the Client before the prompt receipt. Later splices
      // move the recorded position, so a canceled splice that removes the row retires its echo, queued ones
      // included; a queued echo otherwise leaves once the queue dock renders its row or its message is admitted.
      settlement.receipt = { target, seq, index: start + index, attachments: attachmentRefsIn(message.content) }
      this.acceptPrompt(source.rpcId)
    }
  }

  private observeSubmissionMessage(message: UserMessage, admitted: boolean, retireQueued = true): void {
    const source = message.source
    if (source.kind !== 'user' || !('rpcId' in source)) return
    const settlement = this.submissionSettlements.get(source.rpcId)
    if (settlement === undefined || settlement.retiring) return
    if (!admitted) {
      if (settlement.placement === 'queued' && retireQueued) {
        this.scheduleObservedRetirement(source.rpcId, attachmentRefsIn(message.content))
      }
      return
    }
    settlement.admitted = attachmentRefsIn(message.content)
    this.retireAdmittedSubmission(source.rpcId)
  }

  /** Retire admitted Chat identities only after stale Inbox rows can no longer reappear. */
  private retireAdmittedSubmission(requestId: SessionRequestId): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement?.admitted === undefined) return
    const receipt = settlement.receipt
    if (receipt?.index === null
      && (this.projections.seqOf('inbox') ?? -1) < receipt.seq) return
    this.scheduleObservedRetirement(requestId, settlement.admitted)
  }

  /** Inbox acceptance retires queued echoes; its watermark completes admitted Chat handoffs. */
  private observeSubmissionInbox(): void {
    if (this.submissionSettlements.size === 0) return
    const inbox = this.projections.get('inbox') as InboxState | undefined
    if (inbox === undefined) return
    const seq = this.projections.seqOf('inbox')
    for (const target of ['next-turn', 'next-step'] as const) {
      if (seq !== undefined) this.observeSubmissionInsertions(target, inbox[target], 0, seq)
      for (const message of inbox[target]) this.observeSubmissionMessage(message, false)
    }
    for (const requestId of this.submissionSettlements.keys()) this.retireAdmittedSubmission(requestId)
  }

  /**
   * Latch one observed settlement and remove the echo an animation frame
   * later. The delay keeps the echo in the snapshot until the frame in which
   * the durable node (whose assembly frame was registered first) is
   * renderable; the render-time rpcId dedupe hides the one-frame overlap.
   */
  private scheduleObservedRetirement(
    requestId: SessionRequestId,
    attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[],
  ): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement === undefined || settlement.retiring) return
    settlement.retiring = true
    scheduleFrame(() => { this.finishSubmission(requestId, { reason: 'observed', attachments }) })
  }

  /** Remove one unsettled echo immediately (prompt rejection, abort, or disposal). */
  private retireFailedSubmission(requestId: SessionRequestId): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement === undefined || settlement.retiring || settlement.admitted !== undefined) return
    settlement.retiring = true
    this.finishSubmission(requestId, { reason: 'failed' })
  }

  private refreshAcceptedSubmissions(): void {
    this.acceptedSubmissions = this.pendingSubmissions
      .filter(echo => this.submissionSettlements.get(echo.requestId)?.accepted === true)
  }

  /** Single removal point: drop the echo, publish, then notify the owner. */
  private finishSubmission(requestId: SessionRequestId, retirement: PendingSubmissionRetirement): void {
    const settlement = this.submissionSettlements.get(requestId)
    /* v8 ignore next -- retiring latches before every schedule, so one settlement never finishes twice. */
    if (settlement === undefined) return
    this.submissionSettlements.delete(requestId)
    this.pendingSubmissions = this.pendingSubmissions.filter(echo => echo.requestId !== requestId)
    if (settlement.accepted) this.refreshAcceptedSubmissions()
    this.notifier.markDirty()
    settlement.onRetire?.(retirement)
  }

  /** Publish a terminal background failure only while this stream still owns the Session. */
  private failEventStream(events: SessionEventStream, generation: number, error: unknown): void {
    if (generation !== this.openGeneration || this.events !== events) return
    if (!isRemoteFailure(error)) throw error
    void this.handleHistoryFailure(error)
    if (generation !== this.openGeneration || this.events !== events) return
    this.openGeneration++
    this.clearOlderHistory()
    this.events = undefined
    this.openPromise = null
    this.openState = 'error'
    this.openError = error
    void events.dispose()
    this.notifier.markDirty()
  }

  private buildSnapshot(): SessionSnapshot {
    const identity = this.projections.values().subagent
    return {
      sessionId: this.sessionId,
      pendingSubmissions: this.acceptedSubmissions,
      running: this.running,
      subagent: this.address === undefined
        ? null
        : {
          address: this.address.mode === 'unknown' && identity != null
            ? { ...this.address, mode: identity.mode }
            : this.address,
        },
      removed: this.removed,
      openState: this.openState,
      openError: this.openError,
      historyAvailability: this.historyAvailability,
      ...(this.historyFollowPaused === undefined ? {} : { historyOffline: true as const }),
      ...(this.historyAvailability === 'cached' && this.cachedTailComplete ? { cachedTailComplete: true as const } : {}),
      historyEpoch: this.historyEpoch,
      ...(this.seekRevision === 0 ? {} : { seekRevision: this.seekRevision }),
      ...this.promptAuthority(),
      ...this.queueAuthority(),
      hasMore: this.hasMore,
      historyWasPartial: this.historyWasPartial,
      loadingOlder: this.loadingOlder,
      historyLoadStatus: this.historyLoadStatus,
      promptError: this.promptError,
      blank: this.blankBit,
      lastAgentError: this.lastAgentError,
      promptAttempted: this.promptAttempted,
      // The flag is set before the receipt; the Session leaves blank only once the Host accepted the prompt.
      awaitingFirstTurn: this.firstPromptPendingTurn && !this.blankBit,
    }
  }

  private queueAuthority(): Pick<SessionSnapshot, 'queueActionsAvailable' | 'queueRouteIdentity'> {
    const available = this.canUpdateQueue() ? { queueActionsAvailable: true as const } : {}
    const grant = this.historyGrant
    if (this.removed || this.address !== undefined || grant === undefined || this.historyAvailability === 'unavailable'
      || this.options.history?.presentation(this.sessionAddress()) !== grant) return available
    const route = grant.route
    if (route !== undefined && !route.continuityEpoch) return available
    // The transport authority changes on reconnect and restart. A persisted
    // draft locates its original Session here and revalidates its receipt via
    // the current authorized route before sending.
    return { ...available, queueRouteIdentity: JSON.stringify([route?.serverId ?? null, this.sessionId]) }
  }

  private promptAuthority(): Pick<SessionSnapshot,
    'mutationAuthority' | 'parkedHistoryOwner' | 'promptHistoryOwner' | 'promptRouteIdentity' | 'promptRouteEpoch'> {
    const grant = this.historyGrant
    if (this.removed || this.address !== undefined || grant === undefined || this.historyAvailability === 'unavailable') return {}
    const address = this.sessionAddress()
    if (this.options.history?.presentation(address) !== grant) return {}
    const route = grant.route
    const opening = this.openingAuthorization
    const live = opening !== undefined && this.openState === 'open' && this.historyAvailability === 'confirmed'
      && this.options.history.authorization(address) === opening
    const retained = {
      promptHistoryOwner: grant.ownerEpoch,
      ...(this.historyAvailability === 'cached' ? { parkedHistoryOwner: grant.ownerEpoch } : {}),
    }
    if (route === undefined) {
      if (grant.supportsExpectedPromptTurn !== true) return {}
      return live && opening.supportsExpectedPromptTurn === true ? { ...retained, mutationAuthority: grant.ownerEpoch } : retained
    }
    if (route.supportsExpectedPromptTurn !== true || !route.continuityEpoch) return {}
    const promptRouteIdentity = JSON.stringify([grant.ownerEpoch, route.serverId, route.continuityEpoch, this.sessionId])
    if (live && opening.route?.supportsExpectedPromptTurn === true) {
      return { ...retained, mutationAuthority: grant.ownerEpoch, promptRouteIdentity, promptRouteEpoch: opening.route.routeEpoch }
    }
    return { ...retained, promptRouteIdentity }
  }

  private sessionAddress(): SessionAddress {
    return this.address === undefined
      ? { kind: 'session', sessionId: this.sessionId }
      : { kind: 'subagent', ...this.address }
  }
}

/** Run one callback on the next animation frame, or a macrotask where no frame clock exists. */
function scheduleFrame(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { fn() })
  else setTimeout(fn, 0)
}

/** Attachment references in one structurally-read content block list, in block order. */
function attachmentRefsIn(content: unknown): readonly (ImageAttachmentRef | FileAttachmentRef)[] {
  if (!Array.isArray(content)) return []
  const refs: Array<ImageAttachmentRef | FileAttachmentRef> = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const candidate = block as { readonly type?: unknown; readonly attachment?: unknown }
    if ((candidate.type === 'image' || candidate.type === 'file')
      && typeof candidate.attachment === 'object' && candidate.attachment !== null) {
      refs.push(candidate.attachment as ImageAttachmentRef | FileAttachmentRef)
    }
  }
  return refs
}

function reconcileHistory(
  prior: readonly SessionLiveEventEntry[],
  priorHeader: SessionWireHeader,
  next: readonly SessionLiveEventEntry[],
  header: SessionWireHeader,
): { entries: readonly SessionLiveEventEntry[]; continuity: 'shared' | 'branched' | 'unknown'; sharedPrefix: number } {
  if (!sameHistoryValue(priorHeader, header)) return { entries: next, continuity: 'branched', sharedPrefix: 0 }
  const priorStart = prior[0]?.event.seq ?? 0
  const nextStart = next[0]?.event.seq ?? 0
  const commonStart = Math.max(priorStart, nextStart)
  const priorEnd = prior.at(-1)?.event.seq ?? -1
  const nextEnd = next.at(-1)?.event.seq ?? -1
  const commonEnd = Math.min(priorEnd, nextEnd)
  if (prior.length > 0 && next.length > 0 && commonStart > commonEnd) {
    return { entries: next, continuity: 'unknown', sharedPrefix: 0 }
  }
  let shared = 0
  for (let seq = commonStart; seq <= commonEnd; seq += 1) {
    if (!sameHistoryValue(prior[seq - priorStart], next[seq - nextStart])) {
      return { entries: withSharedPrefix(), continuity: 'branched', sharedPrefix: 0 }
    }
    shared += 1
  }
  return {
    entries: withSharedPrefix(), continuity: priorEnd > nextEnd ? 'branched' : 'shared',
    sharedPrefix: priorStart === nextStart ? shared : 0,
  }

  function withSharedPrefix(): readonly SessionLiveEventEntry[] {
    if (shared === 0) return next
    const sharedOffset = commonStart - nextStart
    return next.map((entry, index) => index >= sharedOffset && index < sharedOffset + shared
      ? prior[nextStart + index - priorStart] ?? entry : entry)
  }
}
