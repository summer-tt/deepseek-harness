/** Presentation only. The controller resolves access and target identity before publishing data. */
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'

/** Pre-authorized labels for a bookmark or a jump-history entry. */
export interface BookmarkRow {
  readonly id: string
  readonly letter: string
  readonly sessionId: string
  readonly title: string
  readonly path?: string
  readonly preview?: string
  readonly note?: string
  readonly status?: string
  readonly order?: number
  readonly restore?: boolean
}

/** The reading Session and the transient UI belong to the current window. */
export interface BookmarkSnapshot {
  readonly sessionId?: string
  readonly open: boolean
  readonly rows: readonly BookmarkRow[]
  readonly history: readonly BookmarkRow[]
  readonly prefix?: string
  readonly notice?: string
  readonly undo?: boolean
  readonly busy?: boolean
  readonly markers?: boolean
  readonly selected?: string
}

/** The controller rechecks the target on every operation. */
export interface BookmarkAction {
  readonly type: 'open' | 'close' | 'undo' | 'back' | 'forward' | 'return' | 'previous' | 'next' | 'markers'
    | 'set' | 'jump' | 'history' | 'restore' | 'retry' | 'delete' | 'move' | 'rename' | 'note'
  readonly id?: string
  readonly sessionId?: string
  readonly letter?: string
  readonly note?: string
}

/** Stable snapshot source shared by the manager and all mounted Session panels. */
export interface BookmarkUI extends HostObservable<BookmarkSnapshot> {
  /** @param action - user intent with a row id or an explicit Session. */
  dispatch(action: BookmarkAction): void
}

/** Slot input before the renderer binds its snapshot hook. */
export interface BookmarkInjected {
  hooks: { bookmarks: HostObservable<BookmarkSnapshot> }
  dispatch: BookmarkUI['dispatch']
}

/** Local view props after binding. */
export type BookmarkProps = InjectFace<BookmarkInjected> & PropsLocale<'chatBookmarks'>

/** Shared local component values for a single render. */
export type View = Pick<BookmarkProps, 't' | 'dispatch'> & { state: BookmarkSnapshot }

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /** The Session panel declares this outlet and Chat supplies its scoped content. */
    'conversation.chat.bookmarks': { kind: 'single'; scope: 'session'; owner: { dismissOverlay: () => void } }
  }
}
