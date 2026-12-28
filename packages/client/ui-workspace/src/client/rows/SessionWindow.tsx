import { memo, useCallback, useEffect, useRef, useState, type ComponentProps } from 'react'
import { relativeTime } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { displayTitle, SessionNodeItem } from './Rows.tsx'
import css from './Rows.module.css'

// Seed the first screen before the browser delivers its first intersection batch.
const INITIAL_ROWS = 32

// Flat-list slots can add a second line after mounting. Reserve the common live
// height before swapping rows, even if the scroll event has not arrived yet.
// Measure five persistent rows without constraining their inner height. The
// scrollport survives collapse and retains the estimate for the next expansion.
function flatRowSizes(port: HTMLElement) {
  const property = '--dsh-flat-session-height'
  const heights = new Map<Element, number>()
  let common: number | undefined
  let frame: number | undefined
  let shrink: number | undefined
  const cancel = () => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    if (shrink !== undefined) window.clearTimeout(shrink)
    frame = shrink = undefined
  }
  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const height = entry.borderBoxSize[0]?.blockSize
      if (height && heights.has(entry.target)) heights.set(entry.target, height)
    }
    const measured = [...heights.values()].sort((a, b) => a - b)
    if (measured.length < 5 || !measured[0]) return
    const median = measured[2]
    if (!median || median === common) return
    cancel()
    const previous = Number.parseFloat(port.style.getPropertyValue(property))
    common = median
    if (previous === median) return
    const apply = () => { port.style.setProperty(property, `${median}px`) }
    // Keep the previous height through the expansion animation while slots
    // mount. If labels were disabled, no further resize notification will come.
    if (previous > median) {
      shrink = window.setTimeout(apply, 200)
      return
    }
    // The tree is itself observed. Do not resize an ancestor in this delivery.
    frame = requestAnimationFrame(apply)
  })
  return {
    add(row: Element) {
      heights.set(row, 0)
      observer.observe(row, { box: 'border-box' })
      return () => {
        cancel()
        common = undefined
        heights.delete(row)
        observer.unobserve(row)
      }
    },
    disconnect() {
      cancel()
      observer.disconnect()
    },
  }
}

// A scrollbar jump can reach the end before trailing slots add a second line.
// Follow that growth only while the same last row is still the user's target.
function followEnd(port: HTMLElement, tree: HTMLElement) {
  let target: Element | null = null
  let anchor: { row: HTMLElement; offset: number } | undefined
  let top = 0
  const atEnd = () => port.scrollHeight - port.clientHeight - port.scrollTop < 1
  // Once the user leaves the end, keep the row they landed on through late
  // size changes. Its wrapper survives swapping the placeholder for live slots.
  const visibleRow = () => {
    const bounds = port.getBoundingClientRect()
    const x = (bounds.left + bounds.right) / 2
    for (const inset of [0, 2, 4]) {
      const hit = port.ownerDocument.elementFromPoint(x, bounds.top + inset)
      const row = hit?.closest<HTMLElement>('[data-session-window]')
      if (row && tree.contains(row)) return { row, offset: row.getBoundingClientRect().top - bounds.top }
    }
  }
  const remember = () => {
    // A clamp during shrink queues a scroll event that can arrive after slots grow again.
    if (port.scrollTop === top) return
    // A jump to a disjoint viewport chooses a new absolute scroll position.
    const upward = top - port.scrollTop
    const keepRow = (target || anchor) && upward > 0 && upward < port.clientHeight && port.scrollTop > 0 && !atEnd()
    anchor = keepRow ? visibleRow() : undefined
    top = port.scrollTop
    target = top > 0 && atEnd() ? tree.lastElementChild : null
  }
  const resize = new ResizeObserver(() => {
    if (anchor) {
      if (top !== port.scrollTop || !tree.contains(anchor.row)) {
        anchor = undefined
        return
      }
      const delta = anchor.row.getBoundingClientRect().top - port.getBoundingClientRect().top - anchor.offset
      if (delta) port.scrollTop += delta
      top = port.scrollTop
      return
    }
    if (!target) return
    // A scroll can precede its event. Do not undo an upward gesture or follow an append.
    if (target !== tree.lastElementChild || (port.scrollTop < top && !atEnd())) {
      target = null
      return
    }
    if (!atEnd()) port.scrollTop = port.scrollHeight
    top = port.scrollTop
  })
  port.addEventListener('scroll', remember, { passive: true })
  resize.observe(tree)
  return () => {
    port.removeEventListener('scroll', remember)
    resize.disconnect()
  }
}

/** Share observers across a mounted list. React ref cleanup also covers interrupted reorders. */
export function useSessionWindow(count: number) {
  const [observe] = useState(() => {
    const listeners = new Map<Element, (visible: boolean) => void>()
    let observer: IntersectionObserver | undefined
    let releaseEnd: (() => void) | undefined
    let sizes: ReturnType<typeof flatRowSizes> | undefined
    return (element: HTMLElement, notify: (visible: boolean) => void, sample: boolean) => {
      if (!observer) {
        const root = element.closest<HTMLElement>('[data-rows-scrollport]')
        const tree = element.closest<HTMLElement>('[role="tree"]')
        if (root && tree && typeof ResizeObserver !== 'undefined') releaseEnd = followEnd(root, tree)
        observer = new IntersectionObserver((entries) => {
          for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting)
        }, { root, rootMargin: '256px 0px' })
      }
      listeners.set(element, notify)
      observer.observe(element)
      if (sample && !sizes && typeof ResizeObserver !== 'undefined') {
        const port = element.closest<HTMLElement>('[data-rows-scrollport]')
        if (port) sizes = flatRowSizes(port)
      }
      const row = sample && element.querySelector('[data-row-key]')
      const unmeasure = row ? sizes?.add(row) : undefined
      return () => {
        unmeasure?.()
        listeners.delete(element)
        observer?.unobserve(element)
        if (!listeners.size) {
          observer?.disconnect()
          observer = undefined
          releaseEnd?.()
          releaseEnd = undefined
          sizes?.disconnect()
          sizes = undefined
        }
      }
    }
  })
  return count > INITIAL_ROWS * 2 && typeof IntersectionObserver !== 'undefined' ? observe : undefined
}

type Props = ComponentProps<typeof SessionNodeItem> & {
  observe: ReturnType<typeof useSessionWindow>
  sample?: boolean
  index: number
  accountKey: string
  dragSource: string | undefined
}

function shallowEqual<T extends object>(a: T, b: T): boolean {
  if (a === b) return true
  for (const key in a) if (a[key] !== b[key]) return false
  for (const key in b) if (!(key in a)) return false
  return true
}

function sameRow(a: Props, b: Props): boolean {
  // Idle drag starts capture only the account, row id, pin state and stable setters.
  // During a drag the drop callbacks must read the latest order and marker.
  if (a.dragSource || b.dragSource || a.accountKey !== b.accountKey || !shallowEqual(a.node, b.node)) return false
  if ((a.currentId === a.node.id) !== (b.currentId === b.node.id)) return false
  const before = relativeTime(a.node.updatedAt, a.now)
  const after = relativeTime(b.node.updatedAt, b.now)
  if (before.unit !== after.unit || before.n !== after.n) return false
  for (const key of Object.keys(b) as (keyof Props)[]) {
    if (key === 'node' || key === 'currentId' || key === 'now' || key === 'drag' || key === 'index') continue
    if (a[key] !== b[key]) return false
  }
  return true
}

/** Keep one keyboard target per session, with live slots only near the scrollport. */
export const SessionWindowRow = memo(function SessionWindowRow({
  observe, index, accountKey: _accountKey, dragSource, sample = false, ...row
}: Props) {
  const [visible, setVisible] = useState(index < INITIAL_ROWS)
  const [focused, setFocused] = useState(false)
  const transfer = useRef(false)
  const container = useRef<HTMLDivElement | null>(null)
  const mounted = !observe || sample || visible || focused || row.onReveal !== undefined
    || row.node.id === row.currentId || row.node.id === dragSource
  const ref = useCallback((element: HTMLDivElement | null) => {
    container.current = element
    if (element && observe) return observe(element, setVisible, sample)
  }, [observe, sample])
  useEffect(() => {
    if (!focused || !transfer.current) return
    transfer.current = false
    container.current?.querySelector<HTMLElement>('[role="treeitem"]')?.focus({ preventScroll: true })
  }, [focused])
  return (
    <div data-session-window={observe ? '' : undefined} ref={ref}
      data-session-sample={sample || undefined}
      data-session-sized={observe && !row.node.blank && !sample || undefined}
      onFocusCapture={() => { setFocused(true) }}
      onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false) }}>
      {mounted ? <SessionNodeItem {...row} /> : (
        <div className={css.sessionRow} data-row-key={`session:${row.node.id}`}
          role="treeitem" aria-selected={false} tabIndex={0}
          aria-description={row.node.archived ? row.t('toast.archivedNotOpenable') : undefined}
          onFocus={() => { transfer.current = true }}
          onClick={() => { row.onOpen(row.node.id) }}>
          <span className={css.slot} />
          <span className={css.title}>{displayTitle(row.node, row.t)}</span>
        </div>
      )}
    </div>
  )
}, sameRow)
