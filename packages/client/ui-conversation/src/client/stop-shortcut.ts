/** Local stop command for the focused Conversation's live turn. */
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ShortcutCommandId, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { UiSession } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

const id = 'response.stop' as ShortcutCommandId
const desktop = { code: 'KeyD', modifiers: ['control', 'shift'] } as const
const web = { code: 'KeyX', modifiers: ['primary', 'alt'] } as const

/**
 * Route the editable shortcut through the same cancellation used by the stop button.
 * @param shortcuts - local command registry and effective binding catalog.
 * @param sessions - live Session identities and lifecycle sources.
 * @param openTurn - current-turn source for a live Session binding.
 * @param uiSession - effective pending interaction of each Session.
 * @param cancel - scoped stop operation that preserves Queue and reports failures.
 * @param label - localized Stop label.
 * @param showKeys - update the stop button tooltip when the binding changes.
 * @returns disposer releasing the command and tooltip subscription.
 */
export function installStopShortcut(
  shortcuts: Pick<Shortcuts, 'register' | 'catalog'>,
  sessions: ISessions,
  openTurn: (binding: SessionBinding) => ObservableSnapshot<number | undefined>,
  uiSession: UiSession,
  cancel: (sessionId: SessionId) => void,
  label: () => string,
  showKeys: (keys: readonly string[]) => void,
): () => void {
  const dispose = shortcuts.register({
    id, label, aliases: ['stop response', '停止生成'], dispatch: 'local',
    regions: ['page', 'editable'], modals: [],
    defaults: {
      'desktop:macos': desktop, 'desktop:windows': desktop, 'desktop:linux': desktop,
      'web:macos': web, 'web:windows': web, 'web:linux': web,
    },
    resolve({ target, source, region, modal }) {
      if (!target?.isConnected || target.ownerDocument.activeElement !== target || modal !== null
        || (source !== undefined && source !== 'keyboard') || region === 'terminal'
        || target.closest('[data-approval-key], iframe, webview, .xterm, [inert], [data-menu-popup], [role="menu"]')) {
        return { status: 'pass' }
      }
      const occurrence = target.closest<HTMLElement>('[data-conversation-session]')
      const area = target.closest('[data-conversation-region]')
      if (occurrence === null || area === null || !occurrence.contains(area)
        || (region === 'editable' && !target.matches('[data-composer-input]'))) return { status: 'pass' }
      const sessionId = occurrence.dataset.conversationSession as SessionId
      const binding = sessions.binding(sessionId)
      if (binding === undefined) return { status: 'pass' }
      const session = binding.session.getSnapshot()
      if (!session.running || session.removed
        || (session.subagent !== null && session.subagent.address.mode !== 'continuable')
        || uiSession.pendingInteractions.getSnapshot().has(sessionId)
        || openTurn(binding).getSnapshot() === undefined) return { status: 'pass' }
      return { status: 'handled', run: () => { cancel(sessionId) } }
    },
  })
  const sync = (): void => {
    const entry = shortcuts.catalog.getSnapshot().find(row => row.id === id)
    showKeys(entry?.issue === null && entry.conflicts.length === 0 ? entry.keys : [])
  }
  const unsubscribe = shortcuts.catalog.subscribe(sync)
  sync()
  return () => { unsubscribe(); dispose(); showKeys([]) }
}
