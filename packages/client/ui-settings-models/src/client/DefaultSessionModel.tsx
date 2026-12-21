/** Explicit profile-default choice for the local Host's Models settings. */
import { useCallback, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ModelsKey } from './locales.ts'
import styles from './ModelsSection.module.css'

interface DefaultModelOptions {
  readonly catalog: ModelCatalog
  readonly revision: number
  readonly writable: boolean
}

/** Settings operations and copy supplied to the default-model footer. */
export interface DefaultSessionModelProps {
  readonly load: () => Promise<DefaultModelOptions | undefined>
  readonly save: (selection: ModelSelection, revision: number) => Promise<number | undefined>
  readonly t: (key: ModelsKey) => string
}

function routeKey({ provider, model }: ModelSelection): string {
  return JSON.stringify([provider, model])
}

/** Render a draft model choice and an explicit profile write action. */
export function DefaultSessionModel({ load, save, t }: DefaultSessionModelProps) {
  const [options, setOptions] = useState<DefaultModelOptions>()
  const [selected, setSelected] = useState('')
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<'loadFailed' | 'saveFailed' | 'saved'>()
  const current = options?.catalog.default
  const groups = options?.catalog.groups ?? []
  const candidate = groups.flatMap(group => group.models.map(model => ({ provider: group.id, model: model.id })))
    .find(selection => routeKey(selection) === selected)

  const open = useCallback(async () => {
    setPending(true)
    setNotice(undefined)
    try {
      const next = await load()
      if (next === undefined) setNotice('loadFailed')
      else {
        setOptions(next)
        setSelected(routeKey(next.catalog.default))
      }
    } catch {
      setNotice('loadFailed')
    } finally {
      setPending(false)
    }
  }, [load])

  const start = useCallback(() => { void open() }, [open])
  const apply = useCallback(async (selection: ModelSelection, loaded: DefaultModelOptions) => {
    setPending(true)
    setNotice(undefined)
    try {
      const revision = await save(selection, loaded.revision)
      if (revision === undefined) setNotice('saveFailed')
      else {
        setOptions({ ...loaded, revision, catalog: { ...loaded.catalog, default: selection } })
        setNotice('saved')
      }
    } catch {
      setNotice('saveFailed')
    } finally {
      setPending(false)
    }
  }, [save])
  const commit = useCallback(() => {
    if (options !== undefined && candidate !== undefined) void apply(candidate, options)
  }, [apply, candidate, options])

  return (
    <div className={styles['editor']} data-default-session-model>
      {options === undefined && (
        <div className={styles['addActions']}>
          <Button className={styles['secondaryButton']} disabled={pending} onClick={start}>
            {t('defaultSessionModelEdit')}
          </Button>
        </div>
      )}
      {options !== undefined && (
        <>
          <label className={styles['field']}>
            <span className={styles['fieldLabel']}>{t('defaultSessionModel')}</span>
            <select
              className={`${styles['input']} ${styles['selectInput']}`}
              value={candidate === undefined ? '' : selected}
              disabled={pending || !options.writable}
              onChange={(event) => { setSelected(event.target.value); setNotice(undefined) }}
            >
              {candidate === undefined && <option value="" disabled>{current?.model}</option>}
              {groups.map(group => (
                <optgroup key={group.id} label={group.name}>
                  {group.models.map((model) => {
                    const key = routeKey({ provider: group.id, model: model.id })
                    return <option key={key} value={key}>{model.name}</option>
                  })}
                </optgroup>
              ))}
            </select>
          </label>
          {options.writable ? (
            <div className={styles['addActions']}>
              <Button
                className={styles['secondaryButton']}
                disabled={pending || candidate === undefined || selected === routeKey(options.catalog.default)}
                onClick={commit}
              >
                {t('defaultSessionModelApply')}
              </Button>
            </div>
          ) : <p className={styles['notice']}>{t('readOnly')}</p>}
        </>
      )}
      {notice === 'saved' && <p className={styles['savedNotice']} role="status">{t('defaultSessionModelSaved')}</p>}
      {notice === 'loadFailed' && <p className={styles['error']} role="alert">{t('defaultSessionModelLoadFailed')}</p>}
      {notice === 'saveFailed' && <p className={styles['error']} role="alert">{t('defaultSessionModelSaveFailed')}</p>}
    </div>
  )
}
