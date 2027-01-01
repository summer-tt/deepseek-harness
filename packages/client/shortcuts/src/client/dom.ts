/** Main-document keyboard adapter for capture in editors and window bubbling. */
import { modalSelector, observeComposition } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ShortcutContext, ShortcutFixedInput, ShortcutGesture } from './types.ts'
import type { ShortcutRegistry } from './registry.ts'
import type { ShortcutPlatform, ShortcutRuntime } from '../protocol.ts'

/**
 * Detect the visiting device, never the server operating system.
 * @param document - product document, marked by Electron preload when present.
 * @param navigator - browser device identification.
 * @returns explicit runtime and platform for default resolution.
 */
export function detectEnvironment(document: Document, navigator: Navigator): {
  runtime: ShortcutRuntime
  platform: ShortcutPlatform
} {
  const desktop = document.documentElement.dataset.platform
  const device = desktop ?? navigator.platform
  return { runtime: desktop === undefined ? 'web' : 'desktop',
    platform: /darwin|mac|iphone|ipad/iu.test(device) ? 'macos' : /win/iu.test(device) ? 'windows' : 'linux' }
}

function gestureOf(event: KeyboardEvent, composing: boolean): ShortcutGesture {
  return { code: event.code, control: event.ctrlKey, alt: event.altKey, shift: event.shiftKey,
    meta: event.metaKey, repeat: event.repeat, composing, defaultPrevented: event.defaultPrevented }
}

/**
 * Install document composition tracking, modal-cache invalidation, and DOM dispatch.
 * @param window - input window owned by the client plugin.
 * @param shortcuts - command registry for this window.
 * @param fixed - optional fixed-sequence consumer after local controls.
 * @param native - native input owns configurable bindings except local commands.
 * @returns disposer releasing every listener, the modal observer, and cached nodes.
 */
export function installKeyboard(window: Window, shortcuts: Pick<ShortcutRegistry, 'dispatch' | 'runtime' | 'platform'>,
  fixed?: (input: ShortcutFixedInput) => void, native = false): () => void {
  const document = window.document
  const composition = observeComposition(document)
  let pending = false
  let pendingTimer: number | undefined
  const reset = (): void => { fixed?.({ type: 'reset' }) }
  let deadKey = false
  let dialogs: NodeListOf<HTMLElement> | undefined
  const blur = (): void => { deadKey = false; reset() }
  const containsModal = (node: Node): boolean => node instanceof Element
    && (node.matches(modalSelector) || node.querySelector(modalSelector) !== null)
  const changedModals = (records: MutationRecord[]): void => {
    if (records.length > 0) dialogs = undefined
    if (records.some(record => record.type === 'attributes'
      ? record.attributeName === 'data-menu-popup' || record.oldValue === 'dialog' || record.oldValue === 'true' || containsModal(record.target)
      : [...record.addedNodes, ...record.removedNodes].some(containsModal))) reset()
  }
  const observer = new MutationObserver(changedModals)
  observer.observe(document.documentElement, { childList: true, subtree: true,
    attributes: true, attributeFilter: ['role', 'aria-modal', 'data-menu-popup'], attributeOldValue: true })
  // The composition guard consumes a closing keydown. Both phases must see the same answer.
  const composing = new WeakSet<KeyboardEvent>()
  // A local pass during editor capture is final. Non-local commands still run after editor handling.
  const localChecked = new WeakSet<KeyboardEvent>()
  const contextOf = (event: KeyboardEvent): ShortcutContext => {
    const target = event.composedPath().find(value => value instanceof Element)
    const element = target instanceof Element ? target : document.activeElement
    let region: ShortcutContext['region'] = 'page'
    if (element?.closest('.xterm')) region = 'terminal'
    else if (element?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) region = 'editable'
    dialogs ??= document.querySelectorAll<HTMLElement>(modalSelector)
    const top = dialogs[dialogs.length - 1]
    return { region, modal: top === undefined ? null : top.dataset.shortcutModal ?? 'other', target: element,
      ...(event.repeat ? { repeat: true } : {}) }
  }
  // Editors can mutate text on keydown even if a later listener cancels the default.
  const captureEditorKey = (event: KeyboardEvent): boolean => {
    if (!(event.ctrlKey || event.metaKey || event.altKey) || event.defaultPrevented
      || composing.has(event) || deadKey || event.key === 'Dead' || event.getModifierState('AltGraph')) return false
    const context = contextOf(event)
    if (context.region !== 'editable' || context.modal !== null) return false
    localChecked.add(event)
    return shortcuts.dispatch(gestureOf(event, false), context, () => {
      event.preventDefault()
      event.stopPropagation()
    }, 'local').status !== 'pass'
  }
  const capture = (event: KeyboardEvent): void => {
    if (pending) reset()
    window.clearTimeout(pendingTimer)
    changedModals(observer.takeRecords())
    if (composition.guards(event)) composing.add(event)
    if (captureEditorKey(event)) {
      pending = false
      reset()
      return
    }
    pending = true
    // Native event listeners can yield a microtask checkpoint before bubbling.
    pendingTimer = window.setTimeout(() => {
      pending = false
      pendingTimer = undefined
      reset()
    }, 0)
  }
  const keydown = (event: KeyboardEvent): void => {
    window.clearTimeout(pendingTimer)
    pendingTimer = undefined
    pending = false
    // Local handlers can change modals before MutationObserver delivers its records.
    changedModals(observer.takeRecords())
    const context = contextOf(event)
    const guarded = composing.has(event) || deadKey || event.getModifierState('AltGraph')
    const isDead = event.key === 'Dead'
    // macOS can report Option+Command+N or E as Dead outside input-method composition.
    const commandDeadKey = isDead && shortcuts.runtime === 'web' && shortcuts.platform === 'macos'
      && (event.code === 'KeyN' || event.code === 'KeyE') && event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey
    deadKey = isDead
    const gesture = gestureOf(event, guarded || isDead)
    const consume = (): void => {
      event.preventDefault()
      if (commandDeadKey) deadKey = false
    }
    fixed?.({ type: 'keydown', gesture, context, consume })
    if (native) {
      if (localChecked.has(event)) return
      shortcuts.dispatch({ ...gesture, composing: guarded || (isDead && !commandDeadKey),
        defaultPrevented: event.defaultPrevented }, context, consume, 'local')
      return
    }
    shortcuts.dispatch({ ...gesture, composing: guarded || (isDead && !commandDeadKey),
      localChecked: localChecked.has(event), defaultPrevented: event.defaultPrevented }, context, consume)
  }
  document.addEventListener('compositionstart', reset, true)
  document.addEventListener('compositionend', reset, true)
  document.addEventListener('focusin', reset, true)
  document.addEventListener('pointerdown', reset, true)
  window.addEventListener('keydown', capture, true)
  window.addEventListener('keydown', keydown)
  window.addEventListener('blur', blur)
  return () => {
    pending = false
    window.clearTimeout(pendingTimer)
    observer.disconnect()
    dialogs = undefined
    composition.dispose()
    document.removeEventListener('compositionstart', reset, true)
    document.removeEventListener('compositionend', reset, true)
    document.removeEventListener('focusin', reset, true)
    document.removeEventListener('pointerdown', reset, true)
    window.removeEventListener('keydown', capture, true)
    window.removeEventListener('keydown', keydown)
    window.removeEventListener('blur', blur)
  }
}
