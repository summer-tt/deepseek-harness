/** Search, navigate and edit bookmarks without moving the underlying reading position. */
import { useCallback, useMemo, useState, type MouseEvent } from 'react'
import { Button, IconCloseOutlineRegular, IconSearchOutlineRegular, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { currentRows, isGlobal, Letters, Notice, shortcuts } from './shared.tsx'
import type { BookmarkRow, View } from './types.ts'
import css from './Bookmarks.module.css'

const scopeKeys = ['current', 'global', 'all', 'history'] as const
type Tab = typeof scopeKeys[number]

function Editor({ row, state, t, dispatch }: View & { row: BookmarkRow }) {
  const [note, setNote] = useState(row.note ?? '')
  const [rename, setRename] = useState(false)
  const toggleRename = useCallback(() => { setRename(value => !value) }, [])
  const move = useCallback(() => { dispatch({ type: 'move', id: row.id }) }, [dispatch, row.id])
  const remove = useCallback(() => { dispatch({ type: 'delete', id: row.id }) }, [dispatch, row.id])
  return <div className={css.editor}>
    <form className={css.bar} onSubmit={(event) => {
      event.preventDefault()
      if (!state.busy) dispatch({ type: 'note', id: row.id, note: note.trim() })
    }}>
      <input aria-label={t('note')} placeholder={t('note')} className={css.input} value={note}
        onChange={(event) => { setNote(event.currentTarget.value) }} />
      <Button size="sm" type="submit" disabled={state.busy || note.trim() === (row.note ?? '')}>{t('save')}</Button>
    </form>
    <div className={css.bar}>
      <Button size="sm" variant="outline" aria-expanded={rename} onClick={toggleRename}>{t('rename')}</Button>
      <Button size="sm" disabled={!state.sessionId || state.busy} onClick={move}>{t('move')}</Button>
      <Button size="sm" className={css.remove} disabled={state.busy} onClick={remove}>{t('remove')}</Button>
    </div>
    {rename && <Letters state={state} dispatch={dispatch} t={t} edit={row} onPicked={toggleRename} />}
  </div>
}

function Tools({ state, dispatch, t, history }: View & { history: boolean }) {
  const before = useCallback(() => { dispatch({ type: history ? 'back' : 'previous' }) }, [dispatch, history])
  const after = useCallback(() => { dispatch({ type: history ? 'forward' : 'next' }) }, [dispatch, history])
  const swap = useCallback(() => { dispatch({ type: 'return' }) }, [dispatch])
  return <div className={css.bar}>
    <Button size="sm" onClick={before}>{t(history ? 'back' : 'previous')}</Button>
    <Button size="sm" onClick={after}>{t(history ? 'forward' : 'next')}</Button>
    <Button size="sm" onClick={swap}>{t('return')}</Button>
    <label className={css.toggle}><input type="checkbox" checked={state.markers !== false}
      onChange={() => { dispatch({ type: 'markers' }) }} />{t('markers')}</label>
  </div>
}

function Help({ t }: Pick<View, 't'>) {
  return <details className={css.help}>
    <summary>{t('help')}</summary>
    <p>{t('scopes')}</p>
    <div className={css.shortcuts}>{(Object.keys(shortcuts) as (keyof typeof shortcuts)[]).map(key =>
      <div className={css.bar} key={key}><kbd>{shortcuts[key]}</kbd>{t(key)}</div>)}</div>
  </details>
}

/** @param props - one authorized snapshot, command dispatcher and translator.
 * @returns responsive manager with in-place editing and status facets.
 */
export function BookmarkManager({ state, t, dispatch }: View) {
  const [tab, setTab] = useState<Tab>(state.selected ? 'all' : 'current')
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('')
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState(state.selected)
  const { history, rows, sessionId } = state
  const source = useMemo(() => {
    if (tab === 'history') return history
    if (tab === 'current') return currentRows(rows, sessionId)
    if (tab === 'global') return rows.filter(row => isGlobal(row.letter))
    return rows
  }, [history, rows, sessionId, tab])
  const index = useMemo(() => new TextSearchIndex(source, row => ({
    fuzzy: [row.letter, row.title, row.note ?? ''],
    substring: [row.sessionId, row.path ?? '', row.status ?? '', row.status ? '' : row.preview ?? ''],
  })), [source])
  const reasons = new Set(source.map(row => row.status).filter((reason): reason is string => !!reason))
  const visible = index.search(query).filter((row) => {
    if (!status) return true
    if (status === 'ok') return !row.status
    if (status === 'issues') return !!row.status
    return row.status === status
  })
  const isHistory = tab === 'history'
  const empty = isHistory ? t('noHistory') : t('empty')
  const close = useCallback(() => { dispatch({ type: 'close' }) }, [dispatch])
  const togglePicker = useCallback(() => { setAdding(value => !value) }, [])
  const edit = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.value
    setEditing(value => value === id ? undefined : id)
  }, [])
  const resolve = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.value
    const row = rows.find(item => item.id === id)
    if (row) dispatch({ type: row.restore ? 'restore' : 'retry', id })
  }, [dispatch, rows])
  return <Modal headless open title={t('title')} onClose={close} className={css.dialog ?? ''}>
    <div className={css.manager} data-bookmark-ui="manager">
      <div className={css.heading}>
        <h2>{t('title')}</h2>
        <Button size="sm" variant="primary" aria-expanded={adding} disabled={!sessionId} onClick={togglePicker}>{t('add')}</Button>
        <Tooltip label={t('close')}><Button size="sm" aria-label={t('close')} onClick={close}><IconCloseOutlineRegular size={16} /></Button></Tooltip>
      </div>
      <Notice state={state} dispatch={dispatch} t={t} />
      <div className={css.scroll}>
        {adding && <Letters state={state} t={t} dispatch={dispatch} onPicked={togglePicker} />}
        <div className={css.tabs}>
          {scopeKeys.map(key => <button key={key} type="button" aria-pressed={key === tab} onClick={() => {
            setTab(key); setEditing(undefined); setStatus('')
          }}>{t(key)}</button>)}
        </div>
        <div className={css.filters}>
          <label className={css.search}><IconSearchOutlineRegular size={16} />
            <input type="search" aria-label={t('search')} placeholder={t('search')} value={query}
              onChange={(event) => { setQuery(event.currentTarget.value) }} />
          </label>
          <select aria-label={t('filter')} value={status} onChange={(event) => { setStatus(event.currentTarget.value) }}>
            <option value="">{t('any')}</option><option value="ok">{t('available')}</option>
            <option value="issues">{t('unavailable')}</option>
            {Array.from(reasons, reason => <option key={reason} value={reason}>{reason}</option>)}
            {status && status !== 'ok' && status !== 'issues' && !reasons.has(status) && <option value={status}>{status}</option>}
          </select>
        </div>
        <Tools state={state} dispatch={dispatch} t={t} history={isHistory} />
        <ul className={css.list} aria-busy={state.busy}>
          {visible.map((row) => {
            const expanded = !isHistory && editing === row.id
            const jump = isHistory ? 'history' : 'jump'
            return <li className={css.item} key={row.id}>
              <div className={css.line}>
                <button type="button" className={css.target} onClick={() => { dispatch({ type: jump, id: row.id }) }}>
                  <kbd className={css.letter} data-global={isGlobal(row.letter)}>{row.letter || '↩'}</kbd>
                  <span className={css.summary}>
                    <strong>{row.note || row.title}</strong>
                    {row.note && <span>{row.title}</span>}
                    {row.path && <span>{row.path}</span>}
                    {row.status && <span className={css.problem}>{row.status}</span>}
                    {!row.status && row.preview && <span className={css.preview}>{row.preview}</span>}
                  </span>
                </button>
                {!isHistory && <Button size="sm" value={row.id} aria-expanded={expanded} onClick={edit}>
                  {expanded ? t('less') : t('edit')}
                </Button>}
              </div>
              {!isHistory && row.status && <Button size="sm" variant="outline" disabled={state.busy}
                value={row.id} onClick={resolve}>
                {row.restore ? t('restore') : t('retry')}
              </Button>}
              {expanded && <Editor state={state} dispatch={dispatch} t={t} row={row} />}
            </li>
          })}
        </ul>
        {!visible.length && <div className={css.empty}>{query || status ? t('noMatch') : empty}</div>}
        <Help t={t} />
      </div>
    </div>
  </Modal>
}
