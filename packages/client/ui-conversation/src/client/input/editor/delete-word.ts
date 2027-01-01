/** Focused-composer backward deletion over the public Lexical API with a caller-supplied start policy. */
import type { LexicalEditor } from 'lexical'
import {
  $addUpdateTag, $getSelection, $isRangeSelection, DELETE_CHARACTER_COMMAND,
  getNearestEditorFromDOMNode, HISTORY_PUSH_TAG,
} from 'lexical'
import { $isCommandChipNode } from './command-chip-node.tsx'
import type { CommandChipNode } from './command-chip-node.tsx'
import type { ComposerLayout, ComposerSegment } from './projection.ts'
import { $composerLayout, $detectOffsetOfPoint } from './projection.ts'
import { $replaceDetectSpanWithText } from './span-map.ts'

/** Horizontal whitespace accepted between an atomic chip and the end of its deletion range. */
const HORIZONTAL_WHITESPACE = /[\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/

/**
 * Create the grapheme segmenter used to reject ranges that split one grapheme cluster.
 * @returns the segmenter, or null when the runtime cannot create one.
 */
function createGraphemeSegmenter(): Intl.Segmenter | null {
  try {
    return new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  } catch {
    return null
  }
}

const graphemeSegmenter = createGraphemeSegmenter()

/**
 * Whether a UTF-16 offset splits a CRLF pair.
 * @param text - composer detect text.
 * @param index - candidate UTF-16 offset.
 * @returns whether the offset sits between CR and LF.
 */
function splitsCrlf(text: string, index: number): boolean {
  return index > 0 && index < text.length
    && text.charCodeAt(index - 1) === 0x0d && text.charCodeAt(index) === 0x0a
}

/**
 * Whether a UTF-16 offset lies on a grapheme cluster boundary.
 * @param segmenter - grapheme segmenter.
 * @param text - composer detect text.
 * @param index - candidate UTF-16 offset.
 * @returns whether a grapheme boundary lies at the offset.
 */
function isGraphemeBoundary(segmenter: Intl.Segmenter, text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true
  const segment = segmenter.segment(text).containing(index - 1)
  return segment !== undefined && segment.index + segment.segment.length === index
}

/**
 * Whether a range stays inside locally pure ASCII content when no grapheme segmenter exists.
 * @param text - composer detect text.
 * @param start - UTF-16 start offset.
 * @param end - UTF-16 end offset.
 * @returns whether the range and its immediate neighbors contain only ASCII code units.
 */
function isAsciiOnlyRange(text: string, start: number, end: number): boolean {
  if (start > 0 && text.charCodeAt(start - 1) >= 0x80) return false
  if (end < text.length && text.charCodeAt(end) >= 0x80) return false
  for (let index = start; index < end; index += 1) {
    if (text.charCodeAt(index) >= 0x80) return false
  }
  return true
}

/**
 * Whether a non-empty deletion range keeps grapheme clusters and CRLF pairs whole.
 * Without a grapheme segmenter only locally pure ASCII ranges are accepted.
 * @param text - composer detect text.
 * @param start - UTF-16 start offset.
 * @param end - UTF-16 end offset.
 * @returns whether the range boundaries are valid.
 */
function isValidDeletionRange(text: string, start: number, end: number): boolean {
  if (splitsCrlf(text, start) || splitsCrlf(text, end)) return false
  if (graphemeSegmenter === null) return isAsciiOnlyRange(text, start, end)
  return isGraphemeBoundary(graphemeSegmenter, text, start)
    && isGraphemeBoundary(graphemeSegmenter, text, end)
}

/**
 * Whether every code unit in a half-open range is horizontal whitespace.
 * @param text - composer detect text.
 * @param start - UTF-16 start offset.
 * @param end - UTF-16 end offset.
 * @returns whether the range is empty or contains only horizontal whitespace.
 */
function isHorizontalWhitespace(text: string, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    if (!HORIZONTAL_WHITESPACE.test(text.charAt(index))) return false
  }
  return true
}

/**
 * Delete one mapped detect span and record it as its own undo step.
 * @param start - span start.
 * @param end - span end.
 * @returns whether the span mapped and the edit applied.
 */
function $deleteSpan(start: number, end: number): boolean {
  if (!$replaceDetectSpanWithText({ start, end }, '')) return false
  $addUpdateTag(HISTORY_PUSH_TAG)
  return true
}

/**
 * Route an adjacent command chip through the existing two-step deletion guard.
 * @param editor - focused composer editor.
 * @param chip - command chip immediately left of the caret.
 * @param repeat - whether the keyboard gesture is a held-key repeat.
 * @returns true when the command is accepted.
 */
function $deleteCommandChip(editor: LexicalEditor, chip: CommandChipNode, repeat: boolean): boolean {
  if (repeat && editor.getElementByKey(chip.getKey())?.hasAttribute('data-selected') === true) return true
  editor.dispatchCommand(DELETE_CHARACTER_COMMAND, true)
  if (!chip.isAttached()) $addUpdateTag(HISTORY_PUSH_TAG)
  return true
}

/**
 * Validate a requested backward deletion range against the live composer segments
 * and apply it. No chip may be crossed, and a touched chip must start the range
 * and be followed only by horizontal whitespace. A reference or quote chip is
 * deleted whole with that whitespace, while a command chip removes separator
 * whitespace first and otherwise routes through its selection guard.
 * @param editor - focused composer editor.
 * @param layout - current composer layout.
 * @param repeat - whether the keyboard gesture is a held-key repeat.
 * @param start - validated UTF-16 range start.
 * @param end - UTF-16 range end at the collapsed caret.
 * @returns true when the range was accepted.
 */
function $deleteRange(editor: LexicalEditor, layout: ComposerLayout, repeat: boolean, start: number, end: number): boolean {
  const text = layout.detectText
  let chip: ComposerSegment | undefined
  for (const segment of layout.segments) {
    if (segment.kind !== 'chip') continue
    if (segment.detectStart >= end || segment.detectStart + segment.detectLength <= start) continue
    if (chip !== undefined) return false
    chip = segment
  }
  if (chip === undefined) return $deleteSpan(start, end)
  const chipEnd = chip.detectStart + chip.detectLength
  if (start !== chip.detectStart || !isHorizontalWhitespace(text, chipEnd, end)) return false
  if ($isCommandChipNode(chip.node)) {
    if (end > chipEnd) return $deleteSpan(chipEnd, end)
    return $deleteCommandChip(editor, chip.node, repeat)
  }
  return $deleteSpan(start, end)
}

/**
 * Apply one backward deletion transaction inside a single discrete editor update.
 * @param editor - focused composer editor.
 * @param repeat - whether the keyboard gesture is a held-key repeat.
 * @param previousStart - synchronous policy returning the UTF-16 start before `end`.
 * @returns false when the selection, policy result, or range is invalid.
 */
function $deleteBackwardBy(
  editor: LexicalEditor,
  repeat: boolean,
  previousStart: (text: string, end: number) => number,
): boolean {
  const selection = $getSelection()
  if (!$isRangeSelection(selection)) return false
  if (!selection.isCollapsed()) {
    selection.removeText()
    $addUpdateTag(HISTORY_PUSH_TAG)
    return true
  }
  const layout = $composerLayout()
  const end = $detectOffsetOfPoint(layout, selection.focus)
  if (end === null) return false
  let start: number
  try {
    start = previousStart(layout.detectText, end)
  } catch {
    return false
  }
  if (!Number.isInteger(start) || start < 0 || start > end || end > layout.detectLength) return false
  if (start === end) return true
  if (!isValidDeletionRange(layout.detectText, start, end)) return false
  return $deleteRange(editor, layout, repeat, start, end)
}

/**
 * Delete one backward range in the active editable Composer editor, with the
 * caller supplying the UTF-16 start policy. The command accepts only the
 * connected, active, editable, non-composing `data-composer-input` root of the
 * current document, with its DOM selection inside the root and a valid Lexical
 * selection. A non-collapsed selection is removed directly without consulting
 * the policy. A collapsed caret calls `previousStart(detectText, end)` once
 * inside the editor update; the policy must be synchronous and pure, must not
 * call back into or re-enter the editor, and must not retain the supplied text or offset.
 * The returned start must be an integer in `[0, end]`; an equal start returns
 * true without editing. The range must keep grapheme clusters and CRLF pairs
 * whole and must not cross atomic chips: a touched chip must begin the range
 * and have only horizontal whitespace after it. References and quotes are
 * deleted whole with trailing horizontal whitespace; a command chip removes its
 * separator whitespace first, selects on reaching the chip, and deletes the
 * selected chip only on a non-repeat gesture. Without a grapheme segmenter
 * only locally pure ASCII ranges are accepted. Policy exceptions, asynchronous
 * results, and invalid ranges return false without editing or adding undo
 * history. Every accepted deletion is one undo step.
 * @param target - focused composer input element.
 * @param repeat - whether the keyboard gesture is a held-key repeat.
 * @param previousStart - synchronous pure policy returning the UTF-16 deletion
 * start before `end` in the supplied detect text.
 * @returns true when the active Composer accepted the gesture, false otherwise.
 */
export function deleteBackwardBy(
  target: Element,
  repeat: boolean,
  previousStart: (text: string, end: number) => number,
): boolean {
  if (typeof document === 'undefined') return false
  const editor = getNearestEditorFromDOMNode(target)
  if (editor === null) return false
  const root = editor.getRootElement()
  if (root === null || target !== root) return false
  if (root.ownerDocument !== document || !root.isConnected || !root.hasAttribute('data-composer-input')) return false
  if (document.activeElement !== root) return false
  const contentEditable = root.getAttribute('contenteditable')
  if (contentEditable === null || contentEditable === 'false'
    || root.getAttribute('aria-disabled') === 'true' || root.getAttribute('aria-readonly') === 'true') return false
  if (!editor.isEditable() || editor.isComposing() || root.hasAttribute('data-composer-composing')) return false
  const selection = document.getSelection()
  if (selection === null || selection.rangeCount === 0) return false
  const { anchorNode, focusNode } = selection
  if (anchorNode === null || focusNode === null
    || !root.contains(anchorNode) || !root.contains(focusNode)) return false
  let accepted = false
  editor.update(() => { accepted = $deleteBackwardBy(editor, repeat, previousStart) }, { discrete: true })
  return accepted
}
