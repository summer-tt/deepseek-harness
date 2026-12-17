/** Per-window admission of replacement Session history snapshots. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const BACKGROUND_LIMIT = 2
const PRIORITY = { mainView: 0, sidechat: 1, other: 2, recentViews: 3 }
type Source = keyof typeof PRIORITY

/** Current physical openings, grouped by each Session's highest-priority reference. */
export type HistoryRecoveryCounts = Record<Source | 'active' | 'queued', number>

interface Opening {
  readonly id: SessionId
  readonly ready: PromiseWithResolvers<void>
  readonly cancel: () => void
  readonly restart: () => void
  slot: 'waiting' | 'main' | 'background'
}

/** The physical follow signal owns both its wait and its slot until publication or abort. */
export class HistoryRecovery {
  private readonly openings = new Map<AbortSignal, Opening>()
  private scheduled = false
  private connected = true
  private preferOldest = false

  /**
   * @param retainedBy - live reference counts for the addressed Session.
   * @param report - optional aggregate diagnostics after a batch of changes.
   */
  constructor(
    private readonly retainedBy?: (id: SessionId) => Readonly<Record<string, number | undefined>>,
    private readonly report?: (counts: HistoryRecoveryCounts) => void,
  ) {}

  /**
   * Stop dispatch on loss. A physical retry without a verified grant can span more than one connection.
   * @param connected - whether a replacement carrier is ready.
   */
  setConnected(connected: boolean): void {
    this.connected = connected
    if (!connected) {
      for (const opening of this.openings.values()) if (opening.slot !== 'waiting') opening.restart()
    }
    this.reconsider()
  }

  /**
   * Wait for one opening slot. Abort releases even a stalled first frame.
   * @param id - resident Session identity.
   * @param signal - Gateway physical generation lifetime.
   * @param restart - interrupt this generation and retry through the Gateway.
   * @returns when the physical follow can read current authorization and dispatch.
   */
  acquire(id: SessionId, signal: AbortSignal, restart: () => void): Promise<void> {
    signal.throwIfAborted()
    const ready = Promise.withResolvers<void>()
    const cancel = (): void => {
      this.release(signal)
      ready.reject(signal.reason)
    }
    this.openings.set(signal, { id, ready, restart, cancel, slot: 'waiting' })
    signal.addEventListener('abort', cancel, { once: true })
    this.reconsider()
    return ready.promise
  }

  /** @param signal - exact generation whose snapshot was applied or cancelled. */
  release(signal: AbortSignal): void {
    const opening = this.openings.get(signal)
    if (!opening) return
    this.openings.delete(signal)
    signal.removeEventListener('abort', opening.cancel)
    this.schedule()
  }

  /** Re-read priorities after a reference is added or released, including promotion of an existing wait. */
  reconsider(): void {
    if (this.openings.size > 0) this.schedule()
  }

  private schedule(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      this.dispatch()
    })
  }

  private source(id: SessionId): Source {
    const sources = this.retainedBy?.(id)
    if (sources?.['mainView']) return 'mainView'
    if (sources?.['sidechat']) return 'sidechat'
    if (sources?.['recentViews']) return 'recentViews'
    return 'other'
  }

  private dispatch(): void {
    const counts: HistoryRecoveryCounts = { active: 0, queued: 0, mainView: 0, sidechat: 0, recentViews: 0, other: 0 }
    const waiting: { opening: Opening; source: Source }[] = []
    const background: Opening[] = []
    let main: Opening | undefined
    for (const opening of this.openings.values()) {
      const source = this.source(opening.id)
      counts[source]++
      if (opening.slot !== 'waiting') {
        counts.active++
        if (source === 'mainView') opening.slot = 'main'
        else background.push(opening)
      } else if (source === 'mainView') main ??= opening
      else waiting.push({ opening, source })
    }
    const admit = (opening: Opening, slot: 'main' | 'background'): void => {
      opening.slot = slot
      counts.active++
      opening.ready.resolve()
    }
    if (this.connected && main) {
      // The old main view can become a recent view while both background slots are busy.
      // Restart that opening through the Gateway, where it rejoins the queue at its new priority.
      const demoted = background.find(opening => opening.slot === 'main')
      if (counts.active > BACKGROUND_LIMIT && demoted) {
        demoted.restart()
        return
      }
      if (counts.active <= BACKGROUND_LIMIT) admit(main, 'main')
    }
    let available = Math.min(BACKGROUND_LIMIT - background.length, BACKGROUND_LIMIT + 1 - counts.active)
    while (this.connected && available-- > 0 && waiting.length > 0) {
      // Alternate priority with FIFO so a steady stream of side tabs cannot starve recent views.
      const next = waiting.reduce((best, candidate) => {
        if (this.preferOldest || PRIORITY[best.source] <= PRIORITY[candidate.source]) return best
        return candidate
      })
      this.preferOldest = next !== waiting[0]
      waiting.splice(waiting.indexOf(next), 1)
      admit(next.opening, 'background')
    }
    counts.queued = this.openings.size - counts.active
    if (this.openings.size === 0) this.preferOldest = false
    this.report?.(counts)
  }
}
