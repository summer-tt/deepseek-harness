/** Source selection, draft preview and explicit transfer commands. */
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import clsx from 'clsx'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { StashActions, StashPreview, StashRow, StashTarget } from '../stash.ts'
import css from './Stash.module.css'

type Labels = PropsLocale<'conversation'>
type Props = Labels & {
  page: Awaited<ReturnType<StashActions['list']>> | undefined
  recent: boolean
  actions: StashActions
  empty: boolean
  working: string | undefined
  error: string | undefined
  load: (mode: 'browse' | 'recent', current: boolean, search: string, limit?: number) => void
  restore: (row: StashRow, keep: boolean) => void
  close: () => void
  run: (task: () => Promise<void>) => Promise<void>
}

const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })

function address(target: StashTarget, preset: string) {
  return [target.host, target.path, preset].join(' · ')
}

function identity(row: StashRow) {
  return JSON.stringify([row.source.key, row.id])
}

function Preview({ row, actions, t }: Labels & { row: StashRow; actions: StashActions }) {
  const [source] = useState(() => actions)
  const [preview, setPreview] = useState<Pick<StashPreview, 'text' | 'files'> & { urls: string[] }>()
  const [failed, setFailed] = useState(false)
  const [zoom, setZoom] = useState<number>()
  const closeZoom = useCallback(() => { setZoom(undefined) }, [])
  useEffect(() => {
    const controller = new AbortController()
    const urls: string[] = []
    void source.preview(row, controller.signal).then(({ text, files, images }) => {
      if (controller.signal.aborted) return
      for (const blob of images) urls.push(URL.createObjectURL(blob))
      setPreview({ text, files, urls })
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => {
      controller.abort()
      urls.forEach((url) => { URL.revokeObjectURL(url) })
    }
  }, [row, source])
  if (failed) return <div role="alert">{t('stash.previewError')}</div>
  if (!preview) return <div role="status">{t('stash.loading')}</div>
  return <div data-stash-preview className={css.preview}>
    <div className={css.text}>{preview.text}</div>
    {preview.files.map((file, i) => <div key={`${i}-${file}`}>{file}</div>)}
    {preview.urls.length > 0 && <div className={css.images}>
      {preview.urls.map((url, index) => <button type="button" key={url} onClick={() => { setZoom(index) }}>
        <img src={url} alt={t('stash.image', { index: index + 1 })} /><span>{index + 1}</span>
      </button>)}
    </div>}
    {zoom !== undefined && <Modal open className={clsx(css.dialog)} contentClassName={clsx(css.content)} title={t('stash.image', { index: zoom + 1 })}
      onClose={closeZoom} closeLabel={t('stash.close')}>
      <img className={css.full} src={preview.urls[zoom]} alt={t('stash.image', { index: zoom + 1 })} />
    </Modal>}
  </div>
}

function Manage({ row, t, actions, run }: Pick<Props, 't' | 'actions' | 'run'> & { row: StashRow }) {
  const [edit, setEdit] = useState<'rename' | 'delete'>()
  const [title, setTitle] = useState(row.title ?? '')
  if (edit === 'rename') return <form className={css.line} onSubmit={(event) => {
    event.preventDefault()
    if (title.trim()) void run(() => actions.rename(row, title.trim()))
  }}>
    <input aria-label={t('stash.rename')} value={title} onChange={(event) => { setTitle(event.target.value) }} />
    <button type="submit" disabled={!title.trim()}>{t('stash.submit')}</button>
    <button type="button" onClick={() => { setEdit(undefined) }}>{t('stash.cancel')}</button>
  </form>
  if (edit === 'delete') return <div className={css.line}>
    <span>{t('stash.confirm')}</span>
    <button type="button" onClick={() => { void run(() => actions.remove(row)) }}>{t('stash.remove')}</button>
    <button type="button" onClick={() => { setEdit(undefined) }}>{t('stash.cancel')}</button>
  </div>
  return <div className={css.line}>
    <button type="button" onClick={() => { setEdit('rename') }}>{t('stash.rename')}</button>
    <button type="button" onClick={() => { setEdit('delete') }}>{t('stash.remove')}</button>
  </div>
}

/** Select from the latest five drafts or search all authorized sources.
 * @param props - Active page, transfer state and target-scoped actions.
 * @returns Searchable recent or full draft browser.
 */
export function StashPanel({ t, page, recent, actions, empty, load, restore, working, error, close, run }: Props) {
  const [current, setCurrent] = useState(false)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<string>()
  const input = useRef<HTMLInputElement>(null)
  const id = useId()
  const rows = page?.rows ?? []
  const index = Math.max(0, rows.findIndex(item => identity(item) === selected))
  const row = rows[index]
  const target = actions.target
  function choose(item: StashRow) {
    setSelected(identity(item))
    input.current?.focus({ preventScroll: true })
  }
  function keyboard(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !row) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) restore(row, event.shiftKey)
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      const next = index + (event.key === 'ArrowUp' ? -1 : 1)
      const item = rows[next]
      if (!item) return
      choose(item)
      event.currentTarget.ownerDocument.getElementById(`${id}-${next}`)?.scrollIntoView({ block: 'nearest' })
    }
  }
  if (working) return <div className={css.line}>
    <span role="status">{working}</span><button type="button" onClick={close}>{t('stash.cancel')}</button>
  </div>
  return <div className={css.body} data-composer-overlay>
    <div className={css.line}>
      {[false, true].map(value => <button key={String(value)} type="button" aria-pressed={current === value} onClick={() => {
        setCurrent(value)
        setSelected(undefined)
        load(recent ? 'recent' : 'browse', value, search)
        input.current?.focus()
      }}>{value ? t('stash.current') : t('stash.all')}</button>)}
      <input data-modal-autofocus type="search" ref={input} value={search} aria-label={t('stash.search')}
        placeholder={t('stash.search')} onKeyDown={keyboard} onChange={(event) => {
          setSearch(event.target.value)
          setSelected(undefined)
          load('browse', current, event.target.value)
        }} />
    </div>
    {error && <div role="alert" className={css.warning}>{error}
      <button type="button" onClick={() => { load('browse', current, search) }}>{t('shared.retry')}</button>
    </div>}
    {!error && !page && <div role="status">{t('stash.loading')}</div>}
    {page?.partial && <div className={css.warning}>{t('stash.partial')}</div>}
    {page && !row && <div role="status">{t('stash.empty')}</div>}
    {page && row && <div className={recent ? css.body : css.grid}>
      <div className={css.list}>
        {rows.map((item, i) => <button type="button" id={`${id}-${i}`} data-stash-row key={identity(item)}
          aria-pressed={i === index} onClick={() => { choose(item) }}>
          <span>{item.title || item.summary || t('stash.files', { count: item.attachmentCount })}</span>
          <small>{item.imageCount > 0 && <>{t('stash.images', { count: item.imageCount })} · </>}
            {item.source.host} · {timestamp.format(item.createdAt)}</small>
        </button>)}
        {!recent && page.total > rows.length && <button type="button" onClick={() => {
          load('browse', current, search, rows.length + 50)
        }}>{t('stash.more')}</button>}
      </div>
      <div className={css.body}>
        <div aria-live="polite">
          <div>{t('stash.from')}　{address(row.source, row.preset || t('stash.unknownPreset'))}</div>
          <strong>{t('stash.to')}　{address(target, target.preset || t('stash.unknownPreset'))}</strong>
        </div>
        {!recent && <Preview key={identity(row)} row={row} actions={actions} t={t} />}
        {(row.source.key !== target.key || row.preset !== target.preset) && <div className={css.warning}>{t('stash.transfer')}</div>}
        {!empty && <div className={css.warning}>{t('stash.backup')}</div>}
        <div className={css.commands}>
          <button type="button" aria-label={t('stash.apply')} onClick={() => { restore(row, true) }}>
            {t('stash.apply')}<small>{t('stash.keep')}</small>
          </button>
          <button type="button" aria-label={t('stash.take')} onClick={() => { restore(row, false) }}>
            {t('stash.take')}<small>{t('stash.consume')}</small>
          </button>
        </div>
        {!recent && <Manage key={`manage-${identity(row)}`} t={t} row={row} actions={actions} run={run} />}
      </div>
    </div>}
    {recent && <button type="button" onClick={() => { load('browse', current, search); input.current?.focus() }}>
      {t('stash.expand')} {page?.total}
    </button>}
    <small>{t('stash.keys')}</small>
  </div>
}
