import { describe, expect, it } from 'vitest'
import {
  DESKTOP_HISTORY_PAGE_BYTES,
  type DesktopHistoryScope,
  type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionHistoryRecord } from '@deepseek-ai/dsh-api-session-controller/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  SESSION_IDENTITY_SCHEME,
  SESSION_REFERENCE_SCHEME,
  encodeSessionReferenceUri,
  formatSessionIdentityMention,
  formatSessionReferenceMention,
} from '@deepseek-ai/dsh-session-reference/grammar'
import { mapRelayHistoryReferences } from '../src/relay-history-references.ts'

type QuoteRange = { start: number; end: number }

const serverId = '1234abcd'
const scope: DesktopHistoryScope = { serverId, cacheEpoch: 'test-pairing', cacheRevision: 1 }
const source = SessionId('session-s')
const virtualSource = SessionId(`zr~${serverId}~${source}`)
const identity = SessionId('session-a')
const context = SessionId('session-b')
const hint = 'No snapshot. If history is needed, ask the user to cite with @@.'
const tail = '尾注：合成引文乙'

function virtual(sessionId: SessionId, server = serverId): SessionId {
  return SessionId(`zr~${server}~${sessionId}`)
}

function payload(sessionId: SessionId): string {
  return encodeSessionReferenceUri(sessionId).slice(SESSION_REFERENCE_SCHEME.length)
}

function identityMention(sessionId: SessionId, label = '项目 A'): string {
  return formatSessionIdentityMention({ sessionId, label })
}

function contextMention(sessionId: SessionId, label = '快照 B'): string {
  return formatSessionReferenceMention({ sessionId, label })
}

function tag(sessionId: SessionId, data: Record<string, string | string[]> = {}): string {
  const json = JSON.stringify({ label: '项目 A', sessionId, hint, ...data })
    .replaceAll('<', '\\u003c')
    .replace(/dsh-session(?:-id)?:/gu, scheme => `${scheme.slice(0, -1)}\\u003a`)
  return `<session-identity>${json}</session-identity>`
}

function eventRecord(
  seq: number,
  type: string,
  data: SessionHistoryRecord['event']['data'],
  surfaceOp?: SessionHistoryRecord['event']['surfaceOp'],
): SessionHistoryRecord {
  return {
    type: 'event',
    event: { type, seq, time: seq + 1, data, ...(surfaceOp === undefined ? {} : { surfaceOp }) },
  }
}

function inboxEvent(seq: number, text: string, quoteRanges: QuoteRange[]): SessionHistoryRecord {
  return eventRecord(seq, 'agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    removedCount: 0,
    inserted: [{
      id: 'msg-1',
      role: 'user',
      source: { kind: 'user', rpcId: 'rpc-1' },
      content: [
        { type: 'text', text, quoteRanges },
        { type: 'image', mediaType: 'image/png', data: 'AA==' },
      ],
    }],
  })
}

function admittedEvent(
  seq: number,
  text: string,
  quoteRanges?: QuoteRange[],
  kind = 'user',
): SessionHistoryRecord {
  return eventRecord(seq, 'user/message', {
    id: 'msg-1',
    role: 'user',
    source: { kind },
    content: [{ type: 'text', text, ...(quoteRanges === undefined ? {} : { quoteRanges }) }],
  }, 'append')
}

function windowOf(entries: SessionHistoryRecord[], headerId: SessionId = virtualSource): DesktopHistoryWindow {
  return {
    header: { version: 1, id: headerId, createdAt: 1, isSeeded: false },
    entries,
    hasMore: false,
  }
}

function ranges(text: string, markers: readonly string[]): QuoteRange[] {
  return [
    { start: 0, end: 5 },
    ...markers.map((marker) => {
      const start = text.indexOf(marker)
      if (start < 0 || text.indexOf(marker, start + 1) >= 0) throw new Error(`Expected one ${marker}`)
      return { start, end: start + marker.length }
    }),
  ]
}

describe('relay history reference projection', () => {
  const nativeMention = identityMention(identity)
  const nativeTag = tag(identity)

  it('maps canonical inbox URIs and quote ranges while preserving existing and malformed forms', () => {
    const markers = ['请对比', '与快照', tail]
    const otherHost = virtual(context, 'deadbeef')
    const currentPrefixed = contextMention(virtual(context))
    const otherMention = contextMention(otherHost)
    const otherBare = `${SESSION_IDENTITY_SCHEME}${payload(otherHost)}`
    const malformed = 'dsh-session:not-canonical-json'
    const nativeText = [
      `合成引文甲：合成前缀\n请对比 ${identityMention(identity)}`,
      `与快照 ${contextMention(context)}`,
      `已前缀 ${currentPrefixed}`,
      `异主机 ${otherMention}`,
      `裸快照 ${encodeSessionReferenceUri(context)}`,
      `裸身份 ${SESSION_IDENTITY_SCHEME}${payload(identity)}`,
      `异主机裸 ${otherBare}`,
      `坏地址 ${malformed}`,
      `普通 dsh-session 字样 ${tail}`,
    ].join(' ')
    const mappedText = [
      `合成引文甲：合成前缀\n请对比 ${identityMention(virtual(identity))}`,
      `与快照 ${contextMention(virtual(context))}`,
      `已前缀 ${currentPrefixed}`,
      `异主机 ${otherMention}`,
      `裸快照 ${encodeSessionReferenceUri(virtual(context))}`,
      `裸身份 ${SESSION_IDENTITY_SCHEME}${payload(virtual(identity))}`,
      `异主机裸 ${otherBare}`,
      `坏地址 ${malformed}`,
      `普通 dsh-session 字样 ${tail}`,
    ].join(' ')
    const window = windowOf([inboxEvent(0, nativeText, ranges(nativeText, markers))])
    const snapshot = structuredClone(window)
    const result = mapRelayHistoryReferences(window, virtualSource, scope)
    expect(result?.entries).toEqual([inboxEvent(0, mappedText, ranges(mappedText, markers))])
    expect(window).toEqual(snapshot)
  })

  it('maps admitted identity tags while preserving existing virtual, cross-host and malformed tags', () => {
    const otherHost = virtual(identity, 'deadbeef')
    const malformed = [
      '<session-identity>{bad}</session-identity>',
      '<session-identity>{"label":"缺地址"}</session-identity>',
      '<session-identity>{"label":"空地址","sessionId":""}</session-identity>',
      '<session-identity>{"label":"<尖括号>","sessionId":"session-x"}</session-identity>',
    ]
    const nativeText = [
      '一', tag(identity),
      '二', tag(virtual(identity), { label: '快照 B' }),
      '三', tag(otherHost),
      '四', ...malformed,
      tail,
    ].join(' ')
    const mappedText = [
      '一', tag(virtual(identity)),
      '二', tag(virtual(identity), { label: '快照 B' }),
      '三', tag(otherHost),
      '四', ...malformed,
      tail,
    ].join(' ')
    const window = windowOf([admittedEvent(0, nativeText, ranges(nativeText, [tail]))])
    const snapshot = structuredClone(window)
    const result = mapRelayHistoryReferences(window, virtualSource, scope)
    expect(result?.entries).toEqual([admittedEvent(0, mappedText, ranges(mappedText, [tail]))])
    expect(window).toEqual(snapshot)
  })

  it('preserves identity tag escaping and unrelated fields', () => {
    const data = { label: '标题<标签>dsh-session:合成', hint: '提示 <x> dsh-session-id: 保留', extra: ['值', '1'] }
    const nativeText = `前缀 ${tag(identity, data)} ${tail}`
    const mappedTag = tag(virtual(identity), data)
    const mappedText = `前缀 ${mappedTag} ${tail}`
    const window = windowOf([admittedEvent(0, nativeText, ranges(nativeText, [tail]))])
    const result = mapRelayHistoryReferences(window, virtualSource, scope)
    expect(result?.entries).toEqual([admittedEvent(0, mappedText, ranges(mappedText, [tail]))])
    expect(mappedTag).toContain('\\u003c')
    expect(mappedTag).toContain('dsh-session\\u003a')
    expect(JSON.parse(mappedTag.slice('<session-identity>'.length, -'</session-identity>'.length)))
      .toEqual({
        label: '标题<标签>dsh-session:合成',
        sessionId: virtual(identity),
        hint: '提示 <x> dsh-session-id: 保留',
        extra: ['值', '1'],
      })
  })

  const unchanged: [string, SessionHistoryRecord][] = [
    ['non-user message', admittedEvent(0, `${nativeMention} ${nativeTag}`, undefined, 'session-reference')],
    ['direct-user plain text', admittedEvent(0, `普通文本 ${nativeMention}`)],
    ['non-user inbox item', eventRecord(0, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 0,
      inserted: [{
        id: 'msg-2',
        role: 'user',
        source: { kind: 'system' },
        content: [{ type: 'text', text: `${nativeMention} ${nativeTag}` }],
      }],
    })],
    ['other events', eventRecord(0, 'session/title', { title: nativeMention, detail: nativeTag })],
  ]

  it.each(unchanged)('leaves %s unchanged', (_name, entry) => {
    const window = windowOf([entry])
    expect(mapRelayHistoryReferences(window, virtualSource, scope)).toBe(window)
  })

  const misses: [string, SessionId, SessionId][] = [
    ['a local session', source, source],
    ['another relay server', virtual(source, '87654321'), virtual(source, '87654321')],
    ['an empty native remainder', SessionId(`zr~${serverId}~`), SessionId(`zr~${serverId}~`)],
    ['a mismatched window header', virtualSource, source],
  ]

  it.each(misses)('returns a cache miss for %s', (_name, sessionId, headerId) => {
    const window = windowOf([admittedEvent(0, nativeTag)], headerId)
    expect(mapRelayHistoryReferences(window, sessionId, scope)).toBeUndefined()
  })

  it('returns a cache miss when the authorized scope server is not canonical', () => {
    const window = windowOf([admittedEvent(0, nativeTag)])
    expect(mapRelayHistoryReferences(window, virtualSource, { ...scope, serverId: '1234ABCd' })).toBeUndefined()
  })

  it('returns a cache miss when projection grows the page past its byte budget', () => {
    const record = (text: string) => inboxEvent(0, text, [{ start: 0, end: 5 }])
    const baseBytes = Buffer.byteLength(JSON.stringify([record(nativeMention)]))
    const gap = 8
    const delta = Buffer.byteLength(JSON.stringify([record(identityMention(virtual(identity)))])) - baseBytes
    expect(delta).toBeGreaterThan(gap)
    const padding = DESKTOP_HISTORY_PAGE_BYTES - baseBytes - gap
    const entries = [record(`${nativeMention}${'a'.repeat(padding)}`)]
    expect(Buffer.byteLength(JSON.stringify(entries))).toBeLessThanOrEqual(DESKTOP_HISTORY_PAGE_BYTES)
    const mapped = [record(`${identityMention(virtual(identity))}${'a'.repeat(padding)}`)]
    expect(Buffer.byteLength(JSON.stringify(mapped))).toBeGreaterThan(DESKTOP_HISTORY_PAGE_BYTES)
    expect(mapRelayHistoryReferences(windowOf(entries), virtualSource, scope)).toBeUndefined()
  })
})
