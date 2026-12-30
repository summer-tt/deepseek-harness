/** Multi-Host directory, ownership resolution, and blank-Session connection contract. */

import type { AgentPresetRoster } from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {
  ClientRemote,
  RemoteResult,
  WorkspaceBaseline,
  WorkspaceId,
} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the `sessionHosts` Context augmentation into this program.
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ReactNode } from 'react'
import type { PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots/client'

type RemoteValue<T> = T extends Promise<RemoteResult<infer Value>> ? Value : never

/** Model catalog read from the target Host's own model configuration. */
export type SessionHostModelCatalog = RemoteValue<ReturnType<ClientRemote['models']['localCatalog']>>
/** Permission catalog returned by the target Host's permission presets. */
export type SessionHostPermissionCatalog = RemoteValue<ReturnType<ClientRemote['permissionPresets']['catalog']>>

/** Provider id reserved for the built-in local Host provider. */
export const CORE_PROVIDER_ID = 'core'
/** Host id reserved for the local Host inside the core Provider. */
export const LOCAL_HOST_ID = 'local'
/** Address of the built-in local Host. */
export const LOCAL_HOST_REF: SessionHostRef = Object.freeze({
  providerId: CORE_PROVIDER_ID,
  hostId: LOCAL_HOST_ID,
})

/** Stable address of one Host; ids are only unique within their Provider. */
export interface SessionHostRef {
  readonly providerId: string
  readonly hostId: string
}

/** Observed connection state of a Host. */
export type SessionHostPhase = 'connecting' | 'ready' | 'offline' | 'unavailable'

/** Operations a Host has confirmed it can perform; unconfirmed capabilities stay false. */
export interface SessionHostCapabilities {
  /** The target Host accepts a new blank Session for a Workspace it owns. */
  readonly connectBlank: boolean
}

/** Directory entry for one Host, including its local connection generation. */
export interface SessionHostInfo {
  readonly ref: SessionHostRef
  readonly label: string
  /** Optional decorative icon provided by the client plugin, independent of routing. */
  readonly icon?: ReactNode
  readonly phase: SessionHostPhase
  /** Connection sequence observed for this Host; older generations are fenced by adapters. */
  readonly generation: number
  /** Ownership discoveries refresh routing consumers without retiring valid connections. */
  readonly ownershipRevision?: number
  readonly capabilities: SessionHostCapabilities
}

/** Actual Host entries and Providers whose discovery has not completed. */
export interface SessionHostDirectory {
  readonly hosts: readonly SessionHostInfo[]
  readonly pendingProviders: readonly string[]
}

/** Discovery progress of one Provider. */
export type SessionHostDiscoveryPhase = 'loading' | 'ready' | 'error'

/**
 * Provider discovery snapshot; `hosts` on loading/error carries the most recent
 * result for display. While a Provider is loading or in error, retained entries
 * stay in the directory but do not grant write admission or keep target revisions.
 */
export interface SessionHostDiscovery {
  readonly phase: SessionHostDiscoveryPhase
  /** Omission while loading/error keeps the Provider's last valid list in the directory. */
  readonly hosts?: readonly SessionHostInfo[]
  /** Provider-owned error summary for a failed discovery attempt. */
  readonly error?: string
}

/** Request for one target Host to connect a blank Session in a Workspace it owns. */
export interface SessionHostConnectBlankRequest {
  /** Stable id for this open attempt, shared by waiters and the navigation coordinator. */
  readonly openRequestId: string
  readonly workspaceId: WorkspaceId
  /** Verified blank Session to reuse instead of creating another one. */
  readonly resumeSessionId?: SessionId
  readonly agentPreset?: string
}

/** Successful Host-side blank-Session connection. */
export interface SessionHostConnectBlankResult {
  readonly sessionId: SessionId
}

/** Host operations for one address; each read returns its domain's original DTO. */
export interface SessionHost {
  readonly ref: SessionHostRef
  /** Opaque authorization scope for draft recovery. Rotate on revocation or re-pairing. */
  readonly draftScope?: string
  /** Render the Host's directory chooser alongside the native target controls. */
  renderWorkspaceAdder?(props: {
    renderFactorySlot: PropsRenderFactories['renderFactorySlot'] | undefined
    renderTarget: (open?: () => void) => ReactNode
    onAdded: (workspace: WorkspaceId) => void
  }): ReactNode
  readWorkspaces(signal: AbortSignal): Promise<WorkspaceBaseline>
  /**
   * Choose a default only when the user selected a Host without naming a Workspace.
   * @param rows - candidate identities and creation times in directory order.
   * @param sessions - update times for known Sessions owned by this Host among those candidates.
   * @returns one of the supplied Workspace IDs, or undefined for an empty directory.
   */
  selectWorkspace?(
    rows: readonly Pick<WorkspaceBaseline['items'][number], 'workspaceId' | 'createdAt' | 'sessionIds'>[],
    sessions: Readonly<Partial<Record<SessionId, { readonly updatedAt: number }>>>,
  ): WorkspaceId | undefined
  readAgentPresets(signal: AbortSignal): Promise<AgentPresetRoster>
  readModels(signal: AbortSignal): Promise<SessionHostModelCatalog>
  readPermissions(workspaceId: WorkspaceId, signal: AbortSignal): Promise<SessionHostPermissionCatalog>
  /**
   * Connect a blank Session or reuse a verified blank Session on this Host.
   * The Host verifies Workspace membership and the reuse candidate before creating anything.
   */
  connectBlank(request: SessionHostConnectBlankRequest, signal: AbortSignal): Promise<SessionHostConnectBlankResult>
}

/** Removable Host group registered by a Remote plugin or other discovery source. */
export interface SessionHostProvider {
  /** Unique Provider id; `core` is reserved for the built-in local Provider. */
  readonly id: string
  /** Provider-owned discovery source; the Registry publishes merged entries on its own source. */
  readonly hosts: ObservableSnapshot<SessionHostDiscovery>
  /**
   * Return the active Host implementation for a listed hostId, or undefined when unavailable.
   * Keep the returned instance stable while the listed revision is current; publish a new
   * generation/observation when replacing it (an unpublished swap is caught by assertCurrent).
   */
  resolve(hostId: string): SessionHost | undefined
  /**
   * Return the Provider-owned hostId confirmed by an authoritative session mapping.
   * Absence or failure means no claim; the Registry never guesses ids or treats failure as local.
   */
  hostForSession?(sessionId: SessionId): string | undefined
  /** Return the Provider-owned hostId confirmed by an authoritative Workspace mapping. */
  hostForWorkspace?(workspaceId: WorkspaceId): string | undefined
}

/** Concrete target of a connect request. */
export interface SessionHostConnectTarget {
  readonly host: SessionHostRef
  readonly workspaceId: WorkspaceId
}

/** Options shared by every waiter of one connect request. */
export interface SessionHostConnectOptions {
  /** Required request identity; used by the coordinator to share one connectBlank. */
  readonly openRequestId: string
  /** This waiter/navigation's cancellation; it never aborts a shared Host connect. */
  readonly signal?: AbortSignal
  readonly resumeSessionId?: SessionId
  readonly agentPreset?: string
}

/**
 * Two independent cancellation lanes passed to the navigation coordinator.
 * `wait` releases only this waiter; `target` aborts only when the target revision retires.
 */
export interface SessionHostConnectSignals {
  /** This waiter's navigation token; never abort shared connectBlank with it. */
  readonly wait: AbortSignal | undefined
  /** Stable per-target revision signal; shared across waiters and kept until the target changes. */
  readonly target: AbortSignal
  /**
   * Re-check immediately before the final commit that the exact Provider, host
   * observation, generation, phase, capability, and resolved implementation are
   * still current. Throws target-changed and retires the revision otherwise.
   */
  assertCurrent(): void
}

/** Resolved business attempt delegated to the navigation coordinator. */
export interface SessionHostNavigationAttempt {
  readonly target: SessionHostConnectTarget
  readonly host: SessionHost
  /** Target directory snapshot at attempt start, including generation and confirmed capabilities. */
  readonly info: SessionHostInfo
  /** Blank-Session request derived from target.workspaceId and options. */
  readonly request: SessionHostConnectBlankRequest
  readonly options: SessionHostConnectOptions
}

/** Coordinator that connects, retains/binds, and commits one Host Workspace navigation. */
export interface SessionHostNavigationCoordinator {
  /**
   * Connect and commit the attempt.
   * Use `signals.target` for shared host.connectBlank work; use `signals.wait` only to
   * release this waiter or check before the final commit. After committing, return the
   * SessionId directly without re-checking `signals.wait`, since the commit may cancel
   * the layout navigation token itself.
   * Call `signals.assertCurrent()` synchronously immediately before that final commit.
   */
  connectHostWorkspace(
    attempt: SessionHostNavigationAttempt,
    signals: SessionHostConnectSignals,
  ): Promise<SessionId>
}

/** Cordis-discoverable multi-Host capability; optional for old plugins via ctx.get. */
export interface SessionHosts {
  /** Built-in local Host adapter. */
  readonly local: SessionHost
  /** Merged snapshot source; identity stays stable across Provider updates. */
  readonly directory: ObservableSnapshot<SessionHostDirectory>
  /**
   * Register one Provider.
   * @param provider - a provider with a unique ID and its own discovery source.
   * @returns a disposer that unregisters the Provider and retires its targets.
   */
  registerProvider(provider: SessionHostProvider): () => void
  /**
   * Limit directory reads to the currently ready registration.
   * @param host - adapter resolved from the current directory.
   * @returns a signal retired on disconnect, replacement or unload, absent for display-only targets.
   */
  readLifetime(host: SessionHost): AbortSignal | undefined
  /**
   * Resolve a Host implementation that is still listed. Offline entries and entries
   * retained while discovery is loading/error still resolve for display; this is not
   * a write authorization, and `connectHostWorkspace` applies the current checks.
   * @param ref - composite Provider and Host identity.
   * @returns the listed implementation, or undefined if it cannot be resolved.
   */
  resolve(ref: SessionHostRef): SessionHost | undefined
  /**
   * Find the listed Host whose Provider confirms ownership of the Session.
   * @param sessionId - Session identity in the Client.
   * @returns the unique confirmed Host, or undefined for unknown or ambiguous ownership.
   */
  forSession(sessionId: SessionId): SessionHost | undefined
  /**
   * Find the listed Host whose Provider confirms ownership of the Workspace.
   * @param workspaceId - Workspace identity in the Client.
   * @returns the unique confirmed Host, or undefined for unknown or ambiguous ownership.
   */
  forWorkspace(workspaceId: WorkspaceId): SessionHost | undefined
  /**
   * Connect a Workspace on an active target revision through the injected coordinator.
   * Requires a currently ready Provider observation plus a ready Host confirming
   * connectBlank; retained display-only entries cannot be used for writes.
   * @param target - the exact Host and its Workspace.
   * @param options - request ID, reuse or preset preferences, and window cancellation.
   * @returns the Session identity selected after the native binding is confirmed.
   */
  connectHostWorkspace(
    target: SessionHostConnectTarget,
    options: SessionHostConnectOptions,
  ): Promise<SessionId>
}

/** Directory metadata for the built-in local Host; ref is supplied by the adapter. */
export type SessionHostLocalInfo = Omit<SessionHostInfo, 'ref'>

/** Verified local ownership predicates; omitted or failed checks never claim an id. */
export interface SessionHostLocalOwnership {
  hostForSession?(sessionId: SessionId): boolean | undefined
  hostForWorkspace?(workspaceId: WorkspaceId): boolean | undefined
}

/** Construction dependencies for the Registry. */
export interface SessionHostRegistryOptions {
  /** Local Host adapter; its ref must equal LOCAL_HOST_REF. */
  readonly local: SessionHost
  /** Coordinator owning connectBlank sharing, Session binding, and final navigation commit. */
  readonly coordinator: SessionHostNavigationCoordinator
  /** Static or observable local Host metadata; defaults to a ready core/local entry. */
  readonly localInfo?: SessionHostLocalInfo | ObservableSnapshot<SessionHostLocalInfo>
  /** Verified local ownership callbacks; absent means the local Host claims no ids. */
  readonly localOwnership?: SessionHostLocalOwnership
}

/** Structured Registry rejection codes. */
export type SessionHostRegistryErrorCode =
  | 'session-host/invalid-request'
  | 'session-host/provider-conflict'
  | 'session-host/unknown'
  | 'session-host/connecting'
  | 'session-host/offline'
  | 'session-host/unavailable'
  | 'session-host/unsupported'
  | 'session-host/target-changed'
  | 'session-host/aborted'
  | 'session-host/disposed'
  | 'session-host/invalid-result'

/** Structured Registry failure with a stable code. */
export class SessionHostRegistryError extends Error {
  override readonly name = 'SessionHostRegistryError'

  /**
   * @param code - stable failure category.
   * @param message - diagnostic description.
   * @param options - optional underlying cause.
   */
  constructor(
    readonly code: SessionHostRegistryErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

interface ProviderEntry {
  readonly provider: SessionHostProvider
  readonly token: symbol
  discovery: SessionHostDiscovery
  hosts: readonly SessionHostInfo[]
  unsubscribe: () => void
}

/**
 * One live target revision. The controller is shared by every waiter and by the
 * coordinator's potentially shared connectBlank; it retires only when the Provider,
 * host generation, phase, capability, or implementation changes, or on unload/dispose.
 */
interface TargetRevision {
  readonly key: string
  readonly ref: SessionHostRef
  readonly host: SessionHost
  readonly info: SessionHostInfo
  readonly providerToken: symbol
  readonly controller: AbortController
}

const DEFAULT_LOCAL_INFO: SessionHostLocalInfo = {
  label: 'Local',
  phase: 'ready',
  generation: 1,
  capabilities: { connectBlank: true },
}

/**
 * In-memory directory and ownership contract for Core local and removable Host Providers.
 * It performs no UI, bind, or navigation work; the injected coordinator owns those steps.
 */
export class SessionHostRegistry implements SessionHosts {
  readonly local: SessionHost
  readonly directory: ObservableSnapshot<SessionHostDirectory>

  private readonly coordinator: SessionHostNavigationCoordinator
  private readonly localOwnership: SessionHostLocalOwnership | undefined
  private readonly coreToken = Symbol(CORE_PROVIDER_ID)
  private readonly providers = new Map<string, ProviderEntry>()
  private readonly targetRevisions = new Map<string, TargetRevision>()
  private readonly directoryStore: SnapshotStore<SessionHostDirectory>
  private localInfoValue: SessionHostLocalInfo
  private localInfoUnsubscribe: (() => void) | undefined
  private disposed = false

  /** @param options - local adapter, metadata, ownership predicates, and navigation coordinator. */
  constructor(options: SessionHostRegistryOptions) {
    if (!isHostRef(options.local.ref)
      || options.local.ref.providerId !== CORE_PROVIDER_ID
      || options.local.ref.hostId !== LOCAL_HOST_ID) {
      throw new SessionHostRegistryError(
        'session-host/invalid-request',
        'The local Host adapter must use the core/local ref',
      )
    }

    this.local = options.local
    this.coordinator = options.coordinator
    this.localOwnership = options.localOwnership

    const localInfo = options.localInfo
    let localInfoSource: ObservableSnapshot<SessionHostLocalInfo> | undefined
    let initialLocalInfo: SessionHostLocalInfo = DEFAULT_LOCAL_INFO
    if (localInfo !== undefined) {
      if (isObservableSnapshot<SessionHostLocalInfo>(localInfo)) {
        localInfoSource = localInfo
        initialLocalInfo = localInfo.getSnapshot()
      } else {
        initialLocalInfo = localInfo
      }
    }
    this.localInfoValue = initialLocalInfo

    this.directoryStore = createSnapshotStore<SessionHostDirectory>(this.computeDirectory())
    this.directory = {
      getSnapshot: () => this.directoryStore.getSnapshot(),
      subscribe: listener => this.directoryStore.subscribe(listener),
    }

    if (localInfoSource !== undefined) {
      this.localInfoUnsubscribe = localInfoSource.subscribe(() => {
        if (this.disposed) return
        this.localInfoValue = localInfoSource.getSnapshot()
        this.refreshDirectory()
      })
    }
  }

  /** Register a removable Provider; duplicate ids and the reserved core id are rejected. */
  registerProvider(provider: SessionHostProvider): () => void {
    if (this.disposed) {
      throw new SessionHostRegistryError('session-host/disposed', 'Session host registry is disposed')
    }
    if (typeof provider.id !== 'string' || provider.id.length === 0) {
      throw new SessionHostRegistryError('session-host/invalid-request', 'Session host provider id must not be empty')
    }
    if (provider.id === CORE_PROVIDER_ID) {
      throw new SessionHostRegistryError(
        'session-host/provider-conflict',
        'The core Session host provider is built in and cannot be registered',
      )
    }
    if (this.providers.has(provider.id)) {
      throw new SessionHostRegistryError(
        'session-host/provider-conflict',
        `Session host provider "${provider.id}" is already registered`,
      )
    }

    const discovery = provider.hosts.getSnapshot()
    const entry: ProviderEntry = {
      provider,
      token: Symbol(provider.id),
      discovery,
      hosts: discovery.hosts === undefined ? [] : discovery.hosts.map(cloneHostInfo),
      unsubscribe: () => {},
    }
    this.providers.set(provider.id, entry)
    try {
      entry.unsubscribe = provider.hosts.subscribe(() => {
        this.updateProviderDiscovery(entry)
      })
      this.refreshDirectory()
    } catch (error) {
      this.providers.delete(provider.id)
      const unsubscribe = entry.unsubscribe
      entry.unsubscribe = () => {}
      unsubscribe()
      throw error
    }

    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.providers.get(provider.id) !== entry) return
      this.providers.delete(provider.id)
      entry.unsubscribe()
      this.refreshDirectory()
    }
  }

  /** Resolve a listed Host; this is not a write authorization, so inactive Hosts remain displayable. */
  resolve(ref: SessionHostRef): SessionHost | undefined {
    if (this.disposed || !isHostRef(ref)) return undefined
    return this.resolveListedHost(ref)
  }

  /**
   * @param host - resolved implementation for a directory read.
   * @returns the lifetime of this ready connection, excluding retained display-only entries.
   */
  readLifetime(host: SessionHost): AbortSignal | undefined {
    const ref = host.ref
    const info = this.hostInfoFor(ref)
    const token = this.providerTokenFor(ref.providerId)
    if (!token || info?.phase !== 'ready' || !this.isObservationReady(ref) || this.resolve(ref) !== host) return undefined
    return this.acquireTargetRevision(ref, info, host, token).controller.signal
  }

  /** Resolve a unique listed Host confirmed by one Provider's ownership callback. */
  forSession(sessionId: SessionId): SessionHost | undefined {
    return this.resolveUniqueOwner(
      sessionId,
      this.localOwnership?.hostForSession === undefined
        ? undefined
        : id => this.localOwnership?.hostForSession?.call(this.localOwnership, id),
      (provider, id) => provider.hostForSession?.call(provider, id),
    )
  }

  /** Resolve a unique listed Host confirmed by one Provider's ownership callback. */
  forWorkspace(workspaceId: WorkspaceId): SessionHost | undefined {
    return this.resolveUniqueOwner(
      workspaceId,
      this.localOwnership?.hostForWorkspace === undefined
        ? undefined
        : id => this.localOwnership?.hostForWorkspace?.call(this.localOwnership, id),
      (provider, id) => provider.hostForWorkspace?.call(provider, id),
    )
  }

  /**
   * Connect a Workspace on an active target revision through the coordinator.
   * Caller wait cancellation is forwarded only as `signals.wait`; the Registry never races
   * it against the coordinator result. Target retirement aborts `signals.target` and rejects
   * this waiter without falling back to another Host or creating a second Session.
   */
  async connectHostWorkspace(
    target: SessionHostConnectTarget,
    options: SessionHostConnectOptions,
  ): Promise<SessionId> {
    if (this.disposed) {
      throw new SessionHostRegistryError('session-host/disposed', 'Session host registry is disposed')
    }
    if (!isConnectTarget(target)) {
      throw new SessionHostRegistryError('session-host/invalid-request', 'A valid Session host target is required')
    }
    if (!isConnectOptions(options)) {
      throw new SessionHostRegistryError(
        'session-host/invalid-request',
        'SessionHosts.connectHostWorkspace requires options.openRequestId',
      )
    }
    if (options.signal?.aborted) {
      throw waitAbortReason(options.signal)
    }

    const info = this.hostInfoFor(target.host)
    if (info === undefined) {
      throw new SessionHostRegistryError(
        'session-host/unknown',
        `Session host ${formatRef(target.host)} is not in the directory`,
      )
    }
    this.assertObservationReady(target.host)
    this.assertConnectable(info)
    const providerToken = this.providerTokenFor(target.host.providerId)
    if (providerToken === undefined) {
      throw new SessionHostRegistryError(
        'session-host/unavailable',
        `Session host provider "${target.host.providerId}" is not active`,
      )
    }
    const host = this.resolveListedHost(target.host)
    if (host === undefined) {
      throw new SessionHostRegistryError(
        'session-host/unavailable',
        `Session host ${formatRef(target.host)} has no active implementation`,
      )
    }

    const revision = this.acquireTargetRevision(target.host, info, host, providerToken)
    const request = buildBlankRequest(target.workspaceId, options)
    const attempt: SessionHostNavigationAttempt = {
      target: { host: { ...target.host }, workspaceId: target.workspaceId },
      host,
      info: revision.info,
      request,
      options,
    }
    const targetSignal = revision.controller.signal
    const signals: SessionHostConnectSignals = {
      wait: options.signal,
      target: targetSignal,
      assertCurrent: () => { this.assertTargetRevisionCurrent(revision) },
    }

    const coordinatorPromise = Promise.resolve(this.coordinator.connectHostWorkspace(
      attempt,
      signals,
    ))

    let removeAbortListener: (() => void) | undefined
    const targetAbortPromise = new Promise<never>((_, reject) => {
      if (targetSignal.aborted) {
        reject(targetAbortReason(targetSignal, revision.ref))
        return
      }
      const onAbort = () => { reject(targetAbortReason(targetSignal, revision.ref)) }
      targetSignal.addEventListener('abort', onAbort, { once: true })
      removeAbortListener = () => { targetSignal.removeEventListener('abort', onAbort) }
    })

    try {
      const sessionId = await Promise.race([coordinatorPromise, targetAbortPromise])
      if (targetSignal.aborted) throw targetAbortReason(targetSignal, revision.ref)
      this.assertTargetRevisionCurrent(revision)
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new SessionHostRegistryError(
          'session-host/invalid-result',
          `Session host ${formatRef(revision.ref)} returned an empty SessionId`,
        )
      }
      return sessionId
    } finally {
      removeAbortListener?.()
    }
  }

  /** Stop subscriptions, abort every live target revision and shared business, and clear Providers. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.localInfoUnsubscribe?.()
    this.localInfoUnsubscribe = undefined
    for (const entry of this.providers.values()) entry.unsubscribe()
    this.providers.clear()

    const revisions = [...this.targetRevisions.values()]
    this.targetRevisions.clear()
    for (const revision of revisions) {
      if (!revision.controller.signal.aborted) {
        revision.controller.abort(new SessionHostRegistryError(
          'session-host/disposed',
          'Session host registry was disposed',
        ))
      }
    }
  }

  private updateProviderDiscovery(entry: ProviderEntry): void {
    if (this.disposed || this.providers.get(entry.provider.id) !== entry) return
    const discovery = entry.provider.hosts.getSnapshot()
    entry.discovery = discovery
    if (discovery.hosts !== undefined) {
      entry.hosts = discovery.hosts.map(cloneHostInfo)
    }
    this.refreshDirectory()
  }

  private computeDirectory(): SessionHostDirectory {
    const hosts: SessionHostInfo[] = [this.localHostInfo()]
    const pendingProviders: string[] = []
    for (const entry of this.providers.values()) {
      hosts.push(...entry.hosts)
      if (entry.discovery.phase === 'loading') pendingProviders.push(entry.provider.id)
    }
    return { hosts, pendingProviders }
  }

  private localHostInfo(): SessionHostInfo {
    return cloneHostInfo({ ...this.localInfoValue, ref: this.local.ref })
  }

  private refreshDirectory(): void {
    if (this.disposed) return
    const next = this.computeDirectory()
    this.retireStaleTargetRevisions(next)
    if (!sameDirectory(this.directoryStore.getSnapshot(), next)) {
      this.directoryStore.set(next)
    }
  }

  private retireStaleTargetRevisions(directory: SessionHostDirectory): void {
    for (const [key, revision] of [...this.targetRevisions]) {
      if (this.targetRevisions.get(key) !== revision) continue
      const current = findHostInfo(directory, revision.ref)
      const providerToken = this.providerTokenFor(revision.ref.providerId)
      const stale = current === undefined
        || providerToken !== revision.providerToken
        || !this.isObservationReady(revision.ref)
        || !sameTargetRevision(revision.info, current)
      if (stale || this.resolveListedHost(revision.ref) !== revision.host) {
        this.retireTargetRevision(revision, targetChangedError(revision.ref))
      }
    }
  }

  private retireTargetRevision(revision: TargetRevision, error: SessionHostRegistryError): void {
    if (this.targetRevisions.get(revision.key) === revision) {
      this.targetRevisions.delete(revision.key)
    }
    if (!revision.controller.signal.aborted) {
      revision.controller.abort(error)
    }
  }

  private acquireTargetRevision(
    ref: SessionHostRef,
    info: SessionHostInfo,
    host: SessionHost,
    providerToken: symbol,
  ): TargetRevision {
    const key = refKey(ref)
    const existing = this.targetRevisions.get(key)
    if (existing !== undefined
      && !existing.controller.signal.aborted
      && existing.providerToken === providerToken
      && existing.host === host
      && sameTargetRevision(existing.info, info)) {
      return existing
    }
    if (existing !== undefined) {
      this.retireTargetRevision(existing, targetChangedError(existing.ref))
    }

    const revision: TargetRevision = {
      key,
      ref: { providerId: ref.providerId, hostId: ref.hostId },
      host,
      info: cloneHostInfo(info),
      providerToken,
      controller: new AbortController(),
    }
    this.targetRevisions.set(key, revision)
    return revision
  }

  private isTargetRevisionCurrent(revision: TargetRevision): boolean {
    if (this.disposed || revision.controller.signal.aborted) return false
    if (this.targetRevisions.get(revision.key) !== revision) return false
    if (this.providerTokenFor(revision.ref.providerId) !== revision.providerToken) return false
    if (!this.isObservationReady(revision.ref)) return false
    const current = this.hostInfoFor(revision.ref)
    if (current === undefined || !sameTargetRevision(revision.info, current)) return false
    return this.resolveListedHost(revision.ref) === revision.host
  }

  private assertTargetRevisionCurrent(revision: TargetRevision): void {
    if (this.disposed) {
      throw new SessionHostRegistryError('session-host/disposed', 'Session host registry is disposed')
    }
    if (revision.controller.signal.aborted) {
      throw targetAbortReason(revision.controller.signal, revision.ref)
    }
    if (!this.isTargetRevisionCurrent(revision)) {
      const error = targetChangedError(revision.ref)
      this.retireTargetRevision(revision, error)
      throw error
    }
  }

  private isObservationReady(ref: SessionHostRef): boolean {
    if (ref.providerId === CORE_PROVIDER_ID) return true
    return this.providers.get(ref.providerId)?.discovery.phase === 'ready'
  }

  private assertObservationReady(ref: SessionHostRef): void {
    if (ref.providerId === CORE_PROVIDER_ID) return
    const entry = this.providers.get(ref.providerId)
    if (entry === undefined) {
      throw new SessionHostRegistryError(
        'session-host/unavailable',
        `Session host provider "${ref.providerId}" is not active`,
      )
    }
    if (entry.discovery.phase === 'loading') {
      throw new SessionHostRegistryError(
        'session-host/connecting',
        `Session host provider "${ref.providerId}" discovery is still loading`,
      )
    }
    if (entry.discovery.phase === 'error') {
      throw new SessionHostRegistryError(
        'session-host/unavailable',
        `Session host provider "${ref.providerId}" discovery failed`,
      )
    }
  }

  private hostInfoFor(ref: SessionHostRef): SessionHostInfo | undefined {
    return findHostInfo(this.directoryStore.getSnapshot(), ref)
  }

  private providerTokenFor(providerId: string): symbol | undefined {
    if (providerId === CORE_PROVIDER_ID) return this.coreToken
    return this.providers.get(providerId)?.token
  }

  private resolveListedHost(ref: SessionHostRef): SessionHost | undefined {
    if (this.hostInfoFor(ref) === undefined) return undefined
    if (ref.providerId === CORE_PROVIDER_ID && ref.hostId === LOCAL_HOST_ID) return this.local
    const entry = this.providers.get(ref.providerId)
    if (entry === undefined) return undefined
    let host: SessionHost | undefined
    try {
      host = entry.provider.resolve(ref.hostId)
    } catch {
      return undefined
    }
    if (host === undefined || !refEquals(host.ref, ref)) return undefined
    return host
  }

  private assertConnectable(info: SessionHostInfo): void {
    switch (info.phase) {
      case 'ready':
        break
      case 'connecting':
        throw new SessionHostRegistryError(
          'session-host/connecting',
          `Session host ${formatRef(info.ref)} is still connecting`,
        )
      case 'offline':
        throw new SessionHostRegistryError(
          'session-host/offline',
          `Session host ${formatRef(info.ref)} is offline`,
        )
      case 'unavailable':
        throw new SessionHostRegistryError(
          'session-host/unavailable',
          `Session host ${formatRef(info.ref)} is unavailable`,
        )
    }
    if (!info.capabilities.connectBlank) {
      throw new SessionHostRegistryError(
        'session-host/unsupported',
        `Session host ${formatRef(info.ref)} has not confirmed connectBlank`,
      )
    }
  }

  private resolveUniqueOwner<Id>(
    id: Id,
    localClaim: ((id: Id) => boolean | undefined) | undefined,
    providerClaim: (provider: SessionHostProvider, id: Id) => string | undefined,
  ): SessionHost | undefined {
    if (this.disposed) return undefined
    let claimed: SessionHostRef | undefined
    let result: SessionHost | undefined
    let ambiguous = false

    if (localClaim !== undefined) {
      try {
        if (localClaim(id) === true && this.hostInfoFor(LOCAL_HOST_REF) !== undefined) {
          claimed = LOCAL_HOST_REF
          result = this.local
        }
      } catch {
        // A failed ownership lookup makes no claim and never falls back to local.
      }
    }

    for (const entry of this.providers.values()) {
      let hostId: string | undefined
      try {
        hostId = providerClaim(entry.provider, id)
      } catch {
        continue
      }
      if (typeof hostId !== 'string' || hostId.length === 0) continue
      const ref: SessionHostRef = { providerId: entry.provider.id, hostId }
      const host = this.resolveListedHost(ref)
      if (host === undefined) continue
      if (claimed && !refEquals(claimed, ref)) ambiguous = true
      claimed = ref
      result = host
    }

    return ambiguous ? undefined : result
  }
}

/**
 * Construct the in-memory Session Hosts Registry.
 * @param options - local Host adapter, navigation coordinator and optional local metadata and ownership callbacks.
 * @returns A new registry for resolving Session owners and connecting Workspaces.
 */
export function createSessionHostRegistry(options: SessionHostRegistryOptions): SessionHostRegistry {
  return new SessionHostRegistry(options)
}

/**
 * Bind a directory to a connection scope independently of its UI consumers.
 * @param scope - Cordis scope owning the local connection.
 * @param options - local catalogs, ownership and history-aware navigation.
 */
export function provideSessionHosts(scope: Context, options: SessionHostRegistryOptions): void {
  const hosts = createSessionHostRegistry(options)
  scope.effect(() => () => { hosts.dispose() }, 'ui-workspace: Session Host Registry')
  scope.provide('sessionHosts', hosts)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Multi-Host directory, ownership resolution, and Workspace connection capability. */
    sessionHosts: SessionHosts
  }
}

function isHostRef(value: unknown): value is SessionHostRef {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { providerId?: unknown; hostId?: unknown }
  return typeof candidate.providerId === 'string' && candidate.providerId.length > 0
    && typeof candidate.hostId === 'string' && candidate.hostId.length > 0
}

function isConnectTarget(value: unknown): value is SessionHostConnectTarget {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { host?: unknown; workspaceId?: unknown }
  return isHostRef(candidate.host)
    && typeof candidate.workspaceId === 'string'
    && candidate.workspaceId.length > 0
}

function isConnectOptions(value: unknown): value is SessionHostConnectOptions {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { openRequestId?: unknown }
  return typeof candidate.openRequestId === 'string' && candidate.openRequestId.length > 0
}

function isObservableSnapshot<T>(value: unknown): value is ObservableSnapshot<T> {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<ObservableSnapshot<T>>
  return typeof candidate.getSnapshot === 'function' && typeof candidate.subscribe === 'function'
}

function cloneHostInfo(info: SessionHostInfo): SessionHostInfo {
  return {
    ref: { providerId: info.ref.providerId, hostId: info.ref.hostId },
    label: info.label,
    ...info.icon === undefined ? {} : { icon: info.icon },
    phase: info.phase,
    generation: info.generation,
    ...info.ownershipRevision === undefined ? {} : { ownershipRevision: info.ownershipRevision },
    capabilities: { connectBlank: info.capabilities.connectBlank },
  }
}

function sameHostInfo(left: SessionHostInfo, right: SessionHostInfo): boolean {
  return sameTargetRevision(left, right) && left.label === right.label && left.icon === right.icon
    && left.ownershipRevision === right.ownershipRevision
}

function sameTargetRevision(left: SessionHostInfo, right: SessionHostInfo): boolean {
  return refEquals(left.ref, right.ref)
    && left.phase === right.phase
    && left.generation === right.generation
    && left.capabilities.connectBlank === right.capabilities.connectBlank
}

function sameDirectory(left: SessionHostDirectory, right: SessionHostDirectory): boolean {
  return left.hosts.length === right.hosts.length
    && left.pendingProviders.length === right.pendingProviders.length
    && left.hosts.every((host, index) => {
      const other = right.hosts[index]
      return other !== undefined && sameHostInfo(host, other)
    })
    && left.pendingProviders.every((providerId, index) => providerId === right.pendingProviders[index])
}

function findHostInfo(directory: SessionHostDirectory, ref: SessionHostRef): SessionHostInfo | undefined {
  return directory.hosts.find(host => refEquals(host.ref, ref))
}

function refEquals(left: SessionHostRef, right: SessionHostRef): boolean {
  return left.providerId === right.providerId && left.hostId === right.hostId
}

function refKey(ref: SessionHostRef): string {
  return JSON.stringify([ref.providerId, ref.hostId])
}

function formatRef(ref: SessionHostRef): string {
  return `${ref.providerId}/${ref.hostId}`
}

function buildBlankRequest(
  workspaceId: WorkspaceId,
  options: SessionHostConnectOptions,
): SessionHostConnectBlankRequest {
  return {
    openRequestId: options.openRequestId,
    workspaceId,
    ...(options.resumeSessionId === undefined ? {} : { resumeSessionId: options.resumeSessionId }),
    ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
  }
}

function waitAbortReason(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason
  return reason !== undefined
    ? reason
    : new SessionHostRegistryError('session-host/aborted', 'The navigation wait was cancelled')
}

function targetAbortReason(signal: AbortSignal, ref: SessionHostRef): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error
    ? reason
    : new SessionHostRegistryError('session-host/target-changed', `Session host ${formatRef(ref)} target changed`)
}

function targetChangedError(ref: SessionHostRef): SessionHostRegistryError {
  return new SessionHostRegistryError(
    'session-host/target-changed',
    `Session host ${formatRef(ref)} target changed or was removed`,
  )
}
