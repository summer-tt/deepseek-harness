import { useEffect, useState, type ReactNode } from 'react'
import type { WorkspaceBaseline, WorkspaceId } from '@deepseek-ai/dsh-api-remotes/client'
import type { PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { HeroHostInjected } from './HeroHost.tsx'
import type { PendingHero } from './pending-hero.ts'
import { LOCAL_HOST_REF, type SessionHostInfo } from './session-hosts.ts'

type Props = Pick<PropsRuntime<'conversation.hero.draftTarget'>, 'workspaceMenuOpen' | 'renderHostTarget'>
  & Pick<HeroHostInjected, 'readTargets' | 'createOnHost' | 'reportFailure' | 'resolveHost'> & Partial<PropsRenderFactories>
  & { active: SessionHostInfo | undefined; children: ReactNode; switching?: boolean; preview?: ReturnType<PendingHero['view']['getSnapshot']> }

/**
 * Read only the active Host's workspace directory when opening its menu.
 * @param props - Current Host, read and navigation operations, and native target controls.
 * @returns The native controls with a scoped Workspace picker.
 */
export function HeroWorkspace({
  active, workspaceMenuOpen, renderHostTarget, children, readTargets, createOnHost, reportFailure, switching, preview,
  resolveHost, renderFactorySlot,
}: Props) {
  const providerId = active?.ref.providerId
  const hostId = active?.ref.hostId
  const local = providerId === LOCAL_HOST_REF.providerId && hostId === LOCAL_HOST_REF.hostId
  const available = active?.phase === 'ready' && active.capabilities.connectBlank
  const request = workspaceMenuOpen && !switching && available ? JSON.stringify([providerId, hostId, active.generation]) : undefined
  const [loaded, setLoaded] = useState<{ request: string; items: WorkspaceBaseline['items'] | 'unavailable' }>()
  useEffect(() => {
    if (!request || !providerId || !hostId) { setLoaded(undefined); return }
    const controller = new AbortController()
    void readTargets({ providerId, hostId }, controller.signal).then(({ items }) => {
      if (!controller.signal.aborted) setLoaded({ request, items })
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setLoaded({ request, items: 'unavailable' })
      reportFailure(error)
    })
    return () => { controller.abort() }
  }, [request, providerId, hostId, readTargets, reportFailure])

  if (!renderHostTarget) return children
  const directory = switching ? 'loading' : !available ? 'unavailable' : loaded?.request === request && loaded ? loaded.items : 'loading'
  const openWorkspace = (id: WorkspaceId) => {
    if (available && !switching) void createOnHost(active.ref, id).catch(reportFailure)
  }
  const renderTarget = (onAddWorkspace?: () => void) => renderHostTarget({
    directory,
    ...(preview && { preview: { workspace: preview.workspace, title: preview.title } }),
    allowAddWorkspace: local && available && !switching,
    onAddWorkspace,
    ...((preview || !local) && { onPick: (id) => {
      // A newly created local workspace is absent from the closed menu's snapshot.
      if (local || (typeof directory !== 'string' && directory.some(row => row.workspaceId === id))) openWorkspace(id)
    } }),
  })
  const host = !local && available && !switching ? resolveHost?.(active.ref) : undefined
  if (!host?.renderWorkspaceAdder) return renderTarget()
  return host.renderWorkspaceAdder({ renderFactorySlot, renderTarget, onAdded: openWorkspace })
}
