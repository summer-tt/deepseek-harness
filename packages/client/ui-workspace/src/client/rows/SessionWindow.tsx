import { memo, useCallback, useEffect, useRef, useState, type ComponentProps } from 'react'
import { relativeTime } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { displayTitle, SessionNodeItem } from './Rows.tsx'
import css from './Rows.module.css'

// Seed the first screen before the browser delivers its first intersection batch.
const INITIAL_ROWS = 32

/** One observer per mounted list. React ref cleanup also covers interrupted reorders. */
export function useSessionWindow(count: number) {
  const [observe] = useState(() => {
    const listeners = new Map<Element, (visible: boolean) => void>()
    let observer: IntersectionObserver | undefined
    return (element: HTMLElement, notify: (visible: boolean) => void) => {
      observer ??= new IntersectionObserver((entries) => {
        for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting)
      }, { root: element.closest('[data-rows-scrollport]'), rootMargin: '256px 0px' })
      listeners.set(element, notify)
      observer.observe(element)
      return () => {
        listeners.delete(element)
        observer?.unobserve(element)
        if (!listeners.size) {
          observer?.disconnect()
          observer = undefined
        }
      }
    }
  })
  return count > INITIAL_ROWS * 2 && typeof IntersectionObserver !== 'undefined' ? observe : undefined
}

type Props = ComponentProps<typeof SessionNodeItem> & {
  observe: ReturnType<typeof useSessionWindow>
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

/** Keep one fixed-height keyboard target per session, with live slots only near the scrollport. */
export const SessionWindowRow = memo(function SessionWindowRow({ observe, index, accountKey: _accountKey, dragSource, ...row }: Props) {
  const [visible, setVisible] = useState(index < INITIAL_ROWS)
  const [focused, setFocused] = useState(false)
  const transfer = useRef(false)
  const container = useRef<HTMLDivElement | null>(null)
  const ref = useCallback((element: HTMLDivElement | null) => {
    container.current = element
    if (element && observe) return observe(element, setVisible)
  }, [observe])
  useEffect(() => {
    if (!focused || !transfer.current) return
    transfer.current = false
    container.current?.querySelector<HTMLElement>('[role="treeitem"]')?.focus({ preventScroll: true })
  }, [focused])
  const mounted = !observe || visible || focused || row.onReveal !== undefined
    || row.node.id === row.currentId || row.node.id === dragSource
  return (
    <div data-session-window="" ref={ref}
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
