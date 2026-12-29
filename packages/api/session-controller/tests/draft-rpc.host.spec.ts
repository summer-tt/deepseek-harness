import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import FileUploads from '@deepseek-ai/dsh-client-file-upload'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { LlmAdapter, type StreamChunk, type GenerateOptions, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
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
import type { ModelConfiguration, SessionRequestId } from '../src/types.ts'
import { createSessionTestController } from './test-remote.ts'

interface DraftOptions {
  uploads?: { maxMessageImageBytes?: number }
  modelDefaults?: readonly ModelConfiguration[]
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
  await ctx.plugin(LocalAttachmentStore, { dshHome: home, ...options.uploads })
  await mountAgentLoopTestHarness(ctx)
  let uploadService
  if (options.uploads) {
    await ctx.plugin(CommandRuntime)
    ctx.provide('connection', { fetch: { register: () => () => {} } } as never)
    uploadService = await ctx.plugin(FileUploads)
  }
  const workspace = await ctx.workspaceRegistry.create(home)
  const controller = await createSessionTestController(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'initial' }), cwd: home,
    ...(options.modelDefaults === undefined ? {} : { modelDefaults: options.modelDefaults }),
    ...(options.desktop ? { historyCacheBudget: { historyCacheSessionMiB: 8, historyCachePageMiB: 64 } } : {}),
    ...(options.directory === undefined ? {} : { draftDirectory: options.directory && join(home, options.directory) }),
  })
  return { ctx, controller, workspace, workspaceId: workspace.id, signal: new AbortController().signal, uploadService }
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

function registerPicker(ctx: Context) {
  vi.spyOn(ctx.agentDefaultModel, 'currentSelection').mockReturnValue({ provider: 'test', model: 'initial' })
  const calls: GenerateOptions[] = []
  const values = new Map<string, { speed: string; contextWindow: number }>()
  ctx.provide('modelPreferenceControls', {
    resolve: ({ speed, contextWindow }) => ({ speed: speed ?? 'standard', contextWindow: contextWindow ?? 272000 }),
    read: ({ sessionId }) => values.get(sessionId) ?? {},
    apply: ({ sessionId, speed, contextWindow }) => { values.set(sessionId, { speed: speed!, contextWindow: contextWindow! }) },
  })
  ctx.llm.registerAdapter(['test'], new class extends LlmAdapter {
    override async listModels(provider: string) {
      return ['alternate', 'initial'].map(id => ({ provider, id, name: id }))
    }

    override async resolveModel(provider: string, id: string) {
      return { provider, id, name: id, reasoning: {
        efforts: ['high', 'max'].map(name => ({ name, id: brandString<ReasoningEffortId>(name) })),
        defaultEffort: brandString<ReasoningEffortId>('high'),
      } }
    }

    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      calls.push(options)
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  return { calls, values }
}

it('binds all controls on independent blanks, remembers only accepted input and isolates Workspace defaults', async () => {
  const defaults = { provider: 'test', model: 'initial', reasoningEffort: 'max', speed: 'fast', contextWindow: 500000 }
  const { ctx, controller, workspaceId, signal, home, restart } = await harness({ modelDefaults: [defaults] })
  const { calls, values } = registerPicker(ctx)
  const open = (openRequestId: string) => controller.allocateBlank({ workspaceId, openRequestId }, signal)
  const { sessionId } = await open('preselect')
  expect(ctx.agents.get(sessionId)?.model.current()).toMatchObject({ model: 'initial', reasoningEffort: 'max' })
  expect(values.get(sessionId)).toEqual({ speed: 'fast', contextWindow: 500000 })
  await controller.selectSessionModel({ sessionId, provider: 'test', model: 'initial', reasoningEffort: 'high' })
  values.set(sessionId, { speed: 'standard', contextWindow: 872000 })
  expect((await controller.modelPreferences({ sessionId })).selection).toEqual(defaults)
  await open('preselect')
  const request = { sessionId, mode: 'queue' as const, requestId: brandString<SessionRequestId>('send'),
    content: [{ type: 'text' as const, text: 'first' }] }
  await expect(controller.prompt({ ...request, content: [{ type: 'text', text: ' ' }] }, signal)).rejects.toThrow()
  expect((await controller.modelPreferences({ sessionId })).selection).toEqual(defaults)
  await controller.prompt(request, signal)
  await expect.poll(() => calls[0]?.reasoningEffort).toBe('high')
  const saved = { ...defaults, speed: 'standard', contextWindow: 872000, reasoningEffort: 'high' }
  expect((await controller.modelPreferences({ sessionId })).selection).toEqual(saved)
  const second = await open('second')
  expect(values.get(second.sessionId)).toEqual({ speed: 'standard', contextWindow: 872000 })
  await mkdir(join(home, 'other'))
  const other = await ctx.workspaceRegistry.create(join(home, 'other'))
  const fresh = await controller.allocateBlank({ workspaceId: other.id, openRequestId: 'separate' }, signal)
  expect((await controller.modelPreferences(fresh)).selection).toEqual(defaults)
  await controller.selectSessionModel({ sessionId: second.sessionId, provider: 'test', model: 'alternate', reasoningEffort: 'max' })
  await controller.prompt({ ...request, sessionId: second.sessionId }, signal)
  await controller.prompt(request, signal)
  expect((await controller.modelPreferences(second)).selection.model).toBe('alternate')
  await expect.poll(() => calls.length).toBe(2)
  const cold = await restart()
  registerPicker(cold.ctx)
  const restored = await cold.controller.allocateBlank({ workspaceId, openRequestId: 'restart' }, signal)
  const choices = await cold.controller.modelPreferences(restored)
  expect(choices.selection.model).toBe('alternate')
  expect(choices.models).toContainEqual({ ...saved, source: 'history' })
  const reset = await cold.controller.resetModelPreferences({ sessionId: restored.sessionId, provider: 'test', model: 'initial' })
  expect(reset.models).toContainEqual({ ...defaults, source: 'default' })
  expect((await cold.controller.resetModelPreferences(restored)).selection).toEqual(defaults)
  expect(cold.ctx.agents.get(restored.sessionId)?.model.current()?.model).toBe('alternate')
})

it('retries interrupted model initialization on the original allocation and leaves later edits untouched', async () => {
  const { ctx, workspace, workspaceId, controller, signal } = await harness()
  registerPicker(ctx)
  const request = { workspaceId, openRequestId: 'interrupted' }
  vi.spyOn(ctx.modelPreferenceControls, 'apply').mockImplementationOnce(() => { throw new Error('temporary outage') })
  await expect(controller.allocateBlank(request, signal)).rejects.toThrow('temporary outage')
  const restored = await controller.allocateBlank(request, signal)
  expect(workspace.sessionIds).toEqual([restored.sessionId])
  expect(ctx.agents.get(restored.sessionId)?.model.current()?.reasoningEffort).toBe('high')
  await controller.selectSessionModel({ sessionId: restored.sessionId, provider: 'test', model: 'alternate' })
  await controller.allocateBlank(request, signal)
  expect(ctx.agents.get(restored.sessionId)?.model.current()?.model).toBe('alternate')
})

it('rejects an input when provider controls changed during admission, leaving preferences unchanged', async () => {
  const { ctx, controller, workspaceId, signal } = await harness()
  const { values } = registerPicker(ctx)
  const { sessionId } = await controller.create({ workspaceId, useModelPreferences: true })
  const admit = ctx.attachments.admitPromptContent.bind(ctx.attachments)
  vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementationOnce(async (content) => {
    values.set(sessionId, { speed: 'fast', contextWindow: 500000 })
    return admit(content)
  })
  await expect(controller.prompt({ sessionId, requestId: brandString<SessionRequestId>('stale'), mode: 'queue',
    content: [{ type: 'text', text: 'stale' }] }, signal)).rejects.toMatchObject({ code: 'session/reuse-conflict' })
  expect((await controller.modelPreferences({ sessionId })).models.every(model => model.source === 'default')).toBe(true)
})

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

it('keeps per-preset drafts apart from confirmed preferences and ignores late preset replies', async () => {
  const { ctx, controller, workspaceId, signal } = await harness({ directory: 'drafts' })
  registerPicker(ctx)
  await ctx.plugin(AgentPresets, { default: 'standard' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async *apply(owner: Context) {
      for (const id of ['standard', 'other']) yield await owner.agentPresets.register({ id, plugins: [] })
    },
  })
  const open = (openRequestId: string, agentPreset: string) => controller.allocateBlank({ workspaceId, openRequestId, agentPreset }, signal)
  const first = await open('first', 'other')
  await controller.selectSessionModel({ sessionId: first.sessionId, provider: 'test', model: 'alternate', reasoningEffort: 'max' })
  await controller.prompt({ sessionId: first.sessionId, requestId: brandString<SessionRequestId>('preset'), mode: 'queue',
    content: [{ type: 'text', text: 'remember' }] }, signal)
  const { sessionId } = await open('switch', 'standard')
  const agent = ctx.agents.get(sessionId)!
  expect(agent.model.current()).toMatchObject({ model: 'initial', reasoningEffort: 'high' })
  await controller.selectSessionModel({ sessionId, provider: 'test', model: 'initial', reasoningEffort: 'max' })
  await ctx.agentPresets.select(agent, 'other')
  expect((await controller.modelPreferences({ sessionId })).selection.model).toBe('alternate')
  expect(agent.model.current()).toMatchObject({ model: 'alternate', reasoningEffort: 'max' })
  await ctx.agentPresets.select(agent, 'standard')
  expect((await controller.modelPreferences({ sessionId })).selection.reasoningEffort).toBe('high')
  expect(agent.model.current()).toMatchObject({ model: 'initial', reasoningEffort: 'max' })
  const delay = Promise.withResolvers<boolean>()
  const catalog = vi.spyOn(ctx.llm, 'isModelInCatalog').mockImplementationOnce(() => delay.promise)
  await ctx.agentPresets.select(agent, 'other')
  await expect.poll(() => catalog.mock.calls.length).toBeGreaterThan(0)
  await controller.selectSessionModel({ sessionId, provider: 'test', model: 'initial', reasoningEffort: 'high' })
  delay.resolve(true)
  await controller.modelPreferences({ sessionId })
  expect(agent.model.current()).toMatchObject({ model: 'initial', reasoningEffort: 'high' })
  const next = await open('rapid', 'standard')
  const rapid = ctx.agents.get(next.sessionId)!
  const late = Promise.withResolvers<boolean>()
  catalog.mockImplementationOnce(() => late.promise)
  await ctx.agentPresets.select(rapid, 'other')
  await ctx.agentPresets.select(rapid, 'standard')
  await controller.modelPreferences(next)
  late.resolve(true)
  await ctx.agentPresets.select(rapid, 'other')
  await controller.modelPreferences(next)
  expect(rapid.model.current()?.model).toBe('alternate')
  vi.spyOn(ctx.modelPreferenceControls, 'apply').mockImplementationOnce(() => { throw new Error('interrupted preset') })
  await ctx.agentPresets.select(rapid, 'standard')
  await expect.poll(() => controller.modelPreferences(next).then(() => true, () => false)).toBe(true)
  const retry = { sessionId: next.sessionId, requestId: brandString<SessionRequestId>('recover'), mode: 'queue' as const,
    content: [{ type: 'text' as const, text: 'recover' }] }
  await expect(controller.prompt(retry, signal)).rejects.toMatchObject({ code: 'session/reuse-conflict' })
  await controller.selectSessionModel({ sessionId: next.sessionId, provider: 'test', model: 'alternate', reasoningEffort: 'max' })
  await expect(controller.prompt(retry, signal)).resolves.toMatchObject({ accepted: true })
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
    'allocateBlank', 'readDraft', 'writeDraft', 'listDrafts', 'followDraft', 'draftBlob', 'draftStash',
  ]))
})

function imageDraft(keys: string[], text = '') {
  const attachments = keys.map((key, i) => ({ key, blobId: key, type: 'image/png', name: `image-${i}.png`, size: 1, loaded: 1 }))
  return { summary: text, document: JSON.stringify({ draft: { text, references: [] }, attachments }), attachmentCount: keys.length }
}

it('keeps ordered image-only stashes after draft cleanup, restart and an independent restore with prior input', async () => {
  const { controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const keys = [randomUUID(), randomUUID()]
  for (const [i, blobId] of keys.entries()) {
    await controller.draftBlob({ sessionId, blobId, offset: 0, total: 1, data: i ? 'Yg==' : 'YQ==' }, signal)
  }
  const input = imageDraft(keys)
  const saved = await controller.writeDraft({ sessionId, version: 0, ...input }, signal)
  const request = { action: 'stash', workspaceId, sessionId, version: saved.version, requestId: randomUUID(),
    draftGeneration: saved.generation!, preset: 'model' } as const
  await expect(controller.draftStash({ ...request, version: 0 }, signal)).rejects.toThrow()
  const result = await controller.draftStash(request, signal)
  expect(result.draft?.document).toBe('')
  await expect(controller.draftBlob({ sessionId, blobId: keys[0]!, offset: 0 }, signal)).rejects.toThrow()
  const cold = (await restart()).controller
  expect(await cold.draftStash(request, signal)).toEqual(result)
  const list = { workspaceId, action: 'list' } as const
  const page = await cold.draftStash({ ...list, search: 'IMAGE-1' }, signal)
  expect(page).toMatchObject({ total: 1, items: [{ imageCount: 2, preset: 'model' }] })
  const id = page.items![0]!.id
  expect((await cold.draftStash({ workspaceId, id, action: 'read' }, signal)).document).toBe(input.document)
  const target = (await cold.create({ workspaceId })).sessionId
  const before = await cold.writeDraft({ sessionId: target, version: 0, ...imageDraft([], 'original') }, signal)
  const replacement = { workspaceId, sessionId: target, requestId: randomUUID(), version: before.version,
    draftGeneration: before.generation! }
  const ids = [randomUUID(), randomUUID()]
  const restore = { action: 'restore', ...replacement, ...imageDraft(ids) } as const
  for (const [i, blobId] of keys.entries()) {
    const { blob } = await cold.draftStash({ workspaceId, action: 'blob', id, blobId, offset: 0 }, signal)
    expect(blob?.data).toBe(i ? 'Yg==' : 'YQ==')
    const upload = { ...replacement, action: 'upload', blobId: ids[i]!, offset: 0, data: blob!.data!, total: 1 } as const
    await cold.draftStash(upload, signal)
    await cold.draftStash(upload, signal)
    if (!i) await expect(cold.draftStash(restore, signal)).rejects.toThrow()
  }
  const restored = await cold.draftStash(restore, signal)
  expect(restored.draft?.document).toBe(restore.document)
  expect(await cold.draftStash(restore, signal)).toEqual(restored)
  expect(await cold.draftStash({ ...replacement, action: 'check' }, signal)).toEqual(restored)
  expect(await cold.draftStash(list, signal)).toMatchObject({ total: 2, items: [{ summary: 'original' }, { id }] })
  await cold.draftStash({ workspaceId, action: 'delete', id }, signal)
  expect(await cold.draftBlob({ sessionId: target, blobId: ids[1]!, offset: 0 }, signal)).toMatchObject({ data: 'Yg==' })
})

it('cancels a staged upload without touching an existing native blob and rejects late chunks', async () => {
  const { controller, workspaceId, signal, home } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const blobId = randomUUID()
  await controller.draftBlob({ sessionId, blobId, offset: 0, total: 1, data: 'YQ==' }, signal)
  const frame = await controller.writeDraft({ sessionId, version: 0, ...imageDraft([blobId]) }, signal)
  const target = { workspaceId, sessionId, version: frame.version, requestId: randomUUID(), draftGeneration: frame.generation! }
  const upload = { ...target, action: 'upload', blobId, offset: 0, total: 1, data: 'Yg==' } as const
  await controller.draftStash(upload, signal)
  await expect(controller.draftStash({ ...target, action: 'restore', ...imageDraft([blobId]) }, signal)).rejects.toThrow()
  expect(await controller.draftStash({ ...target, action: 'check' }, signal)).toEqual({})
  await expect(controller.draftStash(upload, signal)).rejects.toThrow()
  expect((await readdir(join(home, 'drafts', 'stash'))).filter(name => name.startsWith('upload-'))).toEqual([])
  expect(await controller.draftBlob({ sessionId, blobId, offset: 0 }, signal)).toMatchObject({ data: 'YQ==' })
  expect(await controller.readDraft({ sessionId }, signal)).toEqual(frame)
})

it('filters stash access by workspace and direct source share, serializes consumers and fences late requests', async () => {
  const { controller, workspaceId, ctx, home, signal } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const frame = await controller.writeDraft({ sessionId, version: 0, ...imageDraft([], 'sample') }, signal)
  const request = { sessionId, workspaceId, version: frame.version, requestId: randomUUID(), draftGeneration: frame.generation! }
  await mkdir(join(home, 'other'))
  const other = await ctx.workspaceRegistry.create(join(home, 'other'))
  await expect(controller.draftStash({ ...request, action: 'stash', workspaceId: other.id }, signal)).rejects.toThrow()
  await expect(controller.draftStash({ ...request, action: 'stash', draftGeneration: 'old' }, signal)).rejects.toThrow()
  expect(await controller.draftStash({ ...request, action: 'check' }, signal)).toEqual({})
  await expect(controller.draftStash({ ...request, action: 'stash' }, signal)).rejects.toThrow()
  await controller.draftStash({ ...request, action: 'stash', requestId: randomUUID() }, signal)
  const list = { action: 'list', workspaceId } as const
  const id = (await controller.draftStash(list, signal)).items![0]!.id
  expect(await controller.draftStashAuthorized(list, signal, () => false)).toEqual({ items: [], total: 0 })
  expect(await controller.draftStashAuthorized(list, signal, x => x === sessionId)).toMatchObject({ total: 1 })
  for (const action of ['read', 'delete', 'rename', 'claim'] as const) {
    const operation = { workspaceId, action, id, requestId: randomUUID(), title: 'title' }
    await expect(controller.draftStashAuthorized(operation, signal, () => false)).rejects.toThrow()
    await expect(controller.draftStash({ ...operation, workspaceId: other.id }, signal)).rejects.toThrow()
  }
  const claim = { action: 'claim', id, workspaceId, requestId: randomUUID() } as const
  await controller.draftStash({ ...claim, action: 'release' }, signal)
  await expect(controller.draftStash(claim, signal)).rejects.toThrow()
  const claims = [randomUUID(), randomUUID()].map(requestId => ({ ...claim, requestId }))
  const results = await Promise.allSettled(claims.map(value => controller.draftStash(value, signal)))
  expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1)
  const winner = claims[results.findIndex(x => x.status === 'fulfilled')]!
  await expect(controller.draftStash({ ...winner, action: 'delete' }, signal)).rejects.toThrow()
  await controller.draftStash({ ...winner, action: 'finish' }, signal)
  expect(await controller.draftStash({ ...winner, action: 'finish' }, signal)).toEqual({})
  expect(await controller.draftStash({ ...winner, action: 'release', requestId: randomUUID() }, signal)).toEqual({})
  expect(await controller.draftStash(list, signal)).toEqual({ items: [], total: 0 })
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

// A 2x2 red PNG generated by sharp using withIccProfile('srgb').
const iccPng = [
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAABP2lDQ1BpY2MAABiVfZC/SwJxGMY/11WWWA05NBQcJU0FUUtTgYZO',
  'Efgj1Kbz/FGgdt33QprLoaloiEZrCaLZxhz6A4KgIQqirdWghpKLrw5aUM/yfnh4Xt6XB5TnvFEQ3RoUirYVDvm1eCKpuV5Q8dLP',
  'IGO6IczlSDAKIPSSMGwrzw+936PIeTe9rhfTO6/Xq8kFpbo7UY4FP1Yu+F/udEYYwBfgM0zLBkUDxku2KXkJ8BrrehqUODBlxRNJ',
  'UPakn2vxieRUiy8lW9FwAJQaoOU6ONXBhfy2vCslv/dkirEI0AeMIggTwv9HpreZCRBgBmRfv3sQ2bnZ1pZnEXqeHOdtElyH0Dhy',
  'nM9Tx2mcgfoIta32/mYF5uugHrS91DFc7cPIQ9vzVWCoDNUbU7f0pqUCXdkNqJ/DQAKGb8G99g3j4l+x2lMbhgAAAAlwSFlzAAAD',
  '6AAAA+gBtXtSawAAABNJREFUCJlj+M/A8J8BjP8zMAAAH+4D/akvwOIAAAAASUVORK5CYII=',
].join('')

const plainPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

async function stagedDraftImage(encoded = plainPng) {
  const host = await harness({ directory: 'drafts', uploads: {} })
  const { controller, workspaceId, signal, ctx } = host
  const { sessionId } = await controller.create({ workspaceId })
  const frame = await controller.readDraft({ sessionId }, signal)
  const bytes = Buffer.from(encoded, 'base64')
  const mediaType = 'image/png'
  const name = 'shot.png'
  const data = (async function* () { yield bytes })()
  const { receiptId, image } = await ctx.fileUploads.uploadImageStream({ sessionId, data, mediaType, name })
  const imageReceipt = { receiptId, sha256: createHash('sha256').update(bytes).digest('hex'), mediaType } as const
  const address = { sessionId, draftGeneration: frame.generation!, blobId: randomUUID(), offset: 0 }
  const row = { key: address.blobId, blobId: '', loaded: 0, size: bytes.length, type: mediaType, name }
  const edit = { sessionId, draftGeneration: frame.generation!, version: frame.version, summary: '', attachmentCount: 1,
    document: JSON.stringify({ draft: { text: '' }, attachments: [row] }) }
  const pending = await controller.writeDraft(edit, signal)
  const request = { ...address, total: bytes.length, imageReceipt }
  const complete = { ...edit, version: pending.version, document: JSON.stringify({ draft: { text: '' },
    attachments: [{ ...row, blobId: row.key, loaded: row.size }] }) }
  const fallback = { blobId: row.key, offset: 0, total: bytes.length, reuseUnavailable: true }
  async function damageSource() {
    const path = ctx.attachments.imageHostPath(image)!
    await chmod(path, 0o600)
    await writeFile(path, Buffer.alloc(bytes.length))
  }
  return { ...host, address, bytes, image, damageSource, request, complete, pending, frame, fallback }
}

it('reuses a staged image receipt for a pending draft without another upload', async () => {
  const { controller, signal, frame, request, bytes, ctx, home, damageSource, address, complete, restart } = await stagedDraftImage()
  expect(frame).toMatchObject({ imageReceiptReuse: true })
  expect(ctx.fileUploads.resolveDraftImage(ctx.agents.get(request.sessionId)!, request.imageReceipt.receiptId)).toBeUndefined()
  const ack = { blobId: request.blobId, offset: bytes.length, total: bytes.length }
  expect(await controller.draftBlob(request, signal)).toEqual(ack)
  expect(await controller.draftBlob(request, signal)).toEqual(ack)
  expect(ctx.fileUploads.resolve(ctx.agents.get(request.sessionId)!, request.imageReceipt.receiptId)?.type).toBe('image')
  await controller.writeDraft(complete, signal)
  const directory = join(home, 'drafts')
  const files = (await readdir(directory, { recursive: true })).filter(name => name.endsWith('.json'))
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) expect(await readFile(join(directory, file), 'utf8')).not.toContain(request.imageReceipt.receiptId)
  await damageSource()
  const cold = await restart()
  expect((await cold.controller.readDraft(address, signal)).document).toBe(complete.document)
  expect(await cold.controller.draftBlob(address, signal)).toEqual({ ...ack, offset: 0, data: bytes.toString('base64') })
})

it('reuses the original ICC PNG after normalization and releases only the in-memory original', async () => {
  const { ctx, controller, signal, request, image, address, complete, fallback } = await stagedDraftImage(iccPng)
  expect(image.attachmentId).not.toBe(`sha256:${request.imageReceipt.sha256}`)
  expect(remoteMethods(ctx.fileUploads).map(marker => marker.method)).not.toContain('resolveDraftImage')
  const mismatch = { ...request.imageReceipt, sha256: '0'.repeat(64) }
  expect(await controller.draftBlob({ ...request, imageReceipt: mismatch }, signal)).toEqual(fallback)
  const ack = { blobId: request.blobId, offset: request.total, total: request.total }
  expect(await controller.draftBlob(request, signal)).toEqual(ack)
  const agent = ctx.agents.get(request.sessionId)!
  expect(ctx.fileUploads.resolveDraftImage(agent, request.imageReceipt.receiptId)).toBeUndefined()
  expect(ctx.fileUploads.resolve(agent, request.imageReceipt.receiptId)).toMatchObject({ type: 'image', attachment: image })
  const original = request.imageReceipt
  const normalized = { sha256: image.attachmentId.slice('sha256:'.length), mediaType: original.mediaType }
  expect(ctx.fileUploads.resolve(agent, original.receiptId, normalized)).toBeUndefined()
  expect(ctx.fileUploads.resolve(agent, original.receiptId, original)?.type).toBe('image')
  expect(ctx.fileUploads.resolve(agent, original.receiptId, { ...original, mediaType: 'image/jpeg' })).toBeUndefined()
  expect(await controller.draftBlob(request, signal)).toEqual(ack)
  await controller.writeDraft(complete, signal)
  expect((await controller.draftBlob(address, signal)).data).toBe(iccPng)
})

async function originalImageHost() {
  const bytes = Buffer.from(iccPng, 'base64')
  const { ctx, home, uploadService } = await harness({ directory: 'drafts', uploads: { maxMessageImageBytes: bytes.length } })
  const create = () => ctx.agents.create({ sessionId: SessionId(`session-${randomUUID()}`), meta: { cwd: home } })
  const uploads = ctx.fileUploads
  const stage = async (sessionId: SessionId) => {
    const data = (async function* () { yield bytes })()
    const { receiptId } = await uploads.uploadImageStream({ sessionId, data, mediaType: 'image/png' })
    return receiptId
  }
  return { uploads, uploadService, stage, create }
}

it('limits concurrent originals across Sessions and releases their budget on receipt retirement and Session disposal', async () => {
  const { uploads, create, stage } = await originalImageHost()
  const handles = [await create(), await create()]
  const receipts = await Promise.all(handles.map(async (handle) => {
    const { agent } = handle
    const id = await stage(agent.id)
    expect(uploads.resolve(agent, id)?.type).toBe('image')
    return { handle, agent, id, original: uploads.resolveDraftImage(agent, id) }
  }))
  expect(receipts.filter(row => row.original)).toHaveLength(1)
  const owner = receipts.find(row => row.original)!
  const other = receipts.find(row => !row.original)!
  expect(uploads.resolveDraftImage(other.agent, owner.id)).toBeUndefined()
  expect(Buffer.from(owner.original!.data).toString('base64')).toBe(iccPng)
  using binding = uploads.bindPrompt(owner.agent, [owner.id], 'queued')
  binding.commit()
  uploads.retirePrompt(owner.agent, 'queued')
  expect(uploads.resolveDraftImage(owner.agent, owner.id)).toBeUndefined()
  const excess = await stage(other.agent.id)
  expect(uploads.resolveDraftImage(other.agent, excess)).toBeUndefined()
  owner.original!.release(false)
  const staged = await stage(owner.agent.id)
  const original = uploads.resolveDraftImage(owner.agent, staged)!
  expect(original.mediaType).toBe('image/png')
  original.release(false)
  await owner.handle.dispose()
  expect(uploads.resolveDraftImage(owner.agent, staged)).toBeUndefined()
  const next = await stage(other.agent.id)
  const retained = uploads.resolveDraftImage(other.agent, next)
  expect(retained).toBeDefined()
  retained!.release()
  await other.handle.dispose()
})

it('expires originals after 60 seconds without a lookup and cancels retention on service unload', async () => {
  const { uploads, uploadService, stage, create } = await originalImageHost()
  const handle = await create()
  const { agent } = handle
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const id = await stage(agent.id)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    vi.advanceTimersByTime(59_999)
    const active = uploads.resolveDraftImage(agent, id)!
    expect(active.mediaType).toBe('image/png')
    active.release(false)
    const early = await stage(agent.id)
    expect(uploads.resolveDraftImage(agent, early)).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(vi.getTimerCount()).toBe(0)
    const next = await stage(agent.id)
    expect(uploads.resolveDraftImage(agent, id)).toBeUndefined()
    expect(uploads.resolve(agent, id)?.type).toBe('image')
    const retained = uploads.resolveDraftImage(agent, next)!
    expect(retained.mediaType).toBe('image/png')
    retained.release(false)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    await uploadService!.dispose()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
    await handle.dispose()
  }
})

it('preserves conflicting upload bytes and falls back for an expired staged image receipt after restart', async () => {
  const { controller, address, signal, request, fallback, restart, complete, bytes } = await stagedDraftImage()
  const data = Buffer.alloc(bytes.length).toString('base64')
  await controller.draftBlob({ ...address, data, total: bytes.length }, signal)
  await expect(controller.draftBlob(request, signal)).rejects.toThrow()
  const cold = await restart()
  expect(await cold.controller.draftBlob(request, signal)).toEqual(fallback)
  await cold.controller.writeDraft(complete, signal)
  expect((await cold.controller.draftBlob(address, signal)).data).toBe(data)
})

it('falls back for a foreign or non-image receipt, mismatched digest or damaged image without completing the draft', async () => {
  const { controller, workspaceId, ctx, damageSource, request, address, signal, bytes, complete, fallback } = await stagedDraftImage()
  const other = await controller.create({ workspaceId })
  const data = (async function* () { yield bytes })()
  const foreign = await ctx.fileUploads.uploadImageStream({ sessionId: other.sessionId, data, mediaType: 'image/png' })
  const file = await ctx.fileUploads.upload(ctx.agents.get(request.sessionId)!, { data: bytes.toString('base64') }, signal)
  for (const change of [{ receiptId: foreign.receiptId }, { receiptId: file.receiptId }, { sha256: '0'.repeat(64) }]) {
    const imageReceipt = { ...request.imageReceipt, ...change }
    expect(await controller.draftBlob({ ...request, imageReceipt }, signal)).toEqual(fallback)
  }
  await damageSource()
  expect(await controller.draftBlob(request, signal)).toEqual(fallback)
  await expect(controller.writeDraft(complete, signal)).rejects.toThrow()
  await controller.draftBlob({ ...address, data: bytes.toString('base64'), total: bytes.length }, signal)
  expect((await controller.writeDraft(complete, signal)).document).toBe(complete.document)
})

it('denies a guest and stops a staged image receipt write if access is revoked during the image read', async () => {
  const { ctx, controller, signal, request, complete } = await stagedDraftImage()
  await expect(draftGuest(ctx, signal, 'draftBlob').draftBlob(request, signal)).rejects.toMatchObject({ code: 'remote-access/denied' })
  const abort = new AbortController()
  const read = ctx.attachments.readImage.bind(ctx.attachments)
  vi.spyOn(ctx.attachments, 'readImage').mockImplementationOnce(async (...args) => {
    const image = await read(...args)
    abort.abort()
    return image
  })
  await expect(controller.draftBlob(request, abort.signal)).rejects.toThrow()
  expect(abort.signal.aborted).toBe(true)
  await expect(controller.writeDraft(complete, signal)).rejects.toThrow()
})

it('rejects a staged image receipt with invalid fields or after removal of the pending attachment', async () => {
  const { controller, signal, request, complete, pending } = await stagedDraftImage()
  const { sessionId, blobId, imageReceipt, offset, total } = request
  await expect(controller.draftBlob(request, AbortSignal.abort())).rejects.toThrow()
  await expect(controller.draftBlob({ sessionId, blobId, imageReceipt, offset, total }, signal)).rejects.toThrow()
  await expect(controller.draftBlob({ ...request, draftGeneration: 'old' }, signal)).rejects.toThrow()
  await expect(controller.draftBlob({ ...request, total: total + 1 }, signal)).rejects.toThrow()
  await expect(controller.draftBlob({ ...request, imageReceipt: { ...imageReceipt, mediaType: 'image/jpeg' } }, signal)).rejects.toThrow()
  await expect(controller.draftBlob({ ...request, offset: 1 }, signal)).rejects.toThrow()
  await expect(controller.draftBlob({ ...request, data: 'YQ==' }, signal)).rejects.toThrow()
  await expect(controller.writeDraft(complete, signal)).rejects.toThrow()
  await controller.writeDraft({ sessionId, version: pending.version, document: '', summary: '', attachmentCount: 0 }, signal)
  await expect(controller.draftBlob(request, signal)).rejects.toThrow()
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

function draftGuest(ctx: Context, signal: AbortSignal, method: string) {
  const invocation: RemoteInvocation = {
    request: { namespace: 'session', method, args: {} }, service: 'sessionController', signal,
    peer: { id: brandString<PeerId>('draft-reader'), ctx, principal: { kind: 'test-guest', guest: 'draft-reader' },
      interactions: 'answer', signal, dispose: async () => {} },
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return ctx.extend({ invocation }).sessionController
}

it.each([{ directory: 'drafts' }, { desktop: true }])('denies all draft operations to a non-owner with %j', async (options) => {
  const { ctx, controller, workspaceId, signal } = await harness(options)
  const { sessionId } = await controller.create({ workspaceId })
  const guest = (method: string) => draftGuest(ctx, signal, method)
  const attempts = [
    async () => guest('allocateBlank').allocateBlank({ workspaceId, openRequestId: 'guest' }, signal),
    async () => guest('modelPreferences').modelPreferences({ sessionId }),
    async () => guest('resetModelPreferences').resetModelPreferences({ sessionId }),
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

it('keeps stashes available locally when an ID is reused but excludes them from a new Session share', async () => {
  const { controller, workspaceId, signal, restart } = await harness()
  const { sessionId } = await controller.create({ workspaceId })
  const saved = await controller.writeDraft({ sessionId, version: 0, ...imageDraft([], 'original owner') }, signal)
  await controller.draftStash({ workspaceId, sessionId, action: 'stash', version: saved.version,
    requestId: randomUUID(), draftGeneration: saved.generation! }, signal)
  const cold = await restart('empty-sessions')
  await cold.controller.create({ workspaceId, sessionId })
  const list = { workspaceId, action: 'list' } as const
  const local = await cold.controller.draftStash(list, signal)
  expect(local.total).toBe(1)
  const read = { workspaceId, action: 'read', id: local.items![0]!.id } as const
  expect((await cold.controller.draftStash(read, signal)).document).toContain('original owner')
  expect(await cold.controller.draftStashAuthorized(list, signal, () => true)).toEqual({ items: [], total: 0 })
  await expect(cold.controller.draftStashAuthorized(read, signal, () => true)).rejects.toThrow()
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
