// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'

import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'
import { HistoryViewRetirement } from '../src/client/chat/history-view-retirement.ts'
import type { ProcessGroupData } from '../src/client/contract/process-groups.ts'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { GlobalStandardProps, PropsRenderFactories, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createChatNavigation } from '../src/client/chat/viewports.ts'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Profiler, useEffect, useMemo } from 'react'
import { useMarkdownDelegate, type MarkdownDelegateFenceInfo, type MarkdownMenuTarget } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  AssistantMessageNode, ChatFlowHookContext, ChatFlowOwnerProps, ChatFlowSlotProps,
  ChatNavigationSnapshot, ChatNode, ChatNodeHookContext, ChatNodeOwnerProps, ChatSnapshot, UserActionOwnerProps,
  UserBeforeOwnerProps, ChatTurnTarget, ChatViewport as NavigationViewport, ChatViewSlotProps, CommandNode,
  CompactionSummaryNode,
  ContextMessageNode, ConversationNode,
  LegacyConversationSlice, ModelRetryNode, StartedToolCall, SteeringMessageNode,
  ToolCallBlock, ToolResultNode, TurnErrorNode, TurnMaxTokensNode,
  TranscriptViewMode, UserContentInput, UserMessageNode,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  SessionListState, SessionLiveEventEntry, SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ConversationFocus, ConversationGroupedView,
  ConversationSnapshot, ConversationViewSnapshotStore, GroupKey, GroupSnapshot,
  MessageImagesOwnerProps, NodeKey, TurnLocation,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { KeyedSnapshotSelectorHook, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import { allowAllAccess, bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ConnectionState } from '@deepseek-ai/dsh-client-connection/client'
import { EMPTY_CONVERSATION_SNAPSHOT } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { createChatStore } from '../src/client/stores.ts'
import { derivePresentationPolicy, type CollapseTiming, type FoldedReplies } from '../src/client/presentation-policy.ts'
import { CHAT_FLOW_INJECT, CHAT_NODE_INJECT } from '../src/client/apply.ts'
import { ChatView } from '../src/client/chat/ChatView.tsx'
import { ChatFlow } from '../src/client/chat/ChatFlow.tsx'
import { en, zh, pt } from '../src/client/locale.ts'
import { AssistantNodeView } from '../src/client/chat/AssistantNodeView.tsx'
import { CommandNodeView, ManualCompactionNodeView } from '../src/client/chat/CommandNodeView.tsx'
import {
  CompactionNodeView, ContextMessageNodeView, InheritedHistoryNodeView, RetryNodeView, TurnErrorNodeView,
  TurnMaxTokensNodeView, UnknownNodeView, UserMessageNodeView,
} from '../src/client/chat/MessageItem.tsx'
import { TurnTailNodeView } from '../src/client/chat/TurnTailNodeView.tsx'
import { TurnProcessNodeView } from '../src/client/chat/TurnProcessNodeView.tsx'
import { SystemPromptNodeView } from '../src/client/chat/SystemPromptRow.tsx'
import { formatRunDuration as durationParts } from '../src/client/chat/message-chrome.ts'
import {
  assistantNode, relayNode, relayTriggerNode, sendNode, snapshotOf, testTurn, testTurnEndReason, toolCallNode,
  turnErrorNode, turnProcessNode, userNode,
} from './relay-fixture.client.ts'
import { ChatSnapshotBuilder } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { ProcessState } from '../src/client/conversation-nodes/process-groups.ts'
import type { TurnProcessSpec } from '../src/client/contract/turn-process.ts'
import { chatSnapshotFixture } from './chat-snapshot-fixture.client.ts'
import { installTurnNavigatorObserver } from './turn-navigator-fixture.ts'
import { renderReasoningSlot } from './reasoning-component-fixture.tsx'
import { createUserContentFixture } from './user-content-component-fixture.tsx'
import { ConversationGroupStore } from '../../ui-conversation/src/client/conversation/group-store.ts'

function installGroupedSnapshot(
  builder: ChatSnapshotBuilder, state: ProcessState, groups: ConversationGroupStore<ProcessGroupData>, source: ChatSnapshot,
): ChatSnapshot {
  const snapshot = builder.replace({ nodes: source.nodes.values(), timeline: source.timeline })
  const input = builder.groupInput()
  state.accept(input)
  const update = state.output()
  if (update !== null) groups.prepareAndInstall(update, input.readNode)
  builder.publish()
  groups.publish()
  return snapshot
}

// Every session-scope fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
// Keyless create() persists under the bare declared key; clear between cases
// so one harness's selection cannot rehydrate into the next.
beforeEach(() => {
  localStorage.clear()
  installTurnNavigatorObserver()
})

const SID = 's1' as SessionId
type RoutedChatNodeOwner = Parameters<NodeRenderer>[1]

interface TestSessionSnapshot extends SessionSnapshot {
  readonly testInbox?: InboxState
}

function sessionSnapshot(overrides: Partial<TestSessionSnapshot> = {}): TestSessionSnapshot {
  return {
    sessionId: SID,
    pendingSubmissions: [],
    running: false,
    removed: false,
    openState: 'open',
    openError: null,
    hasMore: false,
    loadingOlder: false,
    historyLoadStatus: 'idle',
    historyWasPartial: overrides.hasMore ?? false,
    promptError: null,
    blank: false,
    subagent: null,
    lastAgentError: null,
    promptAttempted: true,
    awaitingFirstTurn: false,
    ...overrides,
  }
}

/** Scripted Session source: set() swaps the top-level object like the real Controller binding. */
function makeSessionSource(init: Partial<TestSessionSnapshot> = {}) {
  let snap = sessionSnapshot(init)
  const subs = new Set<() => void>()
  return {
    set: (next: Partial<TestSessionSnapshot>) => {
      snap = { ...snap, ...next }
      for (const fn of [...subs]) fn()
    },
    source: {
      getSnapshot: () => snap,
      subscribe: (fn: () => void) => {
        subs.add(fn)
        return () => subs.delete(fn)
      },
    },
  }
}

type ChatSlice = Partial<LegacyConversationSlice> & {
  readonly turnUsages?: NonNullable<Parameters<typeof chatSnapshotFixture>[0]>['turnUsages']
}
type HarnessUpdate = ChatSlice & Partial<TestSessionSnapshot> & {
  readonly chat?: ChatSnapshot
  /** Present only in cases that exercise the exact window reader. */
  readonly readWindow?: NonNullable<ChatViewSlotProps['readWindow']>
  /** Present only in cases that mount a historical region. */
  readonly createHistoryAssembler?: NonNullable<ChatViewSlotProps['createHistoryAssembler']>
  /** Present only in cases that mount a historical region. */
  readonly holdsHistoryAuthority?: NonNullable<ChatViewSlotProps['holdsHistoryAuthority']>
}

/** Scripted Chat target source, independent from Session lifecycle state. */
function makeChatSource(init: ChatSlice = {}, snapshot?: ChatSnapshot) {
  let snap = snapshot ?? chatSnapshotFixture(init)
  const subs = new Set<() => void>()
  return {
    set: (next: ChatSlice) => {
      snap = chatSnapshotFixture({ ...snap.legacy, ...next }, snap)
      for (const fn of [...subs]) fn()
    },
    replace: (next: ChatSnapshot) => {
      snap = next
      for (const fn of [...subs]) fn()
    },
    source: {
      getSnapshot: () => snap,
      subscribe: (fn: () => void) => {
        subs.add(fn)
        return () => subs.delete(fn)
      },
    },
  }
}

const user = (seq: number, text: string): UserMessageNode => ({
  kind: 'user',
  seq,
  time: seq * 1000,
  content: [{ type: 'text', text }] as never,
  source: null,
})
const userInTurn = (seq: number, text: string, turn: number): ConversationNode => ({
  ...user(seq, text),
  // The production Location index owns this association. The legacy fixture
  // accepts the extra coordinate so component tests can build the same view.
  turn,
} as unknown as ConversationNode)
const assistant = (seq: number, text: string, turn = 1, step = 1): AssistantMessageNode => ({
  kind: 'assistant', seq, time: seq * 1_000, turn, step, blocks: [{ kind: 'text', text }],
})
const reasoningAssistant = (seq: number, text: string, turn = 1, step = 1): AssistantMessageNode => ({
  kind: 'assistant', seq, time: seq * 1_000, turn, step, blocks: [{ kind: 'reasoning', text }],
})
const context = (seq: number, text: string, turn?: number): ContextMessageNode & { turn?: number } => ({
  kind: 'context', seq, time: seq * 1_000, content: [{ type: 'text', text }], source: null,
  producer: { role: 'inject', label: null }, form: null,
  ...(turn === undefined ? {} : { turn }),
})
const steering = (seq: number, text: string, turn: number): SteeringMessageNode & { turn: number } => ({
  kind: 'steering', messageId: `steering-${String(seq)}` as SteeringMessageNode['messageId'],
  seq, time: seq * 1_000, turn, content: [{ type: 'text', text }], source: null,
})
const retry = (seq: number): ModelRetryNode => ({
  kind: 'model-retry', retryId: 'chat-view-retry' as ModelRetryNode['retryId'],
  seq, time: seq * 1_000, turn: 1, step: 0,
  retryState: 'scheduled',
  provider: 'mock', mode: 'normal', policyKey: 'mock-normal',
  retry: 1, maxRetries: 2, delayMs: 450,
  failure: { code: 'TRANSPORT', message: '连接被重置' },
})
const turnError = (seq: number, code?: string): TurnErrorNode => ({
  kind: 'turn-error', seq, time: seq * 1_000, turn: 1, step: 0,
  message: seq === 2 ? 'API key is invalid' : 'plugin exploded',
  ...(code === undefined ? {} : { code }),
})
const turnMaxTokens = (seq: number): TurnMaxTokensNode => ({
  kind: 'turn-max-tokens', seq, time: seq * 1_000, turn: 1, step: 0,
})
const toolResult = (seq: number, callId: string, name = 'bash'): ToolResultNode => ({
  kind: 'tool-result', seq, time: seq * 1_000, callId,
  name, args: PartialArguments.fromText(`{"command":"cmd-${callId}","description":"run ${callId}"}`),
  call: { name, argsRaw: `{"command":"cmd-${callId}","description":"run ${callId}"}` },
  callTime: seq * 1_000 - 500,
  content: [], isError: false, subCalls: [],
})
const runningCall = (callId: string, name = 'bash'): StartedToolCall => ({
  phase: 'start' as const, args: PartialArguments.fromText(`{"command":"cmd-${callId}"}`), callId, name, argsRaw: `{"command":"cmd-${callId}"}`, turn: 2, step: 1, time: 1_000, subCalls: [],
})
const command = (over: Partial<CommandNode> = {}): CommandNode => ({
  kind: 'command', seq: 5, time: 5_000, commandId: 'cmd-1' as CommandNode['commandId'],
  name: 'plan', args: '', outcome: { kind: 'success', text: '已进入 plan mode' },
  ...over,
})
const compaction = (over: Partial<CompactionSummaryNode> = {}): CompactionSummaryNode => ({
  kind: 'compaction', seq: 8, summaryEventSeq: 7, time: 8_000,
  shadowedItemCount: 16,
  shadowedTokenCount: 11_309,
  ...over,
})

/** Sessions-list hook for the global standard-kit seat: empty, or the rows a test lists. */
function listedSessions(byId: SessionListState['byId'] = {}) {
  const store = createSnapshotStore<SessionListState>(
    { ids: Object.keys(byId) as SessionId[], byId, phase: 'ready', projectionsBySession: {} })
  return bindSnapshotSelector(store)
}

function emptyWorkspaces() {
  const store = createSnapshotStore<WorkspaceSnapshot>({
    items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  })
  return bindSnapshotSelector(store)
}

function bindKeyedSnapshotSelector<Value>(
  resolve: (key: string) => ObservableSnapshot<Value>,
): KeyedSnapshotSelectorHook<Value> {
  const hooks = new WeakMap<object, SnapshotSelectorHook<Value>>()
  return ((key: string, selector?: (value: Value) => unknown, equal?: (left: unknown, right: unknown) => boolean) => {
    const source = resolve(key)
    let useValue = hooks.get(source)
    if (useValue === undefined) {
      useValue = bindSnapshotSelector(source)
      hooks.set(source, useValue)
    }
    return useValue(selector ?? ((value: Value) => value), equal)
  }) as KeyedSnapshotSelectorHook<Value>
}

declare const nodeDispatch: PropsRenderSlots<'conversation.chat.node'>['renderSlot']
declare const flowDispatch: PropsRenderSlots<'conversation.chat.flow'>['renderSlot']
type NodeRenderer = typeof nodeDispatch<'conversation.chat.node'>
type FlowRenderer = typeof flowDispatch<'conversation.chat.flow'>
type ImageRenderer = (owner: MessageImagesOwnerProps) => React.ReactNode
declare const userChainDispatch: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain']
type UserChainRenderer = typeof userChainDispatch<'conversation.chat.user.before'>
type UserChainState = { readonly renderer: UserChainRenderer | undefined }
type HarnessStandardProps = ChatViewSlotProps & PropsRenderFactories & Pick<React.ComponentProps<typeof AssistantNodeView>, 'fileMentions'>

function isImageOwner(owner: object): owner is MessageImagesOwnerProps {
  return 'images' in owner && Array.isArray(owner.images)
    && 'loadImage' in owner && typeof owner.loadImage === 'function'
    && 'align' in owner && (owner.align === 'start' || owner.align === 'end')
}
type ToolOwner = Pick<ChatNodeOwnerProps, 'openFile' | 'inspectCall'> & {
  readonly callId: string
  readonly toolName: string
  readonly block: ToolCallBlock
}

const renderCommandSlot: React.ComponentProps<typeof CommandNodeView>['renderSlot'] =
  (_key, _owner, opts) => opts?.fallback ?? null
const renderTurnTailSlot: React.ComponentProps<typeof TurnTailNodeView>['renderSlot'] = () => null

function HarnessChatFlow({ standard, owner, hookContext, renderSlot, useConnectionState }: {
  readonly standard: HarnessStandardProps
  readonly owner: ChatFlowOwnerProps
  readonly hookContext: ChatFlowHookContext
  readonly renderSlot: ChatFlowSlotProps['renderSlot']
  readonly useConnectionState: ChatFlowSlotProps['useConnectionState']
}) {
  const hooks = useMemo(() => ({
    useHistoryScope: CHAT_FLOW_INJECT.hooks.historyScope(standard, hookContext),
    useGroupAction: CHAT_FLOW_INJECT.hooks.groupAction(standard, hookContext),
    useGroupHeaderAction: CHAT_FLOW_INJECT.hooks.groupHeaderAction(standard, hookContext),
  }), [standard, hookContext])
  const { renderSlot: _rootRenderSlot, __renders: _rootRenders, ...shared } = standard
  return <ChatFlow {...shared} {...owner} {...hooks} renderSlot={renderSlot}
    useConnectionState={useConnectionState} />
}

function HarnessUserOrigin({ useRenderer, owner, options }: {
  readonly useRenderer: SnapshotSelectorHook<UserChainState>
  readonly owner: UserBeforeOwnerProps
  readonly options: Parameters<UserChainRenderer>[2]
}) {
  const renderer = useRenderer(value => value.renderer)
  return renderer?.('conversation.chat.user.before', owner, options) ?? options?.fallback ?? null
}

function HarnessChatNode({
  standard, owner, hookContext, compaction, usePerformanceUsage, toolOwners, fallback, renderAssistantSlot, renderUserChain,
  renderUserActions,
}: {
  readonly standard: HarnessStandardProps
  readonly owner: RoutedChatNodeOwner
  readonly hookContext: ChatNodeHookContext
  readonly usePerformanceUsage: React.ComponentProps<typeof TurnTailNodeView>['usePerformanceUsage']
  readonly compaction: Pick<React.ComponentProps<typeof CompactionNodeView>, 'openCompaction' | 'useCompactionPreview'>
  readonly toolOwners: ToolOwner[]
  readonly fallback: React.ReactNode
  readonly renderAssistantSlot: React.ComponentProps<typeof AssistantNodeView>['renderSlot']
  readonly renderUserChain: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain']
  readonly renderUserActions: PropsRenderSlots<'conversation.chat.user-actions'>['renderSlot']
}) {
  const hooks = useMemo(() => ({
    useTurnData: CHAT_NODE_INJECT.hooks.turnData(standard, hookContext),
    useDisclosure: CHAT_NODE_INJECT.hooks.disclosure(standard, hookContext),
    useGroupAction: CHAT_NODE_INJECT.hooks.groupAction(standard, hookContext),
  }), [standard, hookContext])
  const { renderSlot: _rootRenderSlot, __renders: _rootRenders, ...shared } = standard
  const nodeProps = { ...shared, ...owner, ...hooks }
  switch (owner.node.kind) {
    case 'user':
      return <UserMessageNodeView {...nodeProps} node={owner.node} renderSlotChain={renderUserChain} renderSlot={renderUserActions} />
    case 'steering':
      return <UserMessageNodeView {...nodeProps} node={owner.node} renderSlotChain={() => null} renderSlot={() => null} />
    case 'context':
      return <ContextMessageNodeView {...nodeProps} node={owner.node}
        renderSlotChain={(_slot, _owner, options) => options?.fallback ?? null} />
    case 'assistant-step':
      return <AssistantNodeView {...nodeProps} node={owner.node} renderSlot={renderAssistantSlot} />
    case 'command':
      return <CommandNodeView {...nodeProps} node={owner.node} renderSlot={renderCommandSlot} />
    case 'manual-compaction':
      return <ManualCompactionNodeView {...nodeProps} {...compaction} node={owner.node} />
    case 'compaction':
      return <CompactionNodeView {...nodeProps} {...compaction} node={owner.node} />
    case 'model-retry':
      return <RetryNodeView {...nodeProps} node={owner.node} />
    case 'turn-error':
      return <TurnErrorNodeView {...nodeProps} node={owner.node} />
    case 'turn-max-tokens':
      return <TurnMaxTokensNodeView {...nodeProps} node={owner.node} />
    case 'inherited-history':
      return <InheritedHistoryNodeView {...nodeProps} node={owner.node} />
    case 'turn-process':
      return <TurnProcessNodeView {...nodeProps} node={owner.node} />
    case 'system-prompt':
      return <SystemPromptNodeView {...nodeProps} node={owner.node} />
    case 'turn-tail':
      return <TurnTailNodeView {...nodeProps} node={owner.node}
        usePerformanceUsage={usePerformanceUsage} renderSlot={renderTurnTailSlot} />
    case 'unknown':
      return <UnknownNodeView {...nodeProps} node={owner.node} />
    case 'tool-call': {
      const block = owner.node.data.root
      const toolName = block.name
      const tool = { callId: block.callId, toolName, block, openFile: owner.openFile, inspectCall: owner.inspectCall }
      toolOwners.push(tool)
      return (
        <div
          data-testid={`tool-seat-${tool.callId}`}
          data-chat-anchor-key={`call:${tool.callId}`}
          data-chat-call-id={tool.callId}
        >
          {tool.toolName || '(unnamed)'}:{tool.callId}
        </div>
      )
    }
    default:
      return fallback ?? null
  }
}

function makeHarness(
  init: HarnessUpdate = {},
  sessionOverrides: Partial<TestSessionSnapshot> = {},
  chatSnapshot?: ChatSnapshot,
  listed: SessionListState['byId'] = {},
) {
  const {
    chat: initialChat, nodes, partial, runningCalls, turnTimings, turnEnds, turnUsages,
    readWindow: readWindowInit,
    createHistoryAssembler: createHistoryAssemblerInit,
    holdsHistoryAuthority: holdsHistoryAuthorityInit,
    ...sessionInit
  } = init
  const chatSlice: ChatSlice = {
    ...(nodes === undefined ? {} : { nodes }),
    ...(partial === undefined ? {} : { partial }),
    ...(runningCalls === undefined ? {} : { runningCalls }),
    ...(turnTimings === undefined ? {} : { turnTimings }),
    ...(turnEnds === undefined ? {} : { turnEnds }),
    ...(turnUsages === undefined ? {} : { turnUsages }),
  }
  const session = makeSessionSource({ ...sessionInit, ...sessionOverrides })
  const useTestSession = bindSnapshotSelector(session.source)
  const chatSource = makeChatSource(chatSlice, initialChat ?? chatSnapshot)
  const useChatNode = bindKeyedSnapshotSelector(
    key => chatSource.source.getSnapshot().nodes.source(key),
  )
  const useChatNodeProcess = bindKeyedSnapshotSelector(
    key => chatSource.source.getSnapshot().nodes.processSource(key),
  )
  let grouped: ConversationGroupedView<ProcessGroupData> | undefined
  const absentGroup = createSnapshotStore<GroupSnapshot<ProcessGroupData> | undefined>(undefined)
  const conversation = createSnapshotStore<ConversationSnapshot>({
    ...EMPTY_CONVERSATION_SNAPSHOT,
    views: {
      ...EMPTY_CONVERSATION_SNAPSHOT.views,
      grouped: (() => grouped) as ConversationViewSnapshotStore['grouped'],
    },
  })
  const useChatGroup = bindKeyedSnapshotSelector(
    key => grouped?.groupSource(key as GroupKey) ?? absentGroup,
  )
  const openFile = vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined)
  const openUserFile = vi.fn<(path: string) => void>()
  const renderUserContent = createUserContentFixture({ openFile: openUserFile })
  let preparedOlder: (() => void) | null = null
  const loadOlder = vi.fn(() => {
    session.set({ loadingOlder: true, historyLoadStatus: 'loading' })
  })
  const consumeOlder = vi.fn(() => {
    if (preparedOlder === null) return false
    const consume = preparedOlder
    preparedOlder = null
    consume()
    session.set({ loadingOlder: false, historyLoadStatus: 'idle' })
    return true
  })
  const prepareOlder = (consume: () => void) => {
    preparedOlder = consume
    session.set({ loadingOlder: false, historyLoadStatus: 'pendingConsumption' })
  }
  const loadThrough = vi.fn<(seq: number) => Promise<void>>().mockResolvedValue(undefined)
  // The exact reader is offered only by cases that exercise it, so every other case keeps
  // the ordinary paging path it was written against.

  // Mutable outline holder: tests swap the value and drive a re-render via set().
  let outlineValue: unknown
  const openView = vi.fn<(view: string, focus: ConversationFocus) => void>()
  // Standalone position access for the currently mounted test Session.
  let savedScroll: ReturnType<ChatViewSlotProps['chatScroll']['read']> = null
  const chatScroll: ChatViewSlotProps['chatScroll'] = {
    save: (position) => { savedScroll = position },
    read: () => savedScroll,
  }
  const forkAt = vi.fn<ChatViewSlotProps['forkAt']>()
  const openCompaction = vi.fn<(seq: number, signal: AbortSignal) => Promise<string | null>>(async () => null)
  const compactionPreview = createSnapshotStore(true)
  const compaction = { openCompaction, useCompactionPreview: bindSnapshotSelector(compactionPreview) }
  // Rows and the harness must observe the same chat-store instance.
  const chat = createChatStore().create()
  const transcriptView = createSnapshotStore<TranscriptViewMode>('compact')
  const collapseTiming = createSnapshotStore<CollapseTiming>('completion')
  const foldedReplies = createSnapshotStore<FoldedReplies>('all')
  const performanceUsage = createSnapshotStore<'compact' | 'detailed'>('detailed')
  const originRenderer = createSnapshotStore<UserChainState>({ renderer: undefined })
  const t = makeTranslate(zh, commonZh)
  const toolOwners: ToolOwner[] = []
  const usePerformanceUsage = bindSnapshotSelector(performanceUsage)
  const useOriginRenderer = bindSnapshotSelector(originRenderer)
  let nodeSlotOverride: NodeRenderer | undefined
  let imageSlotOverride: ImageRenderer | undefined
  const renderImages = (name: string, owner: object, options?: { fallback?: React.ReactNode }) => {
    if ((name !== 'conversation.chat.user.images' && name !== 'conversation.chat.message.images') || !isImageOwner(owner)) {
      throw new Error(`Unexpected Chat image Slot: ${name}`)
    }
    return imageSlotOverride?.(owner) ?? options?.fallback ?? null
  }
  const renderAssistantSlot: React.ComponentProps<typeof AssistantNodeView>['renderSlot'] = (name, owner, options) =>
    name === 'conversation.chat.message.images' ? renderImages(name, owner, options) : renderReasoningSlot(name, owner, options)
  const renderNodeSlot: NodeRenderer = (key, owner, opts) => {
    if (nodeSlotOverride !== undefined) return nodeSlotOverride(key, owner, opts)
    return <HarnessChatNode compaction={compaction} standard={props} owner={owner}
      hookContext={opts.hookContext} usePerformanceUsage={usePerformanceUsage}
      toolOwners={toolOwners} fallback={opts.fallback} renderAssistantSlot={renderAssistantSlot}
      renderUserChain={renderUserChain} renderUserActions={renderUserActions} />
  }
  const renderFlowSlot: ChatFlowSlotProps['renderSlot'] = (key: string, owner: object, opts?: {
    fallback?: React.ReactNode
    hookContext?: unknown
  }) => {
    if (key === 'conversation.chat.node') {
      return renderNodeSlot(key, owner as RoutedChatNodeOwner, opts as Parameters<NodeRenderer>[2])
    }
    throw new Error(`Undeclared flow child: ${key}`)
  }
  /** Owner props the user-actions slot received, in render order. */
  const userActionOwners: UserActionOwnerProps[] = []
  // The stub names the one owner type the view supplies; the generic seat type accepts it.
  const renderUserActions = ((key: string, owner: UserActionOwnerProps) => {
    if (key !== 'conversation.chat.user-actions') throw new Error(`Undeclared user action slot: ${key}`)
    userActionOwners.push({ messageId: owner.messageId })
    return <span data-user-action-probe={owner.messageId} />
  }) as PropsRenderSlots<'conversation.chat.user-actions'>['renderSlot']
  const renderUserChain: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain'] = (key, owner, opts) => {
    if (key !== 'conversation.chat.user.before') throw new Error(`Undeclared user chain: ${key}`)
    return <HarnessUserOrigin useRenderer={useOriginRenderer} owner={owner as UserBeforeOwnerProps} options={opts} />
  }
  const renderFactorySlot: PropsRenderFactories['renderFactorySlot'] = (name, owner) => {
    if (name !== 'conversation.chat.user.content') throw new Error(`Unexpected Chat Factory: ${name}`)
    return renderUserContent(owner as UserContentInput, renderImages, props.t)
  }
  const fenceCalls: { owner: MarkdownDelegateFenceInfo; entryKey: string | undefined }[] = []
  const asideRenders = { count: 0 }
  const renderSlot = (
    key: string,
    owner: ChatFlowOwnerProps | MarkdownDelegateFenceInfo,
    opts: Parameters<FlowRenderer>[2] & { entryKey?: string; children?: React.ReactNode },
  ) => {
    if (key === 'conversation.chat.text-interaction') return null
    if (key === 'conversation.chat.aside') {
      asideRenders.count += 1
      return <span data-chat-aside-probe="" />
    }
    if (key === 'conversation.chat.markdown.fence' && 'lang' in owner) {
      fenceCalls.push({ owner, entryKey: opts.entryKey })
      return opts.children ?? null
    }
    if (key !== 'conversation.chat.flow' || 'lang' in owner) throw new Error(`Undeclared ChatView child: ${key}`)
    if ('renderSlot' in owner || 'useStore' in owner || 'actions' in owner) {
      throw new Error('Flow owner data must not replace its rendering or store authority')
    }
    return <HarnessChatFlow standard={props} owner={owner} hookContext={opts.hookContext} renderSlot={renderFlowSlot}
      useConnectionState={useConnectionState} />
  }
  // SessionProvider seat arrives with the session-scope child declaration;
  // ChatView never invokes it (pass-through stub).
  const connection = createSnapshotStore<ConnectionState | undefined>('connected')
  const useConnectionState = bindSnapshotSelector(connection)
  const SessionProviderStub: ChatViewSlotProps['SessionProvider'] = ({ children }) => <>{children}</>
  const props: HarnessStandardProps = {
    fileDrag,
    resolveFilePath: vi.fn((path: string) => path),
    renderFactorySlot,
    usePanelInfo: selector => selector({ activePanelId: null }),
    sessionId: SID,
    useSession: bindSnapshotSelector(session.source),
    useChat: bindSnapshotSelector(chatSource.source),
    useChatNode,
    useChatNodeBottom: bindKeyedSnapshotSelector(key => chatSource.source.getSnapshot().nodes.bottomSource(key)),
    useChatNodeProcess,
    useChatGroup,
    setReadingView: vi.fn(() => () => {}),
    useConversation: bindSnapshotSelector(conversation),
    useTrajectory: (() => { throw new Error('unused') }),
    useSessions: listedSessions(listed),
    useSessionRetainInfo: () => undefined,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(), ...themeHooks(),
    useResource,
    useSessionStatus: bindSnapshotSelector(
      createSnapshotStore<SessionStatusSnapshot>(new Map()),
    ),
    useWorkspaces: emptyWorkspaces(),
    ...allowAllAccess,
    useProjection: (key: string) => {
      const inbox = useTestSession(snapshot => snapshot.testInbox)
      return key === 'inbox' ? inbox : outlineValue
    },
    useInput: (() => { throw new Error('unused') }),
    inputActions: {
      insertQuote: () => false,
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
      insertText: () => false,
      setDraft: () => {},
      persistDraft: () => {},
      addAttachments: () => true,
      removeAttachment: () => {},
      pruneAttachments: () => {},
      submit: () => {},
    },
    useStore: bindSnapshotSelector(chat),
    actions: chat.actions,
    useInteractionIds: bindSnapshotSelector(createSnapshotStore<readonly string[]>([])),
    dispatchInteraction: () => null,
    usePresentation: bindSnapshotSelector(derivePresentationPolicy(transcriptView, collapseTiming, foldedReplies)),
    // The fixture implements the concrete flow dispatch behind the generic slot signature.
    renderSlot: renderSlot as ChatViewSlotProps['renderSlot'],
    SessionProvider: SessionProviderStub,
    inspectCall: (callId: string) => { openView('trajectory', { kind: 'tool-call', callId }) },
    inspectRequest: (turn: number, step: number) => { openView('trajectory', { kind: 'request', turn, step }) },
    viewRequest: null,
    openView,
    completeViewRequest: () => {},
    openFile,
    openExternalLink: vi.fn(),
    loadOlder,
    consumeOlder,
    loadThrough,
    ...(readWindowInit === undefined ? {} : { readWindow: readWindowInit }),
    ...(createHistoryAssemblerInit === undefined ? {} : { createHistoryAssembler: createHistoryAssemblerInit }),
    ...(holdsHistoryAuthorityInit === undefined ? {} : { holdsHistoryAuthority: holdsHistoryAuthorityInit }),
    loadImage: vi.fn(() => Promise.reject(new Error('not used'))),
    chatScroll,
    forkAt,
    // Absent-service default; mention tests override with a real resolver.
    fileMentions: () => undefined,
    t,
  }
  const set = (next: HarnessUpdate): void => {
    const {
      chat: explicitChat, nodes, partial, runningCalls, turnTimings, turnEnds,
      ...sessionUpdate
    } = next
    if (explicitChat !== undefined) chatSource.replace(explicitChat)
    else if (nodes !== undefined || partial !== undefined || runningCalls !== undefined
      || turnTimings !== undefined || turnEnds !== undefined) {
      chatSource.set({
        ...(nodes === undefined ? {} : { nodes }),
        ...(partial === undefined ? {} : { partial }),
        ...(runningCalls === undefined ? {} : { runningCalls }),
        ...(turnTimings === undefined ? {} : { turnTimings }),
        ...(turnEnds === undefined ? {} : { turnEnds }),
      })
    }
    session.set(sessionUpdate)
  }
  return {
    set, setSession: session.set, setChat: chatSource.set, ChatView, props,
    setConnection: (state: ConnectionState) => { connection.set(state) },
    openFile, openUserFile, loadOlder, consumeOlder, prepareOlder, loadThrough, openView,
    setOutline: (value: unknown) => { outlineValue = value },
    chatScroll, forkAt, openCompaction, toolOwners, fenceCalls, asideRenders, userActionOwners,
    setCompactionPreview: (available: boolean) => { compactionPreview.set(available) },
    setHistory: (value: NonNullable<ConversationSnapshot['history']>) => {
      conversation.set({ ...conversation.getSnapshot(), history: value })
    },
    setPerformanceUsage: (mode: 'compact' | 'detailed') => { performanceUsage.set(mode) },
    setGrouped: (value: ConversationGroupedView<ProcessGroupData> | undefined) => {
      grouped = value
      conversation.set({ ...conversation.getSnapshot() })
    },
    setInheritedHistoryFolded: (folded: boolean) => {
      conversation.set({ ...conversation.getSnapshot(), inheritedHistoryFolded: folded })
    },
    setTranscriptView: (mode: TranscriptViewMode) => { transcriptView.set(mode) },
    setCollapseTiming: (timing: CollapseTiming) => { collapseTiming.set(timing) },
    setFoldedReplies: (replies: FoldedReplies) => { foldedReplies.set(replies) },
    setNodeRenderer: (renderer: NodeRenderer) => { nodeSlotOverride = renderer },
    setImageRenderer: (renderer: ImageRenderer) => { imageSlotOverride = renderer },
    setOriginRenderer: (renderer: UserChainRenderer | undefined) => { originRenderer.set({ renderer }) },
  }
}

it('offers only a confirmed main Chat to Session status and retires it on an epoch or view change', () => {
  const h = makeHarness({
    nodes: [userInTurn(1, 'question', 1), assistant(2, 'answer', 1, 1)], turnEnds: new Map([[1, 3]]),
  }, { historyAvailability: 'cached', historyEpoch: 1 })
  h.setHistory({ historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
  const activeViews = new Map<number | undefined, boolean>()
  const setReadingView = vi.fn((epoch: number | undefined, active: boolean) => {
    activeViews.set(epoch, active)
    return () => { activeViews.delete(epoch) }
  })
  const props = { ...h.props, setReadingView }
  const view = render(<h.ChatView {...props} occurrence="embedded" />)
  expect(setReadingView).not.toHaveBeenCalled()
  view.rerender(<h.ChatView {...props} occurrence="main" />)
  expect(activeViews).toEqual(new Map([[1, false]]))
  act(() => { h.setSession({ historyAvailability: 'confirmed' }) })
  expect(activeViews).toEqual(new Map([[1, true]]))
  act(() => { h.setSession({ historyEpoch: 2 }) })
  expect(activeViews).toEqual(new Map([[2, false]]))
  act(() => { h.setHistory({ historyEpoch: 2, firstSeq: 1, reconciliation: 2 }) })
  expect(activeViews).toEqual(new Map([[2, true]]))
  view.unmount()
  expect(activeViews.size).toBe(0)
})

function makeCompletionHarness(mode: TranscriptViewMode, timing: CollapseTiming = 'completion') {
  const nodes = [
    userInTurn(1, 'old question', 1), reasoningAssistant(2, 'old analysis', 1, 1),
    assistant(3, 'old answer', 1, 2),
    userInTurn(5, 'current question', 2), reasoningAssistant(6, 'current analysis', 2, 1),
  ]
  const builder = new ChatSnapshotBuilder()
  const groups = new ConversationGroupStore<ProcessGroupData>()
  const state = new ProcessState()
  const project = (closed: boolean, nextTurn = false) => installGroupedSnapshot(builder, state, groups, chatSnapshotFixture({
    nodes: [
      ...nodes,
      ...closed ? [assistant(7, 'current answer', 2, 2)] : [],
      ...nextTurn ? [userInTurn(9, 'next question', 3), reasoningAssistant(10, 'next analysis', 3, 1)] : [],
    ],
    turnTimings: new Map([[1, { startTime: 0 }], [2, { startTime: 5_000 }], ...nextTurn ? [[3, { startTime: 9_000 }] as const] : []]),
    turnEnds: new Map(closed ? [[1, 4], [2, 8]] : [[1, 4]]),
  }))
  const h = makeHarness({ chat: project(false) }, { running: true })
  h.setGrouped(groups)
  h.setTranscriptView(mode)
  h.setCollapseTiming(timing)
  return {
    ...h,
    complete: () => { h.set({ chat: project(true), running: false }) },
    startNext: () => { h.set({ chat: project(true, true), running: true, pendingSubmissions: [] }) },
    sendNext: () => { h.setSession({ pendingSubmissions: [{
      requestId: 'next-question' as SessionSnapshot['pendingSubmissions'][number]['requestId'],
      placement: 'transcript', time: 9_000, text: 'next question', attachments: [],
    }] }) },
  }
}

/** Simulate reader input (any device): a delivered position that deviates
 * from the observed-top ledger of programmatic writes. */
function readerScroll(element: HTMLElement, top: number): void {
  fireEvent.wheel(element)
  element.scrollTop = top
  fireEvent.scroll(element)
  fireEvent(element, new Event('scrollend'))
}

/** Collect the ChatTurnTargets registered by mounted views without installing shortcuts. */
function turnTargetRegistry(): { register: NonNullable<ChatViewSlotProps['registerTurnTarget']>; targets: Set<ChatTurnTarget> } {
  const targets = new Set<ChatTurnTarget>()
  return {
    targets,
    register: (target) => {
      targets.add(target)
      return () => { targets.delete(target) }
    },
  }
}

/** Let the public history scheduler run one frame, including React's commit of its updates. */
async function historyFrame(): Promise<void> {
  await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => { resolve() })) })
}

function turnProcessControl(container: HTMLElement): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>('[data-turn-process]')
}

function runningContent(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-chat-running] > :last-child')
}

function withClock(time: number, run: () => void): () => void {
  return () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(time)
      run()
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  }
}

function withSystemPrompt(
  snapshot: ChatSnapshot,
  builder = new ChatSnapshotBuilder(),
  text = '# System',
): ChatSnapshot {
  const turn = snapshot.timeline.turns.get(1)
  if (turn === undefined) throw new Error('fixture lacks Turn 1')
  const prompt: ChatNode<'system-prompt'> = {
    key: 'fixture:system-prompt:1',
    id: '1',
    target: 'chat',
    kind: 'system-prompt',
    anchorSeq: 1,
    location: { kind: 'turn', turn },
    visibility: 'visible',
    data: { text },
  }
  const next = builder.replace({
    nodes: [prompt, ...snapshot.nodes.values()],
    timeline: snapshot.timeline,
  })
  builder.publish()
  return next
}

function renderedFlowKinds(container: HTMLElement): Array<string | undefined> {
  return [...container.querySelectorAll<HTMLElement>('[data-chat-flow-kind]')]
    .map(row => row.dataset.chatFlowKind)
}

function installScrollMetrics(element: HTMLElement, initialHeight: number, clientHeight: number) {
  let scrollHeight = initialHeight
  let scrollTop = 0
  Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => scrollHeight })
  Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => clientHeight })
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => { scrollTop = Math.max(0, Math.min(value, scrollHeight - clientHeight)) },
  })
  return {
    setHeight: (value: number) => { scrollHeight = value },
    setLayout: (height: number, top: number) => {
      scrollHeight = height
      scrollTop = Math.max(0, Math.min(top, scrollHeight - clientHeight))
    },
  }
}

function formatRunDuration(ms: number, t: Parameters<typeof durationParts>[1]): string {
  return durationParts(ms, t).map(part => part.text).join('')
}

describe('Chat node rendering', () => {

  it('adapts Markdown targets with the original Session and resolves file paths when each gesture begins', () => {
    const h = makeHarness()
    const opened = vi.fn()
    let directory = '/workspace'
    h.props.useContextMenu = contextMenuHook(opened)
    h.props.resolveFilePath = path => `${directory}/${path}`
    const targets: MarkdownMenuTarget[] = [
      { kind: 'file', path: 'src/a.ts', line: 24 },
      { kind: 'file', path: 'src/b.ts' },
      { kind: 'url', url: 'https://example.com/page' },
      { kind: 'image', url: 'blob:remote' },
      { kind: 'image', url: 'blob:local', path: 'image.svg', name: 'Image', mediaType: 'image/svg+xml' },
    ]
    function References() {
      const { getTriggerProps } = useMarkdownDelegate()
      return <>{targets.map((target, index) => <button key={index} {...getTriggerProps!(target)}>{index}</button>)}</>
    }
    const view = render(<ChatView {...h.props} renderSlot={(key: string) => key === 'conversation.chat.aside' ? null : <References />} />)
    directory = '/workspace/moved'
    for (const [index, target] of targets.entries()) {
      const button = view.getByRole('button', { name: String(index) })
      button.getBoundingClientRect = () => new DOMRect(10, 20, 30, 40)
      fireEvent.contextMenu(button, { clientX: 50, clientY: 60 })
      const { kind, ...value } = target
      const expected = { kind, value: {
        sessionId: SID, ...value, ...'path' in target ? { path: `${directory}/${target.path}` } : {},
      } }
      expect(opened).toHaveBeenLastCalledWith(expected, { x: 50, y: 60 })
      fireEvent.keyDown(button, { key: 'F10', shiftKey: true })
      expect(opened).toHaveBeenLastCalledWith(expected, { x: 10, y: 60 })
    }
    expect(opened).toHaveBeenCalledTimes(10)
    expect(h.openFile).not.toHaveBeenCalled()
  })

  it('opens Markdown references to unmodified files with line navigation', () => {
    const h = makeHarness({
      nodes: [user(1, 'explain'), assistant(2, '[source](src/index.ts#L24-L30)', 1)],
      turnEnds: new Map([[1, 2]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(view.getByRole('button', { name: 'source' }))
    expect(h.openFile).toHaveBeenCalledWith('src/index.ts', { line: 24 })
  })

  it('threads the injected file-mention vocabulary into the closing prose only', () => {
    const wrote = (seq: number, callId: string): ToolResultNode => ({
      ...toolResult(seq, callId, 'write'),
    })
    const h = makeHarness({
      nodes: [
        user(1, 'build it'),
        assistant(2, 'writing `report.html` now', 1),
        wrote(3, 'w'),
        assistant(4, 'Wrote `report.html`; `notes.md` untouched.', 1),
      ],
      turnEnds: new Map([[1, 4]]),
    })
    const opened = vi.fn()
    let directory = '/workspace'
    h.props.useContextMenu = contextMenuHook(opened)
    h.props.resolveFilePath = path => `${directory}/${path}`
    h.props.fileMentions = (owner, getFileTriggerProps) => ({
      resolve: (value) => {
        if (value !== 'report.html') return undefined
        return {
          open: () => { void h.openFile(`for-seq-${String(owner.seq)}/site/report.html`) },
          label: '打开 site/report.html',
          title: 'site/report.html',
          contextMenuProps: getFileTriggerProps('site/report.html'),
        }
      },
    })
    const view = render(<h.ChatView {...h.props} />)
    // Exactly one live mention: the closing message links, the mid-turn
    // narration stays inert code, and the unknown file resolves to nothing.
    const mentions = view.container.querySelectorAll('code button')
    expect(mentions).toHaveLength(1)
    const mention = view.getByRole('button', { name: '打开 site/report.html' })
    expect(mention.getAttribute('title')).toBe('site/report.html')
    fireEvent.contextMenu(mention, { clientX: 12, clientY: 34 })
    expect(opened).toHaveBeenLastCalledWith({
      kind: 'file', value: { sessionId: SID, path: '/workspace/site/report.html' },
    }, { x: 12, y: 34 })
    directory = '/workspace/moved'
    fireEvent.keyDown(mention, { key: 'F10', shiftKey: true })
    expect(opened).toHaveBeenLastCalledWith({
      kind: 'file', value: { sessionId: SID, path: '/workspace/moved/site/report.html' },
    }, { x: 0, y: 0 })
    expect(opened).toHaveBeenCalledTimes(2)
    expect(h.openFile).not.toHaveBeenCalled()
    fireEvent.click(mention)
    // The vocabulary was built from the closing message's own owner currency.
    expect(h.openFile).toHaveBeenCalledWith('for-seq-4/site/report.html')
  })

  it('formatRunDuration localizes units and floors partial seconds', () => {
    const t = makeTranslate(zh, commonZh)
    expect(formatRunDuration(0, t)).toBe('0秒')
    expect(formatRunDuration(-500, t)).toBe('0秒')
    expect(formatRunDuration(15_999, t)).toBe('15秒')
    expect(formatRunDuration(125_000, t)).toBe('2分5秒')
    // The hour rolls at exactly 3600s, never at 60 displayed minutes.
    expect(formatRunDuration(3_599_999, t)).toBe('59分59秒')
    expect(formatRunDuration(3_600_000, t)).toBe('1小时0分0秒')
    expect(formatRunDuration(3_903_000, t)).toBe('1小时5分3秒')
    expect(formatRunDuration(7_261_000, t)).toBe('2小时1分1秒')
  })

  it('formatRunDuration uses the English hour template', () => {
    const t = makeTranslate(en, commonEn)
    expect(formatRunDuration(3_903_000, t)).toBe('1h 5m 3s')
  })

})

describe('ChatView', () => {
  it('renders the aside once in a layer at the top of the Chat frame, which observes no sizes', () => {
    const observed: Element[] = []
    vi.stubGlobal('ResizeObserver', class {
      observe(target: Element): void { observed.push(target) }
      unobserve(): void {}
      disconnect(): void {}
    })
    const h = makeHarness({}, {}, chatSnapshotFixture({ nodes: [user(1, 'hello')] }))
    const view = render(<h.ChatView {...h.props} />)
    const frame = view.container.firstElementChild as HTMLElement
    const layer = frame.querySelector('[data-chat-aside]') as HTMLElement
    expect(layer.parentElement).toBe(frame)
    expect(layer.querySelector('[data-chat-aside-probe]')).not.toBeNull()
    // The layer's stylesheet publishes the gutter; the layer itself measures nothing.
    expect(observed).not.toContain(layer)
    // Transcript updates do not re-render the aside.
    act(() => { h.setSession({ running: true }) })
    expect(h.asideRenders.count).toBe(1)
  })

  it('renders only referenced Nodes without deleting unreferenced Node data', () => {
    const snapshot = chatSnapshotFixture({ nodes: [user(1, 'included'), user(2, 'omitted')] })
    const h = makeHarness({}, {}, snapshot)
    const [included, omitted] = snapshot.order
    if (included === undefined || omitted === undefined) throw new Error('expected two Nodes')
    const groupStore = new ConversationGroupStore<ProcessGroupData>()
    groupStore.prepareAndInstall({
      entries: [{ kind: 'node', key: included as NodeKey }],
      groups: { kind: 'replace', snapshots: [] },
    }, id => snapshot.nodes.get(id))
    h.setGrouped(groupStore)

    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('included')).toBeTruthy()
    expect(view.queryByText('omitted')).toBeNull()
    expect(snapshot.nodes.get(omitted)).toBeDefined()
  })

  it('keeps grouped Node instances mounted across presentation modes and group data updates', () => {
    const snapshot = chatSnapshotFixture({ nodes: [user(1, 'outside'), userInTurn(2, 'inside', 1)] })
    const h = makeHarness({}, {}, snapshot)
    const [outside, inside] = snapshot.order.map(key => ({ kind: 'node' as const, key: key as NodeKey }))
    if (outside === undefined || inside === undefined) throw new Error('expected two Nodes')
    const key = 'process' as GroupKey
    const groupStore = new ConversationGroupStore<ProcessGroupData>()
    const record = { key, data: { turn: 1, closed: false, summary: { counts: [], running: undefined, runningDetail: '' } }, members: [inside] }
    groupStore.prepareAndInstall({
      entries: [outside, { kind: 'group', key }],
      groups: { kind: 'replace', snapshots: [record] },
    }, id => snapshot.nodes.get(id))
    groupStore.publish()
    h.setGrouped(groupStore)
    h.setNodeRenderer((slot, owner) => {
      if (slot !== 'conversation.chat.node' || !('node' in owner)) return null
      const node = owner.node
      return <input aria-label={node.key} defaultValue={node.kind} />
    })
    const view = render(<h.ChatView {...h.props} />)
    const groupHeader = view.container.querySelector<HTMLButtonElement>('[data-chat-group-key] [data-process-activity]')!
    fireEvent.click(groupHeader)
    const input = view.getByRole('textbox', { name: inside.key }) as HTMLInputElement
    const parent = input.closest('[data-chat-group-key]')
    expect(parent).not.toBeNull()
    expect(parent?.tagName).toBe('DIV')
    fireEvent.change(input, { target: { value: 'retained local input' } })
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe')
    for (const mode of ['standard', 'detailed', 'compact'] as const) {
      act(() => { h.setTranscriptView(mode) })
      expect(view.getByRole('textbox', { name: inside.key })).toBe(input)
      expect(input.value).toBe('retained local input')
      expect(input.closest('[data-chat-group-key]')).toBe(parent)
      expect(observe).not.toHaveBeenCalled()
    }
    fireEvent.click(groupHeader)
    expect(groupHeader.getAttribute('aria-expanded')).toBe('false')
    act(() => { h.setTranscriptView('detailed') })
    expect(view.getByRole('textbox', { name: inside.key })).toBe(input)
    act(() => { h.setTranscriptView('compact') })
    expect(view.queryByRole('textbox', { name: inside.key })).toBeNull()
    expect(groupHeader.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(groupHeader)
    expect(view.getByRole('textbox', { name: inside.key })).toBe(input)
    act(() => {
      groupStore.prepareAndInstall({ groups: { kind: 'apply', upserts: [{ ...record, data: { ...record.data, closed: true } }], removes: [] } }, id => snapshot.nodes.get(id))
      groupStore.publish()
    })
    expect(view.getByRole('textbox', { name: inside.key })).toBe(input)
    expect(view.getByRole('textbox', { name: outside.key }).closest('[data-chat-group-key]')).toBeNull()
    act(() => {
      groupStore.clear()
      groupStore.publish()
    })
    expect(view.queryByRole('textbox', { name: inside.key })).toBeNull()
    act(() => { h.setGrouped(groupStore) })
    expect(view.queryByRole('textbox', { name: outside.key })).toBeNull()
  })

  it('expands only the running Turn groups when switching work-details modes', () => {
    const nodes = [
      userInTurn(1, 'old question', 1), reasoningAssistant(2, 'old analysis', 1, 1),
      assistant(3, 'old progress', 1, 2), steering(4, 'old direction', 1),
      reasoningAssistant(5, 'old follow-up analysis', 1, 3), assistant(6, 'old answer', 1, 4),
      userInTurn(8, 'current question', 2), reasoningAssistant(9, 'current analysis', 2, 1),
    ]
    const builder = new ChatSnapshotBuilder()
    const groups = new ConversationGroupStore<ProcessGroupData>()
    const state = new ProcessState()
    const project = (closed: boolean) => installGroupedSnapshot(builder, state, groups, chatSnapshotFixture({
      nodes: closed ? [...nodes, assistant(10, 'current answer', 2, 2)] : nodes,
      turnTimings: new Map([[1, { startTime: 0 }], [2, { startTime: 8_000 }]]),
      turnEnds: new Map(closed ? [[1, 7], [2, 11]] : [[1, 7]]),
    }))
    const h = makeHarness({ chat: project(false) }, { running: true })
    h.setGrouped(groups)
    const view = render(<h.ChatView {...h.props} />)
    const roots = [...view.container.querySelectorAll<HTMLElement>('[data-chat-group-key]')]
    const headers = roots.map(root => root.querySelector<HTMLButtonElement>('[data-process-activity]')!)
    const bodies = roots.map(root => root.querySelector<HTMLElement>('[data-step-process-body]')!)
    expect(roots).toHaveLength(3)
    expect(bodies.map(body => body.hasAttribute('hidden'))).toEqual([true, true, true])
    fireEvent.click(headers[0]!)

    for (const mode of ['standard', 'detailed', 'compact', 'detailed'] as const) {
      act(() => { h.setTranscriptView(mode) })
      expect(bodies.map(body => body.hasAttribute('hidden'))).toEqual([false, true, mode !== 'detailed'])
      expect(headers.map(header => header.closest('[hidden]') !== null)).toEqual([false, false, mode === 'detailed'])
      expect([...view.container.querySelectorAll('[data-chat-group-key]')]).toEqual(roots)
    }

    act(() => { h.set({ chat: project(true), running: false }) })
    const control = view.container.querySelector<HTMLButtonElement>('[data-turn-process="2"]')!
    expect(control.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(control)
    expect(roots[2]!.closest('[hidden]')).toBeNull()
    expect(headers[2]!.closest('[hidden]')).toBeNull()
    expect(bodies[2]!.hasAttribute('hidden')).toBe(true)
    expect(bodies[0]!.hasAttribute('hidden')).toBe(false)
    expect(bodies[1]!.hasAttribute('hidden')).toBe(true)

    act(() => { h.setTranscriptView('verbose') })
    expect(roots.every(root => root.closest('[hidden]') === null)).toBe(true)
    expect(headers.every(header => header.closest('[hidden]') !== null)).toBe(true)
    expect(bodies.every(body => !body.hasAttribute('hidden'))).toBe(true)
    expect(control.disabled).toBe(true)
    expect(control.textContent).toContain(h.props.t('message.turnProcess.took') + formatRunDuration(3_000, h.props.t))
    fireEvent.click(control)
    expect(bodies.every(body => !body.hasAttribute('hidden'))).toBe(true)
    expect([...view.container.querySelectorAll<HTMLElement>('[data-chat-group-key]')]).toEqual(roots)
  })

  it.each(['compact', 'standard', 'detailed', 'verbose'] as const)(
    'defaults %s to completion-time historical presentation without motion', (mode) => {
      const h = makeCompletionHarness(mode)
      const view = render(<h.ChatView {...h.props} />)
      const roots = [...view.container.querySelectorAll<HTMLElement>('[data-chat-group-key]')]
      expect(roots).toHaveLength(2)
      expect(view.container.querySelector('[data-chat-motion]')).toBeNull()
      act(() => { h.complete() })
      expect([...view.container.querySelectorAll('[data-chat-group-key]')]).toEqual(roots)
      expect(roots.map(root => root.hasAttribute('hidden'))).toEqual([mode !== 'verbose', mode !== 'verbose'])
      expect(roots.map(root => root.querySelector('[data-step-process-body]')?.hasAttribute('hidden')))
        .toEqual([mode !== 'verbose', mode !== 'verbose'])
      const control = view.container.querySelector<HTMLButtonElement>('[data-turn-process="2"]')!
      expect(control.disabled).toBe(mode === 'verbose')
      if (mode !== 'verbose') expect(control.getAttribute('aria-expanded')).toBe('false')
      expect(view.getByText('current answer').closest('[hidden]')).toBeNull()
      expect(view.container.querySelector('[data-chat-motion]')).toBeNull()
    },
  )

  it.each(['compact', 'standard', 'detailed', 'verbose'] as const)(
    'keeps only the latest completed Turn expanded with next-input timing in %s', (mode) => {
      const h = makeCompletionHarness(mode, 'next-input')
      const view = render(<h.ChatView {...h.props} />)
      const roots = [...view.container.querySelectorAll<HTMLElement>('[data-chat-group-key]')]
      expect(roots).toHaveLength(2)
      expect(view.container.querySelector('[data-chat-flow][data-chat-motion]')).not.toBeNull()
      act(() => { h.complete() })
      expect([...view.container.querySelectorAll('[data-chat-group-key]')]).toEqual(roots)
      expect(roots[0]!.hasAttribute('hidden')).toBe(mode !== 'verbose')
      expect(roots[1]!.closest('[hidden]')).toBeNull()
      const grouped = mode === 'compact' || mode === 'standard'
      expect(roots[1]!.querySelector('[data-step-process-body]')?.hasAttribute('hidden')).toBe(grouped)
      expect(roots[1]!.querySelector('[data-process-activity]')?.closest('[hidden]') !== null).toBe(!grouped)
      const control = view.container.querySelector<HTMLButtonElement>('[data-turn-process="2"]')!
      expect(control.disabled).toBe(mode === 'verbose')
      if (mode !== 'verbose') expect(control.getAttribute('aria-expanded')).toBe('true')
      expect(view.getByText('current answer').closest('[hidden]')).toBeNull()
    },
  )

  it.each(['compact', 'standard', 'detailed', 'verbose'] as const)(
    'restores the previous Turn to %s history when an ordinary next message is sent', (mode) => {
      const h = makeCompletionHarness(mode, 'next-input')
      const view = render(<h.ChatView {...h.props} />)
      act(() => { h.complete() })
      const previous = view.container.querySelector<HTMLElement>('[data-chat-group-key][data-chat-turn="2"]')!
      const control = view.container.querySelector<HTMLButtonElement>('[data-turn-process="2"]')!
      expect(previous.closest('[hidden]')).toBeNull()
      act(() => { h.sendNext() })
      expect(view.getByText('next question').closest('[data-submission-echo]')).not.toBeNull()
      expect(previous.hasAttribute('hidden')).toBe(mode !== 'verbose')
      if (mode !== 'verbose') expect(control.getAttribute('aria-expanded')).toBe('false')
      act(() => { h.startNext() })
      expect(view.getAllByText('next question')).toHaveLength(1)
      expect(view.container.querySelector('[data-submission-echo]')).toBeNull()
      expect(view.container.querySelector('[data-chat-group-key][data-chat-turn="2"]')).toBe(previous)
      expect(previous.hasAttribute('hidden')).toBe(mode !== 'verbose')
      expect(previous.querySelector('[data-step-process-body]')?.hasAttribute('hidden')).toBe(mode !== 'verbose')
      expect(view.getByText('current answer').closest('[hidden]')).toBeNull()
    },
  )

  it.each(['compact', 'standard', 'detailed'] as const)(
    'retains manual open and closed choices when the latest %s Turn becomes history', (mode) => {
      const h = makeCompletionHarness(mode, 'next-input')
      const view = render(<h.ChatView {...h.props} />)
      act(() => { h.complete() })
      const root = view.container.querySelector<HTMLElement>('[data-chat-group-key][data-chat-turn="2"]')!
      const control = view.container.querySelector<HTMLButtonElement>('[data-turn-process="2"]')!
      expect(control.getAttribute('aria-expanded')).toBe('true')
      fireEvent.click(control)
      expect(control.getAttribute('aria-expanded')).toBe('false')
      expect(root.getAttribute('hidden')).toBe('until-found')
      act(() => { h.setSession({ running: false }) })
      expect(root.getAttribute('hidden')).toBe('until-found')
      fireEvent.click(control)
      expect(control.getAttribute('aria-expanded')).toBe('true')
      expect(root.closest('[hidden]')).toBeNull()
      act(() => { h.sendNext() })
      expect(control.getAttribute('aria-expanded')).toBe('true')
      expect(root.closest('[hidden]')).toBeNull()
      act(() => { h.startNext() })
      expect(view.container.querySelector('[data-chat-group-key][data-chat-turn="2"]')).toBe(root)
      expect(control.getAttribute('aria-expanded')).toBe('true')
      expect(root.closest('[hidden]')).toBeNull()
    },
  )

  it.each(['compact', 'standard', 'detailed', 'verbose'] as const)(
    'restores %s completion-time presentation immediately when timing changes', (mode) => {
      const h = makeCompletionHarness(mode, 'next-input')
      const view = render(<h.ChatView {...h.props} />)
      act(() => { h.complete() })
      const root = view.container.querySelector<HTMLElement>('[data-chat-group-key][data-chat-turn="2"]')!
      const control = view.container.querySelector<HTMLButtonElement>('[data-turn-process="2"]')!
      expect(root.closest('[hidden]')).toBeNull()
      act(() => { h.setCollapseTiming('completion') })
      expect(view.container.querySelector('[data-chat-motion]')).toBeNull()
      expect(view.container.querySelector('[data-chat-group-key][data-chat-turn="2"]')).toBe(root)
      expect(root.hasAttribute('hidden')).toBe(mode !== 'verbose')
      expect(root.querySelector('[data-step-process-body]')?.hasAttribute('hidden')).toBe(mode !== 'verbose')
      if (mode !== 'verbose') expect(control.getAttribute('aria-expanded')).toBe('false')
      expect(view.getByText('current answer').closest('[hidden]')).toBeNull()
    },
  )

  // jsdom applies no CSS, so the cap is observed through the class that carries `max-height`; the fold
  // animation measures the body in the commit that closes it.
  const uncapped = (body: HTMLElement): boolean => body.className.includes('expandedBody')

  it.each(['compact', 'standard'] as const)(
    'closes a reader-opened running %s group from its height cap with next-input timing', (mode) => {
      const h = makeCompletionHarness(mode, 'next-input')
      const view = render(<h.ChatView {...h.props} />)
      const root = view.container.querySelector<HTMLElement>('[data-chat-group-key][data-chat-turn="2"]')!
      const header = root.querySelector<HTMLButtonElement>('[data-process-activity]')!
      const body = root.querySelector<HTMLElement>('[data-step-process-body]')!
      fireEvent.click(header)
      expect(body.hasAttribute('hidden')).toBe(false)
      expect(uncapped(body)).toBe(false)
      fireEvent.click(header)
      expect(header.getAttribute('aria-expanded')).toBe('false')
      expect(body.hasAttribute('hidden')).toBe(true)
      expect(uncapped(body)).toBe(false)
    },
  )

  it('closes flat Detailed rows at full height and a reader-opened historical group from its cap', () => {
    const h = makeCompletionHarness('detailed', 'next-input')
    const view = render(<h.ChatView {...h.props} />)
    act(() => { h.complete() })
    const root = view.container.querySelector<HTMLElement>('[data-chat-group-key][data-chat-turn="2"]')!
    const header = root.querySelector<HTMLButtonElement>('[data-process-activity]')!
    const body = root.querySelector<HTMLElement>('[data-step-process-body]')!
    expect(body.hasAttribute('hidden')).toBe(false)
    expect(uncapped(body)).toBe(true)
    act(() => { h.sendNext() })
    act(() => { h.startNext() })
    expect(body.hasAttribute('hidden')).toBe(true)
    expect(uncapped(body)).toBe(true)
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('[data-turn-process="2"]')!)
    fireEvent.click(header)
    expect(body.hasAttribute('hidden')).toBe(false)
    expect(uncapped(body)).toBe(false)
    fireEvent.click(header)
    expect(body.hasAttribute('hidden')).toBe(true)
    expect(uncapped(body)).toBe(false)
  })

  it('shows an offline cache miss instead of waiting indefinitely, then renders the resumed history', () => {
    const h = makeHarness({ nodes: [] }, {
      openState: 'loading', historyAvailability: 'unavailable', historyEpoch: 1, historyOffline: true,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText(zh['chat.loadingHistory'])).toBeNull()
    expect(view.getByText(zh['chat.offlineNoHistory'])).toBeTruthy()
    act(() => {
      h.setChat({ nodes: [userInTurn(1, 'reconnected prompt', 1)] })
      h.setSession({ openState: 'open', historyAvailability: 'confirmed' })
    })
    expect(view.queryByText(zh['chat.offlineNoHistory'])).toBeNull()
    expect(view.getByText('reconnected prompt')).toBeTruthy()
  })

  it('waits for confirmed history before offering a cached destination to row navigation', () => {
    const h = makeHarness({ nodes: [user(5, 'cached question'), assistant(6, 'cached reply')] }, {
      historyAvailability: 'cached', historyEpoch: 1, openState: 'loading', hasMore: true,
    })
    const bindingId = 'destination' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    h.setHistory({ bindingId, historyEpoch: 1, firstSeq: 5, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = render(<h.ChatView {...h.props} registerChatViewport={navigation.register} />)
    expect(view.getByText('cached reply')).toBeTruthy()
    expect(navigation.service.getSnapshot()).toHaveLength(0)
    act(() => { h.setSession({ openState: 'open', historyAvailability: 'confirmed' }) })
    expect(navigation.service.getSnapshot()).toHaveLength(1)
  })

  it('keeps the mounted turn target while a cached preview awaits confirmed history', () => {
    const h = makeHarness({ nodes: [user(5, 'cached question'), assistant(6, 'cached reply')] }, {
      historyAvailability: 'cached', historyEpoch: 1, openState: 'loading', hasMore: true,
    })
    const bindingId = 'cached-target' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    h.setHistory({ bindingId, historyEpoch: 1, firstSeq: 5, reconciliation: 1 })
    const navigation = createChatNavigation()
    const targets = turnTargetRegistry()
    const view = render(<h.ChatView {...h.props} registerChatViewport={navigation.register}
      registerTurnTarget={targets.register} />)
    expect(view.getByText('cached reply')).toBeTruthy()
    // Bookmark views stay unpublished until history is confirmed, while the mounted
    // turn target is already available for turn navigation.
    expect(navigation.service.getSnapshot()).toEqual([])
    expect([...targets.targets]).toHaveLength(1)
    const [target] = [...targets.targets]
    expect(target).toBeDefined()
    if (target === undefined) return
    expect(target.occurrence).toBe('main')
    expect(view.container.contains(target.element)).toBe(true)

    act(() => { h.setSession({ openState: 'open', historyAvailability: 'confirmed' }) })
    expect(navigation.service.getSnapshot()).toHaveLength(1)
    expect([...targets.targets]).toEqual([target])
    view.unmount()
    expect(navigation.service.getSnapshot()).toEqual([])
    expect(targets.targets.size).toBe(0)
  })

  it('uses a static offline boundary for partial history without paging the Host', () => {
    const h = makeHarness({ nodes: [user(5, 'cached question'), assistant(6, 'cached reply')] }, {
      historyAvailability: 'cached', historyEpoch: 1, openState: 'loading', hasMore: true, historyOffline: true,
    })
    h.setHistory({ firstSeq: 5, reconciliation: 1 })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('cached reply')).toBeTruthy()
    expect(view.queryByRole('button', { name: '加载更早' })).toBeNull()
    const hint = view.getByText(zh['chat.offlineOlder'])
    expect(hint.closest('button, [role="button"]')).toBeNull()
    fireEvent.click(hint)
    expect(h.loadOlder).not.toHaveBeenCalled()
  })

  it('keeps settled messages visible offline even when the running turn has an incomplete cached tail', () => {
    const h = makeHarness({ nodes: [userInTurn(1, 'active prompt', 1), assistant(2, 'last settled step', 1, 1)] }, {
      running: true, openState: 'loading', historyAvailability: 'cached', historyEpoch: 1, historyOffline: true,
    })
    h.setHistory({ firstSeq: 1, reconciliation: 1 })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText(zh['chat.loadingHistory'])).toBeNull()
    expect(view.getByText('last settled step')).toBeTruthy()
    expect(view.queryByText(zh['chat.offlineNoHistory'])).toBeNull()
  })

  it.each([true, false])('shows a cached running tail before follow only with a complete preview (%s)', (complete) => {
    const preview = {
      running: true, openState: 'loading', historyAvailability: 'cached', historyEpoch: 1,
      ...(complete ? { cachedTailComplete: true as const } : {}),
    } as const
    const h = makeHarness({ nodes: [userInTurn(1, 'active prompt', 1), assistant(2, 'last settled step', 1, 1)] }, preview)
    h.setHistory({ firstSeq: 1, reconciliation: 1 })
    const view = render(<h.ChatView {...h.props} />)
    const initial = view.queryByText('last settled step')
    expect(initial !== null).toBe(complete)
    expect(view.queryByText(zh['chat.loadingHistory']) === null).toBe(complete)
    act(() => {
      if (!complete) h.setChat({ partial: { turn: 1, step: 2, blocks: [{ kind: 'text', text: 'streaming answer' }] } })
      h.setSession({ openState: 'open', historyAvailability: 'confirmed' })
    })
    expect(view.queryByText(zh['chat.loadingHistory'])).toBeNull()
    if (complete) expect(view.getByText('last settled step')).toBe(initial)
    else expect(view.getByText('streaming answer')).toBeTruthy()
  })

  async function runningTools(mode: 'standard' | 'detailed', sizes: readonly number[], withDisclosure = false) {
    vi.useFakeTimers()
    const observers = new Set<Observer>()
    class Observer implements ResizeObserver {
      constructor(readonly callback: ResizeObserverCallback) { observers.add(this) }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void { observers.delete(this) }
    }
    vi.stubGlobal('ResizeObserver', Observer)
    const turn = 52
    const count = sizes.reduce<number>((sum, n) => sum + n, 0)
    const groups = new ConversationGroupStore<ProcessGroupData>()
    const nodes = [userInTurn(1, 'question', turn)]
    let index = 0
    for (const size of sizes) {
      if (index > 0) nodes.push(steering(nodes.length + 1, `direction ${index}`, turn))
      for (let i = 0; i < size && index < count - 1; i++, index++) {
        const tool = { ...toolResult(nodes.length + 1, `work-${index}`), turn }
        nodes.push(tool)
      }
    }
    const builder = new ChatSnapshotBuilder()
    const state = new ProcessState()
    const project = (last: number) => installGroupedSnapshot(builder, state, groups, chatSnapshotFixture({
      nodes: [...nodes], runningCalls: [{ ...runningCall(`work-${last}`), turn }],
      turnTimings: new Map([[turn, { startTime: 0 }]]),
    }))
    const h = makeHarness({ chat: project(count - 1) }, { running: true, historyEpoch: 1 })
    const append = () => {
      const tool = { ...toolResult(nodes.length + 1, `work-${count - 1}`), turn }
      nodes.push(tool)
      act(() => {
        h.set({ chat: project(count) })
        h.setGrouped(groups)
      })
    }
    if (withDisclosure) {
      function Disclosure({ context }: { context: ChatNodeHookContext }) {
        const useDisclosure = CHAT_NODE_INJECT.hooks.disclosure(h.props, context)
        const { expanded, toggle } = useDisclosure('tool-detail')
        return <button type="button" aria-expanded={expanded} onClick={toggle}>Details</button>
      }
      h.setNodeRenderer((_key, owner, opts) => owner.node.kind === 'tool-call'
        ? <Disclosure context={opts.hookContext} /> : opts.fallback)
    }
    const bindingId = 'running-tools' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    h.setHistory({ bindingId, historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    h.setGrouped(groups)
    h.setTranscriptView(mode)
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    document.body.append(host)
    const capped = mode === 'standard'
    const contents = () => [...host.querySelectorAll<HTMLElement>('[data-step-process-content]')]
    const size = (child: Element) => {
      if (child.hasAttribute('data-chat-node-key')) return 60
      return child instanceof HTMLElement ? Number.parseFloat(child.style.height) || 0 : 0
    }
    const fullHeight = (content: HTMLElement) => Array.from(content.children).reduce((sum, child) => sum + size(child), 0)
    const total = () => contents().reduce((sum, content, i) => sum + fullHeight(content) + (i ? 60 : 0), 0)
    const metrics = (port: HTMLElement, height: number, full: () => number) => {
      let top = 0
      Object.defineProperties(port, {
        scrollHeight: { get: full }, clientHeight: { value: height },
        scrollTop: { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, full() - height)) } },
      })
    }
    metrics(host, 360, () => 120 + (capped ? 240 : total()) + 60)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return new DOMRect(0, 0, 640, 360)
      const parent = this.closest('[data-chat-group-key]')?.querySelector<HTMLElement>('[data-step-process-content]')
      if (!parent) return new DOMRect(0, -host.scrollTop, 640, host.scrollHeight)
      let y = 120 - host.scrollTop
      for (const previous of contents()) {
        if (previous === parent) break
        y += fullHeight(previous) + 60
      }
      if (this.matches('[data-step-process-body], [data-chat-group-key]')) return new DOMRect(0, y, 640, capped ? 240 : fullHeight(parent))
      y -= parent.parentElement!.scrollTop
      if (this === parent) return new DOMRect(0, y, 640, fullHeight(parent))
      for (let sibling = this.previousElementSibling; sibling; sibling = sibling.previousElementSibling) y += size(sibling)
      return new DOMRect(0, y, 640, size(this))
    })
    const navigation = createChatNavigation()
    render(<h.ChatView {...h.props} registerChatViewport={navigation.register} />, { container: host })
    expect(host.querySelectorAll('[data-chat-group-key]')).toHaveLength(sizes.length)
    const body = host.querySelector<HTMLElement>('[data-step-process-body]')!
    if (capped) {
      metrics(body, 240, total)
      fireEvent.click(host.querySelector('[data-process-activity]')!)
    }
    const settle = async () => {
      for (let i = 0; i < 3; i++) {
        act(() => { for (const observer of [...observers]) observer.callback([], observer) })
        await act(async () => { await vi.advanceTimersByTimeAsync(32) })
      }
    }
    await settle()
    const port = capped ? body : host
    const member = (i: number) => host.querySelector<HTMLElement>(`[data-chat-node-key="fixture:tool:work-${i}"]`)
    const mounted = () => host.querySelectorAll('[data-step-process-content] [data-chat-node-key]').length
    const limit = sizes.length === 1 ? 60 : 160
    const visible = (i: number) => {
      const row = member(i)!
      expect(row, `Expected tool work-${i} to be mounted`).not.toBeNull()
      expect(row.closest('[hidden]')).toBeNull()
      expect(row.getBoundingClientRect().bottom).toBeGreaterThan(port.getBoundingClientRect().top)
      expect(row.getBoundingClientRect().top).toBeLessThan(port.getBoundingClientRect().bottom)
    }
    const reveal = async (target: number) => {
      const detail = { sessionId: SID, bindingId, historyEpoch: 1, key: `fixture:tool:work-${target}` }
      fireEvent(host.querySelector('[data-chat-history-session]')!, new CustomEvent('dsh:chat-reveal', { detail }))
      await settle()
    }
    return { h, count, port, member, mounted, visible, limit, settle, reveal, append, host, navigation }
  }

  it('seeks a virtualized tool and opens only its requested disclosure', async () => {
    const { navigation, member, visible, settle, mounted, limit } = await runningTools('standard', [300], true)
    const viewport = navigation.service.getSnapshot()[0]!
    expect(member(150)).toBeNull()
    await act(async () => {
      const row = await viewport.seek({ sessionId: SID, key: 'fixture:tool:work-150',
        seq: 152, disclosures: ['"tool-detail"'] }, new AbortController().signal)
      expect(row).toBeTruthy()
      expect(row?.dataset.chatDisclosures).toBe(JSON.stringify(['"tool-detail"']))
    })
    await settle()
    visible(150)
    expect(member(150)?.querySelector('[aria-expanded="true"]')).toBeTruthy()
    expect(member(151)?.querySelector('[aria-expanded="false"]')).toBeTruthy()
    expect(mounted()).toBeLessThan(limit)
  })

  it.each([
    { mode: 'standard', sizes: [300] }, { mode: 'detailed', sizes: [300] },
    { mode: 'detailed', sizes: [96, 94, 38, 25, 15, 8, 3] },
  ] as const)('windows a running tool group and reveals unmounted members in $mode mode ($sizes)', async ({ mode, sizes }) => {
    const { h, count, port, member, mounted, visible, limit, settle, reveal } = await runningTools(mode, sizes)
    expect(port.scrollHeight).toBeGreaterThan(port.clientHeight)
    visible(count - 1)
    expect.soft(new Set(h.toolOwners.map(tool => tool.callId)).size).toBeLessThan(limit)
    expect.soft(mounted()).toBeLessThan(limit)
    expect.soft(member(0) === null).toBe(true)
    readerScroll(port, 0)
    await settle()
    visible(0)
    expect.soft(mounted()).toBeLessThan(limit)
    if (sizes.length === 1) expect.soft(member(count - 1) === null).toBe(true)
    const target = 150
    expect.soft(member(target) === null).toBe(true)
    await reveal(target)
    visible(target)
    expect(mounted()).toBeLessThan(limit)
  })

  it('reopens a collapsed running tool group and reveals the same search hit again after scrolling away', async () => {
    const { host, port, member, visible, settle, reveal } = await runningTools('standard', [300])
    fireEvent.click(host.querySelector('[data-process-activity]')!)
    await settle()
    expect(port.hidden).toBe(true)
    await reveal(150)
    visible(150)
    readerScroll(port, 0)
    await settle()
    visible(0)
    expect(member(150) === null).toBe(true)
    await reveal(150)
    visible(150)
  })

  it('restores an expanded detail after its running tool group member leaves the window', async () => {
    const { port, member, visible, settle } = await runningTools('standard', [300], true)
    readerScroll(port, 0)
    await settle()
    visible(0)
    const details = () => member(0)!.querySelector('button')!
    fireEvent.click(details())
    expect(details().getAttribute('aria-expanded')).toBe('true')
    readerScroll(port, port.scrollHeight)
    await settle()
    visible(299)
    expect.soft(member(0) === null).toBe(true)
    readerScroll(port, 0)
    await settle()
    visible(0)
    expect(details().getAttribute('aria-expanded')).toBe('true')
  })

  it('preserves the reading position when a running tool group gains a new tail', async () => {
    const { port, member, settle, append, visible } = await runningTools('standard', [300])
    readerScroll(port, 0)
    await settle()
    visible(0)
    const top = member(0)!.getBoundingClientRect().top
    append()
    await settle()
    visible(0)
    expect(member(0)!.getBoundingClientRect().top).toBe(top)
    expect.soft(member(300) === null).toBe(true)
    readerScroll(port, port.scrollHeight)
    await settle()
    visible(300)
  })

  it.each([
    { initialHeight: 200, closed: true },
    { initialHeight: 600, closed: true },
    { initialHeight: 600, closed: false },
  ])('opens and follows a $initialHeight px process group with closed=$closed', ({ initialHeight, closed }) => {
    const observers = new Set<Observer>()
    class Observer implements ResizeObserver {
      readonly targets = new Set<Element>()
      constructor(readonly callback: ResizeObserverCallback) { observers.add(this) }
      observe(target: Element): void { this.targets.add(target) }
      unobserve(target: Element): void { this.targets.delete(target) }
      disconnect(): void { observers.delete(this) }
    }
    vi.stubGlobal('ResizeObserver', Observer)
    const snapshot = chatSnapshotFixture({ nodes: [user(1, 'inside')] })
    const h = makeHarness({}, {}, snapshot)
    const key = 'observed-process' as GroupKey
    const groups = new ConversationGroupStore<ProcessGroupData>()
    const group: GroupSnapshot<ProcessGroupData> = {
      key, members: [{ kind: 'node', key: snapshot.order[0] as NodeKey }],
      data: { turn: 1, closed, summary: { counts: [], running: undefined, runningDetail: '' } },
    }
    groups.prepareAndInstall({
      entries: [{ kind: 'group', key }],
      groups: { kind: 'replace', snapshots: [group] },
    }, key => snapshot.nodes.get(key))
    h.setGrouped(groups)
    const view = render(<h.ChatView {...h.props} />)
    const header = view.container.querySelector<HTMLButtonElement>('[data-process-activity]')!
    const body = view.container.querySelector<HTMLElement>('[data-step-process-body]')!
    let reads = 0
    let top = 0
    let height = initialHeight
    let animatedTop: number | null = null
    const scrollTo = vi.fn((options: ScrollToOptions) => {
      if (options.behavior === 'smooth') animatedTop = options.top ?? top
      else { animatedTop = null; top = options.top ?? top }
    })
    const finishScroll = (): void => {
      top = animatedTop ?? top
      animatedTop = null
      fireEvent.scroll(body)
      fireEvent(body, new Event('scrollend'))
    }
    Object.defineProperties(body, {
      scrollTop: { get: () => { reads++; return top }, set: (value: number) => { top = value } },
      clientHeight: { get: () => { reads++; return 200 } },
      scrollHeight: { get: () => { reads++; return height } },
      scrollTo: { value: scrollTo },
    })

    fireEvent.click(header)
    expect(reads).toBe(0)
    const observer = [...observers].find(observer => observer.targets.has(body))!
    expect(observer).toBeDefined()
    act(() => { observer.callback([], observer) })
    expect(top).toBe(closed ? 0 : initialHeight - 200)
    expect(body.hasAttribute('data-scroll-up')).toBe(!closed && initialHeight > 200)
    expect(body.hasAttribute('data-scroll-down')).toBe(closed && initialHeight > 200)

    height = 800
    act(() => { observer.callback([], observer) })
    finishScroll()
    expect(top).toBe(closed ? 0 : 600)

    top = 400
    fireEvent.scroll(body)
    expect(body.hasAttribute('data-scroll-up')).toBe(true)
    expect(body.hasAttribute('data-scroll-down')).toBe(true)
    height = 1_000
    act(() => { observer.callback([], observer) })
    expect(top).toBe(400)

    top = 800
    fireEvent.scroll(body)
    height = 1_200
    act(() => { observer.callback([], observer) })
    finishScroll()
    expect(top).toBe(1_000)
    expect(body.hasAttribute('data-scroll-down')).toBe(false)

    height = 1_400
    act(() => { observer.callback([], observer) })
    expect(animatedTop).toBe(1_200)
    const beforeNestedEnd = reads
    fireEvent(body.firstElementChild!, new Event('scrollend', { bubbles: true }))
    expect(reads).toBe(beforeNestedEnd)
    // Find/focus can reposition the body without firing its input handlers.
    top = 900
    animatedTop = null
    const requests = scrollTo.mock.calls.length
    finishScroll()
    expect(animatedTop).toBeNull()
    expect(scrollTo).toHaveBeenCalledTimes(requests)
    height = 1_600
    act(() => { observer.callback([], observer) })
    expect(top).toBe(900)
    expect(scrollTo).toHaveBeenCalledTimes(requests)
    const measured = reads
    fireEvent.click(header)
    expect(reads).toBe(measured)
    expect(observers.has(observer)).toBe(false)

    height = 1_400
    fireEvent.click(header)
    expect(reads).toBe(measured)
    const reopened = [...observers].find(observer => observer.targets.has(body))!
    act(() => { reopened.callback([], reopened) })
    expect(top).toBe(closed ? 0 : 1_200)
    expect(body.hasAttribute('data-scroll-down')).toBe(closed)

    top = 400
    fireEvent.scroll(body)
    act(() => {
      groups.prepareAndInstall({ groups: { kind: 'apply', removes: [], upserts: [{
        ...group, data: { ...group.data, closed: true },
      }] } }, key => snapshot.nodes.get(key))
      groups.publish()
    })
    expect(top).toBe(400)
    expect(observers.has(reopened)).toBe(true)
    height = 1_600
    act(() => { reopened.callback([], reopened) })
    expect(top).toBe(400)
    fireEvent.click(header)
    fireEvent.click(header)
    const historical = [...observers].find(observer => observer.targets.has(body))!
    act(() => { historical.callback([], historical) })
    expect(top).toBe(0)

    top = 300
    fireEvent.scroll(body)
    fireEvent.click(header)
    fireEvent(body, new Event('beforematch'))
    const found = [...observers].find(observer => observer.targets.has(body))!
    act(() => { found.callback([], found) })
    expect(top).toBe(300)
  })

  it('does not recalculate settled group titles when work-details mode changes', () => {
    const snapshot = chatSnapshotFixture({ nodes: Array.from({ length: 41 }, (_, index) => user(index + 1, `member ${index}`)) })
    const h = makeHarness({}, {}, snapshot)
    const groupStore = new ConversationGroupStore<ProcessGroupData>()
    const groups = snapshot.order.map((nodeKey, index): GroupSnapshot<ProcessGroupData> => ({
      key: `settled-${index}` as GroupKey,
      data: {
        turn: 1, closed: index < 40,
        summary: { counts: [], running: index < 40 ? undefined : 'commands', runningDetail: index < 40 ? '' : 'pwd' },
      },
      members: [{ kind: 'node', key: nodeKey as NodeKey }],
    }))
    groupStore.prepareAndInstall({
      entries: groups.map(group => ({ kind: 'group', key: group.key })),
      groups: { kind: 'replace', snapshots: groups },
    }, key => snapshot.nodes.get(key))
    h.setGrouped(groupStore)
    const translate = vi.fn(h.props.t)
    h.props.t = translate
    const view = render(<h.ChatView {...h.props} />)
    const allHeaders = [...view.container.querySelectorAll('[data-process-activity]')]
    const headers = allHeaders.slice(0, 40)
    expect(headers).toHaveLength(40)
    const titles = headers.map(header => header.textContent)

    for (const mode of ['standard', 'detailed', 'compact'] as const) {
      translate.mockClear()
      act(() => { h.setTranscriptView(mode) })
      expect(translate.mock.calls.filter(([key]) => key === 'message.stepProcess.thinking')).toHaveLength(0)
      expect([...view.container.querySelectorAll('[data-process-activity]')]).toEqual(allHeaders)
      expect(headers.map(header => header.textContent)).toEqual(titles)
      const liveLabel = h.props.t('message.stepProcess.commands')
      expect(allHeaders[40]?.textContent).toBe(mode === 'compact' ? liveLabel
        : `${liveLabel}${h.props.t('message.turnProcess.separator')}pwd`)
    }
    const running = groups[40]!
    act(() => {
      groupStore.prepareAndInstall({ groups: { kind: 'apply', removes: [], upserts: [{
        ...running, data: { ...running.data, closed: true },
      }] } }, key => snapshot.nodes.get(key))
      groupStore.publish()
    })
    translate.mockClear()
    act(() => { h.setTranscriptView('standard') })
    expect(translate.mock.calls.filter(([key]) => key.startsWith('message.stepProcess.'))).toHaveLength(0)
  })

  it.each([
    { counts: [], title: '正在分析请求' },
    { counts: [{ kind: 'context', count: 2 }], title: '正在分析请求' },
    { counts: [{ kind: 'read', count: 3 }, { kind: 'search', count: 1 }], title: '已读取文件并搜索代码，正在思考下一步' },
    {
      counts: [{ kind: 'read', count: 3 }, { kind: 'search', count: 2 }, { kind: 'write', count: 1 }, { kind: 'commands', count: 1 }],
      title: '已读取文件，已搜索代码，已写入文件等，正在思考下一步',
    },
  ] as const)('titles a running group without a live tool from its completed work: $title', ({ counts, title }) => {
    const snapshot = chatSnapshotFixture({ nodes: [user(1, 'inside')] })
    const h = makeHarness({}, {}, snapshot)
    const key = 'thinking-process' as GroupKey
    const groups = new ConversationGroupStore<ProcessGroupData>()
    groups.prepareAndInstall({
      entries: [{ kind: 'group', key }],
      groups: { kind: 'replace', snapshots: [{
        key, members: [{ kind: 'node', key: snapshot.order[0] as NodeKey }],
        data: { turn: 1, closed: false, summary: { counts, running: undefined, runningDetail: 'weighing results' } },
      }] },
    }, key => snapshot.nodes.get(key))
    h.setGrouped(groups)
    h.setTranscriptView('compact')
    const view = render(<h.ChatView {...h.props} />)
    const header = view.container.querySelector<HTMLButtonElement>('[data-process-activity]')!
    expect(header.getAttribute('data-process-activity')).toBe('thinking')
    expect(header.textContent).toBe(title)
    act(() => { h.setTranscriptView('standard') })
    expect(header.textContent).toBe(`${title}${h.props.t('message.turnProcess.separator')}weighing results`)
  })

  it('holds the completed-work thinking title for its minimum time when a tool starts', () => {
    vi.useFakeTimers()
    try {
      const snapshot = chatSnapshotFixture({ nodes: [user(1, 'inside')] })
      const h = makeHarness({}, {}, snapshot)
      const key = 'thinking-then-tool' as GroupKey
      const groups = new ConversationGroupStore<ProcessGroupData>()
      const install = (summary: ProcessGroupData['summary']): void => {
        groups.prepareAndInstall({
          entries: [{ kind: 'group', key }],
          groups: { kind: 'replace', snapshots: [{
            key, members: [{ kind: 'node', key: snapshot.order[0] as NodeKey }], data: { turn: 1, closed: false, summary },
          }] },
        }, key => snapshot.nodes.get(key))
        groups.publish()
      }
      install({ counts: [{ kind: 'read', count: 1 }], running: undefined, runningDetail: '' })
      h.setGrouped(groups)
      h.setTranscriptView('compact')
      const view = render(<h.ChatView {...h.props} />)
      const header = view.container.querySelector<HTMLButtonElement>('[data-process-activity]')!
      expect(header.textContent).toBe('已读取文件，正在思考下一步')
      act(() => { install({ counts: [{ kind: 'read', count: 1 }, { kind: 'commands', count: 1 }], running: 'commands', runningDetail: 'pwd' }) })
      expect(header.textContent).toBe('已读取文件，正在思考下一步')
      act(() => { vi.advanceTimersByTime(150) })
      expect(header.textContent).toBe('正在运行命令')
    } finally {
      vi.useRealTimers()
    }
  })

  it('passes independently keyed group parts to business Node renderers', () => {
    const snapshot = chatSnapshotFixture({ nodes: [assistant(1, 'answer')] })
    const h = makeHarness({}, {}, snapshot)
    const nodeKey = snapshot.order.find(key => snapshot.nodes.get(key)?.kind === 'assistant-step') as NodeKey
    const key = 'parts' as GroupKey
    const groupStore = new ConversationGroupStore<ProcessGroupData>()
    groupStore.prepareAndInstall({
      entries: [{ kind: 'group', key }, { kind: 'node', key: nodeKey, groupPart: 'response' }],
      groups: { kind: 'replace', snapshots: [{ key, data: { turn: 1, closed: false, summary: { counts: [], running: undefined, runningDetail: '' } }, members: [{ kind: 'node', key: nodeKey, groupPart: 'reasoning' }] }] },
    }, id => snapshot.nodes.get(id))
    h.setGrouped(groupStore)
    h.setNodeRenderer((slot, owner) => {
      if (slot !== 'conversation.chat.node' || !('node' in owner)) return null
      return <span>{owner.groupPart}</span>
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText('reasoning')).toBeNull()
    fireEvent.click(view.container.querySelector('[data-process-activity]')!)
    expect(view.getByText('reasoning').closest('[data-chat-group-key]')).not.toBeNull()
    expect(view.getByText('response').closest('[data-chat-group-key]')).toBeNull()
    const anchors = [...view.container.querySelectorAll('[data-chat-group-part]')]
      .map(element => element.getAttribute('data-chat-flow-key'))
    expect(new Set(anchors).size).toBe(2)
    expect([...view.container.querySelectorAll('[data-chat-group-part]')]
      .map(element => element.getAttribute('data-chat-node-key'))).toEqual([nodeKey, nodeKey])
  })

  it('rebinds grouped members when registry rebuilding replaces the Node store', () => {
    const snapshot = chatSnapshotFixture({ nodes: [user(1, 'before rebuild')] })
    const h = makeHarness({}, {}, snapshot)
    const key = 'retained-group' as GroupKey
    const members = snapshot.order.map(id => ({ kind: 'node' as const, key: id as NodeKey }))
    const groups = new ConversationGroupStore<ProcessGroupData>()
    groups.prepareAndInstall({
      entries: [{ kind: 'group', key }],
      groups: { kind: 'replace', snapshots: [{ key, data: { turn: 1, closed: false, summary: { counts: [], running: undefined, runningDetail: '' } }, members }] },
    }, id => snapshot.nodes.get(id))
    groups.publish()
    h.setGrouped(groups)
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText('before rebuild')).toBeNull()
    fireEvent.click(view.container.querySelector('[data-process-activity]')!)
    const original = view.getByText('before rebuild').closest('[data-chat-anchor-key]')
    const builder = new ChatSnapshotBuilder()
    const replacement = builder.replace({ nodes: snapshot.nodes.values(), timeline: snapshot.timeline })
    act(() => { h.set({ chat: replacement }) })
    const current = replacement.nodes.get(members[0]!.key) as ChatNode<'user'>
    act(() => {
      builder.apply({
        upserts: [{ ...current, data: { ...current.data, content: [{ type: 'text', text: 'after rebuild' }] } }],
        timeline: snapshot.timeline,
      })
      builder.publish()
    })
    expect(view.queryByText('before rebuild')).toBeNull()
    expect(view.getByText('after rebuild').closest('[data-chat-anchor-key]')).toBe(original)
    expect(groups.groupSource(key).getSnapshot()?.members).toBe(members)
  })

  it('leaves the turn rail unrendered when an unrelated Chat update commits', () => {
    const snapshot = chatSnapshotFixture({
      nodes: [
        userInTurn(1, 'first prompt', 1),
        assistant(2, 'first response', 1),
        userInTurn(4, 'second prompt', 2),
        assistant(5, 'second response', 2),
      ],
      turnEnds: new Map([[1, 3], [2, 6]]),
    })
    const h = makeHarness({}, {}, snapshot)
    // The rail asks for its own accessible name once per render, so counting
    // that key counts renders without reaching into the component.
    let railRenders = 0
    const translate = h.props.t
    const counting = ((key: string, vars?: Record<string, unknown>) => {
      if (key === 'chat.turnNavigation.label') railRenders += 1
      return (translate as (k: string, v?: Record<string, unknown>) => string)(key, vars)
    }) as ChatViewSlotProps['t']
    render(<h.ChatView {...h.props} t={counting} />)
    const afterMount = railRenders
    expect(afterMount).toBeGreaterThan(0)

    act(() => { h.setTranscriptView('compact') })

    expect(railRenders).toBe(afterMount)
  })

  it('projects loaded turns into prompt and response navigation previews', async () => {
    const snapshot = chatSnapshotFixture({
      nodes: [
        userInTurn(1, 'first prompt', 1),
        assistant(2, 'first response', 1),
        userInTurn(4, 'second prompt', 2),
        assistant(5, 'second response', 2),
      ],
      turnEnds: new Map([[1, 3], [2, 6]]),
    })
    expect(snapshot.navigation.items()).toEqual([
      { turn: 1, anchorKey: 'fixture:user:1', prompt: 'first prompt', response: 'first response' },
      { turn: 2, anchorKey: 'fixture:user:4', prompt: 'second prompt', response: 'second response' },
    ])
    const h = makeHarness({}, {}, snapshot)
    const view = render(<h.ChatView {...h.props} />)
    const navigation = view.getByRole('navigation', { name: '轮次导航' })
    const first = await view.findByRole('button', { name: '跳转到第 1 轮' })
    expect(within(navigation).getAllByRole('button').map(mark => mark.getAttribute('aria-label'))).toEqual([
      '跳转到第 1 轮', '跳转到第 2 轮',
    ])
    const second = view.getByRole('button', { name: '跳转到第 2 轮' })
    expect(second.getAttribute('aria-current')).toBe('true')
    fireEvent.focus(first)
    const preview = view.getByRole('tooltip')
    expect(preview.textContent).toContain('first prompt')
    expect(preview.textContent).toContain('first response')
  })

  it('returns focus to the transcript only when the focused rail becomes hidden', async () => {
    const h = makeHarness({ nodes: [userInTurn(1, 'first prompt', 1), userInTurn(2, 'second prompt', 2)] })
    const view = render(<h.ChatView {...h.props} />)
    const rail = view.getByRole('navigation')
    const mark = await view.findByRole('button', { name: '跳转到第 1 轮' })
    act(() => { mark.focus(); mark.blur() })
    expect(document.activeElement).toBe(document.body)

    act(() => {
      mark.focus()
      rail.style.display = 'none'
      mark.blur()
    })
    expect(document.activeElement?.contains(view.getByText('second prompt'))).toBe(true)
    expect(document.activeElement).not.toBe(document.body)
  })

  it.each([
    { history: 'one complete turn', turns: [1], hasMore: false, outline: undefined },
    { history: 'one turn spanning pages', turns: [1], hasMore: true, outline: [1] },
    { history: 'two loaded turns', turns: [1, 2], hasMore: false, outline: undefined },
    { history: 'one loaded turn without an outline', turns: [2], hasMore: true, outline: undefined },
    { history: 'an older turn in the outline', turns: [2], hasMore: true, outline: [1, 2] },
  ])('navigates to the edges and follows the live tail through the mounted turn target: $history', ({ turns, hasMore, outline }) => {
    const nodes = turns.flatMap(turn => [userInTurn(2 * turn, `prompt ${turn}`, turn), assistant(2 * turn + 1, 'answer', turn)])
    const h = makeHarness({ nodes }, { hasMore })
    h.setOutline(outline?.map(turn => ({ turn, seq: 2 * turn, prompt: `prompt ${turn}`, response: 'answer' })))
    const targets = turnTargetRegistry()
    const view = render(<h.ChatView {...h.props} registerTurnTarget={targets.register} />)
    const target = [...targets.targets][0]
    expect(target).toBeDefined()
    if (target === undefined) return
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement!
    const metrics = installScrollMetrics(scroller, 1_500, 300)
    for (const turn of turns) {
      const row = scroller.querySelector(`[data-chat-flow-key="fixture:user:${2 * turn}"]`)!
      const top = (turn - 1) * 200 + 24 // Prompt positions include the rail jump's top inset.
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, top - scroller.scrollTop, 400, 60))
    }
    readerScroll(scroller, 600)
    if (turns[0] === 1) {
      act(() => { target.navigate('first') })
      expect(scroller.scrollTop).toBe(0)
    }
    act(() => { target.navigate('last') })
    expect(scroller.scrollTop).toBe(1_200)
    expect(view.container.querySelector('[data-chat-following-tail]')).not.toBeNull()
    metrics.setHeight(1_800)
    act(() => { h.setSession({ running: true }) })
    expect(scroller.scrollTop).toBe(1_500)
  })

  it('routes each mounted view turn target command to its own view and disposes it on unmount', () => {
    const navigation = createChatNavigation()
    const bindingId = 'turn-view-commands' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    const outlined = makeHarness({ nodes: [userInTurn(8, 'third prompt', 3), assistant(9, 'third answer', 3)] }, {
      hasMore: true, historyEpoch: 1,
    })
    outlined.setHistory({ firstSeq: 8, reconciliation: 1, historyEpoch: 1, bindingId })
    outlined.setOutline([
      { turn: 1, seq: 0, prompt: 'first prompt', response: '' },
      { turn: 2, seq: 4, prompt: 'second prompt', response: 'second answer' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third answer' },
    ])
    const other = makeHarness({ nodes: [userInTurn(8, 'other prompt', 3), assistant(9, 'other answer', 3)] }, {
      historyEpoch: 1,
    })
    other.setHistory({ firstSeq: 8, reconciliation: 1, historyEpoch: 1, bindingId })
    const targets = turnTargetRegistry()
    const first = render(<outlined.ChatView {...outlined.props} registerChatViewport={navigation.register}
      registerTurnTarget={targets.register} />)
    const second = render(<other.ChatView {...other.props} occurrence="embedded"
      registerChatViewport={navigation.register} registerTurnTarget={targets.register} />)
    expect(navigation.service.getSnapshot()).toHaveLength(2)
    const registered = [...targets.targets]
    const firstTarget = registered.find(target => first.container.contains(target.element))
    const secondTarget = registered.find(target => second.container.contains(target.element))
    expect(registered).toHaveLength(2)
    expect(firstTarget?.occurrence).toBe('main')
    expect(secondTarget?.occurrence).toBe('embedded')
    expect(firstTarget).toBeDefined()
    expect(secondTarget).toBeDefined()
    if (firstTarget === undefined || secondTarget === undefined) return

    act(() => { firstTarget.navigate('first') })
    expect(outlined.loadThrough).toHaveBeenCalledWith(0)
    expect(other.loadThrough).not.toHaveBeenCalled()
    first.unmount()
    expect([...targets.targets]).toEqual([secondTarget])
    expect(navigation.service.getSnapshot()).toHaveLength(1)
    second.unmount()
    expect([...targets.targets]).toEqual([])
    expect(navigation.service.getSnapshot()).toEqual([])
  })

  it('keeps same-Session turn targets independent for edge jumps and unmount', () => {
    const nodes = [
      userInTurn(1, 'first prompt', 1), assistant(2, 'first answer', 1),
      userInTurn(3, 'second prompt', 2), assistant(4, 'second answer', 2),
    ]
    const h = makeHarness({ nodes }, { historyEpoch: 1 })
    const bindingId = 'turn-view-edges' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    h.setHistory({ firstSeq: 1, reconciliation: 1, historyEpoch: 1, bindingId })
    const navigation = createChatNavigation()
    const targets = turnTargetRegistry()
    let firstSaved: ReturnType<ChatViewSlotProps['chatScroll']['read']> = null
    let secondSaved: ReturnType<ChatViewSlotProps['chatScroll']['read']> = null
    const firstMemory: ChatViewSlotProps['chatScroll'] = {
      save: (position) => { firstSaved = position },
      read: () => firstSaved,
    }
    const secondMemory: ChatViewSlotProps['chatScroll'] = {
      save: (position) => { secondSaved = position },
      read: () => secondSaved,
    }
    const first = render(<h.ChatView {...h.props} chatScroll={firstMemory}
      registerChatViewport={navigation.register} registerTurnTarget={targets.register} />)
    const second = render(<h.ChatView {...h.props} chatScroll={secondMemory} occurrence="embedded"
      registerChatViewport={navigation.register} registerTurnTarget={targets.register} />)
    const mainTarget = [...targets.targets].find(target => target.occurrence === 'main')
    const embeddedTarget = [...targets.targets].find(target => target.occurrence === 'embedded')
    expect([...targets.targets]).toHaveLength(2)
    expect(navigation.service.getSnapshot()).toHaveLength(2)
    expect(mainTarget).toBeDefined()
    expect(embeddedTarget).toBeDefined()
    if (mainTarget === undefined || embeddedTarget === undefined) return
    expect(first.container.contains(mainTarget.element)).toBe(true)
    expect(second.container.contains(embeddedTarget.element)).toBe(true)
    const firstScroller = first.container.querySelector<HTMLElement>('[data-chat-flow]')!.parentElement!
    const secondScroller = second.container.querySelector<HTMLElement>('[data-chat-flow]')!.parentElement!
    installScrollMetrics(firstScroller, 1_500, 300)
    installScrollMetrics(secondScroller, 1_500, 300)
    readerScroll(firstScroller, 600)
    readerScroll(secondScroller, 600)
    expect(firstScroller.scrollTop).toBe(600)
    expect(secondScroller.scrollTop).toBe(600)

    act(() => { mainTarget.jumpToEdge('start') })
    expect(firstScroller.scrollTop).toBe(0)
    expect(secondScroller.scrollTop).toBe(600)

    act(() => { embeddedTarget.jumpToEdge('end') })
    expect(secondScroller.scrollTop).toBe(1_200)
    expect(second.container.querySelector('[data-chat-following-tail]')).not.toBeNull()
    expect(firstScroller.scrollTop).toBe(0)
    first.unmount()
    expect([...targets.targets]).toEqual([embeddedTarget])
    expect(navigation.service.getSnapshot()).toHaveLength(1)
    second.unmount()
    expect([...targets.targets]).toEqual([])
    expect(navigation.service.getSnapshot()).toEqual([])
  })

  it('jumps to a turn anchor and reflows stable marks after an older page arrives', async () => {
    const later = [
      userInTurn(4, 'second prompt', 2), assistant(5, 'second response', 2),
      userInTurn(7, 'third prompt', 3), assistant(8, 'third response', 3),
    ]
    const h = makeHarness({ nodes: later }, { hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    const second = await view.findByRole('button', { name: '跳转到第 2 轮' })

    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    metrics.setLayout(1_000, 700)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 300 } as DOMRect)
    const secondRow = view.container.querySelector('[data-chat-flow-key="fixture:user:4"]') as HTMLElement
    vi.spyOn(secondRow, 'getBoundingClientRect').mockReturnValue({ top: -500, bottom: -440 } as DOMRect)
    fireEvent.click(second)
    expect(scroller.scrollTop).toBe(176)
    expect(second.getAttribute('aria-current')).toBe('true')

    act(() => {
      h.setChat({
        nodes: [userInTurn(1, 'first prompt', 1), assistant(2, 'first response', 1), ...later],
        turnTimings: new Map([[1, { startTime: 1_000 }], [2, { startTime: 4_000 }], [3, { startTime: 7_000 }]]),
      })
    })
    const movedSecond = view.getByRole('button', { name: '跳转到第 2 轮' })
    expect(movedSecond).toBe(second)
    expect(within(view.getByRole('navigation')).getAllByRole('button').map(mark => mark.getAttribute('aria-label'))).toEqual([
      '跳转到第 1 轮', '跳转到第 2 轮', '跳转到第 3 轮',
    ])
  })

  it('extends the rail with unloaded outline turns, pages on click, and falls back when nothing lands', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const h = makeHarness({ nodes: later }, { hasMore: true })
    h.setOutline([
      { turn: 1, seq: 0, prompt: 'first prompt from outline', response: 'first answer from outline' },
      { turn: 2, seq: 4, prompt: 'second prompt from outline', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    const first = await view.findByRole('button', { name: '加载并跳转到第 1 轮' })
    view.getByRole('button', { name: '加载并跳转到第 2 轮' })
    const third = view.getByRole('button', { name: '跳转到第 3 轮' })
    expect(third.getAttribute('aria-current')).toBe('true')
    fireEvent.focus(first)
    // An unloaded turn previews both sides from the outline.
    expect(view.getByRole('tooltip').textContent).toContain('first prompt from outline')
    expect(view.getByRole('tooltip').textContent).toContain('first answer from outline')

    fireEvent.click(first)
    expect(h.loadThrough).toHaveBeenCalledWith(0)
    expect(first.getAttribute('aria-busy')).toBe('true')

    // The fake loader never delivers rows: settlement repages once for the
    // unmoved head, then lands on the nearest rendered turn and un-busies.
    await waitFor(() => { expect(first.getAttribute('aria-busy')).toBeNull() })
    expect(h.loadThrough.mock.calls).toEqual([[0], [0]])
    expect(view.getByRole('button', { name: '跳转到第 3 轮' }).getAttribute('aria-current')).toBe('true')
  })


  it('reaches an unloaded Turn through the exact window reader without paging', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const readWindow = vi.fn<NonNullable<ChatViewSlotProps['readWindow']>>(async seq => ({
      entries: [{ type: 'event', event: { type: 'turn/start', seq: SessionSeq(seq), time: 1, data: { turn: 1 } } }],
      startSeq: seq, endSeq: seq + 1, historyVersion: 'v1', authority: {
        generation: 1, historyVersion: 'v1', address: { kind: 'session', sessionId: SID }, binding: { browser: true },
      },
    }))
    const h = makeHarness({ nodes: later, readWindow }, { hasMore: true })
    h.setOutline([
      { turn: 1, seq: 0, prompt: 'first prompt', response: 'first answer' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    const first = await view.findByRole('button', { name: '加载并跳转到第 1 轮' })
    fireEvent.click(first)
    // The exact reader is asked for the Turn's own anchor, and history is never paged.
    expect(readWindow).toHaveBeenCalledWith(0)
    expect(h.loadThrough).not.toHaveBeenCalled()
  })

  it('falls back to paging when the exact reader misses', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const readWindow = vi.fn(async () => undefined)
    const h = makeHarness({ nodes: later, readWindow }, { hasMore: true })
    h.setOutline([
      { turn: 1, seq: 0, prompt: 'first prompt', response: 'first answer' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    const first = await view.findByRole('button', { name: '加载并跳转到第 1 轮' })
    fireEvent.click(first)
    expect(readWindow).toHaveBeenCalledWith(0)
    await vi.waitFor(() => { expect(h.loadThrough).toHaveBeenCalledWith(0) })
  })

  it('uses a known turn landing without hit testing or consuming rail scroll as transcript input', async () => {
    const original = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint')
    const hitTest = vi.fn((): Element[] => [])
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: hitTest })
    try {
      const h = makeHarness({ nodes: [
        userInTurn(1, 'first', 1), assistant(2, 'first answer', 1),
        userInTurn(4, 'second', 2), assistant(5, 'second answer', 2),
      ] })
      const view = render(<h.ChatView {...h.props} />)
      const first = await view.findByRole('button', { name: '跳转到第 1 轮' })
      const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
      installScrollMetrics(scroller, 1_500, 300)
      const row = view.container.querySelector('[data-chat-anchor-key="fixture:user:1"]') as HTMLElement
      vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 300))
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 100 - scroller.scrollTop, 800, 40))
      readerScroll(scroller, 600)
      scroller.scrollTop = 500
      fireEvent.scroll(scroller)
      hitTest.mockClear()

      fireEvent.click(first)
      fireEvent.scroll(scroller)
      fireEvent(scroller, new Event('scrollend'))
      const rail = view.getByRole('navigation').firstElementChild as HTMLElement
      fireEvent.scroll(rail)
      fireEvent(rail, new Event('scrollend', { bubbles: true }))

      expect(scroller.scrollTop).toBe(76)
      expect(first.getAttribute('aria-current')).toBe('true')
      expect(hitTest).not.toHaveBeenCalled()
    } finally {
      if (original === undefined) Reflect.deleteProperty(document, 'elementsFromPoint')
      else Object.defineProperty(document, 'elementsFromPoint', original)
    }
  })

  it('a jump from the pinned tail releases bottom ownership so the follow snap cannot cancel it', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const h = makeHarness({ nodes: later }, { hasMore: true })
    h.setOutline([
      { turn: 1, seq: 0, prompt: 'first prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: '' },
    ])
    let releaseJump: (() => void) | undefined
    h.loadThrough.mockImplementation(() => new Promise<void>((resolve) => { releaseJump = resolve }))
    const view = render(<h.ChatView {...h.props} />)
    // Pinned to the tail on open: the back-to-bottom control is absent.
    expect(view.queryByRole('button', { name: '回到底部' })).toBeNull()

    const first = await view.findByRole('button', { name: '加载并跳转到第 1 轮' })
    fireEvent.click(first)
    // The click itself leaves the tail...
    expect(view.getByRole('button', { name: '回到底部' })).toBeTruthy()
    // ...so a non-reader scroll delivery at the floor (the first prepend's
    // compensation fires one) no longer snaps to the tail and cancel the jump.
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLElement
    fireEvent.scroll(scroller)
    expect(first.getAttribute('aria-busy')).toBe('true')
    await act(async () => { releaseJump?.() })
  })

  it('keeps the history start marker across remounts from the Session fact', () => {
    const h = makeHarness({ nodes: [user(1, 'prompt'), assistant(2, 'answer')] }, {
      hasMore: false, historyWasPartial: true,
    })
    const first = render(<h.ChatView {...h.props} />)
    expect(first.getByRole('button', { name: '已到会话开头' }).hasAttribute('disabled')).toBe(true)
    first.unmount()
    const second = render(<h.ChatView {...h.props} />)
    expect(second.getByRole('button', { name: '已到会话开头' }).hasAttribute('disabled')).toBe(true)
    act(() => { h.setSession({ historyWasPartial: false }) })
    expect(second.queryByRole('button', { name: '已到会话开头' })).toBeNull()
  })

  it('holds a jump issued while a plain pull owns the pager and resumes it when the pull settles', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const h = makeHarness({ nodes: later }, { hasMore: true, loadingOlder: true })
    h.setOutline([
      { turn: 1, seq: 0, prompt: 'first prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: '' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    const first = await view.findByRole('button', { name: '加载并跳转到第 1 轮' })
    fireEvent.click(first)
    // The session-side guard refuses the busy-pager jump instantly, yet the
    // mark stays busy instead of degrading to the nearest loaded turn.
    await act(async () => {})
    expect(h.loadThrough.mock.calls).toEqual([[0]])
    expect(first.getAttribute('aria-busy')).toBe('true')

    // The plain pull settles: the flip re-settles the jump, which repages.
    act(() => { h.setSession({ loadingOlder: false }) })
    await waitFor(() => { expect(first.getAttribute('aria-busy')).toBeNull() })
    expect(h.loadThrough.mock.calls).toEqual([[0], [0]])
  })

  it('scrolls the fixed-pitch rail inside its frame with gradient fades at the scrollable ends', async () => {
    const h = makeHarness(
      { nodes: [userInTurn(8, 'latest prompt', 60), assistant(9, 'latest response', 60)] },
      { hasMore: true },
    )
    h.setOutline(Array.from({ length: 60 }, (_, index) => ({
      turn: index + 1,
      seq: index * 4,
      prompt: `p${String(index + 1)}`,
      response: '',
    })))
    const view = render(<h.ChatView {...h.props} />)
    const nav = view.getByRole('navigation', { name: '轮次导航' })
    const scroller = nav.querySelector('[class*="scroller"]') as HTMLElement
    const latest = await within(nav).findByRole('button', { name: '跳转到第 60 轮' })
    expect(scroller.scrollTop).toBe(302)
    expect(within(nav).getAllByRole('button').length).toBeLessThan(60)
    expect(latest.getAttribute('aria-current')).toBe('true')
    scroller.scrollTop = 0
    fireEvent.scroll(scroller)
    expect(scroller.className).toContain('fadeBottom')
    expect(scroller.className).not.toContain('fadeTop')

    scroller.scrollTop = 150
    fireEvent.scroll(scroller)
    expect(scroller.className).toContain('fadeTop')
    expect(scroller.className).toContain('fadeBottom')
    fireEvent.pointerMove(within(nav).getByRole('button', { name: '加载并跳转到第 25 轮' }))
    expect(view.getByRole('tooltip').textContent).toContain('p25')
  })

  it('lands a jump on its turn once the paged rows commit', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const h = makeHarness({ nodes: later }, { hasMore: true })
    h.setOutline([
      { turn: 1, seq: 0, prompt: 'first prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: '' },
    ])
    let releaseJump: (() => void) | undefined
    h.loadThrough.mockImplementation(() => new Promise<void>((resolve) => { releaseJump = resolve }))
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    installScrollMetrics(scroller, 1_000, 300)
    scroller.scrollTop = 700
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.chatAnchorKey === 'fixture:user:0') {
        const top = 100 - scroller.scrollTop
        return { top, bottom: top + 40 } as DOMRect
      }
      return { top: 0, bottom: 300 } as DOMRect
    })

    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 1 轮' }))
    expect(h.loadThrough).toHaveBeenCalledWith(0)

    // The paged window commits: turn 1's rows and rail item enter the snapshot.
    act(() => {
      h.setChat({
        nodes: [userInTurn(0, 'first prompt', 1), assistant(1, 'first response', 1), ...later],
        turnTimings: new Map([[1, { startTime: 1_000 }], [3, { startTime: 8_000 }]]),
      })
    })
    const first = view.getByRole('button', { name: '跳转到第 1 轮' })
    expect(first.getAttribute('aria-current')).toBe('true')
    expect(scroller.scrollTop).toBe(76)
    // The mark stays busy until the jump settles: the loader's completion
    // runs the final landing correction after the load-earlier button leaves.
    expect(first.getAttribute('aria-busy')).toBe('true')
    await act(async () => { releaseJump?.() })
    await waitFor(() => { expect(first.getAttribute('aria-busy')).toBeNull() })
    expect(first.getAttribute('aria-current')).toBe('true')
    expect(scroller.scrollTop).toBe(76)
  })

  it('hands a windowless tool result to the Tool seat with an empty tool name', () => {
    const h = makeHarness({
      nodes: [{ ...toolResult(3, 'w1', ''), call: null, args: PartialArguments.EMPTY }],
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByTestId('tool-seat-w1')).toBeTruthy()
    expect(h.toolOwners[0]).toMatchObject({ callId: 'w1', toolName: '' })
  })

  it('prepend keeps the reader\'s latest pending-request scroll position anchored', async () => {
    const h = makeHarness(
      { nodes: [user(9, 'first visible'), user(10, 'next visible')] },
      { hasMore: true },
    )
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const first = view.container.querySelector('[data-chat-flow-key="fixture:user:9"]') as HTMLDivElement
    const next = view.container.querySelector('[data-chat-flow-key="fixture:user:10"]') as HTMLDivElement
    let firstTop = 100
    let nextTop = 300
    vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 0, bottom: 200 } as DOMRect),
    )
    vi.spyOn(first, 'getBoundingClientRect').mockImplementation(
      () => ({ top: firstTop, bottom: firstTop + 40 } as DOMRect),
    )
    vi.spyOn(next, 'getBoundingClientRect').mockImplementation(
      () => ({ top: nextTop, bottom: nextTop + 40 } as DOMRect),
    )
    Object.defineProperty(scroller, 'scrollHeight', { value: 800, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 200, writable: true })
    readerScroll(scroller, 50)
    fireEvent.click(view.getByText('加载更早'))
    await historyFrame()
    // The reader moves after the request starts; this, not the click-time
    // row, is the intent the arriving page must preserve.
    firstTop = -200
    nextTop = 60
    readerScroll(scroller, 90)
    act(() => { h.prepareOlder(() => {
      Object.defineProperty(scroller, 'scrollHeight', { value: 1300, writable: true })
      nextTop = 560
      h.set({ nodes: [assistant(2, 'older'), user(9, 'first visible'), user(10, 'next visible')] })
    }) })
    await historyFrame()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(scroller.scrollTop).toBe(590) // latest 90 + the anchored row's 500px prepend shift
  })

  it.each([
    { mode: 'compact', anchor: 'group' }, { mode: 'standard', anchor: 'group' },
    { mode: 'detailed', anchor: 'group' },
    { mode: 'compact', anchor: 'node' }, { mode: 'standard', anchor: 'node' }, { mode: 'detailed', anchor: 'node' },
  ] as const)(
    'keeps the first visible item in place when paging inserts a steering boundary ($mode, $anchor)', async ({ mode, anchor }) => {
      const tool = (seq: number, id: string) => ({ ...toolResult(seq, id), turn: 1 })
      const initial = { nodes: [tool(4, 'retained'), assistant(6, 'answer', 1, 2)], turnEnds: new Map([[1, 7]]) }
      let source = chatSnapshotFixture(initial)
      const builder = new ChatSnapshotBuilder()
      const state = new ProcessState()
      const groups = new ConversationGroupStore<ProcessGroupData>()
      const h = makeHarness({ chat: installGroupedSnapshot(builder, state, groups, source), hasMore: true })
      h.setGrouped(groups)
      h.setTranscriptView(mode)
      const view = render(<h.ChatView {...h.props} />)
      const control = turnProcessControl(view.container)!
      const controlSeat = control.closest<HTMLElement>('[data-chat-flow-key]')!
      fireEvent.click(control)
      const group = view.container.querySelector<HTMLElement>('[data-chat-group-key]')!
      const header = group.querySelector<HTMLButtonElement>('[data-process-activity]')!
      if (anchor === 'node') fireEvent.click(header)
      const body = group.querySelector<HTMLElement>('[data-step-process-body]')!
      const old = view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:tool:retained"]')!
      const pinned = anchor === 'group' ? group : old
      const expectedTop = anchor === 'group' ? 30 : 60
      const expectedScroll = anchor === 'group' ? 200 : 300
      const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement!
      installScrollMetrics(scroller, 1500, 400)
      let paged = false
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this === scroller) return new DOMRect(0, 0, 500, 400)
        const top = this === old ? 60 + (paged ? 300 : 0)
          : this === body ? 60 + (paged ? 200 : 0)
            : this === group ? 30 + (paged ? 200 : 0) : 0
        return new DOMRect(0, top - scroller.scrollTop, 500, 24)
      })
      Object.defineProperties(body, {
        clientHeight: { get: () => paged ? 200 : 100 },
        scrollHeight: { get: () => paged ? 200 : 100 },
      })
      fireEvent.click(view.getByText('加载更早'))
      expect(pinned.closest('[hidden]')).toBeNull()
      expect(pinned.hasAttribute('data-chat-paging-anchor')).toBe(true)
      expect(controlSeat.hasAttribute('data-chat-paging-anchor')).toBe(false)
      expect(group.hasAttribute('data-chat-paging-anchor')).toBe(anchor !== 'node')
      await historyFrame()
      act(() => { h.prepareOlder(() => {
        paged = true
        source = chatSnapshotFixture({ ...initial, nodes: [
          tool(1, 'earlier'), steering(2, 'historical direction', 1), tool(3, 'before-retained'), ...initial.nodes,
        ] }, source)
        h.set({ chat: installGroupedSnapshot(builder, state, groups, source) })
        h.setGrouped(groups)
      }) })
      await historyFrame()
      expect(h.consumeOlder).toHaveBeenCalledOnce()

      expect(pinned.getBoundingClientRect().top).toBe(expectedTop)
      expect(scroller.scrollTop).toBe(expectedScroll)
      expect(view.container.querySelector('[data-chat-node-key="fixture:tool:retained"]')).toBe(old)
      if (anchor === 'node') expect(old.closest('[data-chat-group-key]')).toBe(group)
      else expect(old).toBeNull()
      expect(control.disabled).toBe(true)
      expect(group.hasAttribute('hidden')).toBe(false)
      expect(header.getAttribute('aria-expanded')).toBe(String(anchor === 'node'))
      expect(view.container.querySelector('[data-chat-flow-kind="steering"]')?.closest('[data-chat-group-key]')).toBeNull()
      expect(h.chatScroll.read()?.anchorKey).toBe(pinned.dataset.chatAnchorKey)
      if (anchor === 'group') fireEvent.click(header)
      expect([...group.querySelectorAll('[data-chat-node-key]')].map(row => row.getAttribute('data-chat-node-key')))
        .toEqual(['fixture:tool:before-retained', 'fixture:tool:retained'])
    },
  )

  it.each([
    { mode: 'compact', hasProcess: false, hasSteering: false },
    { mode: 'standard', hasProcess: false, hasSteering: false },
    { mode: 'detailed', hasProcess: false, hasSteering: false },
    { mode: 'compact', hasProcess: true, hasSteering: false },
    { mode: 'standard', hasProcess: true, hasSteering: false },
    { mode: 'detailed', hasProcess: true, hasSteering: false },
    { mode: 'compact', hasProcess: false, hasSteering: true },
    { mode: 'standard', hasProcess: false, hasSteering: true },
    { mode: 'detailed', hasProcess: false, hasSteering: true },
  ] as const)('keeps the loaded message anchored when paging exposes steering inside a closed Turn ($mode, process=$hasProcess, steer=$hasSteering)', async ({ mode, hasProcess, hasSteering }) => {
    const tool = (seq: number, id: string) => ({ ...toolResult(seq, id), turn: 1 })
    const initial = {
      nodes: [
        ...hasProcess ? [tool(4, 'loaded-work')] : [],
        ...hasSteering ? [steering(5, 'retained direction', 1)] : [],
        assistant(6, 'retained answer', 1, 2),
        userInTurn(9, 'next question', 2), assistant(10, 'next answer', 2),
        userInTurn(13, 'last question', 3), assistant(14, 'last answer', 3),
      ],
      turnEnds: new Map([[1, 7], [2, 11], [3, 15]]),
    }
    let source = chatSnapshotFixture(initial)
    const builder = new ChatSnapshotBuilder()
    const state = new ProcessState()
    const groups = new ConversationGroupStore<ProcessGroupData>()
    const h = makeHarness({ chat: installGroupedSnapshot(builder, state, groups, source), hasMore: true })
    h.setGrouped(groups)
    h.setTranscriptView(mode)
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement!
    const column = scroller.querySelector<HTMLElement>('[data-chat-flow]')!
    const answer = view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:assistant:6"]')!
    const first = hasSteering ? view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:steering:5"]')! : answer
    const control = view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:turn-process:1"]')!
    // jsdom has no layout; positions follow the actual committed row order and hidden state.
    const visibleRows = () => [...column.children].filter((element): element is HTMLElement =>
      element instanceof HTMLElement && element.hasAttribute('data-chat-flow-key')
      && !element.hasAttribute('hidden') && !element.matches(':empty'))
    Object.defineProperties(scroller, {
      clientHeight: { value: 200 },
      scrollHeight: { get: () => 40 + visibleRows().length * 40 },
    })
    scroller.scrollTop = 0
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === scroller) return new DOMRect(0, 0, 500, 200)
      const index = visibleRows().indexOf(this)
      return new DOMRect(0, 40 + index * 40 - scroller.scrollTop, 500, index < 0 ? 0 : 40)
    })
    const top = first.getBoundingClientRect().top
    if (hasSteering) expect(visibleRows().indexOf(first)).toBeLessThan(visibleRows().indexOf(control))
    expect(control.hasAttribute('data-chat-paging-anchor')).toBe(false)
    fireEvent.click(view.getByText('加载更早'))

    await historyFrame()
    act(() => { h.prepareOlder(() => {
      source = chatSnapshotFixture({ ...initial, nodes: [
        tool(1, 'earlier-work'), steering(2, 'earlier direction', 1), tool(3, 'following-work'), ...initial.nodes,
      ] }, source)
      h.set({ chat: installGroupedSnapshot(builder, state, groups, source) })
      h.setGrouped(groups)
    }) })
    await historyFrame()
    expect(h.consumeOlder).toHaveBeenCalledOnce()

    const steer = view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:steering:2"]')!
    const rows = visibleRows()
    expect(rows.indexOf(control)).toBeLessThan(rows.indexOf(steer))
    expect(rows.indexOf(steer)).toBeLessThan(rows.indexOf(answer))
    expect(first.getBoundingClientRect().top).toBe(top)
    expect(scroller.scrollTop).toBe(hasSteering ? 160 : 120)
    expect([...column.querySelectorAll('[data-chat-group-key]')].every(group => !group.hasAttribute('hidden'))).toBe(true)
    expect(h.chatScroll.read()?.anchorKey).toBe(first.dataset.chatAnchorKey)
    expect(first.isConnected).toBe(true)
    expect(view.container.querySelector('[data-chat-node-key="fixture:assistant:6"]')).toBe(answer)
  })

  it('bounds no-anchor hit testing before using the mounted-row fallback', () => {
    const originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint')
    const hitTest = vi.fn((): Element[] => [])
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: hitTest,
    })
    try {
      const h = makeHarness({ nodes: [user(1, 'visible row')] })
      const view = render(<h.ChatView {...h.props} />)
      const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
      const anchor = view.container.querySelector('[data-chat-anchor-key="fixture:user:1"]') as HTMLElement
      installScrollMetrics(scroller, 4_000, 2_000)
      vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
        top: 0, bottom: 2_000, left: 0, right: 1_000,
      } as DOMRect)
      vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({
        top: 100, bottom: 140, left: 0, right: 1_000,
      } as DOMRect)

      readerScroll(scroller, 100)

      expect(hitTest).toHaveBeenCalledTimes(1)
      expect(h.chatScroll.read()?.anchorKey).toBe('fixture:user:1')
    } finally {
      if (originalHitTest !== undefined) {
        Object.defineProperty(document, 'elementsFromPoint', originalHitTest)
      } else {
        Reflect.deleteProperty(document, 'elementsFromPoint')
      }
    }
  })

  it('anchors the first transcript row for a prepared page consumed at the top without reading hit tests', async () => {
    const originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint')
    const nodes = Array.from({ length: 16 }, (_, index) => user(20 + index, `row ${String(index)}`))
    const h = makeHarness(
      { nodes },
      { hasMore: true },
    )
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const rows = [...view.container.querySelectorAll<HTMLElement>('[data-chat-flow-key]')]
    let prepended = false
    let rowRectCalls = 0
    vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 0, bottom: 200 } as DOMRect),
    )
    rows.forEach((row, index) => {
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => {
        rowRectCalls += 1
        const shift = prepended ? (index === 8 ? 400 : 500) : 0
        const top = 20 + index * 60 + shift - scroller.scrollTop
        return { top, bottom: top + 40 } as DOMRect
      })
    })
    Object.defineProperty(scroller, 'scrollHeight', { value: 800, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 200, writable: true })
    readerScroll(scroller, 0)

    const hitTest = vi.fn((_x: number, _y: number): Element[] => [])
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: hitTest,
    })
    try {
      rowRectCalls = 0
      fireEvent.click(view.getByText('加载更早'))
      expect(hitTest).not.toHaveBeenCalled()
      expect(rowRectCalls).toBe(0)
      await historyFrame()
      act(() => { h.prepareOlder(() => {
        expect(hitTest).not.toHaveBeenCalled()
        expect(rowRectCalls).toBe(1)
        Object.defineProperty(scroller, 'scrollHeight', { value: 1_300, writable: true })
        prepended = true
        h.setChat({ nodes: [assistant(2, 'older'), ...nodes] })
      }) })
      await historyFrame()
      expect(h.consumeOlder).toHaveBeenCalledOnce()
      expect(scroller.scrollTop).toBe(500)
      expect(rows[0]!.getBoundingClientRect().top).toBe(20)
      expect(h.chatScroll.read()?.anchorKey).toBe('fixture:user:20')
    } finally {
      if (originalHitTest !== undefined) {
        Object.defineProperty(document, 'elementsFromPoint', originalHitTest)
      } else {
        Reflect.deleteProperty(document, 'elementsFromPoint')
      }
    }
  })

  it('renders the fixture main line as independently keyed business nodes', () => {
    const h = makeHarness({
      nodes: [user(1, 'do the thing'), assistant(2, 'running tools'), toolResult(3, 'a'), toolResult(4, 'b')],
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('do the thing')).toBeTruthy()
    expect(view.getByText('running tools')).toBeTruthy()
    expect(view.getByTestId('tool-seat-a').textContent).toBe('bash:a')
    expect(view.getByTestId('tool-seat-b').textContent).toBe('bash:b')
    expect([...view.container.querySelectorAll('[data-chat-flow-key]')].map(row => ({
      key: row.getAttribute('data-chat-flow-key'),
      kind: row.getAttribute('data-chat-flow-kind'),
    }))).toEqual([
      { key: 'fixture:user:1', kind: 'user' },
      { key: 'fixture:turn-process:1', kind: 'turn-process' },
      { key: 'fixture:assistant:2', kind: 'assistant-step' },
      { key: 'fixture:tool:a', kind: 'tool-call' },
      { key: 'fixture:tool:b', kind: 'tool-call' },
    ])
    expect([...view.container.querySelectorAll('[data-chat-call-id]')].map(row => row.getAttribute('data-chat-call-id')))
      .toEqual(['a', 'b'])
    expect([...view.container.querySelectorAll('[data-chat-anchor-key]')].map(row => row.getAttribute('data-chat-anchor-key')))
      .toEqual([
        'fixture:user:1', 'fixture:turn-process:1', 'fixture:assistant:2',
        'fixture:tool:a', 'call:a', 'fixture:tool:b', 'call:b',
      ])
  })

  it('updates the user-before chain without remounting message content or decorating steering', () => {
    const h = makeHarness({ nodes: [userInTurn(1, 'question', 1), steering(2, 'direction', 1)] })
    const origin = vi.fn<UserChainRenderer>((_key, owner) => <span data-test-origin="">{owner.kind}</span>)
    const empty = vi.fn<UserChainRenderer>(() => null)
    const view = render(<h.ChatView {...h.props} />)
    const userRow = view.container.querySelector<HTMLElement>('[data-chat-flow-kind="user"]')!
    const steeringRow = view.container.querySelector<HTMLElement>('[data-chat-flow-kind="steering"]')!
    expect(userRow).not.toBeNull()
    expect(steeringRow).not.toBeNull()
    const bubble = userRow.querySelector('[data-message-bubble]')
    const text = within(userRow).getByText('question').firstChild
    const copy = within(userRow).getByRole('button', { name: '复制' })
    const actions = copy.closest('[data-clock]')
    const steeringBubble = steeringRow.querySelector('[data-message-bubble]')
    const steeringText = within(steeringRow).getByText('direction').firstChild
    const steeringCopy = within(steeringRow).getByRole('button', { name: '复制' })
    expect(bubble).not.toBeNull()
    expect(text?.nodeType).toBe(Node.TEXT_NODE)
    expect(actions).not.toBeNull()
    expect(steeringBubble).not.toBeNull()
    expect(steeringText?.nodeType).toBe(Node.TEXT_NODE)
    expect(origin).not.toHaveBeenCalled()
    expect(view.container.querySelector('[data-test-origin]')).toBeNull()

    for (const renderer of [origin, empty, undefined]) {
      act(() => { h.setOriginRenderer(renderer) })

      expect(view.container.querySelector('[data-chat-flow-kind="user"]')).toBe(userRow)
      expect(userRow.querySelector('[data-message-bubble]')).toBe(bubble)
      expect(within(userRow).getByText('question').firstChild).toBe(text)
      expect(within(userRow).getByRole('button', { name: '复制' })).toBe(copy)
      expect(copy.closest('[data-clock]')).toBe(actions)
      expect(view.container.querySelector('[data-chat-flow-kind="steering"]')).toBe(steeringRow)
      expect(steeringRow.querySelector('[data-message-bubble]')).toBe(steeringBubble)
      expect(within(steeringRow).getByText('direction').firstChild).toBe(steeringText)
      expect(within(steeringRow).getByRole('button', { name: '复制' })).toBe(steeringCopy)
      expect(steeringRow.querySelector('[data-test-origin]')).toBeNull()
      const label = userRow.querySelector('[data-test-origin]')
      if (renderer === origin) {
        expect(label?.textContent).toBe('user')
        expect(label!.compareDocumentPosition(bubble!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
      } else {
        expect(label).toBeNull()
      }
    }
    expect(origin).toHaveBeenCalledExactlyOnceWith(
      'conversation.chat.user.before', { source: null, kind: 'user' }, { fallback: null },
    )
    expect(empty).toHaveBeenCalledExactlyOnceWith(
      'conversation.chat.user.before', { source: null, kind: 'user' }, { fallback: null },
    )
  })

  it('renders Host-pending steering at the flow tail and hands off to the durable node', withClock(2_000, () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const pending = {
      id: 'steer-occurrence' as never,
      role: 'user' as const,
      source: { kind: 'user' as const },
      content: [{ type: 'text' as const, text: 'interrupt now' }],
      preview: 'interrupt now',
      text: 'interrupt now',
    }
    const queued = {
      id: 'queued-occurrence' as never,
      role: 'user' as const,
      source: { kind: 'user' as const },
      content: [{ type: 'text' as const, text: 'later' }],
      preview: 'later',
      text: 'later',
    }
    const h = makeHarness(
      { nodes: [assistant(1, 'working')], turnTimings: new Map([[1, { startTime: 0 }]]) },
      { testInbox: { 'next-turn': [queued], 'next-step': [pending] }, running: true },
    )
    const view = render(<h.ChatView {...h.props} />)

    expect(view.getByText('interrupt now').closest('[data-pending-steering]')).not.toBeNull()
    expect(view.queryByText('later')).toBeNull()
    const pendingBubble = view.getByText('interrupt now').closest('[data-pending-steering]')
    expect(pendingBubble).not.toBeNull()
    fireEvent.click(within(pendingBubble as HTMLElement).getByRole('button', { name: '复制' }))
    expect(writeText).toHaveBeenCalledWith('interrupt now')
    expect(within(pendingBubble as HTMLElement).queryByRole('button', { name: '在新对话中分支' })).toBeNull()
    expect(turnProcessControl(view.container)).toBeNull()
    expect(runningContent(view.container)?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    // The status stays on the running Turn's tail; the steering waiting for the next Step follows it.
    expect(view.getByRole('status').compareDocumentPosition(view.getByText('interrupt now'))
      & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)

    act(() => {
      h.setSession({ testInbox: { 'next-turn': [queued], 'next-step': [] } })
      h.setChat({
        nodes: [
          assistant(1, 'working'),
          {
            kind: 'steering', messageId: pending.id,
            seq: 2, time: 2_000,
            content: [{ type: 'text', text: 'interrupt now' }], source: null,
          },
        ],
      })
    })
    expect(view.getAllByText('interrupt now')).toHaveLength(1)
    expect(view.container.querySelector('[data-pending-steering]')).toBeNull()
    // Only the durable steering bubble: the turn is still running, so its
    // assistant narration owns no footer yet, and a steering bubble never
    // carries a branch action.
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(1)
    const durableBubble = view.getByText('interrupt now').closest('[class*="userRow"]') as HTMLElement
    expect(within(durableBubble).queryByRole('button', { name: '在新对话中分支' })).toBeNull()

    act(() => {
      h.setSession({ running: false })
      h.setChat({ turnEnds: new Map([[1, 3]]) })
    })
    // The Turn Tail belongs to the closed Turn, independently of a later
    // steering bubble's placement in the Chat list.
    const branchButtons = view.getAllByRole('button', { name: '在新对话中分支' })
    expect(branchButtons).toHaveLength(1)
    expect(branchButtons[0]!.getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(branchButtons[0]!)
    // The branch action sends the real turn/end seq (the exact inclusive
    // Host boundary), not the assistant node seq.
    expect(h.forkAt).toHaveBeenCalledOnce()
    const [seq, turn] = h.forkAt.mock.calls[0]!
    expect([seq, turn?.end?.seq]).toEqual([3, 3])
  }))

  it('keeps pending file mentions non-interactive until admission enables the reference injector', () => {
    const pending: InboxState['next-step'][number] = {
      id: brandString<MessageId>('pending-file-mention'), role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'Read @src/review.ts' }],
    }
    const h = makeHarness({}, { testInbox: { 'next-turn': [], 'next-step': [pending] }, running: true })
    const view = render(<h.ChatView {...h.props} />)
    const mention = view.getByText('review.ts')
    expect(mention.closest('[data-pending-steering]')).not.toBeNull()
    expect(view.queryByRole('button', { name: 'review.ts' })).toBeNull()
    fireEvent.click(mention)
    expect(h.openUserFile).not.toHaveBeenCalled()
    expect(h.openFile).not.toHaveBeenCalled()
    act(() => {
      h.setSession({ testInbox: { 'next-turn': [], 'next-step': [] } })
      h.setChat({ nodes: [{
        kind: 'steering', messageId: pending.id, seq: 1, time: 1_000,
        content: pending.content, source: pending.source,
      }] })
    })
    expect(view.container.querySelector('[data-pending-steering]')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'review.ts' }))
    expect(h.openUserFile).toHaveBeenCalledWith('src/review.ts')
    expect(h.openFile).not.toHaveBeenCalled()
  })

  it('keeps a later pending occurrence visible when it reuses a durable MessageId', () => {
    const pending = {
      id: 'steer-occurrence-later' as never,
      role: 'user' as const,
      source: { kind: 'user' as const },
      content: [{ type: 'text' as const, text: 'same steering' }],
      preview: 'same steering',
      text: 'same steering',
    }
    const h = makeHarness({
      nodes: [{
        kind: 'user', seq: 2, time: 2_000,
        content: pending.content, source: null,
      }],
    }, { testInbox: { 'next-turn': [], 'next-step': [pending] }, running: true })
    const view = render(<h.ChatView {...h.props} />)

    expect(view.getAllByText('same steering')).toHaveLength(2)
    expect(view.container.querySelectorAll('[data-pending-steering]')).toHaveLength(1)
  })

  it('keeps explicit quotes distinct from pasted continuations across local, steering and admitted rows', () => {
    const prefix = '📝 bash \\\n> first\n\n'
    const quoted = '>   second\n> \n>   third'
    const text = prefix + quoted
    const requestId = 'quote-echo' as SessionSnapshot['pendingSubmissions'][number]['requestId']
    const h = makeHarness({}, { running: true, pendingSubmissions: [{
      requestId, placement: 'steering', time: 1_000, text, attachments: [],
      quoteRanges: [{ start: prefix.length, end: text.length }],
    }] })
    const view = render(<h.ChatView {...h.props} />)
    const checkBubble = (row: string) => {
      const bubble = view.container.querySelector(`${row} [data-message-bubble]`)!
      expect(bubble.querySelectorAll('[data-quote-preview]')).toHaveLength(1)
      expect(bubble.querySelector('[data-quote-preview-text]')?.textContent).toBe('  second\n\n  third')
      expect(bubble.textContent).toBe(prefix.slice(0, -2) + '   second\n\n  third')
    }
    checkBubble('[data-submission-echo]')
    const content: UserMessageNode['content'] = [
      { type: 'text', text: prefix },
      { type: 'text', text: quoted, quoteRanges: [{ start: 0, end: quoted.length }] },
    ]
    const id = brandString<MessageId>('steer-quote')
    const source = { kind: 'user' as const, rpcId: requestId }
    act(() => { h.setSession({ pendingSubmissions: [], testInbox: {
      'next-turn': [], 'next-step': [{ id, role: 'user', source, content }],
    } }) })
    checkBubble('[data-pending-steering]')
    act(() => { h.setChat({ nodes: [{ kind: 'steering', seq: 2, time: 2_000, messageId: id, content, source }] }) })
    checkBubble('[data-chat-flow-kind="steering"]')
  })

  it('keeps the whole message visible when quote metadata extends beyond its own text block', () => {
    const h = makeHarness({ nodes: [{
      ...user(1, ''), content: [
        { type: 'text', text: '> old', quoteRanges: [{ start: 0, end: 10 }] },
        { type: 'text', text: ' text' },
      ],
    }] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.container.querySelector('[data-quote-preview]')).toBeNull()
    expect(view.container.querySelector('[data-message-bubble]')?.textContent).toBe('> old text')
  })

  it('renders local submission echoes at the flow tail and swaps atomically with the durable node', () => {
    const h = makeHarness(
      { nodes: [assistant(1, 'working')] },
      {
        pendingSubmissions: [
          {
            requestId: 'req-1' as never, placement: 'transcript',
            time: 5_000, text: '即发即显', attachments: [],
          },
        ],
      },
    )
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('即发即显').closest('[data-submission-echo]')).not.toBeNull()
    const echo = view.getByText('即发即显').closest('[data-submission-echo]')
    act(() => { h.setSession({ testInbox: { 'next-step': [], 'next-turn': [{
      id: 'idle-occurrence' as never, role: 'user', source: { kind: 'user', rpcId: 'req-1' as never },
      content: [{ type: 'text', text: '即发即显' }],
    }] } }) })
    expect(view.getByText('即发即显').closest('[data-submission-echo]')).toBe(echo)
    act(() => { h.setSession({ testInbox: { 'next-step': [], 'next-turn': [] } }) })
    expect(view.getByText('即发即显').closest('[data-submission-echo]')).toBe(echo)

    // The durable node arrives while the echo is STILL in the session
    // snapshot: the render-time rpcId dedupe keeps exactly one bubble.
    act(() => {
      h.setChat({
        nodes: [
          assistant(1, 'working'),
          {
            kind: 'user', seq: 2, time: 2_000,
            content: [{ type: 'text', text: '即发即显' }] as never,
            source: { kind: 'user', rpcId: 'req-1' },
          },
        ],
      })
    })
    expect(view.getAllByText('即发即显')).toHaveLength(1)
    expect(view.container.querySelector('[data-submission-echo]')).toBeNull()

    // The delayed snapshot retirement changes nothing visible.
    act(() => { h.setSession({ pendingSubmissions: [] }) })
    expect(view.getAllByText('即发即显')).toHaveLength(1)
  })

  it.each(['compact', 'standard', 'detailed'] as const)(
    'keeps the opening echo above a new Turn title and steering below it (%s)', (mode) => {
      const opening = {
        requestId: 'opening' as never, placement: 'transcript' as const,
        time: 5_000, text: 'opening input', attachments: [],
      }
      const steer = {
        requestId: 'steer' as never, placement: 'steering' as const,
        time: 6_000, text: 'later steering', attachments: [],
      }
      const h = makeHarness({}, { pendingSubmissions: [opening, steer] })
      h.setTranscriptView(mode)
      const view = render(<h.ChatView {...h.props} />)
      const echo = view.getByText(opening.text).closest('[data-submission-echo]')!
      const steeringEcho = view.getByText(steer.text).closest('[data-submission-echo]')!
      act(() => { h.setChat({ turnTimings: new Map([[1, { startTime: 1_000 }]]) }) })
      const title = view.container.querySelector('[data-chat-flow-kind="turn-process"]')!
      expect(title).not.toBeNull()
      expect(view.getByText(opening.text).closest('[data-submission-echo]')).toBe(echo)
      expect(echo.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(title.compareDocumentPosition(steeringEcho) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const admitted: UserMessageNode & { turn: number } = {
        ...user(2, opening.text), turn: 1, source: { kind: 'user', rpcId: opening.requestId },
      }
      act(() => { h.setChat({ nodes: [admitted] }) })
      expect(view.getAllByText(opening.text)).toHaveLength(1)
      expect(view.getByText(steer.text).closest('[data-submission-echo]')).toBe(steeringEcho)
      expect(view.getByText(opening.text).compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    },
  )

  it('hands off an opening echo when the Turn and input arrive in one render', () => {
    const h = makeHarness({}, { pendingSubmissions: [{
      requestId: 'same-frame' as never, placement: 'transcript', time: 1_000, text: 'same frame', attachments: [],
    }] })
    const view = render(<h.ChatView {...h.props} />)
    const admitted: UserMessageNode & { turn: number } = {
      ...user(2, 'same frame'), turn: 1, source: { kind: 'user', rpcId: 'same-frame' },
    }
    act(() => { h.setChat({ nodes: [admitted], turnTimings: new Map([[1, { startTime: 1_000 }]]) }) })
    expect(view.getAllByText('same frame')).toHaveLength(1)
    expect(view.container.querySelector('[data-submission-echo]')).toBeNull()
    expect(renderedFlowKinds(view.container)).toEqual(['user', 'turn-process'])
  })

  it('matches echoes past an input Node whose payload carries no message source', () => {
    const base = chatSnapshotFixture({ nodes: [user(1, 'question')] })
    const snapshot = new ChatSnapshotBuilder().replace({
      nodes: [...base.nodes.values(), {
        key: 'plugin-input', id: 'plugin-input', kind: 'plugin-input', target: 'chat', anchorSeq: 2,
        location: { kind: 'session' }, visibility: 'visible', groupTree: 'input', data: null,
      }],
      timeline: base.timeline,
    })
    const h = makeHarness({}, { pendingSubmissions: [{
      requestId: 'pending' as never, placement: 'transcript', time: 1_000, text: 'pending text', attachments: [],
    }] }, snapshot)
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('pending text')).toBeTruthy()
    expect(view.container.querySelector('[data-submission-echo]')).not.toBeNull()
  })

  it.each(['ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA'])(
    'uses the first local opening echo until Host admission identifies the input (%s)', (hostOrder) => {
      const pending: SessionSnapshot['pendingSubmissions'] = ['A', 'B', 'C'].map(text => ({
        requestId: text as never, placement: 'transcript' as const,
        time: 1_000, text: `input ${text}`, attachments: [],
      }))
      const h = makeHarness({}, { pendingSubmissions: pending })
      const view = render(<h.ChatView {...h.props} />)
      const flow = () => [...view.container.querySelectorAll<HTMLElement>(
        '[data-submission-echo], [data-chat-flow-kind="user"], [data-chat-flow-kind="turn-process"]',
      )].map(element => element.matches('[data-chat-flow-kind="turn-process"]') ? 'title'
        : pending.find(input => element.textContent?.includes(input.text))!.requestId
          + (element.hasAttribute('data-submission-echo') ? '*' : ''))
      expect(flow()).toEqual(['A*', 'B*', 'C*'])
      const inbox: InboxState = { 'next-step': [], 'next-turn': hostOrder.split('').map(id => ({
        id: id as never, role: 'user', source: { kind: 'user', rpcId: id as never },
        content: [{ type: 'text', text: `input ${id}` }],
      })) }
      act(() => { h.setSession({ testInbox: inbox }) })
      act(() => { h.setChat({ turnTimings: new Map([[1, { startTime: 1_000 }]]) }) })
      expect(flow()).toEqual(['A*', 'title', 'B*', 'C*'])
      const admitted: UserMessageNode & { turn: number } = {
        ...user(2, `input ${hostOrder[0]}`), turn: 1,
        source: { kind: 'user', rpcId: hostOrder[0] },
      }
      act(() => { h.setChat({ nodes: [admitted] }) })
      expect(flow()).toEqual([hostOrder[0], 'title', ...pending
        .filter(input => input.requestId !== hostOrder[0]).map(input => `${input.requestId}*`)])
      act(() => { h.setSession({ pendingSubmissions: pending.filter(input => input.requestId !== hostOrder[0]) }) })
      expect(view.getAllByText(`input ${hostOrder[0]}`)).toHaveLength(1)
    },
  )

  it('keeps steering a stopped Turn left pending ahead of the next opening echo, in claim order', () => {
    const local = (requestId: string, placement: 'steering' | 'transcript', text: string) => ({
      requestId: requestId as never, placement, time: 1_000, text, attachments: [],
    })
    const steers = [local('s1', 'steering', 'steer one'), local('s2', 'steering', 'steer two')]
    const next = local('next', 'transcript', 'next prompt')
    const inbox: InboxState = { 'next-turn': [], 'next-step': steers.map(item => ({
      id: item.requestId, role: 'user', source: { kind: 'user', rpcId: item.requestId },
      content: [{ type: 'text', text: item.text }],
    })) }
    const h = makeHarness({}, { pendingSubmissions: [...steers, next], testInbox: inbox })
    const view = render(<h.ChatView {...h.props} />)
    const flow = () => [...view.container.querySelectorAll<HTMLElement>(
      '[data-submission-echo], [data-chat-flow-kind="turn-process"], [data-chat-running]',
    )].map(element => element.hasAttribute('data-chat-running') ? 'status'
      : element.matches('[data-chat-flow-kind="turn-process"]') ? 'title'
        : String([...steers, next].find(input => element.textContent?.includes(input.text))?.requestId))
    // The next Turn's first claim logs the pending steering before the prompt.
    expect(flow()).toEqual(['s1', 's2', 'next'])
    act(() => { h.setSession({ running: true }) })
    expect(flow()).toEqual(['s1', 's2', 'next', 'status'])
    act(() => { h.setChat({ turnTimings: new Map([[1, { startTime: 1_000 }]]) }) })
    expect(flow()).toEqual(['s1', 's2', 'next', 'title', 'status'])
  })

  it('keeps the rest of a stopped Turn\'s claim as echoes after the empty control as its rows become durable', () => {
    const local = (requestId: string, placement: 'steering' | 'transcript', text: string) => ({
      requestId: requestId as never, placement, time: 1_000, text, attachments: [],
    })
    const steers = [local('s1', 'steering', 'steer one'), local('s2', 'steering', 'steer two')]
    const next = local('next', 'transcript', 'next prompt')
    const inputs = [...steers, next]
    const h = makeHarness({ turnTimings: new Map([[1, { startTime: 1_000 }]]) }, {
      running: true, pendingSubmissions: inputs, testInbox: { 'next-turn': [], 'next-step': [] },
    })
    const view = render(<h.ChatView {...h.props} />)
    const flow = () => [...view.container.querySelectorAll<HTMLElement>(
      '[data-submission-echo], [data-chat-flow-kind="steering"], [data-chat-flow-kind="user"], '
      + '[data-chat-flow-kind="turn-process"], [data-chat-running]',
    )].map(element => element.hasAttribute('data-chat-running') ? 'status'
      : element.matches('[data-chat-flow-kind="turn-process"]') ? 'title'
        : String(inputs.find(input => element.textContent?.includes(input.text))?.requestId)
          + (element.hasAttribute('data-submission-echo') ? '*' : ''))
    const durableSteering = (seq: number, item: typeof steers[number]) => ({
      ...steering(seq, item.text, 1), source: { kind: 'user' as const, rpcId: item.requestId },
    })
    expect(flow()).toEqual(['s1*', 's2*', 'next*', 'title', 'status'])
    // The claim logs both steering rows before its prompt. The remaining echoes
    // follow the running Turn's empty control, which has no height; the
    // stylesheet keeps them at the input gap (turn-tail-spacing spec).
    act(() => { h.setChat({ nodes: [durableSteering(2, steers[0]!)] }) })
    expect(flow()).toEqual(['s1', 'title', 's2*', 'next*', 'status'])
    act(() => { h.setChat({ nodes: [durableSteering(2, steers[0]!), durableSteering(3, steers[1]!)] }) })
    expect(flow()).toEqual(['s1', 's2', 'title', 'next*', 'status'])
    const prompt: UserMessageNode & { turn: number } = {
      ...user(4, next.text), turn: 1, source: { kind: 'user', rpcId: next.requestId },
    }
    act(() => {
      h.setChat({ nodes: [durableSteering(2, steers[0]!), durableSteering(3, steers[1]!), prompt] })
    })
    expect(flow()).toEqual(['s1', 's2', 'next', 'title', 'status'])
  })

  it('leaves an opening echo below an empty historical Turn title', () => {
    const h = makeHarness({ turnTimings: new Map([[1, { startTime: 1_000 }]]), turnEnds: new Map([[1, 2]]) }, {
      pendingSubmissions: [{ requestId: 'opening' as never, placement: 'transcript',
        time: 3_000, text: 'next input', attachments: [] }],
    })
    const view = render(<h.ChatView {...h.props} />)
    const title = view.container.querySelector('[data-chat-flow-kind="turn-process"]')!
    const echo = view.getByText('next input').closest('[data-submission-echo]')!
    expect(title.compareDocumentPosition(echo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('does not pull the reader back to the tail when a local steer becomes Host-pending', () => {
    const h = makeHarness({ nodes: [assistant(1, 'working')] }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement!
    installScrollMetrics(scroller, 1_000, 300)
    act(() => { h.setSession({ pendingSubmissions: [{
      requestId: 'req-steer' as never, placement: 'steering', time: 5_000, text: 'continue here', attachments: [],
    }] }) })
    expect(scroller.scrollTop).toBe(700)
    readerScroll(scroller, 100)

    act(() => { h.setSession({ testInbox: { 'next-turn': [], 'next-step': [{
      id: 'steer-occurrence' as never, role: 'user', source: { kind: 'user', rpcId: 'req-steer' as never },
      content: [{ type: 'text', text: 'continue here' }],
    }] } }) })
    expect(view.getAllByText('continue here')).toHaveLength(1)
    expect(scroller.scrollTop).toBe(100)
    expect(view.getByLabelText('回到底部')).toBeTruthy()
  })

  it.each(['compact', 'standard', 'detailed'] as const)(
    'hides an admitted local steer while its Inbox claim projection is delayed (%s)', (mode) => {
      const pending: InboxState['next-step'] = ['first', 'second'].map(text => ({
        id: text as never, role: 'user', source: { kind: 'user', rpcId: text as never },
        content: [{ type: 'text', text: `steer ${text}` }],
      }))
      const submissions: SessionSnapshot['pendingSubmissions'] = ['first', 'second'].map(text => ({
        requestId: text as never, placement: 'steering', time: 5_000,
        text: `steer ${text}`, attachments: [],
      }))
      const h = makeHarness({ nodes: [assistant(1, 'working')] }, {
        running: true, pendingSubmissions: submissions,
        testInbox: { 'next-turn': [], 'next-step': pending },
      })
      h.setTranscriptView(mode)
      const view = render(<h.ChatView {...h.props} />)
      const second = view.getByText('steer second').closest('[data-submission-echo]')
      expect(view.getAllByText('steer first')).toHaveLength(1)

      act(() => { h.setChat({ nodes: [assistant(1, 'working'), {
        ...steering(2, 'steer first', 1), source: pending[0]!.source,
      }] }) })
      expect(view.getAllByText('steer first')).toHaveLength(1)
      expect(view.getByText('steer first').closest('[data-pending-steering]')).toBeNull()
      expect(view.getByText('steer second').closest('[data-submission-echo]')).toBe(second)

      act(() => { h.setSession({ testInbox: { 'next-turn': [], 'next-step': [pending[1]!] } }) })
      act(() => { h.setSession({ pendingSubmissions: [submissions[1]!] }) })
      expect(view.getAllByText('steer first')).toHaveLength(1)
      expect(view.getByText('steer second').closest('[data-submission-echo]')).toBe(second)
    },
  )

  it('retains the same local steer bubble through Host acceptance and claim until its durable node arrives', () => {
    const h = makeHarness(
      { nodes: [assistant(1, 'working')] },
      {
        running: true,
        pendingSubmissions: [{
          requestId: 'req-steer' as never,
          placement: 'steering',
          time: 5_500,
          text: '带图纠偏',
          attachments: [{
            type: 'image', value: { previewUrl: 'blob:steer-preview', name: 'steer.png' },
          }],
        }],
      },
    )
    const view = render(<h.ChatView {...h.props} />)
    const local = view.getByText('带图纠偏').closest('[data-submission-echo]')
    expect(local?.hasAttribute('data-pending-steering')).toBe(true)

    act(() => {
      h.setSession({
        testInbox: { 'next-turn': [], 'next-step': [{
          id: 'steer-occurrence' as never,
          content: [{ type: 'text', text: '带图纠偏' }],

          role: 'user', source: { kind: 'user', rpcId: 'req-steer' as never },
        }] },
      })
    })
    expect(view.getAllByText('带图纠偏')).toHaveLength(1)
    expect(view.container.querySelector('[data-submission-echo]')).toBe(local)
    expect(view.container.querySelectorAll('[data-pending-steering]')).toHaveLength(1)

    act(() => { h.setSession({ testInbox: { 'next-turn': [], 'next-step': [] } }) })
    expect(view.container.querySelector('[data-submission-echo]')).toBe(local)
    expect(view.getAllByText('带图纠偏')).toHaveLength(1)

    act(() => { h.setChat({ nodes: [assistant(1, 'working'), {
      ...steering(2, '带图纠偏', 1), source: { kind: 'user', rpcId: 'req-steer' as never },
    }] }) })
    expect(view.getAllByText('带图纠偏')).toHaveLength(1)
    expect(view.container.querySelector('[data-submission-echo]')).toBeNull()
    act(() => { h.setSession({ pendingSubmissions: [] }) })
    expect(view.getAllByText('带图纠偏')).toHaveLength(1)
  })

  it('keeps Host Inbox order across local and other-client steering without remounting the local echo', () => {
    const h = makeHarness({ nodes: [assistant(1, 'working')] }, {
      running: true,
      pendingSubmissions: [{
        requestId: 'local-steer' as never, placement: 'steering', time: 5_000, text: 'local A', attachments: [],
      }],
    })
    const view = render(<h.ChatView {...h.props} />)
    const local = view.getByText('local A').closest('[data-submission-echo]')
    const first = {
      id: 'local-occurrence' as never, role: 'user' as const,
      source: { kind: 'user' as const, rpcId: 'local-steer' as never },
      content: [{ type: 'text' as const, text: 'local A' }],
    }
    const second = {
      id: 'remote-occurrence' as never, role: 'user' as const,
      source: { kind: 'user' as const, rpcId: 'remote-steer' as never },
      content: [{ type: 'text' as const, text: 'remote B' }],
    }
    act(() => { h.setSession({ testInbox: { 'next-turn': [], 'next-step': [first, second] } }) })
    const pendingText = () => [...view.container.querySelectorAll('[data-pending-steering]')]
      .map(element => element.textContent)
    expect(pendingText()).toEqual([expect.stringContaining('local A'), expect.stringContaining('remote B')])
    expect(view.getByText('local A').closest('[data-submission-echo]')).toBe(local)

    act(() => { h.setSession({ testInbox: { 'next-turn': [], 'next-step': [second, first] } }) })
    expect(pendingText()).toEqual([expect.stringContaining('remote B'), expect.stringContaining('local A')])
    expect(view.getByText('local A').closest('[data-submission-echo]')).toBe(local)

    act(() => { h.setSession({ pendingSubmissions: [] }) })
    expect(view.container.querySelector('[data-submission-echo]')).toBeNull()
    expect(pendingText()).toEqual([expect.stringContaining('remote B'), expect.stringContaining('local A')])
  })

  it('keeps a queued echo out of the Chat flow before and after Host admission', () => {
    const h = makeHarness(
      { nodes: [assistant(1, 'working')] },
      {
        running: true,
        pendingSubmissions: [
          {
            requestId: 'req-q' as never, placement: 'queued',
            time: 6_000, text: '排队中', attachments: [],
          },
        ],
      },
    )
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText('排队中')).toBeNull()
    act(() => {
      h.setSession({
        testInbox: { 'next-step': [], 'next-turn': [{
          id: 'q-occurrence' as never,
          content: [{ type: 'text' as const, text: '排队中' }],

          role: 'user', source: { kind: 'user', rpcId: 'req-q' as never },
        }] },
      })
    })
    // The queued occurrence and its local predecessor both belong to the
    // queue dock, never the Chat flow.
    expect(view.queryByText('排队中')).toBeNull()
  })

  it('an image echo renders its previews through the message-image slot', () => {
    const h = makeHarness(
      { nodes: [] },
      {
        pendingSubmissions: [{
          requestId: 'req-img' as never,
          placement: 'transcript',
          time: 7_000,
          text: '',
          attachments: [
            {
              type: 'image', value: { previewUrl: 'blob:echo-a', name: 'a.png', width: 4, height: 3 },
            },
            { type: 'image', value: { previewUrl: 'blob:echo-b' } },
          ],
        }],
      },
    )
    h.setImageRenderer(({ images, compact }) => (
      <div
        data-testid="echo-image"
        data-count={images.length}
        data-compact={String(compact)}
        data-first={JSON.stringify(images[0])}
      />
    ))
    const view = render(<h.ChatView {...h.props} />)
    const images = view.getAllByTestId('echo-image')
    expect(images).toHaveLength(2)
    expect(images.every(image => image.getAttribute('data-count') === '1')).toBe(true)
    expect(images.every(image => image.getAttribute('data-compact') === 'true')).toBe(true)
    expect(images[0]?.parentElement).toBe(images[1]?.parentElement)
    expect(JSON.parse(images[0]?.getAttribute('data-first') ?? '{}')).toEqual({
      preview: { url: 'blob:echo-a', name: 'a.png', width: 4, height: 3 },
    })
  })

  it('a mixed echo renders the Web file card between its selected images', () => {
    const h = makeHarness(
      { nodes: [] },
      {
        pendingSubmissions: [{
          requestId: 'req-mixed' as never,
          placement: 'transcript',
          time: 7_500,
          text: '',
          attachments: [
            { type: 'image', value: { previewUrl: 'blob:first', name: 'first.png' } },
            {
              type: 'file',
              value: { attachmentId: 'file-1' as never, name: 'notes.txt', bytes: 23 },
            },
            { type: 'image', value: { previewUrl: 'blob:last', name: 'last.png' } },
          ],
        }],
      },
    )
    h.setImageRenderer(({ images, compact }) => {
      const first = images[0]
      const name = first !== undefined && 'preview' in first ? first.preview.name : undefined
      return (
        <div
          data-testid={`images-${name ?? 'unknown'}`}
          data-compact={String(compact)}
        />
      )
    })
    const view = render(<h.ChatView {...h.props} />)
    const first = view.getByTestId('images-first.png')
    const file = view.getByTitle('notes.txt')
    const last = view.getByTestId('images-last.png')
    expect(first.getAttribute('data-compact')).toBe('true')
    expect(last.getAttribute('data-compact')).toBe('true')
    expect(first.parentElement).toBe(file.parentElement)
    expect(file.parentElement).toBe(last.parentElement)
    expect(first.compareDocumentPosition(file) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(file.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(view.getByText('TXT 23B')).toBeTruthy()
  })

  it('animates only the latest unresolved model retry', () => {
    const retryNode = retry(2)
    const nextRetry = { ...retry(3), turn: 2, retry: 2 }
    const context = {
      kind: 'context', seq: 4, time: 4_000, content: [], source: null,
      producer: { role: 'inject', label: null },
      form: null,
    } as const satisfies ConversationNode
    const h = makeHarness({ nodes: [user(1, 'try'), retryNode] }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    const disclosure = view.container.querySelector('[data-retry-row]') as HTMLElement
    expect(disclosure.dataset.active).toBe('true')
    expect(within(disclosure).getByRole('status').textContent).toBe('正在重试模型请求（1/2） · 1s')

    act(() => {
      h.setChat({ nodes: [user(1, 'try'), nextRetry] })
    })
    expect(within(disclosure).getAllByRole('status')).toHaveLength(1)
    expect(view.container.querySelector('[data-retry-row]')).toBe(disclosure)
    expect(within(disclosure).getByRole('status').textContent).toBe('正在重试模型请求（2/2） · 1s')

    act(() => {
      h.setChat({
        nodes: [
          user(1, 'try'),
          { ...nextRetry, retryState: 'started' },
          context,
          assistant(5, 'done'),
        ],
      })
      h.setSession({ running: false })
    })
    expect(disclosure.dataset.active).toBeUndefined()
    expect(within(disclosure).getByRole('status').textContent).toBe('已重试模型请求（2/2） · 1s')

    act(() => {
      h.setChat({ nodes: [user(1, 'try'), { ...retry(6), retryState: 'cancelled' }] })
      h.setSession({ running: true })
    })
    const cancelledDisclosure = view.container.querySelector('[data-retry-row]') as HTMLElement
    expect(cancelledDisclosure.dataset.active).toBeUndefined()
    expect(within(cancelledDisclosure).getByRole('status').textContent).toContain('重试已取消')
  })

  it('renders every terminal failure inline with neutral quota copy and no transient notice', () => {
    const h = makeHarness({ nodes: [
      user(1, 'try'), turnError(2, 'AUTH'), turnError(3), turnError(4, 'QUOTA'), turnError(5, 'ACCOUNT_QUOTA'),
      turnError(6, 'INTERRUPTED'),
    ] })
    const view = render(<h.ChatView {...h.props} />)
    const statuses = view.getAllByRole('status')
    expect(statuses.map(status => status.textContent)).toEqual([
      '本轮运行失败API 密钥无效AUTH',
      '本轮运行失败plugin exploded',
      '本轮运行失败当前请求的额度已用尽QUOTA',
      '本轮运行失败当前请求的额度已用尽ACCOUNT_QUOTA',
      '任务已停止DSH 进程在本轮完成前退出（例如被强制结束、崩溃或关闭超时），重新启动后本轮已中止。未完成的工具调用结果未知。',
    ])
    // The transient notice is the frame-wide host's job; the failure row keeps
    // neither a recharge affordance nor a toast of its own.
    expect(view.queryByRole('alert')).toBeNull()
    expect(view.queryByRole('dialog')).toBeNull()
    expect(view.queryByRole('button', { name: '去充值' })).toBeNull()
  })

  it('renders the max-tokens notice with localized guidance, distinct from turn errors', () => {
    const h = makeHarness({ nodes: [user(1, 'try'), assistant(2, 'truncated'), turnMaxTokens(3)] })
    const view = render(<h.ChatView {...h.props} />)
    const statuses = view.getAllByRole('status')
    expect(statuses.map(status => status.textContent)).toEqual([
      '已达到输出 token 上限回答被截断，已有输出保留在对话中。发送“继续”可让模型接着输出。',
    ])
    expect(view.queryByText('本轮运行失败')).toBeNull()
  })

  it('removes Inspect when trajectory is unavailable and restores it with the view', () => {
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    const view = render(<h.ChatView {...h.props} inspectCall={undefined} />)
    expect(h.toolOwners.at(-1)?.inspectCall).toBeUndefined()
    view.rerender(<h.ChatView {...h.props} />)
    expect(h.toolOwners.at(-1)?.inspectCall).toBeTypeOf('function')
  })

  it('opens a retried request in the trajectory from the expanded retry row', () => {
    const h = makeHarness({ nodes: [user(1, 'try'), { ...retry(2), retryState: 'started' }] })
    const view = render(<h.ChatView {...h.props} />)
    const row = view.container.querySelector('[data-retry-row] [data-disclosure-row]') as HTMLElement
    fireEvent.click(row)
    expect(view.getByRole('button', { name: '查看' }).closest('[data-inspect-scope]')).not.toBeNull()
    fireEvent.click(view.getByRole('button', { name: '查看' }))
    const node = retry(2)
    expect(h.openView).toHaveBeenCalledWith('trajectory', { kind: 'request', turn: node.turn, step: node.step })
  })

  it('omits the retry row inspect action without an inspection target', () => {
    const h = makeHarness({ nodes: [user(1, 'try'), { ...retry(2), retryState: 'started' }] })
    const view = render(<h.ChatView {...h.props} inspectRequest={undefined} />)
    fireEvent.click(view.container.querySelector('[data-retry-row] [data-disclosure-row]') as HTMLElement)
    expect(view.queryByRole('button', { name: '查看' })).toBeNull()
  })

  it('hands the trajectory callback to the Tool seat', () => {
    const h = makeHarness({
      nodes: [toolResult(3, 'a')],
    })
    render(<h.ChatView {...h.props} />)
    h.toolOwners[0]?.inspectCall?.('a')
    expect(h.openView).toHaveBeenCalledWith('trajectory', { kind: 'tool-call', callId: 'a' })
  })

  it('shows assistant IconActions only on the last content message of each turn', () => {
    const h = makeHarness({
      nodes: [
        user(1, 'hi'),
        assistant(2, 'mid-turn text', 1, 1),
        toolResult(3, 'a'),
        assistant(4, 'final answer', 1, 2),
        user(5, 'next'),
        assistant(6, 'second turn', 2),
      ],
      turnEnds: new Map([[1, 4], [2, 6]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    // Branch renders only under assistant answers; user bubbles keep copy alone.
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(4)
    const branchButtons = view.getAllByRole('button', { name: '在新对话中分支' })
    expect(branchButtons).toHaveLength(2)
    expect(branchButtons.map(button => button.getAttribute('aria-disabled'))).toEqual([null, null])
  })

  it('keeps every Assistant reply visible while the whole Turn folds its process', () => {
    const progress = {
      ...assistant(2, 'stage reply', 1, 1),
      blocks: [
        { kind: 'reasoning' as const, text: 'inspect the repository' },
        { kind: 'text' as const, text: 'stage reply' },
      ],
    }
    const h = makeHarness({
      nodes: [
        user(1, 'question'),
        progress,
        toolResult(3, 'a'),
        assistant(4, 'final answer', 1, 2),
        user(5, 'next question'),
        assistant(6, 'reply before the last step', 2, 1),
        toolResult(7, 'b'),
        reasoningAssistant(8, 'closing thought', 2, 2),
        user(10, 'third question'),
        assistant(11, 'first notice reply', 3, 1),
        assistant(12, 'second notice reply', 3, 2),
      ],
      turnEnds: new Map([[1, 5], [2, 9], [3, 13]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const visible = (text: string) => view.getByText(text).closest('[hidden]') === null

    expect(visible('stage reply')).toBe(true)
    expect(visible('final answer')).toBe(true)
    expect(visible('reply before the last step')).toBe(true)
    expect(visible('first notice reply')).toBe(true)
    expect(visible('inspect the repository')).toBe(false)
    expect(view.queryByText('closing thought')).toBeNull()
    const members = [...view.container.querySelectorAll<HTMLElement>('[data-turn-process-member]')]
    expect(members.map(member => member.dataset.chatFlowKind)).toEqual(['tool-call', 'tool-call', 'assistant-step'])
    expect(members.every(member => member.getAttribute('hidden') === 'until-found')).toBe(true)
    const [first, second, third] = view.container.querySelectorAll<HTMLButtonElement>('[data-turn-process]')
    expect(first?.getAttribute('aria-expanded')).toBe('false')
    expect(second?.getAttribute('aria-expanded')).toBe('false')
    // Replies alone leave nothing to fold.
    expect(third?.disabled).toBe(true)

    fireEvent.click(first!)
    expect(visible('inspect the repository')).toBe(true)
    fireEvent.click(second!)
    expect(visible('closing thought')).toBe(true)
    expect(view.getByText('closing thought').closest('[data-turn-process-member]')).toBe(members[2])
  })

  it('switches between keeping every reply and only the final answer without remounting rows', () => {
    const h = makeHarness({
      nodes: [
        user(1, 'question'),
        reasoningAssistant(2, 'inspect the repository', 1, 1),
        assistant(3, 'stage reply', 1, 2),
        toolResult(4, 'a'),
        assistant(5, 'final answer', 1, 3),
        user(7, 'next question'),
        assistant(8, 'first notice reply', 2, 1),
        assistant(9, 'second notice reply', 2, 2),
      ],
      turnEnds: new Map([[1, 6], [2, 10]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const stage = view.getByText('stage reply').closest<HTMLElement>('[data-chat-flow-kind]')!
    const notice = view.getByText('first notice reply').closest<HTMLElement>('[data-chat-flow-kind]')!
    const [, second] = view.container.querySelectorAll<HTMLButtonElement>('[data-turn-process]')
    expect(stage.closest('[hidden]')).toBeNull()
    expect(second?.disabled).toBe(true)

    act(() => { h.setFoldedReplies('final') })
    expect(view.getByText('stage reply').closest('[data-chat-flow-kind]')).toBe(stage)
    expect(stage.getAttribute('hidden')).toBe('until-found')
    expect(notice.getAttribute('hidden')).toBe('until-found')
    expect(view.getByText('final answer').closest('[hidden]')).toBeNull()
    expect(view.getByText('second notice reply').closest('[hidden]')).toBeNull()
    expect(second?.disabled).toBe(false)

    act(() => { h.setFoldedReplies('all') })
    expect(stage.getAttribute('hidden')).toBeNull()
    expect(notice.getAttribute('hidden')).toBeNull()
  })

  it('retains folded Tool anchors and mounts their details on expansion around visible replies', () => {
    const first = {
      ...assistant(2, 'earlier reply', 1, 1),
      blocks: [
        { kind: 'reasoning' as const, text: 'inspect the repository' },
        { kind: 'text' as const, text: 'earlier reply' },
      ],
    }
    const second = assistant(5, 'final answer', 1, 2)
    const h = makeHarness({
      nodes: [
        user(1, 'question'),
        first,
        toolResult(3, 'a'),
        toolResult(4, 'b', 'subagent'),
        second,
      ],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 5_000 }]]),
      turnEnds: new Map([[1, 6]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const toggle = view.getByRole('button', { name: '已完成，用时 4秒' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('data-turn-process-tool-calls')).toBe('1')
    expect(toggle.getAttribute('data-turn-process-messages')).toBe('1')
    expect(toggle.getAttribute('data-turn-process-subagents')).toBe('1')
    const reasoning = () => view.getByText('inspect the repository').closest('[hidden]')
    const members = [...view.container.querySelectorAll<HTMLElement>('[data-turn-process-member]')]
    expect(members).toHaveLength(2)
    expect(members.map(member => member.getAttribute('hidden'))).toEqual(['until-found', 'until-found'])
    expect(members.map(member => member.textContent)).toEqual(['', ''])
    const expectTools = () => {
      expect(members[0]?.textContent).toContain('bash:a')
      expect(members[1]?.textContent).toContain('subagent:b')
      expect([...view.container.querySelectorAll('[data-turn-process-member]')]).toEqual(members)
    }
    expect(view.getByText('earlier reply').closest('[hidden]')).toBeNull()
    expect(view.getByText('final answer').closest('[hidden]')).toBeNull()
    expect(reasoning()).not.toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(members.map(member => member.getAttribute('hidden'))).toEqual([null, null])
    expectTools()
    expect(reasoning()).toBeNull()

    fireEvent.click(toggle)
    expect(members.map(member => member.getAttribute('hidden'))).toEqual(['until-found', 'until-found'])
    expect(members.map(member => member.textContent)).toEqual(['', ''])
    fireEvent(members[0]!, new Event('beforematch'))
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(members.map(member => member.getAttribute('hidden'))).toEqual([null, null])
    expectTools()

    act(() => { h.set({ nodes: [user(1, 'question'), first] }) })
    expect(view.getByRole('button', { name: '已完成，用时 4秒' }).getAttribute('aria-expanded')).toBe('false')
    expect(view.getByText('earlier reply').closest('[hidden]')).toBeNull()
    act(() => { h.set({
      nodes: [user(1, 'question'), first, toolResult(3, 'a'), toolResult(4, 'b', 'subagent'), second],
    }) })
    const renewedToggle = view.getByRole('button', { name: '已完成，用时 4秒' })
    expect(renewedToggle.getAttribute('aria-expanded')).toBe('true')
    expect(reasoning()).toBeNull()
  })

  it('folds injected Context with the visible Turn process and reveals it on expansion', () => {
    const h = makeHarness({
      nodes: [
        user(1, 'question'),
        context(2, 'runtime policy changed', 1),
        reasoningAssistant(3, 'inspect the repository', 1, 1),
        toolResult(4, 'a'),
        assistant(5, 'final answer', 1, 2),
      ],
      turnEnds: new Map([[1, 6]]),
      turnTimings: new Map([[1, { startTime: 0, endTime: 6_000 }]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const members = [...view.container.querySelectorAll<HTMLElement>('[data-turn-process-member]')]

    expect(members.map(member => member.dataset.chatFlowKind)).toEqual(['context', 'assistant-step', 'tool-call'])
    expect(members.map(member => member.getAttribute('hidden'))).toEqual(['until-found', 'until-found', 'until-found'])
    fireEvent(members[0]!, new Event('beforematch'))
    expect(turnProcessControl(view.container)?.getAttribute('aria-expanded')).toBe('true')
    expect(members.map(member => member.getAttribute('hidden'))).toEqual([null, null, null])
  })

  it('omits the System prompt through Turn completion and process expansion', withClock(4_000, () => {
    const builder = new ChatSnapshotBuilder()
    const initial = withSystemPrompt(chatSnapshotFixture({
      nodes: [userInTurn(2, 'question', 1), context(3, 'runtime policy', 1)],
      turnTimings: new Map([[1, { startTime: 0 }]]),
    }), builder)
    const h = makeHarness({ chat: initial }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    expect(renderedFlowKinds(view.container)).toEqual(['user', 'turn-process', 'context'])
    expect(turnProcessControl(view.container)).toBeNull()
    expect(runningContent(view.container)?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    expect(view.container.querySelector('[data-chat-flow-kind="system-prompt"]')).toBeNull()

    act(() => {
      h.set({
        chat: withSystemPrompt(chatSnapshotFixture({
          nodes: [
            userInTurn(2, 'question', 1),
            context(3, 'runtime policy', 1),
            reasoningAssistant(4, 'inspect', 1, 1),
          ],
          turnTimings: new Map([[1, { startTime: 0 }]]),
        }), builder),
        running: true,
      })
    })
    expect(renderedFlowKinds(view.container)).toEqual([
      'user', 'turn-process', 'context', 'assistant-step',
    ])
    expect(view.container.querySelector('[data-chat-flow-kind="system-prompt"]')).toBeNull()

    act(() => {
      h.set({
        chat: withSystemPrompt(chatSnapshotFixture({
          nodes: [
            userInTurn(2, 'question', 1),
            context(3, 'runtime policy', 1),
            reasoningAssistant(4, 'inspect', 1, 1),
            assistant(6, 'final answer', 1, 2),
          ],
          turnEnds: new Map([[1, 7]]),
          turnTimings: new Map([[1, { startTime: 0, endTime: 7_000 }]]),
        }), builder),
        running: false,
      })
    })
    const toggle = turnProcessControl(view.container)!
    const members = [...view.container.querySelectorAll<HTMLElement>('[data-turn-process-member]')]
    expect(renderedFlowKinds(view.container)).toEqual([
      'user', 'turn-process', 'context', 'assistant-step', 'assistant-step', 'turn-tail',
    ])
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-chat-flow-kind="system-prompt"]')).toBeNull()
    expect(members.map(member => member.dataset.chatFlowKind)).toEqual(['context', 'assistant-step'])
    expect(members.map(member => member.getAttribute('hidden'))).toEqual(['until-found', 'until-found'])

    fireEvent.click(toggle)
    expect(renderedFlowKinds(view.container)).toEqual([
      'user', 'turn-process', 'context', 'assistant-step', 'assistant-step', 'turn-tail',
    ])
    expect(view.container.querySelector('[data-chat-flow-kind="system-prompt"]')).toBeNull()
    expect(members.map(member => member.getAttribute('hidden'))).toEqual([null, null])
  }))

  it('folds Context behind the process disclosure when it is the only member before the answer', () => {
    const h = makeHarness({
      nodes: [user(1, 'question'), context(2, 'runtime policy', 1), assistant(3, 'final answer', 1, 1)],
      turnEnds: new Map([[1, 4]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const toggle = view.getByRole('button', { name: '已完成' }) as HTMLButtonElement
    const members = [...view.container.querySelectorAll<HTMLElement>('[data-turn-process-member]')]

    expect(toggle.disabled).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('data-turn-process-tool-calls')).toBe('0')
    expect(toggle.getAttribute('data-turn-process-messages')).toBe('0')
    expect(toggle.getAttribute('data-turn-process-subagents')).toBe('0')
    expect(members.map(member => member.dataset.chatFlowKind)).toEqual(['context'])
    expect(members.map(member => member.getAttribute('hidden'))).toEqual(['until-found'])
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(members.map(member => member.getAttribute('hidden'))).toEqual([null])
    expect(view.getByText('final answer').closest('[hidden]')).toBeNull()
  })

  it.each(['compact', 'standard', 'detailed'] as const)(
    'preserves steering-separated process groups in %s mode after Turn completion', (mode) => {
      const nodes = [
        userInTurn(1, 'question', 1),
        reasoningAssistant(2, 'first analysis', 1, 1),
        assistant(3, 'first progress', 1, 2),
        steering(4, 'first direction', 1),
        reasoningAssistant(5, 'second analysis', 1, 3),
        assistant(6, 'second progress', 1, 4),
        steering(7, 'second direction', 1),
        reasoningAssistant(8, 'third analysis', 1, 5),
        assistant(9, 'final answer', 1, 6),
      ]
      const builder = new ChatSnapshotBuilder()
      const groups = new ConversationGroupStore<ProcessGroupData>()
      const state = new ProcessState()
      const project = (closed: boolean) => installGroupedSnapshot(builder, state, groups, chatSnapshotFixture({
        nodes,
        turnTimings: new Map([[1, { startTime: 0 }]]),
        turnEnds: new Map(closed ? [[1, 10]] : []),
      }))
      const h = makeHarness({ chat: project(false) }, { running: true })
      h.setGrouped(groups)
      h.setTranscriptView(mode)
      const view = render(<h.ChatView {...h.props} />)
      const roots = [...view.container.querySelectorAll<HTMLElement>('[data-chat-group-key]')]
      const headers = roots.map(root => root.querySelector<HTMLButtonElement>('[data-process-activity]')!)
      expect(roots).toHaveLength(3)

      act(() => { h.set({ chat: project(true), running: false }) })

      expect(roots.map(root => root.closest('[hidden]'))).toEqual([null, null, null])
      expect(turnProcessControl(view.container)?.disabled).toBe(true)
      const visibleOrder = (): HTMLElement[] => [...view.container.querySelectorAll<HTMLElement>(
        '[data-chat-group-key], [data-chat-flow-kind="steering"], [data-chat-group-part="response"]',
      )].filter(row => row.closest('[hidden]') === null)
      const order = visibleOrder()
      expect(order).toEqual([
        roots[0], view.getByText('first progress').closest('[data-chat-flow-kind]'),
        view.getByText('first direction').closest('[data-chat-flow-kind]'),
        roots[1], view.getByText('second progress').closest('[data-chat-flow-kind]'),
        view.getByText('second direction').closest('[data-chat-flow-kind]'),
        roots[2], view.getByText('final answer').closest('[data-chat-flow-kind]'),
      ])
      for (const next of ['compact', 'standard', 'detailed', mode] as const) {
        act(() => { h.setTranscriptView(next) })
        expect(visibleOrder()).toEqual(order)
        expect([...view.container.querySelectorAll('[data-chat-group-key]')]).toEqual(roots)
      }
      act(() => { h.setTranscriptView('compact') })
      fireEvent.click(headers[1]!)
      expect(headers.map(header => header.getAttribute('aria-expanded'))).toEqual(['false', 'true', 'false'])
      expect(roots[1]!.querySelector('[data-step-process-body]')?.hasAttribute('hidden')).toBe(false)
      expect(roots[1]!.querySelector('[data-turn-process-member]')?.hasAttribute('hidden')).toBe(false)
      expect(visibleOrder()).toEqual(order)
      fireEvent.click(headers[1]!)
      expect(headers.map(header => header.getAttribute('aria-expanded'))).toEqual(['false', 'false', 'false'])
      expect(visibleOrder()).toEqual(order)
    },
  )

  it('keeps a live Turn expanded and folds it once at turn/end', withClock(3_000, () => {
    const process = reasoningAssistant(2, 'inspect', 1, 1)
    const h = makeHarness({
      nodes: [user(1, 'question'), process],
      partial: { turn: 1, step: 2, blocks: [{ kind: 'text', text: 'streaming answer' }] },
      running: true,
      turnTimings: new Map([[1, { startTime: 0 }]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(turnProcessControl(view.container)).toBeNull()
    expect(runningContent(view.container)?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    const processRow = view.getByText('inspect').closest('[data-chat-flow-kind="assistant-step"]') as HTMLElement
    expect(processRow.getAttribute('hidden')).toBeNull()

    act(() => {
      h.set({
        nodes: [user(1, 'question'), process, assistant(4, 'settled answer', 1, 2)],
        partial: null,
        running: false,
        turnEnds: new Map([[1, 5]]),
      })
    })
    const toggle = turnProcessControl(view.container)!
    expect(runningContent(view.container)).toBeNull()
    expect(toggle.textContent).toBe('已完成，用时 5秒')
    expect(toggle.disabled).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(processRow.getAttribute('hidden')).toBe('until-found')
    fireEvent.click(toggle)
    act(() => { vi.advanceTimersByTime(1_000) })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toBe('已完成，用时 5秒')
    expect(processRow.getAttribute('hidden')).toBeNull()
  }))

  it('keeps a relay between its work groups when changing modes and folding a Turn', () => {
    const base = chatSnapshotFixture({
      nodes: [user(1, 'question'), reasoningAssistant(2, 'before work', 1, 1),
        reasoningAssistant(4, 'after work', 1, 2), assistant(5, 'answer', 1, 3)],
      turnEnds: new Map([[1, 6]]),
    })
    const relay: ChatNode<'tool-call'> = {
      key: 'tool-call:relay', id: 'relay', kind: 'tool-call', target: 'chat', anchorSeq: 3,
      location: { kind: 'turn', turn: base.timeline.turns.get(1)! }, visibility: 'visible', groupTree: 'turn',
      data: { root: toolResult(3, 'relay', 'send_agent_message') },
    }
    const source = new ChatSnapshotBuilder().replace({ nodes: [...base.nodes.values(), relay], timeline: base.timeline })
    const groups = new ConversationGroupStore<ProcessGroupData>()
    const chat = installGroupedSnapshot(new ChatSnapshotBuilder(), new ProcessState(), groups, source)
    const h = makeHarness({ chat })
    h.setGrouped(groups)
    const view = render(<h.ChatView {...h.props} />)
    const row = view.getByTestId('tool-seat-relay')
    const [before, after] = view.container.querySelectorAll('[data-chat-group-key]')
    expect(before!.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(row.compareDocumentPosition(after!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    for (const mode of ['standard', 'detailed', 'compact'] as const) {
      act(() => { h.setTranscriptView(mode) })
      expect(view.getByTestId('tool-seat-relay')).toBe(row)
      expect(row.closest('[data-chat-group-key], [data-turn-process-member], [hidden]')).toBeNull()
      expect(turnProcessControl(view.container)?.getAttribute('aria-expanded')).toBe('false')
      expect(before!.closest('[hidden]') ?? before!.querySelector('[data-turn-process-member][hidden]')).not.toBeNull()
    }
    fireEvent.click(turnProcessControl(view.container)!)
    expect(row.closest('[hidden]')).toBeNull()
    expect(turnProcessControl(view.container)?.getAttribute('aria-expanded')).toBe('true')
  })

  it('preserves whole-Turn folding and manual expansion across work-details modes', () => {
    const process = reasoningAssistant(2, 'inspect', 1, 1)
    const h = makeHarness({
      nodes: [user(1, 'question'), process, assistant(4, 'final answer', 1, 2)],
      turnEnds: new Map([[1, 5]]),
      turnTimings: new Map([[1, { startTime: 0, endTime: 5_000 }]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const processRow = view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:assistant:2"]')!
    expect(view.queryByText('inspect')).toBeNull()

    expect(turnProcessControl(view.container)?.getAttribute('aria-expanded')).toBe('false')
    expect(processRow.getAttribute('hidden')).toBe('until-found')

    const toggle = turnProcessControl(view.container)!
    for (const mode of ['standard', 'detailed', 'compact'] as const) {
      act(() => { h.setTranscriptView(mode) })
      expect(turnProcessControl(view.container)).toBe(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(processRow.getAttribute('hidden')).toBe('until-found')
    }
    fireEvent.click(toggle)
    for (const mode of ['standard', 'detailed', 'compact'] as const) {
      act(() => { h.setTranscriptView(mode) })
      expect(turnProcessControl(view.container)).toBe(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(processRow.getAttribute('hidden')).toBeNull()
      expect(view.getByText('inspect').closest('[data-chat-flow-kind="assistant-step"]')).toBe(processRow)
    }
  })

  it('folds a question reply with the surrounding process and reveals it on expansion', () => {
    const base = chatSnapshotFixture({
      nodes: [user(1, 'question'), assistant(2, 'inspect', 1, 1), assistant(4, 'final answer', 1, 2)],
      turnEnds: new Map([[1, 5]]),
      turnTimings: new Map([[1, { startTime: 0, endTime: 5_000 }]]),
    })
    const snapshot = new ChatSnapshotBuilder().replace({
      nodes: [...base.nodes.values(), {
        key: 'reply', id: 'reply', kind: 'question-reply', target: 'chat', anchorSeq: 3,
        location: { kind: 'turn', turn: base.timeline.turns.get(1)! }, visibility: 'visible', data: {},
      }],
      timeline: base.timeline,
    })
    const h = makeHarness({}, {}, snapshot)
    const view = render(<h.ChatView {...h.props} />)
    const reply = view.container.querySelector('[data-chat-flow-kind="question-reply"]')!
    expect(reply.getAttribute('hidden')).toBe('until-found')
    fireEvent.click(turnProcessControl(view.container)!)
    expect(reply.getAttribute('hidden')).toBeNull()
  })

  it('folds final-step reasoning under the fallback title when every summary count is zero', () => {
    const final = {
      ...assistant(3, 'final answer', 1, 1),
      blocks: [
        { kind: 'reasoning' as const, text: 'private analysis\nCheck the final decision' },
        { kind: 'text' as const, text: 'final answer' },
      ],
    }
    const h = makeHarness({
      nodes: [user(1, 'question'), final],
      turnEnds: new Map([[1, 4]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const toggle = view.getByRole('button', { name: '已完成' })
    const reasoning = view.container.querySelector<HTMLElement>('[data-turn-process-inline]')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(reasoning?.getAttribute('hidden')).toBe('until-found')
    expect(view.getByText('final answer')).toBeTruthy()
    fireEvent.click(toggle)
    const think = within(reasoning!).getByRole('button', { name: /^思考/ })
    expect(think.getAttribute('aria-expanded')).toBe('false')
    expect(reasoning?.getAttribute('hidden')).toBeNull()
    expect(view.queryByText(/Check the final decision/)).toBeNull()
    fireEvent.click(think)
    expect(think.getAttribute('aria-expanded')).toBe('true')
    expect(view.getByText(/Check the final decision/)).toBeTruthy()
  })

  it('folds a completed Turn even while the reader is away from the tail', () => {
    const first = reasoningAssistant(2, 'first thought', 1, 1)
    const h = makeHarness({
      nodes: [user(1, 'question'), first], running: true,
      turnTimings: new Map([[1, { startTime: 0 }]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 300, writable: true })
    const firstRow = view.getByText('first thought').closest('[data-chat-flow-kind="assistant-step"]') as HTMLElement
    readerScroll(scroller, 100)

    act(() => { h.set({
      nodes: [user(1, 'question'), first, assistant(4, 'new answer', 1, 2)],
      turnEnds: new Map([[1, 5]]),
    }) })
    const toggle = turnProcessControl(view.container)!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(firstRow.getAttribute('hidden')).toBe('until-found')
    expect(view.getByLabelText('回到底部')).toBeTruthy()
  })

  it('folds when the process controller first appears off-tail', () => {
    const process = reasoningAssistant(2, 'inspect the repository', 1, 1)
    const h = makeHarness({
      nodes: [user(1, 'question'), process],
      running: true,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(turnProcessControl(view.container)).toBeNull()
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 300, writable: true })
    const processRow = view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:assistant:2"]')!
    expect(processRow.getAttribute('hidden')).toBeNull()
    readerScroll(scroller, 100)

    act(() => { h.set({
      nodes: [
        user(1, 'question'),
        process,
        assistant(3, 'final answer', 1, 2),
      ],
      running: false,
      turnEnds: new Map([[1, 4]]),
    }) })
    const toggle = turnProcessControl(view.container)!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toBe('已完成')
    expect(view.container.querySelector('[data-chat-node-key="fixture:assistant:2"]')).toBe(processRow)
    expect(processRow.getAttribute('hidden')).toBe('until-found')
    expect(view.getByLabelText('回到底部')).toBeTruthy()
  })

  it('keeps a focused process row visible when a live Turn completes', withClock(2_000, () => {
    const process = reasoningAssistant(2, 'inspect the repository', 1, 1)
    const h = makeHarness({
      nodes: [user(1, 'question'), process],
      running: true,
      turnTimings: new Map([[1, { startTime: 0 }]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const processRow = view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:assistant:2"]')!
    const thinkToggle = within(processRow).getByRole('button', { name: /^思考/ })
    thinkToggle.focus()
    expect(document.activeElement).toBe(thinkToggle)

    act(() => { h.set({
      nodes: [
        user(1, 'question'),
        process,
        assistant(3, 'final answer', 1, 2),
      ],
      running: false,
      turnEnds: new Map([[1, 4]]),
    }) })
    const processToggle = turnProcessControl(view.container)!
    expect(processToggle.getAttribute('aria-expanded')).toBe('true')
    expect(processRow.getAttribute('hidden')).toBeNull()
    expect(document.activeElement).toBe(thinkToggle)

    fireEvent.click(processToggle)
    expect(document.activeElement).toBe(processToggle)
    expect(processToggle.getAttribute('aria-expanded')).toBe('false')
    expect(processRow.getAttribute('hidden')).toBe('until-found')
  }))

  it('folds a recorded Turn end independently of remaining history or a loaded start', () => {
    const h = makeHarness({
      nodes: [
        user(1, 'question'),
        reasoningAssistant(3, 'working', 1, 1),
        assistant(4, 'final answer', 1, 2),
      ],
      turnEnds: new Map([[1, 5]]),
      hasMore: true,
    })
    const view = render(<h.ChatView {...h.props} />)
    const row = view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:assistant:3"]')!
    const toggle = turnProcessControl(view.container)!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toBe(h.props.t('message.turnProcess.worked'))
    expect(row.getAttribute('hidden')).toBe('until-found')
    expect(view.getByText('final answer')).toBeTruthy()

    act(() => { h.set({ hasMore: false }) })
    expect(turnProcessControl(view.container)).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(row.getAttribute('hidden')).toBe('until-found')

    act(() => { h.set({
      hasMore: true,
      turnTimings: new Map([[1, { startTime: 0, endTime: 5_000 }]]),
    }) })
    expect(turnProcessControl(view.container)).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toBe(h.props.t('message.turnProcess.took') + formatRunDuration(5_000, h.props.t))
    expect(row.getAttribute('hidden')).toBe('until-found')
  })

  it.each([
    { grouped: false, manualOpen: false }, { grouped: false, manualOpen: true },
    { grouped: true, manualOpen: false }, { grouped: true, manualOpen: true },
  ])('retains paged Turn visibility before and after loading its start (grouped=$grouped, open=$manualOpen)', ({ grouped, manualOpen }) => {
    const source = chatSnapshotFixture({
      nodes: [reasoningAssistant(2, 'loaded reasoning'), toolResult(3, 'partial'), assistant(4, 'loaded final answer', 1, 2)],
      turnEnds: new Map([[1, 5]]),
    })
    const ended = source.timeline.turns.get(1)
    if (ended?.end === undefined || ended.start !== undefined) throw new Error('expected only a Turn end')
    const nodesAt = (turn: TurnLocation, nodes = source.nodes.values()) => nodes.map(node => (
      node.location.kind === 'turn' || node.location.kind === 'step'
        ? { ...node, location: { ...node.location, turn } }
        : node
    ))
    const builder = new ChatSnapshotBuilder()
    const snapshot = builder.replace({
      nodes: nodesAt(ended), timeline: { turnOrder: [1], turns: new Map([[1, ended]]) },
    })
    const state = new ProcessState()
    const groups = new ConversationGroupStore<ProcessGroupData>()
    const updateGroups = () => {
      const input = builder.groupInput()
      state.accept(input)
      const update = state.output()
      if (update !== null) groups.prepareAndInstall(update, input.readNode)
    }
    updateGroups()
    const h = makeHarness({ chat: snapshot, hasMore: true })
    if (grouped) h.setGrouped(groups)
    const view = render(<h.ChatView {...h.props} />)
    const toggle = view.getByRole('button', { name: h.props.t('message.turnProcess.worked') })
    const toolRow = () => view.container.querySelector<HTMLElement>('[data-chat-node-key="fixture:tool:partial"]')
    let group = view.container.querySelector<HTMLElement>('[data-chat-group-key]')
    for (const mode of ['compact', 'standard', 'detailed'] as const) {
      act(() => { h.setTranscriptView(mode) })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      if (grouped) {
        expect(group?.getAttribute('hidden')).toBe('until-found')
        expect(toolRow()).toBeNull()
      } else expect(toolRow()?.getAttribute('hidden')).toBe('until-found')
      expect(view.getByText('loaded final answer')).toBeTruthy()
    }
    if (manualOpen) fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe(String(manualOpen))
    if (grouped) {
      expect(group?.hasAttribute('hidden')).toBe(!manualOpen)
      expect(toolRow()).toBeNull()
    }
    const beforePageGroup = group
    const groupToggle = group?.querySelector<HTMLButtonElement>('[data-process-activity]')
    if (grouped && manualOpen) {
      act(() => { h.setTranscriptView('standard') })
      fireEvent.click(groupToggle!)
      expect(groupToggle?.getAttribute('aria-expanded')).toBe('true')
    }

    const beforePageRow = toolRow()
    const expectedHidden = grouped && !manualOpen ? undefined : !manualOpen
    expect(beforePageRow?.hasAttribute('hidden')).toBe(expectedHidden)
    let older = source
    let paged = ended
    act(() => {
      older = chatSnapshotFixture({
        nodes: [reasoningAssistant(1, 'earlier loaded reasoning'), ...source.legacy.nodes],
        turnEnds: new Map([[1, 5]]),
      }, source)
      const turn = older.timeline.turns.get(1)
      if (turn?.end === undefined || turn.start !== undefined) throw new Error('expected start to remain outside the page')
      paged = turn
      const next = builder.apply({
        upserts: nodesAt(paged, older.nodes.values()), timeline: { turnOrder: [1], turns: new Map([[1, paged]]) }, changedTurns: [1],
      })
      updateGroups()
      builder.publish()
      groups.publish()
      h.set({ chat: next, hasMore: true })
    })
    const row = toolRow()
    group = view.container.querySelector<HTMLElement>('[data-chat-group-key]')
    expect(row).toBe(beforePageRow)
    expect(group).toBe(beforePageGroup)
    if (grouped && manualOpen) {
      expect(group?.querySelector('[data-process-activity]')).toBe(groupToggle)
      expect(groupToggle?.getAttribute('aria-expanded')).toBe('true')
    }
    expect(turnProcessControl(view.container)).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe(String(manualOpen))
    expect(row?.hasAttribute('hidden')).toBe(expectedHidden)
    if (grouped) expect(group?.hasAttribute('hidden')).toBe(!manualOpen)
    expect(view.container.querySelector('[data-chat-node-key="fixture:assistant:1"]')?.hasAttribute('hidden')).toBe(expectedHidden)
    expect(view.getByText('loaded final answer')).toBeTruthy()

    const complete: TurnLocation = {
      ...paged, start: { type: 'turn/start', seq: SessionSeq(0), time: 1_000, data: { turn: 1 } },
    }
    act(() => {
      const next = builder.apply({
        upserts: nodesAt(complete, older.nodes.values()), timeline: { turnOrder: [1], turns: new Map([[1, complete]]) }, changedTurns: [1],
      })
      updateGroups()
      builder.publish()
      groups.publish()
      h.set({ chat: next, hasMore: true })
    })
    expect(turnProcessControl(view.container)).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe(String(manualOpen))
    expect(view.container.querySelector('[data-chat-node-key="fixture:tool:partial"]')).toBe(row)
    expect(row?.hasAttribute('hidden')).toBe(expectedHidden)
    if (grouped) {
      expect(view.container.querySelector('[data-chat-group-key]')).toBe(group)
      expect(group?.hasAttribute('hidden')).toBe(!manualOpen)
    }
    expect(toggle.textContent).toBe(h.props.t('message.turnProcess.took') + formatRunDuration(4_000, h.props.t))
    act(() => { h.set({ hasMore: false }) })
    expect(toggle.getAttribute('aria-expanded')).toBe(String(manualOpen))
    if (!manualOpen) fireEvent.click(toggle)
    if (grouped && !manualOpen) fireEvent.click(groupToggle!)
    expect(view.getByText('earlier loaded reasoning').closest('[hidden]')).toBeNull()
    expect(view.getByText('loaded reasoning').closest('[hidden]')).toBeNull()
    expect(toolRow()?.textContent).toContain('bash:partial')
    expect(toolRow()?.closest('[data-chat-group-key]')).toBe(group)
  })

  it('withholds process controls without a loaded Turn boundary and folds completed groups', () => {
    const h = makeHarness({
      nodes: [user(9, 'visible question'), assistant(10, 'visible answer', 2)],
      hasMore: true,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(turnProcessControl(view.container)).toBeNull()

    act(() => {
      h.set({
        nodes: [
          user(1, 'older question'),
          reasoningAssistant(2, 'older first thought', 1, 1),
          assistant(4, 'older final answer', 1, 2),
          user(9, 'visible question'),
          assistant(10, 'visible answer', 2),
        ],
        turnEnds: new Map([[1, 5]]),
        turnTimings: new Map([[1, { startTime: 0, endTime: 5_000 }]]),
        hasMore: false,
      })
    })

    const toggle = turnProcessControl(view.container)!
    const member = view.container.querySelector<HTMLElement>('[data-turn-process-member]')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(member?.getAttribute('hidden')).toBe('until-found')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(member?.getAttribute('hidden')).toBeNull()
  })

  it('refreshes process layout without reordering when the final page only changes Turn data', () => {
    const source = chatSnapshotFixture({
      nodes: [
        user(1, 'question'),
        context(2, 'runtime policy', 1),
        reasoningAssistant(3, 'working', 1, 1),
        assistant(4, 'final answer', 1, 2),
      ],
      turnEnds: new Map([[1, 5]]),
      turnTimings: new Map([[1, { startTime: 0, endTime: 5_000 }]]),
    })
    const process = source.nodes.values()
      .find((candidate): candidate is ChatNode<'turn-process'> => candidate.kind === 'turn-process')
    if (process === undefined
      || (process.location.kind !== 'turn' && process.location.kind !== 'step')
      || process.data.answerAnchorSeq === null) throw new Error('fixture lacks a completed Turn process')
    const turnData = process.location.turn.data as typeof process.location.turn.data & {
      set(key: 'turn-process', value: TurnProcessSpec): void
      publish(): void
    }
    const partialSpec = { ...process.data, processStartSeq: process.data.answerAnchorSeq }
    turnData.set('turn-process', partialSpec)
    const partialProcess = { ...process, data: partialSpec }
    const builder = new ChatSnapshotBuilder()
    const partial = builder.replace({
      nodes: source.nodes.values().map(node => node.key === process.key ? partialProcess : node),
      timeline: source.timeline,
    })
    const h = makeHarness({ chat: partial, hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    const toggle = turnProcessControl(view.container)!
    const processRow = view.getByText('working').closest('[data-chat-flow-kind="assistant-step"]')!
    expect(toggle.textContent).toBe('已完成，用时 5秒')
    expect(toggle.disabled).toBe(true)
    expect(toggle.getAttribute('aria-expanded')).toBeNull()
    expect(processRow.hasAttribute('hidden')).toBe(false)

    const beforeKeys = partial.locations.getTurn(1)
    const completeSpec = { ...partialSpec, processStartSeq: 2 }
    turnData.set('turn-process', completeSpec)
    const complete = builder.apply({
      upserts: [{ ...partialProcess, data: completeSpec }],
      timeline: source.timeline,
    })
    expect(complete.order).toBe(partial.order)
    expect(complete.nodes).toBe(partial.nodes)
    expect(complete.locations.getTurn(1)).not.toBe(beforeKeys)
    expect(complete.order.map(key => complete.nodes.get(key)?.kind)).toEqual([
      'user', 'turn-process', 'context', 'assistant-step', 'assistant-step', 'turn-tail',
    ])

    act(() => {
      turnData.publish()
      builder.publish()
      h.set({ chat: complete, hasMore: false })
    })
    expect(turnProcessControl(view.container)).toBe(toggle)
    expect(toggle.disabled).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(processRow.getAttribute('hidden')).toBe('until-found')
    expect(view.getByText('final answer').closest('[hidden]')).toBeNull()
  })

  it('keeps a manual expansion when the reader returns from another view', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2_000, writable: true, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, writable: true, configurable: true })
    Object.defineProperty(host, 'scrollTop', { value: 0, writable: true, configurable: true })
    document.body.appendChild(host)
    try {
      const first = reasoningAssistant(2, 'first thought', 1, 1)
      const h = makeHarness({
        nodes: [user(1, 'question'), first, assistant(4, 'new answer', 1, 2)],
        turnEnds: new Map([[1, 5]]),
        turnTimings: new Map([[1, { startTime: 0, endTime: 5_000 }]]),
      })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      fireEvent.click(turnProcessControl(view.container)!)
      expect(turnProcessControl(view.container)?.getAttribute('aria-expanded')).toBe('true')

      view.rerender(<div />)
      view.rerender(<h.ChatView {...h.props} />)
      expect(turnProcessControl(view.container)?.getAttribute('aria-expanded')).toBe('true')
    } finally {
      host.remove()
    }
  })

  it('withholds assistant IconActions while the turn is still running', () => {
    const h = makeHarness({
      runningCalls: [runningCall('a')],
      nodes: [
        user(1, 'first'),
        assistant(2, 'previous answer', 1),
        user(4, 'second'),
        assistant(5, 'mid-turn text', 2),
      ],
      // Boundary seqs follow the log: a turn/end is strictly after its own nodes.
      turnEnds: new Map([[1, 3]]),
    }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    // 2 user + the settled turn-1 tail, which keeps its seat while a later
    // turn runs; turn 2's narration stays chrome-free while its tool runs, so
    // the footer never appears and then moves.
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(3)
    expect(view.getByText('mid-turn text')).toBeTruthy()
    // turn/end lands: the same node becomes the settled answer and takes the seat.
    act(() => {
      h.setSession({ running: false })
      h.setChat({ runningCalls: [], turnEnds: new Map([[1, 3], [2, 6]]) })
    })
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(4)
  })

  it('the assistant footer omits turn run time', () => {
    const h = makeHarness({
      nodes: [
        user(1, 'hi'), // time 1_000
        assistant(2, 'mid-turn text', 1, 1),
        assistant(16, 'final answer', 1, 2),
        toolResult(18, 'trailing'),
      ],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 20_000 }]]),
      turnEnds: new Map([[1, 20]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    // The exact turn/end includes trailing tool activity after the final text.
    expect(view.container.querySelector('[data-turn-tail="1"]')?.textContent).not.toContain('已完成，用时 19秒')
  })

  it('the assistant footer omits hour-scale run time', () => {
    const h = makeHarness({
      nodes: [
        user(1, 'hi'),
        assistant(2, 'mid-turn text', 1, 1),
        assistant(16, 'final answer', 1, 2),
        toolResult(18, 'trailing'),
      ],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 3_904_000 }]]),
      turnEnds: new Map([[1, 20]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.container.querySelector('[data-turn-tail="1"]')?.textContent)
      .not.toContain('已完成，用时 1小时5分3秒')
  })

  it('the settled footer shows usage only in Detailed mode', () => {
    const first: AssistantMessageNode = {
      kind: 'assistant', seq: 2, time: 2_000, turn: 1, step: 1, blocks: [{ kind: 'text', text: 'mid' }],
      timing: { stepStartTime: 1_000, firstTokenTime: 2_200, completedTime: 5_200 },
      usage: { outputTokens: 40 },
    }
    const second: AssistantMessageNode = {
      kind: 'assistant', seq: 16, time: 16_000, turn: 1, step: 2, blocks: [{ kind: 'text', text: 'final' }],
      timing: { stepStartTime: 10_000, firstTokenTime: 10_200, completedTime: 12_200 },
      usage: { outputTokens: 60 },
    }
    const h = makeHarness({
      nodes: [user(1, 'hi'), first, second],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 20_000 }]]),
      turnEnds: new Map([[1, 20]]),
      turnUsages: new Map([[1, {
        uncachedInputTokens: 5_060,
        cacheReadTokens: 4_940,
        outputTokens: 100,
        totalTokens: 10_100,
      }]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    // The usage pill carries the compact total; cache hit stays dialog-only.
    const trigger = view.getByRole('button', { name: /用量 10\.1K tok/ })
    expect(trigger.textContent).toBe('用量 10.1K tok')
    expect(view.queryByRole('dialog')).toBeNull()
    fireEvent.click(trigger)
    const dialog = view.getByRole('dialog')
    expect(dialog.getAttribute('aria-label')).toBe('本轮用量')
    expect(dialog.firstChild?.textContent).toBe('本轮用量10,100 tok')
    expect(dialog.textContent).toContain('缓存命中49.4%')
    expect(dialog.textContent).toContain('未缓存输入5,060 tok')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.queryByRole('dialog')).toBeNull()
    const footer = view.container.querySelector<HTMLElement>('[data-turn-tail="1"]')!
    expect(within(footer).queryByRole('button', { name: /用时/ })).toBeNull()
    expect(turnProcessControl(view.container)?.textContent).toBe('已完成，用时 19秒')
    act(() => { h.setPerformanceUsage('compact') })
    expect(view.queryByRole('button', { name: /用量/ })).toBeNull()
    act(() => { h.setPerformanceUsage('detailed') })
    expect(view.getByRole('button', { name: /用量/ })).toBeTruthy()
  })

  it('summarizes an interrupted turn as stopped, without elapsed time, and keeps it open', () => {
    const answer: AssistantMessageNode = {
      kind: 'assistant', seq: 2, time: 2_000, turn: 1, step: 1, blocks: [{ kind: 'text', text: 'answer' }],
    }
    const h = makeHarness({ chat: chatSnapshotFixture({
      nodes: [user(1, 'hi'), answer, turnError(3, 'INTERRUPTED')],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 20_000 }]]),
      turnEnds: new Map([[1, 3]]),
      turnEndReasons: new Map([[1, { kind: 'interrupted' }]]),
    }) })
    const view = render(<h.ChatView {...h.props} />)
    const control = turnProcessControl(view.container)
    expect(control?.textContent).toBe('已停止')
    expect(control?.disabled).toBe(true)
    expect(view.getByText('任务已停止')).toBeTruthy()
  })

  it('withholds the usage-details trigger when turn usage is outside the window', () => {
    const settled: AssistantMessageNode = {
      kind: 'assistant', seq: 2, time: 2_000, turn: 1, step: 1, blocks: [{ kind: 'text', text: 'answer' }],
      timing: { stepStartTime: 1_000, firstTokenTime: 2_200, completedTime: 5_200 },
      usage: { outputTokens: 40 },
    }
    const h = makeHarness({
      nodes: [user(1, 'hi'), settled],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 20_000 }]]),
      turnEnds: new Map([[1, 20]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const footer = view.container.querySelector<HTMLElement>('[data-turn-tail="1"]')!
    expect(within(footer).queryByRole('button', { name: /用时/ })).toBeNull()
    expect(turnProcessControl(view.container)?.textContent).toBe('已完成，用时 19秒')
    expect(view.queryByRole('button', { name: /用量/ })).toBeNull()
  })

  it('withholds ttft and throughput while the turn is still running', () => {
    const settled: AssistantMessageNode = {
      kind: 'assistant', seq: 2, time: 2_000, turn: 1, step: 1, blocks: [{ kind: 'text', text: 'answer' }],
      timing: { stepStartTime: 1_000, firstTokenTime: 1_500, completedTime: 2_000 },
      usage: { outputTokens: 10 },
    }
    const h = makeHarness({
      nodes: [user(1, 'hi'), settled],
      turnTimings: new Map([[1, { startTime: 1_000 }]]),
      turnEnds: new Map(),
    }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText(/首 token|tok\/s/)).toBeNull()
  })

  it('keeps only the latest turn tail actions permanently visible', () => {
    const h = makeHarness({
      nodes: [
        user(1, 'hi'),
        assistant(2, 'answer'),
        user(4, 'again'),
        assistant(5, 'later answer', 2),
      ],
      turnTimings: new Map([
        [1, { startTime: 1_000, endTime: 2_000 }],
        [2, { startTime: 4_000, endTime: 5_000 }],
      ]),
      turnEnds: new Map([[1, 3], [2, 6]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const tails = view.container.querySelectorAll('[data-turn-tail]')
    expect(new Map([...tails].map(tail => [
      tail.getAttribute('data-turn-tail'), tail.getAttribute('data-actions-reveal'),
    ]))).toEqual(new Map([['1', 'hover'], ['2', 'always']]))
    expect(view.container.querySelectorAll('[data-chat-flow-kind="user"]')).toHaveLength(2)
  })

  it('the run-time label is withheld when the turn start is outside the window', () => {
    const h = makeHarness({
      nodes: [assistant(16, 'tail without trigger')],
      turnEnds: new Map([[1, 16]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText(/用时/)).toBeNull()
  })

  it('enables fork only on the finalized assistant at the completed transcript tail', () => {
    const h = makeHarness({
      nodes: [user(1, 'question'), assistant(2, 'answer')],
      turnEnds: new Map([[1, 3]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    // The user bubble offers no branch; the settled answer's is live.
    const buttons = view.getAllByRole('button', { name: '在新对话中分支' })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(buttons[0]!)
    expect(h.forkAt).toHaveBeenCalledOnce()
    const [seq, turn] = h.forkAt.mock.calls[0]!
    expect([seq, turn?.end?.seq]).toEqual([3, 3])
  })

  it('supplies the rendered Turn to a keyed renderer calling forkAt with only a sequence', () => {
    const h = makeHarness({ nodes: [user(1, 'prompt'), assistant(2, 'answer')], turnEnds: new Map([[1, 3]]) })
    h.setNodeRenderer((_name, owner) => owner.node.kind === 'turn-tail'
      ? <button type="button" onClick={() => { owner.forkAt(3) }}>Legacy fork</button> : null)
    render(<h.ChatView {...h.props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Legacy fork' }))
    expect(h.forkAt).toHaveBeenCalledOnce()
    const [seq, turn] = h.forkAt.mock.calls[0]!
    expect([seq, turn?.end?.seq]).toEqual([3, 3])
  })

  it('separates inherited history from the forked Session\'s own messages', () => {
    const base = chatSnapshotFixture({ nodes: [user(1, 'inherited question'), user(3, 'own question')] })
    const divider: ChatNode<'inherited-history'> = {
      key: 'fixture:inherited-history', id: 'inherited-history', target: 'chat', kind: 'inherited-history',
      anchorSeq: 2, visibility: 'visible', location: { kind: 'session' }, data: {},
    }
    const chat = new ChatSnapshotBuilder().replace({ nodes: [...base.nodes.values(), divider], timeline: base.timeline })
    const h = makeHarness({}, {}, chat)
    const view = render(<h.ChatView {...h.props} />)
    const separator = view.getByRole('separator', { name: '以上为继承的历史消息' })
    const inherited = view.getByText('inherited question')
    const own = view.getByText('own question')
    expect(inherited.compareDocumentPosition(separator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(separator.compareDocumentPosition(own) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(separator.querySelector('[data-icon="dsw-icon-branch-outline-regular"]')).not.toBeNull()
  })

  it('draws no divider in a rewind child, whose inherited history is its own', () => {
    const base = chatSnapshotFixture({ nodes: [user(1, 'inherited question'), user(3, 'own question')] })
    const divider: ChatNode<'inherited-history'> = {
      key: 'fixture:inherited-history', id: 'inherited-history', target: 'chat', kind: 'inherited-history',
      anchorSeq: 2, visibility: 'visible', location: { kind: 'session' }, data: {},
    }
    const chat = new ChatSnapshotBuilder().replace({ nodes: [...base.nodes.values(), divider], timeline: base.timeline })
    const h = makeHarness({}, {}, chat, { [SID]: { id: SID, origin: 'rewind', parentId: 'source' as SessionId } as SessionListState['byId'][SessionId] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByRole('separator', { name: '以上为继承的历史消息' })).toBeNull()
    view.getByText('inherited question')
    view.getByText('own question')
  })

  it('requests no older pages and keeps the whole-log outline out of the rail while inherited history is folded', async () => {
    const base = chatSnapshotFixture({
      nodes: [userInTurn(6, 'own question', 3), assistant(7, 'own answer', 3),
        userInTurn(9, 'own follow-up', 4), assistant(10, 'own second answer', 4)],
      turnEnds: new Map([[3, 7], [4, 10]]),
    })
    const divider: ChatNode<'inherited-history'> = {
      key: 'fixture:inherited-history', id: 'inherited-history', target: 'chat', kind: 'inherited-history',
      anchorSeq: 5, visibility: 'visible', location: { kind: 'session' }, data: {},
    }
    const chat = new ChatSnapshotBuilder().replace({ nodes: [divider, ...base.nodes.values()], timeline: base.timeline })
    const h = makeHarness({}, { hasMore: true }, chat)
    h.setOutline([{ turn: 1, seq: 1, prompt: 'inherited question', response: 'inherited answer' }])
    h.setInheritedHistoryFolded(true)
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByRole('button', { name: '加载更早' })).toBeNull()
    const rail = within(await view.findByRole('navigation', { name: '轮次导航' }))
    rail.getByRole('button', { name: '跳转到第 3 轮' })
    expect(rail.queryByRole('button', { name: '加载并跳转到第 1 轮' })).toBeNull()

    act(() => { h.setInheritedHistoryFolded(false) })
    view.getByRole('button', { name: '加载更早' })
    await waitFor(() => { rail.getByRole('button', { name: '加载并跳转到第 1 轮' }) })
    expect(h.loadOlder).not.toHaveBeenCalled()
  })

  it('disables fork when the indexed Turn has a later steering Node', () => {
    const base = chatSnapshotFixture({
      nodes: [user(1, 'question'), assistant(2, 'answer')],
      turnEnds: new Map([[1, 4]]),
    })
    const later: ChatNode<'steering'> = {
      key: 'fixture:steering:3', id: '3', target: 'chat', kind: 'steering',
      anchorSeq: 3, visibility: 'visible',
      location: { kind: 'turn', turn: base.timeline.turns.get(1)! },
      data: steering(3, 'change direction', 1),
    }
    const builder = new ChatSnapshotBuilder()
    const chat = builder.replace({ nodes: [...base.nodes.values(), later], timeline: base.timeline })
    const h = makeHarness({}, {}, chat)
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('change direction')).toBeTruthy()
    expect(chat.locations.getTurn(1)).toContain(later.key)
    const branch = view.getByRole('button', { name: '在新对话中分支' })
    expect(branch.getAttribute('aria-disabled')).toBe('true')
    fireEvent.pointerDown(branch, { pointerType: 'touch' })
    fireEvent.click(branch)
    expect(h.forkAt).not.toHaveBeenCalled()
    expect(view.getByRole('tooltip', { hidden: true }).textContent).toBe(h.props.t('message.branchUnavailable'))
    fireEvent.pointerDown(branch, { pointerType: 'touch' })
    fireEvent.click(branch)
    expect(view.queryByRole('tooltip', { hidden: true })).toBeNull()
  })

  it('offers user-message actions to each durable user message with its id, and none to steering or synthetic rows', () => {
    const base = chatSnapshotFixture({
      nodes: [user(1, 'question'), assistant(2, 'answer')],
      turnTimings: new Map([[1, { startTime: 0 }]]),
      turnEnds: new Map([[1, 4]]),
    })
    const turn = base.timeline.turns.get(1)!
    const messageId = brandString<MessageId>('m1')
    const prompt: ChatNode<'user'> = {
      key: 'fixture:user:1', id: '1', target: 'chat', kind: 'user',
      anchorSeq: 1, visibility: 'visible', location: { kind: 'turn', turn }, data: { ...user(1, 'question'), messageId },
    }
    const mid: ChatNode<'steering'> = {
      key: 'fixture:steering:3', id: '3', target: 'chat', kind: 'steering',
      anchorSeq: 3, visibility: 'visible', location: { kind: 'turn', turn }, data: steering(3, 'change direction', 1),
    }
    const chat = new ChatSnapshotBuilder().replace({
      nodes: [prompt, ...[...base.nodes.values()].filter(node => node.kind !== 'user'), mid], timeline: base.timeline,
    })
    const h = makeHarness({}, {}, chat)
    const view = render(<h.ChatView {...h.props} />)
    // The durable prompt offers the actions; the steering message does not.
    expect(view.container.querySelectorAll('[data-user-action-probe]')).toHaveLength(1)
    expect(h.userActionOwners).toEqual([{ messageId }])
    view.unmount()
    // A synthetic projection carries no messageId, so it addresses no durable message and offers no actions.
    const synthetic = new ChatSnapshotBuilder().replace({
      nodes: [{ ...prompt, data: user(1, 'question') }, mid], timeline: base.timeline,
    })
    const none = makeHarness({}, {}, synthetic)
    const syntheticView = render(<none.ChatView {...none.props} />)
    expect(syntheticView.container.querySelectorAll('[data-user-action-probe]')).toHaveLength(0)
    expect(none.userActionOwners).toEqual([])
  })

  it('keeps final content actions but disables branch when Tool and interrupted Think follow it', () => {
    const interruptedThink: AssistantMessageNode = {
      kind: 'assistant', seq: 4.1, time: 4_100, turn: 1, step: 2,
      blocks: [{ kind: 'reasoning', text: 'bad path' }], interrupted: true,
    }
    const h = makeHarness({
      nodes: [user(1, 'question'), assistant(2, 'answer'), toolResult(3, 'a'), interruptedThink],
      turnEnds: new Map([[1, 5]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(2)
    const buttons = view.getAllByRole('button', { name: '在新对话中分支' })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(buttons[0]!)
    expect(h.forkAt).not.toHaveBeenCalled()
  })

  it('omits the Turn Tail branch action when the Session access snapshot excludes session/fork', () => {
    const h = makeHarness({ nodes: [user(1, 'question'), assistant(2, 'answer')], turnEnds: new Map([[1, 3]]) })
    const useAccess = vi.fn((endpoint: string) => endpoint !== 'session/fork')
    // Chat Node renderers read the harness's standard props object, so the override goes there.
    Object.assign(h.props, { useAccess })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getAllByRole('button', { name: '复制' }).length).toBeGreaterThan(0)
    expect(view.queryByRole('button', { name: '在新对话中分支' })).toBeNull()
    expect(useAccess).toHaveBeenCalledWith('session/fork')
  })

  it('renders assistant Markdown across history, streaming, final, and interrupted states while user text stays literal', () => {
    const markdown = '# Rendered\n\n- **one**\n- `two`'
    const h = makeHarness({ nodes: [user(1, markdown), assistant(2, markdown)] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.container.querySelectorAll('h1')).toHaveLength(1)
    const literal = view.getByText((_content, element) => (
      element?.tagName === 'SPAN' && element.childElementCount === 0 && element.textContent === markdown
    ))
    expect(literal.querySelector('h1')).toBeNull()

    act(() => {
      h.setChat({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: markdown }] } })
    })
    expect(view.container.querySelectorAll('h1')).toHaveLength(2)
    expect(view.container.querySelector('[data-streaming="true"] h1')?.textContent).toBe('Rendered')

    act(() => {
      h.setChat({
        nodes: [user(1, markdown), assistant(2, markdown), assistant(3, markdown)],
        partial: null,
      })
    })
    expect(view.container.querySelectorAll('h1')).toHaveLength(2)
    expect(view.container.querySelector('[data-streaming="true"]')).toBeNull()

    act(() => {
      h.setChat({
        nodes: [
          user(1, markdown),
          assistant(2, markdown, 1, 1),
          { ...assistant(3, markdown, 1, 2), interrupted: true },
        ],
      })
    })
    expect(view.getByText('已停止')).toBeTruthy()
    expect(view.container.querySelectorAll('h1')).toHaveLength(2)
  })

  it('hands each final-language fence to the Chat fence slot', () => {
    const markdown = '```TS\nconst a = 1\n```'
    const h = makeHarness({ nodes: [user(1, markdown), assistant(2, markdown)] })
    render(<h.ChatView {...h.props} />)
    expect(h.fenceCalls).toContainEqual({ owner: { lang: 'ts', code: 'const a = 1', streaming: false }, entryKey: 'ts' })
    expect(document.querySelector('.md-code-block pre')?.textContent).toBe('const a = 1')
  })

  it('streaming partial frames update the tail without replacing a sibling Tool row', () => {
    const h = makeHarness({
      nodes: [user(1, 'q'), assistant(2, 'old answer'), toolResult(3, 'a')],
    })
    const view = render(<h.ChatView {...h.props} />)
    const tool = view.getByTestId('tool-seat-a')
    const beforeHtml = tool.innerHTML
    act(() => {
      h.setChat({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: 'streaming…' }] } })
    })
    act(() => {
      h.setChat({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: 'streaming… more' }] } })
    })
    expect(view.getByText('streaming… more')).toBeTruthy()
    expect(view.getByTestId('tool-seat-a')).toBe(tool)
    expect(tool.innerHTML).toBe(beforeHtml)
  })

  it('streaming leaves neighbor tool rows and history items at zero re-renders', () => {
    const h = makeHarness({
      nodes: [user(1, 'q'), assistant(2, 'old'), toolResult(3, 'a')],
    })
    // Count renderSlot invocations: the memo boundary holds when CallRow does
    // not re-render, so the row's renderSlot call count freezes during chunks.
    let rowRenders = 0
    h.setNodeRenderer((key, owner) => {
      if (key !== 'conversation.chat.node'
        || owner.node.kind !== 'tool-call') return null
      rowRenders += 1
      return <div data-testid="counting-row" />
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByTestId('counting-row')).toBeTruthy()
    const afterMount = rowRenders
    act(() => {
      h.setChat({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: 'chunk1' }] } })
    })
    act(() => {
      h.setChat({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: 'chunk1 chunk2' }] } })
    })
    expect(rowRenders).toBe(afterMount)
  })

  it('hands running calls to a live Tool group', withClock(2_000, () => {
    const h = makeHarness({
      runningCalls: [runningCall('r1')],
      turnTimings: new Map([[2, { startTime: 0 }]]),
    }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByTestId('tool-seat-r1')).toBeTruthy()
    expect(h.toolOwners[0]?.block).toMatchObject({ callId: 'r1', argsRaw: '{"command":"cmd-r1"}' })
    expect(view.getByRole('status').textContent).toBe('深度求索中')
    expect(turnProcessControl(view.container)).toBeNull()
    expect(runningContent(view.container)?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
  }))

  it('keeps the Tool renderer mounted when a running call settles into log order', () => {
    const mounted = vi.fn()
    const unmounted = vi.fn()
    function StatefulToolNode({ node }: { readonly node: ChatNode<'tool-call'> }) {
      useEffect(() => {
        mounted()
        return () => { unmounted() }
      }, [])
      const root = node.data.root
      return (
        <div data-testid="stateful-tool" data-state={'kind' in root ? 'settled' : 'running'}>
          {root.callId}
        </div>
      )
    }

    const h = makeHarness({
      nodes: [user(1, 'q'), assistant(4, 'later')],
      runningCalls: [runningCall('r1')],
    }, { running: true })
    h.setNodeRenderer((key, owner, opts) => {
      const routed = owner
      return key === 'conversation.chat.node' && routed.node.kind === 'tool-call'
        ? <StatefulToolNode node={routed.node} />
        : opts.fallback ?? null
    })
    const view = render(<h.ChatView {...h.props} />)
    const tool = view.getByTestId('stateful-tool')
    const row = view.container.querySelector('[data-chat-flow-key="fixture:tool:r1"]')
    expect(tool.dataset.state).toBe('running')
    expect(mounted).toHaveBeenCalledTimes(1)

    act(() => {
      h.setChat({
        nodes: [user(1, 'q'), toolResult(3, 'r1'), assistant(4, 'later')],
        runningCalls: [],
      })
      h.setSession({ running: false })
    })

    expect(view.getByTestId('stateful-tool')).toBe(tool)
    expect(view.container.querySelector('[data-chat-flow-key="fixture:tool:r1"]')).toBe(row)
    expect(tool.dataset.state).toBe('settled')
    expect(mounted).toHaveBeenCalledTimes(1)
    expect(unmounted).not.toHaveBeenCalled()
  })

  it('the running clock uses turn/start, ignores steering, and stays out of the live region', withClock(126_000, () => {
    const startTime = 1_000
    const trigger = { ...userInTurn(1, 'go', 1), time: 120_000 }
    const h = makeHarness(
      { nodes: [trigger], turnTimings: new Map([[1, { startTime }]]) },
      { running: true },
    )
    const view = render(<h.ChatView {...h.props} />)
    const status = view.getByRole('status')
    const content = runningContent(view.container)!
    expect(content.textContent).toMatch(/^深度求索中，用时 \d+分\d+秒 ···$/)
    expect(turnProcessControl(view.container)).toBeNull()
    expect(status.textContent).toBe('深度求索中')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.getAttribute('aria-atomic')).toBe('true')
    expect(content.closest('[aria-live]')).toBeNull()
    expect(view.container.querySelector('[data-chat-flow-kind="assistant-step"]')).toBeNull()
    act(() => {
      h.setSession({ testInbox: { 'next-turn': [], 'next-step': [{
        id: 'steering-occurrence' as never,
        content: [{ type: 'text', text: 'also' }],

        role: 'user', source: { kind: 'user' },
      }] } })
    })
    expect(content.textContent).toMatch(/^深度求索中，用时 \d+分\d+秒 ···$/)
    const beforeTick = content.textContent
    act(() => { vi.advanceTimersByTime(2_000) })
    expect(content.textContent).toMatch(/^深度求索中，用时 \d+分\d+秒 ···$/)
    expect(content.textContent).not.toBe(beforeTick)
    expect(view.getByRole('status')).toBe(status)
    expect(status.textContent).toBe('深度求索中')
    act(() => {
      h.setSession({ testInbox: { 'next-turn': [], 'next-step': [] } })
      h.setChat({ nodes: [trigger, { ...steering(2, 'also', 1), time: 128_000 }] })
    })
    expect(runningContent(view.container)).toBe(content)
    expect(content.textContent).toMatch(/^深度求索中，用时 \d+分\d+秒 ···$/)
    expect(view.getByText('also').closest('[data-pending-steering]')).toBeNull()
    act(() => { vi.advanceTimersByTime(1_000) })
    expect(content.textContent).toMatch(/^深度求索中，用时 \d+分\d+秒 ···$/)
    expect(status.textContent).toBe('深度求索中')
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  }))

  it('the running clock freezes while the connection is recovering', withClock(10_000, () => {
    const h = makeHarness(
      { nodes: [{ ...userInTurn(1, 'go', 1), time: 2_000 }], turnTimings: new Map([[1, { startTime: 1_000 }]]) },
      { running: true },
    )
    const view = render(<h.ChatView {...h.props} />)
    const content = runningContent(view.container)!
    expect(content.textContent).toBe('深度求索中，用时 9秒 ···')
    act(() => { h.setConnection('connecting') })
    act(() => { vi.advanceTimersByTime(5_000) })
    expect(content.textContent).toBe('深度求索中，用时 9秒 ···')
    act(() => { h.setConnection('disconnected') })
    act(() => { vi.advanceTimersByTime(5_000) })
    expect(content.textContent).toBe('深度求索中，用时 9秒 ···')
    act(() => { h.setConnection('connected') })
    expect(content.textContent).toBe('深度求索中，用时 19秒 ···')
  }))

  it('the running clock reads hours once the turn passes an hour', withClock(3_600_000, () => {
    const startTime = 1_000
    const trigger = { ...userInTurn(1, 'go', 1), time: startTime + 1 }
    const h = makeHarness(
      { nodes: [trigger], turnTimings: new Map([[1, { startTime }]]) },
      { running: true },
    )
    const view = render(<h.ChatView {...h.props} />)
    const content = runningContent(view.container)!
    expect(content.textContent).toMatch(/^深度求索中，用时 \d+分\d+秒 ···$/)
    act(() => { vi.advanceTimersByTime(1_000) })
    expect(content.textContent).toMatch(/^深度求索中，用时 \d+小时\d+分\d+秒 ···$/)
    const hourlyText = content.textContent
    act(() => { vi.advanceTimersByTime(303_000) })
    expect(content.textContent).toMatch(/^深度求索中，用时 \d+小时\d+分\d+秒 ···$/)
    expect(content.textContent).not.toBe(hourlyText)
    expect(view.getByRole('status').textContent).toBe('深度求索中')
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  }))

  it('hands each ordered root call to the keyed business-node slot', () => {
    const block = toolResult(3, 'a')
    const h = makeHarness({ nodes: [block] })
    const calls: { key: string; owner: object; entryKey?: string }[] = []
    h.setNodeRenderer((key, owner, opts) => {
      calls.push({ key, owner, ...(opts.entryKey !== undefined ? { entryKey: opts.entryKey } : {}) })
      return opts.fallback ?? null
    })
    render(<h.ChatView {...h.props} />)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      key: 'conversation.chat.node',
      owner: { node: { kind: 'tool-call' } },
      entryKey: 'tool-call',
    })
    const owner = calls[0]?.owner as RoutedChatNodeOwner
    expect((owner.node.data as { readonly root: ToolCallBlock }).root).toBe(block)
    expect(owner.openFile).not.toBe(h.openFile)
    owner.openFile('src/a.ts')
    expect(h.openFile).toHaveBeenCalledWith('src/a.ts')
    owner.inspectCall?.('a')
    expect(h.openView).toHaveBeenCalledWith('trajectory', { kind: 'tool-call', callId: 'a' })
  })

  it('shows a Host open refusal with the reason and retries the same path', async () => {
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('xdg-open is not available'))
      .mockResolvedValueOnce(undefined)
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('src/a.ts') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' })).toBeTruthy()
    })
    expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('xdg-open is not available')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })) })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(openFile).toHaveBeenCalledTimes(2)
    expect(openFile).toHaveBeenNthCalledWith(1, 'src/a.ts')
    expect(openFile).toHaveBeenNthCalledWith(2, 'src/a.ts')
  })

  it('keeps a non-Error Host refusal visible and dismisses it on cancel', async () => {
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce('permission denied')
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('notes.md') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('permission denied')
    })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(openFile).toHaveBeenCalledTimes(1)
  })

  it('substitutes the unknown-open copy when the Host refusal has no text', async () => {
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error(''))
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('empty.ts') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('无法打开此文件')
    })
  })

  it('ignores a Host refusal that settles after the dialog is dismissed', async () => {
    let rejectRetry!: (error: unknown) => void
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('first refusal'))
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
        rejectRetry = reject
      }))
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('src/a.ts') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('first refusal')
    })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })) })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => { rejectRetry(new Error('late refusal')) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('ignores a Host open that succeeds after the dialog is dismissed', async () => {
    let resolveRetry!: () => void
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('first refusal'))
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveRetry = () => { resolve() }
      }))
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('src/a.ts') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('first refusal')
    })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })) })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await act(async () => { resolveRetry() })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('prepend preserves a semantic row; a trailing user node force-scrolls', async () => {
    const h = makeHarness(
      { nodes: [user(5, 'later'), assistant(6, 'a')] },
      { hasMore: true },
    )
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    // jsdom has no layout: fake the metrics the anchor math reads.
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 400, writable: true })
    const anchored = view.container.querySelector('[data-chat-flow-key="fixture:user:5"]') as HTMLDivElement
    let anchoredTop = 100
    vi.spyOn(anchored, 'getBoundingClientRect').mockImplementation(
      () => ({ top: anchoredTop, bottom: anchoredTop + 40 } as DOMRect),
    )
    readerScroll(scroller, 80)
    fireEvent.click(view.getByText('加载更早'))
    await historyFrame()
    act(() => { h.prepareOlder(() => {
      Object.defineProperty(scroller, 'scrollHeight', { value: 1600, writable: true })
      anchoredTop = 700
      h.setChat({ nodes: [user(1, 'old'), assistant(2, 'b'), user(5, 'later'), assistant(6, 'a')] })
    }) })
    await historyFrame()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(scroller.scrollTop).toBe(680) // reader offset 80 + the anchored row's 600px shift
    // A new trailing user bubble (own words) force-scrolls to the bottom.
    act(() => {
      h.setChat({
        nodes: [user(1, 'old'), assistant(2, 'b'), user(5, 'later'), assistant(6, 'a'), user(9, 'mine')],
      })
    })
    expect(scroller.scrollTop).toBe(1200)
  })

  it('restores seeded history before opening and preserves the reader offset across a catch-up suffix', () => {
    const host = document.createElement('div')
    host.dataset.conversationScroll = ''
    document.body.append(host)
    let anchorOffset = 160
    Object.defineProperties(host, { clientHeight: { value: 200 }, scrollHeight: { value: 2000 } })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return new DOMRect(0, 0, 500, 200)
      if (this.dataset.chatAnchorKey === 'fixture:user:5') return new DOMRect(0, anchorOffset - host.scrollTop, 500, 40)
      return new DOMRect()
    })
    try {
      const h = makeHarness({ nodes: [user(5, 'previous prompt'), assistant(6, 'previous answer')] }, {
        historyAvailability: 'cached', historyEpoch: 1, openState: 'loading', hasMore: true,
      })
      h.setHistory({ firstSeq: 1, reconciliation: 1 })
      h.chatScroll.save({ anchorKey: 'fixture:user:5', seq: 5, anchorTop: 24, scrollTop: 5 })
      const commits = vi.fn()
      const view = render(<Profiler id="seeded-chat" onRender={commits}><h.ChatView {...h.props} /></Profiler>, { container: host })
      expect(view.getByText('previous prompt')).toBeTruthy()
      expect(host.scrollTop).toBe(136)
      const older = view.getByRole('button', { name: '加载更早' })
      expect(older.hasAttribute('disabled')).toBe(true)
      expect(h.loadThrough).not.toHaveBeenCalled()
      const previousPrompt = view.getByText('previous prompt')
      commits.mockClear()
      act(() => { h.setSession({ openState: 'open', historyAvailability: 'confirmed' }) })
      expect(commits).toHaveBeenCalledOnce()
      expect(view.getByText('previous prompt')).toBe(previousPrompt)
      expect(host.scrollTop).toBe(136)
      commits.mockClear()
      act(() => {
        h.setHistory({ firstSeq: 1, reconciliation: 2 })
        anchorOffset = 240
        h.setChat({ nodes: [user(5, 'previous prompt'), assistant(6, 'previous answer'), user(10, 'offline prompt')] })
      })
      expect(older.hasAttribute('disabled')).toBe(false)
      expect(view.getByText('offline prompt')).toBeTruthy()
      expect(commits).toHaveBeenCalledTimes(2)
      expect(host.scrollTop).toBe(216)
    } finally {
      host.remove()
    }
  })

  it('keeps the saved offset when cached Chat cannot scroll far enough', () => {
    const host = document.createElement('div')
    host.dataset.conversationScroll = ''
    document.body.append(host)
    let height = 240
    Object.defineProperties(host, { clientHeight: { value: 200 }, scrollHeight: { get: () => height } })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return new DOMRect(0, 0, 500, 200)
      return new DOMRect(0, 100 - host.scrollTop, 500, 40)
    })
    try {
      const h = makeHarness({ nodes: [user(5, 'question'), assistant(6, 'answer')], turnEnds: new Map([[1, 7]]) }, {
        historyAvailability: 'cached', openState: 'loading',
      })
      h.setHistory({ firstSeq: 1, reconciliation: 1 })
      const saved = { anchorKey: 'fixture:user:5', seq: 5, anchorTop: 20, scrollTop: 20 }
      h.chatScroll.save(saved)
      const view = render(<h.ChatView {...h.props} />, { container: host })
      expect(host.scrollTop).toBe(40)
      fireEvent.scroll(host)
      expect(h.chatScroll.read()).toEqual(saved)
      expect(view.queryByRole('button', { name: '在新对话中分支' })).toBeNull()
      act(() => {
        height = 500
        h.setHistory({ firstSeq: 0, reconciliation: 2 })
        h.setSession({ openState: 'open', historyAvailability: 'confirmed' })
      })
      expect(host.scrollTop).toBe(80)
      expect(h.chatScroll.read()).toMatchObject({ anchorKey: saved.anchorKey, anchorTop: 20 })
      expect(view.getByRole('button', { name: '在新对话中分支' })).toBeTruthy()
    } finally {
      host.remove()
    }
  })

  it.each([false, true])('retries the saved Chat anchor after paging fails (partial=%s)', (partial) => {
    const host = document.createElement('div')
    host.dataset.conversationScroll = ''
    document.body.append(host)
    Object.defineProperties(host, { clientHeight: { value: 200 }, scrollHeight: { value: 2000 } })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return new DOMRect(0, 0, 500, 200)
      return new DOMRect(0, 180 - host.scrollTop, 500, 40)
    })
    try {
      const h = makeHarness({ nodes: [user(25, 'present')] }, {
        historyAvailability: 'cached', openState: 'loading', hasMore: true,
      })
      const saved = { anchorKey: 'fixture:user:5', seq: 5, anchorTop: 30, scrollTop: 100 }
      h.chatScroll.save(saved)
      h.setHistory({ firstSeq: 10, reconciliation: 1 })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      expect(h.loadThrough).not.toHaveBeenCalled()
      act(() => {
        h.setHistory({ firstSeq: 20, reconciliation: 2 })
        h.setSession({ openState: 'open', historyAvailability: 'confirmed' })
      })
      expect(h.loadThrough).toHaveBeenCalledExactlyOnceWith(5)
      expect(h.props.setReadingView).toHaveBeenLastCalledWith(undefined, false)
      act(() => {
        if (partial) {
          h.setHistory({ firstSeq: 12, reconciliation: 2 })
          h.setChat({ nodes: [user(15, 'partial page'), user(25, 'present')] })
        }
        h.setSession({ historyLoadStatus: 'error' })
      })
      expect(h.chatScroll.read()).toEqual(saved)
      const retry = view.getByRole('button', { name: '重新加载' })
      if (partial) fireEvent.keyDown(retry, { key: ' ' })
      else fireEvent.pointerDown(retry)
      fireEvent.click(retry)
      expect(h.loadThrough.mock.calls).toEqual([[5], [5]])
      expect(h.loadOlder).not.toHaveBeenCalled()
      act(() => {
        h.setHistory({ firstSeq: 2, reconciliation: 2 })
        h.setChat({ nodes: [user(5, 'saved target'), user(25, 'present')] })
        h.setSession({ historyLoadStatus: 'idle', hasMore: false })
      })
      expect(host.scrollTop).toBe(150)
      expect(h.props.setReadingView).toHaveBeenLastCalledWith(undefined, true)
      expect(h.chatScroll.read()).toMatchObject({ anchorKey: saved.anchorKey, anchorTop: 30 })
    } finally {
      host.remove()
    }
  })

  it('flushes the latest delivered reader scroll before the authorized binding is released', () => {
    const host = document.createElement('div')
    host.dataset.conversationScroll = ''
    document.body.append(host)
    Object.defineProperties(host, { clientHeight: { value: 200 }, scrollHeight: { value: 2000 } })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return new DOMRect(0, 0, 500, 200)
      const offset = this.dataset.chatAnchorKey === 'fixture:user:5' ? 150 : 250
      return new DOMRect(0, offset - host.scrollTop, 500, 80)
    })
    try {
      const h = makeHarness({ nodes: [user(5, 'earlier'), user(8, 'later')] })
      let flush: (() => void) | undefined
      const memory = {
        ...h.chatScroll,
        registerFlush: (callback: () => void) => {
          flush = callback
          return () => { flush = undefined }
        },
      }
      const view = render(<h.ChatView {...h.props} chatScroll={memory} />, { container: host })
      fireEvent.wheel(host, { deltaY: -20 })
      host.scrollTop = 100
      fireEvent.scroll(host)
      host.scrollTop = 240
      fireEvent.scroll(host)
      expect(memory.read()).toBeNull()
      flush?.()
      expect(memory.read()).toMatchObject({ anchorKey: 'fixture:user:8', seq: 8, anchorTop: 10 })
      view.unmount()
      expect(flush).toBeUndefined()
    } finally {
      host.remove()
    }
  })

  it.each([false, true])('waits for authoritative coverage before replacing an absent anchor (interrupt=%s)', async (interrupt) => {
    const host = document.createElement('div')
    host.dataset.conversationScroll = ''
    document.body.append(host)
    Object.defineProperties(host, { clientHeight: { value: 200 }, scrollHeight: { value: 2000 } })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return new DOMRect(0, 0, 500, 200)
      const offset = this.dataset.chatAnchorKey === 'fixture:user:8' ? 180 : 380
      return new DOMRect(0, offset - host.scrollTop, 500, 40)
    })
    try {
      const h = makeHarness({ nodes: [user(12, 'later visible prompt')] }, {
        openState: 'loading', historyAvailability: 'cached', hasMore: true,
      })
      h.setHistory({ firstSeq: 11, reconciliation: 1 })
      const saved = { anchorKey: 'deleted', seq: 10, anchorTop: 30, scrollTop: 100 }
      h.chatScroll.save(saved)
      render(<h.ChatView {...h.props} />, { container: host })
      expect(h.chatScroll.read()).toEqual(saved)
      expect(h.loadThrough).not.toHaveBeenCalled()
      act(() => { h.setSession({ openState: 'open', historyAvailability: 'confirmed' }) })
      expect(h.loadThrough).toHaveBeenCalledExactlyOnceWith(10)
      if (interrupt) fireEvent.wheel(host, { deltaY: 20 })
      act(() => {
        h.setHistory({ firstSeq: 2, reconciliation: 1 })
        h.setChat({ nodes: [user(8, 'earlier neighbor'), user(12, 'later visible prompt')] })
        h.setSession({ hasMore: false })
      })
      if (interrupt) expect(host.scrollTop).toBe(0)
      else {
        expect(host.scrollTop).toBe(150)
        expect(h.chatScroll.read()).toMatchObject({ anchorKey: 'fixture:user:8', seq: 8, anchorTop: 30 })
      }
      await historyFrame()
    } finally {
      host.remove()
    }
  })

  it('marks the committed Chat only when its assembled history belongs to the active Session epoch', () => {
    const h = makeHarness({ nodes: [] }, { historyAvailability: 'unavailable', historyEpoch: 1, openState: 'loading' })
    const view = render(<h.ChatView {...h.props} />)
    const flow = view.container.querySelector<HTMLElement>('[data-chat-flow]')!
    expect(flow.dataset.chatHistoryEpoch).toBeUndefined()
    type History = NonNullable<ConversationSnapshot['history']>
    const bindingId = 'committed-binding' as NonNullable<History['bindingId']>
    const commit = (historyEpoch: number, text: string) => {
      const history = { firstSeq: 5, reconciliation: historyEpoch, historyEpoch, bindingId }
      act(() => {
        h.setHistory(history)
        h.setChat({ nodes: [user(5, text)] })
      })
      expect(view.getByText(text).closest('[data-chat-flow]')).toBe(flow)
      expect(flow.dataset.chatHistorySession).toBe(SID)
      expect(flow.dataset.chatHistoryBinding).toBe(history.bindingId)
      expect(flow.dataset.chatHistoryEpoch).toBe(String(historyEpoch))
    }
    act(() => { h.setSession({ openState: 'open', historyAvailability: 'confirmed' }) })
    commit(1, 'old message')
    act(() => { h.setSession({ historyEpoch: 2 }) })
    expect(flow.dataset.chatHistoryEpoch).not.toBe('2')
    commit(2, 'replacement message')
    expect(view.queryByText('old message')).toBeNull()
    act(() => { h.setSession({ historyAvailability: 'unavailable' }) })
    expect(flow.dataset.chatHistoryEpoch).toBeUndefined()
  })

  describe('wheel input on a short Chat', () => {
    function mountShortChat() {
      const host = document.createElement('div')
      host.dataset.conversationScroll = ''
      document.body.append(host)
      Object.defineProperties(host, { scrollHeight: { value: 400 }, clientHeight: { value: 400 } })
      const observer = ResizeObserver
      let measure: () => void = () => { throw new Error('Chat did not observe the outer scroller') }
      vi.stubGlobal('ResizeObserver', class extends observer {
        constructor(private readonly notify: ResizeObserverCallback) { super(notify) }
        override observe(target: Element): void {
          super.observe(target)
          if (target === host) measure = () => {
            const size = [{ inlineSize: 500, blockSize: 400 }]
            this.notify([{ target, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size,
              contentRect: new DOMRectReadOnly(0, 0, 500, 400) }], this)
          }
        }
      })
      const h = makeHarness({ nodes: [user(5, 'short prompt')] }, { hasMore: true })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      act(() => { measure() })
      const prompt = view.getByText('short prompt')
      expect(prompt.closest('[data-chat-following-tail]')).not.toBeNull()
      return { h, host, prompt, view, measure }
    }

    it('waits for fresh wheel input when the first page still fits in the viewport', async () => {
      const { h, host, prompt, view, measure } = mountShortChat()
      fireEvent.wheel(prompt, { deltaY: -80 })
      await historyFrame()
      expect(h.loadOlder).toHaveBeenCalledOnce()
      act(() => { h.prepareOlder(() => {
        h.setChat({ nodes: [user(3, 'one more message'), user(5, 'short prompt')] })
      }) })
      await historyFrame()
      const earlier = view.getByText('one more message')
      expect(h.consumeOlder).toHaveBeenCalledOnce()
      expect(host.scrollHeight).toBe(host.clientHeight)
      act(() => { measure() })
      await historyFrame()
      expect(h.loadOlder).toHaveBeenCalledOnce()
      fireEvent.wheel(earlier, { deltaY: -80 })
      await historyFrame()
      expect(h.loadOlder).toHaveBeenCalledTimes(2)
    })

    it('requests and consumes one earlier page on upward wheel input without a scroll event', async () => {
      const { h, host, prompt, view } = mountShortChat()
      await historyFrame()
      expect(h.loadOlder).not.toHaveBeenCalled()
      fireEvent.wheel(prompt, { deltaY: -60 })
      fireEvent.wheel(prompt, { deltaY: -20 })
      await historyFrame()
      expect(host.scrollTop).toBe(0)
      expect(h.loadOlder).toHaveBeenCalledOnce()
      fireEvent.wheel(prompt, { deltaY: -10 })
      await historyFrame()
      expect(h.loadOlder).toHaveBeenCalledOnce()
      act(() => { h.prepareOlder(() => {
        h.setSession({ hasMore: false })
        h.setChat({ nodes: [user(1, 'earlier message'), user(5, 'short prompt')] })
      }) })
      await historyFrame()
      expect(h.consumeOlder).toHaveBeenCalledOnce()
      expect(view.getByText('earlier message')).toBeTruthy()
    })

    it.each([
      { name: 'downward', deltaY: 50 },
      { name: 'horizontal', deltaY: -2, deltaX: 70 },
      { name: 'zoom', deltaY: -40, ctrlKey: true },
      { name: 'nested', deltaY: -40 },
    ])('keeps following the tail for $name wheel input', async ({ name, ...wheel }) => {
      const { h, prompt } = mountShortChat()
      const target = document.createElement('div')
      if (name === 'nested') {
        target.dataset.stepProcessBody = ''
        target.style.overflowY = 'auto'
        Object.defineProperties(target, { scrollHeight: { value: 300 }, clientHeight: { value: 100 } })
        target.scrollTop = 80
      }
      prompt.append(target)
      fireEvent.wheel(target, wheel)
      await historyFrame()
      expect(h.loadOlder).not.toHaveBeenCalled()
      expect(prompt.closest('[data-chat-following-tail]')).not.toBeNull()
    })
  })

  it('restores a one-shot prepend landing after immediate remount before scroll delivery', async () => {
    const host = document.createElement('div')
    host.dataset.conversationScroll = ''
    document.body.append(host)
    let paged = false
    Object.defineProperties(host, {
      clientHeight: { value: 200 },
      scrollHeight: { get: () => paged ? 1200 : 200 },
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return new DOMRect(0, 0, 500, 200)
      const offset = this.dataset.chatAnchorKey === 'fixture:user:5' ? 20 + (paged ? 200 : 0) : 0
      return new DOMRect(0, offset - host.scrollTop, 500, 40)
    })
    try {
      const h = makeHarness({ nodes: [user(5, 'retained prompt'), assistant(6, 'answer')] }, { hasMore: true })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      expect(host.scrollTop).toBe(0)
      expect(h.chatScroll.read()).toBeNull()
      fireEvent.click(view.getByRole('button', { name: '加载更早' }))
      await historyFrame()
      act(() => { h.prepareOlder(() => {
        paged = true
        h.setChat({ nodes: [user(1, 'earlier'), assistant(2, 'old answer'), user(5, 'retained prompt'), assistant(6, 'answer')] })
      }) })
      await historyFrame()
      expect(host.scrollTop).toBe(200)
      // A navigation can remove the view before the browser delivers the scroll caused by compensation.
      view.rerender(<div />)
      host.scrollTop = 0
      view.rerender(<h.ChatView {...h.props} />)
      expect(host.scrollTop).toBe(200)
      expect(h.chatScroll.read()).toMatchObject({ anchorKey: 'fixture:user:5', anchorTop: 20, scrollTop: 200 })
    } finally {
      host.remove()
    }
  })

  it('settles a top prepend with unchanged node order before a later unrelated append', async () => {
    const h = makeHarness({ nodes: [user(5, 'retained'), assistant(6, 'answer')] }, { hasMore: true })
    h.chatScroll.save({ anchorKey: 'fixture:user:5', anchorTop: 0, scrollTop: 0 })
    vi.spyOn(ChatViewport.prototype, 'confirmHistoryStart').mockReturnValue(true)
    const begin = vi.spyOn(ChatViewport.prototype, 'beginHistoryPrepend')
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 1500 },
      clientHeight: { configurable: true, value: 200 },
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === scroller) return new DOMRect(0, 0, 500, 200)
      const offset = this.dataset.chatAnchorKey === 'fixture:user:5' ? 0 : 400
      return new DOMRect(0, offset - scroller.scrollTop, 500, 40)
    })
    readerScroll(scroller, 300)
    await historyFrame()
    readerScroll(scroller, 0)
    act(() => { h.prepareOlder(() => { h.setSession({ hasMore: false }) }) })
    await historyFrame()
    expect(begin).toHaveBeenCalledOnce()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    readerScroll(scroller, 300)
    const write = vi.spyOn(scroller, 'scrollTop', 'set')
    act(() => { h.setChat({ nodes: [user(5, 'retained'), assistant(6, 'answer'), assistant(7, 'later reply')] }) })
    expect(scroller.scrollTop).toBe(300)
    expect(write).not.toHaveBeenCalled()
  })

  it('back-to-bottom cancels pending history consumption without reviving it when the page arrives', async () => {
    const h = makeHarness({ nodes: [user(9, 'late')] }, { hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 800, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 200, writable: true })
    readerScroll(scroller, 50)
    fireEvent.click(view.getByText('加载更早'))
    await historyFrame()
    fireEvent.click(view.getByLabelText('回到底部'))
    act(() => { h.prepareOlder(() => {
      Object.defineProperty(scroller, 'scrollHeight', { value: 1_300, writable: true })
      h.setChat({ nodes: [assistant(2, 'older'), user(9, 'late')] })
    }) })
    await historyFrame()
    expect(h.consumeOlder).not.toHaveBeenCalled()
    expect(scroller.scrollTop).toBe(600)
    expect(view.queryByText('older')).toBeNull()
    expect(h.chatScroll.read()).toBeNull()
  })

  it('scrolling away disables follow and shows the back-to-bottom button; clicking returns', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 300, writable: true })
    readerScroll(scroller, 100) // far from bottom
    const backButton = view.getByLabelText('回到底部')
    expect(backButton.title).toBe('回到底部')
    expect(view.container.querySelector('[data-chat-following-tail]')).toBeNull()
    // A host scrollport keeps its scroll anchoring while the reader is away from the tail.
    expect(view.container.querySelector('[data-conversation-scroll-anchor]')).toBeNull()
    expect(view.container.querySelector('[data-conversation-overscroll="none"]')).not.toBeNull()
    // Streaming growth must NOT drag a scrolled-away reader down.
    act(() => {
      h.setChat({ partial: { turn: 1, step: 1, blocks: [{ kind: 'text', text: 'grow' }] } })
    })
    expect(scroller.scrollTop).toBe(100)
    fireEvent.click(backButton)
    expect(scroller.scrollTop).toBe(700)
    expect(view.container.querySelector('[data-chat-following-tail]')).not.toBeNull()
    expect(view.container.querySelector('[data-conversation-scroll-anchor="none"]')).not.toBeNull()
    // At the bottom again: follow re-arms and the button unmounts.
    expect(view.queryByLabelText('回到底部')).toBeNull()
  })

  it('keeps following when a stream-finalization shrink clamp delivers its scroll', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)

    // Stream finalization shrinks the column: the browser clamps the pinned
    // position onto the new floor and delivers a scroll event. The clamp
    // lands exactly on the ledger's floor min, so it is not reader input.
    metrics.setLayout(800, 700)
    fireEvent.scroll(scroller)
    fireEvent(scroller, new Event('scrollend'))
    expect(scroller.scrollTop).toBe(500)
    expect(view.queryByLabelText('回到底部')).toBeNull()
    expect(h.chatScroll.read()).toBeNull()

    metrics.setHeight(1_200)
    act(() => { h.setSession({ running: true }) })
    expect(scroller.scrollTop).toBe(900)
  })

  it('keeps following when a shrink clamp regrows before scrollend', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)
    fireEvent(scroller, new Event('scrollend'))

    metrics.setLayout(800, 700)
    fireEvent.scroll(scroller)
    metrics.setHeight(962)
    act(() => { h.setSession({ running: true }) })
    fireEvent(scroller, new Event('scrollend'))

    expect(scroller.scrollTop).toBe(662)
    expect(view.queryByLabelText('回到底部')).toBeNull()
    expect(h.chatScroll.read()).toBeNull()
  })

  it('settles pinned deliveries before observer growth without reading row geometry', () => {
    let notify: (() => void) | undefined
    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        notify = () => { callback([], this as unknown as ResizeObserver) }
      }

      observe = vi.fn()
      disconnect = vi.fn()
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 9_931, 300)
    expect(notify).toBeDefined()
    scroller.scrollTop = 9_631
    fireEvent.scroll(scroller)
    fireEvent(scroller, new Event('scrollend'))
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockClear()
    try {
      metrics.setLayout(9_918, 9_631)
      fireEvent.scroll(scroller)
      metrics.setHeight(10_013)
      act(() => { notify?.() })
      expect(scroller.scrollTop).toBe(9_713)
      fireEvent.scroll(scroller)
      metrics.setHeight(10_093)
      act(() => { notify?.() })
      expect(scroller.scrollTop).toBe(9_793)
      expect(rect).not.toHaveBeenCalled()
      expect(h.chatScroll.read()).toBeNull()
    } finally {
      rect.mockRestore()
    }
  })

  it('lets small reader movements accumulate past the follow threshold during growth', () => {
    let notify: (() => void) | undefined
    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        notify = () => { callback([], this as unknown as ResizeObserver) }
      }

      observe = vi.fn()
      disconnect = vi.fn()
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    expect(notify).toBeDefined()
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)
    fireEvent(scroller, new Event('scrollend'))
    scroller.scrollTop = 690
    fireEvent.scroll(scroller)
    metrics.setHeight(1_020)
    act(() => { notify?.() })
    expect(scroller.scrollTop).toBe(690)
    scroller.scrollTop = 680
    fireEvent.scroll(scroller)
    fireEvent(scroller, new Event('scrollend'))
    expect(view.getByLabelText('回到底部')).toBeTruthy()
    metrics.setHeight(1_040)
    act(() => { notify?.() })
    expect(scroller.scrollTop).toBe(680)
  })

  it('keeps following when reader input reaches the floor before growth and scrollend', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    readerScroll(scroller, 100)
    expect(view.getByLabelText('回到底部')).toBeTruthy()

    scroller.scrollTop = 700
    fireEvent.scroll(scroller)
    metrics.setHeight(1_030)
    act(() => { h.setSession({ running: true }) })
    fireEvent(scroller, new Event('scrollend'))

    expect(scroller.scrollTop).toBe(730)
    expect(view.queryByLabelText('回到底部')).toBeNull()
    expect(h.chatScroll.read()).toBeNull()
  })

  it('follows a new submission immediately while an earlier scroll sample is pending', () => {
    const nodes = [user(1, 'q'), assistant(2, 'a')]
    const h = makeHarness({ nodes })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    readerScroll(scroller, 700)
    scroller.scrollTop = 650
    fireEvent.scroll(scroller)

    metrics.setHeight(1_135)
    act(() => {
      h.setSession({
        pendingSubmissions: [{
          requestId: 'req-follow' as never, placement: 'transcript',
          time: 5_000, text: 'new prompt', attachments: [],
        }],
      })
    })
    expect(scroller.scrollTop).toBe(835)

    metrics.setHeight(1_200)
    act(() => {
      h.setChat({ nodes: [...nodes, user(3, 'new prompt'), assistant(4, 'reply')] })
      h.setSession({ pendingSubmissions: [], running: true })
    })
    fireEvent(scroller, new Event('scrollend'))
    expect(scroller.scrollTop).toBe(900)
    expect(view.queryByLabelText('回到底部')).toBeNull()
    expect(h.chatScroll.read()).toBeNull()
  })

  it('clears an away sample when a back-to-bottom delivery restores pinned ownership', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)
    scroller.scrollTop = 500
    fireEvent.scroll(scroller)
    fireEvent(scroller, new Event('scrollend'))
    scroller.scrollTop = 400
    fireEvent.scroll(scroller)
    fireEvent.click(view.getByLabelText('回到底部'))
    fireEvent.scroll(scroller)
    metrics.setHeight(1_200)
    act(() => { h.setSession({ running: true }) })
    expect(scroller.scrollTop).toBe(900)
    expect(h.chatScroll.read()).toBeNull()
  })

  it('samples away-reader geometry on the interval or scrollend and cancels it on unmount', () => {
    vi.useFakeTimers()
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      const view = render(<h.ChatView {...h.props} />)
      const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
      installScrollMetrics(scroller, 1_000, 300)
      scroller.scrollTop = 700
      fireEvent.scroll(scroller)
      scroller.scrollTop = 500
      fireEvent.scroll(scroller)
      fireEvent(scroller, new Event('scrollend'))
      expect(view.getByLabelText('回到底部')).toBeTruthy()
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      try {
        act(() => { vi.advanceTimersByTime(500) })
        rect.mockClear()
        scroller.scrollTop = 400
        fireEvent.scroll(scroller)
        scroller.scrollTop = 300
        fireEvent.scroll(scroller)
        act(() => { vi.advanceTimersByTime(499) })
        expect(rect).not.toHaveBeenCalled()
        act(() => { vi.advanceTimersByTime(1) })
        expect(rect).toHaveBeenCalled()
        rect.mockClear()
        scroller.scrollTop = 200
        fireEvent.scroll(scroller)
        expect(rect).not.toHaveBeenCalled()
        fireEvent(scroller, new Event('scrollend'))
        expect(rect).toHaveBeenCalled()
        scroller.scrollTop = 100
        fireEvent.scroll(scroller)
        view.unmount()
        rect.mockClear()
        act(() => { vi.advanceTimersByTime(500) })
        expect(rect).not.toHaveBeenCalled()
      } finally {
        rect.mockRestore()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses the last delivered top when compositor scrolling precedes scroll delivery', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    installScrollMetrics(scroller, 1_000, 300)
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)

    // Chromium advances compositor geometry before delivering the event:
    // attribution must compare against the observed-top ledger, never a
    // baseline sampled from already-moved raw geometry.
    scroller.scrollTop = 500
    fireEvent.scroll(scroller)
    fireEvent(scroller, new Event('scrollend'))
    expect(view.getByLabelText('回到底部')).toBeTruthy()
  })

  it('one ResizeObserver owns pinned dynamic-height follow and ignores growth while away', () => {
    let notify: (() => void) | undefined
    const observe = vi.fn<(element: Element) => void>()
    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        notify = () => { callback([], this as unknown as ResizeObserver) }
      }

      observe = observe
      disconnect = vi.fn()
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 300, writable: true })
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)
    fireEvent(scroller, new Event('scrollend'))
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_200, writable: true })
    act(() => { notify?.() })
    expect(scroller.scrollTop).toBe(900)
    readerScroll(scroller, 200)
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_400, writable: true })
    act(() => { notify?.() })
    expect(scroller.scrollTop).toBe(200)
    expect(observe.mock.calls.map(([element]) => element)).toEqual([
      view.container.querySelector('[data-chat-flow]'), scroller,
    ])
  })

  it('pinned dynamic-height updates select the latest Turn without reading row geometry', async () => {
    let notify: (() => void) | undefined
    let nextFrame = 0
    const frames = new Map<number, FrameRequestCallback>()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      nextFrame += 1
      frames.set(nextFrame, callback)
      return nextFrame
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
    const RailObserver = ResizeObserver
    class ResizeObserverStub extends RailObserver {
      private readonly onResize: () => void

      constructor(callback: ResizeObserverCallback) {
        super(callback)
        this.onResize = () => { callback([], this) }
      }

      override observe(element: Element): void {
        super.observe(element)
        if (element.closest('nav') === null) notify = this.onResize
      }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ top: 0, bottom: 40 } as DOMRect)
    const h = makeHarness({
      nodes: [
        userInTurn(1, 'first', 1), assistant(2, 'first answer', 1),
        userInTurn(4, 'second', 2), assistant(5, 'second answer', 2),
      ],
      turnEnds: new Map([[1, 3], [2, 6]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    await view.findByRole('button', { name: '跳转到第 2 轮' })
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    scroller.scrollTop = 700
    act(() => {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback(0)
    })
    rect.mockClear()

    metrics.setHeight(1_200)
    act(() => { notify?.() })
    act(() => {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback(0)
    })

    expect(scroller.scrollTop).toBe(900)
    expect(view.getByRole('button', { name: '跳转到第 2 轮' }).getAttribute('aria-current')).toBe('true')
    expect(rect).not.toHaveBeenCalled()
  })

  it('entering the at-bottom threshold does not snap the remaining scroll distance', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[data-chat-flow]')!.parentElement as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 300, writable: true })
    // Inside FOLLOW_THRESHOLD (24) but not flush with the floor — the chrome
    // re-render from setAtBottom must not force scrollTop to scrollHeight.
    readerScroll(scroller, 690) // distance-to-bottom = 10
    expect(view.queryByLabelText('回到底部')).toBeNull()
    expect(scroller.scrollTop).toBe(690)
  })

  it('under data-conversation-scroll, bottom-follow targets the host scrollport', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2000, writable: true, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, writable: true, configurable: true })
    Object.defineProperty(host, 'scrollTop', { value: 0, writable: true, configurable: true })
    document.body.appendChild(host)
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      // Open jump uses the host, not the local .scroll node.
      expect(host.scrollTop).toBe(1500)
      readerScroll(host, 100)
      expect(view.getByLabelText('回到底部')).toBeTruthy()
      fireEvent.click(view.getByLabelText('回到底部'))
      expect(host.scrollTop).toBe(1500)
    } finally {
      host.remove()
    }
  })

  it('a remount restores the saved semantic row after width reflow', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2000, writable: true, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, writable: true, configurable: true })
    Object.defineProperty(host, 'scrollTop', { value: 0, writable: true, configurable: true })
    document.body.appendChild(host)
    let anchorOffset = 180
    vi.spyOn(host, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 0, bottom: 500 } as DOMRect),
    )
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.chatAnchorKey === 'fixture:user:1') {
        const anchorTop = anchorOffset - host.scrollTop
        return { top: anchorTop, bottom: anchorTop + 40 } as DOMRect
      }
      return { top: 0, bottom: 40 } as DOMRect
    })
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      // Fresh open (nothing saved): the bottom jump stands.
      const view = render(<h.ChatView {...h.props} />, { container: host })
      expect(host.scrollTop).toBe(1500)
      // Reader scrolls up; the position is recorded continuously.
      readerScroll(host, 100)
      // View-tab switch away and back: the view unmounts, then remounts.
      view.rerender(<div />)
      anchorOffset = 660
      host.scrollTop = 0
      view.rerender(<h.ChatView {...h.props} />)
      expect(host.scrollTop).toBe(580)
      // The restored position is above the floor: follow stays disarmed.
      expect(view.getByLabelText('回到底部')).toBeTruthy()
    } finally {
      rect.mockRestore()
      host.remove()
    }
  })

  it('normalizes a semantic restore clamped to the bottom before an immediate remount', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2_000, writable: true, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, writable: true, configurable: true })
    let scrollTop = 0
    Object.defineProperty(host, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = Math.min(value, 1_500) },
    })
    document.body.appendChild(host)
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.chatAnchorKey === 'fixture:user:1') {
        const top = 1_700 - host.scrollTop
        return { top, bottom: top + 40 } as DOMRect
      }
      return { top: 0, bottom: 500 } as DOMRect
    })
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      h.chatScroll.save({ anchorKey: 'fixture:user:1', anchorTop: 80, scrollTop: 1_400 })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      expect(host.scrollTop).toBe(1_500)
      expect(h.chatScroll.read()).toBeNull()
      view.rerender(<div />)
      host.scrollTop = 0
      view.rerender(<h.ChatView {...h.props} />)
      expect(host.scrollTop).toBe(1_500)
    } finally {
      rect.mockRestore()
      host.remove()
    }
  })

  it('a remount while pinned to the bottom keeps the bottom jump', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2000, writable: true, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, writable: true, configurable: true })
    Object.defineProperty(host, 'scrollTop', { value: 0, writable: true, configurable: true })
    document.body.appendChild(host)
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      // At the bottom: the scroll event records the pinned state (null).
      fireEvent.scroll(host)
      expect(h.chatScroll.read()).toBeNull()
      view.rerender(<div />)
      host.scrollTop = 0
      view.rerender(<h.ChatView {...h.props} />)
      expect(host.scrollTop).toBe(1500)
    } finally {
      host.remove()
    }
  })

  it('paging button schedules an older request and shows its loading label', async () => {
    const h = makeHarness({ nodes: [user(5, 'later')] }, { hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(view.getByText('加载更早'))
    expect(h.loadOlder).not.toHaveBeenCalled()
    expect(view.getByRole('button', { name: '正在处理' }).hasAttribute('disabled')).toBe(false)
    await historyFrame()
    expect(h.loadOlder).toHaveBeenCalledTimes(1)
    const loading = view.getByRole('button', { name: '正在加载' })
    expect(loading.hasAttribute('disabled')).toBe(false)
    fireEvent.click(loading)
    await historyFrame()
    expect(h.loadOlder).toHaveBeenCalledTimes(1)
  })

  it('shows open error and loading states', () => {
    const h = makeHarness({}, {
      openState: 'error',
      openError: { code: 'gateway/internal', message: 'boom' } as never,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText(/历史加载失败：boom/)).toBeTruthy()
    const loading = makeHarness({}, { openState: 'loading' })
    const lv = render(<loading.ChatView {...loading.props} />)
    expect(lv.getByText('载入历史…')).toBeTruthy()
  })

  it('renders command nodes as durable rows: settled text, error state, executing spinner, run-less soft-fall', () => {
    // Settled success: the bare command name is the title, the outcome text
    // the summary — neither the dispatched `/` nor its arguments reach the row
    // (the settlement text already says what the command did).
    const settled = makeHarness({ nodes: [user(1, 'hi'), command({ args: ' now' })] })
    const view = render(<settled.ChatView {...settled.props} />)
    expect(view.getByText('plan')).toBeTruthy()
    expect(view.queryByText('/plan')).toBeNull()
    expect(view.queryByText('/plan now')).toBeNull()
    expect(view.getByText('已进入 plan mode')).toBeTruthy()

    // Error outcome flips the row state; a text-less error gets the default copy.
    const failed = makeHarness({
      nodes: [command({ seq: 6, commandId: 'cmd-2' as CommandNode['commandId'], outcome: { kind: 'error' } })],
    })
    const fv = render(<failed.ChatView {...failed.props} />)
    expect(fv.container.querySelector('[data-state="error"]')).not.toBeNull()
    expect(fv.container.querySelector('[data-state="error"] svg')).not.toBeNull()
    expect(fv.getByText('指令失败')).toBeTruthy()
    expect(fv.getByText('失败')).toBeTruthy()

    // Still executing: running state with the executing copy.
    const executing = makeHarness({
      nodes: [command({ seq: 7, commandId: 'cmd-3' as CommandNode['commandId'], outcome: null })],
    })
    const xv = render(<executing.ChatView {...executing.props} />)
    expect(xv.container.querySelector('[data-state="running"]')).not.toBeNull()
    expect(xv.getByText('执行中…')).toBeTruthy()
    expect(xv.getByText('运行中')).toBeTruthy()

    // Cross-window soft-fall (run page truncated): generic title, outcome preserved.
    const orphan = makeHarness({
      nodes: [command({ seq: 8, commandId: 'cmd-4' as CommandNode['commandId'], name: null, args: null, outcome: { kind: 'success' } })],
    })
    const ov = render(<orphan.ChatView {...orphan.props} />)
    expect(ov.getByText('指令')).toBeTruthy()
    expect(ov.getByText('已完成')).toBeTruthy()
  })

  it('renders /compact as one row from running through a completed checkpoint that opens in the Sidebar', () => {
    const running = command({
      commandId: 'cmd-compact' as CommandNode['commandId'],
      name: 'compact',
      outcome: null,
    })
    const h = makeHarness({ nodes: [running] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('正在压缩…')).toBeTruthy()
    expect(view.container.querySelector('[data-state="running"]')).not.toBeNull()

    act(() => {
      h.setChat({
        nodes: [{
          ...running,
          outcome: {
            kind: 'success',
            text: 'Compacted 16 history items (~11309 tokens).',
            sourceEventSeq: 7,
          },
        }, compaction()],
      })
    })

    expect(view.queryByText('正在压缩…')).toBeNull()
    expect(view.queryByText('上下文已压缩')).toBeNull()
    expect(view.getByText('已压缩 16 条历史记录（约 11309 tokens）')).toBeTruthy()
    const row = view.getByRole('button', { name: /compact.*在侧栏查看压缩摘要/ })
    expect(row.getAttribute('aria-expanded')).toBeNull()
    expect(row.getAttribute('data-compaction-seq')).toBe('8')
    expect(row.querySelector('[data-compaction-icon="context"]')).not.toBeNull()
    expect(row.querySelector('[data-compaction-icon="open"]')).not.toBeNull()
    fireEvent.click(row)
    expect(h.openCompaction).toHaveBeenCalledExactlyOnceWith(7, expect.any(AbortSignal))
    expect(view.container.querySelector('[class*="compactionBody"]')).toBeNull()
  })

  it('disables compaction rows while no Sidebar tab type opens checkpoints and enables them live', () => {
    const h = makeHarness({ nodes: [compaction({ seq: 12, summaryEventSeq: 11 })] })
    h.setCompactionPreview(false)
    const view = render(<h.ChatView {...h.props} />)
    const row = view.getByRole('button', { name: /上下文已压缩/ })
    expect(row).toHaveProperty('disabled', true)
    expect(row.textContent).not.toContain('在侧栏查看压缩摘要')
    fireEvent.click(row)
    expect(h.openCompaction).not.toHaveBeenCalled()
    act(() => { h.setCompactionPreview(true) })
    expect(row).toHaveProperty('disabled', false)
    fireEvent.click(row)
    expect(h.openCompaction).toHaveBeenCalledExactlyOnceWith(11, expect.any(AbortSignal))
  })

  it('keeps /compact no-history and error settlements on the generic command row', () => {
    const noHistory = makeHarness({
      nodes: [command({
        name: 'compact',
        outcome: { kind: 'success', text: 'No compactable history yet.' },
      })],
    })
    const noHistoryView = render(<noHistory.ChatView {...noHistory.props} />)
    expect(noHistoryView.getByText('No compactable history yet.')).toBeTruthy()
    expect(noHistoryView.queryByRole('button')).toBeNull()

    const failed = makeHarness({
      nodes: [command({
        commandId: 'cmd-compact-failed' as CommandNode['commandId'],
        name: 'compact',
        outcome: { kind: 'error', text: 'Compaction cancelled.' },
      })],
    })
    const failedView = render(<failed.ChatView {...failed.props} />)
    expect(failedView.getByText('Compaction cancelled.')).toBeTruthy()
    expect(failedView.container.querySelector('[data-state="error"]')).not.toBeNull()
  })

  it('appends the running status at the transcript bottom only while the Session runs', () => {
    const h = makeHarness({ nodes: [user(1, 'do the thing'), assistant(2, 'working')] }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    const column = view.container.querySelector('[data-chat-flow]')!
    const status = column.querySelector('[data-chat-running]')
    expect([...column.children].filter(child => !child.hasAttribute('data-text-interaction-surface')).at(-1)).toBe(status)
    expect(within(status as HTMLElement).getByRole('status').textContent).toBe('深度求索中')
    expect(status?.lastElementChild?.textContent).toBe('深度求索中')
    const icon = status?.querySelector('svg')?.parentElement
    expect(icon?.getAttribute('aria-hidden')).toBe('true')
    expect(icon?.firstElementChild?.tagName).toBe('SPAN')
    expect(icon?.querySelectorAll('path')).toHaveLength(1)
    expect(icon?.getAttribute('style')).toBeNull()
    expect(status?.querySelector('animate')).toBeNull()
    // The running bit clears before the Turn closes: the status keeps its slot unseen and unannounced.
    act(() => { h.setSession({ running: false }) })
    const held = column.querySelector<HTMLElement>('[data-chat-running]')
    expect(held?.hasAttribute('data-holding')).toBe(true)
    expect(held?.getAttribute('aria-hidden')).toBe('true')
    expect(within(held!).queryByRole('status')).toBeNull()
    act(() => { h.setChat({ turnEnds: new Map([[1, 2]]) }) })
    expect(column.querySelector('[data-chat-running]')).toBeNull()
  })

  it('marks the steering row whose data carries a batch start, and no other input', () => {
    const batchStart = (seq: number, text: string) => ({ ...steering(seq, text, 1), batchStart: true as const })
    const h = makeHarness({
      nodes: [
        userInTurn(1, 'question', 1), assistant(2, 'working', 1, 1),
        batchStart(3, 'first direction'),
        steering(4, 'second direction', 1),
        assistant(5, 'answer', 1, 2),
      ],
      turnTimings: new Map([[1, { startTime: 0 }]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const rows = [...view.container.querySelectorAll('[data-chat-steering-batch="start"]')]
      .map(element => element.closest<HTMLElement>('[data-chat-node-key]')?.dataset.chatNodeKey)
    expect(rows).toEqual(['fixture:steering:3'])
  })
})

const fileDrag = { prepare: vi.fn(async () => ({ start: () => true, release: () => {} })), reportFailure: vi.fn() }

it('formats Portuguese elapsed minutes with numeric units', () => {
  expect(formatRunDuration(90_000, key => pt[key])).toBe('1m 30s')
})

it('does not infer menu targets from links or data attributes inside a plugin flow slot', () => {
  const h = makeHarness()
  const custom = vi.fn()
  const view = render(<ChatView {...h.props} renderSlot={(key: string) => key === 'conversation.chat.aside' ? null : <>
    <a href="https://example.com/plugin">Plugin link</a>
    <button data-file-path="/plugin/private.txt">Undeclared file</button>
    <button onContextMenu={(event) => {
      event.preventDefault()
      custom()
    }}>Custom target</button>
  </>} />)
  expect(fireEvent.contextMenu(view.getByRole('link', { name: 'Plugin link' }))).toBe(true)
  expect(fireEvent.contextMenu(view.getByRole('button', { name: 'Undeclared file' }))).toBe(true)
  fireEvent.contextMenu(view.getByRole('button', { name: 'Custom target' }))
  expect(custom).toHaveBeenCalledOnce()
  expect(h.props.resolveFilePath).not.toHaveBeenCalled()
})

/** A detached assembler over the Chat view definition, for a historical region. */
async function historyAssemblerFactory(): Promise<NonNullable<ChatViewSlotProps['createHistoryAssembler']>> {
  const { ConversationNodeAssembler } = await import('@deepseek-ai/dsh-client-ui-conversation/client')
  const { commandDefinition } = await import('../src/client/conversation-nodes/command.ts')
  const { messageDefinition } = await import('../src/client/conversation-nodes/message.ts')
  const { chatViewDefinition } = await import('../src/client/conversation-nodes/chat-snapshot-builder.ts')
  return () => new ConversationNodeAssembler(
    { entries: () => [messageDefinition, commandDefinition], fallbackEntry: () => undefined },
    { entries: () => [chatViewDefinition] },
  )
}

describe('historical region mount', () => {
  beforeEach(() => {
    const previous = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
    onTestFinished(() => {
      if (previous === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
      else Object.defineProperty(Element.prototype, 'scrollIntoView', previous)
    })
  })
  const address = { kind: 'session', sessionId: SID } as const
  const authority = { generation: 1, historyVersion: 'v1', address, binding: { ticket: 1, address, scope: undefined } }

  it.each(['built-in', 'legacy'])('keeps completed history read-only for a %s renderer', async (renderer) => {
    const { ConversationNodeAssembler } = await import('@deepseek-ai/dsh-client-ui-conversation/client')
    const { assistantDefinition } = await import('../src/client/conversation-nodes/assistant.ts')
    const { turnTailDefinition } = await import('../src/client/conversation-nodes/turn-tail.ts')
    const { chatViewDefinition } = await import('../src/client/conversation-nodes/chat-snapshot-builder.ts')
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 3, data: { turn: 2 } } },
      { type: 'event', event: { type: 'step/start', seq: SessionSeq(4), time: 4, data: { turn: 2, step: 1 } } },
      { type: 'event', event: { type: 'assistant/message', seq: SessionSeq(5), time: 5, surfaceOp: 'append', data: {
        turn: 2, step: 1, stream: [], message: { id: brandString<MessageId>('older'), role: 'assistant',
          source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'older answer' }] },
      } } },
      { type: 'event', event: { type: 'step/end', seq: SessionSeq(6), time: 6, data: { turn: 2, step: 1 } } },
      { type: 'event', event: { type: 'turn/end', seq: SessionSeq(7), time: 7, data: { turn: 2, reason: { kind: 'completed' } } } },
    ]
    const h = makeHarness({
      nodes: [userInTurn(8, 'latest prompt', 3)],
      readWindow: async () => ({ entries, startSeq: 3, endSeq: 8, historyVersion: 'v1', authority }),
      createHistoryAssembler: () => new ConversationNodeAssembler(
        { entries: () => [assistantDefinition, turnTailDefinition], fallbackEntry: () => undefined },
        { entries: () => [chatViewDefinition] },
      ),
      holdsHistoryAuthority: token => token === authority,
    }, { hasMore: true })
    h.setOutline([{ turn: 2, seq: 3, prompt: 'older turn', response: '' }, { turn: 3, seq: 8, prompt: 'latest prompt', response: '' }])
    if (renderer === 'legacy') {
      h.setNodeRenderer((_name, owner) => {
        if (owner.node.kind !== 'turn-tail') return null
        expect(owner.canFork).toBe(false)
        return <button type="button" onClick={() => { owner.forkAt(7) }}>Legacy fork</button>
      })
    }
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    if (renderer === 'legacy') {
      fireEvent.click(await view.findByRole('button', { name: 'Legacy fork' }))
    } else {
      const region = (await view.findByText('older answer')).closest<HTMLElement>('[data-chat-history-region]')!
      expect(region.querySelector('[data-turn-tail="2"]')).toBeTruthy()
      expect(within(region).queryByRole('button', { name: '在新对话中分支' })).toBeNull()
    }
    expect(h.forkAt).not.toHaveBeenCalled()
  })

  describe('turn navigation during a cached preview', () => {
    async function preview(cacheHit = false) {
      const page = (startSeq: number) => {
        const turn = startSeq === 0 ? 1 : 2
        const entries: SessionLiveEventEntry[] = [
          { type: 'event', event: { type: 'turn/start', seq: SessionSeq(startSeq), time: 1, data: { turn } } },
          { type: 'event', event: { type: 'user/message', seq: SessionSeq(startSeq + 1), time: 2, surfaceOp: 'append',
            data: { id: brandString<MessageId>(`old-${turn}`), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `historical row ${turn}` }] } } },
        ]
        return { entries, startSeq, endSeq: startSeq + entries.length, historyVersion: 'v1', authority }
      }
      const readWindow = vi.fn(async (seq: number) => page(seq))
      const readRange: ChatViewSlotProps['readRange'] = seq => cacheHit && seq === 0 ? page(seq) : undefined
      const h = makeHarness({
        nodes: [userInTurn(8, 'latest row', 3)], readWindow,
        createHistoryAssembler: await historyAssemblerFactory(), holdsHistoryAuthority: token => token === authority,
      }, { hasMore: true, historyEpoch: 1, openState: 'loading', historyAvailability: 'cached' })
      h.setHistory({ firstSeq: 8, reconciliation: 1, historyEpoch: 1 })
      h.setOutline([
        { turn: 1, seq: 0, prompt: 'first prompt', response: '' },
        { turn: 2, seq: 3, prompt: 'second prompt', response: '' },
        { turn: 3, seq: 8, prompt: 'latest row', response: '' },
      ])
      const view = render(<h.ChatView {...h.props} readRange={readRange} />)
      fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 1 轮' }))
      expect(readWindow).not.toHaveBeenCalled()
      expect(h.loadThrough).not.toHaveBeenCalled()
      const confirm = async (historyEpoch = 1) => {
        await act(async () => {
          h.setHistory({ firstSeq: 8, reconciliation: 2, historyEpoch })
          h.setSession({ historyEpoch, openState: 'open', historyAvailability: 'confirmed' })
        })
        expect(h.loadThrough).not.toHaveBeenCalled()
      }
      return { view, readWindow, confirm }
    }

    it('shows an authorized cached turn immediately and keeps it after confirmation', async () => {
      const { view, readWindow, confirm } = await preview(true)
      expect(view.queryByText('historical row 1')).toBeTruthy()
      await confirm()
      expect(view.getByText('historical row 1').closest('[data-chat-history-region]')).toBeTruthy()
      expect(readWindow).not.toHaveBeenCalled()
    })

    it.each([1, 2])('opens only the last requested turn (%i) once after a cache miss', async (turn) => {
      const { view, readWindow, confirm } = await preview()
      if (turn === 2) fireEvent.click(view.getByRole('button', { name: '加载并跳转到第 2 轮' }))
      expect(view.queryByText(/historical row/)).toBeNull()
      expect(readWindow).not.toHaveBeenCalled()
      await confirm()
      expect(readWindow).toHaveBeenCalledOnce()
      expect(view.getByText(`historical row ${turn}`).closest('[data-chat-history-region]')).toBeTruthy()
    })

    it.each(['loaded turn', 'new epoch'])('discards a pending jump after selecting a %s', async (change) => {
      const { view, readWindow, confirm } = await preview()
      if (change === 'loaded turn') fireEvent.click(view.getByRole('button', { name: '跳转到第 3 轮' }))
      await confirm(change === 'new epoch' ? 2 : 1)
      expect(readWindow).not.toHaveBeenCalled()
      expect(view.queryByText(/historical row/)).toBeNull()
      expect(view.getByRole('button', { name: '跳转到第 3 轮' }).getAttribute('aria-current')).toBe('true')
    })
  })

  it('mounts historical rows preserving legacy text and explicit quotes and returns to the newest rows', async () => {
    const legacy = 'earlier prompt\n\n> pasted command'
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const entries: SessionLiveEventEntry[] = [
      // The window opens before the target, so the clicked Turn is not its first row.
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(1), time: 2, surfaceOp: 'append',
        data: { id: brandString<MessageId>('filler'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: legacy }] } } },
      { type: 'event', event: { type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } } } },
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [
          { type: 'text', text: '> deep prompt', quoteRanges: [{ start: 0, end: 13 }] },
        ] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1',
      authority,
    }))
    const holdsHistoryAuthority = vi.fn(() => true)
    const createHistoryAssembler = await historyAssemblerFactory()
    const h = makeHarness({ nodes: later, readWindow, createHistoryAssembler, holdsHistoryAuthority }, { hasMore: true })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'deep prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
      { turn: 4, seq: 12, prompt: 'fourth prompt', response: 'fourth response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    const first = await view.findByRole('button', { name: '加载并跳转到第 2 轮' })
    // jsdom has no layout, so the alignment call is observed through a spy on the element.
    const scrolled: string[] = []
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      scrolled.push((this as HTMLElement).dataset.chatTurn ?? '')
    }
    fireEvent.click(first)
    // The region becomes the visible conversation list and carries assembled rows.
    await vi.waitFor(() => { expect(view.container.querySelector('[data-chat-history-region]')).not.toBeNull() })
    const region = view.container.querySelector('[data-chat-history-region]')!
    expect(region.querySelector('[data-message-bubble]')?.textContent).toBe(legacy)
    expect(region.querySelectorAll('[data-quote-preview]')).toHaveLength(1)
    expect(region.querySelector('[data-quote-preview-text]')?.textContent).toBe('deep prompt')
    // A published region answers the jump: history is never paged for a Turn already on screen.
    expect(h.loadThrough).not.toHaveBeenCalled()
    // The click targeted Turn 2, which is not the window's first row, and that row was aligned.
    expect(scrolled.at(-1)).toBe('2')
    // Returning to the newest rows drops the region.
    const back = view.getByRole('button', { name: '回到底部' })
    expect(back.getAttribute('aria-label')).toBe('回到底部')
    expect(back.title).toBe('回到底部')
    expect(back.closest('[data-chat-history-region]')).toBeNull()
    fireEvent.click(back)
    await vi.waitFor(() => { expect(view.container.querySelector('[data-chat-history-region]')).toBeNull() })
  })

  it('returns from a saved historical prompt to the live tail of the same turn through the mounted turn target', async () => {
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(1), time: 2, surfaceOp: 'append',
        data: { id: brandString<MessageId>('prompt'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'saved prompt' }] } } },
    ]
    const readWindow = vi.fn(async () => ({ entries, startSeq: 0, endSeq: 2, historyVersion: 'v1', authority }))
    const h = makeHarness({
      nodes: [assistant(8, 'live answer', 1)], readWindow,
      createHistoryAssembler: await historyAssemblerFactory(), holdsHistoryAuthority: token => token === authority,
    }, { hasMore: true })
    h.setOutline([{ turn: 1, seq: 0, prompt: 'saved prompt', response: 'live answer' }])
    h.chatScroll.save({ anchorKey: 'user:prompt', seq: 1, anchorTop: 24, scrollTop: 0, historyPage: { start: 0, end: 2, turn: 1 } })
    const targets = turnTargetRegistry()
    const view = render(<h.ChatView {...h.props} registerTurnTarget={targets.register} />)
    const target = [...targets.targets][0]
    expect(target).toBeDefined()
    if (target === undefined) return
    const region = (await view.findByText('saved prompt')).closest<HTMLElement>('[data-chat-history-region]')!
    const live = view.getByText('live answer').closest('[data-chat-flow]')!.parentElement!
    installScrollMetrics(live, 1_500, 300)
    act(() => { target.navigate('last') })
    expect(region.isConnected).toBe(false)
    expect(live.scrollTop).toBe(1_200)
    expect(h.chatScroll.read()).toBeNull()
    expect(readWindow).toHaveBeenCalledOnce()
  })

  it('restores the last historical row from its Turn start after remount and forgets it on return', async () => {
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'saved historical row' }] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1', authority,
    }))
    const h = makeHarness({
      nodes: [userInTurn(8, 'live row', 3)], readWindow,
      createHistoryAssembler: await historyAssemblerFactory(), holdsHistoryAuthority: () => true,
    }, { hasMore: true })
    h.setOutline([{ turn: 2, seq: 3, prompt: 'older turn', response: '' }, { turn: 3, seq: 8, prompt: 'latest turn', response: '' }])
    const first = render(<h.ChatView {...h.props} />)
    fireEvent.click(await first.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const row = (await first.findByText('saved historical row')).closest<HTMLElement>('[data-chat-anchor-key]')!
    expect(row.dataset.chatReadingSeq).toBe('4')
    const anchorKey = row.dataset.chatAnchorKey
    expect(anchorKey).toBeTruthy()
    expect(h.chatScroll.read()).toMatchObject({ seq: 4, anchorKey })
    first.unmount()
    expect(h.chatScroll.read()).toMatchObject({ seq: 4, anchorKey })

    const second = render(<h.ChatView {...h.props} />)
    const restored = await second.findByText('saved historical row')
    expect(readWindow.mock.calls).toEqual([[3], [3]])
    expect(h.loadThrough).not.toHaveBeenCalled()
    expect(restored.closest<HTMLElement>('[data-chat-anchor-key]')?.dataset.chatAnchorKey).toBe(anchorKey)
    const region = restored.closest<HTMLElement>('[data-chat-history-region]')!
    fireEvent.click(second.getByRole('button', { name: '回到底部' }))
    expect(region.isConnected).toBe(false)
    expect(h.chatScroll.read()).toBeNull()
  })

  it.each(['wheel', 'PageDown'])('extends a short historical region at its lower edge with %s without replacing the reading anchor', async (gesture) => {
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'historical anchor' }] } } },
    ]
    const readWindow = vi.fn(async () => ({ entries, startSeq: 3, endSeq: 5, historyVersion: 'v1', authority }))
    const readRange = vi.fn<NonNullable<ChatViewSlotProps['readRange']>>(() => ({
      entries: [
        { type: 'event', event: { type: 'turn/end', seq: SessionSeq(5), time: 6, data: { turn: 2, reason: { kind: 'completed' } } } },
        { type: 'event', event: { type: 'turn/start', seq: SessionSeq(6), time: 7, data: { turn: 3 } } },
        { type: 'event', event: { type: 'user/message', seq: SessionSeq(7), time: 8, surfaceOp: 'append',
          data: { id: brandString<MessageId>('next'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'adjacent prompt' }] } } },
      ],
      startSeq: 5, endSeq: 8, historyVersion: 'v1', authority,
    }))
    const holdsHistoryAuthority = vi.fn(() => true)
    const h = makeHarness({
      nodes: [userInTurn(12, 'live row', 4)], readWindow,
      createHistoryAssembler: await historyAssemblerFactory(), holdsHistoryAuthority,
    }, { hasMore: true })
    h.setOutline([{ turn: 2, seq: 3, prompt: 'older turn', response: '' }, { turn: 4, seq: 12, prompt: 'latest turn', response: '' }])
    const view = render(<h.ChatView {...h.props} readRange={readRange} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const original = await view.findByText('historical anchor')
    const region = original.closest<HTMLElement>('[data-chat-history-region]')!
    const anchorKey = original.closest<HTMLElement>('[data-chat-anchor-key]')!.dataset.chatAnchorKey
    expect(h.chatScroll.read()).toMatchObject({ seq: 4, anchorKey })
    if (gesture === 'wheel') fireEvent.wheel(region, { deltaY: 100 })
    else fireEvent.keyDown(region, { key: 'PageDown' })
    expect(readRange).toHaveBeenCalledWith(5, 261, false)
    expect(await within(region).findByText('adjacent prompt')).toBeTruthy()
    expect(within(region).getByText('historical anchor').closest('[data-chat-anchor-key]')?.getAttribute('data-chat-anchor-key')).toBe(anchorKey)
    expect(h.chatScroll.read()).toMatchObject({ seq: 4, anchorKey })
    expect(readWindow).toHaveBeenCalledTimes(1)
    expect(h.loadThrough).not.toHaveBeenCalled()
    holdsHistoryAuthority.mockReturnValue(false)
    fireEvent.keyDown(region, { key: 'PageDown' })
    expect(readRange).toHaveBeenCalledTimes(1)
  })

  it('keeps the visible fourth Turn at the same offset when the history page overlaps live Turns 3 and 4', async () => {
    const { createHistoryRegion } = await import('../src/client/chat/history-region.ts')
    const createHistoryAssembler = await historyAssemblerFactory()
    const events = [2, 3, 4, 5].flatMap((turn) => {
      const seq = (turn - 1) * 3
      return [
        { type: 'event', event: { type: 'turn/start', seq: SessionSeq(seq), time: seq + 1, data: { turn } } },
        { type: 'event', event: { type: 'user/message', seq: SessionSeq(seq + 1), time: seq + 2, surfaceOp: 'append',
          data: { id: brandString<MessageId>(`prompt-${turn}`), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `prompt ${turn}` }] } } },
        { type: 'event', event: { type: 'turn/end', seq: SessionSeq(seq + 2), time: seq + 3, data: { turn, reason: { kind: 'completed' } } } },
      ] satisfies SessionLiveEventEntry[]
    })
    const live = createHistoryRegion(createHistoryAssembler())
    live.replace(events.slice(3), 6)
    const readWindow = vi.fn(async () => ({ entries: events.slice(0, 9), startSeq: 3, endSeq: 12, historyVersion: 'v1', authority }))
    const readRange = vi.fn(() => undefined)
    const h = makeHarness({
      chat: live.getSnapshot()!, readWindow, createHistoryAssembler, holdsHistoryAuthority: () => true,
    }, { hasMore: true })
    h.setOutline([2, 3, 4, 5].map(turn => ({ turn, seq: (turn - 1) * 3, prompt: `turn ${turn}`, response: '' })))
    const view = render(<h.ChatView {...h.props} readRange={readRange} />)
    const list = view.container.querySelector<HTMLElement>('[data-chat-flow]')!.parentElement!
    installScrollMetrics(list, 900, 200)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const region = (await view.findByText('prompt 2')).closest<HTMLElement>('[data-chat-history-region]')!
    installScrollMetrics(region, 825, 200)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === region || this === list) return new DOMRect(0, 0, 600, 200)
      const turn = Number(this.dataset.chatTurn)
      if (!turn || this.dataset.chatFlowKind !== 'user') return new DOMRect()
      const historical = region.contains(this)
      const port = historical ? region : list
      return new DOMRect(0, (turn - (historical ? 2 : 3)) * 300 - port.scrollTop, 600, 225)
    })
    region.scrollTop = 625
    const row = within(region).getByText('prompt 4').closest<HTMLElement>('[data-chat-anchor-key]')!
    expect(row.getBoundingClientRect().top).toBe(-25)
    fireEvent.wheel(region, { deltaY: 100 })
    await vi.waitFor(() => { expect(region.isConnected).toBe(false) })
    const landed = within(list).getByText('prompt 4').closest<HTMLElement>('[data-chat-anchor-key]')!
    expect(landed.dataset.chatAnchorKey).toBe(row.dataset.chatAnchorKey)
    expect(landed.getBoundingClientRect().top).toBeCloseTo(-25)
    expect(readRange).not.toHaveBeenCalled()
    expect(h.loadThrough).not.toHaveBeenCalled()
  })

  it('keeps a row jump when automatic history restoration resolves during its page read', async () => {
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'marked prompt' }] } } },
    ]
    const page = { entries, startSeq: 3, endSeq: 5, historyVersion: 'v1', authority }
    const automatic = Promise.withResolvers<typeof page>()
    const explicit = Promise.withResolvers<typeof page>()
    const readRange = vi.fn(() => explicit.promise).mockReturnValueOnce(automatic.promise)
    const h = makeHarness({
      nodes: [userInTurn(8, 'live prompt', 3)], readWindow: async () => page,
      createHistoryAssembler: await historyAssemblerFactory(), holdsHistoryAuthority: token => token === authority,
    }, { hasMore: true, historyEpoch: 1 })
    const bindingId = 'restoring' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    h.setHistory({ firstSeq: 8, reconciliation: 1, historyEpoch: 1, bindingId })
    h.setOutline([{ turn: 2, seq: 3, prompt: 'older turn', response: '' }, { turn: 3, seq: 8, prompt: 'latest turn', response: '' }])
    const { createHistoryRegion } = await import('../src/client/chat/history-region.ts')
    const region = createHistoryRegion((await historyAssemblerFactory())())
    region.replace(entries, 3)
    const key = region.getSnapshot()!.order[0]!
    h.chatScroll.save({ anchorKey: key, seq: 4, anchorTop: 24, scrollTop: 0, historyPage: { start: 3, end: 5, turn: 2 } })
    const navigation = createChatNavigation()
    const view = render(<h.ChatView {...h.props} registerChatViewport={navigation.register} readRange={readRange} />)
    expect(readRange).toHaveBeenCalledOnce()
    const jump = navigation.service.getSnapshot()[0]!.seek({ sessionId: SID, seq: 4, turnSeq: 3,
      key }, new AbortController().signal)
    expect(readRange).toHaveBeenCalledTimes(2)
    await act(async () => { automatic.resolve(page) })
    expect(view.queryByText('marked prompt')).toBeNull()
    await act(async () => {
      explicit.resolve(page)
      expect((await jump)?.textContent).toContain('marked prompt')
    })
  })

  async function mountAuthorizedRegion() {
    const navigation = createChatNavigation()
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'authorized prompt' }] } } },
    ]
    const readWindow = vi.fn(async () => ({ entries, startSeq: 3, endSeq: 5, historyVersion: 'v1', authority }))
    const holdsHistoryAuthority = vi.fn(() => true)
    const h = makeHarness({
      nodes: [userInTurn(8, 'live prompt', 3)], readWindow,
      createHistoryAssembler: await historyAssemblerFactory(), holdsHistoryAuthority,
    }, { hasMore: true, historyEpoch: 1 })
    const bindingId = 'region-binding' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    h.setHistory({ firstSeq: 8, reconciliation: 1, historyEpoch: 1, bindingId })
    h.setOutline([{ turn: 2, seq: 3, prompt: 'older turn', response: '' }, { turn: 3, seq: 8, prompt: 'latest turn', response: '' }])
    const view = render(<h.ChatView {...h.props} registerChatViewport={navigation.register} readRange={readWindow} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const prompt = await view.findByText('authorized prompt')
    const region = prompt.closest<HTMLElement & {
      getChatHistoryRegion?: () => { sessionId: string; bindingId: string; historyEpoch: number; chat: ChatSnapshot } | undefined
    }>('[data-chat-history-region]')!
    return { h, view, region, prompt, holdsHistoryAuthority, bindingId, navigation, readWindow }
  }

  it('mounts an exact row across live and detached rows and rejects stale history', async () => {
    const { navigation, view, prompt, holdsHistoryAuthority, readWindow, h } = await mountAuthorizedRegion()
    const viewport = navigation.service.getSnapshot()[0]!
    const key = prompt.closest<HTMLElement>('[data-chat-node-key]')!.dataset.chatNodeKey!
    const saved = { sessionId: SID, seq: 4, turnSeq: 3, key }
    const live = { ...saved, seq: 8, key: 'fixture:user:8' }
    const signal = new AbortController().signal
    await act(async () => {
      expect((await viewport.seek(live, signal))?.textContent).toContain('live prompt')
      expect(await viewport.seek({ ...live, seq: 99 }, signal)).toBeNull()
      holdsHistoryAuthority.mockReturnValue(false)
      expect(await viewport.seek(saved, signal)).toBeNull()
      holdsHistoryAuthority.mockReturnValue(true)
      const cancelled = new AbortController()
      const stale = viewport.seek(saved, cancelled.signal)
      cancelled.abort()
      expect(await stale).toBeNull()
      expect(view.queryByText('authorized prompt')).toBeNull()
      const row = await viewport.seek(saved, signal)
      expect(row?.textContent).toContain('authorized prompt')
      expect(row?.dataset.chatTurnStartSeq).toBe('3')
      expect(row?.dataset.chatAnchorSeq).toBeDefined()
    })
    expect(readWindow).toHaveBeenLastCalledWith(3, 259, false)
    expect(h.loadThrough).not.toHaveBeenCalled()
    view.unmount()
    expect(navigation.service.getSnapshot()).toEqual([])
    expect(await viewport.seek(saved, signal)).toBeNull()
  })

  it('resolves a keyless target only when one Node carries its anchor', async () => {
    const { navigation, view } = await mountAuthorizedRegion()
    const viewport = navigation.service.getSnapshot()[0]!
    const signal = new AbortController().signal
    await act(async () => {
      // The live prompt is the only Node at this anchor.
      const row = await viewport.seek({ sessionId: SID, seq: 8 }, signal)
      expect(row?.textContent).toContain('live prompt')
      expect(row?.dataset.chatNodeKey).toBe('fixture:user:8')
      // The detached prompt is the only Node at its own anchor.
      expect((await viewport.seek({ sessionId: SID, seq: 4 }, signal))?.textContent).toContain('authorized prompt')
      // No Node carries this anchor, so nothing is placed.
      expect(await viewport.seek({ sessionId: SID, seq: 6 }, signal)).toBeNull()
    })
    view.unmount()
    expect(await viewport.seek({ sessionId: SID, seq: 8 }, signal)).toBeNull()
  })

  it('refuses a keyless target whose anchor two Nodes share', async () => {
    const h = makeHarness({
      nodes: [userInTurn(8, 'first prompt', 3), assistant(8, 'shared anchor answer', 3)],
    }, { historyEpoch: 1 })
    const bindingId = 'ambiguous' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    h.setHistory({ firstSeq: 8, reconciliation: 1, historyEpoch: 1, bindingId })
    const navigation = createChatNavigation()
    const view = render(<h.ChatView {...h.props} registerChatViewport={navigation.register} />)
    const viewport = navigation.service.getSnapshot()[0]!
    const signal = new AbortController().signal
    await act(async () => {
      // Two Nodes carry this anchor, so a keyless request cannot name one and places nothing.
      expect(await viewport.seek({ sessionId: SID, seq: 8 }, signal)).toBeNull()
      // A key names its own row, so the same anchor resolves without ambiguity.
      expect((await viewport.seek({ sessionId: SID, seq: 8, key: 'fixture:user:8' }, signal))?.textContent)
        .toContain('first prompt')
    })
    view.unmount()
  })

  it('refuses a mounted row the keyless anchor no longer names', async () => {
    const turn = 3
    const first = { ...toolResult(8, 'first'), turn }
    const moved = { ...toolResult(12, 'first'), turn }
    const second = { ...toolResult(8, 'second'), turn }
    const h = makeHarness({ nodes: [first] }, { historyEpoch: 1 })
    const bindingId = 'moved-anchor' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    h.setHistory({ firstSeq: 8, reconciliation: 1, historyEpoch: 1, bindingId })
    const navigation = createChatNavigation()
    const view = render(<h.ChatView {...h.props} registerChatViewport={navigation.register} />)
    const viewport = navigation.service.getSnapshot()[0]!
    const signal = new AbortController().signal
    await act(async () => {
      const pending = viewport.seek({ sessionId: SID, seq: 8 }, signal)
      // The mounted row keeps its key while another Node takes over its anchor, so the
      // request now names a row this view never mounted for it.
      h.setChat({ nodes: [moved, second] })
      expect(await pending).toBeNull()
      const row = await viewport.seek({ sessionId: SID, seq: 8 }, signal)
      expect(row?.dataset.chatNodeKey).toBe('fixture:tool:second')
    })
    view.unmount()
  })

  it('seeks past the first 256 events of a Turn without reading from the live tail', async () => {
    const createHistoryAssembler = await historyAssemblerFactory()
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } } },
    ]
    for (let i = 1; i < 301; i++) {
      const data = { turn: 1, step: Math.ceil(i / 2) }
      entries.push({ type: 'event', event: { type: i % 2 ? 'step/start' : 'step/end', seq: SessionSeq(i), time: i, data } })
    }
    entries.push({ type: 'event', event: { type: 'user/message', seq: SessionSeq(301), time: 301, surfaceOp: 'append',
      data: { id: brandString<MessageId>('late'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'late prompt' }] } } })
    const original = createHistoryAssembler()
    original.replaceWindow(entries, false)
    original.activateTarget('chat')
    original.flush()
    const key = original.get('chat')!.order.at(-1)!
    const navigation = createChatNavigation()
    const h = makeHarness({ nodes: [userInTurn(10000, 'latest', 2)], createHistoryAssembler,
      holdsHistoryAuthority: token => token === authority }, { hasMore: true, historyEpoch: 1 })
    const bindingId = 'deep-row' as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>
    h.setHistory({ firstSeq: 10000, reconciliation: 1, historyEpoch: 1, bindingId })
    const readRange = vi.fn((start: number, end: number) => ({ entries: entries.slice(start, end),
      startSeq: start, endSeq: Math.min(end, entries.length), historyVersion: 'v1', authority }))
    render(<h.ChatView {...h.props} occurrence="embedded" registerChatViewport={navigation.register} readRange={readRange} />)
    const viewport = navigation.service.getSnapshot()[0]!
    expect(viewport.variant).toBe('embedded')
    await act(async () => {
      const row = await viewport.seek({ sessionId: SID, key, seq: 301, turnSeq: 0 },
        new AbortController().signal)
      expect(row?.textContent).toContain('late prompt')
    })
    expect(readRange).toHaveBeenNthCalledWith(1, 173, 429, false)
    expect(h.loadThrough).not.toHaveBeenCalled()
  })

  it('withholds reading acknowledgement while a detached history page covers the live transcript', async () => {
    const { h, view } = await mountAuthorizedRegion()
    expect(h.props.setReadingView).toHaveBeenLastCalledWith(1, false)
    fireEvent.click(view.getByRole('button', { name: '回到底部' }))
    expect(h.props.setReadingView).toHaveBeenLastCalledWith(1, true)
  })

  it('keeps the historical anchor during live streaming, queued submissions and other clients’ updates', async () => {
    const { h, region, prompt } = await mountAuthorizedRegion()
    const position = h.chatScroll.read()
    expect(position).toMatchObject({ seq: 4 })
    const stillReading = () => {
      expect(region.isConnected).toBe(true)
      expect(within(region).getByText('authorized prompt')).toBe(prompt)
      expect(h.chatScroll.read()).toEqual(position)
    }
    act(() => {
      h.setSession({ running: true })
      h.setChat({ partial: { turn: 3, step: 1, blocks: [{ kind: 'text', text: 'streaming answer' }] } })
    })
    stillReading()
    act(() => { h.setSession({ pendingSubmissions: [{
      requestId: brandString<SessionSnapshot['pendingSubmissions'][number]['requestId']>('queue'), placement: 'queued', time: 5_000, text: 'queued input', attachments: [],
    }] }) })
    stillReading()
    act(() => { h.setSession({ testInbox: { 'next-turn': [], 'next-step': [{
      id: brandString<MessageId>('other-steer'), role: 'user', source: { kind: 'user', rpcId: brandString<SessionSnapshot['pendingSubmissions'][number]['requestId']>('remote') },
      content: [{ type: 'text', text: 'remote direction' }],
    }] } }) })
    stillReading()
    act(() => {
      h.setSession({ running: false })
      h.setChat({ nodes: [userInTurn(8, 'live prompt', 3), assistant(9, 'answer', 3), userInTurn(11, 'remote question', 4)] })
    })
    stillReading()
  })

  it.each(['transcript', 'steering'] as const)('leaves history and follows the tail on a new local %s submission', async (placement) => {
    const { h, view, region } = await mountAuthorizedRegion()
    const list = view.container.querySelector<HTMLElement>('[data-chat-flow]')!.parentElement!
    installScrollMetrics(list, 1_000, 300)
    if (placement === 'steering') act(() => { h.setSession({ running: true }) })
    expect(list.hidden).toBe(true)
    expect(region.isConnected).toBe(true)
    act(() => { h.setSession({ pendingSubmissions: [{
      requestId: brandString<SessionSnapshot['pendingSubmissions'][number]['requestId']>('local'), placement, time: 5_000, text: 'local input', attachments: [],
    }] }) })
    expect(region.isConnected).toBe(false)
    expect(list.hidden).toBe(false)
    expect(within(list).getByText('local input').closest('[data-submission-echo]')).not.toBeNull()
    expect(list.scrollTop).toBe(700)
    expect(h.chatScroll.read()).toBeNull()
    expect(view.queryByLabelText('回到底部')).toBeNull()
  })

  it('removes a region on seek revision alone when page authority expires', async () => {
    const { h, view, region, holdsHistoryAuthority } = await mountAuthorizedRegion()
    holdsHistoryAuthority.mockReturnValue(false)
    act(() => { h.setSession({ seekRevision: 2 }) })
    expect(region.isConnected).toBe(false)
    expect(view.container.querySelector('[data-chat-history-region]')).toBeNull()
    expect(h.loadThrough).not.toHaveBeenCalled()
  })

  it('exposes only the currently authorized region snapshot to a retained getter', async () => {
    const { view, region, bindingId, holdsHistoryAuthority, prompt } = await mountAuthorizedRegion()
    const read = region.getChatHistoryRegion
    expect(read).toBeTypeOf('function')
    const current = read!()
    expect(current).toMatchObject({ sessionId: SID, bindingId, historyEpoch: 1 })
    const key = prompt.closest<HTMLElement>('[data-chat-node-key]')!.dataset.chatNodeKey!
    expect(current?.chat.nodes.get(key)?.anchorSeq).toBe(4)
    holdsHistoryAuthority.mockReturnValue(false)
    expect(read!()).toBeUndefined()
    holdsHistoryAuthority.mockReturnValue(true)
    fireEvent.click(view.getByRole('button', { name: '回到底部' }))
    expect(region.isConnected).toBe(false)
    expect(read!()).toBeUndefined()
  })

  it('removes a displayed exact history region when its authorization expires', async () => {
    const live = [userInTurn(8, 'latest visible prompt', 3)]
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'retired historical prompt' }] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1',
      authority,
    }))
    const holdsHistoryAuthority = vi.fn(() => true)
    const createHistoryAssembler = await historyAssemblerFactory()
    const h = makeHarness({ nodes: live, readWindow, createHistoryAssembler, holdsHistoryAuthority }, { hasMore: true })
    h.setOutline([{ turn: 2, seq: 3, prompt: 'older turn', response: '' }, { turn: 3, seq: 8, prompt: 'latest turn', response: '' }])
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const stale = await view.findByText('retired historical prompt')
    expect(stale.closest('[data-chat-history-region]')).not.toBeNull()

    act(() => {
      holdsHistoryAuthority.mockReturnValue(false)
      h.setSession({ historyEpoch: 2, historyAvailability: 'unavailable' })
    })

    expect(stale.isConnected).toBe(false)
    expect(view.container.querySelector('[data-chat-history-region]')).toBeNull()
    expect(h.loadThrough).not.toHaveBeenCalled()
  })

  it('can confirm a history invalidation at DOM commit after both history surfaces clear', async () => {
    const nodes = [userInTurn(8, 'retired live message', 3)]
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'retired exact message' }] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1',
      authority,
    }))
    const holdsHistoryAuthority = vi.fn(() => true)
    const createHistoryAssembler = await historyAssemblerFactory()
    const h = makeHarness({ nodes, readWindow, createHistoryAssembler, holdsHistoryAuthority }, { hasMore: true, historyEpoch: 1 })
    h.setOutline([{ turn: 2, seq: 3, prompt: 'older turn', response: '' }, { turn: 3, seq: 8, prompt: 'latest turn', response: '' }])
    const split = makeHarness({ nodes: [userInTurn(8, 'retired split message', 3)] }, { historyEpoch: 1 })
    const retirement = new HistoryViewRetirement()
    const acknowledge = vi.fn()
    const registerHistoryView = () => retirement.mount('same-session')
    const view = render(<><h.ChatView {...h.props} registerHistoryView={registerHistoryView} />
      <split.ChatView {...split.props} registerHistoryView={registerHistoryView} /></>)
    const live = await view.findByText('retired live message')
    const splitMessage = await view.findByText('retired split message')
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const exact = await view.findByText('retired exact message')
    const request = { scope: 'same-session', revision: 14 }
    expect(retirement.begin(request, acknowledge)).toBe(true)
    expect(retirement.bindEpoch(request, 2)).toBe(true)
    act(() => {
      holdsHistoryAuthority.mockReturnValue(false)
      h.setSession({ historyEpoch: 2, historyAvailability: 'unavailable' })
      split.setSession({ historyEpoch: 2, historyAvailability: 'unavailable' })
    })
    expect(exact.isConnected).toBe(false)
    expect(live.isConnected).toBe(true)
    expect(acknowledge).not.toHaveBeenCalled()
    act(() => { h.setChat({ nodes: [] }) })
    expect(live.isConnected).toBe(false)
    expect(splitMessage.isConnected).toBe(true)
    expect(acknowledge).not.toHaveBeenCalled()
    act(() => { split.setChat({ nodes: [] }) })
    expect(splitMessage.isConnected).toBe(false)
    expect(acknowledge).toHaveBeenCalledOnce()
    retirement.close()
  })

  it('releases a captured ChatView after unmount removes its DOM', async () => {
    const h = makeHarness({ nodes: [userInTurn(8, 'message removed at unmount', 3)] })
    const retirement = new HistoryViewRetirement()
    const register = () => retirement.mount('session')
    const view = render(<h.ChatView {...h.props} registerHistoryView={register} />)
    const message = await view.findByText('message removed at unmount')
    const acknowledge = vi.fn(() => { expect(message.isConnected).toBe(false) })
    const request = { scope: 'session', revision: 1 }
    expect(retirement.begin(request, acknowledge)).toBe(true)
    expect(retirement.bindEpoch(request, 2)).toBe(true)
    view.unmount()
    expect(acknowledge).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(acknowledge).toHaveBeenCalledOnce()
    retirement.close()
  })

  it('never renders rows whose authority a version-only change has invalidated', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const entries: SessionLiveEventEntry[] = [
      // The window opens before the target, so the clicked Turn is not its first row.
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(1), time: 2, surfaceOp: 'append',
        data: { id: brandString<MessageId>('filler'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'earlier prompt' }] } } },
      { type: 'event', event: { type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } } } },
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'deep prompt' }] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1',
      authority,
    }))
    const createHistoryAssembler = await historyAssemblerFactory()
    // The epoch never moves; only the attested version changes, as a rewind does.
    const holdsHistoryAuthority = vi.fn(() => false)
    const h = makeHarness({ nodes: later, readWindow, createHistoryAssembler, holdsHistoryAuthority }, { hasMore: true })
    h.setOutline([
      { turn: 1, seq: 0, prompt: 'deep prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 1 轮' }))
    // The authority is refused, so no region is published and the jump falls back to paging.
    await vi.waitFor(() => { expect(h.loadThrough).toHaveBeenCalled() })
    expect(view.container.querySelector('[data-chat-history-region]')).toBeNull()
    expect(holdsHistoryAuthority).toHaveBeenCalled()
  })


  it('runs the queued return only after the live list is visible again', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'deep prompt' }] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1',
      authority,
    }))
    const createHistoryAssembler = await historyAssemblerFactory()
    const h = makeHarness({
      nodes: later, readWindow, createHistoryAssembler, holdsHistoryAuthority: () => true,
    }, { hasMore: true })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'deep prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
      { turn: 4, seq: 12, prompt: 'fourth prompt', response: 'fourth response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    await vi.waitFor(() => { expect(view.container.querySelector('[data-chat-history-region]')).not.toBeNull() })
    // While the region is up, the live list is hidden and must not be driven.
    const liveList = view.container.querySelector('[data-chat-flow]')?.parentElement ?? null
    expect(liveList?.getAttribute('aria-hidden')).toBe('true')

    fireEvent.click(view.getByRole('button', { name: '回到底部' }))
    // The region unmounts and the live list becomes the visible one again. The order of the
    // follow itself is not observable here: jsdom has no layout, so a scroll against a hidden
    // box measures nothing and would pass either way. That ordering is asserted in the
    // browser check, not in this suite.
    await vi.waitFor(() => { expect(view.container.querySelector('[data-chat-history-region]')).toBeNull() })
    expect(liveList?.getAttribute('aria-hidden')).toBeNull()
  })


  it('falls back once when the window assembles rows but not the clicked Turn', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    // The window holds Turn 1 only; the click targets Turn 2, so no row can satisfy it.
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(1), time: 2, surfaceOp: 'append',
        data: { id: brandString<MessageId>('unrelated'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'unrelated prompt' }] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1',
      authority,
    }))
    const createHistoryAssembler = await historyAssemblerFactory()
    const h = makeHarness({
      nodes: later, readWindow, createHistoryAssembler, holdsHistoryAuthority: () => true,
    }, { hasMore: true })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'deep prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
      { turn: 4, seq: 12, prompt: 'fourth prompt', response: 'fourth response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    // No unrelated rows are shown: the exact path is refused and history pages instead.
    await vi.waitFor(() => { expect(h.loadThrough).toHaveBeenCalled() })
    // The refusal hands the jump to the ordinary path exactly once: one page, plus the single
    // repage the existing `repageHead` guard permits when the head did not move. No third call
    // means the refusal never re-entered the jump.
    await vi.waitFor(() => { expect(h.loadThrough.mock.calls.length).toBeGreaterThan(0) })
    expect(h.loadThrough.mock.calls.length).toBeLessThanOrEqual(2)
    expect(view.container.querySelector('[data-chat-history-region]')).toBeNull()
    expect(view.container.textContent).not.toContain('unrelated prompt')
  })

  it('falls back once when the window assembles nothing at all', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    const readWindow = vi.fn(async (seq: number) => ({
      entries: [], startSeq: seq, endSeq: seq, historyVersion: 'v1',
      authority,
    }))
    const createHistoryAssembler = await historyAssemblerFactory()
    const h = makeHarness({
      nodes: later, readWindow, createHistoryAssembler, holdsHistoryAuthority: () => true,
    }, { hasMore: true })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'deep prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
      { turn: 4, seq: 12, prompt: 'fourth prompt', response: 'fourth response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    await vi.waitFor(() => { expect(h.loadThrough).toHaveBeenCalled() })
    expect(view.container.querySelector('[data-chat-history-region]')).toBeNull()
  })


  it('recovers through paging when the published model has no row the flow can draw', async () => {
    const later = [userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3)]
    // A permission command carries the target Turn, so the window passes any model-level
    // presence check, while the flow refuses to draw it.
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'command/run', seq: SessionSeq(4), time: 5,
        data: { commandId: brandString<CommandId>('permission-1'), name: 'permission', args: 'approve', source: { kind: 'user' } } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1',
      authority,
    }))
    const createHistoryAssembler = await historyAssemblerFactory()
    const h = makeHarness({
      nodes: later, readWindow, createHistoryAssembler, holdsHistoryAuthority: () => true,
    }, { hasMore: true })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'deep prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
      { turn: 4, seq: 12, prompt: 'fourth prompt', response: 'fourth response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    await vi.waitFor(() => { expect(h.loadThrough).toHaveBeenCalled() })
    // The exact reader runs once for the click and is never retried, and no region is shown.
    expect(readWindow).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('[data-chat-history-region]')).toBeNull()
    // The live window is restored as the visible list.
    expect(view.container.querySelector('[data-chat-flow]')?.parentElement?.getAttribute('aria-hidden')).toBeNull()
  })


  it('reaches a loaded live Turn by rail click while a region is active', async () => {
    // The live window holds Turns 3 and 4, so a click on Turn 3 targets a loaded row that is
    // not the latest; Turn 2 stays unloaded and is reached through the exact reader.
    const later = [
      userInTurn(8, 'third prompt', 3), assistant(9, 'third response', 3),
      userInTurn(12, 'fourth prompt', 4), assistant(13, 'fourth response', 4),
    ]
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'deep prompt' }] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1',
      authority,
    }))
    const createHistoryAssembler = await historyAssemblerFactory()
    const h = makeHarness({
      nodes: later, readWindow, createHistoryAssembler, holdsHistoryAuthority: () => true,
    }, { hasMore: true })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'deep prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'third prompt', response: 'third response' },
      { turn: 4, seq: 12, prompt: 'fourth prompt', response: 'fourth response' },
    ])
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    await vi.waitFor(() => { expect(view.container.querySelector('[data-chat-history-region]')).not.toBeNull() })

    expect(view.getByRole('button', { name: '跳转到第 2 轮' }).getAttribute('aria-current')).toBe('true')
    expect(view.getByRole('button', { name: '跳转到第 4 轮' }).getAttribute('aria-current')).not.toBe('true')
    fireEvent.click(view.getByRole('button', { name: '跳转到第 3 轮' }))

    await vi.waitFor(() => { expect(view.container.querySelector('[data-chat-history-region]')).toBeNull() })
    const liveList = view.container.querySelector('[data-chat-flow]')?.parentElement ?? null
    expect(liveList?.getAttribute('aria-hidden')).toBeNull()
    await vi.waitFor(() => {
      expect(view.getByRole('button', { name: '跳转到第 3 轮' }).getAttribute('aria-current')).toBe('true')
    })
    // The exact reader ran once, for the unloaded click; the loaded click never read.
    expect(readWindow).toHaveBeenCalledTimes(1)
  })

})

describe('Chat navigation snapshot contract', () => {
  const address = { kind: 'session', sessionId: SID } as const
  const authority = { generation: 1, historyVersion: 'v1', address, binding: { ticket: 1, address, scope: undefined } }
  const bindingId = (value: string) => value as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>

  beforeEach(() => {
    // jsdom has no layout; the region's first alignment delegates to scrollIntoView when clientHeight is zero.
    const previous = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
    onTestFinished(() => {
      if (previous === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
      else Object.defineProperty(Element.prototype, 'scrollIntoView', previous)
    })
  })

  function readSnapshot(viewport: NavigationViewport): ChatNavigationSnapshot {
    expect(typeof viewport.readNavigation).toBe('function')
    const snapshot = viewport.readNavigation?.()
    expect(snapshot).toBeDefined()
    if (snapshot === undefined) throw new Error('expected a mounted Chat navigation snapshot')
    return snapshot
  }

  function renderWithChrome(
    h: ReturnType<typeof makeHarness>,
    navigation: ReturnType<typeof createChatNavigation>,
    options: {
      readonly variant?: 'main' | 'embedded'
      readonly occurrence?: 'main' | 'embedded'
      readonly sidechat?: boolean
      readonly readRange?: ChatViewSlotProps['readRange']
    } = {},
  ) {
    const variant = options.variant ?? 'main'
    const occurrence = options.occurrence ?? variant
    const content = (
      <div data-conversation-content="" data-conversation-variant={variant} data-conversation-session={SID}>
        <h.ChatView {...h.props} occurrence={occurrence} registerChatViewport={navigation.register}
          registerTurnTarget={navigation.registerTurnTarget} readRange={options.readRange} />
      </div>
    )
    return render(options.sidechat === true ? <div data-sidechat="">{content}</div> : content)
  }

  function assertRowRawIdentity(snapshot: ChatNavigationSnapshot): void {
    for (const row of snapshot.rows) {
      expect(row.key).toBe(row.element.getAttribute('data-chat-node-key') ?? undefined)
      expect(row.part).toBe(row.element.getAttribute('data-chat-group-part') ?? undefined)
      expect(row.disclosures).toBe(row.element.getAttribute('data-chat-disclosures') ?? undefined)
    }
  }

  async function snapshotAssemblerFactory(): Promise<NonNullable<ChatViewSlotProps['createHistoryAssembler']>> {
    const { ConversationNodeAssembler } = await import('@deepseek-ai/dsh-client-ui-conversation/client')
    const { assistantDefinition } = await import('../src/client/conversation-nodes/assistant.ts')
    const { inheritedHistoryDefinition } = await import('../src/client/conversation-nodes/inherited-history.ts')
    const { messageDefinition } = await import('../src/client/conversation-nodes/message.ts')
    const { turnProcessDefinition } = await import('../src/client/conversation-nodes/turn-process.ts')
    const { chatViewDefinition } = await import('../src/client/conversation-nodes/chat-snapshot-builder.ts')
    return () => new ConversationNodeAssembler(
      {
        entries: () => [messageDefinition, assistantDefinition, turnProcessDefinition, inheritedHistoryDefinition],
        fallbackEntry: () => undefined,
      },
      { entries: () => [chatViewDefinition] },
    )
  }

  function regionEntries(
    startSeq: number, promptSeq: number, prompt: string, markerSeq?: number,
  ): SessionLiveEventEntry[] {
    const marker: SessionEvent<'session/end-seed'> | undefined = markerSeq === undefined ? undefined : {
      type: 'session/end-seed', seq: SessionSeq(markerSeq), time: 5, data: { inherited: true },
    }
    return [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(startSeq), time: 4, data: { turn: 2 } } },
      ...(marker === undefined ? [] : [{ type: 'event' as const, event: marker }]),
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(promptSeq), time: 6, surfaceOp: 'append',
        data: { id: brandString<MessageId>('historical'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] } } },
    ]
  }

  it('reads live rows and raw row identity from the mounted Chat view', () => {
    const h = makeHarness({
      nodes: [userInTurn(1, 'live question', 1), assistant(2, 'live answer', 1, 1)],
      turnTimings: new Map([[1, { startTime: 0 }]]),
      turnEnds: new Map([[1, 4]]),
    }, { hasMore: true, historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('live-snapshot'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation)
    expect(navigation.service.getSnapshot()).toHaveLength(1)
    const viewport = navigation.service.getSnapshot()[0]!
    const loadEarlier = view.getByRole('button', { name: '加载更早' })
    const question = view.getByText('live question')
    const answer = view.getByText('live answer')
    const readsBefore = {
      loadOlder: h.loadOlder.mock.calls.length,
      consumeOlder: h.consumeOlder.mock.calls.length,
      loadThrough: h.loadThrough.mock.calls.length,
    }
    const snapshot = readSnapshot(viewport)

    expect(snapshot.content).toBe(view.container.querySelector('[data-conversation-content]'))
    expect(snapshot.sidechat).toBe(false)
    expect(snapshot.historyRegion).toBeNull()
    expect(snapshot.historyFailed).toBe(false)
    expect(snapshot.inheritedBoundary).toBeUndefined()
    expect(snapshot.historyControl).toBe(loadEarlier)
    expect(loadEarlier.tagName).toBe('BUTTON')

    const questionRow = snapshot.rows.find(row => row.element.contains(question))
    const answerRow = snapshot.rows.find(row => row.element.contains(answer))
    expect(questionRow).toMatchObject({
      anchorSeq: 1, readingSeq: 1, turn: 1, turnStartSeq: 3, flowKind: 'user', key: 'fixture:user:1',
    })
    expect(questionRow?.part).toBeUndefined()
    expect(questionRow?.disclosures).toBeUndefined()
    expect(answerRow).toMatchObject({
      anchorSeq: 2, readingSeq: 2, turn: 1, turnStartSeq: 3, flowKind: 'assistant-step',
      key: 'fixture:assistant:2',
    })
    expect(snapshot.rows.indexOf(questionRow!)).toBeLessThan(snapshot.rows.indexOf(answerRow!))
    for (const row of snapshot.rows) {
      expect(row.element.isConnected).toBe(true)
      expect(viewport.root.contains(row.element)).toBe(true)
      expect(row.element.closest('[hidden],[inert],[aria-hidden="true"],[data-turn-process-hidden="true"]')).toBeNull()
    }
    assertRowRawIdentity(snapshot)
    expect(Object.values(questionRow!)).not.toContain('live question')
    expect(h.loadOlder).toHaveBeenCalledTimes(readsBefore.loadOlder)
    expect(h.consumeOlder).toHaveBeenCalledTimes(readsBefore.consumeOlder)
    expect(h.loadThrough).toHaveBeenCalledTimes(readsBefore.loadThrough)
  })

  it('reports the raw group part on grouped rows and keeps ungrouped rows keyless of part', () => {
    const base = chatSnapshotFixture({ nodes: [assistant(2, 'grouped answer', 1, 1)] })
    const h = makeHarness({}, { historyEpoch: 1 }, base)
    const nodeKey = base.order.find(key => base.nodes.get(key)?.kind === 'assistant-step')!
    const groupKey = 'snapshot-parts' as GroupKey
    const groups = new ConversationGroupStore<ProcessGroupData>()
    groups.prepareAndInstall({
      entries: [{ kind: 'group', key: groupKey }, { kind: 'node', key: nodeKey as NodeKey, groupPart: 'response' }],
      groups: { kind: 'replace', snapshots: [{
        key: groupKey,
        members: [{ kind: 'node', key: nodeKey as NodeKey, groupPart: 'reasoning' }],
        data: { turn: 1, closed: false, summary: { counts: [], running: undefined, runningDetail: '' } },
      }] },
    }, id => base.nodes.get(id))
    h.setGrouped(groups)
    h.setHistory({ bindingId: bindingId('grouped-snapshot'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation)
    const answer = view.getByText('grouped answer')
    const viewport = navigation.service.getSnapshot()[0]!
    const snapshot = readSnapshot(viewport)
    const responseRow = snapshot.rows.find(row => row.element.contains(answer))
    expect(responseRow).toMatchObject({
      anchorSeq: 2, readingSeq: 2, turn: 1, flowKind: 'assistant-step', key: nodeKey, part: 'response',
    })
    expect(responseRow?.disclosures).toBeUndefined()
    assertRowRawIdentity(snapshot)
  })

  it('reports the raw disclosure string without parsing it on a node row', () => {
    const h = makeHarness({
      nodes: [userInTurn(1, 'disclosure prompt', 1), assistant(2, 'disclosure answer', 1, 1)],
      turnTimings: new Map([[1, { startTime: 0 }]]),
      turnEnds: new Map([[1, 4]]),
    }, { historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('disclosures'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation)
    const viewport = navigation.service.getSnapshot()[0]!
    const answer = view.getByText('disclosure answer')
    const before = readSnapshot(viewport).rows.find(row => row.element.contains(answer))
    expect(before).toBeDefined()
    if (before === undefined) return
    expect(before.key).toBe('fixture:assistant:2')
    expect(before.disclosures).toBeUndefined()
    act(() => {
      h.props.actions.setDisclosureOpen(1, JSON.stringify(before.key) + '/' + JSON.stringify('detail'), true)
    })
    const after = readSnapshot(viewport).rows.find(row => row.element === before.element)
    expect(after).toBeDefined()
    expect(after?.disclosures).toBe(JSON.stringify(['"detail"']))
    expect(after?.element.getAttribute('data-chat-disclosures')).toBe(after?.disclosures)
    expect(Array.isArray(after?.disclosures)).toBe(false)
  })

  it('reads history region rows and returns to live rows when the region closes', async () => {
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'historical prompt' }] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1', authority,
    }))
    const holdsHistoryAuthority = vi.fn(() => true)
    const h = makeHarness({
      nodes: [userInTurn(8, 'live prompt', 3)], readWindow,
      createHistoryAssembler: await historyAssemblerFactory(), holdsHistoryAuthority,
    }, { hasMore: true, historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('region-snapshot'), historyEpoch: 1, firstSeq: 8, reconciliation: 1 })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'historical prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'live prompt', response: '' },
    ])
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation, { readRange: readWindow })
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const historical = await view.findByText('historical prompt')
    const live = view.getByText('live prompt')
    const regionElement = historical.closest<HTMLElement>('[data-chat-history-region]')!
    expect(regionElement).not.toBeNull()
    const viewport = navigation.service.getSnapshot()[0]!
    const regionSnapshot = readSnapshot(viewport)
    expect(regionSnapshot.content).toBe(view.container.querySelector('[data-conversation-content]'))
    expect(regionSnapshot.historyRegion).toBe(regionElement)
    expect(regionSnapshot.historyFailed).toBe(false)
    const historicalRow = regionSnapshot.rows.find(row => row.element.contains(historical))
    expect(historicalRow).toMatchObject({ anchorSeq: 4, readingSeq: 4, turn: 2, turnStartSeq: 3, flowKind: 'user' })
    expect(historicalRow?.key).toBeTruthy()
    expect(regionSnapshot.rows.every(row => regionElement.contains(row.element))).toBe(true)
    expect(regionSnapshot.rows.some(row => row.element.contains(live))).toBe(false)
    expect(live.isConnected).toBe(true)
    assertRowRawIdentity(regionSnapshot)

    fireEvent.click(view.getByRole('button', { name: '回到底部' }))
    await vi.waitFor(() => { expect(view.container.querySelector('[data-chat-history-region]')).toBeNull() })
    expect(regionElement.isConnected).toBe(false)
    const liveSnapshot = readSnapshot(viewport)
    expect(liveSnapshot.historyRegion).toBeNull()
    const liveRow = liveSnapshot.rows.find(row => row.element.contains(live))
    expect(liveRow).toMatchObject({
      anchorSeq: 8, readingSeq: 8, turn: 3, flowKind: 'user', key: 'fixture:user:8',
    })
    expect(liveSnapshot.rows.some(row => row.element.contains(historical))).toBe(false)
    assertRowRawIdentity(liveSnapshot)
  })

  it('replaces the viewport when seek authority is retired and keeps the revoked handle inert', async () => {
    const entries: SessionLiveEventEntry[] = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
        data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'stale prompt' }] } } },
    ]
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1', authority,
    }))
    const holdsHistoryAuthority = vi.fn(() => true)
    const h = makeHarness({
      nodes: [userInTurn(8, 'live prompt', 3)], readWindow,
      createHistoryAssembler: await historyAssemblerFactory(), holdsHistoryAuthority,
    }, { hasMore: true, historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('stale-region'), historyEpoch: 1, firstSeq: 8, reconciliation: 1 })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'stale prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'live prompt', response: '' },
    ])
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation, { readRange: readWindow })
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const historical = await view.findByText('stale prompt')
    const live = view.getByText('live prompt')
    const regionElement = historical.closest<HTMLElement>('[data-chat-history-region]')!
    const oldViewport = navigation.service.getSnapshot()[0]!
    expect(readSnapshot(oldViewport).historyRegion).toBe(regionElement)

    holdsHistoryAuthority.mockReturnValue(false)
    act(() => { h.setSession({ seekRevision: 2 }) })

    expect(regionElement.isConnected).toBe(false)
    // retireBrowserSeek revokes the browser seek binding: the old viewport handle must not survive.
    expect(oldViewport.readNavigation?.()).toBeUndefined()
    const signal = new AbortController().signal
    await act(async () => {
      expect(await oldViewport.seek({ sessionId: SID, seq: 8, key: 'fixture:user:8' }, signal)).toBeNull()
    })
    const newViewport = navigation.service.getSnapshot()[0]
    expect(newViewport).toBeDefined()
    expect(newViewport).not.toBe(oldViewport)
    const after = readSnapshot(newViewport!)
    expect(after.historyRegion).toBeNull()
    expect(after.rows.some(row => row.element.contains(historical))).toBe(false)
    expect(after.rows.some(row => row.element.contains(live))).toBe(true)
  })

  it('reads a visible inherited-history boundary and its divider row', () => {
    const base = chatSnapshotFixture({ nodes: [user(1, 'inherited question'), user(3, 'own question')] })
    const divider: ChatNode<'inherited-history'> = {
      key: 'fixture:inherited-history', id: 'inherited-history', target: 'chat', kind: 'inherited-history',
      anchorSeq: 2, visibility: 'visible', location: { kind: 'session' }, data: {},
    }
    const chat = new ChatSnapshotBuilder().replace({ nodes: [...base.nodes.values(), divider], timeline: base.timeline })
    const h = makeHarness({ chat }, { historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('inherited-live'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation)
    const viewport = navigation.service.getSnapshot()[0]!
    const separator = view.getByRole('separator', { name: '以上为继承的历史消息' })
    const snapshot = readSnapshot(viewport)
    expect(snapshot.inheritedBoundary).toBe(2)
    const dividerRow = snapshot.rows.find(row => row.element.contains(separator))
    expect(dividerRow).toMatchObject({
      anchorSeq: 2, readingSeq: 2, key: 'fixture:inherited-history', flowKind: 'inherited-history',
    })
    expect(dividerRow?.turn).toBeUndefined()
    expect(dividerRow?.turnStartSeq).toBeUndefined()
    expect(dividerRow?.part).toBeUndefined()
    assertRowRawIdentity(snapshot)
  })

  it('prefers the visible region divider over the hidden live divider', async () => {
    const base = chatSnapshotFixture({ nodes: [userInTurn(8, 'live prompt', 3)] })
    const liveDivider: ChatNode<'inherited-history'> = {
      key: 'fixture:live-inherited', id: 'live-inherited', target: 'chat', kind: 'inherited-history',
      anchorSeq: 7, visibility: 'visible', location: { kind: 'session' }, data: {},
    }
    const chat = new ChatSnapshotBuilder().replace({ nodes: [...base.nodes.values(), liveDivider], timeline: base.timeline })
    const entries = regionEntries(3, 5, 'historical prompt', 4)
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1', authority,
    }))
    const h = makeHarness({
      chat, readWindow,
      createHistoryAssembler: await snapshotAssemblerFactory(),
      holdsHistoryAuthority: token => token === authority,
    }, { hasMore: true, historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('region-divider'), historyEpoch: 1, firstSeq: 8, reconciliation: 1 })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'historical prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'live prompt', response: '' },
    ])
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation, { readRange: readWindow })
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const historical = await view.findByText('historical prompt')
    const regionElement = historical.closest<HTMLElement>('[data-chat-history-region]')!
    const viewport = navigation.service.getSnapshot()[0]!
    const snapshot = readSnapshot(viewport)
    expect(snapshot.historyRegion).toBe(regionElement)
    expect(snapshot.inheritedBoundary).toBe(4)
    const separator = view.getByRole('separator', { name: '以上为继承的历史消息' })
    const dividerRow = snapshot.rows.find(row => row.element.contains(separator))
    expect(dividerRow).toMatchObject({ anchorSeq: 4, readingSeq: 4, flowKind: 'inherited-history' })
    expect(snapshot.rows.every(row => regionElement.contains(row.element))).toBe(true)
    assertRowRawIdentity(snapshot)
  })

  it('falls back to the hidden live divider when no visible divider exists', async () => {
    const base = chatSnapshotFixture({ nodes: [userInTurn(8, 'live prompt', 3)] })
    const liveDivider: ChatNode<'inherited-history'> = {
      key: 'fixture:live-inherited', id: 'live-inherited', target: 'chat', kind: 'inherited-history',
      anchorSeq: 7, visibility: 'visible', location: { kind: 'session' }, data: {},
    }
    const chat = new ChatSnapshotBuilder().replace({ nodes: [...base.nodes.values(), liveDivider], timeline: base.timeline })
    const entries = regionEntries(3, 4, 'historical prompt')
    const readWindow = vi.fn(async (seq: number) => ({
      entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1', authority,
    }))
    const h = makeHarness({
      chat, readWindow,
      createHistoryAssembler: await snapshotAssemblerFactory(),
      holdsHistoryAuthority: token => token === authority,
    }, { hasMore: true, historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('hidden-divider'), historyEpoch: 1, firstSeq: 8, reconciliation: 1 })
    h.setOutline([
      { turn: 2, seq: 3, prompt: 'historical prompt', response: '' },
      { turn: 3, seq: 8, prompt: 'live prompt', response: '' },
    ])
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation, { readRange: readWindow })
    fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
    const historical = await view.findByText('historical prompt')
    const regionElement = historical.closest<HTMLElement>('[data-chat-history-region]')!
    const viewport = navigation.service.getSnapshot()[0]!
    const snapshot = readSnapshot(viewport)
    expect(snapshot.historyRegion).toBe(regionElement)
    expect(snapshot.inheritedBoundary).toBe(7)
    expect(view.queryByRole('separator', { name: '以上为继承的历史消息' })).toBeNull()
    expect(snapshot.rows.every(row => regionElement.contains(row.element))).toBe(true)
    assertRowRawIdentity(snapshot)
  })

  it('reports the manual history control and its failure state', () => {
    const h = makeHarness({ nodes: [userInTurn(1, 'history question', 1)] }, {
      hasMore: true, historyEpoch: 1, historyLoadStatus: 'idle',
    })
    h.setHistory({ bindingId: bindingId('control-snapshot'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation)
    const viewport = navigation.service.getSnapshot()[0]!
    const snapshot = readSnapshot(viewport)
    expect(snapshot.historyFailed).toBe(false)
    expect(snapshot.historyControl).toBe(view.getByRole('button', { name: '加载更早' }))
    act(() => { h.setSession({ historyLoadStatus: 'error' }) })
    const failed = readSnapshot(viewport)
    expect(failed.historyFailed).toBe(true)
    const retry = view.getByRole('button', { name: '重新加载' })
    expect(failed.historyControl).toBe(retry)
    expect(retry.tagName).toBe('BUTTON')
  })

  it('omits the manual history control when no older page exists', () => {
    const h = makeHarness({ nodes: [userInTurn(1, 'complete question', 1)] }, {
      hasMore: false, historyEpoch: 1,
    })
    h.setHistory({ bindingId: bindingId('no-more'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    renderWithChrome(h, navigation)
    const viewport = navigation.service.getSnapshot()[0]!
    const snapshot = readSnapshot(viewport)
    expect(snapshot.historyControl).toBeNull()
    expect(snapshot.historyFailed).toBe(false)
  })

  it('distinguishes nested step scroll areas from the outer flow', () => {
    const h = makeCompletionHarness('standard')
    h.setSession({ historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('nested-scroll'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation)
    expect(navigation.service.getSnapshot()).toHaveLength(1)
    const body = view.container.querySelector<HTMLElement>('[data-step-process-body]')
    expect(body).not.toBeNull()
    const member = body!.querySelector<HTMLElement>('[data-chat-node-key]') ?? body!
    const flow = view.container.querySelector<HTMLElement>('[data-chat-flow]')!
    const viewport = navigation.service.getSnapshot()[0]!
    const snapshot = readSnapshot(viewport)
    expect(snapshot.isNestedScroll(body!)).toBe(true)
    expect(snapshot.isNestedScroll(member)).toBe(true)
    expect(snapshot.isNestedScroll(flow)).toBe(false)
    expect(snapshot.isNestedScroll(viewport.root)).toBe(false)
    expect(snapshot.isNestedScroll(document.body)).toBe(false)
    for (const row of snapshot.rows) {
      expect(row.element.closest('[hidden],[inert],[aria-hidden="true"],[data-turn-process-hidden="true"]')).toBeNull()
    }
    assertRowRawIdentity(snapshot)
  })

  it('binds each mounted view target and snapshot to its own occurrence', () => {
    const navigation = createChatNavigation()
    const mainHarness = makeHarness({ nodes: [userInTurn(1, 'main question', 1)] }, { historyEpoch: 1 })
    mainHarness.setHistory({ bindingId: bindingId('main-snapshot'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const sideHarness = makeHarness({ nodes: [userInTurn(20, 'side question', 2)] }, { historyEpoch: 1 })
    sideHarness.setHistory({ bindingId: bindingId('side-snapshot'), historyEpoch: 1, firstSeq: 20, reconciliation: 1 })
    const mainView = renderWithChrome(mainHarness, navigation, { variant: 'main' })
    const sideView = renderWithChrome(sideHarness, navigation, {
      variant: 'embedded', occurrence: 'embedded', sidechat: true,
    })
    const views = navigation.service.getSnapshot()
    expect(views).toHaveLength(2)
    const mainViewport = views.find(view => view.variant === 'main')!
    const sideViewport = views.find(view => view.variant === 'embedded')!
    expect(mainViewport).toBeDefined()
    expect(sideViewport).toBeDefined()
    const targets = navigation.service.getTurnTargets?.() ?? []
    expect(targets).toHaveLength(2)
    const mainTarget = targets.find(target => target.occurrence === 'main')!
    const sideTarget = targets.find(target => target.occurrence === 'embedded')!
    expect(mainTarget).toBeDefined()
    expect(sideTarget).toBeDefined()
    const mainText = mainView.getByText('main question')
    const sideText = sideView.getByText('side question')
    expect(typeof mainTarget.navigationView).toBe('function')
    expect(typeof sideTarget.navigationView).toBe('function')
    expect(typeof mainTarget.isSidechat).toBe('function')
    expect(typeof sideTarget.isSidechat).toBe('function')
    expect(mainTarget.navigationView?.()).toBe(mainViewport)
    expect(sideTarget.navigationView?.()).toBe(sideViewport)
    expect(mainTarget.navigationView?.()?.root).toBe(mainTarget.element)
    expect(sideTarget.navigationView?.()?.root).toBe(sideTarget.element)
    expect(mainTarget.isSidechat?.()).toBe(false)
    expect(sideTarget.isSidechat?.()).toBe(true)

    const mainSnapshot = readSnapshot(mainViewport)
    const sideSnapshot = readSnapshot(sideViewport)
    expect(mainSnapshot.sidechat).toBe(false)
    expect(sideSnapshot.sidechat).toBe(true)
    expect(mainSnapshot.content).toBe(mainView.container.querySelector('[data-conversation-content]'))
    expect(sideSnapshot.content).toBe(sideView.container.querySelector('[data-conversation-content]'))
    expect(mainSnapshot.rows.some(row => row.element.contains(mainText))).toBe(true)
    expect(mainSnapshot.rows.some(row => row.element.contains(sideText))).toBe(false)
    expect(sideSnapshot.rows.some(row => row.element.contains(sideText))).toBe(true)
    expect(sideSnapshot.rows.some(row => row.element.contains(mainText))).toBe(false)
    expect(mainSnapshot.rows.every(row => mainViewport.root.contains(row.element))).toBe(true)
    expect(sideSnapshot.rows.every(row => sideViewport.root.contains(row.element))).toBe(true)
    assertRowRawIdentity(mainSnapshot)
    assertRowRawIdentity(sideSnapshot)

    sideView.unmount()
    expect(sideViewport.readNavigation?.()).toBeUndefined()
    expect(sideTarget.navigationView?.()).toBeUndefined()
    expect(mainTarget.navigationView?.()).toBe(mainViewport)
    expect(readSnapshot(mainViewport).rows.some(row => row.element.contains(mainText))).toBe(true)
    mainView.unmount()
    expect(mainViewport.readNavigation?.()).toBeUndefined()
    expect(mainTarget.navigationView?.()).toBeUndefined()
  })

  it('keeps snapshot reads and target matching inside one Client registry', () => {
    const first = createChatNavigation()
    const second = createChatNavigation()
    const firstHarness = makeHarness({ nodes: [userInTurn(1, 'first client question', 1)] }, { historyEpoch: 1 })
    firstHarness.setHistory({ bindingId: bindingId('first-client'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const secondHarness = makeHarness({ nodes: [userInTurn(30, 'second client question', 2)] }, { historyEpoch: 1 })
    secondHarness.setHistory({ bindingId: bindingId('second-client'), historyEpoch: 1, firstSeq: 30, reconciliation: 1 })
    const firstView = renderWithChrome(firstHarness, first)
    const secondView = renderWithChrome(secondHarness, second)
    const firstViewport = first.service.getSnapshot()[0]!
    const secondViewport = second.service.getSnapshot()[0]!
    const firstTarget = first.service.getTurnTargets!()[0]!
    const secondTarget = second.service.getTurnTargets!()[0]!
    const firstQuestion = firstView.getByText('first client question')
    const secondQuestion = secondView.getByText('second client question')
    expect(firstTarget.navigationView?.()).toBe(firstViewport)
    expect(secondTarget.navigationView?.()).toBe(secondViewport)
    expect(readSnapshot(firstViewport).rows.some(row => row.element.contains(firstQuestion))).toBe(true)
    expect(readSnapshot(firstViewport).rows.some(row => row.element.contains(secondQuestion))).toBe(false)
    expect(readSnapshot(secondViewport).rows.some(row => row.element.contains(secondQuestion))).toBe(true)
    expect(readSnapshot(secondViewport).rows.some(row => row.element.contains(firstQuestion))).toBe(false)
  })

  it('keeps a sidechat target identifiable while cached history awaits its view registration', () => {
    const h = makeHarness({ nodes: [userInTurn(20, 'cached side prompt', 1)] }, {
      historyAvailability: 'cached', historyEpoch: 1, openState: 'loading', hasMore: true,
    })
    h.setHistory({ bindingId: bindingId('cached-side'), historyEpoch: 1, firstSeq: 20, reconciliation: 1 })
    const navigation = createChatNavigation()
    renderWithChrome(h, navigation, { variant: 'embedded', occurrence: 'embedded', sidechat: true })
    expect(navigation.service.getSnapshot()).toEqual([])
    const targets = navigation.service.getTurnTargets?.() ?? []
    expect(targets).toHaveLength(1)
    const target = targets[0]!
    expect(target.isSidechat?.()).toBe(true)
    expect(target.navigationView?.()).toBeUndefined()
    act(() => { h.setSession({ openState: 'open', historyAvailability: 'confirmed' }) })
    const [viewport] = navigation.service.getSnapshot()
    expect(viewport).toBeDefined()
    expect(target.navigationView?.()).toBe(viewport)
    expect(readSnapshot(viewport!).sidechat).toBe(true)
  })

  it('revokes a superseded viewport snapshot and matches the target to its replacement', () => {
    const h = makeHarness({ nodes: [userInTurn(1, 'epoch question', 1)] }, { historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('epoch-one'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation)
    const oldViewport = navigation.service.getSnapshot()[0]!
    const target = navigation.service.getTurnTargets!()[0]!
    const question = view.getByText('epoch question')
    expect(target.navigationView?.()).toBe(oldViewport)
    expect(readSnapshot(oldViewport).rows.some(row => row.element.contains(question))).toBe(true)
    act(() => {
      h.setSession({ historyEpoch: 2 })
      h.setHistory({ bindingId: bindingId('epoch-two'), historyEpoch: 2, firstSeq: 1, reconciliation: 2 })
    })
    const nextViewport = navigation.service.getSnapshot()[0]
    expect(nextViewport).toBeDefined()
    expect(nextViewport).not.toBe(oldViewport)
    expect(oldViewport.readNavigation?.()).toBeUndefined()
    expect(target.navigationView?.()).toBe(nextViewport)
    expect(readSnapshot(nextViewport!).rows.some(row => row.element.contains(question))).toBe(true)
  })

  it('returns undefined when the registered view loses its DOM connection', () => {
    const h = makeHarness({ nodes: [userInTurn(1, 'detached question', 1)] }, { historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('detached'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    renderWithChrome(h, navigation)
    const viewport = navigation.service.getSnapshot()[0]!
    expect(readSnapshot(viewport).rows.length).toBeGreaterThan(0)
    expect(typeof viewport.readNavigation).toBe('function')
    viewport.root.remove()
    expect(typeof viewport.readNavigation).toBe('function')
    expect(viewport.readNavigation?.()).toBeUndefined()
  })

  it('publishes a collapsed group only as an element and turn geometry row', () => {
    const base = chatSnapshotFixture({ nodes: [assistant(2, 'grouped answer', 1, 1)] })
    const h = makeHarness({}, { historyEpoch: 1 }, base)
    const nodeKey = base.order.find(key => base.nodes.get(key)?.kind === 'assistant-step')!
    const groupKey = 'collapsed-geometry' as GroupKey
    const groups = new ConversationGroupStore<ProcessGroupData>()
    groups.prepareAndInstall({
      entries: [{ kind: 'group', key: groupKey }, { kind: 'node', key: nodeKey as NodeKey, groupPart: 'response' }],
      groups: { kind: 'replace', snapshots: [{
        key: groupKey,
        members: [{ kind: 'node', key: nodeKey as NodeKey, groupPart: 'reasoning' }],
        data: { turn: 1, closed: false, summary: { counts: [], running: undefined, runningDetail: '' } },
      }] },
    }, id => base.nodes.get(id))
    h.setGrouped(groups)
    h.setHistory({ bindingId: bindingId('collapsed-group'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = renderWithChrome(h, navigation)
    const viewport = navigation.service.getSnapshot()[0]!
    const groupElement = view.container.querySelector<HTMLElement>('[data-chat-group-key]')!
    expect(groupElement).not.toBeNull()
    // The collapsed group renders its header row while its members stay unmounted.
    expect(groupElement.querySelector('[data-chat-node-key]')).toBeNull()
    expect(groupElement.closest('[hidden],[inert],[aria-hidden="true"],[data-turn-process-hidden="true"]')).toBeNull()
    // The raw reading sequence belongs to the group's first member, not to the group geometry row.
    expect(groupElement.getAttribute('data-chat-reading-seq')).toBe('2')
    expect(groupElement.getAttribute('data-chat-turn')).toBe('1')
    const snapshot = readSnapshot(viewport)
    const groupRow = snapshot.rows.find(row => row.element === groupElement)
    expect(groupRow).toBeDefined()
    if (groupRow === undefined) return
    expect(groupRow.element).toBe(groupElement)
    expect(groupRow.turn).toBe(1)
    expect(groupRow.anchorSeq).toBeUndefined()
    expect(groupRow.readingSeq).toBeUndefined()
    expect(groupRow.turnStartSeq).toBeUndefined()
    expect(groupRow.flowKind).toBeUndefined()
    expect(groupRow.key).toBeUndefined()
    expect(groupRow.part).toBeUndefined()
    expect(groupRow.disclosures).toBeUndefined()
    const answerRow = snapshot.rows.find(row => row.element.contains(view.getByText('grouped answer')))
    expect(answerRow?.flowKind).toBe('assistant-step')
    expect(answerRow?.key).toBe(nodeKey)
    expect(answerRow?.element).not.toBe(groupElement)
  })

  it.each(['hidden', 'inert'] as const)(
    'cannot read rows after the current live container is marked %s', (mark) => {
      const h = makeHarness({
        nodes: [userInTurn(1, 'container question', 1), assistant(2, 'container answer', 1, 1)],
        turnTimings: new Map([[1, { startTime: 0 }]]),
        turnEnds: new Map([[1, 4]]),
      }, { historyEpoch: 1 })
      h.setHistory({ bindingId: bindingId(`live-container-${mark}`), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
      const navigation = createChatNavigation()
      const view = renderWithChrome(h, navigation)
      const viewport = navigation.service.getSnapshot()[0]!
      const question = view.getByText('container question')
      expect(readSnapshot(viewport).rows.some(row => row.element.contains(question))).toBe(true)
      const container = viewport.scrollport
      expect(container.contains(question)).toBe(true)
      container.setAttribute(mark, '')
      try {
        const snapshot = viewport.readNavigation?.()
        expect(snapshot?.rows ?? []).toEqual([])
      } finally {
        container.removeAttribute(mark)
      }
    },
  )

  it.each(['hidden', 'inert'] as const)(
    'cannot read rows after the current history region container is marked %s', async (mark) => {
      const entries: SessionLiveEventEntry[] = [
        { type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } } },
        { type: 'event', event: { type: 'user/message', seq: SessionSeq(4), time: 5, surfaceOp: 'append',
          data: { id: brandString<MessageId>('old'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hidden region prompt' }] } } },
      ]
      const readWindow = vi.fn(async (seq: number) => ({
        entries, startSeq: seq, endSeq: seq + entries.length, historyVersion: 'v1', authority,
      }))
      const h = makeHarness({
        nodes: [userInTurn(8, 'visible live prompt', 3)], readWindow,
        createHistoryAssembler: await historyAssemblerFactory(), holdsHistoryAuthority: () => true,
      }, { hasMore: true, historyEpoch: 1 })
      h.setHistory({ bindingId: bindingId(`region-container-${mark}`), historyEpoch: 1, firstSeq: 8, reconciliation: 1 })
      h.setOutline([
        { turn: 2, seq: 3, prompt: 'hidden region prompt', response: '' },
        { turn: 3, seq: 8, prompt: 'visible live prompt', response: '' },
      ])
      const navigation = createChatNavigation()
      const view = renderWithChrome(h, navigation, { readRange: readWindow })
      fireEvent.click(await view.findByRole('button', { name: '加载并跳转到第 2 轮' }))
      const historical = await view.findByText('hidden region prompt')
      const viewport = navigation.service.getSnapshot()[0]!
      expect(readSnapshot(viewport).historyRegion).not.toBeNull()
      const container = viewport.scrollport
      expect(container.contains(historical)).toBe(true)
      container.setAttribute(mark, '')
      try {
        const snapshot = viewport.readNavigation?.()
        expect(snapshot?.rows ?? []).toEqual([])
      } finally {
        container.removeAttribute(mark)
      }
    },
  )
})

describe('Relay summary runs', () => {
  const atLocal = (month: number, day: number, hour: number, minute: number, second = 0): number =>
    new Date(2026, month - 1, day, hour, minute, second).getTime()

  const bindingId = (value: string): NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']> =>
    value as NonNullable<NonNullable<ConversationSnapshot['history']>['bindingId']>

  function summaries(container: HTMLElement): HTMLButtonElement[] {
    return [...container.querySelectorAll<HTMLButtonElement>('[data-chat-relay-summary]')]
  }

  function summaryText(container: HTMLElement, index = 0): string {
    return summaries(container)[index]?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
  }

  function originalCardControl(container: HTMLElement, key: string): HTMLElement | null {
    const anchor = container.querySelector<HTMLElement>(`[data-chat-node-key="${key}"]`)
    return anchor?.querySelector<HTMLElement>('[data-disclosure-row], [data-testid^="tool-seat-"]') ?? null
  }

  function cardVisible(container: HTMLElement, key: string): boolean {
    const anchor = container.querySelector<HTMLElement>(`[data-chat-node-key="${key}"]`)
    if (anchor === null) return false
    if (anchor.closest('[hidden],[inert],[aria-hidden="true"]') !== null) return false
    const card = anchor.querySelector<HTMLElement>('[data-chat-relay-card]')
    if (card !== null && card.closest('[hidden],[inert],[aria-hidden="true"]') !== null) return false
    const control = originalCardControl(container, key)
    return control !== null && control.closest('[hidden],[inert],[aria-hidden="true"]') === null
  }

  function renderRelay(
    turn: ReturnType<typeof testTurn>,
    nodes: Parameters<typeof snapshotOf>[0],
    translate?: ChatViewSlotProps['t'],
  ) {
    const h = makeHarness({ chat: snapshotOf(nodes, [turn]) })
    if (translate !== undefined) Object.assign(h.props, { t: translate })
    return render(<h.ChatView {...h.props} />)
  }

  it('shows a relay summary only after a running Turn reaches a terminal state', () => {
    const open = testTurn(1, { closed: false })
    const closed = testTurn(1)
    const openNodes = [
      userNode(open, 1),
      relayNode(open, 2, { time: atLocal(1, 2, 15, 28) }),
      relayNode(open, 3, { time: atLocal(1, 2, 15, 30) }),
      relayNode(open, 4, { time: atLocal(1, 2, 15, 33) }),
    ]
    const h = makeHarness({ chat: snapshotOf(openNodes, [open]) }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    expect(summaries(view.container)).toHaveLength(0)
    for (const node of openNodes.slice(1)) expect(cardVisible(view.container, node.key)).toBe(true)

    const closedNodes = [
      userNode(closed, 1),
      relayNode(closed, 2, { time: atLocal(1, 2, 15, 28) }),
      relayNode(closed, 3, { time: atLocal(1, 2, 15, 30) }),
      relayNode(closed, 4, { time: atLocal(1, 2, 15, 33) }),
    ]
    act(() => { h.set({ chat: snapshotOf(closedNodes, [closed]), running: false }) })
    const [summary] = summaries(view.container)
    expect(summary).toBeDefined()
    expect(summary?.tagName).toBe('BUTTON')
    expect(summary?.getAttribute('type')).toBe('button')
    expect(summary?.getAttribute('aria-expanded')).toBe('false')
    expect(summaryText(view.container)).toBe('15:28 – 15:33 · 收到 3 条消息')
    for (const node of closedNodes.slice(1)) expect(cardVisible(view.container, node.key)).toBe(false)
  })

  it.each(['aborted', 'interrupted', 'error'] as const)('folds relay runs when a running Turn terminates as %s', (reason) => {
    const open = testTurn(1, { closed: false })
    const closed = testTurn(1, { reason: testTurnEndReason(reason) })
    const openNodes = [userNode(open, 1), relayNode(open, 2), relayNode(open, 3), relayNode(open, 4)]
    const h = makeHarness({ chat: snapshotOf(openNodes, [open]) }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    expect(summaries(view.container)).toHaveLength(0)

    const closedNodes = [userNode(closed, 1), relayNode(closed, 2), relayNode(closed, 3), relayNode(closed, 4)]
    act(() => { h.set({ chat: snapshotOf(closedNodes, [closed]), running: false }) })
    expect(summaries(view.container)).toHaveLength(1)
    expect(summaries(view.container)[0]!.getAttribute('aria-expanded')).toBe('false')
    expect(summaryText(view.container)).toContain('收到 3 条消息')
  })

  it('keeps a visible terminal error row between folded runs', () => {
    const turn = testTurn(1, { reason: testTurnEndReason('error') })
    const nodes = [
      userNode(turn, 1),
      relayNode(turn, 2), relayNode(turn, 3), relayNode(turn, 4),
      turnErrorNode(turn, 5),
      relayNode(turn, 6), relayNode(turn, 7), relayNode(turn, 8),
    ]
    const view = renderRelay(turn, nodes)
    expect(summaries(view.container)).toHaveLength(2)
    expect(summaries(view.container).map(summary => (summary.textContent ?? '').includes('收到 3 条消息')))
      .toEqual([true, true])
    const errorRow = view.container.querySelector<HTMLElement>('[data-chat-flow-kind="turn-error"]')
    expect(errorRow).not.toBeNull()
    expect(errorRow?.closest('[hidden],[inert],[aria-hidden="true"]')).toBeNull()
  })

  it('keeps a Turn trigger separate from folded relay runs', () => {
    const turn = testTurn(1)
    const nodes = [
      userNode(turn, 1),
      relayNode(turn, 2), relayNode(turn, 3), relayNode(turn, 4),
      relayTriggerNode(turn, 5),
      relayNode(turn, 6), relayNode(turn, 7), relayNode(turn, 8),
    ]
    const view = renderRelay(turn, nodes)
    expect(summaries(view.container)).toHaveLength(2)
    expect(summaries(view.container).map(summary => (summary.textContent ?? '').includes('收到 3 条消息')))
      .toEqual([true, true])
    const trigger = view.container.querySelector<HTMLElement>('[data-chat-flow-kind="turn-trigger"]')
    expect(trigger).not.toBeNull()
    expect(trigger?.closest('[hidden],[inert],[aria-hidden="true"]')).toBeNull()
  })

  it('leaves one or two relay rows as individual cards', () => {
    const turn = testTurn(1)
    for (const count of [1, 2]) {
      const nodes = [userNode(turn, 1), ...Array.from({ length: count }, (_, index) => relayNode(turn, index + 2))]
      const view = renderRelay(turn, nodes)
      expect(summaries(view.container)).toHaveLength(0)
      for (const node of nodes.slice(1)) expect(cardVisible(view.container, node.key)).toBe(true)
      view.unmount()
    }
  })

  it('counts failed sends inside the sent total and shows the failure segment only when nonzero', () => {
    const turn = testTurn(1)
    const nodes = [
      userNode(turn, 1),
      relayNode(turn, 2, { time: atLocal(1, 2, 15, 28) }),
      relayNode(turn, 3, { time: atLocal(1, 2, 15, 29) }),
      sendNode(turn, 4, { state: 'ok', time: atLocal(1, 2, 15, 30) }),
      sendNode(turn, 5, { state: 'failed', time: atLocal(1, 2, 15, 31) }),
      sendNode(turn, 6, { state: 'pending', time: atLocal(1, 2, 15, 33) }),
    ]
    const view = renderRelay(turn, nodes)
    expect(summaries(view.container)).toHaveLength(1)
    expect(summaryText(view.container)).toBe('15:28 – 15:33 · 收到 2 条消息 · 发送 3 条消息，其中失败 1 条')
    for (const node of nodes.slice(1)) expect(cardVisible(view.container, node.key)).toBe(false)

    const accepted = nodes.map(node => node.key === nodes[4]!.key
      ? sendNode(turn, 5, { state: 'ok', time: atLocal(1, 2, 15, 31) })
      : node)
    const h = makeHarness({ chat: snapshotOf(accepted, [turn]) })
    const acceptedView = render(<h.ChatView {...h.props} />)
    expect(summaryText(acceptedView.container)).toBe('15:28 – 15:33 · 收到 2 条消息 · 发送 3 条消息')
    expect(summaryText(acceptedView.container)).not.toContain('失败')
  })

  it('formats same-minute, cross-day, single-direction, and missing-time summaries', () => {
    const turn = testTurn(1)
    const sameMinute = renderRelay(turn, [
      userNode(turn, 1),
      sendNode(turn, 2, { state: 'failed', time: atLocal(1, 2, 15, 28, 5) }),
      sendNode(turn, 3, { state: 'failed', time: atLocal(1, 2, 15, 28, 20) }),
      sendNode(turn, 4, { state: 'failed', time: atLocal(1, 2, 15, 28, 40) }),
    ])
    expect(summaryText(sameMinute.container)).toBe('15:28 · 发送 3 条消息，其中失败 3 条')
    sameMinute.unmount()

    const crossDay = renderRelay(turn, [
      userNode(turn, 1),
      relayNode(turn, 2, { time: atLocal(1, 2, 23, 58) }),
      relayNode(turn, 3, { time: atLocal(1, 3, 0, 2) }),
      relayNode(turn, 4, { time: atLocal(1, 3, 0, 5) }),
    ])
    expect(summaryText(crossDay.container)).toBe('01-02 23:58 – 01-03 00:05 · 收到 3 条消息')
    crossDay.unmount()

    const missingTime = renderRelay(turn, [
      userNode(turn, 1),
      relayNode(turn, 2, { time: Number.NaN }),
      relayNode(turn, 3, { time: atLocal(1, 2, 15, 30) }),
      relayNode(turn, 4, { time: atLocal(1, 2, 15, 33) }),
    ])
    expect(summaryText(missingTime.container)).toBe('收到 3 条消息')
    missingTime.unmount()
  })

  it('localizes English singular and plural counts and the failed segment', () => {
    const turn = testTurn(1)
    const translateEn = makeTranslate(en, commonEn)
    const view = renderRelay(turn, [
      userNode(turn, 1),
      relayNode(turn, 2, { time: atLocal(1, 2, 15, 28) }),
      sendNode(turn, 3, { state: 'ok', time: atLocal(1, 2, 15, 30) }),
      sendNode(turn, 4, { state: 'failed', time: atLocal(1, 2, 15, 33) }),
    ], translateEn)
    expect(summaryText(view.container)).toBe('15:28 – 15:33 · Received 1 message · Sent 2 messages, 1 failed')

    const singularView = renderRelay(turn, [
      userNode(turn, 1),
      relayNode(turn, 2, { time: atLocal(1, 2, 15, 28) }),
      relayNode(turn, 3, { time: atLocal(1, 2, 15, 30) }),
      sendNode(turn, 4, { state: 'ok', time: atLocal(1, 2, 15, 33) }),
    ], translateEn)
    expect(summaryText(singularView.container)).toBe('15:28 – 15:33 · Received 2 messages · Sent 1 message')
  })

  it('keeps each run independently expandable and preserves choices across work-details modes', () => {
    const turn = testTurn(1)
    const first = [relayNode(turn, 2), relayNode(turn, 3), relayNode(turn, 4)]
    const second = [relayNode(turn, 6), relayNode(turn, 7), relayNode(turn, 8)]
    const nodes = [userNode(turn, 1), ...first, assistantNode(turn, 5, { text: 'between the runs', step: 2 }), ...second]
    const h = makeHarness({ chat: snapshotOf(nodes, [turn]) })
    h.setTranscriptView('standard')
    const view = render(<h.ChatView {...h.props} />)
    expect(summaries(view.container)).toHaveLength(2)
    expect(summaries(view.container).map(summary => summary.getAttribute('aria-expanded'))).toEqual(['false', 'false'])
    expect(first.every(node => cardVisible(view.container, node.key))).toBe(false)
    expect(second.every(node => cardVisible(view.container, node.key))).toBe(false)

    fireEvent.click(summaries(view.container)[0]!)
    expect(summaries(view.container).map(summary => summary.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
    expect(first.every(node => cardVisible(view.container, node.key))).toBe(true)
    expect(second.every(node => cardVisible(view.container, node.key))).toBe(false)

    fireEvent.click(summaries(view.container)[1]!)
    expect(summaries(view.container).map(summary => summary.getAttribute('aria-expanded'))).toEqual(['true', 'true'])
    expect(second.every(node => cardVisible(view.container, node.key))).toBe(true)

    for (const mode of ['compact', 'detailed'] as const) {
      act(() => { h.setTranscriptView(mode) })
      expect(summaries(view.container)).toHaveLength(2)
      expect(summaries(view.container).map(summary => summary.getAttribute('aria-expanded'))).toEqual(['true', 'true'])
      expect([...first, ...second].every(node => cardVisible(view.container, node.key))).toBe(true)
    }

    act(() => { h.setTranscriptView('verbose') })
    expect(summaries(view.container)).toHaveLength(0)
    expect([...first, ...second].every(node => cardVisible(view.container, node.key))).toBe(true)
    expect(view.getByText('between the runs')).toBeTruthy()

    act(() => { h.setTranscriptView('standard') })
    expect(summaries(view.container).map(summary => summary.getAttribute('aria-expanded'))).toEqual(['true', 'true'])
    expect([...first, ...second].every(node => cardVisible(view.container, node.key))).toBe(true)

    fireEvent.click(summaries(view.container)[0]!)
    expect(summaries(view.container).map(summary => summary.getAttribute('aria-expanded'))).toEqual(['false', 'true'])
    expect(first.every(node => cardVisible(view.container, node.key))).toBe(false)
    expect(second.every(node => cardVisible(view.container, node.key))).toBe(true)
  })

  it('shows flat original rows while whole-Turn details are open and keeps the run choice on return', () => {
    const turn = testTurn(1)
    const nodes = [
      userNode(turn, 1),
      turnProcessNode(turn, 0.5, {
        controlAnchorSeq: 2, processStartSeq: 2, answerAnchorSeq: 12, answerStep: 2,
        messageCount: 1, toolCallCount: 1,
      }),
      toolCallNode(turn, 2),
      relayNode(turn, 3), relayNode(turn, 4), relayNode(turn, 5),
      assistantNode(turn, 6, { text: 'between the runs', step: 1 }),
      relayNode(turn, 7), relayNode(turn, 8), relayNode(turn, 9),
      assistantNode(turn, 12, { text: 'final answer', step: 2 }),
    ]
    const h = makeHarness({ chat: snapshotOf(nodes, [turn]) })
    const view = render(<h.ChatView {...h.props} />)
    expect(summaries(view.container)).toHaveLength(2)
    expect(summaries(view.container).map(summary => summary.getAttribute('aria-expanded'))).toEqual(['false', 'false'])
    fireEvent.click(summaries(view.container)[0]!)
    expect(summaries(view.container).map(summary => summary.getAttribute('aria-expanded'))).toEqual(['true', 'false'])

    const toggle = turnProcessControl(view.container)
    expect(toggle).not.toBeNull()
    expect(toggle?.disabled).toBe(false)
    fireEvent.click(toggle!)
    expect(turnProcessControl(view.container)?.getAttribute('aria-expanded')).toBe('true')
    expect(summaries(view.container)).toHaveLength(0)
    for (const node of nodes.filter(candidate => candidate.kind === 'context' || candidate.kind === 'tool-call')) {
      if (node.key === 'turn-process:1') continue
      if (node.kind === 'tool-call' && node.key === 'tool-call:tool-2') continue
      expect(cardVisible(view.container, node.key)).toBe(true)
    }
    const toolSeat = view.getByTestId('tool-seat-tool-2')
    expect(toolSeat.closest('[hidden],[inert],[aria-hidden="true"]')).toBeNull()

    fireEvent.click(turnProcessControl(view.container)!)
    expect(turnProcessControl(view.container)?.getAttribute('aria-expanded')).toBe('false')
    expect(summaries(view.container)).toHaveLength(2)
    expect(summaries(view.container).map(summary => summary.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
    const relayKeys = nodes.filter(node => node.kind === 'context').map(node => node.key)
    expect(cardVisible(view.container, relayKeys[0]!)).toBe(true)
    expect(cardVisible(view.container, relayKeys[3]!)).toBe(false)
  })

  it('keeps a focused original card visible when a terminal Turn folds its relay run', () => {
    const open = testTurn(1, { closed: false })
    const closed = testTurn(1)
    const openNodes = [userNode(open, 1), relayNode(open, 2), relayNode(open, 3), relayNode(open, 4)]
    const h = makeHarness({ chat: snapshotOf(openNodes, [open]) }, { running: true })
    const view = render(<h.ChatView {...h.props} />)
    const focused = originalCardControl(view.container, openNodes[1]!.key)
    expect(focused).not.toBeNull()
    focused!.focus()
    expect(document.activeElement).toBe(focused)

    const closedNodes = [userNode(closed, 1), relayNode(closed, 2), relayNode(closed, 3), relayNode(closed, 4)]
    act(() => { h.set({ chat: snapshotOf(closedNodes, [closed]), running: false }) })
    expect(document.activeElement).toBe(focused)
    expect(focused?.isConnected).toBe(true)
    expect(summaries(view.container)).toHaveLength(1)
    expect(summaries(view.container)[0]!.getAttribute('aria-expanded')).toBe('true')
    for (const node of closedNodes.slice(1)) expect(cardVisible(view.container, node.key)).toBe(true)
  })

  it('keeps the summary heading and focus while an original card handles its own click', () => {
    const turn = testTurn(1)
    const nodes = [userNode(turn, 1), relayNode(turn, 2), relayNode(turn, 3), relayNode(turn, 4)]
    const view = renderRelay(turn, nodes)
    const summary = summaries(view.container)[0]!
    expect(summary.tagName).toBe('BUTTON')
    expect(summary.getAttribute('type')).toBe('button')
    summary.focus()
    fireEvent.click(summary)
    expect(document.activeElement).toBe(summary)
    expect(summary.getAttribute('aria-expanded')).toBe('true')
    expect(summaryText(view.container)).toContain('收到 3 条消息')

    const card = originalCardControl(view.container, nodes[1]!.key)
    expect(card).not.toBeNull()
    fireEvent.click(card!)
    expect(summary.getAttribute('aria-expanded')).toBe('true')
    expect(cardVisible(view.container, nodes[1]!.key)).toBe(true)
    expect(card?.getAttribute('aria-expanded')).toBe('true')
  })

  it('opens a collapsed run when seeking to a hidden member or its first anchor', async () => {
    const turn = testTurn(1)
    const nodes = [userNode(turn, 1), relayNode(turn, 2), relayNode(turn, 3), relayNode(turn, 4)]
    const h = makeHarness({ chat: snapshotOf(nodes, [turn]) }, { historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('relay-seek'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = render(<h.ChatView {...h.props} registerChatViewport={navigation.register} />)
    const viewport = navigation.service.getSnapshot()[0]!
    expect(viewport).toBeDefined()
    expect(summaries(view.container)).toHaveLength(1)
    expect(summaries(view.container)[0]!.getAttribute('aria-expanded')).toBe('false')

    await act(async () => {
      const row = await viewport.seek({ sessionId: SID, key: nodes[3]!.key, seq: nodes[3]!.anchorSeq }, new AbortController().signal)
      expect(row?.dataset.chatNodeKey).toBe(nodes[3]!.key)
    })
    expect(summaries(view.container)[0]?.getAttribute('aria-expanded')).toBe('true')
    for (const node of nodes.slice(1)) expect(cardVisible(view.container, node.key)).toBe(true)

    fireEvent.click(summaries(view.container)[0]!)
    expect(summaries(view.container)[0]?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => {
      const row = await viewport.seek({ sessionId: SID, key: nodes[1]!.key, seq: nodes[1]!.anchorSeq }, new AbortController().signal)
      expect(row?.dataset.chatNodeKey).toBe(nodes[1]!.key)
    })
    expect(summaries(view.container)[0]?.getAttribute('aria-expanded')).toBe('true')
    for (const node of nodes.slice(1)) expect(cardVisible(view.container, node.key)).toBe(true)
  })

  it('extends an open run with prepended history without losing its choice or retained rows', () => {
    const turn = testTurn(1)
    const baseNodes = [userNode(turn, 1), relayNode(turn, 3), relayNode(turn, 4), relayNode(turn, 5)]
    const h = makeHarness({ chat: snapshotOf(baseNodes, [turn]) })
    const view = render(<h.ChatView {...h.props} />)
    expect(summaryText(view.container)).toContain('收到 3 条消息')
    fireEvent.click(summaries(view.container)[0]!)
    expect(summaries(view.container)[0]!.getAttribute('aria-expanded')).toBe('true')
    const beforeControls = [3, 4, 5].map(seq => originalCardControl(view.container, `context:${seq}`))
    expect(beforeControls.every(control => control !== null)).toBe(true)

    const nextNodes = [userNode(turn, 1), relayNode(turn, 2), relayNode(turn, 3), relayNode(turn, 4), relayNode(turn, 5)]
    act(() => { h.set({ chat: snapshotOf(nextNodes, [turn]) }) })
    expect(summaries(view.container)).toHaveLength(1)
    expect(summaryText(view.container)).toContain('收到 4 条消息')
    expect(summaries(view.container)[0]!.getAttribute('aria-expanded')).toBe('true')
    const afterControls = [2, 3, 4, 5].map(seq => originalCardControl(view.container, `context:${seq}`))
    expect(afterControls.every(control => control !== null)).toBe(true)
    expect(afterControls[2]).toBe(beforeControls[1])
    expect(afterControls[3]).toBe(beforeControls[2])
    const anchors = [2, 3, 4, 5].map(seq =>
      view.container.querySelector<HTMLElement>(`[data-chat-node-key="context:${seq}"]`)!)
    for (let index = 0; index < anchors.length - 1; index++) {
      expect(anchors[index]!.compareDocumentPosition(anchors[index + 1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('updates sent and failed counts in place when a send receipt arrives', () => {
    const turn = testTurn(1)
    const nodes = [
      userNode(turn, 1),
      relayNode(turn, 2, { time: atLocal(1, 2, 15, 28) }),
      relayNode(turn, 3, { time: atLocal(1, 2, 15, 29) }),
      sendNode(turn, 4, { state: 'pending', time: atLocal(1, 2, 15, 33), callId: 'relay-send' }),
    ]
    const h = makeHarness({ chat: snapshotOf(nodes, [turn]) })
    const view = render(<h.ChatView {...h.props} />)
    expect(summaryText(view.container)).toBe('15:28 – 15:33 · 收到 2 条消息 · 发送 1 条消息')
    fireEvent.click(summaries(view.container)[0]!)
    expect(summaries(view.container)[0]!.getAttribute('aria-expanded')).toBe('true')

    const failedNodes = [
      userNode(turn, 1),
      relayNode(turn, 2, { time: atLocal(1, 2, 15, 28) }),
      relayNode(turn, 3, { time: atLocal(1, 2, 15, 29) }),
      sendNode(turn, 4, { state: 'failed', time: atLocal(1, 2, 15, 33), callId: 'relay-send' }),
    ]
    act(() => { h.set({ chat: snapshotOf(failedNodes, [turn]) }) })
    expect(summaries(view.container)).toHaveLength(1)
    expect(summaryText(view.container)).toBe('15:28 – 15:33 · 收到 2 条消息 · 发送 1 条消息，其中失败 1 条')
    expect(summaries(view.container)[0]!.getAttribute('aria-expanded')).toBe('true')
    expect(cardVisible(view.container, failedNodes[3]!.key)).toBe(true)

    const acceptedNodes = failedNodes.map(node => node.key === failedNodes[3]!.key
      ? sendNode(turn, 4, { state: 'ok', time: atLocal(1, 2, 15, 33), callId: 'relay-send' })
      : node)
    act(() => { h.set({ chat: snapshotOf(acceptedNodes, [turn]) }) })
    expect(summaryText(view.container)).toBe('15:28 – 15:33 · 收到 2 条消息 · 发送 1 条消息')
    expect(summaries(view.container)[0]!.getAttribute('aria-expanded')).toBe('true')
  })

  it('computes a run across the complete loaded flow and reveals members outside the mounted virtual window', async () => {
    const turns = Array.from({ length: 11 }, (_, index) => testTurn(index + 1))
    const nodes = [
      ...Array.from({ length: 30 }, (_, index) => relayNode(turns[0]!, index + 1)),
      ...turns.slice(1).flatMap((turn, index) =>
        [1, 2, 3].map(offset => relayNode(turn, (index + 2) * 100 + offset))),
    ]
    const snapshot = snapshotOf(nodes, turns)
    const h = makeHarness({ chat: snapshot }, { historyEpoch: 1 })
    h.setHistory({ bindingId: bindingId('relay-virtual'), historyEpoch: 1, firstSeq: 1, reconciliation: 1 })
    const navigation = createChatNavigation()
    const view = render(<h.ChatView {...h.props} registerChatViewport={navigation.register} />)
    const viewport = navigation.service.getSnapshot()[0]!
    expect(summaries(view.container).some(summary => (summary.textContent ?? '').includes('收到 30 条消息'))).toBe(false)

    await act(async () => {
      const row = await viewport.seek({ sessionId: SID, key: nodes[0]!.key, seq: nodes[0]!.anchorSeq }, new AbortController().signal)
      expect(row?.dataset.chatNodeKey).toBe(nodes[0]!.key)
    })
    const summary = summaries(view.container).find(candidate => (candidate.textContent ?? '').includes('收到 30 条消息'))
    expect(summary).toBeDefined()
    expect(summary?.getAttribute('aria-expanded')).toBe('true')
    expect(cardVisible(view.container, nodes[1]!.key)).toBe(true)

    await act(async () => {
      const row = await viewport.seek({ sessionId: SID, key: nodes[29]!.key, seq: nodes[29]!.anchorSeq }, new AbortController().signal)
      expect(row?.dataset.chatNodeKey).toBe(nodes[29]!.key)
    })
    expect(cardVisible(view.container, nodes[29]!.key)).toBe(true)
  })
})
