/** Shared bookmark wire data. Excerpts persist in a side table, never inside the position payload. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Current accessibility, evaluated independently of persistence. */
export type BookmarkStatus = 'ok' | 'archived' | 'ancestor' | 'rewound' | 'unavailable' | 'denied' | 'missing' | 'changed' | 'pending'

/** The logical row and text position, independent of viewport width. */
export interface BookmarkPosition {
  readonly sessionId: SessionId
  readonly variant: 'main' | 'embedded'
  readonly ownerId?: SessionId
  readonly seq: number
  readonly turnSeq?: number
  readonly key: string
  readonly part?: string
  readonly offset: number
  /** Line top relative to the unobscured reading area. Older bookmarks omit it. */
  readonly ratio?: number
  readonly fingerprint: string
  readonly pending?: boolean
  readonly disclosures?: readonly string[]
}

/** One user-assigned letter and its destination. */
export interface Bookmark {
  readonly letter: string
  readonly position: BookmarkPosition
  readonly updatedAt: number
  readonly note?: string
  /** At most 200 Unicode code points of readable text starting at the anchor character. */
  readonly excerpt?: string
}
