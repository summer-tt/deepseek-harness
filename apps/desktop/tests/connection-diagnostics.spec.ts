import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ConnectionDiagnostics } from '../src/connection-diagnostics.ts'

function fixture(level = 'info') {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-connection-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const file = join(dir, 'connection.jsonl')
  return { dir, file, log: new ConnectionDiagnostics(dir, level), read: () => readFileSync(file, 'utf8') }
}

it('correlates safe events and rejects impersonation, free text and malformed IDs', async () => {
  const { file, log, read } = fixture()
  const connectionId = randomUUID()
  const host = { component: 'host', event: 'ws.terminate', level: 'warn', reason: 'gateway-reconnect', source: 'dsh-zen-remote', connectionId }
  log.host({ ...host, token: 'private', pid: 123, previousConnectionId: 'private' }, 42)
  log.host({ ...host, component: 'zen-remote', event: 'path.direct', reason: 'private' }, 42)
  log.renderer({ component: 'renderer', event: 'ws.closed', code: 1006, level: 'warn', connectionId, reason: 'private', pid: 123 }, 7)
  log.renderer(host, 7)
  log.renderer({ ...host, event: 'connection.private', component: 'renderer' }, 7)
  log.host({ ...host, component: 'main' }, 42)
  log.host({ ...host, level: 'debug' }, 42)
  log.host(null, 42)
  await log.drain()
  expect(read()).not.toContain('private')
  const events = read().trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  expect(events).toHaveLength(3)
  expect(events[0]).toMatchObject({ ...host, pid: 42 })
  expect(events[1]).toMatchObject({ component: 'zen-remote', event: 'path.direct' })
  expect(events[2]).toMatchObject({ connectionId, windowId: 7, code: 1006 })
  expect(events[2]).not.toHaveProperty('pid')
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
})

it.each([['off', 0], ['error', 1], ['warn', 2], ['info', 3], ['debug', 4], ['invalid', 3]] as const)('applies threshold %s', async (level, count) => {
  const { file, log, read } = fixture(level)
  for (const severity of ['debug', 'info', 'warn', 'error']) log.host({ component: 'host', event: 'ws.error', level: severity }, 42)
  await log.drain()
  expect(existsSync(file) ? read().trim().split('\n').length : 0).toBe(count)
})

it('preserves Host stream counters and rejects untrusted endpoint names and renderer attribution', async () => {
  const { log, read } = fixture()
  const connectionId = randomUUID()
  const report = { component: 'host', event: 'ws.stream', level: 'info', connectionId,
    stream: 'session/control', frames: 17, bytes: 2048, firstItemMs: 12, maxWriteMs: 5, streamNumber: 1 }
  log.host(report, 42)
  log.host({ ...report, event: 'ws.heartbeat_grace', stream: 'private', peakQueuedBytes: 2048 }, 42)
  log.renderer({ ...report, component: 'renderer', event: 'ws.closed' }, 7)
  log.host({ ...report, stream: 'sessionStatus/follow', frames: 1419 }, 42)
  await log.drain()
  const events = read().trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  expect(events[0]).toMatchObject(report)
  expect(events[1]).toMatchObject({ event: 'ws.heartbeat_grace', peakQueuedBytes: 2048 })
  expect(events[1]).not.toHaveProperty('stream')
  expect(events[2]).not.toHaveProperty('streamNumber')
  expect(events[2]).not.toHaveProperty('stream')
  expect(events[3]).toMatchObject({ stream: 'sessionStatus/follow', frames: 1419 })
})

it('keeps recovery observations separate from Host pressure and relay decisions', async () => {
  const { log, read } = fixture()
  const connectionId = randomUUID()
  const backlog = { queuedBytes: 1050, bufferedBytes: 540, waitingStreams: 12, cumulativeBytes: 4096 }
  const input = { connectionId, level: 'info', component: 'renderer', ...backlog, reason: 'private' }
  log.host({ ...input, component: 'host', event: 'ws.heartbeat_grace' }, 42)
  log.host({ ...input, component: 'zen-remote', event: 'relay.history_handshake', reason: 'history-service-pending' }, 42)
  log.host({ ...input, component: 'zen-remote', event: 'relay.events_ended', reason: 'history-downgrade' }, 42)
  log.renderer({ ...input, event: 'connection.history_recovery', active: 3, queued: 11, batch: 14, sessions: 12, recentViews: 10, other: -1 }, 7)
  log.renderer({ ...input, event: 'connection.events_ended', outcome: 'ended' }, 7)
  log.renderer({ ...input, event: 'connection.events_ended', outcome: 'private' }, 7)
  await log.drain()
  const events = read().trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  expect(events[0]).toMatchObject(backlog)
  expect(events[1]).toMatchObject({ reason: 'history-service-pending' })
  expect(events[2]).toMatchObject({ reason: 'history-downgrade', connectionId })
  expect(events[3]).toMatchObject({ active: 3, queued: 11, batch: 14, sessions: 12, recentViews: 10 })
  expect(events[3]).not.toHaveProperty('other')
  expect(events[4]).toMatchObject({ outcome: 'ended', connectionId })
  expect(JSON.stringify(events.slice(1))).not.toMatch(/private|queuedBytes|bufferedBytes|waitingStreams/u)
})

it('projects history route diagnostics without accepting arbitrary route text', async () => {
  const { log, read } = fixture()
  log.renderer({ component: 'renderer', event: 'connection.history_route', level: 'info', source: 'history-route',
    generation: 4, serverId: '11223344', routeEpoch: 'leg-2', available: false, suspended: true, private: 'secret' }, 7)
  log.renderer({ component: 'renderer', event: 'connection.history_route', level: 'info', source: 'private',
    generation: 5, serverId: 'private', routeEpoch: 'private text' }, 7)
  await log.drain()
  const events = read().trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  expect(events).toHaveLength(2)
  expect(events[0]).toMatchObject({ event: 'connection.history_route', source: 'history-route', generation: 4,
    serverId: '11223344', routeEpoch: 'leg-2', available: false, suspended: true })
  expect(events[0]).not.toHaveProperty('private')
  expect(events[1]).toMatchObject({ event: 'connection.history_route', generation: 5 })
  expect(events[1]).not.toHaveProperty('serverId')
  expect(events[1]).not.toHaveProperty('routeEpoch')
})

it('accepts browser reports forwarded by the Host under the renderer budget without inventing a window', async () => {
  const { log, read } = fixture()
  const connectionId = randomUUID()
  const instanceId = randomUUID()
  const receivedAt = Date.now()
  const report = { event: 'ws.closed', component: 'renderer', level: 'warn', connectionId, instanceId, receivedAt }
  log.host({ ...report, windowId: 23, reason: 'peer-left', event: 'ws.terminate' }, 42)
  for (let i = 0; i < 100; i++) log.host({ ...report, windowId: 23, reason: 'peer-left', token: 'private' }, 42)
  log.renderer(report, 23)
  log.host({ event: 'gateway.started', component: 'host', level: 'info' }, 42)
  await log.drain()
  const events = read().trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  expect(events).toHaveLength(65)
  expect(events[0]).toMatchObject(report)
  expect(events.at(-1)).toMatchObject({ event: 'gateway.started', pid: 42 })
  expect(read()).not.toMatch(/private|windowId|peer-left|ws\.terminate/u)
})

it('rotates at 10 MiB, removes stale files and bounds renderer traffic', async () => {
  const { file, dir, log, read } = fixture()
  writeFileSync(file, JSON.stringify({ ts: new Date().toISOString() }) + '\n')
  truncateSync(file, 10 * 1024 * 1024)
  const old = join(dir, 'connection.4.jsonl')
  writeFileSync(old, 'stale')
  utimesSync(old, 0, 0)
  for (let i = 0; i < 100; ++i) log.renderer({ component: 'renderer', event: 'ws.error', level: 'warn' }, 5)
  log.main({ event: 'system.resume', level: 'info' })
  await log.drain()
  expect(existsSync(old)).toBe(false)
  expect(statSync(join(dir, 'connection.1.jsonl')).size).toBe(10 * 1024 * 1024)
  expect(read().trim().split('\n')).toHaveLength(65)
  expect(read()).toContain('system.resume')
})

it('trims a continuously active log by event age and safely handles out-of-range timestamps', async () => {
  const { file, log, read } = fixture()
  const now = Date.now()
  const ts = new Date(now).toISOString()
  writeFileSync(file, `{"ts":"1970-01-01T00:00:00.000Z"}\n{"ts":"${ts}"}\n`)
  log.host({ component: 'host', level: 'info', event: 'gateway.started', ts: Number.MAX_SAFE_INTEGER }, 42)
  log.host({ component: 'host', level: 'info', event: 'gateway.stopped', ts: now }, 42)
  await log.drain()
  const events = read().trim().split('\n').map(line => JSON.parse(line) as { ts: string })
  expect(events).toHaveLength(3)
  expect(events[0]?.ts).toBe(ts)
  expect(Date.parse(events[1]!.ts)).toBeGreaterThanOrEqual(now)
  expect(events[2]?.ts).toBe(ts)
})

it.skipIf(process.platform === 'win32').each([symlinkSync, linkSync])('rejects unsafe targets without affecting lifecycle callbacks', async (link) => {
  const { file, dir, log } = fixture()
  const target = join(dir, 'other')
  writeFileSync(target, 'original')
  link(target, file)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  log.main({ event: 'host.exited', level: 'error' })
  await log.drain()
  expect(readFileSync(target, 'utf8')).toBe('original')
  expect(warn).toHaveBeenCalledOnce()
})
