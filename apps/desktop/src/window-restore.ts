/** Local Desktop window identities and geometry. Renderer content stays in the Client stores. */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserWindow, Display, Rectangle, Screen } from 'electron'
import { z } from 'zod'
import { DESKTOP_IPC, RESTORE_ARGUMENT, type RestoreStatus } from './ipc.ts'
import {
  allocatePositions, copyRect, mapRect, resolveGeometryGroup, sameRect, usableOnArea, usableOnAny,
  type GeometryTriple, type MonitorArea,
} from './window-geometry.ts'

const preferences = z.strictObject({
  mode: z.enum(['all', 'last', 'new']), geometry: z.boolean(), layout: z.boolean(), reading: z.boolean(),
})
/** Valid native actions, checked at the Main IPC boundary. */
export const restoreAction = z.enum(['save', 'restore', 'clear', 'reopen', 'gather'])
const coordinate = z.int().min(-1_000_000).max(1_000_000)
const length = z.int().positive().max(100_000)
const rect = z.object({ x: coordinate, y: coordinate, width: length, height: length })
const entry = z.object({
  id: z.uuid(), secondary: z.boolean(), bounds: rect, display: z.int(), area: rect,
  fullscreen: z.boolean(), maximized: z.boolean(), minimized: z.boolean(),
})
const snapshot = z.object({
  version: z.literal(1), options: preferences, savedAt: z.int().nonnegative(), attempts: z.int().nonnegative(),
  windows: z.array(entry).max(256).refine(items => new Set(items.map(item => item.id)).size === items.length),
  closed: z.array(entry).max(10),
})
/** Validated persistent identity, role, and native window geometry. */
export type SavedWindow = z.infer<typeof entry>
type Snapshot = z.infer<typeof snapshot>
type Monitor = Pick<Display, 'id' | 'workArea'>
type Screens = Pick<Screen, 'getDisplayMatching' | 'getAllDisplays' | 'getPrimaryDisplay'>

const DEFAULT_NEW_WIDTH = 1280
const DEFAULT_NEW_HEIGHT = 820

/**
 * Map logical pixels only when the work area changes. Keep the title bar on the target display.
 * @param saved - Original window and display in device-independent pixels.
 * @param target - Attached display selected by Main.
 * @returns Bounds clamped to the target work area.
 */
export function mapBounds(saved: SavedWindow, target: Monitor): Rectangle {
  return mapRect(saved.bounds, saved.area, target.workArea)
}

function readSnapshot(path: string): Snapshot | undefined {
  try { return snapshot.parse(JSON.parse(readFileSync(path, 'utf8'))) }
  catch { return undefined }
}

function identities(value: Snapshot | undefined): string[] {
  return value ? [...value.windows, ...value.closed].map(item => item.id) : []
}

function withTriple(saved: SavedWindow, triple: GeometryTriple): SavedWindow {
  return {
    ...saved,
    bounds: copyRect(triple.bounds),
    display: triple.display,
    area: copyRect(triple.area),
  }
}

function tripleOf(saved: GeometryTriple): GeometryTriple {
  return { bounds: copyRect(saved.bounds), display: saved.display, area: copyRect(saved.area) }
}

/** One writer per Desktop instance. Order is least to most recently focused. */
export class WindowRestore {
  private readonly path: string
  private readonly backup: string
  private data: Snapshot
  private committed: Snapshot | undefined
  private previous: SavedWindow[]
  private readonly introducing = new Map<BrowserWindow, SavedWindow>()
  private readonly known: Set<string>
  private readonly owners = new Map<string, BrowserWindow>()
  private readonly secondary = new WeakSet<BrowserWindow>()
  private readonly screens: Screens
  private readonly backupPool: SavedWindow[]
  private readonly lastGood = new Map<string, GeometryTriple>()
  private readonly resolvedForBind = new Map<string, SavedWindow>()
  private readonly pendingFresh = new Map<string, GeometryTriple>()
  private pending: NodeJS.Timeout | undefined
  private healthy: NodeJS.Timeout | undefined
  private enabled = false
  private paused = false
  private firstLaunch: boolean
  private readonly suspended: () => boolean
  /** Automatic restoration paused after two incomplete attempts. */
  readonly protectedStartup: boolean
  /** First native window to reveal. */
  readonly initial: SavedWindow | undefined
  /** Additional background windows in focus order. */
  readonly remaining: SavedWindow[]

  /**
   * Load the last valid snapshot and choose the startup windows.
   * @param directory - Electron userData directory for this Desktop instance.
   * @param screens - Native screen service after application readiness.
   * @param suspended - Whether teardown or recovery has frozen the window set.
   */
  constructor(directory: string, screens: Screens, suspended: () => boolean) {
    this.screens = screens
    this.suspended = suspended
    this.path = join(directory, 'window-restore.json')
    this.backup = `${this.path}.bak`
    const primary = readSnapshot(this.path)
    const backup = readSnapshot(this.backup)
    this.firstLaunch = !existsSync(this.path) && !existsSync(this.backup)
    this.committed = primary ?? backup
    this.backupPool = structuredClone(backup ? [...backup.windows, ...backup.closed] : [])
    this.data = structuredClone(this.committed ?? {
      version: 1, windows: [], closed: [], attempts: 0, savedAt: 0,
      options: { mode: 'all', geometry: true, layout: true, reading: true },
    })
    if (this.data.options.geometry && this.data.windows.length > 0) {
      const resolved = this.resolveGroup(this.data.windows, [])
      this.data = {
        ...this.data,
        windows: this.data.windows.map((item, index) => withTriple(item, resolved[index] ?? tripleOf(item))),
      }
    }
    for (const item of this.data.windows) this.lastGood.set(item.id, tripleOf(item))
    this.known = new Set([...identities(primary), ...identities(backup)])
    this.previous = this.data.windows
    this.protectedStartup = this.data.attempts >= 2 && this.data.options.mode !== 'new' && this.previous.length > 0
    this.paused = this.protectedStartup
    const plan = this.protectedStartup || this.data.options.mode === 'new' ? [] : this.previous.slice()
    const active = plan.findLastIndex(item => !item.minimized)
    this.initial = plan.splice(active, 1)[0]
    this.remaining = this.data.options.mode === 'all' ? plan : []
  }

  /** Record an attempt before the first renderer navigation. A clean quit cancels it. */
  starting(): void {
    if (this.enabled || !this.initial) return
    this.data.attempts++
    this.persist()
  }

  /**
   * Avoid inheriting another window's unsent drafts.
   * @returns Whether a blank startup window should use secondary storage.
   */
  get blankSecondary(): boolean {
    return this.protectedStartup || this.previous.length > 0 || this.data.closed.some(item => !item.secondary)
  }

  /** Summarize the current snapshot. @returns Settings and saved count without per-window data. */
  status(): RestoreStatus {
    return { ...this.data.options, count: this.data.windows.length, savedAt: this.data.savedAt }
  }

  /**
   * Persist validated settings before acknowledging the UI.
   * @param value - Untrusted partial options supplied over IPC.
   */
  configure(value: unknown): void {
    const options = preferences.parse({ ...this.data.options, ...preferences.partial().parse(value) })
    this.write({ ...this.data, options })
  }

  /**
   * Generate the identity before navigation so Client stores can hydrate synchronously.
   * @param saved - Existing identity and bounds when reopening a window.
   * @returns Native constructor values and the preload bootstrap argument.
   */
  prepare(saved?: SavedWindow): { id: string; argument: string; bounds?: Rectangle } {
    const id = saved?.id ?? randomUUID()
    const { layout, reading, geometry } = this.data.options
    const argument = `${RESTORE_ARGUMENT}${id}:${String(this.firstLaunch)}:${String(layout)}:${String(reading)}`
    this.firstLaunch = false
    if (!geometry) return { id, argument }
    if (saved) {
      const already = this.resolvedForBind.get(id)
      const resolved = already ?? this.resolveGroup([saved], this.liveBounds(id))[0] ?? tripleOf(saved)
      const item = withTriple(saved, resolved)
      this.resolvedForBind.set(id, item)
      return { id, argument, bounds: copyRect(item.bounds) }
    }
    const occupied = [...this.liveBounds(undefined), ...this.liveUnboundFresh()]
    if (occupied.length === 0) return { id, argument }
    const online = this.onlineMonitors()
    const target = this.primaryMonitor(online)
    const width = Math.min(target.workArea.width, DEFAULT_NEW_WIDTH)
    const height = Math.min(target.workArea.height, DEFAULT_NEW_HEIGHT)
    const allocated = allocatePositions([{
      id, width, height, area: copyRect(target.workArea),
      anchor: { x: target.workArea.x, y: target.workArea.y, width, height },
    }], occupied)
    const bounds = allocated.get(id) ?? { x: target.workArea.x, y: target.workArea.y, width, height }
    this.pendingFresh.set(id, { bounds: copyRect(bounds), display: target.id, area: copyRect(target.workArea) })
    return { id, argument, bounds: copyRect(bounds) }
  }

  private onlineMonitors(): MonitorArea[] {
    const raw = this.screens.getAllDisplays()
    const online: MonitorArea[] = []
    for (const item of raw) {
      if (item.workArea.width > 0 && item.workArea.height > 0) online.push({ id: item.id, workArea: item.workArea })
    }
    return online
  }

  private primaryMonitor(online: readonly MonitorArea[]): MonitorArea {
    const single = online.length === 1 ? online[0] : undefined
    if (single) return single
    const primaryDisplay = this.screens.getPrimaryDisplay()
    const primary: MonitorArea = { id: primaryDisplay.id, workArea: primaryDisplay.workArea }
    if (online.length === 0) return primary
    return online.find(item => item.id === primary.id) ?? primary
  }

  private resolveGroup(entries: readonly SavedWindow[], occupied: readonly Rectangle[]): GeometryTriple[] {
    const online = this.onlineMonitors()
    const primary = this.primaryMonitor(online)
    if (online.length === 0) online.push(primary)
    return resolveGeometryGroup(entries, online, primary, {
      backupPool: this.backupPool,
      lastGood: this.lastGood,
      occupied,
    })
  }

  private matchedUsableArea(bounds: Rectangle): MonitorArea | undefined {
    const matched = this.screens.getDisplayMatching(bounds)
    if (matched.workArea.width > 0 && matched.workArea.height > 0 && usableOnArea(bounds, matched.workArea)) {
      return { id: matched.id, workArea: matched.workArea }
    }
    const online = this.onlineMonitors()
    for (const item of online) {
      if (usableOnArea(bounds, item.workArea)) return item
    }
    return undefined
  }

  private collectLive(exclude: (id: string) => boolean): Rectangle[] {
    const online = this.onlineMonitors()
    const areas = online.map(item => item.workArea)
    const result: Rectangle[] = []
    for (const [id, owner] of this.owners) {
      if (!exclude(id) || owner.isDestroyed()) continue
      const queued = this.introducing.get(owner)
      if (queued) {
        result.push(queued.bounds)
        continue
      }
      const native = owner.getNormalBounds()
      if (usableOnAny(native, areas)) {
        result.push(native)
        continue
      }
      const known = this.lastGood.get(id)
      if (known) result.push(known.bounds)
    }
    return result
  }

  private liveBounds(excludeId?: string): Rectangle[] {
    return this.collectLive(id => id !== excludeId)
  }

  private liveUnboundFresh(): Rectangle[] {
    const result: Rectangle[] = []
    for (const [id, triple] of this.pendingFresh) {
      if (!this.owners.has(id)) result.push(triple.bounds)
    }
    return result
  }

  private allocateAround(
    target: MonitorArea, id: string, width: number, height: number, anchor: Rectangle, excludeId: string,
  ): GeometryTriple {
    const area = target.workArea
    const others = this.liveBounds(excludeId)
    const bounds = allocatePositions([{ id, width, height, area, anchor }], others).get(id)
      ?? { x: area.x, y: area.y, width: Math.min(width, area.width), height: Math.min(height, area.height) }
    return { bounds, display: target.id, area }
  }

  private rememberGood(id: string, bounds: Rectangle, area: MonitorArea): void {
    const current = this.lastGood.get(id)
    if (!current || current.display !== area.id || !sameRect(current.bounds, bounds) || !sameRect(current.area, area.workArea)) {
      this.lastGood.set(id, { bounds: copyRect(bounds), display: area.id, area: copyRect(area.workArea) })
    }
    this.pendingFresh.delete(id)
  }

  private capture(id: string, window: BrowserWindow): SavedWindow {
    const queued = this.introducing.get(window)
    if (queued) return queued
    const secondary = this.secondary.has(window)
    const modes = {
      fullscreen: window.isFullScreen(), maximized: window.isMaximized(), minimized: window.isMinimized(),
    }
    const bounds = window.getNormalBounds()
    const ownerArea = this.matchedUsableArea(bounds)
    if (ownerArea) {
      this.rememberGood(id, bounds, ownerArea)
      return { id, secondary, bounds: copyRect(bounds), display: ownerArea.id, area: copyRect(ownerArea.workArea), ...modes }
    }
    const knownGood = this.lastGood.get(id)
    if (knownGood) {
      return {
        id, secondary, bounds: copyRect(knownGood.bounds), display: knownGood.display, area: copyRect(knownGood.area), ...modes,
      }
    }
    const matched = this.screens.getDisplayMatching(bounds)
    const target: MonitorArea = matched.workArea.width > 0 && matched.workArea.height > 0
      ? { id: matched.id, workArea: matched.workArea }
      : this.primaryMonitor(this.onlineMonitors())
    const allocated = this.allocateAround(target, id, bounds.width, bounds.height, bounds, id)
    this.rememberGood(id, allocated.bounds, target)
    return {
      id, secondary, bounds: copyRect(allocated.bounds), display: allocated.display, area: copyRect(allocated.area), ...modes,
    }
  }

  /** Track usable geometry on move/resize without reading mode flags, allocating or calling capture. */
  private rememberGeometry(id: string, window: BrowserWindow): void {
    if (window.isDestroyed() || this.introducing.has(window)) return
    const bounds = window.getNormalBounds()
    const known = this.lastGood.get(id)
    if (known && sameRect(known.bounds, bounds) && usableOnArea(known.bounds, known.area)) return
    const area = this.matchedUsableArea(bounds)
    if (area) this.rememberGood(id, bounds, area)
  }

  /**
   * Observe one product window without including dialogs or webviews.
   * @param id - Persistent ID from prepare.
   * @param window - Newly constructed native window.
   * @param saved - Last known layout until the renderer is ready to show.
   * @param secondary - Window's original storage role, independent of focus order.
   */
  bind(id: string, window: BrowserWindow, saved?: SavedWindow, secondary = saved?.secondary ?? false): void {
    this.owners.set(id, window)
    const preassigned = this.pendingFresh.get(id)
    this.pendingFresh.delete(id)
    if (secondary) this.secondary.add(window)
    const geometry = this.data.options.geometry
    const resolved = saved && geometry
      ? this.resolvedForBind.get(id) ?? withTriple(saved, this.resolveGroup([saved], this.liveBounds(id))[0] ?? tripleOf(saved))
      : undefined
    this.resolvedForBind.delete(id)
    if (resolved) {
      this.introducing.set(window, resolved)
      this.rememberGood(id, resolved.bounds, { id: resolved.display, workArea: resolved.area })
    } else if (geometry && preassigned) {
      this.lastGood.set(id, { bounds: copyRect(preassigned.bounds), display: preassigned.display, area: copyRect(preassigned.area) })
    } else if (geometry) {
      this.rememberGeometry(id, window)
    }
    this.known.add(id)
    this.data.closed = this.data.closed.filter(item => item.id !== id)
    const schedule = (): void => {
      this.rememberGeometry(id, window)
      if (!this.enabled || this.paused || this.suspended()) return
      clearTimeout(this.pending)
      this.pending = setTimeout(() => { this.save() }, 300)
    }
    window.on('focus', () => {
      if (!this.owners.delete(id)) return
      this.owners.set(id, window)
      schedule()
    })
    window.on('move', schedule).on('resize', schedule).on('maximize', schedule).on('unmaximize', schedule)
      .on('minimize', schedule).on('restore', schedule).on('enter-full-screen', schedule).on('leave-full-screen', schedule)
    window.once('closed', () => {
      if (this.owners.get(id) === window) this.owners.delete(id)
      this.introducing.delete(window)
      if (!this.data.windows.some(item => item.id === id) && !this.data.closed.some(item => item.id === id)) {
        this.lastGood.delete(id)
        this.resolvedForBind.delete(id)
      }
    })
    this.save()
  }

  /**
   * Retain a bounded undo history only for explicit closes.
   * @param window - Accepted close target immediately before destroy().
   */
  close(window: BrowserWindow): void {
    for (const [id, owner] of this.owners) {
      if (owner !== window) continue
      this.owners.delete(id)
      if (!this.paused) {
        this.data.closed = [...this.data.closed.slice(-9), this.capture(id, window)]
        this.save()
      }
      break
    }
  }

  /**
   * Apply native modes after revealing a window.
   * @param window - Newly visible product window.
   * @param saved - Original modes for this persistent identity.
   */
  showMode(window: BrowserWindow, saved?: SavedWindow): void {
    this.introducing.delete(window)
    this.markWhenStable()
    if (!saved || !this.data.options.geometry) return
    if (saved.fullscreen) window.setFullScreen(true)
    else if (saved.maximized) window.maximize()
    if (saved.minimized) window.minimize()
  }

  /**
   * Start recording once the initial workspace has entered and all scheduled owners exist.
   * @param active - First window shown, ahead of background windows.
   */
  ready(active: BrowserWindow): void {
    if (this.enabled) return
    for (const [id, owner] of this.owners) {
      if (owner !== active) continue
      this.owners.delete(id)
      this.owners.set(id, active)
      break
    }
    this.enabled = true
    this.save()
    this.markWhenStable()
  }

  private markWhenStable(): void {
    if (this.enabled && !this.paused && this.data.attempts > 0 && !this.introducing.size) {
      clearTimeout(this.healthy)
      this.healthy = setTimeout(() => {
        if (!this.suspended()) this.finish()
      }, 15_000)
    }
  }

  /**
   * Flush pending geometry and clear the startup failure counter before teardown.
   * @param fullscreenOwner - Window forced out of fullscreen by the native update prompt.
   */
  finish(fullscreenOwner?: BrowserWindow): void {
    clearTimeout(this.healthy)
    clearTimeout(this.pending)
    if (this.paused || this.suspended()) return
    this.data.attempts = 0
    if (this.enabled) this.save(false, fullscreenOwner)
    else if (this.initial) this.persist()
  }

  /**
   * Save all live owners, including those still awaiting renderer startup.
   * @param manual - Explicit UI save, which resumes persistence and replaces the manual restore target.
   * @param fullscreenOwner - Window whose fullscreen state should survive an update prompt.
   */
  save(manual = false, fullscreenOwner?: BrowserWindow): void {
    if (!this.enabled || (this.paused && !manual) || this.suspended()) return
    clearTimeout(this.pending)
    try {
      const windows = [...this.owners].filter(([, owner]) => !owner.isDestroyed()).map(([id, owner]) => {
        const item = this.capture(id, owner)
        return owner === fullscreenOwner ? { ...item, fullscreen: true } : item
      })
      if (!windows.length) return
      this.write({ ...this.data, windows, savedAt: Date.now(), attempts: manual ? 0 : this.data.attempts })
      if (manual || !this.previous.length) { this.previous = windows; this.paused = false }
    } catch (error) {
      if (manual) throw error
      console.error('Could not save Desktop windows', error)
    }
  }

  /** Clear both copies, notify renderers, and pause automatic capture for this run. */
  clear(): void {
    const empty = { ...this.data, windows: [], closed: [], attempts: 0, savedAt: 0 }
    this.atomic(this.backup, empty)
    this.atomic(this.path, empty)
    this.paused = true
    this.previous = []
    this.committed = structuredClone(empty)
    this.data = empty
    this.lastGood.clear()
    this.resolvedForBind.clear()
    this.pendingFresh.clear()
    this.introducing.clear()
    this.backupPool.length = 0
    this.discard([...this.known])
    for (const id of this.owners.keys()) this.known.add(id)
  }

  /**
   * Move windows from other displays to the active display.
   * @param owner - Window invoking the menu action.
   */
  gather(owner: BrowserWindow): void {
    const display = this.screens.getDisplayMatching(owner.getBounds())
    for (const [id, window] of this.owners) {
      const saved = this.capture(id, window)
      if (saved.display !== display.id) {
        const next = mapBounds(saved, display)
        window.setBounds(next)
        this.lastGood.set(id, { bounds: copyRect(next), display: display.id, area: copyRect(display.workArea) })
      }
    }
    this.save()
  }

  /**
   * Keep live content and restore missing windows at most once.
   * @param reopen - Select the latest closed window instead of the previous layout.
   * @param open - Synchronously register a missing owner before loading its document.
   * @param recoveryWindow - Untouched startup placeholder to remove after a confirmed retry.
   */
  restore(reopen: boolean, open: (saved: SavedWindow) => void, recoveryWindow?: BrowserWindow): void {
    const targets = reopen ? this.data.closed.slice(-1) : this.previous
    if (!targets.length) return
    if (this.paused && reopen) return
    const wasPaused = this.paused
    const geometry = this.data.options.geometry
    let resolvedList = targets
    if (geometry) {
      const targetIds = new Set(targets.map(item => item.id))
      const resolvedGeometry = this.resolveGroup(targets, this.collectLive(id => !targetIds.has(id)))
      resolvedList = targets.map((item, index) => withTriple(item, resolvedGeometry[index] ?? tripleOf(item)))
    }
    this.paused = true
    try {
      for (const saved of resolvedList) {
        const window = this.owners.get(saved.id)
        if (!window) {
          if (!geometry) {
            open(saved)
          } else {
            this.resolvedForBind.set(saved.id, saved)
            try { open(saved) } finally { this.resolvedForBind.delete(saved.id) }
          }
        } else if (geometry) {
          this.rememberGood(saved.id, saved.bounds, { id: saved.display, workArea: saved.area })
          if (window.isMinimized()) window.restore()
          if (window.isMaximized()) window.unmaximize()
          window.setBounds(copyRect(saved.bounds))
          if (window.isFullScreen() && !saved.fullscreen) window.setFullScreen(false)
          this.showMode(window, saved)
        }
      }
      if (recoveryWindow && this.protectedStartup && targets.every(item => this.owners.has(item.id))) recoveryWindow.destroy()
    } finally {
      this.paused = wasPaused
    }
    if (!targets.every(item => this.owners.has(item.id))) return
    this.paused = false
    this.save()
    this.markWhenStable()
  }

  private atomic(path: string, value: Snapshot): void {
    const temporary = `${path}.tmp`
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 })
    renameSync(temporary, path)
  }

  private persist(): void {
    try { this.write(this.data) }
    catch (error) { console.error('Could not record Desktop startup', error) }
  }

  private write(next: Snapshot): void {
    const validated = snapshot.parse(next)
    const old = this.committed
    if (old) this.atomic(this.backup, old)
    this.atomic(this.path, validated)
    this.data = validated
    this.committed = structuredClone(validated)
    const retained = new Set([...identities(old), ...identities(validated), ...this.previous.map(item => item.id), ...this.owners.keys()])
    if (this.enabled) this.discard([...this.known].filter(id => !retained.has(id)))
  }

  private discard(ids: string[]): void {
    if (!ids.length) return
    for (const id of ids) {
      this.known.delete(id)
      this.lastGood.delete(id)
      this.resolvedForBind.delete(id)
      this.pendingFresh.delete(id)
    }
    for (const window of this.owners.values()) {
      if (!window.isDestroyed()) window.webContents.send(DESKTOP_IPC.windowDiscard, ids)
    }
  }
}
