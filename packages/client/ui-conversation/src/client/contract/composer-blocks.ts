import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Why one session's composer cannot submit. */
export interface ComposerBlock {
  /** Legacy relay flag for a temporary disconnect. Keep local editing available without scheduling delivery. */
  readonly allowOfflineStaging?: true
  /** Localized reason owned by the plugin that raised the block. */
  readonly reason: string
  /** Show the reason above the editor inside the resident card. Omit for placeholder presentation. */
  readonly presentation?: 'banner'
}

/** The registry face other plugins reach through `ctx.conversation.blocks`. */
export interface ComposerBlocks {
  /** The resident composer can render an opted-in block as an attached banner. */
  readonly supportsBanner?: true
  /**
   * Raise or clear this session's block.
   * @param sessionId - Session whose composer is affected.
   * @param block - Block to raise, or undefined to clear it.
   */
  set(sessionId: SessionId, block: ComposerBlock | undefined): void
  /**
   * Resolve the observable block state for one Session.
   * @param sessionId - Session to observe.
   * @returns Identity-stable block store.
   */
  storeFor(sessionId: SessionId): SnapshotStore<ComposerBlock | undefined>
  /**
   * Drop one Session's store.
   * @param sessionId - Session being released.
   */
  forget(sessionId: SessionId): void
}
