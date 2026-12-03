/**
 * The rows one historical region shows, rendered through the ordinary Chat flow.
 *
 * The region's own order is the entry list, so the flow draws exactly the rows the region
 * assembled. Nothing here reads the live window.
 */
import { useSyncExternalStore, type ReactNode } from 'react'
import type { NodeKey } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatFlowOwnerProps } from '../contract/slots.ts'
import type { HistoryRegion } from './history-region.ts'

/** Props for one region's rows. */
export interface HistoryRowsProps extends Omit<ChatFlowOwnerProps, 'entries' | 'pendingInputs' | 'lastInputTurn'> {
  readonly region: HistoryRegion
  readonly deferCollapse: boolean
  readonly children: (owner: ChatFlowOwnerProps) => ReactNode
}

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
  if (snapshot === undefined) return null
  return children({
    ...owner,
    deferCollapse,
    entries: snapshot.order.map(key => ({ kind: 'node' as const, key: key as NodeKey })),
    pendingInputs: [],
    lastInputTurn: undefined,
  })
}
