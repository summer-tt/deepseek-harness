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
import type { ChangeEvent, KeyboardEvent, MouseEvent, RefObject } from 'react'
import clsx from 'clsx'
import { ComposerCommandTrigger } from './ComposerCommandTrigger.tsx'
import { PendingFiles, SendIcon } from './HeroControls.tsx'
import {
  Button, focusWithoutRing, IconClockOutlineRegular, IconCloseOutlineRegular, IconTriangleRightFillRegular,
  IconWarningOutlineRegular, modalSelector, Toast, Tooltip, useDismissOnOutsidePointer,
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
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ComposerKeyboard, ComposerOccurrenceId } from '../contract/draft-editor.ts'
import type { ComposerBarProps, DraftFileUpload, inputBarChildren } from '../contract/slots.ts'
import type { QueueEditorActions, QueueEditView } from '../contract/queue-edit.ts'
import type { DraftHistoryEntry, DraftHistoryReason } from '../input/draft-history.ts'
import { DraftEditor } from '../input/editor/DraftEditor.tsx'
import { DraftResolutionError } from '../input/draft-resolution.ts'
import type { SharedDraft } from '../input/shared-draft.ts'
import { decode } from '../input/shared-document.ts'
import {
  activeSteerRefusal, classifySteerError, knownSteerIssue, UNKNOWN_STEER_TURN,
} from '../input/conditional-steer.ts'
import type {
  SteerAvailability, SteerRefusal, SteerTurnState, SteerUnavailableReason,
} from '../input/conditional-steer.ts'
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
import type { ConversationKey } from '../locales.ts'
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

const STEER_UNAVAILABLE_MESSAGES: Record<SteerUnavailableReason, ConversationKey> = {
  capability: 'steer.unavailable.capability',
  route: 'steer.unavailable.route',
  turn: 'steer.unavailable.turn',
}

/** Internal shell facts the composer reads beyond the keyboard face. */
interface ComposerShellFace {
  readonly sharedDraft?: SharedDraft
  readonly steerRefusal?: ObservableSnapshot<SteerRefusal | undefined>
  readonly steerTurn?: ObservableSnapshot<SteerTurnState>
}

type ComposerShell = ComposerKeyboard & ComposerShellFace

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

const HISTORY_REASONS: Record<DraftHistoryReason, ConversationKey> = {
  disconnect: 'shared.historyReason.disconnect', revoke: 'shared.historyReason.revoke',
  conflict: 'shared.historyReason.conflict', resolve: 'shared.historyReason.resolve',
  replace: 'shared.historyReason.replace', restore: 'shared.historyReason.restore',
}

const HISTORY_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })

type DraftChoice = 'remote' | 'local' | 'append' | 'addition'
type BaseDraftSnapshot = ReturnType<SharedDraft['view']['getSnapshot']>
type IndicatorSnapshot = Omit<BaseDraftSnapshot, 'conflict' | 'historyScope' | 'historyError' | 'historyLimit' | 'resolving' | 'localSaved' | 'restorePending'> & {
  conflict?: NonNullable<BaseDraftSnapshot['conflict']> & { version?: number }
  historyScope?: string
  historyError?: boolean
  historyLimit?: boolean
  resolving?: boolean
  localSaved?: boolean
  restorePending?: boolean
}
/** The view and operations the draft indicator and history controls consume. */
interface IndicatorDraft {
  view: {
    subscribe(listener: () => void): () => void
    getSnapshot(): IndicatorSnapshot
  }
  legacy: boolean
  removeMissing(key: string): void
  resolve(choice: DraftChoice, confirmEmpty?: boolean): Promise<void>
  retry(): Promise<void>
  listHistory?(): Promise<readonly DraftHistoryEntry[]>
  restoreHistory?(id: string): Promise<void>
}

/** Count user-visible characters by Unicode code point for draft summaries. */
function charCount(text: string): number {
  return Array.from(text).length
}

/** Decode one saved snapshot for display without hiding damaged entries. */
function historySummary(document: string): { text: string; files: number; unreadable: boolean } {
  let decoded: ReturnType<typeof decode> | undefined
  try { decoded = decode(document) } catch {
    // A damaged snapshot stays listed as unreadable; omitting it would hide saved content.
    return { text: '', files: 0, unreadable: true }
  }
  return { text: decoded.draft.text, files: decoded.attachments.length, unreadable: false }
}

/** Follow the composer viewport while the draft panel is open. */
function useDraftPanelPlacement(open: boolean, root: RefObject<HTMLElement | null>,
  trigger: RefObject<HTMLButtonElement | null>, panel: RefObject<HTMLDivElement | null>,
  clampHorizontal = false): void {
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
      const cardBounds = card?.getBoundingClientRect()
      if (clampHorizontal) {
        const margin = 8
        const viewportWidth = document.documentElement.clientWidth || window.innerWidth
        surface.style.maxWidth = `${Math.max(0, viewportWidth - margin * 2)}px`
        const width = surface.getBoundingClientRect().width
        const left = Math.max(margin, Math.min(bounds.left, viewportWidth - margin - width))
        surface.style.left = `${left - anchor.getBoundingClientRect().left}px`
        surface.style.right = 'auto'
      }
      // Keyboards can pan or shrink the visual viewport without resizing the window.
      const top = viewport?.offsetTop ?? 0
      const height = viewport?.height ?? window.innerHeight
      const bottom = Math.min(top + height, clip?.bottom ?? Infinity)
      const above = bounds.top - Math.max(top, clip?.top ?? top) - 12
      const cap = height * 0.5
      const needed = Math.min(cap, surface.scrollHeight)
      const cardBottom = cardBounds?.bottom ?? bounds.bottom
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
  }, [open, root, trigger, panel, clampHorizontal])
}

/**
 * List saved local snapshots and restore one explicitly.
 * @param props - Authorized draft history source, state flags and localized copy.
 * @returns Loading, empty, failed or populated history list.
 */
function DraftHistoryList({ draft, t, historyError, historyLimit, resolving, conflictPending, onRestored, onAdoptedUnsynced, onBack }: PropsLocale<'conversation'> & {
  draft: IndicatorDraft
  historyError: boolean
  historyLimit: boolean
  resolving: boolean
  conflictPending: boolean
  onRestored: () => void
  onAdoptedUnsynced: () => void
  onBack?: () => void
}) {
  const [entries, setEntries] = useState<readonly DraftHistoryEntry[]>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const [restoring, setRestoring] = useState<string>()
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => new Set())
  const restoringRef = useRef<string | undefined>(undefined)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    let cancelled = false
    setEntries(undefined)
    setLoadFailed(false)
    const list = draft.listHistory?.bind(draft)
    if (list === undefined) {
      setLoadFailed(true)
      return
    }
    void Promise.resolve().then(() => list()).then((items) => {
      if (!cancelled) setEntries([...items].sort((a, b) => b.createdAt - a.createdAt))
    }, () => {
      if (!cancelled) setLoadFailed(true)
    })
    return () => { cancelled = true }
  }, [draft, reload])
  const restore = useCallback((entry: DraftHistoryEntry) => {
    if (restoringRef.current !== undefined || resolving || conflictPending || (entry.missingImageCount ?? 0) > 0) return
    const run = draft.restoreHistory?.bind(draft)
    if (run === undefined) return
    const id = entry.id
    restoringRef.current = id
    setRestoring(id)
    setFailedIds((previous) => {
      if (!previous.has(id)) return previous
      const next = new Set(previous)
      next.delete(id)
      return next
    })
    void Promise.resolve().then(() => run(id)).then(() => {
      restoringRef.current = undefined
      if (!mounted.current) return
      setRestoring(undefined)
      onRestored()
    }, (error: unknown) => {
      restoringRef.current = undefined
      if (!mounted.current) return
      setRestoring(undefined)
      const snapshot = draft.view.getSnapshot()
      const reason: string | undefined = error instanceof DraftResolutionError ? error.reason : undefined
      if (reason === 'applied-unsynced' || (reason === undefined && snapshot.restorePending === true)) {
        onAdoptedUnsynced()
        return
      }
      if (snapshot.historyLimit !== true) {
        setFailedIds(previous => new Set(previous).add(id))
      }
    })
  }, [draft, resolving, conflictPending, onRestored, onAdoptedUnsynced])
  const busy = restoring !== undefined || resolving
  const retryLoad = useCallback(() => {
    setFailedIds(new Set())
    setReload(current => current + 1)
  }, [])
  const restoreClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const entry = entries?.find(item => item.id === event.currentTarget.value)
    if (entry !== undefined) restore(entry)
  }, [entries, restore])
  return <div className={css.draftHistory} data-draft-history-view>
    <div className={css.historyHeader}>
      {onBack !== undefined && <Button size="sm" variant="outline" data-draft-history-back onClick={onBack}>{t('shared.back')}</Button>}
      <strong>{t('shared.history')}</strong>
    </div>
    {conflictPending && <div className={css.historyWarning} data-draft-history-blocked>
      {t('shared.historyConflictPending')}
    </div>}
    {historyLimit && <div role="alert" className={css.historyWarning} data-draft-history-limit>
      {t('shared.historyLimit')}
    </div>}
    {historyError && !loadFailed && !historyLimit && <div role="alert" className={css.historyWarning} data-draft-history-error>
      {t('shared.historyBackupFailed')}
    </div>}
    {loadFailed ? <div role="alert" className={css.historyWarning} data-draft-history-load-failed>
      {t('shared.historyFailed')}
      <Button size="sm" variant="outline" data-draft-history-retry disabled={resolving} onClick={retryLoad}>{t('shared.retry')}</Button>
    </div> : entries === undefined ? <div role="status" className={css.historyLoading} data-draft-history-loading>
      {t('shared.historyLoading')}
    </div> : entries.length === 0 ? <div className={css.historyEmpty} data-draft-history-empty>
      {t('shared.historyEmpty')}
    </div> : <ul className={css.historyList} data-draft-history-list>
      {entries.map((entry) => {
        const summary = historySummary(entry.document)
        const missing = entry.missingImageCount ?? 0
        const failing = failedIds.has(entry.id)
        const active = restoring === entry.id
        return <li key={entry.id} className={css.historyItem} data-draft-history-item
          data-draft-history-id={entry.id} data-draft-history-reason={entry.reason}>
          <div className={css.historyMeta}>
            <time data-draft-history-time dateTime={new Date(entry.createdAt).toISOString()}>
              {HISTORY_TIME.format(entry.createdAt)}
            </time>
            <span data-draft-history-reason-text>{t(HISTORY_REASONS[entry.reason])}</span>
          </div>
          <div className={css.historyPreview} data-draft-history-preview
            {...(summary.unreadable ? { 'data-draft-history-corrupt': '' } : {})}>
            {summary.unreadable ? t('shared.historyUnreadable') : summary.text || t('shared.noText')}
          </div>
          <div className={css.historyCounts}>
            <span data-draft-history-chars>{t('shared.chars', { count: charCount(summary.text) })}</span>
            <span data-draft-history-files>{t('shared.attachments', { count: summary.files })}</span>
          </div>
          {missing > 0 && <div className={css.historyWarning} data-draft-history-missing>
            {t('shared.historyMissingImages', { count: missing })}
          </div>}
          {failing && !historyLimit && <div role="alert" className={css.historyWarning} data-draft-history-restore-failed>
            {t('shared.historyRestoreFailed')}
          </div>}
          <div className={css.draftActions}>
            <Button size="sm" variant="outline" data-draft-history-restore value={entry.id}
              disabled={busy || conflictPending || summary.unreadable || missing > 0} aria-busy={active || undefined}
              onClick={restoreClick}>{t('shared.historyRestore')}</Button>
          </div>
        </li>
      })}
    </ul>}
  </div>
}

/**
 * Normal-state history entry beside the composer tools.
 * @param props - Shared draft, offline state, focus return and localized copy.
 * @returns Toolbar button, history panel and restore feedback while history is authorized.
 */
export function DraftHistoryControl({ draft, t, offline, focusComposer }: PropsLocale<'conversation'> & {
  draft: IndicatorDraft
  offline: boolean
  focusComposer: () => void
}) {
  const subscribe = useCallback((listener: () => void) => draft.view.subscribe(listener), [draft])
  const view = useSyncExternalStore(subscribe, () => draft.view.getSnapshot())
  const [open, setOpen] = useState(false)
  const [notice, setNotice] = useState<{ seq: number; text: string }>()
  const noticeSeq = useRef(0)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const historyAvailable = view.historyScope !== undefined && draft.listHistory !== undefined && draft.restoreHistory !== undefined
  const historyLimit = view.historyLimit === true
  const dismissNotice = useCallback(() => { setNotice(undefined) }, [])
  useLayoutEffect(() => { setOpen(false) }, [view.historyScope, historyAvailable])
  useDismissOnOutsidePointer(root, open, setOpen)
  useDraftPanelPlacement(open && historyAvailable, root, trigger, panel, true)
  useEffect(() => {
    if (!open) return
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      event.preventDefault()
      if (root.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true })
      setOpen(false)
    }
    document.addEventListener('keydown', dismiss, true)
    return () => { document.removeEventListener('keydown', dismiss, true) }
  }, [open])
  const restored = useCallback(() => {
    setOpen(false)
    focusComposer()
    noticeSeq.current += 1
    setNotice({ seq: noticeSeq.current, text: t('shared.historyRestored') })
  }, [focusComposer, t])
  const adoptedUnsynced = useCallback(() => {
    setOpen(false)
    focusComposer()
  }, [focusComposer])
  return <>
    {notice !== undefined && <Toast key={notice.seq} text={notice.text} tone="success" onDone={dismissNotice} />}
    <div ref={root} className={css.historyControl} data-composer-overlay>
      <Tooltip label={t('shared.history')} side="top" portal>
        <button ref={trigger} type="button" className={css.historyButton} data-draft-history-toggle
          aria-label={historyAvailable ? t('shared.history') : undefined}
          aria-hidden={historyAvailable ? undefined : true}
          aria-expanded={historyAvailable ? open : undefined} aria-controls={open && historyAvailable ? panelId : undefined}
          disabled={offline || !historyAvailable} onMouseDown={(event) => { event.preventDefault() }}
          onClick={() => { if (historyAvailable) setOpen(current => !current) }}>
          <IconClockOutlineRegular size={16} />
        </button>
      </Tooltip>
      {open && historyAvailable && <div ref={panel} id={panelId} className={clsx(css.draftPanel, css.historyPanel)}
        data-draft-history-panel>
        <DraftHistoryList key={view.historyScope} draft={draft} t={t} historyError={view.historyError === true} historyLimit={historyLimit}
          resolving={view.resolving === true} conflictPending={view.conflict !== undefined}
          onRestored={restored} onAdoptedUnsynced={adoptedUnsynced} />
      </div>}
    </div>
  </>
}

/**
 * Show decisions immediately and keep transient connection failures quiet.
 * @param props - Shared draft, native file recovery state, retry callback and translations.
 * @returns An inline warning with recovery details when the draft needs attention.
 */
export function SharedDraftIndicator({ draft, t, upload, retryUploads, offline = false, retryDisabled = false, focusComposer }: PropsLocale<'conversation'> & {
  offline?: boolean
  retryDisabled?: boolean
  focusComposer?: () => void
  draft: IndicatorDraft
  upload: 'syncing' | 'local' | undefined
  retryUploads: () => void
}) {
  const subscribe = useCallback((listener: () => void) => draft.view.subscribe(listener), [draft])
  const view = useSyncExternalStore(subscribe, () => draft.view.getSnapshot())
  const { viewers, conflict, pending, recovering, failureKind } = view
  const historyAvailable = view.historyScope !== undefined && draft.listHistory !== undefined && draft.restoreHistory !== undefined
  const historyError = view.historyError === true
  const historyLimit = view.historyLimit === true
  const manual = view.manualRetrying === true
  const uploadRetry = upload && !recovering && (view.status === 'synced' || (draft.legacy && view.status === 'local'))
  const status = uploadRetry ? upload : view.status
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const missing = pending?.find(file => file.missing)
  const decision = status === 'conflict' || status === 'unknown'
  const restorePending = historyAvailable && view.restorePending === true && conflict === undefined && !historyLimit && !decision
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
  const visible = offline || !!attention || manual || historyError || historyLimit || restorePending || (interrupted && prolonged)
  const noticeOnly = !manual && offline && !attention && !pending?.length && !uploadRetry && status !== 'error'
  const expandable = !noticeOnly || historyAvailable
  const [mode, setMode] = useState<'manual' | 'auto'>()
  const lastAlert = useRef<string | undefined>(undefined)
  const open = visible && expandable && mode !== undefined
  const close = useCallback(() => { setMode(undefined) }, [])
  const [feedback, setFeedback] = useState('')
  const [panelView, setPanelView] = useState<'status' | 'history'>('status')
  const [confirming, setConfirming] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempting, setAttempting] = useState<DraftChoice>()
  const [lastAttempt, setLastAttempt] = useState<{ choice: DraftChoice; confirmEmpty: boolean }>()
  const [notice, setNotice] = useState<{ seq: number; text: string }>()
  const [restoreRetrying, setRestoreRetrying] = useState(false)
  const restoreRetryingRef = useRef(false)
  const noticeSeq = useRef(0)
  const attemptSeq = useRef(0)
  const attemptingRef = useRef(false)
  const dismissNotice = useCallback(() => { setNotice(undefined) }, [])
  const resolving = view.resolving === true || attempting !== undefined
  const localEmpty = conflict !== undefined && conflict.local === '' && conflict.localFiles.length === 0
  const remoteEmpty = conflict !== undefined && conflict.remote === '' && conflict.remoteFiles.length === 0
  const needsEmptyConfirm = localEmpty && !remoteEmpty
  const conflictIdentity = conflict === undefined ? undefined
    : JSON.stringify([conflict.version, conflict.local, conflict.remote, conflict.localFiles, conflict.remoteFiles, conflict.addition])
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
      setMode(current => !visible || (noticeOnly && !historyAvailable) || current === 'auto' ? undefined : current)
    } else if (attention !== lastAlert.current) {
      lastAlert.current = attention
      setMode(current => current ?? 'auto')
    }
    setFeedback('')
  }, [attention, status, visible, noticeOnly, historyAvailable, historyError, manual])
  useDraftPanelPlacement(open, root, trigger, panel)
  useLayoutEffect(() => {
    if (!open) {
      setPanelView('status')
      setConfirming(false)
      setFailed(false)
      setLastAttempt(undefined)
      setFeedback('')
    }
  }, [open])
  useLayoutEffect(() => {
    setPanelView('status')
  }, [view.historyScope])
  useLayoutEffect(() => {
    setConfirming(false)
    setFailed(false)
    setLastAttempt(undefined)
  }, [conflictIdentity])
  useLayoutEffect(() => {
    if (!needsEmptyConfirm) setConfirming(false)
  }, [needsEmptyConfirm])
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
    void Promise.resolve().then(action).then(() => {
      if (mounted.current) setFeedback(success)
    }, () => {
      if (mounted.current) setFeedback(t('shared.failed'))
    })
  }, [t])
  const remove = useCallback((event: MouseEvent<HTMLButtonElement>) => { draft.removeMissing(event.currentTarget.value) }, [draft])
  const attempt = useCallback((choice: DraftChoice, confirmEmpty: boolean) => {
    if (!conflict || resolving || attemptingRef.current) return
    const id = attemptSeq.current + 1
    attemptSeq.current = id
    attemptingRef.current = true
    const version = conflict.version
    setAttempting(choice)
    setLastAttempt({ choice, confirmEmpty })
    setFailed(false)
    setFeedback('')
    void Promise.resolve().then(() => confirmEmpty ? draft.resolve(choice, true) : draft.resolve(choice)).then(() => {
      attemptingRef.current = false
      if (!mounted.current || attemptSeq.current !== id) return
      setAttempting(undefined)
      const current = draft.view.getSnapshot().conflict
      if (current !== undefined && version !== undefined && current.version !== version) {
        setLastAttempt(undefined)
        return
      }
      setConfirming(false)
      setLastAttempt(undefined)
      setFeedback(t('shared.resolved'))
      noticeSeq.current += 1
      setNotice({ seq: noticeSeq.current, text: t('shared.resolved') })
      focusComposer?.()
    }, () => {
      attemptingRef.current = false
      if (!mounted.current || attemptSeq.current !== id) return
      setAttempting(undefined)
      if (draft.view.getSnapshot().historyLimit === true) {
        setFailed(false)
        setFeedback('')
      } else {
        setFailed(true)
        setFeedback(t('shared.failed'))
      }
    })
  }, [conflict, resolving, draft, t, focusComposer])
  const choose = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const choice = event.currentTarget.value
    if (choice !== 'remote' && choice !== 'local' && choice !== 'append' && choice !== 'addition') return
    if (!conflict || resolving) return
    if (choice === 'local' && needsEmptyConfirm) {
      setConfirming(true)
      setFailed(false)
      setLastAttempt(undefined)
      setFeedback('')
      return
    }
    attempt(choice, false)
  }, [conflict, resolving, needsEmptyConfirm, attempt])
  const confirmOverwrite = useCallback(() => { if (!resolving) attempt('local', true) }, [attempt, resolving])
  const cancelOverwrite = useCallback(() => {
    if (resolving) return
    setConfirming(false)
    setFailed(false)
    setLastAttempt(undefined)
    setFeedback('')
  }, [resolving])
  const retryChoice = useCallback(() => {
    if (resolving || lastAttempt === undefined) return
    attempt(lastAttempt.choice, lastAttempt.confirmEmpty)
  }, [resolving, lastAttempt, attempt])
  const openHistory = useCallback(() => {
    setPanelView('history')
    setConfirming(false)
    setFeedback('')
  }, [])
  const backToStatus = useCallback(() => { setPanelView('status') }, [])
  const copy = useCallback(() => { if (conflict) run(() => navigator.clipboard.writeText(conflict.local), t('shared.copied')) }, [conflict, run, t])
  const retry = useCallback(() => {
    if (manual) return
    if (upload) retryUploads()
    if (!uploadRetry) run(() => draft.retry())
  }, [draft, run, upload, uploadRetry, retryUploads, manual])
  const retryPending = useCallback(() => {
    if (offline || retryDisabled || manual || restoreRetryingRef.current) return
    restoreRetryingRef.current = true
    setRestoreRetrying(true)
    retryUploads()
    void Promise.resolve().then(() => draft.retry()).then(() => {
      restoreRetryingRef.current = false
      if (mounted.current) setRestoreRetrying(false)
    }, () => {
      restoreRetryingRef.current = false
      if (mounted.current) setRestoreRetrying(false)
    })
  }, [draft, offline, retryDisabled, manual, retryUploads])
  const historyRestored = useCallback(() => {
    close()
    focusComposer?.()
    noticeSeq.current += 1
    setNotice({ seq: noticeSeq.current, text: t('shared.historyRestored') })
  }, [close, focusComposer, t])
  const historyAdoptedUnsynced = useCallback(() => {
    close()
    focusComposer?.()
  }, [close, focusComposer])
  // Legacy Hosts use the composer's native upload progress and retry controls.
  if (!offline && !manual && draft.legacy && status === 'local' && !pending?.length && !uploadRetry
    && !historyError && !historyLimit && !restorePending) return null
  const failure = DRAFT_FAILURE_MESSAGES[failureKind ?? 'other']
  const message = ((): string => {
    if (conflict?.sent) return t('shared.sent')
    if (decision) return t(`shared.${status}`)
    if (historyLimit) return t('shared.historyLimit')
    if (restorePending) return t('shared.restorePending')
    if (historyError) return t('shared.historyBackupFailed')
    if (missing) return t('shared.missing')
    if (manual || status === 'error') return t(failure)
    if (offline) return t(view.localSaved === true ? 'shared.savedOffline' : 'shared.offline')
    if (uploadRetry) return t('shared.uploadRetry')
    if (recovering) return t('shared.recovering')
    return t(`shared.${status}`)
  })()
  const label = viewers > 1 ? `${message} · ${t('shared.others')} ${viewers - 1}` : message
  const tone = decision ? status
    : restorePending ? 'local'
      : historyLimit || historyError || manual || status === 'error' ? 'error'
        : offline || missing ? 'local'
          : status
  const showRetry = !restorePending && (manual || (!offline && !retryDisabled
    && (uploadRetry || recovering || ['local', 'unknown', 'uploading', 'error'].includes(status))))
  return <div ref={root} className={css.draftStatus} hidden={!visible} data-draft-status={status}
    data-draft-tone={tone} data-draft-retrying={manual ? '' : undefined}
    data-restore-pending={restorePending ? '' : undefined} data-composer-overlay>
    {notice !== undefined && <Toast key={notice.seq} text={notice.text} tone="success" onDone={dismissNotice} />}
    {visible && !expandable && <div className={css.draftIndicator} role="status"><IconWarningOutlineRegular size={16} />{message}</div>}
    {visible && expandable && <button ref={trigger} type="button" className={css.draftIndicator} data-draft-indicator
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
    {open && <div ref={panel} id={panelId} className={css.draftPanel} data-draft-panel>
      {panelView === 'history' && historyAvailable
        ? <DraftHistoryList key={view.historyScope} draft={draft} t={t} historyError={historyError} historyLimit={historyLimit}
          resolving={view.resolving === true} conflictPending={conflict !== undefined}
          onRestored={historyRestored} onAdoptedUnsynced={historyAdoptedUnsynced} onBack={backToStatus} />
        : <>
          <div role="status" data-draft-panel-status>
            {label}{!manual && !historyLimit && !restorePending && feedback && <span> · {feedback}</span>}
          </div>
          {restorePending && <div className={css.draftActions} data-draft-restore-pending>
            <Button size="sm" variant="outline" data-draft-restore-retry
              disabled={offline || retryDisabled || manual || restoreRetrying}
              aria-busy={manual || recovering || restoreRetrying || undefined}
              onClick={retryPending}>{t('shared.retrySync')}</Button>
          </div>}
          {historyLimit && <div role="alert" className={css.conflictWarning}
            {...(conflict !== undefined ? { 'data-draft-conflict-limit': '' } : { 'data-draft-history-limit': '' })}>
            {t('shared.historyLimit')}
          </div>}
          {historyError && !historyLimit && <div role="alert" className={css.historyWarning} data-draft-history-error>
            {t('shared.historyBackupFailed')}
          </div>}
          {pending?.map(file => <div key={file.key} className={css.draftActions}>
            <span>{file.name}</span><progress max={file.size || 1} value={file.loaded} />
            {file.missing && <Button size="sm" value={file.key} onClick={remove}>{t('shared.remove')}</Button>}
          </div>)}
          {conflict && <div className={css.draftCompare} data-draft-conflict>
            {conflict.sent && <div role="alert" className={css.conflictWarning} data-draft-conflict-sent>
              {t('shared.sent')}
            </div>}
            <section className={css.conflictGroup} data-draft-conflict-local>
              <strong>{t('shared.mine')}</strong>
              {localEmpty ? <div className={css.conflictEmpty} data-draft-conflict-empty>{t('shared.localEmpty')}</div> : <>
                {conflict.local !== '' && <pre data-draft-conflict-preview>{conflict.local}</pre>}
                {conflict.localFiles.length > 0 && <div className={css.conflictFiles} data-draft-conflict-files>
                  {conflict.localFiles.join(', ')}
                </div>}
              </>}
              <div className={css.conflictCounts}>
                <span data-draft-conflict-chars>{t('shared.chars', { count: charCount(conflict.local) })}</span>
                <span data-draft-conflict-files-count>{t('shared.attachments', { count: conflict.localFiles.length })}</span>
              </div>
            </section>
            <section className={css.conflictGroup} data-draft-conflict-remote>
              <strong>{t('shared.theirs')}</strong>
              {remoteEmpty ? <div className={css.conflictEmpty} data-draft-conflict-empty>{t('shared.remoteEmpty')}</div> : <>
                {conflict.remote !== '' && <pre data-draft-conflict-preview>{conflict.remote}</pre>}
                {conflict.remoteFiles.length > 0 && <div className={css.conflictFiles} data-draft-conflict-files>
                  {conflict.remoteFiles.join(', ')}
                </div>}
              </>}
              <div className={css.conflictCounts}>
                <span data-draft-conflict-chars>{t('shared.chars', { count: charCount(conflict.remote) })}</span>
                <span data-draft-conflict-files-count>{t('shared.attachments', { count: conflict.remoteFiles.length })}</span>
              </div>
            </section>
            {conflict.addition !== undefined && <section className={css.conflictGroup} data-draft-conflict-addition>
              <strong>{t('shared.extra')}</strong><pre>{conflict.addition}</pre>
            </section>}
            {resolving && <div role="status" className={css.resolving} data-draft-resolving>
              <ProgressSpinner size={12} />{t('shared.resolving')}
            </div>}
            <div className={css.draftActions} data-draft-conflict-actions>
              <Button size="sm" data-draft-copy disabled={resolving} onClick={copy}>{t('shared.copy')}</Button>
              {conflict.addition !== undefined && <Button size="sm" variant="outline" data-draft-choice="addition" value="addition"
                disabled={resolving} onClick={choose}>{t('shared.addition')}</Button>}
              <Button size="sm" variant="primary" data-draft-choice="local" value="local"
                disabled={resolving} onClick={choose}>{t('shared.restore')}</Button>
              {conflict.remote && <Button size="sm" variant="outline" data-draft-choice="append" value="append"
                disabled={resolving} onClick={choose}>{t('shared.append')}</Button>}
              <Button size="sm" variant="outline" className={css.discardAction} data-draft-choice="remote" value="remote"
                disabled={resolving} onClick={choose}>{t('shared.discard')}</Button>
            </div>
            {confirming && needsEmptyConfirm && <div className={css.confirmOverwrite} data-draft-confirm>
              <div role="alert" className={css.conflictWarning} data-draft-confirm-warning>
                {t('shared.overwriteWarning', { chars: charCount(conflict.remote), images: conflict.remoteFiles.length })}
              </div>
              <div className={css.draftActions}>
                <Button size="sm" variant="outline" className={css.discardAction} data-draft-confirm-overwrite disabled={resolving}
                  onClick={confirmOverwrite}>{t('shared.overwriteConfirm')}</Button>
                <Button size="sm" variant="outline" data-draft-confirm-cancel disabled={resolving}
                  onClick={cancelOverwrite}>{t('shared.cancel')}</Button>
              </div>
            </div>}
            {failed && !historyLimit && <div className={css.conflictFailed} data-draft-conflict-failed>
              <span role="alert">{t('shared.failed')}</span>
              {lastAttempt !== undefined && <Button size="sm" variant="outline" data-draft-conflict-retry disabled={resolving}
                onClick={retryChoice}>
                {t('shared.retry')}
              </Button>}
            </div>}
          </div>}
          {historyLimit && conflict !== undefined && lastAttempt !== undefined && <div className={css.draftActions}
            data-draft-conflict-limit-actions>
            <Button size="sm" variant="outline" data-draft-conflict-retry disabled={resolving}
              onClick={retryChoice}>{t('shared.retry')}</Button>
          </div>}
          {historyAvailable && <div className={css.draftActions}>
            <Button size="sm" variant="outline" data-draft-history-open onClick={openHistory}>{t('shared.history')}</Button>
          </div>}
          {showRetry && <Button size="sm" data-draft-retry disabled={manual} aria-busy={manual || undefined}
            icon={manual ? <ProgressSpinner /> : undefined} onClick={retry}>
            {t(status === 'unknown' ? 'shared.retrySend' : 'shared.retry')}
          </Button>}
        </>}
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
  workspacePickerOpen = false, onRequestWorkspace, getStashActions, stashRevision,
  placeholder, accessory, openingDraft, offline: targetOffline = false,
}: InputBarProps) {
  const opening = sessionId === undefined && occurrence === 'main' && variant === 'hero' ? openingDraft : undefined
  const composerId = useId() as ComposerOccurrenceId
  const shell: ComposerShell | undefined = keyboard
  const shared = shell?.sharedDraft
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
  const announcedPromptError = useRef<typeof promptError>(null)
  const running = useSession(s => s.running) ?? false
  const promptRouteIdentity = useSession(s => s.promptRouteIdentity)
  const promptRouteEpoch = useSession(s => s.promptRouteEpoch)
  const historyAvailability = useSession(s => s.historyAvailability)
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
  const subscribeShared = useCallback((listener: () => void) => shared?.view.subscribe(listener) ?? (() => {}), [shared])
  const sharedView = useSyncExternalStore(subscribeShared, () => shared?.view.getSnapshot())
  const pendingFiles = sharedView?.pending
  const sharedStatus = sharedView?.status
  const subscribeSteerRefusal = useCallback(
    (listener: () => void) => shell?.steerRefusal?.subscribe(listener) ?? (() => {}),
    [shell],
  )
  const steerRefusal = useSyncExternalStore(subscribeSteerRefusal, () => shell?.steerRefusal?.getSnapshot())
  const subscribeSteerTurn = useCallback(
    (listener: () => void) => shell?.steerTurn?.subscribe(listener) ?? (() => {}),
    [shell],
  )
  const steerTurn = useSyncExternalStore(subscribeSteerTurn, () => shell?.steerTurn?.getSnapshot() ?? UNKNOWN_STEER_TURN)
  const subscribeStashRevision = useCallback(
    (listener: () => void) => stashRevision?.subscribe(listener) ?? (() => {}),
    [stashRevision],
  )
  useSyncExternalStore(subscribeStashRevision, () => stashRevision?.getSnapshot() ?? 0)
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
  const erroredUploads = useMemo(() => attachments.filter(({ id }) => uploads[id]?.status === 'error'),
    [attachments, uploads])
  const retryUploads = useCallback(() => {
    for (const { id } of erroredUploads) retryFileUpload?.(id)
  }, [retryFileUpload, erroredUploads])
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
  useEffect(() => {
    if (notice?.level === 'error' && keyboard?.claimErrorNotice?.(notice.seq) !== false) showToast(notice.text)
  }, [keyboard, notice, showToast])
  const openingInputRef = useRef<NonNullable<typeof opening>['input'] | undefined>(undefined)
  const rowRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    openingInputRef.current = opening?.input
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
  const remoteSession = sessionId?.startsWith('zr~') === true
  const steerAvailability = {
    remote: remoteSession,
    running,
    subagent: subagent !== null,
    hasAttachments: attachments.length > 0,
    sharedAvailable: shared !== undefined && !shared.legacy,
    routeIdentity: promptRouteIdentity,
    routeEpoch: promptRouteEpoch,
    turn: steerTurn,
  } satisfies SteerAvailability
  const sharedBlockReason = shared?.blockReason
  const sharedAuthorized = shared?.authorizationSignal !== undefined && !shared.authorizationSignal.aborted
  const sharedFailureKind = sharedView?.failureKind
  const conditionalSteerContext = remoteSession && running && subagent === null && attachments.length > 0 && !queueEditing
  const steerHintContext = conditionalSteerContext && !opening && input?.phase === 'plain'
    && !draft.trimStart().startsWith('/') && !disabled && !machineBusy && !waiting
    && historyOpen && !offline
    && historyAvailability !== 'cached' && historyAvailability !== 'unavailable'
    && shared !== undefined && !shared.legacy && shared.opened && sharedAuthorized && sharedFailureKind !== 'access'
    && sharedBlockReason !== 'unknown' && sharedBlockReason !== 'conflict'
    && sharedStatus !== 'unknown' && sharedStatus !== 'conflict'
  const steerHintReason = steerHintContext
    ? activeSteerRefusal(steerRefusal, { ...steerAvailability, attachments: input.attachmentIds })
      ?? knownSteerIssue(steerAvailability)
    : undefined
  const queueSteerEnabled = steerHintReason !== undefined
    && !offline && !disabled && !promptDenied && !queueEditing && !machineBusy && !waiting
    && plainMessageDraft && !uploadsPending
    && sharedAuthorized && sharedStatus === 'synced'
    && sharedBlockReason === undefined
    && sharedFailureKind !== 'access'
  // Prompt failures are ordinary failures (no create/attach transaction exists
  // anymore): the toast announces promptError, the draft stays in the machine,
  // and the user resubmits. A remount over a session whose machine still holds
  // an unresolved promptError deliberately re-announces it once — the failure
  // is still pending, and a transient banner is its only surface. Attachment
  // rejections show product copy keyed by the wire reason — whichever domain
  // refused them. Writer contention has localized recovery guidance; other
  // failures retain the diagnostic message and code. Conditional-steer
  // refusals use the composer hint instead of a duplicate raw diagnostic toast.
  useEffect(() => {
    if (promptError === null) {
      announcedPromptError.current = null
      return
    }
    if (announcedPromptError.current === promptError) return
    announcedPromptError.current = promptError
    const reason = classifySteerError(promptError.error.code)
    if (reason !== undefined) {
      // An eligible conditional steer shows the composer hint; an idle or
      // ineligible Session still gets localized, actionable feedback once.
      if (conditionalSteerContext) return
      showToast(t(STEER_UNAVAILABLE_MESSAGES[reason]))
      return
    }
    showToast(promptErrorText(t, promptError.error, imageLimits))
  }, [promptError, showToast, t, imageLimits, conditionalSteerContext])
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
  const keepFocus = useCallback((e: MouseEvent<HTMLButtonElement>): void => {
    e.preventDefault()
    editorRef.current?.focus({ preventScroll: true })
  }, [])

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

  const rememberOpeningImageFocus = useCallback(() => {
    const card = cardRef.current
    const input = openingInputRef.current
    const restore = rememberImageFocus()
    return () => {
      if (cardRef.current !== card || !card?.isConnected) return
      if (input === undefined || openingInputRef.current !== input || input.sendRequested) return
      restore()
    }
  }, [rememberImageFocus])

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
  const onQueueSteer = useCallback((): void => {
    if (!queueSteerEnabled) return
    focusComposer()
    keyboard.submit('queue', 'click', composerId)
  }, [composerId, focusComposer, keyboard, queueSteerEnabled])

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
          {opening ? <PendingFiles files={opening.files} remove={opening.removeFile} renderSlot={renderSlot}
            {...(variant === 'hero' && occurrence === 'main' && !mobile && !opening.input.sendRequested
              ? { rememberHeroComposer: rememberOpeningImageFocus } : {})} />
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
            draft={shared} t={t} upload={uploadRetry} retryUploads={retryUploads} offline={showOffline} retryDisabled={offline}
            focusComposer={focusComposer} />
            : showOffline && !disabled && <div role="status" className={css.draftStatus} data-draft-tone="local">
              <div className={css.draftIndicator}><IconWarningOutlineRegular size={16} />{t('shared.offline')}</div>
            </div>}
          {steerHintReason !== undefined && (
            <div className={css.steerHint} role="status" data-steer-hint={steerHintReason}>
              <span className={css.steerHintText}>{t(STEER_UNAVAILABLE_MESSAGES[steerHintReason])}</span>
              <Button size="sm" variant="outline" className={css.steerQueue} data-steer-queue
                disabled={!queueSteerEnabled} onMouseDown={keepFocus} onClick={onQueueSteer}>
                {t('input.send.queue')}
              </Button>
            </div>
          )}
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
              {showStash && (!offline || stash !== undefined || retainedStash) && renderSlot('conversation.input.stash', {
                empty: stashEmpty,
                offline,
                preview: false,
                ...(stash === undefined ? {} : { actions: stash }),
                getEditor: () => editorRef.current,
              })}
              {shared !== undefined && !queueEditing && sessionId !== undefined && !removed && (
                <DraftHistoryControl key={sessionId} draft={shared} t={t} offline={offline} focusComposer={focusComposer} />
              )}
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
