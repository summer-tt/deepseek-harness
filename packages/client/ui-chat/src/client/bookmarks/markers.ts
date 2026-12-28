/** Gutter buttons for mounted bookmark targets in one Chat occurrence. */
import type { Bookmark } from '../../bookmark-types.ts'
import { addBookmarkGlyph } from './glyph.ts'
import { resolveCharacter } from './position.ts'
import css from './markers.module.css'

type Mark = Pick<Bookmark, 'letter' | 'position'>
const PARAGRAPH = 'pre .line,p,li,h1,h2,h3,h4,h5,h6,blockquote,td,pre,[data-message-bubble],[data-terminal-output]'
const ROW = '[data-chat-node-key]'

/**
 * Bind a gutter to one occurrence. Virtual rows can be replaced without changing the bookmark set.
 * @param root - Chat root containing the rendered rows.
 * @param scrollport - outer viewport owning this Chat.
 * @param onOpen - open an existing mark, or choose a letter for an explicit paragraph.
 * @param addLabel - localized accessible name for the paragraph action.
 * @returns Update and teardown methods for the view owner.
 */
export function mountMarkers(root: HTMLElement, scrollport: HTMLElement,
  onOpen: (letter: string, anchor: HTMLElement, target?: Element) => void, addLabel?: string): {
  update(marks: readonly Mark[]): void
  dispose(): void
} {
  const doc = root.ownerDocument
  const win = doc.defaultView ?? window
  const layer = doc.createElement('div')
  layer.className = css.layer ?? ''
  layer.dataset.bookmarkLayer = ''
  root.append(layer)
  let marks: readonly Mark[] = []
  let paragraph: Element | undefined
  let frame: number | undefined
  const buttons = new Map<string, HTMLButtonElement>()
  const observed = new Set<HTMLElement>()
  const ranges = new Map<string, { row: HTMLElement; range: Range }>()

  function buttonFor(letter: string) {
    const existing = buttons.get(letter)
    if (existing) return existing
    const button = doc.createElement('button')
    button.type = 'button'
    button.dataset.bookmarkLetter = letter
    button.className = css.marker ?? ''
    if (letter) button.textContent = letter
    else {
      button.append(addBookmarkGlyph(doc))
      if (addLabel) {
        button.setAttribute('aria-label', addLabel)
        button.title = addLabel
      }
    }
    button.onclick = () => {
      if (letter) onOpen(letter, button)
      else if (paragraph && root.contains(paragraph)) onOpen('', button, paragraph)
    }
    layer.append(button)
    buttons.set(letter, button)
    return button
  }

  // A text range has no CSS anchor. Only remeasure marks when their rows or layout change.
  function draw() {
    frame = undefined
    const positions = new Map<string, { x: number; y: number }>()
    const box = layer.getBoundingClientRect()
    const viewport = scrollport.getBoundingClientRect()
    const tracked = new Set<HTMLElement>()
    let seats: HTMLElement[] | undefined
    function place(letter: string, row: HTMLElement, rect: DOMRect) {
      if (!rect.height) return
      const bounds = row.getBoundingClientRect()
      if (rect.top >= bounds.bottom || rect.bottom <= bounds.top || rect.top >= viewport.bottom || rect.bottom <= viewport.top) return
      const group = row.closest('[data-step-process-body]')?.getBoundingClientRect()
      if (group && (rect.top >= group.bottom || rect.bottom <= group.top)) return
      const x = Math.max(viewport.left, box.left, bounds.left - 24)
      const y = rect.top - box.top
      const near = Array.from(positions.values()).filter(other => Math.abs(other.y - y) < 22)
      if (!letter && near.length) return
      const left = Math.max(viewport.left, box.left)
      let nextX = x
      let nextY = y
      while (Array.from(positions.values()).some(other => Math.abs(other.y - nextY) < 22
        && Math.abs(other.x + box.left - nextX) < 22)) {
        nextX -= 22
        if (nextX < left) {
          nextX = x
          nextY += 22
        }
      }
      positions.set(letter, { x: nextX - box.left, y: nextY })
    }
    for (const { letter, position } of marks) {
      let target = ranges.get(letter)
      if (!target) {
        seats ??= Array.from(root.querySelectorAll<HTMLElement>(ROW))
        const row = seats.find(seat => seat.dataset.chatNodeKey === position.key && seat.dataset.chatGroupPart === position.part
          && !seat.closest('[hidden],[aria-hidden="true"]'))
        if (!row) continue
        const resolved = resolveCharacter(row, position)
        if (!resolved) continue
        target = { row, range: resolved.range }
        ranges.set(letter, target)
      }
      tracked.add(target.row)
      place(letter, target.row, target.range.getBoundingClientRect())
    }
    if (paragraph && root.contains(paragraph)) {
      const row = paragraph.closest<HTMLElement>(ROW)
      if (row) place('', row, paragraph.getBoundingClientRect())
    }
    for (const row of observed) {
      if (tracked.has(row)) continue
      resize?.unobserve(row)
      observed.delete(row)
    }
    for (const row of tracked) {
      if (observed.has(row)) continue
      resize?.observe(row)
      observed.add(row)
    }
    for (const [letter, button] of buttons) {
      if (positions.has(letter)) continue
      button.remove()
      buttons.delete(letter)
    }
    for (const [letter, { x, y }] of positions) {
      const button = buttonFor(letter)
      button.style.transform = `translate(${x}px, ${y}px)`
    }
  }

  function schedule() {
    if (frame === undefined && (marks.length || paragraph || buttons.size)) frame = win.requestAnimationFrame(draw)
  }
  function point(event: PointerEvent) {
    if (!(event.target instanceof win.Element) || layer.contains(event.target)) return
    const next = event.target.closest(PARAGRAPH)
    if (!next?.closest(ROW) || next.closest('[data-secret],[hidden],[aria-hidden="true"]') || paragraph === next) return
    paragraph = next
    schedule()
  }
  function leave() {
    paragraph = undefined
    schedule()
  }
  const resize = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(schedule) : undefined
  resize?.observe(root)
  const mutations = new win.MutationObserver((records) => {
    if (!records.some(record => !layer.contains(record.target))) return
    for (const [letter, { row }] of ranges) {
      if (!root.contains(row) || records.some(change => row.contains(change.target)
        || (change.type === 'attributes' && (change.target as Element).contains(row)))) ranges.delete(letter)
    }
    schedule()
  })
  mutations.observe(root, { childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['data-chat-reading-seq', 'data-chat-anchor-seq', 'data-chat-node-key', 'data-chat-group-part',
      'data-turn-process-hidden', 'hidden', 'aria-hidden', 'open', 'inert', 'data-secret'] })
  scrollport.addEventListener('scroll', schedule, true)
  root.addEventListener('pointerover', point)
  root.addEventListener('pointerleave', leave)
  return {
    update(next: readonly Mark[]) {
      ranges.clear()
      marks = next
      schedule()
    },
    dispose() {
      mutations.disconnect()
      resize?.disconnect()
      scrollport.removeEventListener('scroll', schedule, true)
      root.removeEventListener('pointerover', point)
      root.removeEventListener('pointerleave', leave)
      if (frame !== undefined) win.cancelAnimationFrame(frame)
      layer.remove()
      buttons.clear()
      ranges.clear()
      observed.clear()
      paragraph = undefined
      marks = []
    },
  }
}
