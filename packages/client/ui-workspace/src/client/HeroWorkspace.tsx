import { useEffect, useState, type ReactNode } from 'react'
import type { WorkspaceBaseline } from '@deepseek-ai/dsh-api-remotes/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { HeroHostInjected } from './HeroHost.tsx'
import { LOCAL_HOST_REF, type SessionHostInfo } from './session-hosts.ts'

type Props = Pick<PropsRuntime<'conversation.hero.draftTarget'>, 'workspaceMenuOpen' | 'renderHostTarget'>
  & Pick<HeroHostInjected, 'readTargets' | 'createOnHost' | 'reportFailure'>
  & { active: SessionHostInfo | undefined; children: ReactNode }

/**
 * Read only the active Host's workspace directory when opening its menu.
 * @param props - Current Host, read and navigation operations, and native target controls.
 * @returns The native controls with a scoped Workspace picker.
 */
export function HeroWorkspace({ active, workspaceMenuOpen, renderHostTarget, children, readTargets, createOnHost, reportFailure }: Props) {
  const providerId = active?.ref.providerId
  const hostId = active?.ref.hostId
  const local = providerId === LOCAL_HOST_REF.providerId && hostId === LOCAL_HOST_REF.hostId
  const available = active?.phase === 'ready' && active.capabilities.connectBlank
  const request = workspaceMenuOpen && available ? JSON.stringify([providerId, hostId, active.generation]) : undefined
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
  const directory = !available ? 'unavailable' : loaded?.request === request && loaded ? loaded.items : 'loading'
  return renderHostTarget({
    directory,
    allowAddWorkspace: local && available,
    ...(!local && { onPick: (id) => {
      if (available && typeof directory !== 'string' && directory.some(row => row.workspaceId === id)) {
        void createOnHost(active.ref, id).catch(reportFailure)
      }
    } }),
  })
}
