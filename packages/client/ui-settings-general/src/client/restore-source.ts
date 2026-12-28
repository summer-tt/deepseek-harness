/** Desktop owns the saved windows and preferences across renderer lifetimes. */
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

interface Preferences {
  mode: 'all' | 'last' | 'new'
  geometry: boolean
  layout: boolean
  reading: boolean
}
type Status = Preferences & { count: number; savedAt: number }
type Action = 'save' | 'restore' | 'clear' | 'reopen' | 'gather'

/** Narrow settings surface supplied by the application preload. */
export interface RestoreBridge {
  status(): Promise<Status>
  configure(value: Partial<Preferences>): Promise<void>
  action(name: Action): Promise<void>
}

interface View {
  status?: Status
  pending: boolean
  failed: boolean
}

/**
 * Read only while General is open. Refresh on focus for edits in another window.
 * @param bridge - local Desktop IPC methods.
 * @returns Observable preferences and a serialized command handler.
 */
export function createRestoreSource(bridge: RestoreBridge): {
  hooks: { restore: ObservableSnapshot<View> }
  run(command?: Action | Partial<Preferences>): Promise<void>
} {
  const state = createSnapshotStore<View>({ pending: false, failed: false })
  let generation = 0
  let writing = false
  async function run(command?: Action | Partial<Preferences>): Promise<void> {
    if (writing) return
    const request = ++generation
    writing = command !== undefined
    state.set({ ...state.getSnapshot(), pending: true, failed: false })
    try {
      if (typeof command === 'string') await bridge.action(command)
      else if (command !== undefined) await bridge.configure(command)
      const status = await bridge.status()
      if (request === generation) state.set({ status, pending: false, failed: false })
    } catch {
      if (request === generation) state.set({ failed: true, pending: false })
    } finally {
      if (request === generation) writing = false
    }
  }
  const restore: ObservableSnapshot<View> = {
    getSnapshot: () => state.getSnapshot(),
    subscribe(listener) {
      const off = state.subscribe(listener)
      const refresh = (): void => { void run() }
      window.addEventListener('focus', refresh)
      refresh()
      return () => { off(); window.removeEventListener('focus', refresh) }
    },
  }
  return { hooks: { restore }, run }
}
