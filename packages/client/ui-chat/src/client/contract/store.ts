/** Chat-owned per-Session view state. */

/** Tool call identity as carried by Chat nodes. */
export type ToolCallId = string

/** One manual whole-Turn disclosure choice for a Turn answer generation. */
export interface TurnProcessViewEntry {
  readonly turn: number
  readonly answerStep: number
  /** Explicitly collapsed; absent means explicitly opened. */
  readonly collapsed?: true
}

/** Standalone rows remain visible and retain their choices when their Turn folds. */
export type DisclosureOwner = number | 'standalone'

/** Per-Session state shared only by the Chat view and details surface. */
export interface ChatStoreState {
  turnProcesses: TurnProcessViewEntry[]
  /** Only manually opened groups and row details survive virtualization. Closing a Turn clears its entries. */
  expandedDisclosures: Partial<Record<DisclosureOwner, Record<string, true>>>
}
