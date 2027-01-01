/** Prepared Session panel toggles for a plugin that owns the keyboard command. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { NS } from './locales.ts'
import type { SessionPanelState } from './visibility.ts'

/** Editable command that toggles the Session panel. */
export const PANEL_TOGGLE = 'session.panel.toggle' as ShortcutCommandId

/** Outcome of preparing one toggle of the Session panel. */
export type PreparedSessionPanelToggle =
  | { readonly status: 'blocked'; readonly reason: string }
  | { readonly status: 'handled'; readonly run: () => void }

/** Where a plugin that owns the keyboard command prepares the Session panel toggle. */
export interface SessionPanelNavigation {
  /**
   * Prepare toggling the panel of the Session shown in the main Chat view.
   *
   * The returned action captures that Session and re-checks the current
   * Session, the active main panel, and a mounted Chat view for it before
   * toggling, so a view change after preparation leaves the panel alone.
   * @param target - live input target, or null when no document target exists.
   * @returns the prepared toggle, `undefined` when the target or view does not
   *   apply, or a blocked result with the localized reason while no Chat View
   *   shows the Session.
   */
  prepareToggle(target: Element | null): PreparedSessionPanelToggle | undefined
}

/** Targets whose input never reaches the toggle: protected views and editors other than the main composer. */
const protectedTarget = [
  '[data-conversation-variant="embedded"]', '[data-sidebar-right-session]', '[data-composer-overlay]',
  '[data-menu-popup]', '[role="menu"]', '[role="dialog"]', '[inert]', '.xterm', 'iframe', 'webview',
].join(', ')

const editingTarget = [
  'input', 'textarea', 'select', '[contenteditable="true"]', '[contenteditable=""]', '[contenteditable="plaintext-only"]',
].join(', ')

/**
 * Whether a target keeps the toggle from handling its input: a detached
 * target, a protected view, an editor other than the main composer, or a
 * descendant of any of these.
 * @param target - live input target, or null.
 * @returns true when the toggle must leave input from this target alone.
 */
function protectsToggle(target: Element | null): boolean {
  if (target === null) return false
  if (!target.isConnected) return true
  if (target.closest(protectedTarget) !== null) return true
  const editing = target.closest(editingTarget)
  return editing !== null && !editing.matches('[data-composer-input][contenteditable="true"]')
}

/** The Session panel plugin's navigation service and its withdrawal. */
export interface SessionPanelNavigationOwner {
  /** Service consumed by the plugin that registers `session.panel.toggle`. */
  readonly service: SessionPanelNavigation
  /** Withdraw the service and turn prepared actions into no-ops. */
  dispose(): void
}

/**
 * Build the panel navigation service over the plugin's live state. Each Client
 * plugin instance owns one; no prepared action outlives it.
 * @param ctx - client services for this window.
 * @param state - shared visibility and mounted Chat probes.
 * @returns the service and its disposal.
 */
export function createSessionPanelNavigation(ctx: Context, state: SessionPanelState): SessionPanelNavigationOwner {
  const t = ctx.locale.bind(NS)
  let active = true
  const service: SessionPanelNavigation = {
    prepareToggle: (target) => {
      if (!active || protectsToggle(target)) return undefined
      if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null) return undefined
      const sessionId = ctx.uiSession.adapter.current.getSnapshot().key as SessionId | undefined
      if (sessionId === undefined) return undefined
      if (!state.dockable.getSnapshot().has(sessionId)) return { status: 'blocked', reason: t('toggle.unavailable') }
      return {
        status: 'handled',
        run: () => {
          if (!active || protectsToggle(target)) return
          if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null) return
          if (ctx.uiSession.adapter.current.getSnapshot().key !== sessionId) return
          if (!state.dockable.getSnapshot().has(sessionId)) return
          state.toggle(sessionId)
        },
      }
    },
  }
  return { service, dispose: () => { active = false } }
}
