/** Preparation of shell navigation actions exposed through ctx.layout. */
import { frameGeometry } from './AppFrame.tsx'
import type { ShellFocusNavigator } from './focus-regions.ts'
import type { LayoutNavigation } from './service.ts'
import type { LayoutInfo } from './stores.ts'

/** Live frame state and focus owner shared with the root registration. */
export interface LayoutNavigationHost {
  /** Current layout snapshot shared with the frame. */
  readonly layoutInfo: () => LayoutInfo
  /** Whether a plugin occupies the sidebar slot. */
  readonly sidebarOccupied: () => boolean
  /** Whether a folded device in landscape posture splits the frame. */
  readonly foldedLandscape: () => boolean
  /** Write a clamped rightbar width preference. */
  readonly setRightbar: (px: number) => void
  /** Shell region focus owner. */
  readonly focus: ShellFocusNavigator
}

interface RightbarGeometry {
  readonly info: LayoutInfo
  readonly sidebarOccupied: boolean
  readonly foldedLandscape: boolean
  readonly width: number
}

function rightbarGeometry(host: LayoutNavigationHost): RightbarGeometry | undefined {
  if (typeof document === 'undefined') return undefined
  const info = host.layoutInfo()
  if (!info.rightbarShown || info.rightbarFullscreen) return undefined
  const sidebarOccupied = host.sidebarOccupied()
  const foldedLandscape = host.foldedLandscape()
  const width = frameGeometry(info, sidebarOccupied, foldedLandscape).normal.rightbar
  return width === 0 ? undefined : { info, sidebarOccupied, foldedLandscape, width }
}

/**
 * Build the layout-owned navigation operations exposed through ctx.layout.
 * @param host - live frame and focus state shared with the root registration.
 * @returns navigation operations prepared against the layout's current view.
 */
export function createLayoutNavigation(host: LayoutNavigationHost): LayoutNavigation {
  return {
    prepareFocusMove: (target, direction, editable) => host.focus.prepareMove(target, direction, editable),
    prepareRightbarResize: (delta) => {
      if (!Number.isFinite(delta) || delta === 0) return undefined
      if (rightbarGeometry(host) === undefined) return undefined
      return () => {
        const live = rightbarGeometry(host)
        if (live === undefined) return
        const next = frameGeometry(
          { ...live.info, rightbar: live.width + delta }, live.sidebarOccupied, live.foldedLandscape,
        ).normal.rightbar
        if (next !== live.width) host.setRightbar(next)
      }
    },
  }
}
