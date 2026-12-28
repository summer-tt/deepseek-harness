import { useState } from 'react'
import type { ComposerReadingMap } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ComposerBarProps, ComposerReadings } from '../contract/slots.ts'

// A resident composer can visit many Sessions. Retain only small readings,
// never menus or document contents, and discard them on unmount.
const MAX_SESSIONS = 32

function createReadings(): ComposerReadings {
  const values: Partial<ComposerReadingMap> = {}
  return {
    read: key => values[key],
    remember: (key, value) => { values[key] = value },
  }
}

/**
 * Keep display-only readings for the current composer's authorized Sessions.
 * @param useSession - The resident composer's Session selector.
 * @param sessionId - The active Session, if any.
 * @returns Readings for the verified owner and route, or null without a grant.
 */
export function useComposerReadings(
  useSession: ComposerBarProps['useSession'], sessionId: ComposerBarProps['sessionId'],
): { readings: ComposerReadings | null } {
  const owner = useSession(s => s.promptHistoryOwner)
  const route = useSession(s => s.promptRouteIdentity)
  const removed = useSession(s => s.removed)
  const [entries, setEntries] = useState(() => new Map<string, { identity: string; readings: ComposerReadings }>())
  if (sessionId === undefined) return { readings: null }
  const entry = entries.get(sessionId)
  if (removed || owner === undefined) {
    if (entry) {
      const next = new Map(entries)
      next.delete(sessionId)
      setEntries(next)
    }
    return { readings: null }
  }
  const identity = JSON.stringify([owner, route])
  if (entry?.identity === identity) return { readings: entry.readings }
  const next = new Map(entries)
  next.delete(sessionId)
  const oldest = next.keys().next()
  if (next.size >= MAX_SESSIONS && !oldest.done) next.delete(oldest.value)
  const readings = createReadings()
  next.set(sessionId, { identity, readings })
  setEntries(next)
  return { readings }
}
