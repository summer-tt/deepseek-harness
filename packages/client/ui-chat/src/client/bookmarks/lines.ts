/** Resolve painted text lines without inserting markers into React-owned content. */
type View = { top: number; bottom: number; line: number }
type Hit = { offset: number; rect: DOMRect }
const headingSelector = 'h1,h2,h3,h4,h5,h6,[role="heading"]'
const block = `${headingSelector},p,li,blockquote,dd,dt,figcaption,[data-message-bubble],[data-terminal-output]`

/** Measure one UTF-16 coordinate, including both halves of a surrogate pair.
 * @param node - rendered text run.
 * @param offset - index within the run.
 * @returns A DOM range attached to the original text.
 */
export function character(node: Text, offset: number): Range {
  const range = node.ownerDocument.createRange()
  range.setStart(node, offset)
  range.setEnd(node, offset + ((node.data.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1))
  return range
}

// Find the first character whose vertical midpoint is on or below y. This keeps
// long single-node code blocks logarithmic in the number of UTF-16 units.
function lowerBound(node: Text, y: number): number {
  let low = 0
  let high = node.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const rect = character(node, mid).getBoundingClientRect()
    if (rect.top + rect.height / 2 < y) low = mid + 1
    else high = mid
  }
  return low
}

function hit(node: Text, index: number, step: number): Hit | undefined {
  while (index >= 0 && index < node.length && /\s/u.test(node.data.charAt(index))) index += step
  if (index < 0 || index >= node.length) return undefined
  const rect = character(node, index).getBoundingClientRect()
  if (!rect.height) return undefined
  // Moving up initially lands at the end of a line. Normalize both directions
  // to its first painted word so repeated up/down operations are reversible.
  let offset = lowerBound(node, rect.top)
  while (offset < index && /\s/u.test(node.data.charAt(offset))) offset++
  return { offset, rect: character(node, offset).getBoundingClientRect() }
}

function clippedView(node: Text, scrollport: HTMLElement, view: View): View {
  let { top, bottom } = view
  for (let el = node.parentElement; el && el !== scrollport; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight && !el.hasAttribute('data-step-process-body')) continue
    if (!el.hasAttribute('data-step-process-body') && !/auto|scroll|clip|hidden/.test(el.ownerDocument.defaultView?.getComputedStyle(el).overflowY ?? '')) continue
    const rect = el.getBoundingClientRect()
    top = Math.max(top, rect.top)
    bottom = Math.min(bottom, rect.bottom)
  }
  return { top, bottom, line: Math.max(top, Math.min(bottom, view.line)) }
}

/** Find the nearest visible, nonblank character line in a row.
 * @param nodes - readable text runs in document order.
 * @param scrollport - outer reading area.
 * @param view - vertical bounds and requested baseline.
 * @returns Row offset and distance, or undefined when clipped or empty.
 */
export function visibleLine(nodes: Text[], scrollport: HTMLElement, view: View): { offset: number; gap: number } | undefined {
  let start = 0
  let best: { offset: number; gap: number } | undefined
  for (const node of nodes) {
    const base = start
    start += node.length
    if (!node.data.trim()) continue
    const range = node.ownerDocument.createRange()
    range.selectNodeContents(node)
    const rect = range.getBoundingClientRect()
    if (!rect.height || rect.top >= view.bottom || rect.bottom <= view.top) continue
    const { top, bottom, line } = clippedView(node, scrollport, view)
    if (bottom <= top || rect.top >= bottom || rect.bottom <= top) continue
    const split = lowerBound(node, line)
    for (const at of [hit(node, split, 1), hit(node, split - 1, -1)]) {
      if (!at || at.rect.top >= bottom || at.rect.bottom <= top) continue
      const gap = Math.abs(at.rect.top + at.rect.height / 2 - view.line)
      if (!best || gap < best.gap) best = { offset: base + at.offset, gap }
    }
  }
  return best
}

function owner(node: Text) {
  const parent = node.parentElement
  return parent?.closest('pre,tr') ?? parent?.closest(block) ?? parent?.closest('[data-chat-node-key]')
}

/** Move within a row, skipping the starting block or the starting visual line.
 * @param nodes - readable runs of this row.
 * @param from - verified source range, possibly in another row.
 * @param direction - movement by block, title or visual line.
 * @returns An offset within this row, or undefined to continue to the next row.
 */
export function adjacentOffset(nodes: Text[], from: Range, direction: 'up' | 'down' | 'lineUp' | 'lineDown' | 'headingUp' | 'headingDown'): number | undefined {
  const step = direction.endsWith('Up') || direction === 'up' ? -1 : 1
  const lines = direction.startsWith('line')
  const headings = direction.startsWith('heading')
  const source = from.startContainer as Text
  const origin = owner(source)
  const current = nodes.indexOf(source)
  const rect = from.getBoundingClientRect()
  let index = current
  if (index === -1) index = step < 0 ? nodes.length - 1 : 0
  let chosen: { block: Element; at: Hit; index: number } | undefined
  for (; index >= 0 && index < nodes.length; index += step) {
    const node = nodes[index]
    if (!node || !node.data.trim()) continue
    const group = owner(node)
    if (!group || (headings && !group.matches(headingSelector))) continue
    if (chosen && chosen.block !== group) break
    let at: Hit | undefined
    if (group === origin) {
      if (!lines) continue
      at = step < 0 ? hit(node, lowerBound(node, rect.top) - 1, -1) : hit(node, lowerBound(node, rect.bottom), 1)
    } else {
      at = step < 0 && lines ? hit(node, node.length - 1, -1) : hit(node, 0, 1)
    }
    if (!at) continue
    if (lines && chosen && at.rect.bottom <= chosen.at.rect.top) break
    chosen = { block: group, at, index }
    if (step > 0) break
  }
  if (!chosen) return undefined
  return nodes.slice(0, chosen.index).reduce((offset, node) => offset + node.length, chosen.at.offset)
}
