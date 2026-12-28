/** Host-owner-only bookmark service. Notifications carry a revision, never bookmark content. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access/types'
import type {} from '@deepseek-ai/dsh-app-boot'
import { principalOf, Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { bookmarkTransaction, validEdit } from './database.ts'
import type { BookmarkEdit, BookmarkResult, BookmarkSnapshot } from './wire.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The local Host owner's private transcript bookmarks. */
    bookmarks: BookmarkService
  }
}

/** Share one owner's slots among their connected clients. A delegated Peer has no access to this catalog. */
export class BookmarkService extends TypertRemoteService {
  private readonly listeners = new Set<(revision: number) => void>()
  private readonly lifetime = new AbortController()

  /** @param ctx - The Host plugin scope, which also owns all outstanding streams. */
  constructor(ctx: Context) {
    super(ctx, 'bookmarks')
    ctx.effect(() => () => { this.lifetime.abort() }, 'bookmarks: stop change streams')
  }

  private directory(action: string): string {
    const root = this.ctx.get('dshHomePath')?.('bookmarks')
    if (!root || principalOf(this.ctx.invocation) !== undefined) {
      throw new RemoteError('remote-access/denied', 'Private bookmarks are unavailable.', { action, reason: 'no-allow' })
    }
    this.lifetime.signal.throwIfAborted()
    return root
  }

  /** Read the owner's current catalog.
   * @returns All local and global slots, including versions of deleted letters.
   */
  @Remote
  list(): BookmarkSnapshot {
    return bookmarkTransaction(this.directory('bookmarks/list')).snapshot
  }

  /** Apply one conditional edit and notify connected readers.
   * @param request - edits with expected revisions, including the destination of a rename.
   * @returns The authorized snapshot after the atomic edit or conflict.
   */
  @Remote
  edit(request: BookmarkEdit): BookmarkResult {
    const root = this.directory('bookmarks/edit')
    if (!validEdit(request)) throw new RemoteError('gateway/bad-request', 'Invalid bookmark edit.', {})
    const result = bookmarkTransaction(root, request)
    if (!result.conflict) {
      for (const listener of this.listeners) listener(result.snapshot.revision)
    }
    return result
  }

  /** Watch the catalog without transmitting its contents.
   * @param signal - subscriber lifetime.
   * @returns Initial and subsequent revisions, coalesced while the reader is busy.
   */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): AsyncIterable<number> {
    const root = this.directory('bookmarks/follow')
    const lifetime = AbortSignal.any([signal, this.lifetime.signal])
    lifetime.throwIfAborted()
    let revision = bookmarkTransaction(root).snapshot.revision
    let notify: (() => void) | undefined
    const wake = (): void => { notify?.() }
    const changed = (next: number): void => { revision = next; wake() }
    this.listeners.add(changed)
    lifetime.addEventListener('abort', wake, { once: true })
    const active = (): boolean => !lifetime.aborted
    try {
      while (active()) {
        const sent = revision
        yield sent
        if (active() && sent === revision) await new Promise<void>((resolve) => { notify = resolve })
      }
    } finally {
      this.listeners.delete(changed)
      lifetime.removeEventListener('abort', wake)
    }
  }
}
