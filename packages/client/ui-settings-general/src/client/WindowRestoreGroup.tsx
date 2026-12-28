/** Desktop startup and window recovery controls. */
import { useId, useMemo, useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { createRestoreSource } from './restore-source.ts'
import css from './WindowRestoreGroup.module.css'

type Props = PropsRuntime<'settings.general.group'> & PropsLocale<'settings'> & InjectFace<ReturnType<typeof createRestoreSource>>

/**
 * Render the preferences acknowledged by Desktop and confirm destructive actions.
 * @param props - Desktop state, command handler and translated labels.
 * @returns Controls for the General settings card.
 */
export function WindowRestoreGroup({ useRestore, run, t }: Props) {
  const { status, pending, failed } = useRestore(value => value)
  const [confirm, setConfirm] = useState(false)
  const name = useId()
  const handlers = useMemo(() => ({
    retry: () => { void run() },
    cancel: () => { setConfirm(false) },
    confirm: () => { setConfirm(false); void run('clear') },
    clear: () => { setConfirm(true) },
    save: () => { void run('save') },
    restore: () => { void run('restore') },
    geometry: (geometry: boolean) => { void run({ geometry }) },
    layout: (layout: boolean) => { void run({ layout }) },
    reading: (reading: boolean) => { void run({ reading }) },
  }), [run])
  if (failed) return <div className={css.row} role="alert">
    {t('restore.failed')}
    <Button variant="outline" size="sm" onClick={handlers.retry}>{t('restore.retry')}</Button>
  </div>
  if (!status) return <div className={css.row} role="status">{t('restore.loading')}</div>
  return <div aria-busy={pending}>
    <div className={css.modes} role="radiogroup" aria-label={t('restore.title')}>
      {(['all', 'last', 'new'] as const).map(mode => <label key={mode} className={css.mode}>
        <input type="radio" name={name} checked={status.mode === mode} disabled={pending}
          onChange={() => { void run({ mode }) }} />
        {t(`restore.${mode}`)}
      </label>)}
    </div>
    {(['geometry', 'layout', 'reading'] as const).map(key => <div className={css.row} key={key}>
      {t(`restore.${key}`)}
      <Switch label={t(`restore.${key}`)} checked={status[key]} disabled={pending || status.mode === 'new'}
        onChange={handlers[key]} />
    </div>)}
    <div className={css.footer}>
      <div role="status" className={css.summary}>{status.savedAt > 0
        ? t('restore.summary', { count: status.count, time: new Date(status.savedAt).toLocaleString() })
        : t('restore.empty')}</div>
      {confirm ? <div className={css.actions}>
        <span role="alert">{t('restore.question')}</span>
        <Button variant="outline" size="sm" onClick={handlers.cancel}>{t('restore.cancel')}</Button>
        <Button size="sm" disabled={pending} onClick={handlers.confirm}>{t('restore.confirm')}</Button>
      </div> : <div className={css.actions}>
        <Button variant="outline" size="sm" disabled={pending} onClick={handlers.save}>{t('restore.save')}</Button>
        <Button variant="outline" size="sm" disabled={pending || !status.count} onClick={handlers.restore}>{t('restore.restore')}</Button>
        <Button size="sm" disabled={pending || !status.count} onClick={handlers.clear}>{t('restore.clear')}</Button>
      </div>}
    </div>
  </div>
}
