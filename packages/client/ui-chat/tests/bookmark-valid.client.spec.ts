import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import type { BookmarkPosition } from '../src/bookmark-types.ts'
import { validatePosition } from '../src/client/bookmarks/valid.ts'

const sessionId = 'test' as SessionId
const position: BookmarkPosition = { sessionId, variant: 'main', seq: 10, key: 'row', offset: 53, fingerprint: 'hash' }

function context(check: () => Promise<unknown>): Context {
  return { remote: { bookmarkValidity: { check } } } as never
}

describe('Chat bookmark validation client', () => {
  it('only sends the anchor, rechecking pending and committed rows after Rewind', async () => {
    const signal = new AbortController().signal
    const check = vi.fn(async () => ({ ok: true, value: 'ok' }))
    const ctx = context(check)
    expect(await validatePosition(ctx, position, signal)).toBe('ok')
    expect(check).toHaveBeenCalledWith({ sessionId, seq: 10 }, signal)
    const pending = { ...position, pending: true }
    expect(await validatePosition(ctx, pending, signal)).toBe('pending')
    check.mockResolvedValue({ ok: true, value: 'rewound' })
    expect(await validatePosition(ctx, pending, signal)).toBe('rewound')
    expect(await validatePosition(ctx, position, signal)).toBe('rewound')
  })

  it('fails closed on access denial, transport loss, or cancellation before or during the read', async () => {
    const controller = new AbortController()
    const { signal } = controller
    const check = vi.fn<() => Promise<unknown>>()
    const ctx = context(check)
    check.mockResolvedValueOnce({ ok: false, error: { code: 'remote-access/denied' } })
    expect(await validatePosition(ctx, position, signal)).toBe('denied')
    check.mockRejectedValueOnce(new Error('disconnected'))
    expect(await validatePosition(ctx, position, signal)).toBe('unavailable')
    check.mockResolvedValueOnce({ ok: true, value: 'ok' })
    const result = validatePosition(ctx, position, signal)
    controller.abort()
    expect(await result).toBe('unavailable')
    expect(await validatePosition(ctx, position, signal)).toBe('unavailable')
    expect(check).toHaveBeenCalledTimes(3)
  })
})
