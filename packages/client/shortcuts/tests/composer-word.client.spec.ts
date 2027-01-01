// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { fireEvent } from '@testing-library/dom'
import { bindingIssue, normalizeBinding, parseShortcutDefinitions } from '../src/protocol.ts'
import type { ShortcutCommandId, ShortcutDocument, ShortcutModifier, ShortcutPlatform, ShortcutRevision,
  ShortcutRuntime } from '../src/protocol.ts'
import { installKeyboard } from '../src/client/dom.ts'
import { ShortcutRegistry } from '../src/client/registry.ts'
import type { ShortcutCommand, ShortcutContext } from '../src/client/types.ts'

const composerId = 'composer.deleteWordBackward' as ShortcutCommandId
const composerDefaults = {
  'desktop:macos': { code: 'KeyW', modifiers: ['control'] },
  'desktop:windows': { code: 'Backspace', modifiers: ['control'] },
  'desktop:linux': { code: 'Backspace', modifiers: ['control'] },
  'web:macos': { code: 'KeyW', modifiers: ['control'] },
  'web:windows': { code: 'Backspace', modifiers: ['control'] },
  'web:linux': { code: 'Backspace', modifiers: ['control'] },
} as const

let dispose: (() => void) | undefined
afterEach(() => { dispose?.(); document.body.replaceChildren(); vi.restoreAllMocks() })

function command(id: ShortcutCommandId, run: () => void, overrides: Partial<ShortcutCommand> = {}): ShortcutCommand {
  return {
    id, label: () => 'Delete word backward', aliases: [],
    defaults: {}, dispatch: 'local', allowRepeat: true, regions: ['editable'], modals: [],
    resolve: () => ({ status: 'handled', run }), ...overrides,
  }
}

function mount(runtime: ShortcutRuntime, platform: ShortcutPlatform) {
  const registry = new ShortcutRegistry(runtime, platform)
  const contexts: ShortcutContext[] = []
  const run = vi.fn()
  registry.register(command(composerId, run, {
    defaults: composerDefaults,
    resolve: (context) => { contexts.push(context); return { status: 'handled', run } },
  }))
  dispose = installKeyboard(window, registry)
  const editor = document.createElement('div')
  editor.dataset.composerInput = ''
  editor.setAttribute('contenteditable', 'true')
  editor.tabIndex = 0
  document.body.append(editor)
  editor.focus()
  return { registry, editor, contexts, run }
}

function configure(registry: ShortcutRegistry, document: ShortcutDocument): void {
  const snapshot = registry.config.getSnapshot()
  registry.configure({ ...snapshot, revision: `${snapshot.sequence + 1}-composer` as ShortcutRevision, document })
}

function press(target: EventTarget, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

it('admits only the two local Web combinations and keeps every other browser policy', () => {
  const issue = (runtime: ShortcutRuntime, platform: ShortcutPlatform, code: string,
    modifiers: readonly ShortcutModifier[], dispatch?: 'local' | 'native') =>
    bindingIssue(normalizeBinding({ code, modifiers }, platform), runtime, platform,
      dispatch === undefined ? undefined : { dispatch })

  for (const [platform, code] of [['macos', 'KeyW'], ['windows', 'Backspace'], ['linux', 'Backspace']] as const) {
    expect(issue('web', platform, code, ['control'], 'local')).toBeNull()
    expect(issue('desktop', platform, code, ['control'], 'local')).toBeNull()
  }
  expect(issue('web', 'macos', 'KeyW', ['control'])).toBe('unsupported-browser')
  expect(issue('web', 'windows', 'Backspace', ['control'])).toBe('reserved')
  expect(issue('web', 'linux', 'Backspace', ['control'])).toBe('reserved')
  expect(issue('web', 'macos', 'Backspace', ['control'], 'local')).toBe('unsupported-browser')
  expect(issue('web', 'windows', 'KeyW', ['control'], 'local')).toBe('unsupported-browser')
  expect(issue('web', 'linux', 'KeyW', ['control'], 'local')).toBe('unsupported-browser')
  expect(issue('web', 'macos', 'KeyW', ['primary'], 'local')).toBe('unsupported-browser')
  expect(issue('web', 'windows', 'KeyW', ['primary'], 'local')).toBe('unsupported-browser')
  expect(issue('web', 'macos', 'KeyW', ['control', 'alt'], 'local')).toBe('unsupported-browser')
  expect(issue('web', 'windows', 'Backspace', ['alt'], 'local')).toBe('unsupported-browser')
  expect(issue('web', 'macos', 'KeyN', ['primary'], 'local')).toBe('unsupported-browser')
  expect(issue('web', 'macos', 'KeyW', ['primary'])).toBe('unsupported-browser')
  expect(issue('web', 'macos', 'Slash', ['primary'])).toBeNull()
  expect(issue('web', 'macos', 'Backquote', ['control'], 'local')).toBeNull()
})

it('registers the Composer defaults on every profile', () => {
  expect(() => parseShortcutDefinitions([{ id: composerId, defaults: composerDefaults, dispatch: 'local' }])).not.toThrow()
  for (const runtime of ['web', 'desktop'] as const) {
    for (const platform of ['macos', 'windows', 'linux'] as const) {
      const registry = new ShortcutRegistry(runtime, platform)
      const off = registry.register(command(composerId, () => {}, { defaults: composerDefaults }))
      expect(registry.catalog.getSnapshot()[0]).toMatchObject({ id: composerId, issue: null, conflicts: [], modified: false })
      off()
      expect(registry.catalog.getSnapshot()).toEqual([])
    }
  }
})

it.each([
  ['web', 'macos', { key: 'w', code: 'KeyW', ctrlKey: true }],
  ['web', 'windows', { key: 'Backspace', code: 'Backspace', ctrlKey: true }],
  ['web', 'linux', { key: 'Backspace', code: 'Backspace', ctrlKey: true }],
  ['desktop', 'macos', { key: 'w', code: 'KeyW', ctrlKey: true }],
  ['desktop', 'windows', { key: 'Backspace', code: 'Backspace', ctrlKey: true }],
  ['desktop', 'linux', { key: 'Backspace', code: 'Backspace', ctrlKey: true }],
] as const)('dispatches the local Composer command on %s:%s', (runtime, platform, init) => {
  const { editor, run } = mount(runtime, platform)
  expect(press(editor, init).defaultPrevented).toBe(true)
  expect(run).toHaveBeenCalledOnce()
})

it('honors an explicit clear so the key reaches the browser', () => {
  const { registry, editor, run } = mount('web', 'macos')
  configure(registry, { schemaVersion: 1, profiles: { 'web:macos': { [composerId]: null } } })
  expect(registry.catalog.getSnapshot()[0]).toMatchObject({ id: composerId, binding: null, modified: true, issue: null, conflicts: [] })
  expect(press(editor).defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()
})

it('rejects a conflicting local default and disables both conflicting explicit overrides', () => {
  const { registry, editor, run } = mount('web', 'macos')
  expect(() => registry.register(command('composer.duplicate' as ShortcutCommandId, () => {}, {
    defaults: { 'web:macos': { code: 'KeyW', modifiers: ['control'] } },
  }))).toThrow('Conflicting shortcut defaults')
  registry.register(command('composer.cycle' as ShortcutCommandId, () => {}, {
    defaults: { 'web:macos': { code: 'KeyJ', modifiers: ['primary', 'alt'] } },
  }))
  const conflict = { code: 'KeyW', modifiers: ['control'] } as const
  configure(registry, { schemaVersion: 1, profiles: { 'web:macos': { [composerId]: conflict, 'composer.cycle': conflict } } })
  expect(registry.catalog.getSnapshot().map(row => [row.id, row.conflicts]))
    .toEqual([[composerId, ['composer.cycle']], ['composer.cycle', [composerId]]])
  expect(press(editor).defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()
})

it('lets an explicit local override displace the Composer default and runs only the winner', () => {
  const { registry, editor, run } = mount('web', 'macos')
  const winner = vi.fn()
  registry.register(command('composer.cycle' as ShortcutCommandId, winner, {
    defaults: { 'web:macos': { code: 'KeyJ', modifiers: ['primary', 'alt'] } },
  }))
  configure(registry, { schemaVersion: 1, profiles: { 'web:macos': { 'composer.cycle': { code: 'KeyW', modifiers: ['control'] } } } })
  expect(registry.catalog.getSnapshot().map(row => row.conflicts)).toEqual([['composer.cycle'], []])
  expect(press(editor).defaultPrevented).toBe(true)
  expect(winner).toHaveBeenCalledOnce()
  expect(run).not.toHaveBeenCalled()
})

it('moves the local Composer command to a user binding and leaves the old combination alone', () => {
  const { registry, editor, run } = mount('web', 'macos')
  configure(registry, { schemaVersion: 1, profiles: { 'web:macos': { [composerId]: { code: 'KeyW', modifiers: ['alt', 'meta'] } } } })
  expect(registry.catalog.getSnapshot()[0]).toMatchObject({
    binding: { code: 'KeyW', modifiers: ['alt', 'meta'] }, modified: true, issue: null, conflicts: [],
  })
  expect(press(editor).defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()
  expect(press(editor, { key: 'w', code: 'KeyW', ctrlKey: false, altKey: true, metaKey: true }).defaultPrevented).toBe(true)
  expect(run).toHaveBeenCalledOnce()
})

it('keeps a user Web rebind on the browser reservation list blocked', () => {
  const { registry, editor, run } = mount('web', 'macos')
  configure(registry, { schemaVersion: 1, profiles: { 'web:macos': { [composerId]: { code: 'Backspace', modifiers: ['control'] } } } })
  expect(registry.catalog.getSnapshot()[0]).toMatchObject({ modified: true, issue: 'unsupported-browser' })
  expect(press(editor, { key: 'Backspace', code: 'Backspace' }).defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()
})

it('blocks the local Composer command while a menu popup owns input', () => {
  const { editor, run } = mount('web', 'macos')
  const popup = document.createElement('div')
  popup.dataset.menuPopup = ''
  document.body.append(popup)
  expect(press(editor).defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()
  popup.remove()
  expect(press(editor).defaultPrevented).toBe(true)
  expect(run).toHaveBeenCalledOnce()
})

it('guards composition, late closing keys, and legacy IME keydown input', () => {
  const { editor, run } = mount('web', 'macos')
  fireEvent.compositionStart(editor)
  expect(press(editor).defaultPrevented).toBe(false)
  fireEvent.compositionEnd(editor)
  expect(press(editor).defaultPrevented).toBe(false)
  expect(run).not.toHaveBeenCalled()
  // oxlint-disable-next-line typescript/no-deprecated -- Exercise legacy IME input.
  expect(press(editor, { keyCode: 229 }).defaultPrevented).toBe(false)
  expect(press(editor, { isComposing: true }).defaultPrevented).toBe(false)
  fireEvent.blur(window)
  expect(press(editor).defaultPrevented).toBe(true)
  expect(run).toHaveBeenCalledOnce()
})

it('forwards repeat true only for held-key repeats', () => {
  const { editor, contexts, run } = mount('web', 'macos')
  expect(press(editor).defaultPrevented).toBe(true)
  expect(contexts[0]).toEqual({ region: 'editable', modal: null, target: editor })
  expect(contexts[0]).not.toHaveProperty('repeat')
  expect(press(editor, { repeat: true }).defaultPrevented).toBe(true)
  expect(contexts[1]).toEqual({ region: 'editable', modal: null, target: editor, repeat: true })
  expect(run).toHaveBeenCalledTimes(2)
})

it('leaves Command+W, Ctrl+W on other Web platforms, and non-editable regions to the browser', () => {
  const mac = mount('web', 'macos')
  expect(press(mac.editor, { key: 'w', code: 'KeyW', ctrlKey: false, metaKey: true }).defaultPrevented).toBe(false)
  expect(mac.run).not.toHaveBeenCalled()
  mac.editor.remove()
  expect(press(document.body).defaultPrevented).toBe(false)
  expect(mac.run).not.toHaveBeenCalled()
  dispose?.()

  const windows = mount('web', 'windows')
  expect(press(windows.editor, { key: 'w', code: 'KeyW' }).defaultPrevented).toBe(false)
  expect(windows.run).not.toHaveBeenCalled()
  const terminal = document.createElement('div')
  terminal.className = 'xterm'
  const termInput = document.createElement('input')
  terminal.append(termInput)
  document.body.append(terminal)
  termInput.focus()
  expect(press(termInput, { key: 'Backspace', code: 'Backspace' }).defaultPrevented).toBe(false)
  expect(windows.run).not.toHaveBeenCalled()
})
