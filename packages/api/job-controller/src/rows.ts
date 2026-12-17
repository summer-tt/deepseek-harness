/** Single and batch roster generations, replaced whole after coalesced lifecycle changes. */

import type { JobRegistry } from '@deepseek-ai/dsh-jobs'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { JobListFrame, JobListRequest } from './types.ts'
import { OutputWaiter, sleep } from './wake.ts'

/** Cadence bound for one roster generation. */
export interface RowsOptions {
  /** Coalescing window after a lifecycle event before the next rows read, in milliseconds. */
  readonly flushMs: number
}

/**
 * Stream the jobs the requested sessions can see: one frame on open, then one after
 * every lifecycle commit that touches a visible job (registration, progress,
 * stopping, settlement, removal), coalesced over `flushMs`. Output appends
 * never refresh the roster — a settled projection already carries the final
 * byte count — so the stream is quiet while a job merely writes. Reads are
 * projections; the model's cursor and notice state never observe them.
 * @param registry - the live job registry.
 * @param request - the authorized set of sessions to mirror.
 * @param options - the coalescing window.
 * @param signal - generation cancellation owned by the Remote stream carrier.
 * @returns the roster frame sequence for one generation.
 */
export async function* streamJobRows(
  registry: JobRegistry,
  request: JobListRequest | ReadonlySet<SessionId>,
  options: RowsOptions,
  signal: AbortSignal,
): AsyncIterable<JobListFrame> {
  signal.throwIfAborted()
  const owners = 'sessionId' in request ? new Set([request.sessionId]) : request
  const waiter = new OutputWaiter()
  // Subscribe before the first read so a commit between the read and the
  // wait cannot be missed.
  const unsubscribe = registry.events.subscribe({ owners: 'all' }, (event) => {
    if (event.type === 'output') return
    const owner = event.job.owner
    if (owner === undefined || owners.has(owner)) waiter.wake()
  })
  try {
    while (true) {
      // A commit during coalescing is included in this scan. Only a later
      // commit needs to wake the next wait, even if the reader is paused.
      waiter.consumeWake()
      const jobs = 'sessionId' in request ? registry.list(request.sessionId) : registry.listMany(owners)
      yield { type: 'rows', jobs }
      await waiter.wait(signal)
      // Let a burst of commits settle into one frame.
      await sleep(options.flushMs, signal)
      if (signal.aborted) return
    }
  } finally {
    unsubscribe()
  }
}
