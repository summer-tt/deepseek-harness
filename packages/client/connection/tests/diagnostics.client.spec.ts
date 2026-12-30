import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installConnection, type ConnectionHandle } from '../src/client/index.ts'
import { rendererDiagnostics } from '../src/client/diagnostics.ts'
import { FakeGenerationSource } from './fake-generation.client.ts'

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('document', { baseURI: 'https://example.test/app/' })
  vi.stubGlobal('window', Object.assign(new EventTarget(), { navigator: { onLine: true } }))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function desktop(followBrowserNetwork = true) {
  const report = vi.fn()
  Object.assign(window, { dshConnectionDiagnostics: { report } })
  const sockets: WebSocket[] = []
  const ctx = new Context()
  installConnection(ctx, {
    location: { hostname: 'localhost' }, recovery: { followBrowserNetwork, backoffBaseMs: 10 },
    transport: { streamBaseUrl: 'http://localhost:3000/', createWebSocket: (url) => {
      const socket = Object.assign(new EventTarget(), { url }) as WebSocket
      sockets.push(socket)
      return socket
    } },
  })
  const handle = ctx.get('connection') as ConnectionHandle
  return { handle, report, sockets }
}

describe('connection diagnostics', () => {
  it('samples aggregate history recovery per socket without suppressing event stream outcomes', () => {
    const { handle, report } = desktop()
    const sample = { event: 'connection.history_recovery', active: 3, queued: 11,
      mainView: 1, recentViews: 10, sidechat: 2, other: 1, private: 'secret' } as const
    handle.openWebSocket('/api/remote.mux')
    handle.reportDiagnostic?.(sample)
    handle.reportDiagnostic?.(sample)
    handle.reportDiagnostic?.({ event: 'connection.events_ended', outcome: 'error' })
    expect(report).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'error', level: 'warn' }))
    handle.openWebSocket('/api/remote.mux')
    handle.reportDiagnostic?.(sample)
    expect(report).toHaveBeenCalledTimes(3)
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ queued: 11, sidechat: 2, active: 3 }))
    expect(JSON.stringify(report.mock.calls)).not.toContain('secret')
    report.mockImplementationOnce(() => { throw new Error('preload gone') })
    expect(() => { handle.reportDiagnostic?.({ event: 'connection.events_ended', outcome: 'cancelled' }) }).not.toThrow()
  })

  it('forwards sanitized history route diagnostics with connection generation', () => {
    const { handle, report } = desktop()
    handle.openWebSocket('/api/remote.mux')
    handle.reportDiagnostic?.({ event: 'connection.history_route', source: 'history-route', generation: 4,
      serverId: '11223344', routeEpoch: 'leg-2', available: false, suspended: true })
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.history_route', source: 'history-route',
      generation: 4, serverId: '11223344', routeEpoch: 'leg-2', available: false, suspended: true }))
  })

  it('correlates sockets, retries and recovery without forwarding raw close or error data', async () => {
    const { handle, report, sockets } = desktop()
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const lost = Promise.withResolvers<undefined>()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    handle.registerGenerationSource(async (signal, ready) => {
      handle.openWebSocket('/api/remote.mux')
      if (sockets.length === 2) throw new Error('secret')
      ready({ home: 'secret' })
      if (sockets.length === 1) await lost.promise
      else await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }) })
    })
    const loop = handle.start({})
    await vi.advanceTimersByTimeAsync(1)
    const id = (i: number) => new URL(sockets[i]!.url).searchParams.get('connectionId')
    expect(id(0)).toMatch(/^[a-f0-9-]{36}$/u)
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.ready', connectionId: id(0), generation: 1 }))
    sockets[0]!.dispatchEvent(Object.assign(new Event('error'), { message: 'secret' }))
    lost.resolve(undefined)
    await vi.advanceTimersByTimeAsync(50)
    expect(id(2)).not.toBe(id(0))
    sockets[0]!.dispatchEvent(Object.assign(new Event('close'), { code: 1006, wasClean: false, reason: 'secret' }))
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'ws.error', connectionId: id(0) }))
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'ws.closed', code: 1006, wasClean: false,
      connectionId: id(0), generation: 1 }))
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.lost', connectionId: id(0) }))
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.retry_failed', connectionId: id(1), attempt: 1 }))
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.recovered', connectionId: id(2),
      previousConnectionId: id(0), generation: 2, attempts: 2, durationMs: 15 }))
    expect(JSON.stringify(report.mock.calls)).not.toContain('secret')
    expect(fetch).not.toHaveBeenCalled()
    loop.stop()
  })

  it('keeps backoff through short recoveries and resets after 30 seconds despite wall clock changes', async () => {
    const { handle, report } = desktop()
    const source = new FakeGenerationSource()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    handle.registerGenerationSource(source.source)
    const reconnect = vi.fn()
    const loop = handle.start({ onReconnectRequested: reconnect }, { backoffMaxMs: 40 })
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.ready', attempt: 0 }))
      for (const [index, delayMs] of [5, 10, 20, 20].entries()) {
        await vi.advanceTimersByTimeAsync(29_999)
        vi.setSystemTime(Date.now() + 60_000)
        source.end()
        await vi.advanceTimersByTimeAsync(delayMs - 1)
        expect(handle.state.getSnapshot()).toBe('connecting')
        expect(reconnect).toHaveBeenCalledTimes(index)
        expect(report).toHaveBeenCalledWith(expect.objectContaining({
          event: 'connection.lost', attempt: index, durationMs: 29_999,
        }))
        await vi.advanceTimersByTimeAsync(1)
        const attempt = index + 1
        expect(handle.state.getSnapshot()).toBe('connected')
        expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.retry', attempt, delayMs }))
        expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
          event: 'connection.recovered', attempt, attempts: 1, durationMs: delayMs,
        }))
      }
      await vi.advanceTimersByTimeAsync(30_000)
      vi.setSystemTime(Date.now() - 60_000)
      source.fail(new Error('stream lost'))
      await vi.advanceTimersByTimeAsync(5)
      expect(reconnect).toHaveBeenCalledTimes(5)
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.lost', attempt: 4, durationMs: 30_000 }))
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'connection.recovered', attempt: 1, durationMs: 5 }))
    } finally {
      loop.stop()
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(source.activeCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('resets accumulated backoff on manual reconnect and browser network restoration', async () => {
    const { handle, report } = desktop()
    const source = new FakeGenerationSource()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    handle.registerGenerationSource(source.source)
    const loop = handle.start({})
    try {
      await vi.advanceTimersByTimeAsync(0)
      const lose = async (attempt: number, delayMs: number): Promise<void> => {
        source.end()
        await vi.advanceTimersByTimeAsync(delayMs)
        expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'connection.recovered', attempt, durationMs: delayMs }))
      }
      await lose(1, 5)
      await lose(2, 10)
      handle.reconnect()
      await vi.advanceTimersByTimeAsync(0)
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'connection.recovered', attempt: 1, durationMs: 0 }))
      await lose(1, 5)
      await lose(2, 10)
      window.dispatchEvent(new Event('offline'))
      await vi.advanceTimersByTimeAsync(100)
      expect(handle.state.getSnapshot()).toBe('disconnected')
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(5)
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'connection.recovered', attempt: 1, durationMs: 105 }))
      await lose(2, 10)
    } finally {
      loop.stop()
      await vi.advanceTimersByTimeAsync(0)
    }
  })

  it('observes offline status without forcing a reconnect when recovery ignores it', async () => {
    const { handle, report } = desktop(false)
    handle.registerGenerationSource((signal, ready) => new Promise<void>((resolve) => {
      ready({ home: '' })
      signal.addEventListener('abort', () => { resolve() })
    }))
    const loop = handle.start({})
    await vi.advanceTimersByTimeAsync(0)
    window.dispatchEvent(new Event('offline'))
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'network.offline' }))
    expect(handle.state.getSnapshot()).toBe('connected')
    report.mockImplementationOnce(() => { throw new Error('IPC unavailable') })
    handle.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(handle.generation.getSnapshot()?.id).toBe(2)
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.retry', delayMs: 0 }))
    loop.stop()
    report.mockClear()
    window.dispatchEvent(new Event('online'))
    expect(report).not.toHaveBeenCalled()
  })

  it('records readiness deadlines and offline waits without misclassifying disposal as loss', async () => {
    const { handle, report } = desktop()
    handle.registerGenerationSource(signal => new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }) }))
    const loop = handle.start({}, { generationReadyTimeoutMs: 30 })
    await vi.advanceTimersByTimeAsync(30)
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.ready_timeout', timeoutMs: 30 }))
    window.dispatchEvent(new Event('offline'))
    await vi.advanceTimersByTimeAsync(100)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(15)
    loop.stop()
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'network.online' }))
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.disposed' }))
    expect(report).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'connection.lost' }))
  })

  it('retains only the newest 200 records, retries failed batches and preserves the occurrence time', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const reporter = rendererDiagnostics(() => 1, true)!
    const ts = Date.now()
    for (let i = 0; i < 205; i++) reporter.emit('connection.retry', 'info', { attempt: i })
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch).toHaveBeenCalledTimes(21)
    expect(fetch.mock.calls[0]).toEqual(['api/connection/diagnostics', expect.objectContaining({ mode: 'same-origin', redirect: 'error' })])
    expect(fetch.mock.calls[0]?.[1]?.body).toEqual(fetch.mock.calls[1]?.[1]?.body)
    const first = JSON.parse(fetch.mock.calls[1]?.[1]?.body as string) as { records: unknown[] }
    expect(first.records).toHaveLength(10)
    expect(first.records[0]).toMatchObject({ attempt: 5, ts, component: 'renderer' })
  })

  it('does not forward buffered records after an authentication rejection', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    const reporter = rendererDiagnostics(() => 1, true)!
    for (let i = 0; i < 15; i++) reporter.emit('connection.retry', 'info', { attempt: i })
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('resumes limited retries on network restoration and keeps the initial event timestamp', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    const reporter = rendererDiagnostics(() => 1, true)!
    const ts = Date.now()
    reporter.emit('network.offline', 'warn')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetch).toHaveBeenCalledTimes(4)
    fetch.mockResolvedValue(new Response(null, { status: 204 }))
    reporter.emit('network.online', 'info')
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetch).toHaveBeenCalledTimes(5)
    expect(JSON.parse(fetch.mock.calls[4]?.[1]?.body as string)).toMatchObject({ records: [
      { event: 'network.offline', ts }, { event: 'network.online', ts: ts + 60_000 },
    ] })
  })

  it('correlates the browser mux without changing other channels or forwarding request data', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    vi.stubGlobal('WebSocket', class extends EventTarget { constructor(readonly url: string) { super() } })
    const ctx = new Context()
    installConnection(ctx, { location: { hostname: 'example.test' } })
    const handle = ctx.get('connection') as ConnectionHandle
    const socket = handle.openWebSocket('/api/remote.mux') as WebSocket
    expect(socket.url).toMatch(/^wss:\/\/example\.test\/app\/api\/remote\.mux\?connectionId=[a-f0-9-]{36}$/u)
    const other = handle.openWebSocket('/other') as WebSocket
    expect(handle.diagnosticConnectionId).toBe(new URL(socket.url).searchParams.get('connectionId'))
    expect(other.url).toBe('wss://example.test/app/other')
    other.dispatchEvent(new Event('error'))
    socket.dispatchEvent(Object.assign(new Event('close'), { code: 1000, wasClean: true, reason: 'secret' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fetch.mock.calls[0]?.[1]?.body as string)).toEqual({ records: [{
      event: 'ws.closed', component: 'renderer', level: 'info', code: 1000, wasClean: true,
      connectionId: new URL(socket.url).searchParams.get('connectionId'), ts: Date.now() - 1000, durationMs: 0,
    }] })
  })
})
