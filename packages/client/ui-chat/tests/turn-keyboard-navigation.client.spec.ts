// @vitest-environment jsdom
/** Keyboard turn navigation: merged rail adjacency, boundaries, busy state, and stale jumps. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import {
  mergeTurnRailItems, resolveTurnRailCommand, type TurnRailItem,
} from '../src/client/chat/turn-rail-items.ts'
import { ChatNavigation, type ChatNavigationInput } from '../src/client/chat/use-chat-navigation.ts'
import { ChatReading } from '../src/client/chat/use-chat-reading.ts'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'
import { ScrollFollow } from '../src/client/chat/use-scroll-follow.ts'
import type { TurnNavigationItem } from '../src/client/contract/snapshot.ts'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function loaded(turn: number): TurnNavigationItem {
  return {
    turn,
    anchorKey: `anchor-${String(turn)}`,
    prompt: `prompt ${String(turn)}`,
    response: `response ${String(turn)}`,
  }
}

/**
 * Merged rail with gaps: turns 1 and 3 are outline-only, 5 and 9 are loaded.
 * Turn 5 inherits the outline preview while keeping its loaded anchor.
 */
function mergedRail(): readonly TurnRailItem[] {
  return mergeTurnRailItems(
    [loaded(5), loaded(9)],
    [
      { turn: 1, seq: 10, prompt: 'first outline', response: '' },
      { turn: 3, seq: 30, prompt: 'third outline', response: 'third response' },
      { turn: 5, seq: 50, prompt: 'outline five', response: 'outline response five' },
      { turn: 9, seq: 90, prompt: 'outline nine', response: '' },
    ],
  )
}

describe('resolveTurnRailCommand', () => {
  it('returns to a fully hidden prompt before stepping back, even in a single turn', () => {
    const list = document.createElement('div')
    const prompt = document.createElement('div')
    const answer = document.createElement('div')
    list.append(prompt, answer)
    prompt.dataset.chatTurn = answer.dataset.chatTurn = '5'
    prompt.dataset.chatNodeKey = 'anchor-5'
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 500, 600))
    vi.spyOn(answer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 500, 3000))
    const box = vi.spyOn(prompt, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 60, 500, 40))
    const rail = mergedRail()
    const single = mergeTurnRailItems([loaded(5)], [])
    expect(resolveTurnRailCommand(single, 5, 'previous', list)?.turn).toBe(5)
    expect(resolveTurnRailCommand(rail, 5, 'previous', list)?.turn).toBe(5)
    expect(resolveTurnRailCommand(rail, 5, 'next', list)?.turn).toBe(9)
    box.mockReturnValue(new DOMRect(0, 61, 500, 40))
    expect(resolveTurnRailCommand(rail, 5, 'previous', list)?.turn).toBe(3)
    box.mockReturnValue(new DOMRect(0, 124, 500, 40))
    expect(resolveTurnRailCommand(single, 5, 'previous', list)).toBeUndefined()
    prompt.remove()
    expect(resolveTurnRailCommand(rail, 5, 'previous', list)?.turn).toBe(5)
  })

  it('walks adjacent merged rail items across loaded/unloaded turns and number gaps', () => {
    const rail = mergedRail()
    expect(rail.map(item => item.turn)).toEqual([1, 3, 5, 9])

    const previous = resolveTurnRailCommand(rail, 5, 'previous')
    expect(previous).toBe(rail[1])
    expect(previous).toMatchObject({ turn: 3, anchor: { kind: 'unloaded', seq: 30 } })

    const next = resolveTurnRailCommand(rail, 3, 'next')
    expect(next).toBe(rail[2])
    expect(next).toMatchObject({ turn: 5, anchor: { kind: 'loaded', key: 'anchor-5' } })

    expect(resolveTurnRailCommand(rail, 1, 'next')?.turn).toBe(3)
    expect(resolveTurnRailCommand(rail, 9, 'previous')?.turn).toBe(5)
  })

  it('jumps to the merged first and last turns from any active turn or unknown active turn', () => {
    const rail = mergedRail()
    expect(resolveTurnRailCommand(rail, 5, 'first')).toBe(rail[0])
    expect(resolveTurnRailCommand(rail, 5, 'last')).toBe(rail.at(-1))
    expect(resolveTurnRailCommand(rail, null, 'first')?.turn).toBe(1)
    expect(resolveTurnRailCommand(rail, null, 'last')?.turn).toBe(9)
  })

  it('stops at both boundaries without wrapping and handles an empty or single-item rail', () => {
    const rail = mergedRail()
    expect(resolveTurnRailCommand(rail, 1, 'previous')).toBeUndefined()
    expect(resolveTurnRailCommand(rail, 9, 'next')).toBeUndefined()
    expect(resolveTurnRailCommand(rail, null, 'previous')).toBeUndefined()
    expect(resolveTurnRailCommand(rail, null, 'next')).toBeUndefined()

    const single = [rail[0]!]
    expect(resolveTurnRailCommand(single, 1, 'previous')).toBeUndefined()
    expect(resolveTurnRailCommand(single, 1, 'next')).toBeUndefined()
    expect(resolveTurnRailCommand(single, 1, 'first')).toBe(single[0])
    expect(resolveTurnRailCommand(single, 1, 'last')).toBe(single[0])

    expect(resolveTurnRailCommand([], 1, 'first')).toBeUndefined()
    expect(resolveTurnRailCommand([], 1, 'last')).toBeUndefined()
  })
})

function navigationFixture() {
  const viewport = new ChatViewport()
  vi.spyOn(viewport, 'confirmHistoryStart').mockReturnValue(true)
  vi.spyOn(viewport, 'beginPreserving').mockImplementation(() => {})
  vi.spyOn(viewport, 'stopPreserving').mockImplementation(() => {})
  vi.spyOn(viewport, 'cancelHistoryPrepend').mockImplementation(() => {})
  const scrollToTurn = vi.spyOn(viewport, 'scrollToTurn').mockImplementation((turn: number) => ({
    metrics: { top: 0, floor: 0, height: 600 },
    position: null,
    turn,
  }))
  const reading = new ChatReading(viewport, { read: () => null, save: () => {} }, {
    initialized: true, followingTail: false, activeTurn: 5,
  }, () => {}, new ScrollFollow(false, 24))
  const pendingLoads = new Map<number, { promise: Promise<void>; resolve: () => void }>()
  const loadThrough = vi.fn((seq: SessionSeq) => {
    let resolve!: () => void
    const promise = new Promise<void>((done) => { resolve = done })
    pendingLoads.set(seq, { promise, resolve })
    return promise
  })
  const input: ChatNavigationInput = {
    isOpen: true,
    firstSeq: SessionSeq(1),
    hasMore: true,
    loadingOlder: false,
    historyLoadStatus: 'idle',
    loadOlder: vi.fn(),
    consumeOlder: vi.fn(() => false),
    loadThrough,
  }
  let busy: number | null = null
  const busyChanges: (number | null)[] = []
  const navigation = new ChatNavigation(viewport, reading, input, (turn) => {
    busy = turn
    busyChanges.push(turn)
  })
  const settle = async (seq: number) => {
    pendingLoads.get(seq)?.resolve()
    await Promise.resolve()
    vi.advanceTimersByTime(20)
  }
  return { viewport, scrollToTurn, loadThrough, navigation, busy: () => busy, busyChanges, settle }
}

describe('ChatNavigation keyboard turn commands', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('navigates a loaded adjacent turn directly without loading history', () => {
    const h = navigationFixture()
    const rail = mergedRail()

    h.navigation.navigateTurn(rail, 9, 'previous')

    expect(h.loadThrough).not.toHaveBeenCalled()
    expect(h.scrollToTurn).toHaveBeenCalledExactlyOnceWith(5)
    expect(h.busy()).toBeNull()
  })

  it('loads an unloaded first turn, marks it busy, and clears busy after landing', async () => {
    const h = navigationFixture()
    const rail = mergedRail()

    h.navigation.navigateTurn(rail, 5, 'first')
    expect(h.loadThrough).toHaveBeenCalledExactlyOnceWith(10)
    expect(h.busy()).toBe(1)
    expect(h.scrollToTurn).not.toHaveBeenCalled()

    await h.settle(10)
    expect(h.scrollToTurn).toHaveBeenCalledExactlyOnceWith(1)
    expect(h.busy()).toBeNull()
  })

  it('bases consecutive commands on the latest pending target and ignores stale completions', async () => {
    const h = navigationFixture()
    const rail = mergedRail()

    h.navigation.navigateTurn(rail, 5, 'previous')
    expect(h.loadThrough).toHaveBeenNthCalledWith(1, 30)
    expect(h.busy()).toBe(3)

    // Active reading position is still 5, but 3 is the newest requested target.
    h.navigation.navigateTurn(rail, 5, 'previous')
    expect(h.loadThrough).toHaveBeenNthCalledWith(2, 10)
    expect(h.busy()).toBe(1)

    await h.settle(30)
    expect(h.scrollToTurn).not.toHaveBeenCalled()
    expect(h.busy()).toBe(1)

    await h.settle(10)
    expect(h.scrollToTurn).toHaveBeenCalledExactlyOnceWith(1)
    expect(h.busy()).toBeNull()
  })

  it('cancels an in-flight jump when a later loaded jump is requested', async () => {
    const h = navigationFixture()
    const rail = mergedRail()

    h.navigation.navigateTurn(rail, 5, 'previous')
    expect(h.loadThrough).toHaveBeenCalledWith(30)
    expect(h.busy()).toBe(3)

    h.navigation.navigateTurn(rail, 3, 'next')
    expect(h.scrollToTurn).toHaveBeenCalledExactlyOnceWith(5)
    expect(h.busy()).toBeNull()

    await h.settle(30)
    expect(h.scrollToTurn).toHaveBeenCalledExactlyOnceWith(5)
    expect(h.busy()).toBeNull()
  })

  it('releases a pending jump on reader interaction and late load completion', async () => {
    const h = navigationFixture()
    const rail = mergedRail()

    h.navigation.navigateTurn(rail, 5, 'previous')
    h.navigation.readerInteracted()
    expect(h.busy()).toBeNull()

    await h.settle(30)
    expect(h.scrollToTurn).not.toHaveBeenCalled()
    expect(h.busy()).toBeNull()
  })

  it('releases a pending jump on reset and leaves boundary commands inert', async () => {
    const h = navigationFixture()
    const rail = mergedRail()

    h.navigation.navigateTurn(rail, 5, 'previous')
    h.navigation.reset()
    await h.settle(30)
    expect(h.scrollToTurn).not.toHaveBeenCalled()
    expect(h.busy()).toBeNull()

    h.navigation.navigateTurn(rail, 1, 'previous')
    h.navigation.navigateTurn(rail, 9, 'next')
    expect(h.loadThrough).toHaveBeenCalledTimes(1)
    expect(h.scrollToTurn).not.toHaveBeenCalled()
    expect(h.busy()).toBeNull()
  })
})
