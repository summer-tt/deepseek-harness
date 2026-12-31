/** The default composer body: the 'conversation.composer.bar' slot entry.
 * Machine state arrives through the standard provide channel
 * (useInput + inputActions); the keyboard/DOM command face and stop arrive
 * through this entry's own inject, whose hooks compartment binds
 * useNotices/useLexicon; layout-phase inputs (variant and placeholder) ride
 * the owner props. Session facts
 * (running/removed/promptError) are self-selected via useSession.
 *
 * The text surface is the shell-owned Lexical editor bound here through
 * ComposerContentEditable; chips render as decorator portals, and the
 * keymap registers submit/menu/paste gestures on the editor command layer.
 * The no-session state renders the SAME div inert as the Workspace-picker
 * trigger instead of a parallel tree.
 */

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ChangeEvent, KeyboardEvent, MouseEvent } from 'react'
import clsx from 'clsx'
import { ComposerCommandTrigger } from './ComposerCommandTrigger.tsx'
import { OfflineStashControl, StashControl } from './StashControl.tsx'
import { PendingFiles, SendIcon } from './HeroControls.tsx'
import {
  Button, focusWithoutRing, IconCloseOutlineRegular, IconTriangleRightFillRegular, IconWarningOutlineRegular, modalSelector,
  Toast, Tooltip, useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
// Type-only: the `useMobile` standard prop merge.
import type {} from '@deepseek-ai/dsh-client-ui-responsive/client'
// Type-only: the `plan` projection key merge (the TodoDock posture — the
// composer reads a host-computed value; the domain owns the key).
import type {} from '@deepseek-ai/dsh-plan-mode/client'
// Type-only: the `goal` projection key merge (hint disambiguation).
import type {} from '@deepseek-ai/dsh-goal/client'
// The `imageLimits` projection key merge (intake pre-check) arrives with the
// wire types: apiproxy's sessions contract declares it, and client-runtime's
// api-remotes import already places it in every client program.
import type { PropsLocale, Translate } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ComposerOccurrenceId } from '../contract/draft-editor.ts'
import type { ComposerBarProps, DraftFileUpload, inputBarChildren } from '../contract/slots.ts'
import type { QueueEditorActions, QueueEditView } from '../contract/queue-edit.ts'
import { DraftEditor } from '../input/editor/DraftEditor.tsx'
import type { SharedDraft } from '../input/shared-draft.ts'
import {
  focusDraftEditor, installDraftFilePicker, installDraftKeyboardDismissal, installDraftKeymap, installDraftWheel,
  revealDraftSelection,
} from '../input/editor/view-binding.ts'
import { cachedComposer, resolveSubmitMode } from '../input/submission-policy.ts'
import { attachmentErrorText, imageSizeText, promptErrorText } from '../image-labels.ts'
import { rememberHeroComposer } from './hero-keys.ts'
import { IMAGE_MEDIA_TYPES, isImageMediaType } from '../service.ts'
import { ContextMeter } from './ContextMeter.tsx'
import { useComposerReadings } from './composer-readings.ts'
import { observeControlRow } from './control-row-layout.ts'
import css from './InputBar.module.css'

export type InputBarProps = ComposerBarProps<keyof typeof inputBarChildren>

const QUEUE_EDIT_ERRORS = {
  'transfer-missing': 'queue.transferMissing', begin: 'queue.editFailed', send: 'queue.commitFailed', unknown: 'queue.editUnknown',
  turn: 'queue.editTurnEnded', storage: 'queue.editStorage', image: 'image.unsupportedType',
} as const

const DRAFT_FAILURE_MESSAGES = {
  read: 'shared.errorRead', write: 'shared.errorWrite', storage: 'shared.errorStorage',
  access: 'shared.errorAccess', other: 'shared.error',
} as const

/** Delivery feedback and recovery for queue edits that need attention. */
function QueueEditNotice({ state, actions, canRecover, missingImages, t }: PropsLocale<'conversation'> & {
  state: QueueEditView
  actions: QueueEditorActions
  canRecover: boolean
  /** Whether this edit holds the composite document, so its missing images block the composer. */
  missingImages: boolean
}) {
  const error = state.error === undefined ? undefined : t(QUEUE_EDIT_ERRORS[state.error])
  const hasPendingDelivery = state.delivery !== undefined
  const checkResult = hasPendingDelivery && (
    <Button size="sm" disabled={state.busy || !state.canCheck} onClick={actions.checkResult}>{t('queue.checkResult')}</Button>
  )
  return (
    <div className={css.queueEditBar} role="status" aria-busy={state.busy} data-queue-edit-bar>
      {checkResult}
      {error !== undefined && <span className={css.queueEditFeedback} role="alert">{error}</span>}
      {hasPendingDelivery && (
        <span className={css.queueEditFeedback}>
          {t(state.delivery === 'missing' ? 'queue.editReceiptMissing' : 'queue.editUnknown')}
        </span>
      )}
      {error === undefined && !state.canSend && !state.busy && (
        <span className={css.queueEditFeedback}>{t('queue.editWaiting')}</span>
      )}
      {missingImages && state.lostImages && (
        <span className={css.queueEditFeedback} role="alert">
          {t('queue.imagesLost')}
          <Button size="sm" disabled={state.busy} onClick={actions.dismissMissingImages}>{t('queue.withoutImages')}</Button>
        </span>
      )}
      {state.recovery !== undefined && (
        <Button size="sm" disabled={state.busy || state.canRecover !== true || !canRecover} onClick={actions.recover}>
          {t(state.recovery === 'retry-transfer' ? 'queue.retryTransfer' : 'queue.resume')}
        </Button>
      )}
    </div>
  )
}

const SEND_PROGRESS_DELAY_MS = 250
const DRAFT_NOTICE_DELAY_MS = 5000

/** Rotating progress glyph shared by sending and manual draft retry. */
function ProgressSpinner({ size = 16 }: { size?: number }) {
  return (
    <svg className={css.sendingSpinner} viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" />
      <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

/**
 * Show decisions immediately and keep transient connection failures quiet.
 * @param props - Shared draft, native file recovery state, retry callback and translations.
 * @returns An inline warning with recovery details when the draft needs attention.
 */
export function SharedDraftIndicator({ draft, t, upload, retryUploads, offline = false, retryDisabled = false }: PropsLocale<'conversation'> & {
  offline?: boolean
  retryDisabled?: boolean
  draft: Pick<SharedDraft, 'view' | 'legacy' | 'removeMissing' | 'resolve' | 'retry'>
  upload: 'syncing' | 'local' | undefined
  retryUploads: () => void
}) {
  const subscribe = useCallback((listener: () => void) => draft.view.subscribe(listener), [draft])
  const view = useSyncExternalStore(subscribe, () => draft.view.getSnapshot())
  const { viewers, conflict, pending, recovering, failureKind } = view
  const manual = view.manualRetrying === true
  const uploadRetry = upload && !recovering && (view.status === 'synced' || (draft.legacy && view.status === 'local'))
  const status = uploadRetry ? upload : view.status
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const missing = pending?.find(file => file.missing)
  const decision = status === 'conflict' || status === 'unknown'
  const attention = decision || view.reveal ? `${status}:${view.reveal ?? 0}` : missing ? `missing:${missing.key}` : undefined
  // Recovery can alternate between local and syncing. Time the whole incident.
  const interrupted = manual || recovering || uploadRetry || status === 'error' || status === 'local'
  const [prolonged, setProlonged] = useState(false)
  useEffect(() => {
    if (manual) {
      // Keep the incident visible across retry stages and a repeated failure.
      setProlonged(true)
      return
    }
    if (!interrupted) {
      setProlonged(false)
      return
    }
    const timer = setTimeout(() => { setProlonged(true) }, DRAFT_NOTICE_DELAY_MS)
    return () => { clearTimeout(timer) }
  }, [manual, interrupted])
  const visible = offline || !!attention || manual || (interrupted && prolonged)
  const noticeOnly = !manual && offline && !attention && !pending?.length && !uploadRetry && status !== 'error'
  const [mode, setMode] = useState<'manual' | 'auto'>()
  const lastAlert = useRef<string | undefined>(undefined)
  const open = visible && !noticeOnly && mode !== undefined
  const close = useCallback(() => { setMode(undefined) }, [])
  const [feedback, setFeedback] = useState('')
  useDismissOnOutsidePointer(root, open, close)
  useLayoutEffect(() => {
    // A retry may pass through syncing repeatedly before the same failure returns.
    // Keep user-opened details live and only announce each incident once.
    if (manual) {
      // Keep opened details live through the retry and a repeated failure.
      setMode(current => current === 'auto' ? 'manual' : current)
      setFeedback('')
      return
    }
    if (!attention) {
      if (status === 'synced') lastAlert.current = undefined
      setMode(current => !visible || noticeOnly || current === 'auto' ? undefined : current)
    } else if (attention !== lastAlert.current) {
      lastAlert.current = attention
      setMode(current => current ?? 'auto')
    }
    setFeedback('')
  }, [attention, status, visible, noticeOnly, manual])
  useLayoutEffect(() => {
    const surface = panel.current
    const anchor = root.current
    const button = trigger.current
    if (!open || !surface || !anchor || !button) return
    const viewport = window.visualViewport
    const scroller = anchor.closest('[data-conversation-scroll]')
    const card = anchor.closest('[data-composer-card]')
    const place = () => {
      const bounds = button.getBoundingClientRect()
      const clip = scroller?.getBoundingClientRect()
      // Keyboards can pan or shrink the visual viewport without resizing the window.
      const top = viewport?.offsetTop ?? 0
      const height = viewport?.height ?? window.innerHeight
      const bottom = Math.min(top + height, clip?.bottom ?? Infinity)
      const above = bounds.top - Math.max(top, clip?.top ?? top) - 12
      const cap = height * 0.4
      const needed = Math.min(cap, surface.scrollHeight)
      const cardBottom = card?.getBoundingClientRect().bottom ?? bounds.bottom
      // Prefer the far edge of the card to keep the toolbar available.
      const start = bottom - cardBottom - 12 >= needed ? cardBottom : bounds.bottom
      const below = bottom - start - 12
      const down = above < needed && below > above
      const available = Math.max(0, Math.min(cap, down ? below : above))
      const origin = anchor.getBoundingClientRect().top
      surface.style.maxHeight = `${available}px`
      surface.style.top = `${(down ? start + 4 : bounds.top - 4 - surface.offsetHeight) - origin}px`
      surface.toggleAttribute('data-inset', down && start < cardBottom)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(surface)
    if (card) observer.observe(card)
    if (scroller) observer.observe(scroller)
    window.addEventListener('resize', place)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    scroller?.addEventListener('scroll', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
      scroller?.removeEventListener('scroll', place)
    }
  }, [open])
  useEffect(() => {
    if (!open) return
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      event.preventDefault()
      if (root.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true })
      close()
    }
    document.addEventListener('keydown', dismiss, true)
    return () => { document.removeEventListener('keydown', dismiss, true) }
  }, [open, close])
  const run = useCallback((action: () => Promise<void>, success = '') => {
    setFeedback('')
    void Promise.resolve().then(action).then(() => { setFeedback(success) }, () => { setFeedback(t('shared.failed')) })
  }, [t])
  const remove = useCallback((event: MouseEvent<HTMLButtonElement>) => { draft.removeMissing(event.currentTarget.value) }, [draft])
  const choose = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const choice = event.currentTarget.value
    if (choice === 'local' || choice === 'remote' || choice === 'addition' || choice === 'append') run(() => draft.resolve(choice))
  }, [draft, run])
  const copy = useCallback(() => { if (conflict) run(() => navigator.clipboard.writeText(conflict.local), t('shared.copied')) }, [conflict, run, t])
  const retry = useCallback(() => {
    if (manual) return
    if (upload) retryUploads()
    if (!uploadRetry) run(() => draft.retry())
  }, [draft, run, upload, uploadRetry, retryUploads, manual])
  // Legacy Hosts use the composer's native upload progress and retry controls.
  if (!offline && !manual && draft.legacy && status === 'local' && !pending?.length && !uploadRetry) return null
  const failure = DRAFT_FAILURE_MESSAGES[failureKind ?? 'other']
  const message = ((): string => {
    if (conflict?.sent) return t('shared.sent')
    if (decision) return t(`shared.${status}`)
    if (missing) return t('shared.missing')
    if (manual || status === 'error') return t(failure)
    if (offline) return t('shared.offline')
    if (uploadRetry) return t('shared.uploadRetry')
    if (recovering) return t('shared.recovering')
    return t(`shared.${status}`)
  })()
  const label = viewers > 1 ? `${message} · ${t('shared.others')} ${viewers - 1}` : message
  const tone = decision ? status
    : manual || status === 'error' ? 'error'
      : offline || missing ? 'local'
        : status
  const showRetry = manual || (!offline && !retryDisabled
    && (uploadRetry || recovering || ['local', 'unknown', 'uploading', 'error'].includes(status)))
  return <div ref={root} className={css.draftStatus} hidden={!visible} data-draft-status={status}
    data-draft-tone={tone} data-draft-retrying={manual ? '' : undefined} data-composer-overlay>
    {noticeOnly && <div className={css.draftIndicator} role="status"><IconWarningOutlineRegular size={16} />{message}</div>}
    {visible && !noticeOnly && <button ref={trigger} type="button" className={css.draftIndicator} data-draft-indicator
      aria-expanded={open} aria-controls={open ? panelId : undefined}
      onMouseDown={(event) => { event.preventDefault() }} onClick={() => { setMode(open ? undefined : 'manual') }}>
      <IconWarningOutlineRegular size={16} />
      <span className={css.draftMessage} aria-live="polite">
        {message}
        {manual && <>{' '}<span className={css.retrying} data-draft-progress>
          <ProgressSpinner size={12} />
          {t('shared.retrying')}
        </span></>}
      </span>
      <strong>{t('shared.details')}</strong>
    </button>}
    {open && <div ref={panel} id={panelId} className={css.draftPanel}>
      <div role="status">{label}{!manual && feedback && <span> · {feedback}</span>}</div>
      {pending?.map(file => <div key={file.key} className={css.draftActions}>
        <span>{file.name}</span><progress max={file.size || 1} value={file.loaded} />
        {file.missing && <Button size="sm" value={file.key} onClick={remove}>{t('shared.remove')}</Button>}
      </div>)}
      {conflict && <div className={css.draftCompare}>
        <strong>{t('shared.mine')}</strong><pre>{conflict.local}</pre>{conflict.localFiles.join(', ')}
        <strong>{t('shared.theirs')}</strong><pre>{conflict.remote}</pre>{conflict.remoteFiles.join(', ')}
        {conflict.addition && <><strong>{t('shared.extra')}</strong><pre>{conflict.addition}</pre></>}
        <div className={css.draftActions}>
          <Button size="sm" onClick={copy}>{t('shared.copy')}</Button>
          {conflict.addition !== undefined && <Button size="sm" value="addition" onClick={choose}>{t('shared.addition')}</Button>}
          <Button size="sm" value="local" onClick={choose}>{t('shared.restore')}</Button>
          {conflict.remote && <Button size="sm" value="append" onClick={choose}>{t('shared.append')}</Button>}
          <Button size="sm" value="remote" onClick={choose}>{t('shared.discard')}</Button>
        </div>
      </div>}
      {showRetry && <Button size="sm" data-draft-retry disabled={manual} aria-busy={manual || undefined}
        icon={manual ? <ProgressSpinner /> : undefined} onClick={retry}>
        {t(status === 'unknown' ? 'shared.retrySend' : 'shared.retry')}
      </Button>}
    </div>}
  </div>
}

export const InputBar = memo(function InputBar({
  useSession, useInput, inputActions, keyboard, addFiles, removeAttachment, resolveDraftAttachments,
  retryFileUpload, registerFileIntake, openReferencedSession,
  toggleCommandMenu, stop, retry, useOfflineStaging, useOnlineOutboxSend, t,
  renderSlot, renderSlotChain, useBusyEnter, useFileUploads, useNotices, useLexicon, useMenuLauncher, useStopShortcut,
  useAccess, useMobile, useDocumentPortal, queueEditor, useQueueEdit,
  useProjection, sessionId, variant, occurrence, consumeComposerFocus, disabled: inert = false, blocked,
  workspacePickerOpen = false, onRequestWorkspace, getStashActions,
  placeholder, accessory, openingDraft, offline: targetOffline = false,
}: InputBarProps) {
  const opening = sessionId === undefined && occurrence === 'main' && variant === 'hero' ? openingDraft : undefined
  const composerId = useId() as ComposerOccurrenceId
  const shared = (keyboard as { sharedDraft?: SharedDraft } | undefined)?.sharedDraft
  const input = useInput(s => s)
  const notice = useNotices(s => s)
  const busyEnter = useBusyEnter(s => s)
  const stopKeys = useStopShortcut(keys => keys)
  const mobile = useMobile()
  const Portal = useDocumentPortal()
  // A page whose access snapshot excludes prompting, stopping, or uploading to this Session is offered
  // no Send, no Stop, or no file intake rather than a disabled control. `useAccess` is undefined only
  // without a Session, where the bar is an inert placeholder with no keyboard, stop, or file intake.
  const promptDenied = useAccess('session/prompt') === false
  const cancelDenied = useAccess('session/cancel') === false
  const uploadDenied = useAccess('fileUploads/upload') === false
  const queueEditDenied = useAccess('session/updateQueueAdvanced') === false
  const queueEdit = useQueueEdit(state => state)
  // A transferred queue row owns this composer: the same document, rail, and
  // toolbar carry it, and every submission gesture delivers it through the
  // queue edit instead of the ordinary sink.
  const queueEditing = queueEdit.active
  // The edit also speaks while it does not occupy the composer: a saved edit
  // awaiting Resume or Retry, an unconfirmed delivery, and the errors that
  // explain why it could not open.
  const queueNotice = queueEdit.recovery !== undefined || queueEdit.delivery !== undefined
    || queueEdit.error !== undefined || (queueEditing && (queueEdit.lostImages || (!queueEdit.canSend && !queueEdit.busy)))
  const stopAction = cancelDenied ? undefined : stop
  void useLexicon // hook seat stays bound by the inject compartment; text-ref decoration rides the shell's editor transforms
  const commandMenuOpen = useMenuLauncher(launcher => launcher?.source === 'command'
    && (launcher.composerId === undefined || launcher.composerId === composerId))
  const [activity, setActivity] = useState(false)
  useEffect(() => { setActivity(false) }, [sessionId])
  const promptError = useSession(s => s.promptError) ?? null
  const running = useSession(s => s.running) ?? false
  const retryableFailure = useProjection('conversationContinuation') ?? undefined
  const pendingHumanInput = useProjection('inbox', inbox =>
    inbox?.['next-step'].some(message =>
      typeof message === 'object' && message !== null && 'source' in message
      && typeof message.source === 'object' && message.source !== null && 'kind' in message.source
      && message.source.kind === 'user') ?? false)
  const historyOpen = useSession(s => s.openState === 'open') ?? false
  const parked = useSession(cachedComposer)
  const staging = useOfflineStaging(value => value)
  const authorized = useSession(s => s.mutationAuthority !== undefined)
  const transient = blocked?.allowOfflineStaging === true
  const offline = targetOffline || transient || !!parked || (staging && !authorized)
  // Desktop can show cached history before the Host confirms mutation authority.
  // Keep actions gated during that preview without announcing a disconnection.
  const previewing = useSession(s => s.openState === 'loading' && s.historyAvailability === 'cached' && !s.historyOffline)
  const showOffline = targetOffline || transient || (offline && !previewing)
  const submissionPending = useSession(s => s.pendingSubmissions.length > 0) ?? false
  const subagent = useSession(s => s.subagent) ?? null
  const removed = useSession(s => s.removed) ?? false
  const readings = useComposerReadings(useSession, sessionId)
  // Plan mode swaps the composer placeholder (the projection is the folded
  // host value; owner-prop placeholders — hero, session-unavailable — win).
  const planActive = useProjection('plan', plan => plan !== undefined && (plan.pending ? !plan.active : plan.active))
  // Absent (undefined: no frame yet) and cleared (null) both mean no goal.
  const hasGoal = useProjection('goal', goal => goal != null)
  // Session-maybe: the machine faces are absent together while no session is
  // current; the bar renders the same DOM inert instead of a parallel tree.
  const live = input !== undefined && keyboard !== undefined && inputActions !== undefined
  const draft = input?.draft ?? ''
  const editor = keyboard?.editor ?? null
  const attachments = useMemo(
    () => input === undefined || resolveDraftAttachments === undefined ? [] : resolveDraftAttachments(input.attachmentIds),
    [resolveDraftAttachments, input?.attachmentIds],
  )
  const uploads = useFileUploads(snapshot => snapshot)
  const subscribePending = useCallback((listener: () => void) => shared?.view.subscribe(listener) ?? (() => {}), [shared])
  const pendingFiles = useSyncExternalStore(subscribePending, () => shared?.view.getSnapshot().pending)
  const restoring = !queueEditing && !opening && pendingFiles?.some(file => !file.id && !file.missing)
  const empty = draft.trim() === '' && attachments.length === 0 && !restoring
  const displayedUploads = useMemo(() => {
    if (queueEditing || shared?.legacy || !attachments.length) return uploads
    let merged: Record<string, DraftFileUpload> | undefined
    for (const { id, kind } of attachments) {
      if (kind !== 'image') continue
      const native = uploads[id]
      if (native?.status === 'error') continue
      const file = pendingFiles?.find(item => item.id === id && !item.missing)
      // Only show a percentage when it describes bytes still being transferred.
      // An empty bar or a full bar would hide a pending Host acknowledgement.
      if (file) {
        merged ??= { ...uploads }
        const partial = file.loaded > 0 && file.loaded < file.size && native?.status === 'ready'
        merged[id] = { status: 'uploading', loaded: file.loaded, ...(partial ? { total: file.size } : {}) }
      } else if (native?.status === 'uploading' && native.total !== undefined && (!native.loaded || native.loaded >= native.total)) {
        merged ??= { ...uploads }
        merged[id] = { status: 'uploading', loaded: native.loaded }
      }
    }
    return merged ?? uploads
  }, [attachments, queueEditing, pendingFiles, shared, uploads])
  const retryable = useMemo(() => attachments.filter(({ id }) => {
    const upload = uploads[id]
    return upload?.status === 'error' && upload.autoRetry !== undefined
  }), [attachments, uploads])
  const retryUploads = useCallback(() => {
    for (const { id } of retryable) retryFileUpload?.(id)
  }, [retryFileUpload, retryable])
  const uploadRetry = retryable.some(({ id }) => {
    const upload = uploads[id]
    return upload?.status === 'error' && upload.autoRetry === 'local'
  }) ? 'local' : retryable.length ? 'syncing' : undefined
  const plainMessageDraft = !empty && input?.phase === 'plain' && !draft.trimStart().startsWith('/')
  const waiting = input?.waitingForAttachments === true
  const canWait = plainMessageDraft && !queueEditing && !opening && !promptDenied
  const uploadsPending = (staging && attachments.length > 0) || attachments.some(({ id, kind }) => {
    const status = uploads[id]?.status
    if (kind === 'file') return status !== 'ready'
    return status === 'error' || (status === 'uploading' && !canWait)
  })
  // Transient error banner (machine notices, image-intake rejections, and
  // prompt failures): the seq keys the Toast so an identical repeated message
  // restarts the hold-then-fade cycle instead of reusing the faded one.
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null)
  const toastSeq = useRef(0)
  const showToast = useCallback((text: string) => {
    toastSeq.current += 1
    setToast({ seq: toastSeq.current, text })
  }, [])
  const dismissToast = useCallback(() => { setToast(null) }, [])
  // The deployment's image-intake limits (absent while no attachment service
  // is composed — the pre-check below then defers entirely to the host).
  const imageLimits = useProjection('imageLimits')
  // Enter while uploads hold the send explains the first failed draft; a Host refusal names its reason.
  const failedUpload = attachments.map(attachment => uploads[attachment.id]).find(upload => upload?.status === 'error')
  const uploadsHeldText = staging ? t('offline.attachmentsUnsupported') : failedUpload?.status !== 'error'
    ? t('file.stillUploading')
    : failedUpload.reason === undefined ? t('file.uploadFailed') : attachmentErrorText(t, failedUpload.reason, imageLimits)
  // Prompt failures are ordinary failures (no create/attach transaction exists
  // anymore): the toast announces promptError, the draft stays in the machine,
  // and the user resubmits. A remount over a session whose machine still holds
  // an unresolved promptError deliberately re-announces it once — the failure
  // is still pending, and a transient banner is its only surface. Attachment
  // rejections show product copy keyed by the wire reason — whichever domain
  // refused them. Writer contention has localized recovery guidance; other
  // failures retain the diagnostic message and code.
  useEffect(() => {
    if (promptError === null) return
    showToast(promptErrorText(t, promptError.error, imageLimits))
  }, [promptError, showToast, t, imageLimits])
  useEffect(() => {
    if (notice?.level === 'error' && keyboard?.claimErrorNotice?.(notice.seq) !== false) showToast(notice.text)
  }, [keyboard, notice, showToast])
  const rowRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const row = rowRef.current
    if (row === null) return
    return observeControlRow(row)
  }, [opening?.input])
  const cardRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<HTMLDivElement>(null)
  const onEditorBinding = useCallback((bound: boolean): void => {
    keyboard?.setEditorComposer?.(bound ? composerId : undefined)
  }, [keyboard, composerId])
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const continuable = subagent?.address.mode === 'continuable'
  const disabled = removed || inert || !live || (blocked !== undefined && !transient)
  useLayoutEffect(() => {
    if (disabled || offline || promptDenied || queueEditing) keyboard?.cancelPendingSend?.(composerId)
    return () => { keyboard?.cancelPendingSend?.(composerId) }
  }, [keyboard, composerId, sessionId, disabled, offline, promptDenied, queueEditing])
  const locked = disabled
  // Model selection can clear a model block but cannot restore connectivity.
  const modelSeatLocked = removed || inert || !live || offline
  // A queue edit freezes the composer only while it holds the document; a
  // recovery still resolving in the background leaves the ordinary draft free.
  const machineBusy = (queueEditing && queueEdit.busy) || input?.phase === 'adjudicating'
    || input?.phase === 'submitting' || input?.phase === 'sending'
  const sending = input?.phase === 'sending'
  const onlineOutboxSend = useOnlineOutboxSend(id => id)
  const sendKey = sending ? input.sendingAttempt : onlineOutboxSend
  const [progress, setProgress] = useState<{ sessionId: typeof sessionId; key: typeof sendKey }>()
  useEffect(() => {
    if (sendKey === undefined) return
    const timer = setTimeout(() => { setProgress({ sessionId, key: sendKey }) }, SEND_PROGRESS_DELAY_MS)
    return () => { clearTimeout(timer) }
  }, [sessionId, sendKey])
  const bannerReason = !transient && blocked?.presentation === 'banner' ? blocked.reason : undefined
  // The no-workspace surface remains the resident DOM node but acts as the
  // existing picker trigger. Message controls stay locked until a Session
  // exists; the trigger itself is read-only rather than disabled so pointer
  // and keyboard users can reach the recovery action.
  const workspaceTrigger = !opening && inert && !removed && onRequestWorkspace !== undefined
  const editorDisabled = removed || (locked && !workspaceTrigger)
  const editable = live && !locked && !machineBusy
  const showStash = !queueEditing && !promptDenied && !activity && editable
  const stash = showStash ? getStashActions?.() : undefined
  const stashEmpty = !draft && !input?.attachmentIds.length
  const [stashEditor, setStashEditor] = useState<typeof editor>(null)
  const stashAvailable = stash !== undefined
  const retainedStash = readings.readings?.read('stash') ?? (editor !== null && editor === stashEditor)
  useEffect(() => {
    if (offline || !showStash) return
    readings.readings?.remember('stash', stashAvailable)
    setStashEditor(!readings.readings && stashAvailable ? editor : null)
  }, [offline, showStash, stashAvailable, editor, readings.readings])
  const steeringAvailable = subagent === null || subagent.address.mode === 'continuable'
  const canSteerQueue = !offline && !locked && !machineBusy && !queueEditing && !commandMenuOpen && empty && running
    && steeringAvailable && input.queue.length > 0

  useEffect(() => {
    if (offline || input === undefined || inputActions === undefined) return
    if (attachments.length !== input.attachmentIds.length) {
      inputActions.pruneAttachments(attachments.map(attachment => attachment.id))
    }
  }, [offline, attachments, input?.attachmentIds, inputActions])

  // Scroll the draft scrollport the minimum that brings the selection focus
  // into view — the browser's own behavior for typing, performed for the
  // paths where it does not act (programmatic focus with preventScroll, and
  // session switches that land the caret off screen). The live DOM selection
  // is the ruler; no mirror layer exists to consult.
  const revealSelection = (): void => {
    revealDraftSelection(scrollRef)
  }

  // Automatic desktop focus restores and reveals the draft selection without
  // scrolling the conversation.
  useEffect(() => {
    if (locked || queueEditing || editor === null || editor.getRootElement() !== editorRef.current) return
    if (mobile || consumeComposerFocus?.() === false) return
    if (variant === 'hero' && occurrence === 'main') {
      const active = document.activeElement
      if (active !== editorRef.current && active?.closest(
        `input, textarea, select, [contenteditable="true"], [role="search"], [role="searchbox"], [role="textbox"], [role="dialog"], [role="listbox"], ${modalSelector}`,
      )) return
    }
    focusDraftEditor(editor, revealSelection)
  }, [locked, sessionId, editor, mobile, consumeComposerFocus])

  // A read-only phase can move focus to the body. Restore the composer's
  // keyboard position without reopening the mobile keyboard or taking focus
  // from a control the user selected meanwhile.
  const busyPhaseSeen = useRef(false)
  useEffect(() => {
    if (machineBusy) {
      busyPhaseSeen.current = true
      return
    }
    if (!busyPhaseSeen.current) return
    busyPhaseSeen.current = false
    if (locked || editor === null || editor.getRootElement() !== editorRef.current) return
    if (document.activeElement !== null && document.activeElement !== document.body) return
    if (mobile) {
      if (cardRef.current !== null) focusWithoutRing(cardRef.current, { preventScroll: true })
    } else {
      focusDraftEditor(editor, revealSelection)
    }
  }, [machineBusy])

  // A persisted draft arrives AFTER the unlock effect: DefaultConversationViews
  // adopts it in its own mount effect, and a parent's mount effect runs after
  // its children's. Reveal when the draft becomes non-empty so a restored long
  // draft does not stay at its head with the caret at its end. This effect does
  // not focus: send-clear, failed-send restore, and first-character transitions
  // must not steal focus from another control the user moved to.
  useEffect(() => {
    if (locked || draft === '') return
    revealSelection()
  }, [draft !== ''])

  // Wheel chaining on the draft scrollport, one lifetime (it is never
  // unmounted — the inert state renders the same element disabled). While the
  // capped box can still move in this direction, keep the native scroll; only
  // at its own edge forward the delta to the active conversation scrollport, so
  // a short draft never traps the gesture and a long draft stays scrollable.
  // Hero mounts have no host and keep native wheel scrolling.
  useEffect(() => {
    return installDraftWheel(scrollRef)
  }, [])

  // Intake pre-check: an addition that would break a projected image limit is
  // refused as a whole batch, announced immediately, and never enters the
  // rail. Only the image subset is limit-checked: generic files carry no
  // client-side size or count limit and upload as soon as they are picked.
  // The host enforces the same image limits at submit for callers that bypass
  // this composer.
  const intakeFiles = useCallback((files: readonly File[], directories?: ReadonlySet<File>): void => {
    if (offline || staging || uploadDenied || locked || machineBusy || (subagent !== null && !continuable)
      || addFiles === undefined || files.length === 0) return
    const rejected = ((): string | null => {
      // Child prompts support images, but not generic file receipts or the
      // Desktop path-reference fallback. Refuse mixed batches before intake.
      if (continuable && files.some(file => directories?.has(file) || !isImageMediaType(file.type))) {
        return t('image.unsupportedType')
      }
      if (imageLimits !== undefined) {
        const mediaTypes = imageLimits.mediaTypes as readonly string[]
        const images = files.filter(file => mediaTypes.includes(file.type))
        const imageAttachments = attachments.filter(attachment => attachment.kind === 'image')
        if (imageAttachments.length + images.length > imageLimits.maxImagesPerMessage) {
          return t('image.tooMany', { count: imageLimits.maxImagesPerMessage })
        }
        if (images.some(file => file.size > imageLimits.maxImageBytes)) {
          return t('image.fileTooLarge', { size: imageSizeText(imageLimits.maxImageBytes) })
        }
        const total = imageAttachments.reduce((sum, attachment) => sum + attachment.file.size, 0)
          + images.reduce((sum, file) => sum + file.size, 0)
        if (total > imageLimits.maxMessageImageBytes) {
          return t('image.totalTooLarge', { size: imageSizeText(imageLimits.maxMessageImageBytes) })
        }
      }
      return addFiles(files, directories)
    })()
    if (rejected !== null) showToast(rejected)
  }, [offline, staging, uploadDenied, locked, machineBusy, subagent, continuable, addFiles, attachments, imageLimits, showToast, t])

  const canAcceptDrop = !offline && !staging && !uploadDenied && (subagent === null || continuable)
    && !locked && !machineBusy && addFiles !== undefined

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const onPickFiles = (e: ChangeEvent<HTMLInputElement>): void => {
    const picked = e.target.files === null ? [] : [...e.target.files]
    // Reset so picking the same file again re-fires the change event.
    e.target.value = ''
    if (picked.length > 0) intakeFiles(picked)
  }

  // The keymap handlers read live bar state through this ref so the editor
  // registration survives re-renders without re-arming per keystroke.
  const gate = useRef({
    locked, machineBusy, queueEditing, queueCanSteer: queueEdit.canSteer, canSteerQueue, running, steeringAvailable,
    busyEnter, offline,
    intakeFiles, uploadsPending, uploadsHeldText, showToast, canAcceptDrop,
  })
  gate.current = {
    locked, machineBusy, queueEditing, queueCanSteer: queueEdit.canSteer, canSteerQueue, running, steeringAvailable,
    busyEnter, offline, intakeFiles, uploadsPending, uploadsHeldText, showToast, canAcceptDrop,
  }

  useEffect(() => {
    if (keyboard === undefined) return
    return installDraftFilePicker(keyboard, gate, fileInputRef)
  }, [keyboard])

  useEffect(() => {
    if (editor === null || keyboard === undefined) return
    return installDraftKeymap(editor, keyboard, gate, composerId, editorRef)
  }, [editor, keyboard, composerId])

  useEffect(() => {
    if (editor === null) return
    return installDraftKeyboardDismissal(editor, cardRef, editorRef)
  }, [editor])

  // A document paste outside an editable control addresses at most one
  // mounted composer; the shared route elects it from focus and the main
  // occurrence.
  useEffect(() => registerFileIntake({
    // The card is an unconditional descendant attached before this effect.
    card: cardRef.current as HTMLDivElement,
    occurrence,
    accepts: () => gate.current.canAcceptDrop,
    add: (files, directories) => { gate.current.intakeFiles(files, directories) },
  }), [registerFileIntake, occurrence])

  // Button presses steal focus from the editor; suppress at mousedown so
  // typing continues seamlessly. Lexical's focus() carries preventScroll and
  // restores the previous selection, so no reveal is needed: the caret has
  // not moved, and the next keystroke gets the browser's native one.
  const keepFocus = (e: MouseEvent<HTMLButtonElement>): void => {
    e.preventDefault()
    editorRef.current?.focus({ preventScroll: true })
  }

  const onCardMouseDown = (e: MouseEvent<HTMLDivElement>): void => {
    if (!editable || editor === null || e.button !== 0 || e.defaultPrevented) return
    const target = e.target as Element
    if (!e.currentTarget.contains(target)) return
    // Only an element outside the composer overlays moves the caret; a text target has no `closest` and keeps the browser default.
    if ((target as Partial<Element>).closest?.('[data-composer-overlay]') !== null) return
    if (scrollRef.current?.contains(target)) return
    const control = target.closest('button, a, input, select, textarea, [role="button"], [contenteditable], [tabindex]')
    if (control !== null && control !== e.currentTarget && e.currentTarget.contains(control)) return
    e.preventDefault()
    // Lexical's stored selection can lag behind native caret moves, so calling
    // editor.focus() on a focused editor can restore an older caret.
    if (document.activeElement !== editorRef.current) focusComposer()
  }

  const focusComposer = useCallback((): void => {
    if (editor === null || editorRef.current === null) return
    editorRef.current.focus({ preventScroll: true })
    focusDraftEditor(editor, () => { revealDraftSelection(scrollRef) })
  }, [editor])

  const rememberImageFocus = useCallback(() => {
    const body = cardRef.current?.closest<HTMLElement>('[data-conversation-content]')
    return body ? rememberHeroComposer(body) : focusComposer
  }, [focusComposer])

  // Horizontal keyboard navigation targets this occurrence, including when
  // another view shares its editor. Restore Lexical's selection on the new root.
  useLayoutEffect(() => {
    const root = editorRef.current
    if (root === null || !editable) return
    root.addEventListener('dsh:focus-composer', focusComposer)
    return () => { root.removeEventListener('dsh:focus-composer', focusComposer) }
  }, [editable, focusComposer])

  const onCommandPress = useCallback(() => { editorRef.current?.focus({ preventScroll: true }) }, [])
  const onToggleCommandMenu = useCallback((): void => {
    if (keyboard === undefined) return
    // The menu is a combobox over the editor, so the keyboard has to be there
    // before the launcher opens it: activating the button from the keyboard
    // leaves focus on the button, and restoring it afterwards would re-track an
    // empty draft and close the menu again.
    focusComposer()
    toggleCommandMenu?.(keyboard.caretSpan(), composerId)
  }, [composerId, focusComposer, keyboard, toggleCommandMenu])

  // The no-session Workspace trigger: the resident editable div acts as the
  // picker trigger for keyboard users (no editor is bound in this state).
  const onWorkspaceKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>): void => {
    if (!workspaceTrigger) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onRequestWorkspace()
    }
  }, [onRequestWorkspace, workspaceTrigger])

  const waitingOnSendButton = sending || (onlineOutboxSend !== undefined && empty && !disabled && !promptDenied)
  const showSendProgress = waitingOnSendButton && sendKey !== undefined
    && progress?.key === sendKey && progress.sessionId === sessionId && !disabled && !promptDenied
  const primaryStops = !queueEditing && !waitingOnSendButton && !offline && running && steeringAvailable
    && (empty || blocked !== undefined)
  const primaryRetries = !queueEditing && !waitingOnSendButton && !offline && !running && subagent === null && empty
    && retryableFailure !== undefined
    && !pendingHumanInput && historyOpen && !submissionPending && !disabled && input.queue.length === 0
    && input.phase === 'plain' && retry !== undefined
  // A queue edit sends only when the Host still accepts the transfer and no
  // reload left the picked images unrestorable.
  const queueEditingSendDisabled = !queueEdit.canSend || queueEdit.lostImages || promptDenied
  // Disabled native buttons may omit mouseleave, so their tooltip must close from state.
  const primaryDisabled = offline || disabled || machineBusy || uploadsPending || (!primaryRetries && empty)
    || (queueEditing ? queueEditingSendDisabled : waitingOnSendButton)
  const showStop = !offline && !queueEditing && running && steeringAvailable && (primaryStops || waitingOnSendButton)
  const primarySubmitMode = resolveSubmitMode(busyEnter, running, 'enter', steeringAvailable)
  let primaryLabel: string
  if (waiting) primaryLabel = t('shared.cancelSend')
  else if (queueEditing) primaryLabel = t(queueEdit.delivery !== undefined ? 'queue.retrySend' : 'input.send.queue')
  else if (showSendProgress) primaryLabel = t('input.sending')
  else if (primaryRetries) primaryLabel = t('input.continue')
  else if (running && steeringAvailable && !disabled && !uploadsPending && plainMessageDraft) {
    primaryLabel = t(primarySubmitMode === 'steer' ? 'input.send.steer' : 'input.send.queue')
  } else primaryLabel = t('input.send')
  const onPrimary = (): void => {
    if (waiting) { keyboard?.cancelPendingSend?.(); return }
    if (offline) return
    if (primaryRetries) {
      retry(retryableFailure)
      return
    }
    if (keyboard === undefined) return // absent machine: the button is disabled
    /* v8 ignore next -- defensive: the primary button is disabled for empty, disabled, and pending-upload states. */
    if (!empty && !disabled && !machineBusy && !uploadsPending) {
      keyboard.submit(queueEditing ? 'queue' : primarySubmitMode, 'click', composerId)
    }
  }

  // Claim ghost hint: rendered by CSS as generated content after the last
  // paragraph while the claim's args are blank (a hint implies a single-line
  // token draft). The translated per-command hint wins over the claim's own.
  const claimActive = (input?.phase === 'claimed' || input?.phase === 'submitting')
    && input.claim !== undefined && draft.startsWith(input.claim.token)
  const rawHint = claimActive && input.claim.hint !== undefined
    && draft.slice(input.claim.token.length).trim() === ''
    ? input.claim.hint
    : null
  const hint = ((): string | null => {
    if (rawHint === null) return null
    const commandName = input?.claim?.name ?? ''
    const hintKey = `hint.${commandName === 'goal' && hasGoal ? 'goal.active' : commandName}`
    // Dynamic lookup by claimed command name: unknown commands miss the
    // dictionary and keep the machine's own hint, so the call is wide.
    const translated = (t as Translate)(hintKey)
    return translated !== hintKey ? translated : rawHint
  })()

  const placeholderText = placeholder ?? (disabled
    ? t('placeholder.unavailable')
  // The steer hint deliberately outranks the plan placeholder:
  // while it shows, the whole-queue gesture is genuinely available
  // (the gate never consults plan mode), so the actionable hint wins.
    : canSteerQueue
      ? t('placeholder.steerQueue')
      : planActive ? t('placeholder.plan') : t('placeholder.default'))

  return (
    <div className={clsx(css.root, variant === 'hero' && css.hero)}>
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutlineRegular />}
          anchor={cardRef.current}
          onDone={dismissToast}
        />
      )}
      {notice?.level === 'info' && (
        <div className={css.notice} role="status">
          {notice.text}
        </div>
      )}
      {/* Trigger clicks land on the card, not the editor: the toolbar row's
          disabled controls swallow clicks otherwise (the CSS state disarms
          their pointer events), so the WHOLE capsule is the pick target.
          pointerdown stops here so the Menu's outside-close cannot race the
          click's reopen (close-then-open flickers the chip's open echo). */}
      <div
        ref={cardRef}
        tabIndex={-1}
        className={clsx(css.card, workspaceTrigger && css.cardWorkspaceTrigger)}
        data-composer-card
        data-pending-hero={opening ? '' : undefined}
        data-queue-edit={queueEditing ? '' : undefined}
        onClick={workspaceTrigger ? onRequestWorkspace : undefined}
        onPointerDown={workspaceTrigger ? (e) => { e.stopPropagation() } : undefined}
        onMouseDown={onCardMouseDown}
      >
        {bannerReason !== undefined && (
          <div className={css.blockBanner} role="status" data-composer-block-banner>{bannerReason}</div>
        )}
        {queueEditor !== undefined && queueNotice && (
          <QueueEditNotice state={queueEdit} actions={queueEditor} t={t}
            missingImages={queueEditing} canRecover={!offline && !queueEditDenied && !promptDenied} />
        )}
        <div className={css.ordinaryDraft}>
          {!offline && sessionId !== undefined && (
            <div className={css.overlayAnchor} data-composer-overlay>{renderSlot('conversation.input.overlay', { composerId, focusComposer })}</div>
          )}
          {accessory !== undefined && <div className={css.accessory}>{accessory}</div>}
          {opening ? <PendingFiles files={opening.files} remove={opening.removeFile} renderSlot={renderSlot} />
            : renderSlot('conversation.input.attachments', {
              attachments,
              ...(variant === 'hero' && occurrence === 'main' && !mobile && !inert && { rememberHeroComposer: rememberImageFocus }),
              canAcceptDrop,
              onAddFiles: intakeFiles,
              onRemoveAttachment: (id) => { removeAttachment?.(id) },
              uploads: displayedUploads,
              onRetryFile: (id) => { if (!offline) retryFileUpload?.(id) },
              uploadFailureText: reason => attachmentErrorText(t, reason, imageLimits),
              dropLimits: imageLimits === undefined ? undefined : {
                count: imageLimits.maxImagesPerMessage,
                size: imageSizeText(imageLimits.maxImageBytes),
              },
            })}
          {opening ? opening.renderStatus() : shared && !queueEditing ? <SharedDraftIndicator key={sessionId}
            draft={shared} t={t} upload={uploadRetry} retryUploads={retryUploads} offline={showOffline} retryDisabled={offline} />
            : showOffline && !disabled && <div role="status" className={css.draftStatus} data-draft-tone="local">
              <div className={css.draftIndicator}><IconWarningOutlineRegular size={16} />{t('shared.offline')}</div>
            </div>}
          {/* One scrollport, one text surface: the contenteditable grows with
              its content and .scroll — capped at 14 lines in CSS — is the only
              thing that scrolls. Chips are decorator portals inside the same
              surface, so wrapping, caret geometry, and scrolling are the
              browser's own. */}
          <DraftEditor
            sessionActions={{ t, open: openReferencedSession }}
            opening={opening}
            classNames={css}
            editor={editor}
            editorRef={editorRef}
            onEditorBinding={onEditorBinding}
            scrollRef={scrollRef}
            editable={opening ? !opening.input.sendRequested : editable}
            editorDisabled={!opening && editorDisabled}
            phase={input?.phase ?? 'inert'}
            placeholderText={opening?.placeholder ?? placeholderText}
            placeholderSessionId={editable && !canSteerQueue ? sessionId : undefined}
            renderSlotChain={renderSlotChain}
            ariaLabel={opening?.label ?? (workspaceTrigger ? t('hero.chooseWorkspace') : placeholderText)}
            workspaceTrigger={workspaceTrigger}
            workspacePickerOpen={workspacePickerOpen}
            onWorkspaceKeyDown={onWorkspaceKeyDown}
            hint={hint}
            showPlaceholder={opening ? !opening.input.text && !opening.files.length : draft === '' && attachments.length === 0 && !claimActive}
          />
          {opening ? opening.renderControls(onCommandPress) : <div ref={rowRef} className={css.row} inert={offline}>
            <div className={css.tools} hidden={activity}>
              <ComposerCommandTrigger label={t('input.commands')} open={commandMenuOpen}
                disabled={offline || locked || toggleCommandMenu === undefined} onToggle={onToggleCommandMenu}
                onPress={onCommandPress} />
              {stash ? <StashControl key={JSON.stringify([sessionId, stash.target.key, stash.target.preset])}
                actions={stash} offline={offline} editorRef={editorRef} empty={stashEmpty} t={t} />
                : offline && showStash && retainedStash && <OfflineStashControl empty={stashEmpty} t={t} />}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={continuable ? IMAGE_MEDIA_TYPES.join(',') : undefined}
                disabled={!canAcceptDrop}
                hidden
                onChange={onPickFiles}
              />
              <div className={css.modes} data-hero-modes="">
                {sessionId === undefined ? null : renderSlot('conversation.input.permission', { locked: locked || offline, offline, ...readings })}
                {sessionId === undefined ? null : renderSlot('conversation.input.plan', { locked: locked || offline })}
              </div>
              {input === undefined || sessionId === undefined
                ? null
                : renderSlot('conversation.input.left', {})}
            </div>
            <div className={clsx(css.trailing, activity && css.trailingActive)}>
              <div className={css.standardControls} data-hero-controls="" hidden={activity}>
                {input === undefined || sessionId === undefined
                  ? null
                  : renderSlot('conversation.input.right', { composerId })}
                {sessionId === undefined ? null : renderSlot('conversation.input.model', { locked: modelSeatLocked, composerId, offline, ...readings })}
              </div>
              {input === undefined || sessionId === undefined ? null : <div className={activity ? css.activityExpanded : css.activity}>
                {renderSlot('conversation.input.activity', { locked: locked || offline, onActiveChange: setActivity })}
              </div>}
              {showStop && !cancelDenied && (
                <Tooltip label={t('input.stop')} shortcutKeys={stopKeys} side="top" delayMs={500} disabled={stopAction === undefined} portal>
                  <button
                    type="button"
                    className={css.primary}
                    aria-label={t('input.stop')}
                    data-composer-primary-action={primaryStops ? '' : undefined}
                    disabled={stopAction === undefined}
                    onMouseDown={keepFocus}
                    onClick={stopAction}
                  >
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                      <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                    </svg>
                  </button>
                </Tooltip>
              )}
              {!primaryStops && !promptDenied && (
                <Tooltip label={waiting ? t('shared.waiting') : primaryLabel} side="top" delayMs={500} disabled={primaryDisabled} portal>
                  <button
                    type="button"
                    className={css.primary}
                    aria-label={primaryLabel}
                    aria-busy={showSendProgress}
                    data-composer-primary-action=""
                    data-sending={showSendProgress ? '' : undefined}
                    disabled={primaryDisabled}
                    onMouseDown={keepFocus}
                    onClick={onPrimary}
                  >
                    {waiting ? <IconCloseOutlineRegular size={16} /> : showSendProgress ? (
                      <ProgressSpinner />
                    ) : primaryRetries ? (
                      <IconTriangleRightFillRegular size={16} className={css.continueIcon} />
                    ) : <SendIcon />}
                  </button>
                </Tooltip>
              )}
            </div>
          </div>}
        </div>
      </div>
      <div className={css.dock} data-composer-dock title={showOffline ? t('shared.offlineStats') : undefined}>
        <div className={css.readings} inert={offline}>
          {variant === 'composer' && input !== undefined && sessionId !== undefined
            ? renderSlot('conversation.composer.dock', { offline, ...readings })
            : null}
          {activity ? null : <ContextMeter key={sessionId} offline={offline} {...readings}
            useProjection={useProjection} t={t} Portal={Portal} />}
        </div>
      </div>
    </div>
  )
})
