// @vitest-environment jsdom
/**
 * Stash mounting contract of the assembled Conversation without any Stash
 * plugin: Core wires no stash controls or shortcuts by itself, keeps the
 * legacy `getStashActions` callable, and hands the optional
 * `conversation.input.stash` slot its documented owner props in both the
 * resident composer and the Hero pending layout.
 */
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ISession } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsRenderSlots, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  SlotTestRuntime, stubConfigForm, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-conversation/client'
import './control-row-dom.ts'
import type {
  StashActions, StashDirectory, StashRow, StashTarget,
} from '../src/client/stash.ts'
import { getStashActions } from '../src/client/stash.ts'
import type { SessionInput } from '../src/client/contract/input.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { Context } from '@deepseek-ai/cordis'

// jsdom implements no Range geometry; Lexical measures the caret once the
// surface is genuinely contenteditable.
Range.prototype.getBoundingClientRect = () => ({
  top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
})

usePinnedBrowserLanguages('zh-CN')

const SID = 's1' as SessionId
const STASH_SLOT = 'conversation.input.stash'
const HERO_STASH_SLOT = 'conversation.hero.stash'
const STASH_PROVIDER = 'stashActionsProvider'

/** Owner share handed to the optional composer stash entry. */
interface StashOwner {
  empty: boolean
  offline: boolean
  preview: boolean
  actions?: StashActions
  getEditor?: () => HTMLDivElement | null
}

/** Minimal binding a Stash actions provider receives from Core. */
interface StashBinding {
  sessionId: SessionId
  target: StashTarget
  validate(row?: StashRow): void
  stash(signal?: AbortSignal): Promise<void>
  restore(row: StashRow, keep: boolean, signal: AbortSignal, progress: (done: number, total: number) => void): Promise<void>
  readPreview(row: StashRow, signal: AbortSignal): Promise<{ text: string; images: readonly Blob[]; files: readonly string[] }>
}

/** jsdom has no ResizeObserver; the composer seat publishes its height through one. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
})

type AppRootProps = PropsRenderSlots<'main'>
function AppRoot({ renderSlot }: AppRootProps) {
  return <>{renderSlot('main', {}, { entryKey: 'conversation' })}</>
}

const LAYOUT_CHILDREN = { 'main': { kind: 'keyed', scope: 'root' } } as const

type MockStashActions = Omit<StashActions, 'stash'> & {
  stash: ReturnType<typeof vi.fn<StashActions['stash']>>
}

function stashActionsOf(target: StashTarget): MockStashActions {
  return {
    target,
    list: vi.fn(async () => ({ rows: [], total: 0, partial: false })),
    watch: vi.fn(),
    preview: vi.fn(async () => ({ text: '', images: [], files: [] })),
    stash: vi.fn<StashActions['stash']>(async () => {}),
    restore: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
  }
}

function stashRowOf(source: StashTarget): StashRow {
  return { source, id: 'row-1', createdAt: 1, summary: 'draft', attachmentCount: 0, imageCount: 0 }
}

/** Capture the owner props handed to a registered optional stash entry. */
function registerStashProbe(runtime: SlotTestRuntime, owners: StashOwner[], slot = STASH_SLOT): () => void {
  const Probe = (props: StashOwner) => {
    owners.push(props)
    return <div data-testid="stash-probe" data-preview={String(props.preview)}
      data-empty={String(props.empty)} data-offline={String(props.offline)}
      data-actions={String(props.actions !== undefined)} />
  }
  return runtime.slots.inject(slot as never, () =>
    runtime.slots.register({ name: slot } as never, Probe as never))
}

/** Mount a stand-in Stash plugin fiber: provider service plus the optional slot entry. */
function mountStashPlugin(runtime: SlotTestRuntime, create: (binding: StashBinding) => StashActions, owners: StashOwner[]) {
  const Probe = (props: StashOwner) => {
    owners.push(props)
    return <div data-testid="stash-probe" data-actions={String(props.actions !== undefined)}>
      <button type="button" onClick={() => { void props.actions?.stash() }}>Run stash</button>
    </div>
  }
  return runtime.mount({
    inject: ['slots'],
    apply: (ctx: Context) => {
      ctx.provide(STASH_PROVIDER, { create })
      ctx.slots.inject(STASH_SLOT, () =>
        ctx.slots.register({ name: STASH_SLOT } as never, Probe as never))
    },
  })
}

function mountProvider(runtime: SlotTestRuntime, create: (binding: StashBinding) => StashActions) {
  return runtime.mount({
    inject: [],
    apply: (scope: Context) => { scope.provide(STASH_PROVIDER, { create }) },
  })
}

function isGetStashActions(value: unknown): value is () => StashActions | undefined {
  return typeof value === 'function'
}

/** Read the legacy composer-bar injection through its erased slot entry and validate the callable contract. */
function legacyGetStashActions(entry: StoredEntry | undefined, id: SessionId): () => StashActions | undefined {
  if (entry === undefined) throw new Error('composer bar entry is unavailable')
  const inject = entry.inject
  if (inject === undefined) throw new Error('composer bar inject is unavailable')
  const injected: unknown = Reflect.apply(inject, undefined, [id])
  if (typeof injected !== 'object' || injected === null || !('getStashActions' in injected)) {
    throw new Error('composer bar inject did not supply getStashActions')
  }
  const getStashActions = injected.getStashActions
  if (getStashActions === undefined) return () => undefined
  if (!isGetStashActions(getStashActions)) throw new Error('getStashActions must be a function')
  return getStashActions
}

/** Shared service fixture for an assembled Conversation runtime. */
async function baseRuntime(withSession: boolean) {
  const runtime = await SlotTestRuntime.create()
  const generation = createSnapshotStore<{ readonly id: number } | undefined>({ id: 1 })
  runtime.ctx.provide('connection', { generation })
  const target: StashTarget = {
    workspaceId: 'w1' as WorkspaceId, host: 'Local', path: '/proj', key: '["local","w1"]',
  }
  let authorized = true
  const directory: StashDirectory = {
    target: id => id === SID ? target : undefined,
    sources: async () => [target],
    current: () => authorized,
    scope: () => 'scope-1',
    watch: () => {},
  }
  runtime.ctx.provide('stashDirectory', directory)
  const frame = { sessionId: SID, generation: 'gen-1', version: 1, document: '',
    summary: '', attachmentCount: 0, updatedAt: 1, viewers: 1 }
  const remoteSession = {
    async readDraft() { return { ok: true, value: frame } },
    async writeDraft(request: { document: string; attachmentCount: number; version: number }) {
      return { ok: true, value: { ...frame, version: request.version + 1,
        document: request.document, attachmentCount: request.attachmentCount, updatedAt: 2 } }
    },
    async *followDraft(_request: unknown, signal: AbortSignal) {
      yield frame
      if (!signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    },
    async draftBlob() { return { ok: false, error: { code: 'not-found' } } },
  }
  runtime.remote.provideNamespaces({ session: remoteSession })
  let mainReference: ReturnType<typeof runtime.sessions.retain> | undefined
  const openSession = (id: SessionId): void => {
    const next = runtime.sessions.retain(id, { source: 'mainView', facets: { conversation: true } })
    mainReference?.release()
    mainReference = next
  }
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async (_workspaceId: WorkspaceId, beforeOpen: (id: SessionId) => void) => {
      beforeOpen(SID)
      openSession(SID)
    }),
    openSession,
  } as never)
  runtime.ctx.provide('configForms', {
    developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope,
  } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  const prompt = vi.fn<ISession['prompt']>(async () => ({ ok: true, value: { accepted: true } }))
  if (withSession) {
    await runtime.sessions.add({
      id: SID,
      summary: { title: 'S', displayTitle: 'S', cwd: '/proj' },
      session: { loadOlder: vi.fn<ISession['loadOlder']>(), prompt },
    })
    openSession(SID)
  }
  await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)
  const feature = await runtime.mount({ inject: [...inject], apply }, syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }))
  if (withSession) {
    // Host identity and route grants arrive on the live connection before drafts authorize.
    runtime.remote.emit('api-session/history-owner', [{ ownerEpoch: 'owner-1', supportsExpectedPromptTurn: true }])
  }
  return {
    runtime, target, prompt, remoteSession, feature,
    revoke: () => { authorized = false },
    openSession,
  }
}

/**
 * Boot the production Conversation plugin with the services the app provides
 * in production: an authorized Workspace directory (`stashDirectory` from
 * ui-workspace), a live Host draft connection, and an ordinary Session.
 * No Stash plugin is mounted unless the test registers one.
 */
async function bench(options: { beforeRender?: (runtime: SlotTestRuntime) => Promise<void> | void } = {}) {
  const base = await baseRuntime(true)
  await options.beforeRender?.(base.runtime)
  const view = base.runtime.renderRoot()
  const conversation = base.runtime.ctx.get('conversation')
  if (conversation === undefined) throw new Error('conversation service is unavailable')
  const scope = base.runtime.sessions.scope(SID)
  if (scope === undefined) throw new Error('session scope is unavailable')
  const shell: SessionInput = conversation.input.for(scope)
  await waitFor(() => { expect(view.container.querySelector('[data-draft-status]')).not.toBeNull() })
  const composerBarEntry = base.runtime.slots.entries('conversation.composer.bar')[0]
  const getStashActions = (id: SessionId) => legacyGetStashActions(composerBarEntry, id)
  return { ...base, view, shell, getStashActions }
}

/** Boot the blank Hero (no Session) and render `pendingLayout.renderStash` through an opening-bar probe. */
async function benchHero(registerProbe: boolean) {
  const base = await baseRuntime(false)
  const owners: StashOwner[] = []
  const inputOwners: StashOwner[] = []
  if (registerProbe) {
    registerStashProbe(base.runtime, owners, HERO_STASH_SLOT)
    registerStashProbe(base.runtime, inputOwners, STASH_SLOT)
  }
  const OpeningProbe = ({ pendingLayout }: {
    pendingLayout?: { renderStash?: (empty: boolean) => ReactNode }
  }) => <div data-testid="opening-probe">{pendingLayout?.renderStash?.(false) ?? null}</div>
  base.runtime.slots.inject('conversation.hero.openingBar', () =>
    base.runtime.slots.register({ name: 'conversation.hero.openingBar' } as never, OpeningProbe as never))
  const view = base.runtime.renderRoot()
  return { ...base, view, owners, inputOwners }
}

function keydownStash(editor: HTMLElement, modifiers: { shiftKey?: boolean; altKey?: boolean }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true, ...modifiers,
  })
  editor.dispatchEvent(event)
  return event
}

describe('assembled composer without a Stash plugin', () => {
  it('renders no stash controls', async () => {
    const b = await bench()
    try {
      act(() => { b.shell.setDraft('keep this draft') })
      await waitFor(() => { expect(b.shell.state.getSnapshot().draft).toBe('keep this draft') })
      expect(b.view.queryByRole('button', { name: 'Stash 当前草稿' })).toBeNull()
      expect(b.view.queryByRole('button', { name: '浏览 Stash' })).toBeNull()
      expect(b.view.queryByRole('button', { name: 'Unstash 最近一份' })).toBeNull()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('binds none of the stash shortcuts', async () => {
    const b = await bench()
    try {
      act(() => { b.shell.setDraft('keep this draft') })
      const editor = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
      expect(editor).not.toBeNull()
      await waitFor(() => { expect(b.shell.state.getSnapshot().draft).toBe('keep this draft') })

      const propagated = vi.fn()
      document.addEventListener('keydown', propagated)
      try {
        for (const modifiers of [{}, { shiftKey: true }, { altKey: true }]) {
          propagated.mockClear()
          let event: KeyboardEvent | undefined
          act(() => { event = keydownStash(editor!, modifiers) })
          expect(event!.defaultPrevented).toBe(false)
          expect(propagated).toHaveBeenCalledWith(event)
          expect(b.view.queryByRole('dialog')).toBeNull()
          expect(b.shell.state.getSnapshot().draft).toBe('keep this draft')
        }
      } finally {
        document.removeEventListener('keydown', propagated)
      }
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps ordinary draft editing and submission available', async () => {
    const b = await bench()
    try {
      const editor = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
      expect(editor).not.toBeNull()
      act(() => { b.shell.setDraft('ordinary prompt') })
      await waitFor(() => { expect(b.shell.state.getSnapshot().draft).toBe('ordinary prompt') })
      act(() => { fireEvent.keyDown(editor!, { key: 'Enter' }) })
      await waitFor(() => { expect(b.prompt).toHaveBeenCalledOnce() })
      expect(JSON.stringify(b.prompt.mock.calls[0])).toContain('ordinary prompt')
    } finally {
      await b.runtime.dispose()
    }
  })
})

describe('legacy getStashActions compatibility', () => {
  it('stays callable without a provider and resolves providers dynamically across reloads', async () => {
    const b = await bench()
    try {
      const get = () => b.getStashActions(SID)
      expect(get()).toBeTypeOf('function')
      expect(get()?.()).toBeUndefined()

      const first = stashActionsOf(b.target)
      const createFirst = vi.fn((_binding: StashBinding) => first)
      const providerFirst = await mountProvider(b.runtime, createFirst)
      const callsBeforeFirstGet = createFirst.mock.calls.length
      expect(get()?.()).toBe(first)
      expect(createFirst.mock.calls.length).toBe(callsBeforeFirstGet + 1)
      const binding = createFirst.mock.calls.at(-1)![0]
      expect(Object.keys(binding).sort()).toEqual(['readPreview', 'restore', 'sessionId', 'stash', 'target', 'validate'])
      expect(binding.sessionId).toBe(SID)
      expect(binding.target).toBe(b.target)
      expect(() => { binding.validate() }).not.toThrow()
      expect(typeof binding.stash).toBe('function')
      expect(typeof binding.restore).toBe('function')
      expect(typeof binding.readPreview).toBe('function')
      const row = stashRowOf(b.target)
      expect(() => { binding.validate(row) }).not.toThrow()
      b.revoke()
      expect(() => { binding.validate(row) }).toThrow()
      await providerFirst.dispose()

      expect(get()?.()).toBeUndefined()
      const second = stashActionsOf(b.target)
      const createSecond = vi.fn((_binding: StashBinding) => second)
      const providerSecond = await mountProvider(b.runtime, createSecond)
      const callsBeforeSecondGet = createSecond.mock.calls.length
      expect(get()?.()).toBe(second)
      expect(createSecond.mock.calls.length).toBe(callsBeforeSecondGet + 1)
      expect(createSecond.mock.calls.at(-1)![0].target).toBe(b.target)
      await providerSecond.dispose()
      expect(get()?.()).toBeUndefined()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps protected preview decoding, attachment chunk checks, and revocation in the Core binding', async () => {
    const b = await bench()
    try {
      const actions = stashActionsOf(b.target)
      const create = vi.fn((_binding: StashBinding) => actions)
      const provider = await mountProvider(b.runtime, create)
      const callsBeforeGet = create.mock.calls.length
      expect(b.getStashActions(SID)()).toBe(actions)
      expect(create.mock.calls.length).toBe(callsBeforeGet + 1)
      const binding = create.mock.calls.at(-1)![0]
      const blobId = '67a9c250-8640-48db-9f85-cdf03d61fb5f'
      const fileId = '0d7b2c74-3a8f-4aa1-b386-5f7a0f7e2d11'
      let revoked = false
      let blobSize = 1
      let chunkOffset = 0
      const document = JSON.stringify({
        draft: { text: 'restored text', references: [] },
        attachments: [
          { key: blobId, blobId, name: 'chart.png', size: 1, loaded: 1, type: 'image/png' },
          { key: fileId, blobId: fileId, name: 'log.txt', size: 1, loaded: 1, type: 'text/plain' },
        ],
      })
      const draftStash = vi.fn(async (request: { action?: string; blobId?: string }) => {
        if (request.action === 'read') return { ok: true, value: { document } }
        if (request.action === 'blob') {
          if (revoked) throw new Error('forbidden')
          return { ok: true, value: { blob: { blobId: request.blobId, offset: chunkOffset, total: blobSize, data: 'YQ==' } } }
        }
        return { ok: true, value: {} }
      })
      Object.assign(b.runtime.sessions, { draftStash })
      const row: StashRow = { ...stashRowOf(b.target), attachmentCount: 2, imageCount: 1 }
      const signal = new AbortController().signal
      const preview = await binding.readPreview(row, signal)
      expect(preview).toMatchObject({ text: 'restored text', files: ['log.txt'] })
      expect(preview.images).toHaveLength(1)
      expect(preview.images[0]?.size).toBe(1)
      expect(preview.images[0]?.type).toBe('image/png')
      expect(draftStash).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'blob', blobId, offset: 0 }), signal)

      // A short chunk with an impossible total rejects instead of returning a truncated image.
      blobSize = 2
      const truncatedDocument = JSON.stringify({
        draft: { text: '', references: [] },
        attachments: [{ key: blobId, blobId, name: 'chart.png', size: 2, loaded: 2, type: 'image/png' }],
      })
      draftStash.mockImplementation(async (request: { action?: string; blobId?: string; offset?: number }) => {
        if (request.action === 'read') return { ok: true, value: { document: truncatedDocument } }
        return { ok: true, value: { blob: { blobId: request.blobId, offset: 0, total: 2, data: 'YQ==' } } }
      })
      await expect(binding.readPreview({ ...row, attachmentCount: 1, imageCount: 1 }, signal))
        .rejects.toThrow('Invalid Stash attachment')

      // Revocation while the source is read keeps the protected document from returning.
      revoked = true
      chunkOffset = 0
      blobSize = 1
      draftStash.mockImplementation(async (request: { action?: string; blobId?: string }) => {
        if (request.action === 'read') return { ok: true, value: { document } }
        return { ok: true, value: { blob: { blobId: request.blobId, offset: 0, total: 1, data: 'YQ==' } } }
      })
      b.revoke()
      await expect(binding.readPreview(row, signal)).rejects.toThrow(/Stash access changed/)
      await provider.dispose()
    } finally {
      await b.runtime.dispose()
    }
  })
})

describe('provider registration lifetime', () => {
  it('invalidates old bindings and actions across unload and same-object reinstall', async () => {
    const b = await bench()
    try {
      const editor = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
      expect(editor).not.toBeNull()
      act(() => { b.shell.setDraft('unsent') })
      await waitFor(() => { expect(b.shell.state.getSnapshot().draft).toBe('unsent') })
      const draftStash = vi.fn(async () => ({ ok: true, value: {} }))
      Object.assign(b.runtime.sessions, { draftStash })
      const writeLog: string[] = []
      const create = vi.fn((binding: StashBinding): StashActions => ({
        target: binding.target,
        list: async () => {
          binding.validate()
          return { rows: [], total: 0, partial: false }
        },
        watch: () => {},
        preview: async (row, signal) => {
          binding.validate(row)
          return binding.readPreview(row, signal)
        },
        stash: async () => {
          binding.validate()
          writeLog.push('stash')
          await binding.stash()
        },
        restore: async (row, keep, signal, progress) => {
          binding.validate(row)
          writeLog.push('restore')
          await binding.restore(row, keep, signal, progress)
        },
        remove: async (row) => {
          binding.validate(row)
          writeLog.push('remove')
        },
        rename: async (row, _title) => {
          binding.validate(row)
          writeLog.push('rename')
        },
      }))
      const provider = { create }
      const mount = () => b.runtime.mount({
        inject: [],
        apply: (scope: Context) => { scope.provide(STASH_PROVIDER, provider) },
      })
      const first = await mount()
      const actionsA = b.getStashActions(SID)()
      expect(actionsA).toBeDefined()
      const bindingA = create.mock.calls.at(-1)![0]
      expect(() => { bindingA.validate() }).not.toThrow()
      await expect(actionsA!.list(false, '', 5, new AbortController().signal)).resolves.toEqual({ rows: [], total: 0, partial: false })

      await first.dispose()
      expect(b.getStashActions(SID)()).toBeUndefined()
      expect(() => { bindingA.validate() }).toThrow()
      await expect(actionsA!.list(false, '', 5, new AbortController().signal)).rejects.toThrow()
      await expect(actionsA!.stash()).rejects.toThrow()
      expect(writeLog).toEqual([])
      expect(draftStash).not.toHaveBeenCalled()
      expect(b.shell.state.getSnapshot().draft).toBe('unsent')
      expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)

      // Reinstall the exact same provider object: the old binding still belongs to the cancelled registration.
      const second = await mount()
      const actionsB = b.getStashActions(SID)()
      expect(actionsB).toBeDefined()
      const bindingB = create.mock.calls.at(-1)![0]
      expect(bindingB).not.toBe(bindingA)
      expect(() => { bindingB.validate() }).not.toThrow()
      expect(() => { bindingA.validate() }).toThrow()
      await expect(actionsA!.stash()).rejects.toThrow()
      await expect(actionsA!.list(false, '', 5, new AbortController().signal)).rejects.toThrow()
      expect(writeLog).toEqual([])
      expect(draftStash).not.toHaveBeenCalled()
      expect(b.shell.state.getSnapshot().draft).toBe('unsent')
      expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)
      await second.dispose()

      // A different provider replacing the service also starts a new registration generation.
      expect(() => { bindingB.validate() }).toThrow()
      const thirdCreate = vi.fn((binding: StashBinding): StashActions => stashActionsOf(binding.target))
      const third = await mountProvider(b.runtime, thirdCreate)
      const actionsC = b.getStashActions(SID)()
      expect(actionsC).toBeDefined()
      const bindingC = thirdCreate.mock.calls.at(-1)![0]
      expect(() => { bindingC.validate() }).not.toThrow()
      expect(() => { bindingB.validate() }).toThrow()
      await expect(actionsB!.stash()).rejects.toThrow()
      await third.dispose()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('cancels an in-flight binding stash when its provider registration is disposed', async () => {
    const b = await bench()
    const release = Promise.withResolvers<undefined>()
    try {
      const remoteWrite = b.remoteSession.writeDraft.bind(b.remoteSession)
      const writeDraft = vi.fn(async (request: Parameters<typeof b.remoteSession.writeDraft>[0]) => {
        await release.promise
        return remoteWrite(request)
      })
      b.remoteSession.writeDraft = writeDraft
      const draftStash = vi.fn(async () => ({ ok: true, value: {} }))
      Object.assign(b.runtime.sessions, { draftStash })
      let binding: StashBinding | undefined
      const provider = await mountProvider(b.runtime, (captured) => {
        binding = captured
        return stashActionsOf(b.target)
      })
      const editor = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
      expect(editor).not.toBeNull()
      act(() => { b.shell.setDraft('unsent') })
      await waitFor(() => { expect(b.shell.state.getSnapshot().draft).toBe('unsent') })
      expect(b.getStashActions(SID)()).toBeDefined()
      expect(binding).toBeDefined()
      expect(() => { binding!.validate() }).not.toThrow()

      const running = binding!.stash()
      await waitFor(() => { expect(writeDraft).toHaveBeenCalled() })
      await provider.dispose()
      release.resolve(undefined)
      await expect(running).rejects.toThrow()
      expect(draftStash).not.toHaveBeenCalled()
      expect(b.shell.state.getSnapshot().draft).toBe('unsent')
      expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)

      // Authorization and the editor survive a provider swap for the next registration.
      const retry = await mountProvider(b.runtime, () => stashActionsOf(b.target))
      expect(b.getStashActions(SID)()).toBeDefined()
      expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)
      await retry.dispose()
    } finally {
      release.resolve(undefined)
      await b.runtime.dispose()
    }
  })

  it('cancels the active registration when the Conversation plugin itself is disposed', async () => {
    const b = await bench()
    try {
      let binding: StashBinding | undefined
      await mountProvider(b.runtime, (captured) => {
        binding = captured
        return stashActionsOf(b.target)
      })
      expect(b.getStashActions(SID)()).toBeDefined()
      expect(binding).toBeDefined()
      expect(() => { binding!.validate() }).not.toThrow()
      await b.feature.dispose()
      expect(() => { binding!.validate() }).toThrow()
      await expect(binding!.stash()).rejects.toThrow()
      await expect(binding!.stash(new AbortController().signal)).rejects.toThrow()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('forwards caller cancellation while a bound stash is flushing and keeps the editor usable', async () => {
    const b = await bench()
    const release = Promise.withResolvers<undefined>()
    try {
      const remoteWrite = b.remoteSession.writeDraft.bind(b.remoteSession)
      const writeDraft = vi.fn(async (request: Parameters<typeof b.remoteSession.writeDraft>[0]) => {
        await release.promise
        return remoteWrite(request)
      })
      b.remoteSession.writeDraft = writeDraft
      const draftStash = vi.fn(async () => ({ ok: true, value: {} }))
      Object.assign(b.runtime.sessions, { draftStash })
      let binding: StashBinding | undefined
      const provider = await mountProvider(b.runtime, (captured) => {
        binding = captured
        return stashActionsOf(b.target)
      })
      const editor = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
      expect(editor).not.toBeNull()
      act(() => { b.shell.setDraft('unsent') })
      await waitFor(() => { expect(b.shell.state.getSnapshot().draft).toBe('unsent') })
      expect(b.getStashActions(SID)()).toBeDefined()
      expect(binding).toBeDefined()
      const caller = new AbortController()
      const running = binding!.stash(caller.signal)
      await waitFor(() => { expect(writeDraft).toHaveBeenCalled() })
      caller.abort()
      release.resolve(undefined)
      await expect(running).rejects.toThrow()
      expect(draftStash).not.toHaveBeenCalled()
      expect(b.shell.state.getSnapshot().draft).toBe('unsent')
      expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)
      expect(() => { binding!.validate() }).not.toThrow()
      await provider.dispose()
    } finally {
      release.resolve(undefined)
      await b.runtime.dispose()
    }
  })

  it('keeps the no-lifecycle getStashActions(ctx, id, resolve) entry safe across provider unload and replacement', async () => {
    const target: StashTarget = {
      workspaceId: 'w1' as WorkspaceId, host: 'Local', path: '/proj', key: '["local","w1"]',
    }
    const directory: StashDirectory = {
      target: () => target,
      current: () => true,
      sources: async () => [target],
      scope: () => 'scope',
      watch: () => {},
    }
    const services: {
      stashDirectory: StashDirectory
      stashActionsProvider?: { create(binding: StashBinding): StashActions }
    } = { stashDirectory: directory }
    const ctx = {
      get: (key: string) => key === 'stashDirectory' ? services.stashDirectory
        : key === 'stashActionsProvider' ? services.stashActionsProvider : undefined,
    } as never
    let writes = 0
    const draft = { legacy: false, async stash() { writes += 1 } }
    const makeProvider = (): { create(binding: StashBinding): StashActions } => ({
      create(binding) {
        return {
          target: binding.target,
          list: async () => ({ rows: [], total: 0, partial: false }),
          watch: () => {},
          preview: async () => ({ text: '', images: [], files: [] }),
          stash: async () => {
            binding.validate()
            await binding.stash()
          },
          restore: async () => {},
          remove: async () => {},
          rename: async () => {},
        }
      },
    })
    services.stashActionsProvider = makeProvider()
    const old = getStashActions(ctx, SID, () => draft as never)
    expect(old).toBeDefined()
    await old!.stash()
    expect(writes).toBe(1)

    delete services.stashActionsProvider
    await expect(old!.stash()).rejects.toThrow()
    expect(writes).toBe(1)

    services.stashActionsProvider = makeProvider()
    await expect(old!.stash()).rejects.toThrow()
    expect(writes).toBe(1)

    const active = getStashActions(ctx, SID, () => draft as never)
    expect(active).toBeDefined()
    await active!.stash()
    expect(writes).toBe(2)
  })
})

describe('optional conversation.input.stash slot contract', () => {
  it('declares the single session-maybe slot and supplies the resident composer owner', async () => {
    const actions = stashActionsOf({ workspaceId: 'w1' as WorkspaceId, host: 'Local', path: '/proj', key: '["local","w1"]' })
    const owners: StashOwner[] = []
    const b = await bench({
      beforeRender: async (runtime) => {
        await mountProvider(runtime, () => actions)
        registerStashProbe(runtime, owners)
      },
    })
    try {
      expect(b.runtime.slots.spec(STASH_SLOT)).toEqual({ kind: 'single', scope: 'session-maybe' })
      const editor = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
      expect(editor).not.toBeNull()
      await waitFor(() => { expect(b.view.queryByTestId('stash-probe')).not.toBeNull() })
      const owner = owners.at(-1)!
      expect(owner).toMatchObject({ empty: true, offline: false, preview: false })
      expect(owner.actions).toBe(actions)
      expect(owner.getEditor?.()).toBe(editor)

      act(() => { b.shell.setDraft('hello stash') })
      await waitFor(() => { expect(owners.at(-1)?.empty).toBe(false) })
      expect(owners.at(-1)?.preview).toBe(false)
      expect(owners.at(-1)?.offline).toBe(false)
      expect(owners.at(-1)?.actions).toBe(actions)
    } finally {
      await b.runtime.dispose()
    }
  })

  it('replaces the slot occupant on unregister and re-register without remounting the editor', async () => {
    const b = await bench()
    try {
      const editor = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
      expect(editor).not.toBeNull()
      const First = () => <div data-testid="stash-first" />
      const Second = () => <div data-testid="stash-second" />
      const disposeFirst = b.runtime.slots.register({ name: STASH_SLOT } as never, First as never)
      try {
        await waitFor(() => { expect(b.view.queryByTestId('stash-first')).not.toBeNull() })
        expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)
      } finally {
        disposeFirst()
      }
      await waitFor(() => { expect(b.view.queryByTestId('stash-first')).toBeNull() })
      const disposeSecond = b.runtime.slots.register({ name: STASH_SLOT } as never, Second as never)
      try {
        await waitFor(() => { expect(b.view.queryByTestId('stash-second')).not.toBeNull() })
        expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)
      } finally {
        disposeSecond()
      }
    } finally {
      await b.runtime.dispose()
    }
  })

  it('updates an already-mounted editor across plugin disable and re-enable with fresh actions', async () => {
    const b = await bench()
    try {
      const editor = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
      expect(editor).not.toBeNull()
      expect(b.view.queryByTestId('stash-probe')).toBeNull()
      const owners: StashOwner[] = []
      const first = stashActionsOf(b.target)
      const pluginFirst = await mountStashPlugin(b.runtime, () => first, owners)
      await waitFor(() => { expect(b.view.queryByTestId('stash-probe')).not.toBeNull() })
      await waitFor(() => { expect(owners.at(-1)?.actions).toBe(first) })
      expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)
      act(() => { fireEvent.click(b.view.getByRole('button', { name: 'Run stash' })) })
      await waitFor(() => { expect(first.stash).toHaveBeenCalledOnce() })

      await pluginFirst.dispose()
      await waitFor(() => { expect(b.view.queryByTestId('stash-probe')).toBeNull() })
      expect(b.getStashActions(SID)()).toBeUndefined()
      act(() => { b.shell.setDraft('ordinary after disable') })
      await waitFor(() => { expect(b.shell.state.getSnapshot().draft).toBe('ordinary after disable') })
      act(() => { fireEvent.keyDown(editor!, { key: 'Enter' }) })
      await waitFor(() => { expect(b.prompt).toHaveBeenCalledOnce() })
      expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)

      const second = stashActionsOf(b.target)
      const pluginSecond = await mountStashPlugin(b.runtime, () => second, owners)
      await waitFor(() => { expect(b.view.queryByTestId('stash-probe')).not.toBeNull() })
      await waitFor(() => { expect(owners.at(-1)?.actions).toBe(second) })
      expect(b.view.container.querySelector('[data-composer-input]')).toBe(editor)
      act(() => { fireEvent.click(b.view.getByRole('button', { name: 'Run stash' })) })
      await waitFor(() => { expect(second.stash).toHaveBeenCalledOnce() })
      expect(first.stash).toHaveBeenCalledOnce()
      await pluginSecond.dispose()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('renders the Hero pending preview with preview=true, keeps the history button, and removes Core placeholders', async () => {
    const b = await benchHero(true)
    try {
      expect(b.runtime.slots.spec(HERO_STASH_SLOT)).toEqual({ kind: 'single', scope: 'session-maybe' })
      expect(b.runtime.slots.spec(STASH_SLOT)).toEqual({ kind: 'single', scope: 'session-maybe' })
      const probe = b.view.getByTestId('opening-probe')
      expect(probe.querySelectorAll('[data-testid="stash-probe"]')).toHaveLength(1)
      // The Hero preview is its own slot: the resident composer entry stays out of it.
      expect(b.inputOwners).toHaveLength(0)
      const buttons = Array.from(probe.querySelectorAll('button'))
      expect(buttons).toHaveLength(1)
      expect(buttons[0]?.hasAttribute('disabled')).toBe(true)
      expect(buttons[0]?.getAttribute('aria-hidden')).toBe('true')
      const owner = b.owners.at(-1)!
      expect(owner).toMatchObject({ empty: false, offline: false, preview: true })
      expect(owner.actions).toBeUndefined()
      if (owner.getEditor !== undefined) expect(owner.getEditor()).toBeNull()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('renders only the Core history button in the Hero pending layout without a registered stash entry', async () => {
    const b = await benchHero(false)
    try {
      expect(b.runtime.slots.spec(HERO_STASH_SLOT)).toEqual({ kind: 'single', scope: 'session-maybe' })
      const probe = b.view.getByTestId('opening-probe')
      const buttons = Array.from(probe.querySelectorAll('button'))
      expect(buttons).toHaveLength(1)
      expect(buttons[0]?.hasAttribute('disabled')).toBe(true)
      expect(buttons[0]?.getAttribute('aria-hidden')).toBe('true')
      expect(probe.querySelector('[data-testid="stash-probe"]')).toBeNull()
      expect(probe.textContent).not.toContain('Stash')
    } finally {
      await b.runtime.dispose()
    }
  })
})
