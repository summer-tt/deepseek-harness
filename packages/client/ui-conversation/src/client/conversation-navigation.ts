/** Per-Client registry of mounted Conversation occurrences and the navigation actions bound to them. */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  focusRegionsOf, focusedTranscriptTarget, isVisibleTarget, resolveComposerFocusTarget,
  resolveConversationScrollTarget, sideOwnersOf, transcriptScrollport, type ConversationFocusTarget,
} from './focus-targets.ts'

/** Which mounted occurrence a Conversation navigation gesture addresses. */
export type ConversationNavigationIntent = 'composer' | 'scroll' | 'transcript'

/** Live view facts read by keyboard navigation policy for one mounted occurrence. */
export interface ConversationViewDescription {
  /** Visible transcript scrollport owned by this occurrence, absent for a Hero or sessionless view. */
  readonly scrollport?: HTMLElement
  /** Dockkit pane hosting an embedded occurrence, absent outside a dockkit pane or float. */
  readonly paneId?: string
  /** Right-sidebar tab hosting an embedded occurrence, absent when the content has no tab ancestor. */
  readonly tabId?: string
  /** Whether `focusComposer` can move focus into this occurrence's composer now. */
  readonly composerAvailable: boolean
  /** Whether this occurrence renders the blank-home Hero phase. */
  readonly hero: boolean
}

/** Mounted Conversation occurrences and the view-bound actions plugin-owned hotkeys invoke. */
export interface ConversationNavigation {
  /**
   * Read every mounted Conversation occurrence in registration order.
   * @returns the currently mounted occurrences.
   */
  getSnapshot(): readonly ConversationFocusTarget[]
  /**
   * Resolve the occurrence that owns one navigation gesture for a DOM target.
   * @param target - focused element, or the command's original input target.
   * @param intent - gesture intent; transcript succeeds only when its visible transcript holds focus.
   * @returns the owning occurrence, or undefined when no mounted visible occurrence owns the gesture.
   */
  resolve(target: Element | null, intent: ConversationNavigationIntent): ConversationFocusTarget | undefined
  /**
   * Scroll one mounted occurrence's visible transcript by a signed pixel amount.
   * An upward amount that crosses the top edge dispatches `dsh:conversation-scroll-intent` with
   * `detail.upwardOverscroll` carrying the distance beyond the top; reaching the top exactly
   * keeps the plain event and requests no more history.
   * @param view - occurrence returned by `getSnapshot`.
   * @param pixels - positive pixels scroll down, negative pixels scroll up, clamped to the scrollable range.
   * @returns true when the occurrence accepted the scroll, false for an unmounted, hidden, or transcript-less occurrence.
   */
  scrollBy(view: ConversationFocusTarget, pixels: number): boolean
  /**
   * Move focus to one mounted occurrence's visible transcript.
   * @param view - occurrence returned by `getSnapshot`.
   * @returns true when focus moved, false for an unmounted, hidden, or transcript-less occurrence.
   */
  focusTranscript(view: ConversationFocusTarget): boolean
  /**
   * Read the current DOM facts of one mounted occurrence for navigation policy.
   * @param view - occurrence returned by `getSnapshot`.
   * @returns the live view facts, or undefined for an unmounted, hidden, or detached occurrence.
   */
  describe(view: ConversationFocusTarget): ConversationViewDescription | undefined
  /**
   * Move focus into one mounted occurrence's composer after validating its binding, visibility, and editor.
   * @param view - occurrence returned by `getSnapshot`.
   * @returns true when focus was requested or moved, false when the occurrence cannot accept composer focus.
   */
  focusComposer(view: ConversationFocusTarget): boolean
  /**
   * Delete one backward range in the focused Composer editor using a caller-supplied boundary policy.
   * @param target - focused Composer input element.
   * @param repeat - whether the keyboard gesture is a held-key repeat.
   * @param previousStart - synchronous pure policy returning the UTF-16 deletion start before `end` in the
   * supplied detect text; it runs inside the editor update, must not call back into or re-enter the editor,
   * and must not retain its arguments.
   * @returns true when the active editable Composer accepted the gesture, including a no-op start, false otherwise.
   */
  deleteBackwardBy?(
    target: Element,
    repeat: boolean,
    previousStart: (text: string, end: number) => number,
  ): boolean
}

/** The navigation service plus the registration used by mounted Conversation occurrences. */
export interface ConversationNavigationRegistry {
  /** The value provided as the `conversationNavigation` service. */
  readonly service: ConversationNavigation
  /**
   * Publish one mounted occurrence until its content unmounts.
   * @param target - mounted Conversation occurrence.
   * @returns the idempotent disposer that withdraws this occurrence.
   */
  readonly register: (target: ConversationFocusTarget) => () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Mounted Conversation occurrences of this Client instance. */
    conversationNavigation: ConversationNavigation
  }
}

/**
 * Create the per-Client Conversation navigation registry.
 * @param sessions - live Session scopes used to validate and focus Session-bound composers.
 * @param deleteBackwardBy - optional focused Composer backward deletion transaction.
 * @returns the service and the content-instance registration function.
 */
export function createConversationNavigation(
  sessions: ISessions,
  deleteBackwardBy?: (
    target: Element, repeat: boolean, previousStart: (text: string, end: number) => number,
  ) => boolean,
): ConversationNavigationRegistry {
  const views = new Set<ConversationFocusTarget>()
  let snapshot: readonly ConversationFocusTarget[] = []
  const isMountedVisible = (view: ConversationFocusTarget): boolean =>
    views.has(view) && isVisibleTarget(view.content)
  const composerAccess = (view: ConversationFocusTarget): (() => boolean) | undefined => {
    const heroFocus = view.focusComposer
    if (heroFocus !== undefined) return () => heroFocus() !== false
    const sessionId = view.sessionId
    if (sessionId === undefined) return undefined
    const editor = view.content.querySelector<HTMLElement>('[data-composer-input]')
    if (editor === null || editor.getAttribute('contenteditable') === 'false'
      || editor.getAttribute('aria-disabled') === 'true' || !isVisibleTarget(editor)) return undefined
    const scope = sessions.scope(sessionId)
    const conversation = scope?.get('conversation')
    if (scope === undefined || conversation === undefined) return undefined
    return () => {
      if (sessions.scope(sessionId) !== scope) return false
      conversation.input.for(scope).focus()
      return true
    }
  }
  const service: ConversationNavigation = {
    getSnapshot: () => snapshot,
    resolve: (target, intent) => {
      if (intent === 'transcript') return focusedTranscriptTarget(target, snapshot)
      const doc = target?.ownerDocument ?? (typeof document === 'undefined' ? undefined : document)
      if (doc === undefined) return undefined
      const regions = focusRegionsOf(doc)
      const sideOwners = sideOwnersOf(snapshot)
      return intent === 'composer'
        ? resolveComposerFocusTarget(target, snapshot, regions, sideOwners)
        : resolveConversationScrollTarget(target, snapshot, regions, sideOwners)
    },
    scrollBy: (view, pixels) => {
      if (!views.has(view)) return false
      const port = transcriptScrollport(view)
      if (port === undefined) return false
      const maximum = Math.max(0, port.scrollHeight - port.clientHeight)
      const from = port.scrollTop
      const upward = pixels < 0 ? Math.max(0, -(from + pixels)) : 0
      port.dispatchEvent(upward > 0.5
        ? new CustomEvent('dsh:conversation-scroll-intent', { detail: { upwardOverscroll: upward } })
        : new Event('dsh:conversation-scroll-intent'))
      port.scrollTop = Math.min(maximum, Math.max(0, from + pixels))
      return true
    },
    focusTranscript: (view) => {
      if (!views.has(view)) return false
      const port = transcriptScrollport(view)
      if (port === undefined) return false
      port.focus({ preventScroll: true })
      return port.ownerDocument.activeElement === port
    },
    describe: (view) => {
      if (!isMountedVisible(view)) return undefined
      const scrollport = transcriptScrollport(view)
      const pane = view.content.closest<HTMLElement>('[data-dockkit-pane], [data-dockkit-float]')
      const paneId = pane?.dataset.dockkitPane ?? pane?.dataset.dockkitFloat
      const tab = view.content.closest<HTMLElement>('[data-sidebar-right-tab]')
      const tabId = tab?.dataset.sidebarRightTab
      return {
        ...(scrollport === undefined ? {} : { scrollport }),
        ...(paneId === undefined ? {} : { paneId }),
        ...(tabId === undefined ? {} : { tabId }),
        composerAvailable: composerAccess(view) !== undefined,
        hero: view.content.matches('[data-content-phase="hero"]'),
      }
    },
    focusComposer: (view) => {
      if (!isMountedVisible(view)) return false
      return composerAccess(view)?.() ?? false
    },
    ...(deleteBackwardBy === undefined ? {} : { deleteBackwardBy }),
  }
  return {
    service,
    register: (target) => {
      views.add(target)
      snapshot = [...views]
      return () => {
        if (!views.delete(target)) return
        snapshot = [...views]
      }
    },
  }
}
