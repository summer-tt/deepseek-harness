// @vitest-environment jsdom
/**
 * What counts as a usable exact window for one unloaded Turn.
 *
 * The reader must open on the requested Turn's own anchor and carry a row that Turn can
 * render. A window whose only messages belong to a later Turn - or whose anchor is not the
 * Turn start at all - cannot serve the request and must fall back to paging.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import { readExactTurn } from '../src/client/apply.ts'

type Entry = { readonly event: { readonly seq: number; readonly type: string; readonly data: unknown; readonly surfaceOp?: unknown } }

/** One `turn/start` at `seq` for `turn`. */
function turnStart(seq: number, turn: number): Entry {
  return { event: { seq, type: 'turn/start', data: { turn } } }
}

/** One append-origin user row at `seq`. */
function user(seq: number, text: string): Entry {
  return { event: { seq, type: 'user/message', data: { content: [{ type: 'text', text }] }, surfaceOp: 'append' } }
}

/** One `turn/end` at `seq` for `turn`. */
function turnEnd(seq: number, turn: number): Entry {
  return { event: { seq, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } } }
}

/** A Session stub whose exact reader returns one scripted window. */
function sessionReturning(entries: readonly Entry[] | undefined, startSeq = 0): SessionFace {
  return {
    seekHistory: vi.fn(async () => (entries === undefined
      ? undefined
      : { entries, startSeq, endSeq: startSeq + entries.length })),
  } as unknown as SessionFace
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
