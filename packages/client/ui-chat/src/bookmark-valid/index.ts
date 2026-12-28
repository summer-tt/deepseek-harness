/** Check one Session anchor without fetching its history or sending the projection to the browser. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { BookmarkCheck } from './types.ts'
import type {} from '@deepseek-ai/dsh-session-query'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { bookmarkCuts, isWithdrawn, type BookmarkCuts } from './projection.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host validator for the Chat bookmark navigation path. */
    bookmarkValidity: BookmarkValidity
  }
}

/** Session-scoped authority for live and cold transcripts. */
export class BookmarkValidity extends TypertRemoteService {
  static inject = ['sessionController', 'sessionQuery', 'sessionProjections']

  /** @param ctx - owning plugin context. */
  constructor(ctx: Context) {
    super(ctx, 'bookmarkValidity')
  }

  protected async [Service.init](): Promise<void> {
    await this.ctx.sessionProjections.register(bookmarkCuts)
  }

  /** Validate at the current log end. The Gateway resolves the request's sessionId resource.
   * @param request - one Session and its zero-based anchor.
   * @param signal - cancellation from the requesting view.
   * @returns a status without disclosing the message or the log length.
   */
  @Remote('check')
  async check(request: BookmarkCheck, signal: AbortSignal): Promise<'ok' | 'changed' | 'rewound' | 'unavailable'> {
    const { sessionId, seq } = request
    if (!Number.isSafeInteger(seq) || seq < 0 || !sessionId) return 'changed'
    signal.throwIfAborted()
    using observed = await this.ctx.sessionQuery.observeSession(sessionId, { signal, projectionMode: 'none' })
    signal.throwIfAborted()
    // Observe only our registered state. The live log can have advanced during the await.
    const entry = observed.data.getState(bookmarkCuts.key)
    if (entry === undefined || !entry.meta.registered || entry.meta.error
      || entry.meta.stateVersion !== bookmarkCuts.stateVersion || entry.meta.seq !== observed.data.seq - 1) {
      return 'unavailable'
    }
    const cuts = entry.value as BookmarkCuts
    if (cuts === null) return 'unavailable'
    if (seq > entry.meta.seq) return 'changed'
    return isWithdrawn(cuts, seq) ? 'rewound' : 'ok'
  }
}

/** Register the remote and projection together for the Chat plugin lifetime.
 * @param ctx - Chat plugin context.
 */
export function registerBookmarkValidity(ctx: Context): void {
  ctx.plugin(BookmarkValidity)
}
