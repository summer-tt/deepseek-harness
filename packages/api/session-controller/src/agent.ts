/** Agent activation, composition, and initial model route owned by API Session. */

import type {} from '@deepseek-ai/dsh-fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions, AgentSetup, ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionSeq, type Session, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type { SessionCommandController } from './commands.ts'
import {
  FirstPromptAdmission, firstPromptProjection, type FirstPromptState,
  type SessionFirstPromptHooks, type SessionFirstPromptRequest, type SessionFirstPromptValue,
} from './first-prompt.ts'

/** Cold Session identity absent from persistence. */
export class ApiSessionNotFound extends Error {}

/** Session identity whose lifecycle belongs to subagent routing. */
export class ApiSessionSubagentOwnership extends Error {
  /** @param sessionId - identity reserved to subagent routing. */
  constructor(readonly sessionId: SessionId) {
    super(`session "${sessionId}" is a subagent session; use subagent delivery`)
  }
}

/** Explicit-id creation attempted to adopt a Session under another cwd. */
export class ApiSessionCwdConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedCwd: string,
    readonly existingCwd: string | undefined,
  ) {
    super(
      existingCwd === undefined
        ? `session "${sessionId}" records no cwd and cannot be adopted for "${requestedCwd}"`
        : `session "${sessionId}" belongs to "${existingCwd}", not "${requestedCwd}"`,
    )
  }
}

/** Reuse of a Session named an Agent preset while the deployment composes no preset roster. */
export class ApiSessionPresetConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedPreset: string,
  ) {
    super(`the deployment composes no agent preset roster, so session "${sessionId}" cannot run preset "${requestedPreset}"`)
  }
}

/** A blank Session chosen for reuse started a turn before this Host acquired its writer. */
class ApiSessionStartedSinceObserved extends Error {}

/** Placement and Agent preset for one Session created for a new conversation. */
export interface ApiSessionCreateRequest {
  /** Blank Session to reuse, or the identity of a new Session when none is stored under it. */
  readonly sessionId?: SessionId
  /** Directory the Session owns. */
  readonly cwd: string
  /** Preset the Session runs; the configured default when omitted. */
  readonly agentPreset?: string
  /** Validate the optional initial model in the named Session's creation order. */
  readonly validateInitialModel?: () => Promise<ModelSelection>
  /** Report a reuse conflict instead of minting a substitute identity. */
  readonly requireExactId?: boolean
  /** Reopen an existing, unsubmitted ordinary blank without replacing its configuration. */
  readonly preserveBlank?: boolean
  /** Recheck a local explicit request at the latest boundary before creation or restore. */
  readonly beforeMutation?: () => void
  /**
   * Placement rule the caller owns, such as Workspace membership and archive state.
   * @param sessionId - existing Session named by the request.
   * @returns whether that Session may be reused.
   */
  readonly reusable: (sessionId: SessionId) => boolean
}

/** The Session one creation request created or reused. */
export interface ApiSessionCreated {
  /** Live Agent of the Session. */
  readonly agent: Agent
  /** Preset the Session ran when the request finished, before a later request for the same identity; absent without a roster. */
  readonly agentPreset: string | undefined
}

/** Resolved preset and pre-publication Agent setup for one create or resume. */
interface ApiSessionComposition {
  readonly agentPreset?: string
  readonly setup: AgentSetup
}

/** An Agent factory may retain its setup function. Drop the reservation and caller hooks when setup starts. */
function firstPromptSetup(composition: ApiSessionComposition, admission: FirstPromptAdmission): AgentSetup {
  let pending: FirstPromptAdmission | undefined = admission
  return async (agentCtx, agent) => {
    const current = pending
    pending = undefined
    if (current === undefined) throw new RemoteError('gateway/internal', 'First prompt setup ran twice.', {})
    const prepared = await composition.setup(agentCtx, agent)
    current.checkBlank(agent, false)
    await current.flush(agent.session)
    await current.hooks.authorize?.()
    current.checkBlank(agent, false)
    await current.hooks.beforePublish?.(agent.session)
    await current.hooks.authorize?.()
    return { commit: () => {
      prepared?.commit()
      current.checkBlank(agent, false)
    } }
  }
}

/** Failures produced while resolving one ordinary Session identity to its live Agent. */
export type ApiSessionAgentError = RemoteError<'session/not-found' | 'session/agent-busy' | 'session/writer-held' | 'gateway/internal'>

/** Result of resolving one ordinary Session identity to its live Agent. */
export type ApiSessionAgentResult =
  | { readonly agent: Agent }
  | { readonly error: ApiSessionAgentError }

/**
 * Test whether generic Session routing must leave an identity to subagent routing.
 * @param session - Attached or live Session whose origin is tested.
 * @returns whether subagent routing owns the Session identity.
 */
export function hasApiSessionSubagentOwner(session: Pick<Session, 'header'>): boolean {
  return session.header.origin === 'subagent'
}

/**
 * Build the stable caller-facing subagent ownership rejection.
 * @param sessionId - Session identity owned by subagent routing.
 * @returns a stable Session-domain failure.
 */
export function apiSessionSubagentOwnershipError(sessionId: SessionId): ApiSessionAgentError {
  return new RemoteError(
    'session/agent-busy',
    `session "${sessionId}" is owned by subagent routing`,
    { reason: 'use subagent delivery for this child session' },
  )
}

/** Owns every operation that may create, resume, or configure a Web Agent. */
export class ApiSessionAgentController {
  private firstPrompts!: ProjectionHandle<FirstPromptState>
  private readonly owned = new WeakSet<Agent>()
  private readonly executing = new AsyncLocalStorage<readonly { id?: SessionId; image: boolean }[]>()
  private readonly resumes = new Map<SessionId, Promise<Agent>>()
  private readonly claims = new Map<SessionId, Promise<void>>()
  private readonly imageAdmissionChains = new WeakMap<Agent, Promise<void>>()

  /** @param ctx - Host context carrying Agent, model, persistence, and Typert services. */
  constructor(private readonly ctx: Context) {}

  /** Configure Session and Agent lookups for Typert. */
  initialize(): void {
    const ctx = this.ctx
    ctx.typert.lookups.configure('agent', async (sessionId: SessionId) => {
      const found = await this.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent
    })
    ctx.typert.lookups.configure('session', async (sessionId: SessionId) => {
      const found = await this.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent.session
    })
    ctx.typert.contexts.configureHost('agent', async (sessionId: SessionId) => {
      const found = await this.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent.ctx
    })
  }

  /**
   * Register the Host-only first-input projection.
   * @returns when the Host can distinguish first-input receipts from later prompts.
   */
  async initializeFirstPrompts(): Promise<void> {
    this.firstPrompts = await this.ctx.sessionProjections.register(firstPromptProjection)
  }

  /**
   * Resolve or resume one ordinary Session, deduplicating concurrent resumes.
   * @param sessionId - ordinary Session identity.
   * @returns the live Agent or a stable Session-domain failure.
   */
  async resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.resolve(sessionId)
  }

  /**
   * Resolve one ordinary Session from an already-retained exact observation.
   * @param observation - Host-owned observation whose preparation stays pinned through setup.
   * @returns the live Agent or a stable Session-domain failure.
   */
  async resolveObservedAgent(observation: SessionObservation): Promise<ApiSessionAgentResult> {
    return this.resolve(observation.header.id, observation)
  }

  private async resolve(
    sessionId: SessionId,
    observation?: SessionObservation,
  ): Promise<ApiSessionAgentResult> {
    const live = this.liveAgent(sessionId)
    if (live !== undefined) return live
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined && hasApiSessionSubagentOwner(attached)) {
      return { error: apiSessionSubagentOwnershipError(sessionId) }
    }
    let resume = this.resumes.get(sessionId)
    if (this.blocksNestedWait(sessionId, resume !== undefined || this.claims.has(sessionId))) {
      return { error: this.reentrant(sessionId) }
    }
    if (resume === undefined) {
      resume = this.inOrder(sessionId, async () => {
        const published = this.ctx.agents.get(sessionId)
        if (published !== undefined) return published
        return this.resume(sessionId, observation)
      }).finally(() => { this.resumes.delete(sessionId) })
      this.resumes.set(sessionId, resume)
    }
    try {
      const agent = await resume
      // A shared resume can publish an identity that subagent routing adopts
      // before every waiter observes it; apply the live ownership policy again.
      const published = this.liveAgent(sessionId)
      return published ?? { agent }
    } catch (error: unknown) {
      if (error instanceof ApiSessionNotFound) {
        return { error: new RemoteError('session/not-found', error.message, { sessionId }) }
      }
      if (error instanceof ApiSessionSubagentOwnership) {
        return { error: apiSessionSubagentOwnershipError(error.sessionId) }
      }
      const raced = this.liveAgent(sessionId)
      if (raced !== undefined) return raced
      const racedSession = this.ctx.sessions.get(sessionId)
      if (racedSession !== undefined && hasApiSessionSubagentOwner(racedSession)) {
        return { error: apiSessionSubagentOwnershipError(sessionId) }
      }
      if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
        return { error: new RemoteError('session/writer-held', error.message, { sessionId }) }
      }
      return {
        error: new RemoteError(
          'gateway/internal',
          `resume failed for session "${sessionId}": ${String(error)}`,
          {},
        ),
      }
    }
  }

  /**
   * Create a Session for a new conversation, reusing the named blank Session
   * while it is still reusable. A reused Session runs the requested preset, or
   * the configured default when the request names none; the preset it recorded
   * is not resolved, and a change is logged as `agent-preset/selected` before
   * the Agent is published. A named Session that has started a turn, fails the
   * caller's placement rule, or is written by another owner stays unchanged,
   * and a new Session is created instead. Callers hold `inOrder` for named
   * identities through Workspace attachment. Requests check the named
   * Session's directory and ownership before resolving the preset.
   * @param request - optional Session to reuse, directory, preset, and placement rule.
   * @returns the reused or created Session and the preset it ran when this request finished.
   * @throws ApiSessionCwdConflict when the named Session belongs to another directory.
   * @throws ApiSessionSubagentOwnership when subagent routing owns the named Session.
   * @throws RemoteError `agent-preset/no-default` when a preset is required but none was selected or configured,
   * or `agent-preset/not-found` or `agent-preset/invalid` for an unavailable preset.
   * @throws ApiSessionPresetConflict when no roster is composed and the request names a preset for a reused Session.
   */
  async createSession(request: ApiSessionCreateRequest): Promise<ApiSessionCreated> {
    const named = request.sessionId
    if (named === undefined) {
      const selection = await request.validateInitialModel?.()
      const composition = await this.composeAgent(request.agentPreset)
      request.beforeMutation?.()
      return this.created(await this.createMinted(request.cwd, composition, selection))
    }
    return this.created(await this.claim(named, request, await request.validateInitialModel?.()))
  }

  /**
   * Serialize the entire first submission with named creates and cold activations.
   * @param request - trusted Host reservation and initial input.
   * @param hooks - call-local authorization and setup, omitted for ordinary Host policy.
   * @param commands - the controller's existing model, Workspace and prompt operations.
   * @returns a confirmed new or replayed receipt without transferring Agent ownership.
   */
  async admitFirstPrompt(
    request: SessionFirstPromptRequest, hooks: SessionFirstPromptHooks, commands: SessionCommandController,
  ): Promise<SessionFirstPromptValue> {
    const { sessionId, workspaceId, initialModelSelection, agentPreset } = request
    return this.inOrder(sessionId, async () => {
      await hooks.authorize?.()
      const workspace = commands.requireWorkspace(workspaceId)
      const cwd = await this.canonical(workspace.path)
      const preset = agentPreset ?? this.ctx.get('agentPresets')?.defaultId
      const admission = new FirstPromptAdmission(this.ctx, this.firstPrompts, request, hooks, workspace, cwd, preset)
      const status = await admission.inspect()
      if (status === 'replay') {
        await hooks.authorize?.()
        admission.checkWorkspace(true)
        return { sessionId, accepted: true, replayed: true }
      }
      const selection = await commands.validateModelSelection(initialModelSelection)
      const composition = await this.composeAgent(preset)
      if (composition.agentPreset !== preset) admission.conflict()
      await hooks.authorize?.()
      admission.checkWorkspace(false)
      const agent = await this.firstPromptAgent(admission, composition, selection, status)
      await hooks.authorize?.()
      admission.checkBlank(agent, false)
      if (!workspace.sessionIds.includes(sessionId)) await commands.attachSession(workspace, sessionId)
      admission.checkBlank(agent, true)
      await commands.submitFirstPrompt(agent, admission)
      await admission.flush(agent.session)
      return { sessionId, accepted: true, replayed: false }
    })
  }

  private async firstPromptAgent(
    admission: FirstPromptAdmission, composition: ApiSessionComposition, selection: ModelSelection, status: 'new' | 'blank',
  ): Promise<Agent> {
    const { sessionId } = admission.request
    const live = this.ctx.agents.get(sessionId)
    if (live !== undefined) {
      if (status === 'new' || !this.owned.has(live)) admission.conflict()
      admission.checkBlank(live, false)
      await admission.flush(live.session)
      return live
    }
    const setup = firstPromptSetup(composition, admission)
    try {
      if (status === 'new') return await this.createAgent(sessionId, admission.cwd, { ...composition, setup }, selection)
      // Check the acquired writer before restore can announce a Session or append a resume marker.
      const storage = this.ctx.get('sessionData')
      if (!storage) throw new RemoteError('gateway/internal', 'Session data service is unavailable.', {})
      const abort = new AbortController()
      const detach = this.ctx.effect(() => () => { abort.abort() })
      try {
        const data = await storage.open(sessionId, { mode: 'write', signal: abort.signal })
        let transferred = false
        try {
          admission.checkWorkspace(false)
          if (admission.inspectData(data).requestId !== null) admission.conflict()
          const options = { mode: 'restore', agentOptions: this.agentOptions(), setup } as const
          const agents = this.ctx.agents
          transferred = true
          return this.remember((await agents.createFromData(data, options)).agent)
        } finally {
          if (!transferred) await data.close()
        }
      } finally {
        await detach()
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
        throw new RemoteError('session/writer-held', error.message, { sessionId }, { cause: error })
      }
      throw error
    }
  }

  /**
   * Read the current Agent preset from the Session projection.
   * @param session - live Session whose projection state is available.
   * @returns the current preset, or undefined without a preset service or recorded selection.
   */
  presetForSession(session: Session): string | undefined {
    return this.ctx.get('agentPresets')?.presetForSession(session) ?? undefined
  }

  /**
   * Serialize image admission and model selection for one Agent.
   * @param agent - live Agent that owns the serialization chain.
   * @param operation - asynchronous operation admitted after prior work settles.
   * @returns the operation result or rejection.
   */
  async serializeImageAdmission<Value>(agent: Agent, operation: () => Promise<Value>): Promise<Value> {
    const previous = this.imageAdmissionChains.get(agent)
    if (this.blocksNestedWait(agent.id, previous !== undefined, true)) throw this.reentrant(agent.id)
    const result = (previous ?? Promise.resolve()).then(() => this.run(agent.id, true, operation))
    const settled = result.then(() => undefined, () => undefined)
    this.imageAdmissionChains.set(agent, settled)
    try {
      return await result
    } finally {
      if (this.imageAdmissionChains.get(agent) === settled) this.imageAdmissionChains.delete(agent)
    }
  }

  /**
   * Resolve the preset id and pre-publication Agent setup for a create or resume.
   * @param presetId - requested preset or the configured default when omitted.
   * @returns the resolved preset identity and Agent setup callback.
   */
  async composeAgent(presetId: string | undefined): Promise<ApiSessionComposition> {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) {
      return { setup: (agentCtx) => { installModelSelection(agentCtx) } }
    }
    const resolvedId = (await presets.resolve(presetId)).id
    return {
      agentPreset: resolvedId,
      setup: async (agentCtx) => {
        installModelSelection(agentCtx)
        await presets.mount(agentCtx, resolvedId)
      },
    }
  }

  private liveAgent(sessionId: SessionId): ApiSessionAgentResult | undefined {
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) return undefined
    return hasApiSessionSubagentOwner(agent.session)
      ? { error: apiSessionSubagentOwnershipError(sessionId) }
      : { agent }
  }

  private async resume(sessionId: SessionId, supplied?: SessionObservation): Promise<Agent> {
    if (supplied !== undefined) return this.resumeObserved(sessionId, supplied)
    try {
      using observation = await this.ctx.sessionQuery.observeSession(sessionId)
      return await this.resumeObserved(sessionId, observation)
    } catch (error: unknown) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new ApiSessionNotFound(`session "${sessionId}" not found`)
      }
      throw error
    }
  }

  private async resumeObserved(
    sessionId: SessionId,
    observation: SessionObservation,
  ): Promise<Agent> {
    if (observation.header.id !== sessionId || observation.header.cwd === undefined) {
      throw new ApiSessionNotFound(`session "${sessionId}" not found`)
    }
    if (hasApiSessionSubagentOwner({ header: observation.header })) {
      throw new ApiSessionSubagentOwnership(sessionId)
    }
    const composition = await this.composeAgent(this.presetForObservation(observation))
    const published = this.ctx.sessions.get(sessionId)
    if (published !== undefined && hasApiSessionSubagentOwner(published)) {
      throw new ApiSessionSubagentOwnership(sessionId)
    }
    return this.resumeAgent(sessionId, composition.setup)
  }

  private async resumeAgent(sessionId: SessionId, setup: AgentSetup): Promise<Agent> {
    return this.remember((await this.ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: this.agentOptions(),
      setup,
    })).agent)
  }

  private remember(agent: Agent): Agent {
    this.owned.add(agent)
    return agent
  }

  // Independent admission chains cannot see each other's ancestors. A nested operation may
  // acquire a free identity, but must not queue behind a different identity while holding one.
  private blocksNestedWait(id: SessionId, occupied: boolean, imageOnly = false): boolean {
    return this.executing.getStore()?.some((scope) => {
      if (scope.id === undefined) return false
      if (scope.id !== id) return occupied
      return !imageOnly || scope.image
    }) === true
  }

  private reentrant(sessionId: SessionId): RemoteError<'session/agent-busy'> {
    return new RemoteError('session/agent-busy', `nested admission cannot wait for session "${sessionId}"`, {
      reason: 'REENTRANT_SESSION_ADMISSION',
    })
  }

  private async run<Value>(id: SessionId, image: boolean, operation: () => Promise<Value>): Promise<Value> {
    // Descendant tasks can outlive admission. Retain no operation, Agent or Session in their async context.
    const scope: { id?: SessionId; image: boolean } = { id, image }
    try {
      return await this.executing.run([...(this.executing.getStore() ?? []), scope], operation)
    } finally {
      delete scope.id
    }
  }

  /**
   * Serialize operations that can acquire the same Session writer.
   * @param sessionId - exact Session identity shared by activation, creation, and initial submission.
   * @param operation - work to run once earlier claims settle, including Workspace attachment.
   * @returns the operation's result, rejecting nested waits on occupied identities.
   */
  async inOrder<Value>(sessionId: SessionId, operation: () => Promise<Value>): Promise<Value> {
    const previous = this.claims.get(sessionId)
    if (this.blocksNestedWait(sessionId, previous !== undefined)) throw this.reentrant(sessionId)
    const result = (previous ?? Promise.resolve()).then(() => this.run(sessionId, false, operation))
    const settled = result.then(() => undefined, () => undefined)
    this.claims.set(sessionId, settled)
    try {
      return await result
    } finally {
      if (this.claims.get(sessionId) === settled) this.claims.delete(sessionId)
    }
  }

  /** @returns the reused Session, a new Session under `sessionId` when none is stored, or a new Session under a minted identity. */
  private async claim(
    sessionId: SessionId,
    request: ApiSessionCreateRequest,
    selection: ModelSelection | undefined,
  ): Promise<Agent> {
    if (request.preserveBlank) return this.reopenBlank(sessionId, request)
    const attached = this.ctx.sessions.get(sessionId)
    const live = this.ctx.agents.get(sessionId)
    if (attached !== undefined && hasApiSessionSubagentOwner(attached)) {
      throw new ApiSessionSubagentOwnership(sessionId)
    }
    if (live !== undefined) {
      if (!await this.namesDirectory(live.session.header.cwd, request.cwd)) {
        throw new ApiSessionCwdConflict(live.id, request.cwd, live.session.header.cwd)
      }
      const composition = await this.composeAgent(request.agentPreset)
      const reused = selection === undefined
        ? await this.reuseLive(live, request, composition)
        : await this.serializeImageAdmission(live, async () => {
          if (!request.reusable(live.id) || !this.isBlank(live.session)) return undefined
          if (request.requireExactId) this.assertInitialModelCompatible(live.session, selection)
          const reused = await this.reuseLive(live, request, composition)
          if (reused === undefined || !request.reusable(live.id) || !this.isBlank(live.session)) return undefined
          if (request.requireExactId) this.assertInitialModelCompatible(live.session, selection)
          live.model.select(selection)
          return live
        })
      return reused ?? this.substitute(sessionId, request, composition, selection)
    }
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId)
    } catch (error: unknown) {
      if (!(error instanceof SessionQueryError) || error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      return this.createAgent(sessionId, request.cwd, await this.composeAgent(request.agentPreset), selection)
    }
    let reusable: boolean
    {
      using observed = observation
      if (hasApiSessionSubagentOwner({ header: observed.header })) {
        throw new ApiSessionSubagentOwnership(sessionId)
      }
      if (!await this.namesDirectory(observed.header.cwd, request.cwd)) {
        throw new ApiSessionCwdConflict(sessionId, request.cwd, observed.header.cwd)
      }
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      reusable = request.reusable(sessionId) && !observed.events.some(event => event.type === 'turn/start')
    }
    const composition = await this.composeAgent(request.agentPreset)
    if (!reusable) return this.substitute(sessionId, request, composition, selection)
    this.assertPresetApplicable(sessionId, request.agentPreset)
    try {
      return await this.resumeAgent(sessionId, this.reuseSetup(composition, request, selection))
    } catch (error: unknown) {
      if (error instanceof ApiSessionStartedSinceObserved) return this.substitute(sessionId, request, composition, selection)
      if (!(error instanceof Error) || error.name !== 'SessionAlreadyOwnedError') throw error
      // Another resume in this process may hold the writer for the Agent it published.
      return this.ctx.agents.get(sessionId) === undefined
        ? this.substitute(sessionId, request, composition, selection)
        : this.claim(sessionId, request, selection)
    }
  }

  private async reopenBlank(sessionId: SessionId, request: ApiSessionCreateRequest): Promise<Agent> {
    const reject = (): never => {
      throw new RemoteError('session/reuse-conflict', `session "${sessionId}" is no longer a reusable blank`, { sessionId })
    }
    const check = (header: SessionHeader, events: readonly SessionEvent[], preset: string | undefined): void => {
      if (!request.reusable(sessionId) || header.origin !== undefined || header.parentSession !== undefined
        || header.isSeeded || (request.agentPreset !== undefined && request.agentPreset !== preset)
        || events.some(event => event.type === 'turn/start' || event.type === 'user/message'
          || (event.type === 'agent/inbox/spliced' && event.data.inserted.length > 0))) reject()
    }
    const checkLive = (session: Session): void => {
      // oxlint-disable-next-line typescript/no-deprecated -- Confirm the exact writer before reuse, even after an input left the inbox.
      check(session.header, session.snapshotEvents(), this.presetForSession(session))
    }
    if (!request.reusable(sessionId)) return reject()
    const existing = this.ctx.agents.get(sessionId)
    if (existing !== undefined) {
      if (!await this.namesDirectory(existing.session.header.cwd, request.cwd)
        || this.ctx.agents.get(sessionId) !== existing) return reject()
      request.beforeMutation?.()
      checkLive(existing.session)
      return existing
    }
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId)
    } catch (error: unknown) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return reject()
      throw error
    }
    using observed = observation
    if (!await this.namesDirectory(observed.header.cwd, request.cwd)) return reject()
    const preset = this.presetForObservation(observed)
    // oxlint-disable-next-line typescript/no-deprecated -- Check the observed log again under the writer before publishing.
    check(observed.header, observed.events, preset)
    const composition = await this.composeAgent(preset)
    request.beforeMutation?.()
    return await this.resumeAgent(sessionId, async (ctx, agent) => {
      const prepared = await composition.setup(ctx, agent)
      return { commit: () => {
        request.beforeMutation?.()
        checkLive(agent.session)
        if (this.presetForSession(agent.session) !== preset) reject()
        prepared?.commit()
      } }
    })
  }

  /** @returns the live blank Session under the requested preset, or undefined when it cannot be reused. */
  private async reuseLive(
    live: Agent,
    request: ApiSessionCreateRequest,
    composition: ApiSessionComposition,
  ): Promise<Agent | undefined> {
    if (!request.reusable(live.id) || !this.isBlank(live.session)) return undefined
    this.assertPresetApplicable(live.id, request.agentPreset)
    const current = this.presetForSession(live.session)
    const presets = this.ctx.get('agentPresets')
    const target = composition.agentPreset
    if (presets === undefined || target === undefined || target === current) return live
    try {
      await presets.select(live, target)
    } catch (error: unknown) {
      if (remoteErrorOf(error)?.code !== 'agent-preset/locked') throw error
      return undefined
    }
    return live
  }

  /** Recheck reuse under the acquired writer and record choices before Agent publication. */
  private reuseSetup(
    composition: ApiSessionComposition,
    request: ApiSessionCreateRequest,
    selection: ModelSelection | undefined,
  ): AgentSetup {
    return async (agentCtx, agent) => {
      if (!this.isBlank(agent.session)) throw new ApiSessionStartedSinceObserved()
      const commit = await composition.setup(agentCtx, agent)
      return { commit: () => {
        if (selection !== undefined) {
          if (!request.reusable(agent.id)) throw new ApiSessionStartedSinceObserved()
          if (request.requireExactId) this.assertInitialModelCompatible(agent.session, selection)
        }
        commit?.commit()
        const target = composition.agentPreset
        if (target !== undefined && this.presetForSession(agent.session) !== target) {
          agent.session.append('agent-preset/selected', { agentPreset: target })
        }
        if (selection !== undefined) agent.model.select(selection)
      } }
    }
  }

  private assertInitialModelCompatible(session: Session, requested: ModelSelection): void {
    const snapshot = this.ctx.sessionProjections.getProjections(session, ['modelSelection'])
    if ('error' in snapshot) throw snapshot.error
    const recorded = snapshot.values.modelSelection?.next
    if (recorded != null && (recorded.provider !== requested.provider || recorded.model !== requested.model
      || recorded.reasoningEffort !== requested.reasoningEffort)) {
      throw new RemoteError('session/reuse-conflict', `session "${session.id}" already records a different model selection`, {
        sessionId: session.id,
      })
    }
  }

  private substitute(
    sessionId: SessionId,
    request: ApiSessionCreateRequest,
    composition: ApiSessionComposition,
    selection: ModelSelection | undefined,
  ): Promise<Agent> {
    if (request.requireExactId) {
      throw new RemoteError('session/reuse-conflict', `session "${sessionId}" is unavailable for reuse`, { sessionId })
    }
    return this.createMinted(request.cwd, composition, selection)
  }

  /** Whether no turn has started or is running. */
  private isBlank(session: Session): boolean {
    const boundary = this.ctx.agents.turnBoundaryOf(session)
    return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
  }

  /** Without a roster, reuse cannot apply a named preset. */
  private assertPresetApplicable(sessionId: SessionId, requested: string | undefined): void {
    if (requested === undefined || this.ctx.get('agentPresets') !== undefined) return
    throw new ApiSessionPresetConflict(sessionId, requested)
  }

  private created(agent: Agent): ApiSessionCreated {
    return { agent, agentPreset: this.presetForSession(agent.session) }
  }

  private createMinted(
    cwd: string, composition: ApiSessionComposition, selection: ModelSelection | undefined,
  ): Promise<Agent> {
    return this.createAgent(brandString<SessionId>(`session-${randomUUID()}`), cwd, composition, selection)
  }

  private async createAgent(
    sessionId: SessionId, cwd: string, composition: ApiSessionComposition, selection: ModelSelection | undefined,
  ): Promise<Agent> {
    try {
      await mkdir(cwd, { recursive: true })
    } catch (error: unknown) {
      throw new Error(`failed to ensure project directory "${cwd}": ${String(error)}`, { cause: error })
    }
    return this.remember((await this.ctx.agents.create({
      sessionId,
      agentOptions: this.agentOptions(),
      // Seed events are stored before Session entry and visible to Session-created observers.
      ...selection === undefined ? {} : {
        seed: [{ type: 'model/selection', seq: SessionSeq(0), time: Date.now(), data: selection }],
      },
      meta: {
        cwd: await this.canonical(cwd),
        ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
      },
      setup: composition.setup,
    })).agent)
  }

  /** The canonical spelling of a project directory, which new headers record; see SessionHeader.cwd. */
  private async canonical(cwd: string): Promise<string> {
    const fs = this.ctx.get('fs')
    return fs === undefined ? cwd : fs.processPath(await fs.resolve(cwd))
  }

  /**
   * Whether a request names the directory a Session header records: by the recorded spelling, or by a
   * spelling such as a symlink whose canonical form the header records.
   */
  private async namesDirectory(recorded: string | undefined, requested: string): Promise<boolean> {
    return recorded === requested || (recorded !== undefined && recorded === await this.canonical(requested))
  }

  private agentOptions(): AgentOptions {
    const defaults = this.ctx.agentDefaultModel
    // A Session that records no selection or request follows default changes.
    return {
      get provider() { return defaults.currentSelection().provider },
      get model() { return defaults.currentSelection().model },
      get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
    }
  }

  /**
   * Read the current Agent preset from an all-projections observation.
   * @param observation - exact Session observation carrying its projection snapshot.
   * @returns the current preset, or undefined when the capability is absent.
   */
  presetForObservation(observation: SessionObservation): string | undefined {
    if (observation.projections === undefined) {
      throw new Error('api-session: Agent activation requires a projected Session observation')
    }
    return observation.projections.values.agentPreset ?? undefined
  }
}
