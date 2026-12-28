/** A positioning gesture owns one mounted occurrence and never changes the browser selection. */
import type { BookmarkPosition } from '../../bookmark-types.ts'
import type { BookmarkViewport } from './viewport.ts'
import type { BookmarkMove } from './keys.ts'
import { capturePosition, movePosition, resolveCharacter, settlePosition, viewport } from './position.ts'
import { ribbon } from './glyph.ts'
import css from './markers.module.css'

function locate(view: BookmarkViewport, position: BookmarkPosition) {
  if (view.sessionId !== position.sessionId || !view.root.isConnected) return
  for (const row of view.root.querySelectorAll<HTMLElement>('[data-chat-node-key]')) {
    if (row.dataset.chatNodeKey !== position.key || row.dataset.chatGroupPart !== position.part) continue
    const resolved = resolveCharacter(row, position)
    if (!resolved) continue
    const rect = resolved.range.getBoundingClientRect()
    const bounds = viewport(view.scrollport)
    if (!rect.height || rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue
    const block = resolved.range.startContainer.parentElement?.closest('p,li,td,th,pre,h1,h2,h3,h4,h5,h6,blockquote')
    const box = (block ?? row).getBoundingClientRect()
    const outer = row.getBoundingClientRect()
    const height = bounds.bottom - bounds.top
    const ratio = Math.max(0, Math.min(1, (rect.top - bounds.top) / Math.max(1, height)))
    return { rect, box, outer, ratio, bounds }
  }
  return undefined
}

function overlay(view: BookmarkViewport, committed: boolean) {
  const layer = view.root.querySelector<HTMLElement>('[data-bookmark-layer]')
  if (!layer) return
  const doc = layer.ownerDocument
  const line = doc.createElement('div')
  line.className = css.cursor ?? ''
  line.setAttribute('aria-hidden', 'true')
  if (committed) line.dataset.committed = ''
  else {
    line.dataset.bookmarkCursor = ''
    const ns = 'http://www.w3.org/2000/svg'
    const icon = doc.createElementNS(ns, 'svg')
    icon.setAttribute('width', '18')
    icon.setAttribute('height', '18')
    icon.setAttribute('viewBox', '0 0 24 24')
    const path = doc.createElementNS(ns, 'path')
    path.setAttribute('d', ribbon)
    icon.append(path)
    line.append(icon)
  }
  layer.append(line)
  return {
    line,
    draw(position: BookmarkPosition) {
      const hit = locate(view, position)
      line.hidden = !hit
      if (!hit) return
      const { rect, box, outer, bounds } = hit
      const origin = layer.getBoundingClientRect()
      const left = Math.max(origin.left, outer.left - 4)
      const top = Math.max(bounds.top, rect.top - 2)
      line.style.top = `${top - origin.top}px`
      line.style.left = `${left - origin.left}px`
      line.style.width = `${Math.max(0, Math.min(origin.right, outer.right, box.right + 4) - left)}px`
      line.style.height = `${Math.min(bounds.bottom, rect.bottom + 2) - top}px`
      return { ...position, ratio: hit.ratio }
    },
  }
}

/** Track a visible target and restore the departure viewport on cancellation. */
export class BookmarkCursor {
  private readonly last = new WeakMap<BookmarkViewport, { position: BookmarkPosition; top: number }>()
  private flash?: (() => void) | undefined
  private gesture: {
    view: BookmarkViewport
    position: BookmarkPosition
    remember: (port: HTMLElement) => void
    refresh(): BookmarkPosition | undefined
    stop(restore: boolean): void
  } | undefined

  /** Current occurrence, used to invalidate an unmounted gesture. */
  get view(): BookmarkViewport | undefined { return this.gesture?.view }

  /** Remember a successful jump or an explicitly chosen target while the user stays there.
   * @param view - occurrence showing the target.
   * @param position - verified coordinate.
   * @param highlight - show transient feedback on save or jump.
   */
  remember(view: BookmarkViewport, position: BookmarkPosition, highlight = true): void {
    this.last.set(view, { position, top: view.scrollport.scrollTop })
    this.flash?.()
    if (!highlight || !view.root.querySelector('[data-chat-node-key]')) return
    const paint = overlay(view, true)
    if (!paint) return
    paint.draw(position)
    const stop = () => {
      clearTimeout(timer)
      view.root.removeEventListener('scroll', stop, true)
      port.removeEventListener('scroll', moved)
      paint.line.remove()
      this.flash = undefined
    }
    const port = view.scrollport
    const top = port.scrollTop
    const moved = () => { if (port.scrollTop !== top) stop() }
    const timer = setTimeout(stop, 900)
    port.addEventListener('scroll', moved)
    view.root.addEventListener('scroll', stop, true)
    this.flash = stop
  }

  /** Preview without scrolling or modifying the selection.
   * @param view - visible Chat occurrence.
   * @param initial - selection or center fallback.
   * @returns Whether the target is visible and measurable.
   */
  start(view: BookmarkViewport, initial: BookmarkPosition): boolean {
    this.cancel()
    this.flash?.()
    const { root, scrollport } = view
    const paint = overlay(view, false)
    if (!paint) return false
    const top = scrollport.scrollTop
    const selection = root.ownerDocument.getSelection()
    const selected = selection?.rangeCount && !selection.isCollapsed && root.contains(selection.getRangeAt(0).commonAncestorContainer)
    const previous = this.last.get(view)
    const prior = !selected && previous?.top === top ? previous.position : undefined
    const position = (prior && paint.draw(prior)) ?? paint.draw(initial)
    if (!position) { paint.line.remove(); return false }
    const nested = new Map<HTMLElement, [number, number]>()
    const remember = (node: HTMLElement) => {
      if (!nested.has(node)) nested.set(node, [node.scrollTop, node.scrollLeft])
    }
    const resume = view.pauseForBookmark?.()
    const listener = new AbortController()
    let frame = 0
    const refresh = () => {
      const current = this.gesture
      if (!current || current.view !== view || view.scrollport !== scrollport) return
      const settled = settlePosition(root, current.position)
      if (settled === 'invalid') { paint.line.hidden = true; return }
      const result = paint.draw(settled ?? current.position)
      if (result) current.position = result
      return result
    }
    const update = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; refresh() })
    }
    const mutations = new MutationObserver((records) => {
      if (records.some(record => !paint.line.parentElement?.contains(record.target))) update()
    })
    mutations.observe(root, { childList: true, subtree: true, characterData: true })
    const resize = new ResizeObserver(update)
    resize.observe(root)
    resize.observe(scrollport)
    scrollport.addEventListener('scroll', update, { signal: listener.signal, capture: true, passive: true })
    this.gesture = { view, position, refresh, remember, stop(restore) {
      listener.abort()
      mutations.disconnect()
      resize.disconnect()
      cancelAnimationFrame(frame)
      paint.line.remove()
      if (!restore || !root.isConnected || view.scrollport !== scrollport) return
      for (const [node, [y, x]] of nested) if (node.isConnected) { node.scrollTop = y; node.scrollLeft = x }
      scrollport.scrollTop = top
      resume?.()
    } }
    return true
  }

  /** Move without replacing the selection or assigning a letter.
   * @param direction - physical navigation action from the fixed input handler.
   */
  move(direction: BookmarkMove): void {
    const gesture = this.gesture
    if (!gesture) return
    const { view, position } = gesture
    const { root, scrollport } = view
    let next: BookmarkPosition | undefined
    if (direction === 'pageUp' || direction === 'pageDown') {
      const bounds = viewport(scrollport)
      const top = scrollport.scrollTop
      scrollport.scrollTop += (direction === 'pageUp' ? -1 : 1) * (bounds.bottom - bounds.top) * 0.9
      if (scrollport.scrollTop === top) return
      next = capturePosition(root, scrollport, position, undefined, true)
      if (!next) scrollport.scrollTop = top
    } else next = movePosition(root, scrollport, position, direction, gesture.remember)
    if (!next) return
    gesture.position = next
    gesture.refresh()
  }

  /** Freeze the highlighted character for the asynchronous Host check.
   * @returns The currently visible, revalidated coordinate, or undefined if it changed.
   */
  take(): BookmarkPosition | undefined {
    const gesture = this.gesture
    if (!gesture) return
    const result = gesture.refresh()
    if (result) this.remember(gesture.view, result, false)
    this.gesture = undefined
    gesture.stop(!result)
    return result
  }

  /** Close the positioning UI, restoring scroll state unless ownership has changed.
   * @param restore - whether the original occurrence still owns the viewport.
   */
  cancel(restore = true): void {
    const current = this.gesture
    this.gesture = undefined
    current?.stop(restore)
  }

  /** Release callbacks before the owning Client scope disappears. */
  dispose(): void {
    this.cancel(false)
    this.flash?.()
  }
}
