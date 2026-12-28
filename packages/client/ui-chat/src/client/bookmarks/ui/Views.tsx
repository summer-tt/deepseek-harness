/** Session-scoped entry points and window-scoped keyboard feedback. */
import { useCallback } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { BookmarkManager } from './Manager.tsx'
import { ribbon } from '../glyph.ts'
import { currentRows, isGlobal, Notice, shortcuts } from './shared.tsx'
import type { BookmarkProps, View } from './types.ts'
import css from './Bookmarks.module.css'

/** @param props - guide artwork size and optional class.
 * @returns A ribbon in the right sidebar guide.
 */
export function BookmarkIcon({ size, className }: { size?: number | undefined; className?: string | undefined }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className}>
    <path d={ribbon} className={css.ribbon} />
  </svg>
}

/** @param props - session owning the sidebar tab and the window's bookmark controller.
 * @returns A persistent list of destinations for this session.
 */
export function BookmarkPanel({ sessionId, useBookmarks, dispatch, t }:
  Pick<PropsRuntime<'sidebar.right.pane.tab'>, 'sessionId'> & BookmarkProps) {
  const rows = currentRows(useBookmarks(value => value.rows), sessionId)
  const manage = useCallback(() => { dispatch({ type: 'open', sessionId }) }, [dispatch, sessionId])
  return <section className={css.panel} data-bookmark-ui="sidebar" aria-label={t('title')}>
    <div className={css.heading}>
      <strong>{t('local')} ({rows.length})</strong>
      <Button size="sm" onClick={manage} aria-haspopup="dialog">
        {t('manage')} <kbd aria-hidden="true">{shortcuts.manage}</kbd>
      </Button>
    </div>
    <div className={css.scroll}>
      {!rows.length && <div className={css.empty}><strong>{t('empty')}</strong><span>{t('howTo')}</span></div>}
      {rows.map(row => <button type="button" key={row.id} className={css.panelRow} onClick={() => {
        dispatch({ type: 'jump', id: row.id, sessionId })
      }}>
        <kbd className={css.letter} data-global={isGlobal(row.letter)}>{row.letter}</kbd>
        <span className={css.excerpt}>{row.status || row.note || row.preview || row.title}</span>
      </button>)}
    </div>
  </section>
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
        <kbd className={css.letter} data-global={isGlobal(row.letter)}>{prefix === 'd' && row.letter === 'm' ? 'mm' : row.letter}</kbd>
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
