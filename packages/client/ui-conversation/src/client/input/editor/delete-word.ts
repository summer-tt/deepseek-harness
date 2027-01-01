/** Focused-composer backward word deletion over the public Lexical API. */
import type { LexicalEditor } from 'lexical'
import {
  $addUpdateTag, $getSelection, $isRangeSelection, DELETE_CHARACTER_COMMAND,
  getNearestEditorFromDOMNode, HISTORY_PUSH_TAG,
} from 'lexical'
import { $isCommandChipNode } from './command-chip-node.tsx'
import type { CommandChipNode } from './command-chip-node.tsx'
import { $composerLayout, $detectOffsetOfPoint } from './projection.ts'
import { $replaceDetectSpanWithText } from './span-map.ts'
import { previousWordStart } from './word-boundary.ts'

/**
 * Delete one mapped detect span and record it as its own undo step.
 * @param start - span start.
 * @param end - span end.
 * @returns true when the command is accepted.
 */
function $deleteSpan(start: number, end: number): boolean {
  if ($replaceDetectSpanWithText({ start, end }, '')) $addUpdateTag(HISTORY_PUSH_TAG)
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
 * Apply the validated deletion choice inside one editor update.
 * @param editor - focused composer editor.
 * @param repeat - whether the keyboard gesture is a held-key repeat.
 * @returns false when the Lexical selection cannot address the composer document.
 */
function $deleteWordBackward(editor: LexicalEditor, repeat: boolean): boolean {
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
  const start = previousWordStart(layout.detectText, end)
  if (start === end) return true
  const chip = layout.segments.find(segment => segment.detectStart === start && segment.kind === 'chip')
  if (chip !== undefined && chip.node !== null && $isCommandChipNode(chip.node)) {
    if (end > start + 1) return $deleteSpan(start + 1, end)
    return $deleteCommandChip(editor, chip.node, repeat)
  }
  return $deleteSpan(start, end)
}

/**
 * Delete one backward word-like unit in the active editable Composer editor.
 * The command accepts only the connected, active, editable, non-composing
 * `data-composer-input` root of the current document, with its DOM selection
 * inside the root and a valid Lexical selection. The document start is
 * accepted without an edit; every other invalid state is rejected.
 * @param target - focused composer input element.
 * @param repeat - whether the keyboard gesture is a held-key repeat.
 * @returns true when the active Composer accepted the gesture, false otherwise.
 */
export function deleteWordBackward(target: Element, repeat: boolean): boolean {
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
  editor.update(() => { accepted = $deleteWordBackward(editor, repeat) }, { discrete: true })
  return accepted
}
