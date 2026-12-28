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
  let generation: { id: number } | null = { id: 1 }
  const generationListeners = new Set<() => void>()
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
  const slotRevision = (key: string): number => slots.get(key)?.revision ?? 0
  ctx.provide('connection', { generation: {
    getSnapshot: () => generation,
    subscribe: (listener: () => void) => { generationListeners.add(listener); return () => { generationListeners.delete(listener) } },
  } })
  ctx.provide('remote', remote)
  const repo = createBookmarkRepository(ctx)
  ctx.effect(() => () => repo.dispose())
  const switchGeneration = (next: { id: number } | null): void => {
    generation = next
    for (const listener of [...generationListeners]) listener()
  }
  return { repo, updates, remote, ctx, switchGeneration, slotRevision }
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

  it('round-trips excerpts with bookmarks, keeps them on note edits and restores them on undo without mixing sessions', async () => {
    const { repo, ctx } = mirror()
    try {
      await repo.refresh()
      const withExcerpt = { ...mark('a'), excerpt: '200-code-point text' }
      await repo.apply([{ before: null, after: withExcerpt }, { before: null, after: mark('a', 'other') }])
      const local = repo.getSnapshot().find(m => m.position.sessionId === 'parent')!
      expect(local.excerpt).toBe('200-code-point text')
      expect(repo.getSnapshot().find(m => m.position.sessionId === 'other')?.excerpt).toBeUndefined()
      const noted = { ...local, note: 'label' }
      await repo.apply([{ before: local, after: noted }])
      expect(repo.getSnapshot().find(m => m.position.sessionId === 'parent')).toMatchObject({ note: 'label', excerpt: '200-code-point text' })
      await repo.undo()
      expect(repo.getSnapshot().find(m => m.position.sessionId === 'parent')?.note).toBeUndefined()
      expect(repo.getSnapshot().find(m => m.position.sessionId === 'parent')?.excerpt).toBe('200-code-point text')
    } finally { await ctx.fiber.dispose() }
  })

  it('fillExcerpts preserves updatedAt and user undo, refuses to compete with a pending undo, and never overwrites a user edit', async () => {
    const { repo, ctx } = mirror()
    try {
      await repo.refresh()
      await repo.apply([{ before: null, after: mark('a') }, { before: null, after: mark('b') }])
      // Consume the undo entry from the batch insert by applying a user-visible edit, then undo it.
      const first = repo.getSnapshot().find(m => m.letter === 'a')!
      await repo.apply([{ before: first, after: { ...first, note: 'user note', updatedAt: 100 } }])
      await repo.undo()
      expect(repo.canUndo()).toBe(false)
      // Now `previous` is undefined after undo; the restored slot is protected from automatic refill.
      const restored = repo.getSnapshot().find(m => m.letter === 'a')!
      expect(restored.excerpt).toBeUndefined()
      const didRefill = await repo.fillExcerpts([{ mark: restored, excerpt: 'auto' }])
      expect(didRefill).toBe(false)
      expect(repo.getSnapshot().find(m => m.letter === 'a')?.excerpt).toBeUndefined()

      // Slot 'b' was not part of undo and can still be filled without touching 'a' or updatedAt.
      const otherCandidate = repo.getSnapshot().find(m => m.letter === 'b')!
      expect(await repo.fillExcerpts([{ mark: otherCandidate, excerpt: 'b-excerpt' }])).toBe(true)
      expect(repo.getSnapshot().find(m => m.letter === 'b')).toMatchObject({ excerpt: 'b-excerpt', updatedAt: 42 })
      expect(repo.canUndo()).toBe(false)
      // A subsequent user undo (of a new user edit on 'b') stays authoritative for 'b' while 'a' is already protected.
      const otherCurrent = repo.getSnapshot().find(m => m.letter === 'b')!
      await repo.apply([{ before: otherCurrent, after: { ...otherCurrent, note: 'mine', updatedAt: 200 } }])
      expect(repo.canUndo()).toBe(true)
      expect(await repo.fillExcerpts([{ mark: restored, excerpt: 'late-auto' }])).toBe(false)
      expect(await repo.fillExcerpts([{ mark: otherCurrent, excerpt: 'late-b' }])).toBe(false)
      await repo.undo()
      expect(repo.getSnapshot().find(m => m.letter === 'b')?.note).toBeUndefined()
      expect(repo.getSnapshot().find(m => m.letter === 'b')?.excerpt).toBe('b-excerpt')
    } finally { await ctx.fiber.dispose() }
  })

  it('fillExcerpts never overwrites a concurrent user edit to the same slot or a different slot mid-flight, and does not resurrect stale positions', async () => {
    const { repo, ctx, remote } = mirror()
    try {
      await repo.refresh()
      await repo.apply([{ before: null, after: mark('a') }, { before: null, after: mark('c') }])
      const a = repo.getSnapshot().find(m => m.letter === 'a')!
      const c = repo.getSnapshot().find(m => m.letter === 'c')!
      // Queue a user edit and a background fill without awaiting between them; serialization keeps them ordered.
      const userWrite = repo.apply([{ before: a, after: { ...a, note: 'user-edited', updatedAt: 500 } }])
      const fillDuringUser = repo.fillExcerpts([{ mark: a, excerpt: 'must-not-clobber' }, { mark: c, excerpt: 'c-fill' }])
      await Promise.all([userWrite, fillDuringUser])
      expect(repo.getSnapshot().find(m => m.letter === 'a')).toMatchObject({ note: 'user-edited', updatedAt: 500 })
      expect(repo.getSnapshot().find(m => m.letter === 'a')?.excerpt).toBeUndefined()
      expect(repo.getSnapshot().find(m => m.letter === 'c')?.excerpt).toBe('c-fill')
      expect(repo.canUndo()).toBe(true)

      // A candidate read from an old position must not attach its excerpt to a bookmark since moved elsewhere.
      // Simulate an external reposition from another window (direct Remote write, bypassing local prepare).
      await remote.bookmarks.edit({ changes: [{ key: 'c:parent', revision: 3, bookmark: { ...c, position: { ...c.position, seq: 77 } } }] })
      await repo.refresh()
      const currentC = repo.getSnapshot().find(m => m.letter === 'c')!
      expect(currentC.position.seq).toBe(77)
      await repo.fillExcerpts([{ mark: c, excerpt: 'stale-pos-excerpt' }])
      expect(repo.getSnapshot().find(m => m.letter === 'c')?.excerpt).not.toBe('stale-pos-excerpt')

      // Multi-window conflict: another window moved `c` to a vacant-slot stale revision; Host returns conflict=true
      // with the authoritative unchanged snapshot (it does NOT commit our payload).
      await remote.bookmarks.edit({ changes: [{ key: 'c:parent', revision: 4, bookmark: { ...currentC, position: { ...currentC.position, seq: 88 } } }] })
      const freshC = repo.getSnapshot().find(m => m.letter === 'c')!
      const conflictResult = await repo.fillExcerpts([{ mark: freshC, excerpt: 'conflicted' }])
      expect(conflictResult).toBe(false)
      await repo.refresh()
      expect(repo.getSnapshot().find(m => m.letter === 'c')?.excerpt).not.toBe('conflicted')
      expect(repo.getError()).toBeNull()
    } finally { await ctx.fiber.dispose() }
  })

  it('does not write again on repeated fill calls for an already filled slot and never undoes a user undo', async () => {
    const { repo, ctx, remote } = mirror()
    const calls = vi.spyOn(remote.bookmarks, 'edit')
    try {
      await repo.refresh()
      const legacy = mark('q')
      await remote.bookmarks.edit({ changes: [{ key: 'q:parent', revision: 0, bookmark: legacy }] })
      await repo.refresh()
      const candidate = repo.getSnapshot().find(m => m.letter === 'q')!
      calls.mockClear()
      expect(await repo.fillExcerpts([{ mark: candidate, excerpt: 'first-fill' }])).toBe(true)
      expect(calls).toHaveBeenCalledTimes(1)
      // Subsequent automatic passes with the same or another candidate must be a no-op (no edit RPC at all).
      calls.mockClear()
      expect(await repo.fillExcerpts([{ mark: candidate, excerpt: 'other-pass' }])).toBe(false)
      expect(calls).not.toHaveBeenCalled()

      // User deletes 'q' and then undoes the deletion: 'q' returns without excerpt and is protected from auto-refill.
      const filled = repo.getSnapshot().find(m => m.letter === 'q')!
      await repo.apply([{ before: filled, after: null }])
      await repo.undo()
      expect(repo.getSnapshot().find(m => m.letter === 'q')).toBeDefined()
      // The slot currently carries 'first-fill' because undo restored it; even if a user manually cleared it afterwards,
      // a candidate read before the undo cannot overwrite it because `mark` fingerprint/position or slot state differs.
      const afterUndo = repo.getSnapshot().find(m => m.letter === 'q')!
      expect(await repo.fillExcerpts([{ mark: candidate, excerpt: 'stale-candidate' }])).toBe(false)
      expect(repo.getSnapshot().find(m => m.letter === 'q')?.excerpt).toBe(afterUndo.excerpt)
    } finally { await ctx.fiber.dispose() }
  })

  it('handles an in-flight backfill RPC resolving after the user has already submitted an edit on the same slot', async () => {
    const { repo, ctx, remote } = mirror()
    try {
      await repo.refresh()
      await remote.bookmarks.edit({ changes: [{ key: 'a:parent', revision: 0, bookmark: mark('a') }] })
      await repo.refresh()
      const legacy = repo.getSnapshot().find(m => m.letter === 'a')!
      expect(legacy.excerpt).toBeUndefined()

      // Backfill RPC starts (sent to Host) but its response has NOT arrived yet when the user dispatches an edit.
      const pendingEdit = Promise.withResolvers<boolean>()
      const originalEdit = remote.bookmarks.edit
      let intercept = true
      remote.bookmarks.edit = async (request: BookmarkEdit) => {
        const result = await originalEdit(request)
        if (intercept && request.changes.some(item => item.bookmark?.excerpt === 'backfilled-text')) {
          intercept = false
          pendingEdit.resolve(true)
          // Simulate network latency: response returns only after the user's edit RPC has already arrived at the Host.
          await new Promise(resolve => setTimeout(resolve, 40))
        }
        return result
      }
      const fillPromise = repo.fillExcerpts([{ mark: legacy, excerpt: 'backfilled-text' }])
      await pendingEdit.promise
      // Host has already committed the fill at revision N; the user edit captured `legacy` (pre-fill) locally.
      // User submits a delete of `legacy` and an overwrite of `legacy` with a new note at old position.
      const userNoteWrite = repo.apply([{ before: legacy, after: { ...legacy, note: 'typed during fill', updatedAt: 77 } }])
      await expect(fillPromise).resolves.toBe(true)
      // Because the fill completed before the user's queued apply executed, prepare bridged them and preserved the excerpt.
      await expect(userNoteWrite).resolves.toBeUndefined()
      expect(repo.getSnapshot().find(m => m.letter === 'a')).toMatchObject({ note: 'typed during fill', excerpt: 'backfilled-text', updatedAt: 77 })
    } finally { await ctx.fiber.dispose() }
  })

  it('bridges a user edit captured BEFORE a backfill that commits FIRST, while keeping external changes in conflict', async () => {
    const { repo, ctx, remote, slotRevision } = mirror()
    try {
      await repo.refresh()
      await remote.bookmarks.edit({ changes: [{ key: 'a:parent', revision: 0, bookmark: mark('a') }] })
      await repo.refresh()
      const legacy = repo.getSnapshot().find(m => m.letter === 'a')!
      // Simulate a user edit in controller.ts holding `before: legacy`, but awaiting `nav.check` while backfill finishes.
      // Backfill commits in the meantime and `adopt` replaces the repository's current `before` reference.
      await repo.fillExcerpts([{ mark: legacy, excerpt: 'earlier-fill' }])
      expect(legacy.excerpt).toBeUndefined()
      // Now the controller's delayed user write runs with the pre-fill `legacy` object.
      await expect(repo.apply([{ before: legacy, after: { ...legacy, note: 'after bridge', updatedAt: 90 } }]))
        .resolves.toBeUndefined()
      expect(repo.getSnapshot().find(m => m.letter === 'a')).toMatchObject({
        note: 'after bridge', excerpt: 'earlier-fill', updatedAt: 90,
      })

      // Negative control 1: an EXTERNAL write that also only added an excerpt (not done by this window's fillExcerpts)
      // must NOT be bridged — strict reference check still rejects it.
      const liveA = repo.getSnapshot().find(m => m.letter === 'a')!
      const addExternal = await remote.bookmarks.edit({ changes: [{ key: 'a:parent', revision: slotRevision('a:parent'), bookmark: { ...liveA, excerpt: 'external' } }] })
      expect(addExternal.ok && !addExternal.value.conflict).toBe(true)
      await repo.refresh()
      const externalSnapshot = repo.getSnapshot().find(m => m.letter === 'a')!
      const externalNote = await remote.bookmarks.edit({ changes: [{ key: 'a:parent', revision: slotRevision('a:parent'), bookmark: { ...externalSnapshot, note: 'changed externally' } }] })
      expect(externalNote.ok && !externalNote.value.conflict).toBe(true)
      await repo.refresh()
      // `externalSnapshot` is no longer current, and no local fill bridged it to the latest state -> conflict.
      await expect(repo.apply([{ before: externalSnapshot, after: { ...externalSnapshot, note: 'user stale' } }]))
        .rejects.toThrow('conflict')

      // Negative control 2: local backfill also cannot bridge if the user changed the POSITION (`move`/`set`).
      // Build a fresh bridged `before` reference by reading a slot that only a backfill touches.
      await repo.apply([{ before: repo.getSnapshot().find(m => m.letter === 'a')!, after: null }])
      // Undo restores pre-delete state (note 'after bridge', excerpt 'earlier-fill'), so reset undo by another user edit:
      await repo.apply([{ before: null, after: { ...mark('b'), note: 'seed' } }])
      const b = repo.getSnapshot().find(m => m.letter === 'b')!
      await repo.apply([{ before: b, after: { ...b, note: 'pre-clear', updatedAt: 10 } }])
      // Strip excerpt externally via raw write, then backfill, then try to bridge into a REPOSITIONED after:
      const bCurrent = repo.getSnapshot().find(m => m.letter === 'b')!
      const movedRes = await remote.bookmarks.edit({ changes: [{ key: 'b:parent', revision: slotRevision('b:parent'), bookmark: { ...bCurrent, position: { ...bCurrent.position, seq: 500 } } }] })
      expect(movedRes.ok && !movedRes.value.conflict).toBe(true)
      await repo.refresh()
      const bMovedExternally = repo.getSnapshot().find(m => m.letter === 'b')!
      expect(bMovedExternally.position.seq).toBe(500)
      // `b` (stale position) was changed externally to `bMovedExternally` — `fillExcerpts` cannot bridge position changes either.
      await expect(repo.apply([{ before: b, after: { ...b, note: 'stale-pos' } }])).rejects.toThrow('conflict')
    } finally { await ctx.fiber.dispose() }
  })

  it('bridges deletion of a bookmark captured before an in-flight backfill commits', async () => {
    const { repo, ctx, remote } = mirror()
    try {
      await repo.refresh()
      await remote.bookmarks.edit({ changes: [{ key: 'D', revision: 0, bookmark: mark('D') }] })
      await repo.refresh()
      const legacy = repo.getSnapshot().find(m => m.letter === 'D')!
      // User clicked delete while backfill was in flight; backfill commits first, then user's delete executes.
      await repo.fillExcerpts([{ mark: legacy, excerpt: 'before-delete-fill' }])
      await expect(repo.apply([{ before: legacy, after: null }])).resolves.toBeUndefined()
      expect(repo.getSnapshot()).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('notifies subscribers and advances the mirror when a fillExcerpts conflicts in-flight so follow and UI never stay stale', async () => {
    const { repo, ctx, remote, updates, slotRevision } = mirror()
    try {
      await repo.refresh()
      await remote.bookmarks.edit({ changes: [{ key: 'a:parent', revision: 0, bookmark: mark('a') }] })
      await repo.refresh()
      const legacy = repo.getSnapshot().find(m => m.letter === 'a')!
      const originalRev = slotRevision('a:parent')
      // Backfill read `legacy` and sends its edit RPC; before the Host answers, another window commits a write on that slot
      // and advances it to a NEW revision without our local mirror hearing about it yet.
      const pendingFill = Promise.withResolvers<null>()
      const originalEdit = remote.bookmarks.edit
      let intercept = true
      remote.bookmarks.edit = async (request: BookmarkEdit) => {
        if (intercept && request.changes.some(item => item.key === 'a:parent' && item.bookmark?.excerpt === 'loser-excerpt')) {
          intercept = false
          // Another window commits first with the exact current revision so the Host accepts it.
          await originalEdit({ changes: [{ key: 'a:parent', revision: originalRev, bookmark: { ...legacy, note: 'winner', updatedAt: 555 } }] })
          pendingFill.resolve(null)
        }
        return originalEdit(request)
      }
      const fillPromise = repo.fillExcerpts([{ mark: legacy, excerpt: 'loser-excerpt' }])
      await pendingFill.promise
      // Local mirror has NOT refreshed yet: it still has the old catalog `revision` and `legacy` text.
      expect(repo.getSnapshot().find(m => m.letter === 'a')?.note).not.toBe('winner')
      const listener = vi.fn()
      const off = repo.subscribe(listener)
      const result = await fillPromise
      expect(result).toBe(false)
      // Conflict response adopted the authoritative snapshot (new catalog revision): subscribers MUST be notified.
      expect(listener).toHaveBeenCalled()
      expect(repo.getSnapshot().find(m => m.letter === 'a')?.note).toBe('winner')
      expect(repo.getSnapshot().find(m => m.letter === 'a')?.excerpt).not.toBe('loser-excerpt')
      expect(repo.getError()).toBeNull()
      // `follow` receives a revision equal to our already-adopted local `revision` and skips `refresh()`:
      // the UI is already correct solely because conflict handling notified and adopted.
      const currentCatalogRev = await remote.bookmarks.list()
      const rev = currentCatalogRev.ok ? currentCatalogRev.value.revision : 0
      updates(rev)
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(repo.getSnapshot().find(m => m.letter === 'a')?.note).toBe('winner')
      off()
      remote.bookmarks.edit = originalEdit
    } finally { await ctx.fiber.dispose() }
  })

  it('never executes a queued apply, undo, or fillExcerpts on a new Host generation after disconnect/reconnect', async () => {
    const { repo, ctx, remote, switchGeneration } = mirror()
    const sentGenerations: (number | null)[] = []
    try {
      await repo.refresh()
      await repo.apply([{ before: null, after: mark('a') }])
      await repo.apply([{ before: repo.getSnapshot()[0]!, after: { ...repo.getSnapshot()[0]!, note: 'v2', updatedAt: 2 } }])
      expect(repo.canUndo()).toBe(true)
      // Drain initial reconnect writes, then instrument Remote to record which generation is active when a write is sent.
      const remoteCtx = ctx.get('remote')
      void remoteCtx
      const originalEdit = remote.bookmarks.edit
      let currentGen = 1
      remote.bookmarks.edit = async (request) => {
        sentGenerations.push(currentGen)
        return originalEdit(request)
      }

      // Block the queue with a slow write from generation 1.
      const gate = Promise.withResolvers<null>()
      let blockNext = true
      const slowEdit = async (request: BookmarkEdit) => {
        sentGenerations.push(currentGen)
        if (blockNext) {
          blockNext = false
          await gate.promise
        }
        return originalEdit(request)
      }
      remote.bookmarks.edit = slowEdit
      const first = repo.apply([{ before: repo.getSnapshot()[0]!, after: { ...repo.getSnapshot()[0]!, updatedAt: 10 } }])
      const queuedApply = repo.apply([{ before: null, after: mark('B') }])
      const queuedUndo = repo.undo()
      const queuedFill = repo.fillExcerpts([{ mark: repo.getSnapshot()[0]!, excerpt: 'late' }])
      const queuedDelete = repo.apply([{ before: repo.getSnapshot()[0]!, after: null }])

      // Disconnect (generation -> null) and then reconnect to a NEW Host generation 2 while first write is in flight.
      currentGen = 2
      switchGeneration(null)
      switchGeneration({ id: 2 })
      gate.resolve(null)

      await expect(first).rejects.toThrow('unavailable')
      await expect(queuedApply).rejects.toThrow('unavailable')
      await expect(queuedUndo).rejects.toThrow('unavailable')
      await expect(queuedFill).resolves.toBe(false)
      await expect(queuedDelete).rejects.toThrow('unavailable')
      // Every recorded edit RPC was sent while generation 1 was still the active connection (no write leaked into generation 2).
      expect(sentGenerations.every(g => g === 1)).toBe(true)
      remote.bookmarks.edit = originalEdit
    } finally { await ctx.fiber.dispose() }
  })

  it('runs fillExcerpts guard after queued user writes finish, right before sending the RPC, and skips revoked slots', async () => {
    const { repo, ctx, remote } = mirror()
    try {
      await repo.refresh()
      await repo.apply([{ before: null, after: mark('a') }])
      const legacy = repo.getSnapshot().find(m => m.letter === 'a')!
      let allowed = true
      const guard = vi.fn(() => allowed)

      // Block a preceding user write in the repository serial queue while fillExcerpts is already enqueued.
      const gate = Promise.withResolvers<null>()
      let started = false
      const startedGate = Promise.withResolvers<null>()
      const originalEdit = remote.bookmarks.edit
      let blockNext = true
      remote.bookmarks.edit = async (request) => {
        if (blockNext) {
          blockNext = false
          started = true
          startedGate.resolve(null)
          await gate.promise
        }
        return originalEdit(request)
      }
      const first = repo.getSnapshot()[0]!
      const slowUser = repo.apply([{ before: first, after: { ...first, note: 'prior', updatedAt: 9 } }])
      await startedGate.promise
      expect(started).toBe(true)
      const editSpy = vi.spyOn(remote.bookmarks, 'edit')
      const enqueuedFill = repo.fillExcerpts([{ mark: legacy, excerpt: 'should-not-send' }], guard)
      // Revoke authorization (or unmount) while the preceding user write is still in flight in the queue.
      allowed = false
      gate.resolve(null)
      await slowUser
      await expect(enqueuedFill).resolves.toBe(false)
      // Guard was consulted inside the queue AFTER the prior user write finished, and the edit RPC for excerpt was never sent.
      expect(guard).toHaveBeenCalled()
      const leakedWrites = editSpy.mock.calls.filter(([arg]) =>
        arg.changes.some(item => item.bookmark?.excerpt === 'should-not-send'))
      expect(leakedWrites).toEqual([])
      editSpy.mockRestore()
      remote.bookmarks.edit = originalEdit
    } finally { await ctx.fiber.dispose() }
  })
})
