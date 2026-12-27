import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { WorkspaceBaseline } from '@deepseek-ai/dsh-api-remotes/client'
import { IconChevronDownOutlineRegular, Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { hostKey } from './draft-picker.ts'
import { HeroWorkspace } from './HeroWorkspace.tsx'
import type { UiWorkspaceService } from './navigation.ts'
import { LOCAL_HOST_REF, type SessionHostInfo, type SessionHostRef, type SessionHosts } from './session-hosts.ts'
import css from './HeroHost.module.css'

export interface HeroHostInjected {
  hooks: { heroHosts: SessionHosts['directory'] }
  owner: (id: SessionId) => SessionHostRef | undefined
  readTargets: (ref: SessionHostRef, signal: AbortSignal) => Promise<WorkspaceBaseline>
  switchHost: (ref: SessionHostRef, signal: AbortSignal) => Promise<void>
  createOnHost: UiWorkspaceService['createOnHost']
  reportFailure: (reason: unknown) => void
}

type Props = PropsRuntime<'conversation.hero.draftTarget'> & PropsLocale<'workspace'> & { children: ReactNode }
  & Omit<HeroHostInjected, 'hooks'> & PropsHooks<HeroHostInjected['hooks']>

/** Add one Host menu beside the original Workspace and preset controls. */
export function HeroHost(props: Props) {
  const directory = props.useHeroHosts(value => value)
  const current = props.targetSessionId ? props.owner(props.targetSessionId) : LOCAL_HOST_REF
  const selected = current ? hostKey(current) : undefined
  const show = directory.hosts.length > 1 || directory.pendingProviders.length > 0 || props.targetSessionId?.startsWith('zr~')
  const active = directory.hosts.find(info => hostKey(info.ref) === selected)
  return <>
    {show && <HostMenu key={props.targetSessionId} {...props} hosts={directory.hosts} selected={selected} />}
    {show ? <HeroWorkspace {...props} active={active} /> : props.children}
  </>
}

function HostMenu({ hosts, selected, switchHost, reportFailure, t }: Props & {
  hosts: readonly SessionHostInfo[]
  selected: string | undefined
}) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const request = useRef<AbortController | null>(null)
  const close = useCallback(() => { setOpen(false) }, [])
  const active = hosts.find(info => hostKey(info.ref) === selected)
  useEffect(() => () => { request.current?.abort() }, [])

  const choose = useCallback((id: string) => {
    close()
    const host = hosts.find(info => hostKey(info.ref) === id)
    if (id === selected || request.current || host?.phase !== 'ready' || !host.capabilities.connectBlank) return
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    void switchHost(host.ref, controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted) reportFailure(error)
    }).finally(() => {
      request.current = null
      if (!controller.signal.aborted) setPending(false)
    })
  }, [hosts, selected, close, switchHost, reportFailure])
  const label = (info: SessionHostInfo) => {
    const name = info.ref.providerId === LOCAL_HOST_REF.providerId && info.label === 'Local Host' ? t('hero.local') : info.label
    if (info.phase === 'ready' && info.capabilities.connectBlank) return name
    const status = info.phase === 'offline' ? t('session.offline')
      : info.phase === 'connecting' ? t('hero.connecting') : t('hero.unavailable')
    return `${name} · ${status}`
  }
  const title = pending ? t('hero.switching') : active ? label(active) : t('draft.host')
  const items: MenuEntry[] = hosts.map(info => ({
    id: hostKey(info.ref), label: label(info),
    disabled: info.phase !== 'ready' || !info.capabilities.connectBlank,
  }))

  return <>
    <button ref={anchor} type="button" className={css.host} data-testid="hero-host" aria-haspopup="menu" aria-expanded={open}
      disabled={pending} aria-busy={pending}
      title={title} onClick={() => { if (open) close(); else setOpen(true) }}>
      <span>{title}</span><IconChevronDownOutlineRegular size={12} />
    </button>
    <Menu open={open} anchor={null} anchorRef={anchor} portal items={items} maxVisibleRows={6}
      selectedId={selected} onSelect={choose} onClose={close} />
  </>
}
