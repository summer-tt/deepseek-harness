/** Session-owned observable state excluding Conversation target data. */
import type { FileAttachmentRef, PromptQuoteRange } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionHistoryOwner, SessionRequestId } from '../../types.ts'

/** One image displayed by a local submission echo before durable admission. */
export interface PendingSubmissionImage {
  /** Browser-owned preview URL; its lifecycle belongs to the submitter, never this snapshot. */
  readonly previewUrl: string
  /** Browser file name, when the file had one. */
  readonly name?: string
  /** Intrinsic pixel width, when the submitter has probed it. */
  readonly width?: number
  /** Intrinsic pixel height, when the submitter has probed it. */
  readonly height?: number
}

/** Image branch of a local submission echo attachment. */
export interface PendingSubmissionImageAttachment {
  readonly type: 'image'
  readonly value: PendingSubmissionImage
}

/** File branch of a local submission echo attachment. */
export interface PendingSubmissionFileAttachment {
  readonly type: 'file'
  readonly value: FileAttachmentRef
}

/** One attachment displayed by a local submission echo, in prompt order. */
export type PendingSubmissionAttachment =
  | PendingSubmissionImageAttachment
  | PendingSubmissionFileAttachment

/** Client surface selected when a local submission begins. */
export type PendingSubmissionPlacement = 'transcript' | 'queued' | 'steering'

/**
 * One local prompt-submission echo: registered when a submission begins and
 * published once the Host accepts the prompt, so the conversation shows the
 * message before its durable admission completes. Client-memory only — reload
 * and reconnect rebuild the conversation from durable events alone.
 */
export interface PendingSubmission {
  /** The prompt RPC identity; the durable `user/message` source echoes it as `rpcId`. */
  readonly requestId: SessionRequestId
  /** Surface fixed at submission time; Inbox acceptance does not move a Chat echo into the dock. */
  readonly placement: PendingSubmissionPlacement
  /** Client wall-clock ms when the submission began. */
  readonly time: number
  /** Prompt text exactly as it will be sent (one text block). */
  readonly text: string
  /** Explicit quotations in the submitted text, including Markdown prefixes. */
  readonly quoteRanges?: PromptQuoteRange[]
  /** Ordered image previews and durable file metadata matching the prompt attachments. */
  readonly attachments: readonly PendingSubmissionAttachment[]
}

/** History-open lifecycle of a Session event window. */
export type OpenState = 'cold' | 'loading' | 'open' | 'error'

/** History presentation state, independent of follow readiness for operations and pagination. */
export type HistoryAvailability = 'unavailable' | 'cached' | 'confirmed'

/** Send/stop failure surfaced by Session consumers. */
export interface PromptError {
  readonly op: 'send' | 'stop'
  readonly error: RemoteFailure
}

/** Immutable Session lifecycle and control snapshot. */
export interface SessionSnapshot {
  readonly sessionId: SessionId
  /** Local prompt-submission echoes the Host accepted and that are not yet observed as durable events or queue occurrences. */
  readonly pendingSubmissions: readonly PendingSubmission[]
  readonly running: boolean
  readonly subagent: {
    readonly address: SubagentAddress
  } | null
  /** Whether the Host Session list omits this Session: true after `api-session/removed`, false again once the Host adds or lists it. */
  readonly removed: boolean
  readonly openState: OpenState
  readonly openError: RemoteFailure | null
  /** Cached history is visible while its authorized follow opening is pending. Omitted by older sources. */
  readonly historyAvailability?: HistoryAvailability
  /** Follow is suspended. Only locally authorized history can be displayed. */
  readonly historyOffline?: true
  /** The cached feed contains every row shown at release, with no omitted streaming output. */
  readonly cachedTailComplete?: true
  /** Binding-local generation of the history and its associated reading position handles. */
  readonly historyEpoch?: number
  /** Changes when independently displayed history loses authority without a follow replacement. */
  readonly seekRevision?: number
  /** Owner of the accepted verified opening on a carrier supporting staged prompt delivery. */
  readonly mutationAuthority?: SessionHistoryOwner['ownerEpoch']
  /** Owner of verified cached history while waiting for reconnection or a fresh follow baseline. */
  readonly parkedHistoryOwner?: SessionHistoryOwner['ownerEpoch']
  /** Owner of history eligible for staged prompts, stable while the displayed history remains authorized. */
  readonly promptHistoryOwner?: SessionHistoryOwner['ownerEpoch']
  /** Ordinary relay target identity, stable across authorized transport rotation. Omitted for local targets. */
  readonly promptRouteIdentity?: string
  /** Current physical route epoch of an ordinary relay target with mutation authority. */
  readonly promptRouteEpoch?: string
  /** Both the live transport and the current Inbox support queue actions version 2. */
  readonly queueActionsAvailable?: true
  /** Stable Session location for finding a local draft; mutations still require a current authorized route. */
  readonly queueRouteIdentity?: string
  readonly hasMore: boolean
  /** This Client Session has exposed an incomplete history window; remains true across replacements. */
  readonly historyWasPartial: boolean
  /** Whether historyLoadStatus is loading, including Turn-jump requests. */
  readonly loadingOlder: boolean
  /** History request status; pendingConsumption retains an unpublished ordinary page. */
  readonly historyLoadStatus: 'idle' | 'loading' | 'pendingConsumption' | 'error'
  readonly promptError: PromptError | null
  readonly blank: boolean
  readonly lastAgentError: string | null
  /** A prompt call has begun on this Client Session object. */
  readonly promptAttempted: boolean
  /** The first accepted prompt has not reached a durable `turn/start` event. */
  readonly awaitingFirstTurn: boolean
}
