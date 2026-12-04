import { describe, expect, it, vi } from 'vitest'
import { HistoryViewRetirement } from '../src/client/chat/history-view-retirement.ts'

describe('history view retirement', () => {
  it('waits for every captured surface in the session, independent of other views', () => {
    const retirement = new HistoryViewRetirement()
    const main = retirement.mount('session-a')!
    const split = retirement.mount('session-a')!
    const unrelated = retirement.mount('session-b')!
    const acknowledge = vi.fn()
    expect(retirement.begin({ scope: 'session-a', revision: 1 }, acknowledge)).toBe(true)
    const late = retirement.mount('session-a')!
    main.cleared(1)
    main.cleared(1)
    late.cleared(1)
    unrelated.cleared(1)
    expect(acknowledge).not.toHaveBeenCalled()
    split.cleared(1)
    expect(acknowledge).toHaveBeenCalledTimes(1)
    split.cleared(1)
    expect(acknowledge).toHaveBeenCalledTimes(1)
  })

  it('takes committed removal as a release without counting a replacement view', () => {
    const retirement = new HistoryViewRetirement()
    const main = retirement.mount('session-a')!
    const other = retirement.mount('session-a')!
    const acknowledge = vi.fn()
    expect(retirement.begin({ scope: 'session-a', revision: 1 }, acknowledge)).toBe(true)
    main.unmount()
    const replacement = retirement.mount('session-a')!
    replacement.cleared(1)
    expect(acknowledge).not.toHaveBeenCalled()
    other.unmount()
    expect(acknowledge).toHaveBeenCalledTimes(1)
  })

  it('does not confirm an unknown scope and refuses stale requests', () => {
    const retirement = new HistoryViewRetirement()
    const acknowledge = vi.fn()
    expect(retirement.begin({ scope: 'missing', revision: 2 }, acknowledge)).toBe(false)
    const mounted = retirement.mount('missing')!
    expect(retirement.begin({ scope: 'missing', revision: 2 }, acknowledge)).toBe(false)
    expect(retirement.begin({ scope: 'missing', revision: 1 }, acknowledge)).toBe(false)
    expect(retirement.begin({ scope: 'missing', revision: Number.NaN }, acknowledge)).toBe(false)
    expect(retirement.begin({ scope: 'missing', revision: 3 }, acknowledge)).toBe(true)
    mounted.cleared(2)
    expect(acknowledge).not.toHaveBeenCalled()
    mounted.cleared(3)
    expect(acknowledge).toHaveBeenCalledTimes(1)
  })

  it('drops cancelled and closed requests without confirming them', () => {
    const retirement = new HistoryViewRetirement()
    const mounted = retirement.mount('session-a')!
    const acknowledge = vi.fn()
    retirement.begin({ scope: 'session-a', revision: 1 }, acknowledge)
    retirement.cancel(1)
    mounted.cleared(1)
    retirement.begin({ scope: 'session-a', revision: 2 }, acknowledge)
    retirement.close()
    mounted.unmount()
    expect(retirement.mount('session-a')).toBeUndefined()
    expect(retirement.begin({ scope: 'session-a', revision: 3 }, acknowledge)).toBe(false)
    expect(acknowledge).not.toHaveBeenCalled()
  })

  it('bounds pending requests and does not confirm one cancelled by another callback', () => {
    const retirement = new HistoryViewRetirement()
    const mounted = retirement.mount('session-a')!
    const cancelled = vi.fn()
    const first = vi.fn(() => retirement.cancel(2))
    expect(retirement.begin({ scope: 'session-a', revision: 1 }, first)).toBe(true)
    for (let revision = 2; revision <= 16; revision++) {
      expect(retirement.begin({ scope: 'session-a', revision }, cancelled)).toBe(true)
    }
    expect(retirement.begin({ scope: 'session-a', revision: 17 }, cancelled)).toBe(false)
    mounted.unmount()
    expect(first).toHaveBeenCalledOnce()
    expect(cancelled).toHaveBeenCalledTimes(14)
  })
})
