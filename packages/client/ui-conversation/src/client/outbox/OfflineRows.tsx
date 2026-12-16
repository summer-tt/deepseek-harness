import { useCallback, useEffect, useId, useState } from 'react'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  IconCheckOutlineRegular, IconCloseOutlineRegular, IconEditOutlineRegular, IconRefreshOutlineRegular,
  IconTrashOutlineRegular, InlineEditor, SegmentedControl, StateDot, Tag, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SerializedPrompt } from '../contract/composer-submission.ts'
import { editPrompt } from '../edited-prompt.ts'
import type { OutboxEntry } from './store.ts'
import css from './OfflineRows.module.css'

/** Delivery intent of one local prompt: wait for the running turn, or steer it. */
export type OfflinePromptMode = 'queue' | 'steer'

/** Prompt content of one outbox entry; the store owns the identity and state around it. */
export interface OfflinePrompt extends SerializedPrompt {
  readonly mode: OfflinePromptMode
}

/** Reason codes the outbox store assigns; each one has a static localized explanation. */
const REASON_TEXT: Record<string, keyof OfflineRowsLabels> = {
  'not-accepted': 'reasonNotAccepted',
  'aborted': 'reasonAborted',
  'delivery-error': 'reasonDeliveryError',
  'turn-ended': 'reasonTurnEnded',
}

/**
 * Resolve a store-assigned reason to a static localized explanation.
 * Unknown reasons fall back to the generic explanation rather than showing raw codes.
 * @param reason - the raw `OutboxEntry.reason` value.
 * @param labels - the row's locale dictionary.
 * @returns the localized explanation for the reason, or the generic one.
 */
function offlineReasonText(reason: string, labels: OfflineRowsLabels): string {
  const key = REASON_TEXT[reason] ?? 'reasonUnknown'
  return labels[key]
}

/** All user-visible copy of the offline row list, resolved once from the typed `t` seat. */
export interface OfflineRowsLabels {
  /** Accessible name of the list. */
  readonly heading: string
  /** Action: open the row editor. */
  readonly edit: string
  /** Action: save the edited prompt. */
  readonly save: string
  /** Action: leave the editor without saving. */
  readonly cancelEdit: string
  /** Action: forget a pending or blocked prompt. */
  readonly remove: string
  /** Action: forget an ambiguous prompt locally; the Host may already hold it. */
  readonly dismiss: string
  /** Action: make a blocked prompt eligible for delivery again. */
  readonly retry: string
  /** Accessible name of the queue/steer mode selector. */
  readonly modeLabel: string
  /** Mode: wait for the running turn to finish. */
  readonly modeQueue: string
  /** Mode: deliver into the running turn. */
  readonly modeSteer: string
  /** State: waiting for the Session to become ready. */
  readonly statePending: string
  /** State: delivery in flight. */
  readonly stateSending: string
  /** State: the Host refused delivery; edit then retry. */
  readonly stateBlocked: string
  /** State: delivery outcome unknown; frozen and never retried automatically. */
  readonly stateAmbiguous: string
  /** Why an ambiguous row is frozen. */
  readonly ambiguousHint: string
  /** Why a blocked row needs an explicit retry after editing. */
  readonly blockedHint: string
  /** Shown when `edit` returned false and the draft was not saved. */
  readonly editFailed: string
  /** Reason: the Host confirmed the prompt was not accepted. */
  readonly reasonNotAccepted: string
  /** Reason: the attempt was aborted before a definite answer. */
  readonly reasonAborted: string
  /** Reason: the delivery call failed without a definite answer. */
  readonly reasonDeliveryError: string
  /** Reason: the steer targeted a turn that already ended. */
  readonly reasonTurnEnded: string
  /** Reason: any code the list does not name explicitly. */
  readonly reasonUnknown: string
  /** Content when the list has no entries. */
  readonly empty: string
}

/**
 * Resolve the offline row copy from the conversation namespace.
 * @param t - the typed locale seat of the mounting entry.
 * @returns the labels object the list consumes.
 */
export function outboxLabels(t: TranslateNS<'conversation'>): OfflineRowsLabels {
  return {
    heading: t('offline.heading'),
    edit: t('offline.edit'),
    save: t('offline.save'),
    cancelEdit: t('offline.cancelEdit'),
    remove: t('offline.remove'),
    dismiss: t('offline.dismiss'),
    retry: t('offline.retry'),
    modeLabel: t('offline.modeLabel'),
    modeQueue: t('offline.modeQueue'),
    modeSteer: t('offline.modeSteer'),
    statePending: t('offline.statePending'),
    stateSending: t('offline.stateSending'),
    stateBlocked: t('offline.stateBlocked'),
    stateAmbiguous: t('offline.stateAmbiguous'),
    ambiguousHint: t('offline.ambiguousHint'),
    blockedHint: t('offline.blockedHint'),
    editFailed: t('offline.editFailed'),
    reasonNotAccepted: t('offline.reasonNotAccepted'),
    reasonAborted: t('offline.reasonAborted'),
    reasonDeliveryError: t('offline.reasonDeliveryError'),
    reasonTurnEnded: t('offline.reasonTurnEnded'),
    reasonUnknown: t('offline.reasonUnknown'),
    empty: t('offline.empty'),
  }
}

/** Props of the offline row list; all data and callbacks arrive from the owner. */
export interface OfflineRowsProps {
  /** Entries of the current Session in delivery order. */
  readonly entries: readonly OutboxEntry<OfflinePrompt>[]
  /**
   * Replace an editable entry's content and mode.
   * @param id - entry identity.
   * @param text - replacement prompt text.
   * @param mode - replacement delivery mode.
   * @param ranges - surviving quote offsets, empty if all original quotes were removed.
   * @returns whether the store accepted the edit; false keeps the editor open.
   */
  readonly edit: (
    id: SessionRequestId, text: string, mode: OfflinePromptMode, ranges?: SerializedPrompt['quoteRanges'],
  ) => boolean
  /**
   * Forget an entry locally. The store refuses entries that are actively sending.
   * @param id - entry identity.
   * @returns whether the entry was removed.
   */
  readonly remove: (id: SessionRequestId) => boolean
  /**
   * Make a blocked entry eligible again. Omit to hide every retry action; an
   * ambiguous entry never shows one, because resending an unknown outcome is
   * the Host's decision, not the list's.
   * @param id - entry identity.
   * @returns whether the store authorized the retry.
   */
  readonly retry?: ((id: SessionRequestId) => boolean) | undefined
  /** Localized copy. */
  readonly labels: OfflineRowsLabels
}

interface Draft extends SerializedPrompt {
  readonly id: SessionRequestId
  readonly mode: OfflinePromptMode
}

/**
 * Render the pending prompts of one Session. Pending and blocked rows can be
 * edited and switch between queue and steer; sending and ambiguous rows are
 * frozen and only describe their state. Nothing here sends: delivery stays
 * with the store that owns `entries`.
 * @param props - the owner's entries, callbacks, and copy.
 * @returns the row list, or an empty-state notice when no entries remain.
 */
export function OfflineRows({ entries, edit, remove, retry, labels }: OfflineRowsProps) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [failed, setFailed] = useState<SessionRequestId | null>(null)
  const listId = useId()
  const headingId = `${listId}-heading`
  const editingId = draft?.id ?? null
  // The store may settle or withdraw an entry while its editor is open.
  const editing = editingId === null ? undefined : entries.find(entry => entry.id === editingId)
  const editingLive = editing !== undefined && editing.editable
  const draftId = draft?.id ?? null

  useEffect(() => {
    if (draftId !== null && !editingLive) setDraft(null)
  }, [draftId, editingLive])

  const cancel = useCallback(() => { setDraft(null); setFailed(null) }, [])
  const changeMode = useCallback((mode: OfflinePromptMode) => {
    setDraft(current => current === null ? null : { ...current, mode })
  }, [])
  const changeText = useCallback((text: string, caret?: number, selection?: { start: number; end: number }) => {
    setDraft((current) => {
      if (current === null) return null
      if (current.quoteRanges === undefined) return { ...current, text }
      const prompt = editPrompt(current, text, caret, selection)
      // An empty array prevents save from reattaching deleted quotes to pasted text.
      return { ...current, text, quoteRanges: prompt.quoteRanges ?? [] }
    })
  }, [])
  const save = useCallback((): void => {
    if (draft === null || draft.text.trim() === '') return
    const saved = draft.quoteRanges === undefined ? edit(draft.id, draft.text, draft.mode)
      : edit(draft.id, draft.text, draft.mode, draft.quoteRanges)
    if (saved) {
      setDraft(null)
      setFailed(null)
    } else {
      setFailed(draft.id)
    }
  }, [draft, edit])

  if (entries.length === 0) {
    return <p className={css.empty} role="status">{labels.empty}</p>
  }

  const stateLabel = (entry: OutboxEntry<OfflinePrompt>): string => {
    switch (entry.state) {
      case 'pending': return labels.statePending
      case 'sending': return labels.stateSending
      case 'blocked': return labels.stateBlocked
      case 'ambiguous': return labels.stateAmbiguous
    }
  }

  const stateTagTone = (entry: OutboxEntry<OfflinePrompt>): 'quiet' | 'danger' | 'warning' => {
    switch (entry.state) {
      case 'pending': return 'quiet'
      case 'sending': return 'quiet'
      case 'blocked': return 'danger'
      case 'ambiguous': return 'warning'
    }
  }

  const openEditor = (entry: OutboxEntry<OfflinePrompt>): void => {
    setFailed(null)
    const { text, mode, quoteRanges } = entry.payload
    setDraft({ id: entry.id, text, mode, ...quoteRanges === undefined ? {} : { quoteRanges } })
  }

  const options = [
    { value: 'queue' as const, label: labels.modeQueue },
    { value: 'steer' as const, label: labels.modeSteer },
  ]

  return (
    <section className={css.list} aria-labelledby={headingId} data-offline-outbox="">
      <h3 id={headingId} className={css.heading}>{labels.heading}</h3>
      <ul className={css.rows} aria-labelledby={headingId}>
        {entries.map((entry) => {
          const isEditing = editingId === entry.id && entry.editable
          const hint = entry.state === 'ambiguous' ? labels.ambiguousHint : labels.blockedHint
          const dotState = entry.state === 'sending' ? 'ongoing' : 'warning'
          const modeText = entry.payload.mode === 'queue' ? labels.modeQueue : labels.modeSteer
          const reason = entry.reason === undefined ? undefined : offlineReasonText(entry.reason, labels)
          return (
            <li key={entry.id} className={css.row} data-state={entry.state}>
              {isEditing && draft !== null
                ? (
                  <div className={css.editor}>
                    <InlineEditor
                      value={draft.text}
                      label={labels.edit}
                      onEdit={changeText}
                      onSave={save}
                      onCancel={cancel}
                    />
                    <SegmentedControl
                      id={`${listId}-${entry.id}-mode`}
                      value={draft.mode}
                      options={options}
                      onChange={changeMode}
                      label={labels.modeLabel}
                    />
                    {failed === entry.id && <p className={css.error} role="alert">{labels.editFailed}</p>}
                    <div className={css.actions}>
                      <Tooltip portal label={labels.save} side="bottom" delayMs={500}>
                        <button
                          type="button"
                          className={css.action}
                          aria-label={labels.save}
                          disabled={draft.text.trim() === ''}
                          onClick={save}
                        >
                          <IconCheckOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                      <Tooltip portal label={labels.cancelEdit} side="bottom" delayMs={500}>
                        <button
                          type="button"
                          className={css.action}
                          aria-label={labels.cancelEdit}
                          onClick={cancel}
                        >
                          <IconCloseOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                )
                : (
                  <>
                    <span className={css.preview}>{entry.payload.text}</span>
                    <Tag tone="quiet">{modeText}</Tag>
                    <Tag tone={stateTagTone(entry)}>{stateLabel(entry)}</Tag>
                    {(entry.state === 'ambiguous' || entry.state === 'blocked') && (
                      <span className={css.hint} role="note">
                        {hint}
                      </span>
                    )}
                    {reason !== undefined && <span className={css.reason}>{reason}</span>}
                    <div className={css.actions}>
                      {entry.state === 'ambiguous' && (
                        <Tooltip portal label={labels.dismiss} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={labels.dismiss}
                            onClick={() => { remove(entry.id) }}
                          >
                            <IconCloseOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                      )}
                      {entry.state !== 'ambiguous' && entry.editable && (
                        <>
                          <Tooltip portal label={labels.edit} side="bottom" delayMs={500}>
                            <button
                              type="button"
                              className={css.action}
                              aria-label={labels.edit}
                              onClick={() => { openEditor(entry) }}
                            >
                              <IconEditOutlineRegular size={14} />
                            </button>
                          </Tooltip>
                          <Tooltip portal label={labels.remove} side="bottom" delayMs={500}>
                            <button
                              type="button"
                              className={css.action}
                              aria-label={labels.remove}
                              onClick={() => { remove(entry.id) }}
                            >
                              <IconTrashOutlineRegular size={14} />
                            </button>
                          </Tooltip>
                          {entry.state === 'blocked' && retry !== undefined && (
                            <Tooltip portal label={labels.retry} side="bottom" delayMs={500}>
                              <button
                                type="button"
                                className={css.action}
                                aria-label={labels.retry}
                                onClick={() => { retry(entry.id) }}
                              >
                                <IconRefreshOutlineRegular size={14} />
                              </button>
                            </Tooltip>
                          )}
                        </>
                      )}
                      {entry.state !== 'ambiguous' && !entry.editable && (
                        <span className={css.frozenIcon} aria-hidden>
                          <StateDot state={dotState} />
                        </span>
                      )}
                    </div>
                  </>
                )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
