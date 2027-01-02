/** Folded runs and counts for consecutive relay and root send cards in terminal Chat Turns. */

import type { RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { turnProcessOpen } from '../stores.ts'
import { hasAssistantReplyContent } from './assistant-content.ts'
import { isSettledTool, type ChatNode } from './chat-nodes.ts'
import { isVisibleChatNode } from './chat-visibility.ts'
import { isAtOrOutside } from './group-tree.ts'
import type { ChatNodeStore } from './snapshot.ts'
import type { ChatStoreState } from './store.ts'
import { turnProcessAlwaysOpen, type TurnProcessSpec } from './turn-process.ts'

/** Folded run of received relay cards and root send cards inside one terminal Turn. */
export interface RelayRun {
  /** Stable disclosure key containing the Turn and last member key; prepended history keeps it. */
  readonly id: string
  /** Original Node key of the first card in the run. */
  readonly firstKey: string
  /** Received ordinary relay cards. */
  readonly received: number
  /** Root send calls, including failed calls. */
  readonly sent: number
  /** Settled send calls whose result carries an explicit error. */
  readonly failed: number
  /** First card's call or receive time in ms; undefined when that card records no finite time. */
  readonly startTime: number | undefined
  /** Last card's call or receive time in ms; undefined when that card records no finite time. */
  readonly endTime: number | undefined
}

interface RelayRunsOptions {
  readonly keepReplies: boolean
  readonly deferCollapse: boolean
  readonly state: Pick<ChatStoreState, 'turnProcesses'>
}

type CardFacts =
  | { readonly direction: 'received'; readonly time: number | undefined }
  | { readonly direction: 'sent'; readonly time: number | undefined; readonly failed: boolean }

type TurnDecision =
  | { readonly group: false }
  | { readonly group: true; readonly foldProcess: false; readonly spec: TurnProcessSpec | undefined }
  | { readonly group: true; readonly foldProcess: true; readonly spec: TurnProcessSpec }

const FLAT: TurnDecision = { group: false }

function cardTime(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Recognize an ordinary cross-session or subagent relay message source.
 * @param source - injected context message source value.
 * @returns whether the source is a relay of either Agent Message source kind.
 */
export function isRelaySource(source: unknown): boolean {
  if (typeof source !== 'object' || source === null) return false
  if (!('kind' in source) || !('form' in source)) return false
  return (source.kind === 'dsh-agent-message' || source.kind === 'agent-message')
    && source.form === 'relay'
}

function isRelayContext(node: ChatNode): node is ChatNode<'context'> {
  if (node.kind !== 'context') return false
  return isRelaySource(node.data.source)
}

function isSendToolName(name: string): boolean {
  return name === 'send_agent_message' || name === 'send_message'
}

function cardFacts(node: ChatNode): CardFacts | undefined {
  if (isRelayContext(node)) {
    return { direction: 'received', time: cardTime(node.data.time) }
  }
  if (node.kind !== 'tool-call') return undefined
  const root = node.data.root
  if (!isSendToolName(root.name)) return undefined
  if (isSettledTool(root)) {
    return {
      direction: 'sent',
      time: cardTime(root.callTime ?? root.time),
      failed: root.isError,
    }
  }
  return { direction: 'sent', time: cardTime(root.time), failed: false }
}

function isHiddenByFold(
  node: ChatNode,
  groupPart: string | undefined,
  spec: TurnProcessSpec,
  keepReplies: boolean,
): boolean {
  if (isAtOrOutside(node, 'turn')) return false
  if (node.kind === 'assistant-step' && groupPart !== 'reasoning'
    && hasAssistantReplyContent(node.data.blocks)
    && (keepReplies || node.data.step === spec.answerStep)) return false
  if (node.anchorSeq < spec.processStartSeq) return false
  return spec.answerAnchorSeq === null
    || node.anchorSeq < spec.answerAnchorSeq
    || (groupPart === 'reasoning' && node.kind === 'assistant-step' && node.data.step === spec.answerStep)
}

function decideTurn(
  node: ChatNode,
  key: string,
  nodes: ChatNodeStore,
  options: RelayRunsOptions,
  storeState: ChatStoreState,
): TurnDecision {
  const location = node.location
  if (location.kind !== 'turn' && location.kind !== 'step') return FLAT
  if (location.turn.status !== 'closed') return FLAT
  const presentation = nodes.processSource(key).getSnapshot()
  const deferOpen = nodes.bottomSource(key).getSnapshot() && options.deferCollapse
  if (presentation === undefined) {
    return deferOpen ? FLAT : { group: true, foldProcess: false, spec: undefined }
  }
  const spec = presentation.spec
  if (turnProcessOpen(storeState, spec, deferOpen)) return FLAT
  const alwaysOpen = !presentation.turnClosed || presentation.hasInterleavedInput
    || turnProcessAlwaysOpen(node)
  return alwaysOpen
    ? { group: true, foldProcess: false, spec }
    : { group: true, foldProcess: true, spec }
}

interface RunDraft {
  readonly turn: number
  readonly keys: string[]
  readonly firstKey: string
  lastKey: string
  received: number
  sent: number
  failed: number
  startTime: number | undefined
  endTime: number | undefined
}

/**
 * Fold consecutive ordinary relay cards and root send cards in terminal Turns.
 * @param entries - complete loaded Chat render order before virtual windowing.
 * @param nodes - live Chat Node store for visibility, Turn process, and bottom membership.
 * @param options - folded reply policy, collapse timing, and manual whole-Turn choices.
 * @returns runs with at least three cards, indexed by every member's original Node key.
 */
export function relayRuns(
  entries: readonly RenderEntry[],
  nodes: ChatNodeStore,
  options: RelayRunsOptions,
): ReadonlyMap<string, RelayRun> {
  const result = new Map<string, RelayRun>()
  const storeState: ChatStoreState = {
    turnProcesses: options.state.turnProcesses,
    expandedDisclosures: {},
  }
  let activeTurn: number | undefined
  let decision: TurnDecision | undefined
  let draft: RunDraft | undefined

  const flush = (): void => {
    const current = draft
    draft = undefined
    if (current === undefined || current.keys.length < 3) return
    const run: RelayRun = {
      id: JSON.stringify(['relay', current.turn, current.lastKey]),
      firstKey: current.firstKey,
      received: current.received,
      sent: current.sent,
      failed: current.failed,
      startTime: current.startTime,
      endTime: current.endTime,
    }
    for (const key of current.keys) result.set(key, run)
  }

  const add = (turn: number, key: string, card: CardFacts): void => {
    let current = draft
    if (current === undefined || current.turn !== turn) {
      flush()
      current = {
        turn,
        keys: [],
        firstKey: key,
        lastKey: key,
        received: 0,
        sent: 0,
        failed: 0,
        startTime: card.time,
        endTime: card.time,
      }
      draft = current
    } else {
      current.endTime = card.time
    }
    current.keys.push(key)
    current.lastKey = key
    if (card.direction === 'received') current.received += 1
    else {
      current.sent += 1
      if (card.failed) current.failed += 1
    }
  }

  for (const entry of entries) {
    if (entry.kind === 'group') {
      if (decision !== undefined && decision.group && decision.foldProcess) continue
      flush()
      continue
    }
    const node = nodes.get(entry.key) as ChatNode | undefined
    if (node === undefined) {
      flush()
      activeTurn = undefined
      decision = undefined
      continue
    }
    const location = node.location
    const turn = location.kind === 'turn' || location.kind === 'step' ? location.turn.turn : undefined
    if (turn !== activeTurn) {
      flush()
      activeTurn = turn
      decision = undefined
    }
    if (turn === undefined) continue
    if (!isVisibleChatNode(node)) continue
    if (decision === undefined) decision = decideTurn(node, entry.key, nodes, options, storeState)
    if (!decision.group) {
      flush()
      continue
    }
    const card = cardFacts(node)
    if (card !== undefined) {
      add(turn, entry.key, card)
      continue
    }
    if (decision.foldProcess && isHiddenByFold(node, entry.groupPart, decision.spec, options.keepReplies)) {
      continue
    }
    flush()
  }
  flush()
  return result
}
