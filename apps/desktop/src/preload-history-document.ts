import type { DesktopHistoryNotice } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'

/**
 * Deliver Main's history removal requests over a port owned by this preload document.
 * @param port - Document-specific IPC port, closed by the returned disposer.
 * @param listener - Removes retired history from the renderer before acknowledging the request.
 * @returns Disposer that invalidates pending acknowledgements and closes this port.
 */
export function listenForHistoryRetirement(
  port: Pick<MessagePort, 'onmessage' | 'postMessage' | 'close'>, listener: (notice: DesktopHistoryNotice) => void,
): () => void {
  const pending = new Set<number>()
  let latestRevision = 0
  let active = true
  port.onmessage = (event: MessageEvent<unknown>) => {
    const message = event.data
    if (typeof message !== 'object' || message === null || !('type' in message) || !('revision' in message)
      || typeof message.revision !== 'number' || !Number.isSafeInteger(message.revision)) return
    const { revision } = message
    if (message.type === 'withdraw') {
      pending.delete(revision)
      return
    }
    if (!active || message.type !== 'invalidate' || revision <= latestRevision || pending.size >= 16
      || !('sessionId' in message) || typeof message.sessionId !== 'string' || message.sessionId.length === 0) return
    const rawScope = 'scope' in message ? message.scope : undefined
    let scope: Extract<DesktopHistoryNotice, { type: 'retire-document' }>['scope']
    if (rawScope !== undefined) {
      if (typeof rawScope !== 'object' || rawScope === null
        || !('serverId' in rawScope) || typeof rawScope.serverId !== 'string'
        || !('cacheEpoch' in rawScope) || typeof rawScope.cacheEpoch !== 'string'
        || !('cacheRevision' in rawScope) || typeof rawScope.cacheRevision !== 'number' || !Number.isSafeInteger(rawScope.cacheRevision)
        || rawScope.cacheRevision < 0) return
      scope = { serverId: rawScope.serverId, cacheEpoch: rawScope.cacheEpoch, cacheRevision: rawScope.cacheRevision }
    }
    latestRevision = revision
    pending.add(revision)
    listener({
      type: 'retire-document', sessionId: message.sessionId as Extract<DesktopHistoryNotice, { type: 'retire-document' }>['sessionId'],
      ...(scope === undefined ? {} : { scope }),
      revision,
      acknowledge: () => {
        if (!active || !pending.delete(revision)) return
        port.postMessage({ type: 'acknowledge', revision })
      },
    })
  }
  return () => {
    active = false
    pending.clear()
    port.onmessage = null
    port.close()
  }
}
