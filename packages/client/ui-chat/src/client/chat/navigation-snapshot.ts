/** Read-only navigation snapshot assembled from one mounted Chat occurrence. */
import type { ChatNavigationRow, ChatNavigationSnapshot } from '../contract/slots.ts'

/** Ancestors that withhold a row from the visible transcript. */
const HIDDEN_ANCESTOR = '[hidden],[inert],[aria-hidden="true"],[data-turn-process-hidden="true"]'
const CONVERSATION_CONTENT = '[data-conversation-content]'
const ROW = '[data-chat-anchor-key]'
const INHERITED_DIVIDER = '[data-chat-flow-kind="inherited-history"]'
const STEP_PROCESS_BODY = '[data-step-process-body]'

function numberAttribute(element: Element, name: string): number | undefined {
  const value = element.getAttribute(name)
  if (value === null || value === '') return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

function rawAttribute(element: Element, name: string): string | undefined {
  const value = element.getAttribute(name)
  return value === null ? undefined : value
}

/**
 * Whether an occurrence renders inside a sidechat container.
 * @param root - mounted occurrence root element.
 * @returns true when an ancestor is marked as a sidechat surface.
 */
export function isSidechatOccurrence(root: Element): boolean {
  return root.closest('[data-sidechat]') !== null
}

/**
 * Read the current readable node rows of one occurrence.
 * @param container - current visible list holding the rows.
 * @param root - mounted occurrence root.
 * @param content - enclosing Conversation content element, when present.
 * @returns readable rows in document order.
 */
function readableRows(
  container: HTMLElement | null, root: HTMLElement, content: HTMLElement | null,
): readonly ChatNavigationRow[] {
  if (container === null || !container.isConnected || !root.contains(container)) return []
  const rows: ChatNavigationRow[] = []
  for (const element of container.querySelectorAll<HTMLElement>(ROW)) {
    if (!element.isConnected || !root.contains(element)) continue
    if (element.closest(HIDDEN_ANCESTOR) !== null) continue
    if (element.childNodes.length === 0) continue
    const parent = element.parentElement
    if (parent !== null && parent.closest('[data-chat-node-key]') !== null) continue
    if (content !== null && element.closest(CONVERSATION_CONTENT) !== content) continue
    if (element.hasAttribute('data-chat-group-key')) {
      const turn = numberAttribute(element, 'data-chat-turn')
      rows.push({
        element,
        ...(turn === undefined ? {} : { turn }),
      })
      continue
    }
    const anchorSeq = numberAttribute(element, 'data-chat-anchor-seq')
    const readingSeq = numberAttribute(element, 'data-chat-reading-seq')
    const turn = numberAttribute(element, 'data-chat-turn')
    const turnStartSeq = numberAttribute(element, 'data-chat-turn-start-seq')
    const flowKind = rawAttribute(element, 'data-chat-flow-kind')
    const key = rawAttribute(element, 'data-chat-node-key')
    const part = rawAttribute(element, 'data-chat-group-part')
    const disclosures = rawAttribute(element, 'data-chat-disclosures')
    rows.push({
      element,
      ...(anchorSeq === undefined ? {} : { anchorSeq }),
      ...(readingSeq === undefined ? {} : { readingSeq }),
      ...(turn === undefined ? {} : { turn }),
      ...(turnStartSeq === undefined ? {} : { turnStartSeq }),
      ...(flowKind === undefined ? {} : { flowKind }),
      ...(key === undefined ? {} : { key }),
      ...(part === undefined ? {} : { part }),
      ...(disclosures === undefined ? {} : { disclosures }),
    })
  }
  return rows
}

/**
 * Read a locally mounted inherited-history divider, preferring a visible row over a hidden live one.
 * @param root - mounted occurrence root.
 * @returns divider marker sequence when one is rendered, otherwise undefined.
 */
function inheritedBoundaryOf(root: HTMLElement): number | undefined {
  let hidden: number | undefined
  for (const divider of root.querySelectorAll<HTMLElement>(INHERITED_DIVIDER)) {
    const seq = numberAttribute(divider, 'data-chat-reading-seq')
      ?? numberAttribute(divider, 'data-chat-anchor-seq')
    if (seq === undefined) continue
    if (divider.closest(HIDDEN_ANCESTOR) === null) return seq
    hidden ??= seq
  }
  return hidden
}

/**
 * Keep only a manual history control that still belongs to the visible occurrence.
 * @param root - mounted occurrence root.
 * @param control - rendered button element, when present.
 * @returns the visible control, or null when absent, detached or hidden.
 */
function visibleHistoryControl(root: HTMLElement, control: HTMLElement | null): HTMLElement | null {
  if (control === null || !control.isConnected || !root.contains(control)) return null
  return control.closest(HIDDEN_ANCESTOR) === null ? control : null
}

/**
 * Assemble one synchronous navigation snapshot from a mounted Chat occurrence.
 * @param root - mounted occurrence frame.
 * @param rowsContainer - current visible list holding readable rows, if any.
 * @param historyRegion - valid detached history region currently shown, if any.
 * @param historyControl - rendered manual older-history button, if any.
 * @param historyFailed - whether the latest manual older-history load failed.
 * @returns the read-only snapshot of visible rows and history state.
 */
export function readChatNavigationSnapshot(
  root: HTMLElement,
  rowsContainer: HTMLElement | null,
  historyRegion: HTMLElement | null,
  historyControl: HTMLElement | null,
  historyFailed: boolean,
): ChatNavigationSnapshot {
  const content = root.closest<HTMLElement>(CONVERSATION_CONTENT)
  const region = historyRegion !== null && historyRegion.isConnected && root.contains(historyRegion)
    ? historyRegion
    : null
  const boundary = inheritedBoundaryOf(root)
  return {
    rows: readableRows(rowsContainer, root, content),
    content,
    sidechat: isSidechatOccurrence(root),
    historyRegion: region,
    historyControl: visibleHistoryControl(root, historyControl),
    historyFailed,
    ...(boundary === undefined ? {} : { inheritedBoundary: boundary }),
    isNestedScroll: target => target.closest(STEP_PROCESS_BODY) !== null,
  }
}
