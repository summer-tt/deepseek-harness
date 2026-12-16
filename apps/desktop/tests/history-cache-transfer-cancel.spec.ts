import type { DesktopHistoryWindow } from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, it } from 'vitest'
import { DesktopHistoryPool } from '../src/history-cache.ts'

it.each([false, true])('retires a partial IPC read with a second relay consumer=%s', async (shared) => {
  const pool = new DesktopHistoryPool(() => {})
  const scope = { serverId: '1234abcd', cacheEpoch: 'grant', cacheRevision: 1 }
  const address = { kind: 'session' as const, sessionId: SessionId('zr~1234abcd~large') }
  const header = { id: address.sessionId, version: 2, createdAt: 0, isSeeded: false }
  const entries: DesktopHistoryWindow['entries'] = Array.from({ length: 257 }, (_, seq) => ({
    type: 'event', event: { type: 'user/message', seq, time: seq, surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: seq === 0 ? 'a'.repeat(1_150_000) : 'b' }] } },
  }))
  pool.reset('owner')
  const waiting = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<undefined>()
  let lastPageReads = 0
  pool.setRelayPageReader(async (_id, _scope, cursor, end, signal) => {
    if (end === 257) {
      lastPageReads++
      if (!signal) throw new Error('Expected a cancellable relay request')
      waiting.resolve(signal)
      // An already sent page can still arrive after the consumer cancels.
      await release.promise
    }
    const start = end === 257 ? 256 : 0
    return { cursor, header, hasMore: start > 0, records: entries.slice(start, end), historyVersion: 'v1' }
  })
  function open(client: object) {
    pool.authorize(client, 'owner')
    pool.route(client, { ...scope, routeEpoch: 'route', historyPageVersion: 4, available: true })
    return pool.open(client, address, scope)!.ticket
  }
  const client = {}
  const ticket = open(client)
  const second = {}
  const other = open(second)
  const request = { startSeq: 0, endSeq: 257, throughSeq: 256 }
  let pending = pool.transfers.start(client, ticket, (signal: AbortSignal) =>
    pool.relayBlocks(client, ticket, request, undefined, signal))
  let transfer: number | undefined
  let remaining: ReturnType<DesktopHistoryPool['relaySeek']> | undefined
  try {
    for (let index = 1; ; index++) {
      const reply = await Promise.race([waiting.promise, pending])
      if (reply instanceof AbortSignal) {
        if (transfer === undefined) throw new Error('Expected a transfer before requesting the second page')
        expect(pool.preview(client, ticket)).toBeUndefined()
        const weight = pool.usage(client).usedBytes
        if (shared) remaining = pool.relaySeek(second, other, { ...request, startSeq: 256 })
        pool.transfers.cancel(client, ticket, transfer)
        const abortedAtCancel = reply.aborted
        release.resolve(undefined)
        expect(await pending).toBeUndefined()
        if (shared) {
          expect((await remaining)?.entries).toEqual(entries.slice(256))
          expect(pool.preview(second, other)?.entries.at(-1)?.event.seq).toBe(256)
        } else {
          expect.soft(pool.usage(client).usedBytes).toBe(weight)
          expect.soft(pool.preview(client, ticket) === undefined).toBe(true)
        }
        expect(lastPageReads).toBe(1)
        expect(abortedAtCancel).toBe(!shared)
        break
      }
      if (!reply || !('transferId' in reply) || reply.done) throw new Error('Missing history transfer before the second page')
      expect(reply.index).toBe(index - 1)
      transfer = reply.transferId
      pending = pool.transfers.pull(client, ticket, transfer, index)
    }
  } finally {
    if (transfer !== undefined) pool.transfers.cancel(client, ticket, transfer)
    release.resolve(undefined)
    await Promise.allSettled([pending, remaining])
    pool.reset()
  }
})
