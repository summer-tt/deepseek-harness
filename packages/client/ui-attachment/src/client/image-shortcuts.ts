/** Main-Hero draft image hint and selection handling for a registered image keyboard policy. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { modalSelector, observeComposition } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ImageNavigationPolicy } from './image-navigation.ts'

/** Result of binding the active image keyboard policy to one attachment rail. */
export interface ImageKeyboardShortcuts {
  /** Whether held-modifier badges should show on numbered images. */
  readonly showHints: boolean
  /**
   * Apply the active policy to one keydown event.
   * @param event - live keydown event.
   * @returns true when the event selected an image and was consumed.
   */
  readonly select: (event: KeyboardEvent) => boolean
}

const blockerSelector = `${modalSelector}, [role="listbox"], [aria-modal="true"]`

/**
 * Whether a popup candidate is rendered in its document.
 * @param element - menu, listbox, or modal candidate.
 * @returns false when layout or computed visibility hides the candidate.
 */
function visibleBlocker(element: Element): boolean {
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ visibilityProperty: true })
  }
  const view = element.ownerDocument.defaultView
  if (view === null) return true
  const own = view.getComputedStyle(element)
  if (own.visibility === 'hidden' || own.visibility === 'collapse' || own.display === 'none'
    || element.hasAttribute('hidden')) return false
  for (let current = element.parentElement; current !== null; current = current.parentElement) {
    if (current.hasAttribute('hidden') || view.getComputedStyle(current).display === 'none') return false
  }
  return true
}

/**
 * Whether the rail can receive main-Hero image shortcuts in its document.
 * @param rail - local rail used to identify the active composer.
 * @returns true when the rail is visible and no dialog, menu, or other editor owns the keyboard.
 */
function eligible(rail: RefObject<HTMLDivElement | null>): boolean {
  const node = rail.current
  if (!node || !node.isConnected || node.closest('[inert], [aria-hidden="true"], [hidden]')) return false
  const active = document.activeElement
  const root = node.closest('[data-conversation-content]') ?? node
  if (!(active === document.body || (root.contains(active) && !!active?.matches(
    '[data-composer-input], [data-composer-card], [data-conversation-scroll], button',
  )))) return false
  for (const popup of document.querySelectorAll(blockerSelector)) {
    if (visibleBlocker(popup)) return false
  }
  return true
}

/**
 * Bind one registered image keyboard policy to a mounted attachment rail.
 * @param rail - local rail used to identify the active composer.
 * @param policy - active keyboard policy, or undefined when no plugin registered one.
 * @param count - number of draft images in rail order.
 * @param active - whether shortcuts and hints currently apply to this rail.
 * @param onSelect - select a draft image at its zero-based rail image index.
 * @returns badge visibility and the policy-driven selection callback.
 */
export function useImageKeyboard(
  rail: RefObject<HTMLDivElement | null>,
  policy: ImageNavigationPolicy | undefined,
  count: number,
  active: boolean,
  onSelect: (index: number) => void,
): ImageKeyboardShortcuts {
  const [visible, setVisible] = useState(false)
  const countRef = useRef(count)
  countRef.current = count
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const select = useCallback((event: KeyboardEvent): boolean => {
    if (event.defaultPrevented || event.repeat || policy === undefined) return false
    const total = countRef.current
    const index = policy.index(event, total)
    if (index === undefined || !Number.isInteger(index) || index < 0 || index >= total) return false
    event.preventDefault()
    event.stopPropagation()
    onSelectRef.current(index)
    return true
  }, [policy])
  useEffect(() => {
    if (!active || policy === undefined) {
      setVisible(false)
      return
    }
    const composition = observeComposition(document)
    let timer: number | undefined
    const hide = (): void => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
      setVisible(false)
    }
    const keydown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || composition.guards(event) || !eligible(rail)) return
      if (policy.isHint(event)) {
        if (event.repeat || timer !== undefined) return
        timer = window.setTimeout(() => {
          timer = undefined
          if (eligible(rail)) setVisible(true)
        }, policy.hintDelayMs)
        return
      }
      hide()
      select(event)
    }
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('keyup', hide, true)
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', hide)
    document.addEventListener('compositionstart', hide)
    return () => {
      hide()
      composition.dispose()
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('keyup', hide, true)
      window.removeEventListener('blur', hide)
      document.removeEventListener('visibilitychange', hide)
      document.removeEventListener('compositionstart', hide)
    }
  }, [active, policy, rail, select])
  return { showHints: visible && active && policy !== undefined, select }
}
