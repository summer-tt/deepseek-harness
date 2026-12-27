/** A target owns its creation; a window owns only its wait and navigation. */
import type { SessionHostNavigationAttempt } from './session-hosts.ts'

interface PendingBlank {
  readonly fingerprint: string
  readonly result: ReturnType<SessionHostNavigationAttempt['host']['connectBlank']>
  settled: boolean
}

const MAX_SETTLED_OPENS = 32

/** Temporary same-request coalescing within one still-current Host generation. */
export class HostOpenAttempts {
  private readonly targets = new WeakMap<AbortSignal, Map<string, PendingBlank>>()

  /**
   * Share a Host call, rejecting a different payload under its request ID.
   * @param attempt - target Host and blank Session request.
   * @param signal - Host generation lifetime shared by matching requests.
   * @returns The retained or newly started connection promise.
   */
  connect(attempt: SessionHostNavigationAttempt, signal: AbortSignal): PendingBlank['result'] {
    signal.throwIfAborted()
    let pending = this.targets.get(signal)
    if (pending === undefined) {
      pending = new Map()
      this.targets.set(signal, pending)
    }
    const { request } = attempt
    const key = request.openRequestId
    const fingerprint = JSON.stringify([request.workspaceId, request.resumeSessionId, request.agentPreset])
    const earlier = pending.get(key)
    if (earlier !== undefined) {
      if (earlier.fingerprint !== fingerprint) throw new Error('The blank request ID is already connecting with different options')
      return earlier.result
    }
    const owned = pending
    const opening = Promise.withResolvers<Awaited<PendingBlank['result']>>()
    const result = opening.promise.catch((error: unknown) => {
      // Retry a lost response with the same Host-side allocation identity.
      if (owned.get(key) === entry) owned.delete(key)
      throw error
    }).finally(() => {
      entry.settled = true
      let settled = 0
      for (const value of owned.values()) if (value.settled) settled++
      for (const [knownKey, value] of owned) {
        if (settled <= MAX_SETTLED_OPENS) break
        if (value.settled) { owned.delete(knownKey); settled-- }
      }
    })
    const entry: PendingBlank = { fingerprint, result, settled: false }
    owned.set(key, entry)
    // Register before calling the provider so reentrant opens join the same request.
    try {
      opening.resolve(attempt.host.connectBlank(request, signal))
    } catch (error) {
      opening.reject(error)
    }
    return result
  }
}

/**
 * Wait for a result without passing navigation cancellation to the producer.
 * @param task - Host operation that may outlive this navigation.
 * @param signal - cancellation signal for this wait.
 * @returns A promise that follows the task unless cancellation rejects it first.
 */
export function waitForHost<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener('abort', abort)
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new DOMException('Host operation cancelled', 'AbortError'))
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    void task.then(resolve, reject).finally(() => { signal.removeEventListener('abort', abort) })
  })
}
