/** Per-window reading history. Never retain a DOM node or a transcript excerpt. */
import type { Bookmark, BookmarkPosition } from '../../bookmark-types.ts'

/** Resolve the command in the active reading scope.
 * @param letter - case-sensitive command suffix.
 * @param sessionId - active reading Session.
 * @returns A UI identifier scoped by letter case.
 */
export function slot(letter: string, sessionId: string): string {
  return /^[A-Z]$/u.test(letter) ? letter : `${sessionId}:${letter}`
}

/** Identify a catalog entry across UI updates.
 * @param mark - persisted bookmark.
 * @returns The row identifier shared by the manager and keyboard commands.
 */
export function idOf(mark: Bookmark): string { return slot(mark.letter, mark.position.sessionId) }

/** Compare document order independently of assignment time.
 * @param a - first position.
 * @param b - second position in the same document.
 * @returns Negative if the first position precedes the second.
 */
export function compare(a: BookmarkPosition, b: BookmarkPosition): number {
  return a.seq - b.seq || a.key.localeCompare(b.key) || (a.part ?? '').localeCompare(b.part ?? '') || a.offset - b.offset
}

function same(a: BookmarkPosition, b: BookmarkPosition): boolean {
  return a.sessionId === b.sessionId && compare(a, b) === 0
}

/** Traverse distinct positions without changing the history cursor.
 * @param marks - available catalog.
 * @param origin - current reading position.
 * @param direction - positive for next, negative for previous.
 * @returns Deduplicated candidates in traversal order.
 */
export function adjacent(marks: readonly Bookmark[], origin: BookmarkPosition, direction: number): BookmarkPosition[] {
  const sorted = marks.map(m => m.position).filter(p => p.sessionId === origin.sessionId && compare(p, origin) * direction > 0)
    .sort((a, b) => direction * compare(a, b))
  return sorted.filter((p, i) => {
    const previous = sorted[i - 1]
    return !previous || !same(p, previous)
  })
}

/** A window-local navigation target independent of subsequent changes to a letter. */
export interface Visit {
  readonly position: BookmarkPosition
  readonly ratio: number
  readonly focus?: string | undefined
}

const LIMIT = 100
/** Bounded jump history for a single window. */
export class ReadingHistory {
  /** Departure point of the last successful jump. */
  previous?: Visit
  /** Older positions, most recent last. */
  readonly back: Visit[] = []
  /** Positions reached by reversing a back operation. */
  readonly forward: Visit[] = []

  /** Commit a completed jump and discard any superseded forward branch.
   * @param from - captured departure point.
   * @param to - confirmed destination.
   * @param stack - traversed stack when going back or forward.
   */
  record(from: Visit, to: Visit, stack?: Visit[]): void {
    if (same(from.position, to.position) && from.position.variant === to.position.variant) return
    this.previous = from
    if (stack === undefined) this.forward.length = 0
    else {
      const index = stack.indexOf(to)
      if (index >= 0) stack.splice(index)
    }
    const destination = stack === this.back ? this.forward : this.back
    const last = destination.at(-1)
    if (last && same(last.position, from.position)) destination.pop()
    destination.push(from)
    if (destination.length > LIMIT) destination.shift()
  }
}

/** Include both affected letters in a rename or move.
 * @param marks - catalog as observed when editing started.
 * @param before - prior owner of the source letter, if any.
 * @param after - desired destination.
 * @returns Conditional edits to commit together.
 */
export function changeSet(marks: readonly Bookmark[], before: Bookmark | undefined, after: Bookmark):
{ before: Bookmark | null; after: Bookmark | null }[] {
  const edits: { before: Bookmark | null; after: Bookmark | null }[] = []
  if (before && idOf(before) !== idOf(after)) edits.push({ before, after: null })
  edits.push({ before: marks.find(m => idOf(m) === idOf(after)) ?? null, after })
  return edits
}
