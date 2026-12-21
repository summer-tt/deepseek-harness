import { HarnessError } from '@deepseek-ai/dsh-error'
import type { MessagePortMain } from 'electron'
import type { DesktopHistoryScope } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { HistoryDocumentAckWait } from './history-document-ack.ts'

/** One transferred Electron port represents one renderer document. */
export class HistoryDocumentPort {
  private readonly outstanding = new Map<number, HistoryDocumentAckWait>()
  private closed = false

  constructor(
    private readonly port: MessagePortMain,
    private readonly accept: (wait: HistoryDocumentAckWait) => void,
    private readonly onClose: () => void,
    private readonly resolveScope: (wait: HistoryDocumentAckWait) => DesktopHistoryScope | undefined,
  ) {
    port.on('message', ({ data }: { data: unknown }) => {
      if (this.closed || typeof data !== 'object' || data === null || !('type' in data)
        || data.type !== 'acknowledge' || !('revision' in data) || typeof data.revision !== 'number') return
      const wait = this.outstanding.get(data.revision)
      if (wait === undefined) return
      this.outstanding.delete(data.revision)
      this.accept(wait)
    })
    port.once('close', () => { this.close() })
    port.start()
  }

  invalidate(wait: HistoryDocumentAckWait): void {
    if (this.closed || this.outstanding.size >= 16 || this.outstanding.has(wait.revision)) throw new HarnessError('History document port unavailable', 'DESKTOP_HISTORY_PORT_UNAVAILABLE')
    const { address } = wait.scope
    const scope = this.resolveScope(wait)
    this.outstanding.set(wait.revision, wait)
    try {
      this.port.postMessage({ type: 'invalidate', revision: wait.revision,
        sessionId: address.kind === 'session' ? address.sessionId : address.childSessionId, scope })
    } catch (error) {
      this.outstanding.delete(wait.revision)
      throw error
    }
  }

  withdraw(wait: HistoryDocumentAckWait): void {
    if (this.outstanding.get(wait.revision) !== wait) return
    this.outstanding.delete(wait.revision)
    this.port.postMessage({ type: 'withdraw', revision: wait.revision })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.outstanding.clear()
    try { this.port.close() } finally { this.onClose() }
  }
}
