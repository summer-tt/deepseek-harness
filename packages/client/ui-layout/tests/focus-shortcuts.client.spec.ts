// @vitest-environment jsdom
/** layout.focusLeft/Right: page movement and composer-to-composer switching. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-layout/client'
import { ShortcutRegistry } from '../../shortcuts/src/client/registry.ts'
import { bench, owners } from './bench.client.ts'
import { type createLayoutStore, LAYOUT_WIDTHS_STORAGE_KEY } from '../src/client/stores.ts'

const TEMPLATE = `
<aside data-sidebar><div data-sidebar-item role="treeitem" aria-selected="true" tabindex="0"></div></aside>
<div data-main-col><div data-conversation-content data-conversation-variant="main" data-conversation-region="chat">
  <div data-conversation-scroll tabindex="-1"></div><input data-probe="input" /><textarea data-probe="textarea"></textarea>
  <div data-probe="editable" contenteditable="true" tabindex="0"></div>
  <div data-composer-seat data-composer-region="composer" data-conversation-region="composer"><div data-composer-overlay><input data-probe="overlay" /></div><div data-composer-card tabindex="-1"><div data-composer-input contenteditable="true" tabindex="0">main draft</div></div></div>
</div></div>
<div data-sidebar-right-session="session-main" data-sidebar-right-panel="push" data-sidebar-right-open>
  <div data-dockkit-pane="pane-active" data-dockkit-pane-active><div data-dockkit-tab="tab-active" data-sidebar-right-tab="tab-active">
    <div data-sidebar-right-occurrence="occ-active"><div data-sidechat data-sidebar-chat>
      <div data-conversation-content data-conversation-variant="embedded" data-conversation-region="chat">
        <div data-conversation-scroll tabindex="-1"></div>
        <div data-composer-seat data-composer-region="composer" data-conversation-region="composer"><div data-composer-card tabindex="-1"><div data-composer-input contenteditable="true" tabindex="0">side draft</div></div></div>
      </div>
    </div></div>
  </div></div>
</div>`
beforeEach(() => { document.body.replaceChildren(); vi.stubGlobal('innerWidth', 1920) })
afterEach(async () => {
  try { for (const owner of owners) await owner.dispose() } finally {
    owners.clear(); document.body.replaceChildren(); localStorage.clear(); vi.unstubAllGlobals()
  }
})
function dom() {
  document.body.innerHTML = TEMPLATE
  const q = (selector: string): HTMLElement => {
    const element = document.querySelector<HTMLElement>(selector)
    if (element === null) throw new Error(`${selector} is missing`)
    return element
  }
  const activePane = q('[data-dockkit-pane="pane-active"]')
  const other = activePane.cloneNode(true) as HTMLElement
  other.removeAttribute('data-dockkit-pane-active')
  other.setAttribute('data-dockkit-pane', 'pane-other')
  other.querySelector('[data-dockkit-tab]')!.setAttribute('data-dockkit-tab', 'tab-other')
  other.querySelector('[data-sidebar-right-tab]')!.setAttribute('data-sidebar-right-tab', 'tab-other')
  other.querySelector('[data-sidebar-right-occurrence]')!.setAttribute('data-sidebar-right-occurrence', 'occ-other')
  other.querySelector('[data-composer-input]')!.textContent = 'other draft'
  activePane.parentElement!.append(other)
  return {
    sidebarItem: q('[data-sidebar-item]'), mainContent: q('[data-conversation-variant="main"]'),
    mainScroll: q('[data-conversation-variant="main"] [data-conversation-scroll]'),
    mainInput: q('[data-conversation-variant="main"] [data-composer-input]'),
    sideScroll: q('[data-dockkit-pane="pane-active"] [data-conversation-scroll]'),
    sideInput: q('[data-dockkit-pane="pane-active"] [data-composer-input]'),
    otherInput: q('[data-dockkit-pane="pane-other"] [data-composer-input]'), activePane,
  }
}
async function setup(options: { expanded?: boolean; paneId?: string } = {}) {
  const fixture = dom()
  const state = { expanded: options.expanded ?? true, paneId: options.paneId ?? 'pane-active' }
  const face = {
    state, toggleExpanded: vi.fn(), isExpanded: () => state.expanded, active: () => ({ id: 'tab-active' }),
    commandTarget: () => ({ paneId: state.paneId, tabId: state.paneId === 'pane-other' ? 'tab-other' : 'tab-active', host: 'dock' }),
    focusedTarget: () => undefined,
  }
  const { ctx, slots } = await bench()
  ctx.provide('sidebarRight', face as never)
  const shortcuts = ctx.get('shortcuts')
  if (shortcuts === undefined) throw new Error('shortcuts service is unavailable')
  const register = vi.spyOn(shortcuts, 'register')
  await ctx.plugin({ inject: [...inject], apply }).await()
  const commands = new Map<string, ShortcutCommand>()
  for (const [registered] of register.mock.calls) commands.set(registered.id, registered)
  const command = (id: string): ShortcutCommand => {
    const value = commands.get(id)
    if (value === undefined) throw new Error(`${id} was not registered`)
    return value
  }
  const layout = (slots.entries('root')[0]!.store as ReturnType<typeof createLayoutStore>).create()
  return { ...fixture, state, face, command, layout }
}
function registries(command: (id: string) => ShortcutCommand, runtime: 'desktop' | 'web' = 'desktop') {
  const registry = new ShortcutRegistry(runtime, 'macos')
  registry.register(command('layout.focusLeft')); registry.register(command('layout.focusRight'))
  return registry
}
interface Press { control?: boolean; meta?: boolean; alt?: boolean; composing?: boolean; repeat?: boolean; region?: 'page' | 'editable' | 'terminal'; modal?: string | null }
function press(registry: ShortcutRegistry, target: Element, code: string, keys: Press = {}) {
  const { region = 'editable', modal = null, ...gesture } = keys
  return registry.dispatch({
    code, control: false, alt: false, shift: false, meta: false, repeat: false, composing: false, defaultPrevented: false, ...gesture,
  }, { region, target, modal }, vi.fn())
}
function handled(registry: ShortcutRegistry, target: HTMLElement, code: string, keys: Press = {}) {
  target.focus()
  expect(press(registry, target, code, keys).status).toBe('handled')
  return document.activeElement
}
function blocked(registry: ShortcutRegistry, target: HTMLElement, code: string, keys: Press = {}) {
  target.focus()
  expect(press(registry, target, code, keys).status).toBe('pass')
  expect(document.activeElement).toBe(target)
}

describe('right sidebar width shortcuts', () => {
  const keys = { control: true, alt: true }
  it.each(['desktop', 'web'] as const)('resizes from both composers on %s without moving focus', async (runtime) => {
    const { mainInput, sideInput, command, layout } = await setup()
    const widen = runtime === 'web' ? 'ArrowLeft' : 'KeyH'
    const narrow = runtime === 'web' ? 'ArrowRight' : 'KeyL'
    layout.actions.openRightbar(true, false)
    for (const platform of ['macos', 'windows', 'linux'] as const) {
      const registry = new ShortcutRegistry(runtime, platform)
      registry.register(command('layout.focusLeft'))
      registry.register(command('layout.focusRight'))
      registry.register(command('layout.widenRightbar'))
      registry.register(command('layout.narrowRightbar'))
      layout.actions.setRightbar(600)
      expect(handled(registry, mainInput, widen, keys)).toBe(mainInput)
      expect(handled(registry, mainInput, widen, { ...keys, repeat: true })).toBe(mainInput)
      expect(layout.getSnapshot().layoutInfo.rightbar).toBe(664)
      expect(handled(registry, sideInput, narrow, keys)).toBe(sideInput)
      expect(JSON.parse(localStorage.getItem(LAYOUT_WIDTHS_STORAGE_KEY)!)).toMatchObject({ rightbar: 632 })
    }
  })

  it('respects visible limits, saved widths, input guards and custom bindings', async () => {
    const { mainInput, command, layout } = await setup()
    const registry = new ShortcutRegistry('web', 'macos')
    const widen = command('layout.widenRightbar')
    registry.register(widen)
    registry.register(command('layout.narrowRightbar'))
    const width = () => layout.getSnapshot().layoutInfo.rightbar
    blocked(registry, mainInput, 'ArrowLeft', keys)
    layout.actions.openRightbar(true, true)
    blocked(registry, mainInput, 'ArrowLeft', keys)
    layout.actions.openRightbar(true, false)
    layout.actions.setRightbar(900)
    layout.actions.setViewportWidth(1000)
    blocked(registry, mainInput, 'ArrowRight', { ...keys, composing: true })
    blocked(registry, mainInput, 'ArrowRight', { ...keys, modal: 'settings' })
    blocked(registry, mainInput, 'ArrowRight', { ...keys, region: 'terminal' })
    blocked(registry, document.querySelector('textarea')!, 'ArrowRight', keys)
    handled(registry, mainInput, 'ArrowLeft', keys)
    expect(width()).toBe(900)
    handled(registry, mainInput, 'ArrowRight', keys)
    expect(width()).toBe(568)
    layout.actions.setRightbar(310)
    handled(registry, mainInput, 'ArrowRight', keys)
    expect(width()).toBe(300)
    registry.configure({ ...registry.config.getSnapshot(), revision: 'resize' as never,
      document: { schemaVersion: 1, profiles: { 'web:macos': { [widen.id]: { code: 'KeyI', modifiers: ['meta', 'alt'] } } } } })
    blocked(registry, mainInput, 'ArrowLeft', keys)
    handled(registry, document.body, 'KeyI', { meta: true, alt: true, region: 'page' })
    expect(width()).toBe(332)
  })
})

describe('layout.focusLeft/Right', () => {
  it('registers Desktop control and Web primary+alt defaults', async () => {
    const { command } = await setup()
    for (const [id, code] of [['layout.focusLeft', 'KeyH'], ['layout.focusRight', 'KeyL']] as const) {
      for (const platform of ['macos', 'windows', 'linux'] as const) {
        expect(command(id).defaults[`desktop:${platform}`]).toMatchObject({ code, modifiers: ['control'] })
        expect(command(id).defaults[`web:${platform}`]).toMatchObject({ code, modifiers: ['primary', 'alt'] })
      }
    }
  })
  it.each(['desktop', 'web'] as const)('switches main and active side composers with %s bindings', async (runtime) => {
    const { mainInput, sideInput, face, command } = await setup()
    const registry = registries(command, runtime)
    const modifiers = runtime === 'desktop' ? { control: true } : { meta: true, alt: true }
    expect(handled(registry, mainInput, 'KeyL', modifiers)).toBe(sideInput)
    expect([mainInput.textContent, sideInput.textContent]).toEqual(['main draft', 'side draft'])
    expect(face.toggleExpanded).not.toHaveBeenCalled()
    expect(handled(registry, sideInput, 'KeyH', modifiers)).toBe(mainInput)
  })
  it('keeps page focus movement across sidebar, main, and rightbar', async () => {
    const { sidebarItem, mainScroll, sideScroll, command } = await setup()
    const registry = registries(command)
    const page = { region: 'page' as const, control: true }
    const moves: [HTMLElement, string, HTMLElement][] = [
      [mainScroll, 'KeyL', sideScroll], [sideScroll, 'KeyH', mainScroll], [sidebarItem, 'KeyL', mainScroll],
      [mainScroll, 'KeyH', sidebarItem], [sidebarItem, 'KeyH', sidebarItem], [sideScroll, 'KeyL', sideScroll],
    ]
    for (const [target, code, expected] of moves) expect(handled(registry, target, code, page)).toBe(expected)
  })
  it('leaves other editable directions, controls, overlays, modals, and IME alone', async () => {
    const { mainInput, sideInput, mainContent, command } = await setup()
    const registry = registries(command)
    blocked(registry, mainInput, 'KeyH', { control: true })
    blocked(registry, sideInput, 'KeyL', { control: true })
    for (const control of mainContent.querySelectorAll<HTMLElement>('[data-probe]')) {
      for (const code of ['KeyL', 'KeyH'] as const) blocked(registry, control, code, { control: true })
    }
    blocked(registry, mainInput, 'KeyL', { control: true, composing: true })
    blocked(registry, mainInput, 'KeyL', { control: true, modal: 'settings' })
  })
  it('does not open a collapsed rightbar or fall back without a usable corresponding composer', async () => {
    const { mainInput, sideInput, otherInput, activePane, state, face, command } = await setup()
    const registry = registries(command)
    state.expanded = false
    blocked(registry, mainInput, 'KeyL', { control: true })
    expect(face.toggleExpanded).not.toHaveBeenCalled()
    state.expanded = true
    sideInput.setAttribute('contenteditable', 'false')
    blocked(registry, mainInput, 'KeyL', { control: true })
    sideInput.setAttribute('contenteditable', 'true')
    activePane.hidden = true
    blocked(registry, mainInput, 'KeyL', { control: true })
    expect(document.activeElement).not.toBe(otherInput)
    activePane.hidden = false
    mainInput.setAttribute('contenteditable', 'false')
    blocked(registry, sideInput, 'KeyH', { control: true })
  })
  it('follows commandTarget across multiple panes and tabs', async () => {
    const { mainInput, sideInput, otherInput, state, command } = await setup()
    const registry = registries(command)
    expect(handled(registry, mainInput, 'KeyL', { control: true })).toBe(sideInput)
    state.paneId = 'pane-other'
    expect(handled(registry, mainInput, 'KeyL', { control: true })).toBe(otherInput)
  })
  it('honors customized and cleared layout focus bindings', async () => {
    const { mainInput, sideInput, command } = await setup()
    const registry = registries(command)
    registry.configure({
      ...registry.config.getSnapshot(), revision: 'custom-layout-focus' as never,
      document: { schemaVersion: 1, profiles: { 'desktop:macos': {
        'layout.focusRight': { code: 'KeyJ', modifiers: ['control'] }, 'layout.focusLeft': null,
      } } },
    })
    blocked(registry, mainInput, 'KeyL', { control: true })
    expect(handled(registry, mainInput, 'KeyJ', { control: true })).toBe(sideInput)
    blocked(registry, sideInput, 'KeyH', { control: true })
  })
})
