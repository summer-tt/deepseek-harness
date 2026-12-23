/** Product-window preference IPC and native menu interception during physical-key dispatch/recording. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type Input, type MenuItemConstructorOptions, type WebContents } from 'electron'
import { bindingKey, effectiveShortcuts, presentBinding, parseShortcutDefinitions, parseShortcutEdit } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { NormalizedBinding, ShortcutConfigSnapshot, ShortcutDefinition, ShortcutPlatform, ShortcutRevision } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { DesktopBrowserLeaseId } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import { desktopKeybindings } from './keybindings.ts'
import { DESKTOP_IPC, isDesktopDocument } from './ipc.ts'

interface WindowKeys {
  definitions: readonly ShortcutDefinition[] | undefined
  recording: boolean
  keys: ReadonlySet<string>
  closeBinding: NormalizedBinding | null
  settingsBinding: NormalizedBinding | null
}

/**
 * Install application-owned configuration handlers and attach each product window's input lifecycle.
 * @param focusedWindow - current focused product window used by the native menu.
 * @param assertOwner - require a registered application main-frame sender.
 * @param userData - Electron-resolved device preference directory.
 * @param platform - local device platform.
 * @param updateMenu - rebuild the application menu when a menu shortcut accelerator or availability changes.
 * @param overlayInput - Current shell-owned input blocking state for the product window.
 * @param openWindow - open an additional application window from the given owner.
 * @returns menu construction, editor key delivery, window attachment, and teardown operations.
 */
export function installDesktopShortcuts(
  focusedWindow: () => BrowserWindow | undefined, userData: string, platform: ShortcutPlatform, updateMenu: () => void,
  overlayInput: (window: BrowserWindow) => { readonly revision: number; readonly blocked: boolean },
  assertOwner: (event: IpcMainInvokeEvent) => BrowserWindow, openWindow: (owner: BrowserWindow) => void,
): {
  fileMenu(labels: { fileMenu: string; closePage: string }, openWindowItem?: MenuItemConstructorOptions): MenuItemConstructorOptions
  settingsMenuItem(label: string, available?: boolean, focusWindow?: () => void): MenuItemConstructorOptions
  /**
   * Send a native Edit action to the editor without matching user shortcuts.
   * @param window - window owning the native menu.
   * @param keyCode - edit key.
   * @param modifiers - edit modifiers.
   */
  sendEditingKey(window: BrowserWindow, keyCode: string, modifiers: Array<'control'>): void
  attach(window: BrowserWindow): void
  /**
   * Intercept an approved browser guest's keys until its lease ends.
   * @param window - owning product window.
   * @param guest - approved browser contents.
   * @param name - main-issued lease used as the webview element name.
   * @returns idempotent listener disposer.
   */
  attachGuest(window: BrowserWindow, guest: WebContents, name: DesktopBrowserLeaseId): () => void
  dispose(): void
} {
  const windowKeys = new Map<BrowserWindow, WindowKeys>()
  let catalog = ''
  let snapshot: ShortcutConfigSnapshot | undefined
  let editingInput: BrowserWindow['webContents'] | undefined
  const scopedDesktop = platform === 'windows' || platform === 'macos'
  const disposers = new Set<() => void>()
  const guestInputs = new Map<WebContents, { window: BrowserWindow; reset(): void }>()
  const menuAccelerator = (binding: NormalizedBinding | null): string | undefined => presentBinding(binding, platform).aria
    ?.replace('Meta+', platform === 'macos' ? 'Command+' : 'Super+').replace(/Arrow(Up|Down|Left|Right)$/u, '$1')
  const readyRevision = (window: BrowserWindow): ShortcutRevision | undefined => {
    if (snapshot?.status === 'loading' || !windowKeys.get(window)?.definitions?.length) return undefined
    return snapshot?.revision
  }
  const menuState = () => {
    const window = focusedWindow()
    const state = window === undefined ? undefined : windowKeys.get(window)
    const ready = window !== undefined && readyRevision(window) !== undefined
    return {
      ready,
      settingsEnabled: ready && state?.definitions?.some(entry => entry.id === 'settings.open') === true,
      closeAccelerator: menuAccelerator(state?.closeBinding ?? null),
      settingsAccelerator: menuAccelerator(state?.settingsBinding ?? null),
    }
  }
  let lastMenu = menuState()
  const refreshMenu = (): void => {
    const next = menuState()
    if (next.ready === lastMenu.ready && next.settingsEnabled === lastMenu.settingsEnabled
      && next.closeAccelerator === lastMenu.closeAccelerator && next.settingsAccelerator === lastMenu.settingsAccelerator) return
    lastMenu = next
    updateMenu()
  }
  const sendMenuClose = (): void => {
    const window = focusedWindow()
    if (window === undefined || window.isDestroyed() || !window.isFocused() || !window.isEnabled()
      || windowKeys.get(window)?.recording === true || overlayInput(window).blocked) return
    const revision = readyRevision(window)
    if (revision !== undefined) window.webContents.send(DESKTOP_IPC.shortcutsInput, { kind: 'menu', commandId: 'page.close', revision })
  }
  const indexBindings = (state: WindowKeys): void => {
    const rows = snapshot === undefined || snapshot.status === 'loading' || state.definitions === undefined ? []
      : effectiveShortcuts(state.definitions, snapshot.document, 'desktop', platform)
    const definitions = new Map((state.definitions ?? []).map(definition => [definition.id, definition]))
    state.keys = new Set(rows.flatMap(row => row.binding !== null && row.issue === null && row.conflicts.length === 0
      && definitions.get(row.id)?.dispatch !== 'local'
      ? [bindingKey(row.binding)] : []))
    const activeBinding = (id: string): NormalizedBinding | null => {
      const row = rows.find(entry => entry.id === id)
      return row?.issue === null && row.conflicts.length === 0
        && definitions.get(row.id)?.dispatch !== 'local' ? row.binding : null
    }
    state.closeBinding = activeBinding('page.close')
    state.settingsBinding = activeBinding('settings.open')
  }
  const persistence = desktopKeybindings(userData, platform, (next) => {
    snapshot = next
    for (const [window, state] of windowKeys) {
      indexBindings(state)
      if (!window.isDestroyed() && isDesktopDocument(window.webContents.mainFrame.url, 'app')) {
        window.webContents.send(DESKTOP_IPC.shortcutsChanged, next)
      }
    }
    refreshMenu()
  })
  const syncCatalog = (): void => {
    const commands = new Map<ShortcutDefinition['id'], ShortcutDefinition>()
    for (const state of windowKeys.values()) for (const row of state.definitions ?? []) commands.set(row.id, row)
    const definitions = [...commands.values()].sort((left, right) => left.id.localeCompare(right.id))
    const key = JSON.stringify(definitions)
    if (catalog === key) return
    catalog = key
    persistence.setDefinitions(definitions.length === 0 ? null : definitions)
  }
  ipcMain.handle(DESKTOP_IPC.shortcutsGet, async (event, input: unknown) => {
    const window = assertOwner(event)
    const state = windowKeys.get(window)
    if (state === undefined) throw new HarnessError('desktop shortcuts: no input owner', 'DESKTOP_SHORTCUTS_NO_OWNER')
    state.definitions = parseShortcutDefinitions(input)
    indexBindings(state)
    syncCatalog()
    refreshMenu()
    return persistence.readCurrent()
  })
  ipcMain.handle(DESKTOP_IPC.shortcutsEdit, async (event, input: unknown, expectedRevision: unknown) => {
    const window = assertOwner(event)
    if (typeof expectedRevision !== 'string') throw new Error('desktop shortcuts: invalid revision')
    const edit = parseShortcutEdit(input)
    const definitions = windowKeys.get(window)?.definitions
    if (definitions === undefined || (edit.type !== 'reset-all' && !definitions.some(row => row.id === edit.id))) {
      return { status: 'not-ready', snapshot: await persistence.readCurrent() }
    }
    return persistence.edit(edit, expectedRevision as ShortcutRevision)
  })
  ipcMain.handle(DESKTOP_IPC.shortcutsRecording, (event, active: unknown) => {
    const window = assertOwner(event)
    if (typeof active !== 'boolean') throw new Error('desktop shortcuts: invalid recording state')
    const state = windowKeys.get(window)
    if (state === undefined) throw new HarnessError('desktop shortcuts: no input owner', 'DESKTOP_SHORTCUTS_NO_OWNER')
    state.recording = active
    window.webContents.setIgnoreMenuShortcuts(active)
  })
  ipcMain.handle(DESKTOP_IPC.shortcutsCloseWindow, (event, expected: unknown) => {
    const window = assertOwner(event)
    const revision = readyRevision(window)
    if (expected !== revision || revision === undefined || windowKeys.get(window)?.recording === true
      || !window.isFocused() || !window.isEnabled() || overlayInput(window).blocked) return
    window.close()
  })
  function attachInput(window: BrowserWindow, contents: WebContents, guestName?: DesktopBrowserLeaseId): () => void {
    let deadKey = false
    const held = new Set<string>()
    const consumed = new Map<string, 'press' | 'repeat'>()
    let inputFrame: typeof contents.focusedFrame = null
    let inputRevision: ShortcutRevision | undefined
    let overlayRevision = overlayInput(window).revision
    const resetInput = (): void => {
      deadKey = false; held.clear(); consumed.clear(); inputFrame = null; inputRevision = undefined
      if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(false)
    }
    if (guestName !== undefined) guestInputs.set(contents, { window, reset: resetInput })
    const resetWindow = (): void => {
      resetInput()
      for (const guest of guestInputs.values()) if (guest.window === window) guest.reset()
    }
    const clear = (): void => {
      resetInput()
      if (guestName !== undefined) return
      const state = windowKeys.get(window)
      if (state === undefined) return
      state.definitions = undefined
      state.recording = false
      indexBindings(state)
      syncCatalog()
      refreshMenu()
    }
    const navigation = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
      if (event.isMainFrame && !event.isSameDocument) clear()
    }
    const beforeInput = (event: Electron.Event, input: Input): void => {
      const overlay = overlayInput(window)
      if (overlay.revision !== overlayRevision) { resetInput(); overlayRevision = overlay.revision }
      if (overlay.blocked) { event.preventDefault(); return }
      if (event.defaultPrevented) { resetInput(); return }
      if (editingInput === contents) {
        held.clear()
        consumed.clear()
        contents.setIgnoreMenuShortcuts(true)
        return
      }
      const state = windowKeys.get(window)
      if (state === undefined || !window.isFocused() || !window.isEnabled()
        || (guestName !== undefined && !contents.isFocused())) {
        contents.setIgnoreMenuShortcuts(false)
        held.clear()
        consumed.clear()
        return
      }
      const modifiers = (['control', 'alt', 'shift', 'meta'] as const).filter(modifier => input[modifier])
      const { keys, closeBinding, settingsBinding, recording } = state
      const revision = readyRevision(window)
      const key = bindingKey({ code: input.code, modifiers })
      const match = keys.has(key)
      const matchesMenuKey = (binding: NormalizedBinding | null): boolean => {
        if (binding === null || binding.secondCode !== undefined || modifiers.join('+') !== binding.modifiers.join('+')) return false
        if (binding.code.startsWith('Key')) return input.key.toUpperCase() === binding.code.slice(3)
        if (binding.code.startsWith('Digit')) return input.key === binding.code.slice(5)
        const acceleratorKey = menuAccelerator(binding)?.split('+').at(-1)
        return acceleratorKey !== undefined && acceleratorKey.length === 1
          ? input.key.toUpperCase() === acceleratorKey.toUpperCase()
          : input.code === binding.code
      }
      const menuMatch = matchesMenuKey(closeBinding) || matchesMenuKey(settingsBinding)
      contents.setIgnoreMenuShortcuts(recording || match || menuMatch)
      const frame = contents.focusedFrame
      const composing = input.isComposing || input.key === 'Dead' || deadKey || input.modifiers.includes('altgr')
      if (input.type === 'keyDown') deadKey = input.key === 'Dead'
      if (recording || composing || frame === null) { held.clear(); consumed.clear(); return }
      const newWindowKey = scopedDesktop && input.key.toLowerCase() === 'n'
        && modifiers.join('+') === (platform === 'macos' ? 'shift+meta' : 'control+shift')
      const openOnKey = (): void => {
        if (!newWindowKey) return
        event.preventDefault()
        if (input.type === 'keyDown' && !input.isAutoRepeat) openWindow(window)
      }
      if (revision === undefined) { openOnKey(); return }
      let binding: NormalizedBinding = { code: input.code, modifiers }
      let priority = false
      if (scopedDesktop) {
        if (frame !== inputFrame || inputRevision !== revision) { held.clear(); inputFrame = frame; inputRevision = revision }
        const modifierKey = /^(Control|Alt|Shift|Meta)(Left|Right)$/u.test(input.code)
        if (input.type === 'keyUp') {
          // A chord's first key reached the renderer, so its release must reach the same input handlers.
          if (consumed.get(input.code) === 'press' || newWindowKey) event.preventDefault()
          consumed.delete(input.code)
          held.delete(input.code)
          if (modifierKey) held.clear()
          return
        }
        if (!input.isAutoRepeat) consumed.delete(input.code)
        if (modifierKey) { held.clear(); return }
        if (input.isAutoRepeat && consumed.has(input.code) && !match) { event.preventDefault(); return }
        if (input.isAutoRepeat && !held.has(input.code) && !match) return
        held.add(input.code)
        const codes: [string, ...string[]] = [input.code, ...[...held].filter(value => value !== input.code)]
        codes.sort()
        const pair = { code: codes[0], ...(codes[1] === undefined ? {} : { secondCode: codes[1] }), modifiers }
        priority = keys.has(key)
        if (codes.length === 2 && keys.has(bindingKey(pair))) { binding = pair; priority = true }
      }
      const main = guestName === undefined && frame === contents.mainFrame
      if (!priority && (main || !match)) { openOnKey(); return }
      event.preventDefault()
      if (input.type !== 'keyDown') return
      if (scopedDesktop) {
        if (!input.isAutoRepeat) {
          if (binding.secondCode !== undefined) {
            consumed.set(binding.code, 'repeat')
            consumed.set(binding.secondCode, 'repeat')
          }
          consumed.set(input.code, 'press')
        }
        // Electron can omit both keyups after interception; completed presses cannot seed another chord.
        held.clear()
      }
      let embedding = frame
      while (guestName === undefined && !main && embedding.parent !== null && embedding.parent !== contents.mainFrame) {
        embedding = embedding.parent
      }
      window.webContents.send(DESKTOP_IPC.shortcutsInput, { kind: guestName === undefined ? main ? 'keyboard' : 'iframe' : 'webview',
        revision, frameName: guestName ?? (main ? '' : embedding.name),
        code: binding.code, ...(binding.secondCode === undefined ? {} : { secondCode: binding.secondCode }),
        repeat: input.isAutoRepeat, control: input.control, alt: input.alt, shift: input.shift, meta: input.meta })
    }
    const dispose = (): void => {
      contents.off('did-start-navigation', navigation)
      contents.off('render-process-gone', clear)
      contents.off('before-input-event', beforeInput)
      contents.off('blur', resetInput)
      contents.off('destroyed', dispose)
      if (guestName === undefined) {
        window.off('blur', resetWindow)
        window.off('focus', refreshMenu)
        windowKeys.delete(window)
        syncCatalog()
        refreshMenu()
      }
      disposers.delete(dispose)
      guestInputs.delete(contents)
      if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(false)
    }
    contents.on('did-start-navigation', navigation)
    contents.on('render-process-gone', clear)
    contents.on('before-input-event', beforeInput)
    contents.on('blur', resetInput)
    contents.once('destroyed', dispose)
    if (guestName === undefined) { window.on('focus', refreshMenu); window.on('blur', resetWindow) }
    disposers.add(dispose)
    return dispose
  }

  return {
    sendEditingKey(window, keyCode, modifiers) {
      if (window.isDestroyed() || overlayInput(window).blocked) return
      const contents = [...guestInputs].find(([guest, owner]) => owner.window === window && !guest.isDestroyed() && guest.isFocused())?.[0]
        ?? window.webContents
      contents.focus()
      const previous = editingInput
      editingInput = contents
      try {
        // Electron emits before-input-event synchronously for these editor-owned keys.
        contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
        contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
      } finally {
        editingInput = previous
        if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(windowKeys.get(window)?.recording === true)
      }
    },
    fileMenu: (labels, openWindowItem) => {
      const { closeAccelerator: accelerator, ready } = menuState()
      return { label: labels.fileMenu, submenu: [...openWindowItem === undefined ? [] : [openWindowItem, { type: 'separator' } as const], {
        id: 'dsh-page-close', label: labels.closePage, enabled: ready,
        ...accelerator === undefined ? {} : { accelerator },
        click: sendMenuClose,
      }] }
    },
    settingsMenuItem(label, available = true, focusWindow) {
      const { settingsAccelerator: accelerator, settingsEnabled } = menuState()
      return {
        id: 'dsh-settings-open',
        label,
        enabled: available && settingsEnabled,
        ...accelerator === undefined ? {} : { accelerator },
        click: () => {
          const window = focusedWindow()
          if (!available || window === undefined || window.isDestroyed() || !window.isEnabled() || overlayInput(window).blocked
            || !menuState().settingsEnabled || windowKeys.get(window)?.recording === true) return
          focusWindow?.()
          if (focusedWindow() !== window || window.isDestroyed() || (focusWindow === undefined && !window.isFocused())
            || !window.isEnabled() || overlayInput(window).blocked) return
          const revision = readyRevision(window)
          if (revision !== undefined) window.webContents.send(DESKTOP_IPC.shortcutsInput, {
            kind: 'menu', commandId: 'settings.open', revision,
          })
        },
      }
    },
    attach(window) {
      windowKeys.set(window, { definitions: undefined, recording: false, keys: new Set(), closeBinding: null, settingsBinding: null })
      attachInput(window, window.webContents)
    },
    attachGuest: attachInput,
    dispose() {
      persistence.dispose()
      for (const dispose of disposers) dispose()
      for (const channel of [DESKTOP_IPC.shortcutsGet,
        DESKTOP_IPC.shortcutsEdit, DESKTOP_IPC.shortcutsRecording, DESKTOP_IPC.shortcutsCloseWindow]) {
        ipcMain.removeHandler(channel)
      }
    },
  }
}
