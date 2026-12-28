/** Composer-local Stash commands and the lifetime of the selected source. */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import clsx from 'clsx'
import {
  IconArchiveOutlineRegular, IconArchiveOffOutlineRegular, IconChevronUpOutlineRegular, Modal, Toast, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { StashActions, StashRow } from '../stash.ts'
import { StashPanel } from './StashPanel.tsx'
import css from './Stash.module.css'

type Props = PropsLocale<'conversation'> & {
  actions: StashActions
  offline?: boolean
  editorRef: RefObject<HTMLDivElement | null>
  empty: boolean
}

type Page = Awaited<ReturnType<StashActions['list']>>
type Mode = 'recent' | 'browse' | 'latest'

/** Keep the split control in place without retaining any remote actions.
 * @param props - Draft presence and localized labels.
 * @returns Disabled Stash controls while the target directory is unavailable.
 */
export function OfflineStashControl({ empty, t }: Pick<Props, 'empty' | 't'>) {
  return <div className={css.control} data-composer-overlay>
    <button type="button" disabled aria-label={empty ? t('stash.latest') : t('stash.save')}>
      {empty ? <IconArchiveOffOutlineRegular size={16} /> : <IconArchiveOutlineRegular size={16} />}
    </button>
    <button type="button" disabled aria-label={t('stash.open')}><IconChevronUpOutlineRegular size={12} /></button>
  </div>
}

/** Bind hotkeys only to the active editable and cancel outstanding reads on target change.
 * @param props - Localized labels, target-bound actions and the owning editor.
 * @returns Split command button and optional Stash dialog.
 */
export function StashControl({ actions, editorRef, empty, t, offline = false }: Props) {
  const [mode, setMode] = useState<Mode>()
  const [page, setPage] = useState<Page>()
  const [count, setCount] = useState<number>()
  const [error, setError] = useState<string>()
  const [working, setWorking] = useState<string>()
  const [saved, setSaved] = useState(false)
  const listing = useRef<AbortController | undefined>(undefined)
  const operation = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => {
    listing.current?.abort()
    operation.current?.abort()
  }, [])

  const dismissSaved = useCallback(() => { setSaved(false) }, [])
  const dismissError = useCallback(() => { setError(undefined) }, [])
  const close = useCallback(() => {
    listing.current?.abort()
    operation.current?.abort()
    setPage(undefined)
    setMode(undefined)
    setError(undefined)
  }, [])

  useEffect(() => { if (offline) close() }, [offline, close])

  const fail = useCallback((reason: unknown) => {
    setError(reason instanceof Error ? `${t('stash.failure')} ${reason.message}` : t('stash.failure'))
  }, [t])

  const run = useCallback(async (task: (signal: AbortSignal) => Promise<void>, change?: 'stash' | 'restore') => {
    if (operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setError(undefined)
    setSaved(false)
    setWorking(t('stash.working'))
    try {
      await task(controller.signal)
      if (controller.signal.aborted) return
      setCount(undefined)
      if (change) editorRef.current?.dispatchEvent(new CustomEvent('dsh:composer-draft-replaced', { bubbles: true }))
      if (change === 'stash') setSaved(true)
      close()
      editorRef.current?.focus({ preventScroll: true })
    } catch (reason) {
      if (!controller.signal.aborted) fail(reason)
    } finally {
      operation.current = undefined
      setWorking(undefined)
    }
  }, [t, editorRef, close, fail])

  const restore = useCallback((row: StashRow, keep: boolean) => {
    void run(signal => actions.restore(row, keep, signal, (done, total) => {
      if (!signal.aborted) setWorking(t('stash.progress', { done, total }))
    }), 'restore')
  }, [actions, run, t])

  const load = useCallback((next: Mode, current = false, search = '', limit = next === 'browse' ? 50 : 5) => {
    if (operation.current) return
    listing.current?.abort()
    const controller = new AbortController()
    listing.current = controller
    const { signal } = controller
    setMode(next)
    setPage(undefined)
    setError(undefined)
    setSaved(false)
    const read = async () => {
      try {
        const result = await actions.list(current, search, limit, signal)
        if (signal.aborted) return
        actions.watch(result.rows, signal, () => {
          if (signal.aborted) return
          setCount(undefined)
          close()
        })
        signal.throwIfAborted()
        if (!current && !search) setCount(result.partial ? undefined : result.total)
        setPage(result)
        const first = result.rows[0]
        if (next !== 'latest') return
        if (first && !result.partial && first.source.key === actions.target.key && first.preset === actions.target.preset) {
          restore(first, false)
        } else setMode('browse')
      } catch (reason) {
        if (!signal.aborted) fail(reason)
      }
    }
    if (!search) void read()
    else {
      const timer = setTimeout(() => { void read() }, 180)
      signal.addEventListener('abort', () => { clearTimeout(timer) }, { once: true })
    }
  }, [actions, close, fail, restore])

  const quick = useCallback(() => {
    if (empty) load('latest')
    else void run(() => actions.stash(), 'stash')
  }, [actions, empty, load, run])

  useEffect(() => {
    const editor = editorRef.current
    if (!editor || mode || offline) return
    const handle = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.defaultPrevented || event.isComposing || event.getModifierState('AltGraph')
        || (event.altKey && event.shiftKey) || (event.code !== 'KeyS' && event.key.toLowerCase() !== 's')) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat || operation.current) return
      if (event.altKey) load('browse')
      else if (event.shiftKey) load('latest')
      else quick()
    }
    editor.addEventListener('keydown', handle, true)
    return () => { editor.removeEventListener('keydown', handle, true) }
  }, [editorRef, mode, load, quick, offline])

  const command = empty ? t('stash.latest') : t('stash.save')
  const busy = offline || working !== undefined
  return <div className={css.control} data-composer-overlay>
    <Tooltip label={command} shortcutKeys={['Ctrl', 'S']} side="top" portal>
      <button type="button" disabled={busy} aria-label={command} onMouseDown={(event) => { event.preventDefault() }} onClick={quick}>
        {empty ? <IconArchiveOffOutlineRegular size={16} /> : <IconArchiveOutlineRegular size={16} />}
      </button>
    </Tooltip>
    <Tooltip label={t('stash.open')} shortcutKeys={['Ctrl', 'Alt', 'S']} side="top" portal>
      <button type="button" aria-label={t('stash.open')} aria-haspopup="dialog" aria-expanded={!!mode} disabled={busy}
        onMouseDown={(event) => { event.preventDefault() }} onClick={() => { load('recent') }}>
        {count !== undefined && <span>{count > 99 ? '99+' : count}</span>}<IconChevronUpOutlineRegular size={12} />
      </button>
    </Tooltip>
    {saved && <Toast text={t('stash.saved')} tone="success" onDone={dismissSaved} />}
    {!mode && error && <Toast text={error} onDone={dismissError} />}
    {!mode && working !== undefined && <Toast text={working} onDone={dismissSaved} />}
    {!offline && mode && <Modal open title={t('stash.name')} closeLabel={t('stash.close')} onClose={close}
      className={clsx(mode === 'recent' ? css.recent : css.dialog)} contentClassName={clsx(css.content)}>
      <StashPanel t={t} page={page} recent={mode === 'recent'} actions={actions} empty={empty}
        working={working} error={error} load={load} restore={restore} close={close} run={run} />
    </Modal>}
  </div>
}
