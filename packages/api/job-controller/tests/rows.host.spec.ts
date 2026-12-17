import { describe, expect, it, vi } from 'vitest'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { JobController } from '../src/index.ts'
import { streamJobRows } from '../src/rows.ts'
import { harness, next, registerAgent, startJob, wait } from './host-harness.ts'

const ROWS = { flushMs: 5 }

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'job-reader': { readonly kind: 'job-reader' }
  }
}

describe('JobController.listMany', () => {
  async function mount() {
    const ctx = await harness()
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(JobController, { observeFlushMs: ROWS.flushMs })
    return ctx
  }

  it('opens one metadata stream for a thousand sessions, including idle owners and unowned jobs once', async () => {
    const ctx = await mount()
    const root = await registerAgent(ctx, 'root')
    const child = await registerAgent(ctx, 'child')
    const other = await registerAgent(ctx, 'other')
    const first = startJob(ctx, { label: 'first', owner: root.id })
    first.append('do not stream this output')
    startJob(ctx, { label: 'shared' })
    const nested = startJob(ctx, { label: 'nested', owner: child.id, slowStop: true })
    startJob(ctx, { label: 'outside', owner: other.id })
    const sessionIds = [root.id, ...Array.from({ length: 999 }, (_, i) => `idle-${i}` as SessionId), child.id, root.id]
    const single = vi.spyOn(ctx.jobs, 'list')
    const scan = ctx.jobs.listMany.bind(ctx.jobs)
    const batch = vi.spyOn(ctx.jobs, 'listMany').mockImplementationOnce((ids) => {
      const baseline = scan(ids)
      // A commit between the first scan and yield must wake the next read.
      first.progress('1/3')
      return baseline
    })
    const abort = new AbortController()
    const iterator = ctx.jobController.listMany({ sessionIds }, abort.signal)[Symbol.asyncIterator]()
    expect(ctx.jobController.supportsJobListMany).toBe(true)
    const frame = await next(iterator)
    expect(frame?.jobs.map(job => job.label)).toEqual(['first', 'shared', 'nested'])
    expect(JSON.stringify(frame)).not.toContain('do not stream this output')
    expect(batch).toHaveBeenCalledExactlyOnceWith(new Set(sessionIds))
    expect(single).not.toHaveBeenCalled()
    expect((await next(iterator))?.jobs[0]?.progress).toBe('1/3')

    // The consumer pauses while the next lifecycle commits arrive.
    first.progress('2/3')
    ctx.jobs.kill(nested.id, child.id, 'stop')
    const update = await next(iterator)
    expect(update?.jobs[0]?.progress).toBe('2/3')
    expect(update?.jobs[2]?.status).toBe('stopping')
    await nested.settle({ status: 'killed' })
    expect((await next(iterator))?.jobs[2]?.status).toBe('killed')
    ctx.jobs.remove(nested.id, child.id)
    expect((await next(iterator))?.jobs).toHaveLength(2)
    startJob(ctx, { owner: child.id, label: 'next round' })
    expect((await next(iterator))?.jobs.at(-1)?.label).toBe('next round')
    const pending = next(iterator)
    abort.abort()
    expect(await pending).toBeUndefined()
    expect(batch).toHaveBeenCalledTimes(6)
    await ctx.fiber.dispose()
  })

  it('accepts the exact size limit and rejects malformed or oversized batches', async () => {
    const ctx = await mount()
    const ids = Array.from({ length: 4096 }, (_, i) => `s${i}` as SessionId)
    const abort = new AbortController()
    const open = (sessionIds: SessionId[]) => ctx.jobController.listMany({ sessionIds }, abort.signal)[Symbol.asyncIterator]()
    for (const invalid of [[], [' ' as SessionId], [...ids, 'additional' as SessionId]]) {
      await expect(next(open(invalid))).rejects.toMatchObject({ code: 'gateway/bad-request' })
    }
    const iterator = open([...ids, 's0' as SessionId])
    expect(await next(iterator)).toEqual({ type: 'rows', jobs: [] })
    abort.abort()
    expect(await next(iterator)).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('ignores extra batch arguments on the single-session endpoint', async () => {
    const ctx = await mount()
    const alice = await registerAgent(ctx, 'alice')
    const bob = await registerAgent(ctx, 'bob')
    startJob(ctx, { owner: bob.id, label: 'private' })
    const request = { sessionId: alice.id, sessionIds: [bob.id] }
    const abort = new AbortController()
    const iterator = ctx.jobController.list(request, abort.signal)[Symbol.asyncIterator]()
    expect(await next(iterator)).toEqual({ type: 'rows', jobs: [] })
    abort.abort()
    expect(await next(iterator)).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('checks all requested sessions through the Gateway and stops on revocation without leaking unowned jobs', async () => {
    const ctx = await mount()
    await ctx.plugin(RemoteAccessService)
    await ctx.plugin(TypertGatewayService)
    const alice = await registerAgent(ctx, 'alice')
    const bob = await registerAgent(ctx, 'bob')
    const task = startJob(ctx, { owner: alice.id })
    startJob(ctx, { label: 'unowned' })
    const peer = new Peer(ctx, { principal: { kind: 'job-reader' } })
    const allowed = new Set([alice.id])
    ctx.remoteAccess.registerPolicy('job-reader', {
      bindings: () => [...allowed].map(id => ({
        role: { name: 'job-reader', resource: 'session', actions: ['job/listMany'] },
        resource: { kind: 'session', id },
      })),
    })
    const open = () => ctx.typertGateway.stream({
      peer, namespace: 'job', method: 'listMany', args: { request: { sessionIds: [alice.id, bob.id] } },
    })
    await expect(open()).rejects.toMatchObject({ code: 'remote-access/denied' })
    allowed.add(bob.id)
    const iterator = (await open())[Symbol.asyncIterator]()
    expect(await next(iterator)).toEqual({ type: 'rows', jobs: [ctx.jobs.get(task.id, alice.id)] })
    allowed.delete(bob.id)
    task.progress('must not arrive')
    await expect(next(iterator)).rejects.toMatchObject({ code: 'remote-access/denied' })
    await ctx.fiber.dispose()
  })
})

describe('streamJobRows', () => {
  it('opens with the visible set and re-sends it after each coalesced lifecycle burst', async () => {
    const ctx = await harness()
    const alice = await registerAgent(ctx, 'alice')
    const bob = await registerAgent(ctx, 'bob')
    startJob(ctx, { label: 'shared' })
    const mine = startJob(ctx, { label: 'mine', owner: alice.id })
    startJob(ctx, { label: 'theirs', owner: bob.id })

    const abort = new AbortController()
    const iterator = streamJobRows(ctx.jobs, { sessionId: alice.id }, ROWS, abort.signal)[Symbol.asyncIterator]()
    const first = await next(iterator)
    expect(first?.jobs.map(job => job.label)).toEqual(['shared', 'mine'])

    // Another owner's lifecycle and this job's own output never wake the roster;
    // the next frame is the one the settlement earns, and it carries the final
    // byte count without a frame per append.
    startJob(ctx, { label: 'theirs too', owner: bob.id })
    mine.append('progress bytes')
    await wait(20)
    const pending = next(iterator)
    await mine.settle({ status: 'completed', detail: 'exit code: 0' })
    const second = await pending
    expect(second?.jobs.map(job => job.label)).toEqual(['shared', 'mine'])
    expect(second?.jobs[1]).toMatchObject({ status: 'completed', detail: 'exit code: 0', output: { total: 14 } })
    abort.abort()
    expect(await next(iterator)).toBeUndefined()
  })

  it('follows progress, stopping, and registration commits', async () => {
    const ctx = await harness()
    const alice = await registerAgent(ctx, 'alice')
    const job = startJob(ctx, { label: 'first', owner: alice.id, slowStop: true })
    const abort = new AbortController()
    const iterator = streamJobRows(ctx.jobs, { sessionId: alice.id }, ROWS, abort.signal)[Symbol.asyncIterator]()
    await next(iterator)

    job.progress('3/10')
    expect((await next(iterator))?.jobs[0]).toMatchObject({ progress: '3/10' })
    ctx.jobs.kill(job.id, alice.id, 'enough')
    expect((await next(iterator))?.jobs[0]).toMatchObject({ status: 'stopping', progress: '3/10' })
    startJob(ctx, { label: 'second', owner: alice.id })
    expect((await next(iterator))?.jobs.map(entry => entry.label)).toEqual(['first', 'second'])
    abort.abort()
    expect(await next(iterator)).toBeUndefined()
    await job.settle({ status: 'killed' })
  })

  it('drops an owner\'s rows when its lifecycle ends, keeping the unowned set', async () => {
    const ctx = await harness()
    const alice = await registerAgent(ctx, 'alice')
    startJob(ctx, { label: 'shared' })
    startJob(ctx, { label: 'mine', owner: alice.id })
    const abort = new AbortController()
    const iterator = streamJobRows(ctx.jobs, { sessionId: alice.id }, ROWS, abort.signal)[Symbol.asyncIterator]()
    expect((await next(iterator))?.jobs).toHaveLength(2)

    await alice.disposeScope()
    // Teardown cancels, settles, and removes the owned job; the frames land in
    // that order, and the last one holds the unowned job alone.
    let frame = await next(iterator)
    while (frame !== undefined && frame.jobs.length !== 1) frame = await next(iterator)
    expect(frame?.jobs.map(job => job.label)).toEqual(['shared'])
    abort.abort()
    expect(await next(iterator)).toBeUndefined()
  })

  it('stops cleanly on abort while idle and refuses an already-aborted signal', async () => {
    const ctx = await harness()
    startJob(ctx, { label: 'idle' })
    const abort = new AbortController()
    const iterator = streamJobRows(ctx.jobs, { sessionId: 'nobody' as never }, ROWS, abort.signal)[Symbol.asyncIterator]()
    expect((await next(iterator))?.jobs.map(job => job.label)).toEqual(['idle'])
    await wait(10)
    abort.abort()
    expect(await next(iterator)).toBeUndefined()

    const aborted = new AbortController()
    aborted.abort()
    const refused = streamJobRows(ctx.jobs, { sessionId: 'nobody' as never }, ROWS, aborted.signal)[Symbol.asyncIterator]()
    await expect(refused.next()).rejects.toThrow()
  })
})
