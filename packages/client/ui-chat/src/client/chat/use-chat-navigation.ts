/** Turn jumps and history-prepend anchoring, independent of DOM measurement. */
import { useLayoutEffect, useState } from 'react'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ChatNode } from '../contract/chat-nodes.ts'
import type { ChatHistoryPage, ChatScrollPosition, ChatViewSlotProps } from '../contract/slots.ts'
import { resolveTurnRailCommand, type TurnRailCommand, type TurnRailItem } from './turn-rail-items.ts'
import type { ChatReading, ReadingSample } from './use-chat-reading.ts'
import type { ChatViewport } from './use-chat-viewport.ts'
import { PAGE_LENGTH } from './history-position.ts'

/** History availability and loading operations for the committed Chat window. */
export interface ChatNavigationInput extends Pick<ChatViewSlotProps, 'loadOlder' | 'loadThrough' | 'consumeOlder'> {
  /**
   * Read one exact bounded window around an unloaded Turn, beside the committed window.
   * Omitted when the view has no local exact reader, in which case the jump pages history
   * exactly as it always did.
   */
  readonly readWindow?: ((seq: number) => Promise<ChatReadingWindow | undefined>) | undefined
  /**
   * Receives one exact window when a jump reaches a Turn beyond the committed rows.
   * @param window - the assembled window to publish.
   * @returns whether the window was actually published; false falls back to paging.
   */
  readonly onExactWindow?: ((window: ChatReadingWindow) => boolean) | undefined
  /** Return a cached page before opening, or read the missing range once confirmed. */
  readonly restoreWindow?: ((position: ChatScrollPosition, cacheOnly: boolean) =>
    ChatReadingWindow | Promise<ChatReadingWindow | undefined> | undefined) | undefined
  readonly firstSeq: ChatNode['anchorSeq'] | null
  readonly hasMore: boolean
  readonly loadingOlder: boolean
  readonly historyLoadStatus: SessionSnapshot['historyLoadStatus']
  readonly isOpen: boolean
  /** A cached preview can serve a jump before the Host confirms the live window. */
  readonly previewing?: boolean | undefined
  readonly readRange?: ChatViewSlotProps['readRange']
  readonly railItems?: readonly TurnRailItem[] | undefined
  /** Whether the live list can start or consume automatic history paging. */
  readonly liveListVisible?: boolean
  readonly durableFirstSeq?: number | null | undefined
}

/** A detached Session page with its own navigation target and reading position. */
export interface ChatReadingWindow extends ChatHistoryPage {
  /** The Turn the reader clicked, so the region can align that row rather than its first. */
  readonly anchorTurn?: number
  /** The exact rail mark that started this jump, kept so a failed region can recover once. */
  readonly anchorItem?: TurnRailItem
  readonly position?: ChatScrollPosition
}

interface TurnJump {
  readonly turn: number
  readonly seq: SessionSeq
  phase: 'loading' | 'settled'
  landing: 'pending' | 'landed' | 'interrupted'
  repageHead: ChatNavigationInput['firstSeq']
}

type HistoryIntent = 'none' | 'auto' | 'manual'

/** Owns one replaceable turn jump and the anchor retained while history loads. */
export class ChatNavigation {
  private jump: TurnJump | null = null
  private previewJump: { turn: number; seq: SessionSeq } | null = null
  private restoration: { readonly position: ChatScrollPosition; readonly seq: number; requestedHead?: number | null; exact?: 'pending' | 'miss' } | null = null
  private settleFrame: number | null = null
  private historyFrame: number | null = null
  private historyIntent: HistoryIntent = 'none'
  private deferredTouchPage = false
  private historyRequested = false
  private waitingForRestore = false
  /** Upward distance requested past the top edge, applied once after its page commits. */
  private overscroll: { remaining: number; consuming: boolean } | null = null

  constructor(
    private readonly viewport: ChatViewport,
    private readonly reading: ChatReading,
    private input: ChatNavigationInput,
    private readonly onBusyTurn: (turn: number | null) => void,
    private readonly onHistoryIntent: (intent: HistoryIntent) => void = () => {},
    private readonly onRestoring: (active: boolean) => void = () => {},
  ) {}

  /**
   * Adopt committed history availability without starting a request.
   * @param input - history state from the latest committed render.
   */
  setInput(input: ChatNavigationInput): void {
    this.input = input
    if (!input.isOpen || input.historyLoadStatus !== 'pendingConsumption') this.deferredTouchPage = false
    // A return to the tail can cancel the request before the first frame
    // that checks whether this prepared page may be inserted.
    else if (this.historyIntent === 'auto' && this.viewport.historyConsumption() === 'touch') this.deferredTouchPage = true
    this.historyRequested = false
    if (!input.isOpen && this.restoration !== null) delete this.restoration.requestedHead
    if (input.liveListVisible === false) this.cancelOverscroll()
    if (!input.isOpen || input.historyLoadStatus === 'error') {
      this.cancelOverscroll()
      this.setHistoryIntent('none')
    } else if (!input.hasMore) {
      if (this.overscroll?.consuming !== true) this.cancelOverscroll()
      this.setHistoryIntent('none')
    }
  }

  /** Cancel navigation when opening a Chat view. */
  reset(): void {
    this.deferredTouchPage = false
    this.cancel()
  }

  /** Cancel local callbacks; late history completions cannot revive a task. */
  dispose(): void {
    this.clearTask()
    if (this.historyFrame !== null) cancelAnimationFrame(this.historyFrame)
    this.historyFrame = null
  }

  /** Release the jump, paging anchor, and busy indicator without cancelling shared history I/O. */
  cancel(): void {
    this.setHistoryIntent('none')
    this.clearTask()
    this.onBusyTurn(null)
  }

  private finishRestoration(): void {
    if (this.restoration === null) return
    this.restoration = null
    if (this.waitingForRestore) {
      this.waitingForRestore = false
      this.onRestoring(false)
    }
  }

  /** Whether a saved reading anchor is awaiting authoritative coverage or geometry. */
  get restoring(): boolean { return this.restoration !== null }

  /** Release a jump after reader input without cancelling an accepted history click. */
  readerInteracted(): void {
    this.clearTask()
    this.onBusyTurn(null)
  }

  private clearTask(): void {
    this.cancelFrame()
    this.jump = null
    this.previewJump = null
    this.finishRestoration()
    this.viewport.stopPreserving()
    this.viewport.cancelHistoryPrepend()
    this.cancelOverscroll()
  }

  /** Drop any deferred upward scroll residual when another gesture or view supersedes it. */
  cancelOverscroll(): void {
    this.overscroll = null
  }

  /**
   * Reach an unloaded Turn through the ordinary paging path, skipping the exact reader.
   *
   * This is the recovery a view uses after a region it published failed to place the Turn: the
   * exact path already ran and produced that window, so asking it again would spin on the same
   * answer. The jump itself is the ordinary one, so exhaustion and the single repage still
   * apply.
   * @param item - the rail mark to reach.
   */
  readonly navigateToTurnLegacy = (item: TurnRailItem): void => {
    if (item.anchor.kind !== 'unloaded' || !this.input.isOpen) return
    this.cancel()
    this.viewport.beginPreserving()
    this.reading.pauseFollowing()
    const jump: TurnJump = {
      turn: item.turn,
      seq: item.anchor.seq,
      phase: 'loading',
      landing: 'pending',
      repageHead: null,
    }
    this.jump = jump
    this.onBusyTurn(jump.turn)
    this.request(jump)
  }

  /**
   * Consume the last preview click once the view has checked its binding and epoch.
   * @returns Whether navigation resumed on the confirmed view.
   */
  resumePreviewJump(): boolean {
    const pending = this.previewJump
    if (pending === null || this.input.previewing) return false
    const item = this.input.railItems?.find(mark => mark.turn === pending.turn)
    if (!this.input.isOpen || item === undefined || (item.anchor.kind === 'unloaded' && item.anchor.seq !== pending.seq)) {
      this.cancel()
      return false
    }
    this.navigateToTurn(item)
    return true
  }

  /**
   * Replace the current jump with an explicit turn selection.
   * @param item - loaded anchor or unloaded turn to fetch before landing.
   */
  readonly navigateToTurn = (item: TurnRailItem): void => {
    if (item.anchor.kind === 'loaded') {
      this.cancel()
      const landing = this.viewport.scrollToTurn(item.turn)
      if (landing === null) return
      this.reading.acceptNavigation(landing)
      if (this.input.loadingOlder) this.viewport.beginPreserving(landing.position)
      return
    }
    if (this.input.previewing) {
      this.cancel()
      const pending = { turn: item.turn, seq: item.anchor.seq }
      this.previewJump = pending
      this.onBusyTurn(item.turn)
      const publish = (page?: ChatReadingWindow) => {
        if (this.previewJump !== pending || !this.input.previewing || page === undefined
          || !page.entries.some(entry => entry.event.seq === pending.seq)) return
        if (this.input.onExactWindow?.({ ...page, anchorTurn: item.turn, anchorItem: item })) this.cancel()
      }
      const page = this.input.readRange?.(pending.seq, pending.seq + PAGE_LENGTH, true)
      if (page instanceof Promise) void page.then(publish, () => undefined)
      else publish(page)
      return
    }
    if (!this.input.isOpen) return
    this.cancel()
    this.viewport.beginPreserving()
    this.reading.pauseFollowing()
    const jump: TurnJump = {
      turn: item.turn,
      seq: item.anchor.seq,
      phase: 'loading',
      landing: 'pending',
      repageHead: null,
    }
    this.jump = jump
    this.onBusyTurn(jump.turn)
    // An exact window is tried first: it reaches the target without pulling every
    // offset between the tail and it. Every other outcome pages as before, so an older Host,
    // a cold journal, a missing Turn or a failed read still lands the ordinary way.
    const readWindow = this.input.readWindow
    const target = item.anchor.seq
    if (readWindow === undefined) { this.request(jump); return }
    void readWindow(target).then((window) => {
      if (this.jump !== jump) return
      // A window that does not contain the requested Turn cannot serve this jump.
      if (window === undefined || !window.entries.some(entry => entry.event.seq === target)) {
        this.request(jump)
        return
      }
      // A published region answers the jump. Reconciling would compare the anchor against the
      // live window and page history for a Turn that is already on screen, so the jump ends
      // here and the view owns the landing from its own region.
      // The clicked Turn travels with the window so the region can align that row; the window
      // itself may begin before or after it.
      const published = this.input.onExactWindow?.({ ...window, anchorTurn: jump.turn, anchorItem: item }) === true
      if (!published) { this.request(jump); return }
      this.cancel()
    }, () => {
      if (this.jump === jump) this.request(jump)
    })
  }

  /**
   * Apply one keyboard turn command against the merged rail.
   * A pending jump's target is the base for the next relative command, so
   * consecutive keys reach successive turns and superseded completions stay
   * inert; repeating the pending target does not issue another request.
   * @param rail - merged rail items in ascending turn order.
   * @param activeTurn - reading turn reported by the committed view.
    * @param command - relative or boundary navigation command.
    * @param list - live transcript for checking whether the current prompt has scrolled out of view.
   */
  readonly navigateTurn = (
    rail: readonly TurnRailItem[],
    activeTurn: number | null,
    command: TurnRailCommand,
    list?: HTMLElement | null,
  ): void => {
    const pendingTurn = this.jump?.turn ?? this.previewJump?.turn ?? null
    const item = resolveTurnRailCommand(rail, pendingTurn ?? activeTurn, command, pendingTurn === null ? list : null)
    if (item === undefined || item.turn === pendingTurn) return
    this.navigateToTurn(item)
  }

  /** Request and consume one page, retaining the click until success, exhaustion, or failure. */
  readonly loadEarlier = (): void => {
    if (!this.input.isOpen) return
    if (this.input.historyLoadStatus === 'error' && this.restoration !== null) {
      if (!this.input.loadingOlder) {
        const { durableFirstSeq, firstSeq } = this.input
        this.requestRestoration(this.restoration, durableFirstSeq === undefined ? firstSeq : durableFirstSeq)
      }
      return
    }
    if (this.restoration !== null) return
    this.cancel()
    this.setHistoryIntent('manual')
    this.reading.pauseFollowing()
    if (this.input.historyLoadStatus === 'error') {
      this.historyRequested = true
      this.input.loadOlder()
    } else this.requestHistoryCheck()
  }

  /** Treat upward wheel input without scroll displacement as a single explicit page request. */
  onShortWheel(): void {
    const input = this.input
    if (!input.isOpen || input.liveListVisible === false || !input.hasMore || input.loadingOlder
      || input.historyLoadStatus === 'error' || this.historyIntent !== 'none' || this.historyRequested) return
    this.loadEarlier()
  }

  /**
   * Treat an upward wheel at the outer transcript's top edge as this wheel stream's one explicit
   * page request, starting or joining the manual paging path without replacing a scroll residual.
   */
  onTopWheel(): void {
    const input = this.input
    if (!input.isOpen || input.liveListVisible === false || !input.hasMore
      || input.historyLoadStatus === 'error' || this.restoration !== null || this.jump !== null) return
    this.beginManualPage()
  }

  /**
   * Continue an explicit upward scroll that crossed the top edge: start or join one manual page
   * request and remember the remaining distance for a single post-anchor application.
   * @param upwardPixels - distance the input asked to move beyond the top edge.
   */
  onScrollOverscroll(upwardPixels: number): void {
    if (!Number.isFinite(upwardPixels) || upwardPixels <= 0) return
    const input = this.input
    if (!input.isOpen || input.liveListVisible === false || !input.hasMore
      || input.historyLoadStatus === 'error' || this.restoration !== null || this.jump !== null) {
      this.cancelOverscroll()
      return
    }
    this.beginManualPage()
    this.overscroll = { remaining: upwardPixels, consuming: false }
  }

  private beginManualPage(): void {
    if (this.historyIntent !== 'manual') {
      this.cancel()
      this.setHistoryIntent('manual')
      this.reading.pauseFollowing()
    }
    this.requestHistoryCheck()
  }

  private setHistoryIntent(intent: HistoryIntent): void {
    if (intent === this.historyIntent) return
    this.historyIntent = intent
    this.onHistoryIntent(intent)
  }

  /** Coalesce event-driven checks; waiting never schedules its own next frame. */
  requestHistoryCheck(): void {
    if (!this.input.isOpen || this.input.historyLoadStatus === 'error') return
    if (this.input.liveListVisible === false && this.historyIntent !== 'manual') return
    if (this.historyIntent === 'none' && (this.input.historyLoadStatus !== 'idle'
      || !this.input.hasMore || this.reading.followingTail)) return
    if (this.historyFrame !== null || typeof requestAnimationFrame !== 'function') return
    this.historyFrame = requestAnimationFrame(() => {
      this.historyFrame = null
      this.checkHistory()
    })
  }

  private checkHistory(): void {
    const input = this.input
    if (!input.isOpen || this.jump !== null || this.restoration !== null || this.historyRequested || input.loadingOlder) return
    if (input.historyLoadStatus === 'error' || input.liveListVisible === false && this.historyIntent !== 'manual') return
    if (input.historyLoadStatus === 'pendingConsumption') {
      if (this.historyIntent === 'none') return
      if (this.reading.followingTail && this.historyIntent === 'auto') {
        this.setHistoryIntent('none')
        return
      }
      if (this.historyIntent === 'manual') {
        this.viewport.beginManualPaging()
        this.reading.pauseFollowing()
        this.consumeHistory('preserve')
        return
      }
      const mode = this.viewport.historyConsumption()
      switch (mode) {
        case 'touch':
          this.deferredTouchPage = true
          return
        case 'inner-scroll':
          return
        case 'motion':
        case 'pointer':
        case 'unavailable':
          this.setHistoryIntent('none')
          return
        case 'prepend':
          if (!this.viewport.beginHistoryPrepend() && input.firstSeq !== null) {
            this.setHistoryIntent('none')
            return
          }
          break
        case 'preserve':
        case 'native':
          break
      }
      if (mode === 'preserve') {
        this.viewport.beginPreserving()
        if (!this.viewport.preserving) this.viewport.beginPaging()
        if (!this.viewport.preserving && input.firstSeq !== null) {
          this.setHistoryIntent('none')
          return
        }
        this.reading.pauseFollowing()
      }
      this.consumeHistory(mode)
      return
    }
    if (!input.hasMore || this.historyIntent !== 'manual' && (this.reading.followingTail
      || !this.viewport.confirmHistoryStart())) return
    if (this.historyIntent === 'none') this.setHistoryIntent('auto')
    this.historyRequested = true
    input.loadOlder()
  }

  private consumeHistory(mode: 'native' | 'preserve' | 'prepend'): void {
    this.deferredTouchPage = false
    this.historyRequested = true
    if (this.input.consumeOlder()) {
      if (this.overscroll !== null) this.overscroll.consuming = true
      this.setHistoryIntent('none')
    } else {
      this.historyRequested = false
      this.cancelOverscroll()
      if (mode === 'preserve') this.viewport.stopPreserving()
      if (mode === 'prepend') this.viewport.cancelHistoryPrepend()
    }
  }

  /**
   * Preserve reader ownership across pending history work.
   * @param sample - settled reader movement that can update or interrupt an anchor.
   */
  readerSampled(sample: ReadingSample): void {
    if (sample.movedByReader && this.jump?.landing === 'landed') this.jump.landing = 'interrupted'
    if (sample.followingTail || sample.movedByReader) this.viewport.stopPreserving()
    // Returning to the tail can cancel an automatic request after its page
    // arrived. Only fresh reader movement near the start can reclaim it.
    if (this.deferredTouchPage && sample.movedByReader && !sample.followingTail
      && this.historyIntent === 'none' && this.input.liveListVisible !== false
      && this.viewport.confirmHistoryStart()) this.setHistoryIntent('auto')
  }

  /**
   * Preserve one paging anchor after a commit or a later size change, regardless of head identity.
   * @returns whether the retained anchor handled the layout change.
   */
  contentCommitted(): boolean {
    if (!this.viewport.preserving || this.reading.pending) return false
    if (this.landJump(false)) return true
    const pending = this.overscroll?.consuming === true && this.input.historyLoadStatus !== 'pendingConsumption'
      ? this.overscroll : null
    const landing = this.viewport.preserve(pending?.remaining ?? 0)
    if (pending !== null) {
      this.overscroll = null
      if (landing === null) {
        this.applyUnanchoredOverscroll(pending.remaining)
        return true
      }
    }
    if (landing === null) return false
    this.reading.preservePosition(landing)
    return true
  }

  /**
   * Settle a consumed page's deferred upward scroll once after the history commit, using the
   * retained paging anchor when present and otherwise the outer scrollport directly.
   * @returns whether a deferred residual was settled.
   */
  settleConsumedOverscroll(): boolean {
    const pending = this.overscroll
    if (pending === null || !pending.consuming || this.reading.pending
      || this.input.historyLoadStatus === 'pendingConsumption') return false
    this.overscroll = null
    if (this.viewport.preserving) {
      const landing = this.viewport.preserve(pending.remaining)
      if (landing !== null) {
        this.reading.preservePosition(landing)
        return true
      }
    }
    this.applyUnanchoredOverscroll(pending.remaining)
    return true
  }

  private applyUnanchoredOverscroll(remaining: number): void {
    const landing = this.viewport.applyScrollResidual(remaining)
    if (landing === null) return
    this.reading.preservePosition(landing)
    this.reading.refreshActiveTurn()
  }

  /**
   * Start restoration without replacing the saved position if an older page is required.
   * @param position - last known position of the reader.
   */
  restorePosition(position: ChatScrollPosition): void {
    if (position.seq === undefined) return
    this.cancel()
    this.restoration = { position, seq: position.seq }
    this.reading.waitForPosition()
    this.reconcileRestoration()
  }

  /** Relinquish a pending automatic landing on new reader input. */
  cancelRestoration(): void {
    if (this.restoration === null) return
    this.finishRestoration()
    this.cancelFrame()
  }

  private reconcileRestoration(): void {
    const restoration = this.restoration
    if (restoration === null || this.reading.pending) return
    this.tryRestore(restoration)
    // A cached position already visible in the live list needs no extra render on confirmation.
    if (!this.waitingForRestore && this.restoration === restoration
      && (this.input.isOpen || restoration.position.historyPage !== undefined)) {
      this.waitingForRestore = true
      this.onRestoring(true)
    }
  }

  private tryRestore(restoration: NonNullable<ChatNavigation['restoration']>): void {
    const { position, seq } = restoration
    const { isOpen, hasMore, loadingOlder, historyLoadStatus, firstSeq, durableFirstSeq } = this.input
    const head = durableFirstSeq === undefined ? firstSeq : durableFirstSeq
    const missingPrefix = hasMore && (head === null || head > seq)
    if (missingPrefix && this.input.restoreWindow !== undefined) {
      if (restoration.exact === 'pending') return
      if (restoration.exact === undefined) {
        const page = this.input.restoreWindow(position, !isOpen)
        if (page instanceof Promise) {
          restoration.exact = 'pending'
          const finish = (window?: ChatReadingWindow) => {
            if (this.restoration !== restoration) return
            if (window !== undefined && this.input.onExactWindow?.(window)) this.finishRestoration()
            else {
              if (isOpen) restoration.exact = 'miss'
              else delete restoration.exact
              if (this.input.isOpen) this.reconcileRestoration()
            }
          }
          void page.then(finish, () => { finish() })
          return
        }
        if (page !== undefined && this.input.onExactWindow?.(page)) {
          this.finishRestoration()
          return
        }
        if (!isOpen) return
        restoration.exact = 'miss'
      }
    }
    const landing = missingPrefix ? null : this.viewport.restoreDurable(position, isOpen)
    if (landing === 'revealing') {
      if (this.settleFrame === null && typeof requestAnimationFrame === 'function') {
        this.settleFrame = requestAnimationFrame(() => {
          this.settleFrame = null
          if (this.restoration === restoration) this.reconcileRestoration()
        })
      }
      return
    }
    if (landing !== null) {
      if (isOpen) {
        this.finishRestoration()
        this.reading.preservePosition(landing, true)
      }
      this.reading.refreshActiveTurn()
      return
    }
    if (!isOpen) return
    if (!missingPrefix) {
      this.finishRestoration()
      this.reading.followTail()
      return
    }
    if (loadingOlder || historyLoadStatus === 'error' || restoration.requestedHead === head) return
    this.requestRestoration(restoration, head)
  }

  private requestRestoration(restoration: NonNullable<ChatNavigation['restoration']>, head: number | null): void {
    restoration.requestedHead = head
    // loadThrough may consume a prepared page synchronously. The next committed window owns the landing.
    void this.input.loadThrough(SessionSeq(restoration.seq)).catch(() => {
      // Session paging owns the error state; keep the original anchor available for retry.
    })
  }

  /** Land, retry, or complete the current jump against the committed window. */
  reconcile(): void {
    this.reconcileRestoration()
    this.settleConsumedOverscroll()
    const jump = this.jump
    if (jump === null || this.reading.pending) return
    if (jump.phase === 'loading') {
      if (jump.landing === 'pending') this.landJump(false)
      return
    }
    if (this.input.loadingOlder) return
    if (this.landJump(true)) return
    const uncovered = this.input.firstSeq === null || this.input.firstSeq > jump.seq
    if (uncovered && this.input.hasMore && jump.repageHead !== this.input.firstSeq) {
      jump.repageHead = this.input.firstSeq
      this.viewport.beginPreserving()
      this.request(jump)
      return
    }
    const fallback = this.viewport.scrollToTurnAtOrAfter(jump.turn)
    this.cancel()
    if (fallback !== null) this.reading.acceptNavigation(fallback)
  }

  private landJump(settle: boolean): boolean {
    const jump = this.jump
    if (jump === null) return false
    if (jump.landing === 'interrupted') {
      if (settle) { this.cancel(); return true }
      return false
    }
    const landing = this.viewport.scrollToTurn(jump.turn)
    if (landing === null) return false
    this.reading.acceptNavigation(landing)
    if (settle) this.cancel()
    else {
      this.viewport.beginPreserving(landing.position)
      jump.landing = 'landed'
    }
    return true
  }

  private request(jump: TurnJump): void {
    jump.phase = 'loading'
    const settled = (): void => {
      if (this.jump !== jump) return
      jump.phase = 'settled'
      this.cancelFrame()
      if (typeof requestAnimationFrame !== 'function') this.reconcile()
      else this.settleFrame = requestAnimationFrame(() => {
        this.settleFrame = null
        if (this.jump === jump) this.reconcile()
      })
    }
    void this.input.loadThrough(jump.seq).then(settled, settled)
  }

  private cancelFrame(): void {
    if (this.settleFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.settleFrame)
    this.settleFrame = null
  }
}

/**
 * Retain one navigation owner for the component's lifetime.
 * @param viewport - turn-aware DOM operations.
 * @param reading - reading and follow policy receiving navigation landings.
 * @param input - committed history state and load operations.
 * @returns the navigation owner and its visible busy turn.
 */
export function useChatNavigation(
  viewport: ChatViewport, reading: ChatReading, input: ChatNavigationInput,
): { navigation: ChatNavigation; busyTurn: number | null; restoring: boolean; historyPending: boolean; historyProcessing: boolean } {
  const [busyTurn, setBusyTurn] = useState<number | null>(null)
  const [historyIntent, setHistoryIntent] = useState<HistoryIntent>('none')
  const [restoring, setRestoring] = useState(false)
  const [navigation] = useState(() => new ChatNavigation(viewport, reading, input, setBusyTurn, setHistoryIntent, setRestoring))
  useLayoutEffect(() => { navigation.setInput(input) }, [navigation, input])
  useLayoutEffect(() => () => { navigation.dispose() }, [navigation])
  return { navigation, busyTurn, restoring, historyPending: historyIntent === 'manual', historyProcessing: historyIntent !== 'none' }
}
