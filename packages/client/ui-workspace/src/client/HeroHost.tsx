import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { WorkspaceBaseline } from '@deepseek-ai/dsh-api-remotes/client'
import { IconChevronDownOutlineRegular, Menu, Tooltip, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { PropsHooks, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { hostKey } from './draft-picker.ts'
import { HeroWorkspace } from './HeroWorkspace.tsx'
import type { UiWorkspaceService } from './navigation.ts'
import type { PendingHero } from './pending-hero.ts'
import { LOCAL_HOST_REF, type SessionHost, type SessionHostInfo, type SessionHostRef, type SessionHosts } from './session-hosts.ts'
import css from './HeroHost.module.css'

export interface HeroHostInjected {
  hooks: {
    heroHosts: SessionHosts['directory']
    openingHero: PendingHero['view']
    emptyHero: UiWorkspaceService['emptyHero']
    waitingSession: UiWorkspaceService['waitingSession']
    fallbackHost: UiWorkspaceService['fallbackHost']
  }
  cancelRestore: () => void
  returnFromEmpty: () => void
  owner: (id: SessionId) => SessionHostRef | undefined
  retryDefault: () => void
  resolveHost?: (ref: SessionHostRef) => Pick<SessionHost, 'renderWorkspaceAdder' | 'draftScope'> | undefined
  readTargets: (ref: SessionHostRef, signal: AbortSignal) => Promise<WorkspaceBaseline>
  prefetchHost?: (ref: SessionHostRef) => void
  prefetchRecent?: (selected: string | undefined) => void
  holdHostMenu?: PendingHero['holdHostMenu']
  switchHost: (ref: SessionHostRef, signal: AbortSignal) => Promise<void>
  createOnHost: UiWorkspaceService['createOnHost']
  reportFailure: (reason: unknown) => void
}

type Props = PropsRuntime<'conversation.hero.draftTarget'> & PropsLocale<'workspace'> & { children: ReactNode }
  & Omit<HeroHostInjected, 'hooks'> & PropsHooks<HeroHostInjected['hooks']> & Partial<PropsRenderFactories>

/** Add one Host menu beside the original Workspace and preset controls. */
export function HeroHost(props: Props) {
  const directory = props.useHeroHosts(value => value)
  const preview = props.useOpeningHero(value => props.draftAvailable ? value : null)
  const empty = props.useEmptyHero(value => props.draftAvailable ? value : null)
  const waiting = props.useWaitingSession(value => value)
  const workspaceRevision = props.useWorkspaces(state => state.phase === 'ready' ? state.items : undefined)
  const fallback = props.useFallbackHost(value => !preview && !empty && !props.targetSessionId ? value : undefined)
  const [switching, setSwitching] = useState(false)
  if (waiting && !props.targetSessionId && !preview && !empty) {
    const ref = waiting.host
    const host = ref && directory.hosts.find(info => hostKey(info.ref) === hostKey(ref))
    return <>
      <span role="status">{host && `${host.label} · `}{props.t('hero.waitingSession')}</span>
      <button type="button" className={css.host} onClick={props.cancelRestore}>{props.t('hero.cancelRestore')}</button>
    </>
  }
  const current = preview?.host ?? empty?.host
    ?? (props.targetSessionId ? props.owner(props.targetSessionId) : fallback?.host ?? LOCAL_HOST_REF)
  const selected = current ? hostKey(current) : undefined
  const show = empty !== null || !!fallback?.retry || (preview && preview.host.providerId !== LOCAL_HOST_REF.providerId)
    || directory.hosts.length > 1 || directory.pendingProviders.length > 0 || props.targetSessionId?.startsWith('zr~')
  const active = directory.hosts.find(info => hostKey(info.ref) === selected)
  const pending = current !== undefined && directory.pendingProviders.includes(current.providerId)
  const hasTarget = !!preview || !!empty || !!fallback || props.targetSessionId !== undefined
  return <>
    {show && <HostMenu key={props.targetSessionId} {...props} hosts={directory.hosts} selected={selected} setSwitching={setSwitching}
      unavailable={hasTarget && (pending || !active || active.phase === 'offline' || active.phase === 'connecting')} />}
    {fallback?.retry && <button type="button" className={css.host} onClick={props.retryDefault}>{props.t('hero.retry')}</button>}
    {fallback?.choice && <label className={css.host}>{fallback.choice.title}
      <select value="" disabled={switching} onChange={(event) => {
        if (!fallback.choice || !event.target.value) return
        setSwitching(true)
        void props.createOnHost(fallback.host, fallback.choice.workspace, event.target.value)
          .catch(props.reportFailure).finally(() => { setSwitching(false) })
      }}>
        <option value="" disabled>{props.t('hero.pickPreset')}</option>
        {fallback.choice.presets.map(item => <option key={item.id} value={item.id}>{item.name ?? item.id}</option>)}
      </select>
    </label>}
    {!fallback?.choice && (show || preview
      ? <HeroWorkspace {...props} active={pending ? undefined : active} preview={preview}
        switching={switching} workspaceRevision={workspaceRevision} />
      : props.children)}
    {empty && <button type="button" className={css.host} onClick={props.returnFromEmpty}>{props.t('hero.return')}</button>}
  </>
}

function HostIcon({ info }: { info: SessionHostInfo }) {
  const local = info.ref.providerId === LOCAL_HOST_REF.providerId
  return <span aria-hidden="true" className={css.icon} data-hero-host-icon={local ? 'local' : 'remote'}>
    {!local && info.icon != null ? info.icon : <svg width="16" height="16" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
      <path d={local
        ? 'M6 14h4m-2-3v3M2.5 2.5h11a1 1 0 0 1 1 1V10a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z'
        : 'M3 2.5h10a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Zm0 6h10a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1ZM4.5 5h.25m-.25 6h.25'} />
    </svg>}
  </span>
}

function HostMenu({ hosts, selected, switchHost, prefetchHost, prefetchRecent, holdHostMenu, setSwitching, t, unavailable }: Props & {
  unavailable: boolean
  setSwitching: (pending: boolean) => void
  hosts: readonly SessionHostInfo[]
  selected: string | undefined
}) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [destination, setDestination] = useState<SessionHostInfo>()
  const pending = !!destination
  const request = useRef<AbortController | null>(null)
  const release = useRef<(() => void) | undefined>(undefined)
  const [failure, setFailure] = useState<string>()
  const close = useCallback(() => {
    release.current?.()
    release.current = undefined
    setOpen(false)
    setQuery('')
    setFailure(undefined)
  }, [])
  const dismiss = useCallback(() => {
    request.current?.abort()
    request.current = null
    setDestination(undefined)
    setSwitching(false)
    close()
  }, [close, setSwitching])
  const active = hosts.find(info => hostKey(info.ref) === selected)
  // The last label belongs to this target Session only. Never route a pick through a stale Host.
  const [last, setLast] = useState(active)
  if (active && active !== last) setLast(active)
  const displayed = destination ?? active ?? (last && (!selected || hostKey(last.ref) === selected) ? last : undefined)
  useEffect(() => {
    if (unavailable) dismiss()
  }, [unavailable, dismiss])
  useEffect(() => () => {
    release.current?.()
    request.current?.abort()
    if (request.current) setSwitching(false)
  }, [setSwitching])

  const choose = useCallback((id: string) => {
    if (unavailable) return
    if (id === selected) { dismiss(); return }
    const host = hosts.find(info => hostKey(info.ref) === id)
    if (host?.phase !== 'ready' || !host.capabilities.connectBlank) return
    request.current?.abort()
    // A confirmed choice transfers the wait to switchHeroHost's directory check.
    // A failed lookup must let the original binding resume even if the error menu opens.
    release.current?.()
    release.current = undefined
    setOpen(false)
    anchor.current?.focus({ preventScroll: true })
    setFailure(undefined)
    const controller = new AbortController()
    request.current = controller
    setDestination(host)
    setSwitching(true)
    void switchHost(host.ref, controller.signal).then(() => {
      if (!controller.signal.aborted) close()
    }, (error: unknown) => {
      if (controller.signal.aborted) return
      if (error instanceof Error && error.name === 'AbortError') { close(); return }
      setFailure(error instanceof Error ? error.message : t('draft.unavailable'))
      setOpen(true)
    }).finally(() => {
      if (request.current === controller && !controller.signal.aborted) {
        request.current = null
        setDestination(undefined)
        setSwitching(false)
      }
    })
  }, [hosts, selected, close, dismiss, switchHost, setSwitching, t, unavailable])
  const label = (info: SessionHostInfo) => {
    const name = info.ref.providerId === LOCAL_HOST_REF.providerId && info.label === 'Local Host' ? t('hero.local') : info.label
    if (info.phase === 'ready' && info.capabilities.connectBlank) return name
    const status = info.phase === 'offline' ? t('session.offline')
      : info.phase === 'connecting' ? t('hero.connecting') : t('hero.unavailable')
    return `${name} · ${status}`
  }
  const title = destination ? `${label(destination)} · ${t('hero.switching')}` : displayed ? label(displayed) : t('draft.host')
  const mac = typeof document !== 'undefined' && /darwin|mac|iphone|ipad/iu.test(document.documentElement.dataset.platform ?? navigator.platform)
  const matching = query.trim() ? new TextSearchIndex(hosts, info => ({ fuzzy: [info.label, label(info)] })).search(query) : hosts
  const items: MenuEntry[] = matching.map(info => ({
    id: hostKey(info.ref), label: label(info),
    icon: <HostIcon info={info} />,
    ...(hostKey(info.ref) !== selected && { onPreview: () => prefetchHost?.(info.ref) }),
    disabled: info.phase !== 'ready' || !info.capabilities.connectBlank,
  }))

  return <>
    <Tooltip label={t('hero.switchHost')} shortcutKeys={mac ? ['⌃', 'H'] : ['Alt', 'Shift', 'H']} side="top" portal disabled={open || pending}>
      <button ref={anchor} type="button" className={css.host} data-testid="hero-host" data-hero-host="" aria-haspopup="menu" aria-expanded={open}
        disabled={unavailable} aria-busy={pending} aria-keyshortcuts={mac ? 'Control+H' : 'Alt+Shift+H'}
        onKeyDown={(event) => { if (pending && event.key === 'Escape') { event.stopPropagation(); dismiss() } }}
        onClick={() => {
          if (open) { dismiss(); return }
          if (pending) dismiss()
          release.current = holdHostMenu?.()
          setOpen(true)
          prefetchRecent?.(selected)
        }}>
        {displayed && <HostIcon info={displayed} />}
        <span className={css.label}>{title}</span><IconChevronDownOutlineRegular size={12} />
      </button>
    </Tooltip>
    <Menu open={open && !unavailable} anchor={null} anchorRef={anchor} portal items={items} maxVisibleRows={6}
      listClassName="hero-picker" search={{ label: t('hero.searchHosts'), value: query, onChange: setQuery,
        emptyMessage: t('hero.noHosts'), skipAutoFocusOnTouch: true, navigateResults: true }}
      selectedId={selected} onSelect={choose} onClose={dismiss}>
      {failure && <div role="alert" className={css.failure}>{failure}</div>}
    </Menu>
  </>
}
