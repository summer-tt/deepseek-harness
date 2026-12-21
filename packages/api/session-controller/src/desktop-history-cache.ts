/** The Desktop main process retains inactive history for one authenticated Host. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  DesktopHistoryOpening, SessionAddress, SessionHistoryRecord, SessionHistoryRoute, SessionWireHeader,
} from './types.ts'
import type { SessionHistoryCacheBudget } from './history-cache-budget.ts'
import type { RetainableHistoryWindow } from './history-cache-retention.ts'

export { BYTES_PER_MIB, DEFAULT_HISTORY_CACHE_BUDGET, DESKTOP_WARM_OPENING_BYTES, DESKTOP_WARM_OPENING_RECORDS } from './history-cache-budget.ts'
export { cacheEntryOverhead, isBudgetMiB, MAX_HISTORY_CACHE_ENTRIES, retainedWeightWithin, selectHistory } from './history-cache-retention.ts'
export type { DesktopHistoryOpening } from './types.ts'

/** Number of sequence offsets in one Desktop logical page. */
export const DESKTOP_HISTORY_PAGE_SIZE = 256
/** Maximum estimated bytes for one IPC history payload, including its envelope. */
export const DESKTOP_HISTORY_IPC_BYTES = 2 * 1024 * 1024
/** Maximum estimated heap for a legacy single-reply private Host window. */
export const DESKTOP_HISTORY_PRIVATE_WINDOW_BYTES = 1024 * 1024

/**
 * Include the continuation flag in the legacy private window's estimated heap.
 * @param header Session header the entries belong to.
 * @param entries Entries the window holds.
 * @param startSeq Inclusive first offset of the window.
 * @returns The payload both paths measure.
 */
export function seekWindowShape(
  header: SessionWireHeader, entries: readonly SessionHistoryRecord[], startSeq: number,
): { readonly header: SessionWireHeader; readonly entries: readonly SessionHistoryRecord[]; readonly hasMore: boolean } {
  return { header, entries, hasMore: startSeq > 0 }
}

/**
 * Check a legacy private range before accepting it for retention.
 * @param header Session header the entries belong to.
 * @param entries Entries the window holds.
 * @param startSeq Inclusive first offset of the window.
 * @param measure Estimated-heap measurement for one value.
 * @returns Whether the window may be accepted.
 */
export function fitsPrivateSeekWindow(
  header: SessionWireHeader,
  entries: readonly SessionHistoryRecord[],
  startSeq: number,
  measure: (value: unknown, budget: number) => number | undefined,
): boolean {
  return measure(seekWindowShape(header, entries, startSeq), DESKTOP_HISTORY_PRIVATE_WINDOW_BYTES) !== undefined
}
export {
  DESKTOP_HISTORY_SEEK_RECORDS, DESKTOP_HISTORY_SEEK_BYTES, DESKTOP_HISTORY_PAGE_BYTES,
  desktopSeekEnvelope, fitsHistoryReply, fitsMeasuredHistoryReply,
  hostReplyEnvelope, seekEnvelope, type SeekReplyMetadata,
} from './history-reply-budget.ts'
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
  /** Exclusive last offset of the requested window. */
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
  /** The pool has a contiguous tail for this authorized checkout. */
  readonly preview?: true
}

/** One sequenced fragment of an authorized history response. */
export interface DesktopHistoryReadChunk {
  readonly transferId: number
  readonly index: number
  readonly data: string
  readonly done: boolean
}

/** Maximum UTF-16 code units per fragment. JSON escaping can expand each unit to six UTF-8 bytes. */
export const DESKTOP_HISTORY_CHUNK_UNITS = Math.floor((DESKTOP_HISTORY_IPC_BYTES - 1024) / 6)

/** Fixed Desktop IPC vocabulary. The native window, live document and Host are identified by main. */
export interface DesktopHistoryCommands {
  withdraw: { args: []; result: void }
  owner: { args: [ownerEpoch: string]; result: boolean }
  route: { args: [route: SessionHistoryRoute]; result: void }
  open: { args: [address: SessionAddress, scope: DesktopHistoryScope | undefined]; result: DesktopHistoryCheckout | undefined }
  release: { args: [ticket: number, window: DesktopHistoryWindow | undefined, reset: boolean]; result: void }
  retain: { args: [ticket: number, range: DesktopHistoryRetentionRequest]; result: void }
  adopt: { args: [ticket: number, opening: DesktopHistoryOpening]; result: void }
  preview: { args: [ticket: number]; result: DesktopHistoryWindow | DesktopHistoryReadChunk | undefined }
  candidate: { args: [ticket: number]; result: DesktopHistoryStagedOpening | undefined }
  verify: { args: [ticket: number, opening: DesktopHistoryOpening]; result: boolean }
  continueRead: { args: [ticket: number, transferId: number, index: number]; result: DesktopHistoryReadChunk | undefined }
  cancelRead: { args: [ticket: number, transferId: number]; result: void }
  page: { args: [ticket: number, request: DesktopHistoryPageRequest]; result: DesktopHistoryWindow | DesktopHistoryReadChunk | undefined }
  seek: {
    args: [ticket: number, request: DesktopHistorySeekRequest]
    result: DesktopHistorySeekWindow | DesktopHistoryReadChunk | undefined
  }
  relayWarm: {
    args: [ticket: number, request: DesktopHistoryCommands['relaySeek']['args'][1] & { readonly historyVersion?: string }]
    result: void
  }
  relaySeek: {
    args: [ticket: number, request: Omit<DesktopHistorySeekRequest, 'historyVersion'> & { readonly throughSeq: number }]
    result: Omit<DesktopHistorySeekWindow, 'header'> | DesktopHistoryReadChunk | undefined
  }
  revoke: { args: [id: SessionId, scope: DesktopHistoryScope | undefined]; result: void }
  budget: { args: [budget: SessionHistoryCacheBudget, revision: number]; result: void }
  renderer: { args: [allocation: DesktopHistoryAllocation | undefined]; result: boolean }
  usage: { args: []; result: DesktopHistoryUsage }
}

/** A definitive loss of presentation authority, or a metadata-only cache usage change. */
export type DesktopHistoryNotice = { readonly type: 'trim-renderer' } | { readonly type: 'usage' } | { readonly type: 'reset' }
  | { readonly type: 'revoked'; readonly scope?: DesktopHistoryScope; readonly sessionId?: SessionId }
  | { readonly type: 'version-invalidated'; readonly sessionId: SessionId; readonly scope?: DesktopHistoryScope }
  | {
    readonly type: 'retire-document'
    readonly sessionId: SessionId
    readonly scope?: DesktopHistoryScope
    readonly revision: number
    readonly acknowledge: () => void
  }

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
