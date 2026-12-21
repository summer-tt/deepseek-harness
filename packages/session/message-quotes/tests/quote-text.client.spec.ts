/** Quote decoding and source offsets. */
import { describe, expect, it } from 'vitest'
import { joinUserTextBlocks, quoteTextOf } from '@deepseek-ai/dsh-client-ui-primitives/client'

describe('message blockquotes', () => {
  it('normalizes line endings and decodes one quote level', () => {
    expect(quoteTextOf('> first\r\n  > > nested\n>third')).toBe('first\n> nested\nthird')
  })

  it('recognizes consecutive explicit quote lines and preserves original offsets', () => {
    const text = 'before\n\n> first\n> line\n\n> second\n\nafter'
    const quoteRanges = [{ start: 8, end: 22 }, { start: 24, end: 32 }]
    expect(joinUserTextBlocks([{ text, quoteRanges }])).toEqual({ text, quoteRanges })
    const pasted = '  > first\r\n>second'
    expect(joinUserTextBlocks([{ text: pasted }])).toEqual({ text: pasted })
    expect(joinUserTextBlocks([{ text: pasted, quoteRanges: [{ start: 0, end: 18 }] }])).toEqual({ text: pasted })
  })

  it('leaves comparisons, indented code and blank excerpts as ordinary text', () => {
    for (const text of ['a > b\n    > code\n> \n>', '']) {
      expect(joinUserTextBlocks([{ text }])).toEqual({ text })
    }
  })
})
