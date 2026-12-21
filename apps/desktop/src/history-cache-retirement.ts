import type { DesktopHistoryScope } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionAddress, SessionHistoryInvalidation } from '@deepseek-ai/dsh-api-session-controller/types'
import type { HistoryDocumentAckLimits, HistoryDocumentAckWait, HistoryDocumentGeneration } from './history-document-ack.ts'
import type { HistoryDocumentPort } from './history-document-port.ts'
import { HistoryDocumentRetirementController } from './history-document-retirement.ts'

type SessionId = SessionHistoryInvalidation['sessionId']
type RetirementPort = Pick<HistoryDocumentPort, 'invalidate' | 'withdraw'>

/** Connects attested local pool publications to their product document channels. */
export class HistoryCacheRetirement {
  private readonly controller: HistoryDocumentRetirementController
  private readonly ports = new WeakMap<object, RetirementPort>()
  private readonly generations = new Map<string, HistoryDocumentGeneration>()

  constructor(mainInstance: string, limits: HistoryDocumentAckLimits, private readonly maxTracked: number) {
    this.controller = new HistoryDocumentRetirementController(mainInstance, limits)
  }

  attach(client: object, port: RetirementPort): void {
    this.ports.set(client, port)
  }

  detach(port: RetirementPort): void {
    this.controller.detach(port)
  }

  acknowledge(port: RetirementPort, wait: HistoryDocumentAckWait): void {
    this.controller.acknowledge(port, wait)
  }

  scope(wait: HistoryDocumentAckWait): DesktopHistoryScope | undefined {
    return wait.scope.remote
  }

  private key(id: SessionId, remote?: DesktopHistoryScope): string {
    return JSON.stringify([id, remote?.serverId, remote?.cacheEpoch, remote?.cacheRevision])
  }

  reset(): void {
    this.controller.reset()
    this.generations.clear()
  }

  admit(client: object, address: SessionAddress, remote?: DesktopHistoryScope): boolean {
    const port = this.ports.get(client)
    if (port === undefined || address.kind !== 'session') return false
    const key = this.key(address.sessionId, remote)
    const active = this.generations.get(key)
    if (active !== undefined) return this.controller.admit(active, port)
    if (this.generations.size >= this.maxTracked) return false
    const generation = this.controller.open({ hostProfile: 'local', address, ...(remote === undefined ? {} : { remote }) })
    if (generation === undefined || !this.controller.admit(generation, port)) return false
    this.generations.set(key, generation)
    return true
  }

  /**
   * @param scope Replaced authorization, including its exact revision.
   * @returns Sessions published under that grant, even after ticket release or page eviction.
   */
  publishedSessions(scope: DesktopHistoryScope): SessionId[] {
    const ids: SessionId[] = []
    for (const [key, generation] of this.generations) {
      const { address } = generation.scope
      if (address.kind === 'session' && key === this.key(address.sessionId, scope)) ids.push(address.sessionId)
    }
    return ids
  }

  /** Call after the pool has synchronously revoked tickets for the affected session. */
  retire(id: SessionId, signal?: AbortSignal, remote?: DesktopHistoryScope) {
    const dispatched = new Set<object>()
    const key = this.key(id, remote)
    const generation = this.generations.get(key)
    if (generation === undefined) return { dispatched, result: Promise.resolve([]) }
    this.generations.delete(key)
    const result = this.controller.retire(generation, signal, (port) => { dispatched.add(port) }).then(value => [value])
    return { dispatched, result }
  }
}
