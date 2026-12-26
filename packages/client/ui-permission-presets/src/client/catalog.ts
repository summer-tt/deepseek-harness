/** Permission catalog shared by the slash menu and Composer for one target. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId, WorkspaceBaseline, WorkspaceId } from '@deepseek-ai/dsh-api-remotes/client'
import type { PermissionCatalog } from '@deepseek-ai/dsh-permission-presets/client'

interface PermissionHost {
  readonly ref: { providerId: string; hostId: string }
  readWorkspaces(signal: AbortSignal): Promise<WorkspaceBaseline>
  readPermissions(id: WorkspaceId, signal: AbortSignal): Promise<PermissionCatalog>
}

/** Session ownership and connection state used to route permission catalog reads. */
export interface PermissionHosts {
  readonly local: PermissionHost
  forSession(id: SessionId): PermissionHost | undefined
  readonly directory: ObservableSnapshot<{
    hosts: readonly { ref: PermissionHost['ref']; phase: string; generation: number }[]
    pendingProviders: readonly string[]
  }>
}

function owner(hosts: PermissionHosts, sessionId: SessionId) {
  const host = hosts.forSession(sessionId)
  if (!host) return undefined
  const snapshot = hosts.directory.getSnapshot()
  const info = snapshot.hosts.find(({ ref }) => ref.providerId === host.ref.providerId && ref.hostId === host.ref.hostId)
  return info?.phase === 'ready' && !snapshot.pendingProviders.includes(host.ref.providerId)
    ? { host, generation: info.generation } : undefined
}

/** Observable complete catalog for the current Host generation. */
export interface PermissionCatalogState {
  /** Last complete catalog for this generation, or null before one succeeds. */
  value: PermissionCatalog | null
}

/** Keep only the latest complete catalog for this Session or the local settings page. */
export class PermissionCatalogDirectory {
  /** Complete snapshot consumed by both the slash popup and composer seat. */
  readonly store: SnapshotStore<PermissionCatalogState> = createSnapshotStore({
    value: null,
  })

  /**
   * One tick per invalidation (a catalog notification or a connection-generation
   * change), published before the replacement read starts. Consumers that must
   * drop displayed options subscribe here instead of to {@link store}, whose
   * publications also settle a read a displayed surface is waiting for.
   */
  readonly invalidations: SnapshotStore<{ count: number }> = createSnapshotStore({ count: 0 })

  private readonly connection: ConnectionHandle
  private readonly stopCatalog: () => void
  private readonly stopGeneration: () => void
  private generationId: number | undefined
  private initialized = false
  private epoch = 0
  private pending: Promise<void> | undefined
  private failure = new Error('permission catalog has no complete value')
  private disposed = false
  private readonly stopHost?: () => void
  private route: ReturnType<typeof owner>
  private controller = new AbortController()

  /**
   * Subscribe to both invalidation sources before the first read, closing the
   * install/read race.
   * @param ctx - root Client context carrying Remote and Connection.
   * @param target - Session whose Host supplies choices, omitted for local settings.
   */
  constructor(
    private readonly ctx: ClientContext,
    private readonly target?: { hosts: PermissionHosts; id: SessionId; local: PermissionCatalogDirectory },
  ) {
    this.connection = ctx.get('connection') as ConnectionHandle
    if (target) {
      this.route = owner(target.hosts, target.id)
      this.stopHost = target.hosts.directory.subscribe(() => {
        const next = owner(target.hosts, target.id)
        if (next?.host === this.route?.host && next?.generation === this.route?.generation) return
        this.route = next
        this.invalidate()
        this.store.set({ value: null })
        this.refresh()
      })
    }
    this.stopCatalog = ctx.remote.$on('permission-presets/catalog-changed', () => {
      this.invalidate()
      this.refresh()
    })
    this.stopGeneration = this.connection.generation.subscribe(() => {
      this.syncGeneration()
    })
    this.syncGeneration()
  }

  /**
   * Publish one invalidation tick for consumers holding displayed options.
   * Neither caller can run after disposal: `dispose()` unsubscribes the
   * catalog-changed listener, and `syncGeneration()` returns early when the
   * directory is disposed.
   */
  private invalidate(): void {
    this.invalidations.set({ count: this.invalidations.getSnapshot().count + 1 })
  }

  /** Force a fresh complete read for the active connection generation. */
  refresh(): void {
    if (this.disposed) return
    const generationId = this.connection.generation.getSnapshot()?.id
    if (generationId === undefined) return
    if (generationId !== this.generationId) {
      this.syncGeneration()
      return
    }
    this.startRead(generationId)
  }

  /**
   * Resolve a complete current-generation catalog for an imperative popup
   * open. An active refresh settles before a retained value can be reused.
   * @returns The active Host generation's complete permission catalog.
   */
  async load(): Promise<PermissionCatalog> {
    if (this.pending === undefined && this.store.getSnapshot().value === null) this.refresh()
    while (!this.disposed) {
      const generationId = this.connection.generation.getSnapshot()?.id
      if (generationId === undefined) {
        throw new Error('permission catalog has no active Host connection')
      }
      if (generationId !== this.generationId) this.syncGeneration()
      const pending = this.pending
      if (pending !== undefined) {
        await pending
        continue
      }
      const state = this.store.getSnapshot()
      if (state.value !== null) return state.value
      throw this.failure
    }
    throw new Error('permission catalog directory is disposed')
  }

  /** Stop subscriptions and revoke every late settlement's write access. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    ++this.epoch
    this.pending = undefined
    this.stopGeneration()
    this.stopCatalog()
    this.stopHost?.()
    this.controller.abort()
  }

  /**
   * Recheck a rendered option before applying it to a Session.
   * @param preset - permission preset value submitted by the picker.
   * @returns False after disposal. Local settings accept any value. A Session requires
   * the same Host and connection generations and a settled catalog containing the preset.
   */
  canSelect(preset: string): boolean {
    if (this.disposed) return false
    if (!this.target) return true
    const route = owner(this.target.hosts, this.target.id)
    return route !== undefined && route.host === this.route?.host && route.generation === this.route.generation
      && this.connection.generation.getSnapshot()?.id === this.generationId && this.pending === undefined
      && this.store.getSnapshot().value?.options.some(option => option.value === preset) === true
  }

  private async read(signal: AbortSignal): Promise<PermissionCatalog> {
    if (!this.target) {
      const result = await this.ctx.remote.permissionPresets.catalog()
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
      return result.value
    }
    const { hosts, id } = this.target
    const route = this.route
    const verify = () => {
      signal.throwIfAborted()
      const current = owner(hosts, id)
      if (!route || route.host !== current?.host || route.generation !== current.generation) throw new Error('Session Host changed')
      return route.host
    }
    const host = verify()
    // A confirmed local Session can be created by a plugin with cwd alone.
    // Only remote permissions depend on a uniquely identified Workspace.
    if (host === hosts.local) {
      const value = await this.target.local.load()
      verify()
      return value
    }
    const baseline = await host.readWorkspaces(signal)
    const workspaces = baseline.items.filter(item => item.sessionIds.includes(id))
    const workspace = workspaces.length === 1 ? workspaces[0] : undefined
    if (!workspace) throw new Error('Cannot identify the Session workspace')
    const value = await verify().readPermissions(workspace.workspaceId, signal)
    verify()
    return value
  }

  /** Observe generation loss/replacement and hard-clear the old Host value. */
  private syncGeneration(): void {
    if (this.disposed) return
    const generationId = this.connection.generation.getSnapshot()?.id
    if (this.initialized && generationId === this.generationId) return
    // Only an actual change withdraws displayed options: the first sync, and a
    // notification repeating the generation already published, leave them alone.
    if (this.initialized) this.invalidate()
    this.initialized = true
    this.generationId = generationId
    ++this.epoch
    this.pending = undefined
    this.failure = new Error('permission catalog has no complete value')
    this.store.set({ value: null })
    if (generationId !== undefined) this.startRead(generationId)
  }

  /** Start one independent read; the newest epoch in the same generation wins. */
  private startRead(generationId: number): void {
    const epoch = ++this.epoch
    this.controller.abort()
    this.controller = new AbortController()
    this.failure = new Error('permission catalog has no complete value')
    const operation = this.read(this.controller.signal)
      .then((value) => {
        if (!this.accepts(epoch, generationId)) return
        this.store.set({ value })
      })
      .catch((error: unknown) => {
        if (!this.accepts(epoch, generationId)) return
        this.failure = error instanceof Error ? error : new Error(String(error))
        this.store.set({ value: null })
      })
      .finally(() => {
        if (this.pending === operation) this.pending = undefined
      })
    this.pending = operation
  }

  /** Fence by disposal, refresh epoch, and the actual Connection generation. */
  private accepts(epoch: number, generationId: number): boolean {
    return !this.disposed
      && epoch === this.epoch
      && generationId === this.generationId
      && this.connection.generation.getSnapshot()?.id === generationId
  }
}
