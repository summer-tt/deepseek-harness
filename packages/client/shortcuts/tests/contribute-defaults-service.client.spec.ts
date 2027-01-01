// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import ShortcutsService from '../src/client/index.ts'
import { SHORTCUT_STORAGE_KEY } from '../src/client/storage.ts'
import { initialShortcutConfig, normalizeBinding, parseShortcutDefinitions, resolveShortcutDefault } from '../src/protocol.ts'
import type { DesktopKeyboardApi, DesktopShortcutsApi, NormalizedBinding, ShortcutBinding, ShortcutCommandId,
  ShortcutConfigSnapshot, ShortcutDefinition, ShortcutEdit, ShortcutPlatform, ShortcutModifier } from '../src/protocol.ts'
import type { ScopedShortcutCommand, ShortcutCommand } from '../src/client/types.ts'

const id = (value: string): ShortcutCommandId => value as ShortcutCommandId
const targetId = id('demo.target')
const otherId = id('demo.other')
const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  delete document.documentElement.dataset.platform
  Reflect.deleteProperty(window, 'dshDesktop')
  localStorage.clear()
  vi.restoreAllMocks()
})
const snapshot = (sequence: number): ShortcutConfigSnapshot => ({ ...initialShortcutConfig(), sequence, status: 'ready' })

const desktop = () => {
  document.documentElement.dataset.platform = 'darwin'
  const api = { get: vi.fn<DesktopShortcutsApi['get']>().mockResolvedValue(snapshot(1)),
    edit: vi.fn<DesktopShortcutsApi['edit']>().mockResolvedValue({ status: 'saved', snapshot: snapshot(3) }),
    recording: vi.fn<DesktopShortcutsApi['recording']>().mockResolvedValue(),
    subscribe: vi.fn<DesktopShortcutsApi['subscribe']>(() => () => {}) }
  const keyboard = { closeWindow: vi.fn<DesktopKeyboardApi['closeWindow']>().mockResolvedValue(),
    subscribe: vi.fn<DesktopKeyboardApi['subscribe']>(() => () => {}) }
  Object.defineProperty(window, 'dshDesktop', { configurable: true, value: { shortcuts: api, keyboard } })
  return { api }
}

async function readyService(): Promise<ShortcutsService> {
  const ctx = new Context()
  ctx.provide('locale', new LocaleRuntime(ctx))
  disposers.push(async () => { await ctx.fiber.dispose() })
  const service = new ShortcutsService(ctx, syncedConfig({}))
  await vi.waitFor(() => { expect(service.config.getSnapshot().status).toBe('ready') })
  return service
}

const bind = (code: string, modifiers: ShortcutModifier[] = ['primary']): ShortcutBinding => ({ code, modifiers })

const withBinding = (binding: ShortcutBinding): ShortcutCommand['defaults'] => ({ 'desktop:macos': binding,
  'desktop:windows': binding, 'desktop:linux': binding, 'web:macos': binding, 'web:windows': binding, 'web:linux': binding })

const command = (name: string, defaults: ShortcutCommand['defaults'], run: () => void): ShortcutCommand =>
  ({ id: id(name), label: () => name, aliases: [], defaults, regions: ['page', 'editable'], modals: [],
    resolve: () => ({ status: 'handled', run }) })

const contribute = (service: ShortcutsService, commandId: ShortcutCommandId,
  defaults: ShortcutCommand['defaults']): () => void => {
  expect(typeof service.contributeDefaults).toBe('function')
  return service.contributeDefaults(commandId, defaults)
}
const contributeRaw = (service: ShortcutsService, defaults: unknown): () => void => {
  expect(typeof service.contributeDefaults).toBe('function')
  return service.contributeDefaults(targetId, defaults as ShortcutCommand['defaults'])
}

function lastDefinitions(f: ReturnType<typeof desktop>): readonly ShortcutDefinition[] {
  const call = f.api.get.mock.lastCall
  if (call === undefined) throw new Error('Missing Desktop get call')
  return call[0]
}

function definitionById(definitions: readonly ShortcutDefinition[], commandId: ShortcutCommandId): ShortcutDefinition {
  const definition = definitions.find(row => row.id === commandId)
  if (definition === undefined) throw new Error(`Missing definition for ${commandId}`)
  return definition
}

const bindingOf = (definition: ShortcutDefinition, runtime: 'desktop' | 'web',
  platform: ShortcutPlatform): NormalizedBinding | undefined => {
  const candidate = resolveShortcutDefault(definition, runtime, platform)
  return candidate === undefined ? undefined : normalizeBinding(candidate, platform)
}

const expectRow = (service: ShortcutsService, expected: { modified?: boolean; binding: NormalizedBinding | null },
  commandId = targetId): void => {
  expect(service.catalog.getSnapshot().find(row => row.id === commandId)).toMatchObject(expected)
}

const storedDocument = (): unknown => JSON.parse(localStorage.getItem(SHORTCUT_STORAGE_KEY)!)

const press = (binding: ShortcutBinding, platform: ShortcutPlatform): KeyboardEvent => {
  const { code, modifiers } = normalizeBinding(binding, platform)
  const active = new Set(modifiers)
  const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code
  const event = new KeyboardEvent('keydown', { code, key, bubbles: true, cancelable: true,
    ctrlKey: active.has('control'), altKey: active.has('alt'), shiftKey: active.has('shift'), metaKey: active.has('meta') })
  document.body.dispatchEvent(event)
  return event
}
const expectPress = (service: ShortcutsService, binding: ShortcutBinding, handled: boolean): void => {
  expect(press(binding, service.platform).defaultPrevented).toBe(handled)
}

it('syncs contributed definitions through the existing Desktop adapter and reverts on disposal', async () => {
  const f = desktop()
  const service = await readyService()
  service.register(command('demo.target', { 'desktop:macos': bind('KeyT'), 'desktop:linux': bind('KeyL') }, vi.fn()))
  const originalDefinitions = lastDefinitions(f)
  expect(parseShortcutDefinitions(originalDefinitions)).toHaveLength(1)
  const originalTarget = definitionById(originalDefinitions, targetId)
  expect(bindingOf(originalTarget, 'desktop', 'macos')).toEqual(normalizeBinding(bind('KeyT'), 'macos'))
  expect(bindingOf(originalTarget, 'desktop', 'windows')).toBeUndefined()
  expect(bindingOf(originalTarget, 'desktop', 'linux')).toEqual(normalizeBinding(bind('KeyL'), 'linux'))

  const off = contribute(service, targetId, { 'desktop:macos': bind('KeyJ'), 'desktop:windows': bind('KeyJ') })
  const contributedDefinitions = lastDefinitions(f)
  expect(() => parseShortcutDefinitions(contributedDefinitions)).not.toThrow()
  const contributedTarget = definitionById(contributedDefinitions, targetId)
  expect(Object.keys(contributedTarget).sort()).toEqual(['defaults', 'id'])
  expect(bindingOf(contributedTarget, 'desktop', 'macos')).toEqual(normalizeBinding(bind('KeyJ'), 'macos'))
  expect(bindingOf(contributedTarget, 'desktop', 'windows')).toEqual(normalizeBinding(bind('KeyJ'), 'windows'))
  expect(bindingOf(contributedTarget, 'desktop', 'linux')).toEqual(normalizeBinding(bind('KeyL'), 'linux'))
  expect(bindingOf(contributedTarget, 'web', 'macos')).toBeUndefined()
  expectRow(service, { binding: normalizeBinding(bind('KeyJ'), 'macos') })
  expect(f.api.edit).not.toHaveBeenCalled()

  off()
  expect(lastDefinitions(f)).toEqual(originalDefinitions)
  expectRow(service, { binding: normalizeBinding(bind('KeyT'), 'macos') })
  const offMissing = contribute(service, id('demo.missing'), { 'desktop:macos': bind('KeyJ') })
  expect(lastDefinitions(f)).toEqual(originalDefinitions)
  expect(service.catalog.getSnapshot().map(row => row.id)).toEqual([targetId])
  offMissing()
  const calls = f.api.get.mock.calls.length
  expect(() => contributeRaw(service, { 'desktop:macos': 'invalid' })).toThrow()
  expect(f.api.get).toHaveBeenCalledTimes(calls)
  expect(lastDefinitions(f)).toEqual(originalDefinitions)
})

it('publishes catalog updates and dispatches real keyboard events for contributed defaults until disposal', async () => {
  const service = await readyService()
  const original = bind('KeyT', ['primary', 'alt'])
  const contributed = bind('KeyJ', ['primary', 'alt'])
  const run = vi.fn()
  service.register(command('demo.target', withBinding(original), run))
  const changed = vi.fn()
  const unsubscribe = service.catalog.subscribe(changed)
  const off = contribute(service, targetId, withBinding(contributed))
  expect(changed).toHaveBeenCalled()
  expectRow(service, { binding: normalizeBinding(contributed, service.platform) })
  expectPress(service, original, false)
  expect(run).not.toHaveBeenCalled()
  expectPress(service, contributed, true)
  expect(run).toHaveBeenCalledOnce()
  off()
  expect(changed.mock.calls.length).toBeGreaterThan(1)
  expectRow(service, { binding: normalizeBinding(original, service.platform) })
  expectPress(service, contributed, false)
  expect(run).toHaveBeenCalledOnce()
  expectPress(service, original, true)
  expect(run).toHaveBeenCalledTimes(2)
  unsubscribe()
})

it('keeps user overrides and unbindings ahead of contributions without persisting contributed defaults', async () => {
  const service = await readyService()
  const write = vi.spyOn(Storage.prototype, 'setItem')
  const profile = `${service.runtime}:${service.platform}`
  const platform = service.platform
  const normalized = (binding: ShortcutBinding): NormalizedBinding => normalizeBinding(binding, platform)
  const original = bind('KeyT', ['primary', 'alt'])
  const contributedJ = bind('KeyJ', ['primary', 'alt'])
  const overrideV = bind('KeyV', ['primary', 'alt'])
  const contributedK = bind('KeyK', ['primary', 'alt'])
  const contributedM = bind('KeyM', ['primary', 'alt'])
  const other = bind('KeyO', ['primary', 'alt'])
  const runTarget = vi.fn()
  service.register(command('demo.target', withBinding(original), runTarget))
  service.register(command('demo.other', withBinding(other), vi.fn()))
  const revision = () => service.config.getSnapshot().revision
  const edit = async (operation: ShortcutEdit): Promise<void> => {
    expect((await service.edit(operation, revision())).status).toBe('saved')
  }
  const expectState = (writes: number, modified: boolean, binding: NormalizedBinding | null): void => {
    expect(write).toHaveBeenCalledTimes(writes)
    expectRow(service, { modified, binding })
  }

  const offJ = contribute(service, targetId, withBinding(contributedJ))
  expect(service.config.getSnapshot().document).toEqual({ schemaVersion: 1, profiles: {} })
  expectState(0, false, normalized(contributedJ))
  expect(localStorage.getItem(SHORTCUT_STORAGE_KEY)).toBeNull()
  await edit({ type: 'set', id: targetId, binding: overrideV })
  expectState(1, true, normalized(overrideV))
  expect(storedDocument()).toEqual({ schemaVersion: 1, profiles: { [profile]: { [targetId]: overrideV } } })
  expectPress(service, overrideV, true)
  expectPress(service, contributedJ, false)
  expect(runTarget).toHaveBeenCalledOnce()

  offJ()
  const offK = contribute(service, targetId, withBinding(contributedK))
  expectState(1, true, normalized(overrideV))
  expectPress(service, overrideV, true)
  expectPress(service, contributedK, false)
  expect(runTarget).toHaveBeenCalledTimes(2)
  await edit({ type: 'reset', id: targetId })
  expectState(2, false, normalized(contributedK))
  expect(storedDocument()).toEqual({ schemaVersion: 1, profiles: { [profile]: {} } })
  expectPress(service, contributedK, true)
  expect(runTarget).toHaveBeenCalledTimes(3)

  await edit({ type: 'set', id: targetId, binding: null })
  expectState(3, true, null)
  expectPress(service, contributedK, false)
  expect(runTarget).toHaveBeenCalledTimes(3)
  offK()
  expectState(3, true, null)
  const offM = contribute(service, targetId, withBinding(contributedM))
  expectState(3, true, null)
  await edit({ type: 'reset', id: targetId })
  expectState(4, false, normalized(contributedM))

  const writesBeforeConflict = write.mock.calls.length
  const storedBeforeConflict = localStorage.getItem(SHORTCUT_STORAGE_KEY)
  const otherConflict = await service.edit({ type: 'set', id: otherId, binding: contributedM }, revision())
  expect(otherConflict).toMatchObject({ status: 'conflict', conflicts: [targetId] })
  const targetConflict = await service.edit({ type: 'set', id: targetId, binding: other }, revision())
  expect(targetConflict).toMatchObject({ status: 'conflict', conflicts: [otherId] })
  expect(write).toHaveBeenCalledTimes(writesBeforeConflict)
  expect(localStorage.getItem(SHORTCUT_STORAGE_KEY)).toBe(storedBeforeConflict)
  offM()
  expectState(writesBeforeConflict, false, normalized(original))
})

it('does not resend Desktop definitions for repeated or stale contribution disposers', async () => {
  const f = desktop()
  const service = await readyService()
  service.register(command('demo.target', { 'desktop:macos': bind('KeyT') }, vi.fn()))
  const getCalls = () => f.api.get.mock.calls.length
  const off = contribute(service, targetId, { 'desktop:macos': bind('KeyJ') })
  off()
  const callsAfterFirstDispose = getCalls()
  off()
  expect(getCalls()).toBe(callsAfterFirstDispose)

  const first = contribute(service, targetId, { 'desktop:macos': bind('KeyK') })
  first()
  const second = contribute(service, targetId, { 'desktop:macos': bind('KeyW') })
  const callsBeforeStaleDisposer = getCalls()
  first()
  expect(getCalls()).toBe(callsBeforeStaleDisposer)
  expectRow(service, { binding: normalizeBinding(bind('KeyW'), 'macos') })
  second()
  const callsAfterSecondDispose = getCalls()
  second()
  expect(getCalls()).toBe(callsAfterSecondDispose)
})

it('does not resend Desktop definitions for dormant or empty contributions', async () => {
  const f = desktop()
  const service = await readyService()
  const fixedId = id('demo.fixed')
  const scopedId = id('demo.scoped')
  const scoped: ScopedShortcutCommand = {
    id: scopedId, label: () => 'Scoped', aliases: [], defaults: { 'desktop:macos': bind('KeyD') },
    dispatch: 'local', regions: ['page'], modals: [], scope: 'demo.menu', scopeLabel: () => 'Menu',
    resolve: () => ({ status: 'pass' }),
  }
  service.register(command('demo.target', { 'desktop:macos': bind('KeyT') }, vi.fn()))
  service.registerFixed({ id: fixedId, label: () => 'Fixed', keys: ['U'], bindings: [bind('KeyU')], group: 'menus' })
  service.registerScoped(scoped)
  const getCalls = () => f.api.get.mock.calls.length
  const cases: readonly [ShortcutCommandId, ShortcutCommand['defaults']][] = [
    [id('demo.missing'), { 'desktop:macos': bind('KeyJ') }],
    [fixedId, { 'desktop:macos': bind('KeyJ') }],
    [scopedId, { 'desktop:macos': bind('KeyJ') }],
    [targetId, {}],
  ]
  for (const [commandId, defaults] of cases) {
    const before = getCalls()
    const off = contribute(service, commandId, defaults)
    expect(getCalls()).toBe(before)
    off()
    expect(getCalls()).toBe(before)
  }
})
