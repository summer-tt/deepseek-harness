/**
 * Pure types of the turn outline and user input positions, free of host-side value imports
 * (zod, the projection definition). Host consumers import `./types`; client
 * aggregates import `./client`, which re-exports this module.
 *
 * @module @deepseek-ai/dsh-session-turn-outline/types
 */

import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'

export {}

/** One started turn's outline facts, independent of what a client has paged in. */
export interface TurnOutlineEntry {
  /** Host-assigned turn number (the `turn/start` payload). */
  readonly turn: number
  /** The turn's `turn/start` event seq — paging a window back through this seq loads the whole turn. */
  readonly seq: SessionSeq
  /** Bounded first-human-prompt preview (one rail-card line); `''` until an eligible prompt lands. */
  readonly prompt: string
  /** Bounded final-response preview (up to three rail-card lines); `''` until the turn ends with assistant text. */
  readonly response: string
}

/**
 * Fold state: the served entries plus the open turn's response draft. The
 * draft buffers the newest text-bearing assistant message until `turn/end`
 * commits it, and the wire view projects only `turns` — draft-only applies
 * keep that array's identity, so the change feed stays quiet between turn
 * boundaries.
 */
export interface TurnOutlineState {
  /** Started turns in ascending turn order. */
  readonly turns: readonly TurnOutlineEntry[]
  /** First human event and settled assistant preview source for each turn. */
  readonly sources: Readonly<Record<number, {
    readonly prompt?: SessionSeq | undefined
    readonly response?: SessionSeq | undefined
  }>>
  /** Newest text-bearing assistant preview of the open turn. */
  readonly draft: string
  /** Event identity of the buffered preview, when present. */
  readonly draftSeq?: SessionSeq | undefined
}

/** One retained human input, including steering and image-only messages. */
export interface UserInputPosition {
  /** Host-assigned number of the enclosing turn. */
  readonly turn: number
  /** Exact `user/message` event to read through authorized history. */
  readonly seq: SessionSeq
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Human inputs in increasing event order, excluded from Session summaries. */
    userInputPositions: SessionProjectionSummaryExcluded<readonly UserInputPosition[]>
    /**
     * Every started turn with its `turn/start` seq and bounded previews,
     * strictly increasing by turn; see {@link TurnOutlineEntry}. Excluded from
     * Session summary payloads: the outline grows with the whole log and no
     * list row renders it.
     */
    turnOutline: SessionProjectionSummaryExcluded<readonly TurnOutlineEntry[]>
  }
}
