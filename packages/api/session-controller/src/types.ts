/** Browser-safe request, result, and lifecycle vocabulary for the Session Remote service. */

import type {} from '@deepseek-ai/dsh-agent/types'
import type {
  ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType, PromptTextPart,
} from '@deepseek-ai/dsh-attachment'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { LlmAttemptId, MessageId } from '@deepseek-ai/dsh-llm/types'
import type { TextBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionOrigin, SessionSeq, SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap, SessionProjectionSummaryExcluded, SessionProjectionSummaryValues } from '@deepseek-ai/dsh-session-projection/types'
import type { PeerId, Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

export type { SessionListMetadata } from '@deepseek-ai/dsh-session-query/types'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Eligible latest failed turn/end for an empty prompt, or null. */
    conversationContinuation: SessionSeq | null
    /** Latest committed turn start time, including turns requested by another session. */
    sessionLastTurnAt: number | null
    /**
     * Image-intake limits enforced by the Session prompt endpoint. Boot
     * constant, excluded from Session summary payloads: every Session shares
     * it, so a list row would repeat one host-wide fact.
     */
    imageLimits: SessionProjectionSummaryExcluded<ImageAttachmentLimits>
  }
}

/**
 * Summary wire values a Session-list row carries. A `sequenced` block carries
 * every summary key computed at its `asOfSeq`; a `cached` block carries the
 * values the persisted cache holds and may omit keys or trail the Session.
 * The block omits the keys whose unit declares `summary: false`. `kind` and `asOfSeq` are independent facts: `kind` says
 * which sequence space `asOfSeq` belongs to, and therefore how a client may
 * merge the block; `asOfSeq` is the producer's watermark in that space.
 */
export interface SessionProjectionHints {
  /**
   * `sequenced`: the Host's live registry produced the block for an attached
   * Session, so `asOfSeq` is comparable with baselines and frames of the same
   * connection. `cached`: a header-only listing viewed the block from the
   * persisted projection cache, so `asOfSeq` is the stored record's own
   * watermark and must not be compared with the connected Session's values.
   */
  readonly kind: 'cached' | 'sequenced'
  /** Watermark of the block in the sequence space named by `kind`. */
  readonly asOfSeq: number
  /** Provider-validated summary values present in the block; omitted keys remain unknown. */
  readonly values: Partial<SessionProjectionSummaryValues>
}

/** Complete projection values at an exact Session event cursor. */
export interface SessionProjectionBaseline {
  readonly asOfSeq: number
  /** Provider-validated values; omitted keys are absent capabilities at this cut. */
  readonly values: SessionProjectionValues
}

/** Typed known projections plus JSON-safe values contributed outside this compilation face. */
export type SessionProjectionValues = Partial<SessionProjectionMap>
  & Readonly<Record<string, SessionProjectionValue>>

/**
 * Browser-submitted prompt content; the Host promotes image bytes to durable
 * references. File parts carry the opaque receipt returned by a preceding
 * upload on the same Session; the receipt of an image upload enters the
 * message as that image.
 */
export type PromptContentPart =
  | PromptTextPart
  | {
    readonly type: 'image'
    readonly mediaType: ImageMediaType
    readonly data: string
    readonly name?: string
  }
  | { readonly type: 'file'; readonly receiptId: Branded<'file-upload-receipt-id'> }

/** Complete model selection for one Session. */
export interface ModelSelection {
  /** Provider identifier on the target Host. */
  readonly provider: string
  /** Provider-local model identifier. */
  readonly model: string
  /** Requested reasoning level when supported. */
  readonly reasoningEffort?: string
}

/** An effective model route and its supported provider controls. */
export interface ModelConfiguration extends ModelSelection {
  /** Provider-specific inference speed. */
  readonly speed?: string
  /** Provider-supported context size in tokens. */
  readonly contextWindow?: number
}

/** The target is derived from the Session by the serving Host. */
export interface ModelPreferenceRequest {
  readonly sessionId: SessionId
}

/** Omit both route fields to forget the entire Workspace and preset preference. */
export interface ResetModelPreferenceRequest extends ModelPreferenceRequest {
  readonly provider?: string
  readonly model?: string
}

/** Resolved choices for one interactive target. */
export interface ModelPreferenceValue {
  readonly selection: ModelConfiguration
  readonly models: readonly (ModelConfiguration & { readonly source: 'history' | 'default' })[]
}

/** One client-requested mutation of a still-pending queue item. */
export type QueueAction = LegacyQueueAction | AdvancedQueueAction

/** Queue actions available on older Hosts and relays. */
export type LegacyQueueAction =
  | {
    readonly kind: 'edit'
    /** Non-empty text-only replacement content. */
    readonly content: readonly TextBlock[]
  }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

/** Atomic moves and recoverable transfers of ordinary queued prompts. */
export type AdvancedQueueAction =
  | {
    readonly kind: 'move'
    readonly anchorItemId: MessageId
    readonly position: 'before' | 'after'
    readonly expectedQueueRevision: number
  }
  | {
    readonly kind: 'transferEdit'
    /** Client-minted UUID. The Host persists only its digest. */
    readonly transferId: string
    readonly expectedQueueRevision: number
    /** Query for a previously persisted receipt without transferring a pending row. */
    readonly receiptOnly?: true
  }

/** One Session list entry. */
export interface SessionSummary {
  /** Whether this Session currently owns a live Agent. */
  readonly agentAvailable: boolean
  /** Current for attached Sessions; otherwise the persistence format status when reported. */
  readonly formatStatus?: 'current' | 'migration-required'
  readonly sessionId: SessionId
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly parentSessionId?: SessionId
  readonly origin?: SessionOrigin
  readonly cwd?: string
  readonly projections?: SessionProjectionHints
  /** Title verified at an exact cursor in the current stored Session log. */
  readonly titleSnapshot?: { readonly title: string | null; readonly asOfSeq: SessionSeqCursor }
}

/** One session-content search result. */
export interface SessionSearchItem {
  readonly sessionId: SessionId
  readonly snippet: string
}

/** Maximum number of Sessions returned by one search. */
export const SESSION_SEARCH_RESULT_LIMIT = 20

/** Maximum search snippet length in Unicode code points. */
export const SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS = 240

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A wait observation ended before a stopping state; the caller should reread. */
    'session/observation-ended': Record<string, never>
    /** No state arrived before the deadline; a timeout after a state returns its value instead. */
    'session/wait-timeout': Record<string, never>
    'session/model-unavailable': { readonly provider: string; readonly model: string }
    /** The requested identity cannot be reused for this creation. */
    'session/reuse-conflict': { readonly sessionId: SessionId }
    'session/conflict': {
      readonly sessionId: SessionId
      readonly requestedCwd: string
      readonly existingCwd?: string
    }
    'session/projections-unavailable': Record<string, never>
    'session/writer-held': { readonly sessionId: SessionId }
    'session/agent-busy': { readonly reason: string }
    'session/invalid-time-zone': { readonly value: string }
    'session/workspace-attach-failed': { readonly sessionId: SessionId; readonly workspaceId: string }
    'agent-preset/conflict': {
      readonly sessionId: SessionId
      readonly requestedPreset: string
    }
    'session/attachment-invalid': { readonly reason: string }
    'session/queue-item-not-found': { readonly itemId: MessageId }
    'session/queue-edit-receipt-not-found': { readonly itemId: MessageId }
    'session/queue-unsupported': Record<string, never>
    'session/queue-persistence-uncertain': { readonly itemId: MessageId }
    'session/queue-conflict': {
      readonly itemId: MessageId
      readonly reason: 'stale' | 'invalid-anchor' | 'ineligible'
    }
    'session/steer-unavailable': { readonly itemId: MessageId }
    /** The original turn could not accept a new steering input. */
    'session/prompt-turn-unavailable': { readonly sessionId: SessionId; readonly startSeq: SessionSeq }
    'session/prompt-receipt-not-found': { readonly sessionId: SessionId }
    'session/prompt-persistence-uncertain': { readonly sessionId: SessionId }
    'prompt-route-mismatch': { readonly sessionId?: SessionId | undefined }
    'session/title-invalid': { readonly sessionId: SessionId }
    'session/fork-unavailable': { readonly sessionId: SessionId }
    'session/migration-required': { readonly sessionId: SessionId }
    'subagent/not-found': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
    }
    'subagent/catalog-diagnostic': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
      readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
    }
  }
}

/** Session-addressed request for the human-invocable skill catalog. */
export interface SkillListRequest {
  readonly sessionId: SessionId
}

/** One skill available to the Session's human-facing composer. */
export interface SkillEntry {
  /** Absolute SKILL.md path when supplied by a filesystem provider. */
  readonly path?: string
  /** Kebab-case identifier referenced as `/name`. */
  readonly name: string
  /** Short routing description. */
  readonly description: string
  /** Optional extra routing guidance. */
  readonly whenToUse?: string
  /** Whether the same skill is also advertised to the model. */
  readonly modelInvocable: boolean
}

/** Human-invocable skills visible through one Session's composition. */
export interface SkillListValue {
  readonly skills: readonly SkillEntry[]
}

/** Session list request. */
export interface SessionListRequest {
  readonly cursor?: string
  /** The caller consumes relay additions and removals through the Session event stream. */
  readonly incrementalRelay?: boolean
  /** Confirm snapshot delivery only after this connection advertises support. Omit for incremental events alone. */
  readonly relaySnapshotVersion?: 1
  /** Identifies the subscribing event stream. Omit when the stream has no client identity. */
  readonly relayEventClientId?: string
  /** Echo the relay's application-receipt offer on this window's subscription. */
  readonly relaySyncVersion?: 1
  /** Request a fresh snapshot for only this Host. */
  readonly relaySyncServerId?: SessionHistoryRoute['serverId']
  /** A receipt is a separate call and never initiates a list refresh. */
  readonly relaySyncAck?: RelaySyncAck
}

/** Session list response value. */
export interface SessionListValue {
  /** Only these relay Hosts reconcile their rows independently of this local baseline. */
  readonly deferredRelayServers?: readonly SessionHistoryRoute['serverId'][]
  /** An incremental list without this advertisement continues to use individual events. */
  readonly relaySnapshotVersion?: 1
  /** Advertise route-bound snapshots and application receipts for this window. */
  readonly relaySyncVersion?: 1
  /** Hosts requiring an active history route before accepting their titles. */
  readonly relaySyncServers?: readonly SessionHistoryRoute['serverId'][]
  readonly items: readonly SessionSummary[]
}

/** A window's outcome for one delivered snapshot. Carries no Session data. */
export interface RelaySyncAck {
  /** This window retained the exact ordered rows for this applied revision. */
  readonly relayReuseVersion?: 1
  readonly serverId: SessionHistoryRoute['serverId']
  readonly revision: number
  readonly routeEpoch?: string
  readonly result: 'applied' | 'suspended' | 'stale' | 'invalid' | 'incomplete' | 'unauthorized'
}

/** Availability of an individual Host's list on a negotiated window stream. */
export interface RelaySyncState {
  readonly serverId: SessionHistoryRoute['serverId']
  readonly relayEventClientId: string
  readonly requiresRoute: boolean
  readonly state: 'pending' | 'failed' | 'revoked'
}

/** Authorized primary Session rows from a single relay Host on the current connection. */
export interface RelaySessionSnapshot {
  /** Offer ordinal reuse on the next read only after an explicit receipt. */
  readonly relayReuseVersion?: 1
  readonly serverId: SessionHistoryRoute['serverId']
  /** Present only after this client and relay have agreed to delivery receipts. */
  readonly relaySyncVersion?: 1
  /** Identity of the receiving window's current event stream. */
  readonly relayEventClientId?: string
  /** Required when the paired Host provides verified history routes. */
  readonly routeEpoch?: string
  /** Positive monotonic delivery order. The client compares revisions per Host and connection. */
  readonly revision: number
  /** Only a complete read can withdraw omitted rows. */
  readonly complete: boolean
  readonly items: readonly SessionSummary[]
  /** Virtual identities with intervening events that override this read, including removals. */
  readonly changedSessionIds: readonly SessionId[]
}

/** Every item is present in wire order, either inline or by zero-based index into the acknowledged list. */
export type RelaySnapshotFrame = RelaySessionSnapshot | (Omit<RelaySessionSnapshot, 'items'> & {
  readonly reuseRevision: number
  readonly items: readonly (SessionSummary | number)[]
})

/** Session search request. */
export interface SessionSearchRequest {
  readonly query: string
}

/** Session search response value. */
export interface SessionSearchValue {
  readonly items: readonly SessionSearchItem[]
  readonly hasMore: boolean
}

/** Request for a Session for a new conversation. */
export interface SessionCreateRequest {
  /** Opt in for an independent interactive Workspace creation. Named or explicitly seeded Sessions retain their choices. */
  readonly useModelPreferences?: boolean
  /** Workspace the Session joins; exclusive with `cwd`. */
  readonly workspaceId?: WorkspaceId
  /** Directory the Session owns when no Workspace is named. */
  readonly cwd?: string
  /** Blank Session to reuse while it is reusable, or the identity of a new Session when none is stored under it. */
  readonly sessionId?: SessionId
  /** Preset the Session runs, replacing a reused Session's recorded preset; the configured default when omitted. */
  readonly agentPreset?: string
  /** A validated model choice to record for the created or reused Session. */
  readonly initialModelSelection?: ModelSelection
}

/** Host request to create or reuse a blank Session under exactly the supplied identity. */
export interface SessionCreateWithInitialModelRequest extends SessionCreateRequest {
  readonly sessionId: SessionId
  readonly initialModelSelection: ModelSelection
}

/** A local Workspace blank, or the exact existing unsubmitted blank to open again. */
export interface SessionLocalBlankRequest {
  readonly workspaceId: WorkspaceId
  readonly sessionId?: SessionId
  readonly agentPreset?: string
}

/** A window's stable identity for a single interactive open, never a caller-selected Session id. */
export interface SessionAllocateBlankRequest {
  readonly workspaceId: WorkspaceId
  readonly openRequestId: string
  /** Origin relay generation guard, stripped before native allocation. */
  readonly hostObservation?: string
  readonly agentPreset?: string
}

/** Host allocation result indicating whether the same interactive open already had a Session. */
export interface SessionAllocateBlankValue extends SessionCreateValue {
  readonly replayed: boolean
}

/** Target an ordinary Session, optionally requiring the generation observed by the caller. */
export interface SessionDraftRequest {
  readonly sessionId: SessionId
  readonly draftGeneration?: string
}

/** Replace the given draft version with a serialized document, or clear it with an empty string. */
export interface SessionWriteDraftRequest extends SessionDraftRequest {
  readonly version: number
  readonly document: string
  readonly summary: string
  readonly attachmentCount: number
  readonly title?: string
}

/** Draft metadata for listing edits and viewer counts without transferring the editor document. */
export interface SessionDraftSummary {
  readonly sessionId: SessionId
  readonly generation?: string
  readonly configured?: boolean
  readonly version: number
  readonly updatedAt: number
  readonly summary: string
  readonly attachmentCount: number
  readonly title?: string
  readonly viewers: number
}

/** Complete shared input snapshot including the most recently accepted draft version, if any. */
export interface SessionDraftValue extends SessionDraftSummary {
  readonly document: string
  readonly sentVersion?: number
  /** With a generation, permits same-Session image receipts. Otherwise upload draft chunks. */
  readonly imageReceiptReuse?: true
}

/** Select the Workspace whose accessible Session drafts to list. */
export interface SessionDraftListRequest {
  readonly workspaceId: WorkspaceId
}

/** Nonempty draft summaries ordered from newest to oldest edit. */
export interface SessionDraftListValue {
  readonly items: readonly SessionDraftSummary[]
}

/** Download a chunk, upload base64 data with a total, or copy an image from this Host. */
export interface SessionDraftBlobRequest extends SessionDraftRequest {
  readonly blobId: string
  readonly offset: number
  readonly data?: string
  readonly total?: number
  /** Replaces data at offset zero. Requires draftGeneration, total and the original file's lowercase SHA-256 hex. */
  readonly imageReceipt?: {
    readonly receiptId: Branded<'file-upload-receipt-id'>
    readonly sha256: string
    readonly mediaType: ImageMediaType
  }
}

/** Upload acknowledgement with the next byte offset, or base64 download data at the requested offset. */
export interface SessionDraftBlobValue {
  readonly blobId: string
  readonly offset: number
  readonly total: number
  readonly data?: string
  /** At offset zero, retry with original file chunks. Absent on successful transfers. */
  readonly reuseUnavailable?: true
}

/** Workspace-scoped stash operations. Only stash, upload, restore and check address a live draft. */
export interface DraftStashRequest {
  readonly workspaceId: WorkspaceId
  readonly action: 'list' | 'read' | 'blob' | 'claim' | 'finish' | 'release' | 'delete' | 'rename' | 'stash' | 'restore' | 'check' | 'upload'
  readonly sessionId?: SessionId
  readonly draftGeneration?: string
  readonly version?: number
  readonly requestId?: string
  readonly id?: string
  readonly blobId?: string
  readonly offset?: number
  readonly total?: number
  readonly data?: string
  readonly document?: string
  readonly summary?: string
  readonly attachmentCount?: number
  readonly title?: string
  readonly preset?: string
  readonly cursor?: string
  readonly search?: string
}

/** Metadata only. Images are fetched in bounded chunks with the blob action. */
export interface DraftStashItem {
  readonly id: string
  readonly createdAt: number
  readonly preset?: string
  readonly title?: string
  readonly summary: string
  readonly attachmentCount: number
  readonly imageCount: number
}

/** A page, one entry, one chunk, a committed draft, or an empty acknowledgement. */
export interface DraftStashValue {
  readonly items?: readonly DraftStashItem[]
  readonly cursor?: string
  readonly total?: number
  readonly item?: DraftStashItem
  readonly document?: string
  readonly blob?: SessionDraftBlobValue
  readonly draft?: SessionDraftValue
}

/** Session creation response value. */
export interface SessionCreateValue {
  /** The created or reused Session, which may differ from the requested `sessionId`. */
  readonly sessionId: SessionId
  /** Preset the Session runs, when the deployment composes a preset roster. */
  readonly agentPreset?: string
}

/** Session model-selection request. */
export interface SessionSelectModelRequest extends ModelSelection {
  readonly sessionId: SessionId
}

/** Accepted model selection after Host resolution. */
export interface SessionSelectModelValue {
  readonly selected: ModelSelection
}

/** Session rename request. */
export interface SessionRenameRequest {
  readonly sessionId: SessionId
  readonly title: string
}

/** Normalized title and the durable event position that committed it. */
export interface SessionRenameValue {
  readonly title: string
  readonly seq: number
}

/** Session fork request. */
export interface SessionForkRequest {
  readonly sessionId: SessionId
  /** Exact inclusive source event seq; omission selects the latest completed-turn prefix. */
  readonly atSeq?: number
  /** False asks the Host to check for required migration before forking. Defaults to true. */
  readonly allowMigration?: boolean
  /** Durable classification of the child; omission creates an ordinary Session. */
  readonly origin?: 'side'
}

/** Identity of a newly forked Session. */
export interface SessionForkValue {
  readonly sessionId: SessionId
}

/** Session prompt request. */
export interface SessionPromptRequest {
  readonly draftGeneration?: string
  /** Only interactive submissions of an acknowledged shared draft supply its version. */
  readonly draftVersion?: number
  /** Client-minted identity persisted on the accepted inbox input, including empty continuation. */
  readonly requestId: SessionRequestId
  readonly sessionId: SessionId
  readonly mode: 'queue' | 'steer'
  /**
   * Require the exact active, non-aborted Session turn for a nonempty `steer` prompt.
   * Omit for ordinary delivery. A committed request receipt takes precedence over this condition.
   */
  readonly expectedTurn?: { readonly startSeq: SessionSeq }
  /** Route epoch required by one staged relay prompt and removed before forwarding to the Host. */
  readonly expectedRouteEpoch?: string
  /** Non-whitespace text or attachments; an empty array continues an eligible failed idle Session. */
  readonly content: readonly PromptContentPart[]
  readonly clientTimeZone?: string
  /** Send a recovered draft with durable acknowledgement, or check its prior acknowledgement. */
  readonly queueEditDelivery?: 'send' | 'check'
}

/** Receipt after one prompt enters the target Agent inbox. */
export interface SessionPromptValue {
  readonly accepted: true
}

/** Durable image read request. */
export interface SessionAttachmentRequest {
  /** Gateway permission scope only; neither Session existence nor its image references are checked. */
  readonly sessionId: SessionId
  readonly attachment: ImageAttachmentRef
}

/** Durable image read response value. */
export interface SessionAttachmentValue {
  /** Supplied reference after ID, format, byte length, and dimensions verification; display fields are preserved. */
  readonly attachment: ImageAttachmentRef
  readonly data: string
}

/** Pending queue mutation request. */
export interface SessionUpdateQueueRequest {
  readonly sessionId: SessionId
  readonly itemId: MessageId
  readonly action: LegacyQueueAction
}

/** Advanced queue mutation routed to a Host that implements this protocol. */
export interface SessionUpdateQueueAdvancedRequest {
  readonly sessionId: SessionId
  readonly itemId: MessageId
  readonly action: AdvancedQueueAction
  /** Current relay route, verified and removed by the relay before calling the Host. */
  readonly queueRouteEpoch?: string
}

/** Receipt after one pending queue mutation commits. */
export interface SessionUpdateQueueValue {
  readonly accepted: true
  /** Current next-turn revision, present for advanced actions. */
  readonly queueRevision?: number
  /** Original ordered content after a successful transfer or receipt lookup. */
  readonly editContent?: UserMessage['content']
}

/** Active-turn cancellation request. */
export interface SessionCancelRequest {
  readonly sessionId: SessionId
}

/** Receipt after cancellation is admitted to the live Agent. */
export interface SessionCancelValue {
  readonly accepted: true
}

/** Client-minted prompt identity used to reconcile optimistic and durable messages. */
export type SessionRequestId = Branded<'session-request-id'>

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Browser prompt correlation, optional Host-validated time zone, and the
     * caller that submitted the prompt. `principal` is written only for a
     * caller other than the owner, so an absent `principal` means the owner.
     */
    'user-rpc': { kind: 'user'; rpcId: SessionRequestId; clientTimeZone?: string; principal?: Principal }
    /** Empty retry user message with browser prompt correlation and caller metadata. */
    'retry-rpc': { kind: 'retry'; rpcId: SessionRequestId; clientTimeZone?: string; principal?: Principal }
  }
}

/** Durable identity selecting an ordinary Session or one direct subagent child. */
export type SessionAddress =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | {
    readonly kind: 'subagent'
    readonly parentSessionId: SessionId
    readonly childSessionId: SessionId
    readonly mode: 'one-shot' | 'continuable' | 'unknown'
  }

/** One non-activating Session projection read. */
export interface SessionProjectionsRequest {
  readonly sessionId: SessionId
}

/** Exact projections carry their event cut; required migration returns sequence-free cache hints. Null means absent. */
export type SessionProjectionsValue =
  | (SessionProjectionBaseline & { readonly kind: 'sequenced' })
  | { readonly kind: 'migration-required'; readonly values: SessionProjectionValues }
  | null

/** One raw Session event in the Remote journal. */
export interface SessionEventEntry {
  readonly type: 'event'
  readonly event: SessionWireEvent
}

/** Current logical Session metadata carried on the browser wire. */
export interface SessionWireHeader {
  readonly version: number
  readonly id: SessionId
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: SessionId
  /** Whether the Session contains a fork-inherited prefix. */
  readonly isSeeded: boolean
  readonly origin?: SessionOrigin
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

/** Browser wire surface operation; replacement endpoints are earlier event seqs in surface order. */
export type SessionWireSurfaceOp =
  | 'append'
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

/** One history-page record with compact Assistant streams embedded inside events. */
export type SessionHistoryRecord = SessionEventEntry

/**
 * Exact Session event envelope accepted by the Client journal adapter.
 * Surface events require surfaceOp; only non-Assistant surface events may cite earlier sources.
 * Durable readers own recognition of merge-extensible event names.
 */
export interface SessionWireEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: JsonValue
  readonly ignorable?: true
  /** Earlier sources on current surface events; opaque JSON on unknown ignorable events. */
  readonly sourceEventSeqs?: JsonValue
  /** Canonical placement on current surface events; opaque JSON on unknown ignorable events. */
  readonly surfaceOp?: JsonValue
}

/** Opt in to a bounded history transfer. Every continuation pins the first reply's version. */
export interface HistoryChunkRequest {
  /** Byte offset into the UTF-8 JSON records array, starting at zero. */
  readonly offset: number
  /** Required on continuations only. */
  readonly version?: string
}

/** A physical slice of one versioned records array. */
export interface HistoryChunk {
  /** Offset and complete size before base64 encoding. */
  readonly offset: number
  readonly totalBytes: number
  /** Canonical base64 of this slice, which can split a UTF-8 code point. */
  readonly data: string
  /** Lowercase hex digest of the complete UTF-8 records array. */
  readonly sha256: string
}

/** A backward history page, aligned to messages unless a browser requests an exact event count. */
export interface SessionPageRequest {
  readonly address: SessionAddress
  /**
   * Inclusive log cut; omission selects the observed log end. A follow opening
   * reports the cut it covered so a caller can pin the same point.
   */
  readonly throughSeq?: number
  readonly beforeSeq?: number
  readonly maxMessages?: number
  /**
   * Read up to 256 events immediately before `beforeSeq` at an explicit `throughSeq` cut.
   * Verified browser pages only. Replaces message alignment and excludes `turnWindow`.
   * Send `maxMessages` as well for Hosts that only support message alignment.
   */
  readonly maxEvents?: number
  /** Request a process-local history version after the private Desktop Host advertises support. */
  readonly localHistoryVersion?: true
  /** Opt in to history continuity checks on the authenticated local browser connection. */
  readonly browserHistoryVersion?: true
  /** Ask the Host to identify a common prefix with this earlier version. */
  readonly knownHistoryVersion?: string
  /** Request one aligned relay page carrying the serving Host's current history version. */
  readonly remoteHistoryPageVersion?: 4
  /** Private relay page reads may opt in to bounded transfers of larger records. */
  readonly historyChunk?: HistoryChunkRequest
  /** Check whether a previously read relay page still belongs to the current version. */
  readonly ifRemoteHistoryVersion?: string
  /** Relay request for an authoritative Host read. Omit for the relay's ordinary pagination policy. */
  readonly verifiedHistoryWindow?: true
  /** Expected relay route epoch for a verified read. The relay checks and removes it before forwarding. */
  readonly historyRouteEpoch?: string
  /** Stop at a Turn start after both minima, unless maxMessages or history exhaustion wins. */
  readonly turnWindow?: {
    /** Minimum append-origin user/assistant messages; must not exceed maxMessages. */
    readonly minMessages: number
    /** Minimum Turn starts crossed, including the partial Turn at beforeSeq. */
    readonly minTurns: number
  }
}

/**
 * Half-open event range of one local Desktop opening the caller already holds,
 * keyed by the history version that authorized those bytes.
 */
export interface DesktopHistoryOpening {
  /** Process-local history version that authorized the held bytes. */
  readonly historyVersion: string
  /** Inclusive first seq held by the caller. */
  readonly startSeq: number
  /** Exclusive last seq held by the caller; an acknowledged opening ends at the opening cursor plus one. */
  readonly endSeq: number
}

/** One live event request for a durable Session address. */
export interface SessionFollowRequest extends Pick<SessionPageRequest,
  'maxMessages' | 'turnWindow' | 'localHistoryVersion' | 'browserHistoryVersion' | 'knownHistoryVersion'
  | 'verifiedHistoryWindow' | 'historyRouteEpoch' | 'remoteHistoryPageVersion'> {
  readonly address: SessionAddress
  /** Extend the opening page to this non-negative safe integer seq if the whole expanded window fits. */
  readonly historyWindowStart?: number
  /** Exclusive end of a contiguous browser window held from historyWindowStart under knownHistoryVersion. */
  readonly knownHistoryEndSeq?: number
  /** Request background activation; omission leaves the read passive. */
  readonly activate?: boolean
  /** Include process-local assistant presentation frames for the Web client. */
  readonly assistantStream?: true
  /**
   * Local Desktop caller's description of the opening bytes it already holds.
   * The Host acknowledges it only when this exact request recomputes the same
   * version and the same half-open range; every other outcome is the ordinary
   * opening, unchanged byte for byte.
   */
  readonly desktopHistoryOpening?: DesktopHistoryOpening
}

/** One active assistant attempt in a reconnect opening snapshot. */
export interface SessionAssistantStreamAttempt {
  readonly attemptId: LlmAttemptId
  /** Last durable Session seq observed when this attempt started. */
  readonly startedAfterSeq: SessionSeqCursor
  readonly turn: number
  readonly step: number
  /** Dense position expected for the next live chunk frame. */
  readonly nextIndex: number
  /** Compact detached stream accumulated at this opening revision. */
  readonly stream: readonly JsonValue[]
}

/** Complete process-local assistant state at one follow opening. */
export interface SessionAssistantStreamBaseline {
  readonly revision: number
  readonly activeAttempt?: SessionAssistantStreamAttempt
}

/** Browser wire form of one process-local assistant frame. */
export type SessionAssistantStreamFrame =
  | {
    readonly type: 'start'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly startedAfterSeq: SessionSeqCursor
    readonly turn: number
    readonly step: number
  }
  | {
    readonly type: 'chunk'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly index: number
    readonly time: number
    readonly chunk: JsonValue
  }
  | {
    readonly type: 'end'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    /** Number of chunk frames represented by this terminal marker. */
    readonly index: number
    readonly outcome:
      | {
        readonly kind: 'committed'
        readonly eventType: 'assistant/message' | 'assistant/attempt'
        readonly seq: number
      }
      | { readonly kind: 'abandoned' }
  }

/** One contiguous backwards page of a Session log. */
export interface SessionPage {
  readonly records: readonly SessionHistoryRecord[]
  readonly hasMore: boolean
}

/** Complete opening window followed by ordered durable events and opted-in assistant frames. */
export type SessionFollowFrame =
  | {
    readonly type: 'snapshot'
    readonly header: SessionWireHeader
    readonly cursor: number
    readonly records: readonly SessionHistoryRecord[]
    readonly hasMore: boolean
    /** Process-local Desktop history version for this exact cut, when available. */
    readonly historyVersion?: string
    /** Exact prior version and exclusive prefix end confirmed by the serving Host. */
    readonly previousHistoryVersion?: string
    readonly unchangedBeforeSeq?: number
    /**
     * Acknowledgement of the caller's `desktopHistoryOpening`. Present only when
     * this opening reproduced that exact version and range; `records` is then
     * empty because the caller already holds them. Every other opening omits it
     * and carries its records as usual.
     */
    readonly desktopHistoryOpening?: DesktopHistoryOpening
    /** Acknowledged browser window. Records start at its last held event for overlap verification. */
    readonly knownHistoryEndSeq?: number
    readonly projections: SessionProjectionBaseline
    readonly assistantStream?: SessionAssistantStreamBaseline
  }
  | SessionEventEntry
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }

/** Complete live control baseline emitted once per control stream generation. */
export interface SessionControlBaseline {
  readonly projections: Readonly<Record<SessionId, SessionProjectionBaseline>>
}

/**
 * Projection changes published for one driven Session event: the Host emits one
 * update per driven event that publishes at least one client-visible view; a
 * batch append publishes only at the log's end, carrying the batch's final values.
 */
export interface SessionProjectionUpdate {
  readonly sessionId: SessionId
  /** Seq of the driven event: the log watermark every listed value reflects through. */
  readonly seq: number
  /**
   * One entry per client-visible key whose view the event published, in
   * registration order without duplicate keys, with the key's new value as
   * `val`: a key appears when its view changed by `Object.is` since the prior
   * publication, or when the unit is compared for the first time. A key absent
   * from `changes` is unchanged; unlike a baseline, absence does not mean an
   * absent capability.
   */
  readonly changes: readonly { readonly key: string; readonly val: SessionProjectionValue }[]
}

/** Host-wide live state stream. Each generation starts with exactly one baseline. */
export type SessionControlFrame =
  | { readonly type: 'baseline'; readonly value: SessionControlBaseline }
  | ({ readonly type: 'projection' } & SessionProjectionUpdate)

/** One pending live-Agent inbox item, preserving placement and content order. */
export interface SessionQueuedItem {
  readonly id: MessageId
  readonly placement: 'queued' | 'steering' | 'context'
  readonly rpcId?: SessionRequestId
  readonly content: readonly JsonValue[]
}

/** State-owned classification of pending forwarded Remote events. */
export type SessionPendingInput = 'approval' | 'question' | 'other'

/** Passive Session state; a missing live Agent has no readable queue. */
export interface SessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly SessionQueuedItem[] | null
  /**
   * Pending Remote requests sampled when this state was read. A pending change alone does not
   * trigger `observeState`; `wait` refreshes on its own interval.
   */
  readonly pendingInput: readonly SessionPendingInput[]
}

/** Session identity for a passive state read or subscription. */
export interface SessionStateRequest {
  readonly sessionId: SessionId
}

/** Wait bounds and assistant output window; timeout omission uses the fixed 30-second default. */
export interface SessionWaitRequest extends SessionStateRequest {
  readonly timeoutMs?: number
  /** Exclusive output cursor; omission includes all available assistant records. */
  readonly afterSeq?: number
  /** Positive assistant-record limit; omission uses the history message budget. */
  readonly maxMessages?: number
}

/** Assistant messages after afterSeq through the stopping state's cursor, newest first. */
export interface SessionWaitOutput {
  readonly records: readonly SessionHistoryRecord[]
  /** More eligible assistant messages exist in the selected interval. */
  readonly truncated: boolean
}

/** A stopping condition, the last complete passive state and its bounded assistant output. */
export interface SessionWaitValue {
  readonly reason: 'idle' | 'input-required' | 'timeout'
  readonly state: SessionState
  readonly output: SessionWaitOutput
}

/**
 * One `session.events` page (or its deprecated `page` alias) with its inclusive cut:
 * the supplied `throughSeq`, otherwise the log end it was read at.
 */
export interface SessionEventsPage extends SessionPage, HistoryPrefix {
  readonly cursor: number
  /** Process-local Desktop history version for this exact cut, when available. */
  readonly historyVersion?: string
}

/** A bounded half-open event range requested by Desktop Main. */
export interface DesktopHistoryVersionRange {
  /** A partial transfer of the same half-open interval. */
  readonly historyChunk?: HistoryChunkRequest
  readonly startSeq: number
  readonly endSeq: number
}

/** A Host-confirmed common prefix. Both fields are omitted when continuity is unknown. */
export interface HistoryPrefix {
  /** Earlier version of the same live Session. */
  readonly previousHistoryVersion?: string
  /** First sequence not covered by this confirmation. */
  readonly unchangedBeforeSeq?: number
}

/** Private Desktop Host receipt for the current exact history generation. */
export interface DesktopHistoryVersionReceipt extends HistoryPrefix {
  /** Present instead of records during a partial transfer. */
  readonly historyChunk?: HistoryChunk
  readonly version: string
  /** Highest cut from an attested exact response. */
  readonly cursor: number
  /** Current live journal cut, which can advance before another exact response. */
  readonly liveCursor: number
  /** Canonical header and records are returned together for a requested range. */
  readonly header?: SessionWireHeader
  readonly records?: readonly SessionHistoryRecord[]
}

/** Address for a passive event subscription. */
export interface SessionObserveEventRequest {
  readonly address: SessionAddress
}

/** Readiness confirms subscription only; event continuity starts with the first delivered event. */
export type SessionEventFrame =
  | { readonly type: 'ready' }
  | SessionEventEntry

/** Projection changes published for one driven event of the observed Session. */
export type SessionProjectionChange = { readonly type: 'projection' } & Omit<SessionProjectionUpdate, 'sessionId'>

/** Subscription readiness without a baseline, followed by one change frame per driven event. */
export type SessionProjectionFrame =
  | { readonly type: 'ready' }
  | SessionProjectionChange

/** Current authenticated Web browser Peer and capabilities of its local Host. */
export interface SessionHistoryOwner {
  readonly ownerEpoch: PeerId
  readonly supportsHistoryWindowStart: true
  /** Present when the local Host enforces `expectedTurn` on `session/prompt`. */
  readonly supportsExpectedPromptTurn?: true
}

/** A relay route's current history authorization. */
export interface SessionHistoryRoute {
  readonly serverId: string
  readonly routeEpoch: string
  readonly available: boolean
  /** Stable only across transient losses of the same backing authorization. */
  readonly continuityEpoch?: string
  /** Desktop cache authorization shared by all event streams for the same verified pairing. */
  readonly cacheEpoch?: string
  /** Host-process order of Desktop cache authorizations for this paired Host. */
  readonly cacheRevision?: number
  /** Definitively revoked Desktop cache authorization, independent of this stream's route. */
  readonly revokedCacheEpoch?: string
  /** Present when the relay and paired Host can enforce conditional prompt delivery. */
  readonly supportsExpectedPromptTurn?: true
  /** Present when the relay and paired Host support advanced queue actions on this route. */
  readonly queueActionsVersion?: 2
  /** The current verified event leg supports attested aligned pages. */
  readonly historyPageVersion?: 4
  /** An unavailable transport whose previously verified authorization can still resume. */
  readonly suspended?: true
}

/** Identifies a Session affected by a history change on the given relay route. */
export interface SessionHistoryInvalidation extends Pick<SessionHistoryRoute, 'serverId' | 'routeEpoch'> {
  readonly sessionId: SessionId
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertPeerEvents {
    /**
     * Announces local Session capabilities to the authenticated Web browser Peer on each event stream opening.
     * @param owner - the current browser Peer's anonymous epoch and local Host capabilities.
     */
    'api-session/history-owner'(owner: SessionHistoryOwner): void
    /**
     * Reports the availability of history authorization for a paired Host route.
     * @param route - virtual Host identity, authorization epoch, and availability.
     */
    'api-session/history-route'(route: SessionHistoryRoute): void
    /**
     * Revokes history access to a Session and its dependent addresses on one paired Host route.
     * @param invalidation - virtual Host identity, authorization epoch, and virtual Session identity.
     */
    'api-session/history-unshared'(invalidation: SessionHistoryInvalidation): void
    /**
     * Reports a rewind on a still-authorized relay route.
     * @param invalidation - virtual Host identity, authorization epoch, and rewound Session identity.
     */
    'api-session/history-rewound'(invalidation: SessionHistoryInvalidation): void
    /**
     * Reconcile the visible primary Sessions of a paired Host after the client opts in.
     * @param snapshot - relay-scoped list and identities protected by newer events.
     */
    'api-session/relay-snapshot'(snapshot: RelaySnapshotFrame): void
    /**
     * Report a pending, failed or revoked remote catalog on a negotiated event stream.
     * @param notice - the receiving window and the affected Host's route requirement.
     */
    'api-session/relay-sync-state'(notice: RelaySyncState): void
    /**
     * A relay refreshed the title projection for a visible Session.
     * @param sessionId - addressed Session identity.
     * @param hints - a title-only block from the owning Host's list response.
     */
    'api-session/title-refreshed'(sessionId: SessionId, hints: SessionProjectionHints): void
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A Session became visible or its Agent was created or disposed.
     * Consumers upsert the summary and replace its current running and availability state.
     * @mode emit
     * @param summary - current list row for the Session.
     */
    'api-session/added'(summary: SessionSummary): void
    /**
     * A Session left the live Host registry.
     * @mode emit
     * @param sessionId - removed Session identity.
     * @param source - present for a removal already covered by a relay snapshot.
     */
    'api-session/removed'(sessionId: SessionId, source?: { readonly relayRevision: number }): void
    /**
     * One Agent changed running state.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param running - whether the Agent is running.
     * @param source - present for a transition already covered by a relay snapshot.
     */
    'api-session/status'(sessionId: SessionId, running: boolean, source?: { readonly relayRevision: number }): void
    /**
     * A committed turn start or human-authored message advanced Session list activity.
     * @mode emit
     * @param sessionId - addressed Session identity.
     * @param updatedAt - committed activity time used for list ordering.
     */
    'api-session/activity'(sessionId: SessionId, updatedAt: number): void
    /**
     * One Agent failed outside a durable turn position.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param message - user-safe failure chain.
     */
    'api-session/error'(sessionId: SessionId, message: string): void
  }
}

/** JSON-compatible projection value accepted by list consumers. */
export type SessionProjectionValue = JsonValue
