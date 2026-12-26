/**
 * ui-model-selection browser half on a real cordis Context with fake command/slots/
 * connection faces and real session scopes: the plugin mounts ModelDirectoryResolver
 * as `models`, the /model contribution and the conversation.input.model
 * seat both register, and BOTH entries resolve the SAME per-session
 * directory through the service — a selection submitted through the seat's
 * inject face is the current the popup's next options pass marks active
 * (and the reverse), the one-shared-state contract of the dual entry.
 * Scope disposal drops the directory (HMR safety).
 */
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { describe, expect, it, vi } from 'vitest'
import { createScope } from '@deepseek-ai/dsh-api-session-controller/client'
import { ProjectionValueStore } from '@deepseek-ai/dsh-api-session-controller/src/client/sessions/projection-store.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { RemoteError, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type { ModelSelection } from '@deepseek-ai/dsh-agent/types'
import type { SessionSelectModelRequest } from '@deepseek-ai/dsh-api-session-controller/types'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import type { CommandContribution, PopupSelectSpec, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { SubagentAddress, SubagentSelectModelRequest } from '@deepseek-ai/dsh-subagent/client'
import type { ComposerOccurrenceId } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { ModelSelectInjected } from '../src/client/slots.ts'
import { apply, inject } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'

const sid = (k: string): SessionId => k as SessionId

const GROUPS = [{
  id: 'deepseek-official',
  name: 'DeepSeek',
  models: [
    {
      id: 'deepseek-v4-flash',
      name: 'DeepSeek-V4-Flash',
      description: 'Fast, efficient, and economical; suited to focused, routine, or parallel tasks.',
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
        defaultEffort: 'high',
      },
    },
    {
      id: 'deepseek-v4-pro',
      name: 'DeepSeek-V4-Pro',
      description: 'Stronger agentic coding, knowledge, and difficult reasoning; suited to complex or quality-critical tasks at higher cost.',
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
        defaultEffort: 'high',
      },
    },
  ],
}, {
  id: 'external',
  name: 'External Provider',
  models: [{
    id: 'deepseek-v4-flash',
    name: 'External Flash',
    description: 'Provider-authored description.',
  }],
}]

/** Boot the plugin over fake faces + a stateful fake host (current moves on selectSessionModel). */
async function bench(locale: 'zh' | 'en' = 'zh', hosts?: object) {
  const ctx = new Context()
  if (hosts) ctx.provide('sessionHosts', hosts as never)
  let defaultSelection: ModelSelection = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
  let selected = defaultSelection
  const calls = { models: 0, select: 0, childSelect: 0 }
  let lastSelection: SessionSelectModelRequest | SubagentSelectModelRequest | undefined
  const projections = new Map<SessionId, ProjectionValueStore>()
  let seq = 0
  // Whether the Host advertises available models for the current route.
  let routable = true
  let catalogFailure = false
  let groups = GROUPS
  const selectModel = vi.fn()
  let selectionFailure: RemoteError<'session/writer-held' | 'gateway/method-unavailable'> | undefined
  const acceptSelection = async (payload: Pick<SessionSelectModelRequest, 'provider' | 'model' | 'reasoningEffort'>) => {
    if (selectionFailure !== undefined) return Promise.resolve({ ok: false as const, error: selectionFailure })
    selected = {
      provider: payload.provider,
      model: payload.model,
      ...payload.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(payload.reasoningEffort) },
    }
    ++seq
    return Promise.resolve({ ok: true as const, value: { selected } })
  }
  const modelsRemote = {
    catalog: () => {
      calls.models += 1
      if (catalogFailure) return Promise.reject(new Error('catalog offline'))
      return Promise.resolve({
        ok: true as const,
        value: {
          default: defaultSelection,
          routableProviders: routable ? ['deepseek-official'] : [],
          groups: routable ? groups : [],
          failures: [],
        },
      })
    },
  }
  const sessionRemote = {
    selectModel,
    selectSessionModel: async (payload: SessionSelectModelRequest) => {
      calls.select += 1
      lastSelection = payload
      const result = await acceptSelection(payload)
      if (!result.ok) return result
      projections.get(payload.sessionId)!.apply('modelSelection', { lastUsed: null, next: selected }, SessionSeq(seq))
      return { ok: true as const, value: { selected: result.value.selected } }
    },
  }
  const subagentRemote = {
    selectModelByUser: async (payload: SubagentSelectModelRequest) => {
      calls.childSelect += 1
      lastSelection = payload
      const result = await acceptSelection(payload)
      if (result.ok) projections.get(payload.childSessionId)!.apply('modelSelection', { lastUsed: null, next: selected }, SessionSeq(seq))
      return result
    },
  }
  const remote = Object.assign(new TestRemote(ctx), { session: sessionRemote, subagents: subagentRemote, models: modelsRemote })
  ctx.reflect.provide('remote.models', modelsRemote)
  ctx.reflect.provide('remote.session', sessionRemote)
  ctx.reflect.provide('remote.subagents', subagentRemote)
  const blocks = new Map<SessionId, { reason: string } | undefined>()
  ctx.provide('conversation', {
    blocks: {
      set: (id: SessionId, block: { reason: string } | undefined) => { blocks.set(id, block) },
    },
  })
  let contribution: CommandContribution | undefined
  ctx.provide('commandUi', {
    register(c: CommandContribution) {
      contribution = c
      return () => { contribution = undefined }
    },
  })
  const seats = new Map<string, {
    inject: ((sessionId: SessionId) => ModelSelectInjected) | undefined
    locale: string | undefined
  }>()
  ctx.provide('slots', {
    inject(_name: string, callback: () => () => void) { return callback() },
    register(options: { name: string; locale?: string; inject?: (sessionId: SessionId) => ModelSelectInjected }) {
      seats.set(options.name, { inject: options.inject, locale: options.locale })
      return () => { seats.delete(options.name) }
    },
  })
  const localeRuntime = new LocaleRuntime(ctx)
  // There is no jsdom `window` in this lane, so browser-language detection
  // never runs. Each bench states the locale its assertions require.
  localeRuntime.setLocale(locale)
  ctx.provide('locale', localeRuntime)
  const scopes = new Map<SessionId, Context>()
  const bindings = new Map<SessionId, {
    sessionId: SessionId
    session: {
      sessionId: SessionId
      getSnapshot: () => { blank: boolean }
      projections: {
        faceOf: ProjectionValueStore['faceOf']
      }
    }
    ctx: Context
  }>()
  const addressed = new Map<SessionId, SubagentAddress>()
  ctx.provide('sessions', {
    scope: (id: SessionId) => scopes.get(id),
    binding: (id: SessionId) => bindings.get(id),
    subagentAddress: (id: SessionId) => addressed.get(id),
  })
  const track = vi.fn()
  ctx.provide('productAnalytics', { enabled: true, track } as never)
  ctx.provide('uiResponsive', {} as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  await ctx.plugin(function probe() {}).await()
  const mint = (key: string, blank = false) => {
    const id = sid(key)
    const handle = createScope(ctx, id)
    scopes.set(id, handle.ctx)
    const projection = new ProjectionValueStore()
    projection.apply('modelSelection', { lastUsed: null, next: null }, SessionSeq(0))
    projections.set(id, projection)
    const binding = {
      sessionId: id,
      session: { sessionId: id, getSnapshot: () => ({ blank }), projections: {
        faceOf: (key: string) => projection.faceOf(key),
      } },
      ctx: handle.ctx,
    }
    bindings.set(id, binding)
    handle.ctx.effect(() => () => {
      if (bindings.get(id) === binding) bindings.delete(id)
    })
    return { ...handle, projection }
  }
  return {
    ctx, fiber, mint, calls, remote, track, selectModel,
    rejectUnsupportedSelection: () => {
      selectionFailure = new RemoteError('gateway/method-unavailable', 'endpoint unavailable', {
        endpoint: 'session/selectSessionModel',
      })
    },
    contribution: () => contribution!,
    popup: (): PopupSelectSpec => {
      const ui = contribution!.ui
      if (ui.kind !== 'popupSelect') throw new Error('expected the popupSelect kind')
      return ui
    },
    seat: () => seats.get('conversation.input.model')!,
    hostCurrent: () => selected,
    rejectSelection: () => {
      selectionFailure = new RemoteError('session/writer-held', 'writer held', { sessionId: sid('owned') })
    },
    setHostCurrent: (selection: ModelSelection) => { defaultSelection = selection },
    setProjected: (id: SessionId, value: ModelSelectionProjection) => {
      projections.get(id)!.apply('modelSelection', value, SessionSeq(++seq))
    },
    address: (id: SessionId, mode: SubagentAddress['mode'] = 'continuable') => {
      addressed.set(id, { parentSessionId: sid('parent'), childSessionId: id, mode })
    },
    lastSelection: () => lastSelection,
    setGroups: (next: typeof GROUPS) => { groups = next },
    setCatalogFailure: (next: boolean) => { catalogFailure = next },
    setRoutable: (next: boolean) => { routable = next },
    blockOf: (key: string) => blocks.get(sid(key)),
  }
}

const projection = (id: string) => ({ sessionId: sid(id) })

describe('ui-model-selection dual entry', () => {
  function targets() {
    const local = { ref: { providerId: 'core', hostId: 'local' }, readModels: async () => ({
      default: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      routableProviders: ['deepseek-official'], groups: [GROUPS[0]], failures: [],
    }) }
    const choice = { provider: 'peer', model: 'solver' }
    const remote = { ref: { providerId: 'zen', hostId: 'cdev-a' }, readModels: async () => ({
      default: choice, routableProviders: ['peer'], failures: [],
      groups: [{ id: 'peer', name: 'Peer', models: [{ id: 'solver', name: 'Solver', reasoning: {
        efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'high',
      } }] }],
    }) }
    const directory = createSnapshotStore({ pendingProviders: [], hosts: [local, remote].map(({ ref }) => ({
      ref, phase: 'ready', generation: 1, label: ref.hostId, capabilities: { connectBlank: true },
    })) })
    return { local, remote, directory, choice, forSession: (id: SessionId) => id === sid('draft') ? remote : local }
  }

  it('rejects a previously displayed model after the remote Host goes offline', async () => {
    const hosts = targets()
    const b = await bench('en', hosts)
    b.mint('draft', true)
    const draft = b.ctx.modelDirectories.directoryFor(sid('draft'))
    expect((await draft.load()).current).toEqual(hosts.choice)
    const seat = b.seat().inject!(sid('draft'))
    const before = hosts.directory.getSnapshot()
    hosts.directory.set({ ...before, hosts: before.hosts.map(host => host.ref === hosts.remote.ref
      ? { ...host, phase: 'offline', generation: 2 } : host) })
    const result = await seat.select({ ...hosts.choice, reasoningEffort: brandString<ReasoningEffortId>('max') })
    expect(result).toMatchObject({ ok: false })
    expect(b.calls.select).toBe(0)
    expect(b.selectModel).not.toHaveBeenCalled()
  })

  it('isolates a remote draft and a local composer and follows only the owning Host default', async () => {
    const hosts = targets()
    const { choice } = hosts
    const b = await bench('en', hosts)
    b.mint('draft', true)
    b.mint('other')
    const draft = b.ctx.modelDirectories.directoryFor(sid('draft'))
    const other = b.ctx.modelDirectories.directoryFor(sid('other'))
    const [first, second] = await Promise.all([draft.load(), other.load()])
    expect(first.current).toEqual(choice)
    expect(first.groups.map(group => group.id)).toEqual(['peer'])
    expect(second.current).toEqual({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    expect(b.calls.select).toBe(0)
    const explicit = { ...choice, reasoningEffort: brandString<ReasoningEffortId>('max') }
    await b.seat().inject!(sid('draft')).select(explicit)
    expect(b.lastSelection()).toEqual({ sessionId: sid('draft'), ...explicit })
    expect(draft.store.getSnapshot().current).toEqual(explicit)
    expect(other.store.getSnapshot().current).toEqual(second.current)
    b.setProjected(sid('draft'), { next: (await hosts.local.readModels()).default, lastUsed: null })
    await vi.waitFor(() => { expect(draft.store.getSnapshot()).toMatchObject({ current: second.current, routable: false }) })
    expect(b.calls.select).toBe(1)
    expect(b.selectModel).not.toHaveBeenCalled()
  })

  it('marks a removed explicit reasoning effort unavailable even when the model still exists', async () => {
    const b = await bench()
    b.mint('restored', true)
    const next = { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: brandString<ReasoningEffortId>('removed') }
    b.setProjected(sid('restored'), { lastUsed: null, next })
    const directory = b.ctx.modelDirectories.directoryFor(sid('restored'))
    expect(await directory.load()).toMatchObject({ current: next, routable: false })
    expect(b.calls.select).toBe(0)
    expect(b.selectModel).not.toHaveBeenCalled()
  })

  it('keeps the current selection when an older Host lacks the session-only method', async () => {
    const b = await bench()
    b.mint('older-host')
    const { sessionId } = projection('older-host')
    const directory = b.ctx.modelDirectories.directoryFor(sessionId)
    const before = (await directory.load()).current
    b.rejectUnsupportedSelection()
    const seat = b.seat().inject!(sessionId)
    await expect(seat.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/method-unavailable' } })
    expect(directory.store.getSnapshot().current).toEqual(before)
    expect(b.selectModel).not.toHaveBeenCalled()
  })

  it('shares the same opener between the model seat and /model for one Session composer', async () => {
    const b = await bench()
    b.mint('a')
    b.mint('b')
    const models = b.ctx.modelDirectories
    const first = 'first' as ComposerOccurrenceId
    const second = 'second' as ComposerOccurrenceId
    const a = projection('a')
    const other = projection('b')
    const openFirst = vi.fn(() => true)
    const openSecond = vi.fn(() => true)
    const openOther = vi.fn(() => false)
    const dispose = models.registerPickerOpener({ ...a, composerId: first }, openFirst)
    models.registerPickerOpener({ ...a, composerId: second }, openSecond)
    models.registerPickerOpener({ ...other, composerId: first }, openOther)
    expect(b.popup().openInComposer?.(a, first)).toBe(true)
    expect(b.seat().inject!(a.sessionId).openPicker?.(first)).toBe(true)
    expect(openFirst).toHaveBeenCalledTimes(2)
    expect(openSecond).not.toHaveBeenCalled()
    expect(openOther).not.toHaveBeenCalled()
    expect(b.popup().openInComposer?.(a, second)).toBe(true)
    expect(openSecond).toHaveBeenCalledTimes(1)
    expect(b.popup().openInComposer?.(other, first)).toBe(false)
    expect(openOther).toHaveBeenCalledTimes(1)
    expect(() => models.registerPickerOpener({ ...a, composerId: first }, openFirst)).toThrow('already has a picker opener')
    dispose()
    expect(b.popup().openInComposer?.(a, first)).toBe(false)
    const replacement = vi.fn(() => true)
    models.registerPickerOpener({ ...a, composerId: first }, replacement)
    dispose()
    expect(b.popup().openInComposer?.(a, first)).toBe(true)
    expect(replacement).toHaveBeenCalledTimes(1)
    b.address(a.sessionId, 'continuable')
    expect(b.popup().openInComposer?.(a, first)).toBe(true)
    expect(replacement).toHaveBeenCalledTimes(2)
    b.address(a.sessionId, 'one-shot')
    expect(b.popup().openInComposer?.(a, first)).toBe(false)
    expect(replacement).toHaveBeenCalledTimes(2)
    expect(b.calls.select).toBe(0)
  })

  it('carries writer contention to the model seat and localizes the command failure', async () => {
    const b = await bench()
    b.mint('owned')
    const input = projection('owned')
    const options = await b.popup().options(input, new AbortController().signal)
    b.rejectSelection()
    await expect(b.popup().onSelect(options[0]!, input)).rejects.toThrow(zh['error.sessionInUse'])
    expect(b.ctx.modelDirectories.directoryFor(sid('owned')).store.getSnapshot()).toMatchObject({
      status: 'error', pending: null, error: 'session/writer-held: writer held',
    })
  })

  it('registers the /model contribution and the composer model seat', async () => {
    const b = await bench()
    expect(b.contribution().name).toBe('model')
    expect(b.contribution().ui.kind).toBe('popupSelect')
    expect(b.seat().inject).toBeTypeOf('function')
    // Copy rides the standard locale seat.
    expect(b.seat().locale).toBe('model')
  })

  it.each([['zh', '新'], ['en', 'New']] as const)('resolves seat badge text for the active %s locale', async (locale, expected) => {
    const b = await bench(locale)
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    expect(face.resolveText({ en: 'New', zh: '新' })).toBe(expected)
    expect(face.resolveText('1017')).toBe('1017')
  })

  it.each(['zh', 'en'] as const)('shows names and providers without catalog descriptions (%s)', async (locale) => {
    const b = await bench(locale)
    b.mint('s1')
    const options = await b.popup().options(projection('s1'), new AbortController().signal)
    expect(options.map((o: SelectOption) => o.label)).toEqual([
      'DeepSeek-V4-Flash', 'DeepSeek-V4-Pro', 'External Flash',
    ])
    expect(options.map(option => option.group?.label)).toEqual(['DeepSeek', 'DeepSeek', 'External Provider'])
    expect(options.every(option => option.detail === undefined)).toBe(true)
    expect(options[0]?.active).toBe(true)
    expect(options[1]?.active).toBeUndefined()
    expect(b.popup().searchLabels?.()).toEqual(locale === 'zh'
      ? { placeholder: '搜索模型…', empty: '暂无可用模型', noResults: '没有匹配的模型。' }
      : { placeholder: 'Search models…', empty: 'No models available.', noResults: 'No matching models.' })
  })

  it('orders popup provider groups account-first while retaining third-party catalog order', async () => {
    const b = await bench()
    try {
      b.setGroups([
        GROUPS[1]!, GROUPS[0]!, { ...GROUPS[0]!, id: 'deepseek-account', name: 'DeepSeek Account' },
        { ...GROUPS[1]!, id: 'last-provider', name: 'Last Provider' },
      ])
      b.remote.emit('llm/adapters-updated', [])
      b.mint('s1')
      const options = await b.popup().options(projection('s1'), new AbortController().signal)
      expect([...new Set(options.map(option => option.group?.name))])
        .toEqual(['deepseek-account', 'deepseek-official', 'external', 'last-provider'])
    } finally {
      await b.ctx.fiber.dispose()
    }
  })

  it('a seat selection is the current the popup marks active next — one shared state', async () => {
    const b = await bench()
    b.mint('s1')
    const seatFace = b.seat().inject!(sid('s1'))
    // Switch through the SEAT entry; the directory holds the submission until it settles.
    const selection = { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' }
    const settled = seatFace.select(selection)
    expect(seatFace.directory.getSnapshot()).toMatchObject({ status: 'selecting', pending: selection })
    expect(await settled).toEqual({ ok: true, value: undefined })
    expect(seatFace.directory.getSnapshot()).toMatchObject({ status: 'ready', pending: null })
    expect(b.hostCurrent()).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max',
    })
    expect(seatFace.directory.getSnapshot().current).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max',
    })
    // The POPUP's next options pass reflects it without a seat-side reload.
    const options = await b.popup().options(projection('s1'), new AbortController().signal)
    expect(options.find((o: SelectOption) => o.label === 'DeepSeek-V4-Pro')).toMatchObject({ active: true })
  })

  it('a popup selection lands on the seat store — the reverse direction of the same state', async () => {
    const b = await bench()
    b.mint('s1')
    const seatFace = b.seat().inject!(sid('s1'))
    const options = await b.popup().options(projection('s1'), new AbortController().signal)
    const pro = options.find((o: SelectOption) => o.label === 'DeepSeek-V4-Pro')!
    await b.popup().onSelect(pro, projection('s1'))
    expect(seatFace.directory.getSnapshot().current).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'high',
    })
  })

  it.each(['en', 'zh'] as const)('localizes account provider headings in the %s model popup', async (locale) => {
    const b = await bench(locale)
    try {
      b.setGroups([{ ...GROUPS[0]!, id: 'deepseek-account', name: 'DeepSeek Account' }])
      b.remote.emit('llm/adapters-updated', [])
      b.mint('s1')
      const options = await b.popup().options(projection('s1'), new AbortController().signal)
      expect(options[0]?.group?.label).toBe(locale === 'zh' ? 'DeepSeek 账号' : 'DeepSeek Account')
    } finally {
      await b.ctx.fiber.dispose()
    }
  })

  it('removes account models from the picker after sign-out', async () => {
    const b = await bench('en')
    try {
      b.setGroups([{ ...GROUPS[0]!, id: 'deepseek-account', name: 'DeepSeek Account' }, ...GROUPS])
      b.remote.emit('llm/adapters-updated', [])
      b.mint('s1')
      const before = await b.popup().options(projection('s1'), new AbortController().signal)
      expect(before.some(option => option.group?.label === 'DeepSeek Account')).toBe(true)
      b.setGroups(GROUPS)
      b.remote.emit('credentials/record-updated', ['deepseek-account-platform'])
      await vi.waitFor(() => {
        expect(b.ctx.modelDirectories.directoryFor(sid('s1')).store.getSnapshot().groups).toEqual(GROUPS)
      })
      const after = await b.popup().options(projection('s1'), new AbortController().signal)
      expect(after.some(option => option.group?.label === 'DeepSeek Account')).toBe(false)
      expect(after.length).toBeGreaterThan(0)
    } finally {
      await b.ctx.fiber.dispose()
    }
  })

  it('both entries share one directory instance per session, isolated across sessions', async () => {
    const b = await bench()
    b.mint('a')
    b.mint('b')
    const faceA = b.seat().inject!(sid('a'))
    const faceA2 = b.seat().inject!(sid('a'))
    const faceB = b.seat().inject!(sid('b'))
    expect(faceA.directory).toBe(faceA2.directory)
    expect(faceA.directory).not.toBe(faceB.directory)
    // The service face resolves the same instance the seat inject handed out.
    expect(b.ctx.modelDirectories.directoryFor(sid('a')).store).toBe(faceA.directory)
    await Promise.all([
      b.popup().options(projection('a'), new AbortController().signal),
      b.popup().options(projection('b'), new AbortController().signal),
    ])
    expect(b.calls.models).toBe(1)
  })

  it('drops a pending selection on connection reset and ignores its late settlement', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    await b.ctx.modelDirectories.directoryFor(sid('s1')).load()
    const late = face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    expect(face.directory.getSnapshot().pending).toEqual({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    b.ctx.emit('connection/reset')
    expect(face.directory.getSnapshot()).toMatchObject({ status: 'loading', pending: null })
    await late
    expect(face.directory.getSnapshot().pending).toBeNull()
  })

  it('hides the effective selection until the reconnected catalog validates it', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    await face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    b.setHostCurrent({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })

    b.ctx.emit('connection/reset')
    expect(face.directory.getSnapshot()).toMatchObject({
      current: null,
      status: 'loading',
    })
    face.load()
    expect(face.directory.getSnapshot()).toMatchObject({
      current: null,
      status: 'loading',
    })
  })

  it('replaces and removes badges in an open directory on model catalog notifications', async () => {
    const b = await bench()
    try {
      b.mint('s1')
      const face = b.seat().inject!(sid('s1'))
      for (const badge of [{ text: 'New', tone: 'info' as const }, { text: 'Updated', tone: 'success' as const }, undefined]) {
        b.setGroups(GROUPS.map(group => ({
          ...group, models: group.models.map(model => ({ ...model, ...(badge === undefined ? {} : { badge }) })),
        })))
        b.remote.emit('llm/models-updated', ['deepseek-official'])
        await vi.waitFor(() => {
          expect(face.directory.getSnapshot().status).toBe('ready')
          expect(face.directory.getSnapshot().groups[0]?.models[0]?.badge).toEqual(badge)
        })
      }
      expect(face.directory.getSnapshot().current?.model).toBe('deepseek-v4-flash')
    } finally {
      await b.ctx.fiber.dispose()
    }
  })

  it('retains the selected model while refreshing its catalog', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    face.load()
    expect(face.directory.getSnapshot().current?.model).toBe('deepseek-v4-flash')

    b.remote.emit('settings/document-updated', ['llm-deepseek', 1])
    b.setProjected(sid('s1'), {
      lastUsed: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      next: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    })
    expect(face.directory.getSnapshot()).toMatchObject({
      current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      groups: GROUPS,
      routable: null,
      status: 'loading',
    })

    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({
        current: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
        status: 'ready',
      })
    })
  })

  it('retains the last catalog on refresh failure and recovers on retry', async () => {
    const b = await bench()
    try {
      b.mint('s1')
      const face = b.seat().inject!(sid('s1'))
      await b.ctx.modelDirectories.directoryFor(sid('s1')).load()
      b.setCatalogFailure(true)
      b.remote.emit('credentials/record-updated', ['DEEPSEEK_API_KEY'])
      await vi.waitFor(() => {
        expect(face.directory.getSnapshot()).toMatchObject({
          current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          groups: GROUPS, routable: null, status: 'error', error: 'catalog offline',
        })
      })
      expect(b.blockOf('s1')).toBeUndefined()
      b.setCatalogFailure(false)
      await b.ctx.modelDirectories.directoryFor(sid('s1')).load()
      expect(face.directory.getSnapshot().routable).toBe(true)
      expect(b.blockOf('s1')).toBeUndefined()
    } finally {
      await b.ctx.fiber.dispose()
    }
  })

  it('scope disposal drops the directory and opens no picker for a rebound Session', async () => {
    const b = await bench()
    const first = b.mint('s1')
    const target = { ...projection('s1'), composerId: 'composer' as ComposerOccurrenceId }
    const opener = vi.fn(() => true)
    const models = b.ctx.modelDirectories
    const face1 = b.seat().inject!(target.sessionId)
    models.registerPickerOpener(target, opener)
    expect(models.openPicker(target)).toBe(true)
    await first.fiber.dispose()
    expect(models.openPicker(target)).toBe(false)
    expect(() => models.registerPickerOpener(target, opener)).toThrow('requires a retained Session')
    b.mint('s1')
    const face2 = b.seat().inject!(target.sessionId)
    expect(face2.directory).not.toBe(face1.directory)
    expect(models.openPicker(target)).toBe(false)
    expect(opener).toHaveBeenCalledTimes(1)
    await b.ctx.fiber.dispose()
  })

  it('retains saved effort for existing and new sessions after credentials disappear', async () => {
    const b = await bench()
    try {
      b.setHostCurrent({ provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: brandString<ReasoningEffortId>('max') })
      b.mint('existing')
      const existing = b.ctx.modelDirectories.directoryFor(sid('existing'))
      await existing.load()
      b.setProjected(sid('existing'), { lastUsed: null,
        next: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: brandString<ReasoningEffortId>('high') } })
      b.setRoutable(false)
      b.remote.emit('settings/document-updated', ['llm-deepseek', 1])
      expect(existing.store.getSnapshot().retainedEffort).toBe('High')
      await vi.waitFor(() => {
        expect(existing.store.getSnapshot()).toMatchObject({ current: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' }, routable: false, retainedEffort: 'High' })
      })
      b.mint('new')
      const fresh = b.ctx.modelDirectories.directoryFor(sid('new'))
      expect(fresh.store.getSnapshot()).toMatchObject({ current: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max' }, routable: false, retainedEffort: 'Max' })
    } finally {
      await b.ctx.fiber.dispose()
    }
  })

  it('keeps the composer usable when current catalog models disappear', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))

    expect(b.blockOf('s1')).toBeUndefined()
    face.load()
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')).toBeUndefined()
    expect(b.calls.models).toBe(1)

    b.setRoutable(false)
    b.remote.emit('settings/document-updated', ['llm-deepseek', 1])
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')).toBeUndefined()
    expect(b.calls.models).toBe(2)

    // Recovering clears it without a reload of the surface.
    b.setRoutable(true)
    b.remote.emit('llm/adapters-updated', [])
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')).toBeUndefined()
    expect(b.calls.models).toBe(3)
  })

  it('retains an unavailable durable selection without replacing or rewriting it', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    const intended = { provider: 'deepseek-official', model: 'unlisted' }
    b.setProjected(sid('s1'), { lastUsed: intended, next: intended })
    await vi.waitFor(() => { expect(face.directory.getSnapshot().status).toBe('ready') })
    expect(face.directory.getSnapshot().current).toEqual(intended)
    expect(b.blockOf('s1')).toBeUndefined()
    expect(b.calls.select).toBe(0)
  })

  it('an unknown session fails loud at the seat inject', async () => {
    const b = await bench()
    expect(() => b.seat().inject!(sid('ghost'))).toThrow(/resolved no scope/)
  })

  it('shares pushed continuable child choices between both entries', async () => {
    const b = await bench()
    const scope = b.mint('child')
    b.address(sid('child'))
    try {
      expect(b.contribution().available(projection('child'))).toBe(true)
      const face = b.seat().inject!(sid('child'))
      await b.ctx.modelDirectories.directoryFor(sid('child')).load()
      expect(face.directory.getSnapshot().current).toBeNull()
      b.setProjected(sid('child'), {
        lastUsed: null, next: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: brandString<ReasoningEffortId>('max') },
      })
      const rows = await b.popup().options(projection('child'), new AbortController().signal)
      expect(face.available).toBe(true)
      expect(face.directory.getSnapshot().current?.reasoningEffort).toBe('max')
      expect(rows.find(row => row.active)?.id).toBe('deepseek-official/deepseek-v4-pro')
      await face.select({ provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'off' })
      expect(b.lastSelection()).toEqual({
        childSessionId: 'child', provider: 'deepseek-official',
        model: 'deepseek-v4-flash', reasoningEffort: 'off',
      })
      expect(b.calls.childSelect).toBe(1)
      expect(b.calls.select).toBe(0)
      expect(face.directory.getSnapshot().current?.model).toBe('deepseek-v4-flash')
      const updated = await b.popup().options(projection('child'), new AbortController().signal)
      expect(updated.find(row => row.active)?.id).toBe('deepseek-official/deepseek-v4-flash')
      expect(face.directory.getSnapshot().current?.reasoningEffort).toBe('off')
    } finally { await scope.fiber.dispose(); await b.ctx.fiber.dispose() }
  })

  it.each(['newer projection', 'reset', 'dispose'] as const)('preserves newer state when a child save settles after %s', async (action) => {
    const b = await bench()
    const scope = b.mint('child')
    b.address(sid('child'))
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const select = b.remote.subagents.selectModelByUser.bind(b.remote.subagents)
    vi.spyOn(b.remote.subagents, 'selectModelByUser').mockImplementation(async (request) => {
      const receipt = await select(request)
      entered.resolve(undefined)
      await release.promise
      return receipt
    })
    let pending: Promise<unknown> | undefined
    try {
      const face = b.seat().inject!(sid('child'))
      await b.ctx.modelDirectories.directoryFor(sid('child')).load()
      pending = face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
      await entered.promise
      const newer = { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: brandString<ReasoningEffortId>('max') }
      if (action === 'newer projection') b.setProjected(sid('child'), { lastUsed: newer, next: newer })
      else if (action === 'reset') b.ctx.emit('connection/reset')
      else await scope.fiber.dispose()
      release.resolve(undefined)
      await pending
      expect(scope.projection.get('modelSelection')).toEqual(action === 'newer projection'
        ? { lastUsed: newer, next: newer } : { lastUsed: null, next: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } })
      if (action === 'newer projection') expect(face.directory.getSnapshot().current).toEqual(newer)
      else expect(b.track).not.toHaveBeenCalled()
    } finally {
      release.resolve(undefined)
      await pending
      await scope.fiber.dispose()
      await b.ctx.fiber.dispose()
    }
  })

  it('ignores an older child projection after a newer selection reaches both entries', async () => {
    const b = await bench()
    const scope = b.mint('child')
    b.address(sid('child'))
    try {
      const face = b.seat().inject!(sid('child'))
      await face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
      await face.select({ provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max' })
      scope.projection.apply('modelSelection', {
        lastUsed: null, next: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
      }, SessionSeq(1))
      expect(face.directory.getSnapshot().current).toEqual({
        provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max',
      })
      const rows = await b.popup().options(projection('child'), new AbortController().signal)
      expect(rows.find(row => row.active)?.id).toBe('deepseek-official/deepseek-v4-flash')
      expect(b.calls).toEqual({ models: 1, select: 0, childSelect: 2 })
    } finally { await scope.fiber.dispose(); await b.ctx.fiber.dispose() }
  })

  it.each(['one-shot', 'unknown'] as const)('withholds model entries from %s children', async (mode) => {
    const b = await bench()
    b.mint('child')
    b.address(sid('child'), mode)

    expect(b.contribution().available(projection('child'))).toBe(false)
    await expect(b.popup().options(
      projection('child'),
      new AbortController().signal,
    )).rejects.toThrow(/unavailable for addressed subagent/)

    const face = b.seat().inject!(sid('child'))
    expect(face.available).toBe(false)
    face.load()
    await expect(face.select({ provider: 'deepseek', model: 'deepseek-v4-pro' })).resolves.toBeUndefined()
    await expect(b.ctx.modelDirectories.directoryFor(sid('child')).load())
      .rejects.toThrow(/unavailable for addressed subagent/)
    await expect(b.ctx.modelDirectories.directoryFor(sid('child')).select({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })).rejects.toThrow(/unavailable for addressed subagent/)
    b.ctx.emit('connection/reset')
    await Promise.resolve()
    expect(b.calls).toEqual({ models: 2, select: 0, childSelect: 0 })
  })
})


it.each([false, true])('reports accepted switches with blank=%s and no refused switch', async (blank) => {
  const b = await bench('en')
  const scope = b.mint('analytics', blank)
  try {
    const face = b.seat().inject!(sid('analytics'))
    await face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: brandString<ReasoningEffortId>('max') })
    expect(b.track).toHaveBeenCalledWith('model_switch', { ...blank ? {} : { session_id: 'analytics' }, switch_from: 'deepseek-official/deepseek-v4-flash', switch_to: 'deepseek-official/deepseek-v4-pro' })
    b.track.mockClear()
    await face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
    expect(b.track).toHaveBeenCalledExactlyOnceWith('thinking_level_switch', {
      ...blank ? {} : { session_id: 'analytics' }, model_name: 'deepseek-official/deepseek-v4-pro', switch_from: 'max', switch_to: 'high',
    })
    b.track.mockClear()
    b.rejectSelection()
    await face.select({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    expect(b.track).not.toHaveBeenCalled()
  } finally { await scope.fiber.dispose(); await b.ctx.fiber.dispose() }
})
