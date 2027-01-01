/** DOM focus movement between the shell's sidebar, main column, and rightbar. */
import { adjacentFocusRegion, type FocusDirection, type FocusRegion } from './service.ts'

/** Structural right-sidebar face used to expand and focus its active pane. */
export interface SidebarRightFocusFace {
  isExpanded?(): boolean
  active?(): unknown
  toggleExpanded?(): void
  commandTarget?(element?: Element | null): { readonly paneId?: string; readonly tabId?: string } | undefined
  focusedTarget?(element?: Element | null): { readonly paneId?: string } | undefined
}

/** Shell owner actions the focus navigator needs. */
export interface ShellFocusHost {
  readonly document: () => Document | undefined
  readonly toggleSidebar: () => void
  readonly rightbar: () => SidebarRightFocusFace | undefined
}

const FOCUSABLE_SELECTOR = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
/** Ancestors whose controls own their keys before shell focus movement applies. */
const GUARDED_ANCESTOR = [
  'iframe', 'webview', '[inert]', '[role="dialog"][aria-modal="true"]',
  '[data-menu-popup]', '[role="menu"]',
].join(', ')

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
 * Whether a focus target sits inside a surface that owns its own keys.
 * @param element - candidate focus source.
 * @returns true when an ancestor or the element itself guards its input.
 */
function isGuarded(element: Element): boolean {
  return element.closest(GUARDED_ANCESTOR) !== null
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

const COMPOSER = '[data-composer-input][contenteditable="true"]'
const PROTECTED_INPUT = [
  '[aria-disabled="true"]', '[data-composer-composing]', '[data-composer-overlay]',
  '.xterm', '[role="dialog"]', '[role="menu"]', '[data-menu-popup]',
].join(', ')

function usableComposer(element: Element | null): element is HTMLElement {
  return element instanceof HTMLElement && element.matches(COMPOSER) && isUsable(element)
    && element.closest(PROTECTED_INPUT) === null
    && (typeof element.checkVisibility !== 'function'
      || element.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
}

/** Stateful region focus owner for the layout plugin lifetime. */
export class ShellFocusNavigator {
  private readonly remembered = new Map<FocusRegion, HTMLElement>()

  /** @param host - document access, sidebar toggle, and optional right-sidebar face. */
  constructor(private readonly host: ShellFocusHost) {}

  /**
   * Resolve an editor-to-editor move without opening a panel or restoring a remembered control.
   * @param source - original keyboard target.
   * @param direction - configured horizontal movement.
   * @returns a single usable editor in the destination, if present.
   */
  adjacentComposer(source: Element | null, direction: FocusDirection): HTMLElement | undefined {
    if (!usableComposer(source)) return undefined
    const fromMain = direction === 'right'
    if (focusRegionOf(source) !== (fromMain ? 'main' : 'rightbar')) return undefined
    const variant = source.closest('[data-conversation-content]')?.getAttribute('data-conversation-variant')
    if (variant !== (fromMain ? 'main' : 'embedded')) return undefined

    // Never fall back to another pane if the active tab has no editor.
    const service = fromMain ? this.host.rightbar() : undefined
    if (service?.isExpanded?.() === false) return undefined
    const active = service?.commandTarget?.(null)
    if (fromMain && active?.paneId === undefined) return undefined
    const editors = [...source.ownerDocument.querySelectorAll<HTMLElement>(COMPOSER)].filter((editor) => {
      if (editor === source || !usableComposer(editor)) return false
      const content = editor.closest<HTMLElement>('[data-conversation-content]')
      if (!fromMain) return content?.dataset.conversationVariant === 'main' && focusRegionOf(editor) === 'main'
      if (content?.dataset.conversationVariant !== 'embedded' || focusRegionOf(editor) !== 'rightbar') return false
      const pane = editor.closest<HTMLElement>('[data-dockkit-pane], [data-dockkit-float]')
      if (!active || !pane || (pane.dataset.dockkitPane ?? pane.dataset.dockkitFloat) !== active.paneId) return false
      const tab = editor.closest<HTMLElement>('[data-sidebar-right-tab]')
      return active.tabId === undefined || tab?.dataset.sidebarRightTab === active.tabId
    })
    return editors.length === 1 ? editors[0] : undefined
  }

  /**
   * Prepare one horizontal focus move without changing focus. The returned
   * action re-checks the live view before running, so a captured move cannot
   * target a replaced element, another region, or a different active pane.
   * @param target - element that owned focus when the command resolved, or null to read live document focus.
   * @param direction - requested horizontal direction.
   * @param editable - true in an editable region, where only composer-to-composer moves apply.
   * @returns an action for a region move or consumed boundary, or undefined when the move does not apply.
   */
  prepareMove(target: Element | null, direction: FocusDirection, editable: boolean): (() => void) | undefined {
    const document = this.host.document()
    if (document === undefined) return undefined
    const element = target ?? document.activeElement
    if (element === null || isGuarded(element)) return undefined
    if (editable) {
      const destination = this.adjacentComposer(element, direction)
      if (destination === undefined) return undefined
      return () => {
        if (element.ownerDocument !== document || isGuarded(element)) return
        if (this.adjacentComposer(element, direction) !== destination) return
        destination.dispatchEvent(new Event('dsh:focus-composer'))
        if (destination.ownerDocument.activeElement !== destination) destination.focus({ preventScroll: true })
      }
    }
    const current = focusRegionOf(element)
    const next = adjacentFocusRegion(current, direction)
    if (next === undefined) return () => {}
    return () => {
      if (element.ownerDocument !== document || !element.isConnected || isGuarded(element)
        || focusRegionOf(element) !== current) return
      this.move(current, next)
    }
  }

  /**
   * Move focus to the next region, remembering the element left in the old region.
   * @param current - region that owned focus before the move.
   * @param next - adjacent region selected by the command.
   */
  private move(current: FocusRegion, next: FocusRegion): void {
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
