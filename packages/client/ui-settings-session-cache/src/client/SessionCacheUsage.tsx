/** Estimated allocations in the current session history cache. */
import { useId, type KeyboardEvent } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './SessionCacheUsage.module.css'

type Usage = ReturnType<Context['sessionHistoryCache']['usage']['getSnapshot']>
type Props = PropsLocale<'settings.sessionCache'> & { usage: Usage; desktopApp: boolean }
type Entry = Usage['entries'][number]
const bytesPerMiB = 1024 * 1024

function moveFocus(event: KeyboardEvent<HTMLButtonElement>) {
  const buttons = Array.from(event.currentTarget.parentElement?.querySelectorAll('button') ?? [])
  const index = buttons.indexOf(event.currentTarget)
  const last = buttons.length - 1
  let target: number
  switch (event.key) {
    case 'ArrowLeft': target = index === 0 ? last : index - 1; break
    case 'ArrowRight': target = index === last ? 0 : index + 1; break
    case 'Home': target = 0; break
    case 'End': target = last; break
    default: return
  }
  event.preventDefault()
  buttons[target]?.focus()
}

function sessionId({ address }: Entry) {
  return address.kind === 'session' ? address.sessionId : address.childSessionId
}

function entryKey({ address, serverId }: Entry) {
  return JSON.stringify(address.kind === 'session'
    ? [serverId, address.kind, address.sessionId]
    : [serverId, address.kind, address.parentSessionId, address.childSessionId, address.mode])
}

/** Render an accessible bar for the cache and its accepted capacity.
 * @param props - live cache usage and localized labels.
 * @returns Summary values and individually inspectable cache segments.
 */
export function SessionCacheUsage({ usage, desktopApp, t }: Props) {
  const heading = useId()
  const { budgetBytes, usedBytes } = usage
  const remaining = budgetBytes - usedBytes
  const entries = [...usage.entries].sort((left, right) => right.estimatedBytes - left.estimatedBytes
    || entryKey(left).localeCompare(entryKey(right)))
  const format = new Intl.NumberFormat(t('numberLocale'), { maximumFractionDigits: 2 })
  const mib = (bytes: number) => bytes > 0 && bytes < bytesPerMiB / 200
    ? t('smallMib', { value: format.format(0.01) })
    : t('mib', { value: format.format(bytes / bytesPerMiB) })
  return (
    <section className={css.usage} aria-labelledby={heading}>
      <h3 id={heading}>{t(desktopApp ? 'desktopUsageTitle' : 'usageTitle')}</h3>
      <dl className={css.summary}>
        <div><dt>{t('used')}</dt><dd>{mib(usedBytes)}</dd></div>
        <div><dt>{t('remaining')}</dt><dd>{mib(remaining)}</dd></div>
        <div><dt>{t('total')}</dt><dd>{mib(budgetBytes)}</dd></div>
      </dl>
      <div className={css.bar} role="group" aria-label={t('allocation')}>
        {entries.map((entry) => {
          const id = sessionId(entry)
          let name = entry.title ?? id
          if (entry.title !== undefined && entries.some(other => other !== entry && other.title === entry.title)) {
            name = t('namedSession', { title: entry.title, id })
          }
          const host = entry.serverId === undefined ? t('local') : t('remoteHost', { id: entry.serverId })
          const label = t('segment', { name, host, value: mib(entry.estimatedBytes) })
          return (
            <Tooltip key={entryKey(entry)} label={label} side="top" openOnClick portal>
              <button type="button" className={css.segment} data-host={entry.serverId === undefined ? 'local' : 'remote'}
                style={{ flexGrow: entry.estimatedBytes / budgetBytes }} aria-label={label} onKeyDown={moveFocus} />
            </Tooltip>
          )
        })}
        <div className={css.remaining} style={{ flexGrow: remaining / budgetBytes }} aria-hidden="true" />
      </div>
      <div className={css.legend} aria-hidden="true">
        <span data-host="local">{t('local')}</span>
        <span data-host="remote">{t('remote')}</span>
      </div>
      <p className={css.hint}>{t(desktopApp ? 'desktopUsageHint' : 'usageHint')}</p>
    </section>
  )
}
