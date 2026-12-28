/** Session-scoped entry points and window-scoped keyboard feedback. */
import { useCallback, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { BookmarkManager } from './Manager.tsx'
import { currentRows, isGlobal, Notice, shortcuts } from './shared.tsx'
import type { BookmarkProps, View } from './types.ts'
import css from './Bookmarks.module.css'

/** @param props - Session panel and exact Session whose rows to show.
 * @returns a compact list, with the same action available on touch and pointer devices.
 */
export function BookmarkPanel({ sessionId, useBookmarks, dispatch, dismissOverlay, t }:
  Pick<PropsRuntime<'conversation.chat.bookmarks'>, 'sessionId' | 'dismissOverlay'> & BookmarkProps) {
  const rows = currentRows(useBookmarks(value => value.rows), sessionId)
  const [expanded, setExpanded] = useState(false)
  const toggle = useCallback(() => { setExpanded(value => !value) }, [])
  const manage = useCallback(() => {
    dismissOverlay()
    dispatch({ type: 'open', sessionId })
  }, [dismissOverlay, dispatch, sessionId])
  const fold = rows.length > 6
  const visible = fold && !expanded ? rows.slice(0, 5) : rows
  return <div className={css.panel} data-bookmark-ui="panel">
    {!rows.length && <span className={css.secondary}>{t('empty')}</span>}
    {visible.map(row => <button type="button" key={row.id} className={css.panelRow} onClick={() => {
      dismissOverlay()
      dispatch({ type: 'jump', id: row.id, sessionId })
    }}>
      <kbd className={css.letter} data-global={isGlobal(row.letter)}>{row.letter}</kbd>
      <span className={css.truncate}>{row.status || row.note || row.preview || row.title}</span>
    </button>)}
    {fold && <Button size="sm" aria-expanded={expanded} onClick={toggle}>
      {expanded ? t('less') : t('more')}
    </Button>}
    <Button size="sm" onClick={manage} aria-haspopup="dialog">
      {t('manage')} <kbd aria-hidden="true">{shortcuts.manage}</kbd>
    </Button>
  </div>
}

const cursorKeys = { line: 'Shift + ↑↓', save: 'a–z / A–Z', cancel: 'Esc' }

function Hint({ state, t }: Pick<View, 'state' | 't'>) {
  const prefix = state.prefix
  if (prefix === 'm') return <aside role="status" className={`${css.hint} ${css.positionHint}`}
    aria-label={t('position')} data-bookmark-ui="position-hint">
    <strong>{t('position')}</strong>
    <span><kbd>↑↓</kbd> {t('block')}</span>
    <span><kbd>←→</kbd> {t('heading')}</span>
    <span><kbd>{cursorKeys.line}</kbd> {t('line')}</span>
    <span><kbd>{cursorKeys.save}</kbd> {t('confirm')}</span>
    <span><kbd>{cursorKeys.cancel}</kbd> {t('cancel')}</span>
  </aside>
  if (!prefix) return <aside role="status" className={css.hint} data-bookmark-ui="hint">
    <div className={css.shortcuts}>{(['add', 'jump', 'remove', 'manage'] as const).map(key =>
      <div key={key} className={css.bar}><kbd>{shortcuts[key]}</kbd>{t(key)}</div>)}</div>
    <span className={css.secondary}>{t('scopes')}</span>
  </aside>
  const deleting = prefix === 'd' || prefix === 'dm'
  const rows = state.rows.filter(row => row.sessionId === state.sessionId || isGlobal(row.letter))
  return <aside role="status" className={css.hint} data-bookmark-ui="hint" aria-label={t('title')}>
    <div className={css.bar}><kbd>{prefix}</kbd><strong>{deleting ? t('deleteHint') : t('jumpHint')}</strong></div>
    {rows.length === 0 && <span>{t('empty')}</span>}
    <div className={css.shortcuts}>{rows.map(row =>
      <div key={row.id} className={css.bar}>
        <kbd className={css.letter} data-global={isGlobal(row.letter)}>{row.letter}</kbd>
        <span className={css.truncate}>{row.status || row.note || row.title}</span>
      </div>)}</div>
  </aside>
}

/** @param props - active bookmark controls for this window.
 * @returns only the currently requested overlay.
 */
export function BookmarkOverlay({ useBookmarks, t, dispatch }: BookmarkProps) {
  const state = useBookmarks(value => value)
  if (state.open) return <BookmarkManager state={state} dispatch={dispatch} t={t} />
  if (state.prefix !== undefined) return <Hint state={state} t={t} />
  if (!state.notice && !state.busy) return null
  return <div className={css.toast}><Notice state={state} t={t} dispatch={dispatch} /></div>
}
