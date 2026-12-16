/** Markdown encoding and block-local quote offsets shared by the composer and message views. */

interface QuoteRange {
  readonly start: number
  readonly end: number
}

interface UserTextBlock {
  readonly text: string
  readonly quoteRanges?: readonly QuoteRange[]
}

/**
 * Project selected visible text as an ordinary Markdown blockquote.
 * @param text - selected visible text without quote markers.
 * @returns one `> `-prefixed line per normalized input line.
 */
export function formatQuoteText(text: string): string {
  return text.replace(/\r\n?/gu, '\n').split('\n').map(line => `> ${line}`).join('\n')
}

/**
 * Decode one explicitly quoted excerpt.
 * @param text - Markdown produced by formatQuoteText, without surrounding separators.
 * @returns the original excerpt with normalized line endings and nested markers intact.
 */
export function quoteTextOf(text: string): string {
  return text.replace(/\r\n?/gu, '\n').replace(/^ {0,3}>[ \t]?/gmu, '')
}

function validRanges({ text, quoteRanges }: UserTextBlock): readonly QuoteRange[] | undefined {
  if (!Array.isArray(quoteRanges)) return undefined
  const validated: QuoteRange[] = []
  let previousEnd = 0
  for (const range of quoteRanges as readonly (QuoteRange | null)[]) {
    if (range == null || !Number.isInteger(range.start) || !Number.isInteger(range.end)) return undefined
    const { start, end } = range
    if (start < previousEnd || start >= end || end > text.length) return undefined
    if ((start > 0 && text[start - 1] !== '\n') || (end < text.length && text[end] !== '\n')) return undefined
    const markdown = text.slice(start, end)
    const excerpt = quoteTextOf(markdown)
    if (excerpt.trim() === '' || formatQuoteText(excerpt) !== markdown) return undefined
    validated.push({ start, end })
    previousEnd = end
  }
  return validated
}

/**
 * Join message text without letting malformed wire offsets select text in another block.
 * @param blocks - text blocks with optional block-local half-open UTF-16 quote ranges.
 * @param separator - text inserted between blocks in the destination view.
 * @returns joined text with rebased ranges. A block with invalid metadata contributes plain text only.
 */
export function joinUserTextBlocks(blocks: readonly UserTextBlock[], separator = ''): { text: string; quoteRanges?: QuoteRange[] } {
  const quoteRanges: QuoteRange[] = []
  let text = ''
  for (const [index, block] of blocks.entries()) {
    if (index > 0) text += separator
    for (const { start, end } of validRanges(block) ?? []) {
      quoteRanges.push({ start: text.length + start, end: text.length + end })
    }
    text += block.text
  }
  return quoteRanges.length === 0 ? { text } : { text, quoteRanges }
}
