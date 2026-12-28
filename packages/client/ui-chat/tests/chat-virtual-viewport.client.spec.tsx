// @vitest-environment jsdom
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import {
  EMPTY_CONVERSATION_SNAPSHOT, type GroupKey, type NodeKey, type RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { KeyedSnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ChatFlow } from '../src/client/chat/ChatFlow.tsx'
import { desktopMemory, EMPTY_CHAT_SCROLL } from '../src/client/chat/reading-position.ts'
import { mergeTurnRailItems } from '../src/client/chat/turn-rail-items.ts'
import { CHAT_REVEAL_READING_ANCHOR, useSearchableHidden } from '../src/client/chat/searchable-hidden.ts'
import { useVirtualFlow } from '../src/client/chat/virtual-flow.ts'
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
  return (key: string, select = (value: T) => value) => select(read(key))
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
    if (!turn) return Number.parseFloat(element.style.height) || 0
    return sizes.get(turn) ?? (turn % 2 ? 80 : 160)
  }
  const margin = () => Number.parseFloat(flow()?.parentElement?.style.marginTop ?? '') || 0
  const contentHeight = () => Array.from(flow()?.children ?? []).reduce((sum, item) => sum + size(item as HTMLElement), margin())
  Object.defineProperties(scroller, {
    clientHeight: { value: height },
    scrollHeight: { get: contentHeight },
    scrollTo: { value: ({ top }: ScrollToOptions) => { scroller.scrollTop = top ?? scroller.scrollTop } },
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return new DOMRect(0, 0, 640, height)
    if (this.dataset.chatGroupPart) return this.closest<HTMLElement>('[data-chat-group-key]')!.getBoundingClientRect()
    if (this.parentElement !== flow()) return new DOMRect(0, margin() - scroller.scrollTop, 640, contentHeight())
    let top = margin() - scroller.scrollTop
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
    useHistoryScope: () => undefined,
    usePresentation: useDetailedPresentation, useGroupAction: useSearchableHidden,
    useStore: bindSnapshotSelector(store), actions: store.actions, t: makeTranslate(zh),
    renderSlot: (_slot: string, owner: { node: { key: string } }) => <span>{owner.node.key}</span>,
  } as ChatFlowSlotProps
  return { props, order, nodes: snapshot.nodes, loadedTurns, firstSeq: start * 2, lastKey: order.at(-1)!, lastIsUser: length === count }
}

function delayedGroup(nodes: ReturnType<typeof transcript>['nodes']) {
  const key = 'delayed' as GroupKey
  const member = 'fixture:user:80' as NodeKey
  const entries: RenderEntry[] = Array.from({ length: count }, (_, i) => i === 39
    ? { kind: 'group', key } : { kind: 'node', key: `fixture:user:${(i + 1) * 2}` as NodeKey })
  const source = createSnapshotStore({ key, members: [{ kind: 'node' as const, key: member }],
    data: { turn: 40, closed: true, summary: { counts: [], running: undefined, runningDetail: '' } } })
  const grouped = { entries, groupSource: () => source }
  function Group() {
    const body = useRef<HTMLDivElement>(null)
    const [open, setOpen] = useState(false)
    useLayoutEffect(() => {
      const element = body.current!
      element.setAttribute('hidden', 'until-found')
      let timer: ReturnType<typeof setTimeout> | undefined
      const reveal = (event: Event) => {
        event.preventDefault()
        timer = setTimeout(() => { element.removeAttribute('hidden'); setOpen(true) }, 48)
      }
      element.addEventListener(CHAT_REVEAL_READING_ANCHOR, reveal)
      return () => {
        element.removeEventListener(CHAT_REVEAL_READING_ANCHOR, reveal)
        clearTimeout(timer)
      }
    }, [])
    return <div data-chat-group-key={key} data-chat-anchor-key={`group:${key}`} data-chat-turn="40">
      <div ref={body} data-step-process-body="">
        {open && <span data-chat-group-part="response" data-chat-anchor-key={member}>分组内容</span>}
      </div>
    </div>
  }
  return function GroupFlow() {
    const { marker, start, end, before, after } = useVirtualFlow(entries, nodes, grouped)
    return <>
      <div ref={marker} style={{ height: before }} />
      {entries.slice(start, end).map((entry, i) => entry.kind === 'group' ? <Group key={entry.key} />
        : <div key={entry.key} data-chat-anchor-key={entry.key} data-chat-turn={start + i + 1} />)}
      <div style={{ height: after }} />
    </>
  }
}

function mount(saved: ChatScrollPosition | null = null, start = 1, group?: 'live' | 'history', overrides?: Partial<ChatScrollInput>) {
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
    ...overrides,
  }
  const GroupFlow = delayedGroup(initial.nodes)
  const identity = { 'data-chat-history-session': 'session', 'data-chat-history-binding': 'binding', 'data-chat-history-epoch': '4' }
  function Transcript({ current }: { readonly current: ReturnType<typeof transcript> }) {
    const state = useChatScroll({ ...input, ...current })
    if (group === 'history') return <div data-chat-history-region="" {...identity}>
      <div><div data-slot="conversation.chat.flow"><GroupFlow /></div></div>
    </div>
    return <>
      <div ref={state.listRef}>
        <div ref={state.columnRef} data-chat-flow="" {...identity}>
          {input.hasMore && <div ref={state.historyEdgeRef} data-history-edge="" />}
          <div data-slot="conversation.chat.flow">{group ? <GroupFlow /> : <ChatFlow {...current.props} />}</div>
        </div>
        <div data-chat-turn-spacer="" />
      </div>
      <button onClick={() => { state.navigateToTurn(target) }}>第 40 轮</button>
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

function iphone() {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')
  return mount()
}

it('iPhone 首次上翻跨越多个虚拟窗口时保持可见行位置，惯性结束后只写入一次', () => {
  const page = iphone()
  const host = page.scroller
  let top = host.scrollTop
  const writes: number[] = []
  Object.defineProperty(host, 'scrollTop', {
    configurable: true, get: () => top,
    set: (value: number) => { writes.push(value - top); top = value },
  })
  for (const [pass, direction] of [-1, 1, -1].entries()) {
    writes.length = 0
    let drift = 0
    fireEvent.touchStart(host)
    for (let step = 0; step < 60; step++) {
      if (step === 10) fireEvent.touchEnd(host)
      const anchor = page.rows().find(row => row.getBoundingClientRect().bottom > 0)!
      const start = anchor.getBoundingClientRect().top
      top += direction * 48
      fireEvent.scroll(host)
      page.resize()
      act(() => { vi.advanceTimersByTime(16) })
      drift = Math.max(drift, Math.abs(anchor.getBoundingClientRect().top - start + direction * 48))
    }
    expect(page.rows().length).toBeLessThan(60)
    expect(drift).toBeLessThan(1)
    expect(writes).toEqual([])
    const anchor = page.rows().find(row => row.getBoundingClientRect().bottom > 0)!
    const y = anchor.getBoundingClientRect().top
    fireEvent(host, new Event('scrollend'))
    page.settle()
    expect(writes).toHaveLength(pass === 0 ? 1 : 0)
    expect(anchor.getBoundingClientRect().top).toBeCloseTo(y)
  }
})

it.each([175, -42, 30000])('iPhone 未收到 scrollend 时仍结算屏幕上方的高度变化 %i', (delta) => {
  const page = iphone()
  const { turn, anchor, top } = page.readMiddle()
  const initial = page.scroller.scrollTop
  fireEvent.touchStart(page.scroller)
  page.sizes.set(turn - 2, page.row(turn - 2)!.getBoundingClientRect().height + delta)
  page.resize()
  expect(page.scroller.scrollTop).toBe(initial)
  expect(anchor.getBoundingClientRect().top).toBeCloseTo(top)
  fireEvent.touchEnd(page.scroller)
  act(() => { vi.advanceTimersByTime(300) })
  expect(page.scroller.scrollTop).toBeCloseTo(initial + delta)
  expect(anchor.getBoundingClientRect().top).toBeCloseTo(top)
})

it('iPhone 切换列表后不再写入旧会话的高度差', () => {
  const page = iphone()
  const { turn } = page.readMiddle()
  fireEvent.touchStart(page.scroller)
  page.sizes.set(turn - 2, 600)
  page.resize()
  fireEvent.touchEnd(page.scroller)
  page.view.unmount()
  page.scroller.scrollTop = 100
  act(() => { vi.advanceTimersByTime(500) })
  expect(page.scroller.scrollTop).toBe(100)
})

it('iPhone 允许提前请求历史，惯性停止后才插入已准备的上一页', () => {
  const page = iphone()
  page.readMiddle()
  Object.assign(page.input, { hasMore: true, consumeOlder: vi.fn(() => true) })
  fireEvent.touchStart(page.scroller)
  page.update(count)
  expect(page.input.loadOlder).toHaveBeenCalledOnce()
  fireEvent.touchEnd(page.scroller)
  fireEvent.scroll(page.scroller)
  Object.assign(page.input, { historyLoadStatus: 'pendingConsumption' })
  page.update(count)
  expect(page.input.consumeOlder).not.toHaveBeenCalled()
  act(() => { vi.advanceTimersByTime(300) })
  expect(page.input.consumeOlder).toHaveBeenCalledOnce()
})

it('iPhone 惯性期间主动跳转到离屏轮次，停止后不再修正旧位置', () => {
  const page = iphone()
  const { turn } = page.readMiddle()
  fireEvent.touchStart(page.scroller)
  page.sizes.set(turn - 2, 620)
  page.resize()
  fireEvent.touchEnd(page.scroller)
  fireEvent.click(page.view.getByText('第 40 轮'))
  page.settle()
  expect(page.row(40)?.getBoundingClientRect().top).toBeCloseTo(24)
  act(() => { vi.advanceTimersByTime(300) })
  expect(page.row(40)?.getBoundingClientRect().top).toBeCloseTo(24)
})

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

it('回收焦点行时把焦点转交给宿主滚动容器并保持滚动位置', () => {
  const page = mount()
  const last = page.row(count)!
  last.tabIndex = -1
  last.focus()
  expect(document.activeElement).toBe(last)
  fireEvent.wheel(page.scroller, { deltaY: -1000 })
  page.scroller.scrollTop = 0
  fireEvent.scroll(page.scroller)
  page.settle()
  expect(last.isConnected).toBe(false)
  expect(document.activeElement === page.scroller).toBe(true)
  expect(page.scroller.scrollTop).toBe(0)
})

it.each(['live', 'history'] as const)('搜索 %s 区域的离屏组员时等到内容挂载后再定位', (group) => {
  const page = mount(null, 1, group)
  const target = page.scroller.querySelector(group === 'live' ? '[data-chat-flow]' : '[data-chat-history-region]')!
  const exit = vi.fn()
  target.addEventListener('dsh:chat-exit-region', exit)
  expect(page.row(40)).toBeNull()
  const detail = { key: 'fixture:user:80', sessionId: 'session', bindingId: 'binding', historyEpoch: 4 }
  fireEvent(target, new CustomEvent('dsh:chat-reveal', { detail }))
  if (group === 'history') expect(exit).not.toHaveBeenCalled()
  expect(page.row(40)).not.toBeNull()
  expect(page.view.queryByText('分组内容')).toBeNull()
  act(() => { vi.advanceTimersByTime(24) })
  page.resize()
  expect(page.row(40)).not.toBeNull()
  page.settle()
  expect(page.view.getByText('分组内容').getBoundingClientRect().top).toBeCloseTo(24)
  if (group === 'history') expect(exit).not.toHaveBeenCalled()
})

it('等待离屏组成员挂载时取消搜索会恢复原来的可视窗口', () => {
  const page = mount(null, 1, 'live')
  const target = page.scroller.querySelector('[data-chat-flow]')!
  const controller = new AbortController()
  const previous = page.row(count - 1)!.getBoundingClientRect().top
  expect(page.row(count)?.getBoundingClientRect().bottom).toBeCloseTo(height)
  const detail = { key: 'fixture:user:80', sessionId: 'session', bindingId: 'binding', historyEpoch: 4, signal: controller.signal }
  fireEvent(target, new CustomEvent('dsh:chat-reveal', { detail }))
  expect(page.row(40)).not.toBeNull()
  act(() => { controller.abort() })
  page.settle()
  expect(page.view.queryByText('分组内容')).toBeNull()
  expect(page.row(count)?.getBoundingClientRect().bottom).toBeCloseTo(height)
  expect(page.row(count - 1)?.getBoundingClientRect().top).toBeCloseTo(previous)
})

it('阅读中段时取消离屏组搜索，保留首个可见行和行内偏移', () => {
  const page = mount(null, 1, 'live')
  const { turn, top } = page.readMiddle()
  const controller = new AbortController()
  const detail = { key: 'fixture:user:80', sessionId: 'session', bindingId: 'binding', historyEpoch: 4, signal: controller.signal }
  fireEvent(page.scroller.querySelector('[data-chat-flow]')!, new CustomEvent('dsh:chat-reveal', { detail }))
  expect(page.row(40)).not.toBeNull()
  act(() => { controller.abort() })
  page.settle()
  expect(page.row(turn)?.getBoundingClientRect().top).toBeCloseTo(top)
  expect(page.view.queryByText('分组内容')).toBeNull()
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

it('历史区域切换目标时，父层首次定位前已挂载新锚点', () => {
  const page = layout()
  const { props } = transcript(createChatStore().create(), count)
  const visible: Array<string | undefined> = []
  function History({ targetTurn, targetKey }: { readonly targetTurn: number; readonly targetKey?: string }) {
    useLayoutEffect(() => {
      visible.push(page.row(targetKey ? 100 : targetTurn)?.dataset.chatAnchorKey)
    }, [targetKey, targetTurn])
    return <div><div data-chat-flow=""><div data-slot="conversation.chat.flow">
      <ChatFlow {...props} targetTurn={targetTurn} targetKey={targetKey} />
    </div></div></div>
  }
  const view = render(<History targetTurn={40} targetKey="fixture:user:200" />, { container: page.scroller })
  expect(visible).toEqual(['fixture:user:200'])
  view.rerender(<History targetTurn={180} />)
  expect(visible).toEqual(['fixture:user:200', 'fixture:user:360'])
})

it('恢复已经加载的离屏锚点时保留行内偏移', () => {
  const page = mount({ anchorKey: 'fixture:user:80', seq: 80, anchorTop: -35, scrollTop: 999 })
  expect(page.row(40)?.getBoundingClientRect().top).toBeCloseTo(-35)
  expect(page.input.loadThrough).not.toHaveBeenCalled()
  expect(page.rows().length).toBeLessThan(60)
})

const desktopKey = 'dsh.reading.chat.v1.main.virtual-session'
function restartMemory(current = () => true) {
  vi.stubGlobal('dshDesktop', { windowRestore: { id: 'reader', reading: true } })
  return desktopMemory(EMPTY_CHAT_SCROLL, desktopKey, current)
}

it('桌面重启后重新挂载离屏行，读者返回末尾后下次启动跟随新回复', () => {
  const saved = { anchorKey: 'fixture:user:80', seq: 80, anchorTop: -35, scrollTop: 999 }
  restartMemory().save(saved)
  const page = mount(null, 1, undefined, { chatScroll: restartMemory() })
  expect(page.row(40)?.getBoundingClientRect().top).toBeCloseTo(-35)
  expect(page.rows().length).toBeLessThan(60)
  expect(page.input.loadThrough).not.toHaveBeenCalled()
  const { turn, top } = page.readMiddle()
  page.view.unmount()
  const restored = mount(null, 1, undefined, { chatScroll: restartMemory() })
  expect(restored.row(turn)?.getBoundingClientRect().top).toBeCloseTo(top)
  fireEvent.click(restored.view.getByText('返回底部'))
  restored.settle()
  restored.view.unmount()
  expect(restartMemory().read()).toBeNull()
  const tail = mount(null, 1, undefined, { chatScroll: restartMemory() })
  tail.update(count + 1)
  expect(tail.row(count + 1)?.getBoundingClientRect().bottom).toBeCloseTo(height)
})

it('桌面恢复等待历史分页时，用户滚动取消迟到的定位', async () => {
  const pageRead = Promise.withResolvers<undefined>()
  const restoreWindow = vi.fn(() => pageRead.promise)
  restartMemory().save({ anchorKey: 'fixture:user:20', seq: 20, anchorTop: 0, scrollTop: 0 })
  const page = mount(null, 20, undefined, { chatScroll: restartMemory(), hasMore: true, restoreWindow })
  expect(restoreWindow).toHaveBeenCalledOnce()
  const { turn, top } = page.readMiddle()
  await act(async () => { pageRead.resolve(undefined); await pageRead.promise })
  page.settle()
  expect(page.input.loadThrough).not.toHaveBeenCalled()
  expect(page.row(turn)?.getBoundingClientRect().top).toBeCloseTo(top)
  expect(restartMemory().read()?.seq).not.toBe(20)
  restartMemory().save(null)
})

it('禁用恢复、损坏的历史范围和已失效的会话不能覆盖有效的阅读位置', () => {
  vi.stubGlobal('dshDesktop', { windowRestore: { id: 'reader', reading: false } })
  expect(desktopMemory(EMPTY_CHAT_SCROLL, desktopKey, () => true)).toBe(EMPTY_CHAT_SCROLL)
  const position = { anchorKey: 'row', anchorTop: -1, scrollTop: 3, seq: 20, groupTop: 8 }
  restartMemory().save({ ...position, historyPage: { start: 21, end: 42, turn: 4 } })
  expect(restartMemory().read()).toBeNull()
  const saved = { ...position, historyPage: { start: 15, end: 42, turn: 4 } }
  restartMemory().save(saved)
  const stale = restartMemory(() => false)
  expect(stale.read()).toBeNull()
  stale.save(null)
  expect(restartMemory().read()).toEqual(saved)
  restartMemory().save(null)
})
