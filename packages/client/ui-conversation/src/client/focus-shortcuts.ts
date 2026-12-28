/** Conversation-owned keyboard commands for composer focus and scrolling. */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ShortcutBinding, ShortcutCommand, ShortcutCommandId, Shortcuts,
} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  conversationScrollTop, isVisibleTarget, resolveComposerFocusTarget, resolveConversationScrollTarget,
  sideOwnersOf, type ConversationFocusTarget, type FocusRegions,
} from './focus-targets.ts'

type BindingModifier = 'primary' | 'control' | 'alt' | 'shift' | 'meta'

/** Localized command labels owned by the Conversation plugin. */
export interface ConversationFocusShortcutLabels {
  readonly focusComposer: () => string
  readonly scrollHalfPageUp: () => string
  readonly scrollHalfPageDown: () => string
  readonly scrollSmallUp: () => string
  readonly scrollSmallDown: () => string
  readonly composerUnavailable: () => string
  /** Optional cross-occurrence announcement hook for blocked composer commands. */
  readonly announceUnavailable?: (target: ConversationFocusTarget, message: string) => void
}

function binding(code: string, modifiers: readonly BindingModifier[]): ShortcutBinding {
  return { code, modifiers }
}

/**
 * Build one command's six per-profile defaults.
 * @param code - physical key code.
 * @param desktop - modifiers for every Desktop platform.
 * @param web - modifiers for every Web platform.
 * @returns defaults for all six runtime/platform profiles.
 */
function defaultsFor(
  code: string,
  desktop: readonly BindingModifier[],
  web: readonly BindingModifier[],
): ShortcutCommand['defaults'] {
  return {
    'desktop:macos': binding(code, desktop),
    'desktop:windows': binding(code, desktop),
    'desktop:linux': binding(code, desktop),
    'web:macos': binding(code, web),
    'web:windows': binding(code, web),
    'web:linux': binding(code, web),
  }
}

/**
 * Resolve the outer frame columns from the focused element's document.
 * @param document - product document containing the shell.
 * @returns the current sidebar and rightbar column elements.
 */
function regionsOf(document: Document): FocusRegions {
  return {
    sidebar: document.querySelector('[data-sidebar-col], [data-sidebar]'),
    rightbar: document.querySelector('[data-rightbar-col], [data-rightbar]'),
  }
}

/**
 * Resolve the input target for a command resolution.
 * @param context - shortcut context supplied by the active adapter.
 * @returns the original target, or live document focus when the adapter has none.
 */
function focusTargetOf(context: Parameters<ShortcutCommand['resolve']>[0]): Element | null {
  if (context.target !== null) return context.target
  return typeof document === 'undefined' ? null : document.activeElement
}

/**
 * Whether a command may own the current keyboard event on this page.
 * @param context - shortcut context supplied by the active adapter.
 * @param allowEditor - allow the scroll target resolver to inspect an editable element.
 * @returns whether the command can try resolving its DOM target.
 */
function ownsPageInput(context: Parameters<ShortcutCommand['resolve']>[0], allowEditor = false): boolean {
  return context.source !== 'iframe' && context.source !== 'webview'
    && (context.region === 'page' || (allowEditor && context.region === 'editable')) && context.modal === null
}

/**
 * Register the Conversation focus and scroll commands.
 * @param shortcuts - effective command registry for this window.
 * @param sessions - live session scopes used to resolve each mounted composer.
 * @param targets - mounted Conversation occurrences.
 * @param labels - localized command labels and unavailable status.
 * @returns disposer releasing all commands.
 */
export function installConversationFocusShortcuts(
  shortcuts: Pick<Shortcuts, 'register'>,
  sessions: ISessions,
  targets: () => readonly ConversationFocusTarget[],
  labels: ConversationFocusShortcutLabels,
): () => void {
  const resolveScroll = (context: Parameters<ShortcutCommand['resolve']>[0], direction: 'up' | 'down',
    amount: 'half-page' | 'small') => {
    if (!ownsPageInput(context, true)) return { status: 'pass' as const }
    const doc = context.target?.ownerDocument
      ?? (typeof globalThis.document === 'undefined' ? undefined : globalThis.document)
    if (doc === undefined) return { status: 'pass' as const }
    const currentTargets = targets()
    const target = resolveConversationScrollTarget(
      focusTargetOf(context), currentTargets, regionsOf(doc), sideOwnersOf(currentTargets),
    )
    if (target === undefined) return { status: 'pass' as const }
    // The main Hero has no transcript. Leave Control+D to its Workspace selector.
    if (direction === 'down' && target.variant === 'main' && target.content.querySelector('[data-hero-workspace]')) {
      return { status: 'pass' as const }
    }
    const scrollport = target.content.querySelector<HTMLElement>('[data-conversation-scroll]')
    if (scrollport === null) return { status: 'pass' as const }
    return {
      status: 'handled' as const,
      run: () => {
        if (!scrollport.isConnected) return
        // The composer keeps focus. Release pending follow or paging before measuring the step.
        scrollport.dispatchEvent(new Event('dsh:conversation-scroll-intent'))
        scrollport.scrollTop = conversationScrollTop(
          scrollport.scrollTop, scrollport.clientHeight, scrollport.scrollHeight, direction, amount,
        )
      },
    }
  }

  const focusComposerCommand: ShortcutCommand = {
    id: 'conversation.focusComposer' as ShortcutCommandId,
    label: labels.focusComposer,
    aliases: ['聚焦输入框', 'focus composer', 'composer'],
    defaults: defaultsFor('KeyI', [], []),
    regions: ['page'],
    modals: [],
    dispatch: 'local',
    unmodified: 'page-only',
    resolve: (context) => {
      if (!ownsPageInput(context)) return { status: 'pass' }
      const doc = context.target?.ownerDocument
        ?? (typeof globalThis.document === 'undefined' ? undefined : globalThis.document)
      if (doc === undefined) return { status: 'pass' }
      const currentTargets = targets()
      const target = resolveComposerFocusTarget(
        focusTargetOf(context), currentTargets, regionsOf(doc), sideOwnersOf(currentTargets),
      )
      if (target === undefined) return { status: 'pass' }
      const focusComposer = target.focusComposer
      if (focusComposer !== undefined) {
        return { status: 'handled', run: () => { focusComposer() } }
      }
      const unavailable = (): { status: 'blocked'; reason: string } => {
        const message = labels.composerUnavailable()
        target.announceUnavailable?.(message)
        labels.announceUnavailable?.(target, message)
        return { status: 'blocked', reason: message }
      }
      const sessionId: SessionId | undefined = target.sessionId
      if (sessionId === undefined) return unavailable()
      const scope = sessions.scope(sessionId)
      const conversation = scope?.get('conversation')
      const editor = target.content.querySelector<HTMLElement>('[data-composer-input]')
      if (scope === undefined || conversation === undefined || editor === null
        || editor.getAttribute('contenteditable') === 'false' || editor.getAttribute('aria-disabled') === 'true'
        || !isVisibleTarget(editor)) {
        return unavailable()
      }
      return {
        status: 'handled',
        run: () => {
          if (sessions.scope(sessionId) !== scope) return
          conversation.input.for(scope).focus()
        },
      }
    },
  }
  const registerScroll = (name: 'scrollHalfPageUp' | 'scrollHalfPageDown' | 'scrollSmallUp' | 'scrollSmallDown',
    code: string, direction: 'up' | 'down', amount: 'half-page' | 'small', aliases: string[]) => shortcuts.register({
    id: `conversation.${name}` as ShortcutCommandId,
    label: labels[name],
    aliases,
    defaults: defaultsFor(code, ['control'], ['primary', 'alt']),
    regions: ['page', 'editable'],
    modals: [],
    dispatch: 'local',
    allowRepeat: amount === 'small',
    resolve: context => resolveScroll(context, direction, amount),
  })
  const disposers = [
    shortcuts.register(focusComposerCommand),
    registerScroll('scrollHalfPageUp', 'KeyU', 'up', 'half-page', ['向上翻页', 'half page up', 'scroll half page up']),
    registerScroll('scrollHalfPageDown', 'KeyD', 'down', 'half-page', ['向下翻页', 'half page down', 'scroll half page down']),
    registerScroll('scrollSmallUp', 'KeyY', 'up', 'small', ['向上小幅滚动', 'scroll up slightly']),
    registerScroll('scrollSmallDown', 'KeyE', 'down', 'small', ['向下小幅滚动', 'scroll down slightly']),
  ]
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}
