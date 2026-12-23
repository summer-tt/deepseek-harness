import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { bindingIssue, effectiveShortcuts, normalizeBinding, parseShortcutDefinitions, ShortcutPersistence } from '../src/protocol.ts'
import type { ShortcutBinding, ShortcutCommandId, ShortcutDefinition } from '../src/protocol.ts'
import { isWebBindingAllowed } from '../src/binding.ts'
import { ShortcutRegistry } from '../src/client/registry.ts'
import type { ShortcutCommand, ShortcutGesture } from '../src/client/types.ts'

const id = (value: string) => value as ShortcutCommandId
const profiles = ['desktop:macos', 'desktop:windows', 'desktop:linux', 'web:macos', 'web:windows', 'web:linux'] as const
const matrix = [
  ['desktop', 'macos'], ['desktop', 'windows'], ['desktop', 'linux'],
  ['web', 'macos'], ['web', 'windows'], ['web', 'linux'],
] as const

const allProfiles = (binding: ShortcutBinding): ShortcutDefinition['defaults'] =>
  Object.fromEntries(profiles.map(profile => [profile, binding])) as ShortcutDefinition['defaults']

const bare = (code: string): ShortcutBinding => ({ code, modifiers: [] })
const withModifiers = (code: string, modifiers: ShortcutBinding['modifiers']): ShortcutBinding => ({ code, modifiers })
const context = { region: 'page', modal: null, target: null } as const
const gesture: ShortcutGesture = {
  code: 'KeyI', control: false, alt: false, shift: false, meta: false,
  repeat: false, composing: false, defaultPrevented: false,
}

const focusComposerDefinition = (run: () => void, defaults = allProfiles(bare('KeyI'))): ShortcutDefinition & Pick<ShortcutCommand, 'label' | 'aliases' | 'regions' | 'modals' | 'resolve'> => ({
  id: id('conversation.focusComposer'), label: () => 'Focus composer', aliases: ['focus composer', 'composer'],
  defaults, dispatch: 'local', unmodified: 'page-only', regions: ['page'], modals: [],
  resolve: () => ({ status: 'handled', run }),
})

const navigationDefinitions = (run: () => void): ShortcutCommand[] => {
  const desktop = (code: string, modifiers: ShortcutBinding['modifiers']) => ({
    'desktop:macos': withModifiers(code, modifiers),
    'desktop:windows': withModifiers(code, modifiers),
    'desktop:linux': withModifiers(code, modifiers),
  })
  const web = (code: string, modifiers: ShortcutBinding['modifiers']) => ({
    'web:macos': withModifiers(code, modifiers),
    'web:windows': withModifiers(code, modifiers),
    'web:linux': withModifiers(code, modifiers),
  })
  const command = (commandId: string, defaults: ShortcutDefinition['defaults'],
    extras: Pick<ShortcutCommand, 'unmodified'> = {}): ShortcutCommand => ({
    id: id(commandId), label: () => commandId, aliases: [commandId], defaults,
    regions: ['page'], modals: [], dispatch: 'local', ...extras,
    resolve: () => ({ status: 'handled', run }),
  })
  return [
    command('chat.turn.previous', { ...desktop('ArrowUp', ['control']), ...web('ArrowUp', ['primary', 'shift']) }),
    command('chat.turn.next', { ...desktop('ArrowDown', ['control']), ...web('ArrowDown', ['primary', 'shift']) }),
    command('chat.turn.first', { ...desktop('Home', ['control']), ...web('Home', ['primary', 'shift']) }),
    command('chat.turn.last', { ...desktop('End', ['control']), ...web('End', ['primary', 'shift']) }),
    command('conversation.focusComposer', allProfiles(bare('KeyI')), { unmodified: 'page-only' }),
    command('conversation.scrollHalfPageUp', {
      ...desktop('KeyU', ['control']), ...web('KeyU', ['primary', 'alt']),
    }),
    command('conversation.scrollHalfPageDown', {
      ...desktop('KeyD', ['control']), ...web('KeyD', ['primary', 'alt']),
    }),
    command('layout.focusLeft', { ...desktop('KeyH', ['control']), ...web('KeyH', ['primary', 'alt']) }),
    command('layout.focusRight', { ...desktop('KeyL', ['control']), ...web('KeyL', ['primary', 'alt']) }),
  ]
}

describe('keyboard navigation command metadata', () => {
  it.each(matrix)('registers the nine editable local navigation commands on %s %s', (runtime, platform) => {
    const registry = new ShortcutRegistry(runtime, platform)
    const run = vi.fn()
    for (const command of navigationDefinitions(run)) registry.register(command)
    const catalog = registry.catalog.getSnapshot()
    expect(catalog).toHaveLength(9)
    for (const row of catalog) {
      expect(row.binding).not.toBeNull()
      expect(row.issue).toBeNull()
      expect(row.conflicts).toEqual([])
      expect(row.modified).toBe(false)
    }
    expect(catalog.find(row => row.id === id('conversation.focusComposer'))).toMatchObject({ keys: ['I'], issue: null })
    const definitions = registry.definitions()
    expect(definitions).toHaveLength(9)
    expect(definitions.filter(row => row.dispatch === 'local')).toHaveLength(9)
    expect(definitions.find(row => row.id === id('conversation.focusComposer')))
      .toMatchObject({ dispatch: 'local', unmodified: 'page-only' })
  })

  it.each(['macos', 'windows', 'linux'] as const)('admits every Web navigation default on %s including Linux', (platform) => {
    for (const binding of [
      withModifiers('ArrowUp', ['primary', 'shift']),
      withModifiers('ArrowDown', ['primary', 'shift']),
      withModifiers('Home', ['primary', 'shift']),
      withModifiers('End', ['primary', 'shift']),
      withModifiers('KeyU', ['primary', 'alt']),
      withModifiers('KeyD', ['primary', 'alt']),
      withModifiers('KeyH', ['primary', 'alt']),
      withModifiers('KeyL', ['primary', 'alt']),
    ]) {
      const normalized = normalizeBinding(binding, platform)
      expect(isWebBindingAllowed(normalized, platform)).toBe(true)
      expect(bindingIssue(normalized, 'web', platform)).toBeNull()
    }
  })

  it('carries local dispatch and page-only metadata through definitions, IPC validation, and effective shortcuts', () => {
    const definition: ShortcutDefinition = {
      id: id('conversation.focusComposer'), defaults: allProfiles(bare('KeyI')),
      dispatch: 'local', unmodified: 'page-only',
    }
    const parsed = parseShortcutDefinitions([definition])
    expect(parsed).toEqual([definition])
    for (const [runtime, platform] of matrix) {
      const row = effectiveShortcuts(parsed, { schemaVersion: 1, profiles: {} }, runtime, platform)[0]
      expect(row).toMatchObject({
        id: definition.id, binding: { code: 'KeyI', modifiers: [] },
        modified: false, issue: null, conflicts: [],
      })
    }
    const registry = new ShortcutRegistry('web', 'linux')
    registry.register(focusComposerDefinition(vi.fn()))
    expect(registry.definitions()).toContainEqual(expect.objectContaining({
      id: definition.id, dispatch: 'local', unmodified: 'page-only',
    }))
    expect(() => parseShortcutDefinitions([{ ...definition, dispatch: 'page' }])).toThrow()
    expect(() => parseShortcutDefinitions([{ ...definition, unmodified: 'editable' }])).toThrow()
    expect(() => parseShortcutDefinitions([{ ...definition, extra: true }])).toThrow()
    expect(() => parseShortcutDefinitions([{
      id: definition.id, defaults: allProfiles(bare('KeyI')),
    }])).toThrow()
  })
})

describe('page-only unmodified bindings', () => {
  it.each(matrix)('accepts bare letters and digits for page-only commands and rejects unsafe keys on %s %s', (runtime, platform) => {
    const definition: ShortcutDefinition = {
      id: id('conversation.focusComposer'), defaults: {},
      dispatch: 'local', unmodified: 'page-only',
    }
    const rowFor = (binding: ShortcutBinding) => effectiveShortcuts([definition], {
      schemaVersion: 1, profiles: { [`${runtime}:${platform}`]: { [definition.id]: binding } },
    }, runtime, platform)[0]
    for (const code of ['KeyI', 'KeyA', 'KeyZ', 'Digit0', 'Digit9']) {
      expect(rowFor(bare(code))).toMatchObject({ binding: { code, modifiers: [] }, issue: null })
    }
    for (const code of ['Space', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', 'Escape', 'Backspace', 'Delete']) {
      expect(rowFor(bare(code))?.issue).not.toBeNull()
    }
    expect(isWebBindingAllowed(normalizeBinding(bare('KeyI'), platform), platform)).toBe(false)
  })

  it.each(['macos', 'windows'] as const)('rejects dangerous bare page-only defaults on Desktop %s', (platform) => {
    for (const code of ['Space', 'Tab', 'ArrowUp', 'Home', 'End']) {
      const registry = new ShortcutRegistry('desktop', platform)
      expect(() => registry.register({
        id: id('conversation.focusComposer'), label: () => 'Focus composer', aliases: [],
        defaults: { [`desktop:${platform}`]: bare(code) },
        regions: ['page'], modals: [], dispatch: 'local', unmodified: 'page-only',
        resolve: () => ({ status: 'handled', run: () => {} }),
      })).toThrow()
    }
  })

  it('keeps page-only unmodified bindings editable, clearable, and resettable', async () => {
    const definition: ShortcutDefinition = {
      id: id('conversation.focusComposer'), defaults: allProfiles(bare('KeyI')),
      dispatch: 'local', unmodified: 'page-only',
    }
    const storage = { read: () => null, write: vi.fn() }
    const persistence = new ShortcutPersistence(storage, 'web', 'linux', false, () => {})
    onTestFinished(() => { persistence.dispose() })
    persistence.setDefinitions(parseShortcutDefinitions([definition]))
    let state = await persistence.readCurrent()
    const row = () => effectiveShortcuts([definition], state.document, 'web', 'linux')[0]
    expect(row()).toMatchObject({ binding: { code: 'KeyI', modifiers: [] }, modified: false, issue: null })

    const customized = await persistence.edit({ type: 'set', id: definition.id, binding: bare('KeyJ') }, state.revision)
    expect(customized.status).toBe('saved')
    state = customized.snapshot
    expect(row()).toMatchObject({ binding: { code: 'KeyJ', modifiers: [] }, modified: true, issue: null })

    const writes = storage.write.mock.calls.length
    const rejected = await persistence.edit({ type: 'set', id: definition.id, binding: bare('Space') }, state.revision)
    expect(rejected.status).toBe('conflict')
    expect(rejected.issue).toBeDefined()
    expect(rejected.snapshot).toEqual(state)
    expect(storage.write).toHaveBeenCalledTimes(writes)
    expect(row()).toMatchObject({ binding: { code: 'KeyJ', modifiers: [] }, modified: true, issue: null })

    const cleared = await persistence.edit({ type: 'set', id: definition.id, binding: null }, state.revision)
    expect(cleared.status).toBe('saved')
    state = cleared.snapshot
    expect(row()).toMatchObject({ binding: null, modified: true, issue: null })

    const reset = await persistence.edit({ type: 'reset', id: definition.id }, state.revision)
    expect(reset.status).toBe('saved')
    state = reset.snapshot
    expect(row()).toMatchObject({ binding: { code: 'KeyI', modifiers: [] }, modified: false, issue: null })
  })

  it('detects local default, explicit edit, and fixed-action conflicts', async () => {
    const first: ShortcutDefinition = {
      id: id('conversation.focusComposer'), defaults: { 'desktop:macos': bare('KeyI') },
      dispatch: 'local', unmodified: 'page-only',
    }
    const second: ShortcutDefinition = {
      id: id('layout.focusLeft'), defaults: { 'desktop:macos': bare('KeyI') }, dispatch: 'local',
    }
    expect(() => parseShortcutDefinitions([first, second])).toThrow('Conflicting')
    const registry = new ShortcutRegistry('desktop', 'macos')
    registry.register(focusComposerDefinition(vi.fn(), first.defaults))
    expect(() => registry.register({
      id: second.id, label: () => 'Left', aliases: [], defaults: second.defaults,
      regions: ['page'], modals: [], dispatch: 'local', resolve: () => ({ status: 'handled', run: () => {} }),
    })).toThrow('Conflicting shortcut defaults')

    const run = vi.fn()
    const reserved = new ShortcutRegistry('desktop', 'macos')
    reserved.register(focusComposerDefinition(run, first.defaults))
    reserved.registerFixed({
      id: id('menu.pageAction'), label: () => 'Page action', keys: ['I'],
      bindings: [bare('KeyI')], group: 'menus',
    })
    expect(reserved.catalog.getSnapshot()[0]).toMatchObject({ keys: ['I'], issue: null, conflicts: [id('menu.pageAction')] })
    const consume = vi.fn()
    expect(reserved.dispatch(gesture, context, consume)).toEqual({
      status: 'blocked', commandId: first.id, reason: 'conflict',
    })
    expect(run).not.toHaveBeenCalled()
    expect(consume).toHaveBeenCalledOnce()

    const storage = { read: () => null, write: vi.fn() }
    const persistence = new ShortcutPersistence(storage, 'desktop', 'macos', false, () => {})
    onTestFinished(() => { persistence.dispose() })
    const definitions = parseShortcutDefinitions([
      { ...first, defaults: {} }, { ...second, defaults: {}, unmodified: 'page-only' },
    ])
    persistence.setDefinitions(definitions)
    let state = await persistence.readCurrent()
    state = (await persistence.edit({ type: 'set', id: first.id, binding: bare('KeyJ') }, state.revision)).snapshot
    const displaced = await persistence.edit({ type: 'set', id: second.id, binding: bare('KeyJ') }, state.revision)
    expect(displaced).toMatchObject({ status: 'conflict', conflicts: [first.id] })
    expect(storage.write).not.toHaveBeenCalledWith(expect.stringContaining(`"${second.id}"`))
  })
})

describe('local dispatch protection', () => {
  it.each(matrix)('runs a page-only command only in page region and consumes owned repeats on %s %s', (runtime, platform) => {
    const registry = new ShortcutRegistry(runtime, platform)
    const run = vi.fn()
    const resolve = vi.fn<ShortcutCommand['resolve']>(() => ({ status: 'handled', run }))
    registry.register({
      id: id('conversation.focusComposer'), label: () => 'Focus composer', aliases: [],
      defaults: allProfiles(bare('KeyI')), regions: ['page', 'editable', 'terminal'], modals: [],
      dispatch: 'local', unmodified: 'page-only', resolve,
    })
    const consume = vi.fn()
    expect(registry.dispatch(gesture, context, consume)).toEqual({
      status: 'handled', commandId: id('conversation.focusComposer'),
    })
    expect(resolve).toHaveBeenLastCalledWith(context)
    expect(run).toHaveBeenCalledOnce()
    expect(consume).toHaveBeenCalledTimes(1)
    expect(registry.dispatch({ ...gesture, repeat: true }, context, consume).status).toBe('handled')
    expect(run).toHaveBeenCalledOnce()
    expect(consume).toHaveBeenCalledTimes(2)
    for (const extra of [{ composing: true }, { defaultPrevented: true }]) {
      expect(registry.dispatch({ ...gesture, ...extra }, context, consume)).toEqual({ status: 'pass' })
    }
    expect(consume).toHaveBeenCalledTimes(2)
    for (const region of ['editable', 'terminal'] as const) {
      expect(registry.dispatch(gesture, { ...context, region }, consume)).toEqual({ status: 'pass' })
    }
    expect(run).toHaveBeenCalledOnce()
    expect(consume).toHaveBeenCalledTimes(2)
    expect(registry.dispatch(gesture, { ...context, modal: 'settings' }, consume)).toEqual({
      status: 'blocked', commandId: id('conversation.focusComposer'), reason: 'modal',
    })
    expect(run).toHaveBeenCalledOnce()
    expect(consume).toHaveBeenCalledTimes(3)
    expect(registry.dispatch({ ...gesture, shift: true }, context, consume).status).toBe('pass')
    expect(consume).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['desktop', 'macos'], ['desktop', 'windows'], ['desktop', 'linux'], ['web', 'linux'],
  ] as const)('keeps a local modified command from taking Desktop priority or editable ownership on %s %s', (runtime, platform) => {
    const registry = new ShortcutRegistry(runtime, platform)
    const run = vi.fn()
    const binding = runtime === 'desktop'
      ? withModifiers('KeyH', ['control'])
      : withModifiers('KeyH', ['control', 'alt'])
    registry.register({
      id: id('layout.focusLeft'), label: () => 'Focus left', aliases: [],
      defaults: { [`${runtime}:${platform}`]: binding }, regions: ['page'], modals: [],
      dispatch: 'local', resolve: () => ({ status: 'handled', run }),
    })
    const input: ShortcutGesture = {
      ...gesture, code: 'KeyH', control: true, alt: runtime === 'web',
    }
    const consume = vi.fn()
    expect(registry.dispatch(input, context, consume).status).toBe('handled')
    expect(run).toHaveBeenCalledOnce()
    expect(consume).toHaveBeenCalledOnce()
    for (const region of ['editable', 'terminal'] as const) {
      expect(registry.dispatch(input, { ...context, region }, consume)).toEqual({ status: 'pass' })
    }
    expect(registry.dispatch(input, { ...context, modal: 'settings' }, consume)).toMatchObject({
      status: 'blocked', reason: 'modal',
    })
    expect(run).toHaveBeenCalledOnce()
    expect(consume).toHaveBeenCalledTimes(2)
  })
})
