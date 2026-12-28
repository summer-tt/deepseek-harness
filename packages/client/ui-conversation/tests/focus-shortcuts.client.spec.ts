// @vitest-environment jsdom
/** Sessionless Conversation targets focus through their registered focusComposer callback. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ShortcutCommand, ShortcutContext, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { installConversationFocusShortcuts } from '../src/client/focus-shortcuts.ts'

afterEach(() => { document.body.replaceChildren() })

describe('conversation focus shortcuts', () => {
  it('uses a sessionless target focusComposer without requiring a Session scope', () => {
    const mainContent = document.createElement('div')
    mainContent.dataset.conversationContent = ''
    mainContent.dataset.conversationVariant = 'main'
    const body = document.createElement('div')
    body.tabIndex = 0
    mainContent.append(body)
    document.body.append(mainContent)

    const focusComposer = vi.fn(() => true)
    const target = { variant: 'main' as const, content: mainContent, focusComposer }
    const commands = new Map<string, ShortcutCommand>()
    const shortcuts = {
      register: (command: ShortcutCommand) => {
        commands.set(command.id, command)
        return () => { commands.delete(command.id) }
      },
    } as Pick<Shortcuts, 'register'>
    const scope = vi.fn()
    const sessions = { scope } as unknown as ISessions
    const dispose = installConversationFocusShortcuts(shortcuts, sessions, () => [target], {
      focusComposer: () => 'Focus composer',
      scrollHalfPageUp: () => 'Half page up',
      scrollHalfPageDown: () => 'Half page down',
      focusTranscriptLeft: () => 'Focus main transcript', focusTranscriptRight: () => 'Focus right transcript',
      scrollSmallUp: () => 'Scroll up slightly', scrollSmallDown: () => 'Scroll down slightly',
      composerUnavailable: () => 'Composer unavailable',
    })
    try {
      const command = commands.get('conversation.focusComposer')
      if (command === undefined) throw new Error('conversation.focusComposer was not registered')
      const context: ShortcutContext = { source: 'keyboard', region: 'page', modal: null, target: body }
      const resolution = command.resolve(context)
      expect(resolution.status).toBe('handled')
      if (resolution.status !== 'handled') throw new Error('sessionless target was blocked')
      expect(scope).not.toHaveBeenCalled()
      resolution.run()
      expect(focusComposer).toHaveBeenCalledOnce()
    } finally {
      dispose()
    }
  })

  it('announces composerUnavailable through the target callback or the shortcut status live region', () => {
    const mainContent = document.createElement('div')
    mainContent.dataset.conversationContent = ''
    mainContent.dataset.conversationVariant = 'main'
    const body = document.createElement('div')
    body.tabIndex = 0
    mainContent.append(body)
    const status = document.createElement('div')
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')
    status.dataset.conversationShortcutStatus = ''
    mainContent.append(status)
    document.body.append(mainContent)

    const announceUnavailable = vi.fn()
    const target = {
      variant: 'main' as const,
      content: mainContent,
      sessionId: 's1' as SessionId,
      announceUnavailable,
    }
    const commands = new Map<string, ShortcutCommand>()
    const shortcuts = {
      register: (command: ShortcutCommand) => {
        commands.set(command.id, command)
        return () => { commands.delete(command.id) }
      },
    } as Pick<Shortcuts, 'register'>
    const sessions = { scope: vi.fn(() => undefined) } as unknown as ISessions
    const dispose = installConversationFocusShortcuts(shortcuts, sessions, () => [target], {
      focusComposer: () => 'Focus composer',
      scrollHalfPageUp: () => 'Half page up',
      scrollHalfPageDown: () => 'Half page down',
      focusTranscriptLeft: () => 'Focus main transcript', focusTranscriptRight: () => 'Focus right transcript',
      scrollSmallUp: () => 'Scroll up slightly', scrollSmallDown: () => 'Scroll down slightly',
      composerUnavailable: () => 'Composer unavailable',
    })
    try {
      const command = commands.get('conversation.focusComposer')
      if (command === undefined) throw new Error('conversation.focusComposer was not registered')
      const context: ShortcutContext = { source: 'keyboard', region: 'page', modal: null, target: body }
      const resolution = command.resolve(context)
      expect(resolution).toEqual({ status: 'blocked', reason: 'Composer unavailable' })
      const callbackAnnounced = announceUnavailable.mock.calls.some(([message]) => message === 'Composer unavailable')
      const domAnnounced = (status.textContent ?? '').includes('Composer unavailable')
      expect(callbackAnnounced || domAnnounced).toBe(true)
      if (callbackAnnounced) expect(announceUnavailable).toHaveBeenLastCalledWith('Composer unavailable')
    } finally {
      dispose()
    }
  })
})
