/** The Plugins list summary and editor for session history cache limits. */

import type { Context } from '@deepseek-ai/cordis'
import { useCallback } from 'react'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { SettingsForm, SettingsValueField } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionCacheFormFace } from './form.ts'
import { MAX_CACHE_MIB } from './budget.ts'
import { SessionCacheUsage } from './SessionCacheUsage.tsx'

type HistoryUsageFace = { desktopApp: boolean; hooks: { historyUsage: Context['sessionHistoryCache']['usage'] } }

/** Props bound by the Plugins slot and the form registration. */
export type SessionCacheCardProps = PropsRuntime<'plugins.item'> & PropsLocale<'settings.sessionCache'>
  & InjectFace<SessionCacheFormFace & HistoryUsageFace>

/** Render the cache limits for the Plugins list or detail page.
 * @param props Requested view, localized copy, and scoped form state and actions.
 * @returns The brief summary or the native settings form.
 */
export function SessionCacheCard(props: SessionCacheCardProps) {
  const { t } = props
  if (props.view === 'summary') return t(props.desktopApp ? 'desktopDescription' : 'description')
  return <SessionCacheSettings {...props} />
}

function SessionCacheSettings(props: SessionCacheCardProps) {
  const { desktopApp, t, edit, resetField } = props
  const editSession = useCallback((text: string) => { edit('historyCacheSessionMiB', text) }, [edit])
  const editPage = useCallback((text: string) => { edit('historyCachePageMiB', text) }, [edit])
  const resetSession = useCallback(() => { resetField('historyCacheSessionMiB') }, [resetField])
  const resetPage = useCallback(() => { resetField('historyCachePageMiB') }, [resetField])
  const state = props.useSessionCacheForm(snapshot => snapshot)
  const usage = props.useHistoryUsage(snapshot => snapshot)
  const fieldProps = {
    overriddenLabel: t('overridden'),
    resetLabel: t('reset'),
    invalidLabel: t('invalidNumber', { max: MAX_CACHE_MIB }),
    numeric: true,
    disabled: !state.writable,
  }
  return (
    <>
      <SettingsForm
        labels={{
          unavailable: t('unavailable'), readOnly: t('readOnly'), saveFailed: t('saveFailed'),
          save: t('save'), saving: t('saving'),
        }}
        state={state}
        onSave={props.save}
        onDiscard={props.discard}
      >
        <SettingsValueField
          id="plugin-config-session-cache-session"
          label={t('sessionLimit')}
          hint={t(desktopApp ? 'desktopSessionHint' : 'sessionHint')}
          {...fieldProps}
          {...state.historyCacheSessionMiB}
          onEdit={editSession}
          onReset={resetSession}
        />
        <SettingsValueField
          id="plugin-config-session-cache-page"
          label={t(desktopApp ? 'desktopTotalLimit' : 'pageLimit')}
          hint={t(desktopApp ? 'desktopTotalHint' : 'pageHint')}
          {...fieldProps}
          {...state.historyCachePageMiB}
          onEdit={editPage}
          onReset={resetPage}
        />
      </SettingsForm>
      {state.available && <SessionCacheUsage usage={usage} desktopApp={desktopApp} t={t} />}
    </>
  )
}
