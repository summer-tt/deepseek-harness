/** Local stop command for the focused Conversation's live turn, with the native double-Escape sequence. */
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ShortcutCatalogEntry, ShortcutCommandId, ShortcutContext, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { UiSession } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { StopSequence } from './stop-sequence.ts'

const id = 'response.stop' as ShortcutCommandId
const fallbackKeys = ['Esc', 'Esc'] as const

type StopBinding = NonNullable<ShortcutCatalogEntry['binding']>

function overlapsUnmodifiedEscape(binding: StopBinding): boolean {
  return binding.modifiers.length === 0 && (binding.code === 'Escape' || binding.secondCode === 'Escape')
}

function isSingleUnmodifiedEscape(binding: StopBinding): boolean {
  return binding.code === 'Escape' && binding.secondCode === undefined && binding.modifiers.length === 0
}

interface StopLocation {
  readonly sessionId: SessionId
  readonly binding: SessionBinding
  readonly region: Element
  readonly turnSource: ObservableSnapshot<number | undefined>
}

function locateStop(sessions: ISessions,
  openTurn: (binding: SessionBinding) => ObservableSnapshot<number | undefined>,
  context: ShortcutContext): StopLocation | undefined {
  const { target, source, region, modal } = context
  if (!target?.isConnected || target.ownerDocument.activeElement !== target || modal !== null
    || (source !== undefined && source !== 'keyboard') || region === 'terminal'
    || target.closest('[data-approval-key], iframe, webview, .xterm, [inert], [data-menu-popup], [role="menu"]')) {
    return undefined
  }
  const occurrence = target.closest<HTMLElement>('[data-conversation-session]')
  const area = target.closest('[data-conversation-region]')
  if (occurrence === null || area === null || !occurrence.contains(area)
    || (region === 'editable' && !target.matches('[data-composer-input]'))) return undefined
  const sessionId = occurrence.dataset.conversationSession as SessionId
  const binding = sessions.binding(sessionId)
  if (binding === undefined) return undefined
  return { sessionId, binding, region: area, turnSource: openTurn(binding) }
}

function currentStopTurn(location: StopLocation, uiSession: UiSession): number | undefined {
  const session = location.binding.session.getSnapshot()
  if (!session.running || session.removed
    || (session.subagent !== null && session.subagent.address.mode !== 'continuable')
    || uiSession.pendingInteractions.getSnapshot().has(location.sessionId)) return undefined
  return location.turnSource.getSnapshot()
}

/**
 * Route the editable shortcut and native double Escape through the same cancellation used by the stop button.
 * @param shortcuts - command registry, effective catalog, configuration, fixed input ownership, sequence interval, and input observer.
 * @param sessions - live Session identities and lifecycle sources.
 * @param openTurn - current-turn source for a live Session binding.
 * @param uiSession - effective pending interaction of each Session.
 * @param cancel - scoped stop operation that preserves Queue and reports failures.
 * @param label - localized Stop label.
 * @param showKeys - update the stop button tooltip when the binding changes.
 * @returns disposer releasing the command, tooltip subscription, input observer, pending watches, and timer.
 */
export function installStopShortcut(
  shortcuts: Pick<Shortcuts, 'register' | 'catalog' | 'config' | 'fixedCatalog' | 'observeFixedInput' | 'stopSequenceMs'>,
  sessions: ISessions,
  openTurn: (binding: SessionBinding) => ObservableSnapshot<number | undefined>,
  uiSession: UiSession,
  cancel: (sessionId: SessionId) => void,
  label: () => string,
  showKeys: (keys: readonly string[]) => void,
): () => void {
  const disposeCommand = shortcuts.register({
    id, label, aliases: ['stop response', '停止生成'], dispatch: 'local',
    regions: ['page', 'editable'], modals: [], defaults: {}, fallbackKeys,
    resolve(context) {
      const location = locateStop(sessions, openTurn, context)
      if (location === undefined || currentStopTurn(location, uiSession) === undefined) return { status: 'pass' }
      return { status: 'handled', run: () => { cancel(location.sessionId) } }
    },
  })
  let unwatch = (): void => {}
  const sequence = new StopSequence(() => shortcuts.stopSequenceMs, () => {
    unwatch()
    unwatch = (): void => {}
  })
  const reset = (): void => { sequence.reset() }
  const readState = (): { fallback: boolean; inputEscapeOwned: boolean; keys: readonly string[] } => {
    const catalog = shortcuts.catalog.getSnapshot()
    const entry = catalog.find(row => row.id === id)
    const unbound = entry !== undefined && entry.binding === null && !entry.modified
      && entry.issue === null && entry.conflicts.length === 0
    const fallback = unbound && shortcuts.config.getSnapshot().status === 'ready'
      && !catalog.some(row => row.id !== id && row.binding !== null && row.issue === null
        && row.conflicts.length === 0 && overlapsUnmodifiedEscape(row.binding))
    const keys = entry === undefined || entry.issue !== null || entry.conflicts.length > 0 ? []
      : entry.binding === null ? (fallback ? entry.keys : []) : entry.keys
    const inputEscapeOwned = shortcuts.fixedCatalog.getSnapshot().some(row =>
      row.group === 'input' && row.bindings.some(isSingleUnmodifiedEscape))
    return { fallback, inputEscapeOwned, keys }
  }
  let mode = readState()
  showKeys(mode.keys)
  const refresh = (): void => {
    const next = readState()
    if (next.fallback !== mode.fallback || next.inputEscapeOwned !== mode.inputEscapeOwned) reset()
    mode = next
    showKeys(next.keys)
  }
  const unsubscribeCatalog = shortcuts.catalog.subscribe(refresh)
  const unsubscribeFixed = shortcuts.fixedCatalog.subscribe(refresh)
  const off = shortcuts.observeFixedInput((input) => {
    if (input.type === 'reset') { reset(); return }
    const { gesture, context } = input
    if (gesture.code !== 'Escape' || gesture.secondCode !== undefined || gesture.repeat || gesture.composing
      || gesture.defaultPrevented || gesture.control || gesture.alt || gesture.shift || gesture.meta
      || context.modal !== null || context.region === 'terminal' || context.target === null
      || !mode.fallback || (context.region === 'editable' && mode.inputEscapeOwned)) {
      reset(); return
    }
    const location = locateStop(sessions, openTurn, context)
    if (location === undefined) { reset(); return }
    const turn = currentStopTurn(location, uiSession)
    if (turn === undefined) { reset(); return }
    input.consume()
    const stopped = sequence.press({ sessionId: location.sessionId, turn, generation: location.binding,
      region: location.region, cancel: () => { cancel(location.sessionId) } })
    if (stopped) return
    const changed = (): void => {
      if (sessions.binding(location.sessionId) !== location.binding
        || currentStopTurn(location, uiSession) !== turn) reset()
    }
    const disposers = [location.turnSource.subscribe(changed), location.binding.session.subscribe(changed),
      uiSession.pendingInteractions.subscribe(changed)]
    unwatch = () => { for (const dispose of disposers) dispose() }
  })
  return () => { off(); reset(); unsubscribeCatalog(); unsubscribeFixed(); disposeCommand(); showKeys([]) }
}
