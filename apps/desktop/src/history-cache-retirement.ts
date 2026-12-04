import type { SessionAddress, SessionHistoryInvalidation } from '@deepseek-ai/dsh-api-session-controller/types'
import type { HistoryDocumentAckLimits, HistoryDocumentAckWait, HistoryDocumentGeneration } from './history-document-ack.ts'
import type { HistoryDocumentPort } from './history-document-port.ts'
import { HistoryDocumentRetirementController } from './history-document-retirement.ts'

type SessionId = SessionHistoryInvalidation['sessionId']

/** Connects attested local pool publications to their product document channels. */
export class HistoryCacheRetirement {
  private readonly controller: HistoryDocumentRetirementController
  private readonly ports = new WeakMap<object, HistoryDocumentPort>()
  private readonly generations = new Map<SessionId, HistoryDocumentGeneration>()

  constructor(mainInstance: string, limits: HistoryDocumentAckLimits, private readonly maxTracked: number) {
    this.controller = new HistoryDocumentRetirementController(mainInstance, limits)
  }

  attach(client: object, port: HistoryDocumentPort): void {
    this.ports.set(client, port)
  }

  detach(port: HistoryDocumentPort): void {
    this.controller.detach(port)
  }

  acknowledge(port: HistoryDocumentPort, wait: HistoryDocumentAckWait): void {
    this.controller.acknowledge(port, wait)
  }

  scope(): undefined { return undefined }

  reset(): void {
    this.controller.reset()
    this.generations.clear()
  }

  admit(client: object, address: SessionAddress): boolean {
    const port = this.ports.get(client)
    if (port === undefined || address.kind !== 'session') return false
    const id = address.sessionId
    const active = this.generations.get(id)
    if (active !== undefined) return this.controller.admit(active, port)
    if (this.generations.size >= this.maxTracked) return false
    const generation = this.controller.open({ hostProfile: 'local', address })
    if (generation === undefined || !this.controller.admit(generation, port)) return false
    this.generations.set(id, generation)
    return true
  }

  /** Call after the pool has synchronously revoked tickets for the affected session. */
  retire(id: SessionId, signal?: AbortSignal) {
    const dispatched = new Set<object>()
    const generation = this.generations.get(id)
    if (generation === undefined) return { dispatched, result: Promise.resolve([]) }
    this.generations.delete(id)
    const result = this.controller.retire(generation, signal, (port) => { dispatched.add(port) }).then(value => [value])
    return { dispatched, result }
  }
}
