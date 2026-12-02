/** Browser draft and command types for the queued-message editor. */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'

/** Blocks are keyed by their original content index; newly picked images follow them. */
export type QueueEditBlock =
  | { readonly type: 'text'; readonly index: number; readonly text: string }
  | { readonly type: 'image'; readonly index: number; readonly attachment: ImageAttachmentRef }

/** Composer-facing state for this tab's active edit. */
export interface QueueEditDraft {
  readonly itemId: MessageId
  readonly blocks: readonly QueueEditBlock[]
  readonly images: readonly { readonly file: File; readonly url: string }[]
  readonly lostImages: boolean
}

/** State shared by the queue row and the composer within one Session binding. */
export interface QueueEditView {
  readonly ownedItem?: MessageId
  readonly draft?: QueueEditDraft
  readonly busy: boolean
  readonly error?: 'begin' | 'cancel' | 'commit' | 'unknown' | 'stale' | 'storage' | 'image'
  readonly canSettle: boolean
  readonly retryKind?: 'commit' | 'cancel'
  readonly canCheckResult?: boolean
}

/** Mutations available to the queued-message editor. */
export interface QueueEditorActions {
  readonly setText: (index: number, text: string) => void
  readonly removeOriginal: (index: number) => void
  readonly addImages: (files: readonly File[]) => void
  readonly removeImage: (url: string) => void
  readonly cancel: () => void
  readonly commit: () => void
  readonly checkResult: () => void
  readonly dismiss: () => void
  readonly loadImage: (attachment: ImageAttachmentRef) => Promise<string>
}
