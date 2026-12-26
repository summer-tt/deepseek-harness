// @vitest-environment jsdom
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { GroupKey, GroupSnapshot, NodeKey } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { KeyedSnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ChatGroupSeat } from '../src/client/chat/ChatGroupSeat.tsx'
import { ChatNodeSeat } from '../src/client/chat/ChatNodeSeat.tsx'
import { CHAT_FLOW_INJECT, CHAT_NODE_INJECT } from '../src/client/apply.ts'
import type { ChatNodeHookContext, UseDisclosure } from '../src/client/contract/slots.ts'
import { createFlowMotion } from '../src/client/chat/flow-motion.ts'
import { CHAT_REVEAL_READING_ANCHOR } from '../src/client/chat/searchable-hidden.ts'
import type { ProcessGroupData } from '../src/client/contract/process-groups.ts'
import { zh } from '../src/client/locale.ts'
import { presentationPolicyFor } from '../src/client/presentation-policy.ts'
import { createChatStore } from '../src/client/stores.ts'
import { chatSnapshotFixture } from './chat-snapshot-fixture.client.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function keyed<T>(read: (key: string) => T): KeyedSnapshotSelectorHook<T> {
  return (key: string, select = (value: T) => value) => select(read(key))
}

function NestedDetails({ useDisclosure }: { readonly useDisclosure: UseDisclosure }) {
  const first = useDisclosure('first')
  const second = useDisclosure('second')
  const local = useDisclosure()
  return <>
    <button onClick={first.toggle} aria-expanded={first.expanded}>第一条</button>
    <button onClick={second.toggle} aria-expanded={second.expanded}>第二条</button>
    <button onClick={local.toggle} aria-expanded={local.expanded}>局部详情</button>
    <button onClick={() => { first.setExpanded(false) }}>关闭第一条</button>
  </>
}

function processFixture(openTurn = true, nested = false) {
  const { nodes } = chatSnapshotFixture({
    nodes: [
      { kind: 'assistant', turn: 1, step: 1, seq: 2, time: 2000, blocks: [{ kind: 'reasoning', text: '分析' }] },
      { kind: 'assistant', turn: 1, step: 2, seq: 3, time: 3000, blocks: [{ kind: 'text', text: '结论' }] },
    ],
    turnEnds: new Map([[1, 4]]),
  })
  const store = createChatStore().create()
  if (openTurn) store.actions.setTurnProcessOpen(1, 2, true)
  const nodeKey = 'fixture:assistant:2' as NodeKey
  const group: GroupSnapshot<ProcessGroupData> = {
    key: 'process:1' as GroupKey,
    members: [{ kind: 'node', key: nodeKey, groupPart: 'reasoning' }],
    data: { turn: 1, closed: true, summary: { counts: [], running: undefined, runningDetail: '' } },
  }
  const motion = createFlowMotion(() => null, () => {})
  const standard = {} as Parameters<typeof CHAT_FLOW_INJECT.hooks.groupAction>[0]
  const props: ComponentProps<typeof ChatGroupSeat> = {
    groupKey: group.key,
    useChatGroup: keyed(key => key === group.key ? group : undefined),
    nodeStore: nodes,
    useChatNode: keyed(key => nodes.get(key)),
    useChatNodeBottom: keyed(key => nodes.bottomSource(key).getSnapshot()),
    useChatNodeProcess: keyed(key => nodes.processSource(key).getSnapshot()),
    usePresentation: select => select(presentationPolicyFor('compact')),
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    useGroupAction: CHAT_FLOW_INJECT.hooks.groupAction(standard, { motion }),
    useGroupHeaderAction: CHAT_FLOW_INJECT.hooks.groupHeaderAction(standard, { motion }),
    deferCollapse: false,
    forkAt: vi.fn(),
    openFile: vi.fn(), inspectCall: undefined, inspectRequest: undefined, loadImage: vi.fn(async () => ''),
    t: makeTranslate(zh),
    renderSlot: (_slot, _owner, options) => nested
      ? <NestedDetails useDisclosure={CHAT_NODE_INJECT.hooks.disclosure(standard, options.hookContext as ChatNodeHookContext)} />
      : <span>分析详情</span>,
  }
  const rowAtBottom = (deferCollapse: boolean) => (
    <ChatNodeSeat {...props} nodeKey={nodeKey} useChatNodeBottom={keyed(() => true)} deferCollapse={deferCollapse} />
  )
  return { group: <ChatGroupSeat {...props} />, row: <ChatNodeSeat {...props} nodeKey={nodeKey} />, rowAtBottom, store }
}

it('折叠分组只保留标题和定位信息，打开后挂载详情，关闭后卸载', () => {
  const { group } = processFixture()
  const view = render(group)
  const header = screen.getByRole('button')
  const root = header.closest('[data-chat-group-key]')!
  expect(root.getAttribute('data-chat-reading-seq')).toBe('2')
  expect(header.getAttribute('aria-expanded')).toBe('false')
  expect.soft(screen.queryByText('分析详情')).toBeNull()
  fireEvent.click(header)
  expect(header.getAttribute('aria-expanded')).toBe('true')
  const detail = screen.getByText('分析详情')
  expect(detail.closest('[hidden]')).toBeNull()
  expect(detail.closest('[data-chat-group-part]')?.getAttribute('data-chat-group-part')).toBe('reasoning')
  view.rerender(null)
  view.rerender(group)
  const restored = screen.getByRole('button')
  expect.soft(restored.getAttribute('aria-expanded')).toBe('true')
  expect.soft(screen.queryByText('分析详情')?.closest('[hidden]') === null).toBe(true)
  fireEvent.click(restored)
  expect(restored.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByText('分析详情')).toBeNull()
})

it.each(['beforematch', CHAT_REVEAL_READING_ANCHOR])('通过 %s 展开未挂载的分组成员并保留焦点', (event) => {
  const { group } = processFixture()
  render(<><input aria-label="搜索" />{group}</>)
  const search = screen.getByRole('textbox')
  search.focus()
  const header = screen.getByRole('button')
  const body = document.getElementById(header.getAttribute('aria-controls')!)!
  expect.soft(screen.queryByText('分析详情')).toBeNull()
  fireEvent(body, new Event(event, { cancelable: true }))
  expect(header.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByText('分析详情').closest('[hidden]')).toBeNull()
  expect(document.activeElement).toBe(search)
})

it('整轮折叠时保留独立行的定位锚点，定位后才显示详情', () => {
  const { row, store } = processFixture(false)
  const view = render(row)
  const anchor = view.container.querySelector('[data-chat-node-key="fixture:assistant:2"]')!
  expect(anchor.getAttribute('data-chat-reading-seq')).toBe('2')
  expect.soft(screen.queryByText('分析详情')).toBeNull()
  fireEvent(anchor, new Event(CHAT_REVEAL_READING_ANCHOR, { cancelable: true }))
  expect(screen.getByText('分析详情').closest('[hidden]')).toBeNull()
  act(() => { store.actions.setTurnProcessOpen(1, 2, false) })
  expect(screen.queryByText('分析详情')).toBeNull()
})

it('独立行重挂后保留各条详情的展开状态，整轮关闭时重置', () => {
  const { row, store } = processFixture(true, true)
  const view = render(row)
  const first = () => screen.getByRole('button', { name: '第一条' })
  const second = () => screen.getByRole('button', { name: '第二条' })
  fireEvent.click(first())
  expect(first().getAttribute('aria-expanded')).toBe('true')
  expect(second().getAttribute('aria-expanded')).toBe('false')
  view.rerender(null)
  view.rerender(row)
  expect(first().getAttribute('aria-expanded')).toBe('true')
  expect(second().getAttribute('aria-expanded')).toBe('false')
  const local = () => screen.getByRole('button', { name: '局部详情' })
  fireEvent.click(local())
  expect(local().getAttribute('aria-expanded')).toBe('true')
  act(() => { store.actions.setTurnProcessOpen(1, 2, false) })
  expect(screen.queryByText('第一条')).toBeNull()
  act(() => { store.actions.setTurnProcessOpen(1, 2, true) })
  expect(first().getAttribute('aria-expanded')).toBe('false')
  expect(second().getAttribute('aria-expanded')).toBe('false')
  expect(local().getAttribute('aria-expanded')).toBe('false')
})

it('延迟折叠结束时清除独立行的展开选择', () => {
  const { rowAtBottom } = processFixture(false, true)
  const view = render(rowAtBottom(true))
  const first = () => screen.getByRole('button', { name: '第一条' })
  fireEvent.click(first())
  expect(first().getAttribute('aria-expanded')).toBe('true')
  const anchor = first().closest('[data-chat-anchor-key]')!
  view.rerender(rowAtBottom(false))
  expect(screen.queryByText('第一条')).toBeNull()
  fireEvent(anchor, new Event(CHAT_REVEAL_READING_ANCHOR, { cancelable: true }))
  expect(first().getAttribute('aria-expanded')).toBe('false')
})

it('定位到整轮折叠的分组内容时同时展开外层和内层', () => {
  const { group } = processFixture(false)
  const view = render(group)
  const root = view.container.querySelector('[data-chat-group-key]')!
  const body = root.querySelector('[data-step-process-body]')!
  expect(root.hasAttribute('hidden')).toBe(true)
  expect(body.hasAttribute('hidden')).toBe(true)
  fireEvent(body, new Event(CHAT_REVEAL_READING_ANCHOR, { cancelable: true }))
  expect(root.hasAttribute('hidden')).toBe(false)
  expect(body.hasAttribute('hidden')).toBe(false)
  expect(screen.getByText('分析详情').closest('[hidden]')).toBeNull()
})

it('同轮的两条详情可分别关闭，重挂后保留每条的选择', () => {
  const { row } = processFixture(true, true)
  const view = render(row)
  const first = () => screen.getByRole('button', { name: '第一条' })
  const second = () => screen.getByRole('button', { name: '第二条' })
  function remount(expandedFirst: boolean, expandedSecond: boolean) {
    view.rerender(null)
    view.rerender(row)
    expect(first().getAttribute('aria-expanded')).toBe(String(expandedFirst))
    expect(second().getAttribute('aria-expanded')).toBe(String(expandedSecond))
  }
  fireEvent.click(screen.getByRole('button', { name: '关闭第一条' }))
  remount(false, false)
  fireEvent.click(first())
  fireEvent.click(second())
  remount(true, true)
  fireEvent.click(first())
  remount(false, true)
  fireEvent.click(second())
  remount(false, false)
})

it('关闭动画期间保留详情，动画结束后卸载', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { group } = processFixture()
  render(<div data-chat-motion="">{group}</div>)
  const header = screen.getByRole('button')
  fireEvent.click(header)
  const body = document.getElementById(header.getAttribute('aria-controls')!)!
  Object.defineProperty(body, 'offsetHeight', { value: 90 })
  const detail = screen.getByText('分析详情')
  fireEvent.click(header)
  expect(detail.isConnected).toBe(true)
  await act(async () => { await vi.runAllTimersAsync() })
  expect(body.hasAttribute('hidden')).toBe(true)
  expect(screen.queryByText('分析详情')).toBeNull()
})
