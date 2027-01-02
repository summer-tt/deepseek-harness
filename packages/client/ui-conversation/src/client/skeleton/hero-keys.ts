import { observeComposition } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isVisibleTarget } from '../focus-targets.ts'
import type { HeroPickerKind } from '../hero-navigation.ts'

const triggers = '[data-hero-host], [data-hero-workspace]'
const picker = '.hero-picker'
const editorSelector = '[data-composer-input][contenteditable="true"]'
const heroScope = 'conversation.hero'
const hiddenSelector = '[inert], [aria-hidden="true"], [hidden]'
const pickerTriggerSelectors: Readonly<Record<HeroPickerKind, string>> = {
  host: '[data-hero-host]',
  workspace: '[data-hero-workspace]',
}
const modalSelector = '[role="dialog"][aria-modal="true"]'
const pickerPopupSelector = `${modalSelector}, [data-menu-popup], [role="menu"], [role="listbox"]`

/** Mounted main Hero keyboard protection and picker preparation. */
export interface HeroKeysController {
  /**
   * Prepare one protected Host or Workspace picker toggle for the captured main Hero.
   * @param kind - picker to toggle or switch to.
   * @param target - focused element or original input target; null selects the active element.
   * @returns a one-shot action, or undefined when the Hero or picker is unavailable.
   */
  preparePicker(kind: HeroPickerKind, target: Element | null): (() => void) | undefined
  /** Release listeners, observers, and composition tracking for this Hero. */
  dispose(): void
}

/**
 * Keep a directional DOM selection only while its original editor and text nodes survive.
 * @param body - main conversation containing the draft.
 * @returns A focus action for dismissal of a picker or image preview.
 */
export function rememberHeroComposer(body: HTMLElement): () => void {
  const doc = body.ownerDocument
  const original = body.querySelector<HTMLElement>(editorSelector)
  const selection = doc.getSelection()
  const anchor = selection?.anchorNode
  const focus = selection?.focusNode
  const start = selection?.anchorOffset ?? 0
  const end = selection?.focusOffset ?? 0
  const scroll = original?.parentElement
  const top = scroll?.scrollTop ?? 0
  return () => {
    if (!body.isConnected) return
    const input = body.querySelector<HTMLElement>(editorSelector)
    if (!input) return
    input.focus({ preventScroll: true })
    if (input !== original || !anchor || !focus || !input.contains(anchor) || !input.contains(focus)) return
    const length = (node: Node) => node.nodeType === Node.TEXT_NODE ? node.nodeValue?.length ?? 0 : node.childNodes.length
    if (start <= length(anchor) && end <= length(focus)) selection.setBaseAndExtent(anchor, start, focus, end)
    if (scroll) scroll.scrollTop = top
  }
}

/**
 * Protect one main Hero's picker confirmation, focus, and draft selection without owning shortcut keys.
 * @param body - current main Hero content root.
 * @returns Picker preparation and listener cleanup for this Hero occurrence.
 */
export function installHeroKeys(body: HTMLElement): HeroKeysController {
  const doc = body.ownerDocument
  const view = doc.defaultView ?? window
  const composition = observeComposition(doc)
  let restore: (() => void) | undefined
  let restoreEditor: HTMLElement | null = null
  let restoreSession: string | null = null
  let confirming = false
  let closing: MutationObserver | undefined
  let disposed = false
  const expanded = () => body.querySelector<HTMLButtonElement>(':is([data-hero-host], [data-hero-workspace])[aria-expanded="true"]')
  const rememberRestore = (): void => {
    restore = rememberHeroComposer(body)
    restoreEditor = body.querySelector<HTMLElement>(editorSelector)
    restoreSession = body.getAttribute('data-conversation-session')
  }
  const ensureRestore = (): void => {
    if (restore === undefined) rememberRestore()
  }
  const afterClose = (button: HTMLButtonElement) => {
    closing?.disconnect()
    // Host selection may stay open for a network request. Observe the actual dismissal.
    closing = new MutationObserver(() => {
      if (button.isConnected && button.ariaExpanded === 'true') return
      closing?.disconnect()
      if (expanded() || hasVisibleModal()) return
      const active = doc.activeElement
      const originalEditor = restoreEditor !== null && active === restoreEditor
        && restoreEditor.isConnected && body.contains(restoreEditor)
        && restoreEditor.matches(editorSelector) && body.querySelector(editorSelector) === restoreEditor
        && !hidden(restoreEditor) && heroOperable()
        && body.getAttribute('data-conversation-session') === restoreSession
      if (active === doc.body || active?.matches(triggers) || originalEditor) restore?.()
      restore = undefined
      restoreEditor = null
      restoreSession = null
    })
    closing.observe(button, { attributes: true, attributeFilter: ['aria-expanded'] })
    if (button.parentElement) closing.observe(button.parentElement, { childList: true })
  }
  const remember = (event: Event) => {
    closing?.disconnect()
    if (event.target instanceof Element && body.contains(event.target) && event.target.closest(triggers) && !expanded()) {
      rememberRestore()
    }
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || composition.guards(event) || event.getModifierState('AltGraph') || !body.isConnected) return
    const active = doc.activeElement
    const open = expanded()
    if (event.key === 'Enter' && event.repeat && confirming) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (open && (event.key === 'Escape' || event.key === 'Enter') && (active?.closest(picker) || active === open)) {
      confirming = event.key === 'Enter'
      ensureRestore()
      afterClose(open)
      return
    }
  }
  const triggerOf = (kind: HeroPickerKind): HTMLButtonElement | null =>
    body.querySelector<HTMLButtonElement>(pickerTriggerSelectors[kind])
  const usableButton = (button: HTMLButtonElement | null): button is HTMLButtonElement =>
    button !== null && button.isConnected && !button.disabled
    && button.getAttribute('aria-disabled') !== 'true' && isVisibleTarget(button)
  const hidden = (element: Element): boolean => element.closest(hiddenSelector) !== null
  const heroOperable = (): boolean => body.isConnected
    && body.getAttribute('data-content-phase') === 'hero'
    && body.getAttribute('data-shortcut-scope') === heroScope
    && isVisibleTarget(body)
  const targetAllowed = (element: Element): boolean => {
    if (element === doc.body || element === doc.documentElement) return true
    if (element.ownerDocument !== doc || !element.isConnected || hidden(element)) return false
    if ((element === body || body.contains(element))
      && element.matches(`${editorSelector}, ${triggers}, [data-composer-card], [data-conversation-scroll]`)) return true
    return element.closest(picker) !== null && expanded() !== null
  }
  const ownPopup = (popup: Element, openTriggers: readonly HTMLButtonElement[]): boolean => {
    const owner = popup.closest(picker)
    if (owner === null || openTriggers.length === 0) return false
    const controlled = openTriggers.flatMap(trigger =>
      (trigger.getAttribute('aria-controls') ?? '').split(/\s+/u).filter(Boolean))
    return controlled.length === 0 || (owner.id !== '' && controlled.includes(owner.id))
  }
  const popupHidden = (popup: Element): boolean => {
    if (typeof popup.checkVisibility === 'function') {
      return !popup.checkVisibility({ visibilityProperty: true })
    }
    for (let current: Element | null = popup; current !== null; current = current.parentElement) {
      const style = view.getComputedStyle(current)
      if (style.display === 'none') return true
      if (current === popup && (style.visibility === 'hidden' || style.visibility === 'collapse')) return true
    }
    return false
  }
  const hasVisibleModal = (): boolean => {
    for (const modal of doc.querySelectorAll(modalSelector)) {
      if (!popupHidden(modal)) return true
    }
    return false
  }
  const popupBlocked = (): boolean => {
    const openTriggers = [...body.querySelectorAll<HTMLButtonElement>(triggers)]
      .filter(trigger => trigger.getAttribute('aria-expanded') === 'true')
    for (const popup of doc.querySelectorAll(pickerPopupSelector)) {
      if (popupHidden(popup)) continue
      if (popup.matches(modalSelector) || !ownPopup(popup, openTriggers)) return true
    }
    return false
  }
  const preparePicker = (kind: HeroPickerKind, target: Element | null): (() => void) | undefined => {
    if (disposed || !heroOperable()) return undefined
    const active = target ?? (doc.activeElement instanceof Element ? doc.activeElement : null)
    if (active === null || !targetAllowed(active)) return undefined
    if (popupBlocked()) return undefined
    const button = triggerOf(kind)
    if (!usableButton(button)) return undefined
    const otherKind: HeroPickerKind = kind === 'host' ? 'workspace' : 'host'
    const other = triggerOf(otherKind)
    const targetOpen = button.getAttribute('aria-expanded') === 'true'
    const otherOpen = other?.getAttribute('aria-expanded') === 'true'
    if (otherOpen && !usableButton(other)) return undefined
    const captured = { target: active, button, other, targetOpen, otherOpen }
    let spent = false
    return () => {
      if (spent || disposed) return
      spent = true
      if (!heroOperable() || popupBlocked() || !targetAllowed(captured.target)) return
      if (triggerOf(kind) !== captured.button || !body.contains(captured.button)
        || !usableButton(captured.button)) return
      if ((captured.button.getAttribute('aria-expanded') === 'true') !== captured.targetOpen) return
      const otherNow = triggerOf(otherKind)
      if ((otherNow?.getAttribute('aria-expanded') === 'true') !== captured.otherOpen) return
      if (captured.otherOpen && (captured.other === null || captured.other !== otherNow || !usableButton(otherNow))) return
      ensureRestore()
      if (captured.targetOpen) {
        afterClose(captured.button)
        captured.button.click()
        return
      }
      if (captured.otherOpen && captured.other !== null) {
        captured.other.click()
        if (!usableButton(captured.button)) return
      }
      captured.button.click()
      afterClose(captured.button)
    }
  }
  const release = () => { confirming = false }
  view.addEventListener('pointerdown', remember, true)
  view.addEventListener('keydown', onKey, true)
  view.addEventListener('keyup', release, true)
  view.addEventListener('blur', release)
  return {
    preparePicker,
    dispose: () => {
      disposed = true
      closing?.disconnect()
      composition.dispose()
      view.removeEventListener('pointerdown', remember, true)
      view.removeEventListener('keydown', onKey, true)
      view.removeEventListener('keyup', release, true)
      view.removeEventListener('blur', release)
    },
  }
}
