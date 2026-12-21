/** Identity, document admission, and navigation for windows hosting the complete application. */
import type { BrowserWindow, WebContents, WebFrameMain } from 'electron'
import { isDesktopDocument, SCHEME } from './ipc.ts'

type ProductFrame = { sender: WebContents; senderFrame: WebFrameMain | null }

/** Owns the registered native windows independently of their renderer documents. */
export class DesktopProductWindows {
  private readonly windows = new Map<number, BrowserWindow>()
  private readonly navigation = new WeakMap<BrowserWindow, Promise<void>>()

  /** @param window - Main-created application window, before its first navigation. */
  add(window: BrowserWindow): void {
    const contents = window.webContents
    const id = contents.id
    this.windows.set(id, window)
    window.on('focus', () => {
      if (this.windows.get(id) !== window) return
      this.windows.delete(id)
      this.windows.set(id, window)
    })
    window.once('closed', () => { this.windows.delete(id) })
    contents.on('render-process-gone', () => { this.navigation.delete(window) })
  }

  /** @returns A snapshot of live windows ordered from least to most recently focused. */
  all(): readonly BrowserWindow[] { return [...this.windows.values()].filter(window => !window.isDestroyed()) }

  /** @returns The focused window, then the most recent visible or hidden window. */
  preferred(): BrowserWindow | undefined {
    const windows = this.all()
    return windows.findLast(window => window.isFocused()) ?? windows.findLast(window => window.isVisible()) ?? windows.at(-1)
  }

  /** @param contents - Native sender. @returns Its owner if still registered and alive. */
  owner(contents: WebContents): BrowserWindow | undefined {
    const window = this.windows.get(contents.id)
    return window !== undefined && !window.isDestroyed() && window.webContents === contents && !contents.isDestroyed() ? window : undefined
  }

  /** @param event - Native sender and frame. @returns Its owner if the application main frame sent the event. */
  sender(event: ProductFrame): BrowserWindow | undefined {
    const window = this.owner(event.sender)
    const frame = event.senderFrame
    return window !== undefined && frame !== null && frame === event.sender.mainFrame
      && isDesktopDocument(frame.url, 'app') ? window : undefined
  }

  /**
   * @param window - Registered application window.
   * @param force - Reload even when already navigated, for a replacement Host.
   * @returns The current load, or completion when the owner closes or navigation is superseded.
   */
  load(window: BrowserWindow, force = false): Promise<void> {
    if (!force) {
      const existing = this.navigation.get(window)
      if (existing !== undefined) return existing
    }
    const load = window.loadURL(`${SCHEME}://app/`).catch((error: unknown) => {
      if (window.isDestroyed() || this.navigation.get(window) !== load) return
      if (error instanceof Error && 'code' in error && error.code === 'ERR_ABORTED') return
      this.navigation.delete(window)
      throw error
    })
    this.navigation.set(window, load)
    return load
  }
}
