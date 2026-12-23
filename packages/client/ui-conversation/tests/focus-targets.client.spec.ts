// @vitest-environment jsdom
/** Pure focus-target resolution for composer focus and half-page scrolling. */
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  resolveComposerFocusTarget, resolveConversationScrollTarget,
} from '../src/client/focus-targets.ts'

interface ConversationTargetFixture {
  readonly variant: 'main' | 'embedded'
  readonly content: HTMLElement
}

interface Fixture {
  readonly main: ConversationTargetFixture
  readonly embedded: ConversationTargetFixture
  readonly targets: readonly ConversationTargetFixture[]
  readonly sidebar: HTMLElement
  readonly rightbar: HTMLElement
  readonly regions: { readonly sidebar: HTMLElement; readonly rightbar: HTMLElement }
  readonly mainBody: HTMLElement
  readonly embeddedBody: HTMLElement
  readonly mainComposer: HTMLElement
  readonly embeddedComposer: HTMLElement
  readonly mainInput: HTMLInputElement
  readonly sidebarButton: HTMLButtonElement
  readonly sidebarInput: HTMLInputElement
  readonly rightbarButton: HTMLButtonElement
  readonly terminal: HTMLElement
  readonly iframe: HTMLIFrameElement
  readonly webview: HTMLElement
  readonly menu: HTMLElement
  readonly modalButton: HTMLButtonElement
}

function append(tag: string, parent: Element, attributes: Record<string, string> = {}): HTMLElement {
  const element = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value)
  parent.append(element)
  return element
}

function fixture(): Fixture {
  document.body.replaceChildren()
  const sidebar = append('aside', document.body, { 'data-sidebar': '' })
  const rightbar = append('div', document.body, { 'data-rightbar': '' })
  const mainRoot = append('div', document.body, {
    'data-conversation-content': '', 'data-conversation-variant': 'main', 'data-conversation-region': 'chat',
  })
  const mainBody = append('div', mainRoot, { tabindex: '0' })
  const mainComposer = append('div', mainRoot, {
    'data-composer-seat': '', 'data-composer-region': 'composer', 'data-conversation-region': 'composer',
  })
  append('div', mainComposer, { contenteditable: 'true' })
  const mainInput = append('input', mainComposer) as HTMLInputElement

  const sidePane = append('div', rightbar, { 'data-dockkit-pane': 'sidechat' })
  const sideWrapper = append('div', sidePane, { 'data-sidebar-chat': '', 'data-sidechat': '' })
  const embeddedRoot = append('div', sideWrapper, {
    'data-conversation-content': '', 'data-conversation-variant': 'embedded', 'data-conversation-region': 'chat',
  })
  const embeddedBody = append('div', embeddedRoot, { tabindex: '0' })
  const embeddedComposer = append('div', embeddedRoot, {
    'data-composer-seat': '', 'data-composer-region': 'composer', 'data-conversation-region': 'composer',
  })
  append('div', embeddedComposer, { contenteditable: 'true' })

  const sidebarButton = append('button', sidebar) as HTMLButtonElement
  const sidebarInput = append('input', sidebar) as HTMLInputElement
  const rightbarButton = append('button', sidePane) as HTMLButtonElement
  const terminal = append('div', sidePane, { class: 'xterm' })
  const iframe = append('iframe', document.body) as HTMLIFrameElement
  const webview = append('webview', document.body)
  const menu = append('div', document.body, { 'data-menu-popup': '' })
  const modal = append('div', document.body, { role: 'dialog', 'aria-modal': 'true' })
  const modalButton = append('button', modal) as HTMLButtonElement

  return {
    main: { variant: 'main', content: mainRoot },
    embedded: { variant: 'embedded', content: embeddedRoot },
    targets: [
      { variant: 'main', content: mainRoot },
      { variant: 'embedded', content: embeddedRoot },
    ],
    sidebar,
    rightbar,
    regions: { sidebar, rightbar },
    mainBody,
    embeddedBody,
    mainComposer,
    embeddedComposer,
    mainInput,
    sidebarButton,
    sidebarInput,
    rightbarButton,
    terminal,
    iframe,
    webview,
    menu,
    modalButton,
  }
}

afterEach(() => { document.body.replaceChildren() })

describe('resolveComposerFocusTarget', () => {
  it('selects the owning conversation composer for main and embedded conversation bodies', () => {
    const f = fixture()
    expect(resolveComposerFocusTarget(f.mainBody, f.targets, f.regions)).toBe(f.targets[0])
    expect(resolveComposerFocusTarget(f.embeddedBody, f.targets, f.regions)).toBe(f.targets[1])
  })

  it('falls back to the main composer for the left sidebar', () => {
    const f = fixture()
    expect(resolveComposerFocusTarget(f.sidebar, f.targets, f.regions)).toBe(f.targets[0])
    expect(resolveComposerFocusTarget(f.sidebarButton, f.targets, f.regions)).toBe(f.targets[0])
  })

  it('does not target the main composer from a non-conversation right-sidebar pane', () => {
    const f = fixture()
    expect(resolveComposerFocusTarget(f.rightbar, f.targets, f.regions)).toBeUndefined()
    expect(resolveComposerFocusTarget(f.rightbarButton, f.targets, f.regions)).toBeUndefined()
    expect(resolveComposerFocusTarget(f.terminal, f.targets, f.regions)).toBeUndefined()
  })

  it('resolves ordinary buttons inside a composer card only for composer focus', () => {
    const f = fixture()
    const main = { variant: 'main' as const, content: f.main.content, sessionId: 'main-session' as SessionId }
    const embedded = { variant: 'embedded' as const, content: f.embedded.content, sessionId: 'embedded-session' as SessionId }
    const cardButton = (parent: HTMLElement, attributes: Record<string, string> = {}, type = 'button') => {
      const card = append('div', parent, { 'data-composer-card': '' })
      return append('button', card, { type, tabindex: '0', ...attributes }) as HTMLButtonElement
    }
    const mainButton = cardButton(f.mainComposer)
    const embeddedButton = cardButton(f.embeddedComposer, { 'aria-haspopup': 'dialog', 'aria-expanded': 'false' })
    const menuButton = cardButton(f.mainComposer, { 'aria-haspopup': 'menu', 'aria-expanded': 'false' })
    expect(resolveComposerFocusTarget(mainButton, [main, embedded], f.regions)).toBe(main)
    expect(resolveComposerFocusTarget(embeddedButton, [main, embedded], f.regions)).toBe(embedded)
    expect(resolveComposerFocusTarget(menuButton, [main, embedded], f.regions)).toBe(main)
    expect(resolveConversationScrollTarget(mainButton, [main, embedded], f.regions)).toBeUndefined()
    mainButton.setAttribute('aria-expanded', 'true')
    expect(resolveComposerFocusTarget(mainButton, [main, embedded], f.regions)).toBeUndefined()
    mainButton.setAttribute('aria-expanded', 'false')
    mainButton.setAttribute('type', 'submit')
    expect(resolveComposerFocusTarget(mainButton, [main, embedded], f.regions)).toBeUndefined()
    mainButton.setAttribute('type', 'reset')
    expect(resolveComposerFocusTarget(mainButton, [main, embedded], f.regions)).toBeUndefined()
    mainButton.setAttribute('type', 'button')
    mainButton.disabled = true
    expect(resolveComposerFocusTarget(mainButton, [main, embedded], f.regions)).toBeUndefined()
  })

  it.each([
    ['main composer editor', (f: Fixture) => f.mainComposer.querySelector<HTMLElement>('[contenteditable="true"]')!],
    ['embedded composer editor', (f: Fixture) => f.embeddedComposer.querySelector<HTMLElement>('[contenteditable="true"]')!],
    ['input inside main composer', (f: Fixture) => f.mainInput],
    ['input inside left sidebar', (f: Fixture) => f.sidebarInput],
    ['terminal', (f: Fixture) => f.terminal],
    ['iframe', (f: Fixture) => f.iframe],
    ['webview', (f: Fixture) => f.webview],
    ['menu popup', (f: Fixture) => f.menu],
    ['modal control', (f: Fixture) => f.modalButton],
  ] as const)('does not execute from %s', (_label, pick) => {
    const f = fixture()
    expect(resolveComposerFocusTarget(pick(f), f.targets, f.regions)).toBeUndefined()
  })

  it('ignores absent, disconnected, and out-of-region focus', () => {
    const f = fixture()
    const detached = document.createElement('button')
    expect(resolveComposerFocusTarget(null, f.targets, f.regions)).toBeUndefined()
    expect(resolveComposerFocusTarget(detached, f.targets, f.regions)).toBeUndefined()
    expect(resolveComposerFocusTarget(document.body, f.targets, f.regions)).toBeUndefined()
    expect(resolveComposerFocusTarget(document.documentElement, f.targets, f.regions)).toBeUndefined()
  })
})

describe('resolveConversationScrollTarget', () => {
  it('selects only the conversation whose content owns focus', () => {
    const f = fixture()
    expect(resolveConversationScrollTarget(f.mainBody, f.targets, f.regions)).toBe(f.targets[0])
    expect(resolveConversationScrollTarget(f.embeddedBody, f.targets, f.regions)).toBe(f.targets[1])
  })

  it('leaves the left sidebar, composer, terminal, inputs, modal, and non-conversation right sidebar to local input', () => {
    const f = fixture()
    for (const element of [
      f.sidebar, f.sidebarButton, f.sidebarInput, f.mainComposer, f.embeddedComposer, f.mainInput,
      f.rightbar, f.rightbarButton, f.terminal, f.iframe, f.webview, f.menu, f.modalButton,
    ]) {
      expect(resolveConversationScrollTarget(element, f.targets, f.regions)).toBeUndefined()
    }
    expect(resolveConversationScrollTarget(null, f.targets, f.regions)).toBeUndefined()
    expect(resolveConversationScrollTarget(document.body, f.targets, f.regions)).toBeUndefined()
    expect(resolveConversationScrollTarget(document.documentElement, f.targets, f.regions)).toBeUndefined()
  })
})

it.each(['composer', 'scroll'] as const)(
  'falls back to the unique visible session main target from document background for %s resolution',
  (kind) => {
    const f = fixture()
    type Target = { variant: 'main' | 'embedded'; content: Element; sessionId?: SessionId }
    const resolve = (element: Element | null | undefined, targets: readonly Target[]) =>
      kind === 'composer'
        ? resolveComposerFocusTarget(element, targets, f.regions)
        : resolveConversationScrollTarget(element, targets, f.regions)
    const main: Target = { variant: 'main', content: f.main.content, sessionId: 'main-session' as SessionId }
    const embedded: Target = { variant: 'embedded', content: f.embedded.content, sessionId: 'embedded-session' as SessionId }
    const secondMain: Target = {
      variant: 'main',
      content: append('div', document.body, { 'data-conversation-content': '', 'data-conversation-variant': 'main' }),
      sessionId: 'second-session' as SessionId,
    }
    expect(resolve(document.body, [main, embedded])).toBe(main)
    expect(resolve(document.documentElement, [main, embedded])).toBe(main)
    expect(resolve(document.body, [embedded])).toBeUndefined()
    expect(resolve(document.body, [{ variant: 'main', content: f.main.content }])).toBeUndefined()
    expect(resolve(document.body, [main, secondMain])).toBeUndefined()
    expect(resolve(document.documentElement, [main, secondMain])).toBeUndefined()
    main.content.setAttribute('hidden', '')
    expect(resolve(document.body, [main, embedded])).toBeUndefined()
    main.content.removeAttribute('hidden')
    main.content.setAttribute('inert', '')
    expect(resolve(document.body, [main, embedded])).toBeUndefined()
    main.content.removeAttribute('inert')
    const disconnected: Target = {
      variant: 'main',
      content: main.content.cloneNode(true) as HTMLElement,
      sessionId: 'disconnected-session' as SessionId,
    }
    expect(resolve(document.body, [disconnected, embedded])).toBeUndefined()
    expect(resolve(f.rightbarButton, [main, embedded])).toBeUndefined()
    expect(resolve(f.embeddedBody, [main, embedded])).toBe(embedded)
  },
)
