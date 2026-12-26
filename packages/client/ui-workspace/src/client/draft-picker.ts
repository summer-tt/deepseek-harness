import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { AgentPresetRoster } from '@deepseek-ai/dsh-agent-preset-registry/types'
import type { WorkspaceBaseline } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { UiWorkspaceService } from './navigation.ts'
import type { SessionHostRef, SessionHosts } from './session-hosts.ts'
import type { DraftRow } from './draft-navigation.ts'

interface DraftPreview { thumbnail?: string; uploading: boolean; model?: string; preset?: string }
interface PickerState {
  host?: SessionHostRef
  workspaces?: WorkspaceBaseline
  presets?: AgentPresetRoster
  workspace?: WorkspaceId
  rows?: readonly DraftRow[]
  previews?: Readonly<Record<string, DraftPreview>>
  error?: string
}

interface DraftPicker {
  hooks: {
    draftPicker: UiWorkspaceService['drafts']['picker']
    draftHosts: SessionHosts['directory']
    draftOptions: SnapshotStore<PickerState>
  }
  readTargets: (ref: SessionHostRef, signal: AbortSignal) => Promise<{ workspaces: WorkspaceBaseline; presets: AgentPresetRoster }>
  selectDraftTarget: (ref: SessionHostRef, workspace?: WorkspaceId) => void
  closeDrafts: () => void
  createOnHost: UiWorkspaceService['createOnHost']
  openDraft: (id: SessionId, workspace: WorkspaceId, generation?: string) => Promise<void>
  renameDraft: UiWorkspaceService['renameDraft']
  deleteDraft: UiWorkspaceService['deleteDraft']
  listDrafts: UiWorkspaceService['listDrafts']
  saveDraftAndStart: UiWorkspaceService['saveDraftAndStart']
  returnToDraft: UiWorkspaceService['returnToDraft']
}

/**
 * Normalize a composite address across directory snapshots.
 * @param ref - Host address supplied by the directory.
 * @returns A stable key encoding the provider and Host IDs.
 */
export function hostKey(ref: SessionHostRef): string { return JSON.stringify([ref.providerId, ref.hostId]) }

/**
 * Bind draft reads to the visible dialog, Host generation and Workspace.
 * @param ctx - Client context owning subscriptions, access checks and attachment reads.
 * @param hosts - directory used to resolve the selected Host and verify Workspace ownership.
 * @param ui - Workspace service handling draft navigation and edits.
 * @returns Observable picker state and actions for selecting a target and managing drafts.
 */
export function createDraftPicker(ctx: Context, hosts: SessionHosts, ui: UiWorkspaceService): DraftPicker {
  const state = createSnapshotStore<PickerState>({})
  let active: AbortController | undefined
  const unavailable = () => new Error(ctx.locale.bind('workspace')('draft.unavailable'))
  const readTargets = async (ref: SessionHostRef, signal: AbortSignal) => {
    const host = hosts.resolve(ref)
    if (!host) throw unavailable()
    const [workspaces, presets] = await Promise.all([host.readWorkspaces(signal), host.readAgentPresets(signal)])
    signal.throwIfAborted()
    if (hosts.resolve(ref) !== host) throw unavailable()
    return { workspaces, presets }
  }
  const preview = async (row: DraftRow, signal: AbortSignal): Promise<DraftPreview> => {
    const { sessionId } = row
    const list = ctx.sessions.list.getSnapshot()
    const values = list.projectionsBySession[sessionId]?.values
    const preset = values?.agentPreset ?? list.byId[sessionId]?.projectionValues?.agentPreset
    const selection = values?.modelSelection?.next
    const result: DraftPreview = { uploading: false, ...typeof preset === 'string' ? { preset } : {},
      ...selection ? { model: selection.model } : {} }
    if (!row.attachmentCount) return result
    const current = await ui.drafts.read(sessionId, signal, row.generation)
    if (current.version !== row.version || !current.document) throw unavailable()
    const doc = JSON.parse(current.document) as { attachments?: { type: string; blobId: string; size: number }[] }
    if (!Array.isArray(doc.attachments)) return result
    result.uploading = doc.attachments.some(item => !item.blobId)
    // Never treat peer-provided URLs as image sources or load active image formats.
    const image = doc.attachments.find(item => item.blobId && /^image\/(png|jpeg|gif|webp|avif)$/u.test(item.type))
    if (!image || image.size <= 0 || image.size > 8 * 1024 * 1024) return result
    const chunks: string[] = []
    let offset = 0
    while (offset < image.size) {
      const part = await ctx.remote.session.draftBlob({ sessionId, blobId: image.blobId, offset,
        ...row.generation === undefined ? {} : { draftGeneration: row.generation },
      }, signal)
      signal.throwIfAborted()
      if (!part.ok || !part.value.data || part.value.offset !== offset || part.value.blobId !== image.blobId
        || part.value.total !== image.size) return result
      const bytes = atob(part.value.data)
      if (!bytes.length || bytes.length + offset > image.size) return result
      chunks.push(bytes)
      offset += bytes.length
    }
    result.thumbnail = `data:${image.type};base64,${btoa(chunks.join(''))}`
    return result
  }
  const load = (ref: SessionHostRef, workspace?: WorkspaceId) => {
    active?.abort()
    active = new AbortController()
    const { signal } = active
    state.set({ host: ref })
    void readTargets(ref, signal).then(async (targets) => {
      signal.throwIfAborted()
      const items = targets.workspaces.items
      const selected = workspace === undefined ? items[0]?.workspaceId : items.find(w => w.workspaceId === workspace)?.workspaceId
      // Draft RPCs route on the public Workspace identity, not the picker label.
      // Reject unknown or ambiguous ownership before exposing a create action or reading summaries.
      const owner = hosts.resolve(ref)
      if (!owner || (selected !== undefined && hosts.forWorkspace(selected) !== owner)) {
        state.set({ host: ref, ...targets })
        throw unavailable()
      }
      state.set({ host: ref, ...targets, ...selected === undefined ? { rows: [] } : { workspace: selected } })
      if (selected === undefined) return
      const rows = await ui.drafts.list(selected, signal)
      signal.throwIfAborted()
      if (hosts.forWorkspace(selected) !== owner || hosts.resolve(ref) !== owner) throw unavailable()
      const grants = rows.map(row => ctx.remoteAccess.source('session', row.sessionId, 'session/follow'))
      const stops = grants.map(grant => grant.subscribe(() => {
        if (!signal.aborted && !grant.getSnapshot()) load(ref, selected)
      }))
      signal.addEventListener('abort', () => { for (const stop of stops) stop() }, { once: true })
      if (grants.some(grant => !grant.getSnapshot())) throw unavailable()
      state.set({ ...state.getSnapshot(), rows })
      for (const row of rows) {
        if (signal.aborted) return
        const item = await preview(row, signal).catch(() => undefined)
        signal.throwIfAborted()
        if (!item) continue
        const current = state.getSnapshot()
        state.set({ ...current, previews: { ...current.previews, [row.sessionId]: item } })
      }
    }).catch((error: unknown) => {
      if (!signal.aborted) state.set({ ...state.getSnapshot(), error: error instanceof Error ? error.message : String(error) })
    })
  }
  const clear = () => { active?.abort(); state.set({}) }
  const show = () => {
    clear()
    const request = ui.drafts.picker.getSnapshot()
    if (!request) return
    const host = request.host ?? (request.workspaceId && hosts.forWorkspace(request.workspaceId)?.ref)
    if (host) load(host, request.workspaceId)
    else if (hosts.directory.getSnapshot().hosts.length === 1) load(hosts.local.ref, request.workspaceId)
  }
  ctx.effect(() => {
    const off = ui.drafts.picker.subscribe(show)
    const changes = hosts.directory.subscribe(() => {
      const { host, workspace } = state.getSnapshot()
      if (host) load(host, workspace)
    })
    const membership = ctx.workspaces.list.subscribe(() => {
      const { workspace, rows, host } = state.getSnapshot()
      if (!workspace || !rows || !host) return
      const snapshot = ctx.workspaces.list.getSnapshot()
      const members = snapshot.items.find(w => w.workspaceId === workspace)?.sessionIds
      if (rows.some(row => !members?.includes(row.sessionId) || snapshot.archivedSessionIds.includes(row.sessionId))) load(host, workspace)
    })
    show()
    return () => { off(); changes(); membership(); clear(); ui.drafts.cancel() }
  }, 'ui-workspace: authorized draft list')
  return {
    hooks: { draftPicker: ui.drafts.picker, draftHosts: hosts.directory, draftOptions: state },
    readTargets,
    selectDraftTarget: load,
    closeDrafts: () => { ui.drafts.cancel() },
    createOnHost: (ref: SessionHostRef, workspace: WorkspaceId, preset?: string) => ui.createOnHost(ref, workspace, preset),
    openDraft: (id: SessionId, workspace: WorkspaceId, generation?: string) => ui.drafts.open(id, workspace, undefined, generation),
    renameDraft: (id: SessionId, version: number, title: string, generation?: string) => ui.renameDraft(id, version, title, generation),
    deleteDraft: (id: SessionId, version: number, generation?: string) => ui.deleteDraft(id, version, generation),
    listDrafts: (workspace: WorkspaceId) => ui.listDrafts(workspace),
    saveDraftAndStart: () => ui.saveDraftAndStart(),
    returnToDraft: () => ui.returnToDraft(),
  }
}
