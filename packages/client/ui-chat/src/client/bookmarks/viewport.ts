/** The mounted Chat occurrences for one Client plugin instance. */
import type { BookmarkViewport } from '../contract/slots.ts'
export type { BookmarkViewport }

/**
 * Track all occurrences, including two views of the same Session.
 * @returns A per-application registry with synchronous membership notifications.
 */
export function createBookmarkViewports(): {
  register: (view: BookmarkViewport) => () => void
  bookmarkViewports(): readonly BookmarkViewport[]
  subscribeBookmarkViewports(listener: () => void): () => void
} {
  const views = new Set<BookmarkViewport>()
  const listeners = new Set<() => void>()
  let snapshot: readonly BookmarkViewport[] = []
  function publish() {
    snapshot = [...views]
    for (const listener of listeners) listener()
  }
  return {
    register: (view: BookmarkViewport) => {
      views.add(view)
      publish()
      return () => { if (views.delete(view)) publish() }
    },
    bookmarkViewports: () => snapshot,
    subscribeBookmarkViewports: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
