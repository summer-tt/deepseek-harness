/** Local composer references retain their mode in the URI across edits and clipboard operations. */
import { sessionWire, sessionWireId } from '@deepseek-ai/dsh-session-reference/grammar'
import type { TextNode } from 'lexical'
import { $createReferenceChipNode } from './chip-node.tsx'

/**
 * Restore native clipboard and history strings before file and command decoration.
 * @param node - Plain text in the current editor update.
 */
export function $restoreSessionMentions(node: TextNode): void {
  if (!node.isSimpleText() || node.isComposing()) return
  const text = node.getTextContent()
  if (!text.includes('](dsh-session')) return
  for (let match = sessionWire(text); match; match = sessionWire(text, match.end)) {
    if (sessionWireId(match.payload) === undefined) continue
    const { start, end, wire, label } = match
    const token = node.splitText(start, end)[start === 0 ? 0 : 1]
    token?.replace($createReferenceChipNode({ source: 'reference', ref: wire, label, appearance: 'session', clipboardText: wire }))
    // Lexical runs transforms on the remaining text from the split.
    return
  }
}
