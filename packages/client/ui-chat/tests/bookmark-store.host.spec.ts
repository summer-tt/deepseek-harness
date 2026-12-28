/** Exercise the SQLite transaction and the Host authorization boundary. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Bookmark } from '../src/bookmark-types.ts'
import { BookmarkService } from '../src/bookmark-store/index.ts'
import { bookmarkTransaction } from '../src/bookmark-store/database.ts'
import { bookmarkKey, type BookmarkEdit } from '../src/bookmark-store/wire.ts'

function mark(letter: string, session = 'parent', seq = 21): Bookmark {
  return { letter, updatedAt: 42, position: {
    sessionId: session as SessionId, variant: 'main', key: 'assistant', seq, offset: 0, fingerprint: '1234abcd5678abcd',
  } }
}

function insert(value: Bookmark): BookmarkEdit {
  return { changes: [{ key: bookmarkKey(value), revision: 0, bookmark: value }] }
}

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'chat-bookmarks-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('private transcript bookmarks', () => {
  it('round-trips viewport fractions alongside legacy slots and rejects invalid ratios atomically', () => {
    const original = mark('a')
    bookmarkTransaction(root, insert(original))
    const at = (ratio: number) => insert({ ...original, letter: 'b', position: { ...original.position, ratio } })
    for (const fraction of [-0.1, 1.1, NaN, Infinity]) expect(() => bookmarkTransaction(root, at(fraction))).toThrow()
    bookmarkTransaction(root, at(0.43))
    const { slots, revision } = bookmarkTransaction(root).snapshot
    expect(revision).toBe(2)
    expect(slots.map(s => s.bookmark?.position.ratio)).toEqual([undefined, 0.43])
  })

  it('keeps local slots independent across sessions and a single uppercase slot across the Host', () => {
    for (const value of [mark('a'), mark('a', 'child'), mark('A')]) {
      expect(bookmarkTransaction(root, insert(value)).conflict).toBe(false)
    }
    expect(bookmarkTransaction(root, insert(mark('A', 'child'))).conflict).toBe(true)
    expect(bookmarkTransaction(root).snapshot.slots.map(row => row.key)).toEqual(['A', 'a:child', 'a:parent'])
    expect(bookmarkTransaction(join(root, 'other-owner')).snapshot.slots).toEqual([])
  })

  it('does not delete a rename source on conflict or accept an ABA recreation', () => {
    const slot = mark('A')
    bookmarkTransaction(root, insert(slot))
    const clear = { key: 'A', revision: 1, bookmark: null }
    bookmarkTransaction(root, insert(mark('B')))
    const result = bookmarkTransaction(root, { changes: [clear, ...insert(mark('B')).changes] })
    expect(result.conflict).toBe(true)
    expect(result.snapshot.slots[0]?.bookmark).toEqual(slot)
    bookmarkTransaction(root, { changes: [clear] })
    expect(bookmarkTransaction(root, insert(slot)).conflict).toBe(true)
    expect(bookmarkTransaction(root).snapshot.slots[0]).toEqual({ key: 'A', revision: 3, bookmark: null })
  })

  it('rejects malformed coordinates, unknown content fields, duplicate keys and mismatched slots', () => {
    const row = { key: 'C', revision: 0, bookmark: mark('C') }
    for (const change of [{ ...row, key: 'a' }, { ...row, bookmark: mark('C', 'session', -1) },
      { ...row, bookmark: { ...row.bookmark, transcript: 'unexpected' } }]) {
      expect(() => bookmarkTransaction(root, { changes: [change] })).toThrow('Invalid bookmark edit')
    }
    expect(() => bookmarkTransaction(root, { changes: [row, row] })).toThrow('Invalid bookmark edit')
    expect(bookmarkTransaction(root).snapshot.revision).toBe(0)
  })

  it('denies non-owner reads, writes and subscriptions inside the service', async () => {
    const ctx = new Context()
    ctx.provide('dshHomePath', () => root)
    Object.defineProperty(ctx, 'invocation', { value: { peer: { principal: { kind: 'guest' } } } })
    const service = new BookmarkService(ctx)
    expect(() => service.list()).toThrow('Private bookmarks')
    expect(() => service.edit(insert(mark('A')))).toThrow('Private bookmarks')
    await expect(service.follow(new AbortController().signal)[Symbol.asyncIterator]().next()).rejects.toThrow('Private bookmarks')
    await ctx.fiber.dispose()
  })

  it('notifies only committed edits and disposes pending stream readers', async () => {
    const ctx = new Context()
    ctx.provide('dshHomePath', () => root)
    const service = new BookmarkService(ctx)
    const abort = new AbortController()
    const stream = service.follow(abort.signal)[Symbol.asyncIterator]()
    expect((await stream.next()).value).toBe(0)
    service.edit(insert(mark('A')))
    expect((await stream.next()).value).toBe(1)
    const pending = stream.next()
    expect(service.edit(insert(mark('A'))).conflict).toBe(true)
    abort.abort()
    expect((await pending).done).toBe(true)
    await ctx.fiber.dispose()
  })

  // Exact replica of the pre-excerpt strictObject schema used by older DSH builds.
  const legacySchema = z.strictObject({
    letter: z.string().regex(/^[a-zA-Z]$/), updatedAt: z.number(),
    note: z.string().max(1024).optional(),
    position: z.strictObject({
      sessionId: z.string(), variant: z.enum(['main', 'embedded']), ownerId: z.string().optional(),
      seq: z.number(), turnSeq: z.number().optional(), key: z.string(), part: z.string().optional(), offset: z.number(),
      ratio: z.number().min(0).max(1).optional(), fingerprint: z.string(), pending: z.boolean().optional(),
      disclosures: z.array(z.string()).max(64).optional(),
    }),
  })
  const openRaw = () => new DatabaseSync(join(root, 'bookmarks.sqlite'))

  it('persists excerpts in a side table without breaking legacy strict payloads, conflicts, or undo', () => {
    const emoji = '😀'.repeat(120) + 'end'
    const first = bookmarkTransaction(root, insert({ ...mark('a'), excerpt: emoji }))
    expect(first.conflict).toBe(false)
    expect(first.snapshot.slots[0]?.bookmark?.excerpt).toBe(emoji)

    const raw = openRaw()
    try {
      const rows = raw.prepare('SELECT slot, revision, payload FROM bookmarks ORDER BY slot').all()
      expect(rows).toHaveLength(1)
      const parsed = JSON.parse(String(rows[0]?.payload)) as Record<string, unknown>
      expect('excerpt' in parsed).toBe(false)
      expect(legacySchema.safeParse(parsed).success).toBe(true)
    } finally { raw.close() }

    // Simulate an older binary writing the same file: it only knows `bookmarks`, so revision advances without side rows.
    const legacy = openRaw()
    try {
      legacy.exec('BEGIN IMMEDIATE')
      const updated = legacy.prepare("UPDATE bookmarks SET revision = revision + 1 WHERE slot = 'a:parent'").run()
      expect(Number(updated.changes)).toBe(1)
      legacy.exec('COMMIT')
    } finally { legacy.close() }
    // Our next transaction also prunes stale side rows left by an older writer, and never returns a mismatched revision.
    const afterLegacy = bookmarkTransaction(root)
    expect(afterLegacy.snapshot.slots[0]?.bookmark?.excerpt).toBeUndefined()

    const withB = bookmarkTransaction(root, insert({ ...mark('B'), excerpt: 'other' }))
    expect(withB.conflict).toBe(false)
    const revision = withB.snapshot.slots.find(s => s.key === 'a:parent')!.revision
    const withNew = bookmarkTransaction(root, {
      changes: [{ key: 'a:parent', revision, bookmark: { ...mark('a'), excerpt: 'must-roll-back' } },
        { key: 'B', revision: 0, bookmark: { ...mark('B'), excerpt: 'stale' } }],
    })
    expect(withNew.conflict).toBe(true)
    expect(withNew.snapshot.slots.find(s => s.key === 'a:parent')?.bookmark?.excerpt).toBeUndefined()
    expect(withNew.snapshot.slots.find(s => s.key === 'B')?.bookmark?.excerpt).toBe('other')

    const again = bookmarkTransaction(root)
    const currentRev = again.snapshot.slots.find(s => s.key === 'a:parent')!.revision
    bookmarkTransaction(root, {
      changes: [{ key: 'a:parent', revision: currentRev, bookmark: { ...mark('a'), excerpt: 'kept', note: 'n' } }],
    })
    const renamed = bookmarkTransaction(root).snapshot.slots.find(s => s.key === 'a:parent')!.bookmark!
    expect(renamed.excerpt).toBe('kept')
    // A clear followed by a recreate at an earlier revision cannot resurrect the old excerpt (ABA protection).
    const rev1 = bookmarkTransaction(root).snapshot.slots.find(s => s.key === 'a:parent')!.revision
    bookmarkTransaction(root, { changes: [{ key: 'a:parent', revision: rev1, bookmark: null }] })
    const vacant = bookmarkTransaction(root).snapshot.slots.find(s => s.key === 'a:parent')!
    expect(vacant.bookmark).toBeNull()
    // Stale revision 0 recreate is rejected (no ABA); a valid recreate at the tombstone revision starts clean.
    expect(bookmarkTransaction(root, insert({ ...mark('a'), excerpt: 'stale' })).conflict).toBe(true)
    bookmarkTransaction(root, { changes: [{ key: 'a:parent', revision: vacant.revision, bookmark: { ...mark('a'), excerpt: 'second life' } }] })
    expect(bookmarkTransaction(root).snapshot.slots.find(s => s.key === 'a:parent')?.bookmark?.excerpt).toBe('second life')
  })

  it('never surfaces an excerpt whose side-table revision disagrees with the slot, and rejects >200 code points', () => {
    bookmarkTransaction(root, insert({ ...mark('a'), excerpt: '😀'.repeat(200) }))
    expect(() => bookmarkTransaction(root, insert({ ...mark('a'), excerpt: '😀'.repeat(201) }))).toThrow('Invalid bookmark edit')
    expect(() => bookmarkTransaction(root, insert({ ...mark('b'), excerpt: '😀'.repeat(201) }))).toThrow('Invalid bookmark edit')
    bookmarkTransaction(root, insert(mark('b')))
    const raw = openRaw()
    try {
      raw.prepare('UPDATE bookmark_excerpts SET revision = revision - 1 WHERE slot = ?').run('a:parent')
      raw.prepare('UPDATE bookmark_excerpts SET revision = 999 WHERE slot = ?').run('b:parent')
    } finally { raw.close() }
    expect(bookmarkTransaction(root).snapshot.slots.every(s => s.bookmark?.excerpt === undefined)).toBe(true)
    // Any subsequent successful write prunes the orphaned/mismatched side rows.
    const rev = bookmarkTransaction(root).snapshot.slots.find(s => s.key === 'b:parent')!.revision
    bookmarkTransaction(root, { changes: [{ key: 'b:parent', revision: rev, bookmark: { ...mark('b'), note: 'plain' } }] })
    const rawAfter = openRaw()
    try {
      expect(rawAfter.prepare('SELECT COUNT(*) AS count FROM bookmark_excerpts').get()).toEqual({ count: 0 })
    } finally { rawAfter.close() }
  })

  it('serializes two Host windows on one SQLite file so a losing excerpt write cannot overwrite a winner', () => {
    bookmarkTransaction(root, insert({ ...mark('a'), excerpt: 'initial' }))
    const slotA = bookmarkTransaction(root).snapshot.slots.find(s => s.key === 'a:parent')!
    // Two windows both read revision slotA.revision and both try to claim slot 'a' with different excerpts.
    const w1 = bookmarkTransaction(root, {
      changes: [{ key: 'a:parent', revision: slotA.revision, bookmark: { ...mark('a'), excerpt: 'window-1' } }],
    })
    const w2 = bookmarkTransaction(root, {
      changes: [{ key: 'a:parent', revision: slotA.revision, bookmark: { ...mark('a'), excerpt: 'window-2' } }],
    })
    expect(w1.conflict).toBe(false)
    expect(w2.conflict).toBe(true)
    expect(w2.snapshot.slots.find(s => s.key === 'a:parent')?.bookmark?.excerpt).toBe('window-1')

    // Undoing back to the pre-edit bookmark restores its original excerpt through the ordinary apply path.
    const currentRev = w1.snapshot.slots.find(s => s.key === 'a:parent')!.revision
    bookmarkTransaction(root, {
      changes: [{ key: 'a:parent', revision: currentRev, bookmark: slotA.bookmark }],
    })
    expect(bookmarkTransaction(root).snapshot.slots.find(s => s.key === 'a:parent')?.bookmark?.excerpt).toBe('initial')
  })

})
