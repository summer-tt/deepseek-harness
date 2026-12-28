/** Exposes Desktop bridges to the application document and keeps the Host credential in Main. */
import type { DesktopHistoryCommands, DesktopHistoryNotice } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { FileSaveResult } from '@deepseek-ai/dsh-client-ui-file-actions/types'
import type { DesktopChannelState, DesktopChannelChangeResult } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import type { DesktopShortcutInput, ShortcutConfigSnapshot, ShortcutSaveResult } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { connectionRecord } from './connection-record.ts'
import { DESKTOP_IPC, isDesktopDocument, RESTORE_ARGUMENT, SECONDARY_WINDOW_ARGUMENT, type DshDesktopProductApi, type DesktopUpdatePresentation, type RestoreStatus } from './ipc.ts'
import { PLATFORM_IPC } from './platform-ipc.ts'
import { markDocumentPlatform, syncWindowFullscreen } from './preload-platform.ts'
import { syncNativeTheme } from './preload-theme.ts'
import { syncWindowsAppearance } from './preload-windows.ts'
import { installMandatoryUpdateOverlay } from './preload-mandatory-overlay.ts'
import { createDesktopBrowserBridge } from './preload-browser.ts'
import { listenForHistoryRetirement } from './preload-history-document.ts'
import type { FileDragHandle } from '@deepseek-ai/dsh-util-file-drag'
import { createSharedTextureClientExport } from './shared-texture/preload.ts'

function createProductApi(): DshDesktopProductApi {
  const [id, migrate, layout, reading] = process.argv.findLast(arg => arg.startsWith(RESTORE_ARGUMENT))?.slice(RESTORE_ARGUMENT.length).split(':') ?? []
  return {
    protocolVersion: 1,
    isSecondaryWindow: process.argv.includes(SECONDARY_WINDOW_ARGUMENT),
    windowRestore: {
      id: id ?? '', migrate: migrate === 'true', layout: layout !== 'false', reading: reading !== 'false',
      status: () => ipcRenderer.invoke(DESKTOP_IPC.windowRestore, 'status') as Promise<RestoreStatus>,
      configure: value => ipcRenderer.invoke(DESKTOP_IPC.windowRestore, 'configure', value) as Promise<void>,
      action: name => ipcRenderer.invoke(DESKTOP_IPC.windowRestore, 'action', name) as Promise<void>,
      onDiscard(listener) {
        const handler = (_event: Electron.IpcRendererEvent, ids: string[]): void => { listener(ids) }
        ipcRenderer.on(DESKTOP_IPC.windowDiscard, handler)
        return () => { ipcRenderer.off(DESKTOP_IPC.windowDiscard, handler) }
      },
    },
    historyCache: {
      request: <K extends keyof DesktopHistoryCommands>(command: K, ...args: DesktopHistoryCommands[K]['args']) =>
        ipcRenderer.invoke(DESKTOP_IPC.historyRequest, command, ...args) as Promise<DesktopHistoryCommands[K]['result']>,
      subscribe(listener) {
        const handle = (_event: Electron.IpcRendererEvent, notice: DesktopHistoryNotice): void => { listener(notice) }
        ipcRenderer.on(DESKTOP_IPC.historyNotice, handle)
        const { port1, port2 } = new MessageChannel()
        const closePort = listenForHistoryRetirement(port1, listener)
        ipcRenderer.postMessage(DESKTOP_IPC.historyDocumentPort, null, [port2])
        const dispose = (): void => {
          ipcRenderer.off(DESKTOP_IPC.historyNotice, handle)
          window.removeEventListener('pagehide', dispose)
          closePort()
        }
        window.addEventListener('pagehide', dispose, { once: true })
        return dispose
      },
    },
    fileActions: {
      save: request => ipcRenderer.invoke(DESKTOP_IPC.fileSave, request) as Promise<FileSaveResult>,
      readClipboardImage: url => ipcRenderer.invoke(DESKTOP_IPC.clipboardImageRead, url) as
        Promise<{ bytes: Uint8Array; mediaType: string }>,
    },
    browser: createDesktopBrowserBridge(),
    fileDrag: {
      prepare: (source, requestId) => ipcRenderer.invoke(DESKTOP_IPC.fileDragPrepare, source, requestId) as
        Promise<FileDragHandle | undefined>,
      cancel: (requestId) => { void ipcRenderer.invoke(DESKTOP_IPC.fileDragCancel, requestId).catch((_error: unknown) => {
        // Main-process shutdown cancels any remaining preparations.
      }) },
      start: handle => ipcRenderer.invoke(DESKTOP_IPC.fileDragStart, handle) as Promise<boolean>,
      release: (handle) => { void ipcRenderer.invoke(DESKTOP_IPC.fileDragRelease, handle).catch((_error: unknown) => {
        // Main-process shutdown also releases every prepared file.
      }) },
    },
    deviceInfo: () => ipcRenderer.invoke(DESKTOP_IPC.deviceInfo) as Promise<string>,
    keyboard: {
      closeWindow: revision => ipcRenderer.invoke(DESKTOP_IPC.shortcutsCloseWindow, revision) as Promise<void>,
      subscribe: (listener) => {
        const handle = (_event: Electron.IpcRendererEvent, input: DesktopShortcutInput): void => {
          if (input.kind === 'iframe') {
            const element = document.activeElement
            if (!(element instanceof HTMLIFrameElement) || !element.isConnected
              || !element.matches('iframe[data-sidebar-browser-frame], iframe[data-html-preview]')) return
            if (input.frameName === '' || element.name !== input.frameName) return
          }
          if (input.kind === 'webview') {
            const element = document.activeElement
            if (element?.matches('webview[data-sidebar-browser-frame]') !== true || !element.isConnected
              || input.frameName === '' || element.getAttribute('name') !== input.frameName) return
          }
          listener(input)
        }
        ipcRenderer.on(DESKTOP_IPC.shortcutsInput, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.shortcutsInput, handle) }
      },
    },
    shortcuts: {
      get: definitions => ipcRenderer.invoke(DESKTOP_IPC.shortcutsGet, definitions) as Promise<ShortcutConfigSnapshot>,
      edit: (edit, revision) => ipcRenderer.invoke(DESKTOP_IPC.shortcutsEdit, edit, revision) as Promise<ShortcutSaveResult>,
      recording: active => ipcRenderer.invoke(DESKTOP_IPC.shortcutsRecording, active) as Promise<void>,
      subscribe(listener) {
        const handle = (_event: Electron.IpcRendererEvent, snapshot: ShortcutConfigSnapshot): void => { listener(snapshot) }
        ipcRenderer.on(DESKTOP_IPC.shortcutsChanged, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.shortcutsChanged, handle) }
      },
    },
    textures: createSharedTextureClientExport(ipcRenderer),
    updates: {
      channels: {
        get: () => ipcRenderer.invoke(DESKTOP_IPC.updatesChannelGet) as Promise<DesktopChannelState>,
        set: channel => ipcRenderer.invoke(DESKTOP_IPC.updatesChannelSet, channel) as Promise<DesktopChannelChangeResult>,
        unlockNightly: () => ipcRenderer.invoke(DESKTOP_IPC.updatesChannelUnlock) as Promise<DesktopChannelChangeResult>,
        subscribe(listener) {
          const handle = (_event: Electron.IpcRendererEvent, state: DesktopChannelState): void => { listener(state) }
          ipcRenderer.on(DESKTOP_IPC.updatesChannelChanged, handle)
          return () => { ipcRenderer.off(DESKTOP_IPC.updatesChannelChanged, handle) }
        },
      },
      status: () => ipcRenderer.invoke(DESKTOP_IPC.updatesStatus) as Promise<DesktopUpdatePresentation>,
      open: () => ipcRenderer.invoke(DESKTOP_IPC.updatesOpen) as Promise<void>,
      subscribe(listener) {
        const handle = (_event: Electron.IpcRendererEvent, state: DesktopUpdatePresentation): void => { listener(state) }
        ipcRenderer.on(DESKTOP_IPC.updatesPresentation, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.updatesPresentation, handle) }
      },
    },
  }
}

const productDocument = isDesktopDocument(location.href, 'app')
if (productDocument && process.isMainFrame) {
  contextBridge.exposeInMainWorld('dshConnectionDiagnostics', {
    report: (input: unknown) => {
      const record = connectionRecord(input, 'renderer')
      if (record === undefined) return
      try { ipcRenderer.send(DESKTOP_IPC.connectionDiagnostic, record) }
      catch (_ipcClosed) { /* The window can lose its IPC channel during shutdown. */ }
    },
  })
}
if (productDocument) {
  // Chromium commits about:blank without Electron's cancellable navigation events.
  navigation.addEventListener('navigate', (event) => {
    if (new URL(event.destination.url).protocol === 'about:') event.preventDefault()
  })
  contextBridge.exposeInMainWorld('dshOnboarding', {
    ...process.platform === 'darwin'
      ? { ready: () => { ipcRenderer.send(DESKTOP_IPC.onboardingReady) } } : {},
    hasApiKey: () => ipcRenderer.invoke(DESKTOP_IPC.onboardingApiKey) as Promise<boolean>,
    setActive: (active: boolean) => { ipcRenderer.send(DESKTOP_IPC.onboardingActive, active) },
  })
  ipcRenderer.on(DESKTOP_IPC.enterWorkspace, () => {
    const body = document.body
    const previous = body.getAttribute('tabindex')
    body.tabIndex = -1
    body.focus({ preventScroll: true })
    if (previous === null) body.removeAttribute('tabindex')
    else body.setAttribute('tabindex', previous)
  })
  syncWindowsAppearance()
  if (process.platform === 'win32') installMandatoryUpdateOverlay()
  contextBridge.exposeInMainWorld('__DSH_DIRECTORY_PICKER__', {
    pick: () => ipcRenderer.invoke(DESKTOP_IPC.directoryPick) as Promise<string | null>,
  })
  // The composer cites dropped, picked, and pasted files and folders that
  // have a real path as `@path` references instead of uploading them; a
  // File without one (pasted bytes) answers '' and uploads as before.
  contextBridge.exposeInMainWorld('__DSH_HOST_PATHS__', {
    pathFor: (file: File) => webUtils.getPathForFile(file),
  })
  contextBridge.exposeInMainWorld('dshDesktopBoot', {
    ready: () => ipcRenderer.invoke(DESKTOP_IPC.boot) as Promise<unknown>,
    failed: (message: string) => ipcRenderer.invoke(DESKTOP_IPC.bootFailed, message) as Promise<void>,
  })
  contextBridge.exposeInMainWorld('dshPlatform', {
    open: (page: 'usage' | 'top-up', bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke(PLATFORM_IPC.open, page, bounds),
    setBounds: (bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke(PLATFORM_IPC.bounds, bounds),
    close: () => ipcRenderer.invoke(PLATFORM_IPC.close),
    subscribeClosed: (listener: () => void) => {
      const handle = (): void => { listener() }
      ipcRenderer.on(PLATFORM_IPC.closed, handle)
      return () => { ipcRenderer.off(PLATFORM_IPC.closed, handle) }
    },
  })
}

markDocumentPlatform()
syncWindowFullscreen()
syncNativeTheme()
// Main-process IPC also verifies the owning window and top frame.
contextBridge.exposeInMainWorld('dshDesktop', productDocument && process.isMainFrame ? createProductApi() : { protocolVersion: 1 })

if (productDocument) {
  contextBridge.exposeInMainWorld('__DSH_LOCALE__', {
    read: () => ipcRenderer.invoke(DESKTOP_IPC.localeBootstrap),
    onChange: (locale: string) => { ipcRenderer.send(DESKTOP_IPC.localeChanged, locale) },
  })
}
