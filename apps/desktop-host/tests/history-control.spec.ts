import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { DesktopHistoryControl } from '../src/history-control.ts'

const local = { type: 'history-version', requestId: 1, sessionId: 'local', startSeq: 0, endSeq: 2, knownHistoryVersion: 'prior' }
const relay = { type: 'relay-history-page', requestId: 2, sessionId: 'zr~12345678~remote', beforeSeq: 2, throughSeq: 1,
  scope: { serverId: '12345678', cacheEpoch: 'pairing', cacheRevision: 1 }, historyChunk: { offset: 10, version: 'generation' } }
const receipt = { version: 'generation', cursor: 1, liveCursor: 1 }

it('waits for the authorized private receipt before sending its version and range', async () => {
  const pending = Promise.withResolvers<typeof receipt>()
  const lookup = vi.fn(() => pending.promise)
  const send = vi.fn(async () => {})
  const control = new DesktopHistoryControl(lookup, undefined, send)
  const read = control.receive(local)
  expect(lookup).toHaveBeenCalledExactlyOnceWith('local', { startSeq: 0, endSeq: 2 }, 'prior')
  expect(send).not.toHaveBeenCalled()
  pending.resolve(receipt)
  await read
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'history-version', requestId: 1, ...receipt })
  await control.stop()
})

it('withdraws a pending receipt when the Host revokes the Session', async () => {
  const pending = Promise.withResolvers<typeof receipt>()
  const send = vi.fn(async () => {})
  const control = new DesktopHistoryControl(() => pending.promise, undefined, send)
  const read = control.receive(local)
  control.revoke(SessionId(local.sessionId))
  pending.resolve(receipt)
  await read
  await control.stop()
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'history-version', requestId: 1, version: null })
})

it('returns a miss only for the withdrawn relay grant, even while the new grant reads the same Session', async () => {
  const pending = Promise.withResolvers<unknown>()
  const send = vi.fn(async () => {})
  const control = new DesktopHistoryControl(undefined, () => pending.promise, send)
  const old = control.receive(relay)
  const current = control.receive({ ...relay, requestId: 3, scope: { ...relay.scope, cacheRevision: 2 } })
  control.revoke(SessionId(relay.sessionId), relay.scope)
  pending.resolve({ historyVersion: 'new' })
  await Promise.all([old, current])
  await control.stop()
  expect(send).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledWith({ type: 'relay-history-page', requestId: 2 })
  expect(send).toHaveBeenCalledWith({ type: 'relay-history-page', requestId: 3, page: { historyVersion: 'new' } })
})

it('rejects malformed ranges and unversioned continuations without accessing history', async () => {
  const lookup = vi.fn(async () => receipt)
  const read = vi.fn(async () => ({}))
  const messages: object[] = []
  const control = new DesktopHistoryControl(lookup, read, async (message) => {
    messages.push(message)
  })
  expect(control.receive({ type: 'desktop-auth' })).toBeUndefined()
  await control.receive({ ...local, startSeq: 2 })
  await control.receive({ ...relay, historyChunk: { offset: 10 } })
  expect(messages).toEqual(expect.arrayContaining([
    { type: 'history-version', requestId: 1, version: null }, { type: 'relay-history-page', requestId: 2 },
  ]))
  expect(lookup).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  await control.stop()
})

it.each(['shutdown', 'cancellation'] as const)('cancels the correct relay read on %s and waits for its completion', async (action) => {
  const pending = Promise.withResolvers<unknown>()
  const read = vi.fn((_id, _scope, _through, _before, signal: AbortSignal) => pending.promise.then(() => signal.aborted))
  const send = vi.fn(async () => {})
  const control = new DesktopHistoryControl(undefined, read, send)
  void control.receive(relay)
  expect(read).toHaveBeenCalledExactlyOnceWith(relay.sessionId, relay.scope, 1, 2, expect.any(AbortSignal), undefined, relay.historyChunk)
  const signal = read.mock.calls[0]![4]
  if (action === 'cancellation') {
    await control.receive({ type: 'relay-history-page-cancel', requestId: 2 })
    expect(signal.aborted).toBe(true)
  }
  const stop = control.stop()
  expect(signal.aborted).toBe(true)
  pending.resolve({ historyVersion: 'old' })
  await stop
  expect(send).not.toHaveBeenCalled()
})
