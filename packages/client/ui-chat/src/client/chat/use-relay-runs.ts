/** Fold Chat communication runs from stable row and snapshot inputs. */
import { useMemo } from 'react'
import type { RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { relayRuns, type RelayRun } from '../contract/relay-runs.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import type { ChatFlowSlotProps } from '../contract/slots.ts'
import type { ChatStoreState } from '../contract/store.ts'

const EMPTY_RUNS: ReadonlyMap<string, RelayRun> = new Map()

/** Presentation and snapshot state that decide whether relay runs are currently folded. */
interface RelayRunPolicy {
  /** Whether this flow is the live transcript rather than a detached history region. */
  readonly live: boolean
  /** Whether the live session is running; streaming updates keep the original flat order. */
  readonly running: boolean
  /** Whether the latest live Turn is still open; waiting and paused Turns keep the original flat order. */
  readonly latestTurnOpen: boolean
  /** Whether the active transcript mode folds completed Turns; Verbose disables relay folds. */
  readonly enabled: boolean
  /** Whether assistant replies stay outside whole-Turn folding. */
  readonly keepReplies: boolean
  /** Raw collapse-timing deferral; the grouping function combines it with bottom membership. */
  readonly deferCollapse: boolean
  /** Stored whole-Turn detail choices; an explicitly opened Turn stays flat. */
  readonly turnProcesses: ChatStoreState['turnProcesses']
}

/**
 * Compute folded relay runs for the complete loaded row sequence.
 * A running live transcript selects nothing from the Chat snapshot so streaming updates do not re-render or rescan;
 * a settled transcript and detached history region recompute once per published snapshot, mode, or Turn choice.
 * @param useChat - current flow's Chat snapshot selector hook.
 * @param entries - complete loaded Chat render order before virtual windowing.
 * @param nodes - live Chat node store for the current flow.
 * @param policy - live state, display mode, folded replies, collapse deferral, and whole-Turn detail state.
 * @returns folded runs indexed by each member's original node key, or an empty map when none are folded.
 */
export function useRelayRuns(
  useChat: ChatFlowSlotProps['useChat'],
  entries: readonly RenderEntry[],
  nodes: ChatNodeStore,
  policy: RelayRunPolicy,
): ReadonlyMap<string, RelayRun> {
  const { live, running, latestTurnOpen, enabled, keepReplies, deferCollapse, turnProcesses } = policy
  const snapshot = useChat(next => enabled && !(live && (running || latestTurnOpen)) ? next : undefined)
  return useMemo(() => enabled
    ? relayRuns(entries, nodes, { keepReplies, deferCollapse, state: { turnProcesses } })
    : EMPTY_RUNS,
  [enabled, entries, nodes, keepReplies, deferCollapse, turnProcesses, snapshot])
}
