/** Shared controls for the keyboard hint and manager. */
import { useCallback, useState } from 'react'
import { Button, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { BookmarkRow, View } from './types.ts'
import css from './Bookmarks.module.css'

const alphabet = 'abcdefghijklmnopqrstuvwxyz'
const ranges = { local: 'a–z', global: 'A–Z' }

/** Literal sequences shown in the passive keyboard hint. */
export const shortcuts = { add: 'ma / mA', jump: "'a / 'A", remove: 'da / dA / dmm', previous: '[m', next: ']m', return: "''", manage: 'm?' }

export type BookmarkScope = 'all' | 'session' | 'global'

/** @param letter - bookmark key.
 * @returns whether the key is shared between Sessions.
 */
export function isGlobal(letter: string): boolean { return /^[A-Z]$/u.test(letter) }

/**
 * Resolve the scope facet and the all-sessions switch over lowercase letters.
 * Uppercase global bookmarks always belong to every scope except Session-only.
 * @param rows - all published bookmark rows.
 * @param sessionId - current reading Session.
 * @param scope - all, session-only, or global-only.
 * @param allSessions - extend the lowercase set to every Session.
 * @returns matching rows in stable reading order.
 */
export function scopeRows(
  rows: readonly BookmarkRow[], sessionId: string | undefined, scope: BookmarkScope, allSessions: boolean,
): BookmarkRow[] {
  return rows.filter((row) => {
    if (isGlobal(row.letter)) return scope !== 'session'
    if (scope === 'global') return false
    return allSessions || row.sessionId === sessionId
  }).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
}

/** @param rows - authorized rows.
 * @param sessionId - owning Session.
 * @returns this Session's rows sorted by reading order.
 */
export function currentRows(rows: readonly BookmarkRow[], sessionId?: string): BookmarkRow[] {
  return rows.filter(row => row.sessionId === sessionId).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
}

/** @param props - existing row to rebind to another letter or scope.
 * @returns letter picker for renaming only; it never creates a bookmark.
 */
export function Letters({ state, dispatch, t, edit, onPicked }: View & {
  edit: BookmarkRow
  onPicked?: (letter: string) => void
}) {
  const [global, setGlobal] = useState(isGlobal(edit.letter))
  const localKeys = useCallback(() => { setGlobal(false) }, [])
  const globalKeys = useCallback(() => { setGlobal(true) }, [])
  const sessionId = edit.sessionId
  const letters = global ? alphabet.toUpperCase() : alphabet
  const occupied = new Map(state.rows.filter(row => row.sessionId === sessionId || isGlobal(row.letter))
    .map(row => [row.letter, row]))
  return <div className={css.picker}>
    <div className={css.bar}>
      <Button size="sm" variant={global ? 'ghost' : 'outline'} aria-pressed={!global} onClick={localKeys}>
        {t('local')} <kbd>{ranges.local}</kbd>
      </Button>
      <Button size="sm" variant={global ? 'outline' : 'ghost'} aria-pressed={global} onClick={globalKeys}>
        {t('global')} <kbd>{ranges.global}</kbd>
      </Button>
    </div>
    <div className={css.keys}>{Array.from(letters, (letter) => {
      const row = occupied.get(letter)
      const tooltip = row ? `${t('occupied')} ${letter} · ${row.status || row.note || row.title}` : `${t('renameLetter')} ${letter}`
      const label = `${t('renameLetter')} ${letter}`
      return <Tooltip key={letter} label={tooltip} side="top">
        <button type="button" aria-label={label} className={css.key} data-used={!!row}
          disabled={state.busy || !sessionId || edit.letter === letter}
          onClick={() => {
            if (!sessionId) return
            dispatch({ type: 'rename', id: edit.id, letter })
            onPicked?.(letter)
          }}>{letter}</button>
      </Tooltip>
    })}</div>
    <span className={css.secondary}>{t('legend')}</span>
  </div>
}

/**
 * Whether a keyboard gesture belongs to an active IME composition, including Safari's trailing key.
 * @param event - native or React keyboard event fields.
 * @returns true while the keystroke must not trigger list commands.
 */
export function composingGesture(event: { readonly isComposing: boolean; readonly keyCode: number }): boolean {
  return event.isComposing || event.keyCode === 229
}

/** @param props - transient progress or text notice.
 * @returns a non-focusing announcement, rendered only when there is actual text.
 */
export function Notice({ state, t }: View) {
  const text = state.busy ? t('busy') : state.notice
  if (!text || !text.trim()) return null
  return <div role="status" data-bookmark-ui="notice" className={css.noticeBar}>
    <span>{text}</span>
  </div>
}
