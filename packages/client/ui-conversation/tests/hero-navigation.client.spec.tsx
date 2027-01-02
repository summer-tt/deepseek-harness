// @vitest-environment jsdom
/** Hero picker navigation capability and bare-Core Hero keyboard behavior. */
import './control-row-dom.ts'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ISession } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ShortcutCatalogEntry, ShortcutCommand, ShortcutCommandId, ShortcutFixedCommand, Shortcuts,
} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SlotTestRuntime, stubConfigForm, syncedConfig, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createHeroNavigation } from '../src/client/hero-navigation.ts'
import { installHeroKeys } from '../src/client/skeleton/hero-keys.ts'

usePinnedBrowserLanguages('zh-CN')

// jsdom implements no Range geometry (Lexical measures the caret once the Hero editor is editable).
Range.prototype.getBoundingClientRect = () => ({
  top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
})

const SID = 'session-hero' as SessionId
const WID = 'workspace-hero' as WorkspaceId
const HOST_PICK = 'hero.host.pick' as ShortcutCommandId
const WORKSPACE_PICK = 'hero.workspace.pick' as ShortcutCommandId

function heroNavigation(runtime: SlotTestRuntime) {
  return runtime.ctx.get('heroNavigation')
}

function shortcutRow(
  id: ShortcutCommandId,
  keys: readonly string[],
  aria: string | undefined,
  binding: ShortcutCatalogEntry['binding'] = null,
): ShortcutCatalogEntry {
  return {
    id, label: String(id), aliases: [], keys, aria, binding, modified: true, conflicts: [], issue: null,
  }
}

function shortcutBinding(code: string, modifiers: readonly ('control' | 'alt' | 'shift' | 'meta')[]) {
  return { code, modifiers }
}

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete document.documentElement.dataset.platform
})

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} })))
})

type AppRootProps = PropsRenderSlots<'main'>
function AppRoot({ renderSlot }: AppRootProps) {
  return <>{renderSlot('main', {}, { entryKey: 'conversation' })}</>
}

const LAYOUT_CHILDREN = { main: { kind: 'keyed', scope: 'root' } } as const

function PickerInput({ label, onEscape, onEnter }: {
  label: string
  onEscape: () => void
  onEnter: () => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => { ref.current?.focus() }, [])
  return <input ref={ref} role="searchbox" aria-label={label} onKeyDown={(event) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onEscape()
    } else if (event.key === 'Enter') {
      onEnter()
    }
  }} />
}

function PickerMenu({ children }: { children: ReactNode }) {
  return createPortal(
    <div className="hero-picker" data-menu-popup="">
      {children}
      <div role="menu">
        <div role="presentation">
          <button type="button" role="menuitem">Entry</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

async function bench() {
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  const confirmHost = vi.fn()
  const confirmWorkspace = vi.fn()
  const hostState = createSnapshotStore({ disabled: false })
  let mainReference: ReturnType<typeof runtime.sessions.retain> | undefined
  const openSession = (id: SessionId): void => {
    const next = runtime.sessions.retain(id, { source: 'mainView', facets: { conversation: true } })
    mainReference?.release()
    mainReference = next
  }
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async (_workspaceId: WorkspaceId, beforeOpen: (id: SessionId) => void) => {
      beforeOpen(SID)
      openSession(SID)
    }),
    openSession,
  } as never)
  runtime.ctx.provide('configForms', {
    developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope,
  } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  const catalog = createSnapshotStore<readonly ShortcutCatalogEntry[]>([])
  const commands = new Map<string, ShortcutCommand>()
  const shortcuts = {
    catalog,
    register(command: ShortcutCommand) {
      commands.set(command.id, command)
      return () => {
        const current = commands.get(command.id)
        if (current === command) commands.delete(command.id)
      }
    },
    registerFixed(_command: ShortcutFixedCommand) { return () => {} },
    observeFixedInput(_listener: Parameters<Shortcuts['observeFixedInput']>[0]) { return () => {} },
    describeBinding(_binding: Parameters<Shortcuts['describeBinding']>[0]) {
      return { binding: null, keys: [], issue: null, conflicts: [] }
    },
  } satisfies Pick<Shortcuts, 'catalog' | 'register' | 'registerFixed' | 'observeFixedInput' | 'describeBinding'>
  runtime.ctx.provide('shortcuts', shortcuts)
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.sessions.add({
    id: SID,
    summary: { title: 'S', displayTitle: 'S', cwd: '/proj', blank: true },
    snapshot: { blank: true },
    session: {
      loadOlder: vi.fn<ISession['loadOlder']>(),
      prompt: vi.fn<ISession['prompt']>(async () => ({ ok: true, value: { accepted: true } })),
    },
  })
  openSession(SID)
  await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)
  const feature = await runtime.mount(
    { inject: [...inject], apply },
    syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }),
  )

  function WorkspaceProbe({ open, onClose }: { open: boolean; onClose: () => void }) {
    if (!open) return null
    return (
      <PickerMenu>
        <PickerInput label="Workspace search" onEscape={onClose} onEnter={() => {
          confirmWorkspace()
          onClose()
        }} />
      </PickerMenu>
    )
  }

  function HostProbe({ children }: { children?: ReactNode }) {
    const [open, setOpen] = useState(false)
    const disabled = useSyncExternalStore(listener => hostState.subscribe(listener), () => hostState.getSnapshot().disabled)
    return (
      <>
        <button
          type="button"
          data-hero-host=""
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => { if (!disabled) setOpen(value => !value) }}
        />
        {open && (
          <PickerMenu>
            <PickerInput label="Host search" onEscape={() => { setOpen(false) }} onEnter={() => {
              confirmHost()
              setOpen(false)
            }} />
          </PickerMenu>
        )}
        {children}
      </>
    )
  }

  runtime.slots.register({ name: 'conversation.hero.workspace' }, WorkspaceProbe as never)
  runtime.slots.register({ name: 'conversation.hero.draftTarget', id: 'test.host' }, HostProbe as never)
  await runtime.workspaces.update((draft) => {
    draft.items = [{ workspaceId: WID, title: 'Proj', path: '/proj', sessionIds: [SID] } as never]
  })
  const view = runtime.renderRoot()
  const editor = view.container.querySelector<HTMLElement>('[data-composer-input]')!
  const hostButton = view.container.querySelector<HTMLButtonElement>('[data-hero-host]')!
  const workspaceButton = view.getByRole('button', { name: '选择工作区' }) as HTMLButtonElement
  const scope = runtime.sessions.scope(SID)
  if (scope === undefined) throw new Error('Hero Session scope is unavailable')
  const sessionInput = runtime.ctx.conversation.input.for(scope)
  return {
    runtime, feature, view, editor, hostButton, workspaceButton, catalog, commands,
    confirmHost, confirmWorkspace, hostState,
    setDraft: (text: string) => { act(() => { sessionInput.setDraft(text) }) },
    hostSearch: () => document.querySelector<HTMLInputElement>('.hero-picker input[aria-label="Host search"]'),
    workspaceSearch: () => document.querySelector<HTMLInputElement>('.hero-picker input[aria-label="Workspace search"]'),
  }
}

function hoverTooltip(anchor: Element): { text: string; keycaps: string[]; hasShortcut: boolean } {
  fireEvent.pointerEnter(anchor, { pointerType: 'mouse' })
  const bubble = document.querySelector('[role="tooltip"]')
  const result = {
    text: bubble?.textContent ?? '',
    keycaps: bubble ? [...bubble.querySelectorAll('kbd')].map(node => node.textContent ?? '') : [],
    hasShortcut: bubble?.hasAttribute('data-has-shortcut') ?? false,
  }
  fireEvent.pointerLeave(anchor, { pointerType: 'mouse' })
  return result
}

function keydown(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    bubbles: true, cancelable: true, ...init,
  })
  target.dispatchEvent(event)
  return event
}

function textNodeContaining(root: Element, text: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE && node.nodeValue?.includes(text)) return node as Text
  }
  throw new Error(`No text node containing "${text}"`)
}

describe('heroNavigation capability', () => {
  it('is provided and withdrawn with the Conversation plugin and owns no Hero picker commands', async () => {
    const b = await bench()
    const first = heroNavigation(b.runtime)
    expect(first).toHaveProperty('preparePicker', expect.any(Function))
    expect([...b.commands.keys()].filter(id => id === HOST_PICK || id === WORKSPACE_PICK)).toEqual([])
    b.view.unmount()
    await b.feature.dispose()
    expect(heroNavigation(b.runtime)).toBeUndefined()
    const remounted = await b.runtime.mount(
      { inject: [...inject], apply },
      syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }),
    )
    const second = heroNavigation(b.runtime)
    expect(second).toHaveProperty('preparePicker', expect.any(Function))
    expect(second).not.toBe(first)
    await remounted.dispose()
    expect(heroNavigation(b.runtime)).toBeUndefined()
  })

  it('marks the operable main Hero container with the conversation.hero shortcut scope', async () => {
    const b = await bench()
    expect(b.editor.closest('[data-shortcut-scope]')?.getAttribute('data-shortcut-scope')).toBe('conversation.hero')
    expect(b.hostButton.closest('[data-shortcut-scope]')?.getAttribute('data-shortcut-scope')).toBe('conversation.hero')
    expect(b.workspaceButton.closest('[data-shortcut-scope]')?.getAttribute('data-shortcut-scope')).toBe('conversation.hero')
    await b.runtime.sessions.updateSessionSnapshot(SID, (draft) => { draft.blank = false })
    await waitFor(() => {
      expect(b.view.container.querySelector('[data-content-phase="active"]')).not.toBeNull()
    })
    expect(b.editor.closest('[data-shortcut-scope]')).toBeNull()
  })

  it('leaves Hero picker keys unbound and unconsumed without the Navigator plugin', async () => {
    const b = await bench()
    b.editor.focus()
    document.documentElement.dataset.platform = 'darwin'
    const macHost = keydown(b.editor, { code: 'KeyH', key: 'h', ctrlKey: true })
    expect(macHost.defaultPrevented).toBe(false)
    expect(b.hostButton.getAttribute('aria-expanded')).toBe('false')
    const macWorkspace = keydown(b.editor, { code: 'KeyD', key: 'd', ctrlKey: true })
    expect(macWorkspace.defaultPrevented).toBe(false)
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('false')
    delete document.documentElement.dataset.platform
    const otherHost = keydown(b.editor, { code: 'KeyH', key: 'h', altKey: true, shiftKey: true })
    expect(otherHost.defaultPrevented).toBe(false)
    expect(b.hostButton.getAttribute('aria-expanded')).toBe('false')
    const otherWorkspace = keydown(b.editor, { code: 'KeyD', key: 'd', altKey: true, shiftKey: true })
    expect(otherWorkspace.defaultPrevented).toBe(false)
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('false')
  })

  it('toggles and mutually switches mounted Hero pickers through preparePicker', async () => {
    const b = await bench()
    const navigation = heroNavigation(b.runtime)
    expect(navigation).toBeDefined()
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')

    const openHost = navigation.preparePicker('host', b.editor)
    expect(openHost).toBeTypeOf('function')
    act(() => { openHost!() })
    expect(b.hostButton.getAttribute('aria-expanded')).toBe('true')
    const hostSearch = b.hostSearch()
    expect(hostSearch).not.toBeNull()
    expect(document.activeElement).toBe(hostSearch!)

    const switchToWorkspace = navigation.preparePicker('workspace', hostSearch)
    expect(switchToWorkspace).toBeTypeOf('function')
    act(() => { switchToWorkspace!() })
    expect(b.hostButton.getAttribute('aria-expanded')).toBe('false')
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('true')
    const workspaceSearch = b.workspaceSearch()
    expect(workspaceSearch).not.toBeNull()
    expect(document.activeElement).toBe(workspaceSearch!)

    const switchToHost = navigation.preparePicker('host', workspaceSearch)
    expect(switchToHost).toBeTypeOf('function')
    act(() => { switchToHost!() })
    expect(b.hostButton.getAttribute('aria-expanded')).toBe('true')
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('false')

    const closeHost = navigation.preparePicker('host', b.hostSearch())
    expect(closeHost).toBeTypeOf('function')
    act(() => { closeHost!() })
    expect(b.hostButton.getAttribute('aria-expanded')).toBe('false')
    expect(b.hostSearch()).toBeNull()

    b.editor.focus()
    const openFromFocus = navigation.preparePicker('workspace', null)
    expect(openFromFocus).toBeTypeOf('function')
    act(() => { openFromFocus!() })
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('true')
    const closeWorkspace = navigation.preparePicker('workspace', b.workspaceSearch())
    expect(closeWorkspace).toBeTypeOf('function')
    act(() => { closeWorkspace!() })
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('false')
  })

  it('returns no prepared action when the Hero or picker is unavailable', async () => {
    const b = await bench()
    const navigation = heroNavigation(b.runtime)
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')

    const external = document.createElement('input')
    document.body.append(external)
    external.focus()
    expect(navigation.preparePicker('host', external)).toBeUndefined()
    expect(navigation.preparePicker('workspace', external)).toBeUndefined()
    external.remove()

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    expect(navigation.preparePicker('host', b.editor)).toBeUndefined()
    expect(navigation.preparePicker('workspace', b.editor)).toBeUndefined()
    dialog.remove()

    act(() => { b.hostState.set({ disabled: true }) })
    expect(navigation.preparePicker('host', b.editor)).toBeUndefined()
    act(() => { b.hostState.set({ disabled: false }) })

    await b.runtime.sessions.updateSessionSnapshot(SID, (draft) => { draft.historyAvailability = 'cached' })
    await waitFor(() => { expect(b.workspaceButton.disabled).toBe(true) })
    expect(navigation.preparePicker('workspace', b.workspaceButton)).toBeUndefined()

    await b.runtime.sessions.updateSessionSnapshot(SID, (draft) => { draft.historyAvailability = 'confirmed' })
    await b.runtime.sessions.updateSessionSnapshot(SID, (draft) => { draft.blank = false })
    await waitFor(() => {
      expect(b.view.container.querySelector('[data-content-phase="active"]')).not.toBeNull()
    })
    expect(b.editor.closest('[data-shortcut-scope]')).toBeNull()
    expect(navigation.preparePicker('host', b.editor)).toBeUndefined()
    expect(navigation.preparePicker('workspace', b.editor)).toBeUndefined()
  })
})

describe('Hero picker hints', () => {
  it('renders workspace picker hints only from the effective hero.workspace.pick entry', async () => {
    const b = await bench()
    const chip = b.workspaceButton
    expect(chip.hasAttribute('aria-keyshortcuts')).toBe(false)
    const bare = hoverTooltip(chip)
    expect(bare.hasShortcut).toBe(false)
    expect(bare.keycaps).toEqual([])

    act(() => {
      b.catalog.set([shortcutRow(HOST_PICK, ['Ctrl', '+', 'K'], 'Control+K',
        shortcutBinding('KeyK', ['control']))])
    })
    expect(chip.hasAttribute('aria-keyshortcuts')).toBe(false)

    act(() => {
      b.catalog.set([shortcutRow(WORKSPACE_PICK, ['Ctrl', '+', 'Alt', '+', 'D'], 'Control+Alt+D',
        shortcutBinding('KeyD', ['control', 'alt']))])
    })
    await waitFor(() => { expect(chip.getAttribute('aria-keyshortcuts')).toBe('Control+Alt+D') })
    const effective = hoverTooltip(chip)
    expect(effective.hasShortcut).toBe(true)
    expect(effective.keycaps.join('')).toBe('Ctrl+Alt+D')

    act(() => {
      b.catalog.set([shortcutRow(WORKSPACE_PICK, ['Meta', '+', 'K'], 'Meta+K',
        shortcutBinding('KeyK', ['meta']))])
    })
    await waitFor(() => { expect(chip.getAttribute('aria-keyshortcuts')).toBe('Meta+K') })
    expect(hoverTooltip(chip).keycaps.join('')).toBe('Meta+K')

    act(() => { b.catalog.set([shortcutRow(WORKSPACE_PICK, [], undefined)]) })
    await waitFor(() => { expect(chip.hasAttribute('aria-keyshortcuts')).toBe(false) })
    const cleared = hoverTooltip(chip)
    expect(cleared.hasShortcut).toBe(false)
    expect(cleared.keycaps).toEqual([])
  })
})

describe('Hero picker confirmation and draft selection', () => {
  it('keeps pointer clicks, Enter/Escape dismissal, held-Enter guard and draft selection restoration', async () => {
    const b = await bench()
    const navigation = heroNavigation(b.runtime)
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')
    b.setDraft('keep this draft')
    await waitFor(() => { expect(b.editor.textContent).toContain('keep this draft') })
    b.editor.focus()
    const text = textNodeContaining(b.editor, 'keep this draft')
    const end = text.nodeValue!.indexOf('keep this draft') + 'keep this draft'.length
    const selection = document.getSelection()!
    selection.setBaseAndExtent(text, end, text, end - 1)
    expect(selection.toString()).toBe('t')
    const pointerClick = (element: Element) => {
      fireEvent.pointerDown(element, { pointerType: 'mouse', button: 0 })
      fireEvent.click(element)
    }

    const preparedOpen = navigation.preparePicker('workspace', b.editor)
    expect(preparedOpen).toBeTypeOf('function')
    act(() => { preparedOpen!() })
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('true')
    const escapeSearch = b.workspaceSearch()
    expect(escapeSearch).not.toBeNull()
    await waitFor(() => { expect(document.activeElement).toBe(escapeSearch!) })
    fireEvent.keyDown(escapeSearch!, { key: 'Escape' })
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('false')
    expect(b.workspaceSearch()).toBeNull()
    await waitFor(() => { expect(document.activeElement).toBe(b.editor) })
    expect(document.getSelection()?.toString()).toBe('t')
    expect(document.getSelection()?.anchorOffset).toBe(end)
    expect(document.getSelection()?.focusOffset).toBe(end - 1)

    pointerClick(b.workspaceButton)
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('true')
    const confirmSearch = b.workspaceSearch()
    expect(confirmSearch).not.toBeNull()
    await waitFor(() => { expect(document.activeElement).toBe(confirmSearch!) })
    fireEvent.keyDown(confirmSearch!, { key: 'Enter' })
    expect(b.confirmWorkspace).toHaveBeenCalledOnce()
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('false')

    const held = keydown(document.activeElement ?? document.body, {
      key: 'Enter', code: 'Enter', repeat: true,
    })
    expect(held.defaultPrevented).toBe(true)
    expect(b.confirmWorkspace).toHaveBeenCalledOnce()
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
    const next = keydown(document.activeElement ?? document.body, { key: 'Enter', code: 'Enter' })
    expect(next.defaultPrevented).toBe(false)
    await waitFor(() => { expect(document.activeElement).toBe(b.editor) })
    expect(document.getSelection()?.toString()).toBe('t')

    pointerClick(b.workspaceButton)
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('true')
    pointerClick(b.workspaceButton)
    expect(b.workspaceButton.getAttribute('aria-expanded')).toBe('false')
  })
})

describe('Hero picker target and action validity', () => {
  it('restricts preparePicker to the previous Hero controls and background', async () => {
    const b = await bench()
    const navigation = heroNavigation(b.runtime)
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')
    const heroBody = b.editor.closest<HTMLElement>('[data-conversation-content]')!
    const composerCard = b.view.container.querySelector<HTMLElement>('[data-composer-card]')!
    const conversationScroll = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
    for (const target of [b.editor, b.hostButton, b.workspaceButton, composerCard, conversationScroll, document.body]) {
      expect(navigation.preparePicker('host', target)).toBeTypeOf('function')
      expect(navigation.preparePicker('workspace', target)).toBeTypeOf('function')
    }

    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    editable.tabIndex = 0
    const unrelated = document.createElement('button')
    unrelated.type = 'button'
    unrelated.textContent = 'Unrelated'
    const controls = [input, textarea, editable, unrelated]
    heroBody.append(input, textarea, editable, unrelated)
    try {
      for (const control of controls) {
        control.focus()
        expect(navigation.preparePicker('host', control)).toBeUndefined()
        expect(navigation.preparePicker('workspace', control)).toBeUndefined()
      }
      input.focus()
      expect(navigation.preparePicker('host', null)).toBeUndefined()
    } finally {
      for (const control of controls) control.remove()
    }
  })

  it('rejects non-picker menus inside the Hero while keeping its own Portal search operable', async () => {
    const b = await bench()
    const navigation = heroNavigation(b.runtime)
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')
    const heroBody = b.editor.closest<HTMLElement>('[data-conversation-content]')!
    const foreignMenu = document.createElement('div')
    foreignMenu.setAttribute('role', 'menu')
    const item = document.createElement('button')
    item.type = 'button'
    item.setAttribute('role', 'menuitem')
    foreignMenu.append(item)
    heroBody.append(foreignMenu)
    try {
      b.editor.focus()
      expect(navigation.preparePicker('host', b.editor)).toBeUndefined()
      expect(navigation.preparePicker('workspace', b.editor)).toBeUndefined()
      item.focus()
      expect(navigation.preparePicker('host', item)).toBeUndefined()
    } finally {
      foreignMenu.remove()
    }

    const foreignListbox = document.createElement('div')
    foreignListbox.setAttribute('role', 'listbox')
    heroBody.append(foreignListbox)
    try {
      b.editor.focus()
      expect(navigation.preparePicker('host', b.editor)).toBeUndefined()
    } finally {
      foreignListbox.remove()
    }

    b.editor.focus()
    const openHost = navigation.preparePicker('host', b.editor)
    expect(openHost).toBeTypeOf('function')
    act(() => { openHost!() })
    const hostSearch = b.hostSearch()
    expect(hostSearch).not.toBeNull()
    await waitFor(() => { expect(document.activeElement).toBe(hostSearch!) })
    const switchToWorkspace = navigation.preparePicker('workspace', hostSearch)
    expect(switchToWorkspace).toBeTypeOf('function')
    act(() => { switchToWorkspace!() })
    const workspaceSearch = b.workspaceSearch()
    expect(workspaceSearch).not.toBeNull()
    const closeWorkspace = navigation.preparePicker('workspace', workspaceSearch)
    expect(closeWorkspace).toBeTypeOf('function')
    act(() => { closeWorkspace!() })
    expect(b.workspaceSearch()).toBeNull()
  })

  it('invalidates a prepared action after its trigger leaves the Hero', async () => {
    const b = await bench()
    const navigation = heroNavigation(b.runtime)
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')
    const heroBody = b.editor.closest<HTMLElement>('[data-conversation-content]')!
    b.editor.focus()

    for (const kind of ['host', 'workspace'] as const) {
      const button = kind === 'host' ? b.hostButton : b.workspaceButton
      const parent = button.parentElement!
      const next = button.nextSibling
      const clicks = vi.fn()
      button.addEventListener('click', clicks)
      const action = navigation.preparePicker(kind, b.editor)
      expect(action).toBeTypeOf('function')
      document.body.append(button)
      try {
        expect(button.isConnected).toBe(true)
        expect(heroBody.contains(button)).toBe(false)
        act(() => { action!() })
        expect(clicks).not.toHaveBeenCalled()
        expect(button.getAttribute('aria-expanded')).toBe('false')
        expect(b.hostSearch()).toBeNull()
        expect(b.workspaceSearch()).toBeNull()
      } finally {
        parent.insertBefore(button, next)
      }
    }
  })

  it('invalidates a prepared action after its Hero surface is withdrawn', async () => {
    const b = await bench()
    const heroBody = b.editor.closest<HTMLElement>('[data-conversation-content]')!
    const controller = installHeroKeys(heroBody)
    const registry = createHeroNavigation()
    try {
      const unregister = registry.register({
        element: heroBody,
        preparePicker: (kind, target) => controller.preparePicker(kind, target),
      })
      const action = registry.service.preparePicker('host', b.editor)
      expect(action).toBeTypeOf('function')
      unregister()
      expect(registry.service.preparePicker('host', b.editor)).toBeUndefined()
      const clicks = vi.fn()
      b.hostButton.addEventListener('click', clicks)
      act(() => { action!() })
      expect(clicks).not.toHaveBeenCalled()
      expect(b.hostButton.getAttribute('aria-expanded')).toBe('false')
      expect(b.hostSearch()).toBeNull()
    } finally {
      controller.dispose()
    }
  })
})

function listbox(): HTMLDivElement {
  const element = document.createElement('div')
  element.setAttribute('role', 'listbox')
  return element
}

function hiddenHistory(): HTMLDivElement {
  const history = document.createElement('div')
  history.style.display = 'none'
  history.append(listbox())
  return history
}

describe('Hero picker hidden popup handling', () => {
  it('restores both pickers while history search is hidden and blocks again when it reopens', async () => {
    const b = await bench()
    const navigation = heroNavigation(b.runtime)
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')
    const history = hiddenHistory()
    document.body.append(history)
    onTestFinished(() => history.remove())
    b.editor.focus()
    const openHost = navigation.preparePicker('host', b.editor)
    expect(openHost).toBeTypeOf('function')
    act(() => { openHost!() })
    const hostSearch = b.hostSearch()
    expect(hostSearch).not.toBeNull()
    const switchToWorkspace = navigation.preparePicker('workspace', hostSearch)
    expect(switchToWorkspace).toBeTypeOf('function')
    act(() => { switchToWorkspace!() })
    const workspaceSearch = b.workspaceSearch()
    await waitFor(() => { expect(document.activeElement).toBe(workspaceSearch!) })
    fireEvent.keyDown(workspaceSearch!, { key: 'Escape' })
    expect(b.workspaceSearch()).toBeNull()
    await waitFor(() => { expect(document.activeElement).toBe(b.editor) })
    history.style.display = 'block'
    expect(navigation.preparePicker('host', b.editor)).toBeUndefined()
    expect(navigation.preparePicker('workspace', b.editor)).toBeUndefined()
    history.style.display = 'none'
    expect(navigation.preparePicker('host', b.editor)).toBeTypeOf('function')
    expect(navigation.preparePicker('workspace', b.editor)).toBeTypeOf('function')
  })

  it('skips hidden popups, keeps visible popups and modal dialogs blocking, and rechecks at execution', async () => {
    const b = await bench()
    const navigation = heroNavigation(b.runtime)
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')
    const history = hiddenHistory()
    const popup = listbox()
    document.body.append(history)
    onTestFinished(() => { history.remove(); popup.remove() })
    const expectPrepared = (prepared: boolean, label = 'prepared') => {
      b.editor.focus()
      for (const kind of ['host', 'workspace'] as const) {
        expect(navigation.preparePicker(kind, b.editor) === undefined, `${label} ${kind}`).toBe(!prepared)
      }
    }
    expectPrepared(true)
    document.body.append(popup)
    expectPrepared(false)
    const cases: Array<[string, () => void, boolean]> = [
      ['visibility:hidden', () => { popup.style.visibility = 'hidden' }, true],
      ['visibility:collapse', () => { popup.style.visibility = 'collapse' }, true],
      ['hidden attribute', () => { popup.style.visibility = ''; popup.hidden = true }, true],
      ['zero size', () => { popup.hidden = false; popup.style.width = '0'; popup.style.height = '0' }, false],
      ['aria-hidden', () => { popup.setAttribute('aria-hidden', 'true') }, false],
      ['opacity:0', () => { popup.removeAttribute('aria-hidden'); popup.style.opacity = '0' }, false],
      ['external menu', () => { popup.style.opacity = ''; popup.setAttribute('role', 'menu') }, false],
      ['data-menu-popup', () => { popup.removeAttribute('role'); popup.setAttribute('data-menu-popup', '') }, false],
      ['visible modal', () => {
        popup.removeAttribute('data-menu-popup')
        popup.setAttribute('role', 'dialog')
        popup.setAttribute('aria-modal', 'true')
      }, false],
      ['hidden dialog', () => { popup.hidden = true }, true],
    ]
    for (const [label, setUp, prepared] of cases) {
      setUp()
      expectPrepared(prepared, label)
    }
    popup.remove()
    for (const kind of ['host', 'workspace'] as const) {
      const action = navigation.preparePicker(kind, b.editor)
      expect(action, kind).toBeTypeOf('function')
      const external = listbox()
      document.body.append(external)
      try {
        act(() => { action!() })
        expect(b.hostSearch(), kind).toBeNull()
        expect(b.workspaceSearch(), kind).toBeNull()
        expect((kind === 'host' ? b.hostButton : b.workspaceButton).getAttribute('aria-expanded'), kind).toBe('false')
      } finally {
        external.remove()
      }
    }
  })

  it('uses element checkVisibility with visibilityProperty when available', async () => {
    const b = await bench()
    const navigation = heroNavigation(b.runtime)
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')
    const popup = listbox()
    document.body.append(popup)
    onTestFinished(() => popup.remove())
    const checkVisibility = vi.fn((_options?: CheckVisibilityOptions) => false)
    Object.defineProperty(popup, 'checkVisibility', { configurable: true, value: checkVisibility })
    b.editor.focus()
    expect(navigation.preparePicker('host', b.editor)).toBeTypeOf('function')
    expect(navigation.preparePicker('workspace', b.editor)).toBeTypeOf('function')
    for (const [options] of checkVisibility.mock.calls) {
      expect(options?.visibilityProperty).toBe(true)
      expect(options?.opacityProperty).not.toBe(true)
    }
    checkVisibility.mockReturnValue(true)
    expect(navigation.preparePicker('host', b.editor)).toBeUndefined()
    expect(navigation.preparePicker('workspace', b.editor)).toBeUndefined()
  })
})

describe('Hero picker modal Escape behavior', () => {
  function modalHost(): HTMLDivElement {
    const host = document.createElement('div')
    host.style.display = 'none'
    const dialog = host.appendChild(document.createElement('div'))
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    return host
  }

  async function selectDraft(b: Awaited<ReturnType<typeof bench>>): Promise<number> {
    b.setDraft('keep this draft')
    await waitFor(() => { expect(b.editor.textContent).toContain('keep this draft') })
    b.editor.focus()
    const text = textNodeContaining(b.editor, 'keep this draft')
    const end = text.nodeValue!.indexOf('keep this draft') + 'keep this draft'.length
    const selection = document.getSelection()!
    selection.setBaseAndExtent(text, end, text, end - 1)
    expect(selection.toString()).toBe('t')
    expect(selection.anchorOffset).toBe(end)
    expect(selection.focusOffset).toBe(end - 1)
    return end
  }

  async function openPicker(
    b: Awaited<ReturnType<typeof bench>>,
    kind: 'host' | 'workspace',
  ): Promise<HTMLInputElement> {
    const navigation = heroNavigation(b.runtime)
    if (navigation === undefined) throw new Error('heroNavigation service was not provided')
    const prepared = navigation.preparePicker(kind, b.editor)
    expect(prepared).toBeTypeOf('function')
    act(() => { prepared!() })
    const search = kind === 'host' ? b.hostSearch() : b.workspaceSearch()
    expect(search).not.toBeNull()
    await waitFor(() => { expect(document.activeElement).toBe(search!) })
    return search!
  }

  it.each([
    ['host', 'none'],
    ['host', 'hidden'],
    ['workspace', 'none'],
    ['workspace', 'hidden'],
  ] as const)('%s picker restores editor focus and reverse selection after Escape (%s modal)', async (kind, modal) => {
    const b = await bench()
    if (modal === 'hidden') {
      const host = modalHost()
      document.body.append(host)
      onTestFinished(() => host.remove())
    }
    const end = await selectDraft(b)
    const search = await openPicker(b, kind)
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(kind === 'host' ? b.hostSearch() : b.workspaceSearch()).toBeNull()
    await waitFor(() => { expect(document.activeElement).toBe(b.editor) })
    expect(document.getSelection()?.toString()).toBe('t')
    expect(document.getSelection()?.anchorOffset).toBe(end)
    expect(document.getSelection()?.focusOffset).toBe(end - 1)
  })

  it.each(['host', 'workspace'] as const)(
    '%s picker does not restore focus when a modal becomes visible before Escape',
    async (kind) => {
      const b = await bench()
      const hiddenModal = modalHost()
      const revealedModal = modalHost()
      document.body.append(hiddenModal, revealedModal)
      onTestFinished(() => { hiddenModal.remove(); revealedModal.remove() })
      await selectDraft(b)
      const search = await openPicker(b, kind)
      revealedModal.style.display = 'block'
      fireEvent.keyDown(search, { key: 'Escape' })
      expect(kind === 'host' ? b.hostSearch() : b.workspaceSearch()).toBeNull()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(document.activeElement).toBe(document.body)
    },
  )
})
