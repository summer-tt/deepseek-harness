/**
 * The `ctx.jobs` client service: reference-counted streams over the `job`
 * namespace — one roster stream per watched session or batch and one
 * `job.follow` stream per observed job — so overlapping viewers share a
 * stream, rosters resume whole after a reconnect, and observations resume
 * from the model's cursor, plus the human kill passthrough over `job.kill`.
 * @module @deepseek-ai/dsh-api-job-controller/client/service
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { JobId } from '@deepseek-ai/dsh-jobs/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { JobKillValue, JobFollowFrame } from '../types.ts'
import type { ClientJobsModel, JobsSource } from './model.ts'
import { JobRosters, type JobsRemote } from './rosters.ts'

/** The client jobs service face. */
export interface IJobs {
  /** Rosters and per-job observation state. */
  readonly state: JobsSource
  /**
   * Keep one session's roster current; reference-counted, so two watchers of
   * the same session share one stream and the rows leave with the last.
   * @param sessionId - the session whose visible jobs to mirror.
   * @returns stop function releasing this watcher's reference.
   */
  watchRows(sessionId: SessionId): () => void
  /**
   * Share a batch roster and suspend single subscriptions it covers.
   * @param sessionIds - up to 4096 distinct sessions on one Host. Empty input opens no stream.
   * @returns stop function releasing this watcher and restoring uncovered single subscriptions.
   */
  watchRowsMany(sessionIds: readonly SessionId[]): () => void
  /**
   * Start observing one job's live output; reference-counted, so two viewers
   * of the same job share one stream.
   * @param sessionId - owning session used for the fenced read; undefined for an unowned job.
   * @param id - job to observe.
   * @returns stop function releasing this observer's reference.
   */
  observe(sessionId: SessionId | undefined, id: JobId): () => void
  /**
   * Kill one background job from a session's job list. Pure RPC passthrough:
   * row state converges through the roster stream, and the caller (the
   * job-list control) owns error presentation.
   * @param sessionId - session whose job list carries the job.
   * @param id - the job row's registry id.
   * @returns the registry's admission, or the business/transport failure.
   */
  kill(sessionId: SessionId, id: JobId): Promise<RemoteResult<JobKillValue>>
}

/** One reference-counted stream. */
interface StreamEntry {
  refs: number
  stopped: boolean
  dispose: () => Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** React-free client job rosters and observation control. */
    jobs: IJobs
  }
}

/** Owns the bare jobs snapshot and the per-session and per-job streams. */
export class ClientJobs extends Service implements IJobs {
  readonly state: JobsSource
  private readonly rosters: JobRosters
  private readonly observations = new Map<string, StreamEntry>()

  /**
   * @param ctx - client root Context.
   * @param remote - the Gateway stream factory plus the generated `job` namespace, both resolved by the caller.
   * @param model - shared client jobs model.
   */
  constructor(
    ctx: Context,
    private readonly remote: JobsRemote,
    private readonly model: ClientJobsModel,
  ) {
    super(ctx, 'jobs')
    this.state = model
    this.rosters = new JobRosters(remote, model)
    ctx.effect(() => async () => {
      const open = [...this.observations.values()]
      this.observations.clear()
      for (const entry of open) entry.stopped = true
      // Cordis awaits an async disposer, so the fiber stays unloading until
      // every carrier iterator has closed and a successor plugin instance
      // cannot overlap one. A carrier whose teardown fails is stopped all the
      // same; its failure has no consumer here.
      await Promise.allSettled([this.rosters.dispose(), ...open.map(entry => entry.dispose())])
    }, 'job-controller.client.streams')
  }

  kill(sessionId: SessionId, id: JobId): Promise<RemoteResult<JobKillValue>> {
    return this.remote.job.kill({ sessionId, jobId: id })
  }

  watchRows(sessionId: SessionId): () => void {
    return this.rosters.watch([sessionId], false)
  }

  watchRowsMany(sessionIds: readonly SessionId[]): () => void {
    return this.rosters.watch(sessionIds, true)
  }

  observe(sessionId: SessionId | undefined, id: JobId): () => void {
    return this.acquire(
      this.observations,
      String(id),
      () => this.startObservation(sessionId, id),
      () => { this.model.observeStopped(id) },
    )
  }

  /** Share the live entry under `key` or start one, and hand back its release. */
  private acquire(
    entries: Map<string, StreamEntry>,
    key: string,
    start: () => StreamEntry,
    cleared: () => void,
  ): () => void {
    const existing = entries.get(key)
    if (existing !== undefined && !existing.stopped) {
      existing.refs += 1
      return this.releaser(entries, key, existing, cleared)
    }
    const entry = start()
    entries.set(key, entry)
    return this.releaser(entries, key, entry, cleared)
  }

  /**
   * Release closures bind the exact entry they were minted for, never the
   * map's current occupant: a later acquire on the same key may have replaced
   * a stopped entry, and decrementing or disposing through the key alone
   * would tear down that newer stream's references.
   */
  private releaser(entries: Map<string, StreamEntry>, key: string, entry: StreamEntry, cleared: () => void): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      entry.refs -= 1
      if (entry.refs > 0) return
      if (entries.get(key) === entry) entries.delete(key)
      entry.stopped = true
      void entry.dispose().then(() => {
        // Clear the state only while no successor holds the key: a re-acquire
        // inside the dispose round-trip already refilled the model, and a
        // stale clear would blank it for good.
        if (entries.has(key)) return
        cleared()
      })
    }
  }

  private startObservation(sessionId: SessionId | undefined, id: JobId): StreamEntry {
    const name = `job observation ${String(id)}`
    const stream = this.remote.$stream<JobFollowFrame>({
      name,
      open: (signal) => {
        const from = this.model.cursorOf(id)
        return this.remote.job.follow(
          {
            jobId: id,
            ...sessionId !== undefined ? { sessionId } : {},
            ...from !== undefined ? { from } : {},
          },
          signal,
        )
      },
      // A premature end after the anchor is retryable (a Host reload closes the
      // generation); resuming from the cursor loses nothing. An end before the
      // anchor is terminal.
      ended: accepted => accepted
        ? new RemoteStreamCarrierError(`${name} ended before settlement`)
        : new Error(`${name} ended before its anchor`),
    })
    const entry: StreamEntry = {
      refs: 1,
      stopped: false,
      dispose: () => stream.dispose(),
    }
    void (async () => {
      try {
        for await (const item of stream) {
          const frame = item.value
          if (frame.type === 'opened') {
            this.model.observeOpened(id, frame)
            item.accept()
            continue
          }
          if (frame.type === 'output') {
            this.model.observeOutput(id, frame)
            continue
          }
          // Terminal status: leave the loop before the generation end is
          // classified, then close the stream for good.
          this.model.observeSettled(id)
          break
        }
      } catch (error) {
        if (!entry.stopped) this.model.observeFailed(id, error)
      } finally {
        entry.stopped = true
        void entry.dispose()
      }
    })()
    return entry
  }
}
