/** The header button and the shortcut address the same Session panel state. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { NS } from './locales.ts'
import type { SessionPanelState } from './visibility.ts'

/** Editable command shown on the Session header toggle. */
export const PANEL_TOGGLE = 'session.panel.toggle' as ShortcutCommandId
const binding = { code: 'BracketRight', modifiers: ['primary', 'alt'] } as const
const protectedInput = [
  '[data-conversation-variant="embedded"]', '[data-sidebar-right-session]', '[data-composer-overlay]',
  '[data-menu-popup]', '[role="menu"]', '[role="dialog"]', '[inert]', '.xterm', 'iframe', 'webview',
].join(', ')

/**
 * Bind the command to the Session currently displayed in the main column.
 * @param ctx - client services for this window.
 * @param state - shared visibility and mounted Chat probes.
 * @returns disposer for the command registration.
 */
export function registerPanelShortcut(ctx: Context, state: SessionPanelState): () => void {
  const t = ctx.locale.bind(NS)
  return ctx.shortcuts.register({
    id: PANEL_TOGGLE,
    label: () => t('shortcut.toggle'),
    get aliases() { return [t('toggle.show'), t('toggle.hide'), t('panel.name')] },
    defaults: {
      'desktop:macos': binding, 'desktop:windows': binding, 'desktop:linux': binding,
      'web:macos': binding, 'web:windows': binding, 'web:linux': binding,
    },
    regions: ['page', 'editable'], modals: [], dispatch: 'local',
    resolve: ({ source, region, modal, target }) => {
      if (modal !== null || region === 'terminal' || source === 'iframe' || source === 'webview') return { status: 'pass' }
      if (target?.closest(protectedInput)) return { status: 'pass' }
      if (region === 'editable' && !target?.matches('[data-composer-input][contenteditable="true"]')) return { status: 'pass' }
      if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null) return { status: 'pass' }
      const sessionId = ctx.uiSession.adapter.current.getSnapshot().key as SessionId | undefined
      if (sessionId === undefined) return { status: 'pass' }
      if (!state.dockable.getSnapshot().has(sessionId)) return { status: 'blocked', reason: t('toggle.unavailable') }
      return { status: 'handled', run: () => { state.toggle(sessionId) } }
    },
  })
}
