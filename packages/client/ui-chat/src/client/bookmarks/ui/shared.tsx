/** Shared controls for the keyboard hint and manager. */
import { useCallback, useState } from 'react'
import { Button, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { BookmarkRow, View } from './types.ts'
import css from './Bookmarks.module.css'

const alphabet = 'abcdefghijklmnopqrstuvwxyz'
const ranges = { local: 'a–z', global: 'A–Z' }

/** Literal sequences shown in both the quick hint and expanded reference. */
export const shortcuts = { add: 'ma / mA', jump: "'a / 'A", remove: 'da / dA / dmm', previous: '[m', next: ']m', return: "''", manage: 'm?' }

/** @param letter - bookmark key.
 * @returns whether the key is shared between Sessions.
 */
export function isGlobal(letter: string): boolean { return /^[A-Z]$/u.test(letter) }

/** @param rows - authorized rows.
 * @param sessionId - owning Session.
 * @returns both cases of keys in transcript order, keeping input order for ties.
 */
export function currentRows(rows: readonly BookmarkRow[], sessionId?: string): BookmarkRow[] {
  return rows.filter(row => row.sessionId === sessionId).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
}

/** @param props - target Session and optional existing key to reassign.
 * @returns letter picker with occupied keys and scope switch.
 */
export function Letters({ state, dispatch, t, edit, onPicked }: View & { edit?: BookmarkRow; onPicked?: () => void }) {
  const [global, setGlobal] = useState(isGlobal(edit?.letter ?? ''))
  const localKeys = useCallback(() => { setGlobal(false) }, [])
  const globalKeys = useCallback(() => { setGlobal(true) }, [])
  const sessionId = edit?.sessionId ?? state.sessionId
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
      const label = row ? `${t('occupied')} ${letter} · ${row.status || row.note || row.title}` : `${t('add')} ${letter}`
      return <Tooltip key={letter} label={label} side="top">
        <button type="button" aria-label={label} className={css.key} data-used={!!row} disabled={state.busy || !sessionId || edit?.letter === letter}
          onClick={() => {
            if (!sessionId) return
            if (edit) dispatch({ type: 'rename', id: edit.id, letter })
            else dispatch({ type: 'set', letter, sessionId })
            onPicked?.()
          }}>{letter}</button>
      </Tooltip>
    })}</div>
    <span className={css.secondary}>{t('legend')}</span>
  </div>
}

/** @param props - transient progress, result and optional undo.
 * @returns a non-focusing announcement.
 */
export function Notice({ state, dispatch, t }: View) {
  const undo = useCallback(() => { dispatch({ type: 'undo' }) }, [dispatch])
  if (!state.busy && !state.notice && !state.undo) return null
  return <div role="status" data-bookmark-ui="notice" className={css.bar}>
    <span>{state.busy ? t('busy') : state.notice}</span>
    {state.undo && <Button size="sm" variant="outline" disabled={state.busy} onClick={undo}>
      {t('undo')}
    </Button>}
  </div>
}
