/** Exercise the browser mirror against an in-memory Remote and controllable change stream. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Bookmark } from '../src/bookmark-types.ts'
import type { BookmarkEdit, BookmarkSlot } from '../src/bookmark-store/wire.ts'
import { createBookmarkRepository } from '../src/client/bookmarks/repository.ts'

function mark(letter: string, session = 'parent'): Bookmark {
  return { letter, updatedAt: 42, position: {
    sessionId: session as SessionId, variant: 'main', key: 'assistant', seq: 21, offset: 0, fingerprint: '1234abcd5678abcd',
  } }
}

function mirror() {
  const ctx = new Context()
  const generation = { id: 1 }
  const controller = new AbortController()
  const updates = vi.fn()
  const slots = new Map<string, BookmarkSlot>()
  let revision = 0
  const snapshot = () => ({ revision, slots: [...slots.keys()].sort().map(key => slots.get(key)!) })
  const remote = {
    bookmarks: {
      list: async () => ({ ok: true, value: snapshot() }),
      edit: async ({ changes }: BookmarkEdit) => {
        const conflict = changes.some(item => (slots.get(item.key)?.revision ?? 0) !== item.revision)
        if (!conflict) {
          revision++
          for (const item of changes) slots.set(item.key, { ...item, revision })
        }
        return { ok: true, value: { conflict, snapshot: snapshot() } }
      },
    },
    $stream: () => ({
      async *[Symbol.asyncIterator]() {
        while (!controller.signal.aborted) {
          const value = await new Promise<number>((resolve) => { updates.mockImplementation(resolve) })
          yield { value, signal: controller.signal, accept: () => {} }
        }
      },
      dispose: () => { controller.abort(); updates(0) },
    }),
  }
  ctx.provide('connection', { generation: { getSnapshot: () => generation, subscribe: () => () => {} } })
  ctx.provide('remote', remote)
  const repo = createBookmarkRepository(ctx)
  ctx.effect(() => () => repo.dispose())
  return { repo, updates, remote, ctx }
}

describe('bookmark repository', () => {
  it('drops a delayed write response after a newer authorization denial clears the catalog', async () => {
    const { repo, remote, ctx } = mirror()
    try {
      await repo.refresh()
      const pending = Promise.withResolvers<boolean>()
      const original = remote.bookmarks.edit
      remote.bookmarks.edit = async (changes) => {
        const result = await original(changes)
        await pending.promise
        return result
      }
      const write = repo.apply([{ before: null, after: mark('C') }])
      Object.assign(remote.bookmarks, { list: async () => ({ ok: false, error: { code: 'remote-access/denied' } }) })
      await repo.refresh()
      pending.resolve(true)
      await expect(write).rejects.toThrow('unavailable')
      expect(repo.getError()).toBe('denied')
      expect(repo.getSnapshot()).toEqual([])
      expect(repo.canUndo()).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('supports split rename, undo and conflicting edits from another window', async () => {
    const { repo, updates, remote, ctx } = mirror()
    try {
      await repo.refresh()
      await repo.apply([{ before: null, after: mark('a') }, { before: null, after: mark('B') }])
      const [global, local] = repo.getSnapshot()
      await repo.apply([{ before: local!, after: null }, { before: global!, after: mark('B', 'child') }])
      expect(repo.getSnapshot()).toEqual([mark('B', 'child')])
      await repo.undo()
      expect(repo.getSnapshot()).toEqual([mark('B'), mark('a')])
      await repo.apply([{ before: repo.getSnapshot()[0]!, after: null }])
      await remote.bookmarks.edit({ changes: [{ key: 'B', revision: 4, bookmark: mark('B', 'other') }] })
      updates(5)
      await vi.waitFor(() => { expect(repo.getSnapshot()[0]).toEqual(mark('B', 'other')) })
      await expect(repo.undo()).rejects.toThrow('conflict')
      expect(repo.getSnapshot()[0]).toEqual(mark('B', 'other'))
      await expect(repo.apply([{ before: global!, after: null }])).rejects.toThrow('conflict')
    } finally { await ctx.fiber.dispose() }
  })
})
