/** Window-scoped keyboard feedback and the independent bookmark manager. */
import { BookmarkManager } from './Manager.tsx'
import { currentRows, isGlobal, Notice, shortcuts } from './shared.tsx'
import type { BookmarkProps, View } from './types.ts'
import css from './Bookmarks.module.css'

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
    <div className={css.shortcuts}>{([
      ['keySet', shortcuts.add], ['keyJump', shortcuts.jump], ['keyRemove', shortcuts.remove], ['keyManage', shortcuts.manage],
    ] as const).map(([label, key]) => <div key={label} className={css.bar}><kbd>{key}</kbd>{t(label)}</div>)}</div>
    <span className={css.secondary}>{t('scopes')}</span>
  </aside>
  const deleting = prefix === 'd' || prefix === 'dm'
  const local = currentRows(state.rows, state.sessionId)
  const globals = state.rows.filter(row => isGlobal(row.letter) && row.sessionId !== state.sessionId)
  const rows = local.concat(globals)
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
