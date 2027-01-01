import { ComposerCommandTrigger } from './ComposerCommandTrigger.tsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import { IconClockOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  ComposerBarOwnerProps, ComposerCommandTriggerProps, ConversationContentProps, ConversationViewsProps,
  HeroDraftTargetOwnerProps,
} from '../contract/slots.ts'
import { HeroShell, WorkspaceChip, workspaceLabel } from './EmptyHero.tsx'
import { installHeroKeys } from './hero-keys.ts'
import css from './ConversationRoot.module.css'
import barCss from './InputBar.module.css'
import { SendIcon } from './HeroControls.tsx'

const pendingClasses = {
  bar: clsx(barCss.root, barCss.hero), card: barCss.card, editor: barCss.input,
  controls: barCss.row, attach: barCss.add, send: barCss.primary,
  tools: barCss.tools, trailing: barCss.trailing, status: barCss.draftStatus, indicator: barCss.draftIndicator,
  sendIcon: <SendIcon />,
}

function ConversationMainViews({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', { occurrence: 'main' })
}

function ConversationEmbeddedViews({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', { occurrence: 'embedded' })
}

function NoConversationWidthControls() {
  return null
}

/**
 * Subscribe the composer dock to the live input state without making the
 * transcript-bearing ConversationContent rerender for every draft revision.
 * @param props - session snapshot, input selector, and dock slot renderer.
 * @returns the session-scoped composer dock entries, or nothing without a Session.
 */
function ConversationInputDock({
  session, useInput, renderSlot,
}: {
  readonly session: SessionSnapshot | undefined
  readonly useInput: ConversationContentProps['useInput']
  readonly renderSlot: ConversationContentProps['renderSlot']
}) {
  const input = useInput(state => state)
  if (session === undefined || input === undefined) return null
  return renderSlot('conversation.input.dock', { session, input })
}

/**
 * Render the shared Conversation body and its occurrence-selected local Components.
 * @param props - Factory input, standard Session sources, and Conversation seats.
 * @returns the Conversation view, Composer, and optional width controls.
 */
export function ConversationContent(props: ConversationContentProps) {
  const {
    sessionId, phase, hero, useSession, useSessions, useSessionStatus,
    useWorkspaces, useInput, useComposerBlock, renderSlot, renderSlotChain,
    moveDraft, renderDraftEditor, registerConversationTarget, registerHeroNavigation, t, useFactorySlot,
    useShortcuts,
  } = props
  const workspaceShortcut = useShortcuts(rows => rows.find(row => row.id === 'hero.workspace.pick'
    && row.binding !== null && row.issue === null && row.conflicts.length === 0 && row.keys.length > 0))
  const session = useSession(snapshot => snapshot)
  const Views = useFactorySlot('views', props.variant === 'main' ? ConversationMainViews : ConversationEmbeddedViews)
  const WidthControls = useFactorySlot('widthControls', NoConversationWidthControls)
  const [body, setBody] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    if (body === null || !hero || props.variant !== 'main') return undefined
    const controller = installHeroKeys(body)
    const unregister = registerHeroNavigation?.({
      element: body,
      preparePicker: (kind, target) => controller.preparePicker(kind, target),
    })
    return () => { unregister?.(); controller.dispose() }
  }, [body, hero, props.variant, registerHeroNavigation])
  const [shortcutStatus, setShortcutStatus] = useState('')
  const announceUnavailable = useCallback((message: string): void => {
    setShortcutStatus(message)
  }, [])
  const focusComposer = useCallback((): boolean => {
    if (body === null) return false
    const input = body.querySelector<HTMLElement>('[data-composer-input]')
    const target = input !== null && input.tabIndex >= 0
      ? input
      : body.querySelector<HTMLElement>('[data-composer-card]')
    if (target === null) return false
    target.focus({ preventScroll: true })
    return body.ownerDocument.activeElement === target
  }, [body])
  useEffect(() => {
    if (body === null || registerConversationTarget === undefined) return undefined
    return registerConversationTarget({
      variant: props.variant,
      content: body,
      ...sessionId === undefined ? {} : { sessionId },
      ...sessionId === undefined ? { focusComposer } : {},
      announceUnavailable,
    })
  }, [body, sessionId, props.variant, focusComposer, announceUnavailable, registerConversationTarget])
  const pendingInteraction = useSessionStatus(snapshot =>
    sessionId === undefined ? undefined : snapshot.get(sessionId)?.pendingInteraction)
  const cwd = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.cwd)
  const workspaces = useWorkspaces(s => s)
  // A plugin this package cannot import (ui-model-selection) says this session cannot
  // send; its reason is already localized by whoever raised it.
  const composerBlock = useComposerBlock(block => block)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<WorkspaceId | undefined>()
  const pickerAnchor = useRef<HTMLButtonElement>(null)

  // Publishes the two live measurements floating View chrome reads off the
  // scroll body: the seat's height as --dsh-composer-height, so controls clear
  // the composer as it grows, and the scrollport's own height as
  // --dsh-conversation-viewport-height, so a control can sit in the band the
  // seat leaves visible. Both are registered inheriting properties
  // (ConversationRoot.module.css) written as computed pixels; readers keep
  // their 100dvh/152px fallbacks. The transcript and the composer seat reset
  // them, so only the floating chrome is restyled. The scrollport's width goes
  // on the body as --dsh-conversation-viewport-width, where the end reserve's
  // lengths derive from it for the scrollport and the width handles alike; the
  // width counts the scrollport's padding, so the inset it sizes does not
  // change it. Callback ref, not an effect; stable identity prevents observer
  // churn while the first blank session fills the resident body outlet.
  const seatObserver = useRef<ResizeObserver | null>(null)
  const seatResizeRef = useCallback((seat: HTMLDivElement | null): void => {
    seatObserver.current?.disconnect()
    seatObserver.current = null
    const scroller = seat?.parentElement ?? null
    if (seat === null || scroller === null) return
    const content = scroller.closest<HTMLElement>('[data-conversation-content]')
    /* v8 ignore next -- the scroll body renders only inside the Conversation body. */
    if (content === null) return
    let width: number | undefined
    let seatHeight: number | undefined
    let viewportHeight: number | undefined
    seatObserver.current = new ResizeObserver((entries) => {
      // Composer growth alone must not read the viewport or restyle the transcript.
      for (const entry of entries) {
        if (entry.target === seat) {
          const height = Math.round(entry.borderBoxSize[0]?.blockSize ?? seat.offsetHeight)
          if (height !== seatHeight) {
            seatHeight = height
            scroller.style.setProperty('--dsh-composer-height', `${height}px`)
          }
          continue
        }
        if (scroller.clientHeight !== viewportHeight) {
          viewportHeight = scroller.clientHeight
          scroller.style.setProperty('--dsh-conversation-viewport-height', `${viewportHeight}px`)
        }
        if (scroller.clientWidth !== width) {
          width = scroller.clientWidth
          content.style.setProperty('--dsh-conversation-viewport-width', `${width}px`)
        }
      }
    })
    seatObserver.current.observe(seat, { box: 'border-box' })
    // The scrollport's border box: its end inset changes only the content box, and no published length depends on that.
    seatObserver.current.observe(scroller, { box: 'border-box' })
  }, [])

  const sessionWorkspace = sessionId === undefined
    ? undefined
    : workspaces.items.find(workspace => workspace.sessionIds.includes(sessionId))
  const pendingWorkspace = workspaces.items.find(
    workspace => workspace.workspaceId === pendingWorkspaceId,
  )

  // Clear the pending pick once the session lands in it, or when the picked
  // workspace disappears from a ready list (deleted from the sidebar).
  useEffect(() => {
    if (pendingWorkspaceId === undefined) return
    if (sessionWorkspace?.workspaceId === pendingWorkspaceId
      || (workspaces.phase === 'ready' && pendingWorkspace === undefined)) {
      setPendingWorkspaceId(undefined)
    }
  }, [pendingWorkspaceId, sessionWorkspace?.workspaceId, workspaces.phase, pendingWorkspace])

  // The chip is a selector; label resolution walks the flow top-down:
  //   1. a just-picked workspace (pending) → its title;
  //   2. cold start, no session yet → placeholder ("Choose workspace");
  //   3. the blank session's workspace is in the list → its title;
  //   4. list still loading → cwd folder name bridges so the title does not
  //      flash on refresh (empty cwd → placeholder);
  //   5. list ready but no owning workspace (deleted from the sidebar) →
  //      placeholder, never the deleted folder's name via cwd.
  // A title still automatic reads in the reader's language, matching the
  // sidebar row the same Workspace has there.
  const storedChipTitle = pendingWorkspace?.title
    ?? (sessionId === undefined
      ? undefined
      : sessionWorkspace?.title
        ?? (workspaces.phase === 'ready' || cwd === undefined || cwd === ''
          ? undefined
          : workspaceLabel(cwd)))
  const chipTitle = storedChipTitle === undefined
    ? undefined
    : workspaceDisplayTitle(storedChipTitle, t('workspace.defaultName'))

  const offlineHero = hero && sessionId !== undefined && session?.historyAvailability === 'cached'
  const [lastWorkspace, setLastWorkspace] = useState<{ sessionId: typeof sessionId; title: string }>()
  const currentTitle = sessionWorkspace?.originalTitle ?? sessionWorkspace?.title
  if (lastWorkspace && (!hero || lastWorkspace.sessionId !== sessionId)) setLastWorkspace(undefined)
  else if (hero && currentTitle !== undefined && lastWorkspace?.title !== currentTitle) {
    setLastWorkspace({ sessionId, title: currentTitle })
  }
  if (offlineHero && pickerOpen) setPickerOpen(false)

  const toggleWorkspacePicker = useCallback((): void => { setPickerOpen(open => !open) }, [])
  const heroDraft = hero && sessionId === undefined && props.variant === 'main'
  const renderWorkspace = (
    options?: Parameters<HeroDraftTargetOwnerProps['renderWorkspace']>[0],
    filterWorkspace = options?.filterWorkspace,
    target?: Parameters<NonNullable<HeroDraftTargetOwnerProps['renderHostTarget']>>[0],
  ) => {
    const rows = target?.directory
    const disabled = offlineHero || target?.hostUnavailable === true
    const open = pickerOpen && !disabled
    const selected = typeof rows !== 'string' && sessionId !== undefined
      ? rows?.find(row => row.sessionIds.includes(sessionId)) : undefined
    const title = (disabled && lastWorkspace?.sessionId === sessionId ? lastWorkspace?.title : undefined)
      ?? target?.preview?.title ?? pendingWorkspace?.originalTitle ?? pendingWorkspace?.title
      ?? selected?.originalTitle ?? selected?.title ?? sessionWorkspace?.originalTitle ?? storedChipTitle
    const label = (target || disabled) && title !== undefined ? workspaceDisplayTitle(title, t('workspace.defaultName')) : chipTitle
    const selectedId = target?.preview?.workspace ?? pendingWorkspaceId ?? selected?.workspaceId ?? sessionWorkspace?.workspaceId
    return (
      <>
        <WorkspaceChip
          buttonRef={options?.buttonRef ?? pickerAnchor}
          label={options === undefined ? label : options.label}
          menuOpen={open}
          disabled={disabled}
          onClick={toggleWorkspacePicker}
          shortcutKeys={hero && props.variant === 'main' ? workspaceShortcut?.keys : undefined}
          shortcutAria={hero && props.variant === 'main' ? workspaceShortcut?.aria : undefined}
          t={t}
        />
        {renderSlot('conversation.hero.workspace', {
          open,
          anchorRef: options?.buttonRef ?? pickerAnchor,
          selectedId: options === undefined ? selectedId : options.selectedId,
          filterWorkspace,
          ...(target && {
            hostDirectory: target.directory, allowAddWorkspace: target.allowAddWorkspace, onAddWorkspace: target.onAddWorkspace,
          }),
          ...(options === undefined ? {} : {
            workspaceTitle: options.workspaceTitle,
            allowAddWorkspace: options.allowAddWorkspace,
            onAddWorkspace: options.onAddWorkspace,
          }),
          onPick: (workspaceId) => {
            setPickerOpen(false)
            if (disabled) return
            if (target && workspaceId === selectedId) return
            if (target?.onPick) {
              target.onPick(workspaceId)
              return
            }
            if (options !== undefined) {
              options.onPick(workspaceId)
              return
            }
            setPendingWorkspaceId(workspaceId)
            void props.onWorkspaceSelected(workspaceId, moveDraft).catch(() => {
              setPendingWorkspaceId(current => current === workspaceId ? undefined : current)
            })
          },
          onClose: () => { setPickerOpen(false) },
        })}
      </>
    )
  }

  // The resident editor stays mounted while the Workspace picker or a plugin blocks input.
  const bar: ComposerBarOwnerProps = { variant: hero ? 'hero' : 'composer', occurrence: props.variant }
  if (props.consumeComposerFocus !== undefined) bar.consumeComposerFocus = props.consumeComposerFocus
  if (sessionId === undefined || (hero && chipTitle === undefined && !offlineHero)) {
    bar.disabled = true
    bar.placeholder = t('placeholder.workspace')
    bar.workspacePickerOpen = pickerOpen
    bar.onRequestWorkspace = () => { setPickerOpen(true) }
    if (composerBlock?.presentation === 'banner') bar.blocked = composerBlock
  } else if (composerBlock !== undefined) {
    // Model selection stays live so the user can remove a model block.
    bar.blocked = composerBlock
    if (composerBlock.presentation !== 'banner') bar.placeholder = composerBlock.reason
  } else if (hero) bar.placeholder = t('placeholder.hero')
  const inputBar = renderSlot('conversation.composer.bar', bar)
  const layout = heroDraft ? {
    ...pendingClasses, placeholder: t('placeholder.hero'), addImages: t('queue.addImages'),
    renderStash: (empty: boolean) => <>
      {renderSlot('conversation.hero.stash', { empty, offline: false, preview: true, getEditor: () => null })}
      <button type="button" disabled data-preview-control aria-hidden tabIndex={-1} className={barCss.historyButton}>
        <IconClockOutlineRegular size={16} />
      </button>
    </>,
  } : undefined
  const resident = renderSlot('conversation.hero.openingBar', {
    draftAvailable: heroDraft, pendingLayout: layout,
    renderOpeningBar: openingDraft => openingDraft && heroDraft
      ? renderSlot('conversation.composer.bar', { ...bar, openingDraft }) : inputBar,
  }, { fallback: inputBar })

  const composerBar = (
    <div className={clsx(css.composerStack, hero && css.composerHero)}>
      {hero && <HeroShell t={t} renderSlot={renderSlot} headline={props.headline} />}
      {hero && (
        <div className={css.heroWorkspaceRow}>
          {renderSlot('conversation.hero.draftTarget', {
            draftAvailable: heroDraft, targetSessionId: sessionId, renderWorkspace, supportsWorkspaceAddAction: true,
            workspaceMenuOpen: pickerOpen,
            renderHostTarget: target => <>{renderWorkspace(undefined, undefined, target)}{renderSlot('conversation.hero.agentPreset', {})}</>,
            renderDraftPreset: (draftPreset, fallback) => renderSlot('conversation.hero.agentPreset', { draftPreset }, { fallback }),
            renderNativeTarget: (presetDisplay, filterWorkspace) => (
              <>{renderWorkspace(undefined, filterWorkspace)}{renderSlot('conversation.hero.agentPreset', { presetDisplay })}</>
            ),
          }, {
            children: <>{renderWorkspace()}{renderSlot('conversation.hero.agentPreset', {})}</>,
          })}
          {sessionId === undefined ? null : <div className={css.heroOptions}>{renderSlot('conversation.hero.options', {})}</div>}
        </div>
      )}
      <ConversationInputDock session={session} useInput={useInput} renderSlot={renderSlot} />
      {renderSlot('conversation.hero.draftComposer', {
        draftAvailable: heroDraft, renderDraftEditor, renderCommandTrigger,
        ...(layout && { pendingLayout: layout }),
      }, { children: resident })}
    </div>
  )

  const composer = renderSlotChain(
    'conversation.composer',
    { sessionId, session, pendingInteraction },
    { fallback: composerBar, fallbackOnly: sessionId === undefined, overlay: true },
  )

  // Sticky wraps the whole chain output (fallback + elected overlay), not
  // only `.composerStack`: overlay:true renders those as siblings, and sticky
  // on the fallback alone would leave a business-owned takeover at the content
  // end off-screen when the user is not pinned to the floor.
  const composerSeat = (
    <div ref={seatResizeRef} className={css.composerSeat} data-composer-seat="" data-conversation-region="composer">
      {composer}
    </div>
  )

  return (
    <div
      ref={setBody}
      className={clsx(css.body, props.variant === 'embedded' && css.embeddedBody)}
      data-conversation-content=""
      data-conversation-variant={props.variant}
      data-conversation-session={sessionId}
      data-conversation-region="chat"
      data-content-phase={phase}
      data-shortcut-scope={hero && props.variant === 'main' ? 'conversation.hero' : undefined}
    >
      {/* The frame wraps the scroll body in every phase, so leaving the home keeps the composer mounted. */}
      {renderSlot('conversation.hero.frame', { hero: hero && props.variant !== 'embedded', draftAvailable: heroDraft }, {
        children: (
          <div className={css.scrollBody} data-conversation-scroll="" tabIndex={-1}>
            {sessionId === undefined ? null : <Views />}
            {composerSeat}
          </div>
        ),
      })}
      <WidthControls container={body} phase={phase} />
      <div className={css.visuallyHidden} role="status" aria-live="polite" data-conversation-shortcut-status="">{shortcutStatus}</div>
    </div>
  )
}

const renderCommandTrigger = (props: ComposerCommandTriggerProps) => <ComposerCommandTrigger {...props} />
