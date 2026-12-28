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

/** A background excerpt candidate paired with the bookmark snapshot it was read from. */
export interface ExcerptFill {
  readonly mark: Bookmark
  readonly excerpt: string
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
  /**
   * Fill missing excerpts on unchanged slots without recording an undo entry or changing `updatedAt`.
   * Skips slots that already have an excerpt, moved positions, or any pending user undo entry.
   * @param fills - candidate excerpts paired with the bookmark snapshot they were read from.
   * @param guard - optional check run inside the write queue right before sending the RPC; false aborts the write.
   * @returns Whether any slot was updated.
   */
  fillExcerpts(fills: readonly ExcerptFill[], guard?: () => boolean): Promise<boolean>
  dispose(): Promise<void>
}

function samePosition(a: Bookmark['position'], b: Bookmark['position']): boolean {
  return a.sessionId === b.sessionId && a.variant === b.variant && a.ownerId === b.ownerId
    && a.seq === b.seq && a.turnSeq === b.turnSeq && a.key === b.key && a.part === b.part
    && a.offset === b.offset && a.ratio === b.ratio && a.fingerprint === b.fingerprint
    && a.pending === b.pending
    && (a.disclosures?.length ?? 0) === (b.disclosures?.length ?? 0)
    && (a.disclosures ?? []).every((value, index) => value === b.disclosures?.[index])
}

function sameBookmarkExceptExcerpt(a: Bookmark, b: Bookmark): boolean {
  return a.letter === b.letter && a.updatedAt === b.updatedAt && a.note === b.note && samePosition(a.position, b.position)
}

/** Record of one excerpt-only commit made by this window, used to recognize its own later reference. */
interface LocalExcerptFill {
  readonly before: Bookmark
  readonly after: Bookmark
  readonly revision: number
}

function vacant(key: string): BookmarkSlot {
  return { key, revision: 0, bookmark: null }
}

/** Validate all sources against the exact objects exposed to the caller before resolving destinations. */
function prepare(
  slots: ReadonlyMap<string, BookmarkSlot>,
  changes: readonly BookmarkChange[],
  fills: ReadonlyMap<string, LocalExcerptFill>,
): BookmarkSlot[] {
  const edits = new Map<string, BookmarkSlot>()
  const bridgedBefore = new Map<string, Bookmark>()
  const bridgedExcerpt = new Map<string, string>()
  for (const { before } of changes) {
    if (!before) continue
    const key = bookmarkKey(before)
    const source = slots.get(key)
    if (edits.has(key)) throw new HarnessError('conflict', 'BOOKMARK_CONFLICT')
    if (source?.bookmark !== before) {
      const record = fills.get(key)
      const current = source?.bookmark
      // Bridge only when this window itself changed `before` into `current` solely by adding an excerpt.
      // Any external write, slot replacement, or field change fails these checks and still conflicts.
      if (!source || !record || !current || record.before !== before || record.after !== current
        || record.revision !== source.revision || before.excerpt !== undefined || current.excerpt === undefined
        || !sameBookmarkExceptExcerpt(before, current)) {
        throw new HarnessError('conflict', 'BOOKMARK_CONFLICT')
      }
      bridgedBefore.set(key, before)
      bridgedExcerpt.set(key, current.excerpt)
    }
    edits.set(key, { key, revision: source.revision, bookmark: null })
  }
  for (const { after } of changes) {
    if (!after) continue
    const key = bookmarkKey(after)
    const target = edits.get(key) ?? slots.get(key) ?? vacant(key)
    if (target.bookmark) throw new HarnessError('conflict', 'BOOKMARK_CONFLICT')
    const sourceBefore = bridgedBefore.get(key)
    const excerpt = after.excerpt ?? (sourceBefore && samePosition(sourceBefore.position, after.position)
      ? bridgedExcerpt.get(key) : undefined)
    const merged = after.excerpt === undefined && excerpt !== undefined ? { ...after, excerpt } : after
    edits.set(key, { ...target, bookmark: merged })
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
  // Slot revisions restored by undo; automatic excerpt fills must not immediately rewrite a just-restored state.
  const protectedSlots = new Map<string, number>()
  // Latest excerpt-only commit per slot performed by this window, keyed by persistent slot key.
  const localExcerptFills = new Map<string, LocalExcerptFill>()
  let tail: Promise<unknown> = Promise.resolve()
  // Serialize slot mutations so background fills cannot interleave with user apply/undo and overwrite undo history.
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = tail.then(operation, operation)
    tail = next.catch(() => {})
    return next
  }
  const stream = ctx.remote.$stream<number>({
    name: 'Bookmark updates',
    open: signal => ctx.remote.bookmarks.follow(signal),
    ended: () => new HarnessError('Bookmark updates unavailable', 'BOOKMARK_STREAM_ENDED'),
  })

  function notify(): void {
    for (const listener of [...listeners]) listener()
  }

  const isDisposed = (): boolean => disposed

  function reset(reason: string | null): void {
    authorization++
    request++
    loading = false
    revision = lastWrite = -1
    previous = undefined
    rows = []
    slots.clear()
    protectedSlots.clear()
    localExcerptFills.clear()
    error = reason
    notify()
  }

  function adopt(snapshot: BookmarkSnapshot): boolean {
    if (revision >= snapshot.revision) return false
    revision = snapshot.revision
    const next: Bookmark[] = []
    for (const slot of snapshot.slots) {
      const existing = slots.get(slot.key)
      if (existing && existing.revision !== slot.revision) localExcerptFills.delete(slot.key)
      const current = existing?.revision === slot.revision ? existing : slot
      slots.set(slot.key, current)
      if (current.bookmark) next.push(current.bookmark)
    }
    rows = next
    return true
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

  type ConnectionToken = NonNullable<ReturnType<typeof generation.getSnapshot>>

  function assertCurrent(current: ConnectionToken, token: number): void {
    if (disposed || current !== generation.getSnapshot() || token !== authorization || revision < 0) {
      throw new HarnessError('unavailable', 'BOOKMARK_UNAVAILABLE')
    }
  }

  async function commit(changes: readonly BookmarkSlot[], undo: boolean, current: ConnectionToken, token: number): Promise<void> {
    assertCurrent(current, token)
    const inverse = changes.map(({ key }) => slots.get(key) ?? vacant(key))
    const result = await ctx.remote.bookmarks.edit({ changes })
    assertCurrent(current, token)
    if (!result.ok) fail(result.error.code)
    const snapshot = result.value.snapshot
    const advanced = adopt(snapshot)
    if (result.value.conflict) {
      // A conflict response carries a newer catalog revision: publish it so follow's revision check cannot hide it.
      if (advanced) notify()
      throw new HarnessError('conflict', 'BOOKMARK_CONFLICT')
    }
    if (!undo) {
      for (const { key } of changes) protectedSlots.delete(key)
    }
    if (snapshot.revision > lastWrite) {
      lastWrite = snapshot.revision
      previous = undo ? undefined : inverse.map(item => ({ ...item, revision: snapshot.revision }))
    }
    if (undo) {
      for (const item of changes) {
        if (item.bookmark === null) continue
        const currentSlot = slots.get(item.key)
        if (currentSlot) protectedSlots.set(item.key, currentSlot.revision)
      }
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
    apply(changes) {
      // Capture connection identity at enqueue time; never replay a queued write onto a reconnected Host.
      const current = generation.getSnapshot()
      const token = authorization
      // Validate references inside the queue so a queued write never acts on a superseded `before` snapshot.
      return serial(async () => {
        try {
          if (!current) throw new HarnessError('unavailable', 'BOOKMARK_UNAVAILABLE')
          assertCurrent(current, token)
          await commit(prepare(slots, changes, localExcerptFills), false, current, token)
        } finally { notify() }
      })
    },

    canUndo: () => previous !== undefined,
    undo() {
      const current = generation.getSnapshot()
      const token = authorization
      return serial(async () => {
        try {
          if (!previous || !current) throw new HarnessError('unavailable', 'BOOKMARK_UNAVAILABLE')
          assertCurrent(current, token)
          await commit(previous, true, current, token)
        } finally { notify() }
      })
    },
    fillExcerpts(fills, guard) {
      const current = generation.getSnapshot()
      const token = authorization
      return serial(async () => {
        if (!current || disposed || current !== generation.getSnapshot() || token !== authorization || revision < 0) return false
        if (guard && !guard()) return false
        // Slots named in the user's pending undo must keep their exact revision so `undo()` never conflicts.
        const undoKeys = new Set(previous?.map(item => item.key) ?? [])
        const sources = new Map<string, Bookmark>()
        const edits = new Map<string, BookmarkSlot>()
        for (const { mark, excerpt } of fills) {
          if (!excerpt) continue
          const key = bookmarkKey(mark)
          if (edits.has(key) || undoKeys.has(key)) continue
          const slot = slots.get(key)
          if (!slot || !slot.bookmark || slot.bookmark.excerpt !== undefined) continue
          if (protectedSlots.get(key) === slot.revision) continue
          if (!samePosition(slot.bookmark.position, mark.position)) continue
          // Preserve updatedAt, note, letter and position verbatim; only fill the missing excerpt field.
          sources.set(key, slot.bookmark)
          edits.set(key, { key, revision: slot.revision, bookmark: { ...slot.bookmark, excerpt } })
        }
        if (!edits.size) return false
        const result = await ctx.remote.bookmarks.edit({ changes: [...edits.values()] })
        if (token !== authorization || current !== generation.getSnapshot() || isDisposed()) {
          throw new HarnessError('unavailable', 'BOOKMARK_UNAVAILABLE')
        }
        if (!result.ok) {
          // Revocation clears the catalog (which notifies); transient failures neither overwrite the user's
          // error banner nor retrigger status refreshes.
          if (result.error.code === 'remote-access/denied') reset('denied')
          throw new HarnessError(result.error.code === 'remote-access/denied' ? 'denied' : 'unavailable', 'BOOKMARK_UNAVAILABLE')
        }
        const snapshot = result.value.snapshot
        const advanced = adopt(snapshot)
        if (!result.value.conflict) {
          for (const [key, beforeBookmark] of sources) {
            const intended = edits.get(key)?.bookmark
            const committed = slots.get(key)
            if (committed?.bookmark && intended && committed.bookmark.excerpt === intended.excerpt
              && sameBookmarkExceptExcerpt(committed.bookmark, beforeBookmark)) {
              localExcerptFills.set(key, { before: beforeBookmark, after: committed.bookmark, revision: committed.revision })
            }
          }
        }
        if (snapshot.revision > lastWrite) lastWrite = snapshot.revision
        // Leave `previous` and `protectedSlots` untouched; if a user edit ran meanwhile its `previous` stays authoritative.
        if (!result.value.conflict || advanced) notify()
        return !result.value.conflict
      })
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
