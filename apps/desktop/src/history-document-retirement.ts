import {
  HistoryDocumentAckCollector, type HistoryDocumentAckLimits, type HistoryDocumentAckResult,
  type HistoryDocumentAckWait, type HistoryDocumentGeneration, type HistoryDocumentRetirement, type HistoryDocumentScope,
} from './history-document-ack.ts'

interface DocumentChannel {
  invalidate(wait: HistoryDocumentAckWait): void
  withdraw?(wait: HistoryDocumentAckWait): void
}

interface PendingWait {
  finish(result: HistoryDocumentAckResult): void
}

type RetirementResult = HistoryDocumentAckResult | Extract<HistoryDocumentRetirement, { kind: 'refused' }>

/** Owns one Main instance's document identities and bounded invalidation waits. */
export class HistoryDocumentRetirementController {
  private readonly collector: HistoryDocumentAckCollector
  private documents = new WeakMap<DocumentChannel, Set<HistoryDocumentGeneration>>()
  private readonly detached = new WeakSet<DocumentChannel>()
  private holders = new WeakMap<HistoryDocumentGeneration, Set<DocumentChannel>>()
  private readonly pending = new Map<number, PendingWait>()

  constructor(mainInstance: string, limits: HistoryDocumentAckLimits) {
    this.collector = new HistoryDocumentAckCollector(mainInstance, limits, () => performance.now())
  }

  open(scope: HistoryDocumentScope): HistoryDocumentGeneration | undefined {
    return this.collector.open(scope)
  }

  /** Called at publication by Main, using the identity of the document-bound channel. */
  admit(handle: HistoryDocumentGeneration, document: DocumentChannel): boolean {
    if (this.detached.has(document) || this.collector.admit(handle, document) !== true) return false
    let handles = this.documents.get(document)
    if (handles === undefined) {
      handles = new Set()
      this.documents.set(document, handles)
    }
    handles.add(handle)
    let holders = this.holders.get(handle)
    if (holders === undefined) {
      holders = new Set()
      this.holders.set(handle, holders)
    }
    holders.add(document)
    return true
  }

  /** A permanently detached document cannot participate in any future generation. */
  detach(document: DocumentChannel): void {
    this.detached.add(document)
    const handles = this.documents.get(document)
    this.documents.delete(document)
    for (const handle of handles ?? []) {
      this.holders.get(handle)?.delete(document)
      this.finish(this.collector.remove(handle, document))
    }
  }

  /** The caller must resolve the sender from its bound channel before calling this method. */
  acknowledge(document: DocumentChannel, wait: HistoryDocumentAckWait): boolean {
    if (this.detached.has(document) || !this.documents.has(document)) return false
    const receipt = this.collector.acknowledge(wait, document)
    this.finish(receipt.result)
    return receipt.counted
  }

  /** Retire before dispatch so a late publication cannot add a holder to the wait. */
  async retire(
    handle: HistoryDocumentGeneration, signal?: AbortSignal, dispatched?: (document: DocumentChannel) => void,
  ): Promise<RetirementResult> {
    const holders = [...this.holders.get(handle) ?? []]
    this.holders.delete(handle)
    const retirement = this.collector.retire(handle)
    if (retirement.kind !== 'pending') {
      for (const holder of holders) this.documents.get(holder)?.delete(handle)
      return retirement.kind === 'settled' ? retirement.result : retirement
    }
    const { wait } = retirement
    const result = Promise.withResolvers<HistoryDocumentAckResult>()
    const notified = new Set<DocumentChannel>()
    const expire = (): void => { this.finish(this.collector.expire(wait)) }
    const timer = setTimeout(expire, this.collector.limits.deadlineMs)
    this.pending.set(wait.revision, {
      finish: (value) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', expire)
        for (const holder of holders) this.documents.get(holder)?.delete(handle)
        result.resolve(value)
        if (value.outcome === 'confirmed') return
        for (const holder of notified) {
          if (this.detached.has(holder)) continue
          try { holder.withdraw?.(wait) } catch (_withdrawError) { /* Main has already refused confirmation. */ }
        }
      },
    })
    signal?.addEventListener('abort', expire, { once: true })
    if (signal?.aborted) expire()
    for (const holder of holders) {
      if (!this.pending.has(wait.revision)) break
      if (this.detached.has(holder)) continue
      notified.add(holder)
      try {
        holder.invalidate(wait)
        dispatched?.(holder)
      } catch {
        // A failed dispatch does not prove the document closed or applied the invalidation.
        expire()
      }
    }
    return result.promise
  }

  reset(): void {
    for (const result of this.collector.reset()) this.finish(result)
    this.documents = new WeakMap()
    this.holders = new WeakMap()
  }

  close(): void {
    for (const result of this.collector.replaceMain()) this.finish(result)
    this.documents = new WeakMap()
    this.holders = new WeakMap()
  }

  private finish(result: HistoryDocumentAckResult | undefined): void {
    if (result === undefined) return
    const pending = this.pending.get(result.revision)
    if (pending === undefined) return
    this.pending.delete(result.revision)
    pending.finish(result)
  }
}
