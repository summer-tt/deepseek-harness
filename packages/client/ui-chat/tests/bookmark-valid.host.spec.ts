import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { describe, expect, it, vi } from 'vitest'
import { BookmarkValidity } from '../src/bookmark-valid/index.ts'
import { bookmarkCuts, isWithdrawn } from '../src/bookmark-valid/projection.ts'

function rewind(start: number, seq: number, source = 'dsh-rewind'): SessionEvent {
  return {
    type: 'user/message', seq, data: { source: { kind: source } },
    surfaceOp: { op: 'replace', startSeq: start, endSeq: seq - 2 }, sourceEventSeqs: [start, seq - 2],
  } as never
}

describe('Chat bookmark history authority', () => {
  it('excludes complete marker spans across pages, while retaining earlier content and re-sends', () => {
    const cuts = bookmarkCuts.apply([], rewind(13, 100_000))!
    expect(bookmarkCuts.apply(cuts, rewind(3, 100_004, 'compact'))).toBe(cuts)
    expect(isWithdrawn(cuts, 12)).toBe(false)
    for (const seq of [13, 300, 99_999, 100_000]) expect(isWithdrawn(cuts, seq)).toBe(true)
    expect(isWithdrawn(cuts, 100_001)).toBe(false)
    const next = bookmarkCuts.apply(cuts, rewind(100_003, 100_100))!
    expect(isWithdrawn(next, 100_002)).toBe(false)
    expect(isWithdrawn(next, 100_003)).toBe(true)
    expect(bookmarkCuts.apply(next, rewind(5, 100_200))).toEqual([{ start: 5, marker: 100_200 }])
    expect(bookmarkCuts.stateSchema.parse(JSON.parse(JSON.stringify(next)))).toEqual(next)
  })

  it('rejects malformed checkpoints and cannot certify an inconsistent marker', () => {
    expect(bookmarkCuts.stateSchema.safeParse([{ start: 2, marker: 4 }, { start: 3, marker: 8 }]).success).toBe(false)
    const invalid = bookmarkCuts.apply([], { ...rewind(5, 10), sourceEventSeqs: [6] } as never)
    expect(invalid).toBeNull()
    expect(bookmarkCuts.apply(invalid, rewind(3, 12))).toBeNull()
  })

  it('consults the registered, current whole-log state only and releases each observation and the registration', async () => {
    const ctx = new Context()
    const sessionId = 'bookmarked' as SessionId
    const dispose = vi.fn()
    const meta = { stateVersion: 1, registered: true, error: false, seq: 100_001 }
    const getState = vi.fn(() => ({ value: bookmarkCuts.apply([], rewind(20, 100_000)), meta }))
    const observeSession = vi.fn(async (): Promise<Pick<SessionObservation, 'data' | typeof Symbol.dispose>> => ({
      data: { getState, seq: 100_002 } as never, [Symbol.dispose]: dispose,
    }))
    const signal = new AbortController().signal
    ctx.provide('sessionController', {} as never)
    ctx.provide('sessionQuery', { observeSession } as never)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const fiber = ctx.plugin(BookmarkValidity)
    await fiber
    const check = (seq: number) => ctx.bookmarkValidity.check({ sessionId, seq }, signal)
    expect(await check(-1)).toBe('changed')
    expect(observeSession).not.toHaveBeenCalled()
    expect(await check(100_002)).toBe('changed')
    expect(await check(19)).toBe('ok')
    expect(await check(20)).toBe('rewound')
    expect(await check(100_001)).toBe('ok')
    meta.seq--
    expect(await check(1)).toBe('unavailable')
    meta.seq++
    meta.registered = false
    expect(await check(1)).toBe('unavailable')
    expect(observeSession).toHaveBeenCalledWith(sessionId, { signal, projectionMode: 'none' })
    expect(getState).toHaveBeenCalledWith(bookmarkCuts.key)
    expect(dispose).toHaveBeenCalledTimes(6)
    const session = await createLiveSession(ctx, { id: sessionId })
    const startSeq = session.append('user/message', createUserMessage({ content: [], source: { kind: 'user' } }), {
      surfaceOp: 'append',
    }).seq
    const marker = session.append('user/message', createUserMessage({ content: [], source: { kind: 'dsh-rewind' } as never }), {
      surfaceOp: { op: 'replace', startSeq, endSeq: startSeq }, sourceEventSeqs: [startSeq],
    }).seq
    expect(ctx.sessionProjections.getProjections(session).meta.chatBookmarkCuts).toMatchObject({ seq: marker, error: false })
    observeSession.mockResolvedValue({ data: session.readonlyView(), [Symbol.dispose]: dispose })
    expect(await check(startSeq)).toBe('rewound')
    const resend = session.append('user/message', createUserMessage({ content: [], source: { kind: 'user' } }), {
      surfaceOp: 'append',
    }).seq
    expect(await check(resend)).toBe('ok')
    expect(await check(startSeq)).toBe('rewound')
    await fiber.dispose()
    expect(ctx.get('bookmarkValidity')).toBeUndefined()
    expect(ctx.sessionProjections.getProjections(session).meta.chatBookmarkCuts).toBeUndefined()
  })
})
