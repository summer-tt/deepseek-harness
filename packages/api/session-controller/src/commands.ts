/** Session commands whose activation policy is explicit at each Remote method. */

import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { continuationProjectionDefinition, type ContinuationState } from './continuation.ts'

import { modelAvailable } from './catalog.ts'
import type { ModelPreferences } from './model-preferences.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, InboxQueueMutation, InboxQueueTransfer, ModelSelection as AgentModelSelection } from '@deepseek-ai/dsh-agent'
import { admitPromptText, AttachmentError } from '@deepseek-ai/dsh-attachment'
import type {
  AttachmentAdmissionPart,
} from '@deepseek-ai/dsh-attachment'
import type { FileUploadReceiptId, StagedAttachment } from '@deepseek-ai/dsh-client-file-upload/types'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import {
  type ReasoningEffortId, createUserMessage, freezeMessage,
} from '@deepseek-ai/dsh-llm'
import type { MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { SessionTitleInvalidError } from '@deepseek-ai/dsh-session-title'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { FirstPromptAdmission } from './first-prompt.ts'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
  ApiSessionPresetConflict,
  ApiSessionSubagentOwnership,
  apiSessionSubagentOwnershipError,
  hasApiSessionSubagentOwner,
  type ApiSessionCreated,
} from './agent.ts'
import type {
  ModelSelection,
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionCreateRequest,
  SessionCreateValue,
  SessionLocalBlankRequest,
  SessionForkRequest,
  SessionForkValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionUpdateQueueAdvancedRequest,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
  SessionRequestId,
} from './types.ts'

type PromptContentCandidate = SessionPromptRequest['content'][number] | UserMessage['content'][number]

/**
 * Whether prompt content carries non-whitespace text or an attachment.
 * @param content - submitted or edited prompt parts.
 * @returns whether any part supplies ordinary prompt content.
 */
export function hasPromptContent(content: readonly PromptContentCandidate[]): boolean {
  return content.some(part => part.type !== 'text' || part.text.trim().length > 0)
}

/**
 * Resolve the omitted-`atSeq` default to the latest completed-turn prefix,
 * including standalone events before the next turn begins.
 */
function latestCompletedPrefixBoundary(events: readonly SessionEvent[]): SessionSeq | undefined {
  const lastTurnEnd = events.findLast(event => event.type === 'turn/end')
  if (lastTurnEnd === undefined) return undefined
  let boundary = lastTurnEnd.seq
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start' || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}

/** Implements Session business commands delegated by the Session Controller Remote service. */
export class SessionCommandController {
  /** First-insertion facts cached per exact Session; the log remains the recovery source. */
  private readonly promptReceipts = new WeakMap<Session, {
    offset: SessionLogOffset
    messages: Set<MessageId>
    requests: Set<SessionRequestId>
  }>()

  private continuation!: ProjectionHandle<ContinuationState>

  /** Register complete-history empty-prompt eligibility. @returns when command admission is ready. */
  async initialize(): Promise<void> {
    this.continuation = await this.ctx.sessionProjections.register(continuationProjectionDefinition)
  }

  /**
   * @param ctx - Host context carrying Agent, model, attachment, title, and Workspace services.
   * @param agents - sole owner of create, resume, and Agent composition.
   * @param defaultCwd - project directory used when create names neither a Workspace nor a cwd.
   */
  constructor(
    private readonly ctx: Context,
    private readonly agents: ApiSessionAgentController,
    private readonly defaultCwd: string,
    private readonly preferences?: ModelPreferences,
  ) {}

  /**
   * Create one ordinary Session for a new conversation, reusing the named
   * blank Session while it is an unarchived member of the requested Workspace.
   * @param request - optional blank Session to reuse, location, Agent preset, and initial model.
   * @param requireExactId - refuse to substitute a new identity when the requested Session cannot be reused.
   * @returns the created or reused Session identity and its preset when configured.
   */
  async create(request: SessionCreateRequest, requireExactId = false): Promise<SessionCreateValue> {
    if (request.workspaceId !== undefined && request.cwd !== undefined) {
      throw new RemoteError('gateway/bad-request', 'session.create accepts workspaceId or cwd, not both', {})
    }
    if (request.sessionId === undefined) return this.createAndAttach(request, requireExactId)
    return this.agents.inOrder(request.sessionId, () => this.createAndAttach(request, requireExactId))
  }

  /**
   * Restore an exact local Workspace member or create a blank when no Session ID is supplied.
   * @param request - local Workspace, optional blank Session identity and optional Agent preset.
   * @param signal - cancellation checked before creation and mutation.
   * @param authorize - recheck the caller's access before changing Session state.
   * @param owner - only the Host owner may initialize from saved Workspace preferences.
   * @returns the created or restored Session identity and its preset when configured.
   */
  async connectLocalBlank(request: SessionLocalBlankRequest, signal: AbortSignal, authorize: () => void,
    owner = false): Promise<SessionCreateValue> {
    const { sessionId } = request
    const create = (): Promise<SessionCreateValue> => {
      signal.throwIfAborted()
      authorize()
      return this.createAndAttach(request, true, { authorize, signal }).then(async (result) => {
        if (owner && sessionId === undefined) await this.initializePreferences(result.sessionId, authorize)
        return result
      })
    }
    return sessionId === undefined ? create() : this.agents.inOrder(sessionId, create)
  }

  /**
   * Recover a partial allocation only while its original blank has no choice or input.
   * @param id - allocated Session identity.
   * @param authorize - recheck access before changing the blank.
   * @param recovering - whether an interrupted allocation already attached the Session.
   */
  async initializePreferences(id: SessionId, authorize: () => void, recovering = false): Promise<void> {
    if (!this.preferences) return
    const agent = this.ctx.agents.get(id) ?? await this.resolveAgent(id)
    authorize()
    if (recovering) {
      const view = this.ctx.sessionProjections.getProjections(agent.session, ['modelSelection'])
      if ('error' in view) throw view.error
      const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
      if (view.values.modelSelection?.next != null || boundary.openTurnStartSeq !== null || boundary.lastTurn !== 0
        || agent.inbox.nextStep.length || agent.inbox.nextTurn.length) return
    }
    await this.preferences.initialize(agent, authorize)
  }

  private async createAndAttach(
    request: SessionCreateRequest, requireExactId: boolean, localBlank?: { authorize: () => void; signal: AbortSignal },
  ): Promise<SessionCreateValue> {
    const workspace = request.workspaceId === undefined ? undefined : this.requireWorkspace(request.workspaceId)
    const cwd = workspace?.path ?? request.cwd ?? this.defaultCwd
    const initialModelSelection = request.initialModelSelection
    let created: ApiSessionCreated
    try {
      created = await this.agents.createSession({
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        cwd,
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
        ...(initialModelSelection === undefined ? {} : {
          validateInitialModel: () => this.validateModelSelection(initialModelSelection),
        }),
        ...requireExactId ? { requireExactId: true } : {},
        ...(localBlank === undefined ? {} : {
          preserveBlank: true,
          beforeMutation: () => {
            localBlank.signal.throwIfAborted()
            localBlank.authorize()
            if (workspace !== undefined && this.ctx.workspaceRegistry.get(workspace.id) !== workspace) {
              throw new RemoteError('workspace/not-found', 'The requested Workspace is no longer present.', { workspaceId: workspace.id })
            }
          },
        }),
        reusable: sessionId => !this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
          && (workspace === undefined || (workspace.sessionIds.includes(sessionId)
            && (localBlank === undefined || this.ctx.workspaceRegistry.get(workspace.id) === workspace))),
      })
    } catch (error) {
      this.rejectCreation(error)
    }
    const sessionId = created.agent.id
    if (workspace !== undefined && (localBlank === undefined || request.sessionId === undefined)) {
      await this.attachSession(workspace, sessionId)
    }
    return { sessionId, ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }) }
  }

  /**
   * Resolve a Workspace before changing Session state.
   * @param workspaceId - requested placement.
   * @returns the registered Workspace or throws if missing.
   */
  requireWorkspace(workspaceId: WorkspaceId): Workspace {
    const workspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (workspace === undefined) throw new RemoteError('workspace/not-found', `workspace "${workspaceId}" not found`, { workspaceId })
    return workspace
  }

  /**
   * Record Workspace membership without substituting another Session on failure.
   * @param workspace - target Workspace.
   * @param sessionId - created Session identity retained on failure.
   * @returns when membership is recorded.
   */
  async attachSession(workspace: Workspace, sessionId: SessionId): Promise<void> {
    try {
      await workspace.attachSession(sessionId)
    } catch (error) {
      throw new RemoteError(
        'session/workspace-attach-failed',
        `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
        { sessionId, workspaceId: workspace.id }, { cause: error },
      )
    }
  }

  /**
   * Validate and record one Session model selection.
   * @param request - Session identity and requested model selection.
   * @param saveDefault - preserve the legacy background default write when requested.
   * @returns the normalized selection recorded for the Session, without waiting for default persistence.
   */
  async selectModel(request: SessionSelectModelRequest, saveDefault: boolean): Promise<SessionSelectModelValue> {
    const agent = await this.resolveAgent(request.sessionId)
    return this.agents.serializeImageAdmission(agent, async () => {
      const selected = await this.validateModelSelection(request)
      try {
        agent.model.select(selected)
        this.preferences?.selected(agent)
      } catch (error) {
        this.rejectSelection(request, error)
      }
      if (saveDefault) {
        void this.ctx.agentDefaultModel.saveSelection(selected).catch((error: unknown) => {
          this.ctx.logger.warn(
            `session-controller: model selection changed for the Session but the default was not saved: ${String(error)}`,
          )
        })
      }
      return { selected }
    })
  }

  /**
   * Verify catalog availability and adapter call configuration without writing any state.
   * @param selection - requested model and optional explicit reasoning effort.
   * @returns a detached selection with the validated effort, if supplied.
   */
  async validateModelSelection(selection: ModelSelection): Promise<AgentModelSelection> {
    const { provider, model, reasoningEffort } = selection
    try {
      await this.requireModel({ provider, model })
      const selected: AgentModelSelection = {
        provider,
        model,
        ...reasoningEffort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(reasoningEffort) },
      }
      await this.ctx.llm.resolveCallConfig(selected)
      return selected
    } catch (error) {
      this.rejectSelection({ provider, model }, error)
    }
  }

  private rejectSelection(selection: Pick<ModelSelection, 'provider' | 'model'>, error: unknown): never {
    if (remoteErrorOf(error) !== undefined) throw error
    throw new RemoteError(
      'session/model-unavailable',
      error instanceof Error ? error.message : String(error),
      { provider: selection.provider, model: selection.model },
      { cause: error },
    )
  }

  /**
   * Normalize and append a user-owned Session title.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  async rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    const agent = await this.resolveAgent(request.sessionId)
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined) {
      throw new RemoteError('gateway/internal', 'renaming is unavailable: this deployment mounts no session-title service', {})
    }
    try {
      const accepted = titles.rename(agent.session, request.title)
      return { title: accepted.title, seq: accepted.eventSeq }
    } catch (error) {
      if (error instanceof SessionTitleInvalidError) {
        throw new RemoteError('session/title-invalid', error.message, { sessionId: request.sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `failed to rename session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
  }

  /**
   * Create a new ordinary Session from an exact event prefix. An explicit
   * `atSeq` is the inclusive cut; an omitted value selects the latest
   * completed-turn prefix. An open cut receives synthetic fork closers. A
   * `side` child records the source Session as its `parentSession`.
   * @param request - source Session, optional exact event boundary, and optional child origin.
   * @returns the new Session identity.
   */
  async fork(request: SessionForkRequest): Promise<SessionForkValue> {
    let atSeq: ReturnType<typeof SessionSeq> | undefined
    try {
      atSeq = request.atSeq === undefined ? undefined : SessionSeq(request.atSeq)
    } catch {
      throw new RemoteError('gateway/bad-request', 'atSeq must be a non-negative safe integer', {})
    }
    // The Remote request is untrusted wire input, so a value outside the declared type is rejected here.
    const origin: string | undefined = request.origin
    if (origin !== undefined && origin !== 'side') {
      throw new RemoteError('gateway/bad-request', 'origin must be "side"', {})
    }
    if (request.allowMigration === false && this.ctx.sessions.get(request.sessionId) === undefined) {
      const stored = await this.ctx.get('sessionPersistence')?.stat(request.sessionId)
      if (stored?.formatStatus === 'migration-required' && this.ctx.sessions.get(request.sessionId) === undefined) {
        throw new RemoteError('session/migration-required', 'Open the source Session to complete migration before forking', {
          sessionId: request.sessionId,
        })
      }
    }
    let observed: SessionObservation
    try {
      observed = await this.ctx.sessionQuery.observeSession(request.sessionId)
    } catch (error) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
          sessionId: request.sessionId,
        })
      }
      throw new RemoteError(
        'gateway/internal',
        `fork source unavailable for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    using source = observed
    // A side child of a subagent would inherit the delegated approval policy and preset without the delegation.
    if (request.origin === 'side' && source.header.origin === 'subagent') {
      throw new RemoteError('gateway/bad-request', 'a subagent Session cannot be the source of a side conversation', {})
    }
    // Side conversations do not nest: every side conversation's source is the main conversation that lists it.
    if (request.origin === 'side' && source.header.origin === 'side') {
      throw new RemoteError('gateway/bad-request', 'a side conversation cannot be the source of another side conversation', {})
    }
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const boundary = atSeq ?? latestCompletedPrefixBoundary(source.events)
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    if (boundary === undefined || source.events[boundary]?.seq !== boundary) {
      throw new RemoteError(
        'session/fork-unavailable',
        request.atSeq === undefined
          ? `session "${request.sessionId}" has no completed turn to fork from`
          // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
          : `event ${String(request.atSeq)} does not exist in session "${request.sessionId}" (last seq: ${String(source.events.at(-1)?.seq ?? 'none')})`,
        { sessionId: request.sessionId },
      )
    }
    let workspace: Workspace | undefined
    try {
      workspace = await this.forkWorkspace(source.header)
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to resolve fork workspace for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    const childId = brandString<SessionId>(`session-${randomUUID()}`)
    const composition = await this.agents.composeAgent(this.agents.presetForObservation(source))
    try {
      const { provider, model } = this.ctx.agentDefaultModel.currentSelection()
      const agents = this.ctx.agents
      const child = await source.data.fork(childId, {
        at: boundary,
        meta: {
          // A side conversation records its source so the source can list its side conversations.
          ...(request.origin === 'side' ? { origin: request.origin, parentSession: request.sessionId } : {}),
          ...(composition.agentPreset === undefined
            ? {}
            : { agentPreset: composition.agentPreset }),
        },
      })
      await agents.createFromData(child, {
        mode: 'create',
        agentOptions: { provider, model },
        setup: composition.setup,
      })
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to fork session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(childId)
      } catch (error) {
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId: childId, workspaceId: workspace.id },
        )
      }
    }
    return { sessionId: childId }
  }

  /**
   * Admit one prompt after Agent and attachment validation; the Remote method
   * has already validated the content and built the durable message source.
   * @param request - Session identity, prompt content, and delivery mode.
   * @param source - caller metadata recorded on the accepted ordinary or retry user message.
   * @param beforeEnqueue - optional guard that can throw to stop a new message from entering the inbox.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  async prompt(request: SessionPromptRequest, source: MessageSource, beforeEnqueue?: () => void): Promise<SessionPromptValue> {
    const agent = await this.resolveAgent(request.sessionId)
    if (request.queueEditDelivery === 'check') {
      if (!this.hasPromptRequest(agent.session, request.requestId)) {
        throw new RemoteError('session/prompt-receipt-not-found', 'No accepted prompt matches this request.', { sessionId: agent.id })
      }
      return this.flushQueueDraftPrompt(agent.session)
    }
    const result = await this.admitPrompt(agent, request, source, undefined, beforeEnqueue)
    return request.queueEditDelivery === 'send' || request.draftVersion !== undefined
      ? this.flushQueueDraftPrompt(agent.session) : result
  }

  /**
   * Check the native prompt receipt index to resolve an interrupted draft submission.
   * @param sessionId - Session that received the prompt.
   * @param requestId - original prompt request identity.
   * @returns false for a missing receipt or true after flushing a matching receipt to storage.
   */
  async hasDurablePrompt(sessionId: SessionId, requestId: SessionRequestId): Promise<boolean> {
    const agent = await this.resolveAgent(sessionId)
    if (!this.hasPromptRequest(agent.session, requestId)) return false
    await this.flushQueueDraftPrompt(agent.session)
    return true
  }

  /**
   * Submit a first prompt directly through the acquired writer without another Agent lookup.
   * @param agent - the writer already acquired in Session creation order.
   * @param admission - reservation with validated prompt and call-local checks.
   * @returns when the first request is present in this writer's log.
   */
  async submitFirstPrompt(agent: Agent, admission: FirstPromptAdmission): Promise<void> {
    const { sessionId, prompt } = admission.request
    const { requestId, content, clientTimeZone } = prompt
    const source: MessageSource = { kind: 'user', rpcId: requestId, ...clientTimeZone === undefined ? {} : { clientTimeZone } }
    await this.admitPrompt(agent, { sessionId, requestId, content, mode: 'queue' }, source, admission)
    if (!this.hasPromptRequest(agent.session, requestId)) {
      throw new RemoteError('session/prompt-receipt-not-found', 'The first prompt has no inbox receipt.', { sessionId })
    }
  }

  private async flushQueueDraftPrompt(session: Session): Promise<SessionPromptValue> {
    try {
      if (await this.ctx.sessions.flush(session)) return { accepted: true }
    } catch (_error) {
      // The request may already be accepted and replayable. Keep its identity.
    }
    throw new RemoteError('session/prompt-persistence-uncertain', 'Could not confirm persistence of the queue draft prompt.', { sessionId: session.id })
  }

  private async admitPrompt(
    agent: Agent, request: SessionPromptRequest, source: MessageSource, first?: FirstPromptAdmission,
    beforeEnqueue?: () => void,
  ): Promise<SessionPromptValue> {
    if (first === undefined && this.hasPromptRequest(agent.session, request.requestId)) return { accepted: true }
    if (request.content.length === 0) {
      try {
        return await agent.runMaintenance(() => {
          const inbox = agent.inbox
          if (request.mode !== 'queue' || this.continuation.stateOf(agent.session).ending === null
            || inbox.nextTurn.length > 0 || inbox.nextStep.some(message => message.source.kind === 'user')) {
            throw new RemoteError('session/agent-busy', 'generation continuation is unavailable', { reason: 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT' })
          }
          agent.followup(createUserMessage({ content: [], source }))
          return Promise.resolve({ accepted: true as const })
        })
      } catch (error: unknown) {
        if (remoteErrorOf(error) !== undefined) throw error
        const reason = String(error)
        throw new RemoteError('session/agent-busy', `generation continuation was not accepted: ${reason}`, { reason })
      }
    }
    const admission = resolvePromptFileReceipts(
      request.content,
      receiptId => this.ctx.fileUploads.resolve(agent, receiptId),
    )
    // Encoded images and image upload receipts both make an image prompt.
    const hasImage = admission.content.some(part => part.type === 'image')
    const admit = async (): Promise<SessionPromptValue> => {
      const checkPreference = first === undefined && this.ctx.agents.turnBoundaryOf(agent.session).lastTurn === 0
        ? this.preferences?.guard(agent) : undefined
      let checking = false
      try {
        if (first === undefined && this.hasPromptRequest(agent.session, request.requestId)) return { accepted: true }
        if (hasImage) await this.requireImageModel(agent)
        const content = await this.ctx.attachments.admitPromptContent(admission.content)
        if (first === undefined && this.hasPromptRequest(agent.session, request.requestId)) return { accepted: true }
        const message: UserMessage = createUserMessage({ content, source })
        if (first !== undefined) {
          checking = true
          first.checkBlank(agent, true)
          await first.hooks.beforePrompt?.(agent.session)
          await this.validateModelSelection(first.request.initialModelSelection)
          if (hasImage) await this.requireImageModel(agent)
          const authorization = first.hooks.authorize?.()
          if (authorization !== undefined) {
            await authorization
            await this.validateModelSelection(first.request.initialModelSelection)
            if (hasImage) await this.requireImageModel(agent)
          }
          first.checkBlank(agent, true)
          checking = false
        }
        if (this.ctx.agents.get(agent.id) !== agent) {
          throw new RemoteError(
            'session/not-found',
            `session "${agent.id}" was disposed during prompt admission`,
            { sessionId: agent.id },
          )
        }
        beforeEnqueue?.()
        checkPreference?.()
        using binding = this.ctx.fileUploads.bindPrompt(agent, admission.receiptIds, request.requestId)
        const expected = request.expectedTurn
        if (expected !== undefined) {
          if (agent.steerIfTurn?.(message, expected.startSeq) !== true) {
            throw new RemoteError('session/prompt-turn-unavailable', 'Original turn is no longer available for steering.', {
              sessionId: agent.id,
              startSeq: expected.startSeq,
            })
          }
        } else if (request.mode === 'steer') agent.steer(message)
        else agent.followup(message)
        binding.commit()
        if (source.kind === 'user' && 'rpcId' in source && source.principal === undefined && first === undefined) {
          await this.preferences?.confirm(agent).catch(() => { this.ctx.logger.warn('Could not remember the accepted model') })
        }
      } catch (error) {
        if (checking) throw error
        if (this.hasPromptRequest(agent.session, request.requestId)) return { accepted: true }
        if (remoteErrorOf(error) !== undefined) throw error
        if (error instanceof AttachmentError) {
          throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
        }
        const reason = String(error)
        throw new RemoteError('session/agent-busy', `prompt rejected: ${reason}`, { reason })
      }
      return { accepted: true }
    }
    return hasImage ? this.agents.serializeImageAdmission(agent, admit) : admit()
  }

  /** Recover first input acceptance, including claimed or removed messages, from unseen log entries. */
  private hasPromptRequest(session: Session, requestId: SessionRequestId): boolean {
    let receipts = this.promptReceipts.get(session)
    if (receipts === undefined) {
      receipts = { offset: SessionLogOffset(0), messages: new Set(), requests: new Set() }
      this.promptReceipts.set(session, receipts)
    }
    if (receipts.offset !== session.seq) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing prompt retry history read, retained for acceptance recovery.
      for (const event of session.snapshotEvents(receipts.offset)) {
        if (event.type !== 'agent/inbox/spliced' && event.type !== 'user/message') continue
        const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted : [event.data]
        for (const message of messages) {
          if (receipts.messages.has(message.id)) continue
          receipts.messages.add(message.id)
          // A copied input is not a new request in the child, even if later reinserted there.
          if (event.seq < session.inheritedEventCount) continue
          const source = message.source
          if ((source.kind === 'user' || source.kind === 'retry') && 'rpcId' in source) receipts.requests.add(source.rpcId)
        }
      }
      receipts.offset = session.seq
    }
    return receipts.requests.has(requestId)
  }

  private async requireImageModel(agent: Agent): Promise<void> {
    const current = agent.model.current()
    if (current === undefined) return
    const model = await this.ctx.llm.resolveModelInfo(current.provider, current.model)
    if (model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
      throw new RemoteError(
        'session/attachment-invalid',
        `Model "${current.model}" does not support image input.`,
        { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
      )
    }
  }

  private async requireModel(selection: Pick<AgentModelSelection, 'provider' | 'model'>): Promise<void> {
    if (!await modelAvailable(this.ctx, selection)) {
      throw new RemoteError('session/model-unavailable', 'Select an available model before sending a message.',
        { provider: selection.provider, model: selection.model })
    }
  }

  /**
   * Read one durable image using the supplied reference without consulting Session history.
   * @param request - image reference and gateway permission scope; Session existence is not checked.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  async attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    try {
      const stored = await this.ctx.attachments.readImage(request.attachment)
      return {
        attachment: stored.ref,
        data: Buffer.from(stored.data).toString('base64'),
      }
    } catch (error) {
      if (error instanceof AttachmentError) {
        throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
      }
      throw new RemoteError('gateway/internal', 'Unable to read image attachment.', {})
    }
  }

  /**
   * Mutate one pending Inbox occurrence, restoring an ordinary cold Agent when needed.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  async updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    if (request.action.kind === 'edit') {
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- Remote callers can submit untyped JSON.
      if (request.action.content.some(block => block.type !== 'text')) {
        throw new RemoteError(
          'session/attachment-invalid',
          'queue edits accept text content only',
          { reason: 'QUEUE_EDIT_NON_TEXT' },
        )
      }
      if (!hasPromptContent(request.action.content)) {
        throw new RemoteError(
          'gateway/bad-request',
          'queue edit content must include non-whitespace text',
          {},
        )
      }
    }
    const agent = await this.resolveQueueAgent(request)
    const nextTurn = agent.inbox.nextTurn.find(message => message.id === request.itemId)
    const nextStep = agent.inbox.nextStep.find(message => message.id === request.itemId)
    const located = nextTurn === undefined
      ? nextStep === undefined ? undefined : { target: 'next-step' as const, message: nextStep }
      : { target: 'next-turn' as const, message: nextTurn }
    if (located === undefined) {
      throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
    }
    const { target, message } = located
    if (request.action.kind === 'steer' && (target !== 'next-turn' || agent.status !== 'running')) {
      throw new RemoteError('session/steer-unavailable', 'current turn no longer accepts steering', { itemId: request.itemId })
    }
    switch (request.action.kind) {
      case 'edit':
        agent.inbox.replace(request.itemId, freezeMessage<UserMessage>({
          ...message,
          content: request.action.content.map(admitPromptText),
        }))
        break
      case 'remove':
        agent.inbox.remove(request.itemId)
        this.retireQueuedUpload(agent, message.source)
        break
      case 'steer':
        agent.inbox.remove(request.itemId)
        agent.steer(message)
        break
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        assertNever(request.action, 'queue action')
    }
    return { accepted: true }
  }

  /**
   * Move an ordinary queued prompt or transfer its content into a client draft.
   * @param request - scoped item and advanced action after wire validation.
   * @returns the queue revision and ordered original content for a transfer.
   */
  async updateQueueAdvanced(request: SessionUpdateQueueAdvancedRequest): Promise<SessionUpdateQueueValue> {
    const { itemId, action } = request
    if (action.kind === 'transferEdit' && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(action.transferId)) {
      throw new RemoteError('gateway/bad-request', 'transferId must be a random UUID', {})
    }
    if (!isQueueIndex(action.expectedQueueRevision)) {
      throw new RemoteError('gateway/bad-request', 'expectedQueueRevision must be a non-negative safe integer', {})
    }
    const agent = await this.resolveQueueAgent(request)
    const { inbox } = agent
    if (agent.session.header.origin === 'subagent' || inbox.moveNextTurn === undefined || inbox.transferQueueEdit === undefined) {
      throw new RemoteError('session/queue-unsupported', 'This Session does not support advanced queue actions.', {})
    }
    const source = action.kind === 'transferEdit' ? inbox.nextTurn.find(message => message.id === itemId)?.source : undefined
    const mutation = action.kind === 'move'
      ? inbox.moveNextTurn(itemId, action.anchorItemId, action.position, action.expectedQueueRevision)
      : inbox.transferQueueEdit(itemId, action.transferId, action.expectedQueueRevision, action.receiptOnly)
    const value = queueReceipt(itemId, mutation)
    if (mutation.kind === 'applied' && source !== undefined) this.retireQueuedUpload(agent, source)
    try {
      await this.ctx.sessions.flush(agent.session)
    } catch (error: unknown) {
      throw new RemoteError('session/queue-persistence-uncertain', 'Queue change reached the Session but persistence could not be confirmed.', { itemId }, { cause: error })
    }
    return value
  }

  private retireQueuedUpload(agent: Agent, source: MessageSource): void {
    if (source.kind === 'user' && 'rpcId' in source) this.ctx.fileUploads.retirePrompt(agent, source.rpcId)
  }

  private async resolveQueueAgent({ sessionId, itemId }: Pick<SessionUpdateQueueRequest, 'sessionId' | 'itemId'>): Promise<Agent> {
    let agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) {
      const found = await this.agents.resolveAgent(sessionId)
      if ('error' in found) {
        if (found.error.code !== 'session/not-found') throw found.error
        throw queueItemMissing(itemId)
      }
      agent = found.agent
    }
    if (hasApiSessionSubagentOwner(agent.session)) {
      const snapshot = this.ctx.sessionProjections.getProjections(agent.session, ['subagent'])
      if ('error' in snapshot) throw snapshot.error
      const identity = snapshot.values.subagent
      if (identity?.mode !== 'continuable' || !agent.session.isOwnSeq(identity.seq)) {
        throw apiSessionSubagentOwnershipError(sessionId)
      }
    }
    return agent
  }

  /**
   * Cancel one live ordinary Agent while retaining pending inbox work.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  cancel(request: SessionCancelRequest): SessionCancelValue {
    const agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      throw new RemoteError(
        'session/not-found',
        `session "${request.sessionId}" not found (not attached)`,
        { sessionId: request.sessionId },
      )
    }
    if (hasApiSessionSubagentOwner(agent.session)) {
      throw apiSessionSubagentOwnershipError(request.sessionId)
    }
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    return { accepted: true }
  }

  private async resolveAgent(sessionId: SessionId): Promise<Agent> {
    const found = await this.agents.resolveAgent(sessionId)
    if ('error' in found) throw found.error
    return found.agent
  }

  private rejectCreation(error: unknown): never {
    if (remoteErrorOf(error) !== undefined) throw error
    if (error instanceof ApiSessionPresetConflict) {
      throw new RemoteError('agent-preset/conflict', error.message, {
        sessionId: error.sessionId,
        requestedPreset: error.requestedPreset,
      })
    }
    if (error instanceof ApiSessionCwdConflict) {
      throw new RemoteError('session/conflict', error.message, {
        sessionId: error.sessionId,
        requestedCwd: error.requestedCwd,
        ...(error.existingCwd === undefined ? {} : { existingCwd: error.existingCwd }),
      })
    }
    if (error instanceof ApiSessionSubagentOwnership) {
      throw apiSessionSubagentOwnershipError(error.sessionId)
    }
    throw new RemoteError('gateway/internal', `failed to create session: ${String(error)}`, {})
  }

  private async forkWorkspace(source: SessionHeader): Promise<Workspace | undefined> {
    const workspaces = this.ctx.workspaceRegistry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.id))
    // A subagent or side child that is not attached itself belongs with its creator's Workspace.
    if (direct !== undefined || source.parentSession === undefined) return direct
    const lineage = await this.ctx.sessionQuery.traceSession(source.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }
}

function isQueueIndex(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function queueItemMissing(itemId: MessageId): RemoteError<'session/queue-item-not-found'> {
  return new RemoteError('session/queue-item-not-found', 'Queued item is no longer pending.', { itemId })
}

function queueConflict(
  itemId: MessageId,
  reason: 'stale' | 'invalid-anchor' | 'ineligible',
): RemoteError<'session/queue-conflict'> {
  return new RemoteError('session/queue-conflict', 'The queued item changed or cannot accept this operation.', { itemId, reason })
}

function queueReceipt(itemId: MessageId, mutation: InboxQueueMutation | InboxQueueTransfer): SessionUpdateQueueValue {
  switch (mutation.kind) {
    case 'applied':
    case 'unchanged':
    case 'replayed':
      return {
        accepted: true, queueRevision: mutation.queueRevision,
        ...'editContent' in mutation ? { editContent: mutation.editContent } : {},
      }
    case 'missing':
      throw queueItemMissing(itemId)
    case 'receipt-missing':
      throw new RemoteError('session/queue-edit-receipt-not-found', 'No transfer receipt matches this queued item and token.', { itemId })
    case 'stale':
    case 'invalid-anchor':
    case 'ineligible':
      throw queueConflict(itemId, mutation.kind)
    default:
      assertNever(mutation, 'queue mutation')
  }
}

/** Replace each file part with the file or image its staged receipt names. */
function resolvePromptFileReceipts(
  content: SessionPromptRequest['content'],
  staged: (receiptId: FileUploadReceiptId) => StagedAttachment | undefined,
): { readonly content: AttachmentAdmissionPart[]; readonly receiptIds: readonly FileUploadReceiptId[] } {
  const receiptIds = new Set<FileUploadReceiptId>()
  const resolved = content.map((part): AttachmentAdmissionPart => {
    if (part.type !== 'file') return part
    const attachment = staged(part.receiptId)
    if (attachment === undefined) {
      throw new RemoteError(
        'session/attachment-invalid',
        'File was not uploaded for this session.',
        { reason: 'FILE_NOT_STAGED' },
      )
    }
    receiptIds.add(part.receiptId)
    return attachment
  })
  return { content: resolved, receiptIds: [...receiptIds] }
}
