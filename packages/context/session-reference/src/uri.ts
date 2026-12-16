/** Canonical session URI decoding and inline mention parsing. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { TextBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import { SessionReferenceError } from './config.ts'
import { encodeSessionReferenceUri, SESSION_REFERENCE_SCHEME } from './grammar.ts'
import type { SessionReferenceInput } from './types.ts'

/**
 * Decode and canonicalize one session-reference URI.
 * @param uri - complete canonical URI.
 * @returns decoded session id.
 */
export function decodeSessionReferenceUri(uri: string): SessionIdType {
  if (!uri.startsWith(SESSION_REFERENCE_SCHEME)) {
    throw invalidUri(uri)
  }
  const payload = uri.slice(SESSION_REFERENCE_SCHEME.length)
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) throw invalidUri(uri)
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (typeof parsed !== 'string') throw new TypeError('decoded session id is not a string')
    const sessionId = brandString<SessionIdType>(parsed)
    if (encodeSessionReferenceUri(sessionId) !== uri) throw new TypeError('URI is not canonical')
    return sessionId
  } catch (error: unknown) {
    throw invalidUri(uri, error)
  }
}

/** Result of extracting canonical mentions from plain text. */
export interface ParsedSessionReferenceText extends Pick<TextBlock, 'quoteRanges'> {
  /** Text with opaque tokens replaced by readable `@label` spans. */
  text: string
  /** Structured references in first-appearance order, before service deduplication. */
  references: SessionReferenceInput[]
}

/**
 * Extract Markdown mentions and bare canonical URIs from one text value.
 * Explicit Markdown mentions fail on any malformed URI. Bare text is treated
 * as a reference only when it has a non-empty base64url-shaped payload, then
 * still fails if that candidate is not canonical.
 * @param text - host text to normalize.
 * @param quoteRanges - ordered quote offsets before mention replacement.
 * @returns readable text, adjusted quote offsets and references in appearance order.
 */
export function parseSessionReferenceText(text: string, quoteRanges?: TextBlock['quoteRanges']): ParsedSessionReferenceText {
  const references: SessionReferenceInput[] = []
  const replacements: { start: number; end: number; delta: number }[] = []
  const pattern = /@\[((?:\\.|[^\\\]])*)\]\((dsh-session:[^\s)]*)\)|(dsh-session:[A-Za-z0-9_-]+)/gu
  const rendered = text.replace(pattern, (
    match: string,
    rawLabel: string | undefined,
    markdownUri: string | undefined,
    bareUri: string | undefined,
    offset: number,
  ) => {
    const uri = markdownUri ?? bareUri
    /* v8 ignore next -- the two-alternative regex always captures exactly one URI group. */
    if (uri === undefined) throw new SessionReferenceError('session reference URI is missing', 'SESSION_REFERENCE_INVALID_REFERENCE')
    const sessionId = decodeSessionReferenceUri(uri)
    const label = rawLabel === undefined ? sessionId : unescapeLabel(rawLabel)
    references.push({ sessionId, label })
    const replacement = `@${label}`
    if (quoteRanges) replacements.push({ start: offset, end: offset + match.length, delta: replacement.length - match.length })
    return replacement
  })
  const result = { text: rendered, references }
  // Restored messages may predate prompt admission. Never let bad display offsets block a mention.
  const offsets: (NonNullable<TextBlock['quoteRanges']>[number] | null)[] | undefined = quoteRanges
  if (!Array.isArray(offsets) || offsets.length === 0 || offsets.length > text.length) return result
  let cursor = 0
  let delta = 0
  const shift = (position: number): number | undefined => {
    let edit = replacements[cursor]
    while (edit && edit.end <= position) {
      delta += edit.delta
      edit = replacements[++cursor]
    }
    return edit && edit.start < position ? undefined : position + delta
  }
  const ranges = []
  let previousEnd = 0
  for (const range of offsets) {
    if (range == null || !Number.isInteger(range.start) || !Number.isInteger(range.end)
      || range.start < previousEnd || range.end <= range.start || range.end > text.length) return result
    previousEnd = range.end
    const start = shift(range.start)
    const end = shift(range.end)
    if (start === undefined || end === undefined) return result
    ranges.push({ start, end })
  }
  return { ...result, quoteRanges: ranges }
}

function unescapeLabel(label: string): string {
  return label.replace(/\\(.)/gu, '$1')
}

function invalidUri(uri: string, cause?: unknown): SessionReferenceError {
  return new SessionReferenceError(
    `invalid session reference URI ${JSON.stringify(uri)}`,
    'SESSION_REFERENCE_INVALID_REFERENCE',
    cause === undefined ? undefined : { cause },
  )
}
