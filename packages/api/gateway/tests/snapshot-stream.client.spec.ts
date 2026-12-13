import { describe, expect, it, vi } from 'vitest'
import {
  RemoteSnapshotStream,
  RemoteStream,
  RemoteStreamCarrierError,
  type RemoteStreamItem,
} from '../src/client/index.ts'

type Value = { readonly kind: 'snapshot'; readonly n: number } | { readonly kind: 'delta'; readonly n: number }

interface Generation {
  readonly values?: readonly (Value | Promise<Value>)[]
  readonly terminal?: Error
  readonly hold?: boolean
}

const GENERATION = { id: 1, host: { home: '/home/fixture' } }

const snapshot = (n: number): Value => ({ kind: 'snapshot', n })
const delta = (n: number): Value => ({ kind: 'delta', n })

function scripted(generations: Generation[]) {
  return (signal: AbortSignal): AsyncIterable<Value> => ({
    async * [Symbol.asyncIterator](): AsyncIterator<Value> {
      const generation = generations.shift()
      if (generation === undefined) throw new Error('fixture has no snapshot generation')
      for (const value of generation.values ?? []) yield await value
      if (generation.terminal !== undefined) throw generation.terminal
      if (generation.hold === true && !signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    },
  })
}

function fixture(generations: Generation[]) {
  return observe(new RemoteStream<Value>({
    generation: {
      getSnapshot: () => GENERATION,
      subscribe: () => () => {},
    },
  }, {
    name: 'fixture snapshot',
    open: scripted(generations),
    ended: accepted => accepted
      ? new RemoteStreamCarrierError('accepted snapshot generation ended')
      : new Error('snapshot generation ended before its opening snapshot'),
  }))
}

function observe(stream: RemoteStream<Value>) {
  const calls: string[] = []
  let changed = Promise.withResolvers<undefined>()
  const record = (call: string) => {
    calls.push(call)
    changed.resolve(undefined)
    changed = Promise.withResolvers<undefined>()
  }
  const failure = Promise.withResolvers<undefined>()
  const failed = vi.fn(() => { failure.resolve(undefined) })
  const consumer = new RemoteSnapshotStream<Value, Value>(stream, {
    name: 'fixture snapshot',
    isSnapshot: (value): value is Value => value.kind === 'snapshot',
    replace: (value) => { record(`replace:${value.n}`) },
    update: (value) => { record(`update:${value.n}`) },
    failed,
  })
  return {
    consumer, calls, failed,
    async expectCalls(expected: string[]) {
      while (calls.length < expected.length) await changed.promise
      expect(calls).toEqual(expected)
    },
    async expectFailure(message: string) {
      await failure.promise
      expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message }))
    },
  }
}

function controlled(next: () => Promise<IteratorResult<RemoteStreamItem<Value>>>) {
  const lifetime = new AbortController()
  const iterator = {
    next,
    return: async () => ({ done: true as const, value: undefined }),
  }
  return observe({
    signal: lifetime.signal,
    restart: () => {},
    dispose: async () => { lifetime.abort() },
    [Symbol.asyncIterator]: () => iterator,
  } as unknown as RemoteStream<Value>)
}

const item = (generation: number, value: Value, signal: AbortSignal): RemoteStreamItem<Value> => (
  { generation, value, signal, accept: vi.fn() }
)

describe('RemoteSnapshotStream', () => {
  it('replaces from the opening snapshot and applies later deltas once across repeated starts', async () => {
    const live = Promise.withResolvers<Value>()
    const current = fixture([{ values: [snapshot(1), delta(1), live.promise], hold: true }])

    current.consumer.start()
    current.consumer.start()
    await current.expectCalls(['replace:1', 'update:1'])
    live.resolve(delta(2))
    await current.expectCalls(['replace:1', 'update:1', 'update:2'])
    expect(current.failed).not.toHaveBeenCalled()
    await current.consumer.dispose()
  })

  it('retains the published snapshot across a carrier loss and accepts the replacement snapshot', async () => {
    const live = Promise.withResolvers<Value>()
    const lost = fixture([
      { values: [snapshot(1), delta(1)], terminal: new RemoteStreamCarrierError('carrier lost') },
      { values: [snapshot(2), live.promise], hold: true },
    ])

    lost.consumer.start()
    await lost.expectCalls(['replace:1', 'update:1', 'replace:2'])
    live.resolve(delta(3))
    await lost.expectCalls(['replace:1', 'update:1', 'replace:2', 'update:3'])
    expect(lost.failed).not.toHaveBeenCalled()
    await lost.consumer.dispose()
  })

  it('restarts into a fresh physical generation without discarding the published snapshot', async () => {
    const current = fixture([
      { values: [snapshot(1)], hold: true },
      { values: [snapshot(2), delta(2)], hold: true },
    ])
    current.consumer.start()
    await current.expectCalls(['replace:1'])

    current.consumer.restart()
    await current.expectCalls(['replace:1', 'replace:2', 'update:2'])
    expect(current.failed).not.toHaveBeenCalled()
    await current.consumer.dispose()
  })

  it('skips a cancelled frame from a generation that was replaced before consumption', async () => {
    const cancelled = new AbortController()
    const current = new AbortController()
    cancelled.abort()
    const items = [
      item(1, snapshot(1), cancelled.signal),
      item(1, delta(1), cancelled.signal),
      item(2, snapshot(2), current.signal),
      item(2, delta(2), current.signal),
    ]
    let drained = false
    const stream = controlled(async () => {
      const value = items.shift()
      if (value !== undefined) return { done: false, value }
      drained = true
      return { done: true, value: undefined }
    })

    stream.consumer.start()
    try {
      await expect(stream.consumer['done']).resolves.toBeUndefined()
      expect(drained).toBe(true)
      expect(stream.calls).toEqual(['replace:2', 'update:2'])
      expect(stream.failed).not.toHaveBeenCalled()
    } finally {
      await stream.consumer.dispose()
    }
  })

  it('reports a delta that arrives before the opening snapshot of its generation', async () => {
    const initial = fixture([{ values: [delta(1)], hold: true }])
    initial.consumer.start()
    await initial.expectFailure('fixture snapshot emitted an update before its opening snapshot')
    expect(initial.calls).toEqual([])
    await initial.consumer.dispose()

    const resumed = fixture([
      { values: [snapshot(1), delta(1)], terminal: new RemoteStreamCarrierError('carrier lost') },
      { values: [delta(2)], hold: true },
    ])
    resumed.consumer.start()
    await resumed.expectFailure('fixture snapshot emitted an update before its opening snapshot')
    expect(resumed.calls).toEqual(['replace:1', 'update:1'])
    await resumed.consumer.dispose()
  })

  it('reports a second snapshot inside one generation', async () => {
    const duplicate = fixture([{ values: [snapshot(1), snapshot(2)], hold: true }])
    duplicate.consumer.start()
    await duplicate.expectFailure('fixture snapshot emitted more than one opening snapshot')
    expect(duplicate.calls).toEqual(['replace:1'])
    await duplicate.consumer.dispose()
  })

  it('suppresses a protocol failure that surfaces after disposal begins', async () => {
    const current = new AbortController()
    const late = Promise.withResolvers<IteratorResult<RemoteStreamItem<Value>>>()
    let reads = 0
    const reading = Promise.withResolvers<undefined>()
    const { consumer, calls, failed } = controlled(() => {
      reads++
      if (reads === 1) return Promise.resolve({ done: false, value: item(1, snapshot(1), current.signal) })
      reading.resolve(undefined)
      return late.promise
    })
    consumer.start()
    await reading.promise
    expect(calls).toEqual(['replace:1'])
    expect(reads).toBe(2)

    const closing = consumer.dispose()
    late.resolve({ done: false, value: item(1, snapshot(2), current.signal) })
    await closing

    expect(calls).toEqual(['replace:1'])
    expect(failed).not.toHaveBeenCalled()
  })
})
