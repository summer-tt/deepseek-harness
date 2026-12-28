// @vitest-environment jsdom
/** Sessionless main Conversation targets run their own composer focus callback from the focus command. */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ShortcutCommand, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { installConversationFocusShortcuts } from '../src/client/focus-shortcuts.ts'
import type { ConversationFocusTarget } from '../src/client/focus-targets.ts'

type TargetWithFocus = ConversationFocusTarget & { readonly focusComposer?: () => void }

const labels = {
  focusComposer: () => 'Focus composer',
  scrollHalfPageUp: () => 'Scroll half page up',
  scrollHalfPageDown: () => 'Scroll half page down',
  focusTranscriptLeft: () => 'Focus main transcript', focusTranscriptRight: () => 'Focus right transcript',
  scrollSmallUp: () => 'Scroll up slightly', scrollSmallDown: () => 'Scroll down slightly',
  composerUnavailable: () => 'Composer unavailable',
}

interface Bench {
  readonly targets: TargetWithFocus[]
  readonly commands: Map<ShortcutCommandId, ShortcutCommand>
  readonly scope: Mock<ISessions['scope']>
  readonly dispose: () => void
  readonly content: HTMLDivElement
  readonly body: HTMLDivElement
  readonly sidebar: HTMLElement
  readonly context: (target: Element | null) => Parameters<ShortcutCommand['resolve']>[0]
}

function bench(): Bench {
  document.body.replaceChildren()
  const sidebar = document.createElement('aside')
  sidebar.setAttribute('data-sidebar', '')
  const content = document.createElement('div')
  content.setAttribute('data-conversation-content', '')
  content.setAttribute('data-conversation-variant', 'main')
  content.setAttribute('data-conversation-region', 'chat')
  const body = document.createElement('div')
  body.tabIndex = 0
  content.append(body)
  document.body.append(sidebar, content)

  const targets: TargetWithFocus[] = []
  const commands = new Map<ShortcutCommandId, ShortcutCommand>()
  const scope = vi.fn<ISessions['scope']>()
  const dispose = installConversationFocusShortcuts(
    {
      register: (command) => {
        commands.set(command.id, command)
        return () => { commands.delete(command.id) }
      },
    },
    { scope } as never,
    () => targets,
    labels,
  )
  return {
    targets,
    commands,
    scope,
    dispose,
    content,
    body,
    sidebar,
    context: target => ({ region: 'page', modal: null, target }),
  }
}

function focusCommand(b: Bench): ShortcutCommand {
  const command = b.commands.get('conversation.focusComposer' as ShortcutCommandId)
  if (command === undefined) throw new Error('Expected the focus composer command')
  return command
}

afterEach(() => { document.body.replaceChildren() })

describe('sessionless focus composer command', () => {
  it('runs the main target focusComposer callback instead of blocking on a missing session id', () => {
    const b = bench()
    const focusComposer = vi.fn()
    b.targets.push({ variant: 'main', content: b.content, focusComposer })

    const resolution = focusCommand(b).resolve(b.context(b.body))
    expect(focusComposer).not.toHaveBeenCalled()
    expect(resolution).toMatchObject({ status: 'handled' })
    if (resolution.status !== 'handled') return
    resolution.run()
    expect(focusComposer).toHaveBeenCalledOnce()
    expect(b.scope).not.toHaveBeenCalled()
  })

  it('runs the main target focusComposer callback when focus falls back from the left sidebar', () => {
    const b = bench()
    const focusComposer = vi.fn()
    const opener = document.createElement('button')
    b.sidebar.append(opener)
    b.targets.push({ variant: 'main', content: b.content, focusComposer })

    const resolution = focusCommand(b).resolve(b.context(opener))
    expect(resolution).toMatchObject({ status: 'handled' })
    if (resolution.status !== 'handled') return
    resolution.run()
    expect(focusComposer).toHaveBeenCalledOnce()
    expect(b.scope).not.toHaveBeenCalled()
  })

  it('keeps a sessionless target without a focusComposer callback blocked as unavailable', () => {
    const b = bench()
    b.targets.push({ variant: 'main', content: b.content })
    expect(focusCommand(b).resolve(b.context(b.body))).toEqual({
      status: 'blocked', reason: 'Composer unavailable',
    })
  })

  it('does not take over document background focus for a sessionless target', () => {
    const b = bench()
    const focusComposer = vi.fn()
    b.targets.push({ variant: 'main', content: b.content, focusComposer })
    expect(focusCommand(b).resolve(b.context(document.body))).toEqual({ status: 'pass' })
    expect(focusCommand(b).resolve(b.context(document.documentElement))).toEqual({ status: 'pass' })
    expect(focusComposer).not.toHaveBeenCalled()
  })
})
