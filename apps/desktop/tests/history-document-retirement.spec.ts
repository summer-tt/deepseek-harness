import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HistoryDocumentAckWait, HistoryDocumentScope } from '../src/history-document-ack.ts'
import { HistoryCacheRetirement } from '../src/history-cache-retirement.ts'
import type { HistoryDocumentPort } from '../src/history-document-port.ts'
import { HistoryDocumentRetirementController } from '../src/history-document-retirement.ts'

const scope: HistoryDocumentScope = { hostProfile: 'host', address: { kind: 'session', sessionId: SessionId('history') } }
const limits = { deadlineMs: 40, maxRetiredPerScope: 1, maxRetiredTotal: 2 }
const document = () => ({
  invalidate: vi.fn<(wait: HistoryDocumentAckWait) => void>(),
  withdraw: vi.fn<(wait: HistoryDocumentAckWait) => void>(),
})

describe('history document retirement', () => {
  it('captures holders before dispatch and accepts only the bound document', async () => {
    const controller = new HistoryDocumentRetirementController('main', limits)
    const generation = controller.open(scope)!
    const one = document()
    const two = document()
    const replacement = document()
    expect(controller.admit(generation, one)).toBe(true)
    expect(controller.admit(generation, two)).toBe(true)
    const pending = controller.retire(generation)
    const wait = one.invalidate.mock.calls[0]![0]
    expect(two.invalidate).toHaveBeenCalledWith(wait)
    expect(controller.admit(generation, replacement)).toBe(false)
    expect(controller.acknowledge(replacement, wait)).toBe(false)
    controller.detach(one)
    expect(controller.acknowledge(one, wait)).toBe(false)
    expect(controller.admit(controller.open(scope)!, one)).toBe(false)
    expect(controller.acknowledge(two, wait)).toBe(true)
    await expect(pending).resolves.toMatchObject({ outcome: 'confirmed', holders: 2, acknowledged: 1 })
    expect(two.withdraw).not.toHaveBeenCalled()
  })

  it('settles unconfirmed on the deadline and ignores a later acknowledgement', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      const controller = new HistoryDocumentRetirementController('main', limits)
      const generation = controller.open(scope)!
      const one = document()
      expect(controller.admit(generation, one)).toBe(true)
      const pending = controller.retire(generation)
      await vi.advanceTimersByTimeAsync(limits.deadlineMs)
      await expect(pending).resolves.toMatchObject({ outcome: 'unconfirmed', acknowledged: 0 })
      const wait = one.invalidate.mock.calls[0]![0]
      expect(one.withdraw).toHaveBeenCalledExactlyOnceWith(wait)
      expect(controller.acknowledge(one, wait)).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('reports an abort even if its recipient tries to acknowledge during dispatch', async () => {
    const controller = new HistoryDocumentRetirementController('main', limits)
    const abort = new AbortController()
    const generation = controller.open(scope)!
    const one = document()
    const two = document()
    one.invalidate.mockImplementation((wait) => {
      abort.abort()
      expect(controller.acknowledge(one, wait)).toBe(false)
    })
    expect(controller.admit(generation, one)).toBe(true)
    expect(controller.admit(generation, two)).toBe(true)
    await expect(controller.retire(generation, abort.signal)).resolves.toMatchObject({ outcome: 'unconfirmed' })
    expect(one.withdraw).toHaveBeenCalledExactlyOnceWith(one.invalidate.mock.calls[0]![0])
    expect(two.invalidate).not.toHaveBeenCalled()
    expect(two.withdraw).not.toHaveBeenCalled()
  })

  it('does not treat a dispatch failure as a detached document', async () => {
    const controller = new HistoryDocumentRetirementController('main', limits)
    const generation = controller.open(scope)!
    const one = document()
    one.invalidate.mockImplementation(() => { throw new Error('port unavailable') })
    expect(controller.admit(generation, one)).toBe(true)
    await expect(controller.retire(generation)).resolves.toMatchObject({ outcome: 'unconfirmed', holders: 1 })
  })

  it('captures only holders using the retired remote cache authorization', async () => {
    const retirement = new HistoryCacheRetirement('main', limits, 4)
    const id = SessionId('shared-history')
    const address = { kind: 'session', sessionId: id } as const
    const remote = { serverId: '12345678', cacheEpoch: 'pairing', cacheRevision: 1 }
    const newer = { ...remote, cacheRevision: 2 }
    const ports = [document(), document(), document(), document()]
    const scopes = [remote, newer, { ...remote, serverId: '87654321' }, undefined]
    for (const [index, port] of ports.entries()) {
      const client = {}
      retirement.attach(client, port as unknown as HistoryDocumentPort)
      expect(retirement.admit(client, address, scopes[index])).toBe(true)
    }
    const pending = retirement.retire(id, undefined, remote)
    const wait = ports[0]!.invalidate.mock.calls[0]![0]
    expect(retirement.scope(wait)).toEqual(remote)
    expect(pending.dispatched).toEqual(new Set([ports[0]]))
    for (const port of ports.slice(1)) expect(port.invalidate).not.toHaveBeenCalled()
    retirement.acknowledge(ports[0] as unknown as HistoryDocumentPort, wait)
    await expect(pending.result).resolves.toMatchObject([{ outcome: 'confirmed', holders: 1, acknowledged: 1 }])
  })

  it('withdraws active waits when Main closes', async () => {
    const controller = new HistoryDocumentRetirementController('main', limits)
    const generation = controller.open(scope)!
    const one = document()
    expect(controller.admit(generation, one)).toBe(true)
    const result = controller.retire(generation)
    controller.close()
    await expect(result).resolves.toMatchObject({ outcome: 'unavailable' })
    expect(one.withdraw).toHaveBeenCalledExactlyOnceWith(one.invalidate.mock.calls[0]![0])
    expect(controller.open(scope)).toBeUndefined()
    expect(controller.acknowledge(one, one.invalidate.mock.calls[0]![0])).toBe(false)
  })
})
