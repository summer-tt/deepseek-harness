/** Model catalog shared by selectors for a single Session Host. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ModelSelection, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalog, ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

interface ModelHost {
  readonly ref: { providerId: string; hostId: string }
  readModels(signal: AbortSignal): Promise<ModelCatalog>
}

/** Optional Workspace capability. Without the plugin the native catalog remains available. */
export interface ModelHosts {
  forSession(id: SessionId): ModelHost | undefined
  readonly directory: ObservableSnapshot<{
    hosts: readonly { ref: ModelHost['ref']; phase: string; generation: number }[]
    pendingProviders: readonly string[]
  }>
}

function owner(hosts: ModelHosts, id: SessionId) {
  const host = hosts.forSession(id)
  if (host === undefined) return undefined
  const snapshot = hosts.directory.getSnapshot()
  const info = snapshot.hosts.find(({ ref }) => ref.providerId === host.ref.providerId && ref.hostId === host.ref.hostId)
  return info?.phase === 'ready' && !snapshot.pendingProviders.includes(host.ref.providerId)
    ? { host, generation: info.generation } : undefined
}

/**
 * Check the complete model choice, including an explicitly recorded effort.
 * @param catalog - models advertised by the Host.
 * @param selection - provider, model and optional reasoning effort to check.
 * @returns Whether the provider offers the model and any requested effort.
 */
export function offersSelection(catalog: ModelCatalog, selection: ModelSelection): boolean {
  return catalog.groups.some(group => group.id === selection.provider && group.models.some(model =>
    model.id === selection.model && (selection.reasoningEffort === undefined
      || model.reasoning?.efforts.some(level => level.id === selection.reasoningEffort))))
}

/** Observable lifecycle of the shared model catalog. */
export interface ModelCatalogState {
  value: ModelCatalog | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
}

/** Loads at most one model catalog for the current Host generation. */
export class ModelCatalogDirectory {
  /** Current shared catalog value and load lifecycle. */
  readonly store: SnapshotStore<ModelCatalogState> = createSnapshotStore({
    value: null,
    status: 'idle',
    error: null,
  })

  private readonly reasoning = new Map<string, ModelProviderGroup['models'][number]['reasoning']>()

  /**
   * Read the last advertised reasoning metadata, including unavailable models.
   * @param selection - provider and model whose effort is displayed.
   * @returns reasoning metadata observed during this Host generation.
   */
  reasoningFor(selection: ModelSelection): ModelProviderGroup['models'][number]['reasoning'] {
    return this.reasoning.get(JSON.stringify([selection.provider, selection.model]))
  }

  private generation = 0
  private inflight: Promise<ModelCatalog> | undefined

  /**
   * @param ctx - the providing plugin's context.
   * @param target - the retained Session and its optional Host registry.
   */
  constructor(private readonly ctx: ClientContext, private readonly target?: { hosts: ModelHosts; id: SessionId }) {}

  private route: ReturnType<typeof owner>
  private controller = new AbortController()

  /**
   * Clear all metadata when the owning adapter or its connection changes.
   * @param reset - callback to refresh consumers after clearing the catalog.
   * @returns A function that stops watching and cancels the active Host read.
   */
  watch(reset: () => void): () => void {
    const target = this.target
    if (!target) return () => {}
    this.route = owner(target.hosts, target.id)
    const stop = target.hosts.directory.subscribe(() => {
      const next = owner(target.hosts, target.id)
      if (next?.host === this.route?.host && next?.generation === this.route?.generation) return
      this.route = next
      this.resetGeneration()
      reset()
    })
    void this.load().catch(() => { /* surfaced through the directory */ })
    return () => {
      stop()
      this.controller.abort()
      this.invalidate(true)
    }
  }

  /**
   * Verify the owner again when a picker submits an option rendered earlier.
   * @param selection - model choice submitted by the picker.
   * @returns True without a target, or if the same Host generation still offers the choice in a ready catalog.
   */
  accepts(selection: ModelSelection): boolean {
    if (!this.target) return true
    const route = owner(this.target.hosts, this.target.id)
    const state = this.store.getSnapshot()
    return route !== undefined && route.host === this.route?.host && route.generation === this.route.generation
      && state.status === 'ready' && state.value !== null && offersSelection(state.value, selection)
  }

  private async read(): Promise<ModelCatalog> {
    if (this.target) {
      const route = owner(this.target.hosts, this.target.id)
      if (!route || route.host !== this.route?.host || route.generation !== this.route.generation) {
        throw new Error('Session Host is unavailable')
      }
      const value = await route.host.readModels(this.controller.signal)
      const current = owner(this.target.hosts, this.target.id)
      if (current?.host !== route.host || current.generation !== route.generation) throw new Error('Session Host changed')
      return value
    }
    const response = await this.ctx.remote.models.catalog()
    if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`)
    return response.value
  }

  /**
   * Return the current generation's catalog, sharing its one in-flight load.
   * @returns the loaded Host catalog.
   */
  load(): Promise<ModelCatalog> {
    const state = this.store.getSnapshot()
    if (state.status === 'ready' && state.value !== null) return Promise.resolve(state.value)
    if (this.inflight !== undefined) return this.inflight
    const generation = this.generation
    this.store.update((draft) => {
      draft.status = 'loading'
      draft.error = null
    })
    const operation = this.read().then((value) => {
      if (generation === this.generation) {
        for (const group of value.groups) {
          for (const model of group.models) {
            this.reasoning.set(JSON.stringify([group.id, model.id]), model.reasoning)
          }
        }
        this.store.set({ value, status: 'ready', error: null })
      }
      return value
    }).catch((error: unknown) => {
      if (generation === this.generation) {
        this.store.update((draft) => {
          draft.status = 'error'
          draft.error = error instanceof Error ? error.message : String(error)
        })
      }
      throw error
    }).finally(() => {
      if (generation === this.generation && this.inflight === operation) this.inflight = undefined
    })
    this.inflight = operation
    return operation
  }

  /**
   * Invalidate the loaded catalog; the next explicit menu read reloads it.
   * @param clear - whether values from the previous Host generation must be hidden.
   */
  private invalidate(clear = false): void {
    this.generation += 1
    this.inflight = undefined
    const value = clear ? null : this.store.getSnapshot().value
    this.store.set({ value, status: 'idle', error: null })
  }

  /** Invalidate and reload the catalog after a Host-side model input changes. */
  refresh(): void {
    this.invalidate()
    void this.load().catch(() => { /* the selector exposes the shared error */ })
  }

  /** Clear Host-specific values and load the replacement Host generation. */
  resetGeneration(): void {
    this.controller.abort()
    this.controller = new AbortController()
    this.reasoning.clear()
    this.invalidate(true)
    void this.load().catch(() => { /* the selector exposes the shared error */ })
  }
}
