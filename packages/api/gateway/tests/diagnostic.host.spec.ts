import { randomUUID } from 'node:crypto'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { emitDiagnostic, installDiagnostics } from '../src/diagnostic.ts'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('enables debug from a fresh local marker and expires it after thirty minutes', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'gateway-diagnostics-'))
  const marker = join(tmp, 'debug')
  await writeFile(marker, '')
  vi.stubEnv('DSH_CONNECTION_LOG_LEVEL', 'info')
  vi.stubEnv('DSH_DESKTOP_DIAGNOSTICS', undefined)
  vi.stubEnv('DSH_CONNECTION_DEBUG_FILE', marker)
  const write = vi.spyOn(console, 'error').mockImplementation(() => {})
  const ctx = new Context()
  try {
    const emit = installDiagnostics(ctx)
    await vi.waitFor(() => {
      emit({ event: 'ws.ping', level: 'debug' })
      expect(write).toHaveBeenCalledWith(expect.stringContaining('ws.ping'))
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 1_801_000)
    write.mockClear()
    emit({ event: 'ws.ping', level: 'debug' })
    expect(write).not.toHaveBeenCalled()
    emit({ event: 'ws.accepted', level: 'info' })
    expect(write).toHaveBeenCalledOnce()
  } finally {
    await ctx.fiber.dispose()
    await unlink(marker)
    await rmdir(tmp)
  }
})

it('records only allowed renderer fields and keeps the event timestamp on delayed reports', () => {
  vi.stubEnv('DSH_PROFILE', undefined)
  vi.stubEnv('DSH_DESKTOP_DIAGNOSTICS', undefined)
  vi.stubEnv('DSH_CONNECTION_LOG_LEVEL', undefined)
  const write = vi.spyOn(console, 'error').mockImplementation(() => {})
  const connectionId = randomUUID()
  const data = { component: 'renderer', level: 'warn', event: 'ws.closed', connectionId, code: 1006,
    wasClean: false, ts: 123, reason: 'heartbeat-timeout', source: 'gateway', cookie: 'secret', previousConnectionId: 'secret',
    stream: 'session/control', frames: 19, streamNumber: 1, maxWriteMs: 2, peakQueuedBytes: 88 }
  emitDiagnostic(data)
  emitDiagnostic({ ...data, event: 'gateway.started' })
  emitDiagnostic({ ...data, event: 'ws.closed', level: 'debug' })
  expect(write).toHaveBeenCalledTimes(1)
  const instanceId: unknown = expect.any(String)
  const receivedAt: unknown = expect.any(Number)
  expect(JSON.parse(String(write.mock.calls[0]?.[0]))).toEqual({ event: 'ws.closed', component: 'renderer',
    level: 'warn', code: 1006, wasClean: false, connectionId, instanceId, receivedAt,
    ts: new Date(123).toISOString() })
})

it('projects allowlisted stream labels and nonnegative downlink counters', () => {
  vi.stubEnv('DSH_DESKTOP_DIAGNOSTICS', undefined)
  vi.stubEnv('DSH_CONNECTION_LOG_LEVEL', 'info')
  const write = vi.spyOn(console, 'error').mockImplementation(() => {})
  emitDiagnostic({ event: 'ws.stream', level: 'info', stream: 'private', streamNumber: 2, frames: 8, maxWriteMs: 10, peakQueuedBytes: -1 })
  const record: unknown = JSON.parse(String(write.mock.calls[0]?.[0]))
  expect(record).toMatchObject({ stream: 'other', streamNumber: 2, frames: 8, maxWriteMs: 10 })
  expect(record).not.toHaveProperty('peakQueuedBytes')
})

it('scopes output to the owning Cordis context and does not let exporter failures break the socket', async () => {
  vi.stubEnv('DSH_PROFILE', 'fixture')
  vi.stubEnv('DSH_DESKTOP_DIAGNOSTICS', undefined)
  vi.stubEnv('DSH_CONNECTION_LOG_LEVEL', 'debug')
  const ctx = new Context()
  const seen: unknown[] = []
  try {
    ctx.logger.exporter({ levels: { connection: 3 }, export(message) {
      if (message.name !== 'connection') return
      seen.push(JSON.parse(String(message.args[0])))
      throw new Error('failed sink')
    } })
    const send = installDiagnostics(ctx)
    send({ event: 'ws.ping', level: 'debug' })
    vi.stubEnv('DSH_CONNECTION_LOG_LEVEL', 'off')
    send({ event: 'ws.error', level: 'error' })
    expect(seen).toEqual([expect.objectContaining({ event: 'gateway.started' }), expect.objectContaining({ event: 'ws.ping' })])
  } finally {
    await ctx.fiber.dispose()
  }
})
