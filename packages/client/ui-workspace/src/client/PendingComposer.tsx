import { useState, type ReactNode } from 'react'
import type { PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { HeroInput, PendingHero } from './pending-hero.ts'
import css from './PendingComposer.module.css'

export interface PendingComposerInjected {
  hooks: { pendingHero: PendingHero['view'] }
  readInput(): HeroInput | undefined
  composing(active: boolean): void
  retry(): void
  back(): void
}

type Props = PropsRuntime<'conversation.hero.draftComposer'> & PropsLocale<'workspace'> & { children: ReactNode }
  & Omit<PendingComposerInjected, 'hooks'> & PropsHooks<PendingComposerInjected['hooks']>

/** No session actions are mounted until the target owns an authorized editor. */
export function PendingComposer(props: Props) {
  const pending = props.usePendingHero(value => value)
  const input = pending && props.draftAvailable && props.readInput()
  if (!input) return props.children
  return <Editor key={pending.workspace} input={input} failed={pending.failed} {...props} />
}

function Editor({ input, failed, composing, retry, back, t }: Props & { input: HeroInput; failed: boolean }) {
  const [files, setFiles] = useState(input.files)
  const replace = (next: File[]) => {
    input.files = next
    setFiles(next)
  }
  const capture = (field: HTMLTextAreaElement) => {
    input.text = field.value
    input.selection = [field.selectionStart, field.selectionEnd]
  }
  return <div className={css.card} data-pending-hero="" data-composer-card="">
    <textarea autoFocus data-composer-input="" rows={2} aria-label={t('hero.staging')} placeholder={t('hero.staging')}
      defaultValue={input.text} onChange={(event) => { capture(event.currentTarget) }}
      onSelect={(event) => { capture(event.currentTarget) }}
      onCompositionStart={() => { composing(true) }} onCompositionEnd={(event) => { capture(event.currentTarget); composing(false) }}
      onPaste={(event) => {
        if (event.clipboardData.files.length) {
          event.preventDefault()
          replace([...files, ...Array.from(event.clipboardData.files)])
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); back() }
        if (event.key === 'Enter') event.stopPropagation()
      }} />
    {files.map((file, i) => <button key={i} type="button" onClick={() => { replace(files.filter((_, index) => index !== i)) }}>{file.name} ×</button>)}
    <div className={css.actions}>
      <span role="status">{failed ? t('hero.paused') : t('hero.connecting')}</span>
      {failed && <button type="button" onClick={retry}>{t('hero.retry')}</button>}
      <button type="button" onClick={back}>{t('hero.return')}</button>
    </div>
  </div>
}
