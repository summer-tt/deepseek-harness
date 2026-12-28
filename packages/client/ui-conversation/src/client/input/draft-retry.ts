const delays = [1000, 2000, 4000, 8000, 16000, 30000]
const temporary = new Set(['offline', 'remote-offline', 'network', 'network-error', 'timeout', 'request-timeout',
  'disconnected', 'connection-lost', 'gateway/timeout', 'gateway/service-unavailable', 'gateway/disconnected', 'gateway/carrier-lost',
  'gateway/transport-error', 'gateway/unavailable', 'remote-unavailable', 'unavailable', 'busy', 'rate-limited', 'too-many-streams'])

/**
 * Only retry transport failures. Invalid content, permissions and unsupported methods need intervention.
 * @param error - Remote failure or rejected transport operation.
 * @returns Whether the same operation can be attempted later.
 */
export function temporaryDraftFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ('name' in error && error.name === 'AbortError') return false
  if ('code' in error && typeof error.code === 'string' && error.code !== 'gateway/internal') return temporary.has(error.code)
  if ('name' in error && (error.name === 'NetworkError' || error.name === 'TimeoutError')) return true
  if (!('message' in error) || typeof error.message !== 'string') return false
  return /\b(offline|network|networkerror|failed to fetch|fetch failed|load failed|timed? out|timeout|disconnected)\b/i.test(error.message)
    || /\b(connection (reset|lost|closed)|background upload transport failed|HTTP (408|429|5\d\d))\b/i.test(error.message)
}

/** One pending wake-up per draft or attachment. Listeners live only during backoff. */
export class DraftRetry {
  private cancel: (() => void) | undefined
  private failures = 0

  /** Whether a timer or browser recovery event can currently wake this task. */
  get pending(): boolean { return this.cancel !== undefined }
  /** Keep a persistent failure visible after the first two short delays. */
  get prolonged(): boolean { return this.failures >= 3 }

  /** Cancel a pending wake-up and optionally reset the backoff after success or disposal.
   * @param reset - Start the next series at one second.
   */
  clear(reset = true): void {
    this.cancel?.()
    this.cancel = undefined
    if (reset) this.failures = 0
  }

  /** Schedule a single attempt, expediting it on network recovery or foreground restore.
   * @param attempt - Recheck current ownership before doing any work.
   * @param stagger - Spread competing stream admissions across windows.
   */
  schedule(attempt: () => void, stagger = false): void {
    if (this.pending) return
    const wake = () => {
      if (this.cancel !== cancel || !navigator.onLine) return
      this.clear(false)
      attempt()
    }
    const visible = () => { if (document.visibilityState === 'visible') wake() }
    const delay = delays[Math.min(this.failures++, delays.length - 1)] ?? 30000
    const timer = setTimeout(wake, stagger ? Math.round(delay * (0.75 + Math.random() * 0.25)) : delay)
    const cancel = () => {
      clearTimeout(timer)
      window.removeEventListener('online', wake)
      window.removeEventListener('pageshow', wake)
      document.removeEventListener('visibilitychange', visible)
    }
    this.cancel = cancel
    window.addEventListener('online', wake)
    window.addEventListener('pageshow', wake)
    document.addEventListener('visibilitychange', visible)
  }
}
