/** Serving Host lookups, with a restricted projection for pre-directory Hosts. */
import type { Context } from '@deepseek-ai/cordis'
import type { ClientRemote, RemoteFailure, SessionSummary, WorkspaceBaseline } from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { LOCAL_HOST_REF, type SessionHost, type SessionHostLocalInfo, type SessionHostLocalOwnership } from './session-hosts.ts'
import { waitForHost } from './host-open-attempts.ts'

function valueOf<T>(result: { ok: true; value: T } | { ok: false; error: RemoteFailure }): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

function missingDirectory(
  error: unknown, endpoint: 'workspace/followLocal' | 'session/localList' | 'models/localCatalog' | 'agentPresets/localList',
): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false
  if (error.code === 'gateway/internal') {
    return error.message === `client api: ${endpoint} failed: transport failure for /api/${endpoint}: HTTP 404`
  }
  return error.code === 'gateway/invocation-unavailable'
    && error.message === `typert gateway: ${endpoint}: no active Remote method exports this endpoint`
    && 'details' in error && typeof error.details === 'object' && error.details !== null
    && 'endpoint' in error.details && error.details.endpoint === endpoint
}

// Legacy Zen namespaces Workspace and Session IDs, including rotated Workspace
// epochs. A projected or mixed row cannot establish ownership of ANY member.
function nativeBaseline(value: WorkspaceBaseline): WorkspaceBaseline {
  const excluded = new Set<SessionId>()
  const seen = new Set<WorkspaceId>()
  const candidates = value.items.filter((row) => {
    if (!row.workspaceId || seen.has(row.workspaceId)) throw new Error('Ambiguous Workspace identity')
    seen.add(row.workspaceId)
    if (!row.workspaceId.startsWith('zr~') && row.originalTitle === undefined && row.statusLabel === undefined
      && row.sessionIds.every(id => id && !id.startsWith('zr~'))) return true
    for (const id of row.sessionIds) excluded.add(id)
    return false
  })
  const items = candidates.filter(row => !row.sessionIds.some(id => excluded.has(id)))
  const members = new Set(items.flatMap(row => row.sessionIds))
  return { items, archivedSessionIds: value.archivedSessionIds.filter(id => members.has(id)),
    pinnedSessionIds: value.pinnedSessionIds.filter(id => members.has(id)) }
}

interface WorkspaceDirectory {
  baseline: WorkspaceBaseline
  localOnly: boolean
}

async function localWorkspaces(remote: ClientRemote, signal: AbortSignal): Promise<WorkspaceDirectory> {
  try {
    for await (const frame of remote.workspace.followLocal(signal)) {
      signal.throwIfAborted()
      if (frame.type !== 'baseline' || frame.value.deferredRelayServers !== undefined) {
        throw new Error('The local Workspace stream did not begin with a Host-only baseline')
      }
      return { baseline: frame.value, localOnly: true }
    }
  } catch (error) {
    signal.throwIfAborted()
    if (!missingDirectory(error, 'workspace/followLocal')) throw error
    for await (const frame of remote.workspace.follow(signal)) {
      signal.throwIfAborted()
      if (frame.type !== 'baseline') throw new Error('Missing Workspace baseline')
      return { baseline: nativeBaseline(frame.value), localOnly: false }
    }
  }
  signal.throwIfAborted()
  throw new Error('The local Workspace stream ended before its baseline')
}

async function localSessions(
  remote: ClientRemote, signal: AbortSignal, directory: Promise<Pick<WorkspaceDirectory, 'baseline'>>,
): Promise<readonly SessionSummary[]> {
  const result = await remote.session.localList(signal)
  signal.throwIfAborted()
  if (result.ok) return result.value.items
  if (!missingDirectory(result.error, 'session/localList')) throw result.error
  const members = new Set((await directory).baseline.items.flatMap(row => row.sessionIds))
  signal.throwIfAborted()
  const rows = valueOf(await remote.session.list({ incrementalRelay: true }, signal)).items
  return rows.filter(row => members.has(row.sessionId) && !row.sessionId.startsWith('zr~')
    && !row.parentSessionId?.startsWith('zr~'))
}

/** Limit a restored or reusable blank to the target Host's current Workspace membership. */
function usableBlank(
  row: SessionSummary, workspace: WorkspaceView, archived: ReadonlySet<SessionId>, sessions: ISessions,
): boolean {
  if (!row.blank || row.running || row.origin !== undefined || row.parentSessionId !== undefined
    || row.cwd !== workspace.path || archived.has(row.sessionId) || !workspace.sessionIds.includes(row.sessionId)) return false
  const current = sessions.binding(row.sessionId)?.session.getSnapshot()
  return current === undefined || (current.blank && !current.running && !current.removed && current.pendingSubmissions.length === 0)
}

/**
 * Bind explicit local lookups to the same connection that supplies native Session bindings.
 * @param ctx - Workspace UI's Client context.
 * @param sessions - native Session scope owner.
 * @returns the built-in provider and its local Host.
 */
export function createLocalSessionHost(ctx: Context, sessions: ISessions): {
  local: SessionHost
  localInfo: ObservableSnapshot<SessionHostLocalInfo>
  localOwnership: SessionHostLocalOwnership
} {
  const connection = ctx.get('connection') as ConnectionHandle | undefined
  const localInfo = createSnapshotStore<SessionHostLocalInfo>({
    label: 'Local Host', phase: 'connecting', generation: 0, capabilities: { connectBlank: false },
  })
  let generation: number | undefined
  let workspaceIds: ReadonlySet<WorkspaceId> = new Set()
  let localOnly = false
  let sessionIds: ReadonlySet<SessionId> = new Set()

  const rememberWorkspaces = (directory: WorkspaceDirectory): void => {
    workspaceIds = new Set(directory.baseline.items.map(row => row.workspaceId))
    localOnly = directory.localOnly
  }

  const currentGeneration = (signal: AbortSignal): number => {
    signal.throwIfAborted()
    const current = connection?.generation.getSnapshot()?.id
    if (current === undefined || current !== generation) throw new Error('The local Host is not connected')
    return current
  }
  const assertGeneration = (id: number, signal: AbortSignal): void => {
    signal.throwIfAborted()
    if (currentGeneration(signal) !== id) throw new Error('The local Host connection was replaced')
  }
  const host: SessionHost = {
    ref: LOCAL_HOST_REF,
    async readWorkspaces(signal) {
      const id = currentGeneration(signal)
      const directory = await localWorkspaces(ctx.remote, signal)
      assertGeneration(id, signal)
      rememberWorkspaces(directory)
      return directory.baseline
    },
    async readAgentPresets(signal) {
      const id = currentGeneration(signal)
      const result = await waitForHost(ctx.remote.agentPresets.localList(), signal)
      assertGeneration(id, signal)
      if (result.ok || !missingDirectory(result.error, 'agentPresets/localList')) return valueOf(result)
      const roster = valueOf(await waitForHost(ctx.remote.agentPresets.list(), signal))
      assertGeneration(id, signal)
      if (roster.presets.some(item => item.isDefault && item.id.startsWith('zr~'))) throw new Error('Invalid local default preset')
      return { presets: roster.presets.filter(item => !item.id.startsWith('zr~')) }
    },
    async readModels(signal) {
      const id = currentGeneration(signal)
      const result = await waitForHost(ctx.remote.models.localCatalog(), signal)
      assertGeneration(id, signal)
      if (result.ok || !missingDirectory(result.error, 'models/localCatalog')) return valueOf(result)
      const catalog = valueOf(await waitForHost(ctx.remote.models.catalog(), signal))
      assertGeneration(id, signal)
      if (catalog.default.provider.startsWith('zr~')) throw new Error('Invalid local default model provider')
      return {
        default: catalog.default,
        routableProviders: catalog.routableProviders.filter(provider => !provider.startsWith('zr~')),
        groups: catalog.groups.filter(group => !group.id.startsWith('zr~')),
        failures: catalog.failures.filter(failure => !failure.id.startsWith('zr~')),
      }
    },
    async readPermissions(workspaceId, signal) {
      const id = currentGeneration(signal)
      const baseline = await host.readWorkspaces(signal)
      assertGeneration(id, signal)
      if (!baseline.items.some(workspace => workspace.workspaceId === workspaceId)) {
        throw new Error('The Workspace does not belong to the local Host')
      }
      const result = await waitForHost(ctx.remote.permissionPresets.catalog(), signal)
      assertGeneration(id, signal)
      return valueOf(result)
    },
    async connectBlank(request, signal) {
      const id = currentGeneration(signal)
      if (request.agentPreset?.startsWith('zr~')) throw new Error('The preset does not belong to the local Host')
      const { workspaceId, resumeSessionId } = request
      if (resumeSessionId === undefined) {
        // The native directory establishes routing only. Allocation checks live access and membership.
        if (!localOnly || !workspaceIds.has(workspaceId)) {
          const baseline = await host.readWorkspaces(signal)
          assertGeneration(id, signal)
          if (!baseline.items.some(item => item.workspaceId === workspaceId)) {
            throw new Error('The Workspace does not belong to the local Host')
          }
        }
        if (!sessions.allocateBlank) throw new Error('This Host does not support independent Sessions')
        const sessionId = await sessions.allocateBlank(request, signal)
        assertGeneration(id, signal)
        sessionIds = new Set([...sessionIds, sessionId])
        return { sessionId }
      }
      const baseline = await host.readWorkspaces(signal)
      assertGeneration(id, signal)
      const workspace = baseline.items.find(item => item.workspaceId === workspaceId)
      if (workspace === undefined) throw new Error('The Workspace does not belong to the local Host')
      const rows = await localSessions(ctx.remote, signal, Promise.resolve({ baseline }))
      assertGeneration(id, signal)
      sessionIds = new Set(rows.map(row => row.sessionId))
      const archived = new Set(baseline.archivedSessionIds)
      const candidate = rows.find((row) => {
        if (row.sessionId !== resumeSessionId) return false
        if (!usableBlank(row, workspace, archived, sessions)) return false
        const preset = row.projections?.values.agentPreset
        return request.agentPreset === undefined || preset === request.agentPreset
      })
      if (candidate === undefined) throw new Error('The requested blank Session cannot be restored')
      if (sessions.connectLocalBlank === undefined) throw new Error('The local Session service does not support explicit blank navigation')
      const sessionId = await sessions.connectLocalBlank({
        workspaceId,
        sessionId: candidate.sessionId,
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
      }, signal)
      assertGeneration(id, signal)
      if (sessionId !== resumeSessionId) throw new Error('The local Host no longer permits restoring that blank Session')
      sessionIds = new Set([...sessionIds, sessionId])
      return { sessionId }
    },
  }

  let discovery: AbortController | undefined
  const discover = async (id: number, signal: AbortSignal): Promise<void> => {
    const previous = sessionIds
    const workspaces = localWorkspaces(ctx.remote, signal)
    const [directory, local] = await Promise.all([workspaces, localSessions(ctx.remote, signal, workspaces)])
    assertGeneration(id, signal)
    rememberWorkspaces(directory)
    const added = [...sessionIds].filter(key => !previous.has(key))
    sessionIds = new Set([...added, ...local.map(row => row.sessionId)])
    const info = localInfo.getSnapshot()
    localInfo.set({ ...info, ownershipRevision: (info.ownershipRevision ?? 0) + 1 })
  }
  const refreshOwnership = (): void => {
    discovery?.abort()
    if (generation === undefined || typeof ctx.remote.session.localList !== 'function') return
    discovery = new AbortController()
    // A failed or revoked read never establishes ownership.
    void discover(generation, discovery.signal).catch(() => {})
  }
  const refresh = (): void => {
    const id = connection?.generation.getSnapshot()?.id
    if (generation !== id) {
      workspaceIds = new Set()
      localOnly = false
      sessionIds = new Set()
      generation = id
      refreshOwnership()
    }
    const phase = connection === undefined ? 'unavailable' : id !== undefined ? 'ready'
      : connection.state.getSnapshot() === 'disconnected' ? 'offline' : 'connecting'
    const before = localInfo.getSnapshot()
    const connectBlank = id !== undefined && typeof sessions.allocateBlank === 'function'
    if (phase !== before.phase || (id ?? 0) !== before.generation || connectBlank !== before.capabilities.connectBlank) {
      localInfo.set({ label: before.label, phase, generation: id ?? 0, capabilities: { connectBlank } })
    }
  }
  ctx.effect(() => {
    refresh()
    const stopGeneration = connection?.generation.subscribe(refresh)
    const stopState = connection?.state.subscribe(refresh)
    let known = new Set(sessions.list.getSnapshot().ids)
    const stopList = sessions.list.subscribe(() => {
      const ids = sessions.list.getSnapshot().ids
      if (ids.length === known.size && ids.every(id => known.has(id))) return
      known = new Set(ids)
      refreshOwnership()
    })
    return () => { discovery?.abort(); stopGeneration?.(); stopState?.(); stopList() }
  }, 'ui-workspace: local Session Host')

  return {
    local: host,
    localInfo,
    localOwnership: {
      hostForSession: sessionId => sessionIds.has(sessionId),
      hostForWorkspace: workspaceId => workspaceIds.has(workspaceId),
    },
  }
}
