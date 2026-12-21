import { HarnessError } from '@deepseek-ai/dsh-error'

type ConversationErrorCode =
  | 'CONVERSATION_SESSION_UNAVAILABLE'
  | 'CONVERSATION_ATTACHMENTS_BLOCKED'
  | 'CONVERSATION_STALE_ATTACHMENTS'
  | 'CONVERSATION_QUEUE_IMAGE_UNAVAILABLE'
  | 'CONVERSATION_IMAGE_STORAGE_UNAVAILABLE'
  | 'CONVERSATION_IMAGE_TRANSACTION_FAILED'

/** Composer and queue failures before delivery, retaining the browser error when storage fails. */
export class ConversationError extends HarnessError {
  declare readonly code: ConversationErrorCode

  constructor(message: string, code: ConversationErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'ConversationError'
  }
}
