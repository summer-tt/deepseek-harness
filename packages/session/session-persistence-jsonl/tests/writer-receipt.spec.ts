/**
 * Writer-lifetime append receipts: synthetic fixtures proving a receipt exists
 * only for the exact event bytes a successful storage write persisted through
 * one writer, and never for a failed, replaced, evicted, or unbound one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Session, type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { meta } from '../../session-persistence/tests/contract.ts'
import * as win32 from '../src/win32.ts'
import { encodeEventRecord, logPath, sessionDir } from '../src/format.ts'
import type { JsonlSessionHandle } from '../src/storage.ts'
import type { WriterReceiptBinding } from '../src/writer-receipt.ts'

/**
 * Gate on one physical publication point. A matching `FileHandle.sync` either
 * holds until the test releases it or fails outright, so a test can observe
 * exactly what is visible while a write is unfinished.
 */
const writeGate = vi.hoisted(() => ({
  /** Absolute path whose sync this gate acts on. */
  path: undefined as string | undefined,
  /** 'hold' pauses until release; 'fail' rejects the sync. */
  mode: undefined as 'hold' | 'fail' | undefined,
  /** Matching syncs still to affect; decremented on entry. */
  armed: 0,
  /** Fires once a gated sync is entered. */
  entered: undefined as (() => void) | undefined,
  /** Resolves when the test releases a held sync. */
  resume: undefined as Promise<void> | undefined,
  /** Resolves when a gated sync leaves. */
  finished: undefined as Promise<void> | undefined,
  /** Completes {@link writeGate.finished}. */
  complete: undefined as (() => void) | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const actualOpen = actual.open
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const handle = await actualOpen(...args)
      if (writeGate.path !== String(args[0]) || writeGate.armed === 0) return handle
      const proto = Object.getPrototypeOf(handle) as { sync: () => Promise<void> }
      const realSync = proto.sync
      // Patch this descriptor only, so unrelated handles keep the real sync.
      Object.defineProperty(handle, 'sync', {
        configurable: true,
        value: async function (this: unknown): Promise<void> {
          if (writeGate.armed === 0) {
            await realSync.call(this)
            return
          }
          writeGate.armed -= 1
          writeGate.entered?.()
          try {
            // The mode is read again after the hold, so a test can release a
            // held sync as a failure instead of a success.
            if (writeGate.mode === 'hold' && writeGate.resume !== undefined) await writeGate.resume
            if (writeGate.mode === 'fail') throw new Error('simulated storage fsync failure')
            await realSync.call(this)
          } finally {
            writeGate.complete?.()
          }
        },
      })
      return handle
    }),
  }
})

const CWD = '/work'
const dirs: string[] = []

afterEach(async () => {
  writeGate.path = undefined
  writeGate.mode = undefined
  writeGate.armed = 0
  writeGate.entered = undefined
  writeGate.resume = undefined
  writeGate.finished = undefined
  writeGate.complete = undefined
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** Fresh isolated persistence root. */
async function freshRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-writer-receipt-'))
  dirs.push(dir)
  return dir
}

/** Arm the gate for `count` matching syncs on `path`. */
function armGate(path: string, mode: 'hold' | 'fail', count = 1): void {
  writeGate.path = path
  writeGate.mode = mode
  writeGate.armed = count
}

/** Install hold state and return the controls a test drives. */
function holdNext(): { readonly entered: Promise<void>; readonly release: () => void; readonly finished: Promise<void> } {
  const entered = Promise.withResolvers<undefined>()
  const resume = Promise.withResolvers<undefined>()
  const finished = Promise.withResolvers<undefined>()
  writeGate.entered = () => { entered.resolve(undefined) }
  writeGate.resume = resume.promise
  writeGate.complete = () => { finished.resolve(undefined) }
  return {
    entered: entered.promise,
    release: () => { resume.resolve(undefined) },
    finished: finished.promise,
  }
}

/**
 * One valid lifecycle batch: `turns` complete turns from `firstTurn`, with
 * each turn contributing a `turn/start` and `turn/end` pair, so every stored
 * log this fixture produces passes the reader's relationship validation.
 * @param firstSeq - seq of the batch's first event.
 * @param firstTurn - turn number the batch opens with.
 * @param turns - number of complete turns to emit.
 * @returns the contiguous batch, two events per turn.
 */
function turnsFrom(firstSeq: number, firstTurn: number, turns: number): SessionEvent[] {
  const events: SessionEvent[] = []
  for (let index = 0; index < turns; index += 1) {
    const turn = firstTurn + index
    const seq = firstSeq + index * 2
    events.push(
      { type: 'turn/start', seq: SessionSeq(seq), time: seq, data: { turn } },
      { type: 'turn/end', seq: SessionSeq(seq + 1), time: seq + 1, data: { turn, reason: { kind: 'completed' } } },
    )
  }
  return events
}

/** Bind each event of `events` to `handle` before appending it. */
function bindAll(handle: JsonlSessionHandle, events: readonly SessionEvent[]): readonly WriterReceiptBinding[] {
  return events.map((event) => {
    const binding = Object.freeze({ seq: event.seq, digest: encodeEventRecord(event).digest })
    handle.expectWriterReceipt(binding)
    return binding
  })
}

/** Whether every binding has a retained receipt on this writer. */
function allProven(handle: JsonlSessionHandle, bindings: readonly WriterReceiptBinding[]): boolean {
  return bindings.every(binding => handle.hasWriterReceipt(binding))
}

/** Mount the backend over `rootDir`. */
async function mount(rootDir: string, compression: 'none' | 'zstd' = 'none'): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: rootDir, compression })
  return ctx
}

describe('JSONL writer append receipts', () => {
  let root: string
  let ctx: Context
  beforeEach(async () => { ctx = await mount(root = await freshRoot()) })
  afterEach(async () => { await ctx.fiber.dispose() })

  it('binds the live writer to the exact immutable event returned by a Session append', async () => {
    await ctx.plugin(MemorySessionDataService)
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-receipt'), meta: { cwd: CWD } })
    const persistence = ctx.sessionPersistence as typeof ctx.sessionPersistence & {
      appendWithReceipt(session: Session, append: () => SessionEvent): Promise<boolean>
    }
    const append = () => session.append('turn/start', { turn: 1 })
    const unowned = vi.fn(append)
    await expect(persistence.appendWithReceipt(session, unowned)).resolves.toBe(false)
    expect(unowned).not.toHaveBeenCalled()
    await using writer = await persistence.create(session.header)
    let appended: SessionEvent | undefined
    const proven = await persistence.appendWithReceipt(session, () => {
      appended = append()
      return appended
    })
    await persistence.flush()
    expect((await writer.read()).events).toEqual([appended])
    expect(proven).toBe(true)
    const closing = writer.close()
    await expect(persistence.appendWithReceipt(session, unowned)).resolves.toBe(false)
    expect(unowned).not.toHaveBeenCalled()
    await closing
  })

  it('materialized write proves nothing while its sync is held and everything once it resolves', async () => {
    const header = meta('receipt-materialized', CWD)
    const seed = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    await seed.append(turnsFrom(0, 1, 1))
    await seed.close()

    const writer = await ctx.sessionPersistence.open(header.id, 'write') as JsonlSessionHandle
    try {
      const events = turnsFrom(2, 2, 2)
      const bindings = bindAll(writer, events)
      const hold = holdNext()
      armGate(logPath(root, CWD, header.id, 'none'), 'hold')

      const appending = writer.append(events)
      try {
        await Promise.race([hold.entered, appending])
        expect(allProven(writer, bindings)).toBe(false)
      } finally {
        hold.release()
      }
      await appending
      await hold.finished
      expect(allProven(writer, bindings)).toBe(true)
    } finally {
      await writer.close()
    }
  })

  it('first write proves only after the materialization publishes, not when its temp bytes are synced', async () => {
    const header = meta('receipt-first-write', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 2)
      const bindings = bindAll(creator, events)
      // After the temporary file syncs, publication still needs either a
      // write-through rename on Windows or a directory sync on POSIX.
      const hold = holdNext()
      const publish = win32.publishNewFileWin32
      if (process.platform === 'win32') {
        vi.spyOn(win32, 'publishNewFileWin32').mockImplementation(async (from, to) => {
          if (to !== logPath(root, CWD, header.id, 'none')) return publish(from, to)
          writeGate.entered?.()
          await writeGate.resume
          await publish(from, to)
          writeGate.complete?.()
        })
      } else {
        armGate(sessionDir(root, CWD, header.id), 'hold')
      }
      try {
        const appending = creator.append(events)
        try {
          await Promise.race([hold.entered, appending])
          expect(allProven(creator, bindings)).toBe(false)
        } finally {
          hold.release()
        }
        await appending
        await hold.finished
      } finally {
        if (process.platform === 'win32') vi.mocked(win32.publishNewFileWin32).mockRestore()
      }
      expect(allProven(creator, bindings)).toBe(true)
    } finally {
      await creator.close()
    }
  })

  it('a failed append proves nothing, and a later legitimate retry proves itself', async () => {
    const header = meta('receipt-failed', CWD)
    const seed = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    await seed.append(turnsFrom(0, 1, 1))
    await seed.close()

    const writer = await ctx.sessionPersistence.open(header.id, 'write') as JsonlSessionHandle
    try {
      const events = turnsFrom(2, 2, 2)
      const bindings = bindAll(writer, events)
      const path = logPath(root, CWD, header.id, 'none')
      const hold = holdNext()
      armGate(path, 'hold')
      const appending = writer.append(events)
      try {
        await Promise.race([hold.entered, appending])
        expect(allProven(writer, bindings)).toBe(false)
        writeGate.mode = 'fail'
      } finally {
        hold.release()
      }
      await expect(appending).rejects.toThrow(/simulated storage fsync failure/)
      await hold.finished
      expect(allProven(writer, bindings)).toBe(false)

      // Only the retried write publishes the receipts.
      writeGate.path = undefined
      writeGate.armed = 0
      await writer.append(events)
      expect(allProven(writer, bindings)).toBe(true)
    } finally {
      await writer.close()
    }
  })

  it('a revoked binding never becomes a receipt even though its write succeeds', async () => {
    const header = meta('receipt-revoked', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 2)
      const [first] = events
      const binding = Object.freeze({ seq: first!.seq, digest: encodeEventRecord(first!).digest })
      const token = creator.expectWriterReceipt(binding)
      expect(token).toBeDefined()
      creator.revokeWriterReceipt(token as symbol)
      await creator.append(events)
      expect(creator.hasWriterReceipt(binding)).toBe(false)
      // The event this writer did not bind is unproven for the same reason.
      expect(creator.hasWriterReceipt({ seq: events[1]!.seq, digest: encodeEventRecord(events[1]!).digest }))
        .toBe(false)
    } finally {
      await creator.close()
    }
  })

  it('a binding for a different event body at the same seq is never satisfied', async () => {
    const header = meta('receipt-digest', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 1)
      // Same position, different content: a payload the write never persisted.
      const superseded = Object.freeze({
        seq: SessionSeq(0),
        digest: encodeEventRecord({ type: 'turn/start', seq: SessionSeq(0), time: 99, data: { turn: 7 } }).digest,
      })
      creator.expectWriterReceipt(superseded)
      await creator.append(events)
      expect(creator.hasWriterReceipt(superseded)).toBe(false)
      // The genuinely written event lacks a binding, so it is unproven too:
      // no receipt is ever inferred from what the log happens to contain.
      expect(creator.hasWriterReceipt({ seq: SessionSeq(0), digest: encodeEventRecord(events[0]!).digest }))
        .toBe(false)
    } finally {
      await creator.close()
    }
  })

  it('one coalesced write proves each bound event inside it and leaves its unbound neighbours unproven', async () => {
    const header = meta('receipt-coalesced', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 3)
      // Bind only the middle pair while a single append carries all six events.
      const bound = bindAll(creator, events.slice(2, 4))
      await creator.append(events)
      expect(allProven(creator, bound)).toBe(true)
      for (const skipped of [events[0]!, events[5]!]) {
        expect(creator.hasWriterReceipt({ seq: skipped.seq, digest: encodeEventRecord(skipped).digest }))
          .toBe(false)
      }
    } finally {
      await creator.close()
    }
  })

  it('a routed live drain proves the bindings its coalesced batch carried', async () => {
    const header = meta('receipt-live-drain', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 2)
      const bindings = bindAll(creator, events)
      for (const event of events) creator.enqueueLive(event, () => {})
      await creator.drainLive()
      expect(allProven(creator, bindings)).toBe(true)
    } finally {
      await creator.close()
    }
  })

  it('a replacement writer cannot reconstruct the closed writer receipts', async () => {
    const header = meta('receipt-replaced', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    const bindings = bindAll(creator, turnsFrom(0, 1, 2))
    await creator.append(turnsFrom(0, 1, 2))
    expect(allProven(creator, bindings)).toBe(true)
    await creator.close()
    // Closing seals the book: the same handle stops reporting its receipts.
    expect(allProven(creator, bindings)).toBe(false)

    const reopened = await ctx.sessionPersistence.open(header.id, 'write') as JsonlSessionHandle
    try {
      // Reading the materialized log back does not synthesize a proof.
      await reopened.read()
      expect(allProven(reopened, bindings)).toBe(false)
      // Re-binding alone proves nothing; only a new successful write would.
      for (const binding of bindings) reopened.expectWriterReceipt(binding)
      expect(allProven(reopened, bindings)).toBe(false)
    } finally {
      await reopened.close()
    }
  })

  it('a completion that arrives after close publishes nothing', async () => {
    const header = meta('receipt-stale-completion', CWD)
    const seed = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    await seed.append(turnsFrom(0, 1, 1))
    await seed.close()

    const writer = await ctx.sessionPersistence.open(header.id, 'write') as JsonlSessionHandle
    const events = turnsFrom(2, 2, 1)
    const bindings = bindAll(writer, events)
    const hold = holdNext()
    armGate(logPath(root, CWD, header.id, 'none'), 'hold')
    const appending = writer.append(events)
    await Promise.race([hold.entered, appending])
    // Close while the write is in flight; the book seals before it resolves.
    const closing = writer.close()
    hold.release()
    await appending
    await closing
    await hold.finished
    expect(allProven(writer, bindings)).toBe(false)
  })

  it('an evicted receipt reports absence permanently and a read never restores it', async () => {
    const header = meta('receipt-evicted', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const first = turnsFrom(0, 1, 1)
      const oldest = bindAll(creator, first)[0]!
      await creator.append(first)
      expect(creator.hasWriterReceipt(oldest)).toBe(true)

      // Overflow the retained bound with later successful writes.
      for (let round = 0; round < 6; round += 1) {
        const events = turnsFrom(2 + round * 2, 2 + round, 1)
        const [binding] = bindAll(creator, events)
        await creator.append(events)
        expect(creator.hasWriterReceipt(binding!)).toBe(true)
      }
      expect(creator.hasWriterReceipt(oldest)).toBe(false)
      // A read observes retained state only; it cannot refetch the proof.
      await creator.read()
      expect(creator.hasWriterReceipt(oldest)).toBe(false)
    } finally {
      await creator.close()
    }
  })

  it('digest requests never change the bytes a write persists', async () => {
    // The same events, written once with no binding and once fully bound, must
    // reach disk byte-identically: receipts may not alter the stored log.
    const plainRoot = await freshRoot()
    const boundRoot = await freshRoot()
    const plainCtx = await mount(plainRoot)
    const boundCtx = await mount(boundRoot)
    try {
      const events = turnsFrom(0, 1, 2)
      const plainWriter = await plainCtx.sessionPersistence.create(meta('same-output', CWD)) as JsonlSessionHandle
      const boundWriter = await boundCtx.sessionPersistence.create(meta('same-output', CWD)) as JsonlSessionHandle
      await plainWriter.append(events)
      bindAll(boundWriter, events)
      await boundWriter.append(events)
      await plainWriter.close()
      await boundWriter.close()

      const read = async (rootDir: string): Promise<string> => {
        const handle = await open(logPath(rootDir, CWD, brandString<SessionId>('same-output'), 'none'), 'r')
        const text = await handle.readFile('utf8')
        await handle.close()
        return text
      }
      expect(await read(boundRoot)).toBe(await read(plainRoot))
    } finally {
      await plainCtx.fiber.dispose()
      await boundCtx.fiber.dispose()
    }
  })

  it('read-only and closed writers admit no new binding', async () => {
    const header = meta('receipt-read-only', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    await creator.append(turnsFrom(0, 1, 1))
    await creator.close()

    const reader = await ctx.sessionPersistence.open(header.id, 'read') as JsonlSessionHandle
    try {
      expect(reader.expectWriterReceipt({ seq: SessionSeq(2), digest: 'unused' })).toBeUndefined()
      expect(reader.hasWriterReceipt({ seq: SessionSeq(0), digest: 'unused' })).toBe(false)
    } finally {
      await reader.close()
    }
    // A write handle past its close start refuses too: close sealed its book.
    expect(creator.expectWriterReceipt({ seq: SessionSeq(2), digest: 'unused' })).toBeUndefined()
  })

  it('revoking an unknown token drops nothing, leaving the real binding intact', async () => {
    const header = meta('receipt-unknown-token', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 1)
      const [binding] = bindAll(creator, events)
      // A token from another book never matches this one's bindings.
      creator.revokeWriterReceipt(Symbol('unrelated-binding'))
      await creator.append(events)
      expect(creator.hasWriterReceipt(binding!)).toBe(true)
    } finally {
      await creator.close()
    }
  })

  it('bindings beyond the retention bound are dropped, and their writes prove nothing', async () => {
    const header = meta('receipt-pending-bound', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      // Bind more events than the pending bound retains, all before any write.
      const events = turnsFrom(0, 1, 6)
      const bindings = bindAll(creator, events)
      await creator.append(events)
      // The oldest bindings were evicted while pending, so they never prove;
      // the retained newer ones do.
      expect(allProven(creator, bindings)).toBe(false)
      expect(allProven(creator, bindings.slice(-4))).toBe(true)
    } finally {
      await creator.close()
    }
  })

  it('raw and zstd writes of the same events produce identical digests', async () => {
    const zstdCtx = await mount(await freshRoot(), 'zstd')
    const rawCtx = await mount(await freshRoot(), 'none')
    try {
      const events = turnsFrom(0, 1, 2)
      const expected = events.map(event => encodeEventRecord(event).digest)
      const rawWriter = await rawCtx.sessionPersistence.create(meta('same-bytes', CWD)) as JsonlSessionHandle
      const zstdWriter = await zstdCtx.sessionPersistence.create(meta('same-bytes', CWD)) as JsonlSessionHandle
      const rawBindings = bindAll(rawWriter, events)
      const zstdBindings = bindAll(zstdWriter, events)
      await rawWriter.append(events)
      await zstdWriter.append(events)
      // The digest names the pre-compression plaintext, so the two encodings
      // prove the same events.
      expect(rawBindings.map(binding => binding.digest)).toEqual(expected)
      expect(zstdBindings.map(binding => binding.digest)).toEqual(expected)
      expect(allProven(rawWriter, rawBindings)).toBe(true)
      expect(allProven(zstdWriter, zstdBindings)).toBe(true)
      await rawWriter.close()
      await zstdWriter.close()
    } finally {
      await rawCtx.fiber.dispose()
      await zstdCtx.fiber.dispose()
    }
  })

  it('identical bytes and seqs written by another session never prove this writer bindings', async () => {
    const events = turnsFrom(0, 1, 2)
    const writerA = await ctx.sessionPersistence.create(meta('receipt-scope-a', CWD)) as JsonlSessionHandle
    const writerB = await ctx.sessionPersistence.create(meta('receipt-scope-b', CWD)) as JsonlSessionHandle
    try {
      const bindingsA = bindAll(writerA, events)
      await writerA.append(events)
      await writerB.append(events)
      expect(allProven(writerA, bindingsA)).toBe(true)
      expect(allProven(writerB, bindingsA)).toBe(false)
    } finally {
      await writerA.close()
      await writerB.close()
    }
  })

  it('a flush that writes only a header proves no event', async () => {
    const header = meta('receipt-empty-flush', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const binding = Object.freeze({ seq: SessionSeq(0), digest: 'unused' })
      creator.expectWriterReceipt(binding)
      await creator.flush()
      expect(creator.hasWriterReceipt(binding)).toBe(false)
      // The header-only artifact does exist: absence is about the event, not the file.
      const handle = await open(logPath(root, CWD, header.id, 'none'), 'r')
      const text = await handle.readFile('utf8')
      await handle.close()
      expect(text.trimEnd().split('\n')).toHaveLength(1)
    } finally {
      await creator.close()
    }
  })
})

describe('JSONL writer append receipts: negative controls', () => {
  let root: string
  let ctx: Context
  beforeEach(async () => { ctx = await mount(root = await freshRoot()) })
  afterEach(async () => { await ctx.fiber.dispose() })

  it('a backend-wide flush success is not proof for an event the writer never wrote', async () => {
    const header = meta('control-unrelated-flush', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const binding = Object.freeze({
        seq: SessionSeq(0),
        digest: encodeEventRecord(turnsFrom(0, 1, 1)[0]!).digest,
      })
      creator.expectWriterReceipt(binding)
      await creator.flush()
      await ctx.sessionPersistence.flush()
      expect(creator.hasWriterReceipt(binding)).toBe(false)
    } finally {
      await creator.close()
    }
  })

  it('an in-memory copy mutated after the write is not what a receipt names', async () => {
    const header = meta('control-mutated-copy', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 1)
      const bindings = bindAll(creator, events)
      await creator.append(events)
      expect(allProven(creator, bindings)).toBe(true)
      // Replacing the caller's view of the same position with different
      // content must not satisfy the receipt the successful write published.
      const mutated: SessionEvent = { type: 'turn/start', seq: SessionSeq(0), time: 77, data: { turn: 3 } }
      expect(creator.hasWriterReceipt({ seq: mutated.seq, digest: encodeEventRecord(mutated).digest }))
        .toBe(false)
      expect(allProven(creator, bindings)).toBe(true)
    } finally {
      await creator.close()
    }
  })

  it('a binding registered after its write already completed proves nothing retroactively', async () => {
    const header = meta('control-late-binding', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 1)
      await creator.append(events)
      const late = Object.freeze({ seq: events[0]!.seq, digest: encodeEventRecord(events[0]!).digest })
      creator.expectWriterReceipt(late)
      expect(creator.hasWriterReceipt(late)).toBe(false)
    } finally {
      await creator.close()
    }
  })

  it('a binding registered after append() returned but before the write landed cannot claim it', async () => {
    // append() takes its claims synchronously, so by the time the caller's next
    // statement runs the batch is already committed to proving nothing. This is
    // the exact window the previous snapshot missed: the write had queued and
    // awaited its lease before the snapshot was taken.
    const header = meta('control-late-after-append', CWD)
    const seed = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    await seed.append(turnsFrom(0, 1, 1))
    await seed.close()

    const writer = await ctx.sessionPersistence.open(header.id, 'write') as JsonlSessionHandle
    try {
      const events = turnsFrom(2, 2, 1)
      const late = Object.freeze({ seq: events[0]!.seq, digest: encodeEventRecord(events[0]!).digest })
      // Register immediately AFTER the append call returns, with the write
      // still in flight behind the gate.
      const hold = holdNext()
      armGate(logPath(root, CWD, header.id, 'none'), 'hold')
      const appending = writer.append(events)
      writer.expectWriterReceipt(late)
      await Promise.race([hold.entered, appending])
      hold.release()
      await appending
      await hold.finished
      expect(writer.hasWriterReceipt(late)).toBe(false)
    } finally {
      await writer.close()
    }
  })

  it('a binding registered before append() is captured even though the write queues behind a lease', async () => {
    // The same window, from the other side: a registration made before the call
    // must survive queueing and the first-write lease acquisition.
    const header = meta('control-early-before-append', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 1)
      const early = Object.freeze({ seq: events[0]!.seq, digest: encodeEventRecord(events[0]!).digest })
      creator.expectWriterReceipt(early)
      // This append materializes: it awaits the cross-process lease first.
      await creator.append(events)
      expect(creator.hasWriterReceipt(early)).toBe(true)
    } finally {
      await creator.close()
    }
  })

  it('a routed event that fails validation stays in the route instead of vanishing', async () => {
    // structuredClone admits values JSON does not, so a routed event can reach
    // the buffer and still be refused when the drain snapshots it. That refusal
    // must restore the spliced events: losing them would silently drop live
    // session output, which is a worse failure than the write error itself.
    const header = meta('control-malformed-routed', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    // A Map survives structuredClone but carries non-JSON data.
    const data = { turn: 1, extra: new Map([['k', 'v']]) }
    creator.enqueueLive({ type: 'turn/start', seq: SessionSeq(0), time: 1, data }, () => {})
    try {
      // The drain refuses the batch; the routed event must remain queued.
      await expect(creator.drainLive()).rejects.toThrow(/not losslessly JSON-serializable/)
      // A second drain still sees it: the event was retained, not discarded.
      await expect(creator.drainLive()).rejects.toThrow(/not losslessly JSON-serializable/)
      // Nothing reached disk for this session.
      await expect(open(logPath(root, CWD, header.id, 'none'), 'r')).rejects.toThrow(/ENOENT/)
    } finally {
      // Closing re-drains and reports the same retained refusal; the point is
      // that the event was still there for it to report.
      await expect(creator.close()).rejects.toThrow(/not losslessly JSON-serializable/)
    }
  })

  it('a routed event buffered before a late registration is not claimed by it', async () => {
    const header = meta('control-routed-late', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 1)
      // Route the event first: it sits in the buffer with no claim.
      creator.enqueueLive(events[0]!, () => {})
      // Register afterwards, while the event still waits for its batch window.
      const late = Object.freeze({ seq: events[0]!.seq, digest: encodeEventRecord(events[0]!).digest })
      creator.expectWriterReceipt(late)
      await creator.drainLive()
      expect(creator.hasWriterReceipt(late)).toBe(false)
    } finally {
      await creator.close()
    }
  })

  it('a routed event registered before enqueueLive is claimed through its coalesced batch', async () => {
    const header = meta('control-routed-early', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 2)
      // Register first, then route: the claim rides with each buffered event.
      const early = bindAll(creator, events)
      for (const event of events) creator.enqueueLive(event, () => {})
      await creator.drainLive()
      expect(allProven(creator, early)).toBe(true)
    } finally {
      await creator.close()
    }
  })

  it('revoking a binding while its write is in flight stops the publication', async () => {
    const header = meta('receipt-revoke-while-pending', CWD)
    const seed = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    await seed.append(turnsFrom(0, 1, 1))
    await seed.close()

    const writer = await ctx.sessionPersistence.open(header.id, 'write') as JsonlSessionHandle
    try {
      const events = turnsFrom(2, 2, 1)
      const binding = Object.freeze({ seq: events[0]!.seq, digest: encodeEventRecord(events[0]!).digest })
      const token = writer.expectWriterReceipt(binding)
      const hold = holdNext()
      armGate(logPath(root, CWD, header.id, 'none'), 'hold')
      const appending = writer.append(events)
      await Promise.race([hold.entered, appending])
      // The caller withdrew the request before the write landed.
      writer.revokeWriterReceipt(token as symbol)
      hold.release()
      await appending
      await hold.finished
      expect(writer.hasWriterReceipt(binding)).toBe(false)
    } finally {
      await writer.close()
    }
  })

  it('an unbound write digests no event, so the receipt book costs an ordinary append nothing', async () => {
    const header = meta('control-unbound-cost', CWD)
    const creator = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    try {
      const events = turnsFrom(0, 1, 3)
      // No binding at all: the write must digest nothing and prove nothing.
      await creator.append(events)
      for (const event of events) {
        expect(creator.hasWriterReceipt({ seq: event.seq, digest: encodeEventRecord(event).digest }))
          .toBe(false)
      }
    } finally {
      await creator.close()
    }
  })
})
