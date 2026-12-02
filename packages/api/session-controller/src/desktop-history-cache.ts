/** The Desktop main process retains inactive history for one authenticated Host. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionAddress, SessionHistoryRecord, SessionHistoryRoute } from './types.ts'
import type { SessionHistoryCacheBudget } from './history-cache-budget.ts'
import type { RetainableHistoryWindow } from './history-cache-retention.ts'

export { BYTES_PER_MIB, DEFAULT_HISTORY_CACHE_BUDGET } from './history-cache-budget.ts'
export { cacheEntryOverhead, isBudgetMiB, MAX_HISTORY_CACHE_ENTRIES, MAX_HISTORY_CACHE_RECORDS, selectHistory } from './history-cache-retention.ts'
export type { RetainedWindow } from './history-cache-retention.ts'

/** The structured-cloneable history suffix crossing the Desktop IPC. */
export interface DesktopHistoryWindow extends RetainableHistoryWindow {
  readonly entries: readonly SessionHistoryRecord[]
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
}

/** Fixed Desktop IPC vocabulary. The native window, live document and Host are identified by main. */
export interface DesktopHistoryCommands {
  withdraw: { args: []; result: void }
  owner: { args: [ownerEpoch: string]; result: boolean }
  route: { args: [route: SessionHistoryRoute]; result: void }
  open: { args: [address: SessionAddress, scope: DesktopHistoryScope | undefined]; result: DesktopHistoryCheckout | undefined }
  release: { args: [ticket: number, window: DesktopHistoryWindow | undefined, reset: boolean]; result: void }
  revoke: { args: [id: SessionId, scope: DesktopHistoryScope | undefined]; result: void }
  budget: { args: [budget: SessionHistoryCacheBudget, revision: number]; result: void }
  usage: { args: []; result: DesktopHistoryUsage }
}

/** A definitive loss of presentation authority, or a metadata-only cache usage change. */
export type DesktopHistoryNotice = { readonly type: 'usage' } | { readonly type: 'reset' }
  | { readonly type: 'revoked'; readonly scope?: DesktopHistoryScope; readonly sessionId?: SessionId }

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
