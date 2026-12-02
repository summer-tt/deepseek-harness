import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { OfflineOutbox, type OutboxDelivery, type OutboxEntry } from '../src/client/outbox/store.ts'

const A = SessionId('session-a')
const B = SessionId('session-b')
const ACCEPTED = { kind: 'accepted' } as const
const DEFERRED = { kind: 'deferred' } as const
const REFUSED = { kind: 'blocked', reason: 'steer-expired' } as const
const UNCONFIRMED = { kind: 'ambiguous', reason: 'response-lost' } as const

type Payload = { readonly text: string; readonly mode: 'queue' | 'steer' }

function prompt(text: string, mode: Payload['mode'] = 'queue'): Payload {
  return { text, mode }
}

function setup() {
  const attempts: {
    entry: OutboxEntry<Payload>
    signal: AbortSignal
    complete: (result: OutboxDelivery) => void
    fail: (reason: Error) => void
  }[] = []
  const deliver = vi.fn((entry: OutboxEntry<Payload>, signal: AbortSignal) => {
    const { promise, resolve, reject } = Promise.withResolvers<OutboxDelivery>()
    attempts.push({ entry, signal, complete: resolve, fail: reject })
    return promise
  })
  const outbox = new OfflineOutbox({ deliver })
  return { outbox, attempts, deliver }
}

async function flush(): Promise<void> {
  // The callback settles in a promise reaction, then the next drain runs.
  await Promise.resolve()
  await Promise.resolve()
}

describe('offline outbox', () => {
  it('edits and removes pending entries while paused and preserves FIFO per Session', async () => {
    const { outbox, attempts, deliver } = setup()
    const source = outbox.snapshotFor(A)
    const changed = vi.fn()
    const unsubscribe = source.subscribe(changed)
    expect(outbox.snapshotFor(A)).toBe(source)
    const first = outbox.enqueue(A, prompt('first', 'steer'))
    const remove = outbox.enqueue(A, prompt('remove'))
    const second = outbox.enqueue(A, prompt('second'))
    expect(outbox.sessionIds()).toEqual([A])
    expect(outbox.edit(B, first.id, prompt('wrong session'))).toBe(false)
    expect(outbox.edit(A, first.id, prompt('edited'))).toBe(true)
    expect(outbox.remove(A, remove.id)).toBe(true)
    expect(outbox.remove(A, remove.id)).toBe(false)
    await flush()
    expect(deliver).not.toHaveBeenCalled()
    expect(source.getSnapshot().map(row => row.id)).toEqual([first.id, second.id])
    expect(changed).toHaveBeenCalledTimes(5)
    unsubscribe()

    outbox.resume(A)
    await flush()
    expect(attempts[0]?.entry).toMatchObject({ id: first.id, payload: prompt('edited'), state: 'sending', editable: false })
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(outbox.edit(A, first.id, prompt('in flight'))).toBe(false)
    expect(outbox.remove(A, first.id)).toBe(false)
    expect(outbox.retry(A, second.id)).toBe(false)
    expect(outbox.resolve(A, second.id, 'accepted')).toBe(false)
    attempts[0]?.complete(ACCEPTED)
    await flush()
    expect(attempts[1]?.entry.id).toBe(second.id)
    attempts[1]?.complete(ACCEPTED)
    await flush()
    expect(source.getSnapshot()).toEqual([])
    expect(outbox.sessionIds()).toEqual([])
  })

  it('admits one eligible head globally, even across different Sessions', async () => {
    const { outbox, attempts, deliver } = setup()
    outbox.snapshotFor(B)
    outbox.resume(A)
    outbox.resume(B)
    const a1 = outbox.enqueue(A, prompt('a1'))
    const b1 = outbox.enqueue(B, prompt('b1'))
    expect(a1.waited).toBeUndefined()
    expect(b1.waited).toBe(true)
    await flush()
    const a2 = outbox.enqueue(A, prompt('a2'))
    expect(a2.waited).toBe(true)
    expect(attempts.map(({ entry }) => entry.id)).toEqual([a1.id])
    attempts[0]?.complete(ACCEPTED)
    await flush()
    expect(attempts.map(({ entry }) => entry.id)).toEqual([a1.id, b1.id])
    attempts[1]?.complete(ACCEPTED)
    await flush()
    expect(attempts.map(({ entry }) => entry.id)).toEqual([a1.id, b1.id, a2.id])
    attempts[2]?.complete(ACCEPTED)
    await flush()
    expect(deliver).toHaveBeenCalledTimes(3)
  })

  it('leaves a refused steer editable and requires explicit retry after its intent changes', async () => {
    const { outbox, attempts, deliver } = setup()
    const steer = outbox.enqueue(A, prompt('adjust', 'steer'))
    outbox.enqueue(A, prompt('next'))
    outbox.resume(A)
    await flush()
    attempts[0]?.complete(REFUSED)
    await flush()
    expect(outbox.snapshotFor(A).getSnapshot()[0]).toMatchObject({ state: 'blocked', editable: true, reason: 'steer-expired' })
    outbox.resume(A)
    outbox.edit(A, steer.id, prompt('adjust'))
    await flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(outbox.retry(A, steer.id)).toBe(true)
    await flush()
    expect(attempts[1]?.entry).toMatchObject({ id: steer.id, payload: prompt('adjust') })
    attempts[1]?.complete(ACCEPTED)
    await flush()
    expect(attempts[2]?.entry.payload.text).toBe('next')
  })

  it('pauses an ambiguous head and retries only the original identity and payload', async () => {
    const { outbox, attempts, deliver } = setup()
    const first = outbox.enqueue(A, prompt('preserve'))
    outbox.enqueue(A, prompt('next'))
    outbox.resume(A)
    await flush()
    attempts[0]?.complete(UNCONFIRMED)
    await flush()
    expect(outbox.snapshotFor(A).getSnapshot()[0]).toMatchObject({ state: 'ambiguous', editable: false, reason: 'response-lost' })
    expect(outbox.edit(A, first.id, prompt('different'))).toBe(false)
    outbox.resume(A)
    await flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(outbox.retry(A, first.id)).toBe(true)
    expect(outbox.edit(A, first.id, prompt('different'))).toBe(false)
    await flush()
    expect(attempts[1]?.entry).toMatchObject({ id: first.id, payload: prompt('preserve') })
    attempts[1]?.complete(REFUSED)
    await flush()
    expect(outbox.snapshotFor(A).getSnapshot()[0]).toMatchObject({ state: 'ambiguous', editable: false })
    expect(outbox.resolve(A, first.id, 'not-accepted')).toBe(true)
    expect(outbox.edit(A, first.id, prompt('different'))).toBe(true)
    expect(outbox.remove(A, first.id)).toBe(true)
    await flush()
    expect(attempts[2]?.entry.payload.text).toBe('next')
  })

  it('waits through an abort and uses an independent receipt even if the old call rejects', async () => {
    const { outbox, attempts, deliver } = setup()
    const first = outbox.enqueue(A, prompt('a1'))
    outbox.enqueue(A, prompt('a2'))
    outbox.enqueue(B, prompt('b1'))
    outbox.resume(A)
    await flush()
    expect(outbox.resolve(A, first.id, 'not-accepted')).toBe(false)
    outbox.pause()
    expect(attempts[0]?.signal.aborted).toBe(true)
    outbox.resume(B)
    expect(outbox.resolve(A, first.id, 'accepted')).toBe(true)
    await flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    attempts[0]?.fail(new Error('carrier closed'))
    await flush()
    expect(attempts[1]?.entry.payload.text).toBe('b1')
    expect(outbox.snapshotFor(A).getSnapshot()[0]?.payload.text).toBe('a2')
  })

  it('keeps an unconfirmed receipt after an abort, while other Sessions can continue', async () => {
    const { outbox, attempts } = setup()
    const first = outbox.enqueue(A, prompt('a1'))
    outbox.enqueue(A, prompt('a2'))
    outbox.enqueue(B, prompt('b1'))
    outbox.resume(A)
    outbox.resume(B)
    await flush()
    outbox.pause(A)
    attempts[0]?.fail(new Error('carrier closed'))
    await flush()
    expect(outbox.snapshotFor(A).getSnapshot()[0]).toMatchObject({ id: first.id, state: 'ambiguous', reason: 'aborted' })
    expect(attempts[1]?.entry.payload.text).toBe('b1')
    outbox.resume(A)
    expect(outbox.remove(A, first.id)).toBe(true)
    attempts[1]?.complete(ACCEPTED)
    await flush()
    expect(attempts[2]?.entry.payload.text).toBe('a2')
  })

  it('waits for a fresh resume after deferral and preserves a resume that arrived during teardown', async () => {
    const { outbox, attempts, deliver } = setup()
    const first = outbox.enqueue(A, prompt('first'))
    outbox.resume(A)
    await flush()
    attempts[0]?.complete(DEFERRED)
    await flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(outbox.snapshotFor(A).getSnapshot()[0]).toMatchObject({ id: first.id, state: 'pending', editable: true })
    outbox.resume(A)
    await flush()
    outbox.pause(A)
    outbox.resume(A)
    attempts[1]?.complete(DEFERRED)
    await flush()
    expect(attempts[2]?.entry.id).toBe(first.id)
    attempts[2]?.fail(new Error('unknown before result'))
    await flush()
    expect(outbox.snapshotFor(A).getSnapshot()[0]).toMatchObject({ id: first.id, state: 'ambiguous', reason: 'delivery-error' })
  })

  it('ignores late completion after the target authority is withdrawn', async () => {
    const { outbox, attempts, deliver } = setup()
    const source = outbox.snapshotFor(A)
    outbox.pause(B)
    outbox.enqueue(A, prompt('old owner'))
    outbox.enqueue(B, prompt('other target'))
    outbox.resume(A)
    await flush()
    outbox.clear(A)
    const replacement = outbox.enqueue(A, prompt('new owner'))
    await flush()
    expect(source.getSnapshot().map(entry => entry.id)).toEqual([replacement.id])
    expect(outbox.snapshotFor(B).getSnapshot()).toHaveLength(1)
    expect(attempts[0]?.signal.aborted).toBe(true)
    attempts[0]?.complete(ACCEPTED)
    await flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(source.getSnapshot()[0]?.id).toBe(replacement.id)
    outbox.clear()
    expect(outbox.sessionIds()).toEqual([])
  })

  it('does not invoke a callback if a synchronous observer pauses its sending transition', async () => {
    const { outbox, deliver } = setup()
    const source = outbox.snapshotFor(A)
    const stop = source.subscribe(() => {
      if (source.getSnapshot()[0]?.state === 'sending') outbox.pause(A)
    })
    outbox.enqueue(A, prompt('stay local'))
    outbox.resume(A)
    await flush()
    expect(deliver).not.toHaveBeenCalled()
    expect(source.getSnapshot()[0]?.state).toBe('pending')
    stop()
    outbox.resume(A)
    await flush()
    expect(deliver).toHaveBeenCalledTimes(1)
  })
})
