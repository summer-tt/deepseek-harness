// @vitest-environment jsdom
/**
 * What counts as a usable exact window for one unloaded Turn.
 *
 * The reader must open on the requested Turn's own anchor and carry a row that Turn can
 * render. A window whose only messages belong to a later Turn - or whose anchor is not the
 * Turn start at all - cannot serve the request and must fall back to paging.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SessionFace, SessionLiveEventEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { readExactTurn } from '../src/client/apply.ts'

function turnStart(seq: number, turn: number): SessionLiveEventEntry {
  return { type: 'event', event: { seq: SessionSeq(seq), time: seq, type: 'turn/start', data: { turn } } }
}

function user(seq: number, text: string): SessionLiveEventEntry {
  const data = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  return { type: 'event', event: { seq: SessionSeq(seq), time: seq, type: 'user/message', data, surfaceOp: 'append' } }
}

function turnEnd(seq: number, turn: number): SessionLiveEventEntry {
  return { type: 'event', event: { seq: SessionSeq(seq), time: seq, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } } }
}

function sessionReturning(entries: readonly SessionLiveEventEntry[] | undefined, startSeq = 0): Required<Pick<SessionFace, 'seekHistory'>> {
  const address = { kind: 'session', sessionId: brandString<SessionId>('s1') } as const
  const authority = { generation: 1, historyVersion: 'v1', address, binding: { browser: true } } as const
  return {
    seekHistory: vi.fn(async () => entries === undefined ? undefined
      : { entries, startSeq, endSeq: startSeq + entries.length, authority, historyVersion: 'v1' }),
  }
}

describe('exact turn window', () => {
  it('accepts a window whose anchor is the requested turn and that carries its own rows', async () => {
    const entries = [turnStart(40, 7), user(41, 'prompt'), turnEnd(42, 7)]
    const window = await readExactTurn(sessionReturning(entries, 40), 40)
    expect(window?.startSeq).toBe(40)
    expect(window?.entries).toHaveLength(3)
  })

  it('rejects a window whose messages belong only to a later turn', async () => {
    // The anchor is present but its own Turn has no renderable row; a later Turn's prompt
    // must not stand in for it.
    const entries = [turnStart(40, 7), turnEnd(41, 7), turnStart(42, 8), user(43, 'later prompt'), turnEnd(44, 8)]
    expect(await readExactTurn(sessionReturning(entries, 40), 40)).toBeUndefined()
  })

  it('rejects a window where only the preceding Turn supplied a message', async () => {
    const entries = [user(38, 'earlier prompt'), turnEnd(39, 6), turnStart(40, 7), turnEnd(41, 7)]
    expect(await readExactTurn(sessionReturning(entries, 38), 40)).toBeUndefined()
  })

  it('rejects a window whose anchor is not a turn start', async () => {
    const entries = [user(40, 'not a start'), turnEnd(41, 7)]
    expect(await readExactTurn(sessionReturning(entries, 40), 40)).toBeUndefined()
  })

  it('rejects a window with no renderable row at all', async () => {
    const entries = [turnStart(40, 7), turnEnd(41, 7)]
    expect(await readExactTurn(sessionReturning(entries, 40), 40)).toBeUndefined()
  })

  it('rejects a clipped window that omits the anchor', async () => {
    const entries = [user(41, 'prompt'), turnEnd(42, 7)]
    expect(await readExactTurn(sessionReturning(entries, 41), 40)).toBeUndefined()
  })

  it('reports a miss when the reader itself misses', async () => {
    expect(await readExactTurn(sessionReturning(undefined), 40)).toBeUndefined()
  })
})
