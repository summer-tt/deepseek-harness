import type { SessionAddress, SessionHistoryInvalidation } from '@deepseek-ai/dsh-api-session-controller/types'
import type { HistoryDocumentAckLimits, HistoryDocumentAckWait, HistoryDocumentGeneration } from './history-document-ack.ts'
import type { HistoryDocumentPort } from './history-document-port.ts'
import { HistoryDocumentRetirementController } from './history-document-retirement.ts'

type SessionId = SessionHistoryInvalidation['sessionId']

/** Connects attested local pool publications to their product document channels. */
export class HistoryCacheRetirement {
  private readonly controller: HistoryDocumentRetirementController
  private readonly ports = new WeakMap<object, HistoryDocumentPort>()
  private readonly generations = new Map<SessionId, Map<string, HistoryDocumentGeneration>>()
  private count = 0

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

  admit(client: object, address: SessionAddress, version: string): boolean {
    const port = this.ports.get(client)
    if (port === undefined || address.kind !== 'session') return false
    const id = address.sessionId
    let versions = this.generations.get(id)
    let generation = versions?.get(version)
    if (generation === undefined) {
      if (this.count >= this.maxTracked) return false
      generation = this.controller.open({ hostProfile: 'local', address })
      if (generation === undefined || !this.controller.admit(generation, port)) return false
      if (versions === undefined) {
        versions = new Map()
        this.generations.set(id, versions)
      }
      versions.set(version, generation)
      this.count++
      return true
    }
    return this.controller.admit(generation, port)
  }

  /** Call after the pool has synchronously revoked tickets for the affected session. */
  retire(id: SessionId, signal?: AbortSignal) {
    const dispatched = new Set<object>()
    const versions = this.generations.get(id)
    if (versions === undefined) return { dispatched, result: Promise.resolve([]) }
    this.generations.delete(id)
    this.count -= versions.size
    const result = Promise.all([...versions.values()].map(generation =>
      this.controller.retire(generation, signal, (port) => { dispatched.add(port) })))
    return { dispatched, result }
  }
}
