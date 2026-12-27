import { useReducer, useRef, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import { IconPlusOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { markHero, type HeroInput, type PendingHero } from './pending-hero.ts'
import css from './PendingComposer.module.css'

export interface PendingComposerInjected {
  hooks: { pendingHero: PendingHero['view'] }
  readInput(): HeroInput | undefined
  readToolbar?(): { modes: ReactNode; controls: ReactNode } | undefined
  composing(active: boolean): void
  picking(input: HeroInput, active: boolean): void
  retry(): void
  back(): void
}

type Props = Pick<PropsRuntime<'conversation.hero.draftComposer'>, 'draftAvailable' | 'pendingLayout'>
  & PropsLocale<'workspace'> & { children: ReactNode }
  & Omit<PendingComposerInjected, 'hooks'> & PropsHooks<PendingComposerInjected['hooks']>

/** No session actions are mounted until the target owns an authorized editor. */
export function PendingComposer(props: Props) {
  const pending = props.usePendingHero(value => value)
  const input = pending && props.draftAvailable && props.readInput()
  if (!input) return props.children
  return <Editor key={JSON.stringify([pending.host.providerId, pending.host.hostId, pending.workspace])}
    input={input} failed={pending.failed} {...props} />
}

function Editor({
  input, failed, composing, picking, readInput, readToolbar, retry, back, t, pendingLayout: layout,
}: Props & { input: HeroInput; failed: boolean }) {
  const fieldRef = useRef<HTMLTextAreaElement>(null)
  const focused = useRef(false)
  const picker = useRef<HTMLInputElement>(null)
  const ime = useRef(false)
  const [, refresh] = useReducer(n => n + 1, 0)
  const queued = input.sendRequested === true
  const toolbar = readToolbar?.()
  const [details, setDetails] = useState(false)
  const canQueue = () => !failed && !ime.current && !input.files.length && !!input.text.trim() && !input.text.trimStart().startsWith('/')
  const request = (send: boolean) => {
    if (send && !canQueue()) return
    input.sendRequested = send
    refresh()
    fieldRef.current?.focus()
  }
  const replace = (next: File[]) => {
    input.files = next
    refresh()
  }
  const remove = (i: number) => { replace(input.files.filter((_, index) => index !== i)) }
  const capture = (field: HTMLTextAreaElement) => {
    const changed = field.value !== input.text
    input.text = field.value
    input.selection = [field.selectionStart, field.selectionEnd]
    if (changed) refresh()
  }
  const composition = (active: boolean) => {
    ime.current = active
    composing(active)
    refresh()
  }
  const label = queued ? t('hero.cancel') : t('hero.queue')
  const status = failed ? t('hero.paused') : queued ? t('hero.queued') : t('hero.connecting')
  return <div className={layout?.bar}>
    <div className={layout?.card} data-pending-hero="" data-composer-card="">
      <div>
        {input.files.length > 0 && (layout?.renderFiles?.(input.files, remove) ?? <div className={css.files}>
          {input.files.map((file, i) => <button key={i} type="button" className={css.action}
            onClick={() => { remove(i) }}>{file.name} ×</button>)}
        </div>)}
        <div data-hero-status="" className={layout?.status} data-draft-tone={failed ? 'error' : queued ? 'syncing' : 'connecting'}>
          <button type="button" className={layout?.indicator} aria-label={status} title={status} aria-expanded={details || failed || queued}
            onClick={() => { setDetails(!details) }} />
        </div>
        <div className={layout?.scroll}>
          <textarea ref={fieldRef} className={clsx(layout?.editor, css.field)} autoFocus data-composer-input="" rows={2}
            onFocus={() => {
              if (focused.current) return
              focused.current = true
              markHero('focus')
            }}
            aria-label={t('hero.staging')} placeholder={input.files.length ? '' : layout?.placeholder ?? t('hero.staging')} readOnly={queued}
            defaultValue={input.text} onChange={(event) => { capture(event.currentTarget) }}
            onSelect={(event) => { capture(event.currentTarget) }}
            onCompositionStart={() => { composition(true) }}
            onCompositionEnd={(event) => { capture(event.currentTarget); composition(false) }}
            onPaste={(event) => {
              if (!queued && event.clipboardData.files.length) {
                event.preventDefault()
                replace([...input.files, ...Array.from(event.clipboardData.files)])
              }
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== 'Escape') return
              event.stopPropagation()
              // Safari may clear isComposing before the IME confirmation keydown.
              // oxlint-disable-next-line typescript/no-deprecated
              if (ime.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key === 'Escape') {
                event.preventDefault()
                if (queued) request(false)
                else back()
              } else if (!event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
                event.preventDefault()
                if (!event.repeat && !queued) request(true)
              }
            }} />
        </div>
        <div className={layout?.controls}>
          <div className={layout?.tools}>
            {layout && <>
              <input type="file" accept="image/*" multiple hidden ref={picker} onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []).filter(file => file.type.startsWith('image/'))
                event.currentTarget.value = ''
                if (readInput() !== input) return
                replace([...input.files, ...files])
                picking(input, false)
              }} />
              <button type="button" className={layout.attach} aria-label={layout.addImages} title={layout.addImages} disabled={queued}
                onClick={() => {
                  const field = picker.current
                  if (!field) return
                  // Keep this editor alive until the native dialog returns, even if the Session becomes ready.
                  picking(input, true)
                  const dialog = new AbortController()
                  field.addEventListener('cancel', () => { dialog.abort(); picking(input, false) }, { signal: dialog.signal })
                  field.addEventListener('change', () => { dialog.abort() }, { signal: dialog.signal })
                  field.click()
                }}><IconPlusOutlineMedium size={14} /></button>
              {layout.renderStash?.(!input.text && !input.files.length)}
            </>}
            {toolbar && <div className={css.preview} inert aria-hidden>{toolbar.modes}</div>}
          </div>
          <div className={layout?.trailing}>
            {toolbar && <div className={css.preview} inert aria-hidden>{toolbar.controls}</div>}
            {/* The bound toolbar keeps an activity slot between model and send. */}
            <div aria-hidden />
            <button type="button" className={layout?.send} aria-label={label} title={label} disabled={!queued && !canQueue()}
              onClick={() => { request(!queued) }}>
              {!queued && layout?.sendIcon ? layout.sendIcon : <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                {queued ? <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                  : <path d="M2 7.5 8 1.5l6 6M8 2v13" stroke="currentColor" strokeWidth="2" fill="none" />}
              </svg>}
            </button>
          </div>
        </div>
        <div className={clsx(css.actions, !failed && !queued && !details && css.quiet)}>
          <span role="status">{status}</span>
          {failed && <button type="button" className={css.action} onClick={retry}>{t('hero.retry')}</button>}
          {(details || failed) && <button type="button" className={css.action} onClick={back}>{t('hero.return')}</button>}
        </div>
      </div>
    </div>
  </div>
}
