/** Pure DOM target resolution for composer focus and conversation scrolling. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Conversation content variants that own a composer and a scrollport. */
export type ConversationVariant = 'main' | 'embedded'

/** One mounted Conversation occurrence addressable from document focus. */
export interface ConversationFocusTarget {
  readonly variant: ConversationVariant
  readonly content: Element
  /** Session whose composer and scrollport this occurrence renders. */
  readonly sessionId?: SessionId
  /** Focus the mounted composer of a sessionless occurrence; present only when that occurrence owns a composer. */
  readonly focusComposer?: () => boolean | void
  /** Publish a visible-status announcement for a blocked composer shortcut. */
  readonly announceUnavailable?: (message: string) => void
}

/** Outer frame columns that surround a Conversation region. */
export interface FocusRegions {
  readonly sidebar?: Element | null
  readonly rightbar?: Element | null
}

/** Controls and layers that retain input even when they contain an editor. */
const PROTECTED_LAYER = [
  '.xterm',
  'iframe',
  'webview',
  '[data-composer-overlay]',
  '[role="dialog"][aria-modal="true"]',
  '[data-menu-popup]',
  '[role="menu"]',
  '[hidden]',
  '[aria-hidden="true"]',
  '[inert]',
].join(', ')

const EDITOR_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [data-composer-input]'

const PROTECTED_SELECTOR = [
  PROTECTED_LAYER, EDITOR_SELECTOR, '[data-composer-seat]', '[data-composer-card]',
  '[data-composer-region="composer"]', '[data-conversation-region="composer"]',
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
 * Index embedded Conversation occurrences by the dockkit pane that hosts each content root.
 * @param targets - mounted Conversation occurrences.
 * @returns owner map containing only right-sidebar panes with an embedded Conversation.
 */
export function sideOwnersOf<T extends ConversationFocusTarget>(
  targets: readonly T[],
): ReadonlyMap<Element, T> {
  const owners = new Map<Element, T>()
  for (const target of targets) {
    if (target.variant !== 'embedded' || !target.content.isConnected) continue
    const owner = target.content.closest('[data-dockkit-pane], [data-dockkit-float]')
    if (owner !== null) owners.set(owner, target)
  }
  return owners
}

/**
 * Whether focus sits on an owner element or inside one of its registered chrome/body regions.
 * @param element - focused element.
 * @param owner - matched owner element from the side-owner map.
 * @returns true when the focus belongs to the owner's interactive region.
 */
function isOwnerRegion(element: Element, owner: Element): boolean {
  if (element === owner) return true
  return element.closest('[data-dockkit-strip], [data-dockkit-pane-body], [data-dockkit-float-grip], '
    + '[data-dockkit-float-title], [data-sidebar-chat], [data-sidechat]') !== null
}

/**
 * Resolve an explicit side-owner registration by walking focus ancestors.
 * @param element - focused element.
 * @param sideOwner - owner-element map registered by Conversation hosts.
 * @returns the embedded occurrence owning the focused right-sidebar region.
 */
function ownerTargetOf<T extends ConversationFocusTarget>(
  element: Element,
  sideOwner?: ReadonlyMap<Element, T>,
): T | undefined {
  if (sideOwner === undefined) return undefined
  for (let current: Element | null = element; current !== null; current = current.parentElement) {
    const target = sideOwner.get(current)
    if (target !== undefined && isOwnerRegion(element, current)) return target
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
 * Check visibility before targeting a conversation or restoring its editor.
 * @param element - candidate in the current document.
 * @returns whether the element is exposed and its layout permits interaction.
 */
export function isVisibleTarget(element: Element): boolean {
  return element.isConnected && element.closest(PROTECTED_LAYER) === null
    && (typeof element.checkVisibility !== 'function'
      || element.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
}

/**
 * Resolve the outer frame columns from the document containing a Conversation.
 * @param document - product document containing the shell.
 * @returns the current sidebar and rightbar column elements.
 */
export function focusRegionsOf(document: Document): FocusRegions {
  return {
    sidebar: document.querySelector('[data-sidebar-col], [data-sidebar]'),
    rightbar: document.querySelector('[data-rightbar-col], [data-rightbar]'),
  }
}

/**
 * Find the visible transcript scrollport of one mounted Conversation occurrence.
 * @param target - mounted Conversation occurrence.
 * @returns the scrollport inside this occurrence, or undefined for a Hero, sessionless, hidden, or detached occurrence.
 */
export function transcriptScrollport(target: ConversationFocusTarget): HTMLElement | undefined {
  if (target.sessionId === undefined || target.content.matches('[data-content-phase="hero"]')) return undefined
  const scroll = target.content.querySelector<HTMLElement>('[data-conversation-scroll]')
  return scroll?.closest('[data-conversation-content]') === target.content && isVisibleTarget(scroll) ? scroll : undefined
}

/**
 * Resolve the mounted Conversation occurrence whose visible transcript currently holds DOM focus.
 * @param element - focused element, or the command's original input target.
 * @param targets - mounted Conversation occurrences.
 * @returns the owning occurrence when focus is inside its transcript rather than an interactive child, or undefined.
 */
export function focusedTranscriptTarget<T extends ConversationFocusTarget>(
  element: Element | null | undefined,
  targets: readonly T[],
): T | undefined {
  if (!element || element.ownerDocument.activeElement !== element
    || element.closest('button, a, [role="button"], [role="textbox"], [data-approval-key], [data-composer-seat]')) return undefined
  const target = targets.find(candidate => candidate.content === element.closest('[data-conversation-content]'))
  if (!target || !transcriptScrollport(target)?.contains(element)) return undefined
  return resolveConversationScrollTarget(element, [target])
}

// Removing a focused popup or transcript row can return keyboard focus to the document.
// Only the document background may use a main Session without an explicit focus owner.
function backgroundSession<T extends ConversationFocusTarget>(element: Element, targets: readonly T[]): T | undefined {
  const doc = element.ownerDocument
  if (element !== doc.body && element !== doc.documentElement) return undefined
  const mains = targets.filter(({ variant, sessionId, content }) =>
    variant === 'main' && sessionId !== undefined && content.ownerDocument === doc && isVisibleTarget(content))
  return mains.length === 1 ? mains[0] : undefined
}

/**
 * Resolve the composer focus owner for the current document focus.
 * Conversation content and ordinary composer buttons select their own occurrence. The left sidebar targets the
 * main Conversation. Document focus requires a single visible main Session.
 * @param element - focused element, or the command's original input target.
 * @param targets - mounted Conversation occurrences.
 * @param regions - outer frame columns used to recognize the left sidebar.
 * @param sideOwner - optional right-sidebar owner map registered by Conversation hosts.
 * @returns the target occurrence whose composer should receive focus.
 */
export function resolveComposerFocusTarget<T extends ConversationFocusTarget>(
  element: Element | null | undefined,
  targets: readonly T[],
  regions: FocusRegions = {},
  sideOwner?: ReadonlyMap<Element, T>,
): T | undefined {
  // A dismissed picker can leave focus on its trigger. Only the focus command
  // may return from a composer button, and only to the exact containing view.
  if (element?.matches('[data-composer-card] button[type="button"]')) {
    if (!isVisibleTarget(element) || element.closest(EDITOR_SELECTOR)
      || element.matches(':disabled, [aria-disabled="true"], [aria-expanded="true"]')) return undefined
    const content = element.closest('[data-conversation-content]')
    return targets.find(target => target.content === content)
  }
  if (!isPageFocus(element)) return undefined
  const current = conversationTargetOf(element, targets)
  if (current !== undefined) return current
  const owned = ownerTargetOf(element, sideOwner ?? sideOwnersOf(targets))
  if (owned !== undefined) return owned
  if (!inSidebar(element, regions)) return backgroundSession(element, targets)
  return targets.find(target => target.variant === 'main' && target.content.isConnected)
}

/**
 * Resolve the Conversation scrollport owner for the current document focus.
 * A draft editor scrolls only its own occurrence. Other input controls,
 * the left sidebar and non-conversation panes keep their local input.
 * @param element - focused element, or the command's original input target.
 * @param targets - mounted Conversation occurrences.
 * @param _regions - outer frame columns; accepted for symmetry with composer resolution.
 * @param sideOwner - optional right-sidebar owner map registered by Conversation hosts.
 * @returns the target occurrence whose scrollport should scroll.
 */
export function resolveConversationScrollTarget<T extends ConversationFocusTarget>(
  element: Element | null | undefined,
  targets: readonly T[],
  _regions: FocusRegions = {},
  sideOwner?: ReadonlyMap<Element, T>,
): T | undefined {
  if (element?.isConnected && element.matches('[data-composer-input][contenteditable="true"]')) {
    if (element.closest(PROTECTED_LAYER) || element.getAttribute('aria-disabled') === 'true') return undefined
    const content = element.closest('[data-conversation-content]')
    return targets.find(target => target.content === content)
  }
  if (!isPageFocus(element)) return undefined
  return conversationTargetOf(element, targets) ?? ownerTargetOf(element, sideOwner ?? sideOwnersOf(targets))
    ?? backgroundSession(element, targets)
}
