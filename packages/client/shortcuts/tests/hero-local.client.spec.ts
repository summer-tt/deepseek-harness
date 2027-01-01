// @vitest-environment jsdom
/** Exact Web allowance for scoped Hero picker defaults and real registry precedence. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  bindingIssue, normalizeBinding, parseShortcutDefinitions,
} from '../src/protocol.ts'
import type {
  ShortcutBinding, ShortcutBindingPolicy, ShortcutCommandId, ShortcutDefinition, ShortcutModifier,
  ShortcutPlatform,
} from '../src/protocol.ts'
import { isWebBindingAllowed } from '../src/binding.ts'
import { installKeyboard } from '../src/client/dom.ts'
import { ShortcutRegistry } from '../src/client/registry.ts'
import type { ShortcutCommand, ScopedShortcutCommand } from '../src/client/types.ts'

const HERO_SCOPE = 'conversation.hero'
const HOST_PICK = 'hero.host.pick' as ShortcutCommandId
const WORKSPACE_PICK = 'hero.workspace.pick' as ShortcutCommandId

function binding(code: string, modifiers: readonly ShortcutModifier[]): ShortcutBinding {
  return { code, modifiers }
}

function heroDefaults(code: 'KeyH' | 'KeyD'): ShortcutCommand['defaults'] {
  return {
    'desktop:macos': binding(code, ['control']),
    'desktop:windows': binding(code, ['alt', 'shift']),
    'desktop:linux': binding(code, ['alt', 'shift']),
    'web:macos': binding(code, ['control']),
    'web:windows': binding(code, ['alt', 'shift']),
    'web:linux': binding(code, ['alt', 'shift']),
  }
}

function heroDefinition(
  id: ShortcutCommandId,
  code: 'KeyH' | 'KeyD' = id === HOST_PICK ? 'KeyH' : 'KeyD',
  options: { scope?: string | undefined; dispatch?: 'local' | 'native' } = {},
): ShortcutDefinition {
  const dispatch = options.dispatch ?? 'local'
  return {
    id, defaults: heroDefaults(code), dispatch,
    ...(options.scope === undefined ? {} : { scope: options.scope }),
  }
}

const heroPolicy: ShortcutBindingPolicy = { dispatch: 'local', scope: HERO_SCOPE }

function issue(
  platform: ShortcutPlatform,
  code: string,
  modifiers: readonly ShortcutModifier[],
  runtime: 'web' | 'desktop' = 'web',
  policy?: ShortcutBindingPolicy,
) {
  return bindingIssue(normalizeBinding({ code, modifiers }, platform), runtime, platform, policy)
}

function scopedCommand(
  id: ShortcutCommandId,
  code: 'KeyH' | 'KeyD',
  run: () => void,
): ScopedShortcutCommand {
  return {
    id, label: () => String(id), aliases: [], defaults: heroDefaults(code), dispatch: 'local',
    scope: HERO_SCOPE, scopeLabel: () => 'New session', regions: ['page', 'editable'], modals: [],
    resolve: () => ({ status: 'handled', run }),
  }
}

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

let disposeKeyboard: (() => void) | undefined

afterEach(() => {
  disposeKeyboard?.()
  disposeKeyboard = undefined
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('scoped Web allowlist for Hero picker defaults', () => {
  it('admits only the four exact combinations for local commands scoped to conversation.hero', () => {
    expect(issue('macos', 'KeyH', ['control'], 'web', heroPolicy)).toBeNull()
    expect(issue('macos', 'KeyD', ['control'], 'web', heroPolicy)).toBeNull()
    for (const platform of ['windows', 'linux'] as const) {
      expect(issue(platform, 'KeyH', ['alt', 'shift'], 'web', heroPolicy)).toBeNull()
      expect(issue(platform, 'KeyD', ['alt', 'shift'], 'web', heroPolicy)).toBeNull()
    }
    expect(issue('macos', 'KeyH', ['control'], 'desktop', heroPolicy)).toBeNull()
    expect(issue('macos', 'KeyH', ['control'], 'web')).not.toBeNull()
    expect(issue('macos', 'KeyD', ['control'], 'web', { dispatch: 'local' })).not.toBeNull()
    expect(issue('macos', 'KeyH', ['control'], 'web', { dispatch: 'local', scope: 'other.scope' })).not.toBeNull()
    expect(issue('macos', 'KeyH', ['control'], 'web', { dispatch: 'native', scope: HERO_SCOPE })).not.toBeNull()
    expect(issue('windows', 'KeyH', ['alt', 'shift'], 'web', { dispatch: 'local' })).not.toBeNull()
    expect(issue('windows', 'KeyD', ['alt', 'shift'], 'web', { dispatch: 'local' })).not.toBeNull()
    expect(issue('linux', 'KeyH', ['alt', 'shift'], 'web', { dispatch: 'local' })).not.toBeNull()
    expect(issue('linux', 'KeyD', ['alt', 'shift'], 'web', { dispatch: 'local' })).not.toBeNull()
    expect(issue('macos', 'KeyH', ['control'], 'web', { dispatch: 'local', scope: 'other.scope' })).not.toBeNull()
    expect(issue('windows', 'KeyD', ['alt', 'shift'], 'web', { dispatch: 'local', scope: 'other.scope' })).not.toBeNull()
  })

  it('keeps every neighboring combination and the global Web allowlist closed', () => {
    for (const code of ['KeyH', 'KeyD']) {
      expect(issue('macos', code, ['alt', 'shift'], 'web', heroPolicy)).not.toBeNull()
      expect(issue('windows', code, ['control'], 'web', heroPolicy)).not.toBeNull()
      expect(issue('linux', code, ['control'], 'web', heroPolicy)).not.toBeNull()
      expect(isWebBindingAllowed(normalizeBinding({ code, modifiers: ['control'] }, 'macos'), 'macos')).toBe(false)
      expect(isWebBindingAllowed(normalizeBinding({ code, modifiers: ['alt', 'shift'] }, 'windows'), 'windows')).toBe(false)
      expect(isWebBindingAllowed(normalizeBinding({ code, modifiers: ['alt', 'shift'] }, 'linux'), 'linux')).toBe(false)
    }
    for (const code of ['KeyG', 'KeyJ']) {
      expect(issue('macos', code, ['control'], 'web', heroPolicy)).not.toBeNull()
      expect(issue('windows', code, ['alt', 'shift'], 'web', heroPolicy)).not.toBeNull()
      expect(issue('linux', code, ['alt', 'shift'], 'web', heroPolicy)).not.toBeNull()
    }
    expect(issue('macos', 'KeyH', ['control', 'shift'], 'web', heroPolicy)).not.toBeNull()
    expect(issue('macos', 'KeyH', ['control', 'alt'], 'web', heroPolicy)).not.toBeNull()
    expect(issue('windows', 'KeyH', ['alt'], 'web', heroPolicy)).not.toBeNull()
    expect(bindingIssue(
      normalizeBinding({ code: 'KeyH', secondCode: 'KeyJ', modifiers: ['control'] }, 'macos'),
      'web', 'macos', heroPolicy,
    )).not.toBeNull()
  })

  it('validates scoped definitions and accepts them through the real Web registry', () => {
    expect(() => parseShortcutDefinitions([
      heroDefinition(HOST_PICK, 'KeyH', { scope: HERO_SCOPE }),
      heroDefinition(WORKSPACE_PICK, 'KeyD', { scope: HERO_SCOPE }),
    ])).not.toThrow()
    expect(() => parseShortcutDefinitions([heroDefinition(HOST_PICK)])).toThrow()
    expect(() => parseShortcutDefinitions([heroDefinition(HOST_PICK, 'KeyH', { scope: 'other.scope' })])).toThrow()
    expect(() => parseShortcutDefinitions([heroDefinition(HOST_PICK, 'KeyH', { dispatch: 'native', scope: HERO_SCOPE })])).toThrow()
    const wrongCodeDefaults = { ...heroDefaults('KeyH'), 'web:windows': binding('KeyG', ['alt', 'shift']) }
    expect(() => parseShortcutDefinitions([
      { id: HOST_PICK, defaults: wrongCodeDefaults, dispatch: 'local', scope: HERO_SCOPE },
    ])).toThrow()

    for (const platform of ['macos', 'windows', 'linux'] as const) {
      const registry = new ShortcutRegistry('web', platform)
      const host = vi.fn(), workspace = vi.fn()
      const offHost = registry.registerScoped(scopedCommand(HOST_PICK, 'KeyH', host))
      const offWorkspace = registry.registerScoped(scopedCommand(WORKSPACE_PICK, 'KeyD', workspace))
      const rows = registry.catalog.getSnapshot()
      expect(rows.map(row => ({ id: row.id, scope: row.scope, issue: row.issue, conflicts: row.conflicts, aria: row.aria })))
        .toEqual([
          { id: HOST_PICK, scope: HERO_SCOPE, issue: null, conflicts: [], aria: platform === 'macos' ? 'Control+H' : 'Alt+Shift+H' },
          { id: WORKSPACE_PICK, scope: HERO_SCOPE, issue: null, conflicts: [], aria: platform === 'macos' ? 'Control+D' : 'Alt+Shift+D' },
        ])
      offHost()
      offWorkspace()
      expect(registry.catalog.getSnapshot()).toEqual([])
    }

    const unscoped = new ShortcutRegistry('web', 'macos')
    expect(() => unscoped.register({
      id: HOST_PICK, label: () => 'Host', aliases: [], defaults: heroDefaults('KeyH'), dispatch: 'local',
      regions: ['page', 'editable'], modals: [], resolve: () => ({ status: 'handled', run: () => {} }),
    })).toThrow()
  })
})

describe('real registry dispatch under conversation.hero scope', () => {
  function mountDom(): { editor: HTMLElement; outside: HTMLInputElement; other: HTMLInputElement } {
    document.body.innerHTML = `
      <div data-shortcut-scope="conversation.hero">
        <div data-composer-input contenteditable="true" tabindex="0"></div>
      </div>
      <input id="outside" />
      <div data-shortcut-scope="other.scope"><input id="other" /></div>
    `
    return {
      editor: document.querySelector('[data-composer-input]') as HTMLElement,
      outside: document.querySelector('#outside') as HTMLInputElement,
      other: document.querySelector('#other') as HTMLInputElement,
    }
  }

  it('runs Web scoped Hero commands only while focus is inside the Hero scope', () => {
    const registry = new ShortcutRegistry('web', 'macos')
    const host = vi.fn(), workspace = vi.fn()
    registry.registerScoped(scopedCommand(HOST_PICK, 'KeyH', host))
    registry.registerScoped(scopedCommand(WORKSPACE_PICK, 'KeyD', workspace))
    disposeKeyboard = installKeyboard(window, registry)
    const { editor, outside, other } = mountDom()

    editor.focus()
    expect(press(editor, { key: 'h', code: 'KeyH', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(host).toHaveBeenCalledOnce()
    expect(workspace).not.toHaveBeenCalled()
    expect(press(editor, { key: 'd', code: 'KeyD', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(workspace).toHaveBeenCalledOnce()
    expect(press(editor, { key: 'h', code: 'KeyH', ctrlKey: true, altKey: true }).defaultPrevented).toBe(false)
    expect(host).toHaveBeenCalledOnce()

    outside.focus()
    expect(press(outside, { key: 'h', code: 'KeyH', ctrlKey: true }).defaultPrevented).toBe(false)
    expect(host).toHaveBeenCalledOnce()
    other.focus()
    expect(press(other, { key: 'd', code: 'KeyD', ctrlKey: true }).defaultPrevented).toBe(false)
    expect(workspace).toHaveBeenCalledOnce()

    editor.focus()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    expect(press(editor, { key: 'h', code: 'KeyH', ctrlKey: true }).defaultPrevented).toBe(false)
    expect(host).toHaveBeenCalledOnce()
  })

  it('keeps Desktop macOS layout Ctrl+H outside the Hero scope while the Hero owns it inside', () => {
    const registry = new ShortcutRegistry('desktop', 'macos')
    const host = vi.fn(), layout = vi.fn()
    registry.registerScoped(scopedCommand(HOST_PICK, 'KeyH', host))
    registry.register({
      id: 'layout.focusLeft' as ShortcutCommandId, label: () => 'Focus left', aliases: [],
      defaults: { 'desktop:macos': binding('KeyH', ['control']) }, dispatch: 'local',
      regions: ['page', 'editable'], modals: [], resolve: () => ({ status: 'handled', run: layout }),
    })
    disposeKeyboard = installKeyboard(window, registry, undefined, true)
    const { editor, outside } = mountDom()

    editor.focus()
    expect(press(editor, { key: 'h', code: 'KeyH', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(host).toHaveBeenCalledOnce()
    expect(layout).not.toHaveBeenCalled()
    expect(press(editor, { key: 'h', code: 'KeyH', ctrlKey: true, altKey: true }).defaultPrevented).toBe(false)
    expect(host).toHaveBeenCalledOnce()

    outside.focus()
    expect(press(outside, { key: 'h', code: 'KeyH', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(layout).toHaveBeenCalledOnce()
    expect(host).toHaveBeenCalledOnce()
    expect(press(outside, { key: 'd', code: 'KeyD', ctrlKey: true }).defaultPrevented).toBe(false)
  })
})
