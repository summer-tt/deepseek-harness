/** Shared estimated-weight limits and suffix selection for retained Session history. */
import type { SessionWireHeader } from './types.ts'
import { MAX_HISTORY_CACHE_MIB } from './history-cache-budget.ts'

/** Maximum inactive entries per cache. */
export const MAX_HISTORY_CACHE_ENTRIES = 12
// Window object, property slots and names, empty entries array, and hasMore boolean.
const WINDOW_OVERHEAD = 48 + 3 * 32 + 2 * ('header'.length + 'entries'.length + 'hasMore'.length) + 32 + 8
const ARRAY_ELEMENT_OVERHEAD = 8

/** Durable records from one accepted journal cut. */
export interface RetainableHistoryWindow {
  readonly header: SessionWireHeader
  readonly entries: readonly { readonly type: 'event'; readonly event: { readonly type: string; readonly seq: number } }[]
  readonly hasMore: boolean
  readonly historyVersion?: string
}

/** One admitted suffix and its estimated weight. */
export interface RetainedWindow<Window extends RetainableHistoryWindow> {
  readonly window: Window
  readonly weight: number
}

/**
 * Validate a configured limit before converting it to bytes.
 * @param value Proposed limit.
 * @returns Whether the byte conversion is a positive safe integer.
 */
export function isBudgetMiB(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_HISTORY_CACHE_MIB
}

/**
 * Account for one index key and its entry object.
 * @param key Canonical entry identity.
 * @returns Estimated entry overhead in bytes.
 */
export function cacheEntryOverhead(key: string): number {
  return 2 * key.length + 160
}

/**
 * Keep the newest contiguous history suffix within the supplied budget.
 * @param window Confirmed history.
 * @param budget Estimated byte limit.
 * @param truncated Whether the caller omitted older records.
 * @param older Consumed pages, newest page first. Only records within the byte budget are copied.
 * @returns The retained suffix.
 */
export function selectHistory<Window extends RetainableHistoryWindow>(
  window: Window, budget: number, truncated: boolean, older: readonly Window['entries'][] = [],
): RetainedWindow<Window> | undefined {
  const headerWeight = retainedWeightWithin(window.header, budget - WINDOW_OVERHEAD, 1)
  if (headerWeight === undefined) return undefined
  const versionWeight = window.historyVersion === undefined ? 0
    : 32 + 'historyVersion'.length * 2 + 24 + window.historyVersion.length * 2
  let weight = WINDOW_OVERHEAD + headerWeight + versionWeight
  if (weight > budget) return undefined
  const retained: Window['entries'][number][] | undefined = older.length === 0 ? undefined : []
  let count = 0
  let complete = 0
  let completeWeight = weight
  // The live journal may be far larger than the inactive cache. Stop at the first record that cannot fit.
  pages: for (let page = -1; page < older.length; page++) {
    const block = page < 0 ? window.entries : older[page]
    if (block === undefined) return undefined
    for (let index = block.length - 1; index >= 0; index--) {
      const entry = block[index]
      if (entry === undefined) return undefined
      const measured = retainedWeightWithin(entry, budget - weight - ARRAY_ELEMENT_OVERHEAD, 2)
      if (measured === undefined) {
        truncated = true
        break pages
      }
      weight += ARRAY_ELEMENT_OVERHEAD + measured
      retained?.push(entry)
      count++
      if (entry.event.type === 'turn/start') {
        complete = count
        completeWeight = weight
      }
    }
  }
  if (!truncated && older.length === 0) return { window, weight }
  if (truncated && count === 0) return undefined
  // A partial latest Turn remains useful when no complete one fits.
  if (truncated && complete > 0) {
    count = complete
    weight = completeWeight
  }
  if (retained !== undefined) retained.length = count
  const entries = retained?.reverse() ?? window.entries.slice(window.entries.length - count)
  return { window: { ...window, entries, hasMore: window.hasMore || truncated }, weight }
}

/**
 * Estimate the heap weight with a bounded traversal.
 * @param value Value to measure.
 * @param budget Maximum traversal weight.
 * @param initialDepth Nesting of the starting value.
 * @returns Estimated weight when it fits.
 */
export function retainedWeightWithin(value: unknown, budget: number, initialDepth = 0): number | undefined {
  const walk = (item: unknown, remaining: number, depth: number): number | undefined => {
    if (remaining < 0 || depth > 256) return undefined
    if (typeof item === 'string') {
      const weight = 24 + 2 * item.length
      return weight <= remaining ? weight : undefined
    }
    if (item === null || typeof item === 'boolean' || typeof item === 'number') return remaining >= 8 ? 8 : undefined
    if (typeof item !== 'object') return undefined
    const array = Array.isArray(item)
    let weight = array ? 32 : 48
    if (weight > remaining || (array && item.length * 8 > remaining - weight)) return undefined
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue
      weight += array ? 8 : 32 + 2 * key.length
      const child: unknown = Reflect.get(item, key)
      if (child === undefined && !array) {
        if (weight > remaining) return undefined
        continue
      }
      const childWeight = walk(child, remaining - weight, depth + 1)
      if (childWeight === undefined) return undefined
      weight += childWeight
    }
    return weight
  }
  return walk(value, budget, initialDepth)
}
