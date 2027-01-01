// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Each row subscribes to one stable node key.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  NodeKey, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  Button, FenceCodeBlock, IconChevronDownOutlineRegular, MarkdownDelegateProvider, Modal,
  type MarkdownDelegateFenceInfo, type MarkdownMenuTarget,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isAtOrOutside } from '../contract/group-tree.ts'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ChatFlowHookContext, ChatTurnTarget, ChatViewSlotProps, OpenFileOptions } from '../contract/slots.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { markdownLabels } from '../markdown-labels.ts'
import { TurnNavigator } from './TurnNavigator.tsx'
import { ChatAside } from './ChatAside.tsx'
import { mergeTurnRailItems, resolveTurnRailCommand, type TurnRailCommand } from './turn-rail-items.ts'
import { useTextInteraction } from './text-interaction.ts'
import { useChatScroll } from './use-chat-scroll.ts'
import type { ChatReadingWindow } from './use-chat-navigation.ts'
import { createHistoryRegion, rendersTurn } from './history-region.ts'
import { isSidechatOccurrence } from './navigation-snapshot.ts'
import { useChatViewSeek, type HistoryMount } from './view-seek.ts'
import { alignPage, pagePosition, restorePage, scrollport, watchPageEdges } from './history-position.ts'
import { HistoryRows } from './history-rows.tsx'
import type { TurnRailItem } from './turn-rail-items.ts'

import { fileMediaUrl, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import css from './ChatView.module.css'

/** Action deferred until the live list is visible again. */
type PendingExit =
  | { readonly kind: 'follow' }
  | { readonly kind: 'resume'; readonly position: NonNullable<ChatReadingWindow['position']> }
  /** A rail click the reader made: the ordinary navigation, exactly as if no region existed. */
  | { readonly kind: 'navigate'; readonly item: TurnRailItem }
  /** Recovery for a published region that could not place its Turn: paging, never the exact reader. */
  | {
    readonly kind: 'legacy'
    readonly item: TurnRailItem | undefined
    readonly authority: ChatReadingWindow['authority']
  }

/** Host/OS refusal text for the file-open dialog; empty throws keep a locale fallback. */
function openFailureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? fallback : message
}

/**
 * Durable input identities suppress matching echoes in the same render.
 * The last input's Turn also distinguishes an empty opening control from
 * one whose human input or trigger notice is already present.
 */
function observedInputs(
  order: readonly string[],
  nodes: ChatSnapshot['nodes'],
): { readonly rpcIds: ReadonlySet<string>; readonly lastInputTurn: number | undefined } {
  const observed = new Set<string>()
  let lastInputTurn: number | undefined
  for (const key of order) {
    const node = nodes.get(key)
    if (node === undefined || !isAtOrOutside(node, 'input')) continue
    if (node.location.kind === 'turn' || node.location.kind === 'step') lastInputTurn = node.location.turn.turn
    const data: unknown = node.data
    const source = typeof data === 'object' && data !== null && 'source' in data ? data.source : undefined
    if (typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'user'
      && 'rpcId' in source && typeof source.rpcId === 'string') observed.add(source.rpcId)
  }
  return { rpcIds: observed, lastInputTurn }
}

type PendingInput = PendingSubmission | InboxState['next-step'][number]

/** How long fold transitions stay enabled after a Turn stops running. */
const MOTION_TAIL_MS = 800

/**
 * The chat view slot entry: pure component over the composed props; each
 * ordered business Node crosses the keyed renderer seat.
 */
export function ChatView({
  useSession, useChat, useConversation, useSessions, renderSlot,
  sessionId, openFile, openExternalLink, resolveFilePath, useContextMenu,
  loadOlder, consumeOlder, loadThrough, readWindow, readRange, loadImage, inspectCall, inspectRequest, chatScroll, chatReadingPosition,
  occurrence = 'main', forkAt, createHistoryAssembler, holdsHistoryAuthority, registerHistoryView,
  usePresentation, useProjection, useInteractionIds, dispatchInteraction, t, fileDrag,
  registerTurnTarget, registerChatViewport, registerBookmarkViewport,
  setReadingView,
}: ChatViewSlotProps) {
  const { getTriggerProps } = useContextMenu()
  const getMarkdownTriggerProps = useCallback((target: MarkdownMenuTarget) => getTriggerProps(() => {
    switch (target.kind) {
      case 'file': return { kind: 'file', value: { sessionId, path: resolveFilePath(target.path),
        ...(target.line === undefined ? {} : { line: target.line }) } }
      case 'url': return { kind: 'url', value: { sessionId, url: target.url } }
      case 'image': return { kind: 'image', value: { sessionId, url: target.url,
        ...(target.name === undefined ? {} : { name: target.name }),
        ...(target.mediaType === undefined ? {} : { mediaType: target.mediaType }),
        ...(target.path === undefined ? {} : { path: resolveFilePath(target.path) }) } }
    }
  }), [getTriggerProps, resolveFilePath, sessionId])
  const order = useChat(s => s.order)
  const groupedEntries = useConversation(snapshot => snapshot.views.grouped('chat')?.entries)
  const entries = useMemo<readonly RenderEntry[]>(() => groupedEntries
    ?? order.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedEntries, order])
  // The one synchronous gate every publication goes through. Without an authority probe the
  // region cannot prove its bytes are current, so it never opens.
  const holdsAuthority = useCallback((authority: NonNullable<ChatReadingWindow['authority']>): boolean =>
    holdsHistoryAuthority !== undefined && holdsHistoryAuthority(authority), [holdsHistoryAuthority])
  const nodeStore = useChat(s => s.nodes)
  // A folded Conversation withholds inherited history: the Chat requests no older pages and shows no history control.
  const inheritedFolded = useConversation(snapshot => snapshot.inheritedHistoryFolded === true)
  const hasMore = useSession(s => s.hasMore) && !inheritedFolded
  const deferCompletedTurns = usePresentation(policy => policy.collapseTiming === 'next-input')
  const transcriptView = usePresentation(policy => policy.mode)
  // The rail's items are accumulated in the Chat snapshot, so this selector is
  // both the data and its change signal: the array identity moves only when a
  // Turn enters, leaves, or changes its preview.
  const turnNavigationItems = useChat(s => s.navigation.items())
  // Host-computed whole-log outline; the merge is view-layer only (the
  // conversation snapshot never carries projection values). A folded
  // Conversation keeps the whole-log outline out: it points into the withheld history.
  const turnOutline = useProjection('turnOutline')
  const railItems = useMemo(
    () => mergeTurnRailItems(turnNavigationItems, inheritedFolded ? undefined : turnOutline),
    [turnNavigationItems, turnOutline, inheritedFolded],
  )
  const inbox = useProjection('inbox') as InboxState | undefined
  // Workspace root off the session list row: path summaries display relative to it.
  const cwd = useSessions(s => s.byId[sessionId]?.cwd)
  // The directory the Session works in now: a relative image target resolves from it, as a relative link does.
  const directory = useSessions(s => selectSessionDirectory(s, sessionId))
  const fileImages = useMemo(() => ({
    fileDrag,
    resolve: (path: string) => fileMediaUrl(document.baseURI, resolveWorkspacePath(directory, path)),
    resourceAddress: (path: string) => sessionFileAddress(sessionId, resolveWorkspacePath(directory, path)),
    labels: {
      open: t('image.open'), loading: t('image.loading'), failed: t('image.failed'),
      dialog: t('image.dialog'), close: t('image.close'),
    },
  }), [directory, t, fileDrag, sessionId])
  const codeLabels = useMemo(() => markdownLabels(t).code, [t])
  // Every fence in the flow dispatches by language; the content is the plain
  // code block, so a language without a layer renders as code without diff rows.
  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => renderSlot('conversation.chat.markdown.fence', fence, {
    entryKey: fence.lang,
    children: (
      <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={codeLabels} diff={false} />
    ),
  }), [renderSlot, codeLabels])
  const running = useSession(s => s.running)
  // Fold transitions run while a Turn is live, while an input is pending, and briefly after settling.
  const [motionTail, setMotionTail] = useState(false)
  useEffect(() => {
    if (!deferCompletedTurns) {
      setMotionTail(false)
      return
    }
    if (running) {
      setMotionTail(true)
      return
    }
    const timer = setTimeout(() => { setMotionTail(false) }, MOTION_TAIL_MS)
    return () => { clearTimeout(timer) }
  }, [running, deferCompletedTurns])
  const openState = useSession(s => s.openState)
  const historyOffline = useSession(s => s.historyOffline === true)
  const availability = useSession(s => s.historyAvailability ?? (s.openState === 'open' ? 'confirmed' : 'unavailable'))
  const historyEpoch = useSession(s => s.historyEpoch)
  const seekRevision = useSession(s => s.seekRevision)
  const historyWindow = useConversation(s => s.history)
  const historyVisible = availability !== 'unavailable'
  const removed = useSession(s => s.removed)
  const committedHistory = historyVisible && !removed && historyEpoch !== undefined && historyWindow?.historyEpoch === historyEpoch
  const position = useMemo(() => historyVisible ? chatReadingPosition?.(historyEpoch, occurrence) ?? chatScroll : chatScroll,
    [chatReadingPosition, historyEpoch, occurrence, chatScroll, historyVisible])
  const canPage = openState === 'open' && availability === 'confirmed'
  const openError = useSession(s => s.openError)
  const loadingOlder = useSession(s => s.loadingOlder)
  const historyLoadStatus = useSession(s => s.historyLoadStatus)
  const historyWasPartial = useSession(s => s.historyWasPartial)
  const [fileOpenError, setFileOpenError] = useState<{ path: string; message: string } | null>(null)
  const [fileOpenBusy, setFileOpenBusy] = useState(false)
  // Close/retry must ignore a settlement that started before the latest
  // gesture; otherwise a cancelled in-flight refusal reopens the dialog.
  const fileOpenRequest = useRef(0)

  const requestOpenFile = useCallback((path: string, options?: OpenFileOptions) => {
    const id = ++fileOpenRequest.current
    setFileOpenBusy(true)
    void (options === undefined ? openFile(path) : openFile(path, options)).then(
      () => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError(null)
        setFileOpenBusy(false)
      },
      (error: unknown) => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError({
          path,
          message: openFailureMessage(
            error,
            t('fileOpen.unknown'),
          ),
        })
        setFileOpenBusy(false)
      },
    )
  }, [openFile, t])

  const closeFileOpenError = useCallback(() => {
    fileOpenRequest.current += 1
    setFileOpenError(null)
    setFileOpenBusy(false)
  }, [])

  const retryFileOpen = useCallback(() => {
    if (fileOpenError !== null) requestOpenFile(fileOpenError.path)
  }, [fileOpenError, requestOpenFile])

  const inboxSteering = useMemo(
    () => inbox?.['next-step'].filter(message => message.source.kind === 'user') ?? [],
    [inbox],
  )
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  // Submission echoes still awaiting their durable counterpart. `order` is the
  // recompute trigger: durable user material always arrives as an append, and
  // every append replaces the order array.
  const [visibleSubmissions, lastInputTurn] = useMemo(() => {
    if (pendingSubmissions.length === 0) return [pendingSubmissions, undefined] as const
    const observed = observedInputs(order, nodeStore)
    return [pendingSubmissions.filter(submission => (
      submission.placement !== 'queued' && !observed.rpcIds.has(submission.requestId)
    )), observed.lastInputTurn] as const
  }, [pendingSubmissions, order, nodeStore])
  const pendingInputs = useMemo(() => {
    const local = new Map(visibleSubmissions.map(submission => [submission.requestId, submission]))
    // Admitted local identities outlive their bubbles until the Inbox claim watermark.
    const localIds = new Set(pendingSubmissions.filter(submission => submission.placement !== 'queued')
      .map(submission => submission.requestId))
    const pending = inboxSteering.flatMap<PendingInput>((item) => {
      const source = item.source
      if (source.kind !== 'user' || !('rpcId' in source)) return [item]
      const submission = local.get(source.rpcId)
      if (submission === undefined) return localIds.has(source.rpcId) ? [] : [item]
      local.delete(source.rpcId)
      return [submission]
    })
    return [...pending, ...local.values()]
  }, [inboxSteering, pendingSubmissions, visibleSubmissions])
  const deferCollapse = deferCompletedTurns
    && !pendingInputs.some(item => 'requestId' in item && item.placement === 'transcript')

  const firstKey = order[0]
  const firstSeq = firstKey === undefined ? null : nodeStore.get(firstKey)?.anchorSeq ?? null
  const lastKey = order.at(-1) ?? null
  const latestSteering = pendingInputs.findLast(item => 'source' in item)
  const steeringId = latestSteering?.source.kind === 'user' && 'rpcId' in latestSteering.source
    ? latestSteering.source.rpcId : latestSteering?.id ?? null
  // A historical region renders its own rows in its own scroll container; the live list stays
  // mounted behind it and keeps updating, so the composer and running Turn remain usable.
  const [region, setRegion] = useState<HistoryMount | undefined>(undefined)
  // A rewind can change the history version without advancing the Session epoch.
  useEffect(() => {
    if (region !== undefined && !holdsAuthority(region.window.authority)) setRegion(undefined)
  }, [region, holdsAuthority, seekRevision])
  const openRegion = useCallback((window: ChatReadingWindow): boolean => {
    if (createHistoryAssembler === undefined || !holdsAuthority(window.authority)) return false
    const region = createHistoryRegion(createHistoryAssembler())
    region.replace(window.entries, window.startSeq)
    if (!rendersTurn(region.getSnapshot(), window.anchorTurn)) return false
    setRegion({ window, region })
    return true
  }, [createHistoryAssembler, holdsAuthority])
  // Refuse stale rows during render, before effect cleanup releases the region.
  const liveRegion = region !== undefined && holdsAuthority(region.window.authority) ? region : undefined
  const initialPosition = useMemo(() => position.read(), [position])
  // A running tool can have a complete durable tail. Wait for follow only when
  // the cache cannot prove that the last visible step survived intact.
  const cachedTailComplete = useSession(s => s.cachedTailComplete)
  const awaitingStream = !historyOffline && running && !cachedTailComplete && openState === 'loading' && availability === 'cached' && initialPosition === null
  const regionListRef = useRef<HTMLDivElement>(null)
  const historyControlRef = useRef<HTMLButtonElement>(null)
  const bindingId = historyWindow?.bindingId
  useLayoutEffect(() => {
    const list = regionListRef.current
    if (!list || !liveRegion || !committedHistory || bindingId === undefined) return
    const authority = liveRegion.window.authority
    let active = true
    Object.defineProperty(list, 'getChatHistoryRegion', {
      configurable: true,
      value: () => {
        if (!active || !list.isConnected || !holdsAuthority(authority)) return undefined
        const chat = liveRegion.region.getSnapshot()
        return chat === undefined ? undefined : { sessionId, bindingId, historyEpoch, chat }
      },
    })
    return () => {
      active = false
      Reflect.deleteProperty(list, 'getChatHistoryRegion')
    }
  }, [liveRegion, sessionId, bindingId, historyEpoch, committedHistory, holdsAuthority])
  const [visibleTurn, setVisibleTurn] = useState<number>()
  const restoreWindow = useCallback((saved: NonNullable<ReturnType<typeof position.read>>, cacheOnly: boolean) =>
    restorePage(saved, cacheOnly, railItems, readRange, readWindow), [railItems, readRange, readWindow])
  useLayoutEffect(() => {
    const list = regionListRef.current
    if (list === null || liveRegion === undefined) return
    const page = liveRegion.window
    const target = liveRegion.seeked ? undefined : alignPage(list, page)
    if (target === null) {
      setPendingAction({ kind: 'legacy', item: page.anchorItem, authority: page.authority })
      setRegion(undefined)
      return
    }
    const port = scrollport(list)
    const save = (row?: HTMLElement) => {
      if (!holdsAuthority(page.authority)) return
      const saved = pagePosition(list, page, row)
      if (saved === undefined) return
      position.save(saved)
      setVisibleTurn(saved.historyPage?.turn)
    }
    setVisibleTurn(page.anchorTurn)
    if (target) save(target)
    let frame: number | undefined
    const flush = () => {
      if (frame === undefined) return
      cancelAnimationFrame(frame)
      frame = undefined
      save()
    }
    const sample = () => { frame ??= requestAnimationFrame(flush) }
    const unregister = position.registerFlush?.(flush)
    port.addEventListener('scroll', sample)
    return () => {
      unregister?.()
      port.removeEventListener('scroll', sample)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [liveRegion, position, holdsAuthority])
  const scroll = useChatScroll({
    isOpen: canPage,
    liveListVisible: liveRegion === undefined,
    historyVisible: availability !== 'unavailable', historyWindow, historyEpoch,
    order, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, chatScroll: position,
    loadOlder, consumeOlder, loadThrough, deferCompletedTurns,
    ...(readWindow === undefined ? {} : { readWindow }),
    previewing: committedHistory && availability === 'cached' && openState === 'loading',
    readRange, railItems, onExactWindow: openRegion, restoreWindow,
    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === 'user',
    steeringId,
    submissionId: visibleSubmissions.at(-1)?.requestId ?? null,
    submissionSteers: visibleSubmissions.at(-1)?.placement === 'steering',
    loadedTurns: turnNavigationItems,
    transcriptView,
  })
  // One exit for every way back: the in-region control, a rail click, and the floating
  // return. The action is queued rather than run inline: the live list is still hidden while
  // this handler runs, and following a hidden list measures a zero box. The queued action runs
  // in the layout effect below, after the live scroller is visible again.
  const [pendingAction, setPendingAction] = useState<PendingExit | undefined>(undefined)
  const closeRegion = useCallback(() => {
    // A tab change can unmount Chat in the same commit as the click.
    if (!liveRegion) { scroll.returnToBottom(); return }
    position.save(null)
    setPendingAction({ kind: 'follow' })
    setRegion(undefined)
  }, [liveRegion, position, scroll.returnToBottom])
  const previousSubmissions = useRef(visibleSubmissions)
  useLayoutEffect(() => {
    const previous = previousSubmissions.current
    previousSubmissions.current = visibleSubmissions
    if (liveRegion && visibleSubmissions.some(item => !previous.some(old => old.requestId === item.requestId))) {
      closeRegion()
    }
  }, [liveRegion, visibleSubmissions, closeRegion])
  const liveStart = historyWindow?.firstSeq ?? firstSeq
  useLayoutEffect(() => {
    const list = regionListRef.current
    if (list === null || liveRegion === undefined || readRange === undefined) return
    return watchPageEdges(list, liveRegion.window, readRange, holdsAuthority, openRegion, () => position.read(), liveStart, () => {
      const visible = pagePosition(list, liveRegion.window) ?? position.read()
      if (visible?.seq !== undefined && liveStart !== null && visible.seq >= liveStart) {
        const { anchorKey, anchorTop, scrollTop, seq } = visible
        setPendingAction({ kind: 'resume', position: { anchorKey, anchorTop, scrollTop, seq } })
        setRegion(undefined)
        return
      }
      const turn = visible?.historyPage?.turn ?? liveRegion.window.anchorTurn ?? 0
      const next = railItems.find(item => item.anchor.kind === 'loaded' && item.turn > turn)
      if (next === undefined) closeRegion()
      else {
        setPendingAction({ kind: 'navigate', item: next })
        setRegion(undefined)
      }
    })
  }, [liveRegion, readRange, holdsAuthority, openRegion, position, liveStart, railItems, closeRegion])
  // A search reveal has validated the live binding and is about to position its own row.
  useLayoutEffect(() => {
    const list = scroll.listRef.current
    if (list === null) return
    const exit = () => {
      scroll.pauseForReveal()
      setPendingAction(undefined)
      setRegion(undefined)
    }
    list.addEventListener('dsh:chat-exit-region', exit)
    return () => { list.removeEventListener('dsh:chat-exit-region', exit) }
  }, [scroll.listRef, scroll.pauseForReveal])
  // The queued return runs only once the live list is actually visible, and only for the
  // generation that queued it: a newer jump or an unmount clears it first.
  const liveListRef = scroll.listRef
  useLayoutEffect(() => {
    if (pendingAction === undefined) return
    const list = liveListRef.current
    // The live list is hidden for exactly as long as a region is mounted.
    if (list === null || list.getAttribute('aria-hidden') === 'true') return
    setPendingAction(undefined)
    if (pendingAction.kind === 'resume') { scroll.restorePosition(pendingAction.position); return }
    if (pendingAction.kind === 'follow') { scroll.returnToBottom(); return }
    // A click the reader made runs the ordinary navigation, which reaches a loaded Turn by
    // scrolling and an unloaded one through the exact reader first. Routing it through the
    // recovery path would refuse the loaded case outright.
    if (pendingAction.kind === 'navigate') { scroll.navigateToTurn(pendingAction.item); return }
    if (pendingAction.item === undefined) return
    // The recovery is only taken while its request is still the current one: a rewind, a
    // replaced binding or a lost permission dismisses it instead of paging stale history.
    if (!holdsAuthority(pendingAction.authority)) return
    scroll.navigateToTurnLegacy(pendingAction.item)
  }, [pendingAction, liveListRef, scroll])
  // An unmount, or a jump that supersedes this one, cancels the queued exit.
  useEffect(() => () => { setPendingAction(undefined) }, [])
  // Only a committed live view can attest that the Session's current history is on screen.
  const readingActive = canPage && !removed && historyWindow?.historyEpoch === historyEpoch
    && scroll.initialized && !scroll.restoring && scroll.busyTurn === null
    && pendingAction === undefined && liveRegion === undefined
  useLayoutEffect(() => {
    if (occurrence === 'main') return setReadingView(historyEpoch, readingActive)
  }, [occurrence, setReadingView, historyEpoch, bindingId, readingActive])
  const frameRef = useRef<HTMLDivElement>(null)
  const registeredView = useChatViewSeek({
    // Cached rows can already be visible while the target cannot yet read older pages.
    // Let cross-session jumps wait for the confirmed binding via the viewport registry.
    register: committedHistory && canPage ? registerChatViewport : undefined,
    registerLegacy: committedHistory && canPage ? registerBookmarkViewport : undefined,
    sessionId, variant: occurrence,
    bindingId, historyEpoch, revision: seekRevision, frame: frameRef, live: liveListRef, history: regionListRef,
  }, {
    nodes: nodeStore, current: liveRegion, firstSeq: liveStart, canLoad: canPage && !inheritedFolded,
    readRange, createHistoryAssembler, loadThrough, holds: holdsAuthority, pause: scroll.pauseForReveal,
    cancelRestoration: scroll.cancelRestoration, following: scroll.followingTail, resume: scroll.returnToBottom,
    show(page) { setPendingAction(undefined); setRegion(page) },
    historyFailed: historyLoadStatus === 'error',
    historyControl: historyControlRef,
  })
  const historyView = useRef<ReturnType<NonNullable<ChatViewSlotProps['registerHistoryView']>>>(undefined)
  const clearedEpoch = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    const element = frameRef.current
    const view = registerHistoryView?.()
    historyView.current = view
    clearedEpoch.current = undefined
    return () => {
      historyView.current = undefined
      // React can clean up a layout effect before removing its DOM. A dependency
      // change or Strict Mode replay can also clean up while the DOM stays mounted.
      if (view !== undefined) queueMicrotask(() => { view.unmount(element !== null && !element.isConnected) })
    }
  }, [registerHistoryView])
  useLayoutEffect(() => {
    const view = historyView.current
    if (view === undefined || historyEpoch === undefined || clearedEpoch.current === historyEpoch
      || availability !== 'unavailable' || liveRegion !== undefined || entries.length !== 0) return
    const column = scroll.columnRef.current
    if (column === null || column.querySelector('[data-chat-flow-key]') !== null) return
    clearedEpoch.current = historyEpoch
    view.cleared(historyEpoch)
  }, [availability, entries, historyEpoch, liveRegion, registerHistoryView, scroll.columnRef])
  const focusTranscript = useCallback(() => {
    const visibleList = regionListRef.current ?? liveListRef.current
    visibleList?.focus({ preventScroll: true })
  }, [liveListRef])
  const interactionSurfaceRef = useRef<HTMLDivElement>(null)
  const interactionIds = useInteractionIds(ids => ids)
  const textInteraction = useTextInteraction(scroll.columnRef, interactionSurfaceRef, dispatchInteraction, interactionIds)
  const flowContext = useMemo<ChatFlowHookContext>(() => ({ motion: scroll.motion }), [scroll.motion])
  const historyContext = useMemo<ChatFlowHookContext>(() => liveRegion === undefined
    ? flowContext : { motion: flowContext.motion, history: liveRegion.region.scope }, [flowContext, liveRegion])

  const navigateToTurn = scroll.navigateToTurn
  const navigate = useCallback((item: TurnRailItem) => {
    if (region === undefined) { navigateToTurn(item); return }
    // Resolve a detached mark against the live rail before leaving its page.
    const destination = railItems.find(mark => mark.turn === item.turn) ?? item
    setPendingAction({ kind: 'navigate', item: destination })
    setRegion(undefined)
  }, [region, railItems, navigateToTurn])
  const displayedItems = useMemo(() => {
    if (liveRegion === undefined) return railItems
    const marks = liveRegion.region.getSnapshot()?.navigation.items() ?? []
    const byTurn = new Map(marks.map(mark => [mark.turn, mark.anchorKey]))
    return railItems.map((item) => {
      const key = byTurn.get(item.turn)
      return key === undefined ? item : { ...item, anchor: { kind: 'loaded' as const, key } }
    })
  }, [liveRegion, railItems])
  const turnCommand = useRef<(command: TurnRailCommand) => void>(() => {})
  const jumpToEdge = useRef<ChatTurnTarget['jumpToEdge']>(() => {})
  const regionTurn = visibleTurn ?? liveRegion?.window.anchorTurn ?? null
  useLayoutEffect(() => {
    jumpToEdge.current = (edge) => {
      if (edge === 'end') { closeRegion(); return }
      // A loaded first turn may contain only the tail of a long answer.
      if (hasMore) {
        const first = mergeTurnRailItems([], turnOutline)[0] ?? {
          turn: 1, prompt: '', response: '', anchor: { kind: 'unloaded' as const, seq: SessionSeq(0) },
        }
        if (liveRegion) {
          setPendingAction({ kind: 'navigate', item: first })
          setRegion(undefined)
        } else navigateToTurn(first)
        return
      }
      const list = regionListRef.current ?? liveListRef.current
      if (!list) return
      scroll.pauseForReveal()
      scrollport(list).scrollTop = 0
    }
    turnCommand.current = (command) => {
      if (command === 'last') {
        closeRegion()
        return
      }
      if (liveRegion === undefined) {
        scroll.navigateTurn(displayedItems, scroll.activeTurn, command, liveListRef.current)
        return
      }
      const list = regionListRef.current
      const turn = command === 'previous' && list ? pagePosition(list, liveRegion.window)?.historyPage?.turn ?? regionTurn : regionTurn
      const item = resolveTurnRailCommand(displayedItems, turn, command, list)
      if (item !== undefined) navigate(item)
    }
  })
  useLayoutEffect(() => {
    const element = frameRef.current
    if (element === null || registerTurnTarget === undefined) return
    return registerTurnTarget({
      element,
      occurrence,
      navigate: (command) => { turnCommand.current(command) },
      jumpToEdge: (edge) => { jumpToEdge.current(edge) },
      navigationView: () => {
        const view = registeredView.current
        return view !== undefined && view.root === element && view.root.isConnected ? view : undefined
      },
      isSidechat: () => isSidechatOccurrence(element),
    })
  }, [registerTurnTarget, occurrence])
  return (
    <div ref={frameRef} className={css.frame}>
      {scroll.initialized && (
        <TurnNavigator
          items={displayedItems}
          activeTurn={liveRegion === undefined ? scroll.activeTurn : visibleTurn ?? liveRegion.window.anchorTurn ?? null}
          busyTurn={scroll.busyTurn}
          onNavigate={navigate}
          onHiddenBlur={focusTranscript}
          t={t}
        />
      )}
      <ChatAside renderSlot={renderSlot} />
      <div className={css.root} data-chat-following-tail={scroll.followingTail ? '' : undefined}
        data-conversation-overscroll="none" data-conversation-scroll-anchor={scroll.followingTail ? 'none' : undefined}>
        {liveRegion !== undefined && (
          // The historical region is the one visible, keyboard-scrollable conversation list
          // while the reader is in it. The live list stays mounted underneath and keeps
          // updating, so the composer and a running Turn stay usable.
          <MarkdownDelegateProvider
            getTriggerProps={getMarkdownTriggerProps}
            openFile={requestOpenFile}
            openExternalLink={openExternalLink}
            fileImages={fileImages}
            renderCode={renderCode}
          >
            <div ref={regionListRef} className={css.scroll} data-chat-history-region="" tabIndex={0}
              data-chat-history-binding={bindingId}
              data-chat-history-session={committedHistory ? sessionId : undefined}
              data-chat-history-epoch={committedHistory ? historyEpoch : undefined}>
              <div className={css.column}>
                <HistoryRows region={liveRegion.region} targetTurn={liveRegion.window.anchorTurn}
                  targetKey={liveRegion.window.position?.anchorKey} deferCollapse={deferCollapse} cwd={cwd}
                  openFile={requestOpenFile} inspectCall={inspectCall} inspectRequest={inspectRequest} loadImage={loadImage}>
                  {owner => renderSlot('conversation.chat.flow', owner, { hookContext: historyContext })}
                </HistoryRows>
              </div>
            </div>
          </MarkdownDelegateProvider>
        )}
        <div ref={liveListRef} className={css.scroll} tabIndex={-1}
          style={!historyOffline && liveRegion === undefined && initialPosition?.historyPage !== undefined && scroll.restoring && historyLoadStatus !== 'error'
            ? { visibility: 'hidden' } : undefined}
          {...(liveRegion === undefined ? {} : { hidden: true, 'aria-hidden': true })}>
          <div ref={scroll.columnRef} className={css.column} data-chat-flow=""
            data-chat-history-binding={historyWindow?.bindingId}
            data-chat-history-session={committedHistory ? sessionId : undefined}
            data-chat-history-epoch={committedHistory ? historyEpoch : undefined}
            data-chat-motion={deferCompletedTurns && scroll.initialized
              && (running || motionTail || pendingInputs.length > 0) ? '' : undefined}>
            {openState === 'loading' && availability === 'unavailable' && (
              <div className={css.hint}>{historyOffline ? t('chat.offlineNoHistory') : t('chat.loadingHistory')}</div>
            )}
            {openState === 'error' && openError !== null && (
              <div className={css.openError}>
                {t('chat.loadError', { message: openError.message, code: openError.code })}
              </div>
            )}
            {!inheritedFolded && historyOffline && historyVisible && (hasMore || historyWasPartial) && (
              <div className={css.hint}>{hasMore ? t('chat.offlineOlder') : t('chat.historyStart')}</div>
            )}
            {!inheritedFolded && !historyOffline && (hasMore || historyWasPartial) && (
              <div className={css.older} ref={scroll.historyEdgeRef} data-chat-history={historyLoadStatus}>
                <button ref={historyControlRef} type="button" disabled={!hasMore || !canPage}
                  onClick={scroll.loadEarlier}>
                  {([
                    ['more', t('chat.loadOlder')],
                    ['loading', t('chat.loadingOlder')],
                    ['processing', t('chat.processingOlder')],
                    ['error', t('chat.retryOlder')],
                    ['start', t('chat.historyStart')],
                  ] as const).map(([state, label]) => {
                    const current = !hasMore ? 'start' : loadingOlder ? 'loading'
                      : historyLoadStatus === 'error' ? 'error'
                        : scroll.historyInputHeld ? 'more'
                          : scroll.historyProcessing ? 'processing' : 'more'
                    return <span key={state} aria-hidden={state !== current}
                      className={state === current ? undefined : css.historyHidden}>{label}</span>
                  })}
                </button>
              </div>
            )}
            <MarkdownDelegateProvider
              getTriggerProps={getMarkdownTriggerProps}
              openFile={requestOpenFile}
              openExternalLink={openExternalLink}
              fileImages={fileImages}
              renderCode={renderCode}
            >
              {awaitingStream ? <div className={css.hint}>{t('chat.loadingHistory')}</div> : renderSlot('conversation.chat.flow', {
                entries, pendingInputs, lastInputTurn, deferCollapse,
                cwd, openFile: requestOpenFile, inspectCall, inspectRequest, forkAt, loadImage,
              }, { hookContext: flowContext })}
            </MarkdownDelegateProvider>
            <div ref={interactionSurfaceRef} className={css.textInteraction} data-text-interaction-surface=""
              aria-hidden={textInteraction.active === null}>
              {textInteraction.active !== null && renderSlot('conversation.chat.text-interaction', {
                trigger: textInteraction.active.trigger, readText: textInteraction.readText,
                dismiss: textInteraction.dismiss, clearSelection: textInteraction.clearSelection,
              }, { entryKey: textInteraction.active.id })}
            </div>
            {/* No pending placeholders: questions (ui-user-questions) and approvals
                (ApprovalPanel) both take over the composer, so a flow card would
                double-render the same wait. */}
          </div>
          {/* Fold room is reclaimed by viewport scroll, content-growth, and display-mode policies. */}
          <div className={css.turnSpacer} data-chat-turn-spacer aria-hidden="true" />
        </div>
      </div>
      {(liveRegion !== undefined || !scroll.followingTail) && (
        <div className={css.toBottomSlot}>
          <button
            type="button"
            className={css.toBottom}
            aria-label={t('chat.toBottom')}
            title={t('chat.toBottom')}
            onClick={closeRegion}
          >
            <IconChevronDownOutlineRegular size={16} />
          </button>
        </div>
      )}
      {fileOpenError !== null && (
        <FileOpenErrorDialog
          message={fileOpenError.message}
          busy={fileOpenBusy}
          onClose={closeFileOpenError}
          onRetry={retryFileOpen}
          t={t}
        />
      )}
    </div>
  )
}

/** In-page Host open-path refusal: the wire reason plus a retry of the same path. */
function FileOpenErrorDialog({
  message, busy, onClose, onRetry, t,
}: {
  message: string
  busy: boolean
  onClose: () => void
  onRetry: () => void
  t: ChatViewSlotProps['t']
}) {
  return (
    <Modal
      open
      onClose={onClose}
      closeLabel={t('close')}
      title={t('fileOpen.title')}
      description={message}
      footer={(
        <>
          <Button variant="outline" className={css.modalAction} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" className={css.modalAction} disabled={busy} onClick={onRetry}>{t('retry')}</Button>
        </>
      )}
    />
  )
}
