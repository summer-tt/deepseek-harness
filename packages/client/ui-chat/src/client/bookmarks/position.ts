/** Per-occurrence text coordinates in the rendered Chat. Only the caller authorizes history access. */
import type { BookmarkPosition } from '../../bookmark-types.ts'

type Source = Pick<BookmarkPosition, 'sessionId' | 'variant' | 'ownerId'>
const ROW = '[data-chat-node-key]'
const HIDDEN = '[hidden],[inert],[aria-hidden="true"],[data-turn-process-hidden="true"],details:not([open])'
const EXCLUDED = `${HIDDEN},button,[role="button"],input,textarea,select,svg,script,style,[data-secret],` +
  '[data-code-block-banner],[data-terminal-banner],[data-text-interaction-exclude],[data-bookmark-letter]'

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

function textOf(row: HTMLElement) {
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

function character(node: Text, offset: number) {
  const range = node.ownerDocument.createRange()
  range.setStart(node, offset)
  range.setEnd(node, offset + 1)
  return range
}

function viewport(scrollport: HTMLElement) {
  const rect = scrollport.getBoundingClientRect()
  const composer = scrollport.querySelector('[data-composer-seat]')?.getBoundingClientRect()
  const bottom = composer && composer.top > rect.top ? Math.min(rect.bottom, composer.top) : rect.bottom
  return { top: rect.top, bottom, line: rect.top + (bottom - rect.top) / 4 }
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

// Inspect only the chosen row. Binary search inside long code / terminal text runs by painted line.
function readingOffset(nodes: Text[], line: number) {
  let start = 0
  let best: number | undefined
  let distance = Infinity
  for (const node of nodes) {
    const range = node.ownerDocument.createRange()
    range.selectNodeContents(node)
    const rect = range.getBoundingClientRect()
    const gap = Math.max(rect.top - line, line - rect.bottom, 0)
    if (rect.height > 0 && gap < distance) {
      let low = 0
      let high = node.length - 1
      const y = Math.min(rect.bottom - 0.5, line)
      while (low < high) {
        const middle = (low + high) >>> 1
        if (character(node, middle).getBoundingClientRect().bottom <= y) low = middle + 1
        else high = middle
      }
      best = start + low
      if (gap === 0) break
      distance = gap
    }
    start += node.length
  }
  return best
}

function nearestRow(root: HTMLElement, view: ReturnType<typeof viewport>) {
  const visible: { row: HTMLElement; gap: number }[] = []
  for (const row of rows(root)) {
    const rect = row.getBoundingClientRect()
    const group = row.closest('[data-step-process-body]')?.getBoundingClientRect()
    const top = Math.max(rect.top, view.top, group?.top ?? view.top)
    const bottom = Math.min(rect.bottom, view.bottom, group?.bottom ?? view.bottom)
    if (bottom <= top) continue
    visible.push({ row, gap: Math.max(top - view.line, view.line - bottom, 0) })
  }
  return visible.sort((a, b) => a.gap - b.gap).find(item => textOf(item.row).nodes.length)?.row
}

/**
 * Capture an explicit target, normalized selection start, keyboard target or viewport reading line.
 * @param root - active Chat occurrence.
 * @param scrollport - outer reading area containing this occurrence.
 * @param source - Session and presentation selected by the caller.
 * @param target - explicit paragraph or code line from a menu.
 * @returns A row-relative UTF-16 offset or undefined for an unavailable target.
 */
export function capturePosition(
  root: HTMLElement, scrollport: HTMLElement, source: Source, target?: Element,
): BookmarkPosition | undefined {
  const doc = root.ownerDocument
  const view = viewport(scrollport)
  const selection = doc.getSelection()
  let range: Range | undefined
  if (!target && selection?.rangeCount && !selection.isCollapsed) {
    const selected = selection.getRangeAt(0)
    if (root.contains(selected.commonAncestorContainer)) {
      const rect = selected.getClientRects()[0]
      if (!rect || (rect.bottom > view.top && rect.top < view.bottom)) range = selected
    }
  }
  const focus = doc.activeElement
  if (!target && !range && focus && root.contains(focus) && focus.closest(ROW) && !focus.closest(EXCLUDED)) target = focus
  const start = range?.startContainer
  const element = start?.nodeType === Node.ELEMENT_NODE ? start as Element : start?.parentElement
  const requested = target ?? element
  const row = requested ? requested.closest<HTMLElement>(ROW) : nearestRow(root, view)
  if (!row || !root.contains(row) || row.closest(HIDDEN)) return undefined
  const { chatNodeKey: key, chatGroupPart: part, chatReadingSeq, chatAnchorSeq, chatTurnStartSeq } = row.dataset
  const durable = seqOf(chatReadingSeq)
  const seq = durable ?? seqOf(chatAnchorSeq)
  if (!key || seq === undefined) return undefined
  const { text, nodes } = textOf(row)
  if (target) {
    range = doc.createRange()
    range.selectNodeContents(target)
  }
  const offset = range ? selectedOffset(nodes, range) : readingOffset(nodes, view.line)
  if (offset === undefined || offset >= text.length) return undefined
  const turnSeq = seqOf(chatTurnStartSeq)
  const disclosures = disclosuresOf(row.dataset.chatDisclosures)
  return {
    sessionId: source.sessionId, variant: source.variant, ...(source.ownerId && { ownerId: source.ownerId }),
    seq, key, ...(turnSeq !== undefined && { turnSeq }), ...(part && { part }),
    offset, fingerprint: fingerprint(text, offset), ...(durable === undefined && { pending: true }),
    ...(disclosures && { disclosures }),
  }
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
  let local = offset
  for (const node of nodes) {
    if (local < node.length) return { range: character(node, local), text }
    local -= node.length
  }
  return undefined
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
  return resolved.text.slice(Math.max(0, position.offset - 24), position.offset + 96).replace(/\s+/g, ' ').trim() || undefined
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
  for (let parent = range.startContainer.parentElement; parent && parent !== scrollport; parent = parent.parentElement) {
    if (parent.scrollHeight <= parent.clientHeight && parent.scrollWidth <= parent.clientWidth) continue
    const style = parent.ownerDocument.defaultView?.getComputedStyle(parent)
    const box = parent.getBoundingClientRect()
    const rect = range.getBoundingClientRect()
    if (style && /auto|scroll/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight) {
      parent.scrollTop += rect.top - box.top - parent.clientHeight / 4
    }
    if (style && /auto|scroll/.test(style.overflowX) && (rect.left < box.left || rect.right > box.right)) {
      parent.scrollLeft += rect.left - box.left - parent.clientWidth / 4
    }
  }
  scrollport.scrollTop += range.getBoundingClientRect().top - viewport(scrollport).line
  return true
}
