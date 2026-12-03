/** The Desktop main process retains inactive history for one authenticated Host. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  DesktopHistoryOpening, SessionAddress, SessionHistoryRecord, SessionHistoryRoute, SessionWireHeader,
} from './types.ts'
import type { SessionHistoryCacheBudget } from './history-cache-budget.ts'
import type { RetainableHistoryWindow } from './history-cache-retention.ts'

export { BYTES_PER_MIB, DEFAULT_HISTORY_CACHE_BUDGET, DESKTOP_WARM_OPENING_BYTES, DESKTOP_WARM_OPENING_RECORDS } from './history-cache-budget.ts'
export { cacheEntryOverhead, isBudgetMiB, MAX_HISTORY_CACHE_ENTRIES, MAX_HISTORY_CACHE_RECORDS, retainedWeightWithin, selectHistory } from './history-cache-retention.ts'
export type { DesktopHistoryOpening } from './types.ts'

/** Number of sequence offsets in one Desktop logical page. */
export const DESKTOP_HISTORY_PAGE_SIZE = 256
/** Maximum estimated bytes for one IPC history payload, including its envelope. */
export const DESKTOP_HISTORY_IPC_BYTES = 2 * 1024 * 1024
/** Maximum sequence offsets returned by one validated older-page checkout. */
export const DESKTOP_HISTORY_IPC_RECORDS = 4 * DESKTOP_HISTORY_PAGE_SIZE
/**
 * Maximum sequence offsets one exact seek may name.
 *
 * One logical page is the widest window a deep anchor needs within a single
 * step, and holding the seek to the same size as an aligned page keeps every
 * answer inside what one aligned retention request already covers.
 */
export const DESKTOP_HISTORY_SEEK_RECORDS = DESKTOP_HISTORY_PAGE_SIZE
/**
 * Maximum encoded bytes for one exact seek answer, envelope and field overhead included.
 *
 * This is the same ceiling the private Host already applies to one attested range
 * response, so a retained window and a freshly read one accept and refuse the same
 * windows. It is deliberately far below {@link DESKTOP_HISTORY_IPC_BYTES}: that
 * budget governs a whole older-page checkout, and reusing it here would let several
 * individually valid retention ranges compose into a window the Host would refuse.
 */
export const DESKTOP_HISTORY_SEEK_BYTES = 256 * 1024
/**
 * Envelope allowance inside {@link DESKTOP_HISTORY_SEEK_BYTES}.
 *
 * A seek answer is not just its entries: the range, the generation and the reply
 * discriminators travel beside them. These slots are subtracted before any entry is
 * admitted, so the ceiling bounds the whole answer and not only the record bodies.
 */
export const DESKTOP_HISTORY_SEEK_OVERHEAD = 48 + 5 * 32 + 32 + 8
  + 2 * ('startSeq'.length + 'endSeq'.length + 'historyVersion'.length + 'type'.length + 'requestId'.length)
export type { RetainedWindow } from './history-cache-retention.ts'

/** The structured-cloneable history suffix crossing the Desktop IPC. */
export interface DesktopHistoryWindow extends RetainableHistoryWindow {
  readonly entries: readonly SessionHistoryRecord[]
  /** Local Host receipt for this journal generation, present on the paged Desktop path. */
  readonly historyVersion?: string
}

/** Exact sequence offsets the renderer already obtained through its authorized follow. */
export interface DesktopHistoryRetentionRequest {
  readonly historyVersion: string
  readonly startSeq: number
  readonly endSeq: number
}

/**
 * Exact opening body Main holds for a range the Host acknowledged.
 * It reaches the renderer only beside a follow acknowledgement, never as a seed.
 */
export interface DesktopHistoryStagedOpening extends DesktopHistoryOpening {
  readonly entries: readonly SessionHistoryRecord[]
}

/**
 * One exact half-open target window, independent of the contiguous prepend page.
 *
 * A seek names the offsets it wants instead of the offset to stop before, so a
 * reader can land anywhere in the journal without having read everything from
 * the tail down. That is a different question from {@link DesktopHistoryPageRequest},
 * and its answer must never be prepended into a contiguous window.
 */
export interface DesktopHistorySeekRequest {
  readonly historyVersion: string
  /** Inclusive first offset of the requested window. */
  readonly startSeq: number
  /** Exclusive last offset of the requested window; at most one logical page wide. */
  readonly endSeq: number
}

/**
 * Answer to one {@link DesktopHistorySeekRequest}.
 *
 * It deliberately carries no `hasMore`: a seek result describes only the offsets
 * that were asked for, so nothing here can describe a contiguous window that
 * starts where the previous one ended.
 */
export interface DesktopHistorySeekWindow {
  readonly header: SessionWireHeader
  readonly entries: readonly SessionHistoryRecord[]
  /** Inclusive first offset actually returned. */
  readonly startSeq: number
  /** Exclusive last offset actually returned. */
  readonly endSeq: number
  /** Generation that authorized these offsets. */
  readonly historyVersion: string
}

/** An authorized older window ending immediately before the specified offset. */
export interface DesktopHistoryPageRequest {
  readonly historyVersion: string
  readonly beforeSeq: number
  readonly throughSeq: number
  readonly minMessages: number
  readonly minTurns: number
  readonly maxMessages: number
}

/** A Desktop cache entry requires the window's verified remote sharing epoch when paired. */
export interface DesktopHistoryScope {
  readonly serverId: string
  readonly cacheEpoch: string
  readonly cacheRevision: number
}

/**
 * Encode the paired Host, sharing epoch, and addressed Session.
 * @param address Canonical Session address.
 * @param scope Paired Host grant, or undefined for local history.
 * @returns The deduplication and memory accounting key within one owner.
 */
export function desktopHistoryKey(address: SessionAddress, scope: DesktopHistoryScope | undefined): string {
  const ids = address.kind === 'session' ? [address.sessionId] : [address.parentSessionId, address.childSessionId, address.mode]
  return JSON.stringify([scope?.serverId, scope?.cacheEpoch, address.kind, ...ids])
}

/** One allocation contains metadata only. */
export interface DesktopHistoryAllocation {
  readonly address: SessionAddress
  readonly scope?: DesktopHistoryScope
  readonly estimatedBytes: number
}

/** A projected usage snapshot for the calling window. */
export interface DesktopHistoryUsage {
  readonly revision: number
  readonly budgetBytes: number
  readonly sessionBudgetBytes: number
  readonly usedBytes: number
  readonly entries: readonly DesktopHistoryAllocation[]
}

/** Authorizes one active consumer to return a confirmed result; retired on release or revoke. */
export interface DesktopHistoryCheckout {
  readonly ticket: number
  readonly window?: DesktopHistoryWindow
  /** Main authenticated a local Host with private version support. */
  readonly paged?: true
}

/** Fixed Desktop IPC vocabulary. The native window, live document and Host are identified by main. */
export interface DesktopHistoryCommands {
  withdraw: { args: []; result: void }
  owner: { args: [ownerEpoch: string]; result: boolean }
  route: { args: [route: SessionHistoryRoute]; result: void }
  open: { args: [address: SessionAddress, scope: DesktopHistoryScope | undefined]; result: DesktopHistoryCheckout | undefined }
  release: { args: [ticket: number, window: DesktopHistoryWindow | undefined, reset: boolean]; result: void }
  retain: { args: [ticket: number, range: DesktopHistoryRetentionRequest]; result: void }
  adopt: { args: [ticket: number, opening: DesktopHistoryOpening]; result: void }
  candidate: { args: [ticket: number]; result: DesktopHistoryStagedOpening | undefined }
  verify: { args: [ticket: number, opening: DesktopHistoryOpening]; result: boolean }
  page: { args: [ticket: number, request: DesktopHistoryPageRequest]; result: DesktopHistoryWindow | undefined }
  seek: { args: [ticket: number, request: DesktopHistorySeekRequest]; result: DesktopHistorySeekWindow | undefined }
  revoke: { args: [id: SessionId, scope: DesktopHistoryScope | undefined]; result: void }
  budget: { args: [budget: SessionHistoryCacheBudget, revision: number]; result: void }
  usage: { args: []; result: DesktopHistoryUsage }
}

/** A definitive loss of presentation authority, or a metadata-only cache usage change. */
export type DesktopHistoryNotice = { readonly type: 'usage' } | { readonly type: 'reset' }
  | { readonly type: 'revoked'; readonly scope?: DesktopHistoryScope; readonly sessionId?: SessionId }
  | { readonly type: 'version-invalidated'; readonly sessionId: SessionId }

/** Product-document preload API for the app-wide retention pool. */
export interface DesktopHistoryBridge {
  /**
   * @param command Operation name.
   * @param args Operation arguments.
   * @returns Main's response to the calling window.
   */
  request<K extends keyof DesktopHistoryCommands>(command: K, ...args: DesktopHistoryCommands[K]['args']): Promise<DesktopHistoryCommands[K]['result']>
  /**
   * @param listener Window-local handler.
   * @returns Removes the listener.
   */
  subscribe(listener: (notice: DesktopHistoryNotice) => void): () => void
}
