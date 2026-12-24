/** Stream ownership for overlapping session and batch roster viewers. */

import { RemoteStreamCarrierError, type ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { JobListFrame } from '../types.ts'
import { sleep } from '../wake.ts'
import type { ClientJobsModel } from './model.ts'

/** Gateway operations for streaming job rosters for one Session or a batch of Sessions. */
export type JobsRemote = Pick<ClientRemote, '$stream' | 'job'>

interface Watch {
  readonly ids: readonly SessionId[]
  readonly batch: boolean
  refs: number
}

interface ActiveRoster extends Pick<Watch, 'ids' | 'batch'> {
  readonly lifetime: AbortController
  done?: Promise<void>
}

function keyOf(ids: readonly SessionId[], batch: boolean): string {
  return JSON.stringify([batch, ...ids.toSorted()])
}

/** A given session has exactly one active writer, even during a tree change. */
export class JobRosters {
  private readonly watches = new Map<string, Watch>()
  private readonly active = new Map<string, ActiveRoster>()
  private readonly pending = new Set<Promise<void>>()
  private disposed = false

  constructor(private readonly remote: JobsRemote, private readonly model: ClientJobsModel) {}

  /**
   * Acquire a shared stream, keeping the caller's order on the wire.
   * @param sessions - sessions on one Host.
   * @param batch - select the batch endpoint even for a one-session tree.
   * @returns idempotent release of this reference.
   */
  watch(sessions: readonly SessionId[], batch: boolean): () => void {
    const ids = [...new Set(sessions)]
    if (ids.length === 0 || this.disposed) return () => {}
    if (ids.length > 4096) throw new RangeError('A job roster accepts at most 4096 sessions')
    const key = keyOf(ids, batch)
    const watch = this.watches.get(key) ?? { ids, batch, refs: 0 }
    this.watches.set(key, watch)
    watch.refs++
    const prior = this.active.get(key)
    if (prior?.lifetime.signal.aborted) this.active.delete(key)
    if (watch.refs === 1 || !this.active.has(key)) this.reconcile()
    let held = true
    return () => {
      if (!held || this.disposed) return
      held = false
      if (--watch.refs > 0) return
      this.watches.delete(key)
      this.reconcile()
    }
  }

  /** Stop all subscriptions and wait for pending generation disposals. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.watches.clear()
    this.reconcile()
    await Promise.allSettled(this.pending)
  }

  private reconcile(): void {
    // A newly opened tree takes precedence over a previous, partially
    // overlapping tree. Single viewers automatically resume when uncovered.
    const covered = new Set<SessionId>()
    const wanted = new Map<string, Pick<Watch, 'ids' | 'batch'>>()
    const watches = [...this.watches].reverse()
    for (const batch of [true, false]) {
      for (const [key, watch] of watches) {
        if (watch.batch !== batch) continue
        const ids = watch.ids.filter(id => !covered.has(id))
        if (!ids.length) continue
        for (const id of ids) covered.add(id)
        wanted.set(ids.length === watch.ids.length ? key : keyOf(ids, batch), { ids, batch })
      }
    }
    const dropped: SessionId[] = []
    const retiring = new Map<SessionId, Promise<void>>()
    for (const [key, entry] of this.active) {
      if (wanted.has(key)) continue
      entry.lifetime.abort()
      this.active.delete(key)
      for (const id of entry.ids) {
        if (!covered.has(id)) dropped.push(id)
        else if (entry.batch && entry.done) retiring.set(id, entry.done)
      }
    }
    for (const [key, { ids, batch }] of wanted) {
      if (this.active.has(key)) continue
      const entry: ActiveRoster = { ids, batch, lifetime: new AbortController() }
      this.active.set(key, entry)
      const prior = !batch && ids[0] !== undefined ? retiring.get(ids[0]) : undefined
      const done = this.run(entry, prior)
      entry.done = done
      this.pending.add(done)
      void done.finally(() => {
        entry.lifetime.abort()
        this.pending.delete(done)
      })
    }
    if (dropped.length) this.model.rowsDropped(dropped)
  }

  private async run(entry: ActiveRoster, prior?: Promise<void>): Promise<void> {
    const { ids, batch, lifetime: { signal } } = entry
    const sessionId = ids[0]
    if (sessionId === undefined) return
    const name = batch ? 'job batch rows' : `job rows ${String(sessionId)}`
    let failures = 0
    const stopped = (): boolean => signal.aborted
    // Restore a single viewer only after its previous batch has closed. A
    // replacement tree may already cover the viewer again at that point.
    if (prior) {
      this.model.rowsDropped(ids, 'loading')
      await prior
    }
    while (!stopped()) {
      this.model.rowsDropped(ids, 'loading')
      if (stopped()) return
      try {
        const stream = this.remote.$stream<JobListFrame>({
          name,
          open: generation => batch
            ? this.remote.job.listMany({ sessionIds: ids }, generation)
            : this.remote.job.list({ sessionId }, generation),
          ended: accepted => accepted
            ? new RemoteStreamCarrierError(`${name} ended before release`)
            : new Error(`${name} ended before its first frame`),
          carrierFailed: () => {
            if (!signal.aborted) this.model.rowsDropped(ids, 'loading')
          },
        })
        let closing: Promise<void> | undefined
        const stop = (): void => { closing = stream.dispose() }
        signal.addEventListener('abort', stop, { once: true })
        try {
          for await (const item of stream) {
            if (stopped()) return
            if (item.signal.aborted) continue
            this.model.rowsReplaced(ids, item.value.jobs)
            item.accept()
            failures = 0
          }
        } finally {
          signal.removeEventListener('abort', stop)
          await (closing ?? stream.dispose())
        }
        if (!signal.aborted) this.model.rowsDropped(ids, 'error')
        return
      } catch (error) {
        if (signal.aborted) return
        const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
        // A pre-batch Zen client rejects an unknown virtual stream locally.
        if (batch && (code === 'gateway/method-not-found' || code === 'remote-unsupported')) {
          this.model.rowsDropped(ids, 'unsupported')
          return
        }
        this.model.rowsDropped(ids, 'error')
        if (code !== 'too-many-streams' && code !== 'remote-offline' && code !== 'offline' && code !== 'server-restart') return
        // A rejection belongs to this roster only. Keep the same endpoint,
        // with independent jitter across windows and a 30-second ceiling.
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5))
        await sleep(Math.floor(delay * (0.75 + Math.random() * 0.25)), signal)
      }
    }
  }
}
