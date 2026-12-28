/** Canonical session URI decoding and inline mention parsing. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { TextBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import { SessionReferenceError } from './config.ts'
import { encodeSessionReferenceUri, SESSION_IDENTITY_SCHEME, SESSION_REFERENCE_SCHEME } from './grammar.ts'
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
  const mentions = scanSessionMentions(text, false)
  return {
    ...renderMentions(text, quoteRanges, mentions, mention => `@${mention.label}`),
    references: mentions.map(({ sessionId, label }) => ({ sessionId, label })),
  }
}

/** One decoded mention and its exclusive source range within the original text block. */
export interface SessionMention extends Required<SessionReferenceInput> {
  identity: boolean
  start: number
  end: number
}

/**
 * Consume both kinds atomically so a title can never introduce a second reference.
 * @param text - Original user text block.
 * @param includeIdentities - Include addresses alongside snapshot references.
 * @returns Decoded mentions in source order.
 */
export function scanSessionMentions(text: string, includeIdentities: boolean): SessionMention[] {
  const mentions: SessionMention[] = []
  const pattern = /@\[((?:\\.|[^\\\]])*)\]\((dsh-session(?:-id)?:[^\s)]*)\)|(dsh-session(?:-id)?:[A-Za-z0-9_-]+)/gu
  for (const match of text.matchAll(pattern)) {
    const [, rawLabel, markdownUri, bareUri] = match
    const uri = markdownUri ?? bareUri
    /* v8 ignore next -- the two-alternative regex always captures exactly one URI group. */
    if (uri === undefined) throw new SessionReferenceError('session reference URI is missing', 'SESSION_REFERENCE_INVALID_REFERENCE')
    const identity = uri.startsWith(SESSION_IDENTITY_SCHEME)
    if (identity && !includeIdentities) continue
    const sessionId = decodeSessionReferenceUri(uri.replace(SESSION_IDENTITY_SCHEME, SESSION_REFERENCE_SCHEME))
    const label = rawLabel === undefined ? sessionId : unescapeLabel(rawLabel)
    mentions.push({ sessionId, label, identity, start: match.index, end: match.index + match[0].length })
  }
  return mentions
}

/**
 * Rewrite only the original spans, shifting quote offsets by their actual rendered lengths.
 * @param text - Original user text block.
 * @param quoteRanges - Original quote offsets, when present.
 * @param mentions - Non-overlapping mentions in source order.
 * @param render - Replacement text for each mention.
 * @returns Admitted text and surviving quote offsets.
 */
export function renderMentions(text: string, quoteRanges: TextBlock['quoteRanges'], mentions: SessionMention[],
  render: (mention: SessionMention) => string): Pick<TextBlock, 'text' | 'quoteRanges'> {
  const replacements: { start: number; end: number; delta: number }[] = []
  let rendered = ''
  let last = 0
  for (const mention of mentions) {
    const { start, end } = mention
    const replacement = render(mention)
    rendered += text.slice(last, start) + replacement
    last = end
    if (quoteRanges) replacements.push({ start, end, delta: replacement.length - (end - start) })
  }
  const result = { text: rendered + text.slice(last) }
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
