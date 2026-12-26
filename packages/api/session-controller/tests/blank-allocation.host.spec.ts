/** Interactive opens against the ordinary Host, persistent Workspace registry and Session logs. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, vi } from 'vitest'
import { configurationFixture } from '../../../settings/settings/tests/configuration-fixture.ts'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import type { SessionRequestId } from '../src/types.ts'
import { createSessionTestController, storeSession } from './test-remote.ts'

const conflict = { code: 'session/reuse-conflict' }
const invalid = { code: 'gateway/bad-request' }
const allow = () => {}

async function mount(ctx: Context, home: string, logs = 'sessions') {
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(LocalFileSystem, { cwd: home })
  await ctx.plugin(JsonlSessionPersistence, { root: join(home, logs) })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(home, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(AgentPresets, { default: 'standard' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async *apply(owner: Context) {
      for (const id of ['standard', 'other']) yield await owner.agentPresets.register({ id, plugins: [] })
    },
  })
  await mountAgentLoopTestHarness(ctx)
  const workspace = await ctx.workspaceRegistry.create(home)
  const controller = await createSessionTestController(ctx, {
    cwd: home, defaultModelSelection: () => ({ provider: 'test', model: 'initial' }),
  })
  const commands = new SessionCommandController(ctx, new ApiSessionAgentController(ctx), home)
  const request = { workspaceId: workspace.id, openRequestId: 'window-a/open-1', agentPreset: 'standard' }
  return { ctx, controller, commands, request, workspace, home }
}

async function host() {
  const { ctx, home, start } = await configurationFixture({ hmr: false })
  const current = await mount(ctx, home)
  return { ...current, restart: async (logs?: string) => {
    await ctx.fiber.dispose()
    return mount(await start(), home, logs)
  } }
}

async function allocator({ ctx, commands }: Awaited<ReturnType<typeof mount>>) {
  const { BlankAllocation } = await import('../src/blank-allocation.ts')
  return new BlankAllocation(ctx, commands)
}

describe('Host blank allocation', () => {
  it('keeps ordinary plugin creation and reuse under a caller-named id', async () => {
    const { controller, workspace, ctx } = await host()
    const sessionId = SessionId('plugin-named')
    const request = { workspaceId: workspace.id, sessionId }
    expect((await controller.create(request)).sessionId).toBe(sessionId)
    expect((await controller.create(request)).sessionId).toBe(sessionId)
    expect(workspace.sessionIds).toEqual([sessionId])
    expect(ctx.agents.get(sessionId)?.session.header.cwd).toBe(workspace.path)
  })

  it('separates windows before binding and coalesces concurrent retries without touching another blank', async () => {
    const h = await host()
    const existing = await h.controller.create({ workspaceId: h.workspace.id, agentPreset: 'standard' })
    const agent = h.ctx.agents.get(existing.sessionId)!
    const before = agent.session.snapshotEvents()
    const service = await allocator(h)
    const other = { ...h.request, openRequestId: 'window-b/open-1' }
    const [a, b, retry] = await Promise.all([
      service.allocate(h.request, allow),
      service.allocate(other, allow),
      service.allocate(h.request, allow),
    ])
    expect(retry.sessionId).toBe(a.sessionId)
    expect([retry.replayed, a.replayed].sort()).toEqual([false, true])
    expect(b.replayed).toBe(false)
    expect(new Set([existing.sessionId, a.sessionId, b.sessionId]).size).toBe(3)
    expect(h.workspace.sessionIds).toHaveLength(3)
    for (const result of [a, b]) {
      expect(h.workspace.sessionIds).toContain(result.sessionId)
      expect(h.ctx.agents.get(result.sessionId)?.session.header.cwd).toBe(h.workspace.path)
      expect(result.agentPreset).toBe('standard')
    }
    expect(agent.session.snapshotEvents()).toEqual(before)
  })

  it('protects queued first input during maintenance and does not replay it after cancellation', async () => {
    const h = await host()
    const { sessionId } = await h.controller.create({ workspaceId: h.workspace.id })
    const agent = h.ctx.agents.get(sessionId)!
    await agent.runMaintenance(async () => {
      try {
        await h.controller.prompt({ sessionId, requestId: brandString<SessionRequestId>('queued'), mode: 'queue',
          content: [{ type: 'text', text: 'waiting' }] }, new AbortController().signal)
        expect(agent.inbox.nextTurn).toHaveLength(1)
        expect(agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
        const service = await allocator(h)
        expect((await service.allocate(h.request, allow)).sessionId).not.toBe(sessionId)
        expect(agent.inbox.nextTurn).toHaveLength(1)
      } finally {
        agent.inbox.clear()
      }
    })
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
  })

  it('rejects payload substitution during an open and after restart', async () => {
    const h = await host()
    const path = join(h.home, 'other')
    await mkdir(path)
    const other = await h.ctx.workspaceRegistry.create(path)
    const service = await allocator(h)
    const pending = service.allocate(h.request, allow)
    await expect(service.allocate({ ...h.request, agentPreset: 'other' }, allow)).rejects.toMatchObject(conflict)
    const original = await pending
    const cold = await h.restart()
    const next = await allocator(cold)
    await expect(next.allocate({ ...h.request, workspaceId: other.id }, allow)).rejects.toMatchObject(conflict)
    await expect(next.allocate(h.request, allow)).resolves.toMatchObject({ sessionId: original.sessionId, replayed: true })
    expect(cold.workspace.sessionIds).toEqual([original.sessionId])
    expect(cold.ctx.workspaceRegistry.get(other.id)?.sessionIds).toEqual([])
  })

  it('validates request identities and refuses caller-selected session ids before creation', async () => {
    const h = await host()
    const service = await allocator(h)
    const forged = { ...h.request, sessionId: SessionId('injected') }
    for (const request of [forged, ...['', ' ', ' bad', 'bad ', 'a\nb', 'a\u0000b', 'a\u007fb', 'a'.repeat(257)]
      .map(openRequestId => ({ ...h.request, openRequestId }))]) {
      await expect(service.allocate(request, allow)).rejects.toMatchObject(invalid)
    }
    expect(h.workspace.sessionIds).toEqual([])
    for (const openRequestId of ['a', 'z'.repeat(256)]) {
      await expect(service.allocate({ ...h.request, openRequestId }, allow)).resolves.toMatchObject({ replayed: false })
    }
  })

  it.each(['__proto__', 'constructor', 'toString'])('persists the literal request key %s across restart', async (openRequestId) => {
    const h = await host()
    const request = { ...h.request, openRequestId }
    const service = await allocator(h)
    const first = await service.allocate(request, allow)
    expect(first.replayed).toBe(false)
    const sibling = await service.allocate(h.request, allow)
    expect(sibling.sessionId).not.toBe(first.sessionId)
    const cold = await h.restart()
    const restarted = await allocator(cold)
    await expect(restarted.allocate(request, allow)).resolves.toMatchObject({ sessionId: first.sessionId, replayed: true })
    await expect(restarted.allocate(h.request, allow)).resolves.toMatchObject({ sessionId: sibling.sessionId, replayed: true })
    expect(cold.workspace.sessionIds).toHaveLength(2)
  })

  it('recovers an attached Session after a transient flush failure as a replay', async () => {
    const h = await host()
    const service = await allocator(h)
    const flush = vi.spyOn(h.ctx.sessions, 'flush').mockResolvedValueOnce(false)
    try {
      await expect(service.allocate(h.request, allow)).rejects.toMatchObject({ code: 'gateway/internal' })
      expect(h.workspace.sessionIds).toHaveLength(1)
      const [sessionId] = h.workspace.sessionIds
      const authorize = vi.fn()
      await expect(service.allocate(h.request, authorize)).resolves.toMatchObject({ sessionId, replayed: true })
      expect(authorize).toHaveBeenCalledWith(sessionId)
      expect(flush).toHaveBeenCalledTimes(2)
      expect(h.workspace.sessionIds).toEqual([sessionId])
      expect(h.ctx.agents.list().map(agent => agent.id)).toEqual([sessionId])
    } finally {
      flush.mockRestore()
    }
  })

  it('reauthorizes each retry against its exact Session, including a concurrent caller', async () => {
    const h = await host()
    const service = await allocator(h)
    const denied = new Error('access revoked')
    const reject = vi.fn((id?: SessionId) => { if (id !== undefined) throw denied })
    const pending = service.allocate(h.request, allow)
    await expect(service.allocate(h.request, reject)).rejects.toThrow('access revoked')
    const original = await pending
    expect(reject).toHaveBeenCalledWith(original.sessionId)
    await expect(service.allocate(h.request, reject)).rejects.toThrow('access revoked')
    expect(h.workspace.sessionIds).toEqual([original.sessionId])
  })

  it.each(['archived', 'detached', 'missing', 'replaced'])('rejects replay when the original Session is %s', async (state) => {
    const h = await host()
    const { sessionId } = await (await allocator(h)).allocate(h.request, allow)
    if (state === 'archived') await h.ctx.workspaceRegistry.archiveSession(sessionId)
    if (state === 'detached') await h.workspace.detachSession(sessionId)
    // A different JSONL root simulates lost logs without deleting any files or the allocation receipt.
    const cold = await h.restart(state === 'missing' || state === 'replaced' ? 'replacement' : 'sessions')
    if (state === 'replaced') {
      await storeSession(cold.ctx, buildSessionHeader(sessionId, { cwd: cold.workspace.path, agentPreset: 'standard' }))
    }
    const before = [...cold.workspace.sessionIds]
    await expect((await allocator(cold)).allocate(h.request, allow)).rejects.toMatchObject(conflict)
    expect(cold.workspace.sessionIds).toEqual(before)
    expect(cold.ctx.agents.list()).toEqual([])
  })

  it('replays an engaged Session after restart without publishing another Agent or rewriting its choices', async () => {
    const h = await host()
    const service = await allocator(h)
    const { sessionId } = await service.allocate(h.request, allow)
    const agent = h.ctx.agents.get(sessionId)!
    agent.model.select({ provider: 'test', model: 'changed' })
    await h.controller.prompt({ sessionId, requestId: brandString<SessionRequestId>('sent'), mode: 'queue',
      content: [{ type: 'text', text: 'already sent' }] }, new AbortController().signal)
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'turn/start')).toBe(true)
    const cold = await h.restart()
    const authorize = vi.fn()
    await expect((await allocator(cold)).allocate(h.request, authorize)).resolves.toMatchObject({ sessionId, replayed: true })
    expect(authorize).toHaveBeenCalledWith(sessionId)
    expect(cold.ctx.agents.list()).toEqual([])
    await using reader = await cold.ctx.sessionPersistence.open(sessionId, 'read')
    expect((await reader.read()).events).toEqual(events)
  })
})
