/** Capture up to 200 Unicode code points of visible Chat text starting at an already verified bookmark offset. */
import type { BookmarkPosition } from '../../bookmark-types.ts'
import { resolveCharacter, textOf } from './position.ts'

/** Maximum number of Unicode code points in a saved excerpt. */
export const EXCERPT_LIMIT = 200
const ROW = '[data-chat-node-key]'
const BLOCK = 'h1,h2,h3,h4,h5,h6,[role="heading"],p,li,blockquote,dd,dt,figcaption,pre,tr,[data-terminal-output],[data-message-bubble]'
const SPACER = '[data-chat-virtual-spacer]'
const CLOCK = '[data-clock]'
const HIDDEN = '[hidden],[inert],[aria-hidden="true"],[data-turn-process-hidden="true"],details:not([open])'

function rowSeq(row: HTMLElement, position: BookmarkPosition): number | undefined {
  const value = Number(position.pending ? row.dataset.chatAnchorSeq : row.dataset.chatReadingSeq)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function matchesRow(row: HTMLElement, position: BookmarkPosition): boolean {
  return row.dataset.chatNodeKey === position.key && row.dataset.chatGroupPart === position.part
    && !row.closest(HIDDEN) && rowSeq(row, position) === position.seq
}

/** True when `row` belongs to the same Session and ConversationContent occurrence as `viewRoot` and is visible. */
function inSameView(viewRoot: HTMLElement, content: Element | null, position: BookmarkPosition, row: HTMLElement): boolean {
  if (!viewRoot.contains(row) || row.closest(HIDDEN)) return false
  if (row.closest('[data-conversation-content]') !== content) return false
  // Another Session's rows never participate (for example a nested side/subagent transcript).
  const historyHost = row.closest('[data-chat-history-session]')
  if (historyHost && historyHost.getAttribute('data-chat-history-session') !== position.sessionId) return false
  const sessionHost = content?.getAttribute('data-conversation-session')
  if (sessionHost && sessionHost !== position.sessionId) return false
  // Ignore rows rendered inside another Chat row (for example a child chat inside a tool card).
  if (row.parentElement?.closest(ROW)) return false
  return true
}

/**
 * Concatenate readable text runs of one row from a UTF-16 offset, joining separate block elements with a newline.
 * Action-bar `[data-clock]` nodes stay in the shared offset space (`cursor` advances by full node length)
 * but their text is never emitted; surrounding text blocks are joined without an action-bar separator.
 */
function rowExcerptText(row: HTMLElement, fromOffset: number): string {
  const { nodes } = textOf(row)
  let cursor = 0
  let out = ''
  let previousBlock: Element | null = null
  for (const node of nodes) {
    const nextCursor = cursor + node.length
    const inClock = node.parentElement?.closest(CLOCK) != null
    if (nextCursor <= fromOffset || inClock) { cursor = nextCursor; continue }
    const parent = node.parentElement
    const block = parent?.closest(BLOCK) ?? parent ?? row
    if (previousBlock && block !== previousBlock) out += '\n'
    previousBlock = block
    out += node.data.slice(Math.max(0, fromOffset - cursor))
    cursor = nextCursor
  }
  return out
}

function offsetInNodes(nodes: readonly Text[], node: Node, offset: number): number {
  let total = offset
  for (const item of nodes) {
    if (item === node) return total
    total += item.length
  }
  return total
}

/** True only for a visible virtual spacer with reserved height strictly between `from` and `to`. */
function unmountedGapBetween(from: Element, to: Element): boolean {
  const spacers = Array.from(from.ownerDocument.querySelectorAll(SPACER))
  return spacers.some((spacer) => {
    if (spacer.hasAttribute('hidden') || from.contains(spacer) || to.contains(spacer)) return false
    const afterFrom = (from.compareDocumentPosition(spacer) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    const beforeTo = (spacer.compareDocumentPosition(to) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    if (!afterFrom || !beforeTo) return false
    const height = spacer.getBoundingClientRect().height
      || Number.parseFloat((spacer as HTMLElement).style.height || '0')
    return height > 0
  })
}

/**
 * Read up to 200 Unicode code points from the verified anchor character across visible blocks and mounted rows of one view.
 * Never pads backward, never crosses a non-empty virtual-scroll spacer, and never enters hidden UI or another Session.
 * @param viewRoot - mounted Chat root that contains the target row.
 * @param position - bookmark coordinate; its row and character fingerprint must resolve.
 * @returns Up to 200 code points (empty string when no readable text remains at the anchor), or undefined when unverifiable.
 */
export function readExcerpt(viewRoot: HTMLElement, position: BookmarkPosition): string | undefined {
  const content = viewRoot.closest('[data-conversation-content]')
  const rows = Array.from(viewRoot.querySelectorAll<HTMLElement>(ROW))
    .filter(row => inSameView(viewRoot, content, position, row))
  const index = rows.findIndex(row => matchesRow(row, position))
  if (index < 0) return undefined
  const first = rows[index]
  if (!first) return undefined
  const resolved = resolveCharacter(first, position)
  if (!resolved || resolved.range.startContainer.nodeType !== Node.TEXT_NODE) return undefined
  const startOffset = offsetInNodes(textOf(first).nodes, resolved.range.startContainer, resolved.range.startOffset)
  if (startOffset !== position.offset) return undefined
  const pieces: string[] = []
  let count = 0
  const append = (text: string): void => {
    for (const char of text) {
      if (count >= EXCERPT_LIMIT) return
      pieces.push(char)
      count++
    }
  }
  append(rowExcerptText(first, startOffset))
  let previousSeat: HTMLElement = first
  for (let i = index + 1; i < rows.length && count < EXCERPT_LIMIT; i++) {
    const next = rows[i]
    if (!next || !inSameView(viewRoot, content, position, next) || unmountedGapBetween(previousSeat, next)) break
    const text = rowExcerptText(next, 0)
    previousSeat = next
    if (!text.trim()) continue
    append(`\n${text}`)
  }
  return pieces.join('')
}
