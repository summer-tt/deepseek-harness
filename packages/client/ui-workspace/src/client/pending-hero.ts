import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionHost, SessionHostRef, SessionHosts } from './session-hosts.ts'

/** Keep only the latest local timings, without identities or draft contents.
 * @param phase - New Session lifecycle milestone in the browser performance timeline.
 */
export function markHero(phase: 'start' | 'switch' | 'targets' | 'preview' | 'focus' | 'allocate' | 'allocated' | 'bound' | 'selected'): void {
  const name = `dsh.newSession.${phase}`
  const timeline: Partial<Performance> = performance
  timeline.clearMarks?.(name)
  timeline.mark?.(name)
}

export interface HeroInput {
  text: string
  selection: [number, number]
  files: File[]
  sendRequested?: boolean
}

export interface HeroAttempt {
  readonly workspace: WorkspaceId
  readonly preset?: string
  readonly host: SessionHostRef
  readonly scope: string | undefined
  readonly key: string
  readonly input: HeroInput
  readonly automatic: boolean
  requestId?: string
  switching?: Promise<void>
  hostMenu?: PromiseWithResolvers<void>
  composition?: PromiseWithResolvers<void>
  picker?: PromiseWithResolvers<void>
}

/** Per-window, unbound input. Only the exact destination and owner can resume it. */
export class PendingHero {
  readonly view = createSnapshotStore<{ title: string; failed: boolean; host: SessionHostRef; workspace: WorkspaceId } | null>(null)
  private readonly parked = new Map<string, HeroInput>()
  current: HeroAttempt | undefined
  private stopReconnect: (() => void) | undefined

  /** Keep the preview mounted while the user is choosing a Host.
   * @returns A release callback scoped to this menu and this pending attempt.
   */
  holdHostMenu(): (() => void) | undefined {
    const pending = this.current
    if (!pending) return undefined
    pending.hostMenu?.resolve()
    const menu = Promise.withResolvers<void>()
    pending.hostMenu = menu
    return () => {
      if (pending.hostMenu === menu) delete pending.hostMenu
      menu.resolve()
    }
  }

  begin(workspace: WorkspaceId, title: string, host: SessionHost, preset?: string, automatic = false): void {
    const key = JSON.stringify([host.ref.providerId, host.ref.hostId, host.draftScope, workspace, preset])
    const input = this.parked.get(key) ?? { text: '', selection: [0, 0], files: [] }
    this.parked.delete(key)
    this.current = {
      workspace, host: host.ref, scope: host.draftScope, key, input, automatic, ...preset !== undefined && { preset },
    }
    markHero('preview')
    this.view.set({ title, failed: false, host: host.ref, workspace })
  }

  cancelSend(): boolean {
    const view = this.view.getSnapshot()
    if (!view || !this.current?.input.sendRequested) return false
    delete this.current.input.sendRequested
    this.view.set({ ...view })
    return true
  }

  setFailed(failed: boolean): void {
    if (failed && this.current) delete this.current.input.sendRequested
    this.stopReconnect?.()
    this.stopReconnect = undefined
    const state = this.view.getSnapshot()
    if (state && state.failed !== failed) this.view.set({ ...state, failed })
  }

  waitForReconnect(directory: SessionHosts['directory'], resume: () => void): void {
    this.stopReconnect = directory.subscribe(resume)
  }

  composing(active: boolean): void {
    const pending = this.current
    if (!pending) return
    if (active) pending.composition ??= Promise.withResolvers<void>()
    else {
      pending.composition?.resolve()
      delete pending.composition
    }
  }

  picking(input: HeroInput, active: boolean): void {
    const pending = this.current
    if (!pending || pending.input !== input) return
    if (active) pending.picker ??= Promise.withResolvers<void>()
    else {
      pending.picker?.resolve()
      delete pending.picker
    }
  }

  finish(adopted = false): void {
    this.stopReconnect?.()
    this.stopReconnect = undefined
    const pending = this.current
    if (!pending) return
    this.composing(false)
    this.picking(pending.input, false)
    pending.hostMenu?.resolve()
    delete pending.hostMenu
    delete pending.input.sendRequested
    if (!adopted && (pending.input.text || pending.input.files.length)) this.parked.set(pending.key, pending.input)
    this.current = undefined
    this.view.set(null)
  }
}
