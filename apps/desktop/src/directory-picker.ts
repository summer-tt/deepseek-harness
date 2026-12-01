/** Window-owned workspace directory dialogs for the local Desktop renderer. */

import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'

/**
 * Install the application-lifetime directory picker IPC handler.
 * @param assertOwner - Resolve the calling application window or reject unowned documents.
 */
export function installDesktopDirectoryPicker(assertOwner: (event: IpcMainInvokeEvent) => BrowserWindow): void {
  const pending = new WeakMap<BrowserWindow, Promise<string | null>>()
  ipcMain.handle(DESKTOP_IPC.directoryPick, async (event) => {
    const window = assertOwner(event)
    const existing = pending.get(window)
    if (existing !== undefined) return existing
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    const result = dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] }).then(
      ({ canceled, filePaths }) => window.isDestroyed() || canceled ? null : filePaths[0] ?? null,
    ).finally(() => { pending.delete(window) })
    pending.set(window, result)
    return result
  })
}
