/** Mount and measure one Chat flow in its local or host-owned scrollport. */
import { useLayoutEffect, useRef, useState } from 'react'
import type { ConversationGroupedView, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ProcessGroupData } from '../contract/process-groups.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import type { ChatFlowSlotProps } from '../contract/slots.ts'
import { CHAT_REVEAL_READING_ANCHOR } from './searchable-hidden.ts'
import { VirtualLayout, virtualKey } from './virtual-layout.ts'
import { ScrollFollow, scrollMetrics } from './use-scroll-follow.ts'
import { trackIosMomentum } from './ios-momentum.ts'

/** Private communication between the slot and its containing ChatViewport. */
export const VIRTUAL_FLOW = Symbol('Chat flow')
/** Scroll correction belongs to the same owner as navigation and paging. */
export const VIRTUAL_SCROLL = Symbol('Chat scroll')

/** The DOM column owns these links for exactly the lifetime of its attached controls. */
export interface VirtualColumn extends HTMLElement {
  [VIRTUAL_FLOW]?: {
    reveal(key: string, ready?: (row: HTMLElement) => void, search?: SearchTarget, onCancel?: () => void): number | undefined
    setDisclosureOpen?: ChatFlowSlotProps['actions']['setDisclosureOpen'] | undefined
    update(): void
    cancel(): void
    flush(): void
    readonly draggingOrCoasting: boolean
    readonly revealing: boolean
    readonly large: boolean
  } | undefined
  [VIRTUAL_SCROLL]?: {
    adjust(delta: number, previousTop?: number): void
    found(row: HTMLElement): void
    settled(): void
  } | undefined
}

interface Range {
  readonly layout: VirtualLayout
  readonly start: number
  readonly end: number
  readonly memberTarget?: { readonly key: string } | undefined
}

interface SearchTarget {
  readonly key: string
  readonly sessionId: string
  readonly bindingId: string
  readonly historyEpoch: number
  readonly signal?: AbortSignal
  readonly groupPart?: 'reasoning' | 'response'
}

function authorized(column: HTMLElement, target: SearchTarget): boolean {
  const data = column.dataset
  return !target.signal?.aborted && !!data.chatHistorySession && target.sessionId === data.chatHistorySession
    && !!data.chatHistoryBinding && target.bindingId === data.chatHistoryBinding
    && Number.isSafeInteger(target.historyEpoch) && String(target.historyEpoch) === data.chatHistoryEpoch
}

interface Request {
  readonly key: string
  readonly onCancel?: (() => void) | undefined
  readonly ready?: ((row: HTMLElement) => void) | undefined
  readonly search?: SearchTarget | undefined
}

const TAIL_ROWS = 16
const MAX_SMALL_CONTENT = 32
const MAX_SMALL_ROWS = 48

// A signed leading margin moves the layout origin by the measured error.
// Unlike the head spacer it survives reaching the first window and can
// absorb a reply taller than all the remaining estimates combined.
function trackFlow(head: HTMLElement, column: VirtualColumn, list: HTMLElement, port: HTMLElement) {
  let deferred = 0
  const initialMargin = column.style.marginTop
  let minHeight: string | undefined
  // The browser clamps the scroll range before ResizeObserver can report a
  // shrinking buffer. Hold the list's extent until its margin absorbs it.
  const hold = () => {
    if (list === port || list.hidden || minHeight !== undefined) return
    minHeight = list.style.minHeight
    list.style.minHeight = `${list.getBoundingClientRect().height}px`
  }
  const reset = () => {
    if (minHeight !== undefined) list.style.minHeight = minHeight
    minHeight = undefined
    if (deferred) column.style.marginTop = initialMargin
    deferred = 0
  }
  const flush = () => {
    if (!deferred) { reset(); return }
    if (list.hidden || !port.contains(head)) { reset(); return }
    // Removing positive space may already clamp the browser to a lower floor.
    const previousTop = port.scrollTop
    const delta = deferred
    reset()
    if (column[VIRTUAL_SCROLL]) column[VIRTUAL_SCROLL].adjust(delta, previousTop)
    else port.scrollTop = previousTop + delta
  }
  const gesture = trackIosMomentum(port, () => {
    flush()
    if (!list.hidden) column[VIRTUAL_SCROLL]?.settled()
  })
  if (!gesture) return undefined
  port.addEventListener('touchstart', hold, { passive: true, capture: true })
  return {
    get active() { return gesture.active },
    adjust(delta: number) {
      deferred += delta
      column.style.marginTop = deferred ? `${-deferred}px` : initialMargin
    },
    flush,
    dispose() {
      port.removeEventListener('touchstart', hold, true)
      gesture.dispose()
      reset()
    },
  }
}

/**
 * Resolve the transcript column for a mounted row.
 * @param parent - Direct parent of a flow row.
 * @returns Column outside the optional slot wrapper, or null after detachment.
 */
export function flowColumn(parent: HTMLElement | null): VirtualColumn | null {
  return parent?.dataset.slot === 'conversation.chat.flow' ? parent.parentElement : parent
}

/**
 * Collect rendered rows for measurement and resize observation.
 * @param parent - direct container of the virtual rows.
 * @param layout - row ordering for the current publication.
 * @param observer - optional size observer owned by the window.
 * @returns the mounted rows by layout index, excluding spacers and pending inputs.
 */
export function mountedRows(parent: HTMLElement, layout: VirtualLayout, observer?: ResizeObserver): Map<number, HTMLElement> {
  const rows = new Map<number, HTMLElement>()
  for (const row of parent.children) {
    if (!(row instanceof HTMLElement) || row.dataset.chatAnchorKey === undefined) continue
    const index = layout.root(row.dataset.chatAnchorKey)
    if (index === undefined) continue
    rows.set(index, row)
    observer?.observe(row)
  }
  return rows
}

/**
 * Read the hidden original card inside a relay row.
 * @param row - mounted row whose original card may be hidden by its run state.
 * @returns the hidden card wrapper, or null when the row has no collapsed card.
 */
function hiddenRelayCard(row: HTMLElement): HTMLElement | null {
  const card = row.querySelector<HTMLElement>('[data-chat-relay-card]')
  return card !== null && card.closest('[hidden]') !== null ? card : null
}

/**
 * Move focus to the scrollport before the virtual window unmounts a focused row.
 * @param port - focus destination when the next window unmounts the focused control.
 * @param rows - mounted rows in the current window.
 * @param next - next mounted interval.
 */
export function retainFocus(port: HTMLElement, rows: ReadonlyMap<number, HTMLElement>, next: Range): void {
  const active = port.ownerDocument.activeElement
  if (!active || !port.contains(active)) return
  for (const [index, row] of rows) {
    if ((index < next.start || index >= next.end) && row.contains(active)) {
      const temporary = !port.hasAttribute('tabindex')
      if (temporary) port.tabIndex = -1
      port.focus({ preventScroll: true })
      if (temporary) port.removeAttribute('tabindex')
      break
    }
  }
}

// A short transcript also publishes Turn controls and action rows. Keep those with their
// content so a fold never has to exchange measured rows for estimates mid-transition.
function isSmall(entries: readonly RenderEntry[], nodes: ChatNodeStore): boolean {
  if (entries.length <= MAX_SMALL_CONTENT) return true
  if (entries.length > MAX_SMALL_ROWS) return false
  let content = entries.length
  for (const entry of entries) {
    if (entry.kind !== 'node') continue
    const kind = nodes.get(entry.key)?.kind
    if (kind === 'turn-process' || kind === 'turn-tail') content--
  }
  return content <= MAX_SMALL_CONTENT
}

function around(layout: VirtualLayout, index: number): Range {
  return { layout, start: Math.max(0, index - 12), end: Math.min(layout.entries.length, index + 13) }
}

function initial(layout: VirtualLayout, nodes: ChatNodeStore, grouped: ConversationGroupedView<ProcessGroupData> | undefined,
  large: boolean, turn?: number, key?: string): Range {
  const memberTarget = key === undefined ? undefined : { key }
  if (!large) return { layout, start: 0, end: layout.entries.length, memberTarget }
  const exact = key === undefined ? undefined : layout.locate(key, grouped)
  if (exact !== undefined) return { ...around(layout, exact), memberTarget }
  if (turn !== undefined) {
    const index = layout.entries.findIndex((entry) => {
      if (entry.kind === 'group') return grouped?.groupSource(entry.key).getSnapshot()?.data.turn === turn
      const location = nodes.get(entry.key)?.location
      return (location?.kind === 'turn' || location?.kind === 'step') && location.turn.turn === turn
    })
    if (index >= 0) return around(layout, index)
  }
  return { layout, start: layout.entries.length - 8, end: layout.entries.length }
}

/**
 * Reveal the enclosing groups of a search or reading target.
 * @param element - mounted member or its containing group when a closed body has no children.
 * @param column - outer scope limiting disclosure to this occurrence.
 * @returns whether a disclosure owner accepted a request to render hidden content.
 */
export function revealHidden(element: HTMLElement, column: HTMLElement): boolean {
  let hidden = element.closest<HTMLElement>('[hidden="until-found"]')
  let requested = false
  while (hidden !== null && column.contains(hidden)) {
    requested = !hidden.dispatchEvent(new Event(CHAT_REVEAL_READING_ANCHOR, { cancelable: true })) || requested
    hidden = hidden.parentElement?.closest<HTMLElement>('[hidden="until-found"]') ?? null
  }
  return requested
}

/** Row estimate and layout mode supplied by the owning flow. */
interface VirtualFlowLayout {
  readonly estimate?: (entry: RenderEntry, index: number) => number
  readonly key?: string
}

/**
 * Keep visible rows and requested anchors mounted in the transcript.
 * @param entries - the loaded outer rows in display order.
 * @param nodes - the current flow's node store.
 * @param grouped - live groups for resolving offscreen member keys at request time.
 * @param targetTurn - initial historical Turn to mount before parent layout effects run.
 * @param targetKey - preferred reading anchor within that Turn.
 * @param setDisclosureOpen - restore named details after mounting their containing row.
 * @param layoutOptions - optional per-row estimates and mode identity for hidden or collapsed rows.
 * @returns the mounted interval and spacers for the omitted rows.
 */
export function useVirtualFlow(entries: readonly RenderEntry[], nodes: ChatNodeStore,
  grouped: ConversationGroupedView<ProcessGroupData> | undefined, targetTurn?: number, targetKey?: string,
  setDisclosureOpen?: ChatFlowSlotProps['actions']['setDisclosureOpen'], layoutOptions?: VirtualFlowLayout): {
  marker: React.RefObject<HTMLDivElement | null>
  start: number
  end: number
  before: number
  after: number
  memberTarget: Range['memberTarget']
} {
  const large = !isSmall(entries, nodes)
  const layoutKey = layoutOptions?.key ?? ''
  const estimate = layoutOptions?.estimate
  const marker = useRef<HTMLDivElement>(null)
  const momentum = useRef<ReturnType<typeof trackFlow>>(undefined)
  const pending = useRef<Request | null>(null)
  const previous = useRef<Range | null>(null)
  const [target, setTarget] = useState({ targetTurn, targetKey })
  const [range, setRange] = useState(() => initial(
    new VirtualLayout(entries, undefined, estimate ?? 96, layoutKey), nodes, grouped, large, targetTurn, targetKey,
  ))
  const { layout, start, end } = range
  if (target.targetKey !== targetKey || target.targetTurn !== targetTurn) {
    // A reused history region aligns in its parent's layout effect on the very first commit.
    setTarget({ targetTurn, targetKey })
    const next = layout.entries === entries && layout.key === layoutKey
      ? layout : new VirtualLayout(entries, layout, estimate ?? 96, layoutKey)
    setRange(initial(next, nodes, grouped, large, targetTurn, targetKey))
  } else if (entries !== layout.entries || layout.key !== layoutKey) {
    const next = new VirtualLayout(entries, layout, estimate ?? 96, layoutKey)
    let moved: number | undefined
    for (const entry of layout.entries.slice(start, end)) {
      moved = next.root(virtualKey(entry))
      if (moved !== undefined) break
    }
    if (moved === undefined || !large) setRange(initial(next, nodes, grouped, large, targetTurn, targetKey))
    else {
      // Mount the next streaming rows with the tail. An estimated spacer would move the
      // floor before their actual heights could fill the space reserved by a fold.
      const limit = moved + end - start
      const atTail = end === layout.entries.length && entries.length - limit <= TAIL_ROWS && entries.length - moved <= MAX_SMALL_ROWS
      setRange({ layout: next, start: moved, end: atTail ? entries.length : Math.min(entries.length, limit) })
    }
  }
  const before = layout.offset(start)
  const after = layout.offset(layout.entries.length) - layout.offset(end)

  // Keep native anchoring disabled across range changes. Restoring it even during layout
  // cleanup lets Chromium adjust the scroll position before we measure the new window.
  useLayoutEffect(() => {
    if (!large) return
    const head = marker.current
    const column = flowColumn(head?.parentElement ?? null)
    const list = column?.parentElement
    if (!head || !column || !list) return
    column.setAttribute('data-chat-windowed', '')
    const port = list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
    momentum.current = trackFlow(head, column, list, port)
    return () => {
      momentum.current?.dispose()
      momentum.current = undefined
      column.removeAttribute('data-chat-windowed')
    }
  }, [large, targetKey, targetTurn])

  // Correct the range before paint. Slot anchors use display:contents, so only their children
  // report actual box heights, including layout changes from images, fonts and streamed Markdown.
  useLayoutEffect(() => {
    const head = marker.current
    const parent = head?.parentElement
    if (!head || !parent) return
    const column = flowColumn(parent)
    const list = column?.parentElement
    if (!column || !list) return
    const scroller = list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
    const history = list.hasAttribute('data-chat-history-region')
    const source = history ? list : column
    // An unmeasurable scrollport can still show a bounded page, e.g. during host initialization.
    if (large && entries.length <= MAX_SMALL_ROWS && !scroller.clientHeight && (start !== 0 || end !== entries.length)) {
      setRange({ layout, start: 0, end: entries.length })
    }
    const origin = () => {
      const first = head.hidden ? column : head
      return first.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    }
    const mount = (next: Range) => {
      retainFocus(scroller, rows, next)
      setRange(next)
    }
    let disclosure: MutationObserver | undefined
    let settle: (() => void) | undefined
    const release = () => {
      disclosure?.disconnect()
      settle = undefined
    }
    const cancel = () => {
      const previousRequest = pending.current
      release()
      pending.current = null
      previousRequest?.onCancel?.()
    }
    const reveal = (key: string, ready?: (row: HTMLElement) => void, search?: SearchTarget, onCancel?: () => void) => {
      const index = layout.locate(key, grouped)
      if (index === undefined) return undefined
      momentum.current?.flush()
      cancel()
      pending.current = { key, ready, search, onCancel }
      mount({ ...large ? around(layout, index) : range, memberTarget: { key } })
      return origin() + layout.offset(index)
    }
    const search = (event: Event) => {
      if (!(event instanceof CustomEvent) || event.target !== source) return
      const detail = event.detail as SearchTarget | null
      if (!detail || typeof detail.key !== 'string' || !authorized(source, detail)) return
      const reasoning = JSON.stringify([detail.key, 'reasoning'])
      const key = detail.groupPart === 'reasoning' ? reasoning : detail.key
      const fallback = detail.groupPart === 'reasoning' ? detail.key : reasoning
      if (reveal(key, undefined, detail) === undefined && (detail.groupPart === 'response'
        || reveal(fallback, undefined, detail) === undefined)) return
      if (!history) column.dispatchEvent(new Event('dsh:chat-exit-region', { bubbles: true }))
    }
    let previousMinHeight: string | undefined
    const update = () => {
      if (!large || pending.current || list.hidden) return
      const height = scroller.clientHeight
      if (!height) return
      const top = scroller.scrollTop - origin()
      let low = Math.max(0, layout.index(top - height) - 1)
      const high = Math.min(entries.length, layout.index(top + height * 2) + 2)
      // Keep the closing rows above a tall answer available to the fold driver.
      if (high === entries.length) low = Math.min(low, entries.length - TAIL_ROWS)
      if (low === start && high === end) return
      // Removing rows before React grows the leading spacer can transiently
      // clamp the scrollport. Keep its current range through the DOM mutation.
      if (previousMinHeight === undefined && low > start
        && scroller.scrollHeight - scroller.scrollTop - height < layout.offset(low) - before) {
        previousMinHeight = column.style.minHeight
        column.style.minHeight = `${column.getBoundingClientRect().height}px`
      }
      mount({ layout, start: low, end: high })
    }
    const compensate = (delta: number) => {
      if (!delta || pending.current || column.hasAttribute('data-input-fold')) return
      if (momentum.current?.active) {
        momentum.current.adjust(delta)
        return
      }
      const viewport = column[VIRTUAL_SCROLL]
      if (viewport) viewport.adjust(delta)
      else scroller.scrollTop += delta
    }
    const measure = (landing = false) => {
      // A cancelled search must retain the source window's pixel offsets. Publish the
      // destination's measurements only after its member is ready to be aligned.
      if (!large || list.hidden || !scroller.clientHeight || (!landing && pending.current?.search)) return
      const anchor = layout.index(scroller.scrollTop - origin())
      compensate(layout.measureRows(rows, anchor))
    }
    const observer = large && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      measure()
      settle?.()
      update()
    }) : undefined
    const last = previous.current
    previous.current = range
    if (large && !list.hidden && last && layout !== last.layout) {
      const first = entries[start]
      const oldIndex = first && last.layout.root(virtualKey(first))
      if (oldIndex !== undefined) compensate(before - last.layout.offset(oldIndex))
    }
    const rows = large ? mountedRows(parent, layout, observer) : new Map<number, HTMLElement>()
    if (large) {
      observer?.observe(scroller)
      observer?.observe(column)
      scroller.addEventListener('scroll', update, { passive: true })
      measure()
    }
    column[VIRTUAL_FLOW] = {
      reveal, update, cancel, large, setDisclosureOpen,
      get revealing() { return pending.current !== null },
      get draggingOrCoasting() { return momentum.current?.active ?? false },
      flush() { momentum.current?.flush() },
    }
    source.dataset.chatVirtual = 'true'
    source.addEventListener('dsh:chat-reveal', search)
    const request = pending.current
    const abandon = () => {
      if (request && pending.current === request) {
        cancel()
        update()
      }
    }
    if (request) {
      const index = layout.locate(request.key, grouped)
      const entry = index === undefined ? undefined : entries[index]
      const root = entry && [...parent.children].find((element): element is HTMLElement =>
        element instanceof HTMLElement && element.dataset.chatAnchorKey === virtualKey(entry))
      if (!root || (request.search && !authorized(source, request.search))) abandon()
      else {
        const mounted = () => root.dataset.chatAnchorKey === request.key ? root
          : [...root.querySelectorAll<HTMLElement>('[data-chat-anchor-key]')]
            .find(element => element.dataset.chatAnchorKey === request.key)
        settle = () => {
          if (pending.current !== request) return
          if (request.search && !authorized(source, request.search)) { abandon(); return }
          const row = mounted()
          if (!row || row.closest('[hidden]') || hiddenRelayCard(row) !== null) return
          if (request.search) {
            measure(true)
            // The outer landing uses the member's position after its capped body scrolls.
            const body = row.closest<HTMLElement>('[data-step-process-body]')
            if (body && !body.closest('[data-group-expanded-mode]')) {
              const metrics = scrollMetrics(body)
              const top = metrics.top + row.getBoundingClientRect().top - body.getBoundingClientRect().top - 24
              const follow = ScrollFollow.forElement(body)
              if (follow) {
                follow.jump(body, metrics, top)
                follow.setFollowing(false)
              } else body.scrollTop = top
            }
          }
          pending.current = null
          release()
          if (request.ready) request.ready(row)
          else if (history) scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24
          else column[VIRTUAL_SCROLL]?.found(row)
          if (request.search && !request.ready) row.dispatchEvent(new Event('dsh:chat-search-landed', { bubbles: true }))
        }
        const mountedRow = mounted()
        const relayCard = mountedRow === undefined ? null : hiddenRelayCard(mountedRow)
        const revealTarget = relayCard ?? mountedRow ?? root.querySelector<HTMLElement>('[data-step-process-body]')
        // Keep the window pinned across disclosure commits, even if the member has no box yet.
        if (revealTarget !== null
          && (relayCard !== null || mountedRow === undefined || revealTarget.closest('[hidden]') !== null)) {
          disclosure = new MutationObserver(settle)
          disclosure.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] })
          revealHidden(revealTarget, column)
          request.search?.signal?.addEventListener('abort', abandon)
        }
        settle()
      }
    }
    return () => {
      if (previousMinHeight !== undefined) column.style.minHeight = previousMinHeight
      release()
      request?.search?.signal?.removeEventListener('abort', abandon)
      observer?.disconnect()
      scroller.removeEventListener('scroll', update)
      source.removeEventListener('dsh:chat-reveal', search)
      delete source.dataset.chatVirtual
      column[VIRTUAL_FLOW] = undefined
    }
  }, [range, grouped, entries, layout, start, end, before, large, setDisclosureOpen])
  return { marker, start, end, before, after, memberTarget: range.memberTarget }
}
