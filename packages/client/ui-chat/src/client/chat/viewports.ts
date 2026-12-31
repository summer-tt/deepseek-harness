/** Per-Client registry of mounted Chat views, turn targets, and owners awaiting a sequence key. */
import type { BookmarkViewport, ChatNavigation, ChatTurnTarget, ChatViewport } from '../contract/slots.ts'

/** The navigation service plus the registration and arbitration Core itself uses. */
export interface ChatNavigationRegistry {
  /** The value provided as the `chatNavigation` service. */
  readonly service: ChatNavigation
  /**
   * Publish one mounted view until it unmounts.
   * @param view - mounted Chat occurrence.
   * @returns the disposer that removes exactly this view.
   */
  readonly register: (view: ChatViewport) => () => void
  /**
   * Publish one occurrence registered through the retired bookmark surface.
   * @param view - occurrence exposing the optional bookmark pause and a bookmark position.
   * @returns the disposer that removes exactly this view.
   */
  readonly registerLegacy: (view: BookmarkViewport) => () => void
  /**
   * Publish one mounted Chat turn target until its view unmounts.
   * @param target - mounted Chat occurrence with its own turn operations.
   * @returns the disposer that removes exactly this target.
   */
  readonly registerTurnTarget: (target: ChatTurnTarget) => () => void
  /**
   * @param target - original keyboard target of a transcript gesture.
   * @returns whether any registered owner awaits a sequence key for it.
   */
  readonly pendingSequence: (target: Element) => boolean
}

/**
 * Adapt the retired bookmark view to the current one. Only the identity fields of a richer
 * position reach placement; offset, ratio, fingerprint and owner stay with the consumer. A
 * keyless request has no representation in a bookmark position, so it fails instead of
 * substituting a row.
 * @param view - occurrence registered through the retired surface.
 * @returns the same occurrence as a current view.
 */
function current(view: BookmarkViewport): ChatViewport {
  return {
    sessionId: view.sessionId,
    variant: view.variant,
    root: view.root,
    get scrollport() { return view.scrollport },
    pauseFollowing: () => view.pauseForBookmark?.() ?? (() => {}),
    seek: (target, signal) => {
      if (target.key === undefined) return Promise.resolve(null)
      return view.seek({
        sessionId: target.sessionId, variant: view.variant, seq: target.seq, key: target.key,
        offset: 0, fingerprint: '',
        ...(target.part === undefined ? {} : { part: target.part }),
        ...(target.turnSeq === undefined ? {} : { turnSeq: target.turnSeq }),
        ...(target.pending === undefined ? {} : { pending: target.pending }),
        ...(target.disclosures === undefined ? {} : { disclosures: target.disclosures }),
      }, signal)
    },
  }
}

/**
 * Track all occurrences, including two views of the same Session, and the owners that reserve a
 * following key. Both live on this instance, so no module-level state arbitrates between plugins.
 * @returns a per-Client registry with synchronous membership notifications.
 */
export function createChatNavigation(): ChatNavigationRegistry {
  const views = new Set<ChatViewport>()
  const turnTargets = new Set<ChatTurnTarget>()
  const listeners = new Set<() => void>()
  const tests = new Set<(target: Element) => boolean>()
  let snapshot: readonly ChatViewport[] = []
  function publish(): void {
    snapshot = [...views]
    for (const listener of listeners) listener()
  }
  const pendingSequence = (target: Element): boolean => {
    for (const test of tests) if (test(target)) return true
    return false
  }
  return {
    service: {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      registerPendingSequence: (test) => {
        tests.add(test)
        return () => { tests.delete(test) }
      },
      pendingSequence,
      getTurnTargets: () => [...turnTargets],
    },
    register: (view) => {
      views.add(view)
      publish()
      return () => { if (views.delete(view)) publish() }
    },
    registerLegacy: (view) => {
      const adapted = current(view)
      views.add(adapted)
      publish()
      return () => { if (views.delete(adapted)) publish() }
    },
    registerTurnTarget: (target) => {
      turnTargets.add(target)
      return () => { turnTargets.delete(target) }
    },
    pendingSequence,
  }
}
