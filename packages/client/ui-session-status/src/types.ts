/** Browser-safe Session reading state and Remote requests. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Host-confirmed reading state for one Session; turn numbers survive log-format migrations. */
export interface SessionReadState {
  readonly sessionId: SessionId
  /** Latest observed or verified completion, or 0 when none is known. */
  readonly completedTurn: number
  /** Whether {@link SessionReadState.completedTurn} ended with an execution error. */
  readonly failed: boolean
  readonly readTurn: number
  readonly manualUnread: boolean
  /** Exact turn/end identity. Older Hosts and records with only manual reminders omit it. */
  readonly completion?: { readonly seq: number; readonly time: number; readonly token: string }
}

/** Explicit marks replace the manual reminder; automatic acknowledgements only advance the read position. */
export type SessionReadAction =
  | { readonly type: 'unread' }
  | {
    readonly type: 'read' | 'acknowledge'
    readonly throughTurn: number
    /** Echo the observed completion token. A turn alone cannot identify a replayed turn. */
    readonly completionToken?: string
  }

/** Reconnect baseline followed by complete replacement records. */
export type SessionReadFrame =
  | { readonly type: 'baseline'; readonly items: readonly SessionReadState[] }
  | { readonly type: 'changed'; readonly state: SessionReadState }

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The requested Session does not exist. */
    'session-status/not-found': { readonly sessionId: SessionId }
    /** Reading state could not be updated; the previous value remains visible. */
    'session-status/unavailable': {}
  }
}
