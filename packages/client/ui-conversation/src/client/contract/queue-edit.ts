/** State and commands for editing an extracted queued message in the resident composer. */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { InputSubmitMode } from './composer-submission.ts'

/** One durable queued image adopted into the composer rail. */
export interface AdoptedQueueImage {
  readonly ref: ImageAttachmentRef
  readonly file: File
}

/** Content the resident composer adopts from one transferred queue row. */
export interface AdoptedQueueDraft {
  /** Adopted document text: the original text blocks joined in content order. */
  readonly text: string
  /** Durable images in original content order. */
  readonly images: readonly AdoptedQueueImage[]
  /** Images picked while editing an earlier attempt and restored from browser storage. */
  readonly picked: readonly File[]
}

/** Connection, recovery, and delivery state for one Session's queued-message edit. */
export interface QueueEditView {
  /** Whether a transferred queue row currently occupies the resident composer. */
  readonly active: boolean
  readonly busy: boolean
  readonly canSend: boolean
  readonly canSteer: boolean
  readonly recovery?: 'transfer' | 'retry-transfer' | 'draft'
  readonly canRecover?: boolean
  readonly canCheck?: boolean
  readonly delivery?: 'unknown' | 'missing'
  /** Picked images the saved draft could not restore; sending stays refused until dismissed. */
  readonly lostImages: boolean
  readonly error?: 'begin' | 'send' | 'unknown' | 'storage' | 'image' | 'turn' | 'transfer-missing'
}

/** Gestures the resident composer accepts while holding a transferred queue row. */
export interface QueueEditorActions {
  readonly recover: () => void
  readonly discard: () => void
  readonly send: (mode?: InputSubmitMode) => void
  readonly checkResult: () => void
  readonly dismissMissingImages: () => void
}
