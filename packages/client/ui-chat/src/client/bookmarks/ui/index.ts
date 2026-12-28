/** Register a session-scoped right sidebar page and window-local keyboard feedback. */
import type { Context } from '@deepseek-ai/cordis'
import { BookmarkIcon, BookmarkOverlay, BookmarkPanel } from './Views.tsx'
import { en, NS, zh } from './locale.ts'
import type { BookmarkInjected, BookmarkUI } from './types.ts'

export type { BookmarkAction, BookmarkRow, BookmarkSnapshot, BookmarkUI } from './types.ts'

/** Register once per Chat plugin lifetime.
 * @param ctx - current Chat context.
 * @param ui - controller and stable observable source.
 */
export function registerBookmarkUI(ctx: Context, ui: BookmarkUI): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja: en, fr: en, es: en, de: en, pt: en, ru: en }), 'chat: bookmarks')
  const dispatch: BookmarkUI['dispatch'] = (action) => { ui.dispatch(action) }
  const inject = (): BookmarkInjected => ({ hooks: { bookmarks: ui }, dispatch })
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'chat.bookmarks', locale: NS, inject,
  }, BookmarkOverlay))
  ctx.inject(['sidebarRightTabs'], (scope) => {
    const id = '@deepseek-ai/dsh-client-ui-chat/bookmarks'
    const t = scope.locale.bind(NS)
    const title = () => t('title')
    scope.effect(() => scope.sidebarRightTabs.register({
      id, kind: 'bookmarks', priority: 'builtin', title,
      guide: [{ id: 'bookmarks', order: 45, title, description: () => t('guide'), icon: BookmarkIcon }],
    }), 'chat: bookmarks sidebar page')
    scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
      name: 'sidebar.right.pane.tab', key: id, locale: NS, inject,
    }, BookmarkPanel))
  })
}
