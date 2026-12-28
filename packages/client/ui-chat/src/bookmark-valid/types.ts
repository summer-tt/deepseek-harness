import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Only the Session resource and event coordinate cross the gateway. */
export interface BookmarkCheck {
  readonly sessionId: SessionId
  readonly seq: number
}
