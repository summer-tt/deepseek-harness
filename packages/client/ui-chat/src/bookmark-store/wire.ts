/** The Host owns slot revisions, including the revision of a vacant slot after deletion. */
import type { Bookmark } from '../bookmark-types.ts'

/** A letter with its monotonic revision, also retained when vacant. */
export interface BookmarkSlot {
  readonly key: string
  readonly revision: number
  readonly bookmark: Bookmark | null
}

/** Complete owner catalog at one read revision. */
export interface BookmarkSnapshot {
  readonly revision: number
  readonly slots: readonly BookmarkSlot[]
}

/** An atomic group of conditional writes. */
export interface BookmarkEdit {
  readonly changes: readonly BookmarkSlot[]
}

/** The caller adopts the snapshot even if its write conflicted. */
export interface BookmarkResult {
  readonly conflict: boolean
  readonly snapshot: BookmarkSnapshot
}

/** Derive the persistent key from the letter's scope.
 * @param mark - bookmark to address.
 * @returns An owner-wide uppercase or Session-local lowercase key.
 */
export function bookmarkKey(mark: Bookmark): string {
  const { letter, position } = mark
  return /^[A-Z]$/.test(letter) ? letter : `${letter}:${position.sessionId}`
}
