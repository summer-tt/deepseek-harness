// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import { installKeyboard } from '../src/client/dom.ts'
import ShortcutsService from '../src/client/index.ts'
import { ShortcutRegistry } from '../src/client/registry.ts'
import type { ScopedShortcutCommand, ShortcutCommand, ShortcutContext, ShortcutGesture } from '../src/client/types.ts'
import type { ShortcutCommandId } from '../src/protocol.ts'

const ctrlD = { code: 'KeyD', modifiers: ['control'] } as const
const key: ShortcutGesture = { code: 'KeyD', control: true, meta: false, alt: false, shift: false,
  repeat: false, composing: false, defaultPrevented: false }
const pass = () => ({ status: 'pass' } as const)
const command = (name: string, resolve: ShortcutCommand['resolve'] = pass): Omit<ShortcutCommand, 'unmodified'> => ({
  id: name as ShortcutCommandId, label: () => name, aliases: [], defaults: { 'desktop:macos': ctrlD },
  dispatch: 'local', regions: ['editable', 'page'], modals: [], resolve,
})
const scoped = (scope: string, resolve: ShortcutCommand['resolve'] = pass): ScopedShortcutCommand => ({
  ...command(`${scope}.cycle`, resolve), dispatch: 'local', scope, scopeLabel: () => 'Picker',
})
let dispose: (() => void) | undefined
afterEach(() => { dispose?.(); document.body.replaceChildren(); localStorage.clear() })

function menu(native = true) {
  const registry = new ShortcutRegistry('desktop', 'macos')
  dispose = installKeyboard(window, registry, undefined, native)
  const parent = document.createElement('div')
  parent.dataset.shortcutScope = 'outer.menu'
  const panel = document.createElement('div')
  panel.dataset.shortcutScope = 'picker.menu'
  const input = document.createElement('input')
  const button = document.createElement('button')
  panel.append(input, button)
  parent.append(panel)
  document.body.append(parent)
  input.focus()
  return { registry, input, button, panel }
}
function press(target: Element, overrides: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ctrlKey: true,
    code: 'KeyD', key: 'd', ...overrides })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

it.each([true, false])('dispatches from the focused owner outward exactly once (native bridge %s)', (native) => {
  const { registry, input, panel, button } = menu(native)
  const calls: string[] = []
  const record = (name: string) => () => { calls.push(name); return pass() }
  const inner = scoped('picker.menu', record('inner'))
  registry.registerScoped(inner)
  registry.register(command('test.scroll', record('page')))
  registry.registerScoped(scoped('outer.menu', record('outer')))
  input.dataset.shortcutScope = inner.scope
  expect(press(input)).toBe(false)
  expect(calls.splice(0)).toEqual(['inner', 'outer', 'page'])
  button.focus()
  expect(press(button)).toBe(false)
  expect(calls.splice(0)).toEqual(['inner', 'outer', 'page'])
  expect(press(input)).toBe(false)
  expect(calls.splice(0)).toEqual(['page'])
  document.body.append(button)
  button.focus()
  expect(panel.isConnected).toBe(true)
  expect(press(button)).toBe(false)
  expect(calls).toEqual(['page'])
})

it('prevents editing, repeat, and background scrolling on handled or blocked input, even after remount', () => {
  const { registry, input } = menu()
  const scroll = vi.fn(), cycle = vi.fn(), edit = vi.fn()
  input.addEventListener('keydown', edit)
  registry.register(command('test.scroll', () => ({ status: 'handled', run: scroll })))
  const action = scoped('picker.menu', () => ({ status: 'handled', run: cycle }))
  const off = registry.registerScoped(action)
  expect(press(input, { ctrlKey: false, metaKey: true })).toBe(false)
  edit.mockClear()
  expect(press(input)).toBe(true)
  expect(press(input, { repeat: true })).toBe(true)
  expect(cycle).toHaveBeenCalledOnce()
  off()
  const release = registry.registerScoped(action)
  off()
  expect(press(input)).toBe(true)
  expect(cycle).toHaveBeenCalledTimes(2)
  release()
  registry.registerScoped(scoped('picker.menu', () => ({ status: 'blocked', reason: 'loading' })))
  expect(press(input)).toBe(true)
  expect(scroll).not.toHaveBeenCalled()
  expect(edit).not.toHaveBeenCalled()
  document.body.append(input)
  input.focus()
  expect(press(input)).toBe(true)
  expect(scroll).toHaveBeenCalledOnce()
})

it('rejects stale focus, native delivery, embedded frames, terminals, dialogs and IME', () => {
  const { registry, input, panel } = menu()
  const resolve = vi.fn(pass)
  const action = scoped('picker.menu', resolve)
  registry.registerScoped(action)
  const context: ShortcutContext = { region: 'editable', target: input, modal: null }
  registry.invoke(action.id, context)
  registry.dispatch(key, context, vi.fn(), 'native')
  for (const source of ['iframe', 'webview', 'menu'] as const) registry.dispatch(key, { ...context, source }, vi.fn())
  panel.className = 'xterm'
  expect(press(input)).toBe(false)
  panel.className = ''
  panel.dataset.menuPopup = ''
  expect(press(input)).toBe(false)
  delete panel.dataset.menuPopup
  expect(press(input, { isComposing: true })).toBe(false)
  input.blur()
  expect(press(input)).toBe(false)
  panel.remove()
  registry.dispatch(key, context, vi.fn())
  expect(resolve).not.toHaveBeenCalled()
})

it('ignores extra scope fields on legacy registration and preserves fixed and native reservations', () => {
  const { registry, input } = menu()
  const legacy = scoped('legacy.menu')
  registry.register(legacy)
  expect(registry.definitions()[0]).not.toHaveProperty('scope')
  expect(() => registry.register(scoped('another.menu'))).toThrow(/Conflicting/)
  const resolve = vi.fn(pass)
  const action = scoped('picker.menu', resolve)
  registry.registerScoped(action)
  expect(registry.definitions()[1]).toEqual({ id: action.id, defaults: action.defaults, dispatch: 'local', scope: action.scope })
  expect(() => registry.registerScoped(action)).toThrow(/Duplicate/)
  expect(() => registry.registerScoped({ ...action, id: 'other.command' as ShortcutCommandId })).toThrow(/Conflicting/)
  expect(() => registry.registerScoped(scoped('bad scope'))).toThrow(/Invalid/)
  registry.registerFixed({ id: 'fixed.key' as ShortcutCommandId, keys: ['D'], bindings: [ctrlD], label: () => 'Fixed', group: 'menus' })
  expect(press(input)).toBe(false)
  expect(resolve).not.toHaveBeenCalled()
  const other = new ShortcutRegistry('desktop', 'macos')
  other.registerScoped(action)
  expect(() => other.register({ ...command('test.native'), dispatch: 'native' })).toThrow(/Conflicting/)
})

it('publishes localized scope metadata and describes only actual conflicts after Web rebinding', async () => {
  const ctx = new Context()
  ctx.provide('locale', new LocaleRuntime(ctx))
  try {
    const service = new ShortcutsService(ctx, syncedConfig({}))
    expect(service.scopedVersion).toBe(1)
    const action = scoped('picker.menu')
    const off = service.registerScoped(action)
    await vi.waitFor(() => { expect(service.config.getSnapshot().status).toBe('ready') })
    const row = () => service.catalog.getSnapshot()[0]
    expect(row()).toMatchObject({ scope: 'picker.menu', scopeLabel: 'Picker', binding: null })
    const binding = { code: 'KeyD', modifiers: ['primary', 'alt'] } as const
    const result = await service.edit({ type: 'set', id: action.id, binding }, service.config.getSnapshot().revision)
    expect(result.status).toBe('saved')
    expect(service.describeBinding(binding, { dispatch: 'local' }).conflicts).toEqual([])
    expect(service.describeBinding(binding, action).conflicts).toEqual([action.id])
    expect(service.describeBinding(binding).conflicts).toEqual([action.id])
    off()
    expect(service.catalog.getSnapshot()).toEqual([])
  } finally { await ctx.fiber.dispose() }
})
