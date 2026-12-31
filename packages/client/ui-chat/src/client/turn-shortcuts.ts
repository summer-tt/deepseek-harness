/** Navigation commands for the Turn rail of the focused Conversation. */
import type { ShortcutCommand, ShortcutCommandId, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ChatTurnTarget } from './contract/slots.ts'
import type { TurnRailCommand } from './chat/turn-rail-items.ts'

const PROTECTED_LAYER = [
  '.xterm', 'iframe', 'webview', '[data-composer-overlay]', '[hidden]', '[aria-hidden="true"]',
  '[role="dialog"][aria-modal="true"]', '[data-menu-popup]', '[role="menu"]', '[inert]',
].join(', ')

const PROTECTED_SELECTOR = [
  PROTECTED_LAYER, 'input', 'textarea', 'select', '[contenteditable]:not([contenteditable="false"])',
  '[data-composer-input]', '[data-composer-seat]', '[data-composer-card]',
  '[data-composer-region="composer"]', '[data-conversation-region="composer"]',
].join(', ')

/**
 * Handle consecutive presses only while the same transcript retains focus.
 * @param shortcuts - Window keyboard service.
 * @param targets - Mounted Chat views.
 * @param pendingSequence - Asks whether another plugin awaits the next key of a sequence on this target.
 * @returns Disposer for the input observer.
 */
export function installTranscriptJumps(shortcuts: Pick<Shortcuts, 'observeFixedInput' | 'describeBinding'>,
  targets: ReadonlySet<ChatTurnTarget>, pendingSequence: (target: Element) => boolean = () => false): () => void {
  let pending: { view: ChatTurnTarget; target: Element; until: number } | undefined
  return shortcuts.observeFixedInput((input) => {
    const previous = pending
    pending = undefined
    if (input.type === 'reset') return
    const { context, gesture } = input
    const { target } = context
    if (gesture.code !== 'KeyG' || gesture.repeat || gesture.defaultPrevented || gesture.composing
      || gesture.alt || gesture.control || gesture.meta || context.modal !== null || context.region !== 'page'
      || context.source === 'iframe' || context.source === 'webview' || !target?.isConnected
      || target.ownerDocument.activeElement !== target || pendingSequence(target) || target.closest(PROTECTED_SELECTOR)
      || target.closest('button, a, [role="button"], [role="textbox"], [data-approval-key], .monaco-editor, .cm-editor')) return
    const port = target.closest('[data-conversation-scroll]')
    if (!port || shortcuts.describeBinding({ code: 'KeyG', modifiers: gesture.shift ? ['shift'] : [] }).conflicts.length) return
    const view = [...targets].find(({ element }) => element.closest('[data-conversation-scroll]') === port
      && !element.closest(PROTECTED_LAYER))
    if (!view) return
    input.consume()
    const now = performance.now()
    if (gesture.shift) view.jumpToEdge('end')
    else if (previous?.view === view && previous.target === target && now < previous.until) view.jumpToEdge('start')
    else pending = { view, target, until: now + 2000 }
  })
}

/**
 * Register Turn navigation for the mounted Chat views.
 * @param shortcuts - window shortcut registry.
 * @param turnTargets - live views including embedded occurrences.
 * @param t - Chat label translator.
 * @returns the disposer for all four commands.
 */
export function installTurnShortcuts(shortcuts: Pick<Shortcuts, 'register'>, turnTargets: ReadonlySet<ChatTurnTarget>,
  t: (key: `chat.turn.${TurnRailCommand}` | 'chat.toBottom') => string): () => void {
  const resolveTurnTarget = (element: Element | null, editable: boolean): ChatTurnTarget | undefined => {
    const mounted = [...turnTargets].filter(target => target.element.isConnected)
    if (editable) {
      if (!element?.isConnected || !element.matches('[data-composer-input][contenteditable="true"]')
        || element.closest(PROTECTED_LAYER) || element.getAttribute('aria-disabled') === 'true') return undefined
      const content = element.closest('[data-conversation-content]')
      if (content === null) return undefined
      return mounted.find(target => target.element.closest('[data-conversation-content]') === content)
    }
    if (element !== null && element.isConnected) {
      if (element.closest(PROTECTED_SELECTOR) !== null) return undefined
      const direct = mounted.find(target => target.element.contains(element))
      if (direct !== undefined) return direct
      const content = element.closest('[data-conversation-content]')
      if (content !== null) return mounted.find(target => content.contains(target.element))
      const owner = element.ownerDocument
      if (element !== owner.body && element !== owner.documentElement) return undefined
    }
    const mains = mounted.filter(target => target.occurrence === 'main')
    return mains.length === 1 ? mains[0] : undefined
  }
  const commands = [
    {
      command: 'previous', code: 'ArrowUp',
      aliases: ['上一轮', '上一条提问', 'previous turn', 'previous prompt', '轮次导航', 'turn navigation'],
    },
    {
      command: 'next', code: 'ArrowDown',
      aliases: ['下一轮', '下一条提问', 'next turn', 'next prompt', '轮次导航', 'turn navigation'],
    },
    {
      command: 'first', code: 'Home',
      aliases: ['第一轮', '首轮', 'first turn', '轮次导航', 'turn navigation'],
    },
    {
      command: 'last', code: 'End',
      aliases: ['最后一轮', '末轮', '最新提问', 'last turn', '轮次导航', 'turn navigation'],
    },
  ] as const
  const disposers: (() => void)[] = []
  const dispose = (): void => { for (const off of disposers.splice(0).reverse()) off() }
  try {
    for (const entry of commands) {
      const id = `chat.turn.${entry.command}` as const
      const command: ShortcutCommand = {
        id: id as ShortcutCommandId,
        label: () => t(entry.command === 'last' ? 'chat.toBottom' : id),
        aliases: entry.aliases,
        defaults: {
          'desktop:macos': { code: entry.code, modifiers: ['control'] },
          'desktop:windows': { code: entry.code, modifiers: ['control'] },
          'desktop:linux': { code: entry.code, modifiers: ['control'] },
          'web:macos': { code: entry.code, modifiers: ['primary', 'shift'] },
          'web:windows': { code: entry.code, modifiers: ['primary', 'shift'] },
          'web:linux': { code: entry.code, modifiers: ['primary', 'shift'] },
        },
        regions: ['page', 'editable'],
        modals: [],
        dispatch: 'local',
        resolve: (context) => {
          if (context.source === 'iframe' || context.source === 'webview') return { status: 'pass' }
          const target = resolveTurnTarget(context.target, context.region === 'editable')
          if (target === undefined) return { status: 'pass' }
          return { status: 'handled', run: () => { target.navigate(entry.command) } }
        },
      }
      disposers.push(shortcuts.register(command))
    }
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}
