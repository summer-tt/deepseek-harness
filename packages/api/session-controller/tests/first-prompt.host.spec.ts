/** First-prompt admission through a Host plugin, the production Agent loop and JSONL storage. */
import { mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { scheduler } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { configurationFixture } from '../../../settings/settings/tests/configuration-fixture.ts'
import type { SessionRequestId } from '../src/types.ts'
import { createSessionTestController, storeSession } from './test-remote.ts'

const sessionId = SessionId('first-prompt')
const initialModelSelection = { provider: 'test', model: 'initial' }
const prompt = {
  requestId: brandString<SessionRequestId>('first'),
  content: [{ type: 'text', text: 'first input' }],
  clientTimeZone: 'Asia/Singapore',
} as const
const otherPrompt = {
  sessionId, mode: 'queue', requestId: brandString<SessionRequestId>('second'),
  content: [{ type: 'text', text: 'ordinary input' }],
} as const
const image = {
  type: 'image', mediaType: 'image/png', name: 'pixel.png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC',
} as const
const imagePrompt = { ...prompt, content: [...prompt.content, image] }
const accepted = { sessionId, accepted: true, replayed: false }
const replayed = { ...accepted, replayed: true }
const conflict = { code: 'session/reuse-conflict' }
const selection: SessionEvent = { type: 'model/selection', seq: SessionSeq(0), time: 1, data: initialModelSelection }

function insertions(events: readonly SessionEvent[]) {
  return events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
}

async function mount(ctx: Context, home: string) {
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(LocalFileSystem, { cwd: home })
  await ctx.plugin(JsonlSessionPersistence, { root: join(home, 'sessions') })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(home, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  await ctx.plugin(AgentPresets, { default: 'standard' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async *apply(owner: Context) {
      for (const id of ['standard', 'other']) yield await owner.agentPresets.register({ id, plugins: [] })
    },
  })
  await mountAgentLoopTestHarness(ctx)
  const streamed = vi.fn<(options: GenerateOptions) => Promise<void>>().mockResolvedValue(undefined)
  const removeProvider = ctx.llm.registerAdapter(['test'], new class extends LlmAdapter {
    override async listModels(provider: string) {
      return ['original', 'initial'].map(id => ({ provider, id, name: id }))
    }

    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      await streamed(options)
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'response' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  const workspace = await ctx.workspaceRegistry.create(home)
  const controller = await createSessionTestController(ctx, { defaultModelSelection: () => initialModelSelection, cwd: home })
  const request = { sessionId, workspaceId: workspace.id, initialModelSelection, prompt }
  const agent = () => {
    const current = ctx.agents.get(sessionId)
    if (current === undefined) throw new Error('expected a published Agent')
    return current
  }
  const stored = async () => {
    await using reader = await ctx.sessionPersistence.open(sessionId, 'read')
    return (await reader.read()).events
  }
  const storeDraft = async () => {
    await storeSession(ctx, buildSessionHeader(sessionId, { cwd: workspace.path, agentPreset: 'standard' }), [selection])
    await workspace.attachSession(sessionId)
  }
  return { ctx, workspace, controller, request, agent, stored, storeDraft, streamed, removeProvider }
}

async function harness() {
  const { ctx, home, start } = await configurationFixture({ hmr: false })
  return {
    ...await mount(ctx, home), home,
    restart: async () => {
      await ctx.fiber.dispose()
      return mount(await start(), home)
    },
  }
}

describe('Host first prompt', () => {
  it('publishes the configured Agent before prompting and keeps the active turn when the caller unloads', async () => {
    const { ctx, controller, request, workspace, streamed, agent, stored } = await harness()
    const methods = remoteMethods(controller).map(marker => marker.method)
    expect(methods).toContain('prompt')
    expect(methods).not.toContain('admitFirstPrompt')
    const caller = Promise.withResolvers<Context>()
    const owner = await ctx.plugin({
      inject: ['sessionController', 'agents'],
      apply(child: Context) { caller.resolve(child) },
    })
    const child = await caller.promise
    const control = await child.agents.create({ sessionId: SessionId('caller-owned'), meta: { cwd: workspace.path } })
    const order: string[] = []
    ctx.on('agent/created', () => { order.push('published') })
    ctx.on('session/event', (_session, event) => {
      if (event.type === 'agent/inbox/spliced' && event.data.inserted.length > 0) order.push('queued')
    })
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    onTestFinished(() => { release.resolve(undefined) })
    streamed.mockImplementationOnce(async ({ signal }) => {
      started.resolve(undefined)
      signal?.addEventListener('abort', () => { release.resolve(undefined) }, { once: true })
      await release.promise
    })

    await expect(child.sessionController.admitFirstPrompt(request, {
      beforePublish(session) {
        expect(ctx.agents.get(session.id)).toBeUndefined()
        expect(session.header).toMatchObject({ id: sessionId, cwd: workspace.path, agentPreset: 'standard', isSeeded: false })
        expect(session.eventAt(SessionSeq(0))).toMatchObject({ type: 'model/selection', data: initialModelSelection })
        order.push('setup')
      },
      beforePrompt(session) {
        expect(agent().session).toBe(session)
        expect(workspace.sessionIds).toEqual([sessionId])
        order.push('ready')
      },
    })).resolves.toEqual(accepted)
    await started.promise
    expect(order).toEqual(['setup', 'published', 'ready', 'queued'])
    expect(insertions(await stored())).toMatchObject([{
      source: { kind: 'user', rpcId: prompt.requestId, clientTimeZone: prompt.clientTimeZone }, content: prompt.content,
    }])
    const running = agent()
    await owner.dispose()
    expect(ctx.agents.get(control.agent.id)).toBeUndefined()
    expect(agent()).toBe(running)
    expect(running.status).toBe('running')
    expect(streamed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(initialModelSelection))
    release.resolve(undefined)
    await running.whenIdle()
    expect(running.session.snapshotEvents().filter(event => event.type === 'turn/end'))
      .toMatchObject([{ data: { reason: { kind: 'completed' } } }])
  })

  it('preserves exact-id creation while ordinary creation can mint a new id after a turn', async () => {
    const { controller, request, agent, workspace } = await harness()
    await expect(controller.createWithInitialModel(request)).resolves.toMatchObject({ sessionId })
    const blank = agent()
    await expect(controller.admitFirstPrompt(request)).resolves.toEqual(accepted)
    await blank.whenIdle()
    expect(agent()).toBe(blank)
    await expect(controller.createWithInitialModel(request)).rejects.toMatchObject(conflict)
    const created = await controller.create(request)
    expect(created.sessionId).not.toBe(sessionId)
    expect(workspace.sessionIds).toContain(created.sessionId)
  })

  it('serializes competing creates and first inputs without allocating substitute identities', async () => {
    const { ctx, controller, request, workspace, agent } = await harness()
    const reservation = { ...request, agentPreset: 'other' }
    const [first, create, competing, retry] = await Promise.allSettled([
      controller.admitFirstPrompt(reservation),
      controller.createWithInitialModel(reservation),
      controller.admitFirstPrompt({ ...reservation, prompt: otherPrompt }),
      controller.admitFirstPrompt(reservation),
    ])
    expect(first).toEqual({ status: 'fulfilled', value: accepted })
    expect(create).toMatchObject({ status: 'rejected', reason: conflict })
    expect(competing).toMatchObject({ status: 'rejected', reason: conflict })
    expect(retry).toEqual({ status: 'fulfilled', value: replayed })
    await agent().whenIdle()
    expect(ctx.agentPresets.composedPreset(agent().ctx)).toBe('other')
    expect(workspace.sessionIds).toEqual([sessionId])
    expect(insertions(agent().session.snapshotEvents())).toMatchObject([{ source: { rpcId: prompt.requestId } }])
  })

  it('serializes duplicate first inputs and ordinary cold activation under one writer', async () => {
    const { ctx, controller, request, storeDraft, agent, streamed } = await harness()
    await storeDraft()
    const published = vi.fn()
    ctx.on('agent/created', published)
    const beforePrompt = vi.fn()
    const [one, two, lookup] = await Promise.all([
      controller.admitFirstPrompt(request, { beforePrompt }),
      controller.admitFirstPrompt(request, { beforePrompt }),
      controller.resolveAgent(sessionId),
    ])
    expect([one, two]).toEqual([accepted, replayed])
    expect('agent' in lookup && lookup.agent).toBe(agent())
    await agent().whenIdle()
    expect(published).toHaveBeenCalledOnce()
    expect(beforePrompt).toHaveBeenCalledOnce()
    expect(streamed).toHaveBeenCalledOnce()
    expect(insertions(agent().session.snapshotEvents())).toHaveLength(1)
  })

  it('refuses a matching blank Agent whose lifetime belongs to a different plugin', async () => {
    const { ctx, controller, request, workspace, streamed } = await harness()
    const caller = Promise.withResolvers<Context>()
    const owner = await ctx.plugin({ inject: ['agents'], apply(child: Context) { caller.resolve(child) } })
    const { agent } = await (await caller.promise).agents.create({
      sessionId, meta: { cwd: workspace.path, agentPreset: 'standard' }, seed: [selection],
      async setup(agentCtx) {
        installModelSelection(agentCtx)
        await ctx.agentPresets.mount(agentCtx, 'standard')
      },
    })
    await workspace.attachSession(sessionId)
    await expect(controller.admitFirstPrompt(request)).rejects.toMatchObject(conflict)
    expect(ctx.agents.get(sessionId)).toBe(agent)
    expect(insertions(agent.session.snapshotEvents())).toEqual([])
    expect(streamed).not.toHaveBeenCalled()
    await owner.dispose()
    expect(ctx.agents.get(sessionId)).toBeUndefined()
  })

  it('reports a busy Agent when setup awaits its own unpublished identity', async () => {
    const { controller, request, agent } = await harness()
    const beforePublish = vi.fn(async () => {
      await expect(controller.resolveAgent(sessionId)).resolves.toMatchObject({ error: { code: 'session/agent-busy' } })
    })
    await expect(controller.admitFirstPrompt(request, { beforePublish })).resolves.toEqual(accepted)
    expect(beforePublish).toHaveBeenCalledOnce()
    const published = await controller.resolveAgent(sessionId)
    expect('agent' in published && published.agent).toBe(agent())
    await agent().whenIdle()
  })

  it('rejects an indirect wait on an unpublished ancestor and releases both reservations', async () => {
    const { controller, request, ctx } = await harness()
    const second = { ...request, sessionId: SessionId('other-draft') }
    await controller.admitFirstPrompt(request, {
      async beforePublish() {
        await controller.admitFirstPrompt(second, {
          async beforePublish() {
            await expect(controller.resolveAgent(sessionId)).resolves.toMatchObject({ error: { code: 'session/agent-busy' } })
            await expect(controller.admitFirstPrompt(request)).rejects.toMatchObject({ code: 'session/agent-busy' })
          },
        })
      },
    })
    await Promise.all(ctx.agents.list().map(agent => agent.whenIdle()))
    await expect(controller.admitFirstPrompt(request)).resolves.toEqual(replayed)
    await expect(controller.admitFirstPrompt(second)).resolves.toEqual({ ...replayed, sessionId: second.sessionId })
  })

  it('rejects mutual waits between two independent unpublished Agents', async () => {
    const { controller, request, ctx, streamed } = await harness()
    const second = { ...request, sessionId: SessionId('parallel-draft') }
    const barrier = Promise.withResolvers<undefined>()
    const expired = Promise.withResolvers<never>()
    const entered = new Set<SessionId>()
    const rendezvous = async (id: SessionId) => {
      entered.add(id)
      if (entered.size === 2) barrier.resolve(undefined)
      await Promise.race([barrier.promise, expired.promise])
    }
    // Release both hooks on timeout so the Agent loop can close both writers.
    const timeout = setTimeout(() => {
      expired.reject(new Error(`Timed out waiting for peer admission after ${entered.size} hooks entered beforePublish`))
    }, 1_500)
    try {
      const results = await Promise.allSettled([
        controller.admitFirstPrompt(request, {
          async beforePublish(session) {
            await rendezvous(session.id)
            await expect(Promise.race([controller.resolveAgent(second.sessionId), expired.promise]))
              .resolves.toMatchObject({ error: { code: 'session/agent-busy' } })
          },
        }),
        controller.admitFirstPrompt(second, {
          async beforePublish(session) {
            await rendezvous(session.id)
            await expect(Promise.race([controller.admitFirstPrompt(request), expired.promise]))
              .rejects.toMatchObject({ code: 'session/agent-busy' })
          },
        }),
      ])
      for (const result of results) if (result.status === 'rejected') throw result.reason
      expect(entered).toEqual(new Set([sessionId, second.sessionId]))
      await Promise.all(ctx.agents.list().map(agent => agent.whenIdle()))
      expect(streamed).toHaveBeenCalledTimes(2)
    } finally {
      clearTimeout(timeout)
    }
  })

  it('leaves a held writer untouched and retries under the same id once it closes', async () => {
    const { ctx, controller, request, storeDraft, agent } = await harness()
    await storeDraft()
    {
      await using writer = await ctx.sessionPersistence.open(sessionId, 'write')
      await expect(controller.admitFirstPrompt(request)).rejects.toMatchObject({ code: 'session/writer-held' })
      expect(ctx.agents.list()).toEqual([])
      expect((await writer.read()).events).toEqual([selection])
      expect((await ctx.sessionPersistence.list()).map(row => row.header.id)).toEqual([sessionId])
    }
    await expect(controller.admitFirstPrompt(request)).resolves.toEqual(accepted)
    await agent().whenIdle()
  })

  it('checks the acquired writer again if another Host completed a turn after the cold read', async () => {
    const { ctx, controller, request, storeDraft, stored } = await harness()
    await storeDraft()
    const resolve = ctx.agentPresets.resolve.bind(ctx.agentPresets)
    vi.spyOn(ctx.agentPresets, 'resolve').mockImplementationOnce(async (preset) => {
      await using writer = await ctx.sessionPersistence.open(sessionId, 'write')
      await writer.append([
        { type: 'turn/start', seq: SessionSeq(1), time: 2, data: { turn: 1 } },
        { type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
      ])
      await writer.flush()
      return await resolve(preset)
    })
    const beforePublish = vi.fn()
    await expect(controller.admitFirstPrompt(request, { beforePublish })).rejects.toMatchObject(conflict)
    expect(beforePublish).not.toHaveBeenCalled()
    expect(ctx.agents.list()).toEqual([])
    const events = await stored()
    expect(events).toEqual([
      selection,
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
      { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ])
  })

  it('accepts the canonical directory through an alias and refuses another Workspace', async () => {
    const { ctx, home, request, controller, agent } = await harness()
    const real = join(home, 'project')
    const alias = join(home, 'alias')
    await mkdir(real)
    await symlink(real, alias, 'junction')
    const workspace = await ctx.workspaceRegistry.create(alias)
    await controller.createWithInitialModel({ sessionId, cwd: alias, initialModelSelection })
    expect(agent().session.header.cwd).toBe(workspace.path)
    await expect(controller.admitFirstPrompt(request)).rejects.toMatchObject(conflict)
    vi.spyOn(workspace, 'path', 'get').mockReturnValue(alias)
    await expect(controller.admitFirstPrompt({ ...request, workspaceId: workspace.id })).resolves.toEqual(accepted)
    await agent().whenIdle()
    expect(workspace.sessionIds).toEqual([sessionId])
  })

  it.each([
    { origin: 'subagent' }, { origin: 'side' }, { origin: 'rewind' }, { isSeeded: true },
    { agentPreset: 'other' },
  ] as const)('does not adopt a cold Session with incompatible metadata %j', async (meta) => {
    const { ctx, request, controller, workspace, stored } = await harness()
    const header = buildSessionHeader(sessionId, {
      cwd: workspace.path, agentPreset: 'standard', ...meta,
      ...'origin' in meta ? { parentSession: SessionId('parent') } : {},
    })
    const events: SessionEvent[] = [selection]
    if (header.isSeeded) {
      events[0] = { type: 'session/end-seed', seq: SessionSeq(0), time: 1, data: { inherited: true } }
      events.push({ ...selection, seq: SessionSeq(1) })
    }
    await storeSession(ctx, header, events)
    await workspace.attachSession(sessionId)
    await expect(controller.admitFirstPrompt(request)).rejects.toMatchObject(conflict)
    expect(ctx.agents.list()).toEqual([])
    expect(await stored()).toEqual(events)
  })

  it('refuses an unrelated blank Session lacking the initial selection', async () => {
    const { ctx, controller, request, workspace, stored } = await harness()
    await storeSession(ctx, buildSessionHeader(sessionId, { cwd: workspace.path, agentPreset: 'standard' }))
    await workspace.attachSession(sessionId)
    await expect(controller.admitFirstPrompt(request)).rejects.toMatchObject(conflict)
    expect(await stored()).toEqual([])
  })

  it('does not replace the selected model or preset, or activate an archived draft', async () => {
    const { ctx, controller, request, agent } = await harness()
    await controller.createWithInitialModel(request)
    const events = agent().session.snapshotEvents()
    await expect(controller.admitFirstPrompt({ ...request, agentPreset: 'other' })).rejects.toMatchObject(conflict)
    await expect(controller.admitFirstPrompt({
      ...request, initialModelSelection: { provider: 'test', model: 'original' },
    })).rejects.toMatchObject(conflict)
    await ctx.workspaceRegistry.archiveSession(sessionId)
    await expect(controller.admitFirstPrompt(request)).rejects.toMatchObject(conflict)
    expect(agent().session.snapshotEvents()).toEqual(events)
    expect(ctx.agents.list().map(item => item.id)).toEqual([sessionId])
  })

  it('resumes only the original first receipt after later turns and removal of the model', async () => {
    const { controller, request, agent, restart } = await harness()
    await controller.admitFirstPrompt(request)
    await agent().whenIdle()
    await controller.selectSessionModel({ sessionId, provider: 'test', model: 'original' })
    await controller.prompt(otherPrompt, new AbortController().signal)
    await agent().whenIdle()
    const cold = await restart()
    cold.removeProvider()
    const authorize = vi.fn()
    const beforePublish = vi.fn()
    const beforePrompt = vi.fn()
    await expect(cold.controller.admitFirstPrompt(request, { authorize, beforePublish, beforePrompt })).resolves.toEqual(replayed)
    expect(authorize).toHaveBeenCalled()
    expect(beforePublish).not.toHaveBeenCalled()
    expect(beforePrompt).not.toHaveBeenCalled()
    expect(cold.ctx.agents.list()).toEqual([])
    for (const requestId of [otherPrompt.requestId, brandString<SessionRequestId>('unseen')]) {
      await expect(cold.controller.admitFirstPrompt({ ...request, prompt: { ...prompt, requestId } }))
        .rejects.toMatchObject(conflict)
    }
    expect(insertions(await cold.stored()).map(message => message.source)).toMatchObject([
      { rpcId: prompt.requestId }, { rpcId: otherPrompt.requestId },
    ])
    expect(cold.streamed).not.toHaveBeenCalled()
  })
})

describe('First-prompt failures and recovery', () => {
  it('rejects invalid prompt input, missing authorization and unavailable models before creating anything', async () => {
    const { ctx, controller, request, workspace, removeProvider } = await harness()
    for (const content of [[], [{ type: 'text', text: '  ' }]] as const) {
      await expect(controller.admitFirstPrompt({ ...request, prompt: { ...prompt, content } }))
        .rejects.toMatchObject({ code: 'gateway/bad-request' })
    }
    await expect(controller.admitFirstPrompt({ ...request, prompt: { ...prompt, clientTimeZone: 'not/a/zone' } }))
      .rejects.toMatchObject({ code: 'session/invalid-time-zone' })
    const denied = new Error('caller revoked')
    await expect(controller.admitFirstPrompt(request, { authorize() { throw denied } })).rejects.toBe(denied)
    removeProvider()
    await expect(controller.admitFirstPrompt(request)).rejects.toMatchObject({ code: 'session/model-unavailable' })
    expect(ctx.agents.list()).toEqual([])
    expect(workspace.sessionIds).toEqual([])
    expect(await ctx.sessionPersistence.list()).toEqual([])
  })

  it.each(['beforePublish', 'attachSession', 'beforePrompt'] as const)(
    'recovers the same empty Session after %s fails and the Host restarts', async (phase) => {
      const { ctx, workspace, controller, request, stored, restart } = await harness()
      const failure = new Error(`interrupted at ${phase}`)
      const interrupted = vi.fn().mockRejectedValue(failure)
      const beforePrompt = vi.fn()
      if (phase === 'attachSession') vi.spyOn(workspace, 'attachSession').mockRejectedValueOnce(failure)
      const result = controller.admitFirstPrompt(request, {
        ...phase === 'beforePublish' ? { beforePublish: interrupted } : {},
        beforePrompt: phase === 'beforePrompt' ? interrupted : beforePrompt,
      })
      if (phase === 'attachSession') {
        await expect(result).rejects.toMatchObject({ code: 'session/workspace-attach-failed' })
      } else {
        await expect(result).rejects.toBe(failure)
      }
      if (phase === 'beforePublish') expect(ctx.agents.get(sessionId)).toBeUndefined()
      if (phase !== 'beforePrompt') expect(workspace.sessionIds).toEqual([])
      expect(beforePrompt).not.toHaveBeenCalled()
      expect(insertions(await stored())).toEqual([])
      const cold = await restart()
      const beforePublish = vi.fn()
      await expect(cold.controller.admitFirstPrompt(request, { beforePublish, beforePrompt })).resolves.toEqual(accepted)
      await cold.agent().whenIdle()
      expect(beforePublish).toHaveBeenCalledOnce()
      expect(beforePrompt).toHaveBeenCalledOnce()
      expect(cold.workspace.sessionIds).toEqual([sessionId])
      expect((await cold.ctx.sessionPersistence.list()).map(row => row.header.id)).toEqual([sessionId])
      const events = await cold.stored()
      expect(events.filter(event => event.type === 'model/selection')).toHaveLength(1)
      expect(insertions(events)).toHaveLength(1)
    },
  )

  it('rechecks synchronous authorization after the asynchronous hook and before recording input', async () => {
    const { controller, request, agent, streamed } = await harness()
    const denied = new Error('access revoked during setup')
    let authorized = true
    const authorize = () => { if (!authorized) throw denied }
    await expect(controller.admitFirstPrompt(request, {
      authorize,
      async beforePrompt() {
        await Promise.resolve()
        authorized = false
      },
    })).rejects.toBe(denied)
    expect(insertions(agent().session.snapshotEvents())).toEqual([])
    expect(streamed).not.toHaveBeenCalled()
    authorized = true
    await expect(controller.admitFirstPrompt(request, { authorize })).resolves.toEqual(accepted)
    await agent().whenIdle()
    authorized = false
    await expect(controller.admitFirstPrompt(request, { authorize })).rejects.toBe(denied)
    expect(streamed).toHaveBeenCalledOnce()
  })

  it('refuses admission if the configured Workspace disappears during the hook', async () => {
    const { ctx, controller, request, agent } = await harness()
    await expect(controller.admitFirstPrompt(request, {
      async beforePrompt() { await ctx.workspaceRegistry.delete(request.workspaceId) },
    })).rejects.toMatchObject(conflict)
    expect(insertions(agent().session.snapshotEvents())).toEqual([])
  })

  it('refuses a model switch during setup without overwriting the new selection', async () => {
    const { controller, request, agent } = await harness()
    const selected = { provider: 'test', model: 'original' }
    await expect(controller.admitFirstPrompt(request, {
      async beforePrompt() { await controller.selectSessionModel({ sessionId, ...selected }) },
    })).rejects.toMatchObject(conflict)
    expect(agent().model.current()).toEqual(selected)
    expect(insertions(agent().session.snapshotEvents())).toEqual([])
  })

  it('rechecks provider availability after setup if no first input has been accepted yet', async () => {
    const { controller, request, agent, removeProvider, streamed } = await harness()
    await expect(controller.admitFirstPrompt(request, { beforePrompt() { removeProvider() } }))
      .rejects.toMatchObject({ code: 'session/model-unavailable' })
    expect(insertions(agent().session.snapshotEvents())).toEqual([])
    expect(streamed).not.toHaveBeenCalled()
  })

  it('waits for the initial selection to flush before publishing or running setup', async () => {
    const { ctx, controller, request, agent } = await harness()
    const beforePublish = vi.fn()
    const fail = ctx.on('session/flush', () => { throw new Error('selection not confirmed') })
    await expect(controller.admitFirstPrompt(request, { beforePublish }))
      .rejects.toMatchObject({ code: 'session/prompt-persistence-uncertain' })
    expect(beforePublish).not.toHaveBeenCalled()
    expect(ctx.agents.get(sessionId)).toBeUndefined()
    fail()
    await expect(controller.admitFirstPrompt(request, { beforePublish })).resolves.toEqual(accepted)
    expect(beforePublish).toHaveBeenCalledOnce()
    await agent().whenIdle()
    expect(insertions(agent().session.snapshotEvents())).toHaveLength(1)
  })

  it('does not follow an ordinary prompt that arrived during the asynchronous hook', async () => {
    const { controller, request, agent, streamed } = await harness()
    await expect(controller.admitFirstPrompt(request, {
      async beforePrompt() { await controller.prompt(otherPrompt, new AbortController().signal) },
    })).rejects.toMatchObject(conflict)
    await agent().whenIdle()
    await expect(controller.admitFirstPrompt(request)).rejects.toMatchObject(conflict)
    expect(insertions(agent().session.snapshotEvents())).toMatchObject([{ source: { rpcId: otherPrompt.requestId } }])
    expect(streamed).toHaveBeenCalledOnce()
  })

  it('rejects an unavailable provider after an asynchronous authorization', async () => {
    const { controller, request, agent, streamed, removeProvider } = await harness()
    let ready = false
    await expect(controller.admitFirstPrompt(request, {
      beforePrompt() { ready = true },
      async authorize() {
        if (!ready) return
        await scheduler.yield()
        removeProvider()
      },
    })).rejects.toMatchObject({ code: 'session/model-unavailable' })
    expect(insertions(agent().session.snapshotEvents())).toEqual([])
    expect(streamed).not.toHaveBeenCalled()
  })

  it('checks image support again after a provider changes the same model during setup', async () => {
    const { ctx, controller, request, agent, streamed } = await harness()
    await expect(controller.admitFirstPrompt({ ...request, prompt: imagePrompt }, {
      beforePrompt() {
        vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue({
          provider: 'test', id: 'initial', name: 'initial', inputModalities: ['text'],
        })
      },
    })).rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } })
    expect(insertions(agent().session.snapshotEvents())).toEqual([])
    expect(streamed).not.toHaveBeenCalled()
  })

  it('rejects a reentrant model switch during image admission and releases the writer for retries', async () => {
    const { controller, request, agent } = await harness()
    const picture = { ...request, prompt: imagePrompt }
    await expect(controller.admitFirstPrompt(picture, {
      async beforePrompt() { await controller.selectSessionModel({ sessionId, provider: 'test', model: 'original' }) },
    })).rejects.toMatchObject({ code: 'session/agent-busy' })
    expect(agent().model.current()).toEqual(initialModelSelection)
    expect(insertions(agent().session.snapshotEvents())).toEqual([])
    await expect(controller.admitFirstPrompt(picture)).resolves.toEqual(accepted)
    await agent().whenIdle()
    expect(insertions(agent().session.snapshotEvents())).toHaveLength(1)
  })

  it('rejects an invalid image, then confirms a stored image after a failed flush without saving or sending twice', async () => {
    const { ctx, controller, request, agent, stored, streamed, restart } = await harness()
    const invalid = { ...prompt, requestId: brandString<SessionRequestId>('invalid'), content: [{ ...image, data: '' }] }
    await expect(controller.admitFirstPrompt({ ...request, prompt: invalid }))
      .rejects.toMatchObject({ code: 'session/attachment-invalid' })
    expect(insertions(agent().session.snapshotEvents())).toEqual([])
    const save = vi.spyOn(ctx.attachments, 'saveImages')
    const flush = vi.fn(() => { throw new Error('flush confirmation failed') })
    const unregister = ctx.on('session/flush', (session) => {
      if (insertions(session.snapshotEvents()).length > 0) flush()
    })
    const picture = { ...request, prompt: imagePrompt }
    const uncertain = { code: 'session/prompt-persistence-uncertain' }
    await expect(controller.admitFirstPrompt(picture)).rejects.toMatchObject(uncertain)
    await agent().whenIdle()
    await expect(controller.admitFirstPrompt(picture)).rejects.toMatchObject(uncertain)
    expect(flush).toHaveBeenCalledTimes(2)
    unregister()
    await expect(controller.admitFirstPrompt(picture)).resolves.toEqual(replayed)
    expect(save).toHaveBeenCalledOnce()
    expect(streamed).toHaveBeenCalledOnce()
    expect(insertions(await stored())).toMatchObject([{
      content: [...prompt.content, { type: 'image', attachment: { name: 'pixel.png', mediaType: 'image/png' } }],
    }])
    const cold = await restart()
    await expect(cold.controller.admitFirstPrompt(picture)).resolves.toEqual(replayed)
    expect(insertions(await cold.stored())).toHaveLength(1)
    expect(cold.streamed).not.toHaveBeenCalled()
  })
})
