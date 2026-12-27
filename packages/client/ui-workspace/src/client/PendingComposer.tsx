import { useReducer, useRef } from 'react'
import clsx from 'clsx'
import { IconPlusOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { markHero, type HeroInput, type PendingHero } from './pending-hero.ts'
import css from './PendingComposer.module.css'

export interface PendingComposerInjected {
  hooks: { pendingHero: PendingHero['view'] }
  readInput(): HeroInput | undefined
  composing(active: boolean): void
  picking(input: HeroInput, active: boolean): void
  retry(): void
  back(): void
}

type Props = Pick<PropsRuntime<'conversation.hero.openingBar'>, 'draftAvailable' | 'pendingLayout' | 'renderOpeningBar'>
  & PropsLocale<'workspace'>
  & Omit<PendingComposerInjected, 'hooks'> & PropsHooks<PendingComposerInjected['hooks']>

/** No session actions are mounted until the target owns an authorized editor. */
export function PendingComposer({
  composing, picking, readInput, retry, back, t, pendingLayout: layout, renderOpeningBar, usePendingHero, draftAvailable,
}: Props) {
  const pending = usePendingHero(value => draftAvailable ? value : null)
  const picker = useRef<HTMLInputElement>(null)
  const ime = useRef<HeroInput | undefined>(undefined)
  const [, refresh] = useReducer(n => n + 1, 0)
  if (!pending || !draftAvailable || !layout) return renderOpeningBar()
  const input = readInput()
  if (!input) return renderOpeningBar()
  const { failed } = pending
  const queued = input.sendRequested === true
  const canQueue = () => !failed && ime.current !== input && !input.files.length && !!input.text.trim() && !input.text.trimStart().startsWith('/')
  const request = (send: boolean) => {
    if (readInput() !== input || (send && !canQueue())) return
    input.sendRequested = send
    refresh()
  }
  const replace = (next: File[]) => {
    input.files = next
    refresh()
  }
  const composition = (active: boolean) => {
    if (readInput() !== input) return
    ime.current = active ? input : undefined
    composing(active)
    refresh()
  }
  const label = queued ? t('hero.cancel') : t('hero.queue')
  const status = failed ? t('hero.paused') : queued ? t('hero.queued') : t('hero.connecting')
  return renderOpeningBar({
    input, label: t('hero.staging'), placeholder: layout.placeholder, onEdit: refresh,
    onFocus: () => { markHero('focus') }, onComposition: composition,
    onFiles: (files) => { if (!queued) replace([...input.files, ...files]) },
    renderFiles: () => input.files.length > 0 && <div className={css.files}>
      {input.files.map((file, i) => <button key={i} type="button" className={css.action}
        onClick={() => { replace(input.files.filter((_, index) => index !== i)) }}>{file.name} ×</button>)}
    </div>,
    onKey: (event) => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return
      // Safari may clear isComposing before the IME confirmation keydown.
      // oxlint-disable-next-line typescript/no-deprecated
      if (ime.current === input || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
      if (event.key === 'Enter' && (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey)) return
      event.stopPropagation()
      event.preventDefault()
      if (event.key === 'Escape') {
        if (queued) request(false)
        else back()
      } else if (!event.repeat && !queued) request(true)
    },
    renderControls: focus => <div key={JSON.stringify([pending.host.providerId, pending.host.hostId, pending.workspace])}
      className={clsx(layout.controls, css.actions)}>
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
      <span role="status" title={status}>{status}</span>
      {failed && <button type="button" className={css.action} onClick={retry}>{t('hero.retry')}</button>}
      <button type="button" className={css.action} onClick={back}>{t('hero.return')}</button>
      <button type="button" className={layout.send} aria-label={label} title={label} disabled={!queued && !canQueue()}
        onClick={() => { request(!queued); focus() }}>
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
          {queued ? <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
            : <path d="M2 7.5 8 1.5l6 6M8 2v13" stroke="currentColor" strokeWidth="2" fill="none" />}
        </svg>
      </button>
    </div>,
  })
}
