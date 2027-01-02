/** Turn-aware DOM scrolling and geometry, without history-loading or follow policy. */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ChatScrollPosition } from '../contract/slots.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { createFlowMotion, type InputFoldBox, type InputFoldDriver } from './flow-motion.ts'
import { revealHidden, VIRTUAL_FLOW, VIRTUAL_SCROLL, type VirtualColumn } from './virtual-flow.ts'
import { scrollMetrics, ScrollFollow, type ViewportMetrics } from './use-scroll-follow.ts'
export type { ViewportMetrics } from './use-scroll-follow.ts'

/** Scroll geometry attributed against the last acknowledged position. */
export interface ViewportScroll {
  readonly metrics: ViewportMetrics
  readonly movedByReader: boolean
}

/** Actual clamped scroll result, including any known semantic anchor and turn. */
export interface ViewportLanding {
  readonly metrics: ViewportMetrics
  readonly position: ChatScrollPosition | null
  readonly turn: number | null
}

interface ViewportEvents {
  scroll: (event: ViewportScroll) => void
  scrollEnd: (outer: boolean) => void
  innerScroll?: (capture: () => ChatScrollPosition | null) => void
  beforeDetach?: () => void
  /** Report a measured alignment after the requested virtual row mounts. */
  navigationLanding?: (landing: ViewportLanding) => void
  resize: () => void
  interact: () => void
  /**
   * Any reading gesture, before paging ownership is consulted.
   * @param upward - whether the gesture continues upward and keeps a deferred scroll residual.
   */
  intent?: (upward?: boolean) => void
  shortWheel?: () => void
  /** Fresh upward wheel input while the outer transcript already rests at its top edge. */
  topWheel?: () => void
  /** Upward scroll distance carried past the top edge by a scroll-intent event. */
  overscroll?: (upwardPixels: number) => void
  /** Recheck a prepared history page after an input or transition settles. */
  history?: () => void
}

interface ViewportElements {
  readonly list: HTMLElement
  readonly column: VirtualColumn
  readonly scroller: HTMLElement
  readonly composer: HTMLElement | null
  /** Room below closing rows, retained until scrolling or content growth makes it unnecessary. */
  readonly spacer: HTMLElement | null
}

/** Reading policy that fold batches consult and report tail landings to. */
export interface FoldReader {
  /** Follow intent at batch start selects the tail landing; tail landings commit it. */
  readonly follow: ScrollFollow
  /** @param landing - the actual geometry after a batch landed at the tail. */
  readonly landedAtTail: (landing: ViewportLanding) => void
  /** @returns whether reader movement awaits sampling; until then follow intent is undecided. */
  readonly pending: () => boolean
}

/** A top-level row a closing shrink may keep still, measured before the rows close. */
interface ShrinkAnchor {
  readonly element: HTMLElement
  /** Distance from the row's top to the end of the content last painted. */
  readonly fromEnd: number
}

/** Layout measured at the first instant hide of a commit; only the size observation of that frame uses it. */
interface ClosingLayout {
  /** The first visible row, then the rows above it within one scrollport. */
  readonly rows: readonly ShrinkAnchor[]
  /** Content height without fold room when the rows were measured. */
  readonly content: number
}

interface PagingPosition {
  readonly row: HTMLElement
  readonly position: ChatScrollPosition
  readonly group: { readonly body: HTMLElement; readonly content: HTMLElement; readonly top: number } | null
}

const VISIBLE_DURABLE_ROWS = '[data-chat-anchor-key][data-chat-reading-seq]:not(:empty):not([hidden]):not([hidden] *)'

function readingSeq(row: HTMLElement): number | undefined {
  const seq = row.dataset.chatReadingSeq
  return seq === undefined ? undefined : Number(seq)
}

const READING_INTENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown', 'beforematch', 'dsh:conversation-scroll-intent'] as const
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])
/** Consecutive wheel events closer than this belong to one gesture, including inertial tails. */
const WHEEL_GESTURE_GAP_MS = 120

function scrollOverscrollOf(event: Event): number | undefined {
  if (!('detail' in event)) return undefined
  const detail: unknown = (event as CustomEvent).detail
  if (typeof detail !== 'object' || detail === null || !('upwardOverscroll' in detail)) return undefined
  const upward: unknown = detail.upwardOverscroll
  return typeof upward === 'number' && Number.isFinite(upward) && upward > 0 ? upward : undefined
}

/** Owns one Chat scrollport's DOM operations, event listeners, and size observer. */
export class ChatViewport {
  private elements: ViewportElements | null = null
  private observer: ResizeObserver | null = null
  private events: ViewportEvents | null = null
  private turns: ReturnType<ChatSnapshot['navigation']['items']> = []
  private observation: { top: number; landing: ViewportLanding | null } = { top: 0, landing: null }
  private paging: PagingPosition | null = null
  private historyPrepend: PagingPosition | null = null
  private reader: FoldReader | null = null
  private historyEdge: HTMLElement | null = null
  private historyHeight = 0
  private historyScrolling = new Set<EventTarget>()
  private innerIntent: HTMLElement | null = null
  private historyPointer = false
  private historyTouch = false
  /** Current wheel stream, its vertical direction, and whether it already requested one page. */
  private wheelGesture: { time: number; direction: number; triggered: boolean } | null = null
  /** Rows measured before an instant close; see {@link ChatViewport.keepAboveClosing}. */
  private closing: ClosingLayout | null = null
  /** Discards a closing measurement that no size observation consumed by the end of its frame. */
  private closingFrame: number | null = null
  /** Content height without fold room at the latest size observation: the content that frame painted. */
  private settledContent = 0
  /** The pending or running fold batch lands at the tail. */
  private tailRequested = false
  /** The tail request came from the reader's own input rather than from a content change. */
  private tailInput = false
  private composerClamp: { top: number; frame: number } | undefined
  /** Switches the running batch to a tail landing; null while no batch runs. */
  private retarget: (() => void) | null = null
  /** Transition state and row callbacks owned by this viewport's attachment. */
  readonly motion = createFlowMotion(
    () => this.foldDriver(),
    (active) => {
      if (this.elements !== null) this.elements.scroller.style.overflowAnchor = active ? 'none' : ''
    },
    (element) => { this.measureClosing(element) },
  )

  /**
   * Bind to the containing scrollport and observe content and viewport sizes.
   * @param list - Chat root inside an optional shared conversation scrollport.
   * @param column - ordered outer Node/Group boxes; its size changes invalidate cached landings.
   */
  attach(list: HTMLElement, column: HTMLElement): void {
    this.detach()
    const scroller = list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
    const composer = scroller.querySelector<HTMLElement>('[data-composer-seat]')
    const spacer = list.querySelector<HTMLElement>('[data-chat-turn-spacer]')
    const elements: ViewportElements = { list, column, scroller, composer, spacer }
    this.elements = elements
    elements.column[VIRTUAL_SCROLL] = {
      settled: () => {
        // The release may have targeted a recycled row outside the document.
        this.historyTouch = false
        this.events?.history?.()
      },
      adjust: (delta, previousTop) => {
        if (this.paging || this.historyPrepend || this.motion.inputActive() || this.reader?.follow.animating) return
        if (previousTop !== undefined) {
          // The gesture captured its position before releasing temporary room.
          // Use that origin even if WebKit has already clamped the scrollport.
          scroller.scrollTop = previousTop + delta
          this.observation.top += scroller.scrollTop - previousTop
          return
        }
        const top = scroller.scrollTop
        const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        // Only discount a shrink if the browser actually clamped us to the new floor.
        // Away from it the reader's displacement may still be awaiting its first sample.
        const observed = top < floor - 0.5 ? this.observation.top : Math.min(this.observation.top, floor)
        if (this.observation.landing?.position === null && Math.abs(top - observed) < 1) {
          scroller.scrollTop = floor
          this.observation.top = scroller.scrollTop
          return
        }
        scroller.scrollTop = top + delta + this.observation.top - observed
        this.observation.top = observed
        // Preserve any reader displacement which has not yet been sampled.
        this.observation.top += scroller.scrollTop - top
      },
      found: (row) => {
        // A search is reader input. Sample it before the newly mounted rows resize.
        scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24
        const scroll = this.readScroll()
        if (scroll !== null) this.events?.scroll(scroll)
      },
    }
    if (spacer !== null) spacer.style.height = ''
    scroller.addEventListener('scroll', this.onHistoryScroll, { passive: true, capture: true })
    scroller.addEventListener('pointerdown', this.onHistoryPointerDown, { passive: true, capture: true })
    scroller.addEventListener('touchstart', this.onHistoryTouch, { passive: true, capture: true })
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'transitionend', 'transitioncancel']) {
      scroller.ownerDocument.addEventListener(type, this.onHistoryRelease, true)
    }
    scroller.addEventListener('scroll', this.onScroll, { passive: true })
    scroller.addEventListener('scrollend', this.onScrollEnd, { passive: true, capture: true })
    for (const type of READING_INTENTS) scroller.addEventListener(type, this.onIntent, { passive: true, capture: true })
    scroller.addEventListener('wheel', this.onWheel, { passive: true })
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver((entries) => {
        if (this.elements !== elements) return
        // Read while layout is still clean, before this callback writes room or scroll positions. Those writes
        // leave the content height unchanged, so it is also the content this frame paints.
        if (entries.some(entry => entry.target === elements.scroller)) this.historyHeight = elements.scroller.clientHeight
        const content = scroller.scrollHeight - this.spacerHeight()
        // Clearing the composer can deliver a clamped scroll event before this
        // resize and the input echo. Retain the previous floor for one frame.
        if (composer && entries.some(entry => entry.target === composer) && this.settledContent > content
          && this.observation.landing?.position === null && this.observation.top >= scroller.scrollTop
          && !this.composerClamp && typeof requestAnimationFrame === 'function') {
          this.composerClamp = {
            top: scroller.scrollTop + this.settledContent - content,
            frame: requestAnimationFrame(() => { this.composerClamp = undefined }),
          }
        }
        this.settledContent = content
        this.keepAboveClosing()
        this.reclaimBelow()
        this.invalidate()
        this.pruneHistoryScrolling()
        if (!elements.column[VIRTUAL_FLOW]?.revealing) this.events?.resize()
      })
      this.observer.observe(column)
      this.observer.observe(scroller)
      if (composer !== null) this.observer.observe(composer)
    }
  }

  /** Disconnect DOM resources and clear observations for the detached view. */
  detach(): void {
    if (this.elements !== null) {
      this.events?.beforeDetach?.()
      this.elements.column[VIRTUAL_SCROLL] = undefined
    }
    if (this.composerClamp) cancelAnimationFrame(this.composerClamp.frame)
    this.composerClamp = undefined
    this.historyPrepend = null
    this.stopPreserving()
    this.motion.clear()
    if (this.elements !== null) this.elements.scroller.style.overflowAnchor = ''
    this.dropClosing()
    const scroller = this.elements?.scroller
    scroller?.removeEventListener('scroll', this.onHistoryScroll, true)
    scroller?.removeEventListener('wheel', this.onWheel)
    scroller?.removeEventListener('pointerdown', this.onHistoryPointerDown, true)
    scroller?.removeEventListener('touchstart', this.onHistoryTouch, true)
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'transitionend', 'transitioncancel']) {
      scroller?.ownerDocument.removeEventListener(type, this.onHistoryRelease, true)
    }
    this.historyHeight = 0
    this.historyScrolling.clear()
    this.innerIntent = null
    this.historyPointer = false
    this.historyTouch = false
    this.wheelGesture = null
    this.elements?.scroller.removeEventListener('scroll', this.onScroll)
    this.elements?.scroller.removeEventListener('scrollend', this.onScrollEnd, true)
    for (const type of READING_INTENTS) this.elements?.scroller.removeEventListener(type, this.onIntent, true)
    this.observer?.disconnect()
    this.observer = null
    this.elements = null
    this.events = null
    this.tailRequested = false
    this.tailInput = false
    this.retarget = null
    this.turns = []
    this.observation = { top: 0, landing: null }
  }

  /**
   * Connect business policy without changing DOM listener ownership.
   * @param events - business handlers for scroll and layout changes.
   * @returns a disposer that disconnects only these handlers.
   */
  connect(events: ViewportEvents): () => void {
    this.events = events
    return () => { if (this.events === events) this.events = null }
  }

  /**
   * Adopt the loaded turn anchors without querying the DOM.
   * @param turns - ordered loaded turns from the committed Chat snapshot.
   */
  updateTurns(turns: ReturnType<ChatSnapshot['navigation']['items']>): void {
    this.turns = turns
  }

  /**
   * Resolve the tail from the committed turn index.
   * @returns the latest loaded turn, or null for an empty window.
   */
  get latestTurn(): number | null {
    return this.turns.at(-1)?.turn ?? null
  }

  /** Discard geometry-dependent landing knowledge while retaining scroll attribution. */
  invalidate(): void {
    this.observation.landing = null
  }

  private spacerHeight(): number {
    const spacer = this.elements?.spacer
    return spacer == null ? 0 : Number.parseFloat(spacer.style.height) || 0
  }

  private setSpacer(height: number): void {
    const spacer = this.elements?.spacer
    if (spacer == null) return
    const next = height <= 0 ? '' : `${Math.ceil(height)}px`
    if (spacer.style.height !== next) spacer.style.height = next
  }

  /**
   * Connect the reading policy that fold batches consult.
   * @param reader - follow intent and the tail-landing commit.
   * @returns a disposer that disconnects only this reader.
   */
  bindReader(reader: FoldReader): () => void {
    this.reader = reader
    return () => { if (this.reader === reader) this.reader = null }
  }

  /**
   * Land the pending or running fold batch at the tail instead of starting a separate scroll.
   * @param follow - follow controller whose native animation yields to the batch.
   * @param input - whether the reader's own input requests the landing; a content change, such as a Turn
   * ending, requests it in place of the immediate follow.
   * @returns whether a fold owns the tail movement.
   */
  followInputFold(follow: ScrollFollow, input: boolean): boolean {
    // Rows still closing on CSS transitions after a batch have no batch to consume the request.
    if (this.elements === null || this.reader === null || !this.motion.inputActive()) return false
    this.interruptFollow(follow)
    this.tailRequested = true
    this.tailInput ||= input
    this.retarget?.()
    return true
  }

  /**
   * Drive one fold batch on its frame clock. A tail landing ends at the floor, never above the reader's
   * compensated position; a reader landing keeps the visible content still. Both install only the room
   * the landing lacks.
   * @returns the batch driver, or null while detached or without a reading policy.
   */
  private foldDriver(): InputFoldDriver | null {
    const elements = this.elements
    const reader = this.reader
    if (elements === null || reader === null) return null
    const { follow } = reader
    let tail = false
    let start = 0
    let base = 0
    let target = 0
    let removed = 0
    let growth = 0
    let initialHeight = 0
    let finalRoom = 0
    let previousColumnHeight = 0
    let previousProgress = 0
    let segmentProgress = 0
    let segmentTop = 0
    let written = 0
    const closing: InputFoldBox[] = []
    const travelling = new Set<HTMLElement>()
    // A visible row outside the batch measures spacing that snaps when the batch starts and ends.
    let reference: HTMLElement | null = null
    let referenceTop = 0
    let viewportTop = 0
    const screenTop = (element: HTMLElement): number => element.getBoundingClientRect().top - viewportTop
    const aim = (): void => {
      const finalHeight = initialHeight - removed + growth
      const height = elements.scroller.clientHeight
      target = tail ? Math.max(base, finalHeight - height, 0) : base
      finalRoom = target === 0 ? 0 : Math.max(0, target + height - finalHeight)
    }
    const restart = (): void => {
      segmentTop = elements.scroller.scrollTop
      segmentProgress = previousProgress
    }
    const automatic = (cancelled: boolean): boolean => !(cancelled && tail)
    const position = (progress: number, cancelled: boolean): number => {
      if (!automatic(cancelled)) return elements.scroller.scrollTop
      const remaining = segmentProgress === 1 ? 1 : (progress - segmentProgress) / (1 - segmentProgress)
      return segmentTop + (target - segmentTop) * remaining
    }
    const room = (top: number, progress: number, cancelled: boolean): number => Math.max(
      automatic(cancelled) ? finalRoom : 0,
      top + elements.scroller.clientHeight - (initialHeight + (growth - removed) * progress),
    )
    return {
      begin: (boxes) => {
        // Own input lands at the tail; otherwise an unsampled reading movement outranks follow intent.
        tail = this.tailRequested || (follow.active && !reader.pending())
        const input = this.tailInput
        this.tailRequested = false
        this.tailInput = false
        viewportTop = elements.scroller.getBoundingClientRect().top
        const priorTop = this.composerClamp?.top
        if (priorTop !== undefined && input && follow.active && !reader.pending() && !follow.animating
          && this.observation.landing?.position === null && priorTop > elements.scroller.scrollTop) {
          elements.scroller.scrollTop = priorTop
        }
        start = elements.scroller.scrollTop
        // Clearing the composer can clamp the scrollport before this input adds its rows.
        // A delayed scroll from that clamp belongs to the fold, even before its first frame.
        if (tail && input) this.observation = { top: start, landing: null }
        const originalRoom = this.spacerHeight()
        initialHeight = Math.max(elements.column.offsetHeight, elements.scroller.scrollHeight - originalRoom)
        if (tail && !input) {
          // The batch replaces the immediate follow of a reader pinned to the tail, following content that
          // overflows with no fold room: content that grew outside the batch since that paint, such as a Turn's
          // duration control, is taken before the first frame as following takes streaming growth, so the
          // batch only animates its own rows.
          const pinned = originalRoom === 0 && this.settledContent > elements.scroller.clientHeight
            && follow.active && !reader.pending() && !follow.animating
          const external = elements.scroller.scrollHeight - originalRoom - this.settledContent
          if (external > 0.5 && pinned) {
            elements.scroller.scrollTop = start + external
            start = elements.scroller.scrollTop
            this.observation = { top: start, landing: null }
          }
        }
        let above = 0
        const below: HTMLElement[] = []
        for (const box of boxes) {
          const amount = box.height + box.marginTop
          const top = box.element.getBoundingClientRect().top - box.marginTop
          if (box.closing) {
            removed += amount
            above += Math.max(0, Math.min(amount, viewportTop - top))
            if (top >= viewportTop) below.push(box.element)
            closing.push(box)
          } else {
            growth += amount
            if (top < viewportTop) above -= amount
          }
        }
        if (!tail) reference = this.readingReference()
        const referenceBefore = reference === null ? 0 : screenTop(reference)
        elements.column.dataset.inputFold = ''
        if (reference !== null) {
          referenceTop = screenTop(reference)
          above -= referenceTop - referenceBefore
        }
        base = Math.max(0, start - above)
        segmentTop = start
        written = start
        previousColumnHeight = elements.column.offsetHeight
        aim()
        // This reserve only prevents an intermediate clamp; the final frame installs the exact deficit.
        this.setSpacer(Math.max(originalRoom, finalRoom, removed))
        if (tail) follow.setFollowing(true)
        // A newer tail request also takes over a batch whose target a reading gesture cancelled.
        this.retarget = () => {
          tail = true
          follow.setFollowing(true)
          this.motion.resumeInput()
          aim()
          restart()
          if (target <= segmentTop) return
          for (const box of closing) {
            // A box fading in place carries a visual translate; its layout position excludes it.
            const shift = Number.parseFloat(box.element.style.translate.split(' ')[1] ?? '') || 0
            if (box.element.getBoundingClientRect().top - shift - box.marginTop >= viewportTop) travelling.add(box.element)
          }
        }
        // Scrolling forward past closing rows shows them shrinking; faded rows would leave their space empty.
        if (tail && target > start) for (const element of below) travelling.add(element)
        return travelling
      },
      prepare: (progress, cancelled) => {
        if (this.elements !== elements) return
        if (!tail) {
          // Reader scrolling between frames moves the reading position the batch keeps still.
          const drift = elements.scroller.scrollTop - written
          if (Math.abs(drift) > 0.5) {
            base = Math.max(0, base + drift)
            segmentTop += drift
            // The reference moves on screen with the reader's scroll; only layout changes are corrected.
            referenceTop -= drift
            aim()
          }
        }
        const added = elements.column.offsetHeight - previousColumnHeight
        if (added !== 0) {
          initialHeight += added
          aim()
          restart()
        }
        const top = position(progress, cancelled)
        // Growing the room before shrinking boxes avoids a native clamp between writes.
        this.setSpacer(Math.max(this.spacerHeight(), room(top, progress, cancelled)))
      },
      frame: (progress, cancelled) => {
        if (this.elements !== elements) return 0
        const top = position(progress, cancelled)
        elements.scroller.scrollTop = top
        this.setSpacer(room(top, progress, cancelled))
        written = elements.scroller.scrollTop
        // Earlier frames keep the reference still; only its final position is compared at finish.
        if (reference !== null && progress === 1) referenceTop = screenTop(reference)
        if (automatic(cancelled)) this.observation = { top: written, landing: null }
        previousColumnHeight = elements.column.offsetHeight
        previousProgress = progress
        return written - start
      },
      finish: (cancelled) => {
        this.retarget = null
        this.tailRequested = false
        this.tailInput = false
        if (this.elements !== elements) return
        // Commit the final sibling margins while their fold transition override still applies.
        void elements.column.offsetHeight
        delete elements.column.dataset.inputFold
        if (!tail || cancelled) {
          if (!tail && reference?.isConnected === true && reference.closest('[hidden]') === null) {
            // Committing the hidden rows settles their neighbours' spacing; keep the reference still.
            const shift = screenTop(reference) - referenceTop
            if (Math.abs(shift) > 0.5) {
              const top = elements.scroller.scrollTop + shift
              const content = elements.scroller.scrollHeight - this.spacerHeight()
              this.setSpacer(Math.max(this.spacerHeight(), top + elements.scroller.clientHeight - content))
              elements.scroller.scrollTop = top
            }
          }
          const metrics = scrollMetrics(elements.scroller)
          const height = elements.scroller.scrollHeight - this.spacerHeight()
          this.setSpacer(metrics.top === 0 ? 0 : Math.max(0, metrics.top + metrics.height - height))
          if (tail) this.invalidate()
          else this.observation = { top: elements.scroller.scrollTop, landing: null }
          return
        }
        // The estimate can differ from the committed layout, for example settled sibling spacing.
        // Land on the actual content: never above the target, and at the real floor when content reaches past it.
        const content = elements.scroller.scrollHeight - this.spacerHeight()
        const clientHeight = elements.scroller.clientHeight
        const top = Math.max(target, content - clientHeight, 0)
        this.setSpacer(top === 0 ? 0 : Math.max(0, top + clientHeight - content))
        elements.scroller.scrollTop = top
        const metrics = scrollMetrics(elements.scroller)
        const landing = { metrics, position: null, turn: this.latestTurn }
        this.observation = { top: metrics.top, landing }
        reader.landedAtTail(landing)
      },
    }
  }

  /**
   * Find the first visible top-level row at or below the scrollport top that holds no batch box.
   * Binary search over the ordered top-level rows reads O(log n) boxes.
   * @returns the reference row, or null when every visible row folds.
   */
  private readingReference(): HTMLElement | null {
    const elements = this.elements
    if (elements === null) return null
    const viewport = elements.scroller.getBoundingClientRect()
    // Slot anchors use display:contents: their children are the top-level rows.
    const rows = (elements.column.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? elements.column).children
    let low = 0
    let high = rows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if ((rows[middle] as Element).getBoundingClientRect().bottom > viewport.top) high = middle
      else low = middle + 1
    }
    for (let index = low; index < rows.length; index++) {
      const row = rows[index] as HTMLElement
      if (row.hasAttribute('hidden')) continue
      const rect = row.getBoundingClientRect()
      if (rect.top >= viewport.bottom) return null
      if (rect.height === 0 || rect.bottom <= viewport.top) continue
      if (row.hasAttribute('data-chat-motion') || row.querySelector('[data-chat-motion]') !== null) continue
      return row
    }
    return null
  }

  /**
   * Measure, before the first row of a commit closes at once, the rows a following reader's shrink keeps
   * still: the first row visible in the last painted layout, the rows after it that were on screen, and the
   * rows above it within one scrollport.
   * Rows above the closing rows keep their painted screen positions, which the commit did not move; the same
   * commit can add rows between them and the closing rows, as a Turn's duration control does, so rows from
   * the closing rows on are placed against the current end. Reads happen only when rows close, never on the
   * following path's size observations. A measurement the same frame's size observation does not use is
   * discarded after that frame.
   * @param element - the first row of this commit to close.
   */
  private measureClosing(element: HTMLElement): void {
    const elements = this.elements
    const reader = this.reader
    if (elements === null || reader === null || this.closing !== null || !element.isConnected) return
    if (!reader.follow.active || reader.follow.animating || reader.pending()) return
    if (this.paging !== null || this.motion.foldActive() || this.motion.inputActive()) return
    const scroller = elements.scroller
    const scrollHeight = scroller.scrollHeight
    const height = scroller.clientHeight
    // The commit has not moved the scroll position, so it is the painted one, within the follow threshold too.
    const painted = scroller.scrollTop + height
    const origin = scroller.getBoundingClientRect().top - scroller.scrollTop
    const rows = (elements.column.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? elements.column).children
    // End is the content end each row is placed against: painted for rows above the closing rows.
    const end = (row: Element): number => row !== element && !row.contains(element)
      && (element.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_PRECEDING) !== 0 ? painted : scrollHeight
    const screen = (row: Element, offset: number): number => offset - origin - (end(row) - height)
    let low = 0
    let high = rows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      const row = rows[middle] as Element
      if (screen(row, row.getBoundingClientRect().bottom) > 0) high = middle
      else low = middle + 1
    }
    let first = -1
    for (let index = low; index < rows.length && first < 0; index++) {
      const row = rows[index] as HTMLElement
      const rect = row.getBoundingClientRect()
      if (screen(row, rect.top) >= height) break
      if (rect.height > 0 && !row.hasAttribute('hidden')) first = index
    }
    if (first < 0) return
    const anchors: ShrinkAnchor[] = []
    const add = (row: HTMLElement, rect: DOMRect): void => {
      if (rect.height > 0 && !row.hasAttribute('hidden')) anchors.push({ element: row, fromEnd: end(row) - (rect.top - origin) })
    }
    add(rows[first] as HTMLElement, (rows[first] as HTMLElement).getBoundingClientRect())
    // When the first visible row closes, the reader's eyes are on the rows that follow it on screen.
    for (let index = first + 1; index < rows.length; index++) {
      const row = rows[index] as HTMLElement
      const rect = row.getBoundingClientRect()
      if (screen(row, rect.top) >= height) break
      add(row, rect)
    }
    for (let index = first - 1; index >= 0; index--) {
      const row = rows[index] as HTMLElement
      const rect = row.getBoundingClientRect()
      if (screen(row, rect.bottom) <= -height) break
      add(row, rect)
    }
    this.closing = { rows: anchors, content: scrollHeight - this.spacerHeight() }
    if (typeof requestAnimationFrame === 'function') {
      // This frame's size observation runs before the second callback; nothing later may use the measurement.
      this.closingFrame = requestAnimationFrame(() => {
        this.closingFrame = requestAnimationFrame(() => {
          this.closingFrame = null
          this.closing = null
        })
      })
    }
  }

  private dropClosing(): void {
    this.closing = null
    if (this.closingFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.closingFrame)
    this.closingFrame = null
  }

  /**
   * Keep a following reader's content still after rows closed at once, for example work details at Turn
   * completion: the first visible row keeps its screen position, or, when it closed, the first surviving row
   * that followed it on screen, else the nearest surviving row above it. Room below fills the gap, at most half
   * the scrollport; beyond that the content end stops at the scrollport's middle. Called from the size
   * observation, after layout and before paint; only the observation of the frame that closed the rows uses
   * the measurement, and only while the reader still follows the tail with no fold batch, native animation,
   * unsampled movement, or paging writing positions.
   */
  private keepAboveClosing(): void {
    const closing = this.closing
    const elements = this.elements
    const reader = this.reader
    if (closing === null) return
    this.dropClosing()
    if (elements === null || reader === null || !reader.follow.active || reader.follow.animating || reader.pending()) return
    if (this.paging !== null || this.motion.foldActive() || this.motion.inputActive()) return
    const scroller = elements.scroller
    const content = scroller.scrollHeight - this.spacerHeight()
    // Growth in the same commit can outweigh the closed rows; nothing then shrank to compensate.
    if (content >= closing.content - 0.5) return
    const height = scroller.clientHeight
    const origin = scroller.getBoundingClientRect().top - scroller.scrollTop
    const cap = height / 2
    let top = content + cap - height
    for (const row of closing.rows) {
      if (!row.element.isConnected || row.element.closest('[hidden]') !== null) continue
      const rect = row.element.getBoundingClientRect()
      if (rect.height === 0) continue
      top = rect.top - origin - (height - row.fromEnd)
      break
    }
    if (top + height - content > cap) top = content + cap - height
    top = Math.max(0, top)
    this.setSpacer(top === 0 ? 0 : Math.max(0, top + height - content))
    if (scroller.scrollTop !== top) scroller.scrollTop = top
    const metrics = scrollMetrics(scroller)
    this.observation = { top: metrics.top, landing: { metrics, position: null, turn: this.latestTurn } }
  }

  /** Clear fold reservations after a display-mode change, allowing the scroll range to shrink. */
  resetBelow(): void {
    this.dropClosing()
    this.setSpacer(0)
    this.invalidate()
  }

  /**
   * Give reserved room back after acknowledged scrolling or content growth without clamping the reader.
   * Holds still during folds and unsampled movement; following includes the room that remains.
   */
  reclaimBelow(): void {
    const elements = this.elements
    if (elements === null || elements.spacer === null) return
    const current = this.spacerHeight()
    if (current === 0 || this.motion.foldActive()) return
    const scroll = this.readScroll()
    // Trimming the range before sampling could misclassify a reader's move as a layout clamp.
    if (scroll === null || scroll.movedByReader) return
    const floorWithoutSpacer = scroll.metrics.floor - current
    this.setSpacer(Math.min(current, Math.max(0, scroll.metrics.top - floorWithoutSpacer)))
  }

  /**
   * Stop an outstanding native follow animation at its current position before a reading gesture.
   * @param follow - follow controller bound to this scrollport.
   */
  interruptFollow(follow: ScrollFollow): void {
    if (!follow.animating) return
    const metrics = this.metrics()
    if (metrics === null || this.elements === null) return
    follow.interrupt(this.elements.scroller, metrics)
    this.observation = { top: metrics.top, landing: null }
  }

  /**
   * Accept a sampled reader position without retaining a known landing.
   * @param metrics - settled reader position used as the next attribution baseline.
   */
  acknowledge(metrics: ViewportMetrics): void {
    this.observation = { top: metrics.top, landing: null }
    this.reclaimBelow()
  }

  /**
   * Compare the current scroll geometry with the last acknowledged position.
   * @returns current metrics and movement attribution, or null while detached.
   */
  readScroll(): ViewportScroll | null {
    const metrics = this.metrics()
    if (metrics === null) return null
    return {
      metrics,
      movedByReader: Math.abs(metrics.top - Math.min(this.observation.top, metrics.floor)) > 0.5,
    }
  }

  private metrics(): ViewportMetrics | null {
    const scroller = this.elements?.scroller
    if (scroller === undefined) return null
    return scrollMetrics(scroller)
  }

  private anchor(key: string, identity: 'position' | 'node' = 'position'): HTMLElement | null {
    if (this.elements === null) return null
    // Reading anchors name exact parts; Turn navigation names the original Node.
    let nodePart: HTMLElement | null = null
    for (const row of this.elements.list.querySelectorAll<HTMLElement>('[data-chat-anchor-key]:not([hidden]):not([hidden] *)')) {
      if (row.dataset.chatAnchorKey === key || (identity === 'node' && row.dataset.chatNodeKey === key)) return row
      if (nodePart === null && row.dataset.chatNodeKey === key) nodePart = row
    }
    return nodePart
  }

  /**
   * Capture visible transcript content, excluding Turn controls that relocate when history expands.
   * @returns a visible semantic anchor, or null when no anchor can be resolved.
   */
  capturePosition(): ChatScrollPosition | null {
    const elements = this.elements
    if (elements === null) return null
    const { list, scroller, composer } = elements
    const viewport = scroller.getBoundingClientRect()
    const bottom = composer?.getBoundingClientRect().top ?? viewport.bottom
    let anchor: HTMLElement | null = null
    if (typeof document.elementsFromPoint === 'function' && bottom > viewport.top) {
      const content = list.getBoundingClientRect()
      const left = Math.max(viewport.left, content.left)
      const right = Math.min(viewport.right, content.right)
      for (const element of document.elementsFromPoint(left + Math.max(0, right - left) / 2, viewport.top + 1)) {
        const row = element.closest<HTMLElement>('[data-chat-anchor-key]')
        if (row !== null && row.dataset.chatFlowKind !== 'turn-process' && list.contains(row)) {
          // An open group's header stays put while older members enter above its body content.
          anchor = row.dataset.chatGroupKey === undefined ? row
            : row.querySelector<HTMLElement>('[data-step-process-content] > [data-chat-anchor-key]:not(:empty):not([hidden]):not([hidden] *)') ?? row
          break
        }
      }
    }
    if (anchor === null) {
      const rows = list.querySelectorAll<HTMLElement>(
        '[data-chat-flow-key]:not([data-chat-group-key]):not([data-chat-flow-kind="turn-process"])'
        + ':not(:empty):not([hidden]):not([hidden] *)',
      )
      let low = 0
      let high = rows.length
      while (low < high) {
        const middle = (low + high) >>> 1
        if (rows.item(middle).getBoundingClientRect().bottom > viewport.top) high = middle
        else low = middle + 1
      }
      const row = rows[low]
      anchor = row !== undefined && row.getBoundingClientRect().top < bottom ? row : rows[0] ?? null
    }
    const key = anchor?.dataset.chatAnchorKey
    return anchor === null || key === undefined ? null : this.position(anchor, key,
      anchor.getBoundingClientRect().top - viewport.top, scroller.scrollTop)
  }

  private position(row: HTMLElement, key: string, top: number, scrollTop: number, measuredGroupTop?: number): ChatScrollPosition {
    const seq = readingSeq(row)
    const body = row.closest<HTMLElement>('[data-step-process-body]')
    return {
      anchorKey: key, anchorTop: top, scrollTop,
      ...(seq === undefined ? {} : { seq }),
      ...(body === null || seq === undefined ? {} : {
        groupTop: measuredGroupTop ?? row.getBoundingClientRect().top - body.getBoundingClientRect().top,
      }),
    }
  }

  /**
   * Approximate the active Turn by binary-searching outer Node/Group boxes.
   * Gaps retain the last visited Turn candidate, not necessarily the immediate predecessor.
   * A known landing bypasses measurement while its position is unchanged.
   * @param metrics - reusable scroll metrics; omitted callers request a fresh read.
   * @returns the Turn near the reading line, or null while detached or empty.
   */
  readVisibleTurn(metrics = this.metrics()): number | null {
    const knownTurn = this.observation.landing?.turn
    if (knownTurn != null && metrics?.top === this.observation.top) return knownTurn
    const elements = this.elements
    const first = this.turns[0]
    if (elements === null || metrics === null || first === undefined) return null
    const line = elements.scroller.getBoundingClientRect().top + Math.min(96, metrics.height * 0.2)
    // Slot anchors use display:contents: measure their rows, not the anchor's empty box.
    const rows = (elements.column.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? elements.column).children
    let low = 0
    let high = rows.length
    let reading = first.turn
    while (low < high) {
      const middle = (low + high) >>> 1
      const row = rows[middle] as Element
      if (row.getBoundingClientRect().top > line) high = middle
      else {
        const value = row.getAttribute('data-chat-turn')
        const turn = value === null ? NaN : Number(value)
        if (Number.isSafeInteger(turn)) reading = turn
        low = middle + 1
      }
    }
    return reading
  }

  /**
   * Align a known loaded turn and return its actual clamped position.
   * A split Node anchor selects its first visible part.
   * @param turn - loaded turn to align below the scrollport's top edge.
   * @returns the actual landing, or null when its anchor is unavailable.
   */
  scrollToTurn(turn: number): ViewportLanding | null {
    const item = this.turns.find(candidate => candidate.turn === turn)
    if (item === undefined) return null
    const row = this.anchor(item.anchorKey, 'node')
    if (row !== null) return this.align(row, 24, turn)
    return this.reveal(item.anchorKey, 24, turn) ?? this.reveal(JSON.stringify([item.anchorKey, 'reasoning']), 24, turn)
  }

  private reveal(key: string, offset: number, turn: number | null, saved?: ChatScrollPosition): ViewportLanding | null {
    const elements = this.elements
    if (elements === null) return null
    const top = elements.column[VIRTUAL_FLOW]?.reveal(key, () => {
      if (this.elements !== elements) return
      const row = this.anchor(key, turn === null ? 'position' : 'node')
      if (row === null) return
      if (saved?.seq !== undefined && (readingSeq(row) !== saved.seq || row.dataset.chatAnchorKey !== key)) return
      const paging = saved?.groupTop === undefined ? null : this.measurePaging(row, saved)
      const landing = paging === null ? this.align(row, offset, turn) : this.applyPaging(paging)
      // Durable restoration commits the final position on its own reconciliation frame.
      if (landing !== null && saved?.seq === undefined) this.events?.navigationLanding?.(landing)
    })
    return top === undefined ? null : this.write(top - offset, scrollMetrics(elements.scroller), turn)
  }

  /**
   * Align the nearest available fallback for an unavailable turn anchor.
   * @param turn - minimum turn number for a mounted fallback row.
   * @returns the fallback landing, or null when no eligible row exists.
   */
  scrollToTurnAtOrAfter(turn: number): ViewportLanding | null {
    if (this.elements === null) return null
    const loaded = this.turns.find(item => item.turn >= turn)
    if (loaded !== undefined) {
      const landing = this.scrollToTurn(loaded.turn)
      if (landing !== null) return landing
    }
    for (const row of this.elements.list.querySelectorAll<HTMLElement>('[data-chat-turn]:not([hidden]):not([hidden] *)')) {
      const candidate = Number(row.dataset.chatTurn)
      if (Number.isSafeInteger(candidate) && candidate >= turn) return this.align(row, 24, candidate)
    }
    return null
  }

  /**
   * Restore a semantic anchor with a raw-position fallback.
   * @param position - semantic scroll memory; raw top is used only if its row is absent.
   * @returns the actual landing, or null while detached.
   */
  restore(position: ChatScrollPosition): ViewportLanding | null {
    const row = this.anchor(position.anchorKey)
    if (row !== null) {
      const paging = position.groupTop === undefined ? null : this.measurePaging(row, position)
      return paging === null ? this.align(row, position.anchorTop, null) : this.applyPaging(paging)
    }
    const estimated = this.reveal(position.anchorKey, position.anchorTop, null, position)
    if (estimated !== null) return estimated
    const metrics = this.metrics()
    return metrics === null ? null : this.write(position.scrollTop, metrics, null)
  }

  /**
   * Restore a durable row or, after coverage is confirmed, the nearest surviving row.
   * @param position - last semantic reader position.
   * @param allowFallback - whether older history can no longer contain the missing row.
   * @returns landing, a pending disclosure, or null when no eligible row is available.
   */
  restoreDurable(position: ChatScrollPosition, allowFallback: boolean): ViewportLanding | 'revealing' | null {
    const list = this.elements?.list
    const seq = position.seq
    if (list === undefined || seq === undefined) return null
    const saved = [...list.querySelectorAll<HTMLElement>('[data-chat-anchor-key]')]
      .find(row => row.dataset.chatAnchorKey === position.anchorKey)
    if (saved !== undefined && readingSeq(saved) === seq) {
      if (saved.closest('[hidden]') === null && !saved.matches(':empty')) {
        const paging = position.groupTop === undefined ? null : this.measurePaging(saved, position)
        return paging === null ? this.align(saved, position.anchorTop, null) : this.applyPaging(paging)
      }
      if (revealHidden(saved, list)) return 'revealing'
    } else if (saved === undefined && this.reveal(position.anchorKey, position.anchorTop, null, position) !== null) {
      return 'revealing'
    }
    if (!allowFallback) return null
    let nearest: HTMLElement | undefined
    let nearestSeq = Number.POSITIVE_INFINITY
    for (const row of list.querySelectorAll<HTMLElement>(VISIBLE_DURABLE_ROWS)) {
      if (row.dataset.chatFlowKind === 'turn-process'
        || (row.dataset.chatGroupKey !== undefined && row.dataset.chatPagingAnchor === undefined)) continue
      const candidate = Number(row.dataset.chatReadingSeq)
      const distance = Math.abs(candidate - seq)
      const previousDistance = Math.abs(nearestSeq - seq)
      if (distance > previousDistance || (distance === previousDistance && candidate >= nearestSeq)) continue
      nearest = row
      nearestSeq = candidate
    }
    return nearest === undefined ? null : this.align(nearest, position.anchorTop, null)
  }

  /** Capture a manual paging anchor without consulting automatic-consumption blockers. */
  beginManualPaging(): void {
    if (this.elements === null) return
    this.elements.column[VIRTUAL_FLOW]?.flush()
    if (this.elements.scroller.scrollTop <= 0.5) this.beginPaging()
    else {
      this.beginPreserving()
      if (!this.preserving) this.beginPaging()
    }
  }

  /** Retain the first eligible transcript seat in DOM order; selection reads no geometry. */
  beginPaging(): void {
    this.stopPreserving()
    const row = this.pagingAnchor()
    if (row !== null) this.retain(row)
  }

  private pagingAnchor(): HTMLElement | null {
    return this.elements?.list.querySelector<HTMLElement>(
      '[data-chat-paging-anchor]:not(:empty):not([hidden]):not([hidden] *)',
    ) ?? null
  }

  /**
   * Retain one old row and its inner/outer offsets for paging and later content growth.
   * @param position - an explicit landing to retain; omitted callers capture the current reading position.
   */
  beginPreserving(position: ChatScrollPosition | null = this.capturePosition()): void {
    this.stopPreserving()
    if (position === null) return
    const row = this.anchor(position.anchorKey)
    if (row === null) return
    this.retain(row, position)
  }

  private measurePaging(row: HTMLElement, position?: ChatScrollPosition, previousGroup?: PagingPosition['group']): PagingPosition | null {
    const elements = this.elements
    const key = row.dataset.chatAnchorKey
    if (elements === null || key === undefined) return null
    const top = row.getBoundingClientRect().top
    const body = row.closest<HTMLElement>('[data-step-process-body]')
    const content = body?.querySelector<HTMLElement>('[data-step-process-content]')
    const group = body === null || content == null ? null
      : { body, content, top: previousGroup?.top ?? position?.groupTop ?? top - body.getBoundingClientRect().top }
    return {
      row, group,
      position: position ?? this.position(row, key,
        top - elements.scroller.getBoundingClientRect().top, elements.scroller.scrollTop, group?.top),
    }
  }

  private retain(row: HTMLElement, position?: ChatScrollPosition): PagingPosition | null {
    const paging = this.measurePaging(row, position)
    if (paging === null) return null
    this.retainPaging(paging)
    return paging
  }

  private retainPaging(paging: PagingPosition): void {
    this.stopPreserving()
    this.paging = paging
    if (paging.group !== null) this.observer?.observe(paging.group.content)
  }

  /** Release paging ownership and its content-size observation. */
  stopPreserving(): void {
    const group = this.paging?.group
    if (group != null) this.observer?.unobserve(group.content)
    this.paging = null
  }

  /**
   * Expose retained paging ownership to navigation and resize policy.
   * @returns whether a paging row is retained for subsequent layout changes.
   */
  get preserving(): boolean { return this.paging !== null }

  /**
   * Compensate inner scrolling first, then the outer scrollport, within their actual scroll ranges.
   * An inner write pauses its bound follow controller so the reading anchor takes priority.
   * @param overscrollUp - upward distance applied once after restoring the anchor, clamped to the range.
   * @returns the actual landing, or null when no visible retained row remains.
   */
  preserve(overscrollUp = 0): ViewportLanding | null {
    const paging = this.resolvePaging(this.paging)
    if (paging === null) {
      this.stopPreserving()
      return null
    }
    if (paging !== this.paging) this.retainPaging(paging)
    const landing = this.applyPaging(paging, overscrollUp)
    // The residual moved the reader, so later layout preservation keeps the new offset.
    if (landing !== null && overscrollUp > 0 && landing.position !== null) {
      this.paging = { ...paging, position: landing.position }
    }
    return landing
  }

  private resolvePaging(paging: PagingPosition | null): PagingPosition | null {
    const elements = this.elements
    if (paging === null || elements === null) return null
    if (!elements.list.contains(paging.row)) {
      // Segmentation can remount the same semantic row under another group.
      const replacement = this.anchor(paging.position.anchorKey)
      if (replacement === null) return null
      paging = this.measurePaging(replacement, paging.position, paging.group)
      if (paging === null) return null
    }
    return paging.row.closest('[hidden]') !== null || paging.row.matches(':empty') ? null : paging
  }

  /** Restore the captured screen position; native anchoring already applied to this change needs no further correction. */
  private applyPaging(paging: PagingPosition, overscrollUp = 0): ViewportLanding | null {
    const elements = this.elements
    if (elements === null) return null
    const { row, group, position } = paging
    if (group !== null && group.body.contains(row)) {
      const top = row.getBoundingClientRect().top - group.body.getBoundingClientRect().top
      const metrics = scrollMetrics(group.body)
      const target = Math.max(0, Math.min(metrics.floor, metrics.top + top - group.top))
      if (metrics.top !== target) {
        const follow = ScrollFollow.forElement(group.body)
        if (follow === undefined) group.body.scrollTop = target
        else {
          follow.jump(group.body, metrics, target)
          follow.setFollowing(false)
        }
      }
    }
    const metrics = this.metrics()
    if (metrics === null) return null
    const top = row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top
    const target = metrics.top + top - position.anchorTop - overscrollUp
    return this.write(target, metrics, null, { row, top })
  }

  /**
   * Apply one deferred upward scroll distance after history has committed, clamped to the actual range.
   * @param upwardPixels - distance the crossing input requested beyond the previous top edge.
   * @returns the applied landing, or null while detached.
   */
  applyScrollResidual(upwardPixels: number): ViewportLanding | null {
    const elements = this.elements
    if (elements === null) return null
    elements.column[VIRTUAL_FLOW]?.flush()
    const metrics = this.metrics()
    if (metrics === null) return null
    return this.write(Math.max(0, metrics.top - upwardPixels), metrics, null)
  }

  /**
   * Align with the physical floor, including fold room that newer content has not yet filled.
   * @param follow - independent follow intent and scrolling controller.
   * @param behavior - immediate positioning, or one native animation for a reader-caused tail change.
   * @returns the actual floor landing, or null while detached. A smooth landing reports the starting
   * position; native scroll delivery moves it.
   */
  scrollToBottom(follow: ScrollFollow, behavior: 'instant' | 'smooth' = 'instant'): ViewportLanding | null {
    this.elements?.column[VIRTUAL_FLOW]?.flush()
    const metrics = this.metrics()
    if (metrics === null || this.elements === null) return null
    this.observation = { top: metrics.top, landing: null }
    this.reclaimBelow()
    const landing: ViewportLanding = {
      metrics: follow.toBottom(this.elements.scroller, scrollMetrics(this.elements.scroller), behavior),
      position: null,
      turn: this.latestTurn,
    }
    this.observation = { top: landing.metrics.top, landing }
    const flow = this.elements.column[VIRTUAL_FLOW]
    flow?.cancel()
    flow?.update()
    return landing
  }

  private align(row: HTMLElement, offset: number, turn: number | null): ViewportLanding | null {
    this.elements?.column[VIRTUAL_FLOW]?.flush()
    const metrics = this.metrics()
    if (metrics === null || this.elements === null) return null
    const top = row.getBoundingClientRect().top - this.elements.scroller.getBoundingClientRect().top
    return this.write(metrics.top + top - offset, metrics, turn, { row, top })
  }

  private write(
    target: number, metrics: ViewportMetrics, turn: number | null,
    anchor?: { row: HTMLElement; top: number },
  ): ViewportLanding | null {
    if (this.elements === null) return null
    const top = Math.max(0, Math.min(metrics.floor, target))
    if (top !== metrics.top) this.elements.scroller.scrollTop = top
    const actual = this.elements.scroller.scrollTop
    const key = anchor?.row.dataset.chatAnchorKey
    const landing: ViewportLanding = {
      metrics: { ...metrics, top: actual },
      turn,
      position: anchor === undefined || key === undefined ? null
        : this.position(anchor.row, key, anchor.top - (actual - metrics.top), actual),
    }
    this.observation = { top: actual, landing }
    return landing
  }

  /**
   * Track the history control for request-distance checks.
   * @param element - stable history control, or null when its view unmounts.
   */
  readonly setHistoryEdge = (element: HTMLDivElement | null): void => {
    this.historyEdge = element
  }

  private pruneHistoryScrolling(): void {
    for (const target of this.historyScrolling) {
      if (this.elements?.scroller.contains(target as Node) !== true) {
        this.historyScrolling.delete(target)
      }
    }
  }

  /**
   * Confirm the actual history distance immediately before an automatic request.
   * @returns whether the control is within two viewport heights.
   */
  confirmHistoryStart(): boolean {
    const scroller = this.elements?.scroller
    if (scroller === undefined || this.historyEdge === null || this.historyHeight <= 0) return false
    // A page that still fits needs a fresh gesture before fetching another.
    if (scroller.scrollHeight === this.historyHeight) return false
    const distance = scroller.getBoundingClientRect().top - this.historyEdge.getBoundingClientRect().bottom
    return distance <= this.historyHeight * 2
  }

  /**
   * Expose held input to history status copy.
   * @returns whether a touch or pointer remains down.
   */
  get historyInputHeld(): boolean { return this.historyTouch || this.historyPointer }

  /**
   * Select consumption behavior from current input and motion state.
   * @returns the blocker or positioning path for a prepared page.
   */
  historyConsumption(): 'motion' | 'touch' | 'pointer' | 'inner-scroll' | 'unavailable' | 'native' | 'preserve' | 'prepend' {
    const elements = this.elements
    if (elements === null) return 'unavailable'
    if (this.historyTouch || elements.column[VIRTUAL_FLOW]?.draggingOrCoasting) return 'touch'
    if (this.historyScrolling.size > 0
      && (this.historyScrolling.size !== 1 || !this.historyScrolling.has(elements.scroller))) return 'inner-scroll'
    if (this.motion.active() || this.reader?.follow.animating) return 'motion'
    if (this.historyPointer) return 'pointer'
    if (this.historyScrolling.size === 0) return elements.scroller.scrollTop <= 0.5 ? 'prepend' : 'preserve'
    if (elements.column[VIRTUAL_FLOW]?.large && !this.preserving) return 'prepend'
    if (this.preserving || typeof CSS === 'undefined' || !CSS.supports('overflow-anchor', 'auto')) return 'unavailable'
    return elements.scroller.scrollTop <= 0.5 ? 'prepend' : 'native'
  }

  /**
   * Capture one top-edge prepend anchor without acquiring continuous scroll ownership.
   * @returns whether an old paging row was captured.
   */
  beginHistoryPrepend(): boolean {
    const row = this.pagingAnchor()
    this.historyPrepend = row === null ? null : this.measurePaging(row)
    return this.historyPrepend !== null
  }

  /** Clear an unapplied one-shot correction when its page was not consumed. */
  cancelHistoryPrepend(): void { this.historyPrepend = null }

  /**
   * Correct a committed prepend once, then release positioning ownership.
   * @returns the compensated landing for reading memory, or null when no anchor remains.
   */
  finishHistoryPrepend(): ViewportLanding | null {
    const pending = this.historyPrepend
    this.historyPrepend = null
    const paging = this.resolvePaging(pending)
    return paging === null ? null : this.applyPaging(paging)
  }

  private readonly onHistoryScroll = (event: Event): void => {
    const target = event.target
    const elements = this.elements
    if (elements === null || !(target instanceof HTMLElement)) return
    if (target === elements.scroller || target.hasAttribute('data-step-process-body')) this.historyScrolling.add(target)
    if (target === this.innerIntent) this.events?.innerScroll?.(() => this.captureInnerPosition(target, elements))
  }

  private captureInnerPosition(target: HTMLElement, elements: ViewportElements): ChatScrollPosition | null {
    const { top, bottom } = target.getBoundingClientRect()
    const screen = elements.scroller.getBoundingClientRect()
    const line = Math.max(top, screen.top)
    for (const row of target.querySelectorAll<HTMLElement>(VISIBLE_DURABLE_ROWS)) {
      const rect = row.getBoundingClientRect()
      const key = row.dataset.chatAnchorKey
      if (key !== undefined && rect.bottom > line && rect.top < Math.min(bottom, screen.bottom)) {
        return this.position(row, key, rect.top - screen.top, elements.scroller.scrollTop, rect.top - top)
      }
    }
    return null
  }

  private readonly onHistoryPointerDown = (): void => {
    this.historyPointer = true
    this.wheelGesture = null
    this.events?.history?.()
  }
  private readonly onHistoryTouch = (): void => {
    this.historyTouch = true
    this.wheelGesture = null
    this.events?.history?.()
  }
  private readonly onHistoryRelease = (event: Event): void => {
    if (event.type === 'pointerup' || event.type === 'pointercancel') this.historyPointer = false
    if (event.type === 'touchend' || event.type === 'touchcancel') {
      this.historyTouch = 'touches' in event && (event as TouchEvent).touches.length > 0
    }
    this.events?.history?.()
  }

  private readonly onScroll = (event: Event): void => {
    if (this.elements === null || event.target !== this.elements.scroller) return
    if (this.observation.landing !== null && this.elements.scroller.scrollTop === this.observation.top) return
    this.invalidate()
    if (this.paging !== null) {
      this.events?.resize()
      return
    }
    const scroll = this.readScroll()
    if (scroll !== null) this.events?.scroll(scroll)
  }

  private readonly onScrollEnd = (event: Event): void => {
    if (event.target !== null) this.historyScrolling.delete(event.target)
    if (event.target === this.innerIntent) this.innerIntent = null
    this.events?.history?.()
    if (event.target === this.elements?.scroller) {
      this.events?.scrollEnd(true)
      this.reclaimBelow()
    } else if ((event.target as Element).hasAttribute('data-step-process-body')) this.events?.scrollEnd(false)
  }

  private readonly onWheel = (event: WheelEvent): void => {
    const elements = this.elements
    if (!elements || !this.historyEdge || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey
      || !(event.target instanceof Element)) return
    const { scroller, list } = elements
    if (event.target !== scroller && !list.contains(event.target)) return
    const direction = Math.sign(event.deltaY)
    if (direction === 0) return
    const previous = this.wheelGesture
    const time = event.timeStamp
    const gesture = previous === null || direction !== previous.direction || time < previous.time
      || time - previous.time >= WHEEL_GESTURE_GAP_MS
      ? { time, direction, triggered: false }
      : { time, direction, triggered: previous.triggered }
    this.wheelGesture = gesture
    if (direction > 0 || -event.deltaY <= Math.abs(event.deltaX)) return
    if (gesture.triggered) return
    if (scroller.scrollTop > 0.5) return
    if (scroller.clientHeight <= 0) return
    if (scroller.scrollHeight <= scroller.clientHeight) {
      if (!this.hasScrollableAncestor(event.target, scroller)) this.events?.shortWheel?.()
      return
    }
    if (this.historyTouch || elements.column[VIRTUAL_FLOW]?.draggingOrCoasting) return
    if (this.hasScrollableAncestor(event.target, scroller)) return
    gesture.triggered = true
    this.events?.topWheel?.()
  }

  private hasScrollableAncestor(target: Element, scroller: HTMLElement): boolean {
    for (let node: Element | null = target; node && node !== scroller; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)) return true
    }
    return false
  }

  private readonly onIntent = (event: Event): void => {
    if ((event.type === 'pointerdown' || event.type === 'touchstart'
      || (event.type === 'keydown' && event instanceof KeyboardEvent && event.key === ' '))
      && event.target instanceof Element && this.historyEdge?.contains(event.target)) return
    if (event.type === 'keydown' || event.type === 'pointerdown') {
      if ((event.target as Partial<Element>).closest?.('[data-composer-seat]') != null) return
      if (event.type === 'keydown' && !SCROLL_KEYS.has((event as KeyboardEvent).key)) return
    }
    if (event.type !== 'wheel') this.wheelGesture = null
    const upwardOverscroll = event.type === 'dsh:conversation-scroll-intent'
      ? scrollOverscrollOf(event) : undefined
    const upwardIntent = (upwardOverscroll !== undefined && this.historyEdge !== null)
      || (event.type === 'wheel' && event instanceof WheelEvent
        && -event.deltaY > Math.abs(event.deltaX) && !event.ctrlKey && !event.metaKey && !event.shiftKey)
    this.elements?.column[VIRTUAL_FLOW]?.cancel()
    this.innerIntent = event.target instanceof Element
      ? event.target.closest<HTMLElement>('[data-step-process-body]') : null
    this.events?.intent?.(upwardIntent)
    if (this.paging !== null) {
      this.stopPreserving()
      this.events?.interact()
    }
    if (upwardOverscroll !== undefined && this.historyEdge !== null) {
      this.events?.overscroll?.(upwardOverscroll)
    }
  }
}

/**
 * Bind viewport resource ownership to the component's layout lifetime.
 * @returns one viewport owner and the element refs attached for this mount.
 */
export function useChatViewport(): {
  viewport: ChatViewport
  listRef: RefObject<HTMLDivElement | null>
  columnRef: RefObject<HTMLDivElement | null>
} {
  const listRef = useRef<HTMLDivElement | null>(null)
  const columnRef = useRef<HTMLDivElement | null>(null)
  const [viewport] = useState(() => new ChatViewport())
  useLayoutEffect(() => {
    if (listRef.current === null || columnRef.current === null) return
    viewport.attach(listRef.current, columnRef.current)
    return () => { viewport.detach() }
  }, [viewport])
  return { viewport, listRef, columnRef }
}
