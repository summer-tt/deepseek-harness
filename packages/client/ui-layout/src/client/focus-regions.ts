/** DOM focus movement between the shell's sidebar, main column, and rightbar. */
import type { FocusRegion } from './service.ts'

/** Structural right-sidebar face used to expand and focus its active pane. */
export interface SidebarRightFocusFace {
  isExpanded?(): boolean
  active?(): unknown
  toggleExpanded?(): void
  commandTarget?(element?: Element | null): { readonly paneId?: string } | undefined
  focusedTarget?(element?: Element | null): { readonly paneId?: string } | undefined
}

/** Shell owner actions the focus navigator needs. */
export interface ShellFocusHost {
  readonly document: () => Document | undefined
  readonly toggleSidebar: () => void
  readonly rightbar: () => SidebarRightFocusFace | undefined
}

const FOCUSABLE_SELECTOR = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

/**
 * Classify the shell region owning one focused element.
 * @param element - focused element, or null when the document has no focused control.
 * @returns sidebar, main, or rightbar; unfocused page focus belongs to main.
 */
export function focusRegionOf(element: Element | null): FocusRegion {
  if (element === null) return 'main'
  if (element.closest('[data-sidebar-col], [data-sidebar], [data-sidebar-opener]') !== null) return 'sidebar'
  if (element.closest('[data-rightbar-col], [data-rightbar], [data-sidebar-right-session], [data-sidebar-right-expand]') !== null) return 'rightbar'
  return 'main'
}

/**
 * Whether an element is mounted outside hidden, inert, and aria-hidden ancestors.
 * @param element - candidate focus destination.
 * @returns true when the element can receive focus.
 */
function isUsable(element: HTMLElement): boolean {
  return element.isConnected && element.closest('[hidden], [inert], [aria-hidden="true"]') === null
}

/**
 * Focus an element without moving the page scroll position.
 * @param element - destination control or container.
 * @returns whether the element actually owns DOM focus after the call.
 */
function focusElement(element: HTMLElement): boolean {
  element.focus({ preventScroll: true })
  return element.ownerDocument.activeElement === element
}

/**
 * Find the first keyboard-focusable descendant of one column.
 * @param container - shell column or panel.
 * @returns the first usable control, or null when the column has none.
 */
function firstFocusable(container: Element): HTMLElement | null {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].find(isUsable) ?? null
}

/** Stateful region focus owner for the layout plugin lifetime. */
export class ShellFocusNavigator {
  private readonly remembered = new Map<FocusRegion, HTMLElement>()

  /** @param host - document access, sidebar toggle, and optional right-sidebar face. */
  constructor(private readonly host: ShellFocusHost) {}

  /**
   * Move focus to the next region, remembering the element left in the old region.
   * @param current - region that owned focus before the move.
   * @param next - adjacent region selected by the command.
   */
  move(current: FocusRegion, next: FocusRegion): void {
    this.remember(current)
    if (next === 'sidebar') this.focusSidebar()
    else if (next === 'main') this.focusMain()
    else this.focusRightbar()
  }

  private remember(region: FocusRegion): void {
    const document = this.host.document()
    if (document === undefined) return
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body && active !== document.documentElement
      && focusRegionOf(active) === region) {
      this.remembered.set(region, active)
    }
  }

  private restore(region: FocusRegion): boolean {
    const previous = this.remembered.get(region)
    if (previous === undefined) return false
    if (!isUsable(previous) || focusRegionOf(previous) !== region) {
      this.remembered.delete(region)
      return false
    }
    if (focusElement(previous)) return true
    this.remembered.delete(region)
    return false
  }

  private focusSidebar(): void {
    const document = this.host.document()
    if (document === undefined) return
    const column = document.querySelector<HTMLElement>('[data-sidebar-col], [data-sidebar]')
    if (column === null) {
      const opener = document.querySelector<HTMLElement>('[data-sidebar-opener], [data-sidebar-toggle]')
      if (opener !== null) focusElement(opener)
      return
    }
    if (document.querySelector('[data-sidebar-collapsed]') !== null) {
      this.remembered.delete('sidebar')
      this.host.toggleSidebar()
      this.afterCommit(() => this.focusSidebarDefault(column))
      return
    }
    if (this.restore('sidebar')) return
    this.focusSidebarDefault(column)
  }

  private focusSidebarDefault(column: HTMLElement): boolean {
    if (column.ownerDocument.querySelector('[data-sidebar-collapsed]') !== null) return false
    const selected = column.querySelector<HTMLElement>('[role="treeitem"][aria-selected="true"]')
    if (selected !== null && isUsable(selected) && focusElement(selected)) return true
    const fallback = column.querySelector<HTMLElement>('[data-sidebar-toggle]') ?? firstFocusable(column)
    return fallback !== null && focusElement(fallback)
  }

  private focusMain(): void {
    const document = this.host.document()
    if (document === undefined) return
    const column = document.querySelector<HTMLElement>('[data-main-col]')
    if (column === null) return
    if (this.restore('main')) return
    const scrollport = column.querySelector<HTMLElement>('[data-conversation-content][data-conversation-variant="main"] [data-conversation-scroll]')
      ?? column.querySelector<HTMLElement>('[data-conversation-scroll]')
    if (scrollport !== null && focusElement(scrollport)) return
    const fallback = firstFocusable(column)
    if (fallback !== null) focusElement(fallback)
  }

  private focusRightbar(): void {
    const document = this.host.document()
    if (document === undefined) return
    const service = this.host.rightbar()
    const panel = document.querySelector<HTMLElement>('[data-sidebar-right-panel]')
    const expanded = service?.isExpanded?.() ?? (panel?.hasAttribute('data-sidebar-right-open') === true)
    if (!expanded) {
      const active = service?.active?.()
      if (active !== undefined && service?.toggleExpanded !== undefined) {
        service.toggleExpanded()
        return
      }
      const expand = document.querySelector<HTMLElement>('[data-sidebar-right-expand]')
      if (expand !== null && focusElement(expand)) return
      return
    }
    if (this.restore('rightbar')) return
    const target = service?.commandTarget?.(null) ?? service?.focusedTarget?.(null)
    const paneId = target?.paneId
    const panes = [...document.querySelectorAll<HTMLElement>('[data-dockkit-pane], [data-dockkit-float]')]
      .filter(pane => isUsable(pane)
        && pane.closest('[data-rightbar-col], [data-rightbar], [data-sidebar-right-session]') !== null)
    let pane = paneId === undefined
      ? undefined
      : panes.find(candidate => (candidate.dataset.dockkitPane ?? candidate.dataset.dockkitFloat) === paneId)
    pane ??= panes.find(candidate => candidate.hasAttribute('data-dockkit-pane-active') || candidate.hasAttribute('data-dockkit-float-active'))
    pane ??= panes[0]
    if (pane !== undefined) {
      const scrollport = [...pane.querySelectorAll<HTMLElement>('[data-conversation-scroll]')]
        .find(candidate => candidate.closest('[data-conversation-content]') !== null && isUsable(candidate))
      if (scrollport !== undefined && focusElement(scrollport)) return
      if (focusElement(pane)) return
    }
    const column = document.querySelector<HTMLElement>('[data-rightbar-col], [data-rightbar]')
    if (column !== null) {
      const fallback = firstFocusable(column)
      if (fallback !== null) focusElement(fallback)
    }
  }

  private afterCommit(run: () => boolean, retries = 2): void {
    const attempt = (remaining: number): void => {
      if (run() || remaining === 0) return
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { attempt(remaining - 1) })
    }
    if (typeof queueMicrotask === 'function') queueMicrotask(() => { attempt(retries) })
    else attempt(retries)
  }
}
