import { notifySubscribers } from '@deepseek-ai/dsh-client-store'

// Pace bursts at roughly one publication per 60 Hz display interval, including in hidden tabs.
const PUBLICATION_INTERVAL_MS = 16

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
  private nextPublication: number | undefined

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

  /** Publish isolated changes in a microtask. Bursts share a fixed deadline independent of animation frames. */
  markPacedDirty(): void {
    const now = performance.now()
    // A busy event loop or a hidden document can defer the timer past its deadline.
    if (this.nextPublication === undefined || now >= this.nextPublication) {
      this.nextPublication = now + PUBLICATION_INTERVAL_MS
      this.markDirty()
      return
    }
    this.dirty = true
    this.notifyPending = true
    if (this.scheduled === 'none') this.schedule('timer', this.nextPublication - now)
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
      // A slow list subscriber can take longer than a frame. Leave room for incoming messages after it returns.
      if (this.nextPublication !== undefined) this.nextPublication = performance.now() + PUBLICATION_INTERVAL_MS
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
    if (this.listeners.size === 0) return // lazy: dirty (if still set) rebuilds on next getSnapshot
    this.notifyPending = false
    if (this.dirty) {
      this.dirty = false
      this.rebuild()
    }
    notifySubscribers(this.listeners, '[session-controller]')
  }
}
