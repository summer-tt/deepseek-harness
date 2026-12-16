/** Profile-local reading records. Session history verifies a receipt but never supplies a read decision. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { SessionEvent, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import { isCompletion, isRewind, type SessionReadRecord } from './spec.ts'

const reminder = z.object({
  sessionId: z.string().min(1).transform(value => value as SessionId),
  createdAt: z.number(),
  manualUnread: z.boolean().default(false),
  requiresToken: z.boolean().default(false),
})
// Keep the version-1 receipts readable. Reminders without a turn have their own list.
const receipt = reminder.extend({
  seq: z.int().nonnegative(), time: z.number(), turn: z.int().nonnegative(), reason: z.string(),
  token: z.uuid(), read: z.boolean(), readTurn: z.int().nonnegative().optional(),
})
const stored = z.object({ version: z.literal(1), items: z.array(receipt), reminders: z.array(reminder).default([]) })

type Completion = NonNullable<SessionReadRecord['completion']>

function matches(events: readonly SessionEvent[], completion: Completion): boolean {
  const latest = events.findLast(event => isCompletion(event) || isRewind(event))
  return latest !== undefined && isCompletion(latest) && latest.seq === completion.seq && latest.time === completion.time
    && latest.data.turn === completion.turn && latest.data.reason.kind === completion.reason
}

async function verify(ctx: Context, record: SessionReadRecord, signal: AbortSignal): Promise<boolean> {
  const { sessionId, createdAt, completion } = record
  const session = ctx.sessions.get(sessionId)
  if (session !== undefined) {
    if (session.header.createdAt !== createdAt) return false
    if (completion === undefined) return true
    if (completion.seq < session.inheritedEventCount || completion.seq >= session.seq) return false
    return matches(await session.readEvents(completion.seq as SessionLogOffset), completion)
  }
  if (completion === undefined) return (await ctx.sessionPersistence.stat(sessionId, { signal }))?.header.createdAt === createdAt
  await using handle = await ctx.sessionPersistence.open(sessionId, 'read', { signal })
  if (handle.header.createdAt !== createdAt || completion.seq < handle.inheritedEventCount) return false
  return matches((await handle.read(completion.seq, undefined, { signal })).events, completion)
}

/** Serializes atomic file updates while preserving receipts whose history could not be read. */
export class ReadingStorage {
  private readonly file: string | undefined
  private readonly pending = new Map<SessionId, SessionReadRecord>()
  private readonly stopped = new AbortController()
  private restoring: Promise<void> | undefined
  private failed: Error | undefined
  private tail = Promise.resolve()
  private queued = false

  /**
   * @param ctx - Host services for profile storage and Session verification.
   * @param records - confirmed records owned by the Host service.
   * @param publish - notify followers when verification accepts a stored record.
   */
  constructor(private readonly ctx: Context, private readonly records: Map<SessionId, SessionReadRecord>,
    private readonly publish: (record: SessionReadRecord) => void) {
    const directory = ctx.get('profileContext')?.dir
    if (directory !== undefined) this.file = join(directory, 'session-completion-reads.json')
  }

  /** Start once, allowing the stream to deliver its initial baseline before cold reads finish. */
  restore(): void {
    if (this.file === undefined) return
    this.restoring ??= this.load(this.file).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return
      this.failed = new RemoteError('session-status/unavailable',
        'Reading records could not be loaded. Check profile storage and reload the service before marking.', {}, { cause: error })
      this.ctx.logger.warn(this.failed.message, error)
    })
  }

  private async load(file: string): Promise<void> {
    const data = stored.parse(JSON.parse(await readFile(file, 'utf8')))
    for (const { seq, time, token, reason, turn, read, readTurn, ...base } of data.items) {
      const position = read ? turn : Math.min(readTurn ?? 0, Math.max(0, turn - 1))
      this.pending.set(base.sessionId, { ...base, readTurn: position, completion: { seq, time, token, reason, turn } })
    }
    for (const base of data.reminders) this.pending.set(base.sessionId, { ...base, readTurn: 0 })
    const candidates = this.pending.values()
    const signal = this.stopped.signal
    const recover = async (): Promise<void> => {
      for (const record of candidates) {
        if (this.stopped.signal.aborted) return
        const id = record.sessionId
        if (this.records.has(id)) continue
        try {
          const valid = await verify(this.ctx, record, signal)
          if (signal.aborted) return
          this.pending.delete(id)
          const live = this.ctx.sessions.get(id)
          if (this.retainLive(record) || !valid || (live && live.header.createdAt !== record.createdAt)) continue
          this.records.set(id, record)
          this.publish(record)
        } catch (error) {
          if (signal.aborted) return
          if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') this.pending.delete(id)
          else this.ctx.logger.warn('session-status: cannot verify a reading record. Keeping it offline until reload.', error)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, this.pending.size) }, recover))
    // A turn may have finished before its verification started, even before the first window connected.
    for (const record of this.pending.values()) {
      if (this.retainLive(record)) this.pending.delete(record.sessionId)
    }
  }

  /** A live turn supersedes a stored receipt, but manual reminders belong to the entire Session lifetime. */
  private retainLive(stored: SessionReadRecord): boolean {
    const current = this.records.get(stored.sessionId)
    if (!current) return false
    if (current.createdAt !== stored.createdAt) return true
    const manualUnread = current.manualUnread || stored.manualUnread
    const requiresToken = current.requiresToken || stored.requiresToken
      || (stored.completion !== undefined && current.completion !== undefined && stored.completion.turn >= current.completion.turn)
    if (manualUnread !== current.manualUnread || requiresToken !== current.requiresToken) {
      const next = { ...current, manualUnread, requiresToken }
      this.records.set(next.sessionId, next)
      this.publish(next)
    }
    return true
  }

  /** Coalesce bursts of live events without blocking Session publication. */
  changed(): void {
    if (this.file === undefined || this.queued) return
    this.queued = true
    this.restore()
    this.tail = this.tail.then(async () => {
      await this.restoring
      this.queued = false
      await this.persist()
    }).catch((error: unknown) => {
      this.ctx.logger.warn('session-status: reading changes are in memory only. Check profile storage.', error)
    })
  }

  /**
   * Commit one Client action in Host order. A failed write leaves the previous reminder visible.
   * @param update - recheck access and select the next record after previous marks have settled.
   * @returns resolves after storage and publication. A superseding live event wins during I/O.
   */
  async mark(update: () => SessionReadRecord | undefined): Promise<void> {
    this.restore()
    const write = this.tail.then(async () => {
      await this.restoring
      const record = update()
      if (record === undefined) return
      const id = record.sessionId
      const previous = this.records.get(id)
      await this.persist(record)
      if (this.stopped.signal.aborted) return
      if (this.records.get(id) !== previous && this.retainLive(record)) return
      this.pending.delete(id)
      this.records.set(id, record)
      this.publish(record)
    })
    this.tail = write.catch(() => { /* The caller receives the failure and later marks can proceed. */ })
    return write
  }

  /** Stop validation and finish queued writes before the service releases its records. */
  async close(): Promise<void> {
    this.stopped.abort()
    await this.restoring
    await this.tail
  }

  private async persist(override?: SessionReadRecord): Promise<void> {
    if (this.file === undefined) return
    if (this.failed !== undefined) throw this.failed
    const all = new Map([...this.pending, ...this.records])
    if (override !== undefined) all.set(override.sessionId, override)
    const items = []
    const reminders = []
    for (const { completion, readTurn, ...base } of all.values()) {
      if (completion !== undefined) items.push({ ...base, ...completion, read: readTurn === completion.turn, readTurn })
      else if (base.manualUnread || base.requiresToken) reminders.push(base)
    }
    await writeFileAtomic(this.file, `${JSON.stringify({ version: 1, items, reminders })}\n`, { mode: 0o600, dirMode: 0o700 })
  }
}
