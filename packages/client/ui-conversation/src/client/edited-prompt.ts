/** Text sent from the composer and from plain text queue editors. */
import { formatQuoteText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SerializedPrompt } from './contract/composer-submission.ts'
import type { DraftSnapshot } from './contract/draft-editor.ts'

/**
 * Separate explicit quotes from surrounding text after expanding references.
 * @param draft - draft text and quote spans in clipboard coordinates.
 * @param references - serialized replacements for reference chips in the same draft.
 * @returns model text and quote offsets excluding paragraph separators.
 */
export function serializePrompt(
  draft: Pick<DraftSnapshot, 'text' | 'quotes'>,
  references: readonly { offset: number; length: number; replacement: string }[] = [],
): SerializedPrompt {
  const spans = [...references, ...draft.quotes ?? []].sort((a, b) => a.offset - b.offset)
  const quoteRanges: { start: number; end: number }[] = []
  let text = ''
  let plain = ''
  let cursor = 0
  // Each quote boundary contributes a blank line in addition to the line breaks typed there.
  const appendPlain = (beforeQuote: boolean): void => {
    const afterQuote = quoteRanges.length !== 0
    if (!afterQuote) plain = plain.trimStart()
    if (!beforeQuote) plain = plain.trimEnd()
    const start = plain.length - plain.trimStart().length
    const end = plain.trimEnd().length
    if (start >= end) {
      if (afterQuote && beforeQuote) text += '\n\n' + plain.replace(/[^\n]/gu, '')
    } else {
      if (afterQuote) text += '\n\n' + plain.slice(0, start).replace(/[^\n]/gu, '')
      text += plain.slice(start, end)
      if (beforeQuote) text += plain.slice(end).replace(/[^\n]/gu, '') + '\n\n'
    }
    plain = ''
  }
  for (const span of spans) {
    plain += draft.text.slice(cursor, span.offset)
    cursor = span.offset + span.length
    if ('replacement' in span) plain += span.replacement
    else {
      appendPlain(true)
      const start = text.length
      text += formatQuoteText(span.text)
      quoteRanges.push({ start, end: text.length })
    }
  }
  plain += draft.text.slice(cursor)
  appendPlain(false)
  return quoteRanges.length === 0 ? { text } : { text, quoteRanges }
}

/**
 * Keep quotes outside the replaced span, including when identical lines flank the edit.
 * @param previous - text and explicit quote ranges before this edit.
 * @param text - complete text after this edit.
 * @param caret - UTF-16 caret after the replacement.
 * @param selection - selection captured before browser input, including paste over identical text.
 * @returns edited text with surviving ranges shifted by the edit length.
 */
export function editPrompt(
  previous: SerializedPrompt, text: string, caret?: number, selection?: { start: number; end: number },
): SerializedPrompt {
  const { text: original, quoteRanges } = previous
  if (quoteRanges === undefined) return { text }
  const delta = text.length - original.length
  // Native input leaves the caret immediately before the untouched suffix. A programmatic
  // change can instead park it at the end, so check the surrounding text before trusting it.
  const end = caret === undefined ? undefined : caret - delta
  const start = Math.min(selection?.start ?? end ?? 0, caret ?? 0)
  let prefix = 0
  let suffix = original.length
  if (end !== undefined && end >= start && end >= (selection?.end ?? 0) && start >= 0
    && original.slice(0, start) === text.slice(0, start) && original.slice(end) === text.slice(caret)) {
    prefix = start
    suffix = end
  } else {
    while (prefix < original.length && original[prefix] === text[prefix]) prefix++
    // Newly prepended shell lines can share the old quote's marker.
    prefix = quoteRanges.find(range => range.start < prefix && prefix < range.end)?.start ?? prefix
    while (suffix > prefix && suffix + delta > prefix && original[suffix - 1] === text[suffix + delta - 1]) suffix--
    // A browser replacement can extend beyond the selection (for example, autocorrect).
    if (selection) {
      prefix = Math.min(prefix, selection.start)
      suffix = Math.max(suffix, selection.end)
    }
  }
  const surviving = quoteRanges.flatMap(({ start, end }) => {
    if (end <= prefix && (end === text.length || text[end] === '\n')) return [{ start, end }]
    if (start >= suffix && (start + delta === 0 || text[start + delta - 1] === '\n')) {
      return [{ start: start + delta, end: end + delta }]
    }
    return []
  })
  return surviving.length === 0 ? { text } : { text, quoteRanges: surviving }
}
