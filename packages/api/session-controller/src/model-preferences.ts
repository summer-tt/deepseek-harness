/** Model preferences belong to the target Host. Draft edits never write this table. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { ModelConfiguration, ModelPreferenceValue, ModelSelection, ResetModelPreferenceRequest } from './types.ts'

type Controls = Pick<ModelConfiguration, 'speed' | 'contextWindow'>
type Address = ModelConfiguration & { sessionId: SessionId }

/** Optional provider bridge. Reads and writes run synchronously with the corresponding model selection. */
interface PreferenceControls {
  resolve(route: ModelConfiguration): Controls
  read(address: Address): Controls
  apply(address: Address): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Per-Session provider controls, if supplied by a provider plugin. */
    modelPreferenceControls: PreferenceControls
  }
}

const route = z.object({ provider: z.string().min(1), model: z.string().min(1) })
const configuration = route.extend({ reasoningEffort: z.string().exactOptional(), speed: z.string().exactOptional(),
  contextWindow: z.number().int().positive().exactOptional() })
interface History { last: ModelSelection | null; models: ModelConfiguration[] }
const spec = defineDomain({ name: 'session_model_preferences', version: 1, tables: {
  targets: domainTable<string, History>(z.object({ last: route.nullable(), models: z.array(configuration) })),
} })

function same(a: ModelSelection, b: ModelSelection): boolean {
  return a.provider === b.provider && a.model === b.model
}

/** Serializes accepted messages and resets in Host order, across browser windows. */
export class ModelPreferences {
  private database?: Promise<Domain<typeof spec>>
  private writes = Promise.resolve()
  private readonly revisions = new WeakMap<Agent, number>()
  private readonly pending = new WeakSet<Agent>()
  private readonly failed = new WeakSet<Agent>()
  private readonly applied = new WeakMap<Agent, string>()
  private readonly drafts = new WeakMap<Agent, Map<string, ModelConfiguration>>()

  constructor(private readonly ctx: Context, private readonly defaults: readonly ModelConfiguration[]) {}

  private async open(): Promise<Domain<typeof spec>> {
    const storage = this.ctx.get('storageDomain')
    if (!storage) throw new RemoteError('gateway/internal', 'Model preference storage is unavailable.', {})
    const domain = await storage.open(spec)
    try {
      this.ctx.effect(() => async () => { await this.writes; await domain.close() }, 'session.modelPreferencesClose')
      return domain
    } catch (error) {
      await domain.close()
      throw error
    }
  }

  private async table() {
    const domain = await (this.database ??= this.open().catch((error: unknown) => {
      delete this.database
      throw error
    }))
    return domain.table('targets')
  }

  private key(agent: Agent, preset?: string): string | undefined {
    const { header } = agent.session
    if (header.origin !== undefined || header.parentSession !== undefined || header.isSeeded) return undefined
    const workspace = this.ctx.get('workspaceRegistry')?.list().find(item => item.sessionIds.includes(agent.id))
    if (!workspace || this.ctx.workspaceRegistry.archivedSessionIds.includes(agent.id)) return undefined
    const profile = this.ctx.get('profileContext')?.name ?? null
    return JSON.stringify([profile, workspace.id, preset ?? this.ctx.get('agentPresets')?.presetForSession(agent.session) ?? header.agentPreset ?? null])
  }

  private write(action: () => Promise<void>): Promise<void> {
    const operation = this.writes.then(action)
    this.writes = operation.catch(() => { this.ctx.logger.warn('Could not persist model preferences') })
    return operation
  }

  private snapshot(agent: Agent): ModelConfiguration | undefined {
    const current = agent.model.current()
    if (!current) return undefined
    const controls = this.ctx.get('modelPreferenceControls')?.read({ sessionId: agent.id, ...current })
    return { ...current, ...controls }
  }

  /**
   * Capture synchronously at admission. A storage failure cannot undo an accepted message.
   * @param agent - ordinary Agent that accepted the owner's input.
   */
  async confirm(agent: Agent): Promise<void> {
    if (!this.ctx.get('storageDomain')) return
    const key = this.key(agent)
    if (!key) return
    const value = this.snapshot(agent)
    if (!value) return
    this.drafts.delete(agent)
    await this.write(async () => {
      const table = await this.table()
      const previous = table.get(key)?.models ?? []
      await table.put(key, { last: { provider: value.provider, model: value.model },
        models: [...previous.filter(item => !same(item, value)), value] })
    })
  }

  private async history(key: string): Promise<History> {
    await this.writes
    const saved = this.ctx.get('storageDomain') ? (await this.table()).get(key) : undefined
    return saved ?? { last: null, models: [] }
  }

  private async resolve(selected: ModelSelection, history: History): Promise<ModelConfiguration> {
    const { provider, model } = selected
    const global = this.ctx.agentDefaultModel.currentSelection()
    const defaults = this.defaults.find(item => same(item, selected))
    const saved = history.models.find(item => same(item, selected))
    const controls = this.ctx.get('modelPreferenceControls')?.resolve({ provider, model, ...defaults, ...saved })
    const info = await this.ctx.llm.resolveModelInfo(provider, model)
    const effort = [saved?.reasoningEffort, defaults?.reasoningEffort, same(global, selected) ? global.reasoningEffort : undefined,
      info.reasoning?.defaultEffort].find(value => value !== undefined && info.reasoning?.efforts.some(level => level.id === value))
    return { provider, model, ...controls, ...effort === undefined ? {} : { reasoningEffort: effort } }
  }

  /**
   * Skip stale asynchronous results when another preset, model or turn has taken over.
   * @param agent - Agent whose configuration changed.
   */
  invalidate(agent: Agent): void {
    this.revisions.set(agent, (this.revisions.get(agent) ?? 0) + 1)
    this.pending.delete(agent)
    this.failed.delete(agent)
  }

  /**
   * Even a same-model selection retires an earlier asynchronous preset lookup.
   * @param agent - Agent with an explicit selection.
   */
  selected(agent: Agent): void {
    this.invalidate(agent)
    const key = this.key(agent)
    if (key) this.applied.set(agent, key)
  }

  /**
   * Reject stale submissions before the inbox accepts a message.
   * @param agent - Agent awaiting its first input.
   * @returns a synchronous configuration check to run just before enqueueing.
   */
  guard(agent: Agent): () => void {
    const version = this.revisions.get(agent)
    const snapshot = this.snapshot(agent)
    return () => {
      if (this.pending.has(agent) || this.failed.has(agent) || version !== this.revisions.get(agent)
        || JSON.stringify(snapshot) !== JSON.stringify(this.snapshot(agent))) {
        throw new RemoteError('session/reuse-conflict', 'Review the current model and retry sending.', { sessionId: agent.id })
      }
    }
  }

  /**
   * Apply only to new interactive allocations or an explicit change of preset on a blank.
   * @param agent - published blank Agent.
   * @param check - final access check before applying controls.
   * @param previousPreset - preset being left when switching on a draft.
   */
  async initialize(agent: Agent, check: () => void, previousPreset?: string): Promise<void> {
    this.invalidate(agent)
    const revision = this.revisions.get(agent)
    const key = this.key(agent)
    if (!key) return
    const before = this.snapshot(agent)
    if (previousPreset !== undefined) {
      const old = this.key(agent, previousPreset)
      if (old && old !== key && before && (this.applied.get(agent) ?? old) === old) {
        this.applied.set(agent, old)
        const drafts = this.drafts.get(agent) ?? new Map<string, ModelConfiguration>()
        drafts.set(old, before)
        this.drafts.set(agent, drafts)
      }
    }
    this.pending.add(agent)
    try {
      await this.apply(agent, key, revision, before, check)
    } catch (error) {
      if (this.revisions.get(agent) === revision) this.failed.add(agent)
      throw error
    } finally {
      if (this.revisions.get(agent) === revision) this.pending.delete(agent)
    }
  }

  private async apply(agent: Agent, key: string, revision: number | undefined, before: ModelConfiguration | undefined,
    check: () => void): Promise<void> {
    const history = await this.history(key)
    const draft = this.drafts.get(agent)?.get(key)
    const route = draft ?? history.last ?? this.ctx.agentDefaultModel.currentSelection()
    // An unavailable route stays visible as unroutable. Never silently send to a different provider.
    const available = await this.ctx.llm.isModelInCatalog(route.provider, route.model).catch(() => false)
    const value = available ? draft ?? await this.resolve(route, history) : route
    check()
    const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
    if (this.revisions.get(agent) !== revision || this.ctx.agents.get(agent.id) !== agent || this.key(agent) !== key
      || boundary.openTurnStartSeq !== null || boundary.lastTurn !== 0) return
    if (JSON.stringify(before) !== JSON.stringify(this.snapshot(agent))) {
      this.selected(agent)
      return
    }
    if (available) this.ctx.get('modelPreferenceControls')?.apply({ sessionId: agent.id, ...value })
    agent.model.select({ provider: value.provider, model: value.model,
      ...value.reasoningEffort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(value.reasoningEffort) } })
    this.applied.set(agent, key)
  }

  /**
   * Resolve a detached picker snapshot, optionally forgetting one route or the whole target first.
   * @param agent - Agent identifying the Workspace and preset.
   * @param authorize - recheck access before a reset.
   * @param reset - optional reset scope.
   * @returns the selected configuration and available routes with their sources.
   */
  async choices(agent: Agent, authorize: () => void, reset?: ResetModelPreferenceRequest): Promise<ModelPreferenceValue> {
    const key = this.key(agent)
    if (!key) throw new RemoteError('gateway/bad-request', 'No interactive preference target.', {})
    if (reset) {
      const { provider, model } = reset
      if ((provider === undefined) !== (model === undefined) || provider === '' || model === '') {
        throw new RemoteError('gateway/bad-request', 'Supply both provider and model or neither.', {})
      }
      await this.write(async () => {
        const table = await this.table()
        authorize()
        if (this.key(agent) !== key) throw new RemoteError('gateway/bad-request', 'Preference target changed.', {})
        const previous = table.get(key)
        if (!previous) return
        if (provider === undefined) await table.put(key, { last: null, models: [] })
        else await table.put(key, {
          ...previous, models: previous.models.filter(item => item.provider !== provider || item.model !== model),
        })
      })
    }
    const history = await this.history(key)
    const selected = history.last ?? this.ctx.agentDefaultModel.currentSelection()
    const groups = await Promise.all(this.ctx.llm.listProviders().map(async ({ id: provider }) => {
      const entries = await this.ctx.llm.listModels(provider).catch(() => [])
      return Promise.all(entries.map(async ({ id: model }) => {
        const item = await this.resolve({ provider, model }, history).catch(() => undefined)
        if (!item) return undefined
        const source = history.models.some(saved => same(saved, item)) ? 'history' as const : 'default' as const
        return { ...item, source }
      }))
    }))
    const models = groups.flat().filter(item => item !== undefined)
    if (this.key(agent) !== key) throw new RemoteError('gateway/bad-request', 'Preference target changed.', {})
    const resolved = models.find(item => same(item, selected))
    if (!resolved) return { selection: selected, models }
    const { source: _source, ...selection } = resolved
    return { selection, models }
  }
}
