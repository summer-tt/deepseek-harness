/** Per-occurrence text coordinates in the rendered Chat. Only the caller authorizes history access. */
import type { BookmarkPosition } from '../../bookmark-types.ts'
import { adjacentOffset, character, visibleLine } from './lines.ts'

type Source = Pick<BookmarkPosition, 'sessionId' | 'variant' | 'ownerId'>
const ROW = '[data-chat-node-key]'
const HIDDEN = '[hidden],[inert],[aria-hidden="true"],[data-turn-process-hidden="true"],details:not([open])'
const EXCLUDED = `${HIDDEN},button,[role="button"],input,textarea,select,svg,script,style,[data-secret],` +
  '[data-code-block-banner],[data-terminal-banner],[data-text-interaction-exclude],[data-bookmark-letter],' +
  '[role="status"][aria-live]:has(+ [data-turn-process])'

function seqOf(value: string | undefined) {
  if (!value) return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

function rows(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>(ROW)).filter(row => !row.closest(HIDDEN))
}

function disclosuresOf(raw: string | undefined): readonly string[] | undefined {
  if (!raw) return undefined
  let ids: unknown
  try {
    ids = JSON.parse(raw)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return undefined
  }
  if (Array.isArray(ids) && ids.length && ids.every(id => typeof id === 'string')) return ids
  return undefined
}

function matches(row: HTMLElement, p: BookmarkPosition) {
  return row.dataset.chatNodeKey === p.key && row.dataset.chatGroupPart === p.part && !row.closest(HIDDEN)
}

/**
 * Collect readable text runs of one row in document order, excluding controls, secrets and hidden subtrees.
 * @param row - Chat row element whose readable text is collected.
 * @returns the readable text nodes and their concatenated text.
 */
export function textOf(row: HTMLElement): { readonly nodes: Text[]; readonly text: string } {
  const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  const parts: string[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement
    if (!parent || !node.nodeValue || parent.closest(EXCLUDED) || parent.closest(ROW) !== row) continue
    nodes.push(node as Text)
    parts.push(node.nodeValue)
  }
  return { nodes, text: parts.join('') }
}

// Store the right context length so appending a streaming suffix cannot invalidate the old prefix.
function fingerprint(text: string, offset: number, count = Math.min(32, text.length - offset)) {
  const context = text.slice(Math.max(0, offset - 32), offset + count)
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let i = 0; i < context.length; i++) {
    const unit = context.charCodeAt(i)
    first = Math.imul(first ^ unit, 0x01000193)
    second = Math.imul(second ^ unit, 0x85ebca6b)
  }
  return count.toString(16).padStart(2, '0') + (first >>> 0).toString(16).padStart(8, '0')
    + (second >>> 8).toString(16).padStart(6, '0')
}

/** Measure the unobscured reading area.
 * @param scrollport - Chat scroll owner.
 * @returns Visible bounds and their vertical midpoint in window coordinates.
 */
export function viewport(scrollport: HTMLElement): { top: number; bottom: number; line: number } {
  const rect = scrollport.getBoundingClientRect()
  const composer = scrollport.querySelector('[data-composer-seat]')?.getBoundingClientRect()
  const bottom = composer && composer.top > rect.top ? Math.min(rect.bottom, composer.top) : rect.bottom
  return { top: rect.top, bottom, line: (rect.top + bottom) / 2 }
}

function selectedOffset(nodes: Text[], range: Range) {
  let start = 0
  for (const node of nodes) {
    if (node === range.startContainer) return start + range.startOffset
    if (range.intersectsNode(node)) return start
    start += node.length
  }
  return undefined
}

function nearest(root: HTMLElement, scrollport: HTMLElement, source: Source, view: ReturnType<typeof viewport>) {
  let best: BookmarkPosition | undefined
  let gap = Infinity
  for (const row of rows(root)) {
    const rect = row.getBoundingClientRect()
    const group = row.closest('[data-step-process-body]')?.getBoundingClientRect()
    const top = Math.max(rect.top, view.top, group?.top ?? view.top)
    const bottom = Math.min(rect.bottom, view.bottom, group?.bottom ?? view.bottom)
    if (bottom <= top || top - view.line >= gap || view.line - bottom >= gap) continue
    const content = textOf(row)
    const hit = visibleLine(content.nodes, scrollport, view)
    if (!hit || hit.gap >= gap) continue
    const position = coordinate(row, scrollport, source, content, hit.offset)
    if (!position) continue
    best = position
    gap = hit.gap
  }
  return best
}

/**
 * Capture an explicit target, normalized selection start or the nearest visible line to the center.
 * @param root - active Chat occurrence.
 * @param scrollport - outer reading area containing this occurrence.
 * @param source - Session and presentation selected by the caller.
 * @param target - explicit paragraph or code line from a menu.
 * @param centerOnly - ignore a previous selection after paging the cursor.
 * @returns A row-relative UTF-16 offset or undefined for an unavailable target.
 */
export function capturePosition(
  root: HTMLElement, scrollport: HTMLElement, source: Source, target?: Element, centerOnly = false,
): BookmarkPosition | undefined {
  const doc = root.ownerDocument
  const view = viewport(scrollport)
  if (centerOnly) return nearest(root, scrollport, source, view)
  const selection = doc.getSelection()
  let range: Range | undefined
  if (!target && selection?.rangeCount && !selection.isCollapsed) {
    const selected = selection.getRangeAt(0)
    if (root.contains(selected.commonAncestorContainer)) {
      const rect = selected.getClientRects()[0]
      if (!rect || (rect.bottom > view.top && rect.top < view.bottom)) range = selected
    }
  }
  const start = range?.startContainer
  const element = start?.nodeType === Node.ELEMENT_NODE ? start as Element : start?.parentElement
  const requested = target ?? element
  if (!requested) return nearest(root, scrollport, source, view)
  const row = requested.closest<HTMLElement>(ROW)
  if (!row || !root.contains(row) || requested.closest(EXCLUDED)) return undefined
  if (target) {
    range = doc.createRange()
    range.selectNodeContents(target)
  }
  const content = textOf(row)
  const offset = range && selectedOffset(content.nodes, range)
  if (offset === undefined) return undefined
  return coordinate(row, scrollport, source, content, offset)
}

function coordinate(row: HTMLElement, scrollport: HTMLElement, source: Source,
  content: ReturnType<typeof textOf>, offset: number, move?: (range: Range) => void): BookmarkPosition | undefined {
  const { chatNodeKey: key, chatGroupPart: part, chatReadingSeq, chatAnchorSeq, chatTurnStartSeq } = row.dataset
  const durable = seqOf(chatReadingSeq)
  const seq = durable ?? seqOf(chatAnchorSeq)
  if (!key || seq === undefined) return undefined
  const { text, nodes } = content
  const range = characterAt(nodes, offset)
  if (!range) return undefined
  move?.(range)
  const rect = range.getBoundingClientRect()
  const { top, bottom } = viewport(scrollport)
  const ratio = Math.min(1, Math.max(0, (rect.top - top) / (bottom - top)))
  const turnSeq = seqOf(chatTurnStartSeq)
  const disclosures = disclosuresOf(row.dataset.chatDisclosures)
  return {
    sessionId: source.sessionId, variant: source.variant, ...(source.ownerId && { ownerId: source.ownerId }),
    seq, key, ...(turnSeq !== undefined && { turnSeq }), ...(part && { part }),
    offset, fingerprint: fingerprint(text, offset), ...(durable === undefined && { pending: true }),
    ...(rect.height && bottom > top && { ratio }),
    ...(disclosures && { disclosures }),
  }
}

type Direction = 'up' | 'down' | 'lineUp' | 'lineDown' | 'headingUp' | 'headingDown' | 'home' | 'end'

/** Move a verified reading cursor among mounted rows without changing the DOM selection.
 * @param root - active Chat occurrence.
 * @param scrollport - outer reading area.
 * @param position - last verified cursor.
 * @param direction - requested block, line, heading or viewport movement.
 * @param remember - record the initial displacement of a nested scrollport before moving it.
 * @returns A coordinate after minimal scrolling, or undefined at a boundary or stale anchor.
 */
export function movePosition(root: HTMLElement, scrollport: HTMLElement, position: BookmarkPosition,
  direction: Direction, remember?: (port: HTMLElement) => void): BookmarkPosition | undefined {
  if (direction === 'home' || direction === 'end') {
    const view = viewport(scrollport)
    view.line = direction === 'home' ? view.top : view.bottom
    return nearest(root, scrollport, position, view)
  }
  const mounted = rows(root)
  const index = mounted.findIndex(row => matches(row, position))
  const origin = mounted[index]
  const from = origin && resolveCharacter(origin, position)
  if (!from) return undefined
  const step = direction === 'up' || direction.endsWith('Up') ? -1 : 1
  for (let i = index; i >= 0 && i < mounted.length; i += step) {
    const row = mounted[i]
    if (!row) continue
    const content = textOf(row)
    const offset = adjacentOffset(content.nodes, from.range, direction)
    if (offset === undefined) continue
    const result = coordinate(row, scrollport, position, content, offset, (range) => {
      reveal(range, scrollport, undefined, remember)
    })
    if (result) return result
  }
  return undefined
}

function characterAt(nodes: Text[], offset: number) {
  for (const node of nodes) {
    if (offset < node.length) return character(node, offset)
    offset -= node.length
  }
  return undefined
}

/**
 * Reconstruct a character range without searching for similar text in other positions.
 * @param row - already mounted and authorized Chat seat.
 * @param position - coordinate to verify.
 * @returns The matching range and displayed text, excluding controls and secret spans.
 */
export function resolveCharacter(row: HTMLElement, position: BookmarkPosition): { range: Range; text: string } | undefined {
  if (!matches(row, position)) return undefined
  const seq = position.pending ? row.dataset.chatAnchorSeq : row.dataset.chatReadingSeq
  if (seqOf(seq) !== position.seq) return undefined
  const { text, nodes } = textOf(row)
  const { offset } = position
  const count = Number.parseInt(position.fingerprint.slice(0, 2), 16)
  if (offset < 0 || count < 1 || count > 32 || offset + count > text.length
    || fingerprint(text, offset, count) !== position.fingerprint) return undefined
  const range = characterAt(nodes, offset)
  return range && { range, text }
}

/**
 * Convert a live coordinate only when the same row and marked characters survived settlement.
 * @param root - mounted Session occurrence.
 * @param position - provisional coordinate.
 * @returns A durable replacement, invalid for changed content, or undefined while not ready.
 */
export function settlePosition(root: HTMLElement, position: BookmarkPosition): BookmarkPosition | 'invalid' | undefined {
  if (!position.pending) return undefined
  const row = rows(root).find(candidate => matches(candidate, position))
  if (!row) return undefined
  const seq = seqOf(row.dataset.chatReadingSeq)
  if (seq === undefined) return undefined
  const { pending: _pending, ...rest } = position
  const settled = { ...rest, seq }
  const resolved = resolveCharacter(row, settled)
  if (!resolved || seqOf(row.dataset.chatAnchorSeq) !== position.seq) return 'invalid'
  return { ...settled, fingerprint: fingerprint(resolved.text, position.offset) }
}

/**
 * Read a short excerpt only from the mounted occurrence, without fetching history.
 * @param root - authorized Chat occurrence.
 * @param position - target to validate.
 * @returns Display text near the marked character or undefined when unavailable.
 */
export function getPositionPreview(root: HTMLElement, position: BookmarkPosition): string | undefined {
  const row = rows(root).find(candidate => matches(candidate, position))
  const resolved = row && resolveCharacter(row, position)
  if (!resolved) return undefined
  const start = Math.max(0, position.offset - 24)
  const end = position.offset + 96
  const excerpt = resolved.text.slice(start, end).replace(/\s+/g, ' ').trim()
  if (!excerpt) return undefined
  return `${start ? '…' : ''}${excerpt}${end < resolved.text.length ? '…' : ''}`
}

/**
 * Align nested output scrollports before placing the character on the outer reading line.
 * @param row - exact seat returned by Chat navigation.
 * @param scrollport - outer scroll owner, never the enclosing page.
 * @param position - authorized bookmark.
 * @returns False if the seat or character cannot be verified and measured.
 */
export function restorePosition(row: HTMLElement, scrollport: HTMLElement, position: BookmarkPosition): boolean {
  const resolved = resolveCharacter(row, position)
  if (!resolved || !scrollport.contains(row)) return false
  const { range } = resolved
  if (!range.getBoundingClientRect().height) return false
  reveal(range, scrollport, position.ratio ?? 0.25)
  return true
}

function delta(start: number, end: number, min: number, max: number) {
  if (start < min) return start - min
  return Math.max(0, end - max)
}

function reveal(range: Range, scrollport: HTMLElement, ratio?: number, remember?: (port: HTMLElement) => void) {
  for (let parent = range.startContainer.parentElement; parent && parent !== scrollport; parent = parent.parentElement) {
    if (parent.scrollHeight <= parent.clientHeight && parent.scrollWidth <= parent.clientWidth) continue
    const style = parent.ownerDocument.defaultView?.getComputedStyle(parent)
    const box = parent.getBoundingClientRect()
    const rect = range.getBoundingClientRect()
    if (style && /auto|scroll/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight) {
      remember?.(parent)
      parent.scrollTop += ratio === undefined ? delta(rect.top, rect.bottom, box.top, box.bottom)
        : rect.top - box.top - parent.clientHeight / 4
    }
    if (style && /auto|scroll/.test(style.overflowX) && (rect.left < box.left || rect.right > box.right)) {
      remember?.(parent)
      parent.scrollLeft += delta(rect.left, rect.right, box.left, box.right)
    }
  }
  const { top, bottom } = viewport(scrollport)
  const rect = range.getBoundingClientRect()
  const offset = ratio === undefined ? delta(rect.top, rect.bottom, top, bottom) : rect.top - top - (bottom - top) * ratio
  if (offset) scrollport.scrollTop += offset
}
