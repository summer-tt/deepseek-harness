// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  WorkspaceId, WorkspaceSnapshot, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { allowAllAccess, bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ShortcutCatalogEntry, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { DirectoryFlowOwnerProps, WorkspacePickerProps } from '../src/client/contract/slots.ts'
import { WorkspacePicker } from '../src/client/WorkspacePicker.tsx'
import { HeroWorkspace } from '../src/client/HeroWorkspace.tsx'
import { HeroHost } from '../src/client/HeroHost.tsx'
import { RestoreFrame } from '../src/client/RestoreFrame.tsx'
import { LOCAL_HOST_REF, type SessionHostInfo } from '../src/client/session-hosts.ts'
import { zh } from '../src/client/locales.ts'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.platform
})

const noShortcuts = <S,>(selector: (rows: readonly ShortcutCatalogEntry[]) => S): S => selector([])

// The seat's key domain is workspace ∪ common; the stub mirrors the real
// lookup chain (namespace, then common vocabulary, then the key).
const t: WorkspacePickerProps['t'] = makeTranslate(zh, commonZh)

const wid = (id: string) => id as WorkspaceId
function workspace(id: string, title = id): WorkspaceView {
  return {
    workspaceId: wid(id), path: `/projects/${id}`, title, sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}
function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}
const sessions: SessionListState = {
  ids: [], byId: {}, phase: 'ready', projectionsBySession: {},
}
const noPendingInteraction: SessionStatusSnapshot = new Map()
const workspaceState = (items: readonly WorkspaceView[]): WorkspaceSnapshot => ({
  items, archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
})
function anchor(): { current: HTMLElement } {
  const element = document.createElement('button')
  element.getBoundingClientRect = () => ({
    top: 10, left: 20, width: 30, height: 40, right: 50, bottom: 50,
    x: 20, y: 10, toJSON: () => ({}),
  })
  return { current: element }
}

/**
 * Probe occupant of the directory-flow hole: records the latest owner
 * conversation so tests drive onPicked/onCancel/onError like a composed flow
 * package would, and renders a marker element while the flow is open.
 */
function flowProbe() {
  const probe: { owner: DirectoryFlowOwnerProps | undefined } = { owner: undefined }
  const renderSlot = ((_name: string, owner: DirectoryFlowOwnerProps) => {
    probe.owner = owner
    return owner.open ? <div data-testid="directory-flow" data-busy={owner.busy} /> : null
  }) as never
  return { probe, renderSlot }
}

/** Manual occupancy source bound like the renderer would: flip() drives the hook like a real registration change. */
function occupancySource(initial = true) {
  let occupied = initial
  const listeners = new Set<() => void>()
  const useDirectoryFlow = bindSnapshotSelector({
    getSnapshot: () => occupied,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  return {
    useDirectoryFlow,
    flip: (next: boolean) => {
      occupied = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function mount(
  items: readonly WorkspaceView[] = [workspace('alpha', 'Alpha')],
  createWorkspace = vi.fn(),
  occupancy = occupancySource(),
  filterWorkspace?: (id: WorkspaceId) => boolean,
  onAddWorkspace?: () => void,
  workspaceTitle?: WorkspacePickerProps['workspaceTitle'],
  hostDirectory?: WorkspacePickerProps['hostDirectory'],
  allowAddWorkspace = onAddWorkspace === undefined,
  selectedId?: WorkspaceId,
) {
  const onPick = vi.fn()
  const onClose = vi.fn()
  const anchorRef = anchor()
  document.body.append(anchorRef.current)
  onTestFinished(() => { anchorRef.current.remove() })
  const { probe, renderSlot } = flowProbe()
  let open = true
  let currentItems = items
  const renderPicker = () => (
    <WorkspacePicker
      open={open}
      anchorRef={anchorRef}
      useSessions={hook(sessions)}
      useSessionStatus={hook(noPendingInteraction)}
      useSessionRetainInfo={() => undefined}
      usePanelInfo={usePanelInfo} useContextMenu={contextMenuHook()} useResource={useResource}
      useWorkspaces={hook(workspaceState(currentItems))}
      filterWorkspace={filterWorkspace}
      workspaceTitle={workspaceTitle}
      allowAddWorkspace={allowAddWorkspace}
      hostDirectory={hostDirectory}
      selectedId={selectedId}
      onAddWorkspace={onAddWorkspace}
      {...allowAllAccess}
      {...responsiveHooks()} {...themeHooks()}
      onPick={onPick}
      onClose={onClose}
      createWorkspace={createWorkspace}
      useDirectoryFlow={occupancy.useDirectoryFlow}
      renderSlot={renderSlot}
      t={t}
    />
  )
  const view = render(renderPicker())
  return {
    view, onPick, onClose, createWorkspace, probe, occupancy, anchor: anchorRef.current,
    setDirectory: (next: WorkspacePickerProps['hostDirectory']) => {
      hostDirectory = next
      view.rerender(renderPicker())
    },
    rerenderItems: (nextItems: readonly WorkspaceView[]) => {
      currentItems = nextItems
      view.rerender(renderPicker())
    },
    setOpen: (nextOpen: boolean) => {
      open = nextOpen
      view.rerender(renderPicker())
    },
  }
}

function chooseAdd(): void {
  fireEvent.click(screen.getByRole('menuitem', { name: '添加工作区…' }))
}

describe('WorkspacePicker', () => {
  it('displays a scoped directory immediately on reopen and refreshes it in the background', async () => {
    const active: SessionHostInfo = { ref: { providerId: 'zen', hostId: 'remote' }, label: 'Peer', phase: 'ready', generation: 1,
      capabilities: { connectBlank: true } }
    const host = { draftScope: 'scope' }
    const revision = [workspace('example')]
    const next = Promise.withResolvers<WorkspaceSnapshot>()
    const readTargets = vi.fn(async () => workspaceState(revision)).mockResolvedValueOnce(workspaceState(revision))
      .mockReturnValueOnce(next.promise).mockRejectedValueOnce(new Error('revoked'))
    const reportFailure = vi.fn()
    function show(open: boolean) {
      return <HeroWorkspace active={active} workspaceMenuOpen={open} reportFailure={reportFailure}
        readTargets={readTargets} workspaceRevision={revision} resolveHost={() => host} createOnHost={vi.fn()}
        renderHostTarget={({ directory }) => typeof directory === 'string' ? directory : directory[0]?.title}>fallback</HeroWorkspace>
    }
    const view = render(show(false))
    view.rerender(show(true))
    await screen.findByText('example')
    view.rerender(show(false))
    view.rerender(show(true))
    expect(screen.getByText('example')).toBeTruthy()
    expect(readTargets).toHaveBeenCalledTimes(2)
    await act(async () => { next.resolve(workspaceState([workspace('latest')])) })
    expect(screen.getByText('latest')).toBeTruthy()
    view.rerender(show(false))
    view.rerender(show(true))
    expect(screen.getByText('latest')).toBeTruthy()
    await screen.findByText('unavailable')
    expect(reportFailure).toHaveBeenCalledOnce()
    view.rerender(show(false))
    view.rerender(show(true))
    expect(screen.getByText('loading')).toBeTruthy()
    await screen.findByText('example')
  })

  it.each(['scope', 'adapter', 'generation', 'ownership', 'directory', 'offline', 'denied', 'unscoped'])(
    'does not reuse a directory after %s changes', async (reason) => {
      const active: SessionHostInfo = { ref: { providerId: 'zen', hostId: 'remote' }, label: 'Peer', phase: 'ready', generation: 1,
        capabilities: { connectBlank: true } }
      let host = { draftScope: reason === 'unscoped' ? '' : 'scope' }
      let revision = [workspace('example')]
      const readTargets = vi.fn(async () => workspaceState(revision))
      const reportFailure = vi.fn()
      function show(open: boolean, current = active) {
        return <HeroWorkspace active={current} workspaceMenuOpen={open} reportFailure={reportFailure}
          readTargets={readTargets} workspaceRevision={revision} resolveHost={() => host} createOnHost={vi.fn()}
          renderHostTarget={({ directory }) => typeof directory === 'string' ? directory : directory[0]?.title}>fallback</HeroWorkspace>
      }
      const view = render(show(true))
      await screen.findByText('example')
      view.rerender(show(false))
      if (reason === 'scope') host.draftScope = 'new'
      if (reason === 'adapter') host = { ...host }
      if (reason === 'directory') revision = [workspace('replacement')]
      if (reason === 'offline') view.rerender(show(false, { ...active, phase: 'offline' }))
      if (reason === 'denied') view.rerender(show(false, { ...active, capabilities: { connectBlank: false } }))
      view.rerender(show(true, { ...active, generation: reason === 'generation' ? 2 : 1,
        ...(reason === 'ownership' && { ownershipRevision: 1 }) }))
      expect(screen.getByText('loading')).toBeTruthy()
      await screen.findByText(revision[0]!.title)
      expect(readTargets).toHaveBeenCalledTimes(2)
    })

  it.each(['mouse', 'touch'])('omits search on %s open with a single workspace or loading directory', (pointerType) => {
    const b = mount([workspace('one')])
    b.setOpen(false)
    fireEvent.pointerDown(b.anchor, { pointerType })
    b.setOpen(true)
    expect(screen.queryByRole('searchbox')).toBeNull()
    b.setDirectory('loading')
    expect(screen.queryByRole('searchbox')).toBeNull()
    b.anchor.focus()
    b.setDirectory([workspace('one'), workspace('two')])
    const field = screen.getByRole('searchbox')
    expect(document.activeElement).toBe(b.anchor)
    field.focus()
    fireEvent.change(field, { target: { value: 'two' } })
    b.setDirectory([workspace('one')])
    expect(document.activeElement).toBe(field)
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('two')
    b.setOpen(false)
    fireEvent.keyDown(b.anchor, { key: 'Enter' })
    b.setOpen(true)
    expect(screen.getByRole('searchbox')).toBe(document.activeElement)
  })

  it.each(['missing', 'offline', 'connecting'] as const)('retains the selected Host while %s and unlocks it on recovery', (phase) => {
    const local: SessionHostInfo = { ref: LOCAL_HOST_REF, label: 'Local Host', phase: 'ready', generation: 1,
      capabilities: { connectBlank: true } }
    const remote = { ...local, label: 'Edge', ref: { providerId: 'zen', hostId: 'edge' } }
    const switchHost = vi.fn()
    function show(hosts: SessionHostInfo[]) {
      return <HeroHost draftAvailable={false} targetSessionId={'zr~edge~blank' as SessionListState['ids'][number]}
        useHeroHosts={hook({ hosts, pendingProviders: [] })} useOpeningHero={hook(null)} useEmptyHero={hook(null)} returnFromEmpty={vi.fn()}
        useFallbackHost={hook(undefined)} retryDefault={vi.fn()}
        useSessions={hook(sessions)} useWorkspaces={hook(workspaceState([]))}
        useSessionStatus={hook(noPendingInteraction)} useSessionRetainInfo={() => undefined}
        usePanelInfo={usePanelInfo} useContextMenu={contextMenuHook()} useResource={useResource}
        useShortcuts={noShortcuts}
        {...allowAllAccess} {...responsiveHooks()} {...themeHooks()}
        owner={() => hosts.find(host => host.ref === remote.ref)?.ref} readTargets={vi.fn()} createOnHost={vi.fn()}
        switchHost={switchHost} reportFailure={vi.fn()} renderWorkspace={() => null} t={t}>{null}</HeroHost>
    }
    const view = render(show([local, remote]))
    const trigger = () => screen.getByTestId<HTMLButtonElement>('hero-host')
    expect(trigger().textContent).toContain('Edge')
    fireEvent.click(trigger())
    expect(screen.getByRole('searchbox')).toBeTruthy()
    view.rerender(show(phase === 'missing' ? [local] : [local, { ...remote, phase }]))
    expect.soft(trigger().textContent).toContain('Edge')
    expect.soft(trigger().disabled).toBe(true)
    expect.soft(screen.queryByRole('searchbox')).toBeNull()
    fireEvent.click(trigger())
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(switchHost).not.toHaveBeenCalled()
    view.rerender(show([local, remote]))
    expect(trigger().textContent).toContain('Edge')
    expect(trigger().disabled).toBe(false)
    fireEvent.click(trigger())
    expect(screen.getByRole('searchbox')).toBeTruthy()
  })

  function mountHostMenu(
    switchHost: Parameters<typeof HeroHost>[0]['switchHost'],
    options: {
      fallback?: {
        host: { providerId: string; hostId: string }
        retry?: boolean
        choice?: { workspace: WorkspaceId; title: string; presets: readonly { id: string; name?: string }[] }
      }
      createOnHost?: Parameters<typeof HeroHost>[0]['createOnHost']
      reportFailure?: Parameters<typeof HeroHost>[0]['reportFailure']
      retryDefault?: () => void
      remoteOffline?: boolean
    } = {},
  ) {
    const local: SessionHostInfo = { ref: LOCAL_HOST_REF, label: 'Local Host', phase: 'ready', generation: 1,
      capabilities: { connectBlank: true } }
    const remote = { ...local, ...(options.remoteOffline ? { phase: 'offline' as const } : {}), label: 'Edge',
      ref: { providerId: 'zen', hostId: 'edge' } }
    const hosts = [local, { ...remote, phase: 'offline' as const, ref: { ...remote.ref, hostId: 'down' } }, remote]
    render(<HeroHost draftAvailable={false} useHeroHosts={hook({ hosts, pendingProviders: [] })} useOpeningHero={hook(null)}
      useEmptyHero={hook(null)} returnFromEmpty={vi.fn()}
      useFallbackHost={hook(options.fallback)} retryDefault={options.retryDefault ?? vi.fn()}
      useSessions={hook(sessions)} useWorkspaces={hook(workspaceState([]))}
      useSessionStatus={hook(noPendingInteraction)} useSessionRetainInfo={() => undefined}
      usePanelInfo={usePanelInfo} useContextMenu={contextMenuHook()} useResource={useResource}
      useShortcuts={noShortcuts}
      {...allowAllAccess} {...responsiveHooks()} {...themeHooks()}
      owner={vi.fn()} readTargets={vi.fn()} createOnHost={options.createOnHost ?? vi.fn()} switchHost={switchHost}
      reportFailure={options.reportFailure ?? vi.fn()}
      renderWorkspace={() => null} t={t}>{null}</HeroHost>)
    return remote
  }

  it('retains a remembered offline Host on the Hero and retries it from the Retry button', () => {
    const retryDefault = vi.fn()
    const remoteRef = { providerId: 'zen', hostId: 'edge' }
    const remote = mountHostMenu(vi.fn(), { remoteOffline: true, retryDefault, fallback: { host: remoteRef, retry: true } })
    expect(screen.getByTestId('hero-host').textContent).toContain('Edge')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(retryDefault).toHaveBeenCalledOnce()
    expect(remote.ref).toEqual(remoteRef)
  })

  it('lets the user pick a replacement preset when the remembered preset is unavailable and reports refusals', async () => {
    const remoteRef = { providerId: 'zen', hostId: 'edge' }
    const createOnHost = vi.fn(async () => { throw new Error('Preset refused') })
    const reportFailure = vi.fn()
    mountHostMenu(vi.fn(), {
      createOnHost, reportFailure,
      fallback: {
        host: remoteRef,
        choice: {
          workspace: wid('edge-work'), title: 'Edge · work',
          presets: [{ id: 'coder', name: 'Coder' }, { id: 'minimal' }],
        },
      },
    })
    expect(screen.getByText('Edge · work')).toBeTruthy()
    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(Array.from(select.options).map(option => option.textContent)).toEqual(['原预设不可用，请重新选择预设。', 'Coder', 'minimal'])
    await act(async () => { fireEvent.change(select, { target: { value: 'coder' } }) })
    expect(createOnHost).toHaveBeenCalledExactlyOnceWith(remoteRef, wid('edge-work'), 'coder')
    expect(reportFailure).toHaveBeenCalledOnce()
    expect((reportFailure.mock.calls[0]?.[0] as Error).message).toBe('Preset refused')
  })

  it('keeps the editor mounted and inactive only while the empty main home waits for restoration', () => {
    const cancel = vi.fn()
    const host = { providerId: 'zen', hostId: 'edge' }
    const remote: SessionHostInfo = { ref: host, label: 'Edge', phase: 'ready', generation: 1, capabilities: { connectBlank: true } }
    const frame = (hosts: SessionHostInfo[], draftAvailable = true, waiting = true, draft = false) => (
      <RestoreFrame hero draftAvailable={draftAvailable} useHeroHosts={hook({ hosts, pendingProviders: [] })}
        useFallbackHost={hook(undefined)} useWaitingSession={hook(waiting ? { host } : null)}
        cancelRestore={cancel} useOpeningHero={hook(null)}
        useEmptyHero={hook(draft ? { host } : null)} useSessions={hook(sessions)} useWorkspaces={hook(workspaceState([]))}
        useSessionStatus={hook(noPendingInteraction)} useSessionRetainInfo={() => undefined}
        usePanelInfo={usePanelInfo} useContextMenu={contextMenuHook()} useResource={useResource} useShortcuts={noShortcuts}
        {...allowAllAccess} {...responsiveHooks()} {...themeHooks()} t={t}><textarea defaultValue="kept" /></RestoreFrame>
    )
    const view = render(frame([]))
    const editor = screen.getByDisplayValue('kept')
    expect(editor.closest('[inert]')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('正在恢复上次会话')
    view.rerender(frame([remote]))
    expect(screen.getByRole('status').textContent).toContain('Edge')
    fireEvent.click(screen.getByRole('button', { name: '取消恢复' }))
    expect(cancel).toHaveBeenCalledOnce()
    for (const next of [frame([], true, false), frame([], false), frame([], true, true, true)]) {
      view.rerender(next)
      expect(screen.queryByRole('status')).toBeNull()
      expect(screen.getByRole('textbox')).toBe(editor)
      expect(editor.closest('[inert]')).toBeNull()
    }
  })

  it('aborts a pending Host switch on Escape and ignores its late completion after reopening', async () => {
    const first = Promise.withResolvers<undefined>()
    const second = Promise.withResolvers<undefined>()
    const switchHost = vi.fn<Parameters<typeof HeroHost>[0]['switchHost']>()
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const remote = mountHostMenu(switchHost)
    const trigger = screen.getByTestId<HTMLButtonElement>('hero-host')
    const choose = () => {
      fireEvent.click(trigger)
      const field = screen.getByRole('searchbox', { name: '搜索 Host' })
      fireEvent.keyDown(field, { key: 'ArrowDown' })
      fireEvent.keyDown(field, { key: 'Enter' })
      return field
    }
    choose()
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(trigger.textContent).toContain('Edge')
    expect(trigger.disabled).toBe(false)
    expect(switchHost).toHaveBeenCalledExactlyOnceWith(remote.ref, expect.any(AbortSignal))
    expect(switchHost.mock.calls[0]![1].aborted).toBe(false)
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(switchHost.mock.calls[0]![1].aborted).toBe(true)
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(trigger.disabled).toBe(false)
    choose()
    expect(switchHost).toHaveBeenCalledTimes(2)
    await act(async () => { first.resolve(undefined) })
    expect(trigger.getAttribute('aria-busy')).toBe('true')
    expect(switchHost.mock.calls[1]![1].aborted).toBe(false)
    await act(async () => { second.resolve(undefined) })
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('searches Hosts and skips offline targets while keeping focus in the field', async () => {
    const switchHost = vi.fn(async () => {}).mockRejectedValueOnce(new Error('Connection failed'))
    const remote = mountHostMenu(switchHost)
    fireEvent.click(screen.getByTestId('hero-host'))
    const field = screen.getByRole('searchbox', { name: '搜索 Host' })
    const highlighted = () => document.getElementById(field.getAttribute('aria-activedescendant')!)
    expect(highlighted()?.textContent).toBe('本机')
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(highlighted()?.textContent).toBe('Edge')
    expect(document.activeElement).toBe(field)
    fireEvent.change(field, { target: { value: 'no-such-host' } })
    expect(screen.getByRole('status').textContent).toBe('未找到匹配的 Host')
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(switchHost).not.toHaveBeenCalled()
    fireEvent.change(field, { target: { value: 'edge' } })
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }) })
    expect(switchHost).toHaveBeenCalledExactlyOnceWith(remote.ref, expect.any(AbortSignal))
    expect(screen.getByRole('alert').textContent).toBe('Connection failed')
    const retry = screen.getByRole('searchbox', { name: '搜索 Host' })
    expect(document.activeElement).toBe(retry)
    await act(async () => { fireEvent.keyDown(retry, { key: 'Enter' }) })
    expect(switchHost).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('keeps the typed query while loading and resets the highlight to the selection after clearing', () => {
    const b = mount([], undefined, undefined, undefined, undefined, undefined, 'loading', false, wid('beta'))
    const field = screen.getByRole('searchbox')
    const highlighted = () => document.getElementById(field.getAttribute('aria-activedescendant')!)
    fireEvent.change(field, { target: { value: 'al' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(b.onPick).not.toHaveBeenCalled()
    b.setDirectory([workspace('alpha'), workspace('beta')])
    expect(highlighted()?.textContent).toBe('alpha')
    fireEvent.change(field, { target: { value: '' } })
    expect(highlighted()?.textContent).toBe('beta')
    fireEvent.keyDown(field, { key: 'ArrowUp' })
    expect(highlighted()?.textContent).toBe('alpha')
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(field, { key: 'Enter', repeat: true })
    expect(b.onPick).not.toHaveBeenCalled()
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(b.onPick).toHaveBeenCalledExactlyOnceWith(wid('alpha'))
  })

  it('searches and disambiguates only the selected Host’s original workspace titles and paths', () => {
    const remote = [
      { ...workspace('remote-a', 'Edge · Demo'), originalTitle: 'Demo', path: '/opt/team-a/demo' },
      { ...workspace('remote-b', 'Edge · Demo'), originalTitle: 'Demo', path: '/opt/team-b/demo' },
      workspace('remote-c', 'Title · with separator'),
    ]
    const b = mount([workspace('local'), workspace('other-host')], vi.fn(), occupancySource(),
      undefined, undefined, undefined, remote, false)
    expect(screen.getAllByRole('menuitem')).toHaveLength(3)
    expect(screen.queryByText(/Edge/)).toBeNull()
    expect(screen.getByText('Title · with separator')).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /Demo .*team-a/ })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /Demo .*team-b/ })).toBeTruthy()
    const search = screen.getByRole('searchbox')
    for (const value of ['Edge', 'other-host', 'local']) {
      fireEvent.change(search, { target: { value } })
      expect(screen.queryByRole('menuitem')).toBeNull()
    }
    fireEvent.change(search, { target: { value: 'team-b' } })
    fireEvent.click(screen.getByRole('menuitem'))
    expect(b.onPick).toHaveBeenCalledWith('remote-b')
    expect(b.createWorkspace).not.toHaveBeenCalled()
  })

  it.each([{ directory: 'loading' }, { directory: 'unavailable' }, { directory: [] }] as const)(
    'never opens the local directory for remote status $directory', ({ directory }) => {
      const b = mount([workspace('local')], vi.fn(), occupancySource(), undefined, undefined, undefined, directory, false)
      expect(screen.queryByText('local')).toBeNull()
      expect(screen.queryByText('添加工作区…')).toBeNull()
      expect(Boolean(screen.queryByRole('searchbox'))).toBe(directory === 'loading')
      expect(screen.getByRole<HTMLButtonElement>('menuitem').disabled).toBe(true)
      expect(b.probe.owner?.open).toBe(false)
    })

  it('retains local Add workspace when the selected Host has an empty directory', () => {
    const b = mount([workspace('other-host')], vi.fn(), occupancySource(), undefined, undefined, undefined, [])
    expect(screen.queryByText('other-host')).toBeNull()
    expect(b.probe.owner?.open).toBe(true)
  })

  it('delegates the native add footer to the active Host even when search has no matches', async () => {
    const remote: SessionHostInfo = { ref: { providerId: 'zen', hostId: 'remote' }, label: 'Peer', phase: 'ready', generation: 1,
      capabilities: { connectBlank: true } }
    const open = vi.fn()
    const createOnHost = vi.fn(async () => {})
    let added!: (id: WorkspaceId) => void
    type Target = Parameters<NonNullable<Parameters<typeof HeroWorkspace>[0]['renderHostTarget']>>[0]
    let target!: Target
    render(<HeroWorkspace active={remote} workspaceMenuOpen reportFailure={vi.fn()} createOnHost={createOnHost}
      readTargets={async () => workspaceState([workspace('old')])}
      resolveHost={() => ({ renderWorkspaceAdder: (props) => { added = props.onAdded; return props.renderTarget(open) } })}
      renderHostTarget={(options) => { target = options; return null }}>fallback</HeroWorkspace>)
    await waitFor(() => { expect(target.directory).toEqual([workspace('old')]) })
    const picker = mount([], vi.fn(), occupancySource(), undefined, target.onAddWorkspace, undefined,
      target.directory, target.allowAddWorkspace)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } })
    fireEvent.click(screen.getByRole('menuitem', { name: '添加工作区…' }))
    expect(open).toHaveBeenCalledOnce()
    expect(picker.probe.owner?.open).toBe(false)
    await act(async () => { added(wid('new')) })
    expect(createOnHost).toHaveBeenCalledWith(remote.ref, wid('new'))
  })

  it('offers only the remote add action for an empty Host and removes it on lost access', async () => {
    const remote: SessionHostInfo = { ref: { providerId: 'zen', hostId: 'remote' }, label: 'Peer', phase: 'ready', generation: 1,
      capabilities: { connectBlank: true } }
    const createOnHost = vi.fn(async () => {})
    const readTargets = vi.fn(async () => workspaceState([]))
    const reportFailure = vi.fn()
    const open = vi.fn()
    let added!: (id: WorkspaceId) => void
    type Target = Parameters<NonNullable<Parameters<typeof HeroWorkspace>[0]['renderHostTarget']>>[0]
    let target!: Target
    function show(active: SessionHostInfo) {
      return <HeroWorkspace active={active} workspaceMenuOpen reportFailure={reportFailure} createOnHost={createOnHost}
        readTargets={readTargets} resolveHost={() => ({ renderWorkspaceAdder: (props) => {
          added = props.onAdded
          return props.renderTarget(open)
        } })} renderHostTarget={(options) => { target = options; return null }}>fallback</HeroWorkspace>
    }
    const view = render(show(remote))
    await waitFor(() => { expect(target.directory).toEqual([]) })
    const picker = mount([workspace('local')], vi.fn(), occupancySource(), undefined, target.onAddWorkspace, undefined,
      target.directory, target.allowAddWorkspace)
    expect(screen.queryByText('local')).toBeNull()
    expect(screen.queryByRole('searchbox')).toBeNull()
    chooseAdd()
    expect(open).toHaveBeenCalledOnce()
    expect(picker.probe.owner?.open).toBe(false)
    await act(async () => { added(wid('new')) })
    expect(createOnHost).toHaveBeenCalledExactlyOnceWith(remote.ref, wid('new'))
    expect(readTargets).toHaveBeenCalledTimes(2)
    view.rerender(show({ ...remote, capabilities: { connectBlank: false } }))
    expect(target.directory).toBe('unavailable')
    expect(target.allowAddWorkspace).toBe(false)
    expect(target.onAddWorkspace).toBeUndefined()
  })

  it('accepts a newly added local workspace while the Hero is pending and the menu is closed', () => {
    const local: SessionHostInfo = { ref: LOCAL_HOST_REF, label: 'local', phase: 'ready', generation: 1, capabilities: { connectBlank: true } }
    const createOnHost = vi.fn(async () => {})
    let pick: ((id: WorkspaceId) => void) | undefined
    render(<HeroWorkspace active={local} workspaceMenuOpen={false} reportFailure={vi.fn()} createOnHost={createOnHost}
      preview={{ workspace: wid('old'), title: 'old', failed: false, host: LOCAL_HOST_REF }} readTargets={vi.fn()}
      renderHostTarget={(options) => { if (options.allowAddWorkspace) pick = options.onPick; return null }}>fallback</HeroWorkspace>)
    pick?.(wid('new'))
    expect(createOnHost).toHaveBeenCalledWith(LOCAL_HOST_REF, wid('new'))
  })

  it('loads only the active Host on open, fences late reads and routes a pick to its provider', async () => {
    const local: SessionHostInfo = { ref: LOCAL_HOST_REF, label: 'local', phase: 'ready', generation: 1,
      capabilities: { connectBlank: true } }
    const remote = { ...local, ref: { providerId: 'zen', hostId: 'remote' } }
    const baseline = workspaceState([workspace('remote-only')])
    const delayed = Promise.withResolvers<typeof baseline>()
    const readTargets = vi.fn((_ref: SessionHostInfo['ref'], _signal: AbortSignal) => Promise.resolve(baseline))
      .mockReturnValueOnce(delayed.promise)
    const createOnHost = vi.fn(async () => {})
    const reportFailure = vi.fn()
    type Target = Parameters<NonNullable<Parameters<typeof HeroWorkspace>[0]['renderHostTarget']>>[0]
    let target!: Target
    function show(active: SessionHostInfo | undefined, open = true) {
      return <HeroWorkspace active={active} workspaceMenuOpen={open} reportFailure={reportFailure}
        readTargets={readTargets} createOnHost={createOnHost} renderHostTarget={renderTarget}>fallback</HeroWorkspace>
    }
    function renderTarget(options: Target) { target = options; return null }
    const view = render(show(local, false))
    expect(readTargets).not.toHaveBeenCalled()
    view.rerender(show(local))
    expect(readTargets).toHaveBeenCalledOnce()
    expect(target.allowAddWorkspace).toBe(true)
    view.rerender(show(remote))
    expect(readTargets.mock.calls[0]![1].aborted).toBe(true)
    expect(readTargets.mock.calls[1]![0]).toEqual(remote.ref)
    await act(async () => { delayed.resolve(workspaceState([workspace('local')])) })
    expect(target.directory).toEqual(baseline.items)
    expect(target.allowAddWorkspace).toBe(false)
    target.onPick!(wid('local'))
    expect(createOnHost).not.toHaveBeenCalled()
    target.onPick!(wid('remote-only'))
    expect(createOnHost).toHaveBeenCalledWith(remote.ref, 'remote-only')
    view.rerender(show(undefined))
    expect(target.directory).toBe('unavailable')
    expect(target.allowAddWorkspace).toBe(false)
    expect(readTargets).toHaveBeenCalledTimes(2)
    expect(reportFailure).not.toHaveBeenCalled()
  })

  it('keeps keyboard search available when the directory shrinks to one workspace', () => {
    const alpha = workspace('alpha', 'Alpha')
    const beta = workspace('beta', 'Beta')
    const b = mount([alpha])
    expect(screen.getByRole('searchbox')).toBe(document.activeElement)
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '添加工作区…' })).toBeTruthy()

    b.rerenderItems([alpha, beta])
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Beta' } })
    expect(screen.queryByRole('menuitem', { name: 'Alpha' })).toBeNull()
    b.rerenderItems([alpha])
    expect(screen.queryByRole('menuitem', { name: 'Alpha' })).toBeNull()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toBeTruthy()

    b.rerenderItems([alpha, beta])
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('')
    expect(screen.getByRole('menuitem', { name: 'Beta' })).toBeTruthy()
  })

  it('leaves search unfocused on touch and focuses it on mouse and keyboard reopen', () => {
    const choices = [workspace('alpha', 'Alpha'), workspace('beta', 'Beta')]
    const b = mount(choices)
    b.setOpen(false)
    const getSearch = () => screen.getByRole('searchbox', { name: '搜索工作区' })

    fireEvent.pointerDown(b.anchor, { pointerType: 'touch' })
    b.setOpen(true)
    expect(document.activeElement).not.toBe(getSearch())
    b.setOpen(false)

    fireEvent.pointerDown(b.anchor, { pointerType: 'mouse' })
    b.setOpen(true)
    expect(document.activeElement).toBe(getSearch())
    b.setOpen(false)

    fireEvent.pointerDown(b.anchor, { pointerType: 'touch' })
    fireEvent.keyDown(b.anchor, { key: 'Enter' })
    b.setOpen(true)
    expect(document.activeElement).toBe(getSearch())
  })

  it('filters the full list by displayed title and keeps matching workspaces in order', () => {
    const b = mount([
      workspace('late', 'Later Release'),
      ...Array.from({ length: 5 }, (_, index) => workspace(`workspace-${index}`, `Other ${index}`)),
      workspace('early', 'Earlier release'),
      workspace('default-workspace'),
    ])
    const search = screen.getByRole('searchbox', { name: '搜索工作区' })
    expect(document.activeElement).toBe(search)
    fireEvent.change(search, { target: { value: '  rElEaSe  ' } })
    expect(screen.getAllByRole('menuitem', { name: /release/i }).map(entry => entry.textContent))
      .toEqual(['Later Release', 'Earlier release'])
    expect(screen.queryByRole('menuitem', { name: 'Other 0' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: '添加工作区…' })).toBeTruthy()

    fireEvent.change(search, { target: { value: '默认' } })
    expect(screen.getByRole('menuitem', { name: '默认工作区' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Later Release' })).toBeNull()
    fireEvent.change(search, { target: { value: '  ' } })
    expect(screen.getByRole('menuitem', { name: 'Other 0' })).toBeTruthy()
    fireEvent.change(search, { target: { value: 'release' } })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(search)
    expect(search.getAttribute('aria-activedescendant')).toBe(screen.getByRole('menuitem', { name: 'Earlier release' }).id)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Earlier release' }))
    expect(b.onPick).toHaveBeenCalledWith(wid('early'))
  })

  it('keeps the search and Add workspace available on a miss and clears the query on reopen', () => {
    const choices = [workspace('alpha', 'Alpha'), workspace('beta', 'Beta')]
    const b = mount(choices)
    const search = screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索工作区' })
    fireEvent.change(search, { target: { value: 'missing' } })
    expect(screen.getByRole('status').textContent).toBe('未找到匹配的工作区')
    expect(screen.queryByRole('menuitem', { name: 'Alpha' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: '添加工作区…' })).toBeTruthy()
    expect(screen.queryByTestId('directory-flow')).toBeNull()
    fireEvent.keyDown(search, { key: 'Escape', isComposing: true })
    expect(b.onClose).not.toHaveBeenCalled()
    expect(fireEvent.keyDown(search, { key: 'Enter' })).toBe(false)
    expect(b.onPick).not.toHaveBeenCalled()
    expect(screen.queryByTestId('directory-flow')).toBeNull()
    expect(fireEvent.keyDown(search, { key: 'Tab' })).toBe(false)
    const add = screen.getByRole('menuitem', { name: '添加工作区…' })
    expect(document.activeElement).toBe(add)
    fireEvent.keyDown(add, { key: 'Escape' })
    expect(b.onClose).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(b.anchor)
    b.setOpen(false)
    b.setOpen(true)

    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索工作区' }).value).toBe('')
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toBeTruthy()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows the no-match status when the directory flow is unavailable', () => {
    mount([workspace('alpha', 'Alpha'), workspace('beta', 'Beta')], vi.fn(), occupancySource(false))
    const search = screen.getByRole('searchbox', { name: '搜索工作区' })
    fireEvent.change(search, { target: { value: 'missing' } })
    expect(screen.getByRole('status').textContent).toBe('未找到匹配的工作区')
    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(fireEvent.keyDown(search, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(search)
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toBeTruthy()
  })

  it('ranks name prefixes, substrings and fuzzy hits ahead of path matches', () => {
    const b = mount([
      { ...workspace('path', 'Archive'), path: '/projects/dsh/Archive' },
      workspace('fuzzy', 'deepseek-harness'),
      workspace('substring', 'Team DSH'),
      workspace('prefix', 'DSH release'),
    ])
    const search = screen.getByRole('searchbox', { name: '搜索工作区' })
    expect(screen.queryByRole('button', { name: '清除搜索' })).toBeNull()
    fireEvent.change(search, { target: { value: 'ＤＳＨ' } })
    expect(screen.getAllByRole('menuitem').map(entry => entry.textContent))
      .toEqual(['DSH release', 'Team DSH', 'deepseek-harness', 'Archive', '添加工作区…'])
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(b.onPick).toHaveBeenCalledWith(wid('prefix'))
  })

  it('matches every query term across names and paths while ignoring accents', () => {
    const b = mount([
      { ...workspace('first', 'Café'), path: '/projects/first/Café' },
      { ...workspace('second', 'Café'), path: '/checkouts/second/Café' },
    ])
    const search = screen.getByRole('searchbox', { name: '搜索工作区' })
    fireEvent.change(search, { target: { value: 'Cafe /checkouts/' } })
    expect(screen.getAllByRole('menuitem').map(entry => entry.textContent))
      .toEqual(['Café second/Café', '添加工作区…'])
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(b.onPick).toHaveBeenCalledWith(wid('second'))
  })

  it('filters same-title workspaces by a visible suffix or an undisplayed parent path', () => {
    const b = mount([
      { ...workspace('alpha', 'Shared'), path: '/projects/first/Shared' },
      { ...workspace('beta', 'Shared'), path: '/checkouts/second/Shared' },
    ])
    const search = screen.getByRole('searchbox', { name: '搜索工作区' })
    fireEvent.change(search, { target: { value: '  SECOND/SH  ' } })
    expect(screen.getAllByRole('menuitem').map(entry => entry.textContent))
      .toEqual(['Shared second/Shared', '添加工作区…'])

    fireEvent.change(search, { target: { value: '/checkouts/' } })
    expect(screen.getAllByRole('menuitem').map(entry => entry.textContent))
      .toEqual(['Shared second/Shared', '添加工作区…'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Shared second/Shared' }))
    expect(b.onPick).toHaveBeenCalledWith(wid('beta'))
  })

  it('labels same-title Workspaces with distinguishing path suffixes and forwards the selected id', () => {
    const b = mount([
      { ...workspace('alpha', 'Shared'), path: '/one/a/Shared' },
      { ...workspace('beta', 'Shared'), path: '/two/a/Shared' },
      workspace('gamma', 'Alone'),
    ])
    expect(screen.getAllByRole('menuitem').map(entry => entry.textContent))
      .toEqual(['Shared one/a/Shared', 'Shared two/a/Shared', 'Alone', '添加工作区…'])
    // The full path stays reachable when a narrow menu truncates the row.
    expect(screen.getByText('two/a/Shared').parentElement?.title).toBe('/two/a/Shared')
    expect(screen.getByRole('menuitem', { name: 'Alone' }).querySelector('[title]')).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Shared two/a/Shared' }))
    expect(b.onPick).toHaveBeenCalledWith(wid('beta'))
  })

  it('searches only the selected Host’s workspaces by projected title and path', () => {
    const b = mount([
      workspace('local', 'Café'), workspace('peer-a', 'A'), workspace('peer-b', 'B'),
    ], undefined, undefined, id => id.startsWith('peer-'), vi.fn(), (_id, title) => `Café ${title}`)
    const search = screen.getByRole('searchbox', { name: '搜索工作区' })
    fireEvent.change(search, { target: { value: 'ＣＡＦＥ peer-b' } })
    expect(screen.getAllByRole('menuitem').map(entry => entry.textContent)).toEqual(['Café B', '添加工作区…'])
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(b.onPick).toHaveBeenCalledExactlyOnceWith(wid('peer-b'))
  })

  it('offers local workspaces and opens the directory flow when only filtered rows remain', () => {
    const local = workspace('local', 'Local project')
    const remote = workspace('remote', 'Remote project')
    const b = mount([local, remote], undefined, undefined, id => id === local.workspaceId)
    expect(screen.getAllByRole('menuitem').map(entry => entry.textContent))
      .toEqual(['Local project', '添加工作区…'])
    b.rerenderItems([remote])
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByTestId('directory-flow')).toBeTruthy()
  })

  it('pins delegated Add Workspace after the filtered rows and never opens the local flow', () => {
    const add = vi.fn()
    const b = mount([workspace('local', 'Local'), workspace('remote', 'Remote')], undefined, undefined, id => id === wid('remote'), add)
    expect(screen.getAllByRole('menuitem').map(entry => entry.textContent)).toEqual(['Remote', '添加工作区…'])
    chooseAdd()
    expect(b.onClose).toHaveBeenCalled()
    expect(add).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('directory-flow')).toBeNull()
    expect(b.createWorkspace).not.toHaveBeenCalled()
    b.rerenderItems([])
    expect(screen.getAllByRole('menuitem').map(entry => entry.textContent)).toEqual(['添加工作区…'])
    expect(add).toHaveBeenCalledOnce()
  })

  it('opens the composed directory flow, adopts its picked path, and selects the returned Workspace', async () => {
    const created = { ...workspace('adopted'), path: '/tmp/project', title: 'project' }
    const createWorkspace = vi.fn(async () => created)
    const b = mount([workspace('alpha', 'Alpha')], createWorkspace)
    expect(screen.queryByTestId('directory-flow')).toBeNull()
    chooseAdd()
    expect(b.onClose).toHaveBeenCalled()
    expect(screen.getByTestId('directory-flow')).toBeTruthy()
    await act(async () => { b.probe.owner!.onPicked('/tmp/project') })
    expect(createWorkspace).toHaveBeenCalledWith({ path: '/tmp/project' })
    await waitFor(() => { expect(b.onPick).toHaveBeenCalledWith(created.workspaceId) })
    // Successful adoption withdraws the flow request.
    expect(screen.queryByTestId('directory-flow')).toBeNull()
  })

  it('raises the flow straight from the anchor gesture when adding is the only entry', () => {
    // Nothing to list and one action left: a one-row menu would offer no
    // choice, so the owner's open request lands in the flow itself.
    const b = mount([])
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '添加工作区…' })).toBeNull()
    expect(b.onClose).toHaveBeenCalled()
    expect(screen.getByTestId('directory-flow')).toBeTruthy()
  })

  it('treats flow cancellation as a silent no-op', () => {
    const b = mount([workspace('alpha', 'Alpha')])
    chooseAdd()
    act(() => { b.probe.owner!.onCancel() })
    expect(screen.queryByTestId('directory-flow')).toBeNull()
    expect(b.createWorkspace).not.toHaveBeenCalled()
    expect(b.onPick).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reports a non-Error adoption failure in the folder-error surface', async () => {
    const b = mount([workspace('alpha', 'Alpha')], vi.fn(async () => { throw 'permission denied' }))
    chooseAdd()
    await act(async () => { b.probe.owner!.onPicked('/one/project') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件夹' })).toBeTruthy()
    })
    expect(screen.getByRole('alert').textContent).toBe('permission denied')
    expect(b.probe.owner!.open).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '重新选择' }))
    expect(b.probe.owner!.open).toBe(true)
    expect(b.onPick).not.toHaveBeenCalled()
  })

  it('disables every menu action from flow open through adoption, and reports busy to the flow', async () => {
    let resolve!: (workspace: WorkspaceView) => void
    const pending = new Promise<WorkspaceView>((settle) => { resolve = settle })
    const created = workspace('adopted')
    const b = mount([workspace('alpha', 'Alpha')], vi.fn(() => pending))
    chooseAdd()
    // The flow is open but nothing is picked yet: a chooser pending on the
    // host display must already block concurrent workspace actions.
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: 'Alpha' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: '添加工作区…' }).disabled).toBe(true)
    act(() => { b.probe.owner!.onPicked('/tmp/project') })
    expect(b.probe.owner!.busy).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: 'Alpha' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: '添加工作区…' }).disabled).toBe(true)
    await act(async () => { resolve(created); await pending })
    expect(b.probe.owner!.busy).toBe(false)
  })

  it('shows the flow-reported failure in the folder-error surface', () => {
    const b = mount([workspace('alpha', 'Alpha')])
    chooseAdd()
    act(() => { b.probe.owner!.onError('no chooser installed') })
    expect(screen.getByRole('alert').textContent).toBe('no chooser installed')
    expect(screen.queryByTestId('directory-flow')).toBeNull()
    expect(b.createWorkspace).not.toHaveBeenCalled()
  })

  it('closes the folder-error surface when the user cancels', () => {
    const b = mount([workspace('alpha', 'Alpha')])
    chooseAdd()
    act(() => { b.probe.owner!.onError('no chooser installed') })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('waits to show its menu until an optional anchor is available', () => {
    const { renderSlot } = flowProbe()
    render(
      <WorkspacePicker
        open useSessions={hook(sessions)} useWorkspaces={hook(workspaceState([workspace('alpha', 'Alpha')]))}
        useSessionStatus={hook(noPendingInteraction)}
        useSessionRetainInfo={() => undefined}
        usePanelInfo={usePanelInfo} useContextMenu={contextMenuHook()} useResource={useResource}
        {...allowAllAccess}
        {...responsiveHooks()} {...themeHooks()}
        onPick={vi.fn()} onClose={vi.fn()} createWorkspace={vi.fn()}
        useDirectoryFlow={occupancySource().useDirectoryFlow} renderSlot={renderSlot} t={t}
      />,
    )
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('keeps the menu up while the list baseline is still in flight', () => {
    const state: WorkspaceSnapshot = {
      ...workspaceState([]), phase: 'pending', state: 'loading',
    }
    const { renderSlot } = flowProbe()
    render(
      <WorkspacePicker
        open anchorRef={anchor()} useSessions={hook(sessions)} useWorkspaces={hook(state)}
        useSessionStatus={hook(noPendingInteraction)}
        useSessionRetainInfo={() => undefined}
        usePanelInfo={usePanelInfo} useContextMenu={contextMenuHook()} useResource={useResource}
        {...allowAllAccess}
        {...responsiveHooks()} {...themeHooks()}
        onPick={vi.fn()} onClose={vi.fn()} createWorkspace={vi.fn()}
        useDirectoryFlow={occupancySource().useDirectoryFlow} renderSlot={renderSlot} t={t}
      />,
    )
    // An empty list is not final yet: jumping into the directory flow here
    // would pre-empt the workspaces about to arrive.
    expect(screen.getByRole('status').textContent).toBe('正在加载工作区…')
    expect(screen.queryByTestId('directory-flow')).toBeNull()
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(screen.getByRole('menuitem', { name: '添加工作区…' })).toBeTruthy()
  })

  it('shows no popover at all when nothing is listed and nothing can be added', () => {
    // A composition mounting this package without any directory-picker: the
    // hero anchor has neither a Workspace to pick nor a way to add one, so it
    // must not claim a choice with an empty menu.
    const b = mount([], vi.fn(), occupancySource(false))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByTestId('directory-flow')).toBeNull()
    expect(b.createWorkspace).not.toHaveBeenCalled()
  })

  it('holds the anchor gesture while an adoption is still settling', async () => {
    // The auto-open path obeys the same busy rule as the disabled menu entry:
    // an occupant that re-registers mid-adoption must not raise a second flow.
    let resolve!: (workspace: WorkspaceView) => void
    const pending = new Promise<WorkspaceView>((settle) => { resolve = settle })
    const created = workspace('adopted')
    const b = mount([workspace('alpha', 'Alpha')], vi.fn(() => pending))
    chooseAdd()
    act(() => { b.probe.owner!.onPicked('/tmp/project') })
    expect(b.probe.owner!.busy).toBe(true)
    // The list empties under the still-settling adoption (the workspace was
    // deleted elsewhere), which would otherwise make add the only entry.
    act(() => { b.rerenderItems([]) })
    expect(b.createWorkspace).toHaveBeenCalledTimes(1)
    await act(async () => { resolve(created); await pending })
    expect(b.probe.owner!.busy).toBe(false)
  })

  it('hides the add entry while the directory-flow hole is empty', () => {
    mount([workspace('alpha', 'Alpha')], vi.fn(), occupancySource(false))
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: '添加工作区…' })).toBeNull()
  })

  it('shows the add entry when a flow package activates after the first paint', () => {
    const b = mount([workspace('alpha', 'Alpha')], vi.fn(), occupancySource(false))
    expect(screen.queryByRole('menuitem', { name: '添加工作区…' })).toBeNull()
    // Registration changes flow through the subscription, no re-render needed.
    act(() => { b.occupancy.flip(true) })
    expect(screen.getByRole('menuitem', { name: '添加工作区…' })).toBeTruthy()
  })

  it('keeps Choose again inert while the flow occupant is gone, and snaps back a flow opened over an empty hole', async () => {
    const b = mount([workspace('alpha', 'Alpha')], vi.fn(async () => { throw new Error('adoption failed') }))
    chooseAdd()
    await act(async () => { b.probe.owner!.onPicked('/one/project') })
    await waitFor(() => { expect(screen.getByRole('dialog', { name: '无法打开文件夹' })).toBeTruthy() })
    // The occupant unloads while the error dialog is up: retrying would open
    // a flow nobody can serve or cancel, so the button goes inert.
    act(() => { b.occupancy.flip(false) })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重新选择' }).disabled).toBe(true)
    // Cancel stays the way out, and the menu actions are usable again.
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: 'Alpha' }).disabled).toBe(false)
  })

  it('withdraws an open flow when its occupant unloads, re-enabling the menu actions', () => {
    const b = mount([workspace('alpha', 'Alpha')])
    chooseAdd()
    expect(screen.getByTestId('directory-flow')).toBeTruthy()
    // The flow plugin unloads mid-interaction (HMR): nobody is left to
    // cancel, so the owner withdraws and the actions come back.
    act(() => { b.occupancy.flip(false) })
    expect(b.probe.owner!.open).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: 'Alpha' }).disabled).toBe(false)
    expect(screen.queryByRole('menuitem', { name: '添加工作区…' })).toBeNull()
  })
})

describe('HeroHost shortcut hints', () => {
  it('renders the Host picker hint only from the effective hero.host.pick catalog entry', async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    })
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} })))
    document.documentElement.dataset.platform = 'darwin'
    const catalog = createSnapshotStore<readonly ShortcutCatalogEntry[]>([])
    const useShortcuts = bindSnapshotSelector(catalog)
    const local: SessionHostInfo = {
      ref: LOCAL_HOST_REF, label: 'Local Host', phase: 'ready', generation: 1,
      capabilities: { connectBlank: true },
    }
    const remote = { ...local, label: 'Edge', ref: { providerId: 'zen', hostId: 'edge' } }
    const row = (
      id: ShortcutCommandId,
      keys: readonly string[],
      aria: string | undefined,
      binding: ShortcutCatalogEntry['binding'],
    ): ShortcutCatalogEntry => ({
      id, label: String(id), aliases: [], keys, aria, binding, modified: true, conflicts: [], issue: null,
    })
    render(<HeroHost draftAvailable={false} useHeroHosts={hook({ hosts: [local, remote], pendingProviders: [] })}
      useOpeningHero={hook(null)} useEmptyHero={hook(null)} returnFromEmpty={vi.fn()}
      useFallbackHost={hook(undefined)} retryDefault={vi.fn()}
      useSessions={hook(sessions)} useWorkspaces={hook(workspaceState([]))}
      useSessionStatus={hook(noPendingInteraction)} useSessionRetainInfo={() => undefined}
      usePanelInfo={usePanelInfo} useContextMenu={contextMenuHook()} useResource={useResource} useShortcuts={useShortcuts}
      {...allowAllAccess} {...responsiveHooks()} {...themeHooks()}
      owner={vi.fn()} readTargets={vi.fn()} createOnHost={vi.fn()} switchHost={vi.fn()} reportFailure={vi.fn()}
      renderWorkspace={() => null} t={t}>{null}</HeroHost>)
    const trigger = screen.getByTestId<HTMLButtonElement>('hero-host')
    const tooltipState = () => {
      fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
      const bubble = screen.getByRole('tooltip', { hidden: true })
      const state = {
        keycaps: [...bubble.querySelectorAll('kbd')].map(node => node.textContent ?? ''),
        hasShortcut: bubble.hasAttribute('data-has-shortcut'),
      }
      fireEvent.pointerLeave(trigger, { pointerType: 'mouse' })
      return state
    }

    expect(trigger.hasAttribute('aria-keyshortcuts')).toBe(false)
    expect(tooltipState()).toEqual({ keycaps: [], hasShortcut: false })

    act(() => {
      catalog.set([row('hero.workspace.pick' as ShortcutCommandId, ['Ctrl', '+', 'K'], 'Control+K',
        { code: 'KeyK', modifiers: ['control'] })])
    })
    expect(trigger.hasAttribute('aria-keyshortcuts')).toBe(false)

    act(() => {
      catalog.set([row('hero.host.pick' as ShortcutCommandId, ['Meta', '+', 'Shift', '+', 'H'], 'Meta+Shift+H',
        { code: 'KeyH', modifiers: ['shift', 'meta'] })])
    })
    await waitFor(() => { expect(trigger.getAttribute('aria-keyshortcuts')).toBe('Meta+Shift+H') })
    expect(tooltipState()).toEqual({ keycaps: ['Meta', '+', 'Shift', '+', 'H'], hasShortcut: true })

    act(() => {
      catalog.set([row('hero.host.pick' as ShortcutCommandId, ['Ctrl', '+', 'K'], 'Control+K',
        { code: 'KeyK', modifiers: ['control'] })])
    })
    await waitFor(() => { expect(trigger.getAttribute('aria-keyshortcuts')).toBe('Control+K') })
    expect(tooltipState()).toEqual({ keycaps: ['Ctrl', '+', 'K'], hasShortcut: true })

    act(() => {
      catalog.set([row('hero.host.pick' as ShortcutCommandId, [], undefined, null)])
    })
    await waitFor(() => { expect(trigger.hasAttribute('aria-keyshortcuts')).toBe(false) })
    expect(tooltipState()).toEqual({ keycaps: [], hasShortcut: false })
  })
})
