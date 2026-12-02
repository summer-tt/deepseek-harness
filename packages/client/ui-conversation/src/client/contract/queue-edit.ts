/** Browser draft and commands for editing an extracted queued message. */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { InputSubmitMode } from './composer-submission.ts'

/** Original content order is preserved, with newly selected images appended. */
export type QueueEditBlock =
  | { readonly type: 'text'; readonly index: number; readonly text: string }
  | { readonly type: 'image'; readonly index: number; readonly attachment: ImageAttachmentRef }

/** Composer-facing draft after the Host transfers it out of the queue. */
export interface QueueEditDraft {
  readonly itemId: MessageId
  readonly blocks: readonly QueueEditBlock[]
  readonly images: readonly { readonly name?: string; readonly url: string }[]
  readonly lostImages: boolean
  readonly mode: InputSubmitMode
}

/** Connection, recovery, and delivery state for one Session's editor. */
export interface QueueEditView {
  readonly draft?: QueueEditDraft
  readonly busy: boolean
  readonly canSend: boolean
  readonly canSteer: boolean
  readonly recovery?: 'transfer' | 'retry-transfer' | 'draft'
  readonly canRecover?: boolean
  readonly canCheck?: boolean
  readonly delivery?: 'unknown' | 'missing'
  readonly error?: 'begin' | 'send' | 'unknown' | 'storage' | 'image' | 'turn' | 'transfer-missing'
}

/** Gestures accepted by the queued-message editor. */
export interface QueueEditorActions {
  readonly setText: (index: number, text: string) => void
  readonly removeOriginal: (index: number) => void
  readonly addImages: (files: readonly File[]) => void
  readonly removeImage: (url: string) => void
  readonly setMode: (mode: InputSubmitMode) => void
  readonly recover: () => void
  readonly discard: () => void
  readonly send: (mode?: InputSubmitMode) => void
  readonly checkResult: () => void
  readonly dismissMissingImages: () => void
  readonly loadImage: (attachment: ImageAttachmentRef) => Promise<string>
}
