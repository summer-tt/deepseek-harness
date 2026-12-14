/** Cumulative heights of the loaded Chat rows, scoped to a single flow. */
import type { ConversationGroupedView, GroupKey, NodeReference, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** @param entry - outer row or group member. @returns the reading key emitted on its DOM box. */
export function virtualKey(entry: RenderEntry | NodeReference): string {
  if (entry.kind === 'group') return `group:${entry.key}`
  return entry.groupPart === 'reasoning' ? JSON.stringify([entry.key, 'reasoning']) : entry.key
}

/** A Fenwick tree keeps offset lookup and a streamed row's height update logarithmic. */
export class VirtualLayout {
  private readonly sums: Float64Array
  private readonly heights: Float64Array
  private readonly roots = new Map<string, number>()
  private readonly groups = new Map<GroupKey, number>()

  /**
   * @param entries - structural publication, stable while an existing Node streams.
   * @param previous - previous ordering from the same flow, to retain measurements across paging.
   * @param estimate - initial row height, including its leading margin.
   */
  constructor(readonly entries: readonly RenderEntry[], previous?: VirtualLayout, estimate = 96) {
    this.sums = new Float64Array(entries.length + 1)
    this.heights = new Float64Array(entries.length)
    for (const [index, entry] of entries.entries()) {
      const key = virtualKey(entry)
      this.roots.set(key, index)
      if (entry.kind === 'group') this.groups.set(entry.key, index)
      const before = previous?.roots.get(key)
      const height = (before === undefined ? undefined : previous?.heights[before]) ?? estimate
      this.heights[index] = height
      const slot = index + 1
      const parent = slot + (slot & -slot)
      this.sums[slot] = this.sum(slot) + height
      if (parent <= entries.length) this.sums[parent] = this.sum(parent) + this.sum(slot)
    }
  }

  private sum(slot: number): number { return this.sums[slot] as number }

  /** @param key - semantic row key. @returns its outer index when it is a root. */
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

  /** @param index - row index. @param height - measured outer height including its leading margin. */
  measure(index: number, height: number): void {
    const delta = height - (this.heights[index] as number)
    if (delta === 0) return
    this.heights[index] = height
    for (let i = index + 1; i < this.sums.length; i += i & -i) this.sums[i] = this.sum(i) + delta
  }

  /**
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

  /** @param end - exclusive row index. @returns total height of preceding rows. */
  offset(end: number): number {
    let total = 0
    for (let i = end; i > 0; i -= i & -i) total += this.sum(i)
    return total
  }

  /** @param top - content-relative pixel coordinate. @returns the containing or nearest outer row. */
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
