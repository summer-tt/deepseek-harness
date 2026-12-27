/**
 * The rows one historical region shows, rendered through the ordinary Chat flow.
 *
 * Group membership and row order belong to this region's assembler.
 */
import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { NodeKey } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatFlowOwnerProps } from '../contract/slots.ts'
import type { HistoryRegion } from './history-region.ts'

/** Props for one region's rows. */
export interface HistoryRowsProps extends Omit<ChatFlowOwnerProps, 'entries' | 'pendingInputs' | 'lastInputTurn' | 'forkAt' | 'canFork'> {
  readonly region: HistoryRegion
  readonly deferCollapse: boolean
  readonly children: (owner: ChatFlowOwnerProps) => ReactNode
}

/** Older flow renderers call forkAt unconditionally. Detached pages have no live fork authority. */
function ignoreHistoryFork(): void {}

/**
 * @param props - the region, the shared owner props, and the flow dispatcher.
 * @returns the region's rows as the flow renders them.
 */
export function HistoryRows({ region, children, deferCollapse, ...owner }: HistoryRowsProps): ReactNode {
  // Subscribe so a region that publishes a new window re-renders its rows.
  const snapshot = useSyncExternalStore(
    listener => region.subscribe(listener),
    () => region.getSnapshot(),
    () => region.getSnapshot(),
  )
  const grouped = region.scope.grouped?.entries
  const entries = useMemo(() => grouped ?? snapshot?.order.map(key => ({ kind: 'node' as const, key: key as NodeKey })),
    [grouped, snapshot?.order])
  if (snapshot === undefined || entries === undefined) return null
  return children({
    ...owner,
    forkAt: ignoreHistoryFork,
    canFork: false,
    deferCollapse,
    entries,
    pendingInputs: [],
    lastInputTurn: undefined,
  })
}
