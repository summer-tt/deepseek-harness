import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it } from 'vitest'
import { DesktopHistoryPool } from '../src/history-cache.ts'

const scope = { serverId: '1234abcd', cacheEpoch: 'grant', cacheRevision: 1 }
const address = { kind: 'session' as const, sessionId: SessionId('zr~1234abcd~history') }
const range = { startSeq: 0, endSeq: 1, throughSeq: 0 }

function fixture() {
  const pool = new DesktopHistoryPool(() => {})
  pool.reset('owner')
  const entered = Promise.withResolvers<AbortSignal>()
  const resume = Promise.withResolvers<undefined>()
  const signals: AbortSignal[] = []
  const records = [{ type: 'event', event: { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } } }]
  pool.setRelayPageReader(async (id, _scope, cursor, _before, signal) => {
    if (!signal) throw new Error('missing relay cancellation signal')
    signals.push(signal)
    entered.resolve(signal)
    await resume.promise
    if (signal.aborted) return undefined
    return { cursor, header: { version: 2, id, createdAt: 1, isSeeded: false }, records, hasMore: false, historyVersion: 'v1' }
  })
  function open() {
    const client = {}
    pool.authorize(client, 'owner')
    pool.route(client, { ...scope, available: true, routeEpoch: 'route', historyPageVersion: 4 })
    const { ticket } = pool.open(client, address, scope)!
    return {
      read: () => pool.transfers.start(client, ticket, () => pool.relayBlocks(client, ticket, range)),
      warm: () => pool.relayWarm(client, ticket, { ...range, historyVersion: 'v1' }),
      release: () => { pool.release(client, ticket, undefined, false) },
      detach: () => { pool.detach(client) },
    }
  }
  return { open, entered: entered.promise, resume: () => { resume.resolve(undefined) }, signals, records }
}

describe('Desktop relay page cancellation', () => {
  it.each(['release', 'detach'] as const)('aborts the sole physical read on ticket %s', async (action) => {
    const f = fixture()
    const document = f.open()
    const pending = document.read()
    const signal = await f.entered
    document[action]()
    const cancelled = signal.aborted
    f.resume()
    expect(await pending).toBeUndefined()
    expect(cancelled).toBe(true)
  })

  it('stops a speculative relay warm as soon as its only ticket is released', async () => {
    const f = fixture()
    const document = f.open()
    const pending = document.warm()
    const signal = await f.entered
    document.release()
    const cancelled = signal.aborted
    f.resume()
    await pending
    expect(cancelled).toBe(true)
  })

  it('continues a shared page for the remaining window after one window detaches', async () => {
    const f = fixture()
    const first = f.open()
    const second = f.open()
    const a = first.read()
    const b = second.read()
    const signal = await f.entered
    first.detach()
    const interrupted = signal.aborted
    f.resume()
    expect(await a).toBeUndefined()
    expect(await b).toMatchObject({ historyVersion: 'v1', entries: f.records })
    expect(interrupted).toBe(false)
    expect(f.signals).toHaveLength(1)
  })

  it('cancels after the final shared ticket leaves and starts a fresh read for a replacement window', async () => {
    const f = fixture()
    const first = f.open()
    const second = f.open()
    const a = first.read()
    const b = second.read()
    const signal = await f.entered
    first.release()
    const interrupted = signal.aborted
    second.detach()
    const cancelled = signal.aborted
    const c = f.open().read()
    f.resume()
    expect(await Promise.all([a, b])).toEqual([undefined, undefined])
    expect(await c).toMatchObject({ historyVersion: 'v1', entries: f.records })
    expect(interrupted).toBe(false)
    expect(cancelled).toBe(true)
    expect(f.signals).toHaveLength(2)
    expect(f.signals[1]).not.toBe(signal)
  })
})
