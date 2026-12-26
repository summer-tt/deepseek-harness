import { useCallback, useState, type MouseEvent } from 'react'
import type { PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { type createDraftPicker, hostKey } from './draft-picker.ts'
import type { DraftRow } from './draft-navigation.ts'
import css from './DraftPicker.module.css'

type Face = ReturnType<typeof createDraftPicker>
type Props = PropsRuntime<'shell.overlay'> & PropsLocale<'workspace'> & Omit<Face, 'hooks'> & PropsHooks<Face['hooks']>

/** One form per invocation; a Host change also resets pending edits and preset selection. */
export function DraftPicker(props: Props) {
  const request = props.useDraftPicker(value => value)
  const options = props.useDraftOptions(value => value)
  if (!request) return null
  return <PickerForm key={JSON.stringify([options.host, options.workspace])} {...props} />
}

function PickerForm({ useDraftHosts, useDraftOptions, createOnHost, selectDraftTarget,
  openDraft, renameDraft, deleteDraft, closeDrafts, t }: Props) {
  const hosts = useDraftHosts(value => value.hosts)
  const { host, workspace, workspaces, presets, rows, previews, error } = useDraftOptions(value => value)
  const [preset, setPreset] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const [edit, setEdit] = useState<{ row: DraftRow; title?: string }>()
  const active = host && hosts.find(entry => hostKey(entry.ref) === hostKey(host))
  const run = useCallback((operation: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setFailure(undefined)
    void operation().then(() => {
      if (edit && host) { setEdit(undefined); selectDraftTarget(host, workspace) }
    }).catch((reason: unknown) => { setFailure(reason instanceof Error ? reason.message : String(reason)) })
      .finally(() => { setBusy(false) })
  }, [busy, edit, host, workspace, selectDraftTarget])
  const open = useCallback((row: DraftRow) => {
    if (workspace) run(() => openDraft(row.sessionId, workspace, row.generation))
  }, [openDraft, run, workspace])
  const latest = useCallback(() => { if (rows?.[0]) open(rows[0]) }, [rows, open])
  const create = useCallback(() => {
    if (host && workspace) run(() => createOnHost(host, workspace, preset || undefined))
  }, [createOnHost, host, preset, run, workspace])
  const refresh = useCallback(() => {
    if (!host) return
    setFailure(undefined)
    setEdit(undefined)
    selectDraftTarget(host, workspace)
  }, [host, selectDraftTarget, workspace])
  const beginEdit = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const row = rows?.find(item => item.sessionId === event.currentTarget.value)
    if (row) setEdit(event.currentTarget.name === 'rename' ? { row, title: row.title || row.summary } : { row })
  }, [rows])
  const cancel = useCallback(() => { setEdit(undefined) }, [])
  const confirm = useCallback(() => {
    if (!edit) return
    const { row, title } = edit
    run(() => title === undefined ? deleteDraft(row.sessionId, row.version, row.generation)
      : renameDraft(row.sessionId, row.version, title, row.generation))
  }, [deleteDraft, edit, renameDraft, run])
  const blocked = busy || !!edit || !workspace || active?.phase !== 'ready' || !active.capabilities.connectBlank
    || (!!preset && !presets?.presets.some(item => item.id === preset && !item.broken))
  return (
    <Modal open title={t('draft.list')} closeLabel={t('close')} onClose={closeDrafts}
      footer={<div className={css.actions}>
        <Button variant="outline" disabled={busy || !!edit || !rows?.length} onClick={latest}>{t('draft.latest')}</Button>
        <Button variant="primary" data-testid="draft-create" disabled={blocked} onClick={create}>{t('actions.newSession')}</Button>
      </div>}>
      <div className={css.body} data-testid="draft-picker">
        <label>{t('draft.host')}
          <select data-testid="draft-host" value={active ? hostKey(active.ref) : ''} disabled={busy} onChange={(event) => {
            const target = hosts.find(entry => hostKey(entry.ref) === event.target.value)
            if (target) selectDraftTarget(target.ref)
          }}>
            <option value="" disabled>{t('draft.host')}</option>
            {hosts.map(info => <option key={hostKey(info.ref)} value={hostKey(info.ref)} disabled={info.phase !== 'ready'}>
              {info.label}{info.phase !== 'ready' && ` · ${t('session.offline')}`}
            </option>)}
          </select>
        </label>
        <label>{t('section.workspaces')}
          <select data-testid="draft-workspace" value={workspace ?? ''} disabled={busy || !workspaces?.items.length}
            onChange={(event) => { if (host) selectDraftTarget(host, event.target.value as WorkspaceId) }}>
            <option value="" disabled>{t('section.workspaces')}</option>
            {workspaces?.items.map(w => <option key={w.workspaceId} value={w.workspaceId}>
              {workspaceDisplayTitle(w.title, t('workspace.defaultName'))} · {w.path}
            </option>)}
          </select>
        </label>
        <label>{t('draft.preset')}
          <select value={preset} disabled={busy || !presets} onChange={(event) => { setPreset(event.target.value) }}>
            <option value="">{t('draft.default')}</option>
            {presets?.presets.map(item => <option key={item.id} value={item.id} disabled={!!item.broken}>{item.name || item.id}</option>)}
          </select>
        </label>
        <div className={css.actions}>
          <Button variant="outline" disabled={busy || !host} onClick={refresh}>{t('draft.refresh')}</Button>
          {(busy || (host && !error && !rows)) && <span role="status">{t('draft.pending')}</span>}
          {rows?.length === 0 && <span>{t('draft.empty')}</span>}
        </div>
        {(error || failure) && <div role="alert" className={css.error}>{failure ?? error}</div>}
        {rows?.map((row) => {
          const info = previews?.[row.sessionId]
          const title = row.title || row.summary || t('session.untitled')
          const editing = edit?.row === row
          return <section className={css.row} key={row.sessionId}>
            <button type="button" data-draft-session={row.sessionId} className={css.open} disabled={busy || !!edit}
              onClick={() => { open(row) }}>
              {info?.thumbnail && <img alt="" src={info.thumbnail} />}
              <strong>{title}</strong>
              {row.title && row.summary && <span>{row.summary}</span>}
              <span>{[new Date(row.updatedAt).toLocaleString(), info?.model, info?.preset,
                row.attachmentCount ? t('draft.attachments', { n: row.attachmentCount }) : undefined,
                row.viewers ? t('draft.viewers', { n: row.viewers }) : undefined,
                info && t(info.uploading ? 'draft.upload' : 'draft.saved')].filter(Boolean).join(' · ')}</span>
            </button>
            {editing && (edit.title === undefined ? <span>{t('draft.deleteConfirm')}</span> :
              <input aria-label={t('rename')} autoFocus disabled={busy} value={edit.title}
                onChange={(event) => { setEdit({ row, title: event.target.value }) }} />)}
            <div className={css.actions}>
              {editing ? <>
                <Button variant="outline" disabled={busy} onClick={cancel}>{t('cancel')}</Button>
                <Button variant="primary" disabled={busy || edit.title?.trim() === ''} onClick={confirm}>
                  {t(edit.title === undefined ? 'draft.delete' : 'draft.save')}
                </Button>
              </> : <>
                <Button variant="outline" disabled={busy || !!edit} name="rename" value={row.sessionId} onClick={beginEdit}>
                  {t('rename')}
                </Button>
                <Button variant="outline" disabled={busy || !!edit} name="delete" value={row.sessionId} onClick={beginEdit}>
                  {t('draft.delete')}
                </Button>
              </>}
            </div>
          </section>
        })}
      </div>
    </Modal>
  )
}
