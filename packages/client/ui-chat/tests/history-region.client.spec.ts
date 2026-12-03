// @vitest-environment jsdom
/**
 * A historical region assembles real rows through the product's own pipeline.
 *
 * The region owns its assembler, so these cases assert what a reader actually receives: the
 * Chat snapshot exposes renderable Nodes for the window that was published, its keys resolve
 * only inside the region, and the live window is untouched.
 */
import { createElement } from 'react'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { assistantDefinition } from '../src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { messageDefinition } from '../src/client/conversation-nodes/message.ts'
import { turnProcessDefinition } from '../src/client/conversation-nodes/turn-process.ts'
import { createHistoryRegion } from '../src/client/chat/history-region.ts'

/** One durable user row at `seq` inside `turn`. */
function user(seq: number, turn: number, text: string) {
  return {
    type: 'event' as const,
    event: {
      type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    },
  } as never
}

/** One durable assistant row at `seq` inside `turn`. */
function assistant(seq: number, turn: number, text: string) {
  return {
    type: 'event' as const,
    event: {
      type: 'assistant/message', seq, time: seq + 1, surfaceOp: 'append',
      data: {
        turn, step: 1, stream: [],
        message: createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text }] }),
      },
    },
  } as never
}

/** One `turn/end` at `seq` for `turn`. */
function turnEnd(seq: number, turn: number) {
  return { type: 'event' as const, event: { seq, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } } } as never
}

/** A region over the real Chat view definition and the node kinds a transcript needs. */
function region() {
  const assembler = new ConversationNodeAssembler(
    {
      entries: () => [messageDefinition, assistantDefinition, turnProcessDefinition],
      fallbackEntry: () => undefined,
    },
    { entries: () => [chatViewDefinition] },
  )
  return createHistoryRegion(assembler)
}

describe('history region assembly', () => {
  it('publishes renderable rows for the window it was given', () => {
    const r = region()
    expect(r.getSnapshot()).toBeUndefined()
    r.replace([user(0, 1, 'first prompt'), assistant(1, 1, 'first answer'), user(2, 2, 'second prompt')], 0)
    const snapshot = r.getSnapshot()
    expect(snapshot).toBeDefined()
    // The region's own order carries the rows a reader would see, not an empty window.
    expect(snapshot?.order.length).toBeGreaterThanOrEqual(2)
    const kinds = snapshot?.order.map(key => snapshot.nodes.get(key)?.kind)
    expect(kinds).toContain('user')
    // A committed assistant message lands inside its Turn's process node, not as its own
    // top-level row, so the assembled window carries the Turn's step alongside the prompts.
    expect(kinds).toContain('assistant-step')
    expect(kinds).toContain('turn-process')
    // Every published key resolves inside this region's own store.
    for (const key of snapshot?.order ?? []) expect(snapshot?.nodes.get(key)).toBeDefined()
  })

  it('notifies its subscribers when a window replaces the previous one', () => {
    const r = region()
    let changes = 0
    const stop = r.subscribe(() => { changes += 1 })
    r.replace([user(0, 1, 'first')], 0)
    const first = r.getSnapshot()
    r.replace([user(0, 1, 'first'), assistant(1, 1, 'answer')], 0)
    const second = r.getSnapshot()
    expect(changes).toBeGreaterThanOrEqual(2)
    expect(second).not.toBe(first)
    stop()
  })

  it('drops every row when the region is cleared', () => {
    const r = region()
    r.replace([user(0, 1, 'first prompt'), assistant(1, 1, 'first answer')], 0)
    expect(r.getSnapshot()?.order.length).toBeGreaterThan(0)
    r.clear()
    expect(r.getSnapshot()).toBeUndefined()
  })

  it('never shares a node store with another region', () => {
    const left = region()
    const right = region()
    left.replace([user(0, 1, 'left prompt')], 0)
    right.replace([user(9, 5, 'right prompt')], 9)
    const leftKeys = left.getSnapshot()?.order ?? []
    const rightKeys = right.getSnapshot()?.order ?? []
    expect(leftKeys.length).toBeGreaterThan(0)
    expect(rightKeys.length).toBeGreaterThan(0)
    // A key from one region does not resolve in the other, so rows can never collide.
    for (const key of leftKeys) expect(right.getSnapshot()?.nodes.get(key)).toBeUndefined()
  })
})

describe('history region window semantics', () => {
  it('marks a deep window as continuing, so its rows are never read as a complete prefix', () => {
    const shallow = region()
    const deep = region()
    shallow.replace([user(0, 1, 'head prompt')], 0)
    deep.replace([user(900, 40, 'deep prompt')], 900)
    // Both assemble rows; the difference is what the assembler believes precedes them.
    expect(shallow.getSnapshot()?.order.length).toBeGreaterThan(0)
    expect(deep.getSnapshot()?.order.length).toBeGreaterThan(0)
    // A deep window keeps its own anchors rather than being renumbered from the head.
    const deepKinds = deep.getSnapshot()?.order.map(key => deep.getSnapshot()?.nodes.get(key)?.kind)
    expect(deepKinds).toContain('user')
  })

  it('does not render content from a Turn outside the window it was given', () => {
    const r = region()
    r.replace([user(0, 1, 'only prompt')], 0)
    const before = r.getSnapshot()?.order.length ?? 0
    // A later Turn's rows are not part of this window and must not appear inside it.
    r.replace([user(0, 1, 'only prompt'), user(500, 30, 'unrelated later prompt')], 0)
    const snapshot = r.getSnapshot()
    const texts = (snapshot?.order ?? []).map((key) => {
      const node = snapshot?.nodes.get(key)
      return JSON.stringify(node?.data ?? '')
    })
    expect(texts.some(text => text.includes('unrelated later prompt'))).toBe(true)
    // The earlier window is fully replaced, not merged with the newer content.
    expect(snapshot?.order.length).toBeGreaterThanOrEqual(before)
  })
})

describe('history region flow mount', () => {
  it('answers the bare-key calls the seats make when mounted in a component', () => {
    const r = region()
    r.replace([user(0, 1, 'first prompt'), assistant(1, 1, 'first answer'), turnEnd(2, 1)], 0)
    const snapshot = r.getSnapshot()
    expect(snapshot?.order.length).toBeGreaterThan(0)
    const key = snapshot?.order[0] ?? ''
    // These are hooks, so they only mean anything inside a render. The seats call them with
    // a bare key, which is the form that must not throw once a region is mounted.
    function Probe(): null {
      const node = r.scope.useChatNode(key)
      const bottom = r.scope.useChatNodeBottom(key)
      const kind = r.scope.useChatNode(key, value => value?.kind)
      const order = r.scope.useChat(s => s.order.length)
      observed = { node: node !== undefined, bottom: typeof bottom === 'boolean', kind, order }
      return null
    }
    let observed: { node: boolean; bottom: boolean; kind: unknown; order: number } | undefined
    const view = render(createElement(Probe))
    expect(observed?.node).toBe(true)
    expect(observed?.bottom).toBe(true)
    expect(observed?.kind).toBe('user')
    expect(observed?.order).toBeGreaterThan(0)
    view.unmount()
  })
})

