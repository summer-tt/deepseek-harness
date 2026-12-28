/** Session-scoped entry points and window-scoped keyboard feedback. */
import { useCallback, useState } from 'react'
import { Button, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ribbon } from '../glyph.ts'
import { BookmarkManager } from './Manager.tsx'
import { currentRows, isGlobal, Notice, shortcuts } from './shared.tsx'
import type { BookmarkProps, View } from './types.ts'
import css from './Bookmarks.module.css'

/** @param props - header Session and open action.
 * @returns the keyboard-independent entry point.
 */
export function BookmarkEntry({ sessionId, dispatch, t }: PropsRuntime<'conversation.session.header.utilities'>
  & Pick<BookmarkProps, 'dispatch' | 't'>) {
  const open = useCallback(() => { dispatch({ type: 'open', sessionId }) }, [dispatch, sessionId])
  return <Tooltip label={t('manage')} side="bottom" delayMs={500}>
    <Button size="sm" variant="toolbar" data-bookmark-ui="open" aria-label={t('manage')} aria-haspopup="dialog"
      onClick={open}>
      <svg aria-hidden="true" viewBox="0 0 24 24" width={18} height={18} fill="none"
        stroke="currentColor" strokeWidth={1.8} strokeLinejoin="round">
        <path d={ribbon} />
      </svg>
    </Button>
  </Tooltip>
}

/** @param props - Session panel and exact Session whose rows to show.
 * @returns a compact list, with the same action available on touch and pointer devices.
 */
export function BookmarkPanel({ sessionId, useBookmarks, dispatch, dismissOverlay, t }:
  PropsRuntime<'conversation.chat.bookmarks'> & BookmarkProps) {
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
    {visible.map(row => <button type="button" key={row.id} className={css.panelRow} onClick={() => {
      dismissOverlay()
      dispatch({ type: 'jump', id: row.id, sessionId })
    }}>
      <kbd className={css.letter} data-global={isGlobal(row.letter)}>{row.letter}</kbd>
      <span className={css.truncate}>{row.status || row.note || row.title}</span>
    </button>)}
    {fold && <Button size="sm" aria-expanded={expanded} onClick={toggle}>
      {expanded ? t('less') : t('more')}
    </Button>}
    <Button size="sm" onClick={manage}>
      {t('manage')}
    </Button>
  </div>
}

function Hint({ state, t }: Pick<View, 'state' | 't'>) {
  const prefix = state.prefix
  const setting = prefix === 'm'
  const deleting = prefix === 'd' || prefix === 'dm'
  const label = deleting ? t('deleteHint') : t('jumpHint')
  const rows = state.rows.filter(row => row.sessionId === state.sessionId || isGlobal(row.letter))
  const used = new Set(rows.map(row => row.letter))
  if (!prefix) return <aside role="status" className={css.hint} data-bookmark-ui="hint">
    <div className={css.shortcuts}>{(['add', 'jump', 'remove', 'manage'] as const).map(key =>
      <div key={key} className={css.bar}><kbd>{shortcuts[key]}</kbd>{t(key)}</div>)}</div>
    <span className={css.secondary}>{t('scopes')}</span>
  </aside>
  return <aside role="status" className={css.hint} data-bookmark-ui="hint" aria-label={t('title')}>
    <div className={css.bar}><kbd>{prefix}</kbd><strong>{setting ? t('hint') : label}</strong></div>
    {setting && <div className={css.picker}>
      {['abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(group =>
        <div className={css.alphabet} key={group}>{Array.from(group, letter =>
          <kbd key={letter} className={css.key} data-used={used.has(letter)}>{letter}</kbd>)}</div>)}
      <span className={css.secondary}>{t('legend')}</span>
    </div>}
    {!setting && rows.length === 0 && <span>{t('empty')}</span>}
    {!setting && <div className={css.shortcuts}>{rows.map(row =>
      <div key={row.id} className={css.bar}>
        <kbd className={css.letter} data-global={isGlobal(row.letter)}>{row.letter}</kbd>
        <span className={css.truncate}>{row.status || row.note || row.title}</span>
      </div>)}</div>}
  </aside>
}

/** @param props - active bookmark controls for this window.
 * @returns only the currently requested overlay.
 */
export function BookmarkOverlay({ useBookmarks, t, dispatch }: PropsRuntime<'shell.overlay'> & BookmarkProps) {
  const state = useBookmarks(value => value)
  if (state.open) return <BookmarkManager state={state} dispatch={dispatch} t={t} />
  if (state.prefix !== undefined) return <Hint state={state} t={t} />
  if (!state.notice && !state.busy) return null
  return <div className={css.toast}><Notice state={state} t={t} dispatch={dispatch} /></div>
}
