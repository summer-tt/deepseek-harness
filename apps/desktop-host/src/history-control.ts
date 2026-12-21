/** Private Desktop history requests share the lifetime of the authenticated Host. */
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import type { HistoryChunkRequest } from '@deepseek-ai/dsh-api-session-controller/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'

type VersionReader = ReturnType<SessionController['registerDesktopHistory']>
type RelayReader = SessionController['readDesktopRelayPage']
type Request = Record<string, unknown> & { requestId: number; sessionId: string }
type Scope = Parameters<RelayReader>[1]
const REVOKED = Symbol('history-revoked')

function version(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
}

function chunkRequest(value: unknown): value is HistoryChunkRequest {
  if (typeof value !== 'object' || value === null || !('offset' in value)) return false
  const generation = 'version' in value ? value.version : undefined
  return typeof value.offset === 'number' && Number.isSafeInteger(value.offset) && value.offset >= 0
    && (value.offset === 0 ? generation === undefined : version(generation))
}

function sequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function readScope(scope: unknown): Scope | undefined {
  if (typeof scope !== 'object' || scope === null || !('serverId' in scope) || typeof scope.serverId !== 'string'
    || !/^[0-9a-f]{8}$/u.test(scope.serverId) || !('cacheEpoch' in scope) || !version(scope.cacheEpoch)
    || !('cacheRevision' in scope) || !sequence(scope.cacheRevision)) return undefined
  return { serverId: scope.serverId, cacheEpoch: scope.cacheEpoch, cacheRevision: scope.cacheRevision }
}

/** Correlate local receipts and relay pages, including cancellation during asynchronous reads. */
export class DesktopHistoryControl {
  private readonly reads = new Map<number, { id: string; scope: Scope | undefined; controller: AbortController }>()
  private readonly pending = new Set<Promise<void>>()
  private stopped = false

  /**
   * @param local - Reader authorized for the Desktop peer, absent without local history support.
   * @param relay - Paired Host reader, absent without relay history support.
   * @param send - Parent IPC sender for this Host.
   */
  constructor(
    private readonly local: VersionReader | undefined,
    private readonly relay: RelayReader | undefined,
    private readonly send: (message: object) => Promise<void>,
  ) {}

  /**
   * @param message - Untrusted parent message.
   * @returns Completion of the handled request, or undefined for another protocol.
   */
  receive(message: Record<string, unknown>): Promise<void> | undefined {
    const { type, requestId, sessionId } = message
    if (type === 'relay-history-page-cancel') {
      if (sequence(requestId)) this.reads.get(requestId)?.controller.abort()
      return Promise.resolve()
    }
    if (type !== 'history-version' && type !== 'relay-history-page') return undefined
    if (this.stopped || !sequence(requestId) || this.reads.has(requestId)) return Promise.resolve()
    const read = async (): Promise<void> => {
      const miss = type === 'history-version' ? { version: null } : {}
      if (this.reads.size >= 32 || typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 1024) {
        await this.send({ type, requestId, ...miss })
        return
      }
      const controller = new AbortController()
      const scope = type === 'relay-history-page' ? readScope(message.scope) : undefined
      this.reads.set(requestId, { id: sessionId, scope, controller })
      try {
        const request = { ...message, sessionId, requestId }
        let result: object | undefined
        try {
          result = type === 'history-version' ? await this.versionReceipt(request) : await this.relayPage(request, scope, controller.signal)
        } catch (error) {
          // A stale relay page invalidates its cached version. Other read failures give Main a cache miss.
          if (type === 'relay-history-page' && typeof error === 'object' && error !== null && 'code' in error
            && error.code === 'history-version-changed') result = { error: 'history-version-changed' }
        }
        if (this.stopped) return
        if (controller.signal.reason === REVOKED) result = undefined
        else if (controller.signal.aborted) return
        await this.send({ type, requestId, ...result ?? miss })
      } finally { this.reads.delete(requestId) }
    }
    const task = read().catch((error: unknown) => { console.error(error) })
    this.pending.add(task)
    void task.finally(() => { this.pending.delete(task) })
    return task
  }

  /**
   * @param id - Session whose outstanding reads cannot publish after revocation.
   * @param scope - Exact revoked relay authorization, omitted for a local Session.
   */
  revoke(id: SessionId, scope?: Scope): void {
    for (const read of this.reads.values()) {
      if (read.id === id && read.scope?.serverId === scope?.serverId && read.scope?.cacheEpoch === scope?.cacheEpoch
        && read.scope?.cacheRevision === scope?.cacheRevision) read.controller.abort(REVOKED)
    }
  }

  /** @returns Completion of all outstanding reads before the Session services shut down. */
  async stop(): Promise<void> {
    this.stopped = true
    for (const read of this.reads.values()) read.controller.abort()
    await Promise.allSettled(this.pending)
  }

  private async versionReceipt({ sessionId, startSeq, endSeq, knownHistoryVersion, historyChunk }: Request) {
    if (knownHistoryVersion !== undefined && !version(knownHistoryVersion)) return undefined
    const id = SessionId(sessionId)
    if (startSeq === undefined && endSeq === undefined && historyChunk === undefined) {
      return this.local?.(id, undefined, knownHistoryVersion)
    }
    if (!sequence(startSeq) || !sequence(endSeq) || endSeq <= startSeq || (historyChunk !== undefined && !chunkRequest(historyChunk))) {
      return undefined
    }
    return this.local?.(id, { startSeq, endSeq, ...(historyChunk === undefined ? {} : { historyChunk }) }, knownHistoryVersion)
  }

  private async relayPage(
    { sessionId, beforeSeq, throughSeq, ifVersion, historyChunk }: Request, scope: Scope | undefined, signal: AbortSignal,
  ) {
    if (scope === undefined || !sequence(beforeSeq) || beforeSeq === 0 || !sequence(throughSeq) || beforeSeq - 1 > throughSeq
      || (historyChunk !== undefined && !chunkRequest(historyChunk)) || (ifVersion !== undefined && !version(ifVersion))) return undefined
    const page = await this.relay?.(SessionId(sessionId), scope, throughSeq, beforeSeq, signal, ifVersion, historyChunk)
    return { page: page ?? null }
  }
}
