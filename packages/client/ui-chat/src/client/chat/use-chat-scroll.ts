/** Composes viewport operations, reading policy, and history navigation for Chat. */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { TranscriptViewMode } from '../../chat-settings.ts'
import type { ConversationSnapshot } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import { useChatNavigation, type ChatNavigation, type ChatNavigationInput, type ChatReadingWindow } from './use-chat-navigation.ts'
import { useChatReading, type ChatReadingState } from './use-chat-reading.ts'
import { useChatViewport } from './use-chat-viewport.ts'
import type { FlowMotionRows } from './flow-motion.ts'

/** Committed content and Session operations used to reconcile scroll ownership. */
export interface ChatScrollInput extends ChatNavigationInput {
  readonly chatScroll: ChatViewSlotProps['chatScroll']
  readonly historyEpoch?: number | undefined
  readonly historyVisible?: boolean
  readonly historyWindow?: ConversationSnapshot['history']
  readonly order: readonly string[]
  readonly lastKey: string | null
  readonly lastIsUser: boolean
  readonly steeringId: string | null
  readonly submissionId: string | null
  /** The latest visible submission steers the running Turn instead of opening a new one. */
  readonly submissionSteers: boolean
  readonly running: boolean
  /** Enable the browser-local delayed-fold experiment and its input reveal animation. */
  readonly deferCompletedTurns: boolean
  /** A changed work-details preference resets fold reservations after the layout settles. */
  readonly transcriptView: TranscriptViewMode
  readonly loadedTurns: ReturnType<ChatSnapshot['navigation']['items']>
  /** Receives one exact window when the reader reaches a Turn beyond the committed rows. */
  readonly onExactWindow?: ((window: ChatReadingWindow) => boolean) | undefined
}

interface ChatScrollState extends ChatReadingState {
  readonly listRef: RefObject<HTMLDivElement | null>
  readonly columnRef: RefObject<HTMLDivElement | null>
  readonly busyTurn: number | null
  readonly navigateToTurn: ChatNavigation['navigateToTurn']
  /** Resolve and execute one keyboard turn command against the merged rail. */
  readonly navigateTurn: ChatNavigation['navigateTurn']
  /** Reach an unloaded Turn through paging, skipping the exact reader. */
  readonly navigateToTurnLegacy: ChatNavigation['navigateToTurnLegacy']
  readonly loadEarlier: ChatNavigation['loadEarlier']
  readonly historyInputHeld: boolean
  readonly historyProcessing: boolean
  readonly restoring: boolean
  readonly cancelRestoration: () => void
  readonly historyPending: boolean
  readonly historyEdgeRef: (element: HTMLDivElement | null) => void
  readonly returnToBottom: () => void
  readonly restorePosition: ChatNavigation['restorePosition']
  readonly pauseForReveal: () => void
  readonly motion: FlowMotionRows
}

/**
 * Coordinate scroll policy after Chat content commits. Initial history must be available
 * before automatic scroll or resize handling can initialize reading state and fold motion.
 * New submitted input supersedes pending reader sampling.
 * @param input - current Chat content, scroll memory, and history operations.
 * @returns element refs, visible reading state, and navigation callbacks.
 */
export function useChatScroll(input: ChatScrollInput): ChatScrollState {
  const {
    isOpen, order, firstSeq, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running,
    deferCompletedTurns, loadedTurns, chatScroll, hasMore, loadingOlder, historyLoadStatus, liveListVisible = true,
    loadOlder, consumeOlder, loadThrough, transcriptView, historyVisible = isOpen, historyWindow, historyEpoch,
  } = input
  const { viewport, listRef, columnRef } = useChatViewport()
  const [historyInputHeld, setHistoryInputHeld] = useState(false)
  const { reading, state } = useChatReading(viewport, chatScroll, loadedTurns.at(-1)?.turn ?? null)
  const durableFirstSeq = historyWindow?.firstSeq
  const navigationInput = useMemo(() => ({
    firstSeq, durableFirstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough,
    liveListVisible, restoreWindow: input.restoreWindow,
    previewing: input.previewing, readRange: input.readRange, railItems: input.railItems,
    ...(input.readWindow === undefined ? {} : { readWindow: input.readWindow }),
    ...(input.onExactWindow === undefined ? {} : { onExactWindow: input.onExactWindow }),
  }), [firstSeq, durableFirstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough,
    liveListVisible, input.previewing, input.readRange, input.railItems, input.restoreWindow, input.readWindow, input.onExactWindow])
  const { navigation, busyTurn, restoring, historyPending, historyProcessing } = useChatNavigation(viewport, reading, navigationInput)
  const content = useRef<{ input: ChatScrollInput; applied: ChatScrollInput | null; opened: boolean }>({
    input, applied: null, opened: false,
  })
  // A fold batch owns layout and scrolling until it lands: at the tail for own input or a following
  // reader, otherwise with the reader's content still. Growth consumes any room the landing installed.
  const cancelPendingFollow = useCallback(() => { viewport.motion.cancelInput() }, [viewport])

  const processContent = useCallback(() => {
    const current = content.current.input
    const previous = content.current.applied
    const visible = current.historyVisible ?? current.isOpen
    if (previous !== null && (previous.chatScroll !== current.chatScroll || previous.historyEpoch !== current.historyEpoch
      || previous.historyWindow?.bindingId !== current.historyWindow?.bindingId)) {
      navigation.reset()
      content.current.opened = false
      content.current.applied = null
    }
    if (!content.current.opened) {
      if (!visible) return
      content.current.opened = true
      content.current.applied = current
      navigation.reset()
      const position = current.chatScroll.read()
      if (position?.seq !== undefined) navigation.restorePosition(position)
      else reading.restore(position)
      return
    }
    if (current.liveListVisible === false) {
      content.current.applied = current
      return
    }
    const reconciled = (current.historyWindow?.reconciliation !== previous?.historyWindow?.reconciliation)
    const steeringInput = current.steeringId !== null && current.steeringId !== previous?.steeringId
      && current.steeringId !== previous?.submissionId
    const submissionInput = current.submissionId !== null && current.submissionId !== previous?.submissionId
      && current.submissionId !== previous?.steeringId
    if (!steeringInput && !submissionInput && navigation.resumePreviewJump()) {
      content.current.applied = current
      return
    }
    if (reconciled && !steeringInput && !submissionInput) {
      if (reading.pending) return
      content.current.applied = current
      if (navigation.settleConsumedOverscroll()) {
        navigation.reconcile()
        return
      }
      const position = reading.currentPosition
      if (navigation.restoring) navigation.reconcile()
      else if (position?.seq !== undefined) navigation.restorePosition(position)
      else if (reading.followingTail && !reading.pendingReconciliationInterruption) reading.followTail()
      else navigation.reconcile()
      return
    }
    const ownInput = (current.lastIsUser && current.lastKey !== previous?.lastKey) || steeringInput || submissionInput
    if (reading.pending && !ownInput) return
    content.current.applied = current
    if (ownInput) {
      navigation.cancel()
      if (current.deferCompletedTurns && reading.followInputFold(true)) return
      // Steering lands at once: the running Turn keeps streaming above its echo, and that growth would push
      // the echo down under a native animation.
      const steering = steeringInput || (submissionInput && current.submissionSteers)
      reading.followTail(current.deferCompletedTurns && !steering ? 'smooth' : 'instant')
      return
    }
    if (navigation.contentCommitted()) {
      navigation.reconcile()
      return
    }
    const tipChanged = previous === null || current.isOpen !== previous.isOpen
      || current.firstSeq !== previous.firstSeq || current.lastKey !== previous.lastKey
      || current.order.length !== previous.order.length || current.running !== previous.running
      || current.steeringId !== previous.steeringId || current.submissionId !== previous.submissionId
    if (tipChanged && reading.followingTail) {
      navigation.cancel()
      if (current.deferCompletedTurns && reading.followInputFold(false)) return
      reading.followTail()
    } else navigation.reconcile()
  }, [reading, navigation])

  useLayoutEffect(() => {
    const active = () => content.current.opened && content.current.input.liveListVisible !== false
    const disconnectViewport = viewport.connect({
      navigationLanding: (landing) => { if (active()) reading.acceptNavigation(landing) },
      scroll: (event) => {
        if (!active()) return
        if (!event.movedByReader && viewport.motion.foldActive()) return
        if (event.movedByReader) navigation.cancelRestoration()
        else if (navigation.restoring) return
        reading.onScroll(event)
      },
      beforeDetach: () => { if (active()) reading.savePendingPosition() },
      innerScroll: (capture) => {
        if (!active()) return
        navigation.cancelRestoration()
        reading.onInnerScroll(capture)
      },
      scrollEnd: (outer) => {
        if (!active()) return
        reading.onScrollEnd(outer)
        navigation.requestHistoryCheck()
      },
      interact: () => { navigation.readerInteracted() },
      shortWheel: () => { if (content.current.opened) navigation.onShortWheel() },
      topWheel: () => { if (content.current.opened) navigation.onTopWheel() },
      overscroll: (upwardPixels) => { if (content.current.opened) navigation.onScrollOverscroll(upwardPixels) },
      history: () => {
        setHistoryInputHeld(viewport.historyInputHeld)
        if (content.current.opened) navigation.requestHistoryCheck()
      },
      intent: (upward = false) => {
        navigation.cancelRestoration()
        if (!upward) navigation.cancelOverscroll()
        reading.interruptReconciliation()
        cancelPendingFollow()
        reading.interruptFollow()
      },
      resize: () => {
        if (!active()) return
        navigation.requestHistoryCheck()
        if (navigation.contentCommitted()) {
          navigation.reconcile()
          return
        }
        if (!content.current.input.deferCompletedTurns || !viewport.motion.foldActive()) reading.onResize()
        navigation.reconcile()
      },
    })
    const disconnectReading = reading.connect((sample) => {
      navigation.readerSampled(sample)
      processContent()
      navigation.requestHistoryCheck()
    })
    return () => {
      disconnectViewport()
      disconnectReading()
      content.current.opened = false
      content.current.applied = null
    }
  }, [viewport, reading, navigation, processContent, cancelPendingFollow])

  useLayoutEffect(() => {
    const previous = content.current.input
    content.current.input = {
      order, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running, loadedTurns,
      chatScroll, deferCompletedTurns, transcriptView, historyVisible, historyWindow, historyEpoch, ...navigationInput,
    }
    if (!deferCompletedTurns) {
      cancelPendingFollow()
      reading.interruptFollow()
    }
    viewport.updateTurns(loadedTurns)
    const layoutChanged = previous.order !== order || previous.isOpen !== isOpen
    const historyConsumed = previous.historyLoadStatus === 'pendingConsumption' && historyLoadStatus === 'idle'
    if (!isOpen || historyLoadStatus === 'error') viewport.cancelHistoryPrepend()
    else if (layoutChanged || historyConsumed) {
      const landing = viewport.finishHistoryPrepend()
      if (landing !== null) reading.preservePosition(landing)
    }
    if (layoutChanged) viewport.invalidate()
    viewport.reclaimBelow()
    processContent()
    if (liveListVisible && layoutChanged && content.current.opened) reading.refreshActiveTurn()
    if (content.current.opened) navigation.requestHistoryCheck()
  }, [
    viewport, reading, processContent, navigationInput, isOpen, order, lastKey, lastIsUser,
    steeringId, submissionId, submissionSteers, running, loadedTurns, chatScroll, deferCompletedTurns, transcriptView,
    cancelPendingFollow, historyVisible, historyWindow, historyEpoch,
  ])

  const previousView = useRef(transcriptView)
  useLayoutEffect(() => {
    if (previousView.current === transcriptView) return
    previousView.current = transcriptView
    cancelPendingFollow()
    reading.interruptFollow()
    return viewport.motion.onFoldIdle(() => {
      viewport.resetBelow()
      if (content.current.opened) reading.onResize()
    })
  }, [transcriptView, viewport, reading, cancelPendingFollow])

  const pauseForReveal = useCallback(() => {
    cancelPendingFollow()
    navigation.cancel()
    reading.interruptFollow()
    reading.interruptReconciliation()
    reading.pauseFollowing()
  }, [navigation, reading, cancelPendingFollow])

  const returnToBottom = useCallback(() => {
    cancelPendingFollow()
    navigation.cancel()
    reading.followTail()
  }, [navigation, reading, cancelPendingFollow])

  return {
    listRef, columnRef, ...state, busyTurn, motion: viewport.motion,
    navigateToTurn: navigation.navigateToTurn,
    navigateTurn: navigation.navigateTurn,
    navigateToTurnLegacy: (item) => { navigation.navigateToTurnLegacy(item) },
    loadEarlier: navigation.loadEarlier,
    restoring,
    historyPending,
    historyProcessing,
    historyInputHeld,
    historyEdgeRef: viewport.setHistoryEdge,
    restorePosition: (position) => { navigation.restorePosition(position) },
    cancelRestoration: () => { navigation.cancelRestoration() },
    returnToBottom, pauseForReveal,
  }
}
