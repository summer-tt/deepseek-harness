/** Window the members of a single process group, independently of the outer flow's row count. */
import { useLayoutEffect, useRef, useState } from 'react'
import type { NodeReference } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { flowColumn, mountedRows, retainFocus, VIRTUAL_FLOW, VIRTUAL_SCROLL } from './virtual-flow.ts'
import { VirtualLayout, virtualKey } from './virtual-layout.ts'
import { ScrollFollow, scrollMetrics } from './use-scroll-follow.ts'

interface MemberWindow {
  readonly layout: VirtualLayout
  readonly start: number
  readonly end: number
  readonly cause?: 'reveal' | 'scroll'
}

const INITIAL_ROWS = 8
const SMALL_GROUP = 24

function initial(members: readonly NodeReference[], startAtEnd: boolean, key?: string, previous?: MemberWindow): MemberWindow {
  const count = members.length
  const layout = previous?.layout.entries === members ? previous.layout : new VirtualLayout(members, previous?.layout, 32)
  const target = key === undefined ? undefined : layout.root(key)
  if (target !== undefined) {
    return { layout, start: Math.max(0, target - INITIAL_ROWS), end: Math.min(count, target + INITIAL_ROWS + 1), cause: 'reveal' }
  }
  if (previous?.layout === layout) return previous
  if (previous) {
    const first = previous.layout.entries[previous.start]
    const offset = first && layout.root(virtualKey(first))
    if (offset !== undefined) {
      const end = offset + previous.end - previous.start
      const atEnd = previous.end === previous.layout.entries.length && count - end <= INITIAL_ROWS
      return { layout, start: offset, end: atEnd ? count : Math.min(count, end) }
    }
  }
  const start = startAtEnd ? count - INITIAL_ROWS : 0
  return { layout, start, end: start + INITIAL_ROWS }
}

/**
 * Limit the mounted rows of a long process group to its visible range and target.
 * @param members - ordered rows in the expanded process.
 * @param capped - use the nested scrollport instead of the transcript viewport.
 * @param startAtEnd - initially show the latest live activity, or the start of a completed group.
 * @param memberTarget - mount the exact search or reading anchor in the outer flow's reveal commit.
 * @returns the mounted slice and heights of omitted members.
 */
export function useVirtualGroup(members: readonly NodeReference[], capped: boolean, startAtEnd: boolean,
  memberTarget?: { readonly key: string }): {
  marker: React.RefObject<HTMLDivElement | null>
  large: boolean
  start: number
  end: number
  before: number
  after: number
} {
  const marker = useRef<HTMLDivElement>(null)
  const large = members.length > SMALL_GROUP
  const [target, setTarget] = useState(memberTarget)
  const [range, setRange] = useState(() => large ? initial(members, startAtEnd, memberTarget?.key) : undefined)
  if (target !== memberTarget) setTarget(memberTarget)
  if (large && (range?.layout.entries !== members || (target !== memberTarget && memberTarget))) {
    setRange(initial(members, startAtEnd, target !== memberTarget ? memberTarget?.key : undefined, range))
  } else if (!large && range) setRange(undefined)

  // Only the committed DOM supplies wrapped heights and the group's location within the shared scrollport.
  useLayoutEffect(() => {
    const content = marker.current?.parentElement
    const body = content?.parentElement
    const column = flowColumn(body?.closest('[data-chat-group-key]')?.parentElement ?? null)
    const list = column?.parentElement
    if (!range || !content || !body || !column || !list) return
    const port = capped ? body : list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
    const { layout, start, end } = range
    const top = () => port.getBoundingClientRect().top - content.getBoundingClientRect().top
    const visible = () => port.clientHeight && !content.closest('[hidden]') && !column[VIRTUAL_FLOW]?.revealing
    let first = true
    const measure = () => {
      if (!visible()) return
      const mounting = first
      first = false
      const y = top()
      // A windowed outer flow already adjusts for the full height of groups above its reading line.
      const above = y >= layout.offset(members.length)
      const anchor = above ? members.length : layout.index(y)
      const delta = layout.measureRows(rows, anchor)
      // Search and history already align against the actual row, even if its body was hidden at commit.
      if ((mounting && range.cause === 'reveal') || column.hasAttribute('data-input-fold')) return
      if (capped) {
        const follow = ScrollFollow.forElement(body)
        if (!follow?.active) {
          if (delta) body.scrollTop += delta
        } else if (mounting && range.cause === 'scroll' && !follow.animating) {
          // Keep the tail pinned while newly visible rows replace the estimated height.
          follow.toBottom(body, scrollMetrics(body), 'instant')
        }
      } else if (delta && !(above && column.hasAttribute('data-chat-windowed'))) {
        if (column[VIRTUAL_SCROLL]) column[VIRTUAL_SCROLL].adjust(delta)
        else port.scrollTop += delta
      }
    }
    const update = () => {
      if (!visible()) return
      const y = top()
      const height = port.clientHeight
      const low = Math.max(0, layout.index(y - height) - 1)
      const high = Math.min(members.length, layout.index(y + 2 * height) + 2)
      if (low === start && high === end) return
      const next: MemberWindow = { layout, start: low, end: high, cause: 'scroll' }
      retainFocus(port, rows, next)
      setRange(next)
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      measure()
      update()
    })
    const rows = mountedRows(content, layout, observer)
    observer?.observe(port)
    observer?.observe(capped ? content : column)
    port.addEventListener('scroll', update, { passive: true })
    measure()
    return () => {
      port.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [range, capped, members.length])
  const before = range ? range.layout.offset(range.start) : 0
  const after = range ? range.layout.offset(range.layout.entries.length) - range.layout.offset(range.end) : 0
  return { marker, large, start: range?.start ?? 0, end: range?.end ?? members.length, before, after }
}
