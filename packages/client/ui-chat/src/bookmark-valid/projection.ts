/** Host-only, whole-log Rewind cuts. Never retain message text or publish cuts to a Session list. */
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

const seq = z.number().int().nonnegative()
const cutsSchema = z.array(z.object({ start: seq, marker: seq }).strict()).refine(cuts =>
  cuts.every((cut, i) => cut.start > (cuts[i - 1]?.marker ?? -1) && cut.start < cut.marker))

/** A malformed Rewind marker makes the history unverifiable. Other replacements include normal compaction. */
export type BookmarkCuts = z.infer<typeof cutsSchema> | null

/** Disjoint inclusive intervals in event order. A later rewind can swallow earlier intervals. */
export const bookmarkCuts: ProjectionDefinition<'chatBookmarkCuts', BookmarkCuts> = {
  key: 'chatBookmarkCuts',
  stateVersion: 1,
  stateSchema: cutsSchema.nullable(),
  init: () => [],
  apply(cuts, event) {
    if (cuts === null || event.type !== 'user/message') return cuts
    const source: string = event.data.source.kind
    if (source !== 'dsh-rewind' || event.surfaceOp === 'append') return cuts
    const start = event.sourceEventSeqs?.[0]
    if (start === undefined || start !== event.surfaceOp.startSeq || start < 0 || start >= event.seq) return null
    let index = cuts.length
    let first: number = start
    while (index > 0) {
      const previous = cuts[index - 1]
      if (previous === undefined || previous.marker < start) break
      first = Math.min(first, previous.start)
      index--
    }
    return [...cuts.slice(0, index), { start: first, marker: event.seq }]
  },
}

/** Check an anchor against the complete Session, including markers later than the displayed page.
 * @param cuts - registered projection at the latest cursor.
 * @param target - logical event or temporary streaming anchor.
 * @returns whether the target is in a withdrawn interval.
 */
export function isWithdrawn(cuts: NonNullable<BookmarkCuts>, target: number): boolean {
  let lo = 0
  let hi = cuts.length
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    const cut = cuts[mid]
    if (cut === undefined) return true
    if (target < cut.start) hi = mid
    else if (target > cut.marker) lo = mid + 1
    else return true
  }
  return false
}
