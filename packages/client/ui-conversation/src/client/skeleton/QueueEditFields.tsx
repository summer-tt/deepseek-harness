/** Ordered text and image fields rendered inside the resident composer during a queue edit. */
import { useEffect, useId, useRef, useState } from 'react'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { Button, IconCloseOutlineRegular, IconPaperclipOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { QueueEditorActions, QueueEditView } from '../contract/queue-edit.ts'
import css from './InputBar.module.css'

const ERROR_KEYS = {
  'transfer-missing': 'queue.transferMissing', begin: 'queue.editFailed', send: 'queue.commitFailed', unknown: 'queue.editUnknown',
  turn: 'queue.editTurnEnded', storage: 'queue.editStorage', image: 'image.unsupportedType',
} as const

function QueueEditImage({ attachment, load, label }: {
  attachment: ImageAttachmentRef
  load: QueueEditorActions['loadImage']
  label: string
}) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    let active = true
    void load(attachment).then((value) => {
      if (active) setUrl(value)
    }, (_error: unknown) => { /* The image label and removal action remain available. */ })
    return () => { active = false }
  }, [attachment, load])
  return url === undefined ? null : <img className={css.queueEditImage} src={url} alt={label} />
}

/** The contents and actions of the queued-message composer. */
export function QueueEditFields({ state, actions, writable, canRecover, t }: PropsLocale<'conversation'> & {
  state: QueueEditView
  actions: QueueEditorActions
  writable: boolean
  canRecover: boolean
}) {
  const picker = useRef<HTMLInputElement>(null)
  const title = useId()
  const draft = state.draft
  const error = state.error === undefined ? undefined : t(ERROR_KEYS[state.error])
  const hasPendingDelivery = state.delivery !== undefined
  const checkResult = hasPendingDelivery && (
    <Button size="sm" disabled={state.busy || !state.canCheck || !writable} onClick={actions.checkResult}>{t('queue.checkResult')}</Button>
  )
  if (draft === undefined) return error === undefined && state.recovery === undefined ? null : (
    <div className={css.queueEdit}>
      {error !== undefined && <span role="alert">{error}</span>}
      {state.recovery !== undefined && <div className={css.queueEditFooter}>
        <Button size="sm" disabled={state.busy || state.canRecover !== true || !canRecover} onClick={actions.recover}>
          {t(state.recovery === 'retry-transfer' ? 'queue.retryTransfer' : 'queue.resume')}
        </Button>
        {state.recovery === 'draft' && <Button size="sm" disabled={state.busy || (hasPendingDelivery && state.delivery !== 'missing')}
          onClick={actions.discard}>{t('queue.discardDraft')}</Button>}
        {checkResult}
      </div>}
    </div>
  )
  const canSend = !state.busy && state.canSend && writable && !draft.lostImages && (draft.images.length > 0
    || draft.blocks.some(block => block.type === 'image' || block.text.trim() !== ''))
  const mode = draft.mode === 'steer' && !state.canSteer && !hasPendingDelivery ? 'queue' : draft.mode
  const canChange = !state.busy && !hasPendingDelivery
  return (
    <section className={css.queueEdit} aria-labelledby={title} aria-busy={state.busy}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.defaultPrevented || event.key !== 'Enter'
          || event.shiftKey || !(event.target instanceof HTMLTextAreaElement)) return
        event.preventDefault()
        if (!canSend || hasPendingDelivery) return
        const complementary = (event.ctrlKey || event.metaKey) && state.canSteer
        actions.send(complementary ? (mode === 'steer' ? 'queue' : 'steer') : mode)
      }}>
      <div className={css.queueEditHeader}>
        <span id={title}>{t('queue.editing')}</span>
        <Button size="sm" disabled={state.busy || (hasPendingDelivery && state.delivery !== 'missing')}
          onClick={actions.discard}>{t('queue.discardDraft')}</Button>
      </div>
      {error !== undefined && <div className={css.queueEditFeedback} role="alert">{error}</div>}
      {hasPendingDelivery && <div className={css.queueEditFeedback} role="status">
        {t(state.delivery === 'missing' ? 'queue.editReceiptMissing' : 'queue.editUnknown')}{checkResult}
      </div>}
      {error === undefined && !state.canSend && !state.busy && (
        <div className={css.queueEditFeedback} role="status">{t('queue.editWaiting')}</div>
      )}
      {draft.lostImages && (
        <div className={css.queueEditFeedback} role="alert">
          {t('queue.imagesLost')} <Button size="sm" disabled={!canChange} onClick={actions.dismissMissingImages}>{t('queue.withoutImages')}</Button>
        </div>
      )}
      <div className={css.queueEditBlocks}>
        {draft.blocks.map((block) => {
          if (block.type === 'text') return (
            <textarea key={block.index} className={css.queueEditText} rows={2} aria-label={t('queue.editText')}
              value={block.text} readOnly={!canChange} onChange={(event) => { actions.setText(block.index, event.target.value) }} />
          )
          const label = block.attachment.name ?? t('queue.image')
          return (
            <div className={css.queueEditAttachment} key={block.index}>
              <QueueEditImage attachment={block.attachment} load={actions.loadImage} label={label} />
              <span>{label}</span>
              <Tooltip label={t('image.remove', { name: label })} disabled={!canChange}>
                <Button size="sm" aria-label={t('image.remove', { name: label })} disabled={!canChange}
                  onClick={() => { actions.removeOriginal(block.index) }}><IconCloseOutlineRegular size={14} /></Button>
              </Tooltip>
            </div>
          )
        })}
        {draft.images.map((image) => {
          const label = image.name || t('queue.image')
          return (
            <div className={css.queueEditAttachment} key={image.url}>
              <img className={css.queueEditImage} src={image.url} alt={label} />
              <span>{label}</span>
              <Tooltip label={t('image.remove', { name: label })} disabled={!canChange}>
                <Button size="sm" aria-label={t('image.remove', { name: label })} disabled={!canChange}
                  onClick={() => { actions.removeImage(image.url) }}><IconCloseOutlineRegular size={14} /></Button>
              </Tooltip>
            </div>
          )
        })}
      </div>
      <div className={css.queueEditFooter}>
        <input ref={picker} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={(event) => {
          const files = [...event.currentTarget.files ?? []]
          event.currentTarget.value = ''
          actions.addImages(files)
        }} />
        <Button size="sm" icon={<IconPaperclipOutlineRegular />} disabled={!canChange}
          onClick={() => { picker.current?.click() }}>{t('queue.addImages')}</Button>
        {state.canSteer && !hasPendingDelivery && (
          <select className={css.queueEditMode} aria-label={t('queue.editDelivery')} value={mode} disabled={!canChange}
            onChange={(event) => { actions.setMode(event.currentTarget.value === 'steer' ? 'steer' : 'queue') }}>
            <option value="queue">{t('queue.editFollowUp')}</option>
            <option value="steer">{t('queue.editSteer')}</option>
          </select>
        )}
        <Button size="sm" variant="primary" className={css.queueEditSend} disabled={!canSend}
          onClick={() => { actions.send(mode) }}>{t(hasPendingDelivery ? 'queue.retrySend' : mode === 'steer' ? 'queue.editSteer' : 'queue.editFollowUp')}</Button>
      </div>
    </section>
  )
}
