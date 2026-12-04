import { expect, it, vi } from 'vitest'
import { listenForHistoryRetirement } from '../src/preload-history-document.ts'

it('sends one ACK per request and ignores callbacks after withdrawal or document disposal', () => {
  let deliver: ((event: MessageEvent<unknown>) => void) | null = null
  const postMessage = vi.fn()
  const close = vi.fn()
  const port = {
    set onmessage(listener: typeof deliver) { deliver = listener },
    postMessage,
    close,
  } as unknown as MessagePort
  const listener = vi.fn<Parameters<typeof listenForHistoryRetirement>[1]>()
  const dispose = listenForHistoryRetirement(port, listener)
  const send = (data: unknown) => { deliver?.({ data } as MessageEvent<unknown>) }
  const invalidate = (revision: number) => send({ type: 'invalidate', revision, sessionId: 'session', scope: { serverId: 'abcd1234', cacheEpoch: 'current', cacheRevision: 1 } })
  invalidate(1)
  invalidate(1)
  invalidate(2)
  invalidate(3)
  expect(listener).toHaveBeenCalledTimes(3)
  const [first, withdrawn, closing] = listener.mock.calls.map(([notice]) => {
    if (notice.type !== 'retire-document') throw new Error('unexpected notice')
    return notice.acknowledge
  })
  first?.()
  first?.()
  send({ type: 'withdraw', revision: 2 })
  withdrawn?.()
  dispose()
  closing?.()
  expect(postMessage.mock.calls).toEqual([[{ type: 'acknowledge', revision: 1 }]])
  expect(close).toHaveBeenCalledOnce()
})
