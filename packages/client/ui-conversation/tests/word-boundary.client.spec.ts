/** Backward deletion boundaries over composer detect text. */
import { describe, expect, it, vi } from 'vitest'
import { previousWordStart } from '../src/client/input/editor/word-boundary.ts'

const ATOMIC = '\ufffc'

function deleteBackward(marked: string): string {
  const end = marked.indexOf('|')
  if (end < 0) throw new Error('missing caret marker')
  const text = `${marked.slice(0, end)}${marked.slice(end + 1)}`
  const start = previousWordStart(text, end)
  return `${text.slice(0, start)}|${text.slice(end)}`
}

describe('previousWordStart', () => {
  it.each([
    ['foo bar   |baz', 'foo |baz'],
    ['检查 src/client/index.ts|', '检查 |'],
    ['git commit --no-verify|', 'git commit |'],
    ['分析日志|', '分析|'],
    ['检查composer|', '检查|'],
    ['hello👩‍💻|', 'hello|'],
  ])('matches the design rule for %j', (marked, expected) => {
    expect(deleteBackward(marked)).toBe(expected)
  })

  it.each([
    ['foobar|baz', '|baz'],
    ['a|b', '|b'],
    ['foo.bar=baz|', '|'],
    ['hello123|', '|'],
    ['检查 foo/bar.ts|', '检查 |'],
    ['composer检查|', 'composer|'],
    ['混合中文abc|', '混合中文|'],
    ['|abc', '|abc'],
    ['abc|', '|'],
    ['|', '|'],
  ])('deletes one continuous ASCII non-whitespace run in %j', (marked, expected) => {
    expect(deleteBackward(marked)).toBe(expected)
  })

  it.each([
    ['foo   |bar', '|bar'],
    ['foo |bar', '|bar'],
    ['foo\t|bar', '|bar'],
    ['foo\u00a0|bar', '|bar'],
    ['foo\u2003|bar', '|bar'],
    ['foo\u3000|bar', '|bar'],
    ['foo\ufeff|bar', '|bar'],
    ['foo  |  bar', '|  bar'],
    ['检查  |测试', '|测试'],
    ['  |abc', '|abc'],
    ['  |', '|'],
    ['   |  ', '|  '],
    ['\t|foo', '|foo'],
  ])('skips horizontal whitespace before the deleted unit in %j', (marked, expected) => {
    expect(deleteBackward(marked)).toBe(expected)
  })

  it.each([
    ['abc\n|', 'abc|'],
    ['abc\r\n|', 'abc|'],
    ['abc\r|', 'abc|'],
    ['abc\u2028|', 'abc|'],
    ['abc\u2029|', 'abc|'],
    ['abc\n\n|', 'abc\n|'],
    ['abc\r\n\r\n|', 'abc\r\n|'],
    ['abc\n|def', 'abc|def'],
    ['abc\r|def', 'abc|def'],
    ['abc\n|检查', 'abc|检查'],
    ['a\n|\n', 'a|\n'],
    ['\n|', '|'],
    ['abc\n  |', 'abc\n|'],
    ['abc\n  |def', 'abc\n|def'],
    ['abc\n  foo|', 'abc\n  |'],
    ['abc\n|  ', 'abc|  '],
    ['  \n|', '  |'],
  ])('applies line-start indentation and single-newline rules to %j', (marked, expected) => {
    expect(deleteBackward(marked)).toBe(expected)
  })

  it.each([
    [`foo${ATOMIC}|`, 'foo|'],
    [`${ATOMIC}|`, '|'],
    [`foo ${ATOMIC}|`, 'foo |'],
    [`检查${ATOMIC}|`, '检查|'],
    [`foo${ATOMIC}bar|`, `foo${ATOMIC}|`],
    [`${ATOMIC}foo|`, `${ATOMIC}|`],
    [`${ATOMIC}${ATOMIC}|`, `${ATOMIC}|`],
  ])('deletes one atomic U+FFFC boundary in %j', (marked, expected) => {
    expect(deleteBackward(marked)).toBe(expected)
  })

  it.each([
    ['检查，测试|', '检查，|'],
    ['检查，|', '检查|'],
    ['检查。？|', '检查。|'],
    ['日志分析|', '日志|'],
    ['e\u0301|', '|'],
    ['a e\u0301|', 'a |'],
    ['cafe\u0301|', '|'],
    ['👨‍👩‍👧‍👦|', '|'],
    ['x🇨🇳|', 'x|'],
    ['中🇨🇳|', '中|'],
    ['🇨🇳🇺🇸|', '🇨🇳|'],
    ['🇨🇳|🇺🇸', '|🇺🇸'],
    ['👩‍💻👩‍💻|', '👩‍💻|'],
    ['检查👩‍💻|', '检查|'],
    ['👩‍💻abc|', '👩‍💻|'],
    ['中文😀|', '中文|'],
    ['각|', '|'],
  ])('segments Chinese words, punctuation, emoji, and graphemes in %j', (marked, expected) => {
    expect(deleteBackward(marked)).toBe(expected)
  })

  it.each([
    ['e|\u0301', 'e|\u0301'],
    ['👩|\u200d💻', '👩|\u200d💻'],
    ['👩\u200d|💻', '👩\u200d|💻'],
    ['🇨|🇳', '🇨|🇳'],
    ['\ud83d|\ude00', '\ud83d|\ude00'],
    ['\r|\n', '\r|\n'],
  ])('refuses to split a right-side grapheme in %j', (marked, expected) => {
    expect(deleteBackward(marked)).toBe(expected)
  })

  it('checks grapheme boundaries at the ASCII run start', () => {
    expect(deleteBackward('\u0600abc|')).toBe('\u0600abc|')
    expect(deleteBackward('e\u0301abc|')).toBe('e\u0301|')
  })

  it('keeps a grapheme longer than any fixed window intact', () => {
    const long = `x${'\u0301'.repeat(200)}`
    expect(previousWordStart(long, long.length)).toBe(0)
    expect(previousWordStart(long, 100)).toBe(100)
    const mixed = `中e${'\u0301'.repeat(100)}`
    expect(previousWordStart(mixed, mixed.length)).toBe(1)
  })

  it.each(['e\u0301', '👩‍💻', '🇨🇳', '😀'])('returns end for a cursor inside %j', (text) => {
    for (let end = 1; end < text.length; end += 1) {
      expect(previousWordStart(text, end)).toBe(end)
    }
  })

  it('returns end for invalid offsets and at the start of text', () => {
    expect(previousWordStart('abc', 0)).toBe(0)
    expect(previousWordStart('', 0)).toBe(0)
    expect(previousWordStart('abc', -1)).toBe(-1)
    expect(previousWordStart('abc', 4)).toBe(4)
    expect(previousWordStart('abc', 1.5)).toBe(1.5)
    expect(previousWordStart('abc', Number.NaN)).toBeNaN()
    expect(previousWordStart('abc', Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY)
  })

  it('finds the unit at the end of a long draft', () => {
    const draft = `${'日志'.repeat(5000)}目标`
    expect(previousWordStart(draft, draft.length)).toBe(draft.length - 2)
    const ascii = `${'foo '.repeat(5000)}bar`
    expect(previousWordStart(ascii, ascii.length)).toBe(ascii.length - 3)
  })

  const RealSegmenter = Intl.Segmenter

  class GraphemeOnlySegmenter implements Intl.Segmenter {
    private readonly inner: Intl.Segmenter

    constructor(locale?: Intl.LocalesArgument, options?: Intl.SegmenterOptions) {
      if (options?.granularity === 'word') throw new Error('word segmentation unavailable')
      this.inner = new RealSegmenter(locale, options)
    }

    segment(input: string): Intl.Segments {
      return this.inner.segment(input)
    }

    resolvedOptions(): Intl.ResolvedSegmenterOptions {
      return this.inner.resolvedOptions()
    }
  }

  async function loadWithSegmenter(segmenter: unknown): Promise<typeof previousWordStart> {
    vi.resetModules()
    vi.stubGlobal('Intl', { Segmenter: segmenter })
    try {
      const module = await import('../src/client/input/editor/word-boundary.ts')
      return module.previousWordStart
    } finally {
      vi.unstubAllGlobals()
      vi.resetModules()
    }
  }

  it('falls back to one grapheme when word segmentation is unavailable', async () => {
    const degraded = await loadWithSegmenter(GraphemeOnlySegmenter)
    expect(degraded('分析日志', 4)).toBe(3)
    expect(degraded('日志分析', 4)).toBe(3)
    expect(degraded('hello👩‍💻', 10)).toBe(5)
    expect(degraded('👨‍👩‍👧‍👦', 11)).toBe(0)
    expect(degraded('x🇨🇳', 5)).toBe(1)
    expect(degraded('检查composer', 10)).toBe(2)
    expect(degraded('检查，', 3)).toBe(2)
  })

  it('only deletes safe pure ASCII spans without Intl.Segmenter', async () => {
    const fallback = await loadWithSegmenter(undefined)
    expect(fallback('foo bar', 7)).toBe(4)
    expect(fallback('foo bar   ', 10)).toBe(4)
    expect(fallback('foo  ', 5)).toBe(0)
    expect(fallback('  abc', 2)).toBe(0)
    expect(fallback('abc\n  ', 6)).toBe(4)
    expect(fallback('abc\r\n', 5)).toBe(3)
    expect(fallback('abc\r\n', 4)).toBe(4)
    expect(fallback('abc\n', 4)).toBe(3)
    expect(fallback('检查 foo/bar.ts', 13)).toBe(3)
    expect(fallback('检查composer', 10)).toBe(10)
    expect(fallback('分析日志', 4)).toBe(4)
    expect(fallback('hello👩‍💻', 10)).toBe(10)
    expect(fallback('e\u0301', 1)).toBe(1)
    expect(fallback('cafe\u0301', 5)).toBe(5)
    expect(fallback('🇨🇳', 2)).toBe(2)
    expect(fallback('foo\u3000bar', 7)).toBe(7)
    expect(fallback('\u3000', 1)).toBe(1)
  })
})
