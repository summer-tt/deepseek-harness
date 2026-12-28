import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { WorkspaceBaseline, WorkspaceId } from '@deepseek-ai/dsh-api-remotes/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { HeroHostInjected } from './HeroHost.tsx'
import type { PendingHero } from './pending-hero.ts'
import { LOCAL_HOST_REF, type SessionHostInfo } from './session-hosts.ts'

type Props = Pick<PropsRuntime<'conversation.hero.draftTarget'>, 'workspaceMenuOpen' | 'renderHostTarget'>
  & Pick<HeroHostInjected, 'readTargets' | 'createOnHost' | 'reportFailure' | 'resolveHost'> & Partial<PropsRenderFactories>
  & { workspaceRevision?: WorkspaceSnapshot['items'] | undefined }
  & { active: SessionHostInfo | undefined; children: ReactNode; switching?: boolean; preview?: ReturnType<PendingHero['view']['getSnapshot']> }

/**
 * Read only the active Host's workspace directory when opening its menu.
 * @param props - Current Host, read and navigation operations, and native target controls.
 * @returns The native controls with a scoped Workspace picker.
 */
export function HeroWorkspace({
  active, workspaceMenuOpen, renderHostTarget, children, readTargets, createOnHost, reportFailure, switching, preview,
  resolveHost, renderFactorySlot, workspaceRevision,
}: Props) {
  const providerId = active?.ref.providerId
  const hostId = active?.ref.hostId
  const local = providerId === LOCAL_HOST_REF.providerId && hostId === LOCAL_HOST_REF.hostId
  const ready = active?.phase === 'ready' && active.capabilities.connectBlank
  const host = ready && !switching ? resolveHost?.(active.ref) : undefined
  const available = ready && (!resolveHost || host !== undefined)
  // Only an adapter with a revocable scope and a ready workspace snapshot can reuse rows between opens.
  const owner = host?.draftScope && workspaceRevision ? host : undefined
  const [added, setAdded] = useState(0)
  const request = useMemo(() => !switching && available && providerId && hostId ? { providerId, hostId } : undefined,
    [switching, available, providerId, hostId, active?.generation, active?.ownershipRevision,
      owner, host?.draftScope, workspaceRevision, added])
  const [loaded, setLoaded] = useState<{ request: NonNullable<typeof request>; items: WorkspaceBaseline['items'] | 'unavailable' }>()
  const current = loaded?.request === request ? loaded?.items : undefined
  useEffect(() => {
    if (!request) { setLoaded(undefined); return }
    if (!workspaceMenuOpen) {
      setLoaded(previous => owner && previous?.request === request && previous.items !== 'unavailable'
        && previous.items.length > 0 ? previous : undefined)
      return
    }
    const controller = new AbortController()
    void readTargets(request, controller.signal).then(({ items }) => {
      if (!controller.signal.aborted) setLoaded({ request, items })
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setLoaded({ request, items: 'unavailable' })
      reportFailure(error)
    })
    return () => { controller.abort() }
  }, [request, readTargets, reportFailure, workspaceMenuOpen, owner])

  if (!renderHostTarget) return children
  const directory = switching ? 'loading' : !available ? 'unavailable' : workspaceMenuOpen ? current ?? 'loading' : 'loading'
  const openWorkspace = (id: WorkspaceId) => {
    if (available && !switching) void createOnHost(active.ref, id).catch(reportFailure)
  }
  const renderTarget = (onAddWorkspace?: () => void) => renderHostTarget({
    directory,
    ...(!available && !switching && { hostUnavailable: true }),
    ...(preview && { preview: { workspace: preview.workspace, title: preview.title } }),
    allowAddWorkspace: local && available && !switching,
    onAddWorkspace,
    ...((preview || !local) && { onPick: (id) => {
      // A newly created local workspace is absent from the closed menu's snapshot.
      if (local || (typeof directory !== 'string' && directory.some(row => row.workspaceId === id))) openWorkspace(id)
    } }),
  })
  if (local || !host?.renderWorkspaceAdder) return renderTarget()
  return host.renderWorkspaceAdder({ renderFactorySlot, renderTarget, onAdded: (id) => { setAdded(n => n + 1); openWorkspace(id) } })
}
