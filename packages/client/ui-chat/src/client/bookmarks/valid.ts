/** Verify the full transcript before seeking and again before committing the jump. */
import type { Context } from '@deepseek-ai/cordis'
import type { BookmarkPosition, BookmarkStatus } from '../../bookmark-types.ts'

/** Never authorize a jump from a cached page or a cancelled request.
 * @param ctx - Chat client context.
 * @param position - durable or provisional bookmark.
 * @param signal - lifetime of this navigation.
 * @returns the authoritative cut status, or pending for a still provisional anchor.
 */
export async function validatePosition(ctx: Context, position: BookmarkPosition, signal: AbortSignal): Promise<BookmarkStatus> {
  const { sessionId, seq, pending } = position
  if (signal.aborted) return 'unavailable'
  if (!Number.isSafeInteger(seq) || seq < 0 || !sessionId) return 'changed'
  try {
    const result = await ctx.remote.bookmarkValidity.check({ sessionId, seq }, signal)
    signal.throwIfAborted()
    if (!result.ok) return result.error.code === 'remote-access/denied' ? 'denied' : 'unavailable'
    if (result.value === 'rewound' || result.value === 'unavailable') return result.value
    if (pending) return 'pending'
    return result.value
  } catch {
    return 'unavailable'
  }
}
