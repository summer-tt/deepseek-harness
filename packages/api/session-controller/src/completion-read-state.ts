/** Owner-local read position for an exact committed Session completion. */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { HistoryController } from './history/controller.ts'
import { ListenerBuffer } from './history/listener.ts'
import { isHistoryRewindMarker } from './history-version-marker.ts'
import type { SessionCompletionReadFrame, SessionCompletionReadState, SessionMarkCompletionValue } from './types.ts'

const storedCompletion = z.object({
  sessionId: z.string().min(1).max(256),
  createdAt: z.number().finite(),
  seq: z.number().int().nonnegative(),
  time: z.number().finite(),
  turn: z.number().int().nonnegative(),
  reason: z.string(),
  token: z.uuid(),
  read: z.boolean(),
})
const storedFile = z.object({ version: z.literal(1), items: z.array(storedCompletion) })
type StoredCompletion = z.infer<typeof storedCompletion>

function isCompletion(event: SessionEvent): event is SessionEvent<'turn/end'> {
  return event.type === 'turn/end' && event.data.reason.kind !== 'interrupted' && event.data.reason.kind !== 'forked'
}

function frameState(id: SessionId, completion: StoredCompletion | null): SessionCompletionReadState {
  return {
    sessionId: id,
    completedTurn: completion?.turn ?? 0,
    failed: completion?.reason === 'error',
    readTurn: completion?.read === true ? completion.turn : 0,
    manualUnread: false,
    completion: completion === null ? null : { token: completion.token, seq: completion.seq, time: completion.time },
    completionRead: completion?.read ?? false,
  }
}

/** Serves the authenticated Host owner lane, including the owner's approved Zen pairing. */
export class SessionCompletionReads extends TypertRemoteService {
  static inject = ['remoteAccess', 'sessions', 'typert']

  private readonly completions = new Map<SessionId, StoredCompletion>()
  private readonly resetDuringRestore = new Set<SessionId>()
  private readonly unverified = new Map<SessionId, StoredCompletion>()
  private readonly listeners = new Set<(id: SessionId) => void>()
  private readonly stopped = new AbortController()
  private readonly file: string | undefined
  private restored: Promise<void> | undefined
  private restoreFinished = false
  private writeTail = Promise.resolve()
  private writeQueued = false

  constructor(ctx: Context, private readonly history: HistoryController) {
    super(ctx, 'sessionCompletionReads', { namespace: 'sessionStatus' })
    const directory = ctx.get('profileContext')?.dir
    this.file = directory === undefined ? undefined : join(directory, 'session-completion-reads.json')
    ctx.on('session/created', (session) => {
      const current = this.completions.get(session.id) ?? this.unverified.get(session.id)
      if (current !== undefined && current.createdAt !== session.header.createdAt) this.set(session.id, null)
    })
    ctx.on('session/event', (session, event) => {
      if (isHistoryRewindMarker(event)) {
        this.set(session.id, null)
      } else if (isCompletion(event) && session.isOwnSeq(event.seq)) {
        this.set(session.id, {
          sessionId: session.id, createdAt: session.header.createdAt, seq: event.seq, time: event.time,
          turn: event.data.turn, reason: event.data.reason.kind, token: randomUUID(), read: false,
        })
      }
    })
    ctx.effect(() => async () => {
      this.stopped.abort()
      await this.writeTail
    }, 'session-controller.completion-reads')
  }

  /** Subscribe to current owner read state and replacements in publication order. */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): AsyncIterable<SessionCompletionReadFrame> {
    this.requireOwner('sessionStatus/follow')
    void this.restore()
    signal.throwIfAborted()
    using queue = new ListenerBuffer<SessionCompletionReadFrame>(this.ctx, signal)
    const input = queue.createInput((id: SessionId) => {
      return !this.allowed(id) ? [] : [{ type: 'changed' as const, state: frameState(id, this.completions.get(id) ?? null) }]
    })
    this.listeners.add(input.append)
    queue.own(() => { this.listeners.delete(input.append) })
    const items = [...this.completions].filter(([id]) => this.allowed(id)).map(([id, completion]) => frameState(id, completion))
    yield { type: 'baseline', items }
    yield* queue.items()
  }

  /** Mark only the exact completion still current on this Host. */
  @Remote('mark')
  async mark(sessionId: SessionId, completionToken: string, signal: AbortSignal): Promise<SessionMarkCompletionValue> {
    this.requireOwner('sessionStatus/mark')
    signal.throwIfAborted()
    if (!this.allowed(sessionId)) return { marked: false }
    const current = this.completions.get(sessionId)
    const live = this.ctx.sessions.get(sessionId)
    if (current === undefined || current.token !== completionToken
      || (live !== undefined && live.header.createdAt !== current.createdAt)) return { marked: false }
    if (current.read) return { marked: true }
    // Move behind existing durable writes. Other readers see the change only after this write
    // completes. A rewind or new completion may still arrive while storage is pending.
    const result = this.writeTail.then(async () => {
      signal.throwIfAborted()
      if (this.completions.get(sessionId) !== current || !this.allowed(sessionId)) {
        return { marked: this.completions.get(sessionId)?.token === current.token
          && this.completions.get(sessionId)?.read === true }
      }
      const read = { ...current, read: true }
      await this.persist(read)
      if (this.completions.get(sessionId) !== current) return { marked: false }
      this.completions.set(sessionId, read)
      this.broadcast(sessionId)
      return { marked: true }
    })
    this.writeTail = result.then(() => {}, () => {})
    return result
  }

  private requireOwner(action: string): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('remote-access/denied', 'Session read positions require the Host owner route.', { action, reason: 'owner-only' })
    }
  }

  private allowed(id: SessionId): boolean {
    return this.ctx.remoteAccess.allows({ kind: 'session', id })
  }

  private restore(): Promise<void> {
    return this.restored ??= this.load().finally(() => {
      this.restoreFinished = true
      this.resetDuringRestore.clear()
    })
  }

  private async load(): Promise<void> {
    if (this.file === undefined) return
    try {
      const data = storedFile.parse(JSON.parse(await readFile(this.file, 'utf8')))
      const signal = this.stopped.signal
      // Offer a baseline immediately, then validate cold entries with bounded concurrency.
      // Do not overwrite a live completion or rewind observed while cold I/O was pending.
      for (const stored of data.items) {
        const id = SessionId(stored.sessionId)
        if (!this.completions.has(id) && !this.resetDuringRestore.has(id)) this.unverified.set(id, stored)
      }
      let next = 0
      const recover = async (): Promise<void> => {
        while (!signal.aborted) {
          const stored = data.items[next++]
          if (stored === undefined) return
          const id = SessionId(stored.sessionId)
          const replaced = (): boolean => this.completions.has(id) || this.resetDuringRestore.has(id)
          if (replaced()) continue
          try {
            const present = await this.history.usingObservation({ sessionId: id, projection: false }, signal, (observation) => {
              if (observation.header.createdAt !== stored.createdAt || observation.inheritedEventCount > stored.seq) return false
              const latest = observation.events.findLast(event => isCompletion(event) || isHistoryRewindMarker(event))
              return latest !== undefined && isCompletion(latest) && latest.seq === stored.seq
                && latest.time === stored.time && latest.data.turn === stored.turn && latest.data.reason.kind === stored.reason
            })
            if (replaced()) continue
            this.unverified.delete(id)
            if (present) {
              this.completions.set(id, stored)
              this.broadcast(id)
            }
          } catch (error: unknown) {
            if (signal.aborted) return
            this.ctx.logger.warn('session-controller: could not validate a stored completion read position', error)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, data.items.length) }, () => recover()))
    } catch (error: unknown) {
      if (!this.stopped.signal.aborted && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.ctx.logger.warn('session-controller: could not restore completion read positions', error)
      }
    }
  }

  private set(id: SessionId, completion: StoredCompletion | null): void {
    if (this.stopped.signal.aborted) return
    this.unverified.delete(id)
    if (completion === null) {
      this.completions.delete(id)
      if (!this.restoreFinished) this.resetDuringRestore.add(id)
    } else this.completions.set(id, completion)
    this.broadcast(id)
    if (this.file === undefined || this.writeQueued) return
    this.writeQueued = true
    const restored = this.restore()
    this.writeTail = this.writeTail.then(async () => {
      await restored
      this.writeQueued = false
      await this.persist()
    }).catch((error: unknown) => { this.ctx.logger.warn('session-controller: could not store completion read positions', error) })
  }

  private broadcast(id: SessionId): void {
    for (const listen of this.listeners) listen(id)
  }

  private async persist(override?: StoredCompletion): Promise<void> {
    if (this.file === undefined) return
    const items = [...this.unverified.values(), ...this.completions.values()]
      .map(current => current.sessionId === override?.sessionId ? override : current)
    await writeFileAtomic(this.file, `${JSON.stringify({ version: 1, items })}\n`, { mode: 0o600, dirMode: 0o700 })
  }
}
