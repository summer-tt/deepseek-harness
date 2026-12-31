/** Host registration for browser Chat preferences. */
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile, Context } from '@deepseek-ai/cordis'
import type { ChatSettings, CollapseTiming, FoldedReplies, LinkOpening, PerformanceUsageMode } from './chat-settings.ts'
import type { BookmarkEdit, BookmarkResult, BookmarkSnapshot } from './bookmark-store/wire.ts'
import type { BookmarkCheck } from './bookmark-valid/types.ts'
import z from '@deepseek-ai/schemastery'
import { TRANSCRIPT_VIEW_FIELD } from './chat-settings.ts'

import { ChatSettingsFields } from './chat-settings.ts'

/**
 * Public method surface of the transcript bookmark catalog its owning plugin provides. Core keeps
 * the retired type name and its call signatures for consumers that still annotate against it; the
 * implementation, its Host registration and its Remote methods belong to that plugin.
 */
export interface BookmarkService {
  /** Read the owner's current catalog.
   * @returns All local and global slots, including versions of deleted letters.
   */
  list(): BookmarkSnapshot
  /** Apply one conditional edit and notify connected readers.
   * @param request - edits with expected revisions, including the destination of a rename.
   * @returns The authorized snapshot after the atomic edit or conflict.
   */
  edit(request: BookmarkEdit): BookmarkResult
  /** Watch the catalog without transmitting its contents.
   * @param signal - subscriber lifetime.
   * @returns Initial and subsequent revisions, coalesced while the reader is busy.
   */
  follow(signal: AbortSignal): AsyncIterable<number>
}

/**
 * Public method surface of the Session-scoped bookmark authority its owning plugin provides. Core
 * keeps the retired type name and its call signature for consumers that still annotate against it;
 * the implementation, its Host registration and its Remote method belong to that plugin.
 */
export interface BookmarkValidity {
  /** Validate at the current log end. The Gateway resolves the request's sessionId resource.
   * @param request - one Session and its zero-based anchor.
   * @param signal - cancellation from the requesting view.
   * @returns a status without disclosing the message or the log length.
   */
  check(request: BookmarkCheck, signal: AbortSignal): Promise<'ok' | 'changed' | 'rewound' | 'unavailable'>
}

export {
  CHAT_SETTINGS_NAMESPACE, DEFAULT_TRANSCRIPT_VIEW_MODE, LEGACY_TRANSCRIPT_VIEW_MODE,
  LEGACY_EXPANDED_TRANSCRIPT_VIEW_MODE, TRANSCRIPT_VIEW_FIELD,
  TRANSCRIPT_VIEW_MODES, type ChatSettings, type TranscriptViewMode,
} from './chat-settings.ts'

/** Runtime preferences projected to the browser. */
export interface Config {
  /** Completed turn transcript presentation. */
  transcriptView: Volatile<ChatSettings['transcriptView']>
  /** When completed work details return to their historical presentation. */
  collapseTiming: Volatile<CollapseTiming>
  /** Assistant replies kept visible while a completed Turn folds its process. */
  foldedReplies: Volatile<FoldedReplies>
  /** Performance and usage detail level. */
  performanceUsage: Volatile<PerformanceUsageMode>
  /** Default destination for Chat HTTP(S) links. */
  linkOpening: Volatile<LinkOpening>
}

/** Live preferences projected to the browser. */
export const Config = z.object({
  [TRANSCRIPT_VIEW_FIELD]: ChatSettingsFields[TRANSCRIPT_VIEW_FIELD].volatile(),
  collapseTiming: ChatSettingsFields.collapseTiming.volatile(),
  foldedReplies: ChatSettingsFields.foldedReplies.volatile(),
  performanceUsage: ChatSettingsFields['performanceUsage'].volatile(),
  linkOpening: ChatSettingsFields.linkOpening.volatile(),
})

/** Host preferences are consumed through the configuration form projection.
 * @param ctx Plugin context used for optional settings presentation.
 */
export function apply(ctx: Context): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
}
