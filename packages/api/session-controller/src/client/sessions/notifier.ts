import { notifySubscribers } from '@deepseek-ai/dsh-client-store'

// Pace bursts at roughly one publication per 60 Hz display interval, including in hidden tabs.
const PUBLICATION_INTERVAL_MS = 16
// Rendering can occupy several frames after a listener returns. Do not start a new row glide during that motion.
const CATALOG_BURST_GAP_MS = 200
type PacedSource = 'control' | 'catalog'

/**
 * Batches structural updates in microtasks and stream updates by animation
 * frame or elapsed time. Reads may rebuild a dirty snapshot without consuming the pending
 * subscriber notification.
 */
export class Notifier {
  private listeners = new Set<() => void>()
  private dirty = false
  private notifyPending = false
  private scheduled: 'none' | 'microtask' | 'frame' | 'timer' = 'none'
  private scheduleGeneration = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly intervalStart: Partial<Record<PacedSource, number>> = {}
  private readonly pendingSources = new Set<PacedSource>()

  /** @param rebuild - snapshot rebuild function injected by the owner (writes the owner's snapshotCache). */
  constructor(private readonly rebuild: () => void) {}

  /**
   * uSES subscription entry.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Mark the snapshot dirty and notify in a microtask. */
  markDirty(): void {
    this.dirty = true
    this.notifyPending = true
    if (this.scheduled === 'microtask') return
    this.schedule('microtask')
  }

  /**
   * Publish isolated changes in a microtask. Bursts share a fixed deadline independent of animation frames.
   * @param source - An isolated catalog edit should still publish promptly during a control burst and vice versa.
   * @returns Whether the update joined an existing publication interval.
   */
  markPacedDirty(source: PacedSource = 'control'): boolean {
    const now = performance.now()
    const start = this.intervalStart[source]
    const pending = this.pendingSources.has(source)
    this.pendingSources.add(source)
    const elapsed = start === undefined ? Infinity : now - start
    // Start the next catalog interval after layout. Once pending, later events cannot postpone its deadline.
    const continuing = source === 'catalog' && !pending && elapsed < CATALOG_BURST_GAP_MS
    if (continuing) this.intervalStart.catalog = now
    else if (elapsed >= PUBLICATION_INTERVAL_MS) {
      this.intervalStart[source] = now
      this.markDirty()
      return pending
    }
    this.dirty = true
    this.notifyPending = true
    if (this.scheduled === 'none') this.schedule('timer', continuing ? PUBLICATION_INTERVAL_MS : PUBLICATION_INTERVAL_MS - elapsed)
    return true
  }

  /** Mark the snapshot dirty and publish cumulative state at most once per frame. */
  markFrameDirty(): void {
    this.dirty = true
    this.notifyPending = true
    if (this.scheduled !== 'none') return
    this.schedule(typeof globalThis.requestAnimationFrame === 'function' ? 'frame' : 'microtask')
  }

  /**
   * Synchronous flush: controlled-input writes must notify in the same tick as
   * onChange, or React rolls the DOM back to the stale value and the caret jumps to the end.
   */
  notifyNow(): void {
    this.dirty = true
    this.notifyPending = true
    this.invalidateSchedule()
    this.flush()
  }

  /**
   * Pre-getSnapshot check: rebuild synchronously when dirty (read path
   * before first subscribe / while unobserved). Notification stays pending.
   */
  ensureFresh(): void {
    if (!this.dirty) return
    this.dirty = false
    this.rebuild()
  }

  /** Cancel pending publication and release subscribers when the owner stops. */
  dispose(): void {
    this.invalidateSchedule()
    this.listeners.clear()
    this.notifyPending = false
  }

  private schedule(kind: 'microtask' | 'frame' | 'timer', delay = 0): void {
    this.cancelTimer()
    const generation = ++this.scheduleGeneration
    this.scheduled = kind
    const publish = () => {
      if (generation !== this.scheduleGeneration) return
      this.scheduled = 'none'
      if (kind === 'timer') this.timer = undefined
      this.flush()
    }
    if (kind === 'frame') {
      globalThis.requestAnimationFrame(publish)
    } else if (kind === 'timer') {
      this.timer = setTimeout(publish, Math.ceil(delay))
    } else {
      queueMicrotask(publish)
    }
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private invalidateSchedule(): void {
    this.cancelTimer()
    this.scheduleGeneration++
    this.scheduled = 'none'
  }

  private flush(): void {
    if (!this.notifyPending) return
    const paced = this.pendingSources.size ? [...this.pendingSources] : undefined
    this.pendingSources.clear()
    if (this.listeners.size === 0) return // lazy: dirty (if still set) rebuilds on next getSnapshot
    this.notifyPending = false
    if (this.dirty) {
      this.dirty = false
      this.rebuild()
    }
    notifySubscribers(this.listeners, '[session-controller]')
    // Leave room for more events after a slow subscriber returns. Unrelated writes do not extend a burst.
    if (paced) {
      const now = performance.now()
      for (const source of paced) this.intervalStart[source] = now
    }
  }
}
