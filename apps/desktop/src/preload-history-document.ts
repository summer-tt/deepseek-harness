import type { DesktopHistoryNotice } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'

/** Deliver Main's history removal requests over a port owned by this preload document. */
export function listenForHistoryRetirement(port: MessagePort, listener: (notice: DesktopHistoryNotice) => void): () => void {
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
    const scope = 'scope' in message ? message.scope : undefined
    if (scope !== undefined && (typeof scope !== 'object' || scope === null
      || !('serverId' in scope) || typeof scope.serverId !== 'string'
      || !('cacheEpoch' in scope) || typeof scope.cacheEpoch !== 'string'
      || !('cacheRevision' in scope) || typeof scope.cacheRevision !== 'number' || !Number.isSafeInteger(scope.cacheRevision)
      || scope.cacheRevision < 0)) return
    latestRevision = revision
    pending.add(revision)
    listener({
      type: 'retire-document', sessionId: message.sessionId as Extract<DesktopHistoryNotice, { type: 'retire-document' }>['sessionId'],
      ...(scope === undefined ? {} : {
        scope: { serverId: scope.serverId, cacheEpoch: scope.cacheEpoch, cacheRevision: scope.cacheRevision },
      }),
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
