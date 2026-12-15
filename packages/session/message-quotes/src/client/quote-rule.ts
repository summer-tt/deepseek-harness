/** Only explicit quote ranges produce atomic nodes and inline separator replacements. */
import { quoteTextOf } from '@deepseek-ai/dsh-client-ui-primitives'
import type { UserTextRule } from '@deepseek-ai/dsh-client-ui-conversation/client'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface UserTextDataMap {
    quote: { readonly text: string }
  }
}

/** Display selected excerpts and their adjacent paragraph separators as inline content. */
export const quoteRule: UserTextRule<'quote'> = {
  id: 'quote',
  order: -10,
  match(text, from, context) {
    for (const range of context.read('quoteRanges') ?? []) {
      if (range.end < from) continue
      for (const start of [range.start - 2, range.start, range.end]) {
        if (start < from) continue
        if (start === range.start) {
          return { id: 'quote', start, end: range.end, data: { text: quoteTextOf(text.slice(start, range.end)) } }
        }
        if (text.slice(start, start + 2) === '\n\n') {
          return { id: 'text', start, end: start + 2, data: { text: '\n\n', display: ' ' } }
        }
      }
    }
    return undefined
  },
}
