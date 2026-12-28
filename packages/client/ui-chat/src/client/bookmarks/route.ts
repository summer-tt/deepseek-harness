/** Bookmark navigation owns only the main selection and the sidebar changes it makes. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { flushSync } from 'react-dom'
import type { BookmarkPosition } from '../../bookmark-types.ts'

type Block = 'archived' | 'ancestor' | 'denied' | 'unavailable'
type Inspection = { status: 'ok' | Block; blocked: SessionId[] }
type Route = { owner: SessionId; resource?: { kind: string; address: string } }
/** Either a rejection or a provisional navigation the caller must commit or roll back. */
export type BookmarkRoute = { status: Block | 'draft' | 'cancelled' } | {
  status: 'ok'
  variant: BookmarkPosition['variant']
  current(): boolean
  rollback(): void
  commit(): void
}

/** Only live ownership edges propagate an archive. Fork and rewind sources are lineage. */
function inspect(ctx: Context, id: SessionId): Inspection {
  const workspaces = ctx.get('workspaces')?.list.getSnapshot()
  const access = ctx.get('remoteAccess')
  if (workspaces?.phase !== 'ready' || !access) return { status: 'unavailable', blocked: [] }
  const { byId } = ctx.sessions.list.getSnapshot()
  const blocked: SessionId[] = []
  const seen = new Set<SessionId>()
  let cursor: SessionId = id
  for (;;) {
    const row = byId[cursor]
    if (!row || seen.has(cursor)) return { status: 'unavailable', blocked: [] }
    if (!access.source('session', cursor, 'session/follow').getSnapshot()) return { status: 'denied', blocked: [] }
    if (workspaces.archivedSessionIds.includes(cursor)) blocked.push(cursor)
    if (row.origin !== 'side' && row.origin !== 'subagent') break
    if (!row.parentId) return { status: 'unavailable', blocked: [] }
    seen.add(cursor)
    cursor = row.parentId
  }
  if (!blocked.length) return { status: 'ok', blocked }
  return { status: blocked[0] === id ? 'archived' : 'ancestor', blocked: blocked.reverse() }
}

function routeFor(ctx: Context, position: BookmarkPosition): Route {
  const { sessionId, ownerId } = position
  const row = ctx.sessions.list.getSnapshot().byId[sessionId]
  const side = row?.origin === 'side'
  const preferred = ownerId && ownerId !== sessionId && inspect(ctx, ownerId).status === 'ok' ? ownerId : undefined
  if (side && row.parentId) {
    return { owner: preferred ?? row.parentId, resource: {
      kind: 'sidechat', address: `dsh-resource://sidechat/session/${encodeURIComponent(sessionId)}`,
    } }
  }
  if (position.variant !== 'embedded' || !preferred) return { owner: sessionId }
  const agent = ctx.sessions.subagentAddress(sessionId)
  const query = agent ? `?${new URLSearchParams({ parent: agent.parentSessionId, mode: agent.mode })}` : ''
  return { owner: preferred, resource: {
    kind: 'subagentchat', address: `dsh-resource://subagentchat/session/${encodeURIComponent(sessionId)}${query}`,
  } }
}

/** Do not keep a superseded navigation waiting for a draft write or an authorized restore. */
function waitFor(operation: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { reject(new DOMException('Navigation cancelled', 'AbortError')) }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void operation.then(resolve, reject).finally(() => { signal.removeEventListener('abort', abort) })
  })
}

async function saveDrafts(ctx: Context, main: SessionId, route: Route, signal: AbortSignal): Promise<void> {
  const conversation = ctx.get('conversation')
  if (!conversation) throw new DOMException('Conversation unavailable', 'InvalidStateError')
  const leaving = new Set<SessionId>()
  if (main !== route.owner) leaving.add(main)
  for (const element of document.querySelectorAll<HTMLElement>('[data-conversation-variant="embedded"][data-conversation-session]')) {
    const child = element.dataset.conversationSession as SessionId | undefined
    if (child && conversation.hasDraftContent?.(child)) leaving.add(child)
  }
  for (const id of leaving) {
    signal.throwIfAborted()
    if (conversation.input.canLeaveImmediately?.(id)) continue
    const save = conversation.flushForNavigation?.(id) ?? conversation.flushDraft?.(id)
    if (save) await waitFor(save, signal)
    else if (conversation.hasDraftContent?.(id)) throw new DOMException('Draft cannot be saved', 'InvalidStateError')
  }
}

function panelState(ctx: Context) {
  const sidebar = ctx.sidebarRight
  const prior = sidebar.active()?.id
  const expanded = sidebar.isExpanded()
  const fullscreen = sidebar.isFullscreen()
  const existing = new Set(sidebar.openTabs.getSnapshot().map(entry => entry.tabId))
  return () => {
    const tab = sidebar.active()
    // Closing a side conversation may archive it. Restore the prior selection without triggering that action.
    if (tab && tab.kind === 'subagentchat' && !existing.has(tab.id)) sidebar.close(tab.id)
    if (prior && prior !== sidebar.active()?.id) sidebar.focus(prior)
    if (expanded !== sidebar.isExpanded()) sidebar.toggleExpanded()
    if (fullscreen && !sidebar.isFullscreen()) sidebar.enterFullscreen()
    if (!fullscreen && sidebar.isFullscreen()) sidebar.exitFullscreen()
  }
}

/** Prepare navigation without silently restoring archived Sessions.
 * @param ctx - Client scope owning workspace selection and drafts.
 * @returns Window-local navigation and explicit archive recovery.
 */
export function createBookmarkRouter(ctx: Context): {
  mainId(): SessionId | undefined
  status(id: SessionId): Inspection['status']
  restore(id: SessionId, signal: AbortSignal): Promise<Inspection['status'] | 'cancelled'>
  open(position: BookmarkPosition, signal: AbortSignal): Promise<BookmarkRoute>
} {
  const sidebar = ctx.sidebarRight
  const mainId = () => sidebar.mounted.getSnapshot()
  const status = (id: SessionId) => inspect(ctx, id).status
  const target = (id: SessionId): SessionId | SubagentAddress => ctx.sessions.subagentAddress(id) ?? id

  async function restore(id: SessionId, signal: AbortSignal): Promise<Inspection['status'] | 'cancelled'> {
    const cancelled = () => signal.aborted
    if (cancelled()) return 'cancelled'
    const initial = inspect(ctx, id)
    const allowed = (session: SessionId) => ctx.get('remoteAccess')?.source('session', session, 'workspace/unarchiveSession').getSnapshot()
    if (!initial.blocked.every(allowed)) return 'denied'
    for (const session of initial.blocked) {
      if (cancelled()) return 'cancelled'
      const next = inspect(ctx, id)
      if (!next.blocked.includes(session)) continue
      if (!allowed(session)) return 'denied'
      try {
        await waitFor(ctx.uiWorkspace.unarchiveSession(session), signal)
      } catch (_error) {
        if (cancelled()) return 'cancelled'
        return allowed(session) ? 'unavailable' : 'denied'
      }
    }
    return status(id)
  }

  async function open(position: BookmarkPosition, signal: AbortSignal): Promise<BookmarkRoute> {
    if (signal.aborted) return { status: 'cancelled' }
    const id = position.sessionId
    const initial = status(id)
    if (initial !== 'ok') return { status: initial }
    const prior = mainId()
    const layout = ctx.get('layout')
    if (!prior || !layout) return { status: 'unavailable' }
    const route = routeFor(ctx, position)
    const priorTab = sidebar.active()?.id
    const preparing = AbortSignal.any([signal, layout.beginNavigation()])
    try {
      if (route.owner !== prior || route.resource) await saveDrafts(ctx, prior, route, preparing)
    } catch (_error) {
      return { status: preparing.aborted ? 'cancelled' : 'draft' }
    }
    if (preparing.aborted || prior !== mainId() || priorTab !== sidebar.active()?.id) return { status: 'cancelled' }
    const verified = status(id)
    if (verified !== 'ok') return { status: verified }
    if (status(route.owner) !== 'ok') return { status: 'unavailable' }
    const previousTarget = target(prior)
    let undoPanel: (() => void) | undefined
    let settled = false
    let navigation: AbortSignal | undefined
    let selected: typeof priorTab
    const owns = () => !settled && !navigation?.aborted && mainId() === route.owner && sidebar.active()?.id === selected
    const current = () => owns() && !signal.aborted && status(id) === 'ok' && status(route.owner) === 'ok'
    const finish = () => {
      settled = true
      signal.removeEventListener('abort', rollback)
    }
    function rollback() {
      if (settled) return
      const owned = owns()
      finish()
      // Workspace clears the selected session and aborts layout navigation when it is archived.
      const cleared = mainId() === undefined && layout?.panelInfo.getSnapshot().activePanelId === null
        && status(route.owner) === 'archived'
      const closed = route.resource && selected && mainId() === route.owner && !navigation?.aborted
        && status(id) === 'archived' && !sidebar.openTabs.getSnapshot().some(tab => tab.tabId === selected)
      if (!owned && !cleared && !closed) return
      if (owned) {
        try {
          undoPanel?.()
        } catch (error) {
          ctx.logger.warn('Bookmark sidebar rollback failed', error)
        }
      }
      if (!prior || prior === route.owner || status(prior) !== 'ok') return
      try {
        flushSync(() => { ctx.uiWorkspace.openSession(previousTarget) })
      } catch (error) {
        ctx.logger.warn('Bookmark navigation rollback failed', error)
      }
    }
    try {
      if (prior !== route.owner) flushSync(() => { ctx.uiWorkspace.openSession(target(route.owner)) })
      // Selecting a main session aborts the preparation signal itself.
      navigation = layout.beginNavigation()
      if (mainId() !== route.owner) return { status: 'unavailable' }
      undoPanel = panelState(ctx)
      const { resource } = route
      if (resource) sidebar.openResource(resource.address, { kind: resource.kind })
      else if (sidebar.isFullscreen()) sidebar.exitFullscreen()
      selected = sidebar.active()?.id
      if (resource && sidebar.active()?.contentId !== resource.address) {
        rollback()
        return { status: 'unavailable' }
      }
      if (!current()) {
        rollback()
        return { status: 'cancelled' }
      }
      signal.addEventListener('abort', rollback, { once: true })
      const commit = () => { if (current()) finish(); else rollback() }
      return { status: 'ok', variant: resource ? 'embedded' : 'main', current, rollback, commit }
    } catch (_error) {
      selected = sidebar.active()?.id
      rollback()
      return { status: 'unavailable' }
    }
  }
  return { mainId, status, restore, open }
}
