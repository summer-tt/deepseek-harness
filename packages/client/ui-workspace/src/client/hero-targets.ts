import type { WorkspaceBaseline } from '@deepseek-ai/dsh-api-remotes/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionHost, SessionHostRef, SessionHosts } from './session-hosts.ts'
import { waitForHost } from './host-open-attempts.ts'
import { hostKey } from './draft-picker.ts'

interface Read {
  lifetime: AbortSignal
  revision: WorkspaceSnapshot['items'] | undefined
  identity: string
  controller: AbortController
  rows: Promise<WorkspaceBaseline>
}

interface HeroTargets {
  open(selected: string | undefined): void
  prefetch(ref: SessionHostRef): void
  select(this: void, ref: SessionHostRef, signal: AbortSignal): Promise<WorkspaceBaseline>
}

/** Share one speculative directory read with a selection in the same window.
 * @param hosts - Current provider registry.
 * @param snapshot - Workspace membership and ordering in this window.
 * @param read - Verified directory lookup.
 * @param lifetime - Registry lifetime.
 * @returns Menu prefetch and selection operations.
 */
export function createHeroTargets(hosts: SessionHosts, snapshot: () => WorkspaceSnapshot,
  read: (ref: SessionHostRef, signal: AbortSignal) => Promise<WorkspaceBaseline>, lifetime: AbortSignal): HeroTargets {
  const cache = new WeakMap<SessionHost, Read>()
  let speculative: Read | undefined
  let recent: string[] = []
  function lookup(ref: SessionHostRef, signal?: AbortSignal): Read | undefined {
    const directory = hosts.directory.getSnapshot()
    const info = directory.hosts.find(item => item.ref.providerId === ref.providerId && item.ref.hostId === ref.hostId)
    const owner = hosts.resolve(ref)
    if (!owner || !info?.capabilities.connectBlank || info.phase !== 'ready' || directory.pendingProviders.includes(ref.providerId)) return
    const target = hosts.readLifetime(owner)
    if (!target || target.aborted || lifetime.aborted) return
    const state = snapshot()
    const revision = state.phase === 'ready' ? state.items : undefined
    const identity = JSON.stringify([ref.providerId, ref.hostId, info.generation, info.ownershipRevision, owner.draftScope])
    const prior = cache.get(owner)
    if (prior && prior.lifetime === target && prior.identity === identity
      && prior.revision === revision && !prior.controller.signal.aborted) {
      if (signal && speculative === prior) speculative = undefined
      return prior
    }
    if (!signal) speculative?.controller.abort()
    const controller = new AbortController()
    const request: Read = { identity, revision, controller, lifetime: target,
      rows: read(ref, AbortSignal.any([controller.signal, lifetime, target])) }
    cache.set(owner, request)
    if (!signal) speculative = request
    const finish = (keep: boolean) => {
      if (speculative === request) speculative = undefined
      if (!keep && cache.get(owner) === request) cache.delete(owner)
    }
    void request.rows.then((rows) => {
      finish(!!revision && (owner === hosts.local || !!owner.draftScope) && rows.items.length > 0)
    }, () => { finish(false) })
    return request
  }
  return {
    open(selected: string | undefined) {
      const choices = hosts.directory.getSnapshot().hosts.filter(info => hostKey(info.ref) !== selected
        && info.phase === 'ready' && info.capabilities.connectBlank)
      const last = recent.find(key => choices.some(item => hostKey(item.ref) === key))
      const next = choices.find(item => hostKey(item.ref) === last) ?? choices[0]
      if (next) lookup(next.ref)
      if (selected) recent = [selected, ...recent.filter(key => key !== selected)].slice(0, 2)
    },
    prefetch(ref: SessionHostRef) { void lookup(ref) },
    async select(ref: SessionHostRef, signal: AbortSignal) {
      signal.throwIfAborted()
      const request = lookup(ref, signal)
      if (!request) return read(ref, signal)
      const abort = () => { request.controller.abort() }
      signal.addEventListener('abort', abort, { once: true })
      const active = AbortSignal.any([signal, lifetime, request.lifetime])
      const rows = await waitForHost(request.rows, active).finally(() => { signal.removeEventListener('abort', abort) })
      active.throwIfAborted()
      const owner = hosts.resolve(ref)
      return { ...rows, items: rows.items.filter(row => owner && hosts.forWorkspace(row.workspaceId) === owner) }
    },
  }
}
