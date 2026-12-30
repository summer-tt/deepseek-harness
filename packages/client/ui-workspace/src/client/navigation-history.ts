/** Client-side visit order. Callers recheck access, host ownership and draft contents before opening a candidate. */
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionHostRef } from './session-hosts.ts'

/** Last explicit choice for a new Session. */
export interface HeroTarget {
  host: SessionHostRef
  workspaceId: WorkspaceId
  preset?: string
  scope?: string
}

/** An active draft address without composer data. */
export interface DraftVisit extends HeroTarget { id: SessionId }

function text(value: unknown): value is string { return typeof value === 'string' && value.length > 0 }

function address({ host, workspaceId, preset, scope }: HeroTarget): HeroTarget {
  return {
    host: { providerId: host.providerId, hostId: host.hostId }, workspaceId,
    ...preset === undefined ? {} : { preset }, ...scope === undefined ? {} : { scope },
  }
}

function target(value: unknown): HeroTarget | undefined {
  if (!value || typeof value !== 'object' || !('host' in value) || !value.host || typeof value.host !== 'object'
    || !('providerId' in value.host) || !text(value.host.providerId) || !('hostId' in value.host) || !text(value.host.hostId)
    || !('workspaceId' in value) || !text(value.workspaceId)
    || ('preset' in value && !text(value.preset)) || ('scope' in value && !text(value.scope))) return undefined
  return address(value as HeroTarget)
}

function draft(value: unknown): DraftVisit | undefined {
  const address = target(value)
  return address && value && typeof value === 'object' && 'id' in value && text(value.id)
    ? { ...address, id: value.id as SessionId } : undefined
}

function sameTarget(a: HeroTarget, b: HeroTarget): boolean {
  return a.host.providerId === b.host.providerId && a.host.hostId === b.host.hostId && a.scope === b.scope
    && a.workspaceId === b.workspaceId && a.preset === b.preset
}

/** Re-read shared entries on demand. A rejected write keeps subsequent changes local to this instance. */
function entries<T>(area: 'localStorage' | 'sessionStorage', name: string, parse: (value: unknown) => T | undefined) {
  let storage: Storage | undefined
  let key = `dsh.navigation.v1.${name}`
  try {
    key += `:${new URL('.', document.baseURI).pathname}`
    storage = window[area]
  } catch { /* Storage can be disabled. */ }
  let memory: T[] = []
  return {
    read(): T[] {
      if (storage) {
        try {
          const raw: unknown = JSON.parse(storage.getItem(key) ?? '[]')
          memory = Array.isArray(raw) ? raw.map(parse).filter((row): row is T => row !== undefined) : []
        } catch { /* Keep the last readable snapshot. */ }
      }
      return memory
    },
    write(rows: T[]): void {
      memory = rows
      try { storage?.setItem(key, JSON.stringify(rows)) } catch { storage = undefined }
    },
  }
}

function session(value: unknown): SessionId | undefined { return text(value) ? value as SessionId : undefined }

/** Window-local Session history and draft preferences, with a shared active draft directory and last target. */
export class NavigationHistory {
  private readonly sessions = entries('sessionStorage', 'sessions', session)
  private readonly preferred = entries('sessionStorage', 'preferred', session)
  private readonly active = entries('localStorage', 'drafts', draft)
  private readonly choice = entries('localStorage', 'choice', target)

  /**
   * Move a conversation to the front of this window's history and retire its draft.
   * @param id - Session shown in the main view after its first message.
   */
  visit(id: SessionId): void {
    this.sessions.write([id, ...this.sessions.read().filter(other => other !== id)])
    this.removeDraft(id)
  }

  /**
   * List candidates for returning after an archive.
   * @returns Visited conversations in this window, newest first.
   */
  previous(): SessionId[] { return [...this.sessions.read()] }

  /**
   * Replace the active draft for a target and prefer it in this window.
   * @param row - Address of the draft just visited.
   */
  activate(row: DraftVisit): void {
    const active = [{ ...address(row), id: row.id }, ...this.active.read().filter(other => other.id !== row.id && !sameTarget(row, other))]
    this.active.write(active)
    const ids = new Set(active.map(other => other.id))
    this.preferred.write([row.id, ...this.preferred.read().filter(id => id !== row.id && ids.has(id))])
  }

  /**
   * List active drafts in the order the Hero should try them.
   * @returns This window's drafts in visit order, then remaining drafts in client visit order.
   */
  drafts(): DraftVisit[] {
    const remaining = new Map(this.active.read().map(row => [row.id, row]))
    const ordered: DraftVisit[] = []
    for (const id of this.preferred.read()) {
      const row = remaining.get(id)
      if (row) ordered.push(row)
      remaining.delete(id)
    }
    return [...ordered, ...remaining.values()]
  }

  private removeDraft(id: SessionId): void {
    const active = this.active.read()
    if (active.some(row => row.id === id)) this.active.write(active.filter(row => row.id !== id))
    const preferred = this.preferred.read()
    if (preferred.includes(id)) this.preferred.write(preferred.filter(other => other !== id))
  }

  /**
   * Remove a Session from conversation history and the active draft directory.
   * @param id - Session to exclude from recovery.
   */
  forget(id: SessionId): void {
    this.sessions.write(this.sessions.read().filter(other => other !== id))
    this.removeDraft(id)
  }

  /**
   * Save the target for the next new Session across windows.
   * @param selection - Explicitly selected target, independent of automatic draft restoration.
   */
  remember(selection: HeroTarget): void { this.choice.write([address(selection)]) }

  /**
   * Read the target to use when no active draft can be restored.
   * @returns The client's most recent explicit target, if known.
   */
  last(): HeroTarget | undefined { return this.choice.read()[0] }

  /**
   * @param target - Choice captured before reading a Host directory.
   * @returns Whether another window has left the same target selected.
   */
  stillSelected(target: HeroTarget): boolean {
    const current = this.last()
    return !!current && sameTarget(current, target)
  }
}
