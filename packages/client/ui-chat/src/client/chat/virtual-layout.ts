/** Cumulative heights of the loaded Chat rows, scoped to a single flow. */
import type { ConversationGroupedView, GroupKey, NodeReference, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'

/**
 * Map an entry to the same anchor used by its mounted row.
 * @param entry - Outer row or group member.
 * @returns Reading key on the row element.
 */
export function virtualKey(entry: RenderEntry | NodeReference): string {
  if (entry.kind === 'group') return `group:${entry.key}`
  return entry.groupPart === 'reasoning' ? JSON.stringify([entry.key, 'reasoning']) : entry.key
}

/** A Fenwick tree keeps offset lookup and a streamed row's height update logarithmic. */
export class VirtualLayout {
  private readonly sums: Float64Array
  private readonly heights: Float64Array
  private readonly fallbacks: Float64Array
  private readonly roots = new Map<string, number>()
  private readonly groups = new Map<GroupKey, number>()

  /**
   * @param entries - structural publication, stable while an existing Node streams.
   * @param previous - previous ordering from the same flow, to retain measurements across paging.
   * @param estimate - initial row height or per-row resolver, including its leading margin.
   * @param key - flow-level layout mode identity; a changed estimate resets rows whose fallback changed.
   */
  constructor(
    readonly entries: readonly RenderEntry[],
    previous?: VirtualLayout,
    estimate: number | ((entry: RenderEntry, index: number) => number) = 96,
    readonly key = '',
  ) {
    this.sums = new Float64Array(entries.length + 1)
    this.heights = new Float64Array(entries.length)
    this.fallbacks = new Float64Array(entries.length)
    const fallbackOf = typeof estimate === 'function' ? estimate : () => estimate
    for (const [index, entry] of entries.entries()) {
      const anchorKey = virtualKey(entry)
      this.roots.set(anchorKey, index)
      if (entry.kind === 'group') this.groups.set(entry.key, index)
      const fallback = fallbackOf(entry, index)
      this.fallbacks[index] = fallback
      const before = previous?.roots.get(anchorKey)
      const measured = before === undefined ? undefined : previous?.heights[before]
      const previousFallback = before === undefined ? undefined : previous?.fallbacks[before]
      const height = measured !== undefined && previousFallback === fallback ? measured : fallback
      this.heights[index] = height
      const slot = index + 1
      const parent = slot + (slot & -slot)
      this.sums[slot] = this.sum(slot) + height
      if (parent <= entries.length) this.sums[parent] = this.sum(parent) + this.sum(slot)
    }
  }

  private sum(slot: number): number { return this.sums[slot] as number }

  /**
   * Look up an outer row without searching group members.
   * @param key - Semantic row key.
   * @returns Outer index, or undefined for nested or absent rows.
   */
  root(key: string): number | undefined { return this.roots.get(key) }

  /**
   * Group membership can change without a new root array. Read it only for an explicit reveal.
   * @param key - exact reading key.
   * @param grouped - committed live groups.
   * @returns the root to mount, including the owner of a collapsed member.
   */
  locate(key: string, grouped: ConversationGroupedView<unknown> | undefined): number | undefined {
    const root = this.root(key)
    if (root !== undefined || !grouped) return root
    for (const [group, index] of this.groups) {
      if (grouped.groupSource(group).getSnapshot()?.members.some(m => virtualKey(m) === key)) return index
    }
    return undefined
  }

  /**
   * Update cumulative offsets after a row resizes.
   * @param index - Row index.
   * @param height - Measured height including the leading margin.
   */
  measure(index: number, height: number): void {
    const delta = height - (this.heights[index] as number)
    if (delta === 0) return
    this.heights[index] = height
    for (let i = index + 1; i < this.sums.length; i += i & -i) this.sums[i] = this.sum(i) + delta
  }

  /**
   * Measure mounted rows and calculate the scroll correction for a retained anchor.
   * @param rows - mounted row boxes, keyed by their index in this layout.
   * @param anchor - first row whose top should stay still.
   * @returns how far the measured rows above the anchor moved it.
   */
  measureRows(rows: ReadonlyMap<number, HTMLElement>, anchor: number): number {
    const old = this.offset(anchor)
    for (const [index, row] of rows) {
      const height = row.getBoundingClientRect().height
      const gap = height ? Number.parseFloat(getComputedStyle(row).marginTop) || 0 : 0
      this.measure(index, height + gap)
    }
    return this.offset(anchor) - old
  }

  /**
   * Resolve a row boundary in the current layout.
   * @param end - Exclusive row index.
   * @returns Total height of preceding rows.
   */
  offset(end: number): number {
    let total = 0
    for (let i = end; i > 0; i -= i & -i) total += this.sum(i)
    return total
  }

  /**
   * Locate a pixel within the measured or estimated heights.
   * @param top - Content-relative pixel coordinate.
   * @returns Index of the containing or nearest outer row.
   */
  index(top: number): number {
    let index = 0
    for (let step = 2 ** Math.floor(Math.log2(this.entries.length)); step >= 1; step /= 2) {
      const next = index + step
      if (next < this.sums.length && this.sum(next) <= top) {
        top -= this.sum(next)
        index = next
      }
    }
    return Math.max(0, Math.min(index, this.entries.length - 1))
  }
}
