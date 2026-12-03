/**
 * One historical reading region, assembled through the product's own pipeline.
 *
 * The region owns an independent event feed, node assembler and Chat view builder, so old
 * Turns render with exactly the registered definitions the live window uses while never
 * publishing into it. Its rows carry their own keys, which resolve only inside this region's
 * node store, so nothing collides with the live window.
 */
import { useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { MutableSessionEventSource, type SessionLiveEventEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { isVisibleChatNode } from '../contract/chat-visibility.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import type { ChatFlowScope } from './flow-scope.tsx'
import type { UseChat, UseChatNode, UseChatNodeProcess } from '../contract/slots.ts'

/** A minimal snapshot source for values this region publishes. */
function createStore<T>(initial: T): ObservableSnapshot<T> & { set(next: T): void } {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next) => {
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

/**
 * Whether one published region actually renders the Turn a jump asked for.
 *
 * A snapshot that exists is not proof: a window can assemble unrelated rows, or none, when the
 * requested Turn is absent or clipped. This reads the assembled Nodes and requires a visible
 * row located in that Turn, which is the same identity the flow keys its rows by.
 * @param snapshot - the region's published Chat snapshot.
 * @param turn - the Turn the reader clicked.
 * @returns whether that Turn has a renderable row in this region.
 */
export function rendersTurn(snapshot: ChatSnapshot | undefined, turn: number | undefined): boolean {
  if (snapshot === undefined || turn === undefined) return false
  for (const key of snapshot.order) {
    const node = snapshot.nodes.get(key)
    // Match the flow's own visibility rule, so a Node the flow will not draw cannot count as
    // proof that the Turn is on screen.
    if (node === undefined || !isVisibleChatNode(node as ChatNode)) continue
    const location = node.location
    if (location.kind === 'turn' || location.kind === 'step') {
      if (location.turn.turn === turn) return true
    }
  }
  return false
}

/** Everything one historical region needs once its window is published. */
export interface HistoryRegion {
  /** Snapshot the region renders, or undefined before its first window. */
  getSnapshot(): ChatSnapshot | undefined
  subscribe(listener: () => void): () => void
  /**
   * Replace the whole region with one exact window.
   * @param entries - the window's rows.
   * @param startSeq - inclusive first offset the window covers, which decides whether rows
   *   before it exist at all.
   */
  replace(entries: readonly SessionLiveEventEntry[], startSeq: number): void
  /** Drop the region's rows and stop publishing. */
  clear(): void
  /** The flow scope that reads this region instead of the live window. */
  readonly scope: ChatFlowScope
}

/**
 * Build a detached assembler over the conversation's own registries.
 *
 * The registries are the ones the live conversation registered, so a historical row is
 * assembled by the same definitions the live window uses rather than a parallel copy.
 * @param ctx - Client context carrying the Conversation service.
 * @returns An assembler owned by one region.
 */
export function createHistoryAssembler(ctx: Context): ConversationNodeAssembler {
  const conversation = ctx.uiConversation
  return new ConversationNodeAssembler(conversation.events, conversation.views, conversation.groups)
}

/**
 * Build one region over the registries the live conversation already uses.
 * @param assembler - Detached assembler owning this region's nodes.
 * @returns The region, ready for its first window.
 */
export function createHistoryRegion(assembler: ConversationNodeAssembler): HistoryRegion {
  const feed = new MutableSessionEventSource()
  const snapshotStore = createStore<ChatSnapshot | undefined>(undefined)
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void): () => void => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const publish = (): void => {
    // The views publish through a flush: activating the target and draining it is what makes
    // the assembled rows observable, exactly as the live binding does after a window lands.
    assembler.activateTarget('chat')
    assembler.flush()
    snapshotStore.set(assembler.get('chat'))
    for (const listener of [...listeners]) listener()
  }
  const scope = buildScope(subscribe, assembler)
  return {
    getSnapshot: () => snapshotStore.getSnapshot(),
    subscribe,
    replace: (entries, startSeq) => {
      // A window that does not start at the journal head has rows before it. Saying so is what
      // keeps the assembler from reading a deep window as a complete prefix, which would let a
      // later Turn's content stand in for context this region never loaded.
      const hasMore = startSeq > 0
      feed.replace(entries, hasMore)
      assembler.replaceWindow(entries, hasMore)
      publish()
    },
    clear: () => {
      feed.replace([], false)
      assembler.replaceWindow([], false)
      snapshotStore.set(undefined)
      for (const listener of [...listeners]) listener()
    },
    scope,
  }
}

/**
 * Build a keyed selector hook over one region value source.
 * @param subscribe - The region's change feed.
 * @param read - Reads the source value for one key.
 * @returns A hook accepting a bare key or a selector.
 */
function keyedHook<T>(
  subscribe: (listener: () => void) => () => void,
  read: (key: string) => T | undefined,
): {
  (key: string): T | undefined
  <S>(key: string, selector: (value: T | undefined) => S, equal?: (left: S, right: S) => boolean): S
} {
  const hook = (key: string, selector?: (value: T | undefined) => unknown): unknown => {
    const value = useSyncExternalStore(
      subscribe,
      () => read(key),
      () => read(key),
    )
    return selector === undefined ? value : selector(value)
  }
  return hook as never
}

/**
 * Read one region's stores through the shape the flow already consumes.
 *
 * Each hook follows the ordinary selector-hook contract over this region's own subscription,
 * so a region publish re-renders the flow exactly as a live publish does.
 * @param subscribe - The region's change feed.
 * @param assembler - Detached assembler owning the region.
 * @returns The scope for that region.
 */
function buildScope(subscribe: (listener: () => void) => () => void, assembler: ConversationNodeAssembler): ChatFlowScope {
  const requireSnapshot = (): ChatSnapshot => {
    const snapshot = assembler.get('chat')
    if (snapshot === undefined) throw new Error('chat history region has no window yet')
    return snapshot
  }
  const read = <T>(select: (snapshot: ChatSnapshot) => T): T => select(requireSnapshot())
  const useChat: UseChat = select => useSyncExternalStore(
    subscribe,
    () => read(select),
    () => read(select),
  )
  // Seats call these with a bare key as well as with a selector, so both forms must hold.
  const useChatNode: UseChatNode = keyedHook(subscribe, (key: string) => requireSnapshot().nodes.get(key))
  const useChatNodeProcess: UseChatNodeProcess = keyedHook(
    subscribe, (key: string) => requireSnapshot().nodes.processSource(key).getSnapshot(),
  )
  return {
    useChat,
    useChatNode,
    useChatNodeProcess,
    // Keyed hooks accept either a bare key or a selector, matching the slot contract.
    useChatNodeBottom: keyedHook(subscribe, (key: string) =>
      requireSnapshot().nodes.bottomSource(key).getSnapshot()),
    useChatGroup: keyedHook(subscribe, (key: string) =>
      assembler.grouped('chat')?.groupSource(key as never).getSnapshot()),
    get nodeStore() { return requireSnapshot().nodes },
  }
}
