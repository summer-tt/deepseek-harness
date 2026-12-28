/**
 * Browser-safe `dsh-session:` URI and `@[label](uri)` mention encoding shared by the Host resolver and web clients.
 *
 * @module @deepseek-ai/dsh-session-reference/grammar
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { base64ToBytes, bytesToBase64 } from '@deepseek-ai/dsh-util-crypto'
import type { SessionReferenceInput } from './types.ts'

/** URI scheme reserved for DeepSeek Harness session snapshots. */
export const SESSION_REFERENCE_SCHEME = 'dsh-session:'

/** A local address that never requests a snapshot. */
export const SESSION_IDENTITY_SCHEME = 'dsh-session-id:'

/**
 * Encode any JavaScript session-id string as a canonical lossless URI.
 * @param sessionId - opaque session id to serialize.
 * @returns canonical `dsh-session:` URI.
 */
export function encodeSessionReferenceUri(sessionId: SessionId): string {
  const payload = bytesToBase64(new TextEncoder().encode(JSON.stringify(sessionId)))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
  return `${SESSION_REFERENCE_SCHEME}${payload}`
}

/**
 * Render a host-neutral Markdown mention carrying the canonical URI.
 * @param reference - structured id and optional display label.
 * @returns escaped `@[label](uri)` mention.
 */
export function formatSessionReferenceMention(reference: SessionReferenceInput): string {
  const label = (reference.label ?? reference.sessionId).replace(/[\\\]]/gu, match => `\\${match}`)
  return `@[${label}](${encodeSessionReferenceUri(reference.sessionId)})`
}

/**
 * Format an address without exposing bare snapshot URIs in its label to older readers.
 * @param input - session id and optional display title.
 * @returns the address to store in the draft.
 */
export function formatSessionIdentityMention(input: SessionReferenceInput): string {
  const label = (input.label ?? input.sessionId).replace(/[\\\]]/gu, match => `\\${match}`)
    .replaceAll(SESSION_REFERENCE_SCHEME, 'dsh-session\\:')
  const payload = encodeSessionReferenceUri(input.sessionId).slice(SESSION_REFERENCE_SCHEME.length)
  return `@[${label}](${SESSION_IDENTITY_SCHEME}${payload})`
}

/**
 * Find the next complete Markdown mention, including older display-only tokens.
 * @param text - draft or copied text.
 * @param offset - UTF-16 position to start scanning.
 * @returns the original spelling, decoded label, URI mode, payload and exclusive bounds.
 */
export function sessionWire(text: string, offset = 0): {
  start: number
  end: number
  wire: string
  label: string
  mode: 'identity' | 'context'
  payload: string
} | undefined {
  const pattern = /@\[((?:\\.|[^\\\]])*)\]\((dsh-session(?:-id)?:)([A-Za-z0-9_-]+)\)/gu
  pattern.lastIndex = offset
  const match = pattern.exec(text)
  if (!match) return undefined
  const [, title = '', scheme, payload = ''] = match
  return {
    start: match.index, end: pattern.lastIndex, wire: match[0], label: title.replace(/\\(.)/gu, '$1'),
    mode: scheme === SESSION_IDENTITY_SCHEME ? 'identity' : 'context',
    payload,
  }
}

/**
 * Validate a mention before navigation or draft conversion.
 * @param payload - base64url portion of either local URI scheme.
 * @returns a canonical session ID, or undefined for invalid payloads.
 */
export function sessionWireId(payload: string): SessionId | undefined {
  try {
    const bytes = base64ToBytes(payload.replaceAll('-', '+').replaceAll('_', '/'))
    const id: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (typeof id !== 'string' || !id) return undefined
    const sessionId = brandString<SessionId>(id)
    return encodeSessionReferenceUri(sessionId) === SESSION_REFERENCE_SCHEME + payload ? sessionId : undefined
  } catch {
    return undefined
  }
}

/**
 * Read a single address from admitted user text for display or editing.
 * @param text - direct user text after admission.
 * @param offset - UTF-16 index of the opening tag.
 * @returns address and exclusive end offset, or undefined for ordinary text.
 */
export function parseSessionIdentityTag(text: string, offset: number): { label: string; sessionId: SessionId; end: number } | undefined {
  const open = '<session-identity>'
  const close = '</session-identity>'
  if (!text.startsWith(open, offset)) return undefined
  const start = offset + open.length
  const end = text.indexOf('<', start)
  if (end < 0 || !text.startsWith(close, end)) return undefined
  let data: unknown
  try {
    data = JSON.parse(text.slice(start, end))
  } catch {
    return undefined
  }
  if (!data || typeof data !== 'object' || !('label' in data) || typeof data.label !== 'string'
    || !('sessionId' in data) || typeof data.sessionId !== 'string') return undefined
  return { label: data.label, sessionId: brandString<SessionId>(data.sessionId), end: end + close.length }
}

/**
 * Restore inline addresses to their draft form without touching snapshot mentions.
 * @param text - admitted direct user text.
 * @returns titles in appearance order and copyable Markdown.
 */
export function sessionIdentityDisplay(text: string): { labels: string[]; clipboardText: string } {
  const labels: string[] = []
  const clipboardText = text.replace(/<session-identity>[^<]*<\/session-identity>/gu, (match: string, offset: number) => {
    const address = parseSessionIdentityTag(text, offset)
    if (!address) return match
    labels.push(address.label)
    return formatSessionIdentityMention(address)
  })
  return { labels, clipboardText }
}
