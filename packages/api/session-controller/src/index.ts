/** Session Remote owner: cold reads, explicit Agent commands, and live control state. */

import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentError } from '@deepseek-ai/dsh-attachment'
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { errorChain, type MessageSource } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import type { StagedAttachment } from '@deepseek-ai/dsh-client-file-upload/types'
import { SessionSeq, type Session, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { Remote, RemoteError, TypertRemoteService, principalOf, type PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import {
  ApiSessionAgentController,
  type ApiSessionAgentResult,
} from './agent.ts'
import { SessionCommandController, hasPromptContent } from './commands.ts'
import { BlankAllocation } from './blank-allocation.ts'
import { ModelPreferences } from './model-preferences.ts'
import { SharedDraftStore } from './shared-drafts/index.ts'
import { draftStash, type StashTarget } from './shared-drafts/stash.ts'
import type { SessionFirstPromptHooks, SessionFirstPromptRequest, SessionFirstPromptValue } from './first-prompt.ts'
import { resolveSessionResource } from './session-resource.ts'
import { SessionControlController } from './control.ts'
import { HistoryController } from './history/controller.ts'
import { StateController } from './state/controller.ts'
import { MAX_HISTORY_OPENING_WAIT_MS, WebController } from './web/controller.ts'
import { ApiSessionList } from './list.ts'
import { SessionSkillCatalog } from './skill-catalog.ts'
import { SessionMediaReferences } from './media-references.ts'
import { ArchivedSessionGate } from './archived-session-gate.ts'
import { DEFAULT_HISTORY_CACHE_BUDGET, MAX_HISTORY_CACHE_MIB } from './history-cache-budget.ts'
import type { DesktopHistoryScope } from './desktop-history-cache.ts'
import type {
  DesktopHistoryVersionRange, HistoryChunkRequest,
  DesktopHistoryVersionReceipt,
  ModelSelection,
  ModelConfiguration, ModelPreferenceRequest, ModelPreferenceValue, ResetModelPreferenceRequest,
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionControlFrame,
  SessionCreateRequest,
  SessionCreateValue,
  SessionCreateWithInitialModelRequest,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionHistoryRoute,
  SessionForkRequest,
  SessionForkValue,
  SessionListRequest,
  SessionListValue,
  SessionLocalBlankRequest,
  SessionAllocateBlankRequest, SessionAllocateBlankValue,
  SessionDraftRequest, SessionWriteDraftRequest, SessionDraftValue,
  SessionDraftListRequest, SessionDraftListValue, SessionDraftBlobRequest, SessionDraftBlobValue,
  DraftStashRequest, DraftStashValue,
  SessionEventsPage, SessionPageRequest, SessionEventFrame, SessionObserveEventRequest,
  SessionProjectionFrame, SessionStateRequest, SessionState, SessionWaitRequest, SessionWaitValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSearchRequest,
  SessionSearchValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionProjectionsRequest,
  SessionProjectionsValue,
  SessionUpdateQueueAdvancedRequest,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
} from './types.ts'

export type * from './types.ts'
export type { SessionFirstPromptHooks, SessionFirstPromptRequest, SessionFirstPromptValue } from './first-prompt.ts'
export { ApiSessionNotFound } from './agent.ts'
export { SessionSkillCatalog } from './skill-catalog.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Session business API and Remote namespace owner. */
    sessionController: SessionController
  }
}

/** Session Controller deployment policy. */
export interface Config {
  /** Per-route defaults for interactive Sessions. */
  readonly modelDefaults?: readonly ModelConfiguration[]
  /** Defaults to shared-drafts under the Host home when available. An empty string disables storage. */
  readonly draftDirectory?: string
  /** Moved to the `workspace-files` plugin; a value here fails configuration loading. */
  readonly nativeOpen?: never
  /** Positive integral milliseconds of list work before yielding between complete rows. */
  readonly listWorkSliceMs?: number
  /** Milliseconds to wait for a live version when opening partial history. Zero skips the wait. */
  readonly historyOpeningWaitMs?: number
  /** Maximum estimated inactive history and position weight per Session, in MiB. */
  readonly historyCacheSessionMiB?: number | Volatile<number>
  /** Maximum combined estimated inactive history and position weight per page, in MiB. */
  readonly historyCachePageMiB?: number | Volatile<number>
}

const fixedPolicy = {
  modelDefaults: z.array(z.object({
    provider: z.string().required(), model: z.string().required(), reasoningEffort: z.string(),
    speed: z.string(), contextWindow: z.natural().min(1),
  })),
  draftDirectory: z.string(),
  nativeOpen: z.never().description('Moved to the workspace-files plugin configuration.'),
  listWorkSliceMs: z.natural().min(1).default(16),
  historyOpeningWaitMs: z.natural().max(MAX_HISTORY_OPENING_WAIT_MS).default(MAX_HISTORY_OPENING_WAIT_MS),
}
const resolveFixedPolicy = z.object(fixedPolicy)

function promptTimeZone(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const zone = canonicalClientTimeZone(value)
  if (zone === undefined) {
    throw new RemoteError('session/invalid-time-zone', 'clientTimeZone must be UTC or a valid IANA Area/Location name', { value })
  }
  return zone
}

/** Host service backing the generated `ctx.remote.session` namespace. */
export class SessionController extends TypertRemoteService {
  static inject = [
    'agentDefaultModel',
    'agents',
    'attachments',
    'fileUploads',
    'llm',
    'remoteAccess',
    'sessions',
    'sessionProjections',
    'sessionQuery',
    'typert',
    'typertGateway',
    'workspaceRegistry',
  ]

  static Config = z.object({
    ...fixedPolicy,
    historyCacheSessionMiB: z.number().step(1).min(1).max(MAX_HISTORY_CACHE_MIB)
      .default(DEFAULT_HISTORY_CACHE_BUDGET.historyCacheSessionMiB).volatile()
      .description('Estimated inactive history and reading positions per Session, in MiB.'),
    historyCachePageMiB: z.number().step(1).min(1).max(MAX_HISTORY_CACHE_MIB)
      .default(DEFAULT_HISTORY_CACHE_BUDGET.historyCachePageMiB).volatile()
      .description('Combined estimated inactive history and reading positions per page, in MiB.'),
  })

  /** This Host can extend a follow opening's history window within the protocol budget. */
  readonly supportsHistoryWindowStart: true = true

  /** Verified browser reads retain the ordinary message and Turn pagination policy. */
  readonly supportsBrowserHistoryVersion: true = true

  /** This Host enforces an exact-turn precondition for opted-in `session/prompt` steering. */
  readonly supportsExpectedPromptTurn: true = true

  /**
   * Enable process-local history receipts on the private Desktop Host.
   * @param peer Authenticated browser peer of this Desktop Host.
   * @param revoked Sends a Session revocation to Desktop Main.
   * @returns The current receipt lookup for Desktop Main's private control channel.
   */
  registerDesktopHistory(peer: PeerScope, revoked: (id: SessionId) => void):
  (id: SessionId, range?: DesktopHistoryVersionRange, knownHistoryVersion?: string) => Promise<DesktopHistoryVersionReceipt | undefined> {
    return this.historyController.registerDesktopHistory(peer, revoked)
  }

  /** Private Desktop Host callback for rewind notifications validated by its relay client. */
  private remoteHistoryRevoked: ((id: SessionId, scope: DesktopHistoryScope) => void) | undefined

  /**
   * Register the Desktop callback for invalidated remote history.
   * @param revoked - discard the named Session in the affected relay scope.
   */
  registerDesktopRelayHistory(revoked: (id: SessionId, scope: DesktopHistoryScope) => void): void {
    this.remoteHistoryRevoked = revoked
  }

  private desktopRelayPageReader: ((id: SessionId, scope: DesktopHistoryScope,
    throughSeq: number, beforeSeq: number, signal: AbortSignal, ifVersion?: string,
    historyChunk?: HistoryChunkRequest) => Promise<unknown>) | undefined

  /**
   * Register the reader for older Desktop history pages.
   * @param reader - fetch a page under the specified relay grant.
   * @returns A disposer that removes only this reader.
   */
  registerDesktopRelayPageReader(reader: NonNullable<SessionController['desktopRelayPageReader']>): () => void {
    this.desktopRelayPageReader = reader
    return () => { if (this.desktopRelayPageReader === reader) this.desktopRelayPageReader = undefined }
  }

  /**
   * Request a page from the registered Desktop relay reader.
   * @param id - Session to read.
   * @param scope - relay server and cache authorization.
   * @param throughSeq - inclusive journal cut.
   * @param beforeSeq - exclusive upper bound of the page.
   * @param signal - cancels the read.
   * @param ifVersion - expected history version, when known.
   * @param historyChunk - optional byte position within a versioned physical page.
   * @returns The reader response, or undefined when no reader is registered.
   */
  readDesktopRelayPage(
    id: SessionId, scope: DesktopHistoryScope, throughSeq: number, beforeSeq: number, signal: AbortSignal, ifVersion?: string,
    historyChunk?: HistoryChunkRequest,
  ): Promise<unknown> {
    return this.desktopRelayPageReader?.(id, scope, throughSeq, beforeSeq, signal, ifVersion,
      ...historyChunk === undefined ? [] : [historyChunk]) ?? Promise.resolve(undefined)
  }

  /**
   * Notify Desktop that a relay invalidated cached history.
   * @param id - affected Session.
   * @param scope - affected relay server and cache authorization.
   */
  invalidateDesktopRelayHistory(id: SessionId, scope: DesktopHistoryScope): void {
    this.remoteHistoryRevoked?.(id, scope)
  }

  /**
   * Read a page after any required Session promotion.
   * @param request - addressed history page and version conditions.
   * @param signal - cancels promotion waiting and the page read.
   * @param authorized - rechecks access on the serving relay.
   * @returns The attested page or undefined when the request cannot be served.
   */
  readRelayHistoryPage(
    request: SessionPageRequest, signal: AbortSignal, authorized: () => boolean,
  ): ReturnType<HistoryController['relayEvents']> {
    return this.readRelayPageAfterPromotion(request, signal, authorized)
  }

  private async readRelayPageAfterPromotion(
    request: SessionPageRequest, signal: AbortSignal, authorized: () => boolean,
  ): ReturnType<HistoryController['relayEvents']> {
    signal.throwIfAborted()
    if (!authorized() || request.address.kind !== 'session' || request.remoteHistoryPageVersion !== 4) return undefined
    const promotion = this.promotions.get(request.address.sessionId)
    if (request.ifRemoteHistoryVersion === undefined && promotion !== undefined
      && this.ctx.sessions.get(request.address.sessionId) === undefined) {
      const aborted = Promise.withResolvers<undefined>()
      const cancel = () => { aborted.resolve(undefined) }
      signal.addEventListener('abort', cancel, { once: true })
      try { await Promise.race([promotion, aborted.promise]) } finally { signal.removeEventListener('abort', cancel) }
    }
    return this.historyController.relayEvents(request, signal, authorized)
  }

  /**
   * Open a follow stream for the serving relay.
   * @param request - addressed Session and opening options.
   * @param signal - cancels the stream.
   * @param authorized - rechecks access on the serving relay.
   * @returns The opening and subsequent history frames.
   */
  followRelayHistory(request: SessionFollowRequest, signal: AbortSignal, authorized: () => boolean): AsyncIterable<SessionFollowFrame> {
    return this.webController.follow(request, signal, undefined, authorized)
  }

  /**
   * Check a relay page immediately before publication.
   * @param id - Session whose journal supplied the page.
   * @param version - version attested by the page.
   * @returns Whether the version is still current.
   */
  isCurrentRelayHistoryVersion(id: SessionId, version: string): boolean {
    return this.historyController.isCurrentHistoryVersion(id, version)
  }

  /** This Host supports queue transfer and compatible atomic moves. */
  readonly queueActionsVersion: NonNullable<SessionHistoryRoute['queueActionsVersion']> = 2

  private historyController!: HistoryController
  private stateController!: StateController
  private webController!: WebController

  private agents!: ApiSessionAgentController
  private commands!: SessionCommandController
  private allocation!: BlankAllocation
  private readonly preferences: ModelPreferences
  private readonly presets = new WeakMap<Session, string>()
  private readonly switching = new WeakMap<Session, Promise<void>>()
  private readonly draftDirectory: string | undefined
  private readonly watchedDrafts = new Map<string, { store: SharedDraftStore; readers: number }>()
  private readonly draftSettings = new Map<string, Promise<void>>()
  private readonly copiedImages = new WeakMap<StagedAttachment, string>()
  private readonly interactiveSessions = new WeakSet<Session>()
  private controlState!: SessionControlController
  private listState!: ApiSessionList
  private readonly listWorkSliceMs: number
  private readonly historyOpeningWaitMs: number
  private readonly promotions = new Map<SessionId, Promise<void>>()

  /**
   * @param ctx - Host context containing the Session capability assembly.
   * @param config - Loader-validated policy or raw configuration from a direct caller.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'sessionController', { namespace: 'session' })
    const { modelDefaults, ...fixed } = config
    const policy = resolveFixedPolicy(fixed)
    this.preferences = new ModelPreferences(ctx, modelDefaults ?? [])
    // A profile that only customizes history budgets replaces the entire bundle config.
    // Resolve once per Host and never infer a home for standalone controllers.
    this.draftDirectory = config.draftDirectory === undefined ? ctx.get('dshHomePath')?.('shared-drafts') : policy.draftDirectory
    this.listWorkSliceMs = policy.listWorkSliceMs
    this.historyOpeningWaitMs = policy.historyOpeningWaitMs
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.typert.resources.register('session', { resolve: resolveSessionResource })
    this.agents = new ApiSessionAgentController(ctx)
    this.agents.initialize()
    this.commands = new SessionCommandController(ctx, this.agents, process.cwd(), this.preferences)
    this.allocation = new BlankAllocation(ctx, this.commands)
    ctx.effect(() => ctx.fileUploads.registerAgentResolver(async (sessionId) => {
      const result = await this.agents.resolveAgent(sessionId)
      if ('error' in result) throw result.error
      return result.agent
    }), 'session-controller: file-upload Agent resolver')
    this.controlState = new SessionControlController(ctx)
    // Registered before history so reverse-order teardown closes every
    // follower before waiting for already-admitted promotions.
    ctx.effect(() => async () => {
      await Promise.allSettled(this.promotions.values())
    }, 'session-controller.promotions')
    // Assistant-stream observation must be live before the list read yields: an Agent's
    // opening frame arriving during that await would otherwise have no listener.
    this.historyController = new HistoryController(ctx)
    this.stateController = new StateController(ctx, this.historyController)
    this.webController = new WebController(ctx, this.historyController, observation => this.promote(observation), this.historyOpeningWaitMs)
    this.listState = new ApiSessionList(ctx, this.listWorkSliceMs)
    await Promise.all([this.agents.initializeFirstPrompts(), this.commands.initialize()])
    ctx.fiber.assertActive()
    await this.listState.initialize()
    ctx.fiber.assertActive()
    ctx.plugin(SessionMediaReferences)
    ctx.plugin(SessionSkillCatalog)
    // An archived Session, or a subagent descendant of one, runs no model step
    // until it is restored; what it still runs is stopped by the owners that
    // answer the Workspace registry's archive-admission events.
    ctx.plugin(ArchivedSessionGate)

    ctx.on('session/created', (session) => {
      ctx.emit('api-session/added', this.listState.summaryFor(session))
    })
    ctx.on('session/disposed', (session) => {
      ctx.emit('api-session/removed', session.id)
    })
    const publishAgentAvailability = ({ agent }: { agent: Agent }): undefined => {
      if (ctx.sessions.get(agent.id) === agent.session) {
        ctx.emit('api-session/added', this.listState.summaryFor(agent.session))
      }
    }
    ctx.on('agent/created', publishAgentAvailability)
    ctx.on('agent/created', ({ agent, source }) => {
      const preset = this.agents.presetForSession(agent.session)
      if (preset !== undefined) this.presets.set(agent.session, preset)
      // A read-only draft snapshot may precede acquisition of the resumed Session writer.
      if (source === 'resume' && this.draftDirectory && agent.session.header.origin !== 'subagent'
        && agent.session.header.origin !== 'side') this.interactiveSessions.add(agent.session)
    })
    ctx.on('agent/disposed', publishAgentAvailability)
    ctx.on('agent/status', ({ agent, status }) => {
      ctx.emit('api-session/status', agent.id, status === 'running')
    })
    ctx.on('agent/error', ({ agent, error }) => {
      ctx.emit('api-session/error', agent.id, errorChain(error))
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'model/selection' || event.type === 'agent-preset/selected') {
        const agent = ctx.agents.get(session.id)
        if (agent && agent.session === session) {
          this.preferences.invalidate(agent)
          if (event.type === 'agent-preset/selected') {
            const previous = this.presets.get(session)
            this.presets.set(session, event.data.agentPreset)
            if (previous !== event.data.agentPreset && this.interactiveSessions.has(session)) {
              const pending = this.preferences.initialize(agent, () => { ctx.fiber.assertActive() }, previous)
              this.switching.set(session, pending)
              void pending.catch(() => { ctx.logger.warn('Could not apply preset model preferences') }).finally(() => {
                if (this.switching.get(session) === pending) this.switching.delete(session)
              })
            }
          }
        }
      }
      if (this.interactiveSessions.has(session)
        && ['model/selection', 'permission/preset', 'agent-preset/selected'].includes(event.type)) {
        void this.recordConfiguration(session)
      }
      if (event.type === 'turn/start' || (event.type === 'user/message' && event.data.source.kind === 'user')) {
        ctx.emit('api-session/activity', session.id, event.time)
      }
    })
  }

  /**
   * Request background activation through the existing Session Agent controller.
   * @param observation - owned lease disposed by the background task; callers retain their own lease separately.
   * @returns Completion of this Session's activation attempt. The caller must check for a live Session.
   */
  private promote(observation: SessionObservation): Promise<void> {
    const sessionId = observation.header.id
    const pending = this.promotions.get(sessionId)
    if (pending !== undefined) {
      observation[Symbol.dispose]()
      return pending
    }
    const task = (async () => {
      using ownedObservation = observation
      const result = await this.agents.resolveObservedAgent(ownedObservation)
      if ('error' in result) this.ctx.emit('api-session/error', sessionId, result.error.message)
    })().catch((error: unknown) => {
      this.ctx.logger.error(`session-controller: background activation for "${sessionId}" failed: ${errorChain(error)}`)
    })
    this.promotions.set(sessionId, task)
    void task.finally(() => { this.promotions.delete(sessionId) })
    return task
  }

  /**
   * Resolve or resume one ordinary Session for another Host API domain.
   * @param sessionId - Session identity whose Agent owns the operation.
   * @returns the live Agent or the stable Session-domain failure.
   */
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.agents.resolveAgent(sessionId)
  }

  /**
   * Read all visible Session rows without resuming an Agent.
   * @param _request - reserved empty list request.
   * @param signal - cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  @Remote('list')
  async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue> {
    return this.listVisible(signal)
  }

  /**
   * Read this Host's visible Session rows without waiting for Relay peers or resuming an Agent.
   * @param signal - cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  @Remote('localList')
  async localList(signal: AbortSignal): Promise<SessionListValue> {
    return this.listVisible(signal)
  }

  private async listVisible(signal: AbortSignal): Promise<SessionListValue> {
    const items = await this.listState.list(signal)
    return { items: items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })) }
  }

  /**
   * Search visible Session content without resuming an Agent. A non-owner
   * receives only the hits whose Session `allows()` admits; `hasMore`
   * describes the bounded result before that filtering.
   * @param request - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  @Remote('search')
  async search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    const result = await this.listState.search(request.query, signal)
    return { ...result, items: result.items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })) }
  }

  /**
   * Create one ordinary Session for a new conversation, reusing the named blank Session while it is reusable.
   * @param request - optional blank Session to reuse, location, Agent preset, and initial model.
   * @returns the created or reused Session identity and its preset when configured.
   */
  @Remote('create')
  async create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    const { workspaceId } = request
    if (!request.useModelPreferences || !workspaceId || request.sessionId !== undefined || request.initialModelSelection !== undefined) {
      return this.commands.create(request)
    }
    const check = (): void => {
      if (principalOf(this.ctx.invocation) !== undefined || !this.ctx.remoteAccess.allows({ kind: 'workspace', id: workspaceId })) {
        throw new RemoteError('remote-access/denied', 'Workspace access required.', { action: 'session/create', reason: 'no-allow' })
      }
    }
    check()
    const result = await this.commands.create(request)
    await this.commands.initializePreferences(result.sessionId, check)
    const live = this.ctx.sessions.get(result.sessionId)
    if (live) this.interactiveSessions.add(live)
    return result
  }

  /**
   * Allocate a Host-generated Session identity for one interactive open.
   * @param request - target Workspace, optional Agent preset, and an open request ID stable across retries.
   * @param signal - cancellation checked whenever the Host revalidates access.
   * @returns the Session identity, its optional preset, and whether the Host recovered an existing allocation.
   */
  @Remote
  async allocateBlank(request: SessionAllocateBlankRequest, signal: AbortSignal): Promise<SessionAllocateBlankValue> {
    if (request.hostObservation !== undefined || 'sessionId' in request) {
      throw new RemoteError('gateway/bad-request', 'Invalid allocation target.', {})
    }
    const authorize = (sessionId?: SessionId): void => {
      signal.throwIfAborted()
      if (principalOf(this.ctx.invocation) !== undefined
        || !this.ctx.remoteAccess.allows({ kind: 'workspace', id: request.workspaceId })
        || (sessionId !== undefined && !this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId }))) {
        throw new RemoteError('remote-access/denied', 'The target is unavailable.', {
          action: 'session/allocateBlank', reason: 'no-allow',
        })
      }
    }
    authorize()
    const result = await this.allocation.allocate(request, authorize)
    const live = this.ctx.sessions.get(result.sessionId)
    if (live) {
      this.interactiveSessions.add(live)
      if (!result.replayed && request.agentPreset !== undefined) await this.recordConfiguration(live)
    }
    authorize(result.sessionId)
    return result
  }

  /** Ignore initial defaults. Once editing starts, a setting change invalidates earlier send decisions. */
  private recordConfiguration(session: Session): Promise<void> {
    if (!this.draftDirectory) return Promise.resolve()
    const scope = this.draftScope(this.draftDirectory, session.header)
    const previous = this.draftSettings.get(scope)
    const pending = (async () => {
      // A later successful flush also covers changes left buffered by an earlier failed flush.
      await previous?.catch(() => undefined)
      if (!await this.ctx.sessions.flush(session)) throw new Error('Could not persist Session configuration')
      const boundary = this.ctx.agents.turnBoundaryOf(session)
      await this.storeFor(scope).configurationChanged(session.id, boundary.openTurnStartSeq === null && boundary.lastTurn === 0)
    })()
    this.draftSettings.set(scope, pending)
    void pending.then(() => {
      if (this.draftSettings.get(scope) === pending) this.draftSettings.delete(scope)
    }, () => { this.ctx.logger.warn('Could not confirm an updated draft configuration') })
    return pending
  }

  private draftRoot(action: string, signal: AbortSignal, sessionId?: SessionId): string {
    signal.throwIfAborted()
    if (principalOf(this.ctx.invocation) !== undefined || !this.draftDirectory
      || (sessionId !== undefined && !this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId }))) {
      throw new RemoteError('remote-access/denied', 'Shared input is unavailable.', { action, reason: 'no-allow' })
    }
    return this.draftDirectory
  }

  /** Public create can reuse an absent ID. Never let its new log inherit an orphan's draft or blobs. */
  private draftScope(root: string, header: SessionHeader): string {
    const key = JSON.stringify([header.id, header.cwd, header.createdAt])
    return join(root, createHash('sha256').update(key).digest('hex'))
  }

  private storeFor(scope: string): SharedDraftStore {
    return this.watchedDrafts.get(scope)?.store ?? new SharedDraftStore(scope,
      (sessionId, requestId) => this.commands.hasDurablePrompt(sessionId, requestId))
  }

  private async draftSession(action: string, signal: AbortSignal, request: SessionDraftRequest): Promise<string> {
    const { sessionId, draftGeneration } = request
    const root = this.draftRoot(action, signal, sessionId)
    const live = this.ctx.sessions.get(sessionId)
    using observed = live === undefined
      ? await this.ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal }) : undefined
    const header = live?.header ?? observed?.header
    if (!header || header.origin === 'subagent' || header.origin === 'side') {
      throw new RemoteError('session/not-found', 'Ordinary Session required.', { sessionId })
    }
    this.draftRoot(action, signal, sessionId)
    const scope = this.draftScope(root, header)
    if (live) this.interactiveSessions.add(live)
    await this.draftSettings.get(scope)
    signal.throwIfAborted()
    if (draftGeneration !== undefined && draftGeneration !== basename(scope)) {
      throw new RemoteError('session/reuse-conflict', 'The original Session is no longer available.', { sessionId })
    }
    return scope
  }

  /**
   * Read the shared input for an ordinary Session, reconciling any interrupted submission.
   * @param request - Session identity and optional generation to guard against ID reuse.
   * @param signal - cancellation during Session lookup.
   * @returns the current snapshot and generation, with version zero if no record exists.
   */
  @Remote
  async readDraft(request: SessionDraftRequest, signal: AbortSignal): Promise<SessionDraftValue> {
    const scope = await this.draftSession('session/readDraft', signal, request)
    return { ...await this.storeFor(scope).readDraft(request), generation: basename(scope), imageReceiptReuse: true }
  }

  /**
   * Replace unsent input only if the supplied version still matches the stored draft.
   * @param request - Session, expected revision and replacement content. An empty document clears the draft.
   * @param signal - cancellation checked before publishing the replacement.
   * @returns the resulting snapshot, or the current snapshot unchanged on a version mismatch.
   */
  @Remote
  async writeDraft(request: SessionWriteDraftRequest, signal: AbortSignal): Promise<SessionDraftValue> {
    const scope = await this.draftSession('session/writeDraft', signal, request)
    // A plugin may have created a new ordinary Session whose header is still buffered.
    // Do not acknowledge a draft that would outlive the only reference to that Session.
    const live = this.ctx.sessions.get(request.sessionId)
    if (live && request.version === 0 && !await this.ctx.sessions.flush(live)) {
      throw new RemoteError('gateway/internal', 'Could not persist the draft Session.', {})
    }
    return { ...await this.storeFor(scope).writeDraft(request, signal), generation: basename(scope), imageReceiptReuse: true }
  }

  /**
   * List shared drafts separately from the ordinary Session catalog and history index.
   * @param request - Workspace whose accessible, unarchived ordinary Sessions to inspect.
   * @param signal - cancellation during the Session scan.
   * @returns summaries of nonempty drafts, most recently edited first.
   */
  @Remote
  async listDrafts(request: SessionDraftListRequest, signal: AbortSignal): Promise<SessionDraftListValue> {
    const root = this.draftRoot('session/listDrafts', signal)
    const workspace = this.commands.requireWorkspace(request.workspaceId)
    const members = new Set(workspace.sessionIds)
    const allowed = (id: SessionId): boolean => members.has(id)
      && !this.ctx.workspaceRegistry.archivedSessionIds.includes(id)
      && this.ctx.remoteAccess.allows({ kind: 'session', id })
    const records = await this.ctx.sessionQuery.listSessions(signal)
    const items = []
    for (const { header } of records) {
      signal.throwIfAborted()
      if (!allowed(header.id) || header.origin === 'subagent' || header.origin === 'side') continue
      const scope = this.draftScope(root, header)
      await this.draftSettings.get(scope)
      const summaries = await this.storeFor(scope).listDrafts([header.id])
      for (const summary of summaries) items.push({ ...summary, generation: basename(scope) })
    }
    signal.throwIfAborted()
    if (workspace !== this.commands.requireWorkspace(request.workspaceId)) return { items: [] }
    return { items: items.filter(item => workspace.sessionIds.includes(item.sessionId) && allowed(item.sessionId))
      .sort((left, right) => right.updatedAt - left.updatedAt) }
  }

  /**
   * Follow the shared input and viewer count for one ordinary Session.
   * @param request - Session identity and optional generation to guard against ID reuse.
   * @param signal - abort to stop watching and release the viewer registration.
   * @returns the initial snapshot and subsequent snapshots when the version or viewer count changes.
   */
  @Remote({ mode: 'stream' })
  async *followDraft(request: SessionDraftRequest, signal: AbortSignal): AsyncIterable<SessionDraftValue> {
    const scope = await this.draftSession('session/followDraft', signal, request)
    const active = this.watchedDrafts.get(scope) ?? { store: this.storeFor(scope), readers: 0 }
    active.readers++
    this.watchedDrafts.set(scope, active)
    try {
      for await (const value of active.store.followDraft(request, signal)) {
        this.draftRoot('session/followDraft', signal, request.sessionId)
        yield { ...value, generation: basename(scope), imageReceiptReuse: true }
      }
    } finally {
      if (--active.readers === 0) this.watchedDrafts.delete(scope)
    }
  }

  /**
   * Transfer a draft chunk or copy a staged image into an independent draft blob.
   * @param request - Session, blob ID and offset. Uploads carry a total and either data or a same-generation receipt.
   * @param signal - cancellation checked before writes and before returning downloaded data.
   * @returns Transfer progress, download data or an explicit request to upload the original bytes instead.
   */
  @Remote
  async draftBlob(request: SessionDraftBlobRequest, signal: AbortSignal): Promise<SessionDraftBlobValue> {
    const action = 'session/draftBlob'
    const scope = await this.draftSession(action, signal, request)
    const store = this.storeFor(scope)
    const { imageReceipt, sessionId } = request
    if (imageReceipt === undefined) return store.draftBlob(request, signal)
    const agent = this.ctx.agents.get(sessionId)
    let source: StagedAttachment | undefined
    const authorize = (): void => {
      const root = this.draftRoot(action, signal, sessionId)
      if (this.ctx.agents.get(sessionId) !== agent || (agent && (this.ctx.sessions.get(sessionId) !== agent.session
        || this.draftScope(root, agent.session.header) !== scope
        || (source && this.ctx.fileUploads.resolve(agent, imageReceipt.receiptId) !== source)))) {
        throw new RemoteError('session/reuse-conflict', 'The original Session is no longer available.', { sessionId })
      }
    }
    const result = await store.draftBlob(request, signal, async () => {
      authorize()
      if (!agent) return undefined
      const staged = this.ctx.fileUploads.resolve(agent, imageReceipt.receiptId, imageReceipt)
      if (staged?.type !== 'image' || staged.encodedBytes !== request.total) return undefined
      source = staged
      const prior = this.copiedImages.get(staged)
      if (prior !== undefined) {
        if (prior !== request.blobId) return undefined
        return { retry: true as const }
      }
      const original = this.ctx.fileUploads.resolveDraftImage(agent, imageReceipt.receiptId)
      if (original) {
        if (original.mediaType !== imageReceipt.mediaType) {
          original.release(false)
          return undefined
        }
        return { data: original.data, authorize, release: (saved: boolean) => {
          if (saved) this.copiedImages.set(staged, request.blobId)
          original.release(saved)
        } }
      }
      const ref = staged.attachment
      if (ref.bytes !== request.total || ref.mediaType !== imageReceipt.mediaType) return undefined
      try {
        const { data } = await this.ctx.attachments.readImage(ref, signal)
        authorize()
        return { data, authorize }
      } catch (error) {
        if (error instanceof AttachmentError && (error.code === 'ATTACHMENT_NOT_FOUND' || error.code === 'ATTACHMENT_CORRUPT')) {
          return undefined
        }
        throw error
      }
    })
    if (!agent) await this.draftSession(action, signal, request)
    authorize()
    return result
  }

  /**
   * Manage complete portable drafts in one authorized Workspace.
   * @param request - operation, Workspace and optional target Session revision.
   * @param signal - abort when access is revoked or the client disconnects.
   * @returns a filtered page, a snapshot, one blob chunk or a mutation receipt.
   */
  @Remote
  draftStash(request: DraftStashRequest, signal: AbortSignal): Promise<DraftStashValue> {
    return this.runDraftStash(request, signal)
  }

  /**
   * Trusted relay entry point. Restrict even list counts to directly shared source Sessions.
   * @param request - stash operation on local Workspace and Session identifiers.
   * @param signal - cancellation of the authenticated relay connection.
   * @param allows - current direct Session share check for this peer.
   * @returns the result filtered by the current share policy.
   */
  async draftStashAuthorized(request: DraftStashRequest, signal: AbortSignal,
    allows: (sessionId: string) => boolean): Promise<DraftStashValue> {
    return this.runDraftStash(request, signal, allows)
  }

  private async runDraftStash(request: DraftStashRequest, signal: AbortSignal,
    allows?: (sessionId: string) => boolean): Promise<DraftStashValue> {
    const action = 'session/draftStash'
    const { workspaceId, sessionId, draftGeneration } = request
    const root = this.draftRoot(action, signal, sessionId)
    const targetAction = ['stash', 'restore', 'check', 'upload'].includes(request.action)
    if (targetAction !== (sessionId !== undefined) || (targetAction && !draftGeneration)) {
      throw new RemoteError('gateway/bad-request', 'Invalid stash target.', {})
    }
    const authorize = (): void => {
      this.draftRoot(action, signal, sessionId)
      if (!this.ctx.remoteAccess.allows({ kind: 'workspace', id: workspaceId })
        || (sessionId !== undefined && (allows?.(sessionId) === false
          || !this.commands.requireWorkspace(workspaceId).sessionIds.includes(sessionId)
          || this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)))) {
        throw new RemoteError('remote-access/denied', 'Stash unavailable.', { action, reason: 'no-allow' })
      }
    }
    authorize()
    const workspace = this.commands.requireWorkspace(workspaceId)
    let target: StashTarget | undefined
    if (sessionId !== undefined && draftGeneration) {
      const directory = await this.draftSession(action, signal, { sessionId, draftGeneration })
      const live = this.ctx.sessions.get(sessionId)
      if (live && request.version === 0 && !await this.ctx.sessions.flush(live)) {
        throw new RemoteError('gateway/internal', 'Could not persist the draft Session.', {})
      }
      target = { sessionId, directory, store: this.storeFor(directory) }
    }
    const guard = (): void => {
      authorize()
      if (this.commands.requireWorkspace(workspaceId) !== workspace) {
        throw new RemoteError('gateway/bad-request', 'Workspace changed.', {})
      }
    }
    // A peer's share of a recreated Session must never expose the original Session's private input.
    // Local owners retain their independent backups even without the original Session.
    const generations = new Map<SessionId, string>()
    const members = allows ? new Set(workspace.sessionIds) : undefined
    const result = await draftStash(root, request, target, signal, guard, (id, generation) => {
      if (!allows) return true
      if (!members?.has(id) || !allows(id) || this.ctx.workspaceRegistry.archivedSessionIds.includes(id)) return false
      if (generation === undefined) return true
      const live = this.ctx.sessions.get(id)
      return (live ? basename(this.draftScope(root, live.header)) : generations.get(id)) === generation
    }, allows && (async (id) => {
      if (this.ctx.sessions.get(id)) return
      try {
        using observed = await this.ctx.sessionQuery.observeSession(id, { projectionMode: 'none', signal })
        generations.set(id, basename(this.draftScope(root, observed.header)))
      } catch {
        // Missing or unverifiable Sessions cannot authorize peer access to any backup.
        signal.throwIfAborted()
      }
    }))
    guard()
    return result
  }

  /**
   * Connect an ordinary blank on the serving Host. A named blank must still exist and be reusable;
   * refusal never creates a replacement or resets the named blank's configuration.
   * @param request - local Workspace, optional blank identity, and requested preset.
   * @param signal - cancel before entering the ordered creation step.
   * @returns the real Host Session identity.
   */
  @Remote('connectLocalBlank')
  async connectLocalBlank(request: SessionLocalBlankRequest, signal: AbortSignal): Promise<SessionCreateValue> {
    const access = this.ctx.remoteAccess
    const authorize = (): void => {
      signal.throwIfAborted()
      if (!access.allows({ kind: 'workspace', id: request.workspaceId })
        || (request.sessionId !== undefined && !access.allows({ kind: 'session', id: request.sessionId }))) {
        throw new RemoteError('remote-access/denied', 'This connection cannot open the selected blank.', {
          action: 'session/connectLocalBlank', reason: 'no-allow',
        })
      }
    }
    const owner = principalOf(this.ctx.invocation) === undefined
    const result = await this.commands.connectLocalBlank(request, signal, authorize, owner)
    const live = this.ctx.sessions.get(result.sessionId)
    if (owner && live) this.interactiveSessions.add(live)
    return result
  }

  /**
   * Create under the exact identity and record the initial model before publishing a new Session.
   * @param request - exact Session identity, location, preset, and initial model.
   * @returns the created or reused Session identity and its preset when configured.
   * @throws RemoteError if the model is unavailable or the identity cannot be reused for this request.
   */
  createWithInitialModel(request: SessionCreateWithInitialModelRequest): Promise<SessionCreateValue> {
    return this.commands.create(request, true)
  }

  /**
   * Admit a trusted Host caller's first input under an exact reservation. The Session Controller owns the Agent.
   * @param request - reserved Session, Workspace, initial configuration, and stable request identity.
   * @param hooks - optional call-local policy. Replay checks authorization only. No hook survives this call.
   * @returns a durable receipt for a new or previously accepted first input.
   * @throws On conflict or failed policy, preparation, or persistence. Retry uncertain outcomes with the same IDs.
   */
  async admitFirstPrompt(request: SessionFirstPromptRequest, hooks: SessionFirstPromptHooks = {}): Promise<SessionFirstPromptValue> {
    if (principalOf(this.ctx.invocation) !== undefined) {
      throw new RemoteError('remote-access/denied', 'First prompt admission requires an owner route.', {
        action: 'session/prompt', reason: 'owner-only',
      })
    }
    const { sessionId, workspaceId, agentPreset, prompt } = request
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(sessionId) || !workspaceId.trim() || !prompt.requestId.trim()
      || agentPreset?.trim() === '' || !hasPromptContent(prompt.content)) {
      throw new RemoteError('gateway/bad-request', 'First prompt requires a reserved Session, Workspace, request ID and content.', {})
    }
    const clientTimeZone = promptTimeZone(prompt.clientTimeZone)
    return this.agents.admitFirstPrompt({
      sessionId, workspaceId, ...agentPreset === undefined ? {} : { agentPreset },
      initialModelSelection: { ...request.initialModelSelection },
      prompt: { requestId: prompt.requestId, content: prompt.content, ...clientTimeZone === undefined ? {} : { clientTimeZone } },
    }, hooks, this.commands)
  }

  /**
   * Check the initial model against the current Host before reserving a Session identity.
   * Creation validates again against the Host state at execution time.
   * @param selection - requested model and optional explicit reasoning effort.
   * @returns the validated detached selection.
   * @throws RemoteError if the model or effort is unavailable.
   */
  validateInitialModelSelection(selection: ModelSelection): Promise<ModelSelection> {
    return this.commands.validateModelSelection(selection)
  }

  private async preferenceTarget(request: ModelPreferenceRequest, reset: boolean): Promise<ModelPreferenceValue> {
    const { sessionId } = request
    const check = (): void => {
      const workspace = this.ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(sessionId))
      if (principalOf(this.ctx.invocation) !== undefined || !workspace
        || !this.ctx.remoteAccess.allows({ kind: 'workspace', id: workspace.id })
        || !this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId })) {
        throw new RemoteError('remote-access/denied', 'Model preferences require Workspace access.', {
          action: reset ? 'session/resetModelPreferences' : 'session/modelPreferences', reason: 'no-allow',
        })
      }
    }
    check()
    const result = await this.agents.resolveAgent(sessionId)
    if ('error' in result) throw result.error
    check()
    await this.switching.get(result.agent.session)
    check()
    const value = await this.preferences.choices(result.agent, check, reset ? request : undefined)
    check()
    return value
  }

  /**
   * Read picker choices for this Session's Workspace and actual Agent preset.
   * @param request - interactive Session identity.
   * @returns resolved defaults and remembered model configurations.
   */
  @Remote('modelPreferences')
  modelPreferences(request: ModelPreferenceRequest): Promise<ModelPreferenceValue> {
    return this.preferenceTarget(request, false)
  }

  /**
   * Forget confirmed preferences without editing the active Session.
   * @param request - interactive Session and optional model route.
   * @returns updated picker choices.
   */
  @Remote('resetModelPreferences')
  resetModelPreferences(request: ResetModelPreferenceRequest): Promise<ModelPreferenceValue> {
    return this.preferenceTarget(request, true)
  }

  /**
   * Select one Session-local model after explicitly resuming the Session; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session, without waiting for default persistence.
   */
  @Remote('selectModel')
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    return this.commands.selectModel(request, true)
  }

  /**
   * Select a model for one Session, resuming the Session when needed.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection recorded for the Session.
   */
  @Remote('selectSessionModel')
  selectSessionModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    return this.commands.selectModel(request, false)
  }

  /**
   * Rename one Session after explicitly resuming it.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  @Remote('rename')
  rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    return this.commands.rename(request)
  }

  /**
   * Fork one cold-readable exact event prefix into a new Session. An omitted
   * boundary selects the latest completed-turn prefix; an open cut receives
   * synthetic fork closers.
   * @param request - source Session, optional exact inclusive event boundary, migration preflight choice, and child origin.
   * @returns the new Session identity.
   */
  @Remote('fork')
  fork(request: SessionForkRequest): Promise<SessionForkValue> {
    return this.commands.fork(request)
  }

  /**
   * Admit one prompt after resolving its Session.
   * An opted-in steer whose turn is unavailable rejects with `session/prompt-turn-unavailable`.
   * @param request - Session identity, prompt content, source metadata, delivery mode, and optional exact turn.
   * @param signal - caller cancellation before prompt admission begins.
   * @returns acknowledgement that the Agent accepted the prompt on this call or an earlier call with the same request identity.
   */
  @Remote('prompt')
  async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue> {
    signal.throwIfAborted()
    if (request.expectedRouteEpoch !== undefined) {
      throw new RemoteError('gateway/bad-request', 'expectedRouteEpoch is valid only on a verified relay route', {})
    }
    const delivery = request.queueEditDelivery
    const principal = principalOf(this.ctx.invocation)
    if (delivery !== undefined && principal !== undefined) {
      throw new RemoteError('remote-access/denied', 'Queue draft delivery requires an owner route.', {
        action: 'session/prompt', reason: 'owner-only',
      })
    }
    if ((delivery === 'check' && (request.content.length !== 1 || request.content[0]?.type !== 'text'
      || request.content[0].text !== '' || request.mode !== 'queue' || request.expectedTurn !== undefined))
      || (delivery === 'send' && (request.content.length === 0 || (request.mode === 'steer' && request.expectedTurn === undefined)))) {
      throw new RemoteError('gateway/bad-request', 'Invalid queue draft delivery request.', {})
    }
    if (request.expectedTurn !== undefined) {
      if (request.mode !== 'steer' || request.content.length === 0) {
        throw new RemoteError('gateway/bad-request', 'expectedTurn requires a nonempty steer prompt', {})
      }
      try {
        SessionSeq(request.expectedTurn.startSeq)
      } catch (_error) {
        throw new RemoteError('gateway/bad-request', 'expectedTurn.startSeq must be a non-negative safe integer', {})
      }
    }
    if (delivery !== 'check' && request.content.length > 0 && !hasPromptContent(request.content)) {
      throw new RemoteError('gateway/bad-request', 'prompt content must include non-whitespace text or an attachment', {})
    }
    const clientTimeZone = promptTimeZone(request.clientTimeZone)
    // The caller is recorded only when it is not the owner, so owner messages keep their exact source.
    const source: MessageSource = {
      kind: request.content.length === 0 ? 'retry' : 'user',
      rpcId: request.requestId,
      ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
      ...(principal === undefined ? {} : { principal }),
    }
    const { draftVersion } = request
    const active = this.ctx.sessions.get(request.sessionId)
    if (active && this.switching.has(active)) await this.switching.get(active)
    if (draftVersion === undefined) return this.commands.prompt(request, source)
    if (delivery !== undefined || !Number.isSafeInteger(draftVersion) || draftVersion < 1 || !request.content.length) {
      throw new RemoteError('gateway/bad-request', 'Invalid shared input submission.', {})
    }
    const scope = await this.draftSession('session/prompt', signal, request)
    const store = this.storeFor(scope)
    const check = (): void => {
      const root = this.draftRoot('session/prompt', signal, request.sessionId)
      const live = this.ctx.sessions.get(request.sessionId)
      if (!live || this.draftSettings.has(scope) || this.draftScope(root, live.header) !== scope) {
        throw new RemoteError('session/reuse-conflict', 'The Session changed during submission.', { sessionId: request.sessionId })
      }
    }
    return store.send({ ...request, draftVersion }, () => {
      check()
      return this.commands.prompt(request, source, check)
    })
  }

  /**
   * Read one image from the attachment store after gateway authorization.
   * @param request - image reference and gateway permission scope; Session existence is not checked.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  @Remote('attachment')
  attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    return this.commands.attachment(request)
  }

  /**
   * Mutate one still-pending queue occurrence, resuming a cold Agent first.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  @Remote('updateQueue')
  updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    return this.commands.updateQueue(request)
  }

  /**
   * Atomically move a next-turn prompt or transfer it to an editor.
   * @param request - scope, item, and queue action; a relay route must already be verified and stripped.
   * @returns the current revision and, for a transfer, the original ordered content.
   */
  @Remote('updateQueueAdvanced')
  updateQueueAdvanced(request: SessionUpdateQueueAdvancedRequest): Promise<SessionUpdateQueueValue> {
    if (request.queueRouteEpoch !== undefined) {
      throw new RemoteError('gateway/bad-request', 'queueRouteEpoch is valid only on a verified relay route', {})
    }
    return this.commands.updateQueueAdvanced(request)
  }

  /**
   * Cancel one active Agent turn without dropping its pending inbox.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  @Remote('cancel')
  cancel(request: SessionCancelRequest): SessionCancelValue {
    return this.commands.cancel(request)
  }

  /**
   * Read a cold-safe Session history page with message alignment or a verified event limit.
   * @deprecated Use `events`; this entry point remains for existing Web callers.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor; an omitted `throughSeq` selects the observed log end.
   */
  @Remote('page')
  page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.historyController.events(request, signal, this.ctx.invocation?.peer)
  }

  /**
   * Read a cold-safe Session history page with message alignment or a verified event limit.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor.
   */
  @Remote
  events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.historyController.events(request, signal, this.ctx.invocation?.peer)
  }

  /**
   * Subscribe to Session events without reading a snapshot.
   * @param request - Session address.
   * @param signal - subscription cancellation.
   * @returns readiness and subsequent events, without a snapshot.
   */
  @Remote({ mode: 'stream' })
  observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    return this.historyController.observeEvent(request, signal)
  }

  /**
   * Subscribe to Session projection changes.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns readiness followed by one projection change frame per driven event.
   */
  @Remote({ mode: 'stream' })
  observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    return this.historyController.observeProjections(request, signal)
  }

  /**
   * Read passive Session state.
   * @param request - target Session.
   * @param signal - read cancellation.
   * @returns current passive state.
   */
  @Remote
  state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState> {
    return this.stateController.state(request, signal)
  }

  /**
   * Subscribe to complete Session state replacements.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns complete passive state replacements.
   */
  @Remote({ mode: 'stream' })
  observeState(request: SessionStateRequest, signal: AbortSignal): AsyncIterable<SessionState> {
    return this.stateController.observeState(request, signal)
  }

  /**
   * Wait for Session quiescence or pending input with bounded assistant output.
   * @param request - Session, wait bounds and output window.
   * @param signal - caller cancellation.
   * @returns stopping state and bounded assistant output.
   */
  @Remote
  wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue> {
    return this.stateController.wait(request, signal)
  }

  /**
   * Follow one Session log from its current opening cut.
   * @param request - durable address, history window, and optional live presentation and activation.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns a complete opening snapshot followed by gap-free durable event
   *   frames and optional cursorless assistant-stream frames.
   */
  @Remote({ mode: 'stream' })
  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    return this.webController.follow(request, signal, this.ctx.invocation?.peer)
  }

  /**
   * Read exact projections, returning cached hints only when migration is required.
   * @param request - Session whose current values are required.
   * @param signal - cancellation for the Session read.
   * @returns a sequenced baseline, cached hints when migration is deferred, or null when absent.
   */
  @Remote('projections')
  projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    return this.historyController.projections(request, signal)
  }

  /**
   * Stream a complete live-control baseline followed by replacement frames.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns one complete baseline followed by live replacement frames.
   */
  @Remote({ mode: 'stream' })
  async *control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    for await (const frame of this.controlState.control(signal)) {
      switch (frame.type) {
        case 'baseline': {
          const projections = Object.fromEntries(Object.entries(frame.value.projections)
            .filter(([sessionId]) => this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId as SessionId })))
          yield { type: 'baseline', value: { ...frame.value, projections } }
          break
        }
        case 'projection':
          if (this.ctx.remoteAccess.allows({ kind: 'session', id: frame.sessionId })) yield frame
          break
        /* v8 ignore next -- closed control-frame union. */
        default:
          assertNever(frame)
      }
    }
  }
}

export default SessionController
