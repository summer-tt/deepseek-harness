import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ISession, SessionBinding, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { describe, expect, it, vi } from 'vitest'
import { SessionOutbox, showOutboxRow } from '../src/client/outbox/session-outbox.ts'

const ID = SessionId('outbox-target')
const ACCEPTED = { ok: true, value: { accepted: true } } as const

function setup() {
  const snapshots = createSnapshotStore<Partial<SessionSnapshot>>({ parkedHistoryOwner: 'owner' as never, promptHistoryOwner: 'owner' as never })
  const events = createSnapshotStore<{ entries: readonly unknown[] }>({ entries: [{ event: { type: 'turn/start', seq: SessionSeq(42), time: 101 } }] })
  const inbox = createSnapshotStore<unknown>(undefined)
  const prompt = vi.fn<ISession['prompt']>().mockResolvedValue(ACCEPTED)
  const beginSubmission = vi.fn()
  const release = vi.fn()
  const session = {
    getSnapshot: () => snapshots.getSnapshot(),
    subscribe: (notify: () => void) => snapshots.subscribe(notify),
    prompt: prompt as ISession['prompt'],
    beginSubmission: beginSubmission as ISession['beginSubmission'],
    projections: { faceOf: () => inbox } as ISession['projections'],
  }
  const eventSource = {
    getSnapshot: () => events.getSnapshot(),
    subscribe: (notify: () => void) => events.subscribe(notify),
  }
  const binding = { sessionId: ID, session, eventSource } as SessionBinding
  const sessions = { binding: () => binding, retain: () => ({
    sessionId: ID, binding, ready: Promise.resolve(binding), release, [Symbol.dispose]: release,
  }) }
  const outbox = new SessionOutbox(sessions)
  outbox.authorize('owner')
  outbox.suspend()
  const recover = () => { outbox.authorize('owner') }
  const proveTarget = () => { snapshots.set({ mutationAuthority: 'owner' as never, promptHistoryOwner: 'owner' as never }) }
  const entries = () => outbox.queue.snapshotFor(ID).getSnapshot()
  return { outbox, prompt, beginSubmission, release, recover, proveTarget, entries, events, inbox }
}

const settled = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })

describe('offline Session prompt delivery', () => {
  it('keeps the same explicit quote in the local echo and prompt after an offline edit', async () => {
    const { outbox, prompt, beginSubmission, recover, proveTarget, entries } = setup()
    outbox.stage(ID, '> one\n\n> literal', 'queue', [{ start: 0, end: 5 }])
    const text = '🚲\n\n> one\n\n> literal'
    const quoteRanges = [{ start: 4, end: 9 }]
    expect(outbox.edit(ID, entries()[0]!.id, text, 'queue')).toBe(true)
    recover()
    proveTarget()
    await settled()
    expect(beginSubmission).toHaveBeenCalledWith(expect.objectContaining({ text, quoteRanges }))
    expect(prompt.mock.calls[0]?.[0]).toStrictEqual([{ type: 'text', text, quoteRanges }])
  })

  it('tracks an ordinary online send on its own Session and keeps waiting and refused rows actionable', async () => {
    const { outbox, prompt, recover, proveTarget, entries } = setup()
    const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<ISession['prompt']>>>()
    prompt.mockReturnValueOnce(promise)
    recover()
    proveTarget()
    const sending = outbox.onlineSend(ID)
    expect(outbox.onlineSend(ID)).toBe(sending)
    const changes: Array<ReturnType<typeof sending.getSnapshot>> = []
    const unsubscribe = sending.subscribe(() => { changes.push(sending.getSnapshot()) })

    expect(outbox.stage(ID, 'online', 'queue')).toBe(true)
    const [first] = entries()
    expect(entries().filter(showOutboxRow)).toEqual([])
    await settled()
    expect(sending.getSnapshot()).toBe(first?.id)
    expect(entries().filter(showOutboxRow)).toEqual([])

    expect(outbox.stage(ID, 'next draft', 'queue')).toBe(true)
    const [next] = entries().filter(showOutboxRow)
    expect(next).toMatchObject({ payload: { text: 'next draft' }, state: 'pending', editable: true })
    expect(outbox.edit(ID, next!.id, 'edited next draft', 'queue')).toBe(true)
    resolve({ ok: false, error: { code: 'session/model-unavailable', message: 'unavailable' } } as Awaited<ReturnType<ISession['prompt']>>)
    await settled()
    expect(sending.getSnapshot()).toBeUndefined()
    expect(entries().filter(showOutboxRow)).toMatchObject([
      { id: first?.id, state: 'blocked', editable: true },
      { id: next?.id, state: 'pending', editable: true },
    ])
    expect(changes).toContain(first?.id)
    unsubscribe()
    const count = changes.length
    outbox.clear()
    expect(changes).toHaveLength(count)
  })

  it('waits for the target follow, then submits edited rows in order with the original turn guard', async () => {
    const { outbox, prompt, recover, proveTarget, entries, release } = setup()
    expect(outbox.stage(ID, 'first', 'queue')).toBe(true)
    expect(outbox.stage(ID, 'second', 'steer')).toBe(true)
    const [first, second] = entries()
    expect(outbox.edit(ID, first!.id, 'edited', 'queue')).toBe(true)
    recover()
    await settled()
    expect(prompt).not.toHaveBeenCalled()
    proveTarget()
    await settled()
    expect(prompt.mock.calls.map(([parts, mode, , id, turn]) => [parts, mode, id, turn])).toEqual([
      [[{ type: 'text', text: 'edited' }], 'queue', first!.id, undefined],
      [[{ type: 'text', text: 'second' }], 'steer', second!.id, { startSeq: 42 }],
    ])
    expect(entries()).toEqual([])
    expect(release).toHaveBeenCalledOnce()
  })

  it.each(['journal', 'inbox'] as const)('resolves an interrupted admission from the fresh %s without resending', async (evidence) => {
    const { outbox, prompt, recover, proveTarget, events, entries, inbox } = setup()
    prompt.mockImplementationOnce(async (_parts, _mode, signal) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => { reject(new Error('transport lost')) }, { once: true })
    }))
    outbox.stage(ID, 'lost receipt', 'queue')
    outbox.stage(ID, 'next', 'queue')
    const [first, second] = entries()
    proveTarget()
    recover()
    await settled()
    outbox.suspend()
    await settled()
    expect(entries()[0]).toMatchObject({ state: 'ambiguous', editable: false })
    recover()
    await settled()
    expect(prompt).toHaveBeenCalledOnce()
    const accepted = { source: { kind: 'user', rpcId: first!.id } }
    if (evidence === 'inbox') inbox.set({ 'next-step': [], 'next-turn': [accepted] })
    else events.set({ entries: [{ event: { type: 'user/message', data: accepted } }] })
    await settled()
    expect(prompt.mock.calls.map(call => call[3])).toEqual([first!.id, second!.id])
    expect(entries()).toEqual([])
  })

  it('blocks steer when the durable turn at the same sequence was replaced', async () => {
    const { outbox, prompt, recover, proveTarget, events, entries } = setup()
    outbox.stage(ID, 'steer only the original turn', 'steer')
    const [entry] = entries()
    events.set({ entries: [{ event: { type: 'turn/start', seq: SessionSeq(42), time: 102 } }] })
    recover()
    proveTarget()
    await settled()
    expect(prompt).not.toHaveBeenCalled()
    expect(entries()[0]).toMatchObject({ state: 'blocked', reason: 'turn-ended' })
    expect(outbox.edit(ID, entry!.id, 'as queue', 'queue')).toBe(true)
    expect(outbox.retry(ID, entry!.id)).toBe(true)
    await settled()
    expect(prompt).toHaveBeenCalledOnce()
  })

  it('clears unsent data when the owner changes before a Session is revalidated', async () => {
    const { outbox, prompt, proveTarget, entries, release } = setup()
    outbox.stage(ID, 'old owner only', 'queue')
    outbox.authorize('new owner')
    proveTarget()
    await settled()
    expect(entries()).toEqual([])
    expect(prompt).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })
})
