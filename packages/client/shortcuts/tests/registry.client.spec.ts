import { describe, expect, it, vi } from 'vitest'
import { bindingKey, initialShortcutConfig, normalizeBinding, parseShortcutDefinitions, presentBinding } from '../src/protocol.ts'
import type { ShortcutCommandId, ShortcutConfigSnapshot } from '../src/protocol.ts'
import { ShortcutRegistry } from '../src/client/registry.ts'
import { isWebBindingAllowed } from '../src/binding.ts'

it.each(['macos', 'windows'] as const)('admits the existing single-modifier Web keys on %s', (platform) => {
  const primary = platform === 'macos' ? 'meta' : 'control'
  for (const code of ['Comma', 'Backslash']) {
    expect(isWebBindingAllowed({ code, modifiers: [primary] }, platform)).toBe(true)
    expect(isWebBindingAllowed({ code, modifiers: ['alt'] }, platform)).toBe(false)
  }
  expect(isWebBindingAllowed({ code: 'Backquote', modifiers: ['control'] }, platform)).toBe(true)
})
import type { ShortcutCommand, ShortcutGesture } from '../src/client/types.ts'

const context = { region: 'page', modal: null, target: null } as const
it('admits modified Web combinations and refuses two-key chords', () => {
  expect(isWebBindingAllowed({ code: 'KeyB', modifiers: ['control', 'alt', 'shift'] }, 'windows')).toBe(true)
  expect(isWebBindingAllowed({ code: 'KeyB', secondCode: 'KeyJ', modifiers: [] }, 'macos')).toBe(false)
})

it.each(['macos', 'windows', 'linux'] as const)('dispatches distinct Alt shortcuts on Web and Desktop on %s', (platform) => {
  expect(isWebBindingAllowed({ code: 'KeyL', modifiers: ['alt', 'shift'] }, platform)).toBe(false)
  expect(isWebBindingAllowed({ code: 'KeyR', modifiers: ['alt', 'shift'] }, platform)).toBe(false)
  const keys = [['side', 'KeyS', false], ['ledger', 'KeyL', false], ['recent', 'KeyR', false], ['legacy', 'KeyS', true]] as const
  for (const runtime of ['web', 'desktop'] as const) {
    const registry = new ShortcutRegistry(runtime, platform)
    const run = vi.fn()
    for (const [name, code, shift] of keys) {
      const modifiers = shift ? ['alt', 'shift'] as const : ['alt'] as const
      registry.register(command({ id: `test.${name}` as ShortcutCommandId,
        defaults: { [`${runtime}:${platform}`]: { code, modifiers } },
        resolve: () => ({ status: 'handled', run: () => run(name) }) }))
    }
    for (const [, code, shift] of keys) {
      const press = { ...gesture, meta: false, alt: true, code, shift }
      registry.dispatch(press, context, vi.fn())
      registry.dispatch({ ...press, repeat: true }, context, vi.fn())
      registry.dispatch({ ...press, composing: true }, context, vi.fn())
    }
    expect(run.mock.calls).toEqual([['side'], ['ledger'], ['recent'], ['legacy']])
  }
})

it('leaves Linux terminal control-W and control-R with the terminal while dispatching other bindings', () => {
  for (const [code, modifiers, status] of [
    ['KeyW', ['control'], 'pass'], ['KeyR', ['control'], 'pass'], ['KeyB', ['control'], 'handled'],
    ['KeyB', ['alt'], 'handled'],
    ['KeyB', ['control', 'alt'], 'handled'], ['KeyB', ['control', 'shift'], 'handled'],
  ] as const) {
    const registry = new ShortcutRegistry('desktop', 'linux')
    const run = vi.fn(), consume = vi.fn()
    registry.register(command({ defaults: { 'desktop:linux': { code, modifiers } }, regions: ['terminal'],
      resolve: () => ({ status: 'handled', run }) }))
    expect(registry.dispatch({ ...gesture, code, control: modifiers.some(value => value === 'control'),
      meta: false, alt: modifiers.some(value => value === 'alt'),
      shift: modifiers.some(value => value === 'shift') }, { ...context, region: 'terminal' }, consume).status).toBe(status)
    expect(run).toHaveBeenCalledTimes(status === 'handled' ? 1 : 0)
    expect(consume).toHaveBeenCalledTimes(status === 'handled' ? 1 : 0)
  }
})

it('dispatches a Windows Web terminal binding with Control, Meta, and Shift', () => {
  const registry = new ShortcutRegistry('web', 'windows')
  const run = vi.fn(), consume = vi.fn()
  registry.register(command({ defaults: { 'web:windows': { code: 'KeyB', modifiers: ['control', 'meta', 'shift'] } },
    regions: ['terminal'], resolve: () => ({ status: 'handled', run }) }))
  expect(registry.dispatch({ ...gesture, control: true, shift: true }, { ...context, region: 'terminal' }, consume).status).toBe('handled')
  expect(run).toHaveBeenCalledOnce()
  expect(consume).toHaveBeenCalledOnce()
})

it.each(['pass', 'blocked'] as const)('does not execute a menu command whose owner returns %s', (status) => {
  const registry = new ShortcutRegistry('desktop', 'macos')
  const resolve = vi.fn<ShortcutCommand['resolve']>(() => status === 'pass' ? { status } : { status, reason: 'unavailable' })
  registry.register(command({ resolve }))
  registry.invoke('test.toggle' as ShortcutCommandId, context)
  expect(resolve).toHaveBeenCalledWith({ ...context, source: 'menu' })
})
const gesture: ShortcutGesture = { code: 'KeyB', control: false, alt: false, shift: false, meta: true,
  repeat: false, composing: false, defaultPrevented: false }
function command(overrides: Partial<ShortcutCommand> = {}): ShortcutCommand {
  return { id: 'test.toggle' as ShortcutCommandId, label: () => 'Toggle', aliases: ['toggle'],
    defaults: {
      'desktop:macos': { code: 'KeyB', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyB', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyB', modifiers: ['primary'] },
    }, regions: ['page', 'editable'], modals: [],
    resolve: () => ({ status: 'handled', run: () => {} }), ...overrides }
}

describe('physical key registry', () => {
  it('normalizes primary/control together on Windows and presents platform-specific keys', () => {
    const binding = { code: 'KeyB', modifiers: ['primary', 'control', 'shift'] as const }
    expect(bindingKey(normalizeBinding(binding, 'windows'))).toBe('control+shift+KeyB')
    expect(presentBinding(normalizeBinding(binding, 'macos'), 'macos')).toEqual({ keys: ['⌃', '⇧', '⌘', 'B'], aria: 'Control+Shift+Meta+B' })
    expect(presentBinding(normalizeBinding({ code: 'Slash', modifiers: ['primary'] }, 'windows'), 'windows'))
      .toEqual({ keys: ['Ctrl', '+', '/'], aria: 'Control+/' })
    expect(presentBinding(null, 'linux')).toEqual({ keys: [], aria: undefined })
    expect(() => normalizeBinding({ code: 'Unidentified', modifiers: [] }, 'macos')).toThrow('Unsupported')
  })

  it('rejects duplicate ids, cross-platform default conflicts, and unverified Web combinations atomically', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    const off = registry.register(command())
    expect(() => registry.register(command())).toThrow('Duplicate')
    expect(() => registry.register(command({ id: 'other.toggle' as ShortcutCommandId,
      defaults: {
        'desktop:macos': { code: 'KeyB', modifiers: ['control'] },
        'desktop:windows': { code: 'KeyB', modifiers: ['control'] },
        'desktop:linux': { code: 'KeyB', modifiers: ['control'] },
      } }))).toThrow('windows')
    expect(() => registry.register(command({ id: 'web.new' as ShortcutCommandId,
      defaults: {
        'web:macos': { code: 'KeyN', modifiers: ['primary'] },
        'web:windows': { code: 'KeyN', modifiers: ['primary'] },
        'web:linux': { code: 'KeyN', modifiers: ['primary'] },
      } }))).toThrow('Unsupported Web')
    expect(() => registry.register(command({ id: 'system.copy' as ShortcutCommandId,
      defaults: {
        'desktop:macos': { code: 'KeyC', modifiers: ['primary'] },
        'desktop:windows': { code: 'KeyC', modifiers: ['primary'] },
        'desktop:linux': { code: 'KeyC', modifiers: ['primary'] },
      } }))).toThrow('Reserved')
    expect(registry.catalog.getSnapshot()).toHaveLength(1)
    const changed = vi.fn()
    registry.catalog.subscribe(changed)
    off(); off()
    expect(changed).toHaveBeenCalledOnce()
    expect(registry.catalog.getSnapshot()).toEqual([])
    expect(registry.dispatch(gesture, context, vi.fn())).toEqual({ status: 'pass' })
  })

  it('consumes before executing, ignores repeats, and matches every modifier exactly', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    const consumed = vi.fn()
    const run = vi.fn(() => { expect(consumed).toHaveBeenCalled() })
    registry.register(command({ resolve: () => ({ status: 'handled', run }) }))
    expect(registry.dispatch(gesture, context, consumed).status).toBe('handled')
    expect(registry.dispatch({ ...gesture, repeat: true }, context, consumed).status).toBe('handled')
    expect(run).toHaveBeenCalledOnce()
    expect(consumed).toHaveBeenCalledTimes(2)
    const passed = [{ shift: true }, { alt: true }, { control: true }, { meta: false }, { composing: true }, { defaultPrevented: true }]
    for (const extra of passed) {
      expect(registry.dispatch({ ...gesture, ...extra }, context, consumed).status).toBe('pass')
    }
    expect(consumed).toHaveBeenCalledTimes(2)
  })

  it('prioritizes desktop bindings in terminals and modals while retaining owner refusal reasons', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    const consumed = vi.fn()
    const resolve = vi.fn<ShortcutCommand['resolve']>(() => ({ status: 'blocked', reason: 'No target' }))
    registry.register(command({ resolve }))
    expect(registry.dispatch(gesture, { ...context, modal: 'settings' }, consumed)).toMatchObject({ status: 'blocked', reason: 'No target' })
    expect(resolve).toHaveBeenCalledOnce()
    expect(registry.dispatch(gesture, { region: 'terminal', modal: null, target: null }, consumed).status).toBe('blocked')
    expect(registry.dispatch(gesture, context, consumed)).toMatchObject({ status: 'blocked', reason: 'No target' })
    resolve.mockReturnValue({ status: 'pass' })
    expect(registry.dispatch(gesture, context, consumed).status).toBe('pass')
    expect(consumed).toHaveBeenCalledTimes(3)
  })

  it('publishes stable effective rows with Windows Web three-key defaults', () => {
    const registry = new ShortcutRegistry('web', 'windows')
    let label = 'Settings'
    registry.register(command({ label: () => label, defaults: { 'web:windows': { code: 'KeyB', modifiers: ['primary', 'alt'] } } }))
    const first = registry.catalog.getSnapshot()
    expect(registry.catalog.getSnapshot()).toBe(first)
    expect(first[0]?.keys).toEqual(['Ctrl', '+', 'Alt', '+', 'B'])
    label = '设置'
    registry.refreshLabels()
    expect(registry.catalog.getSnapshot()[0]?.label).toBe('设置')
    expect(registry.dispatch({ ...gesture, control: true, meta: false }, context, vi.fn()).status).toBe('pass')
  })
})

it.each(['Space', 'Escape', 'ArrowUp'])('uses standard ARIA names for %s', (code) => {
  expect(presentBinding(normalizeBinding({ code, modifiers: [] }, 'windows'), 'windows').aria).toBe(code)
})


it('keeps commands disabled during startup and publishes config/catalog together before dispatch changes', () => {
  const config = initialShortcutConfig()
  const registry = new ShortcutRegistry('desktop', 'macos', config)
  const run = vi.fn()
  registry.register(command({ resolve: () => ({ status: 'handled', run }) }))
  expect(registry.dispatch(gesture, context, vi.fn()).status).toBe('pass')
  const snapshot = { ...config, status: 'ready' as const, document: { schemaVersion: 1 as const,
    profiles: { 'desktop:macos': { 'test.toggle': { code: 'KeyJ', modifiers: ['primary'] as const } } } } }
  registry.catalog.subscribe(() => {
    expect(registry.config.getSnapshot()).toBe(snapshot)
    expect(registry.catalog.getSnapshot()[0]?.keys).toEqual(['⌘', 'J'])
  })
  registry.configure(snapshot)
  expect(registry.dispatch(gesture, context, vi.fn()).status).toBe('pass')
  expect(registry.dispatch({ ...gesture, code: 'KeyJ' }, context, vi.fn()).status).toBe('handled')
  expect(run).toHaveBeenCalledOnce()
})

it('blocks conflicting dormant overrides when their plugins return, then releases every row on unload', () => {
  const registry = new ShortcutRegistry('desktop', 'macos')
  registry.configure({ ...initialShortcutConfig(), status: 'ready', document: { schemaVersion: 1,
    profiles: { 'desktop:macos': { 'test.toggle': { code: 'KeyJ', modifiers: ['primary'] }, 'other.toggle': { code: 'KeyJ', modifiers: ['primary'] } } } } })
  const run = vi.fn()
  const off = registry.register(command({ resolve: () => ({ status: 'handled', run }) }))
  expect(registry.dispatch({ ...gesture, code: 'KeyJ' }, context, vi.fn()).status).toBe('handled')
  const other = registry.register(command({ id: 'other.toggle' as ShortcutCommandId, defaults: {}, resolve: () => ({ status: 'handled', run }) }))
  const consumed = vi.fn()
  expect(registry.dispatch({ ...gesture, code: 'KeyJ' }, context, consumed).status).toBe('blocked')
  expect(consumed).toHaveBeenCalledOnce()
  expect(run).toHaveBeenCalledOnce()
  other(); off()
  expect(registry.catalog.getSnapshot()).toEqual([])
  expect(registry.dispatch({ ...gesture, code: 'KeyJ' }, context, vi.fn()).status).toBe('pass')
})

it.each(['macos', 'windows'] as const)('keeps %s priority identical before saving, after saving the same default, and after resetting', (platform) => {
  const registry = new ShortcutRegistry('desktop', platform)
  const run = vi.fn()
  registry.register(command({ regions: ['page'], modals: [], resolve: () => ({ status: 'handled', run }) }))
  for (const [index, modified] of [false, true, false].entries()) {
    registry.configure({ ...registry.config.getSnapshot(), revision: `revision-${index}` as never,
      document: { schemaVersion: 2, profiles: modified ? {
        [`desktop:${platform}`]: { 'test.toggle': { code: 'KeyB', modifiers: ['primary'] } },
      } : {} } })
    expect(registry.catalog.getSnapshot()[0]?.modified).toBe(modified)
    const input = { ...gesture, meta: platform === 'macos', control: platform === 'windows' }
    for (const region of ['page', 'editable', 'terminal'] as const) {
      for (const modal of [null, 'settings']) {
        expect(registry.dispatch(input, { region, modal, target: null }, vi.fn()).status).toBe('handled')
      }
    }
  }
  expect(run).toHaveBeenCalledTimes(18)
})

describe('fallback key hints', () => {
  const stopId = 'response.stop' as ShortcutCommandId
  const unboundId = 'test.unbound' as ShortcutCommandId
  const boundId = 'test.bound' as ShortcutCommandId
  const scopedId = 'picker.cycle' as ShortcutCommandId
  const fixedId = 'fixed.dismiss' as ShortcutCommandId
  const fallback = (overrides: Partial<ShortcutCommand> = {}): ShortcutCommand => command({
    id: stopId, label: () => 'Stop reply', aliases: ['stop response'], defaults: {}, dispatch: 'local',
    regions: ['page', 'editable'], fallbackKeys: ['Esc', 'Esc'], ...overrides,
  })
  const row = (registry: ShortcutRegistry, id: ShortcutCommandId = stopId) =>
    registry.catalog.getSnapshot().find(entry => entry.id === id)
  const ready = (document: ShortcutConfigSnapshot['document'] = { schemaVersion: 1, profiles: {} }) =>
    ({ ...initialShortcutConfig(), status: 'ready' as const, document })

  it('shows fallback keys only on an unmodified unbound row without reserving or dispatching them', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    registry.register(fallback())
    registry.register(command({ id: unboundId, label: () => 'Unbound', defaults: {} }))
    registry.register(command({ id: boundId, label: () => 'Bound',
      defaults: { 'desktop:macos': { code: 'KeyB', modifiers: ['primary'] } }, fallbackKeys: ['Esc', 'Esc'] }))
    registry.registerScoped({ id: scopedId, label: () => 'Cycle picker', aliases: [], defaults: {}, dispatch: 'local',
      fallbackKeys: ['Esc', 'Esc'], regions: ['page', 'editable'], modals: [],
      scope: 'picker.menu', scopeLabel: () => 'Picker', resolve: () => ({ status: 'handled', run() {} }) })
    registry.registerFixed({ id: fixedId, label: () => 'Dismiss', keys: ['Esc'],
      bindings: [{ code: 'Escape', modifiers: [] }], group: 'menus' })
    expect(row(registry)).toMatchObject({ binding: null, modified: false, keys: ['Esc', 'Esc'],
      aria: undefined, conflicts: [], issue: null })
    expect(row(registry, unboundId)).toMatchObject({ binding: null, modified: false, keys: [], aria: undefined })
    expect(row(registry, boundId)).toMatchObject({ binding: { code: 'KeyB', modifiers: ['meta'] },
      modified: false, keys: ['⌘', 'B'], aria: 'Meta+B' })
    expect(row(registry, scopedId)).toMatchObject({ binding: null, modified: false, keys: [],
      aria: undefined, scope: 'picker.menu', scopeLabel: 'Picker' })
    expect(registry.fixedCatalog.getSnapshot().map(entry => entry.id)).toEqual([fixedId])
    expect(registry.definitions().find(entry => entry.id === stopId)).toEqual({ id: stopId, defaults: {}, dispatch: 'local' })
    expect(registry.definitions().find(entry => entry.id === scopedId))
      .toEqual({ id: scopedId, defaults: {}, dispatch: 'local', scope: 'picker.menu' })
    expect(JSON.stringify(registry.definitions())).not.toContain('fallbackKeys')
    expect(parseShortcutDefinitions(registry.definitions())).toHaveLength(5)
    const consumed = vi.fn()
    expect(registry.dispatch({ ...gesture, code: 'Escape', meta: false }, context, consumed).status).toBe('pass')
    expect(consumed).not.toHaveBeenCalled()
  })

  it('hides fallback keys until configuration is ready and while explicitly disabled, then restores them on reset', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    registry.register(fallback())
    registry.configure({ ...initialShortcutConfig(), status: 'loading' })
    expect(row(registry)?.keys).toEqual([])
    registry.configure(ready({ schemaVersion: 2, profiles: { 'desktop:macos': { [stopId]: null } } }))
    expect(row(registry)).toMatchObject({ binding: null, modified: true, keys: [], aria: undefined })
    registry.configure(ready())
    expect(row(registry)).toMatchObject({ binding: null, modified: false, keys: ['Esc', 'Esc'], aria: undefined })
    registry.configure({ ...initialShortcutConfig(), status: 'unreadable', error: 'invalid' })
    expect(row(registry)).toMatchObject({ binding: null, modified: false, keys: [], aria: undefined })
  })

  it('gives effective contributions and user bindings precedence over fallback keys', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    registry.register(fallback())
    const dispose = registry.contributeDefaults(stopId, { 'desktop:macos': { code: 'KeyD', modifiers: ['control', 'shift'] } })
    expect(row(registry)).toMatchObject({ binding: { code: 'KeyD', modifiers: ['control', 'shift'] },
      modified: false, keys: ['⌃', '⇧', 'D'], aria: 'Control+Shift+D' })
    registry.configure(ready({ schemaVersion: 2, profiles: { 'desktop:macos': {
      [stopId]: { code: 'KeyJ', modifiers: ['primary'] },
    } } }))
    expect(row(registry)).toMatchObject({ binding: { code: 'KeyJ', modifiers: ['meta'] },
      modified: true, keys: ['⌘', 'J'], aria: 'Meta+J' })
    registry.configure(ready())
    expect(row(registry)).toMatchObject({ binding: { code: 'KeyD', modifiers: ['control', 'shift'] },
      modified: false, keys: ['⌃', '⇧', 'D'] })
    dispose()
    expect(row(registry)).toMatchObject({ binding: null, modified: false, keys: ['Esc', 'Esc'], aria: undefined })
  })
})
