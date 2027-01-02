// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ChatNavigation, type ChatNavigationInput } from '../src/client/chat/use-chat-navigation.ts'
import { ChatReading } from '../src/client/chat/use-chat-reading.ts'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'
import { ScrollFollow } from '../src/client/chat/use-scroll-follow.ts'

function fixture() {
  const viewport = new ChatViewport()
  vi.spyOn(viewport, 'confirmHistoryStart').mockReturnValue(true)
  const mode = vi.spyOn(viewport, 'historyConsumption').mockReturnValue('native')
  const reading = new ChatReading(viewport, { read: () => null, save: () => {} }, {
    initialized: true, followingTail: false, activeTurn: 1,
  }, () => {}, new ScrollFollow(false, 24))
  const loadOlder = vi.fn()
  const consumeOlder = vi.fn(() => true)
  const onIntent = vi.fn()
  let input: ChatNavigationInput = {
    isOpen: true, firstSeq: SessionSeq(20), hasMore: true, loadingOlder: false,
    historyLoadStatus: 'idle', loadOlder, consumeOlder, loadThrough: async () => {},
  }
  const navigation = new ChatNavigation(viewport, reading, input, () => {}, onIntent)
  const check = () => {
    navigation.requestHistoryCheck()
    vi.advanceTimersByTime(20)
  }
  const ready = () => {
    input = { ...input, historyLoadStatus: 'pendingConsumption' }
    navigation.setInput(input)
  }
  const showLiveList = (visible: boolean): void => {
    input = { ...input, liveListVisible: visible }
    navigation.setInput(input)
  }
  const update = (patch: Partial<ChatNavigationInput>): void => {
    input = { ...input, ...patch }
    navigation.setInput(input)
  }
  return { viewport, navigation, reading, mode, loadOlder, consumeOlder, onIntent, check, ready, showLiveList, update }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('history consumption intent', () => {
  it('pauses a queued automatic history check while the live list is hidden', () => {
    const h = fixture()
    h.navigation.requestHistoryCheck()
    h.showLiveList(false)
    h.check()
    expect(h.loadOlder).not.toHaveBeenCalled()
    h.showLiveList(true)
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it.each(['motion', 'pointer', 'unavailable'] as const)('leaves an automatic page for a click after %s', (blocker) => {
    const h = fixture()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.ready()
    h.mode.mockReturnValue(blocker)
    h.check()
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    h.mode.mockReturnValue('native')
    h.ready()
    h.check()
    h.check()
    expect(h.consumeOlder).not.toHaveBeenCalled()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.navigation.loadEarlier()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it.each(['touch', 'inner-scroll'] as const)('continues automatic consumption after %s ends', (blocker) => {
    const h = fixture()
    h.check()
    h.ready()
    h.mode.mockReturnValue(blocker)
    h.check()
    expect(h.onIntent).toHaveBeenLastCalledWith('auto')
    expect(h.consumeOlder).not.toHaveBeenCalled()
    h.mode.mockReturnValue('native')
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it.each(['motion', 'touch', 'pointer', 'inner-scroll', 'unavailable'] as const)(
    'uses baseline manual paging for a cached page without consulting the automatic %s gate', (blocker) => {
      const h = fixture()
      h.ready()
      h.mode.mockReturnValue(blocker)
      const begin = vi.spyOn(h.viewport, 'beginManualPaging')
      h.navigation.loadEarlier()
      h.check()
      expect(h.mode).not.toHaveBeenCalled()
      expect(begin).toHaveBeenCalledOnce()
      expect(h.loadOlder).not.toHaveBeenCalled()
      expect(h.consumeOlder).toHaveBeenCalledOnce()
      expect(h.onIntent).toHaveBeenLastCalledWith('none')
      h.navigation.dispose()
    },
  )

  it('joins a pending automatic request when clicked and consumes once after it returns', () => {
    const h = fixture()
    h.check()
    h.navigation.loadEarlier()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.ready()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    h.navigation.dispose()
  })

  it.each(['touch', 'inner-scroll'] as const)('keeps %s ahead of an active motion blocker', (input) => {
    const viewport = new ChatViewport()
    const root = document.createElement('div')
    const inner = document.createElement('div')
    inner.dataset.stepProcessBody = ''
    root.append(inner)
    document.body.append(root)
    viewport.attach(root, root)
    vi.spyOn(viewport.motion, 'active').mockReturnValue(true)
    if (input === 'touch') root.dispatchEvent(new Event('touchstart', { bubbles: true }))
    else inner.dispatchEvent(new Event('scroll'))
    expect(viewport.historyConsumption()).toBe(input)
    viewport.detach()
    root.remove()
  })

  it.each([true, false])('resumes a touch-deferred page after returning to the tail (checked=%s)', (checked) => {
    const h = fixture()
    h.check()
    h.mode.mockReturnValue('touch')
    h.ready()
    if (checked) h.check()
    h.navigation.cancel()
    h.mode.mockReturnValue('native')
    h.check()
    expect(h.consumeOlder).not.toHaveBeenCalled()
    h.navigation.readerSampled({ position: null, followingTail: false, movedByReader: true })
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it('does not consume a cached page on a fresh view until clicked', () => {
    const h = fixture()
    h.ready()
    h.check()
    expect(h.consumeOlder).not.toHaveBeenCalled()
    h.navigation.loadEarlier()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })
})

describe('explicit top wheel and scroll overscroll paging', () => {
  it('requests and consumes one page from a fresh top wheel, joining a loading request', () => {
    const h = fixture()
    h.navigation.onTopWheel()
    h.navigation.onTopWheel()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('manual')
    h.navigation.onTopWheel()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.ready()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    h.navigation.dispose()
  })

  it('consumes a cached page from a top wheel without a click or automatic blockers', () => {
    const h = fixture()
    h.ready()
    h.mode.mockReturnValue('pointer')
    const begin = vi.spyOn(h.viewport, 'beginManualPaging')
    h.navigation.onTopWheel()
    h.check()
    expect(h.loadOlder).not.toHaveBeenCalled()
    expect(h.mode).not.toHaveBeenCalled()
    expect(begin).toHaveBeenCalledOnce()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it.each(['error', 'exhausted', 'hidden'] as const)('does not page from a top wheel when %s', (state) => {
    const h = fixture()
    if (state === 'error') h.update({ historyLoadStatus: 'error' })
    else if (state === 'exhausted') h.update({ hasMore: false })
    else h.showLiveList(false)
    h.navigation.onTopWheel()
    h.check()
    expect(h.loadOlder).not.toHaveBeenCalled()
    expect(h.consumeOlder).not.toHaveBeenCalled()
    h.navigation.dispose()
  })

  it('joins an automatic loading request from a top wheel and consumes the page manually', () => {
    const h = fixture()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('auto')
    h.navigation.onTopWheel()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('manual')
    h.ready()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it('requests one manual page for an upward overscroll and applies the residual once after consumption', () => {
    const h = fixture()
    const landing = { metrics: { top: 0, floor: 600, height: 400 }, position: null, turn: null }
    const residual = vi.spyOn(h.viewport, 'applyScrollResidual').mockReturnValue(landing)
    h.navigation.onScrollOverscroll(400)
    h.navigation.onScrollOverscroll(400)
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('manual')
    expect(h.navigation.settleConsumedOverscroll()).toBe(false)
    h.ready()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    h.update({ historyLoadStatus: 'idle' })
    expect(h.navigation.settleConsumedOverscroll()).toBe(true)
    expect(residual).toHaveBeenCalledExactlyOnceWith(400)
    expect(h.navigation.settleConsumedOverscroll()).toBe(false)
    expect(residual).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it('consumes a cached page from an overscroll without another request', () => {
    const h = fixture()
    h.ready()
    const landing = { metrics: { top: 0, floor: 600, height: 400 }, position: null, turn: null }
    const residual = vi.spyOn(h.viewport, 'applyScrollResidual').mockReturnValue(landing)
    h.navigation.onScrollOverscroll(320)
    h.check()
    expect(h.loadOlder).not.toHaveBeenCalled()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    h.update({ historyLoadStatus: 'idle' })
    expect(h.navigation.settleConsumedOverscroll()).toBe(true)
    expect(residual).toHaveBeenCalledExactlyOnceWith(320)
    h.navigation.dispose()
  })

  it('joins an in-flight request during an overscroll and keeps the latest residual', () => {
    const h = fixture()
    const landing = { metrics: { top: 0, floor: 600, height: 400 }, position: null, turn: null }
    const residual = vi.spyOn(h.viewport, 'applyScrollResidual').mockReturnValue(landing)
    h.navigation.onScrollOverscroll(400)
    h.check()
    h.navigation.onScrollOverscroll(48)
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.ready()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    h.update({ historyLoadStatus: 'idle' })
    expect(h.navigation.settleConsumedOverscroll()).toBe(true)
    expect(residual).toHaveBeenCalledExactlyOnceWith(48)
    h.navigation.dispose()
  })

  it.each(['error', 'exhausted', 'hidden'] as const)('cancels an overscroll without paging when %s', (state) => {
    const h = fixture()
    if (state === 'error') h.update({ historyLoadStatus: 'error' })
    else if (state === 'exhausted') h.update({ hasMore: false })
    else h.showLiveList(false)
    const residual = vi.spyOn(h.viewport, 'applyScrollResidual')
    h.navigation.onScrollOverscroll(400)
    h.check()
    expect(h.loadOlder).not.toHaveBeenCalled()
    expect(h.consumeOlder).not.toHaveBeenCalled()
    expect(h.navigation.settleConsumedOverscroll()).toBe(false)
    expect(residual).not.toHaveBeenCalled()
    h.navigation.dispose()
  })

  it('drops the residual on a new reader gesture while the requested page still consumes', () => {
    const h = fixture()
    const residual = vi.spyOn(h.viewport, 'applyScrollResidual')
    h.navigation.onScrollOverscroll(400)
    h.check()
    h.navigation.cancelOverscroll()
    h.ready()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(h.navigation.settleConsumedOverscroll()).toBe(false)
    expect(residual).not.toHaveBeenCalled()
    h.navigation.dispose()
  })

  it('cancels an overscroll on failure, exhausted consumption, reset, and dispose', () => {
    const failed = fixture()
    failed.consumeOlder.mockReturnValue(false)
    failed.navigation.onScrollOverscroll(400)
    failed.check()
    failed.ready()
    failed.check()
    expect(failed.consumeOlder).toHaveBeenCalledOnce()
    expect(failed.navigation.settleConsumedOverscroll()).toBe(false)
    failed.navigation.dispose()

    const reset = fixture()
    const residual = vi.spyOn(reset.viewport, 'applyScrollResidual')
    reset.navigation.onScrollOverscroll(400)
    reset.navigation.reset()
    reset.check()
    expect(reset.navigation.settleConsumedOverscroll()).toBe(false)
    expect(residual).not.toHaveBeenCalled()
    reset.navigation.dispose()

    const disposed = fixture()
    disposed.navigation.onScrollOverscroll(400)
    disposed.navigation.dispose()
    vi.advanceTimersByTime(20)
    expect(disposed.loadOlder).not.toHaveBeenCalled()
  })
})
