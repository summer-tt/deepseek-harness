// @vitest-environment jsdom
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { EMPTY_CONVERSATION_SNAPSHOT } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { KeyedSnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ChatFlow } from '../src/client/chat/ChatFlow.tsx'
import { mergeTurnRailItems } from '../src/client/chat/turn-rail-items.ts'
import { useSearchableHidden } from '../src/client/chat/searchable-hidden.ts'
import { useChatScroll, type ChatScrollInput } from '../src/client/chat/use-chat-scroll.ts'
import type { ChatFlowSlotProps, ChatScrollPosition } from '../src/client/contract/slots.ts'
import { zh } from '../src/client/locale.ts'
import { createChatStore } from '../src/client/stores.ts'
import { chatSnapshotFixture } from './chat-snapshot-fixture.client.ts'
import { useDetailedPresentation } from './presentation-fixture.client.ts'

const count = 300
const height = 360

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function keyed<T>(read: (key: string) => T): KeyedSnapshotSelectorHook<T> {
  return ((key: string, select = (value: T) => value) => select(read(key))) as KeyedSnapshotSelectorHook<T>
}

function layout() {
  const sizes = new Map<number, number>()
  const scroller = document.createElement('div')
  scroller.dataset.conversationScroll = ''
  document.body.append(scroller)
  const flow = () => scroller.querySelector<HTMLElement>('[data-slot="conversation.chat.flow"]')!
  const rows = () => [...flow().querySelectorAll<HTMLElement>('[data-chat-turn]')]
  const row = (turn: number) => flow().querySelector<HTMLElement>(`[data-chat-turn="${turn}"]`)
  const size = (element: HTMLElement) => {
    const turn = Number(element.dataset.chatTurn)
    return turn ? sizes.get(turn) ?? (turn % 2 ? 80 : 160) : Number.parseFloat(element.style.height) || 0
  }
  const contentHeight = () => Array.from(flow()?.children ?? []).reduce((sum, item) => sum + size(item as HTMLElement), 0)
  Object.defineProperties(scroller, {
    clientHeight: { value: height },
    scrollHeight: { get: contentHeight },
    scrollTo: { value: ({ top }: ScrollToOptions) => { scroller.scrollTop = top ?? scroller.scrollTop } },
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return new DOMRect(0, 0, 640, height)
    if (this.parentElement !== flow()) return new DOMRect(0, -scroller.scrollTop, 640, contentHeight())
    let top = -scroller.scrollTop
    for (let prev = this.previousElementSibling; prev !== null; prev = prev.previousElementSibling) {
      top += size(prev as HTMLElement)
    }
    return new DOMRect(0, top, 640, size(this))
  })
  const observers = new Set<Observer>()
  class Observer implements ResizeObserver {
    readonly targets = new Set<Element>()
    constructor(readonly callback: ResizeObserverCallback) {}
    observe(target: Element) { observers.add(this); this.targets.add(target) }
    unobserve(target: Element) { this.targets.delete(target) }
    disconnect() { this.targets.clear(); observers.delete(this) }
  }
  vi.stubGlobal('ResizeObserver', Observer)
  function resize() {
    act(() => {
      for (const observer of [...observers]) {
        const entries = [...observer.targets].map((target) => {
          const contentRect = target.getBoundingClientRect()
          const box = [{ blockSize: contentRect.height, inlineSize: contentRect.width }]
          return { target, contentRect, borderBoxSize: box, contentBoxSize: box, devicePixelContentBoxSize: box }
        })
        observer.callback(entries, observer)
      }
    })
  }
  return { scroller, row, rows, resize, sizes }
}

function transcript(store: ReturnType<ReturnType<typeof createChatStore>['create']>, length: number, start = 1) {
  const turns = Array.from({ length: length - start + 1 }, (_, i) => i + start)
  const snapshot = chatSnapshotFixture({
    nodes: turns.map(turn => turn <= count ? {
      kind: 'user', seq: turn * 2, time: turn * 1000, turn, source: null,
      content: [{ type: 'text', text: `第 ${turn} 轮` }],
    } : {
      kind: 'assistant', seq: turn * 2, time: turn * 1000, turn, step: 1,
      blocks: [{ kind: 'text', text: `第 ${turn} 轮回复` }],
    }),
    turnEnds: new Map(turns.map(turn => [turn, turn * 2 + 1])),
  })
  const order = snapshot.order.filter((key) => {
    const kind = snapshot.nodes.get(key)?.kind
    return kind === 'user' || kind === 'assistant-step'
  })
  const loadedTurns = snapshot.navigation.items()
  const props = {
    sessionId: 'session', entries: order.map(key => ({ kind: 'node', key })),
    pendingInputs: [], deferCollapse: false, lastInputTurn: count,
    useSession: bindSnapshotSelector(createSnapshotStore({ running: false })),
    useChat: bindSnapshotSelector(createSnapshotStore(snapshot)),
    useConversation: bindSnapshotSelector(createSnapshotStore(EMPTY_CONVERSATION_SNAPSHOT)),
    useConnectionState: bindSnapshotSelector(createSnapshotStore('connected')),
    useChatNode: keyed(key => snapshot.nodes.get(key)),
    useChatNodeProcess: keyed(key => snapshot.nodes.processSource(key).getSnapshot()),
    useChatNodeBottom: keyed(key => snapshot.nodes.bottomSource(key).getSnapshot()),
    usePresentation: useDetailedPresentation, useGroupAction: useSearchableHidden,
    useStore: bindSnapshotSelector(store), actions: store.actions, t: makeTranslate(zh),
    renderSlot: (_slot: string, owner: { node: { key: string } }) => <span>{owner.node.key}</span>,
  } as ChatFlowSlotProps
  return { props, order, loadedTurns, firstSeq: start * 2, lastKey: order.at(-1)!, lastIsUser: length === count }
}

function mount(saved: ChatScrollPosition | null = null, start = 1) {
  vi.useFakeTimers()
  const page = layout()
  const store = createChatStore().create()
  const initial = transcript(store, count, start)
  const target = mergeTurnRailItems(initial.loadedTurns, []).find(item => item.turn === 40)!
  expect(target.turn).toBe(40)
  const input: ChatScrollInput = {
    ...initial, isOpen: true,
    steeringId: null, submissionId: null, submissionSteers: false, running: false, deferCompletedTurns: false,
    transcriptView: 'detailed', hasMore: false, loadingOlder: false, historyLoadStatus: 'idle',
    consumeOlder: vi.fn(() => false), loadOlder: vi.fn(), loadThrough: vi.fn(async () => {}),
    chatScroll: { read: () => saved, save: vi.fn() },
  }
  function Transcript({ current }: { readonly current: ReturnType<typeof transcript> }) {
    const state = useChatScroll({ ...input, ...current })
    return <>
      <div ref={state.listRef}>
        <div ref={state.columnRef} data-chat-flow="" data-chat-history-session="session"
          data-chat-history-binding="binding" data-chat-history-epoch="4">
          <div data-slot="conversation.chat.flow"><ChatFlow {...current.props} /></div>
        </div>
        <div data-chat-turn-spacer="" />
      </div>
      <button onClick={() => state.navigateToTurn(target)}>第 40 轮</button>
      <button onClick={state.returnToBottom}>返回底部</button>
    </>
  }
  const view = render(<Transcript current={initial} />, { container: page.scroller })
  function settle() {
    page.resize()
    act(() => { vi.advanceTimersByTime(64) })
    page.resize()
    act(() => { vi.advanceTimersByTime(64) })
  }
  function update(length: number, first = start) {
    view.rerender(<Transcript current={transcript(store, length, first)} />)
    settle()
  }
  function readMiddle() {
    fireEvent.wheel(page.scroller, { deltaY: -1000 })
    page.scroller.scrollTop = page.scroller.scrollHeight / 2
    fireEvent.scroll(page.scroller)
    settle()
    fireEvent(page.scroller, new Event('scrollend'))
    const anchor = page.rows().find(row => row.getBoundingClientRect().bottom > 0)!
    const turn = Number(anchor.dataset.chatTurn)
    expect(turn).toBeGreaterThan(100)
    expect(turn).toBeLessThan(210)
    return { anchor, turn, top: anchor.getBoundingClientRect().top }
  }
  settle()
  return { ...page, input, view, settle, update, readMiddle }
}

it('长会话只挂载可视行和缓冲行，滚动到开头时切换挂载范围', () => {
  const page = mount()
  expect(page.row(count)).not.toBeNull()
  expect.soft(page.rows().length).toBeLessThan(60)
  expect.soft(page.row(1) === null).toBe(true)
  fireEvent.wheel(page.scroller, { deltaY: -1000 })
  page.scroller.scrollTop = 0
  fireEvent.scroll(page.scroller)
  page.settle()
  expect(page.rows().slice(0, 4).map(row => row.dataset.chatTurn)).toEqual(['1', '2', '3', '4'])
  expect(page.rows().length).toBeLessThan(60)
  expect(page.row(count)).toBeNull()
})

it('导航到已加载的离屏轮次时不读取历史，按实际行高对齐后可返回底部', () => {
  const page = mount()
  expect.soft(page.row(40) === null).toBe(true)
  fireEvent.click(page.view.getByText('第 40 轮'))
  page.settle()
  expect(page.row(40)?.getBoundingClientRect().top).toBeCloseTo(24)
  expect(page.input.loadOlder).not.toHaveBeenCalled()
  expect(page.input.loadThrough).not.toHaveBeenCalled()
  expect.soft(page.row(count) === null).toBe(true)
  fireEvent.click(page.view.getByText('返回底部'))
  page.settle()
  expect(page.row(count)?.getBoundingClientRect().bottom).toBeCloseTo(height)
  expect(page.rows().length).toBeLessThan(60)
})

it('末行内容增高后仍跟随底部，读者向上滚动后停止跟随', () => {
  const page = mount()
  const before = page.scroller.scrollTop
  page.sizes.set(count, 480)
  page.settle()
  expect(page.scroller.scrollTop).toBeCloseTo(before + 320)
  expect(page.row(count)?.getBoundingClientRect().bottom).toBeCloseTo(height)
  fireEvent.wheel(page.scroller, { deltaY: -200 })
  page.scroller.scrollTop -= 200
  fireEvent.scroll(page.scroller)
  fireEvent(page.scroller, new Event('scrollend'))
  const reading = page.scroller.scrollTop
  page.sizes.set(count, 680)
  page.settle()
  expect(page.scroller.scrollTop).toBeCloseTo(reading)
  expect(page.rows().length).toBeLessThan(60)
})

it('只响应当前会话、绑定和历史版本的搜索定位请求', () => {
  const page = mount()
  const column = page.scroller.querySelector('[data-chat-flow]')!
  const detail = { key: 'fixture:user:80', sessionId: 'session', bindingId: 'binding', historyEpoch: 4 }
  const initial = page.scroller.scrollTop
  for (const stale of [{ sessionId: 'other' }, { bindingId: 'previous' }, { historyEpoch: 3 }, { signal: AbortSignal.abort() }]) {
    fireEvent(column, new CustomEvent('dsh:chat-reveal', { detail: { ...detail, ...stale } }))
    page.settle()
    expect(page.row(40)).toBeNull()
    expect(page.scroller.scrollTop).toBe(initial)
  }
  fireEvent(column, new CustomEvent('dsh:chat-reveal', { detail }))
  page.settle()
  expect(page.row(40)?.getBoundingClientRect().top).toBeCloseTo(24)
  expect(page.row(count)).toBeNull()
})

it('上翻到中段后，上方缓冲行增高不改变首个可视行的位置', () => {
  const page = mount()
  const { turn, top } = page.readMiddle()
  const before = page.scroller.scrollTop
  const buffer = page.row(turn - 2)!
  expect(buffer.getBoundingClientRect().bottom).toBeLessThanOrEqual(0)
  page.sizes.set(turn - 2, buffer.getBoundingClientRect().height + 175)
  page.settle()
  expect(page.row(turn)?.getBoundingClientRect().top).toBeCloseTo(top)
  expect(page.scroller.scrollTop).toBeCloseTo(before + 175)
  expect(page.row(count)).toBeNull()
})

it('阅读中段时向前插入已加载的历史轮次，保留可视行和偏移', () => {
  const page = mount(null, 31)
  const { turn, top } = page.readMiddle()
  page.update(count, 1)
  expect(page.row(turn)?.getBoundingClientRect().top).toBeCloseTo(top)
  expect(page.rows().length).toBeLessThan(60)
})

it('流式追加回复时仅在跟随状态下滚动到底部', () => {
  const page = mount()
  page.update(count + 1)
  expect(page.row(count + 1)?.getBoundingClientRect().bottom).toBeCloseTo(height)
  const { turn, top } = page.readMiddle()
  page.update(count + 2)
  expect(page.row(turn)?.getBoundingClientRect().top).toBeCloseTo(top)
  expect(page.row(count + 2)).toBeNull()
  fireEvent.click(page.view.getByText('返回底部'))
  page.settle()
  expect(page.row(count + 2)?.getBoundingClientRect().bottom).toBeCloseTo(height)
})

it('恢复已经加载的离屏锚点时保留行内偏移', () => {
  const page = mount({ anchorKey: 'fixture:user:80', seq: 80, anchorTop: -35, scrollTop: 999 })
  expect(page.row(40)?.getBoundingClientRect().top).toBeCloseTo(-35)
  expect(page.input.loadThrough).not.toHaveBeenCalled()
  expect(page.rows().length).toBeLessThan(60)
})
