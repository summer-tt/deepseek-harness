/** Resolve a destination twice, before switching views and before exposing its position. */
import type { Context } from '@deepseek-ai/cordis'
import type { BookmarkPosition, BookmarkStatus } from '../../bookmark-types.ts'
import type { Visit } from './history.ts'
import type { BookmarkViewport, createBookmarkViewports } from './viewport.ts'
import { capturePosition, restorePosition } from './position.ts'
import { createBookmarkRouter } from './route.ts'
import { validatePosition } from './valid.ts'

/** Registered Chat occurrences in this Client. */
export type Views = ReturnType<typeof createBookmarkViewports>
type Result = BookmarkStatus | 'cancelled' | 'draft'

/** Exclude detached and inactive panes.
 * @param view - mounted Chat instance.
 * @returns Whether this instance currently participates in reading input.
 */
export function visible(view: BookmarkViewport): boolean {
  return view.root.isConnected && !view.root.closest('[inert],[hidden],[aria-hidden="true"]') && view.scrollport.getClientRects().length > 0
}

/** Resolve the occurrence that owns a reading gesture.
 * @param views - mounted Chat instances.
 * @param element - focused or directly manipulated element.
 * @returns The associated Chat occurrence, if visible.
 */
export function containing(views: Views, element: Element | null): BookmarkViewport | undefined {
  const content = element?.closest('[data-conversation-content]')
  return views.bookmarkViewports().find(v => visible(v) && (v.root.contains(element) || (content && v.root.closest('[data-conversation-content]') === content)))
}

/** Capture the departure point before changing the current selection.
 * @param view - Chat instance to capture.
 * @param router - supplies the owner of an embedded view.
 * @param target - explicit selection from a paragraph action.
 * @returns A restorable position when the row has an identity.
 */
export function capture(view: BookmarkViewport, router: ReturnType<typeof createBookmarkRouter>, target?: Element): Visit | undefined {
  const { sessionId, variant, root, scrollport } = view
  const ownerId = variant === 'embedded' ? router.mainId() : undefined
  const position = capturePosition(root, scrollport, { sessionId, variant, ...(ownerId && { ownerId }) }, target)
  if (!position) return undefined
  const focus = root.closest('[data-conversation-content]')?.querySelector('[data-composer-input]:focus')
  return { position, ratio: position.ratio ?? 0.5, focus: focus ? 'composer' : undefined }
}

/** Wait for the actual target to mount. Never substitute another open conversation. */
function mounted(views: Views, session: string, variant: string, signal: AbortSignal): Promise<BookmarkViewport | undefined> {
  return new Promise((resolve) => {
    const finish = (view?: BookmarkViewport) => {
      unsubscribe()
      signal.removeEventListener('abort', cancel)
      resolve(view)
    }
    const cancel = () => { finish() }
    const check = () => {
      const target = views.bookmarkViewports().find(v => v.sessionId === session && v.variant === variant && v.root.isConnected)
      if (target) finish(target)
    }
    const unsubscribe = views.subscribeBookmarkViewports(check)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    else check()
  })
}

function focusReading(view: BookmarkViewport, visit: Visit): void {
  if (visit.focus === 'composer') {
    const composer = view.root.closest('[data-conversation-content]')?.querySelector<HTMLElement>('[data-composer-input]')
    if (composer) { composer.focus({ preventScroll: true }); return }
  }
  const root = view.root
  if (!root.hasAttribute('tabindex')) {
    root.tabIndex = -1
    root.addEventListener('blur', () => { if (root.tabIndex === -1) root.removeAttribute('tabindex') }, { once: true })
  }
  root.focus({ preventScroll: true })
}

/** Coordinate history checks, routing and the final character alignment.
 * @param ctx - authorized Client scope.
 * @param views - Chat registry for this window.
 * @returns Validation and cancellable navigation operations.
 */
export function createNavigation(ctx: Context, views: Views): {
  router: ReturnType<typeof createBookmarkRouter>
  check(position: BookmarkPosition, signal: AbortSignal): Promise<BookmarkStatus>
  jump(to: Visit, signal: AbortSignal, landed: (view: BookmarkViewport) => void,
    moving?: (view: BookmarkViewport) => void): Promise<Result>
} {
  const router = createBookmarkRouter(ctx)
  async function check(position: BookmarkPosition, signal: AbortSignal): Promise<BookmarkStatus> {
    const status = router.status(position.sessionId)
    if (status !== 'ok') return status
    const validity = await validatePosition(ctx, position, signal)
    if (validity !== 'ok') return validity
    return router.status(position.sessionId)
  }

  async function jump(to: Visit, signal: AbortSignal, landed: (view: BookmarkViewport) => void,
    moving?: (view: BookmarkViewport) => void): Promise<Result> {
    const p = to.position
    const status = await check(p, signal)
    const cancelled = () => signal.aborted
    if (cancelled()) return 'cancelled'
    if (status !== 'ok' && status !== 'pending') return status
    const existing = views.bookmarkViewports().find(v => v.sessionId === p.sessionId && v.variant === p.variant && visible(v))
    const route = existing ? undefined : await router.open(p, signal)
    if (route && route.status !== 'ok') return route.status
    let committed = false
    try {
      const view = existing ?? await mounted(views, p.sessionId, route?.variant ?? p.variant, signal)
      if (!view || cancelled() || route?.current() === false) return 'cancelled'
      moving?.(view)
      const row = await view.seek(p, signal)
      if (cancelled() || route?.current() === false) return 'cancelled'
      const verified = await check(p, signal)
      if (signal.aborted || route?.current() === false) return 'cancelled'
      if (verified !== 'ok' && verified !== 'pending') return verified
      if (!row?.isConnected || !view.root.contains(row) || !restorePosition(row, view.scrollport, p)) return 'changed'
      route?.commit()
      committed = true
      landed(view)
      focusReading(view, to)
      return 'ok'
    } finally {
      if (!committed) route?.rollback()
    }
  }
  return { router, check, jump }
}
