/**
 * View-layer union of the host turn outline and the loaded rail items. The
 * conversation snapshot never carries projection values, so this merge is the
 * one place the rail's two sources meet: the `turnOutline` projection names
 * every turn of the session, and the loaded window supplies anchors and
 * richer previews for the turns it holds.
 */

import type {} from '@deepseek-ai/dsh-session-turn-outline/client'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { TurnNavigationItem } from '../contract/snapshot.ts'
import { scrollport } from './history-position.ts'

/** One rail mark: a loaded Turn scrolls to its row; an unloaded one pages history through its seq first. */
export interface TurnRailItem {
  readonly turn: number
  /** Bounded prompt preview (loaded window first, outline fallback). */
  readonly prompt: string
  /** Bounded response preview (loaded window first, outline fallback). */
  readonly response: string
  /** How the rail reaches the Turn. */
  readonly anchor:
    | { readonly kind: 'loaded'; readonly key: string }
    | { readonly kind: 'unloaded'; readonly seq: SessionSeq }
}

/** Keyboard turn navigation command resolved against the merged rail. */
export type TurnRailCommand = 'previous' | 'next' | 'first' | 'last'

const EMPTY_ITEMS: readonly TurnRailItem[] = []

/**
 * Structurally narrow one wire outline entry (projection values cross the
 * wire). `turn` and `seq` are the load-bearing fields — a mark cannot exist
 * or jump without them — so their damage drops the entry; the previews are
 * decorative, so a malformed one degrades to `''` and the turn stays
 * navigable by number.
 */
function outlineEntry(value: unknown): { turn: number; seq: SessionSeq; prompt: string; response: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const entry = value as { turn?: unknown; seq?: unknown; prompt?: unknown; response?: unknown }
  if (typeof entry.turn !== 'number' || !Number.isSafeInteger(entry.turn) || entry.turn < 0) return undefined
  if (typeof entry.seq !== 'number' || !Number.isSafeInteger(entry.seq) || entry.seq < 0 || Object.is(entry.seq, -0)) return undefined
  return {
    turn: entry.turn,
    seq: SessionSeq(entry.seq),
    prompt: typeof entry.prompt === 'string' ? entry.prompt : '',
    response: typeof entry.response === 'string' ? entry.response : '',
  }
}

/** Wire outline entries, or none when the projection is absent or malformed. */
function outlineEntries(outline: unknown): readonly unknown[] {
  return Array.isArray(outline) ? outline : EMPTY_ITEMS
}

/**
 * Merge the host outline with the loaded rail items into the full ladder.
 * A turn present in both sides keeps the loaded anchor, taking an outline
 * preview only where the window's own is empty (a mid-Turn window head, or a
 * turn whose loaded nodes carry no text); turns on one side only pass
 * through. Result ascends by turn.
 * @param loaded - loaded-window rail items (timeline order).
 * @param outline - `turnOutline` projection value, treated as wire data.
 * @returns every known turn, ascending; a stable empty array when none.
 */
export function mergeTurnRailItems(
  loaded: readonly TurnNavigationItem[],
  outline: unknown,
): readonly TurnRailItem[] {
  const byTurn = new Map<number, TurnRailItem>()
  for (const raw of outlineEntries(outline)) {
    const entry = outlineEntry(raw)
    if (entry === undefined) continue
    byTurn.set(entry.turn, {
      turn: entry.turn,
      prompt: entry.prompt,
      response: entry.response,
      anchor: { kind: 'unloaded', seq: entry.seq },
    })
  }
  for (const item of loaded) {
    const preview = byTurn.get(item.turn)
    byTurn.set(item.turn, {
      turn: item.turn,
      prompt: item.prompt !== '' ? item.prompt : preview?.prompt ?? '',
      response: item.response !== '' ? item.response : preview?.response ?? '',
      anchor: { kind: 'loaded', key: item.anchorKey },
    })
  }
  if (byTurn.size === 0) return EMPTY_ITEMS
  return [...byTurn.values()].sort((left, right) => left.turn - right.turn)
}

/** A virtualized prompt can be absent while later rows of its Turn are visible. */
function promptAbove(list: HTMLElement, item: TurnRailItem): boolean {
  const port = scrollport(list)
  const bounds = port.getBoundingClientRect()
  const rows = list.querySelectorAll<HTMLElement>(`[data-chat-turn="${String(item.turn)}"]:not([hidden]):not([hidden] *)`)
  let visible = false
  for (const row of rows) {
    const box = row.getBoundingClientRect()
    if (item.anchor.kind === 'loaded' && (row.dataset.chatNodeKey === item.anchor.key || row.dataset.chatAnchorKey === item.anchor.key)) {
      return box.height > 0 && box.bottom <= bounds.top
    }
    if (box.bottom > bounds.top && box.top < bounds.bottom && box.height > 0) visible = true
  }
  return visible
}

/**
 * Resolve one keyboard turn command against the ordered rail.
 * Adjacent commands follow array order so turn-number gaps stay navigable;
 * boundaries return undefined instead of wrapping. An absent active turn
 * supports boundary jumps but no relative target.
 * @param items - merged rail items in ascending turn order.
 * @param activeTurn - current reading turn, or null when not yet established.
 * @param command - relative or boundary navigation command.
 * @param list - current transcript, omitted while stepping from a pending destination.
 * @returns the target rail item, or undefined when no turn is reachable.
 */
export function resolveTurnRailCommand(
  items: readonly TurnRailItem[],
  activeTurn: number | null,
  command: TurnRailCommand,
  list?: HTMLElement | null,
): TurnRailItem | undefined {
  if (items.length === 0) return undefined
  if (command === 'first') return items[0]
  if (command === 'last') return items.at(-1)
  if (activeTurn === null) return undefined
  const exact = items.findIndex(item => item.turn === activeTurn)
  const current = items[exact]
  if (command === 'previous' && current && list && promptAbove(list, current)) return current
  if (exact !== -1) return items[exact + (command === 'previous' ? -1 : 1)]
  if (command === 'next') return items.find(item => item.turn > activeTurn)
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item !== undefined && item.turn < activeTurn) return item
  }
  return undefined
}
