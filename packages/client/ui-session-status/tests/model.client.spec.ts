import { expect, it, onTestFinished, vi } from 'vitest'
import { RemoteError, type TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { SessionReadModel } from '../src/client/model.ts'
import type { SessionReadState } from '../src/types.ts'

const id = SessionId('reading')
const record = (completedTurn: number, manualUnread = false): SessionReadState => ({
  sessionId: id, completedTurn, failed: false, readTurn: 0, manualUnread,
})

function queuedModel() {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const mark = vi.fn<TypertClientRemote['sessionStatus']['mark']>(async () => ({ ok: true, value: undefined }))
  const model = new SessionReadModel({ mark })
  model.replace([record(1)])
  const changed = vi.fn()
  model.state.subscribe(changed)
  return { model, mark, changed }
}

it.each(['replace', 'revoked', 'disconnected'] as const)('cancels queued changes on %s before a new baseline', (boundary) => {
  const { model, changed } = queuedModel()
  model.enqueue(record(2, true))
  if (boundary === 'replace') model.replace([record(1)])
  else model[boundary]()
  vi.runAllTimers()
  const items = boundary === 'revoked' ? {} : { [id]: record(1) }
  expect(model.state.getSnapshot()).toEqual({ ready: boundary === 'replace', items })
  model.replace([record(3)])
  model.enqueue(record(4))
  if (boundary !== 'replace') model[boundary]()
  model.replace([record(5)])
  changed.mockClear()
  vi.runAllTimers()
  expect(changed).not.toHaveBeenCalled()
  expect(model.state.getSnapshot()).toEqual({ ready: true, items: { [id]: record(5) } })
})

it('uses the latest queued completion and token for an immediate read mark', async () => {
  const { model, mark } = queuedModel()
  model.enqueue({ ...record(2), completion: { token: 'latest', seq: 3, time: 9 } })
  await model.mark(id, false)
  expect(mark).toHaveBeenCalledExactlyOnceWith(id, { type: 'read', throughTurn: 2, completionToken: 'latest' })
})

it('publishes 1418 relay changes in one notification and keeps the original row', () => {
  const { model, changed } = queuedModel()
  const rows = Array.from({ length: 1418 }, (_, i) => ({ ...record(1), sessionId: SessionId(`relay-${String(i)}`) }))
  for (const row of rows) model.enqueue(row)
  expect(changed).not.toHaveBeenCalled()
  vi.runAllTimers()
  expect(changed).toHaveBeenCalledTimes(1)
  const items = model.state.getSnapshot().items
  expect(Object.keys(items)).toHaveLength(1419)
  expect(items[id]).toEqual(record(1))
  expect(rows.map(row => items[row.sessionId])).toEqual(rows)
})

it('skips equivalent baselines regardless of row order and restores readiness after disconnect', () => {
  const model = new SessionReadModel({ mark: vi.fn<TypertClientRemote['sessionStatus']['mark']>() })
  const first = { ...record(2), completion: { token: 'a', seq: 1, time: 9 } }
  const second = { ...record(1), sessionId: SessionId('other') }
  model.replace([first, second])
  const changed = vi.fn()
  model.state.subscribe(changed)
  model.replace([{ ...second }, { ...first, completion: { ...first.completion } }])
  expect(changed).not.toHaveBeenCalled()
  model.disconnected()
  expect(model.state.getSnapshot().ready).toBe(false)
  model.replace([first, second])
  expect(model.state.getSnapshot().ready).toBe(true)
  expect(changed).toHaveBeenCalledTimes(2)
})

it('skips unchanged records but publishes a new completion token without losing other sessions', () => {
  const model = new SessionReadModel({ mark: vi.fn<TypertClientRemote['sessionStatus']['mark']>() })
  const first = { ...record(2), completion: { token: 'a', seq: 1, time: 9 } }
  const second = { ...record(1), sessionId: SessionId('other') }
  model.replace([first, second])
  const changed = vi.fn()
  model.state.subscribe(changed)
  model.accept({ ...first, completion: { ...first.completion } })
  expect(changed).not.toHaveBeenCalled()
  const next = { ...first, completion: { ...first.completion, token: 'b' } }
  model.accept(next)
  expect(changed).toHaveBeenCalledTimes(1)
  expect(model.state.getSnapshot().items).toEqual({ [id]: next, [second.sessionId]: second })
})

it('replaces reconnect baselines and rejects actions without a current baseline', async () => {
  const mark = vi.fn<TypertClientRemote['sessionStatus']['mark']>()
  const model = new SessionReadModel({ mark })
  await expect(model.mark(id, false)).rejects.toThrow('Reload the page')
  model.replace([record(1)])
  model.accept(record(2))
  expect(model.state.getSnapshot().items[id]?.completedTurn).toBe(2)
  model.disconnected()
  expect(model.state.getSnapshot()).toMatchObject({ ready: false })
  model.replace([])
  expect(model.state.getSnapshot()).toEqual({ items: {}, ready: true })
})

it('keeps newer pushed unread marks when an older read response arrives', async () => {
  const response = Promise.withResolvers<{ ok: true; value: undefined }>()
  const mark = vi.fn<TypertClientRemote['sessionStatus']['mark']>(() => response.promise)
  const model = new SessionReadModel({ mark })
  model.replace([record(1)])
  const pending = model.mark(id, false)
  model.accept(record(3, true))
  response.resolve({ ok: true, value: undefined })
  await pending
  expect(mark).toHaveBeenCalledWith(id, { type: 'read', throughTurn: 1 })
  expect(model.state.getSnapshot().items[id]).toEqual(record(3, true))
})

it('keeps a replaced baseline when an earlier operation completes and preserves records on failure', async () => {
  const response = Promise.withResolvers<{ ok: true; value: undefined }>()
  const mark = vi.fn<TypertClientRemote['sessionStatus']['mark']>(() => response.promise)
  const model = new SessionReadModel({ mark })
  model.replace([record(1)])
  const pending = model.mark(id, true)
  model.disconnected()
  model.replace([])
  response.resolve({ ok: true, value: undefined })
  await pending
  expect(model.state.getSnapshot().items).toEqual({})
  mark.mockRejectedValueOnce(new Error('offline'))
  await expect(model.mark(id, true)).rejects.toThrow('offline')
  expect(model.state.getSnapshot().items).toEqual({})
})

it('sends explicit marks and body acknowledgements with their observed positions', async () => {
  const mark = vi.fn<TypertClientRemote['sessionStatus']['mark']>(async () => ({ ok: true, value: undefined }))
  const model = new SessionReadModel({ mark })
  model.replace([])
  await model.mark(id, false)
  await model.mark(id, true)
  await model.acknowledge(id, 2, false)
  await model.acknowledge(id, 3, true)
  expect(mark.mock.calls).toEqual([
    [id, { type: 'read', throughTurn: 0 }],
    [id, { type: 'unread' }],
    [id, { type: 'acknowledge', throughTurn: 2 }],
    [id, { type: 'read', throughTurn: 3 }],
  ])
  expect(model.state.getSnapshot().items).toEqual({})
})

it('submits the exact observed token and the active view lifetime to the Host', async () => {
  const mark = vi.fn<TypertClientRemote['sessionStatus']['mark']>(async () => ({ ok: true, value: undefined }))
  const model = new SessionReadModel({ mark })
  const completion = { token: 'issued', seq: 5, time: 42 }
  model.replace([{ ...record(2), completion }])
  const signal = new AbortController().signal
  await model.acknowledge(id, 1, false, signal)
  expect(mark).not.toHaveBeenCalled()
  await model.acknowledge(id, 2, false, signal)
  expect(mark).toHaveBeenCalledExactlyOnceWith(id, { type: 'acknowledge', throughTurn: 2, completionToken: 'issued' }, signal)
})

it('reports business rejection and disables writes without losing reminders', async () => {
  const error = new RemoteError('session-status/unavailable', 'Storage unavailable', {})
  const mark = vi.fn<TypertClientRemote['sessionStatus']['mark']>(async () => ({ ok: false, error }))
  const model = new SessionReadModel({ mark })
  model.replace([record(1)])
  await expect(model.mark(id, false)).rejects.toBe(error)
  expect(model.state.getSnapshot().items[id]).toEqual(record(1))
  model.disconnected()
  expect(model.state.getSnapshot()).toMatchObject({ ready: false })
})

it('accepts the first pushed record for a newly visible Session', () => {
  const model = new SessionReadModel({ mark: vi.fn<TypertClientRemote['sessionStatus']['mark']>() })
  model.replace([])
  model.accept(record(1))
  expect(model.state.getSnapshot().items[id]).toEqual(record(1))
})
