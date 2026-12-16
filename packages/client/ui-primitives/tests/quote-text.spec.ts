/** Shared Markdown blockquote formatting. */
import { describe, expect, it } from 'vitest'
import { formatQuoteText, joinUserTextBlocks, quoteTextOf } from '../src/client/markdown/quote-text.ts'

describe('blockquote formatting', () => {
  it('normalizes selected text and prefixes every line', () => {
    expect(formatQuoteText('first\r\n> nested\rthird')).toBe('> first\n> > nested\n> third')
  })

  it('decodes only the outer markers, keeping indentation, empty lines and nested quotes', () => {
    const excerpt = '\n  first\n\n> nested\n\tlast\n'
    expect(quoteTextOf(formatQuoteText(excerpt))).toBe(excerpt)
  })
})

describe('joining user text blocks', () => {
  it('leaves unmarked text intact and offsets each quote by previous blocks and separators', () => {
    const prefix = '📝 > plain'
    const markdown = '>   first\n> \n> > nested'
    const blocks = [
      { text: prefix },
      { text: markdown, quoteRanges: [{ start: 0, end: markdown.length }] },
      { text: '' },
      { text: 'a\n\n> last\n\n> pasted', quoteRanges: [{ start: 3, end: 9 }] },
    ]
    const offset = prefix.length + 1
    const second = offset + markdown.length + 2 + 3
    expect(joinUserTextBlocks(blocks, '\n')).toEqual({
      text: blocks.map(block => block.text).join('\n'),
      quoteRanges: [{ start: offset, end: offset + markdown.length }, { start: second, end: second + 6 }],
    })
  })

  it('ignores invalid block-local ranges even when the joined text would make them valid', () => {
    const blocks = [
      { text: '> first', quoteRanges: [{ start: 0, end: 12 }] },
      { text: ' plus' },
      { text: '> last', quoteRanges: [{ start: 0, end: 6 }] },
    ]
    expect(joinUserTextBlocks(blocks)).toEqual({ text: '> first plus> last', quoteRanges: [{ start: 12, end: 18 }] })
  })

  it.each([
    null, 'bad', [null], [{}], [{ start: -1, end: 3 }], [{ start: 0, end: 2.5 }], [{ start: 0, end: 0 }],
    [{ start: 0, end: 2 }], [{ start: 0, end: 3 }, { start: 0, end: 3 }], [{ start: 5, end: 8 }, { start: 0, end: 3 }],
  ].map(quoteRanges => ({ quoteRanges })))('keeps the original block for invalid offsets $quoteRanges', ({ quoteRanges }) => {
    const text = '> a\n\n> b'
    const block = { text, quoteRanges } as Parameters<typeof joinUserTextBlocks>[0][number]
    expect(joinUserTextBlocks([block])).toEqual({ text })
  })

  it.each(['>  ', 'plain', '> a\nnot quoted', '> a\n\n', 'a> b'])('rejects incomplete or blank quote markup %j', (text) => {
    const quoteRanges = [{ start: Math.max(0, text.indexOf('>')), end: text.length }]
    expect(joinUserTextBlocks([{ text, quoteRanges }])).toEqual({ text })
  })
})
