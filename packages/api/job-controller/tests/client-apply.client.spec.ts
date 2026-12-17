import { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { RemoteStream, type RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as JobClient from '../src/client/index.ts'
import type { JobFollowFrame, JobListFrame, JobListManyRequest, JobView } from '../src/types.ts'

const contexts = new Set<Context>()

afterEach(async () => {
  await Promise.all([...contexts].map(async (ctx) => { await ctx.fiber.dispose() }))
  contexts.clear()
})

/** Mount the client half over a captured `remote.job` namespace and a real Gateway stream carrier. */
async function mount(
  listMany?: (request: JobListManyRequest, signal: AbortSignal) => AsyncIterable<JobListFrame>,
): Promise<{ ctx: Context; observeCalls: unknown[]; rowsCalls: unknown[]; killCalls: unknown[] }> {
  const ctx = new Context()
  contexts.add(ctx)
  const observeCalls: unknown[] = []
  const rowsCalls: unknown[] = []
  const killCalls: unknown[] = []
  const connection: ConnectionHandle = {
    interactions: 'answer',
    openWebSocket: () => { throw new Error('unexpected WebSocket') },
    isLoopback: true,
    generation: { getSnapshot: () => ({ id: 1, host: { home: '/home/fixture' } }), subscribe: () => () => {} },
    state: { getSnapshot: () => 'connected' as const, subscribe: () => () => {} },
    rpc: { call: () => Promise.reject(new Error('unexpected generic RPC call')) },
    reconnect: () => {},
    registerGenerationSource: () => () => {},
    start: () => ({ stop: () => {} }),
  }
  const job = {
    listMany,
    list: (request: unknown) => {
      rowsCalls.push(request)
      return (async function* (): AsyncGenerator<JobListFrame> {})()
    },
    follow: (request: unknown) => {
      observeCalls.push(request)
      return (async function* (): AsyncGenerator<JobFollowFrame> {})()
    },
    kill: async (request: unknown) => {
      killCalls.push(request)
      return { ok: true as const, value: { outcome: 'requested' as const } }
    },
  }
  ctx.reflect.provide('remote', {
    $stream: <Item>(options: RemoteStreamOptions<Item>) => new RemoteStream(connection, options),
    job,
  })
  ctx.reflect.provide('remote.job', job)
  await ctx.plugin(JobClient)
  return { ctx, observeCalls, rowsCalls, killCalls }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index++) await Promise.resolve()
}

describe('Job Controller Client apply', () => {
  it('declares the Remote services it binds', () => {
    expect(JobClient.inject).toEqual(['remote', 'remote.job'])
  })

  it('reopens a lost batch generation and accepts the replacement baseline without reopening single streams', async () => {
    const sessionIds = ['root', 'child'] as SessionId[]
    const job: JobView = {
      id: 'bash-1' as JobView['id'], owner: 'child' as SessionId, kind: 'bash', label: 'background',
      startedAt: 1, status: 'running', output: { total: 0, earliest: 0 },
    }
    const opens: JobListManyRequest[] = []
    let interrupt!: () => void
    const lost = new Promise<void>((resolve) => { interrupt = resolve })
    const { ctx, rowsCalls } = await mount(async function* (request, signal) {
      opens.push(request)
      if (opens.length === 1) {
        yield { type: 'rows', jobs: [job] }
        await lost
        return
      }
      yield { type: 'rows', jobs: [] }
      if (!signal.aborted) await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    })
    const release = ctx.jobs.watchRowsMany(sessionIds)
    try {
      await vi.waitFor(() => { expect(ctx.jobs.state.getSnapshot().rows.child).toEqual([job]) })
    } finally {
      interrupt()
    }
    await vi.waitFor(() => {
      expect(ctx.jobs.state.getSnapshot()).toEqual({ rows: {}, observed: {}, rowStates: { root: 'ready', child: 'ready' } })
    })
    expect(opens).toEqual([{ sessionIds }, { sessionIds }])
    expect(rowsCalls).toEqual([])
    release()
    expect(ctx.jobs.state.getSnapshot()).toEqual({ rows: {}, observed: {} })
  })

  it('installs ctx.jobs over the captured job namespace', async () => {
    const { ctx, observeCalls, rowsCalls } = await mount()
    expect(ctx.jobs).toBeDefined()
    const stopRows = ctx.jobs.watchRows('session-1' as SessionId)
    const stopObserve = ctx.jobs.observe('session-1' as SessionId, 'bash-1' as never)
    await flush()
    expect(rowsCalls).toEqual([{ sessionId: 'session-1' }])
    expect(observeCalls).toEqual([{ sessionId: 'session-1', jobId: 'bash-1' }])
    stopRows()
    stopObserve()
    await flush()
    expect(ctx.jobs.state.getSnapshot()).toEqual({ rows: {}, observed: {} })
  })

  it('forwards a kill to the job namespace with the row\'s session', async () => {
    const { ctx, killCalls } = await mount()
    await expect(ctx.jobs.kill('session-1' as SessionId, 'bash-1' as never))
      .resolves.toEqual({ ok: true, value: { outcome: 'requested' } })
    expect(killCalls).toEqual([{ sessionId: 'session-1', jobId: 'bash-1' }])
  })
})
