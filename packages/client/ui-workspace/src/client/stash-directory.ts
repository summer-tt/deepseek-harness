import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { StashDirectory, StashTarget } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { isAbsoluteWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { waitForHost } from './host-open-attempts.ts'
import type { SessionHost, SessionHostRegistry } from './session-hosts.ts'

interface Binding {
  host: SessionHost
  lifetime: AbortSignal
  scope: string | undefined
  session?: SessionId
}

/**
 * Resolve Stash addresses without exposing authorization scopes to the UI.
 * @param ctx - Client services for the current Workspace plugin lifetime.
 * @param hosts - Local and plugin-provided Host connections.
 * @returns Routes for one composer and authorized source Workspaces.
 */
export function createStashDirectory(ctx: Context, hosts: SessionHostRegistry): StashDirectory {
  const bindings = new WeakMap<StashTarget, Binding>()
  const access = (row: StashTarget) => ctx.remoteAccess.source('workspace', row.workspaceId, 'session/draftStash')
  const follow = (id: SessionId) => ctx.remoteAccess.source('session', id, 'session/follow')
  const preset = (id: SessionId) => {
    const list = ctx.sessions.list.getSnapshot()
    const value = list.projectionsBySession[id]?.values.agentPreset ?? list.byId[id]?.projectionValues?.agentPreset
    return typeof value === 'string' ? value : undefined
  }
  const current = (row: StashTarget): boolean => {
    const binding = bindings.get(row)
    if (!binding || binding.lifetime.aborted || binding.scope !== binding.host.draftScope
      || hosts.forWorkspace(row.workspaceId) !== binding.host || !access(row).getSnapshot()) return false
    const id = binding.session
    if (!id) return true
    return hosts.forSession(id) === binding.host && follow(id).getSnapshot() && preset(id) === row.preset
      && ctx.workspaces.list.getSnapshot().items.some(item => item.workspaceId === row.workspaceId
        && item.path === row.path && item.sessionIds.includes(id))
  }
  const bind = (workspace: WorkspaceView, binding: Binding): StashTarget | undefined => {
    const { ref } = binding.host
    const info = hosts.directory.getSnapshot().hosts.find(item => item.ref.providerId === ref.providerId && item.ref.hostId === ref.hostId)
    if (!info) return undefined
    const { workspaceId, path } = workspace
    const agent = binding.session && preset(binding.session)
    const row = { workspaceId, path, host: info.label, key: JSON.stringify([ref.providerId, ref.hostId, workspaceId]),
      ...agent === undefined ? {} : { preset: agent } }
    bindings.set(row, binding)
    return current(row) ? row : undefined
  }
  const target = (id: SessionId): StashTarget | undefined => {
    const host = hosts.forSession(id)
    if (!host) return undefined
    const lifetime = hosts.readLifetime(host)
    const matches = ctx.workspaces.list.getSnapshot().items.filter(item => item.sessionIds.includes(id))
    const workspace = matches[0]
    if (!lifetime || !workspace || matches.length !== 1) return undefined
    return bind(workspace, { host, lifetime, scope: host.draftScope, session: id })
  }
  return {
    target, current,
    scope: row => bindings.get(row)?.scope,
    async sources(id, sameWorkspace, signal, onPartial) {
      signal.throwIfAborted()
      const destination = target(id)
      if (!destination) return []
      const snapshot = hosts.directory.getSnapshot()
      let partial = snapshot.pendingProviders.length > 0
      const rows = await Promise.all(snapshot.hosts.map(async ({ ref, phase }) => {
        const host = hosts.resolve(ref)
        const lifetime = host && hosts.readLifetime(host)
        if (!host || !lifetime) {
          if (phase !== 'unavailable') partial = true
          return []
        }
        const binding = { host, lifetime, scope: host.draftScope }
        const pending = AbortSignal.any([signal, lifetime])
        try {
          const baseline = await waitForHost(host.readWorkspaces(pending), pending)
          if (lifetime.aborted || binding.scope !== host.draftScope) {
            partial = true
            return []
          }
          return baseline.items.flatMap((workspace) => {
            if (sameWorkspace && (!isAbsoluteWorkspacePath(workspace.path) || workspace.path !== destination.path)) return []
            const row = bind(workspace, binding)
            return row ? [row] : []
          })
        } catch {
          signal.throwIfAborted()
          partial = true
          return []
        }
      }))
      signal.throwIfAborted()
      const all = rows.flat()
      const valid = all.filter(current)
      const latest = hosts.directory.getSnapshot()
      const added = latest.hosts.some(item => item.phase === 'ready' && !snapshot.hosts.some(previous =>
        previous.ref.providerId === item.ref.providerId && previous.ref.hostId === item.ref.hostId
          && previous.generation === item.generation))
      if (partial || added || latest.pendingProviders.length || valid.length !== all.length) onPartial?.()
      return current(destination) ? valid : []
    },
    watch(sources, signal, onInvalid) {
      if (signal.aborted) return
      const subscriptions: (() => void)[] = []
      const stop = (): void => {
        signal.removeEventListener('abort', stop)
        for (const dispose of subscriptions.splice(0)) dispose()
      }
      const check = (): void => {
        if (!subscriptions.length || sources.every(current)) return
        stop()
        onInvalid()
      }
      const lifetimes = new Set<AbortSignal>()
      const grants = new Set(sources.map(access))
      for (const row of sources) {
        const binding = bindings.get(row)
        if (binding) lifetimes.add(binding.lifetime)
        if (binding?.session) grants.add(follow(binding.session))
      }
      for (const lifetime of lifetimes) {
        lifetime.addEventListener('abort', check)
        subscriptions.push(() => { lifetime.removeEventListener('abort', check) })
      }
      for (const store of [hosts.directory, ctx.workspaces.list, ctx.sessions.list, ...grants]) subscriptions.push(store.subscribe(check))
      signal.addEventListener('abort', stop, { once: true })
      check()
    },
  }
}
