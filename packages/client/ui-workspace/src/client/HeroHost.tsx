import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { WorkspaceBaseline } from '@deepseek-ai/dsh-api-remotes/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import { IconChevronDownOutlineRegular, IconFolderCloseRegular, Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { hostKey } from './draft-picker.ts'
import type { UiWorkspaceService } from './navigation.ts'
import type { SessionHostInfo, SessionHostRef, SessionHosts } from './session-hosts.ts'
import css from './HeroHost.module.css'

export interface HeroHostInjected {
  hooks: { heroHosts: SessionHosts['directory'] }
  owner: (id: SessionId) => SessionHostRef | undefined
  readTargets: (ref: SessionHostRef, signal: AbortSignal) => Promise<WorkspaceBaseline>
  createOnHost: UiWorkspaceService['createOnHost']
  reportFailure: (reason: unknown) => void
}

type Props = PropsRuntime<'conversation.hero.draftTarget'> & PropsLocale<'workspace'> & { children: ReactNode }
  & Omit<HeroHostInjected, 'hooks'> & PropsHooks<HeroHostInjected['hooks']>

/** Add one Host menu beside the original Workspace and preset controls. */
export function HeroHost(props: Props) {
  const directory = props.useHeroHosts(value => value)
  const current = props.targetSessionId && props.owner(props.targetSessionId)
  const selected = current ? hostKey(current) : undefined
  const show = directory.hosts.length > 1 || directory.pendingProviders.length > 0
  return <>
    {show && <HostMenu key={props.targetSessionId} {...props} hosts={directory.hosts} selected={selected} />}
    {props.children}
  </>
}

function HostMenu({ hosts, selected, readTargets, createOnHost, reportFailure, t }: Props & {
  hosts: readonly SessionHostInfo[]
  selected: string | undefined
}) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [target, setTarget] = useState<SessionHostInfo>()
  const [rows, setRows] = useState<WorkspaceBaseline['items']>()
  const close = useCallback(() => { setOpen(false); setTarget(undefined); setRows(undefined) }, [])
  const active = hosts.find(info => hostKey(info.ref) === selected)
  const valid = !target || hosts.some(info => hostKey(info.ref) === hostKey(target.ref)
    && info.generation === target.generation && info.phase === 'ready' && info.capabilities.connectBlank)
  useEffect(() => {
    if (!target) return
    if (!valid) { close(); reportFailure(new Error(t('draft.unavailable'))); return }
    const request = new AbortController()
    void readTargets(target.ref, request.signal).then((result) => {
      if (!request.signal.aborted) setRows(result.items)
    }).catch((error: unknown) => {
      if (!request.signal.aborted) { close(); reportFailure(error) }
    })
    return () => { request.abort() }
  }, [target, valid, readTargets, close, reportFailure, t])

  const choose = useCallback((id: string) => {
    if (!target) {
      const host = hosts.find(info => hostKey(info.ref) === id)
      if (host?.phase === 'ready' && host.capabilities.connectBlank) setTarget(host)
      return
    }
    const row = rows?.find(item => item.workspaceId === id)
    if (!valid || !row) return
    close()
    void createOnHost(target.ref, row.workspaceId).catch(reportFailure)
  }, [hosts, target, rows, valid, close, createOnHost, reportFailure])
  const items: MenuEntry[] = !target ? hosts.map(info => ({
    id: hostKey(info.ref), label: info.phase === 'ready' ? info.label : `${info.label} · ${t('session.offline')}`,
    disabled: info.phase !== 'ready' || !info.capabilities.connectBlank,
  })) : rows?.length ? rows.map(row => ({
    id: row.workspaceId, icon: <IconFolderCloseRegular size={16} />,
    label: <span title={row.path}>{workspaceDisplayTitle(row.title, t('workspace.defaultName'))} · {row.path}</span>,
  })) : [{ id: 'status', disabled: true, label: t(rows ? 'hero.noWorkspaces' : 'picker.loading') }]

  return <>
    <button ref={anchor} type="button" className={css.host} data-testid="hero-host" aria-haspopup="menu" aria-expanded={open}
      title={active?.label ?? t('draft.host')} onClick={() => { if (open) close(); else setOpen(true) }}>
      <span>{active?.label ?? t('draft.host')}</span><IconChevronDownOutlineRegular size={12} />
    </button>
    <Menu open={open && valid} anchor={null} anchorRef={anchor} portal items={items} maxVisibleRows={6}
      selectedId={target ? undefined : selected} onSelect={choose} onClose={close} />
  </>
}
