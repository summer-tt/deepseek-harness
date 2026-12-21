/** Only explicit quote ranges produce atomic nodes and inline separator replacements. */
import { quoteTextOf } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { UserTextNode, UserTextRule } from '@deepseek-ai/dsh-client-ui-conversation/client'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface UserTextDataMap {
    quote: { readonly text: string }
  }
}

/** Display one blank line beside a quote as a space and each further newline as a line break; a single newline stays literal. */
function separator(text: string, start: number, end: number): UserTextNode<'text'> | undefined {
  if (end - start < 2) return undefined
  return { id: 'text', start, end, data: { text: text.slice(start, end), display: '\n'.repeat(end - start - 2) || ' ' } }
}

/** Recognize explicitly selected quotes and display each run of two or more newlines beside them as one separator. */
export const quoteRule: UserTextRule<'quote'> = {
  id: 'quote',
  order: -10,
  match(text, from, context) {
    for (const range of context.read('quoteRanges') ?? []) {
      if (range.end < from) continue
      let before = range.start
      while (text[before - 1] === '\n') before--
      const leading = before >= from ? separator(text, before, range.start) : undefined
      if (leading !== undefined) return leading
      if (range.start >= from) {
        return { id: 'quote', start: range.start, end: range.end, data: { text: quoteTextOf(text.slice(range.start, range.end)) } }
      }
      let after = range.end
      while (text[after] === '\n') after++
      const trailing = separator(text, range.end, after)
      if (trailing !== undefined) return trailing
    }
    return undefined
  },
}
