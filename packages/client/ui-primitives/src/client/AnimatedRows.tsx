/** React-commit-driven movement and entry/exit fades for keyed rows. */
import { Component, createRef, type AriaRole, type ReactNode } from 'react'
import css from './AnimatedRows.module.css'

const ROW_FADE_MS = 100
const ROW_GLIDE_MS = 200

/** Keyed row content, list semantics, and animation readiness. */
export interface AnimatedRowsProps {
  children: ReactNode
  className: string
  role?: AriaRole
  label?: string
  /** Unique DOM-order keys matching the rendered data-row-key attributes. */
  rowKeys: readonly string[]
  ready: boolean
  /** Changes that replace the view or reveal hidden rows settle immediately. */
  resetKey: string
  /** Changes settle restored rows and preserve the first visible survivor in the nearest data-rows-scrollport. */
  restoreKey?: string | undefined
}

interface RowPosition {
  element: HTMLElement
  rect: DOMRect
  opacity: number
}

type Viewport = Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>

interface MovementSnapshot {
  viewport: Viewport
  positions: Map<string, RowPosition>
  removed: Map<string, RowPosition>
}

interface ScrollAnchor {
  scrollport: HTMLElement
  row: HTMLElement
  key: string
  offset: number
}

type RowSnapshot = MovementSnapshot | ScrollAnchor

/** Hit-test inside the scrollport only. Rows can be nested, hidden or separated by small gaps. */
function visibleAnchor(list: HTMLElement, nextKeys: readonly string[]): ScrollAnchor | null {
  const scrollport = list.closest<HTMLElement>('[data-rows-scrollport]')
  if (!scrollport || scrollport.scrollTop <= 0 || typeof list.ownerDocument.elementsFromPoint !== 'function') return null
  const bounds = scrollport.getBoundingClientRect()
  const x = (bounds.left + bounds.right) / 2
  const bottom = Math.min(bounds.bottom, window.innerHeight)
  for (let y = Math.max(0, bounds.top); y < bottom;) {
    const hit = list.ownerDocument.elementsFromPoint(x, y).find(element => list.contains(element))
    if (!hit) return null
    const row = hit.closest<HTMLElement>('[data-row-key]')
    const key = row?.dataset.rowKey
    if (!row || key === undefined) {
      y += 4
      continue
    }
    const rect = row.getBoundingClientRect()
    if (nextKeys.includes(key)) return { scrollport, row, key, offset: rect.top - bounds.top }
    y = Math.max(y + 1, rect.bottom)
  }
  return null
}

/** The browser may already have anchored part or all of the displacement. Only correct the remainder. */
function restoreAnchor(list: HTMLElement, { scrollport, row, key, offset }: ScrollAnchor): void {
  const current = list.contains(row) ? row : list.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"]`)
  if (!current) return
  const rect = current.getBoundingClientRect()
  if (!rect.height) return
  const delta = rect.top - scrollport.getBoundingClientRect().top - offset
  if (delta) scrollport.scrollTop += delta
}

function sameRows(previous: AnimatedRowsProps, next: AnimatedRowsProps): boolean {
  return previous.rowKeys.length === next.rowKeys.length
    && previous.rowKeys.every((key, index) => key === next.rowKeys[index])
}

function visibleViewport(list: HTMLElement): Viewport {
  const rect = list.getBoundingClientRect()
  return {
    top: Math.max(0, rect.top), bottom: Math.min(window.innerHeight, rect.bottom),
    left: Math.max(0, rect.left), right: Math.min(window.innerWidth, rect.right),
  }
}

function intersects(row: DOMRect, viewport: Viewport): boolean {
  return row.bottom > viewport.top && row.top < viewport.bottom
    && row.right > viewport.left && row.left < viewport.right
}

/**
 * Animates keyed rows only when their rendered membership or order changes.
 * Rows must intersect both the list and the browser window before or after the commit.
 * Motion starts after the first pointer or keyboard input inside the mounted list.
 * The parent supplies a positioned container for the inert exit overlay.
 */
export class AnimatedRows extends Component<AnimatedRowsProps> {
  private armed = false
  private readonly list = createRef<HTMLDivElement>()
  private readonly overlay = createRef<HTMLDivElement>()
  private readonly movements = new Map<HTMLElement, Animation>()
  private readonly exits = new Map<string, { element: HTMLElement; animation: Animation }>()

  override getSnapshotBeforeUpdate(previous: AnimatedRowsProps): RowSnapshot | null {
    const list = this.list.current
    if (list === null || previous.resetKey !== this.props.resetKey) return null
    if (previous.restoreKey !== this.props.restoreKey) {
      if (previous.restoreKey === undefined || this.props.restoreKey === undefined || sameRows(previous, this.props)) return null
      return visibleAnchor(list, this.props.rowKeys)
    }
    if (!this.armed || !previous.ready || !this.props.ready || sameRows(previous, this.props)
      || typeof list.animate !== 'function'
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return null

    const viewport = visibleViewport(list)
    const positions = this.readPositions()
    const nextKeys = new Set(this.props.rowKeys)
    const removed = new Map<string, RowPosition>()
    for (const [key, row] of positions) {
      if (nextKeys.has(key) || !intersects(row.rect, viewport)) continue
      const clone = row.element.cloneNode(true) as HTMLElement
      clone.removeAttribute('data-row-key')
      clone.inert = true
      clone.style.paddingInlineStart = getComputedStyle(row.element).paddingInlineStart
      removed.set(key, { ...row, element: clone })
    }
    return { viewport, positions, removed }
  }

  override componentDidUpdate(previous: AnimatedRowsProps, _state: unknown, snapshot: RowSnapshot | null): void {
    if (snapshot === null) {
      if (!sameRows(previous, this.props) || previous.resetKey !== this.props.resetKey
        || previous.restoreKey !== this.props.restoreKey || previous.ready !== this.props.ready) this.clear()
      return
    }

    const list = this.list.current as HTMLDivElement
    if ('scrollport' in snapshot) {
      this.clear()
      restoreAnchor(list, snapshot)
      return
    }
    this.cancelMovements()
    const overlay = this.overlay.current as HTMLDivElement
    const viewport = visibleViewport(list)
    const origin = overlay.getBoundingClientRect()
    const positions = this.readPositions()

    for (const [key, row] of positions) {
      this.removeExit(key)
      const previousRow = snapshot.positions.get(key)
      if (!intersects(row.rect, viewport)
        && (previousRow === undefined || !intersects(previousRow.rect, snapshot.viewport))) continue
      if (previousRow === undefined) {
        this.move(row.element, [{ opacity: 0 }, { opacity: 1 }], ROW_FADE_MS)
        continue
      }
      const dx = previousRow.rect.left - row.rect.left
      const dy = previousRow.rect.top - row.rect.top
      if (dx === 0 && dy === 0 && previousRow.opacity === 1) continue
      this.move(row.element, [
        { transform: `translate(${String(dx)}px, ${String(dy)}px)`, opacity: previousRow.opacity },
        { transform: 'translate(0, 0)', opacity: 1 },
      ], ROW_GLIDE_MS)
    }

    for (const [key, row] of snapshot.removed) {
      const { element } = row
      this.removeExit(key)
      Object.assign(element.style, {
        position: 'absolute', margin: '0', transform: 'none', boxSizing: 'border-box',
        left: `${String(row.rect.left - origin.left)}px`,
        top: `${String(row.rect.top - origin.top)}px`,
        width: `${String(row.rect.width)}px`, height: `${String(row.rect.height)}px`,
      })
      overlay.append(element)
      const animation = element.animate([{ opacity: row.opacity }, { opacity: 0 }], {
        duration: ROW_FADE_MS, easing: 'ease-out', fill: 'forwards',
      })
      this.exits.set(key, { element, animation })
      animation.onfinish = () => { this.removeExit(key) }
    }
  }

  override componentWillUnmount(): void {
    this.clear()
  }

  private readPositions(): Map<string, RowPosition> {
    const list = this.list.current as HTMLDivElement
    const rows = list.querySelectorAll<HTMLElement>('[data-row-key]')
    return new Map(Array.from(rows, element => [element.dataset.rowKey as string, {
      element,
      rect: element.getBoundingClientRect(),
      opacity: this.movements.has(element) ? Number(getComputedStyle(element).opacity) : 1,
    }]))
  }

  private move(element: HTMLElement, keyframes: Keyframe[], duration: number): void {
    const animation = element.animate(keyframes, { duration, easing: 'ease-out' })
    this.movements.set(element, animation)
    animation.onfinish = () => { this.movements.delete(element); animation.cancel() }
  }

  private cancelMovements(): void {
    for (const animation of this.movements.values()) {
      animation.onfinish = null
      animation.cancel()
    }
    this.movements.clear()
  }

  private removeExit(key: string): void {
    const exit = this.exits.get(key)
    if (exit === undefined) return
    exit.animation.onfinish = null
    exit.animation.cancel()
    exit.element.remove()
    this.exits.delete(key)
  }

  private clear(): void {
    this.cancelMovements()
    for (const key of this.exits.keys()) this.removeExit(key)
  }

  override render(): ReactNode {
    return <>
      <div
        ref={this.list}
        className={this.props.className}
        role={this.props.role}
        aria-label={this.props.label}
        onPointerDownCapture={() => { this.armed = true }}
        onKeyDownCapture={() => { this.armed = true }}
      >
        {this.props.children}
      </div>
      <div ref={this.overlay} className={css.exits} aria-hidden="true" />
    </>
  }
}
