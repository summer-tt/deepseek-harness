/**
 * Project session references in verified Desktop relay history windows to the paired Host's virtual ids.
 *
 * @module
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import {
  DESKTOP_HISTORY_PAGE_BYTES, retainedWeightWithin,
  type DesktopHistoryScope, type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionHistoryInvalidation, SessionHistoryRecord } from '@deepseek-ai/dsh-api-session-controller/types'
import {
  encodeSessionReferenceUri, SESSION_REFERENCE_SCHEME, sessionWireId,
} from '@deepseek-ai/dsh-session-reference/grammar'

type SessionId = SessionHistoryInvalidation['sessionId']
type SessionData = SessionHistoryRecord['event']['data']
type JsonObject = { [key: string]: SessionData }

interface Edit {
  readonly end: number
  readonly delta: number
}

interface TextMapping {
  readonly text: string
  readonly edits: readonly Edit[]
}

const VIRTUAL_PREFIX = 'zr~'
const SERVER_ID = /^[0-9a-f]{8}$/u
// Same token surface as Core's canonical mention and bare-URI scan.
const SESSION_URI_TOKEN = /@\[(?:\\.|[^\\\]])*\]\((dsh-session(?:-id)?:[^\s)]*)\)|(dsh-session(?:-id)?:[A-Za-z0-9_-]+)/gu
const IDENTITY_TAG = /<session-identity>([^<]*)<\/session-identity>/gu

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mapUriText(text: string, prefix: string): TextMapping | undefined {
  if (!text.includes('dsh-session')) return undefined
  const edits: Edit[] = []
  const replace = (wire: string, mentionUri: string | undefined, bareUri: string | undefined, offset: number): string => {
    const uri = mentionUri ?? bareUri
    if (uri === undefined) return wire
    const schemeEnd = uri.indexOf(':') + 1
    const scheme = uri.slice(0, schemeEnd)
    const sessionId = sessionWireId(uri.slice(schemeEnd))
    if (sessionId === undefined || sessionId.startsWith(VIRTUAL_PREFIX)) return wire
    const nextPayload = encodeSessionReferenceUri(brandString<SessionId>(`${prefix}${sessionId}`))
      .slice(SESSION_REFERENCE_SCHEME.length)
    const nextUri = `${scheme}${nextPayload}`
    const next = mentionUri === undefined
      ? nextUri
      : `${wire.slice(0, wire.length - mentionUri.length - 1)}${nextUri})`
    edits.push({ end: offset + wire.length, delta: next.length - wire.length })
    return next
  }
  const mapped = text.replace(SESSION_URI_TOKEN, replace)
  return edits.length === 0 ? undefined : { text: mapped, edits }
}

function mapIdentityText(text: string, prefix: string): TextMapping | undefined {
  if (!text.includes('<session-identity>')) return undefined
  const edits: Edit[] = []
  const mapped = text.replace(IDENTITY_TAG, (match: string, json: string, offset: number) => {
    let data: unknown
    try {
      data = JSON.parse(json)
    } catch (_error) {
      return match
    }
    if (!isJsonObject(data) || typeof data.label !== 'string' || typeof data.sessionId !== 'string'
      || data.sessionId.length === 0 || data.sessionId.startsWith(VIRTUAL_PREFIX)) return match
    const serialized = JSON.stringify({ ...data, sessionId: `${prefix}${data.sessionId}` })
    const body = serialized
      .replaceAll('<', '\\u003c')
      .replace(/dsh-session(?:-id)?:/gu, scheme => `${scheme.slice(0, -1)}\\u003a`)
    const next = `<session-identity>${body}</session-identity>`
    edits.push({ end: offset + match.length, delta: next.length - match.length })
    return next
  })
  return edits.length === 0 ? undefined : { text: mapped, edits }
}

function mapTextBlock(
  block: JsonObject,
  map: (text: string, prefix: string) => TextMapping | undefined,
  prefix: string,
): JsonObject | undefined {
  if (typeof block.text !== 'string') return undefined
  const mapped = map(block.text, prefix)
  if (mapped === undefined) return undefined
  let cursor = 0
  let delta = 0
  const shift = (position: number): number => {
    for (;;) {
      const edit = mapped.edits[cursor]
      if (edit === undefined || edit.end > position) return position + delta
      delta += edit.delta
      cursor += 1
    }
  }
  const { quoteRanges } = block
  if (!Array.isArray(quoteRanges)) return { ...block, text: mapped.text }
  return {
    ...block,
    text: mapped.text,
    quoteRanges: quoteRanges.map((range) => {
      if (!isJsonObject(range) || typeof range.start !== 'number' || typeof range.end !== 'number') return range
      return { ...range, start: shift(range.start), end: shift(range.end) }
    }),
  }
}

function mapTextBlocks(
  blocks: SessionData[],
  map: (text: string, prefix: string) => TextMapping | undefined,
  prefix: string,
): SessionData[] {
  const next = blocks.map((block) => {
    if (!isJsonObject(block) || block.type !== 'text' || typeof block.text !== 'string') return block
    const mapped = mapTextBlock(block, map, prefix)
    return mapped ?? block
  })
  return next.every((block, index) => block === blocks[index]) ? blocks : next
}

function mapRecord(record: SessionHistoryRecord, prefix: string): SessionHistoryRecord {
  const { event } = record
  if (event.type === 'agent/inbox/spliced') {
    const { data } = event
    if (!isJsonObject(data) || !Array.isArray(data.inserted)) return record
    const original = data.inserted
    const inserted = data.inserted.map((item) => {
      if (!isJsonObject(item) || !isJsonObject(item.source) || item.source.kind !== 'user'
        || !Array.isArray(item.content)) return item
      const content = mapTextBlocks(item.content, mapUriText, prefix)
      return content === item.content ? item : { ...item, content }
    })
    if (inserted.every((item, index) => item === original[index])) return record
    return { ...record, event: { ...event, data: { ...data, inserted } } }
  }
  if (event.type === 'user/message') {
    const { data } = event
    if (!isJsonObject(data) || !isJsonObject(data.source) || data.source.kind !== 'user'
      || !Array.isArray(data.content)) return record
    const content = mapTextBlocks(data.content, mapIdentityText, prefix)
    return content === data.content ? record : { ...record, event: { ...event, data: { ...data, content } } }
  }
  return record
}

/**
 * Map canonical session references in a verified relay history window to the paired Host's virtual ids.
 * @param window - Reassembled history window accepted by HostHistoryChunks.
 * @param sessionId - Addressed relay Session, expected to belong to scope.serverId.
 * @param scope - Authorized relay pairing grant.
 * @returns A cloned window with projected references, the original window when nothing changed,
 * or undefined on a scope or post-transformation budget miss.
 */
export function mapRelayHistoryReferences(
  window: DesktopHistoryWindow,
  sessionId: SessionHistoryInvalidation['sessionId'],
  scope: DesktopHistoryScope,
): DesktopHistoryWindow | undefined {
  if (!SERVER_ID.test(scope.serverId)) return undefined
  const prefix = `${VIRTUAL_PREFIX}${scope.serverId}~`
  if (window.header.id !== sessionId || !sessionId.startsWith(prefix) || sessionId.length === prefix.length) return undefined
  const entries = window.entries.map(entry => mapRecord(entry, prefix))
  if (entries.every((entry, index) => entry === window.entries[index])) return window
  if (retainedWeightWithin(entries, DESKTOP_HISTORY_PAGE_BYTES * 4) === undefined) return undefined
  if (Buffer.byteLength(JSON.stringify(entries)) > DESKTOP_HISTORY_PAGE_BYTES) return undefined
  return { ...window, entries }
}
