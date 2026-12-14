/** Session Remote owner: cold reads, explicit Agent commands, and live control state. */

import { hostname } from 'node:os'
import { resolve } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { errorChain, ReasoningEffortId, type MessageSource } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import { canOpenNativePath, nativeFileManager, nativeFileApplications, openNativeFileApplication, openNativeAssociatedPath, revealNativePath } from '@deepseek-ai/dsh-native-command'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { Remote, RemoteError, TypertRemoteService, principalOf, type PeerScope, type TypertResourceResolveInput } from '@deepseek-ai/dsh-typert-protocol'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import {
  ApiSessionAgentController,
  type ApiSessionAgentResult,
} from './agent.ts'
import { SessionCommandController, hasPromptContent } from './commands.ts'
import { SessionControlController } from './control.ts'
import { SessionCompletionReads } from './completion-read-state.ts'
import { HistoryController } from './history/controller.ts'
import { StateController } from './state/controller.ts'
import { MAX_HISTORY_OPENING_WAIT_MS, WebController } from './web/controller.ts'
import { SessionFileReferences } from './file-references.ts'
import { ApiSessionList } from './list.ts'
import { buildModelCatalog, hasProviderApiKey } from './catalog.ts'
import { SessionSkillCatalog } from './skill-catalog.ts'
import { SessionMediaReferences } from './media-references.ts'
import { ArchivedSessionGate } from './archived-session-gate.ts'
import { DEFAULT_HISTORY_CACHE_BUDGET, MAX_HISTORY_CACHE_MIB } from './history-cache-budget.ts'
import type { DesktopHistoryScope } from './desktop-history-cache.ts'
import type {
  DesktopHistoryVersionRange, HistoryChunkRequest,
  DesktopHistoryVersionReceipt,
  ModelCatalog,
  ModelSelection,
  SessionWorkspacePathApplication,
  SessionAddress,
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
  SessionOpenWorkspacePathRequest,
  SessionOpenWorkspacePathValue,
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
export { ApiSessionNotFound } from './agent.ts'
export { SessionFileReferences } from './file-references.ts'
export { SessionSkillCatalog } from './skill-catalog.ts'
export { SessionCompletionReads } from './completion-read-state.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Session business API and Remote namespace owner. */
    sessionController: SessionController
  }
}

/**
 * Extract the Session resource from an ID or a history address.
 *
 * Registers as the `session` kind default, so it applies to every Remote method of
 * every namespace: a top-level `sessionId` parameter, otherwise the first object
 * parameter carrying `sessionId` or an `address`. A new request type whose first
 * object parameter has an unrelated `address` field would be read as an address.
 * @param input - validated wire arguments and their ordered parameter descriptions.
 * @returns the named Session identity, otherwise the first object's Session identity or history address.
 * @throws Error when the request object supplies both sessionId and address.
 */
function resolveSessionResource({ args, parameters }: TypertResourceResolveInput): SessionId | undefined {
  const sessionParameter = parameters.find(parameter => parameter.name === 'sessionId' || parameter.wire === 'sessionId')
  if (sessionParameter !== undefined) return args[sessionParameter.wire] as SessionId | undefined
  for (const parameter of parameters) {
    const value = args[parameter.wire]
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const request = value as { readonly sessionId?: SessionId; readonly address?: SessionAddress }
    const address = request.address
    if (request.sessionId !== undefined && address !== undefined) {
      throw new Error('Session resource request must not contain both sessionId and address')
    }
    return request.sessionId ?? (address === undefined ? undefined
      : address.kind === 'session' ? address.sessionId : address.childSessionId)
  }
  return undefined
}

/** Session Controller deployment policy, including the Loader's live budget references. */
export interface Config {
  /** Override platform desktop-opener detection. */
  readonly nativeOpen?: boolean
  /** Positive integral milliseconds of list work before yielding between complete rows. */
  readonly listWorkSliceMs?: number
  /** Milliseconds to wait for a live version when opening partial history. Zero skips the wait. */
  readonly historyOpeningWaitMs?: number
  /** Maximum estimated inactive history and position weight per Session, in MiB. */
  readonly historyCacheSessionMiB?: number | Volatile<number>
  /** Maximum combined estimated inactive history and position weight per page, in MiB. */
  readonly historyCachePageMiB?: number | Volatile<number>
}

const listWorkSliceMsSchema = z.natural().min(1).default(16)
const historyOpeningWaitMsSchema = z.natural().max(MAX_HISTORY_OPENING_WAIT_MS).default(MAX_HISTORY_OPENING_WAIT_MS)

/** Host integrations replaceable by direct unit tests. */
export interface SessionControllerInternals {
  /** Native default-application handoff. */
  readonly openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native file-association query. */
  readonly fileApplications?: typeof nativeFileApplications
  /** Explicit registered-application handoff. */
  readonly openFileApplication?: typeof openNativeFileApplication
  /** Native file-manager handoff. */
  readonly revealPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native handoff availability probe. */
  readonly canOpenPath?: () => boolean
}

/** Host service backing the generated `ctx.remote.session` namespace. */
export class SessionController extends TypertRemoteService {
  static inject = [
    'agentDefaultModel',
    'agents',
    'attachments',
    'fileUploads',
    'fs',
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
    nativeOpen: z.boolean(),
    listWorkSliceMs: listWorkSliceMsSchema,
    historyOpeningWaitMs: historyOpeningWaitMsSchema,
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
  (id: SessionId, range?: DesktopHistoryVersionRange, knownHistoryVersion?: string) => DesktopHistoryVersionReceipt | undefined {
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
      const aborted = Promise.withResolvers<void>()
      const cancel = () => aborted.resolve()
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
  private controlState!: SessionControlController
  private listState!: ApiSessionList
  private readonly openPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly fileApplications: typeof nativeFileApplications
  private readonly openFileApplication: typeof openNativeFileApplication
  private readonly revealPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly canOpenPath: () => boolean
  private readonly listWorkSliceMs: number
  private readonly historyOpeningWaitMs: number
  private readonly promotions = new Map<SessionId, Promise<void>>()

  /**
   * @param ctx - Host context containing the Session capability assembly.
   * @param config - Loader-validated policy or raw configuration from a direct caller.
   * @param internals - host integrations replaceable by direct unit tests.
   */
  constructor(ctx: Context, config: Config, internals: SessionControllerInternals = {}) {
    super(ctx, 'sessionController', { namespace: 'session' })
    this.listWorkSliceMs = listWorkSliceMsSchema(config.listWorkSliceMs)
    this.historyOpeningWaitMs = historyOpeningWaitMsSchema(config.historyOpeningWaitMs)
    this.fileApplications = internals.fileApplications ?? nativeFileApplications
    this.openFileApplication = internals.openFileApplication ?? openNativeFileApplication
    this.openPath = internals.openPath ?? openNativeAssociatedPath
    this.revealPath = internals.revealPath ?? revealNativePath
    this.canOpenPath = internals.canOpenPath
      ?? (() => config.nativeOpen ?? (internals.openPath !== undefined || canOpenNativePath()))
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.typert.resources.register('session', { resolve: resolveSessionResource })
    this.agents = new ApiSessionAgentController(ctx)
    this.agents.initialize()
    this.commands = new SessionCommandController(ctx, this.agents, process.cwd())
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
    ctx.plugin(SessionCompletionReads, this.historyController)
    this.stateController = new StateController(ctx, this.historyController)
    this.webController = new WebController(ctx, this.historyController, observation => this.promote(observation), this.historyOpeningWaitMs)
    this.listState = new ApiSessionList(ctx, this.listWorkSliceMs)
    await this.commands.initialize()
    ctx.fiber.assertActive()
    await this.listState.initialize()
    ctx.fiber.assertActive()
    ctx.plugin(SessionFileReferences)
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
    ctx.on('agent/disposed', publishAgentAvailability)
    ctx.on('agent/status', ({ agent, status }) => {
      ctx.emit('api-session/status', agent.id, status === 'running')
    })
    ctx.on('agent/error', ({ agent, error }) => {
      ctx.emit('api-session/error', agent.id, errorChain(error))
    })
    ctx.on('session/event', (session, event) => {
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
  create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    return this.commands.create(request)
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
   * Check the initial model against the current Host before reserving a Session identity.
   * Creation validates again against the Host state at execution time.
   * @param selection - requested model and optional explicit reasoning effort.
   * @returns the validated detached selection.
   * @throws RemoteError if the model or effort is unavailable.
   */
  validateInitialModelSelection(selection: ModelSelection): Promise<ModelSelection> {
    return this.commands.validateModelSelection(selection)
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
   * Select the first available account model after login when no provider API key is configured.
   * @returns after saving the first available model or retaining the existing default.
   */
  @Remote
  async initializeDefaultModel(): Promise<void> {
    const provider = 'deepseek-account'
    if (await hasProviderApiKey(this.ctx)) return
    const catalog = await buildModelCatalog(this.ctx)
    const model = catalog.groups.find(group => group.id === provider)?.models[0]
    if (model === undefined) throw new RemoteError('session/provider-models-unavailable',
      `provider "${provider}" has no available models`, { provider })
    const selection = { provider, model: model.id,
      ...model.reasoning?.defaultEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(model.reasoning.defaultEffort) },
    }
    await this.ctx.agentDefaultModel.saveSelection(selection)
  }

  /**
   * List models for Session selectors. Relays may include providers from other Hosts.
   * @returns provider-grouped models, the deployment default, and isolated provider failures.
   */
  @Remote('modelCatalog')
  modelCatalog(): Promise<ModelCatalog> {
    return this.localModelCatalog()
  }

  /**
   * List only this Host's models for profile settings. Relays must leave this catalog unchanged.
   * @returns local provider groups, the profile default and per-provider failures.
   */
  @Remote('localModelCatalog')
  localModelCatalog(): Promise<ModelCatalog> {
    return buildModelCatalog(this.ctx)
  }

  /**
   * Report whether this deployment can hand a Session workspace path to a native desktop.
   * @returns true when the matching open operation is available.
   */
  @Remote
  canOpenWorkspacePath(): boolean {
    return this.canOpenPath()
  }

  /**
   * Describe the serving desktop for authenticated file-action routes.
   * @returns Host name, configured availability, and platform-specific file-manager behavior.
   */
  workspaceDesktop(): { name: string; available: boolean; fileManager: 'finder' | 'explorer' | 'directory' | null } {
    const fileManager = nativeFileManager()
    return { name: hostname(), available: fileManager !== null && this.canOpenPath(), fileManager }
  }

  /**
   * Verify one path through the composed filesystem and open it on the Host desktop.
   * @param request - path after best-effort Session workspace resolution.
   * @param signal - caller lifetime; abort terminates the native command.
   * @returns confirmation after the native opener accepts the path.
   * @throws RemoteError when the request is invalid, has no verified Host mapping, is cancelled, or the opener fails.
   */
  @Remote('openWorkspacePath')
  async openWorkspacePath(
    request: SessionOpenWorkspacePathRequest,
    signal: AbortSignal,
  ): Promise<SessionOpenWorkspacePathValue> {
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      if (request.action === 'reveal') await this.revealPath(path, signal)
      else if (request.application !== undefined) await this.openFileApplication(path, request.application, signal)
      else await this.openPath(path, signal)
      return { opened: true }
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'path open was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError(
        'gateway/internal',
        'path open failed',
        {},
        { cause: error },
      )
    }
  }

  /**
   * Query current file handlers on the serving desktop without activating an Agent.
   * @param request - file path in Host filesystem syntax.
   * @param signal - caller lifetime, propagated to filesystem and desktop queries.
   * @returns OS application names, icons, and default selection; empty when desktop opening is unavailable.
   * @throws RemoteError when the path is invalid, the query is cancelled, or native discovery fails.
   */
  @Remote('workspacePathApplications')
  async workspacePathApplications(
    request: { readonly path: string }, signal: AbortSignal,
  ): Promise<readonly SessionWorkspacePathApplication[]> {
    if (!this.canOpenPath()) return []
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      return await this.fileApplications(path, signal)
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'application query was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError('gateway/internal', 'file application query failed', {}, { cause: error })
    }
  }

  private async verifyDesktopPath(path: string, signal: AbortSignal): Promise<string> {
    if (path.length === 0) throw new RemoteError('gateway/bad-request', 'A non-empty file path is required', {})
    signal.throwIfAborted()
    const hostPath = resolve(path)
    const { fs } = this.ctx
    const mapped = fs.processPathFromHostPath(hostPath)
    if (mapped === undefined || fs.processPath(await fs.resolve(mapped, { signal })) !== hostPath) {
      throw new RemoteError('gateway/bad-request', 'Path has no verified Host path', {})
    }
    signal.throwIfAborted()
    return hostPath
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
   * @param request - source Session, optional exact inclusive event boundary, and migration preflight choice.
   * @returns the new Session identity.
   */
  @Remote('fork')
  async fork(request: SessionForkRequest): Promise<SessionForkValue> {
    if (request.allowMigration === false && this.ctx.sessions.get(request.sessionId) === undefined) {
      const stored = await this.ctx.get('sessionPersistence')?.stat(request.sessionId)
      if (stored?.formatStatus === 'migration-required' && this.ctx.sessions.get(request.sessionId) === undefined) {
        throw new RemoteError('session/migration-required', 'Open the source Session to complete migration before forking', {
          sessionId: request.sessionId,
        })
      }
    }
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
    const clientTimeZone = request.clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(request.clientTimeZone)
    if (request.clientTimeZone !== undefined && clientTimeZone === undefined) {
      throw new RemoteError(
        'session/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: request.clientTimeZone },
      )
    }
    // The caller is recorded only when it is not the owner, so owner messages keep their exact source.
    const source: MessageSource = {
      kind: request.content.length === 0 ? 'retry' : 'user',
      rpcId: request.requestId,
      ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
      ...(principal === undefined ? {} : { principal }),
    }
    return this.commands.prompt(request, source)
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
   * @returns readiness followed by one projection change frame per committed event.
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
