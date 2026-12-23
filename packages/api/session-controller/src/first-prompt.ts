/** Exact Session placement and first-input receipts for Host callers. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import type { ModelSelection, SessionCreateWithInitialModelRequest, SessionPromptRequest } from './types.ts'

/** A trusted Host caller reserves the exact identity and binds the request ID to its payload. */
export interface SessionFirstPromptRequest extends Omit<SessionCreateWithInitialModelRequest, 'cwd'> {
  readonly workspaceId: WorkspaceId
  readonly prompt: Pick<SessionPromptRequest, 'requestId' | 'content' | 'clientTimeZone'>
}

/** Operation-local checks. A thrown error or rejected promise stops admission and reaches the caller. */
export interface SessionFirstPromptHooks {
  /** Repeated before writes and after preparation. Return synchronously to check revocation in the enqueue call stack. */
  authorize?(): void | Promise<void>
  /** Initialize an unpublished Agent's Session once on creation or cold recovery. */
  beforePublish?(session: Session): void | Promise<void>
  /** Check the attached Session after preparing attachments and before final authorization. */
  beforePrompt?(session: Session): void | Promise<void>
}

/** A confirmed first input, including one already accepted under this request ID. */
export interface SessionFirstPromptValue {
  readonly sessionId: SessionId
  readonly accepted: true
  readonly replayed: boolean
}

const stateSchema = z.object({
  model: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().exactOptional() }).nullable(),
  requestId: z.string().nullable(),
  conflict: z.boolean(),
})

/** Facts fixed at the first inbox insertion, even after the message leaves the queue. */
export type FirstPromptState = z.infer<typeof stateSchema>

function sameModel(recorded: ModelSelection | null | undefined, requested: ModelSelection): boolean {
  return recorded?.provider === requested.provider && recorded.model === requested.model
    && recorded.reasoningEffort === requested.reasoningEffort
}

/** Host-only. Later turns and model switches cannot replace the first receipt or its model. */
export const firstPromptProjection = {
  key: 'sessionFirstPrompt',
  stateVersion: 1,
  stateSchema,
  init: (): FirstPromptState => ({ model: null, requestId: null, conflict: false }),
  apply: (state, event) => {
    if (state.conflict || state.requestId !== null) return state
    if (event.type === 'model/selection') {
      if (state.model === null) return { ...state, model: event.data }
      if (sameModel(state.model, event.data)) return state
      return { ...state, conflict: true }
    }
    if (event.type === 'turn/start' || event.type === 'agent-preset/selected') return { ...state, conflict: true }
    if (event.type !== 'agent/inbox/spliced' && event.type !== 'user/message') return state
    const message = event.type === 'user/message' ? event.data : event.data.inserted[0]
    if (message === undefined) return state
    const source = message.source
    if (source.kind !== 'user' || !('rpcId' in source)) return { ...state, conflict: true }
    return { ...state, requestId: source.rpcId }
  },
} satisfies ProjectionDefinition<'sessionFirstPrompt', FirstPromptState>

/** Validates a single reservation at observation, writer acquisition, publication, and enqueue. */
export class FirstPromptAdmission {
  constructor(
    private readonly ctx: Context,
    private readonly receipts: ProjectionHandle<FirstPromptState>,
    readonly request: SessionFirstPromptRequest,
    readonly hooks: SessionFirstPromptHooks,
    readonly workspace: Workspace,
    readonly cwd: string,
    readonly preset: string | undefined,
  ) {}

  /**
   * Check the existing receipt without activating a cold Session or consulting model availability.
   * @returns whether this identity must be created, resumed, or only acknowledged.
   */
  async inspect(): Promise<'new' | 'blank' | 'replay'> {
    const { sessionId } = this.request
    this.checkWorkspace(false)
    const session = this.ctx.sessions.get(sessionId)
    if (session !== undefined) {
      const state = this.receipts.stateOf(session)
      this.checkIdentity(session, state)
      if (state.requestId === null) return 'blank'
      await this.flush(session)
      return 'replay'
    }
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
    } catch (error) {
      if (!(error instanceof SessionQueryError) || error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      if (this.workspace.sessionIds.includes(sessionId)) this.conflict()
      return 'new'
    }
    using observed = observation
    const state = this.inspectData(observed.data)
    if (state.requestId === null) return 'blank'
    if (observed.source === 'live') {
      const live = this.ctx.sessions.get(sessionId)
      if (live === undefined || live.readonlyView() !== observed.data) this.conflict()
      await this.flush(live)
    }
    return 'replay'
  }

  /**
   * Verify the entire observed or write-owned log before activating the Agent.
   * @param data - cold snapshot or newly acquired writer.
   * @returns the first receipt and its recorded model.
   */
  inspectData(data: SessionObservation['data']): FirstPromptState {
    const entry = data.getState(firstPromptProjection.key)
    if (!entry?.meta.registered || entry.meta.error || entry.meta.seq !== data.seq - 1) this.conflict()
    const state = stateSchema.parse(entry.value)
    this.checkIdentity(data, state)
    return state
  }

  /**
   * Reject removed Workspaces, archived Sessions and competing Workspace ownership.
   * @param attached - require membership after attachment, allow a missing entry during setup.
   */
  checkWorkspace(attached: boolean): void {
    this.ctx.fiber.assertActive()
    const { sessionId, workspaceId } = this.request
    const registry = this.ctx.workspaceRegistry
    if (registry.get(workspaceId) !== this.workspace || this.workspace.id !== workspaceId
      || registry.archivedSessionIds.includes(sessionId)
      || (attached && !this.workspace.sessionIds.includes(sessionId))
      || registry.list().some(other => other.id !== workspaceId && other.sessionIds.includes(sessionId))) this.conflict()
  }

  private checkIdentity(
    session: { readonly header: SessionHeader; readonly inheritedEventCount: number }, state: FirstPromptState,
  ): void {
    const { header } = session
    if (header.id !== this.request.sessionId || header.cwd !== this.cwd || header.agentPreset !== this.preset
      || header.origin !== undefined || header.parentSession !== undefined || header.isSeeded || session.inheritedEventCount !== 0
      || state.conflict || !sameModel(state.model, this.request.initialModelSelection)
      || (state.requestId !== null && state.requestId !== this.request.prompt.requestId)) this.conflict()
  }

  /**
   * Ensure this writer still owns the configured blank Session.
   * @param agent - exact writer currently being prepared or used.
   * @param attached - require Workspace membership immediately before enqueue.
   */
  checkBlank(agent: Agent, attached: boolean): void {
    this.checkWorkspace(attached)
    const { session } = agent
    const state = this.receipts.stateOf(session)
    this.checkIdentity(session, state)
    const presets = this.ctx.get('agentPresets')
    if (state.requestId !== null || agent.id !== this.request.sessionId || this.ctx.sessions.get(agent.id) !== session
      || presets?.composedPreset(agent.ctx) !== this.preset
      || !sameModel(agent.model.current(), this.request.initialModelSelection)) this.conflict()
  }

  /**
   * Confirm persisted state before publication or acknowledgement.
   * @param session - live Session whose selected model or accepted prompt must reach storage.
   * @returns when persistence confirms the write.
   */
  async flush(session: Session): Promise<void> {
    try {
      if (await this.ctx.sessions.flush(session)) return
    } catch (cause) {
      throw this.uncertain(cause)
    }
    throw this.uncertain()
  }

  private uncertain(cause?: unknown): RemoteError<'session/prompt-persistence-uncertain'> {
    return new RemoteError('session/prompt-persistence-uncertain', 'Could not confirm first prompt persistence.',
      { sessionId: this.request.sessionId }, { cause })
  }

  /**
   * Reject a reservation that no longer matches the Session.
   * @returns never, the caller must resolve the conflict before retrying.
   */
  conflict(): never {
    const { sessionId } = this.request
    throw new RemoteError('session/reuse-conflict', `session "${sessionId}" does not match the reserved conversation`, { sessionId })
  }
}
