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
  readonly focusTranscriptLeft: () => string
  readonly focusTranscriptRight: () => string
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

/** The active pane is authoritative even when several dock panes are visible. */
export interface TranscriptSidebar {
  isExpanded(): boolean
  commandTarget(element: null): { paneId?: string; tabId?: string } | undefined
}

function transcript(target: ConversationFocusTarget): HTMLElement | undefined {
  if (target.sessionId === undefined || target.content.matches('[data-content-phase="hero"]')) return undefined
  const scroll = target.content.querySelector<HTMLElement>('[data-conversation-scroll]')
  return scroll?.closest('[data-conversation-content]') === target.content && isVisibleTarget(scroll) ? scroll : undefined
}

function focusedTranscript(element: Element | null, targets: readonly ConversationFocusTarget[]) {
  if (!element || element.ownerDocument.activeElement !== element
    || element.closest('button, a, [role="button"], [role="textbox"], [data-approval-key], [data-composer-seat]')) return undefined
  const target = targets.find(candidate => candidate.content === element.closest('[data-conversation-content]'))
  if (!target || !transcript(target)?.contains(element)) return undefined
  return resolveConversationScrollTarget(element, [target])
}

function scrollTranscript(port: HTMLElement, direction: 'up' | 'down', amount: 'half-page' | 'small'): void {
  if (!port.isConnected) return
  port.dispatchEvent(new Event('dsh:conversation-scroll-intent'))
  port.scrollTop = conversationScrollTop(port.scrollTop, port.clientHeight, port.scrollHeight, direction, amount)
}

/**
 * Handle Escape and the transcript-only Control+E/Y aliases after local controls.
 * @param shortcuts - keyboard service for this window.
 * @param targets - mounted conversation instances.
 * @param label - localized shortcut reference label.
 * @returns disposer for the reference and listener.
 */
export function installTranscriptKeys(shortcuts: Pick<Shortcuts, 'registerFixed' | 'observeFixedInput' | 'describeBinding'>,
  targets: () => readonly ConversationFocusTarget[], label: () => string): () => void {
  const unregister = shortcuts.registerFixed({ id: 'conversation.focusTranscript' as ShortcutCommandId,
    label, keys: ['Esc'], bindings: [{ code: 'Escape', modifiers: [] }], group: 'input' })
  const unobserve = shortcuts.observeFixedInput((input) => {
    if (input.type !== 'keydown') return
    const { gesture, context } = input
    const editor = context.target
    if (gesture.defaultPrevented || gesture.composing || gesture.alt || gesture.meta || gesture.shift) return
    if (gesture.control) {
      if ((gesture.code !== 'KeyE' && gesture.code !== 'KeyY') || !ownsPageInput(context)) return
      const target = focusedTranscript(editor, targets())
      const port = target && transcript(target)
      if (!port || shortcuts.describeBinding(binding(gesture.code, ['control'])).conflicts.length) return
      input.consume()
      scrollTranscript(port, gesture.code === 'KeyE' ? 'down' : 'up', 'small')
      return
    }
    if (gesture.code !== 'Escape' || gesture.repeat || !ownsPageInput(context, true)
      || !editor?.matches('[data-composer-input][contenteditable="true"]') || editor.ownerDocument.activeElement !== editor
      || editor.closest('[data-approval-key]')) return
    const target = resolveConversationScrollTarget(editor, targets())
    const scroll = target && transcript(target)
    if (!scroll) return
    input.consume()
    scroll.focus({ preventScroll: true })
  })
  return () => { unobserve(); unregister() }
}

/**
 * Register the Conversation focus and scroll commands.
 * @param shortcuts - effective command registry for this window.
 * @param sessions - live session scopes used to resolve each mounted composer.
 * @param targets - mounted Conversation occurrences.
 * @param labels - localized command labels and unavailable status.
 * @param rightbar - active sidebar service, resolved on demand.
 * @returns disposer releasing all commands.
 */
export function installConversationFocusShortcuts(
  shortcuts: Pick<Shortcuts, 'register'>,
  sessions: ISessions,
  targets: () => readonly ConversationFocusTarget[],
  labels: ConversationFocusShortcutLabels,
  rightbar?: () => TranscriptSidebar | undefined,
): () => void {
  const resolveScroll = (context: Parameters<ShortcutCommand['resolve']>[0], direction: 'up' | 'down',
    amount: 'half-page' | 'small') => {
    if (!ownsPageInput(context, amount === 'half-page')) return { status: 'pass' as const }
    const doc = context.target?.ownerDocument
      ?? (typeof globalThis.document === 'undefined' ? undefined : globalThis.document)
    if (doc === undefined) return { status: 'pass' as const }
    const currentTargets = targets()
    const target = amount === 'small' ? focusedTranscript(context.target, currentTargets)
      : resolveConversationScrollTarget(focusTargetOf(context), currentTargets, regionsOf(doc), sideOwnersOf(currentTargets))
    if (target === undefined) return { status: 'pass' as const }
    // The main Hero has no transcript. Leave Control+D to its Workspace selector.
    if (direction === 'down' && target.variant === 'main' && target.content.querySelector('[data-hero-workspace]')) {
      return { status: 'pass' as const }
    }
    const scrollport = target.content.querySelector<HTMLElement>('[data-conversation-scroll]')
    if (scrollport === null) return { status: 'pass' as const }
    return {
      status: 'handled' as const,
      run: () => { scrollTranscript(scrollport, direction, amount) },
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
  const registerHorizontal = (right: boolean) => {
    const name = right ? 'focusTranscriptRight' : 'focusTranscriptLeft'
    return shortcuts.register({
      id: `conversation.${name}` as ShortcutCommandId, label: labels[name], aliases: [],
      defaults: defaultsFor(right ? 'KeyL' : 'KeyH', [], []), regions: ['page'], modals: [],
      dispatch: 'local', unmodified: 'page-only',
      resolve(context) {
        if (!ownsPageInput(context)) return { status: 'pass' }
        const mounted = targets()
        const source = focusedTranscript(context.target, mounted)
        if (source?.variant !== (right ? 'main' : 'embedded')) return { status: 'pass' }
        const sidebar = rightbar?.()
        if (!sidebar?.isExpanded()) return { status: 'pass' }
        const active = sidebar.commandTarget(null)
        if (active?.paneId === undefined) return { status: 'pass' }
        const destinations = mounted.filter(({ content, variant }) => {
          if (content.ownerDocument !== source.content.ownerDocument || variant === source.variant) return false
          if (!right) return true
          const pane = content.closest<HTMLElement>('[data-dockkit-pane], [data-dockkit-float]')
          const tab = content.closest<HTMLElement>('[data-sidebar-right-tab]')
          return (pane?.dataset.dockkitPane ?? pane?.dataset.dockkitFloat) === active.paneId
            && (active.tabId === undefined || tab?.dataset.sidebarRightTab === active.tabId)
        }).map(transcript).filter(scroll => scroll !== undefined)
        const destination = destinations[0]
        if (!destination || destinations.length !== 1) return { status: 'pass' }
        return { status: 'handled', run: () => { destination.focus({ preventScroll: true }) } }
      },
    })
  }
  const registerScroll = (name: 'scrollHalfPageUp' | 'scrollHalfPageDown' | 'scrollSmallUp' | 'scrollSmallDown',
    code: string, direction: 'up' | 'down', amount: 'half-page' | 'small', aliases: string[]) => shortcuts.register({
    id: `conversation.${name}` as ShortcutCommandId,
    label: labels[name],
    aliases,
    defaults: amount === 'small' ? defaultsFor(code, [], []) : defaultsFor(code, ['control'], ['primary', 'alt']),
    regions: amount === 'small' ? ['page'] : ['page', 'editable'],
    ...(amount === 'small' ? { unmodified: 'page-only' as const } : {}),
    modals: [],
    dispatch: 'local',
    allowRepeat: amount === 'small',
    resolve: context => resolveScroll(context, direction, amount),
  })
  const disposers = [
    shortcuts.register(focusComposerCommand),
    registerHorizontal(false), registerHorizontal(true),
    registerScroll('scrollHalfPageUp', 'KeyU', 'up', 'half-page', ['向上翻页', 'half page up', 'scroll half page up']),
    registerScroll('scrollHalfPageDown', 'KeyD', 'down', 'half-page', ['向下翻页', 'half page down', 'scroll half page down']),
    registerScroll('scrollSmallUp', 'KeyK', 'up', 'small', ['向上小幅滚动', 'scroll up slightly']),
    registerScroll('scrollSmallDown', 'KeyJ', 'down', 'small', ['向下小幅滚动', 'scroll down slightly']),
  ]
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}
