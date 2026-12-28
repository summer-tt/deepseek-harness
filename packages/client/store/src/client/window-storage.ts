interface RestoreWindow {
  id: string
  layout: boolean
  reading: boolean
  migrate: boolean
  onDiscard?(listener: (ids: string[]) => void): () => void
}

const prefix = 'dsh.window.v1.'
const views = new WeakMap<RestoreWindow, Storage>()

function keys(storage: Storage): string[] {
  const result: string[] = []
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (key !== null) result.push(key)
  }
  return result
}

/** Keep drafts and transient requests in their original stores. Only view records opt in. */
function category(key: string): 'layout' | 'reading' | 'navigation' | undefined {
  if (key.startsWith('dsh.layout.') || key.startsWith('dsh.sidebar-right.v1.')) return 'layout'
  if (key.startsWith('dsh.reading.')) return 'reading'
  if (key === 'dsh.sessions.current' || key.startsWith('dsh.navigation.')) return 'navigation'
  return undefined
}

/** Build one view per preload identity, independent of focus or creation order.
 * @param restore - Immutable identity supplied at window creation.
 * @param legacy - Storage for data outside the window restore contract.
 * @returns A window-local view, including for key enumeration by tab inventory. */
function scopedViewStorage(restore: RestoreWindow, legacy: Storage): Storage {
  const cached = views.get(restore)
  if (cached) return cached
  const local = globalThis.localStorage
  const session = globalThis.sessionStorage
  const scope = `${prefix}${restore.id}.`
  const target = (key: string): Storage => {
    const group = category(key)
    if (!group) return legacy
    if (group === 'navigation' || restore[group]) return local
    return session
  }
  const name = (key: string): string => category(key) ? scope + key : key
  if (restore.migrate && local.getItem(scope + 'migrated') === null) {
    try {
      const tabs = keys(local).filter(key => key.startsWith('dsh.sidebar-right.v1.'))
      for (const key of ['dsh.sessions.current', 'dsh.layout.widths', ...tabs]) {
        const raw = local.getItem(key)
        if (raw !== null && local.getItem(scope + key) === null) local.setItem(scope + key, raw)
      }
      local.setItem(scope + 'migrated', '1')
    } catch { /* A full origin may still serve existing views and drafts. */ }
  }
  let inventory: string[] | undefined
  restore.onDiscard?.((ids) => {
    inventory = undefined
    const discarded = new Set(ids)
    for (const storage of [local, session]) {
      for (const key of keys(storage)) {
        if (key.startsWith(prefix) && discarded.has(key.slice(prefix.length).split('.')[0] ?? '')) storage.removeItem(key)
      }
    }
  })
  const enumerate = (): string[] => {
    const result: string[] = []
    for (const storage of [local, session]) {
      for (const key of keys(storage)) {
        if (!key.startsWith(scope)) continue
        const bare = key.slice(scope.length)
        if (category(bare) && target(bare) === storage) result.push(bare)
      }
    }
    return result
  }
  const view: Storage = {
    get length() { inventory = enumerate(); return inventory.length },
    key(index) { inventory ??= enumerate(); return inventory[index] ?? null },
    getItem(key) { return target(key).getItem(name(key)) },
    setItem(key, value) { inventory = undefined; target(key).setItem(name(key), value) },
    removeItem(key) { inventory = undefined; target(key).removeItem(name(key)) },
    clear() { for (const key of enumerate()) view.removeItem(key) },
  }
  views.set(restore, view)
  return view
}

/** Resolve the backing store for Client view state.
 * @returns Storage isolated by native window identity when Desktop supplies one.
 */
export function windowViewStorage(): Storage | undefined {
  type Desktop = { isSecondaryWindow?: boolean; windowRestore?: RestoreWindow }
  const desktop = (globalThis as typeof globalThis & { dshDesktop?: Desktop }).dshDesktop
  try {
    const base = desktop?.isSecondaryWindow === true ? globalThis.sessionStorage : globalThis.localStorage
    if (!desktop?.windowRestore?.id) return base
    return scopedViewStorage(desktop.windowRestore, base)
  } catch (_storageUnavailable) {
    return undefined
  }
}
