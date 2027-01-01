/**
 * Session-bound input registry and default-send routing for Conversation.
 * Each retained Session binding owns one shell, its input listeners, and its
 * catalog subscription. Saved drafts enter the model before the first lookup
 * returns. Browser image drafts can outlive the shell under the same authorization.
 */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { PlanProjection } from '@deepseek-ai/dsh-plan-mode/types'
import type { GoalProjection } from '@deepseek-ai/dsh-goal/types'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type {
  ISessions, PromptError, SessionBinding, SessionFace, SessionReference, SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionHistoryInvalidation, SessionHistoryRoute } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  DraftAttachmentId, DraftAttachmentSerializationResult, DraftInitializationOptions, DraftInitializationResult, InputState,
  InputTriggerController, SessionInputResolver, SessionInput, SubmitOutcome,
} from '../contract/input.ts'
import type { ComposerKeyboard } from '../contract/draft-editor.ts'
import type { DraftFileUploads } from '../contract/slots.ts'
import type { ComposerBlocks } from '../contract/composer-blocks.ts'
import type { InputSubmitMode, SerializedPrompt } from '../contract/composer-submission.ts'
import type { PopupDismissFace } from './facade.ts'
import { SessionInputShell } from './facade.ts'
import { reportMessageSubmission } from './submission-analytics.ts'
import { promptErrorText } from '../image-labels.ts'
import { readConversationDraft } from '../stores.ts'
import { SharedDraft } from './shared-draft.ts'
import type { DraftRemote } from './shared-document.ts'
import type { DraftDelivery, ParkedDraft, SharedAttachmentBindings } from './shared-draft.ts'
import type { AttachmentRegistry } from './shared-files.ts'

/** Structural command face for per-session popup resolution. */
interface CommandFace {
  popupFor(actx: Context): PopupDismissFace
}

/** Optional input-trigger service resolved without importing its implementation. */
interface InputTriggerServiceFace {
  /** @param actx - Session scope. @returns that Session's trigger provider. */
  sessionOf(actx: Context): InputTriggerController
}

/** Attachment-send face resolved lazily to keep hub/service construction acyclic. */
interface ConversationAttachmentFace extends AttachmentRegistry {
  readonly blocks: ComposerBlocks
  readonly fileUploads: ObservableSnapshot<DraftFileUploads>
  sendSession(
    session: SessionFace,
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal?: AbortSignal,
    accept?: () => void,
    quoteRanges?: SerializedPrompt['quoteRanges'],
    delivery?: DraftDelivery,
  ): Promise<SubmitOutcome>
  serializeDraftAttachments(attachmentIds: readonly DraftAttachmentId[]): Promise<DraftAttachmentSerializationResult>
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** An image submission awaiting a Host outcome. */
    composerImageSubmission: unknown
    /** A Session whose composer draft holds attachments, kept without its event connection. */
    draft: unknown
  }
}

/** Whether a draft must keep its Session: it holds browser-owned attachments that nothing can restore. */
function draftNeedsHold(input: InputState, session: SessionSnapshot): boolean {
  return input.attachmentIds.length > 0 && !session.removed
}

/** Per-Session marker that a page unload discarded the draft's browser-owned attachments. */
const UNLOAD_MARK_PREFIX = 'dsh.composer-draft-attachments-unloaded'

/** Record that an unloading page held draft attachments for these Sessions. */
function writeUnloadMarks(sessionIds: readonly SessionId[]): void {
  try {
    for (const sessionId of sessionIds) localStorage.setItem(`${UNLOAD_MARK_PREFIX}.${sessionId}`, '1')
  } catch (error) {
    console.error('conversation draft attachment unload marks could not be saved; a reload cannot report the loss', error)
  }
}

/** Remove one Session's unload marker. @returns whether the marker was present. */
function takeUnloadMark(sessionId: SessionId): boolean {
  try {
    const key = `${UNLOAD_MARK_PREFIX}.${sessionId}`
    const marked = localStorage.getItem(key) !== null
    localStorage.removeItem(key)
    return marked
  } catch (error) {
    console.error('conversation draft attachment unload mark could not be read', error)
    return false
  }
}

function remoteHost(id: SessionId): string | undefined {
  return id.startsWith('zr~') ? /^zr~([0-9a-f]{8})~/u.exec(id)?.[1] ?? '' : undefined
}

interface DraftAuthorization {
  readonly ownerEpoch: string
  readonly route?: SessionHistoryRoute
}

/** A Host directory draft scope confirmed under one Session owner, retained across temporary route loss. */
interface ConfirmedDraftScope {
  readonly ownerEpoch: string
  readonly serverId: string
  readonly side: boolean
  readonly parentId: SessionId | undefined
  readonly draftScope: string
  readonly route?: SessionHistoryRoute
  readonly hostRevision?: string
  /** Whether the directory confirmed this identity while no route was available. */
  readonly verifiedWhileUnavailable: boolean
}

interface DraftDirectoryHostFace {
  readonly ref?: { readonly providerId: string; readonly hostId: string }
  readonly draftScope?: string
}

/** Minimal Session Host directory access used to revalidate formal draft identities. */
interface DraftSessionHostsFace {
  forSession(id: SessionId): DraftDirectoryHostFace | undefined
  readonly directory?: {
    getSnapshot?(): { readonly hosts?: readonly {
      readonly ref: { readonly providerId: string; readonly hostId: string }
      readonly generation?: number
    }[] } | undefined
    subscribe?(listener: () => void): (() => void) | undefined
  }
}

interface DraftDirectoryLookup {
  readonly scope?: string
  readonly hostRevision?: string
}

interface DraftScopeResolution {
  readonly scope?: string
  readonly isolate?: boolean
  readonly blocked?: true
}

/** Non-sensitive per-owner, per-Session marker for a required formal directory scope. */
const FORMAL_MARKER_PREFIX = 'dsh.composer-draft-formal'

/** A rotated route can resume drafts only under the original sharing and cache authorization. */
function sameDraftRoute(previous: SessionHistoryRoute, next: SessionHistoryRoute): boolean {
  return previous.serverId === next.serverId && previous.cacheEpoch === next.cacheEpoch
    && previous.cacheRevision === next.cacheRevision && previous.continuityEpoch === next.continuityEpoch
    && (previous.routeEpoch === next.routeEpoch || !!previous.continuityEpoch)
}

/** Session-addressed input facade registry (SessionInputResolver face + composer-layer extras). */
export class InputHub implements SessionInputResolver {
  private readonly shells = new WeakMap<SessionBinding, SessionInputShell>()
  private readonly mounted = new Map<SessionId, { session: SessionFace; shell: SessionInputShell; syncHold?: () => void }>()
  private readonly parkedImages = new Map<SessionId, DraftAuthorization & {
    readonly ids: readonly DraftAttachmentId[]
    /** Only the grant is parked while the mounted editor still owns its previews. */
    readonly visible?: boolean
    readonly originalOrder?: readonly DraftAttachmentId[]
    readonly queueEdit?: boolean
    readonly failure?: string
    /** Shared draft keys to restore by identity once a replacement binding reads the Host draft. */
    readonly bindings?: SharedAttachmentBindings
  }>()
  private readonly routes = new Map<string, SessionHistoryRoute>()
  private readonly confirmedDraftScopes = new Map<SessionId, ConfirmedDraftScope>()
  /** Draft Sessions whose route continuity broke and that await a fresh directory confirmation. */
  private readonly pendingVerification = new Set<SessionId>()
  /** Persisted per owner and Session marker: this Session requires a formal directory scope. */
  private readonly formalMarkers = new Set<string>()
  private readonly parkedDrafts = new Map<SessionId, ParkedDraft>()
  private readonly finishing = new Map<SharedDraft, SessionId>()
  private readonly retryingReaders = new Set<string>()
  private ownerEpoch: string | undefined
  private suspendedOwner: string | undefined
  private connected = false
  private readonly nativeChecks = new Map<SharedDraft, () => void>()

  /**
   * Look up draft authority without mounting an editor.
   * @param id - Exact routed Session target.
   * @returns The signal revoked when the mounted draft loses authorization.
   */
  draftAuthorization(id: SessionId): AbortSignal | undefined {
    return this.mounted.get(id)?.shell.sharedDraft?.authorizationSignal
  }

  /** Start a fresh authenticated carrier generation before any owner frame. */
  beginDraftConnection(): void {
    this.connected = true
    for (const [shared, check] of this.nativeChecks) {
      shared.beginConnection()
      check()
    }
  }

  async flushDraft(id: SessionId): Promise<void> {
    const shell = this.mounted.get(id)?.shell
    if (!shell) throw new Error('Session is no longer open')
    if (shell.sharedDraft) await shell.sharedDraft.flush()
    else shell.persistCurrentDraft()
  }

  canLeaveImmediately(id: SessionId): boolean {
    const shared = this.mounted.get(id)?.shell.sharedDraft
    return !!shared && !this.parkedImages.has(id) && !shared.blocked && shared.confirmedEditor
  }

  async flushForNavigation(id: SessionId): Promise<void> {
    const shared = this.mounted.get(id)?.shell.sharedDraft
    if (shared && !this.parkedImages.has(id)) await shared.flushForNavigation()
    else await this.flushDraft(id)
  }

  draftReturnGeneration(id: SessionId): string | undefined {
    return this.mounted.get(id)?.shell.sharedDraft?.returnGeneration
  }

  hasDraftContent(id: SessionId): boolean {
    const shell = this.mounted.get(id)?.shell
    return !!shell && (!!shell.sharedDraft?.hasContent || !!shell.snapshot.draft || shell.snapshot.attachmentIds.length > 0)
  }

  private authorizeShared(id: SessionId, fromDirectory = false): void {
    const binding = this.mounted.get(id)
    const shared = binding?.shell.sharedDraft
    const row = this.sessions().list.getSnapshot().byId[id]
    const known = this.confirmedDraftScopes.get(id)
    if (row?.origin === 'subagent' || binding?.session.getSnapshot().removed) {
      this.parkedDrafts.delete(id)
      this.confirmedDraftScopes.delete(id)
      this.pendingVerification.delete(id)
      return
    }
    if (shared === undefined && known === undefined && !this.pendingVerification.has(id)) return
    const grant = this.authorization(id)
    const parked = this.parkedDrafts.get(id)
    const side = row !== undefined ? row.origin === 'side' : known?.side ?? false
    const parentId = row?.parentId ?? known?.parentId
    const route = grant?.route ?? this.routes.get(remoteHost(id) ?? '')
    const hosts = this.rootCtx.get('sessionHosts') as DraftSessionHostsFace | undefined
    const host = hosts?.forSession(id)
    const hostRevision = host === undefined || hosts === undefined ? undefined : this.directoryHostRevision(hosts, host)
    const directory: DraftDirectoryLookup | undefined = host === undefined ? undefined : {
      ...(host.draftScope === undefined ? {} : { scope: host.draftScope }),
      ...(hostRevision === undefined ? {} : { hostRevision }),
    }
    const ownerEpoch = grant?.ownerEpoch ?? this.suspendedOwner ?? this.ownerEpoch
    const resolution = this.resolveDraftScope(id, ownerEpoch, route, side, parentId, directory, fromDirectory)
    if (resolution.isolate) {
      this.parkedDrafts.delete(id)
      shared?.revoke()
      this.releaseDraftSession(id)
    }
    if (shared === undefined) return
    if (resolution.blocked === true || ownerEpoch === undefined) return
    const scope = resolution.scope
    const owner = JSON.stringify([ownerEpoch, route?.serverId, scope, ...(side ? ['side', parentId] : [])])
    if (parked !== undefined) {
      // A formally confirmed writer never adopts a parked snapshot directly: the next Host
      // read must confirm the same draft generation, and the journal is recovered only
      // under that generation's prefix. Legacy connections retain parked recovery.
      if (parked.owner !== owner || this.confirmedDraftScopes.has(id)) this.parkedDrafts.delete(id)
      else if (route?.continuityEpoch && (grant || route.suspended) && this.canRestoreParked(id, route)) {
        this.parkedDrafts.delete(id)
        if (shared.restoreParked(parked)) {
          const images = this.parkedImages.get(id)
          if (images && images.ids.every(key => parked.keys.has(key))) this.parkedImages.set(id, { ...images, ids: [], visible: true })
        }
      }
    }
    if (grant && row) shared.authorize(owner, side)
  }

  /** Fresh directory lookups revise waiting Sessions without requiring a page switch. */
  private directoryChanged(): void {
    for (const id of this.draftSessions()) {
      this.authorizeShared(id, true)
      if (this.parkedImages.has(id)) this.restoreImages(id)
    }
  }

  private directoryHostRevision(hosts: DraftSessionHostsFace, host: DraftDirectoryHostFace): string | undefined {
    const ref = host.ref
    if (ref === undefined) return undefined
    const snapshot = hosts.directory?.getSnapshot?.()
    const info = snapshot?.hosts?.find(entry => entry.ref.providerId === ref.providerId && entry.ref.hostId === ref.hostId)
    if (info?.generation === undefined) return undefined
    return String(info.generation)
  }

  /**
   * Resolve the directory scope for one Session owner. A confirmed formal directory scope is
   * retained across temporary route changes; continuity or a fresh directory confirmation is
   * required before it may authorize a writer again. Legacy connections without a formal
   * directory keep the route-identifier fallback.
   */
  private resolveDraftScope(
    id: SessionId,
    ownerEpoch: string | undefined,
    route: SessionHistoryRoute | undefined,
    side: boolean,
    parentId: SessionId | undefined,
    directory: DraftDirectoryLookup | undefined,
    fromDirectory: boolean,
  ): DraftScopeResolution {
    const serverId = route?.serverId ?? remoteHost(id)
    const directoryScope = directory?.scope
    const known = this.confirmedDraftScopes.get(id)
    let resetIdentity = false
    if (known !== undefined && ownerEpoch !== undefined && serverId !== undefined
      && (known.ownerEpoch !== ownerEpoch || known.serverId !== serverId
        || known.side !== side || (side && known.parentId !== parentId))) {
      this.confirmedDraftScopes.delete(id)
      this.pendingVerification.delete(id)
      resetIdentity = true
    }
    const confirmed = this.confirmedDraftScopes.get(id)
    if (confirmed !== undefined && ownerEpoch !== undefined && serverId !== undefined
      && confirmed.ownerEpoch === ownerEpoch && confirmed.serverId === serverId
      && confirmed.side === side && (!side || confirmed.parentId === parentId)) {
      const pending = this.pendingVerification.has(id)
      if (directoryScope !== undefined) {
        if (pending && directoryScope === confirmed.draftScope) {
          // A directory lookup right after a route change can still return the retired adapter.
          // Only a directory notification whose Host generation advanced proves the same scope.
          const fresh = fromDirectory && directory?.hostRevision !== undefined && directory.hostRevision !== confirmed.hostRevision
          if (!fresh) return { isolate: true, blocked: true }
        }
        const changed = directoryScope !== confirmed.draftScope
        this.confirmedDraftScopes.set(id, {
          ownerEpoch: confirmed.ownerEpoch,
          serverId: confirmed.serverId,
          side: confirmed.side,
          parentId: confirmed.parentId,
          draftScope: directoryScope,
          ...(route?.available ? { route } : confirmed.route === undefined ? {} : { route: confirmed.route }),
          ...(directory?.hostRevision === undefined ? confirmed.hostRevision === undefined ? {} : { hostRevision: confirmed.hostRevision }
            : { hostRevision: directory.hostRevision }),
          verifiedWhileUnavailable: route?.available !== true,
        })
        this.pendingVerification.delete(id)
        this.markFormalRequired(ownerEpoch, id)
        return changed ? { scope: directoryScope, isolate: true } : { scope: directoryScope }
      }
      if (pending) return { isolate: true, blocked: true }
      if (route?.available) {
        if (confirmed.route !== undefined && sameDraftRoute(confirmed.route, route)) {
          this.confirmedDraftScopes.set(id, { ...confirmed, route })
          return { scope: confirmed.draftScope }
        }
        if (confirmed.verifiedWhileUnavailable) {
          this.confirmedDraftScopes.set(id, { ...confirmed, route, verifiedWhileUnavailable: false })
          return { scope: confirmed.draftScope }
        }
        this.pendingVerification.add(id)
        this.markFormalRequired(ownerEpoch, id)
        return { isolate: true, blocked: true }
      }
      // A suspended or absent route cannot authorize reads or writes; keep the confirmed
      // scope so a later continuous reconnect can verify it against the Host.
      return { scope: confirmed.draftScope }
    }
    if (ownerEpoch === undefined) return {}
    if (serverId !== undefined && directoryScope !== undefined) {
      this.confirmedDraftScopes.set(id, {
        ownerEpoch,
        serverId,
        side,
        parentId,
        draftScope: directoryScope,
        ...(route === undefined ? {} : { route }),
        ...(directory?.hostRevision === undefined ? {} : { hostRevision: directory.hostRevision }),
        verifiedWhileUnavailable: route === undefined || !route.available,
      })
      this.pendingVerification.delete(id)
      this.markFormalRequired(ownerEpoch, id)
      return resetIdentity ? { scope: directoryScope, isolate: true } : { scope: directoryScope }
    }
    // A Session that once required a formal directory scope never downgrades to a route UUID.
    if (this.formalMarker(id, ownerEpoch)) return resetIdentity ? { isolate: true, blocked: true } : { blocked: true }
    if (route !== undefined) {
      return resetIdentity
        ? { scope: route.cacheEpoch ?? route.continuityEpoch ?? route.routeEpoch, isolate: true }
        : { scope: route.cacheEpoch ?? route.continuityEpoch ?? route.routeEpoch }
    }
    return resetIdentity ? { isolate: true } : {}
  }

  private canRestoreParked(id: SessionId, route: SessionHistoryRoute): boolean {
    if (this.pendingVerification.has(id)) return false
    const confirmed = this.confirmedDraftScopes.get(id)
    if (confirmed === undefined) return true
    if (confirmed.route === undefined) return false
    return sameDraftRoute(confirmed.route, route)
  }

  private formalKey(ownerEpoch: string, id: SessionId): string {
    return `${FORMAL_MARKER_PREFIX}.${JSON.stringify([ownerEpoch, id])}`
  }

  private formalMarker(id: SessionId, ownerEpoch: string | undefined): boolean {
    if (ownerEpoch === undefined) return false
    const key = this.formalKey(ownerEpoch, id)
    if (this.formalMarkers.has(key)) return true
    try {
      if (localStorage.getItem(key) === null) return false
      this.formalMarkers.add(key)
      return true
    } catch (error) {
      console.error('conversation draft formal directory marker could not be read', error)
      return false
    }
  }

  private markFormalRequired(ownerEpoch: string, id: SessionId): void {
    const key = this.formalKey(ownerEpoch, id)
    if (this.formalMarkers.has(key)) return
    this.formalMarkers.add(key)
    try {
      localStorage.setItem(key, '1')
    } catch (error) {
      console.error('conversation draft formal directory marker could not be saved', error)
    }
  }

  /**
   * Bind retained drafts to the authenticated browser owner.
   * @param ownerEpoch - Host identity for the current authorization.
   */
  authorizeDraftOwner(ownerEpoch: string): void {
    if (this.ownerEpoch === ownerEpoch) return
    // Zen can publish an already-online route before the local owner frame.
    if (this.ownerEpoch !== undefined || (this.suspendedOwner !== undefined && this.suspendedOwner !== ownerEpoch)) {
      this.confirmedDraftScopes.clear()
      this.pendingVerification.clear()
      this.parkedDrafts.clear()
      for (const shared of this.finishing.keys()) shared.suspend()
      for (const { shell } of this.mounted.values()) shell.sharedDraft?.revoke()
      if (this.ownerEpoch !== undefined) this.routes.clear()
    }
    this.suspendedOwner = undefined
    this.ownerEpoch = ownerEpoch
    for (const id of this.draftSessions()) {
      this.authorizeShared(id)
      if (this.parkedImages.get(id)?.ownerEpoch === ownerEpoch) this.restoreImages(id)
      else this.releaseDraftSession(id)
    }
  }

  /** Suspend transfers until the new connection confirms both grants. */
  suspendDraftAuthorization(): void {
    this.connected = false
    for (const shared of this.finishing.keys()) shared.suspend()
    for (const id of this.draftSessions()) {
      this.mounted.get(id)?.shell.sharedDraft?.suspend()
      const host = remoteHost(id)
      if (host !== undefined && !this.routes.get(host)?.continuityEpoch) this.releaseDraftSession(id)
      else this.suspendImages(id)
    }
    this.suspendedOwner ??= this.ownerEpoch
    this.ownerEpoch = undefined
    for (const [host, route] of this.routes) {
      if (route.continuityEpoch) this.routes.set(host, { ...route, available: false, suspended: true })
      else this.routes.delete(host)
    }
  }

  /**
   * Replace a transport route, retaining drafts only across verified continuity.
   * @param route - current sharing and history authorization for one remote Host.
   */
  authorizeDraftRoute(route: SessionHistoryRoute): void {
    const previous = this.routes.get(route.serverId)
    const continuity = previous !== undefined && sameDraftRoute(previous, route)
    if (!route.available || (previous !== undefined && !continuity)) {
      for (const [shared, id] of this.finishing) if (remoteHost(id) === route.serverId) shared.suspend()
    }
    if (route.available) {
      this.routes.set(route.serverId, route)
    } else if (route.revokedCacheEpoch !== undefined) {
      if (previous?.cacheEpoch !== route.revokedCacheEpoch) return
      this.routes.delete(route.serverId)
    } else {
      if (previous?.routeEpoch !== route.routeEpoch) return
      if (route.suspended && route.continuityEpoch && previous.continuityEpoch === route.continuityEpoch) {
        for (const id of this.mounted.keys()) if (remoteHost(id) === route.serverId) {
          this.mounted.get(id)?.shell.sharedDraft?.suspend()
          this.suspendImages(id)
        }
        this.routes.set(route.serverId, { ...previous, available: false, suspended: true })
        return
      }
      this.routes.delete(route.serverId)
    }
    if (!route.available) {
      // Revocation or terminal route end: discard the in-memory identity basis and isolate
      // visible drafts; the persisted marker still requires a formal directory before reuse.
      for (const id of this.draftSessions()) {
        if (remoteHost(id) !== route.serverId) continue
        this.parkedDrafts.delete(id)
        this.confirmedDraftScopes.delete(id)
        this.pendingVerification.delete(id)
        this.mounted.get(id)?.shell.sharedDraft?.revoke()
        this.releaseDraftSession(id)
      }
      return
    }
    for (const id of this.draftSessions()) {
      if (remoteHost(id) !== route.serverId) continue
      const shared = this.mounted.get(id)?.shell.sharedDraft
      const formal = this.confirmedDraftScopes.get(id)
      if (formal !== undefined) {
        const directoryScope = (this.rootCtx.get('sessionHosts') as DraftSessionHostsFace | undefined)?.forSession(id)?.draftScope
        const changedScope = directoryScope !== undefined && directoryScope !== formal.draftScope
        const proven = !this.pendingVerification.has(id) && (changedScope
          || (formal.route !== undefined && sameDraftRoute(formal.route, route))
          || formal.verifiedWhileUnavailable)
        if (!proven) {
          // Continuity is unproven: revoke hides old content and saves a history snapshot,
          // while the formal identity waits for a fresh directory confirmation.
          this.parkedDrafts.delete(id)
          shared?.revoke()
          this.releaseDraftSession(id)
          this.pendingVerification.add(id)
          continue
        }
        this.authorizeShared(id)
        if (previous !== undefined && continuity) this.restoreImages(id)
        else this.releaseDraftSession(id)
        continue
      }
      if (previous !== undefined && !continuity) {
        this.parkedDrafts.delete(id)
        shared?.revoke()
      }
      this.authorizeShared(id)
      if (previous !== undefined && continuity) this.restoreImages(id)
      else this.releaseDraftSession(id)
    }
  }

  /**
   * Erase an image draft when its Session is unshared on the current route.
   * @param invalidation - revoked Session and route identity.
   */
  invalidateDraftRouteSession(invalidation: SessionHistoryInvalidation): void {
    if (this.routes.get(invalidation.serverId)?.routeEpoch === invalidation.routeEpoch
      && remoteHost(invalidation.sessionId) === invalidation.serverId) {
      this.removed(invalidation.sessionId)
    }
  }

  /** Erase image drafts when the browser authorization ends. */
  resetDraftAuthorization(): void {
    this.connected = false
    for (const shared of this.finishing.keys()) shared.suspend()
    this.suspendedOwner = undefined
    this.ownerEpoch = undefined
    this.routes.clear()
    this.confirmedDraftScopes.clear()
    this.pendingVerification.clear()
    for (const id of [...this.draftSessions()]) this.discardDraft(id)
  }

  /**
   * Stop outstanding draft saves, revoke the mounted draft and release session images.
   * @param id - Session that was removed or is no longer authorized.
   */
  removed(id: SessionId): void {
    this.discardDraft(id)
  }

  private discardDraft(id: SessionId): void {
    this.confirmedDraftScopes.delete(id)
    this.pendingVerification.delete(id)
    this.parkedDrafts.delete(id)
    for (const [shared, sessionId] of this.finishing) if (sessionId === id) shared.suspend()
    const shared = this.mounted.get(id)?.shell.sharedDraft
    if (shared) {
      this.nativeChecks.delete(shared)
      shared.revoke()
    }
    this.releaseDraftSession(id)
  }

  private mountedImages(id: SessionId): DraftAttachmentId[] {
    const shell = this.mounted.get(id)?.shell
    const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
    return conversation?.resolveDraftAttachments(shell?.snapshot.attachmentIds ?? [])
      .filter(attachment => attachment.kind === 'image').map(attachment => attachment.id) ?? []
  }

  private suspendImages(id: SessionId): void {
    const mounted = this.mounted.get(id)
    if (!mounted) return
    if (this.parkedImages.has(id) && !mounted.session.getSnapshot().removed) return
    const ids = this.mountedImages(id)
    if (!ids.length) return
    // Without an owner there is no safe parking key. Keep the image in its
    // disabled composer until the binding closes or a new connection clears it.
    if (mounted.shell.sharedDraft?.nativeOnly && !mounted.session.getSnapshot().removed) return
    const grant = this.authorization(id)
    if (!grant || mounted.session.getSnapshot().removed) {
      this.releaseDraftSession(id)
      return
    }
    if (!mounted.shell.editingQueue) {
      // Keep the live attachment list authoritative, including offline removals.
      this.parkedImages.set(id, { ids: [], ...grant, visible: true })
      mounted.syncHold?.()
      return
    }
    this.parkedImages.set(id, { ids, ...grant, queueEdit: true, originalOrder: mounted.shell.snapshot.attachmentIds })
    mounted.shell.sharedDraft?.hideImages(ids)
    mounted.shell.discardAttachments(ids)
  }

  private restoreImages(id: SessionId): void {
    const images = this.parkedImages.get(id)
    const mounted = this.mounted.get(id)
    const grant = this.authorization(id)
    if (!images || !mounted || !grant) return
    if (mounted.session.getSnapshot().removed || images.ownerEpoch !== grant.ownerEpoch || !!images.queueEdit !== mounted.shell.editingQueue
      || (images.route && (!grant.route || !sameDraftRoute(images.route, grant.route)))) {
      this.releaseDraftSession(id)
      return
    }
    if (images.visible) {
      this.parkedImages.delete(id)
      mounted.syncHold?.()
      return
    }
    let ids = images.ids
    let notified = false
    const bindings = images.bindings
    if (bindings) {
      const shared = mounted.shell.sharedDraft
      if (shared?.holdBindings(bindings)) {
        const resolved = this.conversation().resolveDraftAttachments([...bindings.keys.keys()])
        if (images.failure !== undefined && resolved.length > 0) {
          mounted.shell.notify('error', images.failure)
          notified = true
        }
      } else if (shared && !shared.legacy && !shared.closed && !shared.opened) {
        // Authorization or directory confirmation is still pending. Keep the shared images
        // parked instead of presenting unverified previews or capturing them as a new paste.
        return
      } else {
        const shown = new Set(mounted.shell.snapshot.attachmentIds)
        for (const attachmentId of bindings.keys.keys()) {
          if (!shown.has(attachmentId)) this.conversation().releaseDraftAttachment(attachmentId)
        }
      }
      ids = images.ids.filter(attachmentId => !bindings.keys.has(attachmentId))
      if (ids.length === 0) {
        this.parkedImages.delete(id)
        return
      }
      const { bindings: _bindings, ...rest } = images
      this.parkedImages.set(id, { ...rest, ids })
    }
    const present = this.conversation().resolveDraftAttachments(ids)
    if (!mounted.shell.addAttachments(present.map(attachment => attachment.id), images.originalOrder)) return
    mounted.shell.sharedDraft?.hideImages([])
    this.parkedImages.delete(id)
    if (!notified && images.failure !== undefined && present.length > 0) mounted.shell.notify('error', images.failure)
  }

  /**
   * Release mounted and parked images belonging to a draft.
   * @param id Session owning the draft.
   * @param shell Limit queue editor disposal to the original composer.
   */
  releaseDraftSession(id: SessionId, shell?: SessionInputShell): void {
    if (shell && this.mounted.get(id)?.shell !== shell) return
    const images = this.mountedImages(id)
    this.mounted.get(id)?.shell.discardAttachments(images)
    const parked = this.parkedImages.get(id)?.ids ?? []
    this.parkedImages.delete(id)
    const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
    for (const image of [...images, ...parked]) conversation?.releaseDraftAttachment(image)
  }

  private draftSessions(): Set<SessionId> {
    return new Set([...this.mounted.keys(), ...this.parkedImages.keys(), ...this.parkedDrafts.keys(),
      ...this.confirmedDraftScopes.keys(), ...this.pendingVerification])
  }

  private detachShell(session: SessionFace, shell: SessionInputShell): void {
    const id = session.sessionId
    if (session.getSnapshot().removed) {
      this.confirmedDraftScopes.delete(id)
      this.pendingVerification.delete(id)
    }
    const shared = shell.sharedDraft
    const pending = shared?.takePendingBindings()
    const bindings = pending ?? shared?.captureBindings()
    const host = remoteHost(id)
    if (host && this.routes.get(host)?.suspended && this.mounted.get(id)?.shell === shell && !session.getSnapshot().removed) {
      const parked = shared?.park()
      if (parked) this.parkedDrafts.set(id, parked)
    }
    if (shared && !this.finishing.has(shared)) {
      this.nativeChecks.delete(shared)
      this.finishing.set(shared, id)
      void shared.dispose().finally(() => { this.finishing.delete(shared) })
    }
    const drafts = shell.dispose()
    const draftIds = pending ? [...new Set([...drafts, ...pending.keys.keys()])] : drafts
    let suspended: DraftAuthorization | undefined
    if (this.mounted.get(id)?.shell === shell) {
      this.mounted.delete(id)
      const parked = this.parkedImages.get(id)
      if (parked?.visible) {
        suspended = { ownerEpoch: parked.ownerEpoch, ...(parked.route && { route: parked.route }) }
        this.parkedImages.delete(id)
      }
      // A later binding recovers an edited row explicitly from the queue editor's saved record.
      if (this.parkedImages.get(id)?.queueEdit) this.releaseDraftSession(id)
    }
    if (draftIds.length === 0) return
    const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
    if (conversation === undefined) return
    const attachments = conversation.resolveDraftAttachments(draftIds)
    const grant = session.getSnapshot().removed || shell.editingQueue ? undefined : suspended ?? this.authorization(id)
    const images: DraftAttachmentId[] = []
    for (const attachment of attachments) {
      if (grant && attachment.kind === 'image') images.push(attachment.id)
      else conversation.releaseDraftAttachment(attachment.id)
    }
    if (images.length > 0 && grant) {
      const error: PromptError | null = session.getSnapshot().promptError
      const failure = shell.notices.getSnapshot()
      const limits = session.projections.faceOf('imageLimits').getSnapshot() as ImageAttachmentLimits | undefined
      const fallback = failure?.level === 'error' ? failure.text : undefined
      const text = error?.op === 'send' ? promptErrorText(this.t, error.error, limits) : fallback
      const keys = new Map<DraftAttachmentId, string>()
      if (bindings) {
        for (const attachmentId of images) {
          const key = bindings.keys.get(attachmentId)
          if (key) keys.set(attachmentId, key)
        }
      }
      const handoff = bindings && keys.size > 0
        ? { owner: bindings.owner, scope: bindings.scope, generation: bindings.generation, keys }
        : undefined
      this.parkedImages.set(id, {
        ids: images, ...grant, ...text === undefined ? {} : { failure: text },
        ...handoff === undefined ? {} : { bindings: handoff },
      })
    }
  }

  private authorization(id: SessionId): DraftAuthorization | undefined {
    const ownerEpoch = this.ownerEpoch
    if (!ownerEpoch) return undefined
    const host = remoteHost(id)
    if (host === undefined) return { ownerEpoch }
    const route = this.routes.get(host)
    return host && route?.available && route.routeEpoch ? { ownerEpoch, route } : undefined
  }

  /**
   * Check the original queue edit before persisting a change to its attachments.
   * @param id Session with the active composer.
   * @returns Whether the queue editor still owns temporarily hidden images.
   */
  queueImagesHidden(id: SessionId): boolean { return this.parkedImages.get(id)?.queueEdit === true }

  /**
   * Guard draft actions while waiting for reauthorization.
   * @param id Session with the active composer.
   * @returns Whether the route or draft is awaiting authorization.
   */
  draftSuspended(id: SessionId): boolean {
    const host = remoteHost(id)
    return (host !== undefined && this.routes.get(host)?.suspended === true)
      || (this.parkedImages.has(id) && !this.authorization(id))
  }

  private retainImageSubmission(binding: SessionBinding, ids: readonly DraftAttachmentId[]): SessionReference | undefined {
    if (ids.length === 0 || (!this.authorization(binding.sessionId)
      && !this.shells.get(binding)?.sharedDraft?.nativeOnly)) return undefined
    const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
    if (conversation?.resolveDraftAttachments(ids).some(attachment => attachment.kind === 'image') !== true) return undefined
    const child = binding.session.getSnapshot().subagent?.address
    const reference = this.sessions().retain(child ?? binding.sessionId, { source: 'composerImageSubmission' })
    // A reference holds the binding synchronously; image submission itself handles failures.
    void reference.ready.catch(() => {})
    return reference
  }

  /**
   * @param ctx - client root context (services resolved lazily per call — boot order stays free).
   * @param t - conversation-namespace translate thunk (reads the active locale at call time).
   */
  constructor(
    private readonly rootCtx: Context,
    private readonly t: TranslateNS<'conversation'>,
    private readonly stage?: (
      id: SessionId, text: string, ids: readonly DraftAttachmentId[], mode: InputSubmitMode,
      quoteRanges?: SerializedPrompt['quoteRanges'],
    ) => Promise<SubmitOutcome> | undefined,
    private readonly deferCommands?: (id: SessionId) => boolean,
    private readonly queueEditorBusy?: (binding: SessionBinding) => boolean,
    private readonly queueEditorSubmit?: (binding: SessionBinding, mode: InputSubmitMode) => void,
  ) {
    // A page unload discards draft attachments even while the Session is out of view.
    rootCtx.effect(() => {
      const onHide = (): void => { writeUnloadMarks(this.draftHeldSessions()) }
      // A back-forward cache restore keeps the drafts, so the marks just written are stale.
      const onShow = (event: PageTransitionEvent): void => {
        if (!event.persisted) return
        for (const sessionId of this.draftHeldSessions()) takeUnloadMark(sessionId)
      }
      window.addEventListener('pagehide', onHide)
      window.addEventListener('pageshow', onShow)
      return () => {
        window.removeEventListener('pagehide', onHide)
        window.removeEventListener('pageshow', onShow)
      }
    }, 'conversation.input: draft attachment unload marks')
    rootCtx.inject(['sessionHosts'], (scope) => {
      scope.effect(() => {
        const hosts = this.rootCtx.get('sessionHosts') as DraftSessionHostsFace | undefined
        const stop = hosts?.directory?.subscribe?.(() => { this.directoryChanged() })
        return () => { if (typeof stop === 'function') stop() }
      }, 'conversation.input: draft directory revalidation')
    })
  }

  /**
   * Resolve the facade for one session-scope ctx (SessionInputResolver face).
   * @param actx - session-scope context.
   * @returns the resident per-session facade.
   */
  for(actx: Context): SessionInput {
    const sessions = this.sessions()
    const session = sessions.sessionOf(actx)
    const binding = session === undefined ? undefined : sessions.binding(session.sessionId)
    if (binding === undefined || binding.session !== session) {
      throw new Error('conversation.input.for requires a retained Session scope')
    }
    return this.shellFor(binding)
  }

  async prepareHero(binding: SessionBinding): Promise<void> {
    if (this.sessions().binding(binding.sessionId) !== binding) throw new Error('Session is no longer open')
    await this.shellFor(binding).sharedDraft?.prepareHero()
  }

  adoptHero(binding: SessionBinding, input: { text: string; selection: [number, number]; files: readonly File[] }): boolean {
    const id = binding.sessionId
    if (this.sessions().binding(id) !== binding || this.parkedImages.has(id)) return false
    const shell = this.shellFor(binding)
    if (shell.sharedDraft?.canAdoptHero === false || shell.editingQueue
      || this.hasDraftContent(id) || shell.snapshot.phase !== 'plain') return false
    const files = this.conversation().createDrafts(id, input.files, true)
    if (files.length && !shell.addAttachments(files.map(file => file.id))) {
      for (const file of files) this.conversation().releaseDraftAttachment(file.id)
      return false
    }
    shell.setDraft(input.text, input.selection)
    return true
  }

  requestDraftInitialization(binding: SessionBinding, options: DraftInitializationOptions): DraftInitializationResult {
    if (this.sessions().binding(binding.sessionId) !== binding) {
      throw new Error('conversation.input.requestDraftInitialization requires a retained Session binding')
    }
    return this.shellFor(binding).requestDraftInitialization(options)
  }

  /**
   * Resolve the resident shell for an already-retained, addressable Session binding.
   * Draft import completes before return. The Session scope owns input listeners,
   * the inject-managed catalog subscription, and shell teardown.
   * @param binding - session assembly handle.
   * @returns the shell.
   */
  shellFor(binding: SessionBinding): SessionInputShell {
    const existing = this.shells.get(binding)
    if (existing !== undefined) return existing
    const { session, ctx: actx, sessionId } = binding
    // A new binding can be requested before Cordis finishes disposing the old fiber.
    const previous = this.mounted.get(sessionId)
    if (previous !== undefined) this.detachShell(previous.session, previous.shell)
    const shell: SessionInputShell = new SessionInputShell({
      actx,
      retainImageSubmission: ids => this.retainImageSubmission(binding, ids),
      fileUploads: () => this.conversation().fileUploads,
      attachmentFailure: reason => this.t(`shared.${reason}`),
      draftGuard: () => {
        if (this.parkedImages.has(sessionId)) return this.t('offline.attachmentsUnsupported')
        if (this.draftSuspended(sessionId)) return this.t('placeholder.unavailable')
        const reason = shell.sharedDraft?.blockReason
        if (reason) return this.t(`shared.${reason}`)
        return undefined
      },
      submissionState: () => {
        const state = session.getSnapshot()
        const model = session.projections.faceOf('modelSelection').getSnapshot() as ModelSelectionProjection | undefined
        const plan = session.projections.faceOf('plan').getSnapshot() as PlanProjection | undefined
        const goal = session.projections.faceOf('goal').getSnapshot() as GoalProjection | null | undefined
        const agentPreset = session.projections.faceOf('agentPreset').getSnapshot()
        const selection = model?.next ?? model?.lastUsed
        return Object.freeze({
          ...state.blank ? {} : { sessionId: state.sessionId },
          ...selection == null ? {} : { model: Object.freeze({
            provider: selection.provider, name: selection.model,
            ...selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort },
          }) },
          runMode: plan?.active ? 'plan' : goal?.goal.phase === 'active' ? 'goal' : 'default',
          running: state.running,
          newSession: state.blank,
          ...typeof agentPreset === 'string' ? { agentPreset } : {},
        })
      },
      messageSubmitted: (submission) => { reportMessageSubmission(this.rootCtx, submission) },
      inputTriggers: () => this.controller(actx),
      popup: () => this.popup(actx),
      queueEditorBusy: () => this.queueEditorBusy?.(binding) === true,
      queueEditorSubmit: (mode) => { this.queueEditorSubmit?.(binding, mode) },
      inbox: session.projections.faceOf('inbox') as ObservableSnapshot<InboxState | undefined>,
      events: binding.eventSource,
      defaultSink: async (text, attachmentIds, mode, signal, accept, quoteRanges, turn, route) => {
        const shared = shell.sharedDraft
        if (shared && (text !== '' || attachmentIds.length)) {
          const authorization = shared.authorizationSignal
          if (!authorization) throw new Error('Draft unavailable')
          const delivery = await shared.prepare(mode, turn, route)
          signal.throwIfAborted()
          authorization.throwIfAborted()
          if (delivery) return this.conversation().sendSession(session, text, attachmentIds, mode, signal, accept, quoteRanges, delivery)
          // The relay's unsupported response is not an access grant. A lost
          // route must cancel native submission even while attachments serialize.
          signal = AbortSignal.any([signal, authorization])
        }
        return this.stage?.(sessionId, text, attachmentIds, mode, quoteRanges)
          ?? this.sink(session, text, attachmentIds, mode, signal, accept, quoteRanges)
      },
      commandGuard: () => this.deferCommands?.(sessionId) === true ? this.t('offline.commandsUnavailable') : undefined,
      quoteRemoveLabel: () => this.t('quote.remove'),
      session: () => session.getSnapshot(),
      remoteSession: () => remoteHost(sessionId) !== undefined,
      composerBlock: () => this.conversation().blocks.storeFor(session.sessionId).getSnapshot(),
      steerQueue: () => { void this.steerQueue(session, shell) },
      commandAttachments: {
        serialize: async (ids) => {
          const result = await this.conversation().serializeDraftAttachments(ids)
          return result.attachments
        },
        // Asymmetric with serialize on purpose: release settles AFTER the
        // submit RPC, where session teardown may already have unloaded the
        // conversation service (the same tolerance as the scope disposer
        // above); leaked preview URLs then die with the document.
        release: (ids) => {
          const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
          for (const attachmentId of ids) conversation?.releaseDraftAttachment(attachmentId)
        },
        unsupportedNotice: token => this.t('command.attachmentsUnsupported', {
          command: token.trim().replace(/^\//u, ''),
        }),
      },
    })
    this.shells.set(binding, shell)
    this.mounted.set(sessionId, { session, shell })
    // Listeners and the editor belong to the binding. Eligible image IDs move
    // back to the browser owner when that binding is released.
    actx.effect(() => {
      const offs = [
        actx.on('slash/input-begin-command', req =>
          shell.beginCommand(req.claim, req.span) ? true : undefined),
        actx.on('slash/input-insert-reference', req =>
          shell.insertReference(req.reference, req.span) ? true : undefined),
        actx.on('slash/input-consume-token', req =>
          shell.consumeToken(req.guard) ? true : undefined),
        actx.on('slash/input-insert-text', req =>
          shell.insertText(req.text, req.span, req.continue === true) ? true : undefined),
      ]
      return () => {
        for (const off of offs) off()
        this.detachShell(session, shell)
        this.shells.delete(binding)
      }
    }, 'conversation.input: session shell')
    actx.effect(() => this.holdDraft(binding, shell), 'conversation.input: draft hold')
    actx.inject(['inputTriggers'], (scope) => {
      scope.effect(() => {
        shell.refreshLexiconSubscription()
        return () => { shell.refreshLexiconSubscription() }
      }, 'conversation.input: reference catalogs')
    })
    const rpc = this.rootCtx.get('remote.session') as DraftRemote | undefined
    if (session.getSnapshot().subagent === null && typeof rpc?.readDraft === 'function' && typeof rpc.followDraft === 'function') {
      const host = remoteHost(sessionId)
      const retry = host ? { host, pending: this.retryingReaders } : undefined
      const shared = shell.sharedDraft = new SharedDraft(sessionId, shell, rpc, () => this.conversation(), this.rootCtx, retry)
      // A retained binding can precede its catalog row. Never infer a side
      // conversation from the placement of a composer or a failed RPC.
      const list = this.sessions().list
      let previousRow = list.getSnapshot().byId[sessionId]
      if (host) actx.effect(() => {
        const references = this.sessions().retainInfo(sessionId)
        const update = () => {
          const owners = Object.keys(references.getSnapshot().connectedBy ?? {})
          shared.watchChanges(owners.some(key => key !== 'recentViews' && key !== 'draft'))
        }
        update()
        return references.subscribe(update)
      }, 'conversation.input: remote draft reader ownership')
      actx.effect(() => list.subscribe(() => {
        if (this.mounted.get(sessionId)?.shell !== shell) return
        const current = list.getSnapshot().byId[sessionId]
        const previous = previousRow
        previousRow = current
        if (current === previous) return
        if (!current || current.origin === 'subagent') {
          if (!current && host && this.routes.get(host)?.suspended && !session.getSnapshot().removed) return
          this.confirmedDraftScopes.delete(sessionId)
          this.pendingVerification.delete(sessionId)
          this.parkedDrafts.delete(sessionId)
          shared.revoke()
        } else if (!previous || current.origin !== previous.origin || current.parentId !== previous.parentId) {
          this.authorizeShared(sessionId)
          if (this.parkedImages.has(sessionId)) this.restoreImages(sessionId)
        }
      }), 'conversation.input: draft session origin')
      this.authorizeShared(sessionId)
      // Pre-owner Hosts have no draft storage identity. A live, authorized
      // local binding can still probe for native submission on this carrier.
      const access = this.rootCtx.get('remoteAccess')
      if (access && remoteHost(sessionId) === undefined) actx.effect(() => {
        const follow = access.source('session', sessionId, 'session/follow')
        const prompt = access.source('session', sessionId, 'session/prompt')
        const check = (): void => {
          if (!this.nativeChecks.has(shared) || this.ownerEpoch !== undefined) return
          const state = session.getSnapshot()
          const row = list.getSnapshot().byId[sessionId]
          shared.probeNative(this.connected && !!row && row.origin !== 'subagent'
            && !state.removed && state.subagent === null && state.openState === 'open'
            && state.historyAvailability === 'confirmed' && follow.getSnapshot() && prompt.getSnapshot())
        }
        this.nativeChecks.set(shared, check)
        const stops = [session.subscribe(check), list.subscribe(check), follow.subscribe(check), prompt.subscribe(check)]
        check()
        return () => { this.nativeChecks.delete(shared); for (const stop of stops) stop() }
      }, 'conversation.input: live native Session access')
    } else shell.setDraft(readConversationDraft(sessionId))
    this.restoreImages(sessionId)
    // A reload discarded the browser-owned attachments; say so instead of dropping them silently.
    if (takeUnloadMark(binding.sessionId)) shell.notify('error', this.t('attachments.unavailable'))
    return shell
  }

  /**
   * Retain the shell without its event connection for ordinary files and verified local image drafts.
   * @returns disposer releasing the hold.
   */
  private holdDraft(binding: SessionBinding, shell: SessionInputShell): () => void {
    const sessions = this.sessions()
    let reference: SessionReference | undefined
    const release = (): void => {
      const held = reference
      reference = undefined
      held?.release()
    }
    const sync = (): void => {
      // Local images stay in the authorized shell. Remote images need a route check on rebind,
      // and a transferred queue row can only be recovered through its own saved edit.
      const localDraft = this.ownerEpoch !== undefined && remoteHost(binding.sessionId) === undefined
        && !shell.editingQueue && !this.parkedImages.get(binding.sessionId)?.visible
      const needed = draftNeedsHold(shell.snapshot, binding.session.getSnapshot())
        && (localDraft || this.conversation().resolveDraftAttachments(shell.snapshot.attachmentIds).some(file => file.kind === 'file'))
      if (needed === (reference !== undefined)) return
      if (!needed) {
        release()
        return
      }
      const target = sessions.subagentAddress(binding.sessionId) ?? binding.sessionId
      reference = sessions.retain(target, { source: 'draft', connection: false })
    }
    const stops = [shell.state.subscribe(sync), binding.session.subscribe(sync)]
    const mounted = this.mounted.get(binding.sessionId)
    if (mounted?.shell === shell) mounted.syncHold = sync
    sync()
    return () => {
      if (mounted?.syncHold === sync) delete mounted.syncHold
      for (const stop of stops) stop()
      release()
    }
  }

  /** An unloading document loses both mounted attachments and authorized images parked between bindings. */
  private draftHeldSessions(): SessionId[] {
    return [...this.draftSessions()].filter((id) => {
      const mounted = this.mounted.get(id)
      return this.parkedImages.has(id) || (mounted !== undefined && draftNeedsHold(mounted.shell.snapshot, mounted.session.getSnapshot()))
    })
  }

  /**
   * Resident shell by session id (service-face path; the provide channel has
   * normally created it already — this covers direct id-addressed access).
   * @param id - session id.
   * @returns the shell.
   */
  shell(id: SessionId): SessionInputShell {
    const binding = this.sessions().binding(id)
    if (binding === undefined) throw new Error(`conversation.input: session "${id}" resolved no binding`)
    return this.shellFor(binding)
  }

  /**
   * The InputBar-exclusive keyboard command face: the shell
   * satisfies it structurally; package-internal — handed through the
   * composer-bar entry's inject, never across a plugin boundary.
   * @param id - session id.
   * @returns the shell as the keyboard face.
   */
  keyboard(id: SessionId): ComposerKeyboard {
    return this.shell(id)
  }

  /**
   * Submit empty input to retry a failed generation through the ordinary composer. Stale
   * failures, active work, and drafts keep their current input unchanged.
   * @param id - retained ordinary Session identity.
   * @param failureSeq - failed turn/end sequence the displayed button addresses.
   */
  retry(id: SessionId, failureSeq: SessionSeq): void {
    const binding = this.sessions().binding(id)
    if (binding === undefined
      || binding.session.projections.faceOf('conversationContinuation').getSnapshot() !== failureSeq) return
    const session = binding.session.getSnapshot()
    const shell = this.shellFor(binding)
    const input = shell.snapshot
    const inbox = binding.session.projections.faceOf('inbox').getSnapshot() as InboxState | undefined
    if (session.running || session.removed || session.openState !== 'open' || session.subagent !== null
      || session.pendingSubmissions.length > 0 || input.phase !== 'plain'
      || input.draft.trim() !== '' || input.attachmentIds.length > 0
      || (inbox?.['next-turn'].length ?? 0) > 0
      || inbox?.['next-step'].some(message => message.source.kind === 'user')
      || this.conversation().blocks.storeFor(id).getSnapshot() !== undefined) return
    shell.submit('queue', 'click', undefined, true)
  }

  /**
   * Query file intake without creating a Session input.
   * @param id - target Session.
   * @returns whether its mounted composer currently accepts files.
   */
  canPickFiles(id: SessionId): boolean {
    const binding = this.sessions().binding(id)
    return binding !== undefined && this.shells.get(binding)?.canPickFiles() === true
  }

  /**
   * Open the target composer's file dialog under its live intake policy.
   * @param id - target Session.
   */
  pickFiles(id: SessionId): void {
    const binding = this.sessions().binding(id)
    if (binding !== undefined) this.shells.get(binding)?.pickFiles()
  }

  /**
   * Resolve the optional slash controller for composer chrome that launches
   * the shared candidate menu without typing a trigger.
   * @param id - session id.
   * @returns the resident controller, or undefined when no trigger provider is installed.
   */
  inputTriggers(id: SessionId): InputTriggerController | undefined {
    const binding = this.sessions().binding(id)
    return binding === undefined ? undefined : this.controller(binding.ctx)
  }

  /**
   * Default sink: prompt while the composer holds the sent draft. The session
   * is always a real host entity (materialized when its workspace was picked),
   * so there is exactly one path; a refused or failed prompt is an ordinary
   * prompt failure (banner via promptError, draft kept in the composer).
   */
  private sink(
    session: SessionFace,
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal: AbortSignal,
    accept: () => void,
    quoteRanges?: SerializedPrompt['quoteRanges'],
  ): Promise<SubmitOutcome> {
    if (text === '' && attachmentIds.length === 0) {
      return session.prompt([], mode, signal).then(result => result.ok ? { kind: 'success' } : { kind: 'error' })
    }
    return this.conversation().sendSession(session, text, attachmentIds, mode, signal, accept, quoteRanges)
  }

  /**
   * Submit every still-pending queued message through QueueDock Steer, in FIFO
   * request order — the same operation as the queue dock's per-row button.
   * An Agent stopping before a command (`session/steer-unavailable`) or a row already
   * claimed by the agent (`session/queue-item-not-found`) converges silently, while a
   * genuine failure surfaces as one composer notice. Repeated triggers
   * (e.g. two rapid empty-draft chords) rely on that `session/queue-item-not-found`
   * convergence: the snapshot may still list a row the host already steered,
   * and the duplicate Steer is a silent no-op.
   * @param session - the addressed host session.
   * @param shell - the resident shell (notice outlet).
   */
  private async steerQueue(session: SessionFace, shell: SessionInputShell): Promise<void> {
    const inbox = session.projections.faceOf('inbox').getSnapshot() as InboxState | undefined
    const binding = this.sessions().binding(session.sessionId)
    if (binding === undefined || this.queueEditorBusy?.(binding) === true) return
    const queued = inbox?.['next-turn'] ?? []
    if (queued.length === 0) return
    for (const item of queued) {
      const result = await session.updateQueue(item.id, { kind: 'steer' })
      if (result.ok) continue
      if (result.error.code === 'session/steer-unavailable' || result.error.code === 'session/queue-item-not-found') return
      shell.notify('error', this.t('queue.steerFailed'))
      return
    }
  }

  // Lexical commits the final selection on detach, even if the Sessions provider has already withdrawn.
  private controller(actx: Context): InputTriggerController | undefined {
    if (this.rootCtx.get('sessions')?.sessionOf(actx) === undefined) return undefined
    const inputTriggers = this.rootCtx.get('inputTriggers') as InputTriggerServiceFace | undefined
    return inputTriggers?.sessionOf(actx)
  }

  private popup(actx: Context): PopupDismissFace | undefined {
    if (this.rootCtx.get('sessions')?.sessionOf(actx) === undefined) return undefined
    const command = this.rootCtx.get('commandUi') as CommandFace | undefined
    return command?.popupFor(actx)
  }

  private sessions(): ISessions {
    const sessions = this.rootCtx.get('sessions')
    if (sessions === undefined) throw new Error('conversation.input: sessions service unavailable')
    return sessions
  }

  private conversation(): ConversationAttachmentFace {
    const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
    if (conversation === undefined) throw new Error('conversation.input: conversation service unavailable')
    return conversation
  }
}
