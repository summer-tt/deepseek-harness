import { useEffect, useReducer, useRef, useState } from 'react'
import clsx from 'clsx'
import { IconPlusOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { markHero, type HeroInput, type PendingHero } from './pending-hero.ts'
import css from './PendingComposer.module.css'
import type { toolbarPreview } from './hero-toolbar.ts'
import type { SessionHosts } from './session-hosts.ts'

type Toolbar = NonNullable<ReturnType<typeof toolbarPreview>>

function preview(group?: Toolbar['controls']) {
  return <div inert aria-hidden className={css.preview} style={{ width: group?.width, height: group?.height }}>
    {group?.buttons.map((rect, i) => <span data-preview-control="" key={i} style={rect} />)}
  </div>
}

export interface PendingComposerInjected {
  hooks: { pendingHero: PendingHero['view']; heroHosts: SessionHosts['directory'] }
  readInput(): HeroInput | undefined
  readToolbar?(): Toolbar | undefined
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
  composing, picking, readInput, readToolbar, retry, back, t, pendingLayout: layout,
  renderOpeningBar, usePendingHero, useHeroHosts, draftAvailable,
}: Props) {
  const pending = usePendingHero(value => draftAvailable ? value : null)
  const ready = useHeroHosts(directory => !!pending && !directory.pendingProviders.includes(pending.host.providerId)
    && directory.hosts.some(info => info.ref.providerId === pending.host.providerId && info.ref.hostId === pending.host.hostId
      && info.phase === 'ready' && info.capabilities.connectBlank))
  const picker = useRef<HTMLInputElement>(null)
  const ime = useRef<HeroInput | undefined>(undefined)
  const modifiedEnter = useRef<HeroInput | undefined>(undefined)
  const [, refresh] = useReducer(n => n + 1, 0)
  const input = pending && draftAvailable && layout ? readInput() : undefined
  const [slow, setSlow] = useState<HeroInput>()
  useEffect(() => {
    setSlow(undefined)
    if (!input) return
    const timer = setTimeout(() => { setSlow(input) }, 5000)
    return () => { clearTimeout(timer) }
  }, [input])
  if (!pending || !layout || !input) return renderOpeningBar()
  const { failed } = pending
  const toolbar = readToolbar?.()
  const expanded = slow === input || failed
  const queued = input.sendRequested === true
  const needsConfirmation = () => input.files.length > 0 || input.text.trimStart().startsWith('/')
  const canQueue = () => ready && !failed && ime.current !== input && !needsConfirmation() && !!input.text.trim()
  const edited = () => {
    modifiedEnter.current = undefined
    refresh()
  }
  const request = (send: boolean) => {
    if (readInput() !== input || (send && !canQueue())) return
    input.sendRequested = send
    edited()
  }
  const replace = (next: File[]) => {
    if (readInput() !== input || input.sendRequested) return
    input.files = next
    edited()
  }
  const composition = (active: boolean) => {
    if (readInput() !== input) return
    ime.current = active ? input : undefined
    composing(active)
    refresh()
  }
  const label = queued ? t('hero.cancel') : t('hero.queue')
  const status = failed || !ready ? t('hero.paused') : queued ? t('hero.queued')
    : needsConfirmation() ? t('hero.confirmWhenReady')
      : modifiedEnter.current === input ? t('hero.plainEnter') : t('hero.connecting')
  return renderOpeningBar({
    input, label: t('hero.staging'), placeholder: layout.placeholder, onEdit: edited,
    onFocus: () => { markHero('focus') }, onComposition: composition,
    onFiles: (files) => { if (!queued) replace([...input.files, ...files]) },
    files: input.files,
    removeFile: (index) => { replace(input.files.filter((_, i) => i !== index)) },
    renderStatus: () => null,
    onKey: (event) => {
      if (readInput() !== input || (event.key !== 'Enter' && event.key !== 'Escape')) return
      if (ime.current === input || event.nativeEvent.isComposing) return
      if (event.key === 'Enter' && (event.shiftKey || event.altKey)) return
      event.stopPropagation()
      event.preventDefault()
      if (event.key === 'Escape') {
        if (queued) request(false)
        else back()
      } else if (event.ctrlKey || event.metaKey) {
        modifiedEnter.current = input
        refresh()
      } else if (!event.repeat && !queued) request(true)
    },
    renderControls: focus => <>
      <div key={JSON.stringify([pending.host.providerId, pending.host.hostId, pending.workspace])} className={layout.controls}>
        <div className={layout.tools}>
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
          {preview(toolbar?.modes)}
        </div>
        <div className={layout.trailing}>
          {preview(toolbar?.controls)}
          <div aria-hidden />
          <button type="button" className={layout.send} aria-label={label} title={label} disabled={!queued && !canQueue()}
            onClick={() => { request(!queued); focus() }}>
            {!queued && layout.sendIcon ? layout.sendIcon : <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
              {queued ? <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                : <path d="M2 7.5 8 1.5l6 6M8 2v13" stroke="currentColor" strokeWidth="2" fill="none" />}
            </svg>}
          </button>
        </div>
      </div>
      <div className={clsx(css.actions, !expanded && !queued && !needsConfirmation() && modifiedEnter.current !== input && css.quiet)}>
        <span role="status" title={status}>{status}</span>
        {failed && <button type="button" className={css.action} onClick={retry}>{t('hero.retry')}</button>}
        {expanded && <button type="button" className={css.action} onClick={back}>{t('hero.return')}</button>}
      </div>
    </>,
  })
}
