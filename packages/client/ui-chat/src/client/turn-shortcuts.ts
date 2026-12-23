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
 * Register Turn navigation for the mounted Chat views.
 * @param shortcuts - window shortcut registry.
 * @param turnTargets - live views including embedded occurrences.
 * @param t - Chat label translator.
 * @returns the disposer for all four commands.
 */
export function installTurnShortcuts(shortcuts: Pick<Shortcuts, 'register'>, turnTargets: ReadonlySet<ChatTurnTarget>,
  t: (key: `chat.turn.${TurnRailCommand}`) => string): () => void {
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
      const adjacent = entry.command === 'previous' || entry.command === 'next'
      const command: ShortcutCommand = {
        id: id as ShortcutCommandId,
        label: () => t(id),
        aliases: entry.aliases,
        defaults: {
          'desktop:macos': { code: entry.code, modifiers: ['control'] },
          'desktop:windows': { code: entry.code, modifiers: ['control'] },
          'desktop:linux': { code: entry.code, modifiers: ['control'] },
          'web:macos': { code: entry.code, modifiers: ['primary', 'shift'] },
          'web:windows': { code: entry.code, modifiers: ['primary', 'shift'] },
          'web:linux': { code: entry.code, modifiers: ['primary', 'shift'] },
        },
        regions: adjacent ? ['page', 'editable'] : ['page'],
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
