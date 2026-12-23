/** Pure DOM target resolution for composer focus and half-page conversation scrolling. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Conversation content variants that own a composer and a scrollport. */
export type ConversationVariant = 'main' | 'embedded'

/** One mounted Conversation occurrence addressable from document focus. */
export interface ConversationFocusTarget {
  readonly variant: ConversationVariant
  readonly content: Element
  /** Session whose composer and scrollport this occurrence renders. */
  readonly sessionId?: SessionId
}

/** Outer frame columns that surround a Conversation region. */
export interface FocusRegions {
  readonly sidebar?: Element | null
  readonly rightbar?: Element | null
}

/** Direction of one half-page scroll step. */
export type HalfPageDirection = 'up' | 'down'

/**
 * Elements whose local input must never be redirected by global navigation.
 * The composer card, terminal, embedded frames, menus, and modal dialogs all
 * retain their own keyboard behavior.
 */
const PROTECTED_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '.xterm',
  'iframe',
  'webview',
  '[data-composer-card]',
  '[data-composer-seat]',
  '[data-composer-overlay]',
  '[data-composer-region="composer"]',
  '[data-conversation-region="composer"]',
  '[role="dialog"][aria-modal="true"]',
  '[data-menu-popup]',
  '[role="menu"]',
  '[hidden]',
  '[aria-hidden="true"]',
  '[inert]',
].join(', ')

/**
 * Whether focus is in an ordinary page area that navigation commands may own.
 * @param element - focused element, or the command's original input target.
 * @returns true when the element is connected and outside every protected control.
 */
function isPageFocus(element: Element | null | undefined): element is Element {
  return element != null && element.isConnected && element.closest(PROTECTED_SELECTOR) === null
}

/**
 * Find the mounted Conversation occurrence containing the focused element.
 * @param element - focused element.
 * @param targets - mounted Conversation occurrences.
 * @returns the containing occurrence, or undefined when focus is outside every Conversation.
 */
function conversationTargetOf<T extends ConversationFocusTarget>(
  element: Element,
  targets: readonly T[],
): T | undefined {
  for (let index = targets.length - 1; index >= 0; index -= 1) {
    const target = targets[index]
    if (target !== undefined && target.content.isConnected && target.content.contains(element)) return target
  }
  return undefined
}

/**
 * Whether an element belongs to the left sidebar column.
 * @param element - focused element.
 * @param regions - supplied outer columns.
 * @returns true inside the sidebar region.
 */
function inSidebar(element: Element, regions: FocusRegions): boolean {
  if (regions.sidebar != null && regions.sidebar.contains(element)) return true
  return element.closest('[data-sidebar-col], [data-sidebar]') !== null
}

/**
 * Resolve the composer focus owner for the current document focus.
 * Conversation content selects its own occurrence; the left sidebar falls back
 * to the main Conversation; the right sidebar and page background never fall back.
 * @param element - focused element, or the command's original input target.
 * @param targets - mounted Conversation occurrences.
 * @param regions - outer frame columns used to recognize the left sidebar.
 * @returns the target occurrence whose composer should receive focus.
 */
export function resolveComposerFocusTarget<T extends ConversationFocusTarget>(
  element: Element | null | undefined,
  targets: readonly T[],
  regions: FocusRegions = {},
): T | undefined {
  if (!isPageFocus(element)) return undefined
  const current = conversationTargetOf(element, targets)
  if (current !== undefined) return current
  if (!inSidebar(element, regions)) return undefined
  return targets.find(target => target.variant === 'main' && target.content.isConnected)
}

/**
 * Resolve the Conversation scrollport owner for the current document focus.
 * Only focus inside a Conversation body outside its composer can scroll it;
 * the left sidebar, composer, terminal, inputs, modals, and non-conversation
 * right-sidebar panes keep their local input.
 * @param element - focused element, or the command's original input target.
 * @param targets - mounted Conversation occurrences.
 * @param _regions - outer frame columns; accepted for symmetry with composer resolution.
 * @returns the target occurrence whose scrollport should scroll.
 */
export function resolveConversationScrollTarget<T extends ConversationFocusTarget>(
  element: Element | null | undefined,
  targets: readonly T[],
  _regions: FocusRegions = {},
): T | undefined {
  if (!isPageFocus(element)) return undefined
  return conversationTargetOf(element, targets)
}

/**
 * Compute one clamped half-page scroll position.
 * @param scrollTop - current scrollport offset.
 * @param clientHeight - visible scrollport height.
 * @param scrollHeight - full scrollport content height.
 * @param direction - step direction.
 * @returns the next offset, clamped to the scrollable range without wrapping.
 */
export function halfPageScrollTop(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  direction: HalfPageDirection,
): number {
  const maximum = Math.max(0, scrollHeight - clientHeight)
  const step = clientHeight / 2
  const next = direction === 'down' ? scrollTop + step : scrollTop - step
  return Math.min(maximum, Math.max(0, next))
}
