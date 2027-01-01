// @vitest-environment jsdom
/** Public layout navigation actions; the migrated focus and resize commands are not registered here. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ILayout } from '@deepseek-ai/dsh-client-ui-layout/client'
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

function focusMove(service: ILayout, target: Element | null, direction: 'left' | 'right', editable: boolean) {
  if (typeof service.prepareFocusMove !== 'function') throw new Error('ctx.layout.prepareFocusMove is unavailable')
  return service.prepareFocusMove(target, direction, editable)
}

function resizeAction(service: ILayout, delta: number) {
  if (typeof service.prepareRightbarResize !== 'function') throw new Error('ctx.layout.prepareRightbarResize is unavailable')
  return service.prepareRightbarResize(delta)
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
  const registeredIds = register.mock.calls.map(([entry]) => entry.id)
  const service = ctx.get('layout')
  if (service === undefined) throw new Error('layout service is unavailable')
  const store = (slots.entries('root')[0]!.store as ReturnType<typeof createLayoutStore>).create()
  return { ...fixture, state, face, registeredIds, service, store }
}

describe('layout command registration', () => {
  it('registers only the sidebar toggle and leaves focus and resize commands to the keyboard plugin', async () => {
    const { registeredIds } = await setup()
    expect(registeredIds).toEqual(['sidebar.left.toggle'])
  })

  it('exposes the optional public navigation actions on ctx.layout', async () => {
    const { service } = await setup()
    expect(service.prepareFocusMove).toBeTypeOf('function')
    expect(service.prepareRightbarResize).toBeTypeOf('function')
  })
})

describe('prepareRightbarResize', () => {
  it('resizes by the caller delta, persists the width, and keeps focus in place', async () => {
    const { mainInput, sideInput, service, store } = await setup()
    const width = () => store.getSnapshot().layoutInfo.rightbar
    store.actions.openRightbar(true, false)
    store.actions.setRightbar(600)
    mainInput.focus()
    const widen = resizeAction(service, 32)
    expect(widen).toBeTypeOf('function')
    widen!()
    expect(width()).toBe(632)
    expect(document.activeElement).toBe(mainInput)
    const widenAgain = resizeAction(service, 32)
    expect(widenAgain).toBeTypeOf('function')
    widenAgain!()
    expect(width()).toBe(664)
    sideInput.focus()
    const narrow = resizeAction(service, -32)
    expect(narrow).toBeTypeOf('function')
    narrow!()
    expect(width()).toBe(632)
    expect(document.activeElement).toBe(sideInput)
    expect(JSON.parse(localStorage.getItem(LAYOUT_WIDTHS_STORAGE_KEY)!)).toMatchObject({ rightbar: 632 })
  })

  it('honors the frame geometry limits and returns an empty action at a saturated boundary', async () => {
    const { service, store } = await setup()
    const width = () => store.getSnapshot().layoutInfo.rightbar
    store.actions.openRightbar(true, false)
    store.actions.setRightbar(900)
    store.actions.setViewportWidth(1000)
    const widen = resizeAction(service, 32)
    expect(widen).toBeTypeOf('function')
    widen!()
    expect(width()).toBe(900)
    const narrow = resizeAction(service, -32)
    expect(narrow).toBeTypeOf('function')
    narrow!()
    expect(width()).toBe(568)
    store.actions.setRightbar(310)
    const atFloor = resizeAction(service, -32)
    expect(atFloor).toBeTypeOf('function')
    atFloor!()
    expect(width()).toBe(300)
  })

  it('applies the caller delta instead of a fixed keyboard step', async () => {
    const { service, store } = await setup()
    store.actions.openRightbar(true, false)
    store.actions.setRightbar(600)
    const widen = resizeAction(service, 16)
    expect(widen).toBeTypeOf('function')
    widen!()
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(616)
  })

  it('returns no action while the rightbar is hidden, fullscreen, or has no fit width', async () => {
    const { service, store } = await setup()
    expect(resizeAction(service, 32)).toBeUndefined()
    store.actions.openRightbar(true, true)
    expect(resizeAction(service, 32)).toBeUndefined()
    store.actions.openRightbar(true, false)
    expect(resizeAction(service, 32)).toBeTypeOf('function')
    store.actions.setViewportWidth(455)
    expect(resizeAction(service, 32)).toBeUndefined()
    expect(resizeAction(service, -32)).toBeUndefined()
    store.actions.closeRightbar()
    store.actions.setViewportWidth(1920)
    expect(resizeAction(service, 32)).toBeUndefined()
  })

  it('re-checks the view before running a captured resize action', async () => {
    const { service, store } = await setup()
    const width = () => store.getSnapshot().layoutInfo.rightbar
    store.actions.openRightbar(true, false)
    store.actions.setRightbar(600)
    const hidden = resizeAction(service, 32)
    expect(hidden).toBeTypeOf('function')
    store.actions.closeRightbar()
    hidden!()
    expect(width()).toBe(600)
    store.actions.openRightbar(true, false)
    const fullscreen = resizeAction(service, 32)
    expect(fullscreen).toBeTypeOf('function')
    store.actions.openRightbar(true, true)
    fullscreen!()
    expect(width()).toBe(600)
    store.actions.openRightbar(true, false)
    const squeezed = resizeAction(service, 32)
    expect(squeezed).toBeTypeOf('function')
    store.actions.setViewportWidth(455)
    squeezed!()
    expect(width()).toBe(600)
  })
})

describe('prepareFocusMove', () => {
  it('moves between main and active rightbar composers and keeps drafts and panel state', async () => {
    const { mainInput, sideInput, face, service } = await setup()
    const events: string[] = []
    mainInput.addEventListener('dsh:focus-composer', () => events.push('main'))
    sideInput.addEventListener('dsh:focus-composer', () => events.push('side'))
    mainInput.focus()
    const right = focusMove(service, mainInput, 'right', true)
    expect(right).toBeTypeOf('function')
    right!()
    expect(document.activeElement).toBe(sideInput)
    expect(events).toEqual(['side'])
    expect([mainInput.textContent, sideInput.textContent]).toEqual(['main draft', 'side draft'])
    expect(face.toggleExpanded).not.toHaveBeenCalled()
    const left = focusMove(service, sideInput, 'left', true)
    expect(left).toBeTypeOf('function')
    left!()
    expect(document.activeElement).toBe(mainInput)
    expect(events).toEqual(['side', 'main'])
  })

  it('keeps page focus movement across sidebar, main, and rightbar with empty boundary actions', async () => {
    const { sidebarItem, mainScroll, sideScroll, service } = await setup()
    const moves: [HTMLElement, 'left' | 'right', HTMLElement][] = [
      [mainScroll, 'right', sideScroll], [sideScroll, 'left', mainScroll], [sidebarItem, 'right', mainScroll],
      [mainScroll, 'left', sidebarItem], [sidebarItem, 'left', sidebarItem], [sideScroll, 'right', sideScroll],
    ]
    for (const [target, direction, expected] of moves) {
      target.focus()
      const action = focusMove(service, target, direction, false)
      expect(action).toBeTypeOf('function')
      action!()
      expect(document.activeElement).toBe(expected)
    }
  })

  it('uses live focus for a null target and refuses when no element can be focused', async () => {
    const { sidebarItem, mainScroll, service } = await setup()
    mainScroll.focus()
    const fromFocus = focusMove(service, null, 'left', false)
    expect(fromFocus).toBeTypeOf('function')
    fromFocus!()
    expect(document.activeElement).toBe(sidebarItem)
    const activeElement = vi.spyOn(Document.prototype, 'activeElement', 'get').mockReturnValue(null)
    try {
      expect(focusMove(service, null, 'right', false)).toBeUndefined()
      expect(focusMove(service, null, 'right', true)).toBeUndefined()
    } finally { activeElement.mockRestore() }
  })

  it('leaves other editable directions and non-composer controls alone', async () => {
    const { mainInput, sideInput, mainContent, service } = await setup()
    expect(focusMove(service, mainInput, 'left', true)).toBeUndefined()
    expect(focusMove(service, sideInput, 'right', true)).toBeUndefined()
    for (const control of mainContent.querySelectorAll<HTMLElement>('[data-probe]')) {
      for (const direction of ['left', 'right'] as const) {
        expect(focusMove(service, control, direction, true)).toBeUndefined()
      }
    }
  })

  it('refuses targets guarded by modal, menu, iframe, webview, or inert ancestors', async () => {
    const { mainContent, service } = await setup()
    const make = (prepare: () => Element): Element => {
      const target = prepare()
      mainContent.append(target)
      return target
    }
    const nested = (tag: string, prepare: (guard: Element) => void): Element => make(() => {
      const guard = document.createElement(tag)
      prepare(guard)
      const target = document.createElement('button')
      guard.append(target)
      return guard
    })
    const guarded: Element[] = [
      nested('div', (guard) => { guard.setAttribute('role', 'dialog'); guard.setAttribute('aria-modal', 'true') }),
      nested('div', (guard) => { guard.setAttribute('data-menu-popup', '') }),
      nested('div', (guard) => { guard.setAttribute('role', 'menu') }),
      nested('div', (guard) => { guard.setAttribute('inert', '') }),
      make(() => document.createElement('iframe')),
      make(() => document.createElement('webview')),
    ]
    for (const guard of guarded) {
      const target = guard.matches('iframe, webview') ? guard : guard.querySelector('button')!
      expect(focusMove(service, target, 'right', false)).toBeUndefined()
      expect(focusMove(service, target, 'left', false)).toBeUndefined()
    }
  })

  it('keeps collapsed panels and unusable editors from becoming destinations', async () => {
    const { mainInput, sideInput, activePane, state, face, service } = await setup()
    state.expanded = false
    expect(focusMove(service, mainInput, 'right', true)).toBeUndefined()
    expect(face.toggleExpanded).not.toHaveBeenCalled()
    state.expanded = true
    sideInput.setAttribute('contenteditable', 'false')
    expect(focusMove(service, mainInput, 'right', true)).toBeUndefined()
    sideInput.setAttribute('contenteditable', 'true')
    activePane.hidden = true
    expect(focusMove(service, mainInput, 'right', true)).toBeUndefined()
    activePane.hidden = false
    mainInput.setAttribute('contenteditable', 'false')
    expect(focusMove(service, sideInput, 'left', true)).toBeUndefined()
    mainInput.setAttribute('contenteditable', 'true')
  })

  it('targets the current pane and refuses a captured move after the active pane changes', async () => {
    const { mainInput, sideInput, otherInput, state, service } = await setup()
    mainInput.focus()
    const side = focusMove(service, mainInput, 'right', true)
    expect(side).toBeTypeOf('function')
    side!()
    expect(document.activeElement).toBe(sideInput)
    state.paneId = 'pane-other'
    const nextPane = focusMove(service, mainInput, 'right', true)
    expect(nextPane).toBeTypeOf('function')
    nextPane!()
    expect(document.activeElement).toBe(otherInput)

    mainInput.focus()
    state.paneId = 'pane-active'
    const stale = focusMove(service, mainInput, 'right', true)
    expect(stale).toBeTypeOf('function')
    state.paneId = 'pane-other'
    stale!()
    expect(document.activeElement).toBe(mainInput)
  })

  it('re-checks the live panel state before running a captured composer move', async () => {
    const { mainInput, state, service } = await setup()
    mainInput.focus()
    const move = focusMove(service, mainInput, 'right', true)
    expect(move).toBeTypeOf('function')
    state.expanded = false
    move!()
    expect(document.activeElement).toBe(mainInput)
  })
})
