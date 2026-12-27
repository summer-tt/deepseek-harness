import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionHost, SessionHostRef, SessionHosts } from './session-hosts.ts'

export interface HeroInput {
  text: string
  selection: [number, number]
  files: File[]
}

export interface HeroAttempt {
  readonly workspace: WorkspaceId
  readonly host: SessionHostRef
  readonly scope: string | undefined
  readonly key: string
  readonly input: HeroInput
  requestId?: string
  composition?: PromiseWithResolvers<void>
}

/** Per-window, unbound input. Only the exact destination and owner can resume it. */
export class PendingHero {
  readonly view = createSnapshotStore<{ title: string; failed: boolean; host: SessionHostRef; workspace: WorkspaceId } | null>(null)
  private readonly parked = new Map<string, HeroInput>()
  current: HeroAttempt | undefined
  private stopReconnect: (() => void) | undefined

  begin(workspace: WorkspaceId, title: string, host: SessionHost): void {
    const key = JSON.stringify([host.ref.providerId, host.ref.hostId, host.draftScope, workspace])
    const input = this.parked.get(key) ?? { text: '', selection: [0, 0], files: [] }
    this.parked.delete(key)
    this.current = { workspace, host: host.ref, scope: host.draftScope, key, input }
    this.view.set({ title, failed: false, host: host.ref, workspace })
  }

  setFailed(failed: boolean): void {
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

  finish(adopted = false): void {
    this.stopReconnect?.()
    this.stopReconnect = undefined
    const pending = this.current
    if (!pending) return
    this.composing(false)
    if (!adopted && (pending.input.text || pending.input.files.length)) this.parked.set(pending.key, pending.input)
    this.current = undefined
    this.view.set(null)
  }
}
