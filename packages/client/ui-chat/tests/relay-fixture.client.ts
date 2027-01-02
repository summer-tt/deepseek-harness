/** Builders for relay summary cases shared by grouping and ChatView tests. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import { SessionSeq, type TurnEndReason } from '@deepseek-ai/dsh-session/types'
import type {
  ConversationLocationDataStore, ConversationTimelineSnapshot, ConversationTurnDataMap, NodeKey, RenderEntry,
  TurnLocation,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import type { ChatNode, ChatConversationViewNode } from '../src/client/contract/chat-nodes.ts'
import type { ChatGroupTree } from '../src/client/contract/group-tree.ts'
import type { AssistantBlock, ContextMessageNode, ToolResultNode } from '../src/client/contract/snapshot.ts'
import type { TurnProcessSpec } from '../src/client/contract/turn-process.ts'
import type { TurnProcessViewEntry } from '../src/client/contract/store.ts'
import { ChatSnapshotBuilder } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'

const EMPTY_TURN_DATA: ConversationLocationDataStore<ConversationTurnDataMap> = {
  get: () => undefined,
  source: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
}

/** One synthetic Turn boundary whose data store remains empty. */
export interface TestTurnOptions {
  readonly closed?: boolean
  readonly startTime?: number
  readonly endTime?: number
  readonly reason?: TurnEndReason
  readonly startSeq?: number
  readonly endSeq?: number
}

/**
 * Build one resolved Turn location for Chat summaries.
 * @param turn - Turn number.
 * @param options - boundary presence, times, end reason, and event sequences.
 * @returns a closed Turn by default, or an open Turn when `closed` is false.
 */
export function testTurn(turn: number, options: TestTurnOptions = {}): TurnLocation {
  const closed = options.closed ?? true
  const startTime = options.startTime ?? 0
  return {
    turn,
    start: { type: 'turn/start', seq: SessionSeq(options.startSeq ?? turn * 100), time: startTime, data: { turn } },
    end: closed ? {
      type: 'turn/end', seq: SessionSeq(options.endSeq ?? turn * 100 + 99),
      time: options.endTime ?? startTime + 1_000,
      data: { turn, reason: options.reason ?? { kind: 'completed' } },
    } : undefined,
    status: closed ? 'closed' : 'open',
    steps: [],
    data: EMPTY_TURN_DATA,
  }
}

/**
 * Build a timeline map from the supplied Turn locations.
 * @param turns - Turns in presentation order.
 * @returns the matching timeline snapshot.
 */
export function timelineOf(turns: readonly TurnLocation[]): ConversationTimelineSnapshot {
  return { turnOrder: turns.map(turn => turn.turn), turns: new Map(turns.map(turn => [turn.turn, turn])) }
}

/** Terminal reason used by relay summary fixtures. */
export type TestTerminalReason = 'completed' | 'aborted' | 'interrupted' | 'error'

/**
 * Build a complete Turn end reason for each supported terminal state.
 * @param kind - terminal outcome.
 * @returns a durable Turn end reason.
 */
export function testTurnEndReason(kind: TestTerminalReason): TurnEndReason {
  switch (kind) {
    case 'completed': return { kind: 'completed' }
    case 'aborted': return { kind: 'aborted', reason: { kind: 'user' } }
    case 'interrupted': return { kind: 'interrupted' }
    case 'error': return { kind: 'error', error: { message: 'failed', code: 'UNKNOWN' } }
  }
}

/** Placement shared by every synthetic Turn node. */
interface TurnNodeOptions {
  readonly time?: number
  readonly key?: string
}

function turnPlacement(turn: TurnLocation, seq: number, kind: string, options: TurnNodeOptions) {
  const key = options.key ?? `${kind}:${seq}`
  return {
    key, id: String(seq), target: 'chat' as const, anchorSeq: seq,
    location: { kind: 'turn' as const, turn }, visibility: 'visible' as const,
  }
}

function contextData(seq: number, time: number, text: string, sourceKind: string, senderSessionId: string): ContextMessageNode {
  return {
    kind: 'context',
    seq,
    time,
    content: [{ type: 'text', text }],
    source: { kind: sourceKind, form: 'relay', senderSessionId },
    producer: { role: 'inject', label: sourceKind },
    form: 'relay',
  }
}

/** One received relay context row; `agent-message` covers subagent senders. */
export interface RelayNodeOptions extends TurnNodeOptions {
  readonly text?: string
  readonly sourceKind?: 'dsh-agent-message' | 'agent-message'
  readonly senderSessionId?: string
  readonly groupTree?: ChatGroupTree
}

/**
 * Build a received relay context row outside whole-Turn folding.
 * @param turn - owning Turn.
 * @param seq - anchor sequence.
 * @param options - time, text, sender kind, and identity.
 * @returns a Chat context node carrying relay attribution.
 */
export function relayNode(turn: TurnLocation, seq: number, options: RelayNodeOptions = {}): ChatNode<'context'> {
  const time = options.time ?? seq * 1_000
  const sourceKind = options.sourceKind ?? 'dsh-agent-message'
  return {
    ...turnPlacement(turn, seq, 'context', options),
    kind: 'context',
    groupTree: options.groupTree ?? 'turn',
    data: contextData(seq, time, options.text ?? `relay-${seq}`, sourceKind, options.senderSessionId ?? `sender-${seq}`),
  }
}

/**
 * Build a waking relay Turn trigger, which separates relay runs.
 * @param turn - owning Turn.
 * @param seq - anchor sequence.
 * @param options - time, text, sender kind, and identity.
 * @returns a Chat turn-trigger node carrying relay attribution.
 */
export function relayTriggerNode(turn: TurnLocation, seq: number, options: RelayNodeOptions = {}): ChatNode<'turn-trigger'> {
  const time = options.time ?? seq * 1_000
  const sourceKind = options.sourceKind ?? 'dsh-agent-message'
  return {
    ...turnPlacement(turn, seq, 'turn-trigger', options),
    kind: 'turn-trigger',
    groupTree: 'input',
    data: contextData(seq, time, options.text ?? `trigger-${seq}`, sourceKind, options.senderSessionId ?? `sender-${seq}`),
  }
}

/** Result state of one synthetic root send card. */
export type SendState = 'pending' | 'ok' | 'failed' | 'result-only'

/** Options for one root send card. */
export interface SendNodeOptions extends TurnNodeOptions {
  readonly callTime?: number | null
  readonly state?: SendState
  readonly name?: 'send_agent_message' | 'send_message'
  readonly callId?: string
}

function sendRoot(turn: TurnLocation, seq: number, options: SendNodeOptions): ChatNode<'tool-call'>['data']['root'] {
  const name = options.name ?? 'send_agent_message'
  const state = options.state ?? 'ok'
  const time = options.time ?? seq * 1_000
  const callId = options.callId ?? `${name}-${seq}`
  const argsRaw = '{}'
  const args = PartialArguments.fromText(argsRaw)
  if (state === 'pending') {
    return {
      phase: 'start', argsRaw, args, callId, name, turn: turn.turn, step: 1,
      time: options.callTime ?? time, subCalls: [],
    }
  }
  const resultTime = time
  const callTime = state === 'result-only' ? null : options.callTime === undefined ? time : options.callTime
  const meta = name === 'send_agent_message' || state === 'result-only'
    ? { tool: 'send_agent_message', state: 'accepted', to: 'target', messageId: `m-${callId}` }
    : undefined
  const root: ToolResultNode = {
    kind: 'tool-result',
    seq,
    time: resultTime,
    callId,
    name,
    args,
    call: state === 'result-only' ? null : { name, argsRaw },
    callTime,
    content: [],
    isError: state === 'failed',
    ...meta === undefined ? {} : { meta },
    subCalls: [],
  }
  return root
}

/**
 * Build a root send card (`send_agent_message` or `send_message`).
 * @param turn - owning Turn.
 * @param seq - anchor sequence.
 * @param options - result state, call/result times, tool name, and identity.
 * @returns a Chat tool-call node outside whole-Turn folding.
 */
export function sendNode(turn: TurnLocation, seq: number, options: SendNodeOptions = {}): ChatNode<'tool-call'> {
  const name = options.name ?? 'send_agent_message'
  const callId = options.callId ?? `${name}-${seq}`
  return {
    ...turnPlacement(turn, seq, 'tool-call', { ...options, key: options.key ?? `tool-call:${callId}` }),
    kind: 'tool-call',
    groupTree: 'turn',
    data: { root: sendRoot(turn, seq, options) },
  }
}

/** One non-send tool call, which joins the Turn process when a control exists. */
export function toolCallNode(turn: TurnLocation, seq: number, options: TurnNodeOptions & { readonly name?: string } = {}): ChatNode<'tool-call'> {
  const name = options.name ?? 'bash'
  const time = options.time ?? seq * 1_000
  const callId = `tool-${seq}`
  return {
    ...turnPlacement(turn, seq, 'tool-call', { ...options, key: options.key ?? `tool-call:${callId}` }),
    kind: 'tool-call',
    data: {
      root: {
        kind: 'tool-result', seq, time, callId, name,
        args: PartialArguments.fromText('{"command":"pwd"}'),
        call: { name, argsRaw: '{"command":"pwd"}' },
        callTime: time - 100,
        content: [], isError: false, subCalls: [],
      },
    },
  }
}

/** Options for one synthetic Assistant step row. */
export interface AssistantNodeOptions extends TurnNodeOptions {
  readonly text?: string
  readonly reasoning?: string
  readonly step?: number
  readonly status?: 'settled' | 'running' | 'interrupted'
}

/**
 * Build an Assistant step with optional reply text and reasoning blocks.
 * @param turn - owning Turn.
 * @param seq - anchor sequence.
 * @param options - reply/reasoning content, step number, and identity.
 * @returns an Assistant Chat node.
 */
export function assistantNode(turn: TurnLocation, seq: number, options: AssistantNodeOptions = {}): ChatNode<'assistant-step'> {
  const blocks: AssistantBlock[] = [
    ...options.reasoning === undefined ? [] : [{ kind: 'reasoning' as const, text: options.reasoning }],
    ...options.text === undefined ? [] : [{ kind: 'text' as const, text: options.text }],
  ]
  const time = options.time ?? seq * 1_000
  return {
    ...turnPlacement(turn, seq, 'assistant-step', options),
    kind: 'assistant-step',
    data: {
      status: options.status ?? 'settled',
      turn: turn.turn,
      step: options.step ?? 1,
      blocks,
      time,
    },
  }
}

/** Options for one opening human input row. */
export interface UserNodeOptions extends TurnNodeOptions {
  readonly text?: string
  readonly groupTree?: ChatGroupTree
}

/**
 * Build a durable user message; in-Turn rows open the latest exchange by default.
 * @param turn - owning Turn.
 * @param seq - anchor sequence.
 * @param options - text, group-tree position, and identity.
 * @returns a Chat user node.
 */
export function userNode(turn: TurnLocation, seq: number, options: UserNodeOptions = {}): ChatNode<'user'> {
  const time = options.time ?? seq * 1_000
  const messageId = brandString<MessageId>(`user-${seq}`)
  return {
    ...turnPlacement(turn, seq, 'user', options),
    kind: 'user',
    groupTree: options.groupTree ?? 'exchange',
    data: {
      kind: 'user', messageId, seq, time,
      content: [{ type: 'text', text: options.text ?? `prompt-${seq}` }],
      source: null,
    },
  }
}

/**
 * Build a user steering row that separates relay runs.
 * @param turn - owning Turn.
 * @param seq - anchor sequence.
 * @param text - interjection text.
 * @returns a Chat steering node.
 */
export function steeringNode(turn: TurnLocation, seq: number, text = `steer-${seq}`): ChatNode<'steering'> {
  return {
    ...turnPlacement(turn, seq, 'steering', {}),
    kind: 'steering',
    groupTree: 'input',
    data: {
      kind: 'steering',
      messageId: brandString<MessageId>(`steer-${seq}`),
      seq,
      time: seq * 1_000,
      content: [{ type: 'text', text }],
      source: null,
    },
  }
}

/** Options for one synthetic whole-Turn process control. */
export interface TurnProcessNodeOptions extends TurnNodeOptions {
  readonly controlAnchorSeq?: number
  readonly processStartSeq?: number
  readonly answerAnchorSeq?: number | null
  readonly answerStep?: number | null
  readonly inlineReasoning?: boolean
  readonly messageCount?: number
  readonly toolCallCount?: number
  readonly subagentCount?: number
}

/**
 * Build the visible whole-Turn process header associated with a Turn.
 * @param turn - owning Turn.
 * @param anchorSeq - ordering position (normally just before process evidence).
 * @param options - Turn-process specification fields and identity.
 * @returns a Chat turn-process node.
 */
export function turnProcessNode(
  turn: TurnLocation,
  anchorSeq: number,
  options: TurnProcessNodeOptions = {},
): ChatNode<'turn-process'> {
  const spec: TurnProcessSpec = {
    turn: turn.turn,
    controlAnchorSeq: options.controlAnchorSeq ?? anchorSeq,
    processStartSeq: options.processStartSeq ?? anchorSeq,
    answerAnchorSeq: options.answerAnchorSeq ?? null,
    answerStep: options.answerStep ?? null,
    inlineReasoning: options.inlineReasoning ?? false,
    messageCount: options.messageCount ?? 0,
    toolCallCount: options.toolCallCount ?? 0,
    subagentCount: options.subagentCount ?? 0,
  }
  return {
    ...turnPlacement(turn, anchorSeq, 'turn-process', { ...options, key: options.key ?? `turn-process:${turn.turn}` }),
    kind: 'turn-process',
    groupTree: 'turn',
    data: spec,
  }
}

/**
 * Build a visible terminal failure row.
 * @param turn - owning Turn.
 * @param seq - anchor sequence.
 * @returns a Chat turn-error node.
 */
export function turnErrorNode(turn: TurnLocation, seq: number): ChatNode<'turn-error'> {
  return {
    ...turnPlacement(turn, seq, 'turn-error', {}),
    kind: 'turn-error',
    groupTree: 'turn',
    data: { kind: 'turn-error', seq, time: seq * 1_000, turn: turn.turn, step: 0, message: 'failed' },
  }
}

/**
 * Build a visible row no relay rule recognizes.
 * @param turn - owning Turn.
 * @param seq - anchor sequence.
 * @returns an unknown Chat node.
 */
export function unknownNode(turn: TurnLocation, seq: number): ChatNode<'unknown'> {
  const time = seq * 1_000
  return {
    ...turnPlacement(turn, seq, 'unknown', {}),
    kind: 'unknown',
    groupTree: 'turn',
    data: { kind: 'unknown', seq, time, type: 'test/unknown', data: { label: `unknown-${seq}` } },
  }
}

/**
 * Build an unrecognized relay-shaped context row that the Agent message card declines.
 * @param turn - owning Turn.
 * @param seq - anchor sequence.
 * @returns a context node with an unrecognized source kind.
 */
export function unknownRelayNode(turn: TurnLocation, seq: number): ChatNode<'context'> {
  const base = relayNode(turn, seq, { key: `unknown-relay:${seq}`, text: `unknown-relay-${seq}` })
  return {
    ...base,
    data: {
      ...base.data,
      source: { kind: 'mystery', form: 'relay' },
      producer: { role: 'inject', label: 'mystery' },
    },
  }
}

/** Options accepted by relay grouping for one snapshot. */
export interface RelayRunTestOptions {
  readonly keepReplies?: boolean
  readonly deferCollapse?: boolean
  readonly turnProcesses?: readonly TurnProcessViewEntry[]
}

/**
 * Build the options object consumed by `relayRuns`.
 * @param options - overrides for policy, collapse deferral, and stored whole-Turn choices.
 * @returns the grouping options.
 */
export function relayRunOptions(options: RelayRunTestOptions = {}) {
  return {
    keepReplies: options.keepReplies ?? true,
    deferCollapse: options.deferCollapse ?? false,
    state: { turnProcesses: [...options.turnProcesses ?? []] },
  }
}

/**
 * Convert snapshot node order into flat render entries.
 * @param snapshot - built Chat snapshot.
 * @returns node render entries in presentation order.
 */
export function flatEntries(snapshot: { readonly order: readonly string[] }): readonly RenderEntry[] {
  return snapshot.order.map(key => ({ kind: 'node' as const, key: key as NodeKey }))
}

/**
 * Store nodes in a fresh Chat snapshot builder.
 * @param nodes - complete Chat node set.
 * @param turns - owning Turns.
 * @returns the built snapshot.
 */
export function snapshotOf(
  nodes: readonly ChatConversationViewNode[],
  turns: readonly TurnLocation[],
) {
  return new ChatSnapshotBuilder().replace({ nodes, timeline: timelineOf(turns) })
}
