// @vitest-environment jsdom
/** Right-sidebar conversation owner elements resolve to the embedded Conversation occurrence they host. */
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  resolveComposerFocusTarget, resolveConversationScrollTarget,
} from '../src/client/focus-targets.ts'

interface TargetFixture {
  readonly variant: 'main' | 'embedded'
  readonly content: HTMLElement
  readonly sessionId: SessionId
}

interface PaneShell {
  readonly pane: HTMLElement
  readonly strip: HTMLElement
  readonly tab: HTMLElement
  readonly title: HTMLElement
  readonly close: HTMLButtonElement
  readonly chrome: HTMLElement
  readonly mode: HTMLButtonElement
  readonly collapse: HTMLButtonElement
  readonly body: HTMLElement
}

interface Fixture {
  readonly targets: readonly TargetFixture[]
  readonly regions: { readonly sidebar: HTMLElement; readonly rightbar: HTMLElement }
  readonly rightbar: HTMLElement
  readonly sidechatTarget: TargetFixture
  readonly subagentTarget: TargetFixture
  readonly sidechat: PaneShell
  readonly subagent: PaneShell
  readonly files: PaneShell
  readonly filesButton: HTMLButtonElement
}

function add(parent: Element, tag: string, attributes: Record<string, string> = {}): HTMLElement {
  const element = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value)
  parent.append(element)
  return element
}

function conversationContent(parent: Element, variant: 'main' | 'embedded', sessionId: string) {
  const content = add(parent, 'div', {
    'data-conversation-content': '',
    'data-conversation-variant': variant,
    'data-conversation-session': sessionId,
    'data-conversation-region': 'chat',
  })
  const scroll = add(content, 'div', { 'data-conversation-scroll': '', tabindex: '-1' })
  const transcript = add(scroll, 'div', { tabindex: '0' })
  const composer = add(scroll, 'div', {
    'data-composer-seat': '', 'data-composer-region': 'composer', 'data-conversation-region': 'composer',
  })
  add(composer, 'div', { 'data-composer-input': '', contenteditable: 'true', tabindex: '0' })
  return { content, scroll, transcript }
}

function paneShell(parent: Element, id: string): PaneShell {
  const pane = add(parent, 'section', { 'data-dockkit-pane': id, tabindex: '-1' })
  const strip = add(pane, 'div', { 'data-dockkit-strip': id, role: 'tablist' })
  const tab = add(strip, 'div', {
    'data-dockkit-tab': `tab-${id}`, role: 'tab', 'aria-selected': 'true', tabindex: '0',
  })
  const title = add(tab, 'span', {
    'data-sidebar-right-tab': `tab-${id}`, 'data-sidebar-right-occurrence': `occurrence-${id}`,
  })
  const close = add(tab, 'button', {
    'data-dockkit-tab-close': `tab-${id}`, 'aria-label': `Close ${id}`,
  }) as HTMLButtonElement
  const chrome = add(strip, 'div', { 'data-dockkit-strip-chrome': '' })
  const mode = add(chrome, 'button', {
    'data-sidebar-right-mode': 'fullscreen', 'aria-label': `Fullscreen ${id}`,
  }) as HTMLButtonElement
  const collapse = add(chrome, 'button', {
    'data-sidebar-right-toggle': '', 'aria-label': `Collapse ${id}`,
  }) as HTMLButtonElement
  const body = add(pane, 'div', { 'data-dockkit-pane-body': '' })
  return { pane, strip, tab, title, close, chrome, mode, collapse, body }
}

function fixture(): Fixture {
  document.body.replaceChildren()
  const sidebar = add(document.body, 'aside', { 'data-sidebar': '' })
  const main = conversationContent(document.body, 'main', 'session-main')
  const rightbar = add(document.body, 'div', { 'data-rightbar-col': '' })
  const panel = add(rightbar, 'div', {
    'data-sidebar-right-session': 'session-main',
    'data-sidebar-right-panel': 'push',
    'data-sidebar-right-open': '',
  })

  const sidechat = paneShell(panel, 'sidechat-pane')
  const sidechatWrapper = add(sidechat.body, 'div', { 'data-sidechat': '', 'data-sidebar-chat': '' })
  const sidechatContent = conversationContent(sidechatWrapper, 'embedded', 'session-sidechat')

  const subagent = paneShell(panel, 'subagent-pane')
  const subagentWrapper = add(subagent.body, 'div', { 'data-sidebar-chat': '' })
  const subagentContent = conversationContent(subagentWrapper, 'embedded', 'session-subagent')

  const files = paneShell(panel, 'files-pane')
  const filesButton = add(files.body, 'button', { 'data-file-page': '' }) as HTMLButtonElement

  const mainTarget: TargetFixture = {
    variant: 'main', content: main.content, sessionId: 'session-main' as SessionId,
  }
  const sidechatTarget: TargetFixture = {
    variant: 'embedded', content: sidechatContent.content, sessionId: 'session-sidechat' as SessionId,
  }
  const subagentTarget: TargetFixture = {
    variant: 'embedded', content: subagentContent.content, sessionId: 'session-subagent' as SessionId,
  }
  return {
    targets: [mainTarget, sidechatTarget, subagentTarget],
    regions: { sidebar, rightbar },
    rightbar,
    sidechatTarget,
    subagentTarget,
    sidechat,
    subagent,
    files,
    filesButton,
  }
}

afterEach(() => { document.body.replaceChildren() })

describe('right-sidebar conversation owner mapping', () => {
  it('maps sidechat pane, header, and control elements to its embedded Conversation target', () => {
    const f = fixture()
    for (const element of [
      f.sidechat.pane, f.sidechat.strip, f.sidechat.tab, f.sidechat.title, f.sidechat.close,
      f.sidechat.chrome, f.sidechat.mode, f.sidechat.collapse,
    ]) {
      expect(resolveComposerFocusTarget(element, f.targets, f.regions)).toBe(f.sidechatTarget)
      expect(resolveConversationScrollTarget(element, f.targets, f.regions)).toBe(f.sidechatTarget)
    }
  })

  it('maps subagent pane, header, and control elements to its embedded Conversation target', () => {
    const f = fixture()
    for (const element of [
      f.subagent.pane, f.subagent.strip, f.subagent.tab, f.subagent.title, f.subagent.close,
      f.subagent.chrome, f.subagent.mode, f.subagent.collapse,
    ]) {
      expect(resolveComposerFocusTarget(element, f.targets, f.regions)).toBe(f.subagentTarget)
      expect(resolveConversationScrollTarget(element, f.targets, f.regions)).toBe(f.subagentTarget)
    }
  })

  it('leaves non-conversation right-sidebar panes, headers, controls, and the column unresolved', () => {
    const f = fixture()
    for (const element of [
      f.rightbar, f.files.pane, f.files.strip, f.files.tab, f.files.title, f.files.close,
      f.files.chrome, f.files.mode, f.files.collapse, f.filesButton,
    ]) {
      expect(resolveComposerFocusTarget(element, f.targets, f.regions)).toBeUndefined()
      expect(resolveConversationScrollTarget(element, f.targets, f.regions)).toBeUndefined()
    }
  })
})
