// @vitest-environment jsdom
/** Follow-up contracts: sessionless main composer targets and rightbar side-owner resolution. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  resolveComposerFocusTarget, resolveConversationScrollTarget,
} from '../src/client/focus-targets.ts'

function append(tag: string, parent: Element, attributes: Record<string, string> = {}): HTMLElement {
  const element = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value)
  parent.append(element)
  return element
}

afterEach(() => { document.body.replaceChildren() })

describe('focus-targets follow-up', () => {
  it('resolves a sessionless main target carrying a focusComposer callback', () => {
    const sidebar = append('aside', document.body, { 'data-sidebar': '' })
    const mainContent = append('div', document.body, {
      'data-conversation-content': '', 'data-conversation-variant': 'main',
    })
    const mainBody = append('div', mainContent, { tabindex: '0' })
    const sidebarButton = append('button', sidebar)
    const focusComposer = vi.fn(() => true)
    const sessionless = { variant: 'main' as const, content: mainContent, focusComposer }
    const targets = [sessionless]

    expect(resolveComposerFocusTarget(mainBody, targets, { sidebar })).toBe(sessionless)
    expect(resolveComposerFocusTarget(sidebarButton, targets, { sidebar })).toBe(sessionless)
    expect(resolveConversationScrollTarget(mainBody, targets, { sidebar })).toBe(sessionless)
  })

  it('maps rightbar sidechat and subagent pane/header/control elements through the sideOwner map', () => {
    const rightbar = append('div', document.body, { 'data-rightbar-col': '' })
    const mainContent = append('div', document.body, {
      'data-conversation-content': '', 'data-conversation-variant': 'main',
    })
    const main = { variant: 'main' as const, content: mainContent }

    const sidePane = append('div', rightbar, { 'data-dockkit-pane': 'sidechat' })
    const sideHeader = append('header', sidePane, { 'data-dockkit-strip': 'sidechat' })
    const sideTab = append('div', sideHeader, { 'data-dockkit-tab': 'sidechat-tab' })
    const sideHeaderControl = append('button', sideTab)
    const sideBody = append('div', sidePane, { 'data-dockkit-pane-body': '' })
    const sideWrapper = append('div', sideBody, { 'data-sidebar-chat': '', 'data-sidechat': '' })
    const sideContent = append('div', sideWrapper, {
      'data-conversation-content': '', 'data-conversation-variant': 'embedded',
    })
    const sideBodyControl = append('button', sideWrapper)
    const sideTarget = { variant: 'embedded' as const, content: sideContent, sessionId: 'side' as SessionId }

    const floatPane = append('div', rightbar, { 'data-dockkit-float': 'subagent' })
    const floatHeader = append('header', floatPane, { 'data-dockkit-float-title': '' })
    const floatControl = append('button', floatHeader)
    const subWrapper = append('div', floatPane, { 'data-sidebar-chat': '' })
    const subContent = append('div', subWrapper, {
      'data-conversation-content': '', 'data-conversation-variant': 'embedded',
    })
    const subTarget = { variant: 'embedded' as const, content: subContent, sessionId: 'sub' as SessionId }

    const filesPane = append('section', rightbar, { 'data-dockkit-pane': 'files' })
    const filesHeaderControl = append('button', append('header', filesPane))
    const targets = [main, sideTarget, subTarget]
    const regions = { rightbar }
    const sideOwner = new Map<Element, typeof sideTarget | typeof subTarget>([
      [sidePane, sideTarget],
      [sideTab, sideTarget],
      [floatPane, subTarget],
    ])

    for (const focus of [sidePane, sideHeader, sideTab, sideHeaderControl, sideBodyControl]) {
      expect(resolveComposerFocusTarget(focus, targets, regions, sideOwner)).toBe(sideTarget)
      expect(resolveConversationScrollTarget(focus, targets, regions, sideOwner)).toBe(sideTarget)
    }
    for (const focus of [floatPane, floatHeader, floatControl]) {
      expect(resolveComposerFocusTarget(focus, targets, regions, sideOwner)).toBe(subTarget)
      expect(resolveConversationScrollTarget(focus, targets, regions, sideOwner)).toBe(subTarget)
    }
    expect(resolveComposerFocusTarget(filesHeaderControl, targets, regions, sideOwner)).toBeUndefined()
    expect(resolveConversationScrollTarget(filesHeaderControl, targets, regions, sideOwner)).toBeUndefined()
  })
})
