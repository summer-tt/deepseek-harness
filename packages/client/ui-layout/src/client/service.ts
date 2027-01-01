/**
 * LayoutController: the cross-plugin panel-action face behind ctx.layout.
 * Panel geometry and main-panel selection live in the root layout store;
 * the current-session selection lives with the runtime sessions service, and
 * the per-session active view dissolved into ui-conversation's session store
 * (its only consumer). What remains here is the contract other plugins'
 * apply worlds reach for panel transitions (main-panel selection and sidebar toggle,
 * right-panel show/hide from ui-sidebar-right) — writes stay inside the
 * store's declared action set, shared with the root registration.
 */
import type { BoundActions, HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { createLayoutStore } from './stores.ts'

/** Identity shared by a sidebar panel entry and its main-slot occupant. */
export type MainPanelId = Branded<'MainPanelId'>

/** Keyboard-focusable shell regions in left-to-right order. */
export type FocusRegion = 'sidebar' | 'main' | 'rightbar'

/** Horizontal direction of one focus-region move. */
export type FocusDirection = 'left' | 'right'

/** Shell columns ordered from the left sidebar through the main column to the right sidebar. */
const FOCUS_REGION_ORDER: readonly FocusRegion[] = ['sidebar', 'main', 'rightbar']

/**
 * Find the adjacent focus region while staying at both outer boundaries.
 * @param region - region that currently owns focus.
 * @param direction - requested horizontal move.
 * @param modal - whether a foreground modal owns input.
 * @returns the adjacent region, or undefined at a boundary or behind a modal.
 */
export function adjacentFocusRegion(
  region: FocusRegion,
  direction: FocusDirection,
  modal = false,
): FocusRegion | undefined {
  if (modal) return undefined
  const index = FOCUS_REGION_ORDER.indexOf(region)
  /* v8 ignore next -- FocusRegion is a closed union of the ordered entries. */
  if (index < 0) return undefined
  return FOCUS_REGION_ORDER[index + (direction === 'left' ? -1 : 1)]
}

/** Root-scoped navigation state exposed to panel-aware components. */
export interface PanelInfo {
  /** Selected global panel; null displays the current Conversation. */
  readonly activePanelId: MainPanelId | null
}

/** The layout store's bound action set (framework-baked, draft params peeled). */
export type PanelActions = BoundActions<ReturnType<typeof createLayoutStore>>

/**
 * Prepared shell navigation operations the layout controller delegates to its
 * owner. Each operation checks the live view when prepared: it returns an
 * action that re-checks the view before running, an empty action when a
 * boundary or saturated width needs no change, or undefined when the
 * operation does not apply.
 */
export interface LayoutNavigation {
  /**
   * Prepare a horizontal focus move between the sidebar, main column, and rightbar.
   * @param target - element that owned focus when the command resolved, or null to read live document focus.
   * @param direction - requested horizontal direction.
   * @param editable - true in an editable region, where only composer-to-composer moves apply.
   * @returns an action for a region move or consumed boundary, or undefined when the move does not apply.
   */
  prepareFocusMove(target: Element | null, direction: FocusDirection, editable: boolean): (() => void) | undefined
  /**
   * Prepare a rightbar width change by the caller's pixel delta.
   * @param delta - signed width change in px; non-finite and zero deltas are rejected.
   * @returns an action for the width change or saturated boundary, or undefined when the rightbar cannot be resized.
   */
  prepareRightbarResize(delta: number): (() => void) | undefined
}

/** Panel navigation and geometry actions exposed through ctx.layout. */
export interface ILayout {
  /** Selected central panel from the same root store used by `usePanelInfo`. */
  readonly panelInfo: HostObservable<PanelInfo>
  /**
   * Select a global central panel without changing the current Session.
   * @param panelId - registered main key, or null to show the Conversation.
   * @throws if the selected main key is not registered; preserves the current selection.
   */
  selectPanel(panelId: MainPanelId | null): void
  /**
   * Start an asynchronous navigation, superseding any earlier pending navigation.
   * @returns a signal aborted by the next navigation or layout disposal; check it before committing UI state.
   */
  beginNavigation(): AbortSignal
  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void
  /**
   * Report the right panel's presentation without changing its expanded state.
   * @param track - whether the normal panel width reserves a grid track,
   *   including beneath a fullscreen overlay.
   * @param fullscreen - whether the panel covers the frame and hides its outer
   *   resize handle; independent of the underlying grid track.
   */
  openRightbar(track: boolean, fullscreen: boolean): void
  /** Report the right panel as hidden: no track, no handle. */
  closeRightbar(): void
  /**
   * Prepare a horizontal focus move between the sidebar, main column, and rightbar.
   * Optional so consumers and test doubles can detect an older Core build.
   * @param target - element that owned focus when the command resolved, or null to read live document focus.
   * @param direction - requested horizontal direction.
   * @param editable - true in an editable region, where only composer-to-composer moves apply.
   * @returns an action re-checked against the live view before moving focus, an empty action at a
   *   region boundary, or undefined when the move does not apply.
   */
  prepareFocusMove?: (target: Element | null, direction: FocusDirection, editable: boolean) => (() => void) | undefined
  /**
   * Prepare a rightbar width change by the caller's pixel delta.
   * Optional so consumers and test doubles can detect an older Core build.
   * @param delta - signed width change in px; non-finite and zero deltas are rejected.
   * @returns an action re-checked against the live view before applying the clamped width, an action
   *   that leaves a saturated width unchanged, or undefined when the rightbar is hidden, fullscreen,
   *   or has no fit width.
   */
  prepareRightbarResize?: (delta: number) => (() => void) | undefined
}

/** Cross-plugin panel-action face (ctx.layout). */
export class LayoutController implements ILayout {
  private navigation = new AbortController()

  /**
   * @param panels - actions of the instance shared with the root entry.
   * @param hasMainPanel - checks the live main-slot registry for a panel id.
   * @param panelInfo - root store's shared central-panel selection source.
   * @param navigationOwner - prepared shell navigation owner; omitted by controllers without a frame.
   */
  constructor(
    private readonly panels: PanelActions,
    private readonly hasMainPanel: (id: MainPanelId) => boolean,
    readonly panelInfo: HostObservable<PanelInfo>,
    private readonly navigationOwner?: LayoutNavigation,
  ) {}

  /** Select a global panel or return to the Conversation. */
  selectPanel(panelId: MainPanelId | null): void {
    if (panelId !== null && !this.hasMainPanel(panelId)) {
      throw new Error(`layout.selectPanel: main panel "${panelId}" is not registered`)
    }
    this.navigation.abort()
    this.panels.selectPanel(panelId)
  }

  /** @returns the new pending navigation's cancellation signal. */
  beginNavigation(): AbortSignal {
    this.navigation.abort()
    this.navigation = new AbortController()
    return this.navigation.signal
  }

  /** Invalidate pending navigations when the layout owner is unloaded. */
  dispose(): void {
    this.navigation.abort()
  }

  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void {
    this.panels.toggleSidebar()
  }

  /** Report the right panel's track and fullscreen presentation. */
  openRightbar(track: boolean, fullscreen: boolean): void {
    this.panels.openRightbar(track, fullscreen)
  }

  /** Report the right panel as hidden: no track, no handle. */
  closeRightbar(): void {
    this.panels.closeRightbar()
  }

  /** Prepare a horizontal focus move; undefined without a navigation owner or when the move does not apply. */
  prepareFocusMove(target: Element | null, direction: FocusDirection, editable: boolean): (() => void) | undefined {
    return this.navigationOwner?.prepareFocusMove(target, direction, editable)
  }

  /** Prepare a rightbar width change; undefined without a navigation owner or when resizing does not apply. */
  prepareRightbarResize(delta: number): (() => void) | undefined {
    return this.navigationOwner?.prepareRightbarResize(delta)
  }
}
