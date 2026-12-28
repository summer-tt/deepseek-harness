/** One window's owner-authorized bookmark mirror. No browser storage outlives the Host connection. */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/remote'
import type { Bookmark } from '../../bookmark-types.ts'
import { bookmarkKey, type BookmarkSlot, type BookmarkSnapshot } from '../../bookmark-store/wire.ts'

/** A rename may use one change, or separate source and destination changes for an explicit overwrite. */
export interface BookmarkChange {
  readonly before: Bookmark | null
  readonly after: Bookmark | null
}

/** Minimal reactive client interface shared by commands and presentation. */
export interface BookmarkRepository {
  getSnapshot(): readonly Bookmark[]
  subscribe(listener: () => void): () => void
  getError(): string | null
  isLoading(): boolean
  refresh(): Promise<void>
  apply(changes: readonly BookmarkChange[]): Promise<void>
  canUndo(): boolean
  undo(): Promise<void>
  dispose(): Promise<void>
}

function vacant(key: string): BookmarkSlot {
  return { key, revision: 0, bookmark: null }
}

/** Validate all sources against the exact objects exposed to the caller before resolving destinations. */
function prepare(slots: ReadonlyMap<string, BookmarkSlot>, changes: readonly BookmarkChange[]): BookmarkSlot[] {
  const edits = new Map<string, BookmarkSlot>()
  for (const { before } of changes) {
    if (!before) continue
    const key = bookmarkKey(before)
    const source = slots.get(key)
    if (source?.bookmark !== before || edits.has(key)) throw new HarnessError('conflict', 'BOOKMARK_CONFLICT')
    edits.set(key, { key, revision: source.revision, bookmark: null })
  }
  for (const { after } of changes) {
    if (!after) continue
    const key = bookmarkKey(after)
    const target = edits.get(key) ?? slots.get(key) ?? vacant(key)
    if (target.bookmark) throw new HarnessError('conflict', 'BOOKMARK_CONFLICT')
    edits.set(key, { ...target, bookmark: after })
  }
  if (!edits.size) throw new HarnessError('invalid', 'BOOKMARK_INVALID_EDIT')
  return [...edits.values()]
}

/** Keep one window synchronized with the Host owner's catalog.
 * @param ctx - Client scope providing the connection and authorized Remote.
 * @returns A generation-bound mirror and edit operations.
 */
export function createBookmarkRepository(ctx: Context): BookmarkRepository {
  const listeners = new Set<() => void>()
  const generation = (ctx.get('connection') as ConnectionHandle).generation
  const slots = new Map<string, BookmarkSlot>()
  let rows: readonly Bookmark[] = []
  let previous: readonly BookmarkSlot[] | undefined
  let revision = -1
  let error: string | null = null
  let loading = false
  let disposed = false
  let request = 0
  let authorization = 0
  let lastWrite = -1
  const stream = ctx.remote.$stream<number>({
    name: 'Bookmark updates',
    open: signal => ctx.remote.bookmarks.follow(signal),
    ended: () => new HarnessError('Bookmark updates unavailable', 'BOOKMARK_STREAM_ENDED'),
  })

  function notify(): void {
    for (const listener of [...listeners]) listener()
  }

  function reset(reason: string | null): void {
    authorization++
    request++
    loading = false
    revision = lastWrite = -1
    previous = undefined
    rows = []
    slots.clear()
    error = reason
    notify()
  }

  function adopt(snapshot: BookmarkSnapshot): void {
    if (revision >= snapshot.revision) return
    revision = snapshot.revision
    const next: Bookmark[] = []
    for (const slot of snapshot.slots) {
      const existing = slots.get(slot.key)
      const current = existing?.revision === slot.revision ? existing : slot
      slots.set(slot.key, current)
      if (current.bookmark) next.push(current.bookmark)
    }
    rows = next
  }

  function fail(code: string): never {
    if (code === 'remote-access/denied') reset('denied')
    else error = 'unavailable'
    throw new HarnessError(error ?? 'unavailable', 'BOOKMARK_UNAVAILABLE')
  }

  async function refresh(): Promise<void> {
    const current = generation.getSnapshot()
    if (disposed || !current) return
    const id = ++request
    loading = true
    notify()
    try {
      const result = await ctx.remote.bookmarks.list()
      if (id !== request || current !== generation.getSnapshot()) return
      if (!result.ok) fail(result.error.code)
      adopt(result.value)
      error = null
    } catch {
      if (id === request) error = 'unavailable'
    } finally {
      if (id === request) {
        loading = false
        notify()
      }
    }
  }

  async function commit(changes: readonly BookmarkSlot[], undo: boolean): Promise<void> {
    const current = generation.getSnapshot()
    if (disposed || !current || revision < 0) throw new HarnessError(error ?? 'unavailable', 'BOOKMARK_UNAVAILABLE')
    const token = authorization
    const inverse = changes.map(({ key }) => slots.get(key) ?? vacant(key))
    const result = await ctx.remote.bookmarks.edit({ changes })
    if (token !== authorization || current !== generation.getSnapshot()) throw new HarnessError('unavailable', 'BOOKMARK_UNAVAILABLE')
    if (!result.ok) fail(result.error.code)
    const snapshot = result.value.snapshot
    adopt(snapshot)
    if (result.value.conflict) throw new HarnessError('conflict', 'BOOKMARK_CONFLICT')
    if (snapshot.revision > lastWrite) {
      lastWrite = snapshot.revision
      previous = undo ? undefined : inverse.map(item => ({ ...item, revision: snapshot.revision }))
    }
    error = null
  }

  function reconnect(): void {
    reset(generation.getSnapshot() ? null : 'unavailable')
    void refresh()
  }
  const unsubscribe = generation.subscribe(reconnect)
  reconnect()
  async function follow(): Promise<void> {
    try {
      for await (const item of stream) {
        if (disposed || item.signal.aborted) continue
        item.accept()
        if (item.value > revision) await refresh()
      }
    } catch {
      if (!disposed && error !== 'denied') {
        error = 'unavailable'
        notify()
      }
    }
  }
  const watching = follow()
  return {
    getSnapshot: () => rows,
    getError: () => error,
    isLoading: () => loading,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh,
    async apply(changes) {
      try { await commit(prepare(slots, changes), false) } finally { notify() }
    },
    canUndo: () => previous !== undefined,
    async undo() {
      if (!previous) throw new HarnessError('unavailable', 'BOOKMARK_UNAVAILABLE')
      try { await commit(previous, true) } finally { notify() }
    },
    async dispose() {
      disposed = true
      unsubscribe()
      listeners.clear()
      reset(null)
      await stream.dispose()
      await watching
    },
  }
}
