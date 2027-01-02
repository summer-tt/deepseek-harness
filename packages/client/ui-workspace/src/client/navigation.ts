/** Workspace archive and directory UI capability. */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { AccessEffect, RemoteEndpoint } from '@deepseek-ai/dsh-api-remote-access/client'
import type { ClientRemote, DirectoryListing, RemoteFailure, WorkspaceBaseline } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  ISessions,
  SessionCreateError,
  SessionBinding,
  SessionReference,
  SessionTarget,
  SessionListState,
} from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only: pulls the `agentPreset` Session projection value into this program.
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import { createSnapshotStore, windowViewStorage, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type {
  IWorkspaces, WorkspaceId, WorkspaceSnapshot, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { DraftInitializationOptions, SessionInputResolver } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { RowToast } from './contract/slots.ts'
import { pinOrderAccounts, pinOrderSource } from './pin-order.ts'
import { RecentSessionViews, relayHost } from './recent-views.ts'
import { NavigationHistory, type HeroTarget, type DraftVisit } from './navigation-history.ts'
import { LOCAL_HOST_REF } from './session-hosts.ts'
import { windowRestorePolicy, type WorkspaceViewStoreActions } from './stores.ts'
import { HostOpenAttempts, waitForHost } from './host-open-attempts.ts'
import type { SessionHost, SessionHostConnectSignals, SessionHostNavigationAttempt, SessionHostRef, SessionHosts } from './session-hosts.ts'
import { DraftNavigation, type DraftRow } from './draft-navigation.ts'
import { type HeroAttempt, markHero, PendingHero } from './pending-hero.ts'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Keep the previous editor and the incoming blank alive without presenting either. */
    pendingHero: unknown
  }
}

interface MainSelection {
  readonly sessionId?: SessionId
  readonly subagentAddress?: SubagentAddress
  readonly host?: SessionHostRef
  readonly workspaceId?: WorkspaceId
}

/** Content preparation and Agent preset for the Session a Workspace flow opens. */
export interface StartSessionOptions extends DraftInitializationOptions {
  /** Agent preset the Session runs; the Host default when omitted. */
  readonly agentPreset?: string
}

/** Options for opening a Session in the main Conversation. */
export interface OpenSessionOptions {
  /** Reveal a clipped row in the open sidebar when true. Omission or false preserves its scroll position. */
  readonly revealInSidebar?: boolean
}

/** A single navigation's request to scroll the open sidebar to its selected Session. */
export interface SidebarRevealRequest {
  readonly sessionId: SessionId
}

/** Workspace archive and directory operations consumed by Client UI domains. */
export interface UiWorkspace {
  /** Window-local actions. Older clients may not provide shared draft support. */
  showDrafts?(): void
  /**
   * Flush the current draft and open a blank Session in the same Workspace.
   * @returns A promise that resolves once this window can return to the saved draft.
   */
  saveDraftAndStart?(): Promise<void>
  /**
   * Return to the last draft interrupted in this window.
   * @returns A promise that resolves after reopening the Session.
   */
  returnToDraft?(): Promise<void>
  /**
   * Open the Session containing a draft after checking access.
   * @param sessionId - Session to open.
   * @param workspaceId - expected Workspace of the Session.
   * @returns A promise that resolves after the Session opens.
   */
  openDraft?(sessionId: SessionId, workspaceId: WorkspaceId): Promise<void>
  /**
   * List accessible drafts in a Workspace.
   * @param workspaceId - Workspace to search.
   * @returns Draft summaries ordered by most recent update first.
   */
  listDrafts?(workspaceId: WorkspaceId): Promise<readonly DraftRow[]>
  /**
   * Rename a draft while preserving its contents.
   * @param sessionId - Session containing the draft.
   * @param version - expected draft version.
   * @param title - new nonblank title.
   * @param generation - expected draft generation, when known.
   * @returns A promise that resolves when the trimmed title matches the saved title.
   */
  renameDraft?(sessionId: SessionId, version: number, title: string, generation?: string): Promise<void>
  /**
   * Clear a draft while keeping its Session.
   * @param sessionId - Session containing the draft.
   * @param version - expected draft version.
   * @param generation - expected draft generation, when known.
   * @returns A promise that resolves after verifying the cleared draft.
   */
  deleteDraft?(sessionId: SessionId, version: number, generation?: string): Promise<void>
  /**
   * Select a Session and show its Conversation as one UI navigation action.
   * @param target - known Session identity or durable direct-parent subagent address to display.
   * @param options - optional behavior for the visible sidebar in the current window.
   */
  openSession(target: SessionTarget, options?: OpenSessionOptions): void
  /**
   * Connect a Workspace and open its Session unless a later navigation supersedes it.
   * @param workspaceId - target Workspace.
   * @param beforeOpen - optional synchronous preparation for the selected Session,
   * skipped after supersession; a throw aborts the open and releases the retained reference.
   * @param options - choices for the Session the connection creates or reuses.
   * @returns completion; a superseded request may create a Session but does not open it.
   * @throws on failure; a refused creation is also shown through the Workspace
   * notice unless a later navigation or disposal superseded the request.
   */
  openWorkspace(
    workspaceId: WorkspaceId,
    beforeOpen?: (sessionId: SessionId) => void,
    options?: Pick<StartSessionOptions, 'agentPreset'>,
  ): Promise<void>
  /**
   * Fork a Session without changing the current selection.
   * @param sessionId - source Session.
   * @param onCreated - observer before the optional child-title update.
   * @param options - optional migration permission (omission keeps the Host default) and inclusive event cut.
   * @returns the child SessionId after creation and inherited-title increment.
   */
  forkSession(
    sessionId: SessionId,
    onCreated?: (childId: SessionId) => void,
    options?: Pick<Parameters<ISessions['fork']>[0], 'allowMigration' | 'atSeq'>,
  ): Promise<SessionId>
  /**
   * Resolve the Session for a new conversation in a Workspace: navigation names the first reusable
   * blank member — listed in the Workspace, not archived, and listing no preset or the requested one —
   * and the Host reuses it under the requested preset or its default, creating another Session when it
   * reuses none. Concurrent calls for the same Workspace and preset share one attempt.
   * @param workspaceId - target Workspace.
   * @param options - choices for the created or reused Session.
   * @returns a Session already addressable through the Session Controller.
   */
  connectWorkspace(workspaceId: WorkspaceId, options?: Pick<StartSessionOptions, 'agentPreset'>): Promise<SessionId>
  /**
   * Untargeted New resumes an active draft or restores the last chosen target. Explicit draft initialization keeps the
   * Workspace candidate and initialization policy of connectWorkspace.
   * @param workspaceId - explicit target, bypassing automatic recovery.
   * @param options - initial content, the blank's preset, and `whenDraftExists`, which decides
   * whether existing text or attachments are kept, replaced, or followed by the prompt.
   */
  startSession(workspaceId?: WorkspaceId, options?: StartSessionOptions): void
  /**
   * Record an explicitly applied preset on the current blank Session.
   * @param sessionId - Blank Session that received the preset.
   * @param preset - Identifier of the preset accepted by the Host.
   */
  rememberHeroPreset?(sessionId: SessionId, preset: string): void
  /**
   * Register the latest optional draft opener used by interactive New Session actions.
   * Each registration replaces the previous one, even for the same function; its disposer
   * removes only that registration and never restores an earlier opener.
   * @param open - return true to handle the action in the requested workspace.
   * @returns A disposer that removes this registration when it is still current.
   */
  registerNewSessionDraft?(open: (workspaceId?: WorkspaceId) => boolean): () => void
  /**
   * Show the native empty Conversation.
   * @returns A signal that aborts when another navigation supersedes the draft.
   */
  openSessionDraft?(): AbortSignal
  /**
   * Archive a Session and clear it when it is the current selection.
   * @param sessionId - Session to archive.
   * @param options - `stopActivity` asks the Host to stop the Session's running work instead of refusing.
   */
  archiveSession(sessionId: SessionId, options?: { readonly stopActivity?: boolean }): Promise<void>
  /**
   * Unarchive a Session, restoring it to its recorded Workspace position.
   * @param sessionId - Session to unarchive.
   */
  unarchiveSession(sessionId: SessionId): Promise<void>
  /**
   * Pin a Session on the Host, then lead it in its accounts' saved orders
   * (its Workspace group or Ungrouped, and the flat list). The order write
   * reads the memberships current at completion, so reorders that landed
   * while the Host call was pending keep their positions.
   * @param sessionId - Session to pin.
   */
  pinSession(sessionId: SessionId): Promise<void>
  /**
   * Unpin a Session on the Host; saved positions stay as they are.
   * @param sessionId - Session to unpin.
   */
  unpinSession(sessionId: SessionId): Promise<void>
  /**
   * Archive every unarchived Session of one Workspace and clear the current
   * selection when it is among them. Archives nothing while any of them runs.
   * @param workspaceId - Workspace whose Sessions are archived.
   * @returns the Sessions this call archived, in Workspace order.
   */
  archiveAllSessions(workspaceId: WorkspaceId): Promise<readonly SessionId[]>
  /**
   * Open the Host-native directory picker.
   * @returns the selected directory, or null when cancelled.
   */
  pickDirectory(): Promise<string | null>
  /**
   * List one Host directory level.
   * @param path - directory path; absent selects the Host home.
   * @param signal - cancellation for a superseded scan.
   * @returns directory entries and breadcrumb ancestry.
   */
  listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing>
  /**
   * Create a child directory.
   * @param path - existing parent directory.
   * @param name - child directory name.
   * @returns created absolute path.
   */
  createDirectory(path: string, name: string): Promise<string>
  /**
   * Keep `callback`'s effects installed while the current Peer may call
   * `action` on one Workspace resource, with the semantics of
   * `ctx.remoteAccess.whenAccess`: `useWorkspaceAccess` answers the same
   * question during render.
   * @param workspaceId - the Workspace resource the guarded effects depend on.
   * @param action - endpoint action the guarded effects depend on.
   * @param callback - creates one disposer or an iterable of disposers.
   * @returns idempotent disposer owned by the caller's Cordis fiber.
   */
  whenAccess(workspaceId: WorkspaceId, action: RemoteEndpoint, callback: () => AccessEffect): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Cross-Controller Workspace navigation and directory UI capability. */
    uiWorkspace: UiWorkspace
  }
}

/** Structured directory failure exposed to directory UI consumers. */
export class DirectoryBrowseError extends Error {
  override readonly name = 'DirectoryBrowseError'

  /** @param rpcError - Host directory business failure. */
  constructor(readonly rpcError: RemoteFailure) {
    super(`directory browse failed: ${rpcError.code}: ${rpcError.message}`)
  }
}

/** Implements Workspace archive and directory UI operations. */
class UiWorkspaceService extends Service implements UiWorkspace {
  /** The latest in-flight connection per Workspace; a request joins it only when both name the same preset. */
  private readonly connecting = new Map<WorkspaceId, {
    readonly agentPreset: string | undefined
    readonly attempt: Promise<SessionId>
  }>()
  private readonly lifetime = new AbortController()
  private readonly sidebarReveal = createSnapshotStore<SidebarRevealRequest | undefined>(undefined)
  /** The latest unconsumed reveal request for this window's sidebar. */
  readonly sidebarRevealSource = {
    getSnapshot: () => this.sidebarReveal.getSnapshot(),
    subscribe: (listener: () => void) => this.sidebarReveal.subscribe(listener),
  }

  /**
   * Clear a pending reveal without dismissing a newer navigation's request.
   * @param request - Pending request observed by the sidebar.
   * @returns Whether this request was still current and has been consumed.
   */
  consumeSidebarReveal(request: SidebarRevealRequest): boolean {
    if (this.sidebarReveal.getSnapshot() !== request) return false
    this.sidebarReveal.set(undefined)
    return true
  }

  private readonly restoreWindow = windowRestorePolicy() !== undefined
  /** Delayed Desktop restore notice, cleared on navigation, successful restoration or disposal. */
  readonly waitingSession = createSnapshotStore<{ host?: SessionHostRef } | null>(null)
  private readonly selection = createSnapshotStore<MainSelection>(
    {}, { persist: { name: 'dsh.sessions.current', storage: windowViewStorage } },
  )
  private mainReference: SessionReference | undefined
  private readonly hostOpens = new HostOpenAttempts()
  /** Picker state, return targets and draft operations for this window. */
  readonly drafts: DraftNavigation
  readonly hero = new PendingHero()
  private readonly localDefaults = new WeakSet<HeroAttempt>()
  /** A Host with no chosen Workspace cannot own an editor or a send request. */
  readonly emptyHero = createSnapshotStore<{
    host: SessionHostRef
    previous?: { host: SessionHostRef; scope: string | undefined; workspace: WorkspaceId; title: string; preset: string | undefined }
  } | null>(null)
  private checkingTarget: AbortController | undefined
  private readonly recentViews: RecentSessionViews
  private readonly history = new NavigationHistory()
  private restoringDefault: AbortSignal | undefined
  private cancelRestoreController: AbortController | undefined
  private stopTracking: (() => void) | undefined
  /** Host and recovery options shown when the remembered target cannot open automatically. */
  readonly fallbackHost = createSnapshotStore<{
    host: SessionHostRef
    retry?: boolean
    choice?: { workspace: WorkspaceId; title: string; presets: readonly { id: string; name?: string }[] }
  } | undefined>(undefined)
  private newSessionDraft: { readonly open: (workspaceId?: WorkspaceId) => boolean } | undefined
  private sessionDraftNavigation: AbortSignal | undefined
  private explicitHostNavigationStarted = false
  private restorationNavigation: AbortSignal | undefined

  /**
   * @param ctx - Client root Context.
   * @param directoryPicker - the directory-picking Remote namespace.
   * @param workspaces - pure Workspace Controller.
   * @param sessions - pure Session Controller.
   * @param view - the browser's viewing-store write set (one instance shared with its registration).
   * @param notify - show one notice through the Workspace notice channel.
   * @param recentViewLimit - Host-synced count of recently viewed Sessions needing no attention kept
   * besides the main-view Session; absent until a value arrives, and followed while it changes.
   * @param remoteLiveViewLimit - Per-Host budget for live background history subscriptions.
   * @param resumeAfterArchive - Host-synced preference for returning after archiving the current Session;
   * explicit false disables the return, while an absent value keeps the previous behavior.
   */
  constructor(
    ctx: Context,
    private readonly directoryPicker: ClientRemote['directoryPicker'],
    private readonly workspaces: IWorkspaces,
    private readonly sessions: ISessions,
    private readonly view: Pick<WorkspaceViewStoreActions, 'pinSessionOrder' | 'placeForkOrder'>,
    private readonly notify: (toast: RowToast) => void,
    recentViewLimit: ObservableSnapshot<number | undefined>,
    remoteLiveViewLimit?: ObservableSnapshot<number | undefined>,
    private readonly resumeAfterArchive?: ObservableSnapshot<boolean | undefined>,
  ) {
    super(ctx, 'uiWorkspace')
    this.drafts = new DraftNavigation(ctx, workspaces, this.lifetime.signal, {
      sent: () => { this.notify({ kind: 'draftSent' }) },
      current: () => this.mainReference?.sessionId,
      open: (id) => { this.openSession(id) },
      connect: async (workspaceId, openRequestId, signal, agentPreset) => {
        if (!sessions.allocateBlank) throw new Error('Independent Session allocation unavailable')
        const id = await sessions.allocateBlank({ workspaceId, openRequestId, ...agentPreset === undefined ? {} : { agentPreset } }, signal)
        signal.throwIfAborted()
        await this.bindAllocated(id, signal, () => { signal.throwIfAborted() })
      },
    })
    this.recentViews = new RecentSessionViews(sessions, workspaces, ctx.uiSession.sessionStatus, recentViewLimit, remoteLiveViewLimit)
    ctx.effect(() => {
      const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('dsh.relay.history-pressure.v1') : undefined
      if (channel) channel.onmessage = ({ data }) => {
        if (typeof data === 'string' && /^[a-f0-9]{8}$/u.test(data)) this.recentViews.relieve(data)
      }
      const off = ctx.on('session/stream-pressure', (id) => {
        const host = relayHost(id)
        if (!host) return
        this.recentViews.relieve(host)
        channel?.postMessage(host)
      })
      return () => { off(); channel?.close() }
    }, 'ui-workspace: release idle histories across windows')
    ctx.effect(() => {
      const stop = this.watchNavigation()
      const stopRecentViews = this.recentViews.start()
      return () => {
        stop()
        this.stopTracking?.()
        this.cancelRestoreController?.abort()
        this.lifetime.abort()
        this.hero.finish()
        this.emptyHero.set(null)
        const reference = this.mainReference
        this.mainReference = undefined
        reference?.release()
        stopRecentViews()
      }
    }, 'ui-workspace: Workspace navigation policy')
  }

  connectWorkspace(workspaceId: WorkspaceId, options: Pick<StartSessionOptions, 'agentPreset'> = {}): Promise<SessionId> {
    return this.connectBlank(workspaceId, options)
  }

  /**
   * Complete an explicit Host navigation only after its ordinary Session binding is usable.
   * @param attempt - exact target and request verified by the Host Registry.
   * @param signals - independent wait and target lifetimes.
   * @returns the selected Session ID.
   */
  async connectHostWorkspace(attempt: SessionHostNavigationAttempt, signals: SessionHostConnectSignals): Promise<SessionId> {
    signals.wait?.throwIfAborted()
    signals.target.throwIfAborted()
    this.lifetime.signal.throwIfAborted()
    signals.assertCurrent()
    this.explicitHostNavigationStarted = true
    const navigation = this.ctx.layout.beginNavigation()
    const signal = AbortSignal.any([
      navigation, this.lifetime.signal, signals.target, ...(signals.wait === undefined ? [] : [signals.wait]),
    ])
    const { sessionId } = await waitForHost(this.hostOpens.connect(attempt, signals.target), signal)
    if (this.hero.current?.requestId === attempt.request.openRequestId) markHero('allocated')
    return this.bindAllocated(sessionId, signal, () => { signals.assertCurrent() }, attempt.request.openRequestId)
  }

  private async bindAllocated(
    sessionId: SessionId, signal: AbortSignal, assertCurrent: () => void, requestId?: string,
  ): Promise<SessionId> {
    signal.throwIfAborted()
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('The target Host returned an invalid Session ID')
    assertCurrent()
    const canOpen = this.ctx.remoteAccess.source('session', sessionId, 'session/follow')
    if (!canOpen.getSnapshot()) throw new Error('The Session history is not authorized for this connection')
    const pending = this.hero.current
    const adopting = pending && requestId !== undefined && requestId === pending.requestId
    // Publishing a main view unmounts the sessionless Hero and cancels its Host menu request.
    // Keep the binding private until it is ready to replace the Hero.
    const staged = adopting || (this.checkingTarget !== undefined && (!this.mainReference || this.emptyHero.getSnapshot() !== null))
    const reference = this.sessions.retain(sessionId, { source: staged ? 'pendingHero' : 'mainView', facets: { conversation: true } })
    const revoked = new AbortController()
    let stopAccess: (() => void) | undefined
    try {
      stopAccess = canOpen.subscribe(() => {
        if (!canOpen.getSnapshot()) revoked.abort(new Error('The Session history grant was revoked while opening'))
      })
      const valid = AbortSignal.any([signal, revoked.signal])
      const binding = await waitForHost(reference.ready, valid)
      const input = this.ctx.get('conversation')?.input
      if (adopting) {
        if (binding.sessionId !== sessionId || this.hero.current !== pending) throw new DOMException('Cancelled', 'AbortError')
        markHero('bound')
        if (pending.input.text || pending.input.files.length || pending.composition || pending.picker
          || pending.switching || pending.hostMenu) {
          if (input?.prepareHero) await waitForHost(input.prepareHero(binding), valid)
        }
        // A newer selection gets first choice. Resume this binding if its directory check fails.
        while (pending.composition || pending.picker || pending.switching || pending.hostMenu) {
          await waitForHost(Promise.all([
            pending.composition?.promise, pending.picker?.promise, pending.switching, pending.hostMenu?.promise,
          ]), valid)
        }
      }
      signal.throwIfAborted()
      revoked.signal.throwIfAborted()
      const state = binding.session.getSnapshot()
      if (!canOpen.getSnapshot() || binding.sessionId !== sessionId || !state.blank || state.pendingSubmissions.length > 0
        || state.removed || state.subagent !== null
        || state.openState !== 'open' || state.historyAvailability !== 'confirmed') {
        throw new Error(state.openError?.message ?? 'The selected Host did not open an authorized live Session binding')
      }
      assertCurrent()
      if (adopting) {
        if (this.hero.current !== pending) throw new DOMException('Cancelled', 'AbortError')
        // The Host default can change between discovery and allocation. Only the live binding confirms it.
        if (this.localDefaults.has(pending) && binding.session.projections.faceOf('agentPreset').getSnapshot() !== pending.preset) {
          throw new Error(this.ctx.locale.bind('workspace')('draft.unavailable'))
        }
        if ((pending.input.text || pending.input.files.length) && !input?.adoptHero?.(binding, pending.input)) this.draftPreparationFailed()
        const { sendRequested, text, files } = pending.input
        this.hero.finish(true)
        this.replaceMain(sessionId, signal, 'reveal')
        markHero('selected')
        if (!pending.automatic) this.rememberCreated(pending.workspace, pending.preset)
        if (sendRequested && input && text.trim() && !text.trimStart().startsWith('/') && files.length === 0
          && !this.hero.view.getSnapshot() && this.mainReference?.sessionId === sessionId && canOpen.getSnapshot()
          && this.sessions.binding(sessionId) === binding) {
          const editor = input.for(binding.ctx)
          const draft = editor.state.getSnapshot()
          if (draft.phase === 'plain' && draft.draft === text && !draft.attachmentIds.length) editor.submit('queue', 'enter')
        }
      } else if (staged) this.replaceMain(sessionId, signal, 'reveal')
      else this.commitMain(reference, sessionId, signal, 'reveal')
      // The layout aborts its own navigation token when selection succeeds.
      return sessionId
    } finally {
      stopAccess?.()
      if (this.mainReference !== reference) reference.release()
    }
  }

  /**
   * @param reuse - preset for the reused or created blank.
   */
  private async connectBlank(
    workspaceId: WorkspaceId,
    reuse: Pick<StartSessionOptions, 'agentPreset'>,
  ): Promise<SessionId> {
    const workspace = this.workspaces.list.getSnapshot().items
      .find(item => item.workspaceId === workspaceId)
    if (workspace === undefined) {
      throw new Error(`uiWorkspace.connectWorkspace: unknown workspace ${workspaceId}`)
    }
    const inflight = this.connecting.get(workspaceId)
    if (inflight !== undefined && inflight.agentPreset === reuse.agentPreset) return inflight.attempt

    const attempt = this.createInWorkspace(workspace, reuse).finally(() => {
      if (this.connecting.get(workspaceId)?.attempt === attempt) this.connecting.delete(workspaceId)
    })
    this.connecting.set(workspaceId, { agentPreset: reuse.agentPreset, attempt })
    return attempt
  }

  /** Name the first reusable member blank; a requested preset also skips blanks listing another preset. */
  private createInWorkspace(workspace: WorkspaceView, options: Pick<StartSessionOptions, 'agentPreset'>): Promise<SessionId> {
    const archived = this.workspaces.list.getSnapshot().archivedSessionIds
    const sessions = this.sessions.list.getSnapshot()
    const blank = sessions.ids.find((id) => {
      const summary = sessions.byId[id]
      const listed = summary?.projectionValues?.agentPreset
      return summary !== undefined && summary.blank && summary.cwd === workspace.path
        && workspace.sessionIds.includes(id) && !archived.includes(id)
        && (options.agentPreset === undefined || typeof listed !== 'string' || listed === options.agentPreset)
    })
    return this.createNamed({
      workspaceId: workspace.workspaceId,
      ...(blank === undefined ? {} : { sessionId: blank }),
      ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
    })
  }

  /**
   * Create through the Host. A named blank the Host declined may still read as
   * blank from stale cached list metadata, which hides it from the Session tree;
   * its projections are reloaded so the row reflects its log.
   */
  private async createNamed(request: {
    readonly workspaceId: WorkspaceId
    readonly sessionId?: SessionId
    readonly agentPreset?: string
  }): Promise<SessionId> {
    const sessionId = await this.sessions.create(request.sessionId === undefined ? { ...request, useModelPreferences: true } : request)
    const named = request.sessionId
    if (named !== undefined && named !== sessionId) {
      void this.sessions.refreshProjections(named).catch((reason: unknown) => {
        console.warn('declined blank Session projection reload failed:', reason)
      })
    }
    return sessionId
  }

  /**
   * Reopen a saved blank Session under the preset its log recorded, or under
   * the Host default once that preset no longer activates. Listed values are
   * cached hints that can lag the log after an unclean Host exit, so the
   * Session's projections are reloaded before the preset is read; a Session
   * that still awaits a format migration reloads only those cached hints.
   */
  private async restoreBlank(workspaceId: WorkspaceId, sessionId: SessionId): Promise<SessionId> {
    await this.sessions.refreshProjections(sessionId)
    const recorded = this.sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.agentPreset
    const request = { workspaceId, sessionId }
    if (typeof recorded !== 'string') return this.createNamed(request)
    try {
      return await this.createNamed({ ...request, agentPreset: recorded })
    } catch (error: unknown) {
      const code = sessionCreateErrorOf(error)?.rpcError.code
      if (code !== 'agent-preset/not-found' && code !== 'agent-preset/invalid') throw error
      return this.createNamed(request)
    }
  }

  private cancelDefaultRestore(): void {
    this.restoringDefault = undefined
    this.cancelRestoreController?.abort()
    this.cancelRestoreController = undefined
  }

  openSession(target: SessionTarget, options?: OpenSessionOptions): void {
    this.cancelDefaultRestore()
    this.fallbackHost.set(undefined)
    this.drafts.cancel()
    this.hero.finish()
    this.replaceMain(target, this.lifetime.signal, 'reveal', undefined, options?.revealInSidebar)
  }

  showDrafts(): void {
    this.cancelDefaultRestore()
    this.explicitHostNavigationStarted = true
    this.ctx.layout.beginNavigation()
    this.drafts.show()
  }
  async saveDraftAndStart(): Promise<void> {
    this.cancelDefaultRestore()
    const current = this.mainReference?.sessionId
    await this.drafts.create(undefined, undefined, undefined, true)
    if (current) this.history.forget(current)
  }
  async returnToDraft(): Promise<void> {
    this.cancelDefaultRestore()
    await this.drafts.back()
  }
  /**
   * Open a draft from the selected Workspace.
   * @param id - Session to open.
   * @param workspace - expected Workspace of the Session.
   * @returns A promise that resolves after the Session opens.
   */
  openDraft(id: SessionId, workspace: WorkspaceId): Promise<void> {
    this.cancelDefaultRestore()
    return this.drafts.open(id, workspace)
  }
  /**
   * Read the draft picker rows.
   * @param workspace - Workspace to search.
   * @returns Accessible draft summaries, most recently updated first.
   */
  listDrafts(workspace: WorkspaceId): Promise<readonly DraftRow[]> { return this.drafts.list(workspace) }
  /**
   * Rename the selected draft.
   * @param id - Session containing the draft.
   * @param version - expected draft version.
   * @param title - new nonblank title.
   * @param generation - expected draft generation, when known.
   * @returns A promise that resolves when the saved title matches the trimmed input.
   */
  renameDraft(id: SessionId, version: number, title: string, generation?: string): Promise<void> {
    return this.drafts.update(id, version, title, generation)
  }
  /**
   * Clear the selected draft.
   * @param id - Session containing the draft.
   * @param version - expected draft version.
   * @param generation - expected draft generation, when known.
   * @returns A promise that resolves after verifying the cleared draft.
   */
  deleteDraft(id: SessionId, version: number, generation?: string): Promise<void> {
    return this.drafts.update(id, version, undefined, generation).then(() => { this.history.forget(id) })
  }
  /**
   * Check a Host directory before replacing an in-progress blank Session.
   * @param ref - Host selected in the menu.
   * @param lifetime - menu lifetime.
   * @param readTargets - read owned Workspaces from a verified Host connection.
   * @param selected - explicit Workspace, otherwise use the most recent choice.
   * @param preset - requested Agent preset, when present.
   * @returns A promise that settles after selecting the destination or its first Workspace picker.
   */
  async switchHeroHost(ref: SessionHostRef, lifetime: AbortSignal,
    readTargets: (ref: SessionHostRef, signal: AbortSignal) => Promise<WorkspaceBaseline>,
    selected?: WorkspaceId, preset?: string): Promise<void> {
    lifetime.throwIfAborted()
    this.cancelDefaultRestore()
    this.fallbackHost.set(undefined)
    markHero('switch')
    this.checkingTarget?.abort()
    const pending = this.hero.current
    const empty = this.emptyHero.getSnapshot()
    const previous = this.mainReference
    const hosts = this.ctx.get('sessionHosts')
    const owner = hosts?.resolve(ref)
    const scope = owner?.draftScope
    const target = () => {
      const directory = hosts?.directory.getSnapshot()
      if (!directory || directory.pendingProviders.includes(ref.providerId)) return undefined
      return directory.hosts.find(item => item.ref.providerId === ref.providerId && item.ref.hostId === ref.hostId
        && item.phase === 'ready' && item.capabilities.connectBlank)
    }
    const generation = target()?.generation
    const unavailable = () => new Error(this.ctx.locale.bind('workspace')('draft.unavailable'))
    if (this.hero.cancelSend()) this.notify({ kind: 'sendCancelled' })
    if (!hosts || !owner || generation === undefined) throw unavailable()
    // Starting another navigation would abort the origin before we know if the destination is usable.
    const check = new AbortController()
    this.checkingTarget = check
    const signal = AbortSignal.any([lifetime, this.lifetime.signal, check.signal, ...pending ? [] : [this.ctx.layout.beginNavigation()]])
    const validate = () => {
      if (pending !== this.hero.current || previous !== this.mainReference || empty !== this.emptyHero.getSnapshot()) check.abort()
      else if (hosts.resolve(ref) !== owner || target()?.generation !== generation || owner.draftScope !== scope) check.abort(unavailable())
    }
    const stopHost = hosts.directory.subscribe(validate)
    const stopPending = this.hero.view.subscribe(validate)
    const stopEmpty = this.emptyHero.subscribe(validate)
    const decision = Promise.withResolvers<void>()
    if (pending) pending.switching = decision.promise
    const conversation = this.ctx.get('conversation')
    const origin = previous && !pending && !empty ? previous.sessionId : undefined
    const preview = origin !== undefined && !!conversation?.input.adoptHero && selected === undefined
    const saveOrigin = () => origin === undefined ? undefined
      : conversation?.flushForNavigation?.(origin) ?? conversation?.flushDraft?.(origin)
    let rows: WorkspaceBaseline
    let workspace = selected
    try {
      const flush = preview && !conversation.input.canLeaveImmediately?.(origin) ? saveOrigin() : undefined
      const results = await waitForHost(Promise.all([readTargets(ref, signal), flush]), signal)
      rows = results[0]
      markHero('targets')
      validate()
      signal.throwIfAborted()
      if (selected === undefined && rows.items.length === 0) {
        if (owner !== hosts.local && !owner.renderWorkspaceAdder) throw new Error(this.ctx.locale.bind('workspace')('hero.noWorkspaces'))
      }
      // The original editor may have changed during the directory read.
      if (preview ? conversation.input.canLeaveImmediately?.(origin) === false : rows.items.length === 0) {
        const save = saveOrigin()
        if (save) await waitForHost(save, signal)
        validate()
        signal.throwIfAborted()
      }
      if (rows.items.length > 0) {
        workspace = chooseHeroWorkspace(hosts, owner, rows.items, this.sessions.list.getSnapshot().byId, selected)
        validate()
        signal.throwIfAborted()
        if (workspace === undefined) throw unavailable()
      }
    } catch (error) {
      check.abort()
      throw error
    } finally {
      if (pending?.switching === decision.promise) delete pending.switching
      decision.resolve()
      stopHost()
      stopPending()
      stopEmpty()
      if (this.checkingTarget === check) this.checkingTarget = undefined
    }
    if (workspace === undefined) {
      const origin = this.hero.view.getSnapshot()
      const resume = pending && origin ? {
        host: pending.host, scope: pending.scope, workspace: pending.workspace, title: origin.title, preset: pending.preset,
      } : empty?.previous
      this.explicitHostNavigationStarted = true
      this.drafts.cancel()
      this.hero.finish()
      this.emptyHero.set({ host: ref, ...resume && { previous: resume } })
      if (previous && !pending && !empty) this.keepPrevious(previous)
      this.ctx.layout.selectPanel(null)
      return
    }
    const row = rows.items.find(item => item.workspaceId === workspace)
    if (!row || hosts.forWorkspace(workspace) !== owner) throw unavailable()
    if (preview && previous) {
      const kept = conversation.hasDraftContent?.(previous.sessionId)
      this.explicitHostNavigationStarted = true
      this.drafts.cancel()
      this.hero.begin(workspace, row.originalTitle ?? row.title, owner, preset)
      this.keepPrevious(previous)
      this.ctx.layout.selectPanel(null)
      this.retryHero()
      if (kept) this.notify({ kind: 'draftKept' })
      return
    }
    if (!pending) {
      this.checkingTarget = check
      const cancel = () => {
        if (this.mainReference === previous && this.emptyHero.getSnapshot() === empty && !this.hero.current) this.drafts.cancel()
      }
      const switching = AbortSignal.any([lifetime, check.signal])
      switching.addEventListener('abort', cancel, { once: true })
      try { await this.changeHeroTarget(workspace, ref, preset) }
      finally {
        switching.removeEventListener('abort', cancel)
        if (this.checkingTarget === check) this.checkingTarget = undefined
      }
      return
    }
    this.drafts.cancel()
    this.hero.finish()
    this.hero.begin(workspace, row.originalTitle ?? row.title, owner, preset)
    this.retryHero()
  }

  /**
   * Open a blank Session on the Host selected in the Hero.
   * @param host - explicit destination Host.
   * @param workspace - Workspace on that Host.
   * @param preset - optional Agent preset for the Session.
   * @returns A promise that resolves once the new binding is active.
   */
  createOnHost(host: SessionHostRef, workspace: WorkspaceId, preset?: string): Promise<void> {
    this.cancelDefaultRestore()
    this.checkingTarget?.abort()
    return this.changeHeroTarget(workspace, host, preset)
  }

  private async changeHeroTarget(workspace: WorkspaceId, host?: SessionHostRef, preset?: string): Promise<void> {
    this.cancelDefaultRestore()
    this.fallbackHost.set(undefined)
    const current = this.mainReference?.sessionId
    const kept = current !== undefined && !this.hero.current && this.ctx.get('conversation')?.hasDraftContent?.(current)
    await this.drafts.create(workspace, host, preset)
    this.rememberCreated(workspace, preset)
    if (kept && this.mainReference?.sessionId !== current) this.notify({ kind: 'draftKept' })
  }

  private multipleHosts(): boolean {
    const directory = this.ctx.get('sessionHosts')?.directory.getSnapshot()
    return directory !== undefined && (directory.hosts.length > 1 || directory.pendingProviders.length > 0)
  }

  /**
   * Keep a shared draft on its original Session when the Hero changes Host or Workspace.
   * @param workspaceId - Workspace chosen on the Hero.
   * @param adopt - transfer the previous input in the original single-Host flow.
   */
  async openHeroWorkspace(workspaceId: WorkspaceId, adopt: (id: SessionId) => void): Promise<void> {
    if (!this.sessions.allocateBlank || !this.multipleHosts()) return this.openWorkspace(workspaceId, adopt)
    try {
      await this.changeHeroTarget(workspaceId)
    } catch (error) {
      this.reportDraftFailure(error)
      throw error
    }
  }

  /**
   * Show a Workspace failure notice unless navigation was cancelled with an AbortError.
   * @param reason - error or rejection value from the draft action.
   */
  reportDraftFailure(reason: unknown): void {
    if (reason instanceof Error && reason.name === 'AbortError') return
    this.notify({ kind: 'createFailed', message: creationFailureMessage(reason) })
  }

  openWorkspace(
    workspaceId: WorkspaceId,
    beforeOpen?: (sessionId: SessionId) => void,
    options: Pick<StartSessionOptions, 'agentPreset'> = {},
  ): Promise<void> {
    return this.openWorkspaceSession(workspaceId, beforeOpen, options)
  }

  private async openWorkspaceSession(
    workspaceId: WorkspaceId,
    beforeOpen: ((sessionId: SessionId) => void) | undefined,
    reuse: Pick<StartSessionOptions, 'agentPreset'>,
  ): Promise<void> {
    const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal])
    let sessionId: SessionId
    try {
      sessionId = await this.connectBlank(workspaceId, reuse)
    } catch (error: unknown) {
      // Reported here, not in connectWorkspace: startup restoration calls that
      // directly and stays console-only.
      if (!navigation.aborted) this.notify({ kind: 'createFailed', message: creationFailureMessage(error) })
      throw error
    }
    if (navigation.aborted) return
    this.replaceMain(sessionId, navigation, 'reveal', beforeOpen)
    this.rememberCreated(workspaceId, reuse.agentPreset)
  }

  async forkSession(
    sessionId: SessionId,
    onCreated?: (childId: SessionId) => void,
    options?: Pick<Parameters<ISessions['fork']>[0], 'allowMigration' | 'atSeq'>,
  ): Promise<SessionId> {
    return this.sessions.fork({
      sessionId,
      increaseTitle: true,
      onCreated: (childId) => {
        onCreated?.(childId)
        this.placeFork(childId, sessionId)
      },
      ...options?.allowMigration === undefined ? {} : { allowMigration: options.allowMigration },
      ...options?.atSeq === undefined ? {} : { atSeq: options.atSeq },
    })
  }

  /**
   * Save a Manual fork child directly above its source in each order that lists the source:
   * the source's group or Ungrouped, and the flat list. An order that already saves the child keeps
   * its position. Owner disposal or a pending Workspace list suppresses the write.
   */
  private placeFork(childId: SessionId, sourceId: SessionId): void {
    const { items, pinnedSessionIds, archivedSessionIds, phase } = this.workspaces.list.getSnapshot()
    if (this.lifetime.signal.aborted || phase !== 'ready') return
    this.view.placeForkOrder(
      childId,
      sourceId,
      pinOrderAccounts(items, sourceId),
      pinOrderSource(items, this.sessions.list.getSnapshot(), { pinnedSessionIds, archivedSessionIds }),
    )
  }

  registerNewSessionDraft(open: (workspaceId?: WorkspaceId) => boolean): () => void {
    const registration = { open }
    this.newSessionDraft = registration
    return () => { if (this.newSessionDraft === registration) this.newSessionDraft = undefined }
  }

  openSessionDraft(): AbortSignal {
    this.cancelDefaultRestore()
    this.clearMain()
    const navigation = this.ctx.layout.beginNavigation()
    this.sessionDraftNavigation = navigation
    return navigation
  }

  private async openUntargetedHero(current: SessionId | undefined, valid?: () => boolean): Promise<void> {
    this.explicitHostNavigationStarted = true
    this.drafts.cancel()
    if (current !== undefined) {
      const navigation = valid ? undefined : this.ctx.layout.beginNavigation()
      await this.ctx.get('conversation')?.flushDraft?.(current)
      if (navigation?.aborted || valid?.() === false || this.lifetime.signal.aborted || this.mainReference?.sessionId !== current) return
    }
    if (valid?.() === false || this.lifetime.signal.aborted) return
    this.openSessionDraft()
  }

  /** Show the sessionless Hero while keeping the previous draft's binding available for flush and return. */
  private previewHero(workspace: WorkspaceView, preset?: string, restore?: { localDefault: boolean }): boolean {
    const hosts = this.ctx.get('sessionHosts')
    const previous = this.mainReference
    if (!hosts || !previous || !this.ctx.get('conversation')?.input.adoptHero) return false
    const target = workspace.workspaceId
    const owner = hosts.forWorkspace(target)
      ?? (workspace.sessionIds.includes(previous.sessionId) ? hosts.forSession(previous.sessionId) : undefined)
    if (!owner) return false
    if (this.hero.current?.workspace === target
      && this.hero.current.host.providerId === owner.ref.providerId
      && this.hero.current.host.hostId === owner.ref.hostId
      && this.hero.current.preset === preset) {
      if (this.hero.view.getSnapshot()?.failed) this.retryHero()
      return true
    }
    this.drafts.cancel()
    this.hero.finish()
    this.emptyHero.set(null)
    this.hero.begin(target, workspace.originalTitle ?? workspace.title, owner, preset, restore !== undefined)
    // Publishing the preview can synchronously start another navigation.
    const pending = this.hero.current
    if (!pending || pending.automatic !== (restore !== undefined) || pending.workspace !== target || pending.preset !== preset
      || pending.host.providerId !== owner.ref.providerId || pending.host.hostId !== owner.ref.hostId
      || pending.scope !== owner.draftScope || this.mainReference !== previous) return true
    if (restore?.localDefault && owner === hosts.local) this.localDefaults.add(pending)
    this.keepPrevious(previous)
    this.ctx.layout.selectPanel(null)
    if (this.hero.current === pending) this.retryHero()
    return true
  }

  private keepPrevious(previous: SessionReference): void {
    this.mainReference = this.sessions.retain(this.sessions.subagentAddress(previous.sessionId) ?? previous.sessionId,
      { source: 'pendingHero', facets: { conversation: true } })
    previous.release()
  }

  retryHero(): void {
    const pending = this.hero.current
    if (!pending) return
    this.hero.setFailed(false)
    if (this.hero.current !== pending) return
    // Naming the implicit default would create a configured draft that cannot receive the pending input.
    const preset = this.localDefaults.has(pending) ? undefined : pending.preset
    void this.drafts.create(pending.workspace, pending.host, preset, false, pending).catch((error: unknown) => {
      if (this.hero.current !== pending || this.lifetime.signal.aborted) return
      this.hero.setFailed(true)
      const hosts = this.ctx.get('sessionHosts')
      if (hosts) {
        const ready = () => {
          const directory = hosts.directory.getSnapshot()
          return !directory.pendingProviders.includes(pending.host.providerId)
            && directory.hosts.some(info => info.ref.providerId === pending.host.providerId
              && info.ref.hostId === pending.host.hostId && info.phase === 'ready' && info.capabilities.connectBlank)
        }
        if (!ready()) {
          this.hero.waitForReconnect(hosts.directory, () => {
            if (!ready() || hosts.forWorkspace(pending.workspace)?.draftScope !== pending.scope) return
            this.retryHero()
          })
          return
        }
      }
      if (error instanceof Error && error.name !== 'AbortError' && error.message !== 'Draft unavailable') this.reportDraftFailure(error)
    })
  }

  returnFromHero(): void {
    const previous = this.mainReference
    const empty = this.emptyHero.getSnapshot()
    if (empty) {
      this.drafts.cancel()
      this.emptyHero.set(null)
      const target = empty.previous
      const hosts = this.ctx.get('sessionHosts')
      const owner = target && hosts?.resolve(target.host)
      if (target && owner && owner.draftScope === target.scope && hosts?.forWorkspace(target.workspace) === owner) {
        this.hero.begin(target.workspace, target.title, owner, target.preset)
        this.retryHero()
        return
      }
    }
    if (previous && (empty || this.hero.current)) this.openSession(this.sessions.subagentAddress(previous.sessionId) ?? previous.sessionId)
  }

  private targetOf(id: SessionId, preset?: string, confirmed?: WorkspaceId): HeroTarget | undefined {
    const workspaceId = this.workspaces.list.getSnapshot().items.find(item => item.sessionIds.includes(id))?.workspaceId ?? confirmed
    if (!workspaceId) return undefined
    const hosts = this.ctx.get('sessionHosts')
    const owner = hosts?.forSession(id) ?? hosts?.forWorkspace(workspaceId)
    if (hosts && !owner) return undefined
    const selected = preset ?? this.sessions.list.getSnapshot().byId[id]?.projectionValues?.agentPreset
    return { host: owner?.ref ?? LOCAL_HOST_REF, workspaceId,
      ...(typeof selected === 'string' ? { preset: selected } : {}),
      ...(owner?.draftScope === undefined ? {} : { scope: owner.draftScope }) }
  }

  private rememberCreated(workspace: WorkspaceId, preset?: string): void {
    const id = this.mainReference?.sessionId
    const target = id && this.targetOf(id, preset, workspace)
    if (target && target.workspaceId === workspace) this.history.remember(target)
  }

  /**
   * Update the remembered target and any active draft while the blank is still selected.
   * @param id - Session that received the manual choice.
   * @param preset - Identifier of the applied preset.
   */
  rememberHeroPreset(id: SessionId, preset: string): void {
    if (this.mainReference?.sessionId !== id || !this.sessions.list.getSnapshot().byId[id]?.blank) return
    const target = this.targetOf(id, preset)
    if (!target) return
    this.history.remember(target)
    if (this.history.drafts().some(row => row.id === id)) this.history.activate({ ...target, id })
  }

  // Observe only the displayed editor. A background save must never promote an old visit.
  private track(reference: SessionReference): void {
    this.stopTracking?.()
    const id = reference.sessionId
    const summary = () => this.sessions.list.getSnapshot().byId[id]
    if (summary()?.origin === 'subagent' || this.sessions.subagentAddress(id)) return
    if (summary()?.blank === false) { this.history.visit(id); return }
    void reference.ready.then((binding) => {
      if (this.mainReference !== reference || this.lifetime.signal.aborted) return
      const input: Partial<SessionInputResolver> | undefined = this.ctx.get('conversation')?.input
      const editor = input?.for?.(binding.ctx)
      let nonempty = false
      let sent = false
      let wasBlank = summary()?.blank === true
      const sync = () => {
        if (sent || this.mainReference !== reference || this.hero.current) return
        const row = summary()
        if (!row || row.origin === 'subagent') return
        if (!row.blank) {
          sent = true
          const target = this.targetOf(id)
          if (wasBlank && target) this.history.remember(target)
          this.history.visit(id)
          return
        }
        wasBlank = true
        const state = editor?.state.getSnapshot()
        const content = !!state && (!!state.draft.trim() || state.attachmentIds.length > 0)
        if (content === nonempty) return
        if (content) {
          const target = this.targetOf(id)
          if (!target) return
          this.history.activate({ ...target, id })
        } else this.history.forget(id)
        nonempty = content
      }
      const stops = [editor?.state.subscribe(sync), this.sessions.list.subscribe(sync), this.workspaces.list.subscribe(sync),
        this.ctx.get('sessionHosts')?.directory.subscribe(sync)]
      this.stopTracking = () => { for (const stop of stops) stop?.() }
      sync()
    }, () => { /* A failed open is not a visit. */ })
  }

  private accessible(id: SessionId, blank: boolean): boolean {
    const row = this.sessions.list.getSnapshot().byId[id]
    const list = this.workspaces.list.getSnapshot()
    if (!row || row.blank !== blank || row.origin === 'subagent' || list.archivedSessionIds.includes(id)
      || !list.items.some(item => item.sessionIds.includes(id))
      || !this.ctx.remoteAccess.source('session', id, 'session/follow').getSnapshot()) return false
    const hosts = this.ctx.get('sessionHosts')
    if (!hosts) return true
    const owner = hosts.forSession(id)
    const directory = hosts.directory.getSnapshot()
    return !!owner && !directory.pendingProviders.includes(owner.ref.providerId)
      && directory.hosts.some(info => info.ref.providerId === owner.ref.providerId && info.ref.hostId === owner.ref.hostId
        && info.phase === 'ready')
  }

  private matches(target: HeroTarget): boolean {
    const hosts = this.ctx.get('sessionHosts')
    if (!hosts) return target.host.providerId === LOCAL_HOST_REF.providerId && target.host.hostId === LOCAL_HOST_REF.hostId
    const host = hosts.resolve(target.host)
    return !!host && host.draftScope === target.scope && hosts.forWorkspace(target.workspaceId) === host
  }

  private async resumable(row: DraftVisit, signal: AbortSignal): Promise<boolean> {
    const hosts = this.ctx.get('sessionHosts')
    const generation = () => hosts?.directory.getSnapshot().hosts.find(info => info.ref.providerId === row.host.providerId
      && info.ref.hostId === row.host.hostId)?.generation
    const initial = generation()
    const valid = () => this.accessible(row.id, true) && this.matches(row) && generation() === initial
      && (!hosts || hosts.forSession(row.id) === hosts.resolve(row.host))
      && this.workspaces.list.getSnapshot().items.some(w => w.workspaceId === row.workspaceId && w.sessionIds.includes(row.id))
    if (!valid()) return false
    const read = AbortSignal.any([signal, AbortSignal.timeout(1500)])
    const value = await waitForHost(this.drafts.read(row.id, read), read)
    if (!valid() || !value.document) return false
    const doc = JSON.parse(value.document) as { draft?: { text?: string }; attachments?: unknown[] }
    return !!doc.draft?.text?.trim() || !!doc.attachments?.length
  }

  private defaultHero(): void {
    if (this.hero.current) {
      if (this.hero.view.getSnapshot()?.failed) this.retryHero()
      return
    }
    if (this.restoringDefault) return
    this.cancelRestoreController = undefined
    this.fallbackHost.set(undefined)
    this.explicitHostNavigationStarted = true
    const current = this.mainReference?.sessionId
    const input: Partial<SessionInputResolver> | undefined = this.ctx.get('conversation')?.input
    const binding = current && this.sessions.binding(current)
    const editor = binding ? input?.for?.(binding.ctx) : undefined
    const state = editor?.state.getSnapshot()
    if (current && this.sessions.list.getSnapshot().byId[current]?.blank && state
      && (state.draft.trim() || state.attachmentIds.length)) { editor?.focus(); return }
    const controller = new AbortController()
    const signal = AbortSignal.any([this.lifetime.signal, this.ctx.layout.beginNavigation(), controller.signal])
    const unchanged = () => {
      const now = editor?.state.getSnapshot()
      return !signal.aborted && !controller.signal.aborted && this.mainReference?.sessionId === current && !this.hero.current
        && state?.draftRev === now?.draftRev && state?.attachmentIds.join() === now?.attachmentIds.join()
    }
    this.cancelRestoreController = controller
    const restore = async () => {
      const drafts = this.history.drafts()
      const hosts = this.ctx.get('sessionHosts')
      const preferred = drafts[0]?.host ?? this.history.last()?.host
      if (preferred && hosts?.directory.getSnapshot().pendingProviders.includes(preferred.providerId)) {
        const ready = Promise.withResolvers<void>()
        const stop = hosts.directory.subscribe(() => {
          if (!hosts.directory.getSnapshot().pendingProviders.includes(preferred.providerId)) ready.resolve()
        })
        try { await waitForHost(ready.promise, AbortSignal.any([signal, AbortSignal.timeout(500)])) }
        catch { /* A provider still loading is skipped for this navigation. */ }
        finally { stop() }
        if (!unchanged()) return
      }
      for (const row of drafts) {
        if (row.id === current) continue
        try {
          if (!await this.resumable(row, signal)) continue
        } catch { if (!unchanged()) return; continue }
        if (!unchanged()) return
        try { if (current) await this.ctx.get('conversation')?.flushDraft?.(current) }
        catch (reason: unknown) { if (unchanged()) throw reason; return }
        if (!unchanged()) return
        if (!this.accessible(row.id, true) || !this.matches(row) || !this.history.drafts().some(active => active.id === row.id)) continue
        this.openSession(row.id)
        return
      }
      if (!unchanged()) return
      const target = this.history.last()
      const owner = target && hosts?.resolve(target.host)
      const workspace = this.workspaces.list.getSnapshot().items.find(w => w.workspaceId === target?.workspaceId)
      const info = target && hosts?.directory.getSnapshot().hosts.find(item => item.ref.providerId === target.host.providerId
        && item.ref.hostId === target.host.hostId)
      const offline = target && (info
        ? info.phase !== 'ready' || !!hosts?.directory.getSnapshot().pendingProviders.includes(target.host.providerId)
        : !!hosts && target.host.providerId !== LOCAL_HOST_REF.providerId)
      if (target && offline) {
        this.fallbackHost.set({ host: info?.ref ?? target.host, retry: true })
        await this.openUntargetedHero(current, unchanged)
        return
      }
      const chooseManually = () => {
        this.fallbackHost.set(owner ? { host: owner.ref } : undefined)
        return this.openUntargetedHero(current, unchanged)
      }
      if (!target || !workspace) return chooseManually()
      const lifetime = owner && hosts?.readLifetime(owner)
      if (hosts && (!owner || !lifetime || !info?.capabilities.connectBlank || owner.draftScope !== target.scope)) {
        return chooseManually()
      }
      const confirmed = () => !lifetime?.aborted && this.history.stillSelected(target) && this.matches(target)
        && this.workspaces.list.getSnapshot().items.some(row => row.workspaceId === target.workspaceId)
      // A reconnect can publish a ready Host before its ownership index is populated.
      // Refresh only the remembered Host. Its directory alone cannot establish unique ownership.
      if (owner && lifetime && !hosts?.forWorkspace(target.workspaceId)) {
        const read = AbortSignal.any([signal, lifetime, AbortSignal.timeout(500)])
        const rows = await readRememberedTarget(() => owner.readWorkspaces(read), read)
        if (!unchanged()) return
        if (!rows?.items.some(row => row.workspaceId === target.workspaceId) || !confirmed()) return chooseManually()
      } else if (lifetime?.aborted || !this.matches(target)) return chooseManually()
      let localDefault = false
      if (owner && lifetime && target.preset) {
        const timeout = AbortSignal.any([signal, lifetime, AbortSignal.timeout(3000)])
        const roster = await readRememberedTarget(() => owner.readAgentPresets(timeout), timeout)
        if (!unchanged()) return
        if (!roster || !confirmed()) return chooseManually()
        const remembered = roster.presets.find(item => item.id === target.preset && !item.broken)
        if (!remembered) {
          this.notify({ kind: 'createFailed', message: `${target.preset}: ${this.ctx.locale.bind('workspace')('hero.pickPreset')}` })
          this.fallbackHost.set({ host: owner.ref, choice: { workspace: target.workspaceId, title: workspace.title,
            presets: roster.presets.filter(item => !item.broken) } })
          await this.openUntargetedHero(current, unchanged)
          return
        }
        localDefault = owner === hosts?.local && remembered.isDefault
      }
      if (!unchanged()) return
      if (this.previewHero(workspace, target.preset, { localDefault })) return
      await this.drafts.create(target.workspaceId, undefined, target.preset)
    }
    this.restoringDefault = signal
    void restore().catch((reason: unknown) => {
      if (!controller.signal.aborted && !this.lifetime.signal.aborted) this.reportDraftFailure(reason)
    }).finally(() => {
      if (this.restoringDefault === signal) {
        this.restoringDefault = undefined
        this.cancelRestoreController = undefined
      }
    })
  }

  startSession(workspaceId?: WorkspaceId, options?: StartSessionOptions): void {
    if (!this.hero.current) markHero('start')
    if (options === undefined && this.newSessionDraft?.open.call(this, workspaceId) === true) {
      this.cancelDefaultRestore()
      return
    }
    if (this.sessions.allocateBlank && workspaceId === undefined && options === undefined) {
      this.defaultHero()
      return
    }
    this.cancelDefaultRestore()
    this.fallbackHost.set(undefined)
    const independent = this.sessions.allocateBlank !== undefined && options?.prompt === undefined
      && options?.whenDraftExists === undefined && options?.clearPreviousDraft !== true
    const { agentPreset, ...draft } = options ?? {}
    const draftOptions = options === undefined ? undefined : draft
    const initializeDraft = draftOptions !== undefined && (draftOptions.prompt !== undefined
      || (draftOptions.whenDraftExists ?? (draftOptions.clearPreviousDraft === true ? 'replace' : 'keep')) === 'replace')
    const workspace = this.workspaces.list.getSnapshot()
    const current = this.mainReference?.sessionId
    const currentWorkspace = workspaceId !== undefined || current === undefined
      ? undefined
      : workspace.items.find(item => item.sessionIds.includes(current))
    let target = workspaceId ?? currentWorkspace?.workspaceId
    if (independent && target === undefined && agentPreset === undefined && this.multipleHosts()) {
      // With no current target a recent Workspace could belong to another Host.
      void this.openUntargetedHero(current).catch((reason: unknown) => { this.reportDraftFailure(reason) })
      return
    }
    if (target === undefined && workspace.phase === 'ready') {
      const sessions = this.sessions.list.getSnapshot()
      if (sessions.phase === 'ready') target = recentWorkspace(workspace.items, sessions.byId)
    }
    if (independent && target !== undefined) {
      this.explicitHostNavigationStarted = true
      if (options === undefined) {
        const selected = currentWorkspace ?? workspace.items.find(item => item.workspaceId === target)
        if (selected && this.previewHero(selected)) return
      }
      void this.changeHeroTarget(target, undefined, agentPreset).catch((reason: unknown) => { this.reportDraftFailure(reason) })
      return
    }
    if (target === undefined) {
      if (initializeDraft) {
        this.notify({ kind: 'createFailed', message: this.ctx.locale.bind('workspace')('draft.workspaceRequired') })
        return
      }
      this.clearMain()
      return
    }
    const opening = this.openWorkspace(target, initializeDraft ? (id) => {
      const binding = this.sessions.binding(id)
      if (binding === undefined) this.draftPreparationFailed()
      this.prepareDraft(binding, draftOptions)
    } : undefined, agentPreset === undefined ? {} : { agentPreset })
    void opening.catch(
      (reason: unknown) => { console.warn('new session failed:', reason) },
    )
  }

  private prepareDraft(binding: SessionBinding, options: DraftInitializationOptions): void {
    const conversation = this.ctx.get('conversation')
    if (conversation === undefined) this.draftPreparationFailed()
    if (conversation.input.requestDraftInitialization(binding, options) === 'blocked') this.draftPreparationFailed()
  }

  private draftPreparationFailed(): never {
    const message = this.ctx.locale.bind('workspace')('draft.initializationFailed')
    this.notify({ kind: 'createFailed', message })
    throw new Error(message)
  }

  async archiveSession(sessionId: SessionId, options: { readonly stopActivity?: boolean } = {}): Promise<void> {
    await this.workspaces.archiveSession(sessionId, options)
    if (this.mainReference?.sessionId === sessionId) this.afterArchive(sessionId)
  }

  async unarchiveSession(sessionId: SessionId): Promise<void> {
    await this.workspaces.unarchiveSession(sessionId)
  }

  async archiveAllSessions(workspaceId: WorkspaceId): Promise<readonly SessionId[]> {
    const archived = await this.workspaces.archiveAllSessions(workspaceId)
    const current = this.mainReference?.sessionId
    if (current !== undefined && archived.includes(current)) this.afterArchive(current, archived)
    return archived
  }

  async pinSession(sessionId: SessionId): Promise<void> {
    await this.workspaces.pinSession(sessionId)
    const { items, pinnedSessionIds, archivedSessionIds } = this.workspaces.list.getSnapshot()
    this.view.pinSessionOrder(
      sessionId,
      pinOrderAccounts(items, sessionId),
      pinOrderSource(items, this.sessions.list.getSnapshot(), { pinnedSessionIds, archivedSessionIds }),
    )
  }

  async unpinSession(sessionId: SessionId): Promise<void> {
    await this.workspaces.unpinSession(sessionId)
  }

  async pickDirectory(): Promise<string | null> {
    const result = await this.directoryPicker.pick()
    if (!result.ok) throw new Error(`directory picker failed: ${result.error.message}`)
    return result.value
  }

  async listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
    const result = await this.directoryPicker.list(path, signal)
    if (!result.ok) throw new DirectoryBrowseError(result.error)
    return result.value
  }

  async createDirectory(path: string, name: string): Promise<string> {
    const result = await this.directoryPicker.createDirectory(path, name)
    if (!result.ok) throw new DirectoryBrowseError(result.error)
    return result.value
  }

  whenAccess(workspaceId: WorkspaceId, action: RemoteEndpoint, callback: () => AccessEffect): () => void {
    // `ctx.get` traces the service to the caller's Context, which then owns the controller.
    const access = this.ctx.get('remoteAccess')
    /* v8 ignore next -- this plugin injects remoteAccess, so the service is active while uiWorkspace is reachable. */
    if (access === undefined) throw new Error('ui-workspace: whenAccess requires the remoteAccess service')
    return access.whenResourceAccess('workspace', workspaceId, action, callback)
  }

  // The Session may be selected before either the Host directory or Workspace list arrives.
  // Enrich only the currently displayed target. A partial list on disconnect must not erase it.
  private rememberLocation(selection: MainSelection): MainSelection {
    const id = selection.sessionId
    if (!this.restoreWindow || !id || selection.subagentAddress || (selection.host && selection.workspaceId)) return selection
    const host = selection.host ?? this.ctx.get('sessionHosts')?.forSession(id)?.ref
    const workspaceId = selection.workspaceId
      ?? this.workspaces.list.getSnapshot().items.find(item => item.sessionIds.includes(id))?.workspaceId
    if (host === selection.host && workspaceId === selection.workspaceId) return selection
    return {
      ...selection, ...(host && { host: { providerId: host.providerId, hostId: host.hostId } }), ...(workspaceId && { workspaceId }),
    }
  }

  private locationReady(saved: MainSelection, workspace: WorkspaceSnapshot, id: SessionId): boolean {
    if (saved.workspaceId && !workspace.items.some(item => item.workspaceId === saved.workspaceId && item.sessionIds.includes(id))) {
      return false
    }
    const ref = saved.host
    if (!ref) return true
    const hosts = this.ctx.get('sessionHosts')
    const directory = hosts?.directory.getSnapshot()
    if (!hosts || !directory || directory.pendingProviders.includes(ref.providerId)) return false
    const owner = hosts.forSession(id)
    return owner?.ref.providerId === ref.providerId && owner.ref.hostId === ref.hostId
      && directory.hosts.some(info => info.ref.providerId === ref.providerId && info.ref.hostId === ref.hostId && info.phase === 'ready')
  }

  private watchNavigation(): () => void {
    let initial: 'waiting' | 'connecting' | 'done' = 'waiting'
    const restored: unknown = this.selection.getSnapshot()
    if (this.restoreWindow && (typeof restored !== 'object' || restored === null || Array.isArray(restored)
      || ('sessionId' in restored && typeof restored.sessionId !== 'string')
      || ('workspaceId' in restored && typeof restored.workspaceId !== 'string')
      || ('host' in restored && (typeof restored.host !== 'object' || restored.host === null
        || !('providerId' in restored.host) || typeof restored.host.providerId !== 'string'
        || !('hostId' in restored.host) || typeof restored.host.hostId !== 'string')))) {
      this.selection.set({})
    }
    const saved = this.selection.getSnapshot()
    const exact = (this.restoreWindow || this.sessions.allocateBlank) && !saved.subagentAddress ? saved.sessionId : undefined
    let observed = false
    let stopGrant: (() => void) | undefined
    const notice = this.restoreWindow && exact !== undefined ? setTimeout(() => {
      this.waitingSession.set(saved.host ? { host: saved.host } : {})
    }, 600) : undefined
    const finish = (): void => {
      initial = 'done'
      if (notice !== undefined) {
        clearTimeout(notice)
        this.waitingSession.set(null)
      }
      stopGrant?.()
      stopGrant = undefined
    }
    const reconcile = (): void => {
      if (this.lifetime.signal.aborted) return
      if (this.clearArchivedCurrent()) return
      if (initial !== 'waiting' || this.explicitHostNavigationStarted || this.restorationNavigation?.aborted === true
        || this.sessionDraftNavigation?.aborted === false) return
      const workspace = this.workspaces.list.getSnapshot()
      const sessions = this.sessions.list.getSnapshot()
      if (workspace.phase !== 'ready' || sessions.phase !== 'ready') return
      if (this.mainReference !== undefined) {
        finish()
        return
      }
      if (exact !== undefined) {
        // A relay summary and the access baseline can arrive independently after both local lists.
        // Desktop snapshots survive transient relay removals while a Host reconnects.
        const present = sessions.byId[exact] !== undefined
        if (this.selection.getSnapshot().sessionId !== exact || workspace.archivedSessionIds.includes(exact)
          || (!this.restoreWindow && observed && !present)) {
          finish()
          return
        }
        observed = present
        if (!present || (this.restoreWindow && !this.locationReady(saved, workspace, exact))) return
        const grant = this.ctx.remoteAccess.source('session', exact, 'session/follow')
        if (!grant.getSnapshot()) {
          stopGrant ??= grant.subscribe(reconcile)
          return
        }
        stopGrant?.()
        stopGrant = undefined
      }
      initial = 'connecting'
      void this.restoreSelection(workspace, sessions).then(
        finish,
        (reason: unknown) => {
          if (this.lifetime.signal.aborted) return
          if (this.restorationNavigation?.aborted && reason instanceof Error && reason.name === 'AbortError') {
            finish()
            return
          }
          initial = 'waiting'
          console.warn('initial Session restoration failed:', reason)
        },
      )
    }

    const locationChanged = (): void => {
      if (this.restoreWindow && this.mainReference) {
        const current = this.selection.getSnapshot()
        const updated = this.rememberLocation(current)
        if (updated !== current) this.selection.set(updated)
      }
      reconcile()
    }
    const disposeWorkspaces = this.workspaces.list.subscribe(locationChanged)
    const disposeSessions = this.sessions.list.subscribe(reconcile)
    if (exact !== undefined || (this.restoreWindow && saved.subagentAddress !== undefined)) {
      this.restorationNavigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal])
      this.restorationNavigation.addEventListener('abort', finish, { once: true })
    }
    if (this.restoreWindow) {
      this.ctx.inject(['sessionHosts'], (scope) => {
        scope.effect(() => scope.sessionHosts.directory.subscribe(locationChanged), 'ui-workspace: Desktop Host restoration')
        locationChanged()
      })
    }
    reconcile()
    return () => {
      this.lifetime.abort()
      disposeSessions()
      disposeWorkspaces()
    }
  }

  private async restoreSelection(workspaces: WorkspaceSnapshot, sessions: SessionListState): Promise<void> {
    const saved = this.selection.getSnapshot()
    if (saved.subagentAddress !== undefined) {
      this.replaceMain(saved.subagentAddress, this.lifetime.signal, 'preserve')
      return
    }
    if (saved.sessionId !== undefined && (this.restoreWindow || this.sessions.allocateBlank !== undefined)) {
      // watchNavigation just checked both membership and the current grant in this call stack.
      this.replaceMain(saved.sessionId, this.restorationNavigation ?? this.lifetime.signal, 'preserve')
      return
    }
    const summary = saved.sessionId === undefined ? undefined : sessions.byId[saved.sessionId]
    const workspace = summary === undefined ? undefined
      : workspaces.items.find(item => item.sessionIds.includes(summary.id))
    if (summary !== undefined && (!summary.blank || workspace === undefined)) {
      this.replaceMain(summary.id, this.lifetime.signal, 'preserve')
      return
    }
    const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal])
    this.restorationNavigation = navigation
    if (this.sessions.allocateBlank) {
      const hosts = this.ctx.get('sessionHosts')
      const last = this.history.last()
      if (hosts && (last?.host.providerId === LOCAL_HOST_REF.providerId || this.history.drafts().length)) {
        try {
          await hosts.local.readWorkspaces(navigation)
        } catch (reason: unknown) {
          if (navigation.aborted || this.lifetime.signal.aborted) return
          console.warn('startup local Workspace directory read failed:', reason)
        }
        if (navigation.aborted || this.restorationNavigation !== navigation) return
      }
      this.defaultHero()
      return
    }
    let sessionId: SessionId | undefined
    if (summary !== undefined && workspace !== undefined && summary.cwd === workspace.path
      && !workspaces.archivedSessionIds.includes(summary.id)) {
      sessionId = await this.restoreBlank(workspace.workspaceId, summary.id)
    }
    let target = workspace?.workspaceId ?? recentWorkspace(workspaces.items, sessions.byId)
    if (target === undefined && workspaces.items.length === 0 && sessions.ids.length === 0) {
      const prepared = await this.initializeDefaultWorkspace(navigation)
      if (navigation.aborted) return
      target = prepared?.workspaceId
    }
    if (sessionId === undefined && target !== undefined) sessionId = await this.connectWorkspace(target)
    if (sessionId !== undefined && !navigation.aborted) {
      this.replaceMain(sessionId, navigation, 'preserve')
    }
  }

  private async initializeDefaultWorkspace(signal: AbortSignal): Promise<WorkspaceView | undefined> {
    try {
      return await this.workspaces.initializeDefault(signal)
    } catch (_error: unknown) {
      if (!signal.aborted) this.notify({ kind: 'defaultWorkspaceFailed' })
      return undefined
    }
  }

  private afterArchive(current: SessionId, archived: readonly SessionId[] = [current]): void {
    const resume = this.resumeAfterArchive?.getSnapshot() !== false
    this.cancelDefaultRestore()
    this.fallbackHost.set(undefined)
    for (const id of archived) this.history.forget(id)
    this.explicitHostNavigationStarted = true
    const previous = resume
      ? this.history.previous().find(id => !archived.includes(id) && this.accessible(id, false))
      : undefined
    // Retaining another Session can synchronously publish the archive snapshot again.
    this.clearMain()
    if (!resume) return
    if (previous) this.openSession(previous)
    else if (this.sessions.allocateBlank) this.defaultHero()
  }

  /** @returns true when an archived current selection was cleared. */
  private clearArchivedCurrent(): boolean {
    const current = this.mainReference?.sessionId
    if (current === undefined
      || !this.workspaces.list.getSnapshot().archivedSessionIds.includes(current)) return false
    this.afterArchive(current)
    return true
  }

  private clearMain(): void {
    this.emptyHero.set(null)
    this.stopTracking?.()
    this.stopTracking = undefined
    if (this.hero.current) {
      this.drafts.cancel()
      this.hero.finish()
    }
    const previous = this.mainReference
    this.mainReference = undefined
    this.sidebarReveal.set(undefined)
    this.selection.set({})
    this.recentViews.show(undefined)
    previous?.release()
    this.ctx.layout.selectPanel(null)
  }

  private replaceMain(
    target: SessionTarget,
    signal: AbortSignal,
    panel: 'reveal' | 'preserve',
    beforeOpen?: (sessionId: SessionId) => void,
    revealInSidebar = false,
  ): void {
    signal.throwIfAborted()
    const reference = this.sessions.retain(target, { source: 'mainView', facets: { conversation: true } })
    this.commitMain(reference, target, signal, panel, beforeOpen, revealInSidebar)
  }

  private commitMain(
    reference: SessionReference,
    target: SessionTarget,
    signal: AbortSignal,
    panel: 'reveal' | 'preserve',
    beforeOpen?: (sessionId: SessionId) => void,
    revealInSidebar = false,
  ): void {
    try {
      signal.throwIfAborted()
      beforeOpen?.(reference.sessionId)
      if (signal.aborted) {
        reference.release()
        return
      }
      const subagentAddress = typeof target === 'string'
        ? this.sessions.subagentAddress(reference.sessionId)
        : target
      this.selection.set(this.rememberLocation({
        sessionId: reference.sessionId,
        ...(subagentAddress === undefined ? {} : { subagentAddress }),
      }))
    } catch (error: unknown) {
      reference.release()
      throw error
    }
    const previous = this.mainReference
    this.hero.finish()
    this.emptyHero.set(null)
    this.mainReference = reference
    this.drafts.selected(reference.sessionId)
    this.fallbackHost.set(undefined)
    this.track(reference)
    // Both main references are held here, so the previous Session moves to the recent views without a gap.
    this.recentViews.show(reference.sessionId)
    previous?.release()
    if (panel === 'reveal') this.ctx.layout.selectPanel(null)
    this.sidebarReveal.set(revealInSidebar ? { sessionId: reference.sessionId } : undefined)
  }

}

// A failed discovery read requires manual selection. Save and allocation errors remain actionable.
async function readRememberedTarget<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  try {
    signal.throwIfAborted()
    return await waitForHost(read(), signal)
  } catch { return undefined }
}

/**
 * `error` as the Session Controller's creation failure, or undefined when it
 * is not one. Client plugin bundles do not share error-class identity, so the
 * name decides.
 */
function sessionCreateErrorOf(error: unknown): SessionCreateError | undefined {
  return error instanceof Error && error.name === 'SessionCreateError' ? error as SessionCreateError : undefined
}

/**
 * The words a failed Session creation is reported in: a Host refusal keeps its
 * stable code and message; any other failure keeps its own message.
 */
function creationFailureMessage(error: unknown): string {
  const refused = sessionCreateErrorOf(error)
  if (refused !== undefined) return `${refused.rpcError.code}: ${refused.rpcError.message}`
  return error instanceof Error ? error.message : String(error)
}

/**
 * Project only candidate timestamps to the optional Host policy. The caller validates the
 * navigation and selected row again after the synchronous callback.
 * @param hosts - current registry verifying ownership and the registration lifetime.
 * @param owner - selected Host adapter.
 * @param rows - directory returned for the current navigation.
 * @param sessions - current per-window Session index.
 * @param selected - explicit user choice, which bypasses the default policy.
 * @returns an owned candidate, or undefined if the policy declined or lost its target.
 */
export function chooseHeroWorkspace(
  hosts: Pick<SessionHosts, 'readLifetime' | 'forSession' | 'forWorkspace'>,
  owner: SessionHost,
  rows: readonly WorkspaceView[],
  sessions: Readonly<Partial<Record<SessionId, { readonly updatedAt: number }>>>,
  selected?: WorkspaceId,
): WorkspaceId | undefined {
  if (selected !== undefined) return selected
  if (owner.selectWorkspace === undefined) return recentWorkspace(rows, sessions)
  const lifetime = hosts.readLifetime(owner)
  if (!lifetime || lifetime.aborted) return undefined
  const current = () => !lifetime.aborted && hosts.readLifetime(owner) === lifetime
  const times = Object.create(null) as Partial<Record<SessionId, { updatedAt: number }>>
  const candidates = []
  for (const row of rows) {
    if (hosts.forWorkspace(row.workspaceId) !== owner) continue
    const sessionIds: SessionId[] = []
    for (const id of row.sessionIds) {
      const summary = sessions[id]
      if (!summary || hosts.forSession(id) !== owner) continue
      sessionIds.push(id)
      times[id] = { updatedAt: summary.updatedAt }
    }
    candidates.push({ workspaceId: row.workspaceId, createdAt: row.createdAt, sessionIds })
  }
  if (!candidates.length || !current()) return undefined
  const ids = new Set(candidates.map(row => row.workspaceId))
  const result = owner.selectWorkspace(candidates, times)
  if (!result || !ids.has(result) || hosts.forWorkspace(result) !== owner || !current()) return undefined
  return result
}

/**
 * Choose the most recently used workspace, preserving Host order on ties.
 * @param workspaces - Available choices for this navigation.
 * @param sessions - Session summaries indexed by public ID.
 * @returns The selected workspace ID, or undefined when there are no choices.
 */
export function recentWorkspace(
  workspaces: readonly WorkspaceView[],
  sessions: Readonly<Partial<Record<SessionId, { readonly updatedAt: number }>>>,
): WorkspaceId | undefined {
  let selected: WorkspaceId | undefined
  let selectedTime = Number.NEGATIVE_INFINITY
  for (const workspace of workspaces) {
    let latest = Number.NEGATIVE_INFINITY
    for (const sessionId of workspace.sessionIds) {
      const session = sessions[sessionId]
      if (session !== undefined) latest = Math.max(latest, session.updatedAt)
    }
    if (latest === Number.NEGATIVE_INFINITY) latest = Date.parse(workspace.createdAt)
    if (selected === undefined || latest > selectedTime) {
      selected = workspace.workspaceId
      selectedTime = latest
    }
  }
  return selected
}

export { UiWorkspaceService }
