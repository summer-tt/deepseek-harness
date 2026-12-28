/** Search, navigate and edit bookmarks without adding new marks or moving reading position. */
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import {
  Button, IconCloseOutlineRegular, IconSearchOutlineRegular, Input, MenuSurface, Modal, SegmentedControl, Switch, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { BookmarkStatus } from '../../../bookmark-types.ts'
import { composingGesture, isGlobal, Letters, Notice, scopeRows, type BookmarkScope } from './shared.tsx'
import { keyLabels, statusLabelKeys, statusOrder } from './locale.ts'
import type { BookmarkRow, View } from './types.ts'
import css from './Bookmarks.module.css'

type StatusFilter = '' | 'ok' | 'issues' | BookmarkStatus
const scopeValues: readonly BookmarkScope[] = ['all', 'session', 'global']
const nativeControlSelector = 'select, textarea, input, button, [role="tablist"], [role="switch"], [contenteditable="true"]'

function rowCode(row: BookmarkRow): BookmarkStatus {
  return row.code ?? 'pending'
}

function statusText(row: BookmarkRow, t: View['t']): string {
  const code = rowCode(row)
  if (code === 'ok') return t('statusOk')
  if (code === 'pending') return row.status ?? t('checking')
  return row.status ?? t(statusLabelKeys[code])
}

function statusClassName(code: BookmarkStatus): string {
  switch (code) {
    case 'ok': return css.ok ?? ''
    case 'pending': return css.pending ?? ''
    default: return css.problem ?? ''
  }
}

/** Only visible description and confirmed excerpt are indexed, as substrings. */
function searchableFields(row: BookmarkRow): string[] {
  const excerpt = rowCode(row) === 'ok' ? row.preview : undefined
  return [row.note, excerpt].filter((value): value is string => !!value)
}

function scopeLabel(scope: BookmarkScope, t: View['t']): string {
  if (scope === 'session') return t('session')
  if (scope === 'global') return t('global')
  return t('all')
}

/** Compute the controller row id for a renamed letter, matching history.ts slot(). */
function idForLetter(letter: string, sessionId: string): string {
  return /^[A-Z]$/u.test(letter) ? letter : `${sessionId}:${letter}`
}

function optionDomId(id: string): string {
  return `bookmark-option-${encodeURIComponent(id)}`
}

const focusInput = (node: HTMLInputElement | null): void => { node?.focus({ preventScroll: true }) }

function initialHelpOpen(): boolean {
  return typeof window === 'undefined' || window.innerWidth > 560
}

function Editor({ row, state, dispatch, t, onClose, onDelete, onRenamed }: View & {
  row: BookmarkRow
  onClose: () => void
  onDelete: (rowId: string) => void
  onRenamed: (nextId: string) => void
}) {
  const [note, setNote] = useState(row.note ?? '')
  const [renaming, setRenaming] = useState(false)
  const toggleRename = useCallback(() => { setRenaming(value => !value) }, [])
  const finishRename = useCallback((letter: string) => {
    setRenaming(false)
    onRenamed(idForLetter(letter, row.sessionId))
  }, [onRenamed, row.sessionId])
  const move = useCallback(() => { dispatch({ type: 'move', id: row.id }) }, [dispatch, row.id])
  const remove = useCallback(() => { onDelete(row.id) }, [onDelete, row.id])
  const save = useCallback(() => {
    if (state.busy) return
    if (note.trim() !== (row.note ?? '')) dispatch({ type: 'note', id: row.id, note: note.trim() })
    onClose()
  }, [dispatch, note, onClose, row.id, row.note, state.busy])
  const editorKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation()
    if (composingGesture(event.nativeEvent)) return
    if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault()
      if (!event.repeat) onClose()
    }
  }, [onClose])
  const noteKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (composingGesture(event.nativeEvent) || event.key !== 'Enter') return
    const plain = !event.shiftKey && !event.altKey
    const modified = (event.metaKey || event.ctrlKey) && !event.altKey
    if (!plain && !modified) return
    event.preventDefault()
    if (!event.repeat) save()
  }, [save])
  const noteChange = useCallback((event: { currentTarget: { value: string } }) => {
    setNote(event.currentTarget.value)
  }, [])
  const submit = useCallback((event: { preventDefault(): void }) => {
    event.preventDefault()
    save()
  }, [save])

  return <div className={css.editor} data-bookmark-editor={row.id} onKeyDown={editorKeyDown}>
    <form className={css.bar} onSubmit={submit}>
      <Input ref={focusInput} aria-label={t('note')} placeholder={t('note')} value={note} disabled={state.busy}
        onChange={noteChange} onKeyDown={noteKeyDown} />
      <Button size="sm" type="submit" disabled={state.busy || note.trim() === (row.note ?? '')}>{t('save')}</Button>
    </form>
    <div className={css.bar}>
      <Button size="sm" variant="outline" aria-expanded={renaming} onClick={toggleRename}>{t('rename')}</Button>
      <Button size="sm" disabled={!state.sessionId || state.busy} onClick={move}>{t('move')}</Button>
      <Button size="sm" className={css.remove} disabled={state.busy} onClick={remove}>{t('remove')}</Button>
    </div>
    {renaming && <Letters state={state} dispatch={dispatch} t={t} edit={row} onPicked={finishRename} />}
  </div>
}

function BookmarkItem({ row, selected, expanded, state, dispatch, t, onSelect, onToggle, onDelete, onRenamed, onCloseEditor }: View & {
  row: BookmarkRow
  selected: boolean
  expanded: boolean
  onSelect: (id: string) => void
  onToggle: (id: string) => void
  onDelete: (id: string) => void
  onRenamed: (nextId: string) => void
  onCloseEditor: () => void
}) {
  const code = rowCode(row)
  const { id } = row
  const jump = useCallback(() => {
    if (row.letter === '') dispatch({ type: 'history', id: row.id })
    else if (row.restore) dispatch({ type: 'restore', id: row.id })
    else dispatch({ type: 'jump', id: row.id })
  }, [dispatch, row.id, row.letter, row.restore])
  const toggle = useCallback(() => { onToggle(id) }, [id, onToggle])
  const pointerDown = useCallback((event: PointerEvent<HTMLLIElement>) => {
    if (!(event.target instanceof Element) || !event.target.closest('button, input')) event.preventDefault()
    onSelect(id)
  }, [id, onSelect])
  const resolve = useCallback(() => {
    dispatch({ type: row.restore ? 'restore' : 'retry', id: row.id })
  }, [dispatch, row.id, row.restore])

  return <li id={optionDomId(row.id)} role="option" aria-selected={selected}
    data-bookmark-id={row.id} data-bookmark-code={code} className={css.item} onPointerDown={pointerDown}>
    <div className={css.row}>
      <kbd className={css.letter} data-global={isGlobal(row.letter)}>{row.letter || '↩'}</kbd>
      <div className={css.rowBody}>
        <button type="button" className={css.rowJump} tabIndex={-1} onClick={jump}>
          <span className={css.itemHeader}>
            <span className={css.titleGroup}>
              <span data-bookmark-source className={css.source}>{row.title}</span>
              {row.path && <span className={css.pathInline}>{row.path}</span>}
              <span data-bookmark-status={code} className={statusClassName(code)}>
                {statusText(row, t)}
              </span>
            </span>
          </span>
          {row.note && <span data-bookmark-note className={css.note}>{row.note}</span>}
          {row.preview && code === 'ok' && <span data-bookmark-excerpt className={css.preview}>{row.preview}</span>}
        </button>
        {row.letter !== '' && <div className={css.itemActions}>
          <Button size="sm" variant="ghost" value={row.id} aria-expanded={expanded} onClick={toggle}>
            {expanded ? t('less') : t('edit')}
          </Button>
        </div>}
      </div>
    </div>
    {row.letter !== '' && code !== 'ok' && code !== 'pending' && <div className={css.resolve}>
      <Button size="sm" variant="outline" disabled={state.busy} onClick={resolve}>
        {row.restore ? t('restore') : t('retry')}
      </Button>
    </div>}
    {expanded && <Editor state={state} dispatch={dispatch} t={t} row={row}
      onClose={onCloseEditor} onDelete={onDelete} onRenamed={onRenamed} />}
  </li>
}

function Tools({ state, dispatch, t }: View) {
  const before = useCallback(() => { dispatch({ type: 'previous' }) }, [dispatch])
  const after = useCallback(() => { dispatch({ type: 'next' }) }, [dispatch])
  const swap = useCallback(() => { dispatch({ type: 'return' }) }, [dispatch])
  const toggleMarkers = useCallback(() => { dispatch({ type: 'markers' }) }, [dispatch])
  return <div className={css.toolsRow}>
    <Button size="sm" variant="ghost" onClick={before}>{t('previous')}</Button>
    <Button size="sm" variant="ghost" onClick={after}>{t('next')}</Button>
    <Button size="sm" variant="ghost" onClick={swap}>{t('return')}</Button>
    <label className={css.toggle}><input type="checkbox" checked={state.markers !== false}
      onChange={toggleMarkers} />{t('markers')}</label>
  </div>
}

/** @param props - one authorized snapshot, command dispatcher and translator.
 * @returns standalone floating manager with keyboard selection, scoped list and in-place editing.
 */
export function BookmarkManager({ state, t, dispatch }: View) {
  const [tab, setTab] = useState<'scope' | 'history'>('scope')
  const [scope, setScope] = useState<BookmarkScope>('all')
  const [allSessions, setAllSessions] = useState(false)
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<StatusFilter>('')
  const [preferredId, setPreferredId] = useState<string | undefined>(state.selected)
  const [editingId, setEditingId] = useState<string | undefined>(state.selected)
  const [helpOpen, setHelpOpen] = useState(initialHelpOpen)
  const inputRef = useRef<HTMLInputElement>(null)
  const listId = `${useId()}-results`
  const pendingDeleteRef = useRef<{ removedId: string; neighborId?: string; sawBusy: boolean } | undefined>(undefined)
  const pendingRenameRef = useRef<{ oldId: string; nextId: string; sawBusy: boolean } | undefined>(undefined)
  const stableKeysRef = useRef<{ next: number; byId: Map<string, string> }>({ next: 1, byId: new Map() })

  const keyFor = useCallback((id: string): string => {
    const map = stableKeysRef.current
    const rename = pendingRenameRef.current
    const lookup = rename !== undefined && rename.nextId === id ? rename.oldId : id
    const existing = map.byId.get(lookup) ?? map.byId.get(id)
    if (existing !== undefined) {
      map.byId.set(id, existing)
      return existing
    }
    const key = `bookmark-item-${map.next++}`
    map.byId.set(id, key)
    return key
  }, [])

  const close = useCallback(() => { dispatch({ type: 'close' }) }, [dispatch])
  const undo = useCallback(() => { dispatch({ type: 'undo' }) }, [dispatch])
  const toggleHelp = useCallback((event: { preventDefault(): void }) => {
    event.preventDefault()
    setHelpOpen(value => !value)
  }, [])
  const closeEditor = useCallback(() => {
    setEditingId(undefined)
    inputRef.current?.focus({ preventScroll: true })
  }, [])

  const resetTransientSelection = useCallback(() => {
    pendingDeleteRef.current = undefined
    pendingRenameRef.current = undefined
    setPreferredId(undefined)
    setEditingId(undefined)
  }, [])

  const candidates = useMemo(() => {
    if (tab === 'history') return state.history
    return scopeRows(state.rows, state.sessionId, scope, allSessions)
  }, [allSessions, scope, state.history, state.rows, state.sessionId, tab])

  const index = useMemo(() => new TextSearchIndex(candidates, row => ({
    substring: searchableFields(row),
  })), [candidates])

  const reasons = useMemo(() => statusOrder.filter(code => candidates.some(row => rowCode(row) === code)), [candidates])
  const visible = useMemo(() => index.search(query).filter((row) => {
    const code = rowCode(row)
    if (!status) return true
    if (status === 'ok') return code === 'ok'
    if (status === 'issues') return code !== 'ok'
    return code === status
  }), [index, query, status])

  // Commit selection and editor-id changes only after the authoritative row set confirms them.
  useLayoutEffect(() => {
    const deletion = pendingDeleteRef.current
    if (deletion !== undefined) {
      if (state.busy) deletion.sawBusy = true
      const present = state.rows.some(row => row.id === deletion.removedId)
      if (!present) {
        pendingDeleteRef.current = undefined
        setPreferredId(current => (current === deletion.removedId ? deletion.neighborId : current))
        setEditingId(current => (current === deletion.removedId ? undefined : current))
      } else if (deletion.sawBusy && !state.busy) {
        pendingDeleteRef.current = undefined
      }
    }
    const rename = pendingRenameRef.current
    if (rename !== undefined) {
      if (state.busy) rename.sawBusy = true
      const committed = rename.nextId !== rename.oldId && state.rows.some(row => row.id === rename.nextId)
      if (committed) {
        pendingRenameRef.current = undefined
        setPreferredId(current => (current === rename.oldId ? rename.nextId : current))
        setEditingId(current => (current === rename.oldId ? rename.nextId : current))
      } else if (rename.sawBusy && !state.busy) {
        pendingRenameRef.current = undefined
      }
    }
  }, [state.busy, state.rows])

  // Map a committed rename onto the new row id during render so <Editor> is never unmounted mid-commit.
  const pendingRename = pendingRenameRef.current
  const renameCommitted = pendingRename !== undefined
    && state.rows.some(row => row.id === pendingRename.nextId)
  const effectiveEditingId = renameCommitted && editingId === pendingRename.oldId ? pendingRename.nextId : editingId
  const effectivePreferredId = renameCommitted && preferredId === pendingRename.oldId ? pendingRename.nextId : preferredId

  // An explicit selection that disappeared never falls back to another row.
  const selectedRow = effectivePreferredId === undefined ? visible[0] : visible.find(row => row.id === effectivePreferredId)
  const selectedIndex = selectedRow ? visible.indexOf(selectedRow) : -1
  const selectedOptionId = selectedRow ? optionDomId(selectedRow.id) : undefined

  const selectRow = useCallback((id: string) => { setPreferredId(id) }, [])
  const toggleRowEditor = useCallback((id: string) => {
    setEditingId(current => current === id ? undefined : id)
    setPreferredId(id)
  }, [])

  const requestDelete = useCallback((id: string) => {
    if (state.busy || pendingDeleteRef.current !== undefined) return
    const index = visible.findIndex(item => item.id === id)
    const target = index >= 0 ? visible[index] : undefined
    if (!target) return
    const neighbor = visible[index + 1] ?? visible[index - 1]
    pendingDeleteRef.current = {
      removedId: target.id,
      ...(neighbor !== undefined ? { neighborId: neighbor.id } : {}),
      sawBusy: false,
    }
    dispatch({ type: 'delete', id: target.id })
  }, [dispatch, state.busy, visible])

  const handleRenamed = useCallback((nextId: string) => {
    const oldId = editingId
    if (oldId === undefined || nextId === oldId) return
    pendingRenameRef.current = { oldId, nextId, sawBusy: state.busy === true }
  }, [editingId, state.busy])

  const toggleHistory = useCallback(() => {
    setTab(current => (current === 'history' ? 'scope' : 'history'))
    resetTransientSelection()
  }, [resetTransientSelection])

  const changeScope = useCallback((next: BookmarkScope) => {
    setScope(next)
    resetTransientSelection()
  }, [resetTransientSelection])

  const changeAllSessions = useCallback((next: boolean) => {
    setAllSessions(next)
    resetTransientSelection()
  }, [resetTransientSelection])

  const changeQuery = useCallback((event: { currentTarget: { value: string } }) => {
    setQuery(event.currentTarget.value)
    resetTransientSelection()
  }, [resetTransientSelection])

  const changeStatus = useCallback((event: { currentTarget: { value: string } }) => {
    setStatus(event.currentTarget.value as StatusFilter)
    resetTransientSelection()
  }, [resetTransientSelection])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    const native = event.nativeEvent
    if (event.defaultPrevented || composingGesture(native)) return
    const target = event.target instanceof Element ? event.target : null
    const onSearch = target !== null && target === inputRef.current
    const inEditor = target?.closest('[data-bookmark-editor]') != null
    const onNativeControl = !onSearch && target?.closest(nativeControlSelector) != null

    if (event.key === 'Escape' && editingId !== undefined && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) closeEditor()
      return
    }

    if (inEditor || onNativeControl) return

    const mod = event.metaKey || event.ctrlKey
    if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z') {
      // The search field keeps its native text undo; non-text targets undo bookmark edits.
      if (onSearch || !state.undo || state.busy || tab === 'history') return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) dispatch({ type: 'undo' })
      return
    }

    if (event.repeat) return
    if (mod && !event.altKey && event.shiftKey && event.key === 'Backspace') {
      if (tab === 'history' || editingId !== undefined || !selectedRow) return
      event.preventDefault()
      event.stopPropagation()
      requestDelete(selectedRow.id)
      return
    }

    if (mod && !event.altKey && !event.shiftKey && event.key === 'Enter') {
      if (tab === 'history' || editingId !== undefined) return
      event.preventDefault()
      event.stopPropagation()
      if (selectedRow) setEditingId(selectedRow.id)
      return
    }

    if (mod || event.altKey || event.shiftKey) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      if (visible.length === 0) return
      const delta = event.key === 'ArrowDown' ? 1 : -1
      let base = selectedIndex
      if (base < 0) base = delta > 0 ? -1 : 0
      const next = Math.max(0, Math.min(visible.length - 1, base + delta))
      const nextRow = visible[next]
      setPreferredId(nextRow?.id)
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- jsdom omits scrollIntoView.
      document.getElementById(optionDomId(visible[next]?.id ?? ''))?.scrollIntoView?.({ block: 'nearest' })
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (selectedRow) {
        if (selectedRow.letter === '' && tab === 'history') dispatch({ type: 'history', id: selectedRow.id })
        else if (selectedRow.restore) dispatch({ type: 'restore', id: selectedRow.id })
        else dispatch({ type: 'jump', id: selectedRow.id })
      }
    }
  }, [closeEditor, dispatch, editingId, listId, requestDelete, selectedIndex, selectedRow, state.busy, state.undo, tab, visible])

  const isHistory = tab === 'history'
  const empty = isHistory ? t('noHistory') : t('empty')
  return <Modal headless open title={t('title')} onClose={close} className={css.dialog ?? ''} onKeyDownCapture={handleKeyDown}>
    <div className={css.manager} data-bookmark-ui="manager">
      <div className={css.heading}>
        <h2>{t('title')}</h2>
        <div className={css.headingActions}>
          {state.undo && <Button size="sm" variant="ghost" disabled={state.busy} onClick={undo}>{t('undo')}</Button>}
          <Button size="sm" variant={isHistory ? 'outline' : 'ghost'} aria-pressed={isHistory}
            onClick={toggleHistory}>{t('history')}</Button>
          <Tooltip label={t('close')}><Button size="sm" aria-label={t('close')} onClick={close}><IconCloseOutlineRegular size={16} /></Button></Tooltip>
        </div>
      </div>
      <Notice state={state} dispatch={dispatch} t={t} />
      <div className={css.filters}>
        {!isHistory && <div className={css.scopeBar}>
          <SegmentedControl id="bookmark-scope" label={t('scopeLabel')} value={scope}
            options={scopeValues.map(value => ({ value, label: scopeLabel(value, t) }))}
            onChange={changeScope} />
          <label className={css.switchLabel}>
            <Switch checked={scope !== 'global' && allSessions} disabled={scope === 'global'}
              label={t('allSessions')} onChange={changeAllSessions} />
            <span>{t('allSessions')}</span>
          </label>
        </div>}
        <div className={css.searchBar}>
          <label className={css.search}>
            <IconSearchOutlineRegular size={16} />
            <input ref={inputRef} type="text" role="combobox" aria-label={t('search')} placeholder={t('search')}
              aria-autocomplete="list" aria-expanded="true" aria-controls={listId}
              aria-activedescendant={selectedOptionId} data-modal-autofocus="" autoComplete="off" spellCheck={false}
              value={query} onChange={changeQuery} />
          </label>
          {!isHistory && <select aria-label={t('filter')} value={status} onChange={changeStatus}>
            <option value="">{t('any')}</option>
            <option value="ok">{t('available')}</option>
            <option value="issues">{t('unavailable')}</option>
            <option value="pending">{t('checking')}</option>
            {reasons.map(code => <option key={code} value={code}>{t(statusLabelKeys[code])}</option>)}
          </select>}
        </div>
        {!isHistory && <Tools state={state} dispatch={dispatch} t={t} />}
      </div>
      <div className={css.scroll} role={isHistory ? undefined : 'tabpanel'}
        aria-labelledby={isHistory ? undefined : `bookmark-scope-${scope}`}>
        <MenuSurface className={css.listSurface}>
          <ul className={css.list} role="listbox" id={listId} aria-label={t('title')} aria-busy={state.busy} aria-multiselectable="false">
            {visible.map(row => <BookmarkItem key={keyFor(row.id)} row={row}
              selected={selectedRow?.id === row.id} expanded={!isHistory && effectiveEditingId === row.id}
              state={state} dispatch={dispatch} t={t} onSelect={selectRow} onToggle={toggleRowEditor}
              onDelete={requestDelete} onRenamed={handleRenamed} onCloseEditor={closeEditor} />)}
          </ul>
          {!visible.length && <div className={css.empty}>{query || status ? t('noMatch') : empty}</div>}
        </MenuSurface>
      </div>
      <footer className={css.footer} data-bookmark-ui="shortcuts">
        <details className={css.helpDetails} open={helpOpen}>
          <summary className={css.helpSummary} aria-label={t('help')} aria-expanded={helpOpen} onClick={toggleHelp}>
            <span className={css.helpTitle}>
              <span className={css.helpChevron} data-open={helpOpen} aria-hidden="true" />
              <span>{t('help')}</span>
            </span>
            {!helpOpen && <span className={css.quickKeys} aria-hidden="true">
              <kbd>{keyLabels.select}</kbd><kbd>{keyLabels.jump}</kbd><kbd>{keyLabels.cancel}</kbd>
            </span>}
          </summary>
          <div className={css.shortcutGrid}>
            <span><kbd>{keyLabels.select}</kbd> {t('keySelect')}</span>
            <span><kbd>{keyLabels.jump}</kbd> {t('jump')}</span>
            <span><kbd>{keyLabels.editNote}</kbd> {t('keyEditNote')}</span>
            <span><kbd>{keyLabels.remove}</kbd> {t('keyRemove')}</span>
            <span><kbd>{keyLabels.undo}</kbd> {t('keyUndo')}</span>
            <span><kbd>{keyLabels.cancel}</kbd> {t('close')}</span>
          </div>
        </details>
      </footer>
    </div>
  </Modal>
}
