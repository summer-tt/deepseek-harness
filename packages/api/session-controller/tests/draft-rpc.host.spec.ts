import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { remoteMethods, type PeerId, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { expect, it, onTestFinished, vi } from 'vitest'
import { configurationFixture } from '../../../settings/settings/tests/configuration-fixture.ts'
import type { SessionRequestId } from '../src/types.ts'
import { createSessionTestController } from './test-remote.ts'

interface DraftOptions {
  directory?: string
  desktop?: boolean
}

async function mount(root: Context, home: string, options: DraftOptions, sessionRoot: string) {
  // The settings fixture already provides its own home service.
  const ctx = root.isolate('dshHomePath')
  if (options.desktop) ctx.provide('dshHomePath', (...parts: string[]) => join(home, 'desktop', ...parts))
  await ctx.plugin(TypertRegistry)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(LocalFileSystem, { cwd: home })
  await ctx.plugin(JsonlSessionPersistence, { root: join(home, sessionRoot) })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(home, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  await mountAgentLoopTestHarness(ctx)
  const workspace = await ctx.workspaceRegistry.create(home)
  const controller = await createSessionTestController(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'initial' }), cwd: home,
    ...(options.desktop ? { historyCacheBudget: { historyCacheSessionMiB: 8, historyCachePageMiB: 64 } } : {}),
    ...(options.directory === undefined ? {} : { draftDirectory: options.directory && join(home, options.directory) }),
  })
  return { ctx, controller, workspace, workspaceId: workspace.id, signal: new AbortController().signal }
}

async function harness(options: DraftOptions = { directory: 'drafts' }) {
  const { ctx, home, start } = await configurationFixture({ hmr: false })
  return {
    home,
    ...await mount(ctx, home, options, 'sessions'),
    restart: async (sessionRoot = 'sessions') => {
      await ctx.fiber.dispose()
      return mount(await start(), home, options, sessionRoot)
    },
  }
}

const changes = [
  ['model', (session: Session) => session.append('model/selection', { provider: 'test', model: 'alternate' })],
  ['permission', (session: Session) => session.append('permission/preset', { preset: 'workspace-write' })],
  ['preset', (session: Session) => session.append('agent-preset/selected', { agentPreset: 'other' })],
] as const

async function expectConfigured({ controller, workspaceId, signal }: Awaited<ReturnType<typeof harness>>, sessionId: SessionId) {
  await expect.poll(async () => {
    const snapshot = await controller.readDraft({ sessionId }, signal)
    return snapshot.document === '' ? null : JSON.parse(snapshot.document) as unknown
  }).toMatchObject({ configured: true })
  expect(await controller.readDraft({ sessionId }, signal)).toMatchObject({ configured: true })
  expect((await controller.listDrafts({ workspaceId }, signal)).items).toMatchObject([{ sessionId, configured: true }])
}

it.each(changes)('lists a configured blank after an explicit %s change without input', async (_kind, change) => {
  const host = await harness()
  const { ctx, controller, workspaceId, signal } = host
  const { sessionId } = await controller.create({ workspaceId })
  await controller.readDraft({ sessionId }, signal)
  expect((await controller.listDrafts({ workspaceId }, signal)).items).toEqual([])
  change(ctx.agents.get(sessionId)!.session)
  await expectConfigured(host, sessionId)
})

it('keeps a configured conversation with history and no unsent input out of the draft list', async () => {
  const { ctx, controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const session = ctx.agents.get(sessionId)!.session
  session.append('turn/start', { turn: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await controller.readDraft({ sessionId }, signal)
  for (const [, change] of changes) change(session)
  expect(await ctx.sessions.flush(session)).toBe(true)
  expect((await controller.listDrafts({ workspaceId }, signal)).items).toEqual([])
  const cold = await restart()
  expect((await cold.controller.listDrafts({ workspaceId }, signal)).items).toEqual([])
})

it.each(changes)('rejects a configured draft submission immediately after a %s change', async (_kind, change) => {
  const { ctx, controller, workspaceId, signal } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const document = JSON.stringify({ draft: { text: 'review' }, attachments: [] })
  const saved = await controller.writeDraft({ sessionId, version: 0, document, summary: 'review', attachmentCount: 0 }, signal)
  const session = ctx.agents.get(sessionId)!.session
  change(session)
  await expect(controller.prompt({ sessionId, mode: 'queue', draftVersion: saved.version,
    requestId: brandString<SessionRequestId>('before-change'), content: [{ type: 'text', text: 'review' }] }, signal)).rejects.toThrow()
  expect((await session.readEvents()).some(event => event.type === 'agent/inbox/spliced')).toBe(false)
  const current = await controller.readDraft({ sessionId }, signal)
  expect(current).toMatchObject({ document, configured: true })
  expect(current.version).toBeGreaterThan(saved.version)
})

it('rejects a stale configured draft when a cold read precedes Agent activation and model selection', async () => {
  const { controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const document = JSON.stringify({ draft: { text: 'review' }, attachments: [] })
  const saved = await controller.writeDraft({ sessionId, version: 0, document, summary: 'review', attachmentCount: 0 }, signal)
  const cold = await restart()
  expect(await cold.controller.readDraft({ sessionId }, signal)).toEqual(saved)
  expect(cold.ctx.agents.get(sessionId)).toBeUndefined()
  const result = await cold.controller.resolveAgent(sessionId)
  if ('error' in result) throw result.error
  const { session } = result.agent
  session.append('model/selection', { provider: 'test', model: 'alternate' })
  await expect(cold.controller.prompt({ sessionId, mode: 'queue', draftVersion: saved.version,
    requestId: brandString<SessionRequestId>('cold-change'), content: [{ type: 'text', text: 'review' }] }, signal)).rejects.toThrow()
  expect((await session.readEvents()).some(event => event.type === 'agent/inbox/spliced')).toBe(false)
  const updated = await cold.controller.readDraft({ sessionId }, signal)
  expect(updated.document).toBe(document)
  expect(updated.version).toBeGreaterThan(saved.version)
})

it('rejects a configured draft when the model changes inside attachment admission', async () => {
  const { ctx, controller, workspaceId, signal } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const session = ctx.agents.get(sessionId)!.session
  const document = JSON.stringify({ draft: { text: 'review' }, attachments: [] })
  const saved = await controller.writeDraft({ sessionId, version: 0, document, summary: 'review', attachmentCount: 0 }, signal)
  const admit = ctx.attachments.admitPromptContent.bind(ctx.attachments)
  const admission = vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementationOnce(async (content) => {
    const admitted = await admit(content)
    session.append('model/selection', { provider: 'test', model: 'alternate' })
    return admitted
  })
  await expect(controller.prompt({ sessionId, mode: 'queue', draftVersion: saved.version,
    requestId: brandString<SessionRequestId>('during-change'), content: [{ type: 'text', text: 'review' }] }, signal)).rejects.toThrow()
  expect(admission).toHaveBeenCalledOnce()
  expect((await session.readEvents()).some(event => event.type === 'agent/inbox/spliced')).toBe(false)
  expect(await controller.readDraft({ sessionId }, signal)).toMatchObject({ configured: true, document })
})

it('recovers the configured draft on the next change after a failed configuration flush', async () => {
  const host = await harness()
  const { ctx, controller, workspaceId, signal } = host
  const { sessionId } = await controller.create({ workspaceId })
  const session = ctx.agents.get(sessionId)!.session
  await controller.readDraft({ sessionId }, signal)
  const flush = vi.spyOn(ctx.sessions, 'flush').mockResolvedValueOnce(false)
  session.append('model/selection', { provider: 'test', model: 'alternate' })
  await expect.poll(() => flush.mock.calls.length).toBeGreaterThan(0)
  session.append('permission/preset', { preset: 'workspace-write' })
  await expectConfigured(host, sessionId)
  expect(flush.mock.calls.length).toBeGreaterThan(1)
})

it('persists the configured marker without rewriting an existing draft document', async () => {
  const { ctx, controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const document = JSON.stringify({ draft: { text: 'review' }, attachments: [] })
  const saved = await controller.writeDraft({ sessionId, version: 0, document, summary: 'review', attachmentCount: 0 }, signal)
  ctx.agents.get(sessionId)!.session.append('model/selection', { provider: 'test', model: 'alternate' })
  await expect.poll(() => controller.readDraft({ sessionId }, signal)).toMatchObject({ configured: true, document })
  const cold = await restart()
  const restored = await cold.controller.readDraft({ sessionId }, signal)
  expect(restored).toMatchObject({ configured: true, document })
  expect(restored.version).toBeGreaterThan(saved.version)
  expect((await cold.controller.listDrafts({ workspaceId }, signal)).items).toMatchObject([{ sessionId, configured: true }])
})

it('lists only the configured allocation when an explicit agent preset is supplied', async () => {
  const host = await harness()
  const { ctx, controller, workspaceId, signal } = host
  await ctx.plugin(AgentPresets, { default: 'standard' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async *apply(owner: Context) {
      for (const id of ['standard', 'other']) yield await owner.agentPresets.register({ id, plugins: [] })
    },
  })
  await controller.allocateBlank({ workspaceId, openRequestId: 'automatic' }, signal)
  const { sessionId } = await controller.allocateBlank({ workspaceId, openRequestId: 'explicit', agentPreset: 'other' }, signal)
  await expectConfigured(host, sessionId)
})

it('publishes the complete interactive allocation and shared draft API on the native Session controller', async () => {
  const { controller } = await harness()
  expect(remoteMethods(controller).map(marker => marker.method)).toEqual(expect.arrayContaining([
    'allocateBlank', 'readDraft', 'writeDraft', 'listDrafts', 'followDraft', 'draftBlob',
  ]))
})

it('allocates independent native agents before the first prompt and retries the original open', async () => {
  const { ctx, controller, workspace, workspaceId, signal } = await harness()
  const open = (openRequestId: string) => controller.allocateBlank({ workspaceId, openRequestId }, signal)
  const [a, b] = await Promise.all([open('window-a'), open('window-b')])
  expect(a.sessionId).not.toBe(b.sessionId)
  expect(await open('window-a')).toMatchObject({ sessionId: a.sessionId, replayed: true })
  expect(new Set(workspace.sessionIds)).toEqual(new Set([a.sessionId, b.sessionId]))
  for (const { sessionId } of [a, b]) expect(ctx.agents.get(sessionId)?.session.header.cwd).toBe(workspace.path)
})

it('refuses to enqueue a stale version even when a normal plugin prompt would be accepted', async () => {
  const { ctx, controller, workspaceId, signal } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const request = {
    sessionId, mode: 'queue', content: [{ type: 'text', text: 'stale input' }],
    requestId: brandString<SessionRequestId>('stale-draft'), draftVersion: 9,
  } as const
  await expect(controller.prompt(request, signal)).rejects.toThrow()
  expect(JSON.stringify(await ctx.agents.get(sessionId)?.session.readEvents())).not.toContain('stale input')
})

it.each([
  { options: { desktop: true }, root: join('desktop', 'shared-drafts') },
  { options: { desktop: true, directory: 'custom' }, root: 'custom' },
])('persists owner drafts under $root across Desktop restarts', async ({ options, root }) => {
  const { controller, workspaceId, signal, home, restart } = await harness(options)
  const { sessionId } = await controller.create({ workspaceId })
  expect(await controller.readDraft({ sessionId }, signal)).toMatchObject({ version: 0, document: '' })
  const summary = 'before restart'
  const document = JSON.stringify({ draft: { text: summary }, attachments: [] })
  const saved = await controller.writeDraft({ sessionId, version: 0, document, summary, attachmentCount: 0 }, signal)
  expect(await controller.readDraft({ sessionId }, signal)).toEqual(saved)
  const directory = join(home, root)
  const files = (await readdir(directory, { recursive: true })).filter(name => name.endsWith('.json'))
  expect(files).toHaveLength(1)
  expect(JSON.parse(await readFile(join(directory, files[0]!), 'utf8'))).toMatchObject({ sessionId, document })
  const cold = await restart()
  expect(await cold.controller.readDraft({ sessionId }, cold.signal)).toEqual(saved)
})

it.each([
  { reason: 'no directory or home service', options: {} },
  { reason: 'an explicitly empty Desktop directory', options: { desktop: true, directory: '' } },
])('denies draft access with $reason', async ({ options }) => {
  const { controller, workspaceId, signal } = await harness(options)
  const { sessionId } = await controller.create({ workspaceId })
  await expect(controller.readDraft({ sessionId }, signal)).rejects.toMatchObject({ code: 'remote-access/denied' })
  await expect(controller.writeDraft({ sessionId, version: 0, document: '', summary: '', attachmentCount: 0 }, signal))
    .rejects.toMatchObject({ code: 'remote-access/denied' })
})

it('streams raw snapshots, limits listings to the workspace, and keeps unsent text out of history', async () => {
  const { controller, workspaceId, workspace, ctx } = await harness()
  const abort = new AbortController()
  const { signal } = abort
  const { sessionId } = await controller.create({ workspaceId })
  const other = join(workspace.path, 'other')
  await mkdir(other)
  const otherWorkspace = await ctx.workspaceRegistry.create(other)
  const frames = controller.followDraft({ sessionId }, signal)[Symbol.asyncIterator]()
  try {
    expect((await frames.next()).value).toMatchObject({ sessionId, version: 0, document: '' })
    const next = frames.next()
    const summary = 'unsent secret'
    const document = JSON.stringify({ draft: { text: summary }, attachments: [] })
    const saved = await controller.writeDraft({ sessionId, version: 0, document, summary, attachmentCount: 0 }, signal)
    expect(saved).toMatchObject({ sessionId, document, version: 1 })
    expect((await next).value).toEqual(saved)
    expect(await controller.readDraft({ sessionId }, signal)).toEqual(saved)
    const list = await controller.listDrafts({ workspaceId }, signal)
    expect(list.items).toMatchObject([{ sessionId, version: 1, summary }])
    expect(list.items[0]).not.toHaveProperty('document')
    expect((await controller.listDrafts({ workspaceId: otherWorkspace.id }, signal)).items).toEqual([])
    expect(JSON.stringify(await ctx.agents.get(sessionId)?.session.readEvents())).not.toContain(summary)
  } finally {
    abort.abort()
    await frames.return?.(undefined)
  }
})

it('isolates draft blob reads by native Session identity', async () => {
  const { controller, workspaceId, signal } = await harness()
  const a = await controller.create({ workspaceId })
  const b = await controller.create({ workspaceId })
  const address = { sessionId: a.sessionId, blobId: randomUUID(), offset: 0 }
  await controller.draftBlob({ ...address, total: 1, data: 'YQ==' }, signal)
  const attachment = { key: address.blobId, blobId: address.blobId, size: 1, loaded: 1, name: 'a.txt', type: 'text/plain' }
  const document = JSON.stringify({ draft: { text: 'file' }, attachments: [attachment] })
  const saved = await controller.writeDraft({ sessionId: a.sessionId, version: 0, document, summary: 'file', attachmentCount: 1 }, signal)
  expect(await controller.draftBlob(address, signal)).toMatchObject({ data: 'YQ==', total: 1 })
  await expect(controller.draftBlob({ ...address, sessionId: b.sessionId }, signal)).rejects.toThrow()
  await controller.writeDraft({ sessionId: a.sessionId, version: saved.version, document: '', summary: '', attachmentCount: 0 }, signal)
  await expect(controller.draftBlob(address, signal)).rejects.toThrow()
})

it('admits one native input per draft version, preserves later edits on replay and accepts independent plugin sends', async () => {
  const { controller, workspaceId, signal, ctx } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const summary = 'hello'
  const document = JSON.stringify({ draft: { text: summary }, attachments: [] })
  const edit = { sessionId, version: 0, document, summary, attachmentCount: 0 }
  const saved = await controller.writeDraft(edit, signal)
  const prompt = { sessionId, mode: 'queue', content: [{ type: 'text', text: summary }] } as const
  const requests = ['window-a', 'window-b'].map(id => ({
    ...prompt, requestId: brandString<SessionRequestId>(id), draftVersion: saved.version,
  }))
  const outcomes = await Promise.allSettled(requests.map(request => controller.prompt(request, signal)))
  expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  const winner = requests[outcomes.findIndex(result => result.status === 'fulfilled')]!
  const cleared = await controller.readDraft({ sessionId }, signal)
  expect(cleared).toMatchObject({ document: '', sentVersion: saved.version })
  const later = await controller.writeDraft({ ...edit, version: cleared.version }, signal)
  expect(await controller.prompt(winner, signal)).toMatchObject({ accepted: true })
  const plugin = { ...prompt, requestId: brandString<SessionRequestId>('plugin') }
  expect(await controller.prompt(plugin, signal)).toMatchObject({ accepted: true })
  expect(await controller.readDraft({ sessionId }, signal)).toEqual(later)
  const events = await ctx.agents.get(sessionId)!.session.readEvents()
  const accepted = events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
  // The fixture has no model adapter. A failed turn may reinsert the same message ID.
  const unique = new Map(accepted.map(message => [message.id, message.source]))
  expect([...unique.values()]).toMatchObject([{ kind: 'user', rpcId: winner.requestId }, { kind: 'user', rpcId: plugin.requestId }])
})

it.each(['queue', 'steer'] as const)('accepts a running %s draft once and never replays a removed item', async (mode) => {
  const { ctx, controller, workspaceId, signal } = await harness()
  const release = Promise.withResolvers<undefined>()
  onTestFinished(() => { release.resolve(undefined) })
  const started = vi.fn()
  const unregister = ctx.llm.registerAdapter(['test'], new class extends LlmAdapter {
    override async listModels(provider: string) {
      return ['original', 'initial'].map(id => ({ provider, id, name: id }))
    }

    override async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      started()
      await release.promise
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'response' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  const { sessionId } = await controller.create({ workspaceId, initialModelSelection: { provider: 'test', model: 'initial' } })
  const agent = ctx.agents.get(sessionId)!
  try {
    await controller.prompt({ sessionId, requestId: brandString<SessionRequestId>('first'), mode: 'queue',
      content: [{ type: 'text', text: 'first turn' }] }, signal)
    await expect.poll(() => started.mock.calls.length).toBe(1)
    const summary = 'follow-up'
    const document = JSON.stringify({ draft: { text: summary }, attachments: [] })
    const edit = { sessionId, version: 0, document, summary, attachmentCount: 0 }
    const saved = await controller.writeDraft(edit, signal)
    const requests = ['window-a', 'window-b'].map(id => ({
      sessionId, mode, draftVersion: saved.version, requestId: brandString<SessionRequestId>(id),
      content: [{ type: 'text', text: summary }],
    } as const))
    const outcomes = await Promise.allSettled(requests.map(request => controller.prompt(request, signal)))
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toMatchObject([{ value: { accepted: true } }])
    const winner = requests[outcomes.findIndex(outcome => outcome.status === 'fulfilled')]!
    expect(agent.status).toBe('running')
    const cleared = await controller.readDraft({ sessionId }, signal)
    expect(cleared).toMatchObject({ sentVersion: saved.version, document: '' })
    const pending = mode === 'queue' ? agent.inbox.nextTurn : agent.inbox.nextStep
    expect(pending).toMatchObject([{ source: { kind: 'user', rpcId: winner.requestId } }])
    const later = await controller.writeDraft({ ...edit, version: cleared.version }, signal)
    await controller.updateQueue({ sessionId, itemId: pending[0]!.id, action: { kind: 'remove' } })
    expect(await controller.prompt(winner, signal)).toMatchObject({ accepted: true })
    expect([...agent.inbox.nextTurn, ...agent.inbox.nextStep]).toEqual([])
    expect(await controller.readDraft({ sessionId }, signal)).toEqual(later)
    const events = await agent.session.readEvents()
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    const inserted = events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
    expect(inserted.map(item => item.source)).toMatchObject([{ rpcId: 'first' }, { rpcId: winner.requestId }])
  } finally {
    release.resolve(undefined)
    await agent.whenIdle()
    unregister()
  }
  expect(started).toHaveBeenCalledOnce()
})

it.each([{ directory: 'drafts' }, { desktop: true }])('denies all draft operations to a non-owner with %j', async (options) => {
  const { ctx, controller, workspaceId, signal } = await harness(options)
  const { sessionId } = await controller.create({ workspaceId })
  const guest = (method: string) => {
    const invocation: RemoteInvocation = {
      request: { namespace: 'session', method, args: {} }, service: 'sessionController', signal,
      peer: { id: brandString<PeerId>('draft-reader'), ctx, principal: { kind: 'test-guest', guest: 'draft-reader' },
        interactions: 'answer', signal, dispose: async () => {} },
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    return ctx.extend({ invocation }).sessionController
  }
  const attempts = [
    async () => guest('allocateBlank').allocateBlank({ workspaceId, openRequestId: 'guest' }, signal),
    async () => guest('readDraft').readDraft({ sessionId }, signal),
    async () => guest('writeDraft').writeDraft({ sessionId, version: 0, document: '', summary: '', attachmentCount: 0 }, signal),
    async () => guest('listDrafts').listDrafts({ workspaceId }, signal),
    async () => guest('followDraft').followDraft({ sessionId }, signal)[Symbol.asyncIterator]().next(),
    async () => guest('draftBlob').draftBlob({ sessionId, blobId: randomUUID(), offset: 0 }, signal),
  ]
  for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({ code: 'remote-access/denied' })
})

it('allows a viewer with a prompt grant to send but never consume an owner draft through the Gateway', async () => {
  const { ctx, controller, workspaceId, signal } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const document = JSON.stringify({ draft: { text: 'guest' }, attachments: [] })
  const saved = await controller.writeDraft({ sessionId, version: 0, document, summary: 'guest', attachmentCount: 0 }, signal)
  await ctx.plugin(TypertGatewayService)
  ctx.remoteAccess.registerPolicy('test-guest', { bindings: () => [{
    role: { name: 'test:viewer-prompt', resource: 'session', actions: ['session/prompt'] },
    resource: { kind: 'session', id: sessionId },
  }] })
  const send = (requestId: string, draftVersion?: number) => ctx.typertGateway.invoke({
    peer: { id: brandString<PeerId>('draft-reader'), ctx, principal: { kind: 'test-guest', guest: 'draft-reader' },
      interactions: 'answer', signal, dispose: async () => {} },
    namespace: 'session', method: 'prompt', args: { request: {
      sessionId, mode: 'queue', requestId, content: [{ type: 'text', text: 'guest' }],
      ...(draftVersion === undefined ? {} : { draftVersion }),
    } },
  })
  await expect(send('viewer-versioned', saved.version)).rejects.toMatchObject({ code: 'remote-access/denied' })
  expect(await send('ordinary-viewer')).toMatchObject({ accepted: true })
  expect(await controller.readDraft({ sessionId }, signal)).toEqual(saved)
})

it('does not return or modify orphaned draft data when a Session disappears between Host starts', async () => {
  const { ctx, controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  expect(await ctx.sessions.flush(ctx.agents.get(sessionId)!.session)).toBe(true)
  const document = JSON.stringify({ draft: { text: 'private' }, attachments: [] })
  const edit = { sessionId, version: 0, document, summary: 'private', attachmentCount: 0 }
  const saved = await controller.writeDraft(edit, signal)
  // Preserve workspace metadata and draft storage, but boot with no native Session logs.
  const cold = await restart('empty-sessions')
  for (const id of [SessionId('never-created'), sessionId]) {
    await expect(cold.controller.readDraft({ sessionId: id }, signal)).rejects.toThrow()
    const version = id === sessionId ? saved.version : 0
    await expect(cold.controller.writeDraft({ ...edit, sessionId: id, version }, signal)).rejects.toThrow()
  }
  expect((await cold.controller.listDrafts({ workspaceId }, signal)).items).toEqual([])
})

it('does not expose a deleted Session draft to a new Session created with the same public ID', async () => {
  const { ctx, controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  expect(await ctx.sessions.flush(ctx.agents.get(sessionId)!.session)).toBe(true)
  const document = JSON.stringify({ draft: { text: 'previous owner' }, attachments: [] })
  await controller.writeDraft({ sessionId, version: 0, document, summary: 'previous owner', attachmentCount: 0 }, signal)
  const cold = await restart('empty-sessions')
  expect(await cold.controller.create({ workspaceId, sessionId })).toMatchObject({ sessionId })
  expect(await cold.controller.readDraft({ sessionId }, signal)).toMatchObject({ document: '', summary: '' })
  expect((await cold.controller.listDrafts({ workspaceId }, signal)).items).toEqual([])
})

it('reports the same generation for draft snapshots, workspace summaries and subscriptions', async () => {
  const { controller, workspaceId, signal } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const { generation } = await controller.readDraft({ sessionId }, signal)
  if (!generation) throw new Error('The Host must identify the Session generation')
  const document = JSON.stringify({ draft: { text: 'current' }, attachments: [] })
  const edit = { sessionId, version: 0, document, summary: 'current', attachmentCount: 0, draftGeneration: generation }
  expect(await controller.writeDraft(edit, signal)).toMatchObject({ generation, document })
  expect((await controller.listDrafts({ workspaceId }, signal)).items).toMatchObject([{ sessionId, generation }])
  const frames = controller.followDraft({ sessionId }, signal)[Symbol.asyncIterator]()
  try { expect((await frames.next()).value).toMatchObject({ sessionId, generation }) }
  finally { await frames.return?.(undefined) }
})

it.each(['writeDraft', 'prompt', 'draftBlob'] as const)('rejects stale %s after same-ID recreation at the same version', async (method) => {
  const { controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = await controller.allocateBlank({ workspaceId, openRequestId: 'previous' }, signal)
  const document = JSON.stringify({ draft: { text: 'matching text' }, attachments: [] })
  const edit = { sessionId, version: 0, document, summary: 'matching text', attachmentCount: 0 }
  const previous = await controller.writeDraft(edit, signal)
  const cold = await restart('empty-sessions')
  await cold.controller.create({ sessionId, workspaceId })
  const saved = await cold.controller.writeDraft(edit, signal)
  expect(saved.version).toBe(previous.version)
  const draftGeneration = previous.generation
  if (!draftGeneration) throw new Error('Missing prior generation')
  if (method === 'writeDraft') {
    await expect(cold.controller.writeDraft({ ...edit, version: saved.version, document: '', summary: '', draftGeneration }, signal)).rejects.toThrow()
  } else if (method === 'prompt') {
    await expect(cold.controller.prompt({ sessionId, draftGeneration, draftVersion: saved.version, mode: 'queue',
      requestId: brandString<SessionRequestId>('old-viewer'), content: [{ type: 'text', text: 'matching text' }] }, signal)).rejects.toThrow()
  } else {
    await expect(cold.controller.draftBlob({ sessionId, draftGeneration, blobId: randomUUID(), offset: 0, total: 1, data: 'YQ==' }, signal)).rejects.toThrow()
  }
  expect(saved.generation).not.toBe(previous.generation)
  expect(await cold.controller.readDraft({ sessionId }, signal)).toEqual(saved)
})

it.each(['create', 'allocateBlank'] as const)('restores an acknowledged draft on a blank from %s without a caller flush', async (method) => {
  const { controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = method === 'create' ? await controller.create({ workspaceId })
    : await controller.allocateBlank({ workspaceId, openRequestId: 'blank-to-restore' }, signal)
  const document = JSON.stringify({ draft: { text: 'saved' }, attachments: [] })
  const saved = await controller.writeDraft({ sessionId, version: 0, document, summary: 'saved', attachmentCount: 0 }, signal)
  const cold = await restart()
  expect(await cold.controller.readDraft({ sessionId }, signal)).toEqual(saved)
  expect((await cold.controller.listDrafts({ workspaceId }, signal)).items).toMatchObject([{ sessionId, summary: 'saved' }])
})

it('replays the accepted native request after a Host restart without re-enqueuing or clearing a follow-up', async () => {
  const { controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = await controller.allocateBlank({ workspaceId, openRequestId: 'restart' }, signal)
  const document = JSON.stringify({ draft: { text: 'message' }, attachments: [] })
  const edit = { sessionId, version: 0, document, summary: 'message', attachmentCount: 0 }
  const saved = await controller.writeDraft(edit, signal)
  const request = { sessionId, requestId: brandString<SessionRequestId>('replay'), draftVersion: saved.version,
    mode: 'queue', content: [{ type: 'text', text: 'message' }] } as const
  expect(await controller.prompt(request, signal)).toMatchObject({ accepted: true })
  const cold = await restart()
  const cleared = await cold.controller.readDraft({ sessionId }, signal)
  expect(cleared).toMatchObject({ sentVersion: saved.version, document: '' })
  const later = await cold.controller.writeDraft({ ...edit, version: cleared.version }, signal)
  expect(await cold.controller.prompt(request, signal)).toMatchObject({ accepted: true })
  expect(await cold.controller.readDraft({ sessionId }, signal)).toEqual(later)
  await using reader = await cold.ctx.sessionPersistence.open(sessionId, 'read')
  const messages = (await reader.read()).events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
  const matches = messages.filter(({ source }) => source.kind === 'user' && 'rpcId' in source && source.rpcId === request.requestId)
  expect(new Set(matches.map(message => message.id)).size).toBe(1)
})

it('rejects aborted allocation, editing and submission without altering persisted data', async () => {
  const { controller, workspaceId, workspace, signal, restart, ctx } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const document = JSON.stringify({ draft: { text: 'pending' }, attachments: [] })
  const edit = { sessionId, version: 0, document, summary: 'pending', attachmentCount: 0 }
  const saved = await controller.writeDraft(edit, signal)
  const aborted = AbortSignal.abort()
  await expect(controller.allocateBlank({ workspaceId, openRequestId: 'cancelled' }, aborted)).rejects.toThrow()
  expect(workspace.sessionIds).toEqual([sessionId])
  await expect(controller.writeDraft({ ...edit, version: saved.version, document: '', summary: '' }, aborted)).rejects.toThrow()
  await expect(controller.prompt({ sessionId, mode: 'queue', draftVersion: saved.version,
    requestId: brandString<SessionRequestId>('cancelled'), content: [{ type: 'text', text: 'pending' }] }, aborted)).rejects.toThrow()
  expect(JSON.stringify(await ctx.agents.get(sessionId)!.session.readEvents())).not.toContain('pending')
  expect(await ctx.sessions.flush(ctx.agents.get(sessionId)!.session)).toBe(true)
  const cold = await restart()
  expect(await cold.controller.readDraft({ sessionId }, signal)).toEqual(saved)
})
