/** Adapter from the Session's authorized JSON value to the Chat viewport's position. */
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import { windowViewStorage } from '@deepseek-ai/dsh-client-store'
import type { ChatScrollMemory, ChatScrollPosition } from '../contract/slots.ts'
import { PAGE_LENGTH } from './history-position.ts'

/** Position access for a view without an active authorized Session handle. */
export const EMPTY_CHAT_SCROLL: ChatScrollMemory = { read: () => null, save: () => {} }

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function validPage(page: unknown, seq: number): page is NonNullable<ChatScrollPosition['historyPage']> {
  if (typeof page !== 'object' || page === null || !('start' in page) || !('end' in page) || !('turn' in page)) return false
  const { start, end, turn } = page
  return finite(start) && finite(end) && finite(turn) && Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && Number.isSafeInteger(turn) && turn >= 0 && start >= 0 && start <= seq && seq < end && end - start <= PAGE_LENGTH
}

function positionOf(value: unknown): ChatScrollPosition | null {
  if (typeof value !== 'object' || value === null) return null
  const position = value as Partial<ChatScrollPosition>
  if (typeof position.anchorKey !== 'string' || !finite(position.anchorTop) || !finite(position.scrollTop)) return null
  if (!finite(position.seq) || !Number.isSafeInteger(position.seq) || position.seq < 0) return null
  if (position.groupTop !== undefined && !finite(position.groupTop)) return null
  const page = position.historyPage
  if (page !== undefined && !validPage(page, position.seq)) return null
  return {
    anchorKey: position.anchorKey, anchorTop: position.anchorTop, scrollTop: position.scrollTop, seq: position.seq,
    ...(position.groupTop === undefined ? {} : { groupTop: position.groupTop }),
    ...(page === undefined ? {} : { historyPage: { start: page.start, end: page.end, turn: page.turn } }),
  }
}

/** Store only geometry. Page loading and row lookup still require the live Session's authority.
 * @param memory - live Session position handle.
 * @param key - per-occurrence storage key in the current window.
 * @param current - tests ownership before a late read or write.
 * @returns the original handle unless Desktop reading restoration is enabled.
 */
export function desktopMemory(memory: ChatScrollMemory, key: string, current: () => boolean): ChatScrollMemory {
  const desktop = (globalThis as typeof globalThis & { dshDesktop?: { windowRestore?: { id: string; reading: boolean } } }).dshDesktop
  if (!desktop?.windowRestore?.id || !desktop.windowRestore.reading) return memory
  const storage = windowViewStorage()
  if (storage === undefined) return memory
  let saved: string | null = null
  let initial: ChatScrollPosition | null = null
  try {
    saved = storage.getItem(key)
    if (saved !== null) initial = positionOf(JSON.parse(saved))
  } catch { /* An invalid record leaves the live view in control. */ }
  return {
    read: () => current() ? memory.read() ?? initial : null,
    save: (value) => {
      if (!current() || (value !== null && value.seq === undefined)) return
      memory.save(value)
      initial = null
      try {
        const next = value === null ? null : JSON.stringify(value)
        if (next === saved) return
        if (next === null) storage.removeItem(key)
        else storage.setItem(key, next)
        saved = next
      } catch { /* Keep Session memory usable when Desktop storage is unavailable. */ }
    },
    registerFlush: (flush) => {
      const unregister = memory.registerFlush?.(flush)
      window.addEventListener('pagehide', flush)
      return () => {
        window.removeEventListener('pagehide', flush)
        unregister?.()
      }
    },
  }
}

/**
 * Obtain a handle for the epoch supplied by the committed view.
 * @param session - exact retained binding behind the view.
 * @param epoch - history generation observed by the view.
 * @param occurrence - independent position for main and embedded Chat.
 * @param owner - window-scoped Session identity and retained binding check.
 * @returns access through the generation-bound handle, when authorized.
 */
export function chatReadingPosition(
  session: SessionFace, epoch: number | undefined, occurrence: 'main' | 'embedded',
  owner: { sessionId: string; current: () => boolean },
): ChatScrollMemory {
  if (session.getSnapshot().historyEpoch !== epoch) return EMPTY_CHAT_SCROLL
  const memory = sessionMemory(session, epoch, occurrence)
  return desktopMemory(memory, `dsh.reading.chat.v1.${occurrence}.${owner.sessionId}`, () => {
    const snapshot = session.getSnapshot()
    return snapshot.historyEpoch === epoch && !snapshot.removed && snapshot.historyAvailability !== 'unavailable' && owner.current()
  })
}

function sessionMemory(session: SessionFace, epoch: number | undefined, occurrence: 'main' | 'embedded'): ChatScrollMemory {
  const handle = session.readingPosition?.(`chat:${occurrence}`)
  if (handle === undefined) {
    let position: ChatScrollPosition | null = null
    return {
      read: () => session.getSnapshot().historyEpoch === epoch ? position : null,
      save: (value) => { if (session.getSnapshot().historyEpoch === epoch) position = value },
    }
  }
  return {
    ...(session.registerReadingPositionFlush === undefined ? {} : {
      registerFlush: (flush: () => void) => session.registerReadingPositionFlush?.(flush) ?? (() => {}),
    }),
    read: () => positionOf(handle.read()),
    save: (value) => {
      if (value !== null && value.seq === undefined) return
      if (occurrence === 'main') handle.write(value ?? undefined, { atTail: value === null })
      else handle.write(value ?? undefined)
    },
  }
}
