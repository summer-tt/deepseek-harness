/**
 * Preset-chip controller: which preset the NEXT session gets, and which one a
 * started Session continues under while its preset can still change.
 *
 * The new-session screen has no session, so a pick is staged rather than
 * applied. It reaches a session when one becomes current and is still blank —
 * whether the workspace connect created it or reused an existing blank one. A
 * flow that knows its preset before it starts (the settings section's creator
 * entry) passes it to session creation instead, and its stage only drives the
 * chip's display.
 *
 * The stage is forgotten once applied. The next new session starts from the
 * Host-effective default again.
 *
 * A started Session never receives the stage, which belongs to the next new
 * session. A pick made on such a Session goes to the Host directly. Until its
 * log records a preset, the chip shows the one its Agent is composed under.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.remote merge into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionHost } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import { belongsToSessionHost, presetOptions, readRoster } from './settings-store.ts'
import type { AgentPresetOption, RosterRead } from './settings-store.ts'

/** Hero-chip snapshot. */
export interface AgentPresetSeatState {
  /** Presets the deployment supplies; empty means the chip renders nothing. */
  options: readonly AgentPresetOption[]
  /** The staged choice or the current Session's preset; empty until the roster loads or while the Session's preset is unknown. */
  current: string
  /** An error message; explicit selection failures also carry the preset for a Toast. */
  error: string | { readonly preset: AgentPresetOption; readonly reason: string } | null
  busy: boolean
  /** Cached display only, until the same Session's Host supplies a fresh roster. */
  offline?: boolean
  /**
   * One-shot cue that the chip should introduce itself (the creator-draft
   * entry staged the pick from another screen, so the user never touched the
   * chip); the renderer clears it via `introduced()` once played.
   */
  introduce: boolean
}

const INITIAL: AgentPresetSeatState = {
  options: [], current: '', error: null, busy: false, introduce: false,
}

/** Mutable one-shot preset choice shared across Provider-bound seat controllers. */
export interface AgentPresetStage {
  /** Preset awaiting application; absence means no staged choice. */
  id: string | undefined
  /** Whether the receiving chip should announce the applied choice once. */
  introduce: boolean
  /** A manual pick may precede the Workspace choice that supplies its blank. */
  onApplied?: (sessionId: SessionSummary['id']) => void
}

/**
 * Result of one attempt to hand a staged preset to the current Session: the Host applied it,
 * it waits for a Session to appear, nothing changed (busy, already composed, started, or no
 * stage), or the Host refused it.
 */
export type AgentPresetApplyOutcome =
  | { readonly kind: 'applied' | 'staged' | 'unchanged' }
  | { readonly kind: 'refused'; readonly reason: string }

const UNCHANGED: AgentPresetApplyOutcome = { kind: 'unchanged' }

/** The Session summary fields a chip reads about its current Session. */
type SeatSession = Pick<SessionSummary, 'id' | 'blank' | 'projectionValues'>

interface PresetTarget {
  host: SessionHost
  generation: number
  id: SessionSummary['id']
  local: boolean
}

function sameTarget(a: PresetTarget | undefined, b: PresetTarget | undefined): boolean {
  return a?.host === b?.host && a?.generation === b?.generation && a?.id === b?.id
}

/** Stages the next session's preset and applies it when one appears. */
export class AgentPresetSeatController {
  /** Chip snapshot the renderer subscribes to. */
  readonly store: SnapshotStore<AgentPresetSeatState> = createSnapshotStore(INITIAL)

  /**
   * The Host-effective default, so a consumed stage can fall back to it without
   * re-reading the roster.
   */
  private fallback = ''

  /**
   * Preset the current Session's Agent is composed under, read while its log
   * records none; a recorded preset takes precedence wherever both exist.
   */
  private composed: { readonly sessionId: SessionSummary['id']; readonly preset: string } | undefined

  /** Only the newest roster read may publish after overlapping refreshes. */
  private loadGeneration = 0
  private loadedTarget: PresetTarget | undefined
  private bound = false
  private loading: AbortController | undefined
  /** Completion of the active Host selection; Settings choices wait before staging. */
  private pendingSelection: Promise<undefined> | undefined

  constructor(
    private readonly ctx: ClientContext,
    /** The session the hero is about to hand over to, when there is one. */
    private readonly currentSession: () => SeatSession | undefined,
    private readonly staged: AgentPresetStage = { id: undefined, introduce: false },
  ) {}

  private set(patch: Partial<AgentPresetSeatState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  private clearStage(): void {
    this.staged.id = undefined
    this.staged.introduce = false
    delete this.staged.onApplied
  }

  private hosts() {
    const source: Partial<Pick<ClientContext, 'get'>> = this.ctx
    return source.get?.('sessionHosts')
  }

  private target(session: SeatSession | undefined): PresetTarget | undefined {
    const hosts = this.hosts()
    if (!hosts || !session) return undefined
    const host = hosts.forSession(session.id)
    if (!host) return undefined
    const snapshot = hosts.directory.getSnapshot()
    const info = snapshot.hosts.find(({ ref }) => ref.providerId === host.ref.providerId && ref.hostId === host.ref.hostId)
    if (info?.phase !== 'ready' || snapshot.pendingProviders.includes(host.ref.providerId)) return undefined
    return { id: session.id, host, generation: info.generation, local: host === hosts.local }
  }

  private local(session: SeatSession | undefined): boolean {
    return session === undefined || !this.hosts() || this.target(session)?.local === true
  }

  /**
   * Keep a retained seat in sync when ownership arrives late or a Host disconnects.
   * @returns A cleanup function that stops watching the directory and cancels any pending roster load.
   */
  watchHost(): () => void {
    const hosts = this.hosts()
    const stop = hosts?.directory.subscribe(() => {
      const session = this.currentSession()
      if (!sameTarget(this.target(session), this.loadedTarget)) void this.load()
    })
    return () => {
      stop?.()
      this.loading?.abort()
      this.loadGeneration++
    }
  }

  private async roster(target: PresetTarget, signal: AbortSignal): Promise<RosterRead> {
    try {
      return { ok: true, value: await target.host.readAgentPresets(signal) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Read the roster and open the chip on the Host-effective default.
  * @returns once the snapshot reflects the host.
  */
  async load(): Promise<void> {
    const generation = ++this.loadGeneration
    this.loading?.abort()
    this.loading = new AbortController()
    const initial = this.currentSession()
    const target = this.target(initial)
    if (initial && this.hosts()) this.bound = true
    if (this.bound && !target) {
      this.loadedTarget = undefined
      this.set({ offline: true, error: null, introduce: false })
      return
    }
    if (!sameTarget(this.loadedTarget, target)) {
      this.loadedTarget = target
      this.composed = undefined
      if (!this.store.getSnapshot().offline) this.set({ options: [], current: '', error: null, introduce: false })
    }
    const valid = () => generation === this.loadGeneration && sameTarget(target, this.target(this.currentSession()))
    const roster = target ? await this.roster(target, this.loading.signal) : await readRoster(this.ctx)
    if (!valid()) return
    if (!roster.ok) {
      // A roster refresh can finish after a selection; leave its announcement for the chip.
      const announced = this.store.getSnapshot().error
      if (typeof announced !== 'object' || announced === null) this.set({ error: roster.error })
      return
    }
    const presets = target ? roster.value.presets.filter(row => belongsToSessionHost(target.id, row.id)) : roster.value.presets
    this.fallback = presets.find(preset => preset.isDefault)?.id ?? presets[0]?.id ?? ''
    const session = this.currentSession()
    if (session !== undefined && presetOf(session) === undefined) {
      const preset = await this.readComposed(session.id)
      if (!valid()) return
      this.composed = preset === undefined ? undefined : { sessionId: session.id, preset }
    }
    // Read after the waits above: a selection refused during either keeps its announcement for the chip.
    const error = this.store.getSnapshot().error
    const options = presetOptions(presets)
    const current = this.shown(session)
    const unavailable = target && current !== '' && !options.some(option => option.id === current)
    this.set({
      options,
      offline: false,
      // Staged pick first, then the composition the current session
      // already carries, then the Host-effective default. The middle term is
      // what keeps a late-landing load from regressing the display after
      // an applied stage was consumed — the chip mounts (and loads) only
      // once the flow's session is current, so the reply can arrive after
      // apply() already composed it.
      current,
      error: unavailable ? 'Saved preset unavailable. Select another preset.' : typeof error === 'object' ? error : null,
      introduce: this.local(session) && this.staged.introduce,
    })
    await this.apply()
  }

  /**
   * Read the preset a Session's Agent is composed under.
   * @param sessionId - Session whose log records no preset.
   * @returns the preset, or undefined when none composes the Agent or the read fails; the chip then renders nothing for it.
   */
  private async readComposed(sessionId: SessionSummary['id']): Promise<string | undefined> {
    try {
      const composed = await this.ctx.remote.agentPresets.composed(sessionId)
      return composed.ok && composed.value !== null ? composed.value : undefined
    } catch (_transportFailure) {
      // The next roster refresh reads it again.
      return undefined
    }
  }

  /** The preset the chip names: the stage, then the current Session's preset, then the Host-effective default without one. */
  private shown(session: SeatSession | undefined): string {
    if (session && !this.local(session)) return this.presetOfSession(session) ?? ''
    return this.staged.id ?? (session === undefined ? this.fallback : this.presetOfSession(session) ?? '')
  }

  /** The preset a Session's log records, or the one its Agent is composed under while it records none. */
  private presetOfSession(session: Pick<SessionSummary, 'id' | 'projectionValues'>): string | undefined {
    return presetOf(session) ?? (this.composed?.sessionId === session.id ? this.composed.preset : undefined)
  }

  /**
   * Stage one preset for the next session, applying it immediately when a
   * blank session is already current. On a started Session whose preset can
   * still change, the pick goes to the Host without touching the stage.
   *
   * The refusal is stored for the chip's announcement and returned to callers
   * such as Settings that also report the result of their own write.
   * @param id - the preset to stage or select.
   * @param onApplied - remember a manual pick once its blank Session accepts it.
   * @returns how the pick settled; a refusal carries its text.
   */
  async select(id: string, onApplied?: AgentPresetStage['onApplied']): Promise<AgentPresetApplyOutcome> {
    const state = this.store.getSnapshot()
    if (state.busy || state.offline) return UNCHANGED
    const session = this.currentSession()
    // A detached Session chip must never turn a stale click into a local hero pick.
    if (!session && this.bound) return UNCHANGED
    if (session && this.hosts()) {
      const target = this.target(session)
      if (!target || !sameTarget(target, this.loadedTarget) || !this.store.getSnapshot().options.some(option => option.id === id)) {
        return { kind: 'refused', reason: 'Preset unavailable on the current Session Host' }
      }
      if (session.blank && !target.local) return this.presetOfSession(session) === id ? UNCHANGED : this.commitBlank(session, id, onApplied)
    }
    if (session !== undefined && !session.blank) {
      if (session.projectionValues?.agentPresetSelectable !== true || this.presetOfSession(session) === id) return UNCHANGED
      return await this.commit(session, id)
    }
    this.stage(id, false, onApplied)
    return await this.apply()
  }

  /**
   * Stage a pick WITHOUT the immediate apply, for a flow that starts the
   * receiving session after the pick (the settings section's creator entry).
   * `select()`'s immediate apply would meet the still-current running session
   * and drop the stage as unservable; staging alone leaves it for the
   * list-change applier, which fires when the started session becomes
   * current.
   * @param id - the preset to stage.
   * @param introduce - true when the stage came from another screen and the
   * chip should announce itself on the session it lands on.
   * @param onApplied - optional notification for a manual pick.
   */
  stage(id: string, introduce = false, onApplied?: AgentPresetStage['onApplied']): void {
    this.staged.id = id
    this.staged.introduce = introduce
    if (onApplied) this.staged.onApplied = onApplied
    else delete this.staged.onApplied
    this.set({ current: id, error: null, introduce })
  }

  /** Acknowledge a displayed refusal without dismissing a newer attempt.
   * @param refusal - the selection error whose Toast finished.
   */
  dismissRefusal(refusal: AgentPresetSeatState['error']): void {
    if (refusal !== null && typeof refusal === 'object' && this.store.getSnapshot().error === refusal) {
      this.set({ error: refusal.reason })
    }
  }

  /**
   * Capture the exact blank Session a Settings action may bring along.
   * @returns its id, or undefined outside a blank Session.
   */
  blankSessionId(): SessionSummary['id'] | undefined {
    const session = this.currentSession()
    return session?.blank === true && this.local(session) ? session.id : undefined
  }

  /**
   * Apply a Settings choice only if its captured Session is still current and
   * blank after any pending selection settles. The selection uses the existing stage/apply path.
   * @param expectedSessionId - blank Session captured before the Settings write.
   * @param id - the effective default that the write persisted.
   * @returns the Host refusal text, or undefined when applied or no longer relevant.
   */
  async syncBlankSession(
    expectedSessionId: SessionSummary['id'],
    id: string,
  ): Promise<string | undefined> {
    while (this.pendingSelection !== undefined) await this.pendingSelection
    const session = this.currentSession()
    if (session === undefined || !session.blank || session.id !== expectedSessionId || !this.local(session)) return undefined
    this.stage(id)
    const outcome = await this.apply()
    return outcome.kind === 'refused' ? outcome.reason : undefined
  }

  /** Acknowledge the introduction cue once the chip has played it. */
  introduced(): void {
    if (!this.store.getSnapshot().introduce) return
    this.staged.introduce = false
    this.set({ introduce: false })
  }

  /**
   * Hand the staged choice to the current session, if there is one to take it.
   *
   * Called both by `select()` and by whoever observes the current session
   * changing, because the session may appear either before or after the pick.
   * List updates do not repeat a selection while its response is pending.
   * @returns how this attempt settled; only a Host commit of the staged preset is applied.
   */
  async apply(): Promise<AgentPresetApplyOutcome> {
    const state = this.store.getSnapshot()
    if (state.busy) return UNCHANGED
    const staged = this.staged.id
    const session = this.currentSession()
    if (state.offline) {
      if (session && this.target(session) && !this.loadedTarget) await this.load()
      return UNCHANGED
    }
    if (this.bound && !session) return UNCHANGED
    if (staged === undefined || !this.local(session)) {
      const current = this.shown(session)
      const shown = this.store.getSnapshot()
      if (current !== shown.current) this.set({ current })
      return UNCHANGED
    }
    if (session === undefined) return { kind: 'staged' }
    // The stage names the next new session's preset, so a started session never takes it.
    if (!session.blank || presetOf(session) === staged) {
      this.clearStage()
      return UNCHANGED
    }
    const { onApplied } = this.staged
    this.clearStage()
    return await this.commitBlank(session, staged, onApplied)
  }

  private async commitBlank(session: SeatSession, id: string, onApplied: AgentPresetStage['onApplied']): Promise<AgentPresetApplyOutcome> {
    const outcome = await this.commit(session, id)
    if (onApplied && outcome.kind === 'applied') {
      const current = this.currentSession()
      if (current?.blank && current.id === session.id) onApplied(session.id)
    }
    return outcome
  }

  /**
   * Ask the Host to select one preset for a Session and publish the answer.
   * @param session - Session whose preset can still change.
   * @param id - the preset to select.
   * @returns how the selection settled; only a Host commit of `id` is applied.
   */
  private async commit(
    session: Pick<SessionSummary, 'id' | 'projectionValues'>,
    id: string,
  ): Promise<AgentPresetApplyOutcome> {
    const target = this.target(this.currentSession())
    const valid = () => !this.hosts() || (target !== undefined && sameTarget(target, this.target(this.currentSession())))
    const completion = Promise.withResolvers<undefined>()
    this.pendingSelection = completion.promise
    const refuse = (reason: string): AgentPresetApplyOutcome => {
      if (!valid()) return UNCHANGED
      this.set({
        error: { reason, preset: this.store.getSnapshot().options.find(option => option.id === id) ?? { id } },
        current: (target?.local === false ? undefined : this.staged.id) ?? this.presetOfSession(session) ?? '',
      })
      return { kind: 'refused', reason }
    }
    try {
      this.set({ busy: true, error: null })
      const result = await this.ctx.remote.agentPresets.select(session.id, id)
      if (!valid()) return UNCHANGED
      if (!result.ok) {
        const { error } = result
        // Prefer the bare cause; the Toast already names the rejected preset.
        const refusal = 'reason' in error.details && typeof error.details.reason === 'string'
          ? error.details.reason
          : error.message
        return refuse(refusal)
      }
      this.composed = { sessionId: session.id, preset: result.value }
      this.set({ current: (target?.local === false ? undefined : this.staged.id) ?? result.value })
      return result.value === id ? { kind: 'applied' } : UNCHANGED
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error))
    } finally {
      this.pendingSelection = undefined
      this.set({ busy: false })
      completion.resolve(undefined)
    }
  }
}

function presetOf(
  session: Pick<SessionSummary, 'projectionValues'> | undefined,
): string | undefined {
  const value = session?.projectionValues?.agentPreset
  return typeof value === 'string' ? value : undefined
}
