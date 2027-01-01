import type { Context } from '@deepseek-ai/cordis'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionDraftValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { IWorkspaces, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionHost, SessionHostRef } from './session-hosts.ts'
import { markHero, type HeroAttempt } from './pending-hero.ts'

/** Draft summary and revision information available before loading the document. */
export interface DraftRow {
  readonly generation?: string
  readonly configured?: boolean
  readonly sessionId: SessionId
  readonly version: number
  readonly updatedAt: number
  readonly title?: string
  readonly summary: string
  readonly attachmentCount: number
  readonly viewers: number
}

interface DraftTarget { workspaceId: WorkspaceId; sessionId: SessionId; scope: string; generation?: string }
interface Navigation {
  sent(): void
  current(): SessionId | undefined
  open(id: SessionId): void
  connect(workspaceId: WorkspaceId, openRequestId: string, signal: AbortSignal, preset?: string): Promise<void>
}
/** Initial Workspace and Host selection for a newly opened draft picker. */
export interface PickerRequest { workspaceId?: WorkspaceId; host?: SessionHostRef }

/** Per-window interruption stack and retry identity. No draft bodies are kept by navigation. */
export class DraftNavigation {
  /** Current picker request, or null while the dialog is closed. */
  readonly picker = createSnapshotStore<PickerRequest | null>(null)
  /** Whether this window has a saved draft to return to. */
  readonly canReturn = createSnapshotStore(false)
  private readonly stack: DraftTarget[] = []
  private pending?: { key: string; task: Promise<void> }
  private retry?: { key: string; id: string }
  private active: AbortController | undefined

  constructor(private readonly ctx: Context,
    private readonly workspaces: IWorkspaces, private readonly lifetime: AbortSignal, private readonly navigation: Navigation) {}

  private workspace(id = this.navigation.current()): WorkspaceId | undefined {
    return id === undefined ? undefined : this.workspaces.list.getSnapshot().items.find(w => w.sessionIds.includes(id))?.workspaceId
  }

  private unavailable(): Error { return new Error(this.ctx.locale.bind('workspace')('draft.unavailable')) }
  private conflict(): Error { return new Error(this.ctx.locale.bind('workspace')('draft.conflict')) }

  /** Keep legacy navigation independent of the optional Session RPC namespace. */
  private get remote(): ClientRemote['session'] {
    const session = this.ctx.get('remote.session') as ClientRemote['session'] | undefined
    if (!session) throw this.unavailable()
    return session
  }

  /** Open the picker with the current Session's Workspace and Host when known. */
  show(): void {
    this.cancel()
    const workspaceId = this.workspace()
    const host = workspaceId === undefined ? undefined : this.ctx.get('sessionHosts')?.forWorkspace(workspaceId)?.ref
    this.picker.set({ ...workspaceId === undefined ? {} : { workspaceId }, ...host === undefined ? {} : { host } })
  }

  /** Abort active draft navigation and close the picker without clearing return targets. */
  cancel(): void {
    this.active?.abort()
    this.active = undefined
    delete this.pending
    this.picker.set(null)
  }

  private start(): AbortSignal {
    this.active?.abort()
    this.active = new AbortController()
    return AbortSignal.any([this.active.signal, this.lifetime])
  }

  private async flush(id: SessionId, leaving = false): Promise<void> {
    const conversation = this.ctx.get('conversation')
    if (leaving && conversation?.flushForNavigation) return conversation.flushForNavigation(id)
    if (conversation?.flushDraft === undefined) throw this.unavailable()
    await conversation.flushDraft(id)
  }

  private explicitHost(workspaceId: WorkspaceId, ref: SessionHostRef): SessionHost {
    const hosts = this.ctx.get('sessionHosts')
    const host = hosts?.resolve(ref)
    if (!hosts || !host || hosts.forWorkspace(workspaceId) !== host) throw this.unavailable()
    return host
  }

  private async resolveHost(
    workspaceId: WorkspaceId, signal: AbortSignal,
  ): Promise<SessionHost | undefined> {
    const hosts = this.ctx.get('sessionHosts')
    if (!hosts) {
      if (!this.workspaces.list.getSnapshot().items.some(item => item.workspaceId === workspaceId)) throw this.unavailable()
      return undefined
    }
    let owner = hosts.forWorkspace(workspaceId)
    if (!owner) {
      // Prime the local-only ownership index. Never infer ownership from a combined directory.
      await hosts.local.readWorkspaces(signal)
      owner = hosts.forWorkspace(workspaceId)
    }
    if (!owner) throw this.unavailable()
    return owner
  }

  private scope(host: SessionHost | undefined): string {
    return JSON.stringify([host?.ref.providerId, host?.ref.hostId, host?.draftScope])
  }

  private connection(host: SessionHost | undefined): number | undefined {
    if (!host) return undefined
    const hosts = this.ctx.get('sessionHosts')
    if (!hosts || hosts.resolve(host.ref) !== host) throw this.unavailable()
    const directory = hosts.directory.getSnapshot()
    const info = directory.hosts.find(item => item.ref.providerId === host.ref.providerId && item.ref.hostId === host.ref.hostId)
    if (info?.phase !== 'ready' || directory.pendingProviders.includes(host.ref.providerId)) throw this.unavailable()
    return info.generation
  }

  /**
   * Open a blank Session, sharing concurrent requests with identical options.
   * @param workspace - destination Workspace, defaulting to the current Session's Workspace.
   * @param ref - explicit Host, otherwise resolved from Workspace ownership.
   * @param preset - optional Agent preset for the blank Session.
   * @param save - require a saved document or configuration and remember the interrupted Session.
   * @returns A promise that resolves once navigation succeeds and the picker closes.
   */
  create(workspace = this.workspace(), ref?: SessionHostRef, preset?: string, save = false, hero?: HeroAttempt): Promise<void> {
    const current = this.navigation.current()
    if (workspace === undefined || (save && !current)) return Promise.reject(this.unavailable())
    const key = JSON.stringify([ref?.providerId, ref?.hostId, workspace, current, preset, save])
    if (this.pending?.key === key) return this.pending.task
    const signal = this.start()
    const before = AbortSignal.any([signal, this.ctx.layout.beginNavigation()])
    const opening = Promise.withResolvers<void>()
    const task = opening.promise
    this.pending = { key, task }
    const connect = async () => {
      const host = ref ? this.explicitHost(workspace, ref) : await this.resolveHost(workspace, before)
      before.throwIfAborted()
      const scope = this.scope(host)
      const connection = this.connection(host)
      const retryKey = JSON.stringify([key, scope])
      if (hero && (!host || host.draftScope !== hero.scope)) throw this.unavailable()
      const conversation = this.ctx.get('conversation')
      if (current !== undefined && (save || conversation?.flushDraft)) {
        if (save || !hero || !conversation?.input.canLeaveImmediately?.(current)) await this.flush(current, !save)
      }
      before.throwIfAborted()
      const saved = save && current !== undefined ? await this.read(current, before) : undefined
      if (saved && !saved.document && !saved.configured) throw this.unavailable()
      before.throwIfAborted()
      if (current !== this.navigation.current()) throw this.unavailable()
      const generation = save ? saved?.generation : current !== undefined && this.workspace(current) === workspace
        ? this.ctx.get('conversation')?.input.draftReturnGeneration?.(current) : undefined
      if (this.retry?.key !== retryKey) {
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
        this.retry = { key: retryKey, id }
      }
      const openRequestId = this.retry.id
      if (hero) {
        hero.requestId = openRequestId
        markHero('allocate')
      }
      const hosts = this.ctx.get('sessionHosts')
      if (host !== undefined) {
        if (!hosts || hosts.forWorkspace(workspace) !== host || this.connection(host) !== connection
          || this.scope(host) !== scope) throw this.unavailable()
        await hosts.connectHostWorkspace({ host: host.ref, workspaceId: workspace }, {
          openRequestId, signal, ...preset === undefined ? {} : { agentPreset: preset },
        })
      } else {
        if (hosts) throw this.unavailable()
        await this.navigation.connect(workspace, openRequestId, before, preset)
      }
      signal.throwIfAborted()
      delete this.retry
      if ((save || generation !== undefined) && current !== undefined && current !== this.navigation.current()) {
        this.stack.push({ sessionId: current, workspaceId: workspace, scope,
          ...generation === undefined ? {} : { generation },
        })
        this.canReturn.set(true)
      }
      this.picker.set(null)
    }
    opening.resolve(connect().catch((reason: unknown) => {
      // A definitive authorization refusal retires the allocation. Transport loss does not.
      if (this.pending?.task === task && reason instanceof Error && 'rpcError' in reason
        && (reason.rpcError as { code?: string } | undefined)?.code === 'not-shared') delete this.retry
      throw reason
    }).finally(() => { if (this.pending?.task === task) delete this.pending }))
    return task
  }

  /**
   * Consume a return target even when the user opens it from the Session list.
   * @param id - Newly selected Session.
   */
  selected(id: SessionId): void {
    const index = this.stack.findIndex(target => target.sessionId === id)
    if (index < 0) return
    this.stack.splice(index, 1)
    this.canReturn.set(this.stack.length > 0)
  }

  /**
   * Reopen the most recently interrupted Session, retaining its return target on failure.
   * @returns A promise that resolves after updating the return stack.
   */
  async back(): Promise<void> {
    const target = this.stack.at(-1)
    if (!target) throw this.unavailable()
    await this.open(target.sessionId, target.workspaceId, target.scope, target.generation)
    if (this.stack.at(-1) === target) this.stack.pop()
    this.canReturn.set(this.stack.length > 0)
  }

  private allowed(id: SessionId, workspaceId: WorkspaceId): boolean {
    const snapshot = this.workspaces.list.getSnapshot()
    return snapshot.items.some(w => w.workspaceId === workspaceId && w.sessionIds.includes(id))
      && !snapshot.archivedSessionIds.includes(id)
      && this.ctx.remoteAccess.source('session', id, 'session/follow').getSnapshot()
  }

  /**
   * Recheck access and draft identity before switching Sessions.
   * Leaving the current Session uses the navigation flush; explicit save, update and delete keep the strict flush.
   * @param id - Session containing the draft.
   * @param workspaceId - Workspace that must still contain the Session.
   * @param expectedScope - Host and draft scope recorded when the Session was interrupted.
   * @param generation - expected draft generation, when known.
   * @returns A promise that resolves after opening the Session and reporting any intervening send.
   */
  async open(id: SessionId, workspaceId: WorkspaceId, expectedScope?: string, generation?: string): Promise<void> {
    const signal = AbortSignal.any([this.start(), this.ctx.layout.beginNavigation()])
    if (!this.allowed(id, workspaceId)) throw this.unavailable()
    const host = await this.resolveHost(workspaceId, signal)
    const connection = this.connection(host)
    if (expectedScope !== undefined && this.scope(host) !== expectedScope) throw this.unavailable()
    const current = this.navigation.current()
    if (current !== undefined && id !== current) await this.flush(current, true)
    signal.throwIfAborted()
    const draft = await this.read(id, signal, generation)
    signal.throwIfAborted()
    if (!this.allowed(id, workspaceId) || this.connection(host) !== connection) throw this.unavailable()
    const empty = !draft.document && !draft.configured
    if (empty && draft.sentVersion !== draft.version - 1) throw this.unavailable()
    this.navigation.open(id)
    if (empty) this.navigation.sent()
  }

  /**
   * List drafts for unarchived Sessions the caller can follow.
   * @param workspaceId - Workspace to search.
   * @param signal - read lifetime, defaulting to the navigation service lifetime.
   * @returns Accessible draft summaries ordered by most recent update first.
   */
  async list(workspaceId: WorkspaceId, signal: AbortSignal = this.lifetime): Promise<readonly DraftRow[]> {
    const result = await this.remote.listDrafts({ workspaceId }, signal)
    signal.throwIfAborted()
    if (!result.ok) throw new Error(result.error.message)
    return result.value.items.filter(row => this.allowed(row.sessionId, workspaceId)).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * Fetch a draft and verify the identity in the Host response.
   * @param sessionId - Session containing the draft.
   * @param signal - read lifetime, defaulting to the navigation service lifetime.
   * @param generation - expected draft generation, when known.
   * @returns The matching draft snapshot including its document.
   */
  async read(sessionId: SessionId, signal: AbortSignal = this.lifetime, generation?: string): Promise<SessionDraftValue> {
    const result = await this.remote.readDraft({ sessionId,
      ...generation === undefined ? {} : { draftGeneration: generation },
    }, signal)
    signal.throwIfAborted()
    if (!result.ok) throw new Error(result.error.message)
    if (result.value.sessionId !== sessionId || (generation !== undefined && result.value.generation !== generation)) {
      throw this.unavailable()
    }
    return result.value
  }

  /**
   * Rename or clear a draft only if its revision still matches.
   * @param sessionId - Session containing the draft.
   * @param version - version displayed when the action was requested.
   * @param title - new nonblank title, omitted to clear the draft.
   * @param generation - expected draft generation, when known.
   * @returns A promise that resolves after verifying the write or finding the title unchanged.
   */
  async update(sessionId: SessionId, version: number, title?: string, generation?: string): Promise<void> {
    const workspace = this.workspace(sessionId)
    if (workspace === undefined || !this.allowed(sessionId, workspace) || title?.trim() === '') throw this.unavailable()
    if (this.navigation.current() === sessionId) await this.flush(sessionId)
    const current = await this.read(sessionId, this.lifetime, generation)
    if (current.version !== version || (generation !== undefined && current.generation !== generation)
      || !this.allowed(sessionId, workspace)) throw this.conflict()
    if (title !== undefined && current.title === title.trim()) return
    const request = title === undefined
      ? { sessionId, version, document: '', summary: '', attachmentCount: 0 }
      : { sessionId, version, title: title.trim(), document: current.document,
        summary: current.summary, attachmentCount: current.attachmentCount }
    const result = await this.remote.writeDraft({ ...request,
      ...current.generation === undefined ? {} : { draftGeneration: current.generation },
    }, this.lifetime)
    if (!result.ok) throw new Error(result.error.message)
    const saved = result.value
    if (saved.sessionId !== sessionId || saved.version !== version + 1 || saved.document !== request.document
      || (title !== undefined && saved.title !== title.trim())) throw this.conflict()
  }
}
