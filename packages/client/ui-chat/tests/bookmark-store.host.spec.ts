/** Exercise the SQLite transaction and the Host authorization boundary. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

})
