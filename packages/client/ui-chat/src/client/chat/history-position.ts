/** Position and geometry for a reading window that is separate from the live tail. */
import type { ChatScrollPosition, ChatViewSlotProps } from '../contract/slots.ts'
import type { TurnRailItem } from './turn-rail-items.ts'
import type { ChatReadingWindow } from './use-chat-navigation.ts'

/** Maximum number of events in a single detached history read. */
export const PAGE_LENGTH = 256

/**
 * Resolve a saved row against the current history generation.
 * @param position - Saved row key, sequence and pixel offset.
 * @param cacheOnly - Restrict the read to authorized local data before opening.
 * @param rail - Turn anchors for positions saved without a page range.
 * @param readRange - Contiguous page reader.
 * @param readWindow - Turn reader when the Session has no range reader.
 * @returns A page containing the requested sequence, or undefined to resume ordinary paging.
 */
export function restorePage(
  position: ChatScrollPosition, cacheOnly: boolean, rail: readonly TurnRailItem[],
  readRange: ChatViewSlotProps['readRange'], readWindow: ChatViewSlotProps['readWindow'],
): ChatReadingWindow | Promise<ChatReadingWindow | undefined> | undefined {
  const { seq, historyPage } = position
  if (seq === undefined) return undefined
  const item = rail.findLast(mark => mark.anchor.kind === 'unloaded' && mark.anchor.seq <= seq)
  const turn = historyPage?.turn ?? item?.turn
  const start = historyPage?.start ?? (item?.anchor.kind === 'unloaded' ? item.anchor.seq : undefined)
  if (turn === undefined || start === undefined || !Number.isSafeInteger(turn) || turn < 0) return undefined
  const end = historyPage?.end ?? start + PAGE_LENGTH
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > seq || seq >= end
    || end - start > PAGE_LENGTH) return undefined
  if (cacheOnly && readRange === undefined) return undefined
  const page = readRange === undefined ? readWindow?.(start) : readRange(start, end, cacheOnly)
  const target = (window?: ChatReadingWindow): ChatReadingWindow | undefined => {
    if (window === undefined || !window.entries.some(entry => entry.event.seq === seq)) return undefined
    return { ...window, position, anchorTurn: turn, ...(item === undefined ? {} : { anchorItem: item }) }
  }
  return page instanceof Promise ? page.then(target) : target(page)
}

/**
 * Align the anchored row or the first visible row of its Turn.
 * @param list - Mounted detached list.
 * @param window - Page and requested position.
 * @returns Aligned element or null when the Turn has no visible rows.
 */
export function alignPage(list: HTMLElement, window: ChatReadingWindow): HTMLElement | null {
  const { position, anchorTurn } = window
  const rows = list.querySelectorAll<HTMLElement>(`[data-chat-turn="${String(anchorTurn)}"]:not([hidden]):not([hidden] *)`)
  const saved = position === undefined ? undefined : Array.from(rows).find(row => row.dataset.chatAnchorKey === position.anchorKey)
  const target = saved ?? rows[0]
  if (target === undefined) return null
  const port = scrollport(list)
  if (port.clientHeight === 0) target.scrollIntoView({ block: 'start' })
  else {
    const offset = saved === undefined ? 24 : position?.anchorTop ?? 24
    port.scrollTop += target.getBoundingClientRect().top - port.getBoundingClientRect().top - offset
  }
  return target
}

/**
 * Locate the scrollport shared with the live transcript.
 * @param list - Mounted list.
 * @returns Conversation scrollport or the standalone list itself.
 */
export function scrollport(list: HTMLElement): HTMLElement {
  return list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
}

/**
 * Capture a durable row within a detached page.
 * @param list - Mounted list.
 * @param window - Contiguous history range containing the row.
 * @param target - Explicit landing row, otherwise the first visible row.
 * @returns Restorable page position, or undefined without a durable anchor.
 */
export function pagePosition(list: HTMLElement, window: ChatReadingWindow, target?: HTMLElement): ChatScrollPosition | undefined {
  const port = scrollport(list)
  const bounds = port.getBoundingClientRect()
  if (target === undefined) {
    const rows = list.querySelectorAll<HTMLElement>('[data-chat-anchor-key][data-chat-reading-seq][data-chat-turn]:not([hidden]):not([hidden] *)')
    for (const row of rows) {
      const box = row.getBoundingClientRect()
      if (box.height > 0 && box.bottom > bounds.top && box.top < bounds.bottom) { target = row; break }
    }
  }
  if (target === undefined) return undefined
  const anchorKey = target.dataset.chatAnchorKey
  const seq = Number(target.dataset.chatReadingSeq)
  const turn = Number(target.dataset.chatTurn)
  if (anchorKey === undefined || !Number.isSafeInteger(seq) || !Number.isSafeInteger(turn)) return undefined
  const { startSeq, endSeq } = window
  const start = endSeq - startSeq <= PAGE_LENGTH ? startSeq : Math.max(startSeq, Math.min(seq - 32, endSeq - PAGE_LENGTH))
  return {
    seq, anchorKey, anchorTop: target.getBoundingClientRect().top - bounds.top, scrollTop: port.scrollTop,
    historyPage: { start, end: Math.min(endSeq, start + PAGE_LENGTH), turn },
  }
}

/**
 * Extend a history page on reader movement, including gestures on a short page.
 * @param list - Detached list receiving the gesture.
 * @param page - Current history range.
 * @param read - Fetch contiguous neighboring events.
 * @param holds - Check that the Session still authorizes a read.
 * @param publish - Commit the new range without moving its anchor.
 * @param current - Last saved position when layout is unavailable.
 * @param liveStart - First sequence already present in the live window.
 * @param leave - Return to the live window once both ranges meet.
 * @returns Disposer that removes listeners and invalidates pending reads.
 */
export function watchPageEdges(
  list: HTMLElement, page: ChatReadingWindow, read: NonNullable<ChatViewSlotProps['readRange']>,
  holds: NonNullable<ChatViewSlotProps['holdsHistoryAuthority']>, publish: (window: ChatReadingWindow) => boolean,
  current: () => ChatScrollPosition | null, liveStart: number | null, leave: () => void,
): () => void {
  const port = scrollport(list)
  let previous = port.scrollTop
  let active = true
  const isActive = () => active
  let pending = false
  const load = async (direction: number) => {
    if (!active || pending || direction === 0 || !holds(page.authority)) return
    const older = direction < 0
    if (older ? port.scrollTop > 48 : port.scrollHeight - port.scrollTop - port.clientHeight > 48) return
    if (!older && liveStart !== null && page.endSeq >= liveStart) { leave(); return }
    const start = older ? Math.max(0, page.startSeq - PAGE_LENGTH) : page.endSeq
    const end = older ? page.startSeq : start + PAGE_LENGTH
    if (start === end) return
    pending = true
    let next: ChatReadingWindow | undefined
    try {
      next = await read(start, end, false)
    } catch (_error) {
      // A failed adjacent read leaves the authorized page intact. The next gesture retries it.
      return
    } finally { pending = false }
    if (!isActive() || next === undefined || next.historyVersion !== page.historyVersion
      || !holds(next.authority) || !holds(page.authority)
      || next.startSeq !== start || next.endSeq <= start || next.endSeq > end || (older && next.endSeq !== end)) return
    const position = pagePosition(list, page) ?? current()
    if (position?.seq === undefined || position.historyPage === undefined) return
    // Keep the two neighboring pages around the seam. A displaced anchor cancels the change.
    const entries = older ? [...next.entries, ...page.entries.slice(0, PAGE_LENGTH)]
      : [...page.entries.slice(-PAGE_LENGTH), ...next.entries]
    const startSeq = entries[0]?.event.seq
    if (startSeq === undefined || !entries.every((entry, i) => entry.event.seq === startSeq + i)
      || position.seq < startSeq || position.seq >= startSeq + entries.length) return
    publish({ ...next, startSeq, endSeq: startSeq + entries.length, entries,
      anchorTurn: position.historyPage.turn, position })
  }
  const wheel = (event: WheelEvent) => {
    if (event.target instanceof Element && event.target.closest('[data-step-process-body]')) return
    void load(event.deltaY)
  }
  const scroll = () => {
    const delta = port.scrollTop - previous
    previous = port.scrollTop
    void load(delta)
  }
  const key = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.target !== port && event.target !== list) return
    if (event.key === 'PageUp' || event.key === 'ArrowUp') void load(-1)
    if (event.key === 'PageDown' || event.key === 'ArrowDown') void load(1)
  }
  let origin: number | undefined
  const begin = (event: TouchEvent) => { origin = event.touches.length === 1 ? event.touches[0]?.clientY : undefined }
  const finish = (event: TouchEvent) => {
    const y = event.changedTouches[0]?.clientY
    if (origin !== undefined && y !== undefined && Math.abs(origin - y) > 24 && port.scrollHeight <= port.clientHeight) {
      void load(origin - y)
    }
    origin = undefined
  }
  port.addEventListener('keydown', key)
  port.addEventListener('touchstart', begin, { passive: true })
  port.addEventListener('touchend', finish, { passive: true })
  port.addEventListener('wheel', wheel, { passive: true })
  port.addEventListener('scroll', scroll)
  return () => {
    active = false
    port.removeEventListener('keydown', key)
    port.removeEventListener('touchstart', begin)
    port.removeEventListener('touchend', finish)
    port.removeEventListener('wheel', wheel)
    port.removeEventListener('scroll', scroll)
  }
}
