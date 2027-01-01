/**
 * Backward deletion boundaries over composer detect text. Detect coordinates
 * are UTF-16 offsets, and each atomic chip occupies one U+FFFC code unit.
 */

const ATOMIC_CHAR_CODE = 0xfffc
const HORIZONTAL_WHITESPACE = /[\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/

/**
 * Create one segmenter for the module lifetime.
 * @param locale - segmentation locale, or undefined for grapheme segmentation.
 * @param granularity - requested segmentation granularity.
 * @returns the segmenter, or null when the runtime cannot create it.
 */
function createSegmenter(locale: string | undefined, granularity: 'grapheme' | 'word'): Intl.Segmenter | null {
  try {
    return new Intl.Segmenter(locale, { granularity })
  } catch {
    return null
  }
}

const graphemeSegmenter = createSegmenter(undefined, 'grapheme')
const wordSegmenter = createSegmenter('zh', 'word')

/**
 * Whether a code unit terminates a logical line.
 * @param code - UTF-16 code unit.
 * @returns whether the unit is a line break.
 */
function isLineBreakCode(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029
}

/**
 * Whether a code unit belongs to a continuous ASCII non-whitespace run.
 * @param code - UTF-16 code unit.
 * @returns whether the unit is printable ASCII.
 */
function isAsciiNonWhitespace(code: number): boolean {
  return code >= 0x21 && code <= 0x7e
}

/**
 * Find the segment containing one offset without enumerating the rest of the text.
 * @param segmenter - segmenter to query, or null when unavailable.
 * @param text - source text.
 * @param index - UTF-16 offset inside the wanted segment.
 * @returns the containing segment, or undefined when unavailable.
 */
function segmentContaining(segmenter: Intl.Segmenter | null, text: string, index: number): Intl.SegmentData | undefined {
  return segmenter?.segment(text).containing(index)
}

/**
 * Whether an offset is a grapheme boundary according to the grapheme segmenter.
 * @param text - source text.
 * @param index - candidate UTF-16 offset.
 * @returns whether a grapheme boundary lies at the offset.
 */
function isGraphemeBoundary(text: string, index: number): boolean {
  if (index <= 0) return true
  const segment = segmentContaining(graphemeSegmenter, text, index - 1)
  return segment !== undefined && segment.index + segment.segment.length === index
}

/**
 * Resolve the deletion start after landing on a line break.
 * @param text - source text.
 * @param position - offset after the last non-whitespace character.
 * @param end - collapsed cursor offset.
 * @returns the deletion start for indentation or one logical newline.
 */
function lineBreakStart(text: string, position: number, end: number): number {
  if (position < end) return position
  if (position >= 2 && text.charCodeAt(position - 1) === 0x0a && text.charCodeAt(position - 2) === 0x0d) return position - 2
  return position - 1
}

/**
 * Safe backward deletion when no grapheme segmenter exists: only locally pure
 * ASCII spans are accepted, and non-ASCII content stops the operation.
 * @param text - composer detect text.
 * @param end - collapsed cursor offset after validation.
 * @returns the deletion start, or `end` when the cursor touches non-ASCII content.
 */
function asciiOnlyPreviousWordStart(text: string, end: number): number {
  const previousUnit = text.charCodeAt(end - 1)
  const nextUnit = end < text.length ? text.charCodeAt(end) : 0
  if (previousUnit >= 0x80 || nextUnit >= 0x80) return end
  if (previousUnit === 0x0d && nextUnit === 0x0a) return end
  let position = end
  while (position > 0) {
    const code = text.charCodeAt(position - 1)
    if (code !== 0x20 && code !== 0x09) break
    position -= 1
  }
  if (position === 0) return 0
  const previous = text.charCodeAt(position - 1)
  if (previous >= 0x80) return end
  if (previous === 0x0a || previous === 0x0d) return lineBreakStart(text, position, end)
  if (!isAsciiNonWhitespace(previous)) return end
  let start = position - 1
  while (start > 0 && isAsciiNonWhitespace(text.charCodeAt(start - 1))) start -= 1
  if (start > 0 && text.charCodeAt(start - 1) >= 0x80) return end
  return start
}

/**
 * Find the UTF-16 start offset a backward word deletion removes before `end`
 * in composer detect text. Horizontal whitespace is skipped first; a line
 * start deletes only indentation, and a direct line break deletes one logical
 * newline. Otherwise one atomic U+FFFC, continuous ASCII non-whitespace run,
 * Chinese word, or grapheme is the unit. Returns `end` at the start of text,
 * for invalid offsets, and when the cursor splits a grapheme. Without a
 * grapheme segmenter only locally pure ASCII content is eligible.
 * @param text - composer detect text with U+FFFC for atomic chips.
 * @param end - collapsed UTF-16 cursor offset in `[0, text.length]`.
 * @returns the deletion start offset, or `end` when nothing can be deleted.
 */
export function previousWordStart(text: string, end: number): number {
  if (!Number.isInteger(end) || end <= 0 || end > text.length) return end
  if (graphemeSegmenter === null) return asciiOnlyPreviousWordStart(text, end)
  const cursor = segmentContaining(graphemeSegmenter, text, end - 1)
  if (cursor === undefined || cursor.index + cursor.segment.length !== end) return end
  let position = end
  while (position > 0 && HORIZONTAL_WHITESPACE.test(String.fromCharCode(text.charCodeAt(position - 1)))) position -= 1
  if (position === 0) return 0
  const previous = text.charCodeAt(position - 1)
  if (isLineBreakCode(previous)) return lineBreakStart(text, position, end)
  if (previous === ATOMIC_CHAR_CODE) return position - 1
  if (isAsciiNonWhitespace(previous)) {
    let start = position - 1
    while (start > 0 && isAsciiNonWhitespace(text.charCodeAt(start - 1))) start -= 1
    return isGraphemeBoundary(text, start) ? start : end
  }
  const last = position === end ? cursor : segmentContaining(graphemeSegmenter, text, position - 1)
  if (last === undefined || last.index + last.segment.length !== position) return end
  const word = segmentContaining(wordSegmenter, text, position - 1)
  if (word !== undefined && word.isWordLike === true && isGraphemeBoundary(text, word.index)) return word.index
  return last.index
}
