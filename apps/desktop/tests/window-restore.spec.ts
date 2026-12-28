import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, Display, Rectangle, Screen } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { WindowRestore, mapBounds, type SavedWindow } from '../src/window-restore.ts'

const primary = { id: 1, workArea: { x: 0, y: 20, width: 1600, height: 900 } } as Display
const external = { id: 2, workArea: { x: -3200, y: 0, width: 3200, height: 1800 } } as Display
const screens = {
  getPrimaryDisplay: () => primary,
  getAllDisplays: () => [primary],
  getDisplayMatching: ({ x }: { x: number }) => x < 0 ? external : primary,
}
let directory: string
beforeEach(() => {
  vi.useFakeTimers()
  directory = mkdtempSync(join(tmpdir(), 'dsh-window-restore-'))
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(directory, { recursive: true, force: true })
})
function launch(suspended = () => false): WindowRestore {
  const store = new WindowRestore(directory, screens, suspended)
  store.starting()
  return store
}
function create(store: WindowRestore, saved?: SavedWindow, secondary = false) {
  const { id, argument, bounds } = store.prepare(saved)
  const frame = bounds ?? { x: 100, y: 50, width: 840, height: 700 }
  const owner = new EventEmitter() as BrowserWindow
  const native = Object.assign(owner, {
    destroy: vi.fn(),
    getNormalBounds: () => frame, getBounds: () => frame, setBounds: vi.fn(),
    isDestroyed: () => false, isMaximized: vi.fn(() => false), isMinimized: () => false,
    isFullScreen: () => false, maximize: vi.fn(), webContents: { send: vi.fn() },
  })
  native.destroy.mockImplementation(() => { owner.emit('closed') })
  store.bind(id, owner, saved, saved?.secondary ?? secondary)
  store.showMode(owner, saved)
  return { id, argument, frame, owner, native }
}

it('preserves the original IDs and last focus across five normal restarts', () => {
  const first = launch()
  const active = create(first)
  const left = create(first)
  const right = create(first)
  expect(active.argument).toContain(':true:true:true')
  expect(left.argument).toContain(':false:true:true')
  first.ready(active.owner)
  first.finish()
  for (let index = 0; index < 5; index++) {
    const store = launch()
    expect(store.initial?.id).toBe(active.id)
    expect(store.remaining.map(item => item.id)).toEqual([left.id, right.id])
    const restored = create(store, store.initial)
    expect(restored.argument).toContain(':false:true:true')
    for (const item of store.remaining) create(store, item)
    store.ready(restored.owner)
    store.finish()
  }
})

it('preserves the pre-update fullscreen state and keeps a secondary window secondary after closing the main one', () => {
  const store = launch()
  const main = create(store)
  const secondary = create(store, undefined, true)
  store.ready(main.owner)
  store.close(main.owner)
  store.finish(secondary.owner)
  const next = launch()
  expect(next.initial).toMatchObject({ id: secondary.id, secondary: true, fullscreen: true })
  expect(next.remaining).toHaveLength(0)
})

it('debounces focus and geometry, flushing on quit before native teardown', () => {
  let suspended = false
  const store = launch(() => suspended)
  const left = create(store)
  const right = create(store)
  store.ready(left.owner)
  const initial = store.status().savedAt
  right.native.emit('focus')
  right.frame.x = 370
  vi.advanceTimersByTime(200)
  right.native.emit('move')
  vi.advanceTimersByTime(200)
  expect(store.status().savedAt).toEqual(initial)
  vi.advanceTimersByTime(100)
  expect(store.status().savedAt).toEqual(initial + 500)
  right.frame.x = 420
  right.native.emit('move')
  store.finish()
  suspended = true
  right.native.emit('closed')
  left.native.emit('move')
  vi.advanceTimersByTime(500)
  const next = launch()
  expect(next.initial).toMatchObject({ id: right.id, bounds: { x: 420 } })
  expect(next.remaining).toHaveLength(1)
})

it('scales missing displays, handles negative origins, and gathers foreign windows only', () => {
  const store = launch()
  const main = create(store)
  const second = create(store)
  Object.assign(second.frame, { x: -2400, y: 120, width: 1400, height: 1400 })
  store.ready(main.owner)
  store.gather(main.owner)
  expect(main.native.setBounds).not.toHaveBeenCalled()
  const expected = { x: 400, y: 80, width: 700, height: 700 }
  expect(second.native.setBounds).toHaveBeenCalledWith(expected)
  const next = launch()
  const saved = next.remaining[0]!
  expect(next.prepare(saved).bounds).toEqual(expected)
  expect(mapBounds(saved, external)).toEqual(second.frame)
  expect(mapBounds({ ...saved, bounds: { x: 5000, y: -200, width: 4000, height: 3000 } }, primary)).toEqual(primary.workArea)
})

it.each(['last', 'new'] as const)('honors %s and passes disabled preferences on the next launch', (mode) => {
  const first = launch()
  const active = create(first)
  create(first)
  first.ready(active.owner)
  first.configure({ mode, geometry: false, layout: false, reading: false })
  expect(() => { first.configure({ id: 'fake' }) }).toThrow()
  const next = launch()
  expect(next.remaining).toEqual([])
  expect(next.initial?.id).toEqual(mode === 'last' ? active.id : undefined)
  const boot = next.prepare(next.initial)
  expect(boot.bounds).toBeUndefined()
  expect(boot.argument).toContain(':false:false:false')
})

it('keeps two incomplete launches from overwriting the last usable snapshot', () => {
  const first = launch()
  const active = create(first)
  first.ready(active.owner)
  expect(launch().initial?.id).toBe(active.id)
  expect(launch().initial?.id).toBe(active.id)
  const safe = launch()
  expect(safe.protectedStartup).toBe(true)
  expect(safe.initial).toBeUndefined()
  const fallback = create(safe)
  safe.ready(fallback.owner)
  safe.finish()
  const open = vi.fn()
  safe.restore(false, open)
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: active.id }))
  safe.save(true)
  expect(launch().initial?.id).toBe(fallback.id)
})

it('removes only the startup placeholder on a successful retry and never closes restored work', () => {
  const first = launch()
  const active = create(first)
  first.ready(active.owner)
  launch()
  launch()
  const safe = launch()
  const fallback = create(safe, undefined, safe.blankSecondary)
  safe.ready(fallback.owner)
  const opened: ReturnType<typeof create>[] = []
  const open = (item: SavedWindow): void => { opened.push(create(safe, item)) }
  safe.restore(false, open, fallback.owner)
  expect(fallback.native.destroy).toHaveBeenCalledOnce()
  safe.restore(false, open)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.native.destroy).not.toHaveBeenCalled()
  vi.advanceTimersByTime(15_000)
  expect(launch().initial?.id).toBe(active.id)
})

it('keeps a fresh startup independent of the primary when manually opening the previous layout', () => {
  const first = launch()
  const active = create(first)
  first.ready(active.owner)
  first.configure({ mode: 'new' })
  const next = launch()
  const blank = create(next, undefined, next.blankSecondary)
  next.ready(blank.owner)
  next.restore(false, (item) => { create(next, item) })
  next.configure({ mode: 'all' })
  next.finish()
  const check = launch()
  expect(check.initial).toMatchObject({ id: active.id, secondary: false })
  expect(check.remaining).toMatchObject([{ id: blank.id, secondary: true }])
})

it('clears both snapshots, undo history and active Client view data until explicit save', () => {
  const store = launch()
  const active = create(store)
  const old = create(store)
  store.ready(active.owner)
  store.close(old.owner)
  store.clear()
  expect(active.native.webContents.send).toHaveBeenCalledWith(DESKTOP_IPC.windowDiscard, expect.arrayContaining([old.id, active.id]))
  store.finish()
  const reopen = vi.fn()
  store.restore(true, reopen)
  store.restore(false, reopen)
  expect(reopen).not.toHaveBeenCalled()
  const next = launch()
  expect(next.status()).toMatchObject({ savedAt: 0, count: 0 })
  expect(next.prepare().argument).toContain(':false:true:true')
  store.save(true)
  expect(launch().initial?.id).toBe(active.id)
})

it('retains a closed ID while the backup references it, then announces eviction', () => {
  const store = launch()
  const active = create(store)
  store.ready(active.owner)
  const old = create(store)
  store.close(old.owner)
  for (let index = 0; index < 10; index++) store.close(create(store).owner)
  expect(active.native.webContents.send).not.toHaveBeenCalled()
  store.save()
  expect(active.native.webContents.send).toHaveBeenCalledExactlyOnceWith(DESKTOP_IPC.windowDiscard, [old.id])
})

it('uses the previous valid file after a corrupt write, ignoring an unusable backup', () => {
  const store = launch()
  const active = create(store)
  store.ready(active.owner)
  active.native.isMaximized.mockReturnValue(true)
  store.save()
  store.finish()
  const path = join(directory, 'window-restore.json')
  writeFileSync(path, '{')
  const recovered = launch()
  expect(recovered.initial?.id).toBe(active.id)
  expect(create(recovered, recovered.initial).native.maximize).toHaveBeenCalledOnce()
  writeFileSync(path, '{}')
  writeFileSync(`${path}.bak`, '{')
  expect(launch().initial).toBeUndefined()
})

function intersectionArea(a: Rectangle, b: Rectangle): number {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  return width * height
}

/** Usability rule from design decision 1: top 32 DIP exposes at least 64 DIP width x 16 DIP height. */
function hasUsableTopArea(bounds: Rectangle, area: Rectangle): boolean {
  const stripHeight = Math.min(32, bounds.height)
  const overlapHeight = Math.min(bounds.y + stripHeight, area.y + area.height) - Math.max(bounds.y, area.y)
  const overlapWidth = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x)
  return overlapWidth >= Math.min(64, bounds.width) && overlapHeight >= Math.min(16, stripHeight)
}

function insideWorkArea(bounds: Rectangle, area: Rectangle): boolean {
  return bounds.x >= area.x && bounds.y >= area.y
    && bounds.x + bounds.width <= area.x + area.width && bounds.y + bounds.height <= area.y + area.height
}

function liveFrames(session: SimSession): Map<string, Rectangle> {
  const result = new Map<string, Rectangle>()
  for (const [id, sim] of session.byId) {
    if (!sim.destroyedFlag) result.set(id, { ...sim.frame })
  }
  return result
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

function readWindows(path: string): SavedWindow[] {
  return (readJson(path)['windows'] as SavedWindow[] | undefined) ?? []
}

function readClosed(path: string): SavedWindow[] {
  return (readJson(path)['closed'] as SavedWindow[] | undefined) ?? []
}

function snapshotOf(windows: SavedWindow[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    options: { mode: 'all', geometry: true, layout: true, reading: true },
    savedAt: 1000,
    attempts: 0,
    windows,
    closed: [],
    ...overrides,
  }
}

function savedWindow(
  id: string,
  bounds: Rectangle,
  monitor: { id: number; workArea: Rectangle } = primary,
  extra: Partial<SavedWindow> = {},
): SavedWindow {
  return {
    id, secondary: false, bounds: { ...bounds }, display: monitor.id, area: { ...monitor.workArea },
    fullscreen: false, maximized: false, minimized: false, ...extra,
  }
}

/** Stateful screen service: getAllDisplays, getPrimaryDisplay and getDisplayMatching always agree on online displays. */
class SimScreens {
  private displays: Display[]
  private primaryId: number

  constructor(displays: Array<{ id: number; workArea: Rectangle }>, primaryId = displays[0]!.id) {
    this.displays = displays.map(item => ({ ...item, workArea: { ...item.workArea } })) as Display[]
    this.primaryId = primaryId
  }

  setOnline(displays: Array<{ id: number; workArea: Rectangle }>, primaryId = this.primaryId): void {
    this.displays = displays.map(item => ({ ...item, workArea: { ...item.workArea } })) as Display[]
    this.primaryId = primaryId
  }

  readonly service: Pick<Screen, 'getPrimaryDisplay' | 'getAllDisplays' | 'getDisplayMatching'> = {
    getPrimaryDisplay: () => this.displays.find(item => item.id === this.primaryId) ?? this.displays[0]!,
    getAllDisplays: () => [...this.displays],
    getDisplayMatching: (bounds: Rectangle) => {
      let best = this.displays[0]!
      let bestOverlap = -1
      for (const display of this.displays) {
        const area = intersectionArea(bounds, display.workArea)
        if (area > bestOverlap) { best = display; bestOverlap = area }
      }
      return best
    },
  }
}

/** Mutable native window double; geometry and mode flags change through native methods and events. */
class SimulatedWindow {
  readonly owner: BrowserWindow
  readonly id: string
  frame: Rectangle
  maximized = false
  minimized = false
  fullscreen = false
  destroyedFlag = false
  private readonly minWidth = 520
  private readonly minHeight = 600

  readonly setBounds = vi.fn((next: Partial<Rectangle>) => {
    if (next.x !== undefined) this.frame.x = next.x
    if (next.y !== undefined) this.frame.y = next.y
    if (next.width !== undefined) this.frame.width = Math.max(this.minWidth, next.width)
    if (next.height !== undefined) this.frame.height = Math.max(this.minHeight, next.height)
    this.owner.emit('move')
    this.owner.emit('resize')
  })
  readonly maximize = vi.fn(() => { this.maximized = true; this.owner.emit('maximize') })
  readonly unmaximize = vi.fn(() => { this.maximized = false; this.owner.emit('unmaximize') })
  readonly minimize = vi.fn(() => { this.minimized = true; this.owner.emit('minimize') })
  readonly restore = vi.fn(() => { this.minimized = false; this.owner.emit('restore') })
  readonly setFullScreen = vi.fn((flag: boolean) => {
    this.fullscreen = flag
    this.owner.emit(flag ? 'enter-full-screen' : 'leave-full-screen')
  })
  readonly destroy = vi.fn(() => {
    if (this.destroyedFlag) return
    this.destroyedFlag = true
    this.owner.emit('closed')
  })
  readonly send = vi.fn()

  constructor(id: string, initial: Rectangle) {
    this.id = id
    this.frame = { ...initial }
    this.owner = new EventEmitter() as BrowserWindow
    Object.assign(this.owner, {
      getNormalBounds: () => ({ ...this.frame }),
      getBounds: () => ({ ...this.frame }),
      setBounds: this.setBounds,
      isDestroyed: () => this.destroyedFlag,
      isMaximized: () => this.maximized,
      isMinimized: () => this.minimized,
      isFullScreen: () => this.fullscreen,
      maximize: this.maximize,
      unmaximize: this.unmaximize,
      minimize: this.minimize,
      restore: this.restore,
      setFullScreen: this.setFullScreen,
      destroy: this.destroy,
      webContents: { send: this.send },
    })
  }

  discardCalls(): unknown[][] {
    return this.send.mock.calls.filter(args => args[0] === DESKTOP_IPC.windowDiscard)
  }

  moveTo(bounds: Partial<Rectangle>, event = 'move'): void {
    Object.assign(this.frame, bounds)
    this.owner.emit(event)
  }
}

interface SimSession {
  store: WindowRestore
  byId: Map<string, SimulatedWindow>
}

/** Mirrors main.ts createApplicationWindow + enterWorkspace window introduction order. */
class SimApp {
  private readonly screens: SimScreens

  constructor(readonly directory: string, screens?: SimScreens) {
    this.screens = screens ?? new SimScreens([primary])
  }

  launch(): WindowRestore {
    const store = new WindowRestore(this.directory, this.screens.service, () => false)
    store.starting()
    return store
  }

  /** Native frame comes from prepare.bounds when present, else the constructor/default position. */
  createApplicationWindow(
    store: WindowRestore,
    saved?: SavedWindow,
    options: { additional?: boolean; position?: Rectangle } = {},
  ): SimulatedWindow {
    const secondary = saved?.secondary ?? (options.additional || store.blankSecondary)
    const prepared = store.prepare(saved)
    const initial = prepared.bounds ?? options.position ?? { x: 100, y: 50, width: 1280, height: 820 }
    const sim = new SimulatedWindow(prepared.id, initial)
    store.bind(prepared.id, sim.owner, saved, secondary)
    return sim
  }

  /** Mirrors main.ts openAdditionalWindow (createApplicationWindow(true, saved) + showMode). */
  openAdditional(store: WindowRestore, saved?: SavedWindow, options: { position?: Rectangle } = {}): SimulatedWindow {
    const sim = this.createApplicationWindow(store, saved, { additional: true, ...options })
    store.showMode(sim.owner, saved)
    return sim
  }

  boot(store = this.launch()): SimSession {
    const byId = new Map<string, SimulatedWindow>()
    const primarySim = this.createApplicationWindow(store, store.initial)
    byId.set(primarySim.id, primarySim)
    store.showMode(primarySim.owner, store.initial)
    for (const saved of store.remaining) {
      const sim = this.createApplicationWindow(store, saved)
      byId.set(sim.id, sim)
      store.showMode(sim.owner, saved)
    }
    store.ready(primarySim.owner)
    return { store, byId }
  }

  writeSnapshots(main: unknown, backup?: unknown): void {
    const path = join(this.directory, 'window-restore.json')
    if (typeof main === 'string') writeFileSync(path, main)
    else writeFileSync(path, JSON.stringify(main))
    if (backup !== undefined) {
      if (typeof backup === 'string') writeFileSync(`${path}.bak`, backup)
      else writeFileSync(`${path}.bak`, JSON.stringify(backup))
    }
  }
}

function assertNoPairOverlap(rects: Rectangle[]): void {
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      expect(intersectionArea(rects[i]!, rects[j]!),
        `overlap between #${String(i)}=${JSON.stringify(rects[i])} and #${String(j)}=${JSON.stringify(rects[j])}`).toBe(0)
    }
  }
}

function assertUsableOnScreen(bounds: Rectangle, areas: Rectangle[]): void {
  expect(areas.some(area => hasUsableTopArea(bounds, area)),
    `expected usable top strip for ${JSON.stringify(bounds)} on ${JSON.stringify(areas)}`).toBe(true)
}

// Archived Mac work area (project-title-93eb/rev-3e3d8085); IDs below are synthesized because the archive had none.
const macArea: Rectangle = { x: 0, y: 31, width: 2560, height: 1409 }
const macMonitor = { id: 1, workArea: macArea }
const g1Ids = {
  narrowA: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb61', // 613 x 1092
  narrowB: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb62', // 599 x 1095
  wideC: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb63', // 1282 x 1094
}

function macWindow(
  id: string, x: number, y: number, width: number, height: number,
  secondary = false, extra: Partial<SavedWindow> = {},
): SavedWindow {
  return savedWindow(id, { x, y, width, height }, macMonitor, { ...extra, secondary })
}

interface G1Scenario {
  name: string
  thirdWindowMustStay: boolean
  main: SavedWindow[]
  backup: SavedWindow[]
}

const g1Scenarios: G1Scenario[] = [
  {
    name: 'G1-a all three windows anomalous at bottom-right (2559,1408)',
    thirdWindowMustStay: false,
    main: [
      macWindow(g1Ids.narrowA, 2559, 1408, 613, 1092, false),
      macWindow(g1Ids.narrowB, 2559, 1408, 599, 1095, true),
      macWindow(g1Ids.wideC, 2559, 1408, 1282, 1094, false),
    ],
    backup: [
      macWindow(g1Ids.narrowA, 2559, 1408, 613, 1092, false),
      macWindow(g1Ids.narrowB, 2559, 1408, 599, 1095, true),
      macWindow(g1Ids.wideC, 2559, 1408, 1282, 1094, false),
    ],
  },
  {
    name: 'G1-b two narrow windows anomalous at (2559,1408) and wide window normal at (1278,346)',
    thirdWindowMustStay: true,
    main: [
      macWindow(g1Ids.narrowA, 2559, 1408, 613, 1092, false),
      macWindow(g1Ids.narrowB, 2559, 1408, 599, 1095, true),
      macWindow(g1Ids.wideC, 1278, 346, 1282, 1094, false),
    ],
    backup: [
      macWindow(g1Ids.narrowA, 2559, 1408, 613, 1092, false),
      macWindow(g1Ids.narrowB, 2559, 1408, 599, 1095, true),
      macWindow(g1Ids.wideC, 1278, 346, 1282, 1094, false),
    ],
  },
  {
    name: 'G1-c main clamped to pairwise edges and backup mixed (archived mac-geometry.json)',
    thirdWindowMustStay: true,
    main: [
      macWindow(g1Ids.narrowA, 1947, 348, 613, 1092, false),
      macWindow(g1Ids.narrowB, 1961, 345, 599, 1095, true),
      macWindow(g1Ids.wideC, 1278, 346, 1282, 1094, false),
    ],
    backup: [
      macWindow(g1Ids.narrowA, 2559, 1408, 613, 1092, false),
      macWindow(g1Ids.narrowB, 2559, 1408, 599, 1095, true),
      macWindow(g1Ids.wideC, 1278, 346, 1282, 1094, false),
    ],
  },
]

describe('G1 three-window real-sample regression (synthesized UUIDs)', () => {
  it.each(g1Scenarios.map(scenario => [scenario.name, scenario] as const))('%s restores visible non-overlapping windows', (_name, scenario) => {
    const caseDirectory = mkdtempSync(join(directory, 'g1-'))
    const app = new SimApp(caseDirectory, new SimScreens([macMonitor]))
    app.writeSnapshots(snapshotOf(scenario.main, { savedAt: 2000 }), snapshotOf(scenario.backup, { savedAt: 1999 }))

    const first = app.boot()
    const rolesOf = (session: SimSession): Record<string, Rectangle> => ({
      narrowA: session.byId.get(g1Ids.narrowA)!.frame,
      narrowB: session.byId.get(g1Ids.narrowB)!.frame,
      wideC: session.byId.get(g1Ids.wideC)!.frame,
    })
    const firstRoles = rolesOf(first)
    const context = `${scenario.name} startup-1 rectangles=${JSON.stringify(firstRoles)}`
    // Widths 1212 DIP fit into the 1278 DIP strip left of wideC; no pair may overlap.
    expect(firstRoles.narrowA).toMatchObject({ width: 613, height: 1092 })
    expect(firstRoles.narrowB).toMatchObject({ width: 599, height: 1095 })
    expect(firstRoles.wideC).toMatchObject({ width: 1282, height: 1094 })
    for (const [role, frame] of Object.entries(firstRoles)) {
      expect(hasUsableTopArea(frame, macArea), `${context} role=${role}`).toBe(true)
    }
    const ordered: Rectangle[] = [firstRoles.narrowA!, firstRoles.narrowB!, firstRoles.wideC!]
    assertNoPairOverlap(ordered)
    // Backup role must not overwrite primary roles (narrowB is secondary in main snapshots).
    const allSavedRoles = [first.store.initial, ...first.store.remaining].filter(item => item !== undefined)
    expect(allSavedRoles.find(item => item.id === g1Ids.narrowB)?.secondary).toBe(true)
    expect(allSavedRoles.find(item => item.id === g1Ids.narrowA)?.secondary).toBe(false)
    if (scenario.thirdWindowMustStay) {
      expect(firstRoles.wideC, context).toEqual({ x: 1278, y: 346, width: 1282, height: 1094 })
    }
    first.store.finish()

    const second = app.boot()
    const secondRoles = rolesOf(second)
    expect(secondRoles, `${scenario.name} restart drift`).toEqual(firstRoles)
    expect(second.store.initial?.id).toBe(first.store.initial?.id)
    expect(second.store.remaining.map(item => item.id)).toEqual(first.store.remaining.map(item => item.id))
    second.store.finish()
  })
})

const g2Ids = {
  first: '2c7410fe-63ff-4feb-b4a9-a4fce0f0efd7',
  second: '7c4047fd-1409-4243-96df-5a6bb1f89432',
}

describe('G2 last usable geometry capture and persistence', () => {
  it('retains a position moved less than 300 ms ago when the WM hides the window before debounce fires', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    app.writeSnapshots(snapshotOf([
      macWindow(g2Ids.first, 300, 200, 613, 1092, false),
      macWindow(g2Ids.second, 1100, 200, 599, 1095, true),
    ]))
    const session = app.boot()
    const path = join(directory, 'window-restore.json')
    const first = session.byId.get(g2Ids.first)!

    first.moveTo({ x: 420, y: 260 }, 'move')
    vi.advanceTimersByTime(100)
    first.moveTo({ x: 2559, y: 1408 }, 'move')
    session.store.finish()

    const savedFirst = readWindows(path).find(item => item.id === g2Ids.first)
    expect(savedFirst?.bounds, `saved after immediate quit: ${JSON.stringify(savedFirst?.bounds)}`).toEqual({
      x: 420, y: 260, width: 613, height: 1092,
    })
  })

  it('retains the last usable position when an abnormal hide is saved after the debounce interval', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    app.writeSnapshots(snapshotOf([
      macWindow(g2Ids.first, 300, 200, 613, 1092, false),
      macWindow(g2Ids.second, 1100, 200, 599, 1095, true),
    ]))
    const session = app.boot()
    const first = session.byId.get(g2Ids.first)!
    first.moveTo({ x: 420, y: 260 }, 'resize')
    vi.advanceTimersByTime(100)
    first.moveTo({ x: 2559, y: 1408 }, 'move')
    vi.advanceTimersByTime(400)
    session.store.finish()

    const next = app.boot(app.launch())
    expect(next.byId.get(g2Ids.first)!.frame).toEqual({ x: 420, y: 260, width: 613, height: 1092 })
    expect(next.byId.get(g2Ids.second)!.frame).toEqual({ x: 1100, y: 200, width: 599, height: 1095 })
  })

  it.each(['debounce timer', 'other window focus', 'manual save', 'finish on quit'] as const)(
    'keeps per-ID last usable bounds on %s and preserves role, modes and window count across quit and reopen',
    (trigger) => {
      const app = new SimApp(directory, new SimScreens([macMonitor]))
      app.writeSnapshots(snapshotOf([
        macWindow(g2Ids.first, 300, 200, 613, 1092, false),
        macWindow(g2Ids.second, 1100, 200, 599, 1095, true, { maximized: true }),
      ]))
      const session = app.boot()
      const path = join(directory, 'window-restore.json')
      const first = session.byId.get(g2Ids.first)!
      const second = session.byId.get(g2Ids.second)!
      expect(second.maximized).toBe(true)

      // Valid position update, then pushed to the corner within 100 ms (debounce still pending).
      const movedFirst: Rectangle = { x: 360, y: 240, width: 613, height: 1092 }
      first.moveTo({ x: 360, y: 240 }, 'move')
      vi.advanceTimersByTime(100)
      first.moveTo({ x: 2559, y: 1408 }, 'move')

      // Save triggers while getNormalBounds() is already at the anomalous corner.
      if (trigger === 'debounce timer') vi.advanceTimersByTime(400)
      else if (trigger === 'other window focus') { second.owner.emit('focus'); vi.advanceTimersByTime(350) }
      else if (trigger === 'manual save') session.store.save(true)
      else session.store.finish()

      const persisted = readWindows(path)
      expect(persisted.map(item => item.id).sort()).toEqual([g2Ids.first, g2Ids.second].sort())
      const byId = new Map(persisted.map(item => [item.id, item]))
      expect(byId.get(g2Ids.first)?.bounds, `${trigger} first bounds`).toEqual(movedFirst)
      expect(byId.get(g2Ids.second)?.bounds, `${trigger} second bounds`).toEqual({
        x: 1100, y: 200, width: 599, height: 1095,
      })
      expect(byId.get(g2Ids.first)?.secondary).toBe(false)
      expect(byId.get(g2Ids.second)?.secondary).toBe(true)
      expect(byId.get(g2Ids.second)?.maximized).toBe(true)

      session.store.finish()
      const next = app.boot(app.launch())
      expect(next.byId.size).toBe(2)
      expect(next.byId.get(g2Ids.first)!.frame).toEqual(movedFirst)
      expect(next.byId.get(g2Ids.second)!.maximized).toBe(true)
      // An explicit close of a window whose live bounds are anomalous also keeps its last usable geometry.
      const nextSecond = next.byId.get(g2Ids.second)!
      nextSecond.moveTo({ x: 2559, y: 1408 }, 'move')
      next.store.close(nextSecond.owner)
      expect(readClosed(path).find(item => item.id === g2Ids.second)?.bounds).toEqual({
        x: 1100, y: 200, width: 599, height: 1095,
      })
      expect(nextSecond.discardCalls()).toEqual([])
    },
  )
})

const g3Ids = {
  a: '1becc074-3bc3-40d2-bd89-6cbc4644449d',
  b: '16d0a650-20e3-4104-9f0b-e0e6851cf45d',
  c: '5bed0678-31b0-47cf-991c-06d72bc2f398',
}

describe('G3 backup mismatch, same-size IDs, corrupt primary and restart stability', () => {
  it('borrows only same-ID backup geometry from a shuffled backup without copying order, role or modes', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const posA: Rectangle = { x: 40, y: 60, width: 613, height: 1092 } // right 653
    const posB: Rectangle = { x: 670, y: 60, width: 599, height: 1095 } // right 1269 < wideC.x 1278
    const posC: Rectangle = { x: 1278, y: 346, width: 1282, height: 1094 }
    const main = [
      macWindow(g3Ids.a, 2559, 1408, 613, 1092, false),
      macWindow(g3Ids.b, 2559, 1408, 599, 1095, true, { maximized: true }),
      macWindow(g3Ids.c, posC.x, posC.y, posC.width, posC.height, false),
    ]
    // Shuffled backup order (b, c, a); wrong roles/modes in backup must never leak into main records.
    const backup = [
      macWindow(g3Ids.b, posB.x, posB.y, posB.width, posB.height, false, { maximized: false }),
      macWindow(g3Ids.c, posC.x, posC.y, posC.width, posC.height, true, { minimized: true }),
      macWindow(g3Ids.a, posA.x, posA.y, posA.width, posA.height, true),
    ]
    app.writeSnapshots(snapshotOf(main), snapshotOf(backup))
    const session = app.boot()

    expect(session.byId.get(g3Ids.a)!.frame, `a=${JSON.stringify(session.byId.get(g3Ids.a)!.frame)}`).toEqual(posA)
    expect(session.byId.get(g3Ids.b)!.frame).toEqual(posB)
    expect(session.byId.get(g3Ids.c)!.frame).toEqual(posC)
    assertNoPairOverlap([...liveFrames(session).values()])

    // Modes and roles follow primary main records only.
    expect(session.byId.get(g3Ids.b)!.maximized).toBe(true)
    expect(session.byId.get(g3Ids.b)!.minimized).toBe(false)
    expect(session.byId.get(g3Ids.c)!.minimized).toBe(false)
    const allSaved = [session.store.initial, ...session.store.remaining].filter(Boolean)
    expect(allSaved.map(item => item!.secondary).sort()).toEqual([false, false, true])
    expect(session.byId.get(g3Ids.a)!.discardCalls()).toEqual([])
  })

  it('correlates equal-sized windows strictly by ID and never steals another ID position or discards data', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const posA: Rectangle = { x: 40, y: 60, width: 613, height: 1092 }
    // a and b have identical dimensions 613x1092, different IDs. Only `a` has a trustworthy backup position.
    const main = [
      macWindow(g3Ids.a, 2559, 1408, 613, 1092, false),
      macWindow(g3Ids.b, 2559, 1408, 613, 1092, true),
      macWindow(g3Ids.c, 1278, 346, 1282, 1094, false),
    ]
    const backup = [
      macWindow(g3Ids.b, 2559, 1408, 613, 1092, false),
      macWindow(g3Ids.a, posA.x, posA.y, posA.width, posA.height, false),
      macWindow(g3Ids.c, 1278, 346, 1282, 1094, false),
    ]
    app.writeSnapshots(snapshotOf(main), snapshotOf(backup))
    const session = app.boot()
    const path = join(directory, 'window-restore.json')

    expect(session.byId.size).toBe(3)
    expect(session.byId.get(g3Ids.a)!.frame).toEqual(posA)
    expect(session.byId.get(g3Ids.c)!.frame).toEqual({ x: 1278, y: 346, width: 1282, height: 1094 })
    const frameB = session.byId.get(g3Ids.b)!.frame
    assertUsableOnScreen(frameB, [macArea])
    expect(frameB, `same-size b must not duplicate a=${JSON.stringify(posA)}`).not.toEqual(posA)
    assertNoPairOverlap([...liveFrames(session).values()])
    for (const sim of session.byId.values()) expect(sim.discardCalls()).toEqual([])
    expect(readWindows(path).map(item => item.id).sort()).toEqual([g3Ids.a, g3Ids.b, g3Ids.c].sort())
  })

  it('recovers from a corrupt primary with clean or anomalous backup and stays stable over three restarts', () => {
    for (const backupAnomalous of [false, true] as const) {
      const caseDirectory = mkdtempSync(join(directory, 'g3-corrupt-'))
      const app = new SimApp(caseDirectory, new SimScreens([macMonitor]))
      const posA: Rectangle = { x: 40, y: 90, width: 613, height: 1092 } // right 653
      const posB: Rectangle = { x: 660, y: 90, width: 599, height: 1095 } // right 1259 < posC.x 1278
      const posC: Rectangle = { x: 1278, y: 346, width: 1282, height: 1094 }
      const backup = [
        macWindow(g3Ids.a, backupAnomalous ? 2559 : posA.x, backupAnomalous ? 1408 : posA.y, 613, 1092, false),
        macWindow(g3Ids.b, backupAnomalous ? 2559 : posB.x, backupAnomalous ? 1408 : posB.y, 599, 1095, true),
        macWindow(g3Ids.c, posC.x, posC.y, posC.width, posC.height, false),
      ]
      app.writeSnapshots('{broken-json', snapshotOf(backup, { savedAt: 1500 }))

      const expectedFrames: Record<string, Rectangle> = {}
      for (let round = 0; round < 3; round++) {
        const session = app.boot(app.launch())
        const current = liveFrames(session)
        if (round === 0) {
          for (const [id, rect] of current) expectedFrames[id] = rect
          expect(current.size).toBe(3)
          expect(session.byId.get(g3Ids.c)!.frame).toEqual(posC)
          if (!backupAnomalous) {
            expect(session.byId.get(g3Ids.a)!.frame).toEqual(posA)
            expect(session.byId.get(g3Ids.b)!.frame).toEqual(posB)
          }
          const ordered = [...current.values()]
          assertNoPairOverlap(ordered)
          for (const rect of ordered) assertUsableOnScreen(rect, [macArea])
        } else {
          expect(Object.fromEntries(current), `corrupt-backupAnomalous=${String(backupAnomalous)} drift at restart ${String(round)}`)
            .toEqual(expectedFrames)
        }
        expect(session.byId.size).toBe(3)
        for (const sim of session.byId.values()) expect(sim.discardCalls()).toEqual([])
        session.store.finish()
      }
    }
  })

  it('allocates usable non-overlapping bounds for an abnormal window without history and keeps normal windows fixed', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const posNormal: Rectangle = { x: 60, y: 60, width: 1100, height: 900 }
    const main = [
      macWindow(g3Ids.a, posNormal.x, posNormal.y, posNormal.width, posNormal.height, false),
      macWindow(g3Ids.b, 2559, 1408, 1282, 1094, true), // no history, abnormal bounds
    ]
    app.writeSnapshots(snapshotOf(main))
    const session = app.boot()
    expect(session.byId.get(g3Ids.a)!.frame).toEqual(posNormal)
    const allocated = session.byId.get(g3Ids.b)!.frame
    expect(allocated).toMatchObject({ width: 1282, height: 1094 })
    assertUsableOnScreen(allocated, [macArea])
    expect(intersectionArea(allocated, posNormal),
      `allocated=${JSON.stringify(allocated)} overlaps normal=${JSON.stringify(posNormal)}`).toBe(0)
    expect(session.byId.get(g3Ids.a)!.discardCalls()).toEqual([])
  })

  it('staggers a reopened window without usable position history beside existing windows without moving them', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const posExisting: Rectangle = { x: 80, y: 60, width: 900, height: 700 }
    // Live window a is normal; closed record b carries only an old anomalous bottom-right coordinate.
    app.writeSnapshots(snapshotOf(
      [macWindow(g3Ids.a, posExisting.x, posExisting.y, posExisting.width, posExisting.height, false)],
      { closed: [macWindow(g3Ids.b, 2559, 1408, 1282, 1094, true)] },
    ))
    const session = app.boot()
    expect(session.byId.get(g3Ids.a)!.frame).toEqual(posExisting)

    const opened: SimulatedWindow[] = []
    session.store.restore(true, (saved) => {
      opened.push(app.openAdditional(session.store, saved))
    })
    expect(opened).toHaveLength(1)
    const reopenedFrame = opened[0]!.frame
    expect(reopenedFrame).toMatchObject({ width: 1282, height: 1094 })
    assertUsableOnScreen(reopenedFrame, [macArea])
    expect(session.byId.get(g3Ids.a)!.frame, 'reopen must not move already open windows').toEqual(posExisting)
    expect(intersectionArea(reopenedFrame, posExisting),
      `reopened=${JSON.stringify(reopenedFrame)} should find non-overlapping space beside existing=${JSON.stringify(posExisting)}`).toBe(0)
  })

  it('staggers consecutive brand-new windows created without saved records and never moves the original window', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const posOriginal: Rectangle = { x: 120, y: 80, width: 1280, height: 820 }
    app.writeSnapshots(snapshotOf([macWindow(g3Ids.a, posOriginal.x, posOriginal.y, posOriginal.width, posOriginal.height, false)]))
    const session = app.boot()
    const original = session.byId.get(g3Ids.a)!
    expect(original.frame).toEqual(posOriginal)

    // Three genuine new windows: saved === undefined (main.ts createApplicationWindow(true, undefined)),
    // native default size 1280x820, OS initially places each at the same conflicting default origin.
    const nativeDefaultPos: Rectangle = { x: 120, y: 80, width: 1280, height: 820 }
    const freshWindows: SimulatedWindow[] = []
    for (let index = 0; index < 3; index++) {
      const created = app.openAdditional(session.store, undefined, { position: nativeDefaultPos })
      freshWindows.push(created)
      vi.advanceTimersByTime(350)
    }

    expect(freshWindows).toHaveLength(3)
    expect(new Set(freshWindows.map(item => item.id)).size).toBe(3)
    expect(original.frame, 'creating new windows must not move the original window').toEqual(posOriginal)
    for (const [index, item] of freshWindows.entries()) {
      expect(item.frame).toMatchObject({ width: 1280, height: 820 })
      assertUsableOnScreen(item.frame, [macArea])
      expect(intersectionArea(item.frame, original.frame),
        `new window #${String(index)}=${JSON.stringify(item.frame)} must not completely overlap original=${JSON.stringify(original.frame)}`).toBeLessThan(item.frame.width * item.frame.height)
    }
    for (let i = 0; i < freshWindows.length; i++) {
      for (let j = i + 1; j < freshWindows.length; j++) {
        const a = freshWindows[i]!.frame
        const b = freshWindows[j]!.frame
        expect(intersectionArea(a, b),
          `new window #${String(i)}=${JSON.stringify(a)} and #${String(j)}=${JSON.stringify(b)} must not completely coincide`).toBeLessThan(a.width * a.height)
      }
    }
  })

  it('allocates distinct usable positions on restart for three history-less windows pushed to (2559,1408) before bind', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    app.writeSnapshots(snapshotOf([]))
    const first = app.launch()
    const ids: string[] = []
    for (let index = 0; index < 3; index++) {
      // saved === undefined: new identity without history, never shown at a usable position before bind.
      const prepared = first.prepare(undefined)
      const sim = new SimulatedWindow(prepared.id, { x: 2559, y: 1408, width: 1280, height: 820 })
      first.bind(prepared.id, sim.owner, undefined, true)
      first.showMode(sim.owner, undefined)
      if (index === 0) first.ready(sim.owner)
      ids.push(prepared.id)
    }
    first.save()
    first.finish()

    const diskWindows = readWindows(join(directory, 'window-restore.json'))
    expect(diskWindows.map(item => item.id).sort()).toEqual([...ids].sort())
    const diskRects = ids.map(id => diskWindows.find(item => item.id === id)!.bounds)
    for (const rect of diskRects) assertUsableOnScreen(rect, [macArea])
    for (let i = 0; i < diskRects.length; i++) {
      for (let j = i + 1; j < diskRects.length; j++) {
        const a = diskRects[i]!
        const b = diskRects[j]!
        expect(intersectionArea(a, b),
          `persisted windows #${String(i)}=${JSON.stringify(a)} and #${String(j)}=${JSON.stringify(b)} must not completely coincide`)
          .toBeLessThan(Math.min(a.width * a.height, b.width * b.height))
      }
    }

    const next = app.boot(app.launch())
    const frames = ids.map((id) => {
      const sim = next.byId.get(id)
      expect(sim, `window ${id} must be restored with its original ID`).toBeDefined()
      return sim!.frame
    })
    for (const [index, frame] of frames.entries()) {
      assertUsableOnScreen(frame, [macArea])
      expect(insideWorkArea(frame, macArea), `window #${String(index)} inside workArea: ${JSON.stringify(frame)}`).toBe(true)
    }
    for (let i = 0; i < frames.length; i++) {
      for (let j = i + 1; j < frames.length; j++) {
        const a = frames[i]!
        const b = frames[j]!
        expect(intersectionArea(a, b),
          `restored windows #${String(i)}=${JSON.stringify(a)} and #${String(j)}=${JSON.stringify(b)} must not completely coincide`)
          .toBeLessThan(Math.min(a.width * a.height, b.width * b.height))
      }
    }
  })
})

const g4Ids = {
  a: 'a0b7b403-2191-48d5-86bf-c206285e7c64',
  b: '3e26f478-370b-4474-8dbe-ed5ee3582c1f',
  c: 'ef64326d-2740-400d-939b-b7c88dd25460',
}

describe('G4 manual layouts, partial offscreen windows, threshold boundaries and cross-screen', () => {
  it('preserves overlapping legal edge-hugging windows when both snapshots hold only valid positions', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    // Exact bottom-right workArea positions (1947,348) and (1961,345); no anomalous (2559,1408) in either snapshot.
    const posA: Rectangle = { x: 1947, y: 348, width: 613, height: 1092 }
    const posB: Rectangle = { x: 1961, y: 345, width: 599, height: 1095 }
    const entries = [
      macWindow(g4Ids.a, posA.x, posA.y, posA.width, posA.height, false),
      macWindow(g4Ids.b, posB.x, posB.y, posB.width, posB.height, true),
    ]
    app.writeSnapshots(snapshotOf(entries), snapshotOf(entries))
    const session = app.boot()
    expect(session.byId.get(g4Ids.a)!.frame).toEqual(posA)
    expect(session.byId.get(g4Ids.b)!.frame).toEqual(posB)
  })

  it('brings a lone unusable bottom-right window into usable space without moving normal windows', () => {
    // Only one window at unusable (2559,1408) (1x32 visible); rearranging merely VALID clamped rects requires >=2 windows.
    const normal: Rectangle = { x: 1278, y: 346, width: 1282, height: 1094 }
    const main = [
      macWindow(g4Ids.a, 2559, 1408, 613, 1092, false),
      macWindow(g4Ids.b, normal.x, normal.y, normal.width, normal.height, true),
    ]
    for (const backup of [undefined, snapshotOf(main)]) {
      const caseDirectory = mkdtempSync(join(directory, 'g4-single-'))
      const singleApp = new SimApp(caseDirectory, new SimScreens([macMonitor]))
      singleApp.writeSnapshots(snapshotOf(main), backup)
      const session = singleApp.boot()
      expect(session.byId.get(g4Ids.b)!.frame, 'normal window must stay unmoved').toEqual(normal)
      const frameA = session.byId.get(g4Ids.a)!.frame
      expect(frameA).toMatchObject({ width: 613, height: 1092 })
      assertUsableOnScreen(frameA, [macArea])
      expect(session.byId.get(g4Ids.b)!.discardCalls()).toEqual([])
    }
  })

  it('keeps operable partially-offscreen and deliberately overlapping cascade windows unchanged on the same workArea', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    // Exactly 64 DIP of the top strip remains on the primary workArea (boundary inclusive -> usable -> keep original rect).
    const posEdge: Rectangle = { x: 2560 - 64, y: 31, width: 613, height: 1092 }
    const posCascade1: Rectangle = { x: 500, y: 200, width: 1000, height: 900 }
    const posCascade2: Rectangle = { x: 530, y: 230, width: 1000, height: 900 }
    const snap = snapshotOf([
      macWindow(g4Ids.a, posEdge.x, posEdge.y, posEdge.width, posEdge.height, false),
      macWindow(g4Ids.b, posCascade1.x, posCascade1.y, posCascade1.width, posCascade1.height, false),
      macWindow(g4Ids.c, posCascade2.x, posCascade2.y, posCascade2.width, posCascade2.height, false),
    ])
    app.writeSnapshots(snap, snap)
    const session = app.boot()
    expect(session.byId.get(g4Ids.a)!.frame, 'partially offscreen but operable window must keep original rect').toEqual(posEdge)
    expect(session.byId.get(g4Ids.b)!.frame).toEqual(posCascade1)
    expect(session.byId.get(g4Ids.c)!.frame).toEqual(posCascade2)
  })

  it('applies inclusive 64x16 boundaries on the original workArea before deciding a position is unusable', () => {
    const cases: Array<{ name: string; bounds: Rectangle; usable: boolean }> = [
      // Left screen (-2560,0,2560,1440); strip y=100..132 lies inside workArea.
      { name: '64 DIP width at left edge of negative display (inclusive)', bounds: { x: -2560 - 800 + 64, y: 100, width: 800, height: 800 }, usable: true },
      { name: '63 DIP width at left edge of negative display (below threshold)', bounds: { x: -2560 - 800 + 63, y: 100, width: 800, height: 800 }, usable: false },
      // Primary workArea starts at y=31: y=15 exposes 31..47 (16 DIP) of the 32 DIP strip.
      { name: '16 DIP height above primary workArea (inclusive)', bounds: { x: 300, y: 15, width: 800, height: 800 }, usable: true },
      // y=14 exposes only 31..46 (15 DIP) of the top strip on primary; nothing above it.
      { name: '15 DIP height above primary workArea (below threshold)', bounds: { x: 300, y: 14, width: 800, height: 800 }, usable: false },
    ]
    const negLeft = { id: 2, workArea: { x: -2560, y: 0, width: 2560, height: 1440 } }
    for (const item of cases) {
      const caseDirectory = mkdtempSync(join(directory, 'g4-boundary-'))
      const homeMonitor = item.bounds.x < 0 ? negLeft : macMonitor
      const local = new SimApp(caseDirectory, new SimScreens([macMonitor, negLeft], 1))
      local.writeSnapshots(snapshotOf([savedWindow(g4Ids.a, item.bounds, homeMonitor)]))
      const session = local.boot()
      const frame = session.byId.get(g4Ids.a)!.frame
      if (item.usable) {
        expect(frame, `${item.name}: expected original rect unchanged`).toEqual(item.bounds)
      } else {
        const allAreas = [macMonitor.workArea, negLeft.workArea]
        expect(hasUsableTopArea(item.bounds, macMonitor.workArea) || hasUsableTopArea(item.bounds, negLeft.workArea),
          `${item.name}: fixture itself should be unusable`).toBe(false)
        assertUsableOnScreen(frame, allAreas)
      }
    }
  })

  it('requires a continuous 64 DIP span across a 420 DIP gap between two displays (real 520 min width)', () => {
    // Left display ends at x=-420, right display starts at x=0 -> physical gap is 420 DIP (-420..0).
    const leftDisp = { id: 2, workArea: { x: -2340, y: 0, width: 1920, height: 1080 } }
    const rightDisp = { id: 1, workArea: { x: 0, y: 0, width: 2560, height: 1400 } }
    // Width is already 520 (minWidth), so native resizing cannot make it pass:
    // left segment [-460,-420] = 40 DIP, gap [-420,0] = 420 DIP, right segment [0,60] = 60 DIP.
    const straddlingGap: Rectangle = { x: -460, y: 20, width: 520, height: 800 }
    expect(intersectionArea(straddlingGap, leftDisp.workArea)).toBe(40 * 800)
    expect(intersectionArea(straddlingGap, rightDisp.workArea)).toBe(60 * 800)
    expect(hasUsableTopArea(straddlingGap, leftDisp.workArea) || hasUsableTopArea(straddlingGap, rightDisp.workArea)).toBe(false)

    const app = new SimApp(directory, new SimScreens([rightDisp, leftDisp], 1))
    app.writeSnapshots(snapshotOf([savedWindow(g4Ids.a, straddlingGap, rightDisp)]))
    const session = app.boot()
    const frame = session.byId.get(g4Ids.a)!.frame
    assertUsableOnScreen(frame, [leftDisp.workArea, rightDisp.workArea])
    expect(frame, 'gap-straddling window must be repositioned, not left at its original x').not.toEqual(straddlingGap)
    expect(frame.x, 'relocation must change the window origin x, not merely adjust width').not.toBe(straddlingGap.x)
    expect(frame).toMatchObject({ width: 520, height: 800 })

    // Adjacent negative-origin display (no physical gap): 20 DIP on left screen, 980 continuous DIP on primary -> usable.
    const adjacentLeft = { id: 2, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } }
    const crossUsable: Rectangle = { x: -20, y: 32, width: 1000, height: 900 }
    const crossApp = new SimApp(mkdtempSync(join(directory, 'g4-cross-')), new SimScreens([macMonitor, adjacentLeft], 1))
    crossApp.writeSnapshots(snapshotOf([savedWindow(g4Ids.b, crossUsable, adjacentLeft)]))
    expect(crossApp.boot().byId.get(g4Ids.b)!.frame).toEqual(crossUsable)
  })

  it('does not split two overlapping windows when only one has backup evidence of old clamp mapping', () => {
    // narrowA has exact clamp evidence: main (1947,348) == mapBounds(backup 2559,1408), but narrowB has valid backup.
    // Requirement: at least two windows must share that evidence; with only one match neither window moves.
    const posA: Rectangle = { x: 1947, y: 348, width: 613, height: 1092 }
    const posB: Rectangle = { x: 1961, y: 345, width: 599, height: 1095 }
    const main = [
      macWindow(g4Ids.a, posA.x, posA.y, posA.width, posA.height, false),
      macWindow(g4Ids.b, posB.x, posB.y, posB.width, posB.height, true),
    ]
    const backup = [
      macWindow(g4Ids.a, 2559, 1408, 613, 1092, false), // anomalous corner mapped by old mapBounds to (1947,348)
      macWindow(g4Ids.b, posB.x, posB.y, posB.width, posB.height, true), // B backup is valid, no clamp evidence
    ]
    // Sanity: only A satisfies the old-clamp mapping (backup -> main); B's backup matches its main bounds.
    expect(mapBounds(backup[0]!, macMonitor)).toEqual(posA)
    expect(backup[1]!.bounds).toEqual(posB)

    const app = new SimApp(directory, new SimScreens([macMonitor]))
    app.writeSnapshots(snapshotOf(main), snapshotOf(backup))
    const session = app.boot()
    expect(session.byId.get(g4Ids.a)!.frame).toEqual(posA)
    expect(session.byId.get(g4Ids.b)!.frame).toEqual(posB)
    for (const sim of session.byId.values()) expect(sim.discardCalls()).toEqual([])
  })

  it('treats backup positions usable on an adjacent online display as trustworthy despite sharing (2559,1408)', () => {
    const adjacentRight = { id: 2, workArea: { x: 2560, y: 31, width: 1920, height: 1409 } }
    const screens = new SimScreens([macMonitor, adjacentRight], 1)
    const app = new SimApp(directory, screens)
    const posA: Rectangle = { x: 1947, y: 348, width: 613, height: 1092 }
    const posB: Rectangle = { x: 1961, y: 345, width: 599, height: 1095 }
    const cornerA: Rectangle = { x: 2559, y: 1408, width: 613, height: 1092 }
    const cornerB: Rectangle = { x: 2559, y: 1408, width: 599, height: 1095 }

    // Same ID, display (macMonitor) and size in both files, so only adjacent-display usability distinguishes them from G1-c.
    const main = [
      macWindow(g4Ids.a, posA.x, posA.y, posA.width, posA.height, false),
      macWindow(g4Ids.b, posB.x, posB.y, posB.width, posB.height, false),
    ]
    const backup = [
      savedWindow(g4Ids.a, cornerA, macMonitor),
      savedWindow(g4Ids.b, cornerB, macMonitor),
    ]
    for (const corner of [cornerA, cornerB]) {
      expect(hasUsableTopArea(corner, macMonitor.workArea), `unusable on primary: ${JSON.stringify(corner)}`).toBe(false)
      expect(hasUsableTopArea(corner, adjacentRight.workArea), `usable on adjacent right display: ${JSON.stringify(corner)}`).toBe(true)
    }
    expect(mapBounds(backup[0]!, macMonitor)).toEqual(posA)
    expect(mapBounds(backup[1]!, macMonitor)).toEqual(posB)

    app.writeSnapshots(snapshotOf(main), snapshotOf(backup))
    const session = app.boot()
    expect(session.byId.get(g4Ids.a)!.frame).toEqual(posA)
    expect(session.byId.get(g4Ids.b)!.frame).toEqual(posB)
    for (const sim of session.byId.values()) expect(sim.discardCalls()).toEqual([])
  })
})

const g5Ids = {
  main: '98928289-feab-4f09-94fe-0a4beb5f0008',
  extA: '2e88cfe1-7687-4717-b013-123d0ffc7ad0',
  extB: '2c7410fe-63ff-4feb-b4a9-a4fce0f0efd7',
  extC: '7c4047fd-1409-4243-96df-5a6bb1f89432',
}

describe('G5 display unplug, scaling, non-zero workArea origin and multi-external convergence', () => {
  it('keeps a window on an online negative-origin external display unchanged', () => {
    const primaryM = { id: 1, workArea: { x: 0, y: 24, width: 1920, height: 1056 } }
    const externalM = { id: 2, workArea: { x: -2560, y: 100, width: 2560, height: 1400 } }
    const screens = new SimScreens([primaryM, externalM], 1)
    const app = new SimApp(directory, screens)
    const posMain: Rectangle = { x: 200, y: 100, width: 1000, height: 800 }
    const posExt: Rectangle = { x: -2200, y: 200, width: 1200, height: 900 }
    app.writeSnapshots(snapshotOf([
      savedWindow(g5Ids.main, posMain, primaryM),
      savedWindow(g5Ids.extA, posExt, externalM),
    ]))
    const session = app.boot()
    expect(session.byId.get(g5Ids.main)!.frame).toEqual(posMain)
    expect(session.byId.get(g5Ids.extA)!.frame).toEqual(posExt)
  })

  it('falls back to primary with ratio scaling when an external monitor is unplugged and workArea changed', () => {
    const externalM = { id: 2, workArea: { x: -2560, y: 100, width: 2560, height: 1400 } }
    const oldPrimary = { id: 1, workArea: { x: 0, y: 31, width: 2560, height: 1409 } }
    const scaledPrimary = { id: 1, workArea: { x: 0, y: 24, width: 1920, height: 1056 } }
    // Stateful SimScreens: only scaledPrimary is online now; getAllDisplays/getPrimaryDisplay/getDisplayMatching agree.
    const screens = new SimScreens([scaledPrimary], 1)
    const app = new SimApp(directory, screens)
    const mainSaved = savedWindow(g5Ids.main, { x: 200, y: 100, width: 1000, height: 800 }, oldPrimary)
    const extSaved = savedWindow(g5Ids.extA, { x: -2200, y: 200, width: 1200, height: 900 }, externalM)
    app.writeSnapshots(snapshotOf([mainSaved, extSaved]))
    const session = app.boot()

    // WorkArea changed on same display id -> proportional mapBounds mapping.
    const expectedMain = mapBounds(mainSaved, { id: 1, workArea: scaledPrimary.workArea })
    expect(session.byId.get(g5Ids.main)!.frame).toEqual(expectedMain)
    const extFrame = session.byId.get(g5Ids.extA)!.frame
    expect(insideWorkArea(extFrame, scaledPrimary.workArea),
      `unplugged window must land inside primary workArea: ${JSON.stringify(extFrame)}`).toBe(true)
    assertUsableOnScreen(extFrame, [scaledPrimary.workArea])
    expect(intersectionArea(extFrame, expectedMain),
      'unplugged window must not completely coincide with the existing primary window').toBeLessThan(extFrame.width * extFrame.height)
  })

  it('maps multiple removed external displays back onto the same primary and separates identical mapped targets', () => {
    const macScreen = { id: 1, workArea: macArea }
    const extLeft = { id: 2, workArea: { x: -2560, y: 31, width: 2560, height: 1409 } }
    const extRight = { id: 3, workArea: { x: 2560, y: 31, width: 2560, height: 1409 } }
    // Both external displays are online while user arranges them, then BOTH unplug before next launch.
    const screens = new SimScreens([macScreen, extLeft, extRight], 1)
    const app = new SimApp(directory, screens)
    const recB = savedWindow(g5Ids.extB, { x: -2460, y: 100, width: 800, height: 600 }, extLeft)
    const recC = savedWindow(g5Ids.extC, { x: 2660, y: 100, width: 800, height: 600 }, extRight)
    app.writeSnapshots(snapshotOf([recB, recC]))
    // Symmetric offsets (+100 from each workArea.x) map to identical primary rect:
    expect(mapBounds(recB, macScreen)).toEqual(mapBounds(recC, macScreen))

    screens.setOnline([macScreen], 1)
    const session = app.boot(app.launch())
    const fB = session.byId.get(g5Ids.extB)!.frame
    const fC = session.byId.get(g5Ids.extC)!.frame
    expect(insideWorkArea(fB, macArea)).toBe(true)
    expect(insideWorkArea(fC, macArea)).toBe(true)
    expect(intersectionArea(fB, fC),
      `windows from two different removed displays mapped to identical targets must stagger: ${JSON.stringify(fB)} vs ${JSON.stringify(fC)}`).toBe(0)
  })

  it('maps onto a non-zero negative target workArea origin using mapBounds rules without assuming (0,0)', () => {
    const sourceArea = { x: -2560, y: 40, width: 2560, height: 1440 }
    const targetMonitor = { id: 5, workArea: { x: -1920, y: -200, width: 1920, height: 1000 } }
    const screens = new SimScreens([targetMonitor], 5)
    const app = new SimApp(directory, screens)
    // Window saved on display id=99 which is offline -> falls back to getPrimaryDisplay() (targetMonitor).
    const rec = savedWindow(g5Ids.main, { x: -2000, y: 200, width: 1200, height: 1400 }, { id: 99, workArea: sourceArea })
    app.writeSnapshots(snapshotOf([rec]))
    const session = app.boot()
    const frame = session.byId.get(g5Ids.main)!.frame
    expect(frame).toEqual(mapBounds(rec, targetMonitor))
    expect(insideWorkArea(frame, targetMonitor.workArea)).toBe(true)
    assertUsableOnScreen(frame, [targetMonitor.workArea])
  })

  it('keeps proportional mapBounds overlap for two overlapping windows from the SAME removed display', () => {
    const externalM = { id: 2, workArea: { x: -1920, y: 0, width: 1920, height: 1080 } }
    // Both windows belong to display 2 with identical workArea; user placed B 150 DIP right of A (>50% overlap).
    const recA = savedWindow(g5Ids.extB, { x: -1820, y: 100, width: 900, height: 800 }, externalM)
    const recB = savedWindow(g5Ids.extC, { x: -1670, y: 100, width: 900, height: 800 }, externalM)
    const mappedA = mapBounds(recA, macMonitor)
    const mappedB = mapBounds(recB, macMonitor)
    // After ratio mapping onto macArea they still overlap >50% of each window and differ by an offset (not identical).
    expect(intersectionArea(mappedA, mappedB)).toBeGreaterThan(0.5 * mappedA.width * mappedA.height)
    expect(intersectionArea(mappedA, mappedB)).toBeGreaterThan(0.5 * mappedB.width * mappedB.height)
    expect(mappedA).not.toEqual(mappedB)

    const screens = new SimScreens([macMonitor, externalM], 1)
    const app = new SimApp(directory, screens)
    app.writeSnapshots(snapshotOf([recA, recB]), snapshotOf([recA, recB]))
    screens.setOnline([macMonitor], 1) // unplug that external display before restart

    const session = app.boot(app.launch())
    // Design decision 4 only staggers windows from DIFFERENT removed displays; same-display intentional overlap is preserved.
    expect(session.byId.get(g5Ids.extB)!.frame).toEqual(mappedA)
    expect(session.byId.get(g5Ids.extC)!.frame).toEqual(mappedB)
    expect(session.byId.get(g5Ids.extB)!.discardCalls()).toEqual([])
    expect(session.byId.get(g5Ids.extC)!.discardCalls()).toEqual([])
  })
})

const g6Ids = {
  a: '513c09f6-4f86-4039-8474-86ef32fd5861',
  b: '2435b446-44a4-4a0e-adeb-f9fbc6d5761c',
  c: 'bf61d24b-47fc-4044-97b3-6bf69d4af3ff',
}

describe('G6 explicit restore, reopen, clear, protected startup, options and native modes', () => {
  it('explicit restore(false) brings back usable bounds without duplicating open windows or changing selection order', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const main = [
      macWindow(g6Ids.a, 2559, 1408, 613, 1092, false),
      macWindow(g6Ids.b, 2559, 1408, 599, 1095, true),
      macWindow(g6Ids.c, 1278, 346, 1282, 1094, false),
    ]
    const backup = [
      macWindow(g6Ids.a, 2559, 1408, 613, 1092, false),
      macWindow(g6Ids.b, 2559, 1408, 599, 1095, true),
      macWindow(g6Ids.c, 1278, 346, 1282, 1094, false),
    ]
    app.writeSnapshots(snapshotOf(main), snapshotOf(backup))
    const session = app.boot()
    const initialId = session.store.initial?.id
    const remainingIds = session.store.remaining.map(item => item.id)
    const beforeCount = session.byId.size

    // User moves a live window elsewhere, then triggers menu "restore previous layout".
    session.byId.get(g6Ids.b)!.moveTo({ x: 500, y: 500 }, 'move')
    session.store.restore(false, (saved) => {
      app.openAdditional(session.store, saved)
    })

    expect(session.byId.size).toBe(beforeCount)
    for (const sim of session.byId.values()) {
      assertUsableOnScreen(sim.frame, [macArea])
    }
    // Mode, selection and role semantics preserved in persisted records; no windowDiscard for geometry repair.
    expect(session.store.initial?.id).toBe(initialId)
    expect(session.store.remaining.map(item => item.id)).toEqual(remainingIds)
    const persisted = readWindows(join(directory, 'window-restore.json'))
    expect(persisted.map(item => item.id).sort()).toEqual([g6Ids.a, g6Ids.b, g6Ids.c].sort())
    expect(persisted.find(item => item.id === g6Ids.b)?.secondary).toBe(true)
    expect(persisted.find(item => item.id === g6Ids.c)?.bounds).toEqual({ x: 1278, y: 346, width: 1282, height: 1094 })
    for (const sim of session.byId.values()) expect(sim.discardCalls()).toEqual([])
  })

  it('explicit restore on windows with full-screen/minimized modes preserves mode semantics and usable geometry', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const main = [
      macWindow(g6Ids.a, 2559, 1408, 613, 1092, false, { minimized: true }),
      macWindow(g6Ids.b, 2559, 1408, 599, 1095, true, { maximized: true }),
      macWindow(g6Ids.c, 1278, 346, 1282, 1094, false),
    ]
    app.writeSnapshots(snapshotOf(main), snapshotOf(main))
    const session = app.boot()
    expect(session.byId.get(g6Ids.a)!.minimized).toBe(true)
    expect(session.byId.get(g6Ids.b)!.maximized).toBe(true)

    // User restores `a` from minimized (manually unminimizes to a valid place), then invokes layout restore.
    session.byId.get(g6Ids.a)!.restore()
    session.store.restore(false, (saved) => {
      app.openAdditional(session.store, saved)
    })
    expect(session.byId.get(g6Ids.a)!.minimized, 'restore must reapply saved minimized mode for that entry').toBe(true)
    expect(session.byId.get(g6Ids.b)!.maximized).toBe(true)
    for (const sim of session.byId.values()) assertUsableOnScreen(sim.frame, [macArea])
  })

  it('reopens a closed window via restore(true) at its own last usable bounds without moving unrelated live windows', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    app.writeSnapshots(snapshotOf([
      macWindow(g6Ids.a, 100, 100, 613, 1092, false),
      macWindow(g6Ids.b, 1000, 120, 599, 1095, true),
    ]))
    const session = app.boot()
    const a = session.byId.get(g6Ids.a)!
    const b = session.byId.get(g6Ids.b)!

    session.store.close(b.owner)
    b.destroy()

    // Unrelated live window a moves elsewhere before user reopens b; reopen must not touch a.
    const liveANewPos: Rectangle = { x: 300, y: 220, width: 613, height: 1092 }
    a.moveTo({ x: liveANewPos.x, y: liveANewPos.y }, 'move')
    const reopened: SimulatedWindow[] = []
    session.store.restore(true, (saved) => {
      reopened.push(app.openAdditional(session.store, saved, { position: saved.bounds }))
    })
    expect(reopened).toHaveLength(1)
    expect(reopened[0]!.id).toBe(g6Ids.b)
    expect(reopened[0]!.frame).toEqual({ x: 1000, y: 120, width: 599, height: 1095 })
    expect(a.frame, 'reopen must not move unrelated live windows').toEqual(liveANewPos)
  })

  it('reopen never introduces an anomalous close-time coordinate into a newly opened window', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    app.writeSnapshots(snapshotOf([
      macWindow(g6Ids.a, 100, 100, 613, 1092, false),
      macWindow(g6Ids.b, 1000, 120, 599, 1095, true),
    ]))
    const session = app.boot()
    const b = session.byId.get(g6Ids.b)!

    // b is moved to a good position (1100,140), then immediately pushed to the corner before close().
    b.moveTo({ x: 1100, y: 140 }, 'move')
    vi.advanceTimersByTime(50)
    b.moveTo({ x: 2559, y: 1408 }, 'move')
    session.store.close(b.owner)
    b.destroy()

    const reopened: SimulatedWindow[] = []
    session.store.restore(true, (saved) => {
      reopened.push(app.openAdditional(session.store, saved, { position: saved.bounds }))
    })
    expect(reopened).toHaveLength(1)
    assertUsableOnScreen(reopened[0]!.frame, [macArea])
    expect([reopened[0]!.frame.x + reopened[0]!.frame.width, reopened[0]!.frame.y + reopened[0]!.frame.height]).not.toEqual([2560, 1440])
    expect(reopened[0]!.frame).toEqual({ x: 1100, y: 140, width: 599, height: 1095 })
  })

  it('clears cached last-usable positions so saving after clear never resurrects pre-clear bounds', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const preClear: Rectangle = { x: 100, y: 100, width: 613, height: 1092 }
    app.writeSnapshots(snapshotOf([macWindow(g6Ids.a, preClear.x, preClear.y, preClear.width, preClear.height, false)]))
    const session = app.boot()
    const a = session.byId.get(g6Ids.a)!

    session.store.clear()
    const path = join(directory, 'window-restore.json')
    expect(readWindows(path)).toEqual([])
    expect(readClosed(path)).toEqual([])

    // After clear, live bounds are anomalous and pre-clear cache must be gone:
    // save(true) must NOT fall back to preClear (100,100); with no history it allocates a fresh usable position.
    a.moveTo({ x: 2559, y: 1408 }, 'move')
    session.store.save(true)

    const persisted = readWindows(path)
    expect(persisted).toHaveLength(1)
    expect(persisted[0]!.bounds, `clear failed to release pre-clear cache: ${JSON.stringify(persisted[0]!.bounds)}`)
      .not.toEqual(preClear)
    assertUsableOnScreen(persisted[0]!.bounds, [macArea])
  })

  it('keeps protected startup from auto-opening saved windows and restores them cleanly on explicit user retry', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const posA: Rectangle = { x: 100, y: 100, width: 613, height: 1092 }
    const posB: Rectangle = { x: 900, y: 140, width: 599, height: 1095 }
    const snap = snapshotOf([
      macWindow(g6Ids.a, posA.x, posA.y, posA.width, posA.height, false),
      macWindow(g6Ids.b, posB.x, posB.y, posB.width, posB.height, true),
    ], { attempts: 2 })
    app.writeSnapshots(snap, snap)

    const store = app.launch()
    expect(store.protectedStartup).toBe(true)
    expect(store.initial).toBeUndefined()
    expect(store.remaining).toEqual([])

    const fallback = app.openAdditional(store, undefined, { position: { x: 200, y: 200, width: 1280, height: 820 } })
    store.ready(fallback.owner)

    const opened: string[] = []
    store.restore(false, (saved) => {
      app.openAdditional(store, saved, { position: saved.bounds })
      opened.push(saved.id)
    }, fallback.owner)

    expect(opened.sort()).toEqual([g6Ids.a, g6Ids.b].sort())
    expect(fallback.destroy).toHaveBeenCalledTimes(1)
    expect(store.status().count).toBe(2)
  })

  it('honors geometry=false without imposing positions or modes on native windows', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const snap = snapshotOf([
      macWindow(g6Ids.a, 333, 222, 800, 700, false, { fullscreen: true }),
      macWindow(g6Ids.b, 1000, 100, 599, 1095, true, { minimized: true, maximized: true }),
    ], { options: { mode: 'all', geometry: false, layout: true, reading: true } })
    app.writeSnapshots(snap, snap)

    const store = app.launch()
    const nativeDefault: Rectangle = { x: 77, y: 66, width: 1280, height: 820 }
    const primarySim = app.createApplicationWindow(store, store.initial, { position: nativeDefault })
    store.showMode(primarySim.owner, store.initial)
    expect(primarySim.frame).toEqual(nativeDefault)
    expect(primarySim.maximize).not.toHaveBeenCalled()
    expect(primarySim.minimize).not.toHaveBeenCalled()
    expect(primarySim.setFullScreen).not.toHaveBeenCalled()
  })

  it('applies fullscreen, maximized and minimized modes on restore when geometry is enabled', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const snap = snapshotOf([
      macWindow(g6Ids.a, 333, 222, 800, 700, false, { fullscreen: true }),
      macWindow(g6Ids.b, 1000, 100, 599, 1095, true, { minimized: true }),
      macWindow(g6Ids.c, 1600, 300, 700, 700, false, { maximized: true }),
    ])
    app.writeSnapshots(snap, snap)
    const session = app.boot()
    expect(session.byId.get(g6Ids.a)!.fullscreen).toBe(true)
    expect(session.byId.get(g6Ids.b)!.minimized).toBe(true)
    expect(session.byId.get(g6Ids.c)!.maximized).toBe(true)
    // Mode-only flags do not displace fullscreen window bounds mapping when workArea is unchanged.
    expect(session.byId.get(g6Ids.a)!.frame).toEqual({ x: 333, y: 222, width: 800, height: 700 })
  })
})

const displayModeIds = {
  first: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  second: '3f2504e0-4f89-41d3-9a0c-0305e82c3302',
}

describe('pre-reveal mode capture and cross-screen display attribution (design decision 2)', () => {
  it('keeps a saved maximized flag and bounds for a window that has not run showMode yet when ready() saves', () => {
    const app = new SimApp(directory, new SimScreens([macMonitor]))
    const posA: Rectangle = { x: 200, y: 120, width: 1000, height: 800 }
    const posB: Rectangle = { x: 1300, y: 140, width: 900, height: 800 }
    // Snapshot order is least-to-most recently focused: [second, first] makes `first` the initial window and `second` remaining.
    app.writeSnapshots(snapshotOf([
      savedWindow(displayModeIds.second, posB, macMonitor, { secondary: true, maximized: true }),
      savedWindow(displayModeIds.first, posA, macMonitor, { secondary: false }),
    ]))
    const store = app.launch()
    const path = join(directory, 'window-restore.json')

    // First window is shown normally; second window is only prepare+bind (still in introducing, not maximized natively).
    const firstPrepared = store.prepare(store.initial)
    expect(firstPrepared.id).toBe(displayModeIds.first)
    const firstSim = new SimulatedWindow(firstPrepared.id, { ...firstPrepared.bounds! })
    store.bind(firstPrepared.id, firstSim.owner, store.initial, false)
    store.showMode(firstSim.owner, store.initial)

    const secondSaved = store.remaining.find(item => item.id === displayModeIds.second)!
    const secondPrepared = store.prepare(secondSaved)
    const secondSim = new SimulatedWindow(secondPrepared.id, { ...secondPrepared.bounds! })
    store.bind(secondPrepared.id, secondSim.owner, secondSaved, secondSaved.secondary)
    expect(secondSim.maximized, 'fixture precondition: native window has not maximized before showMode').toBe(false)
    expect(secondSim.setBounds).not.toHaveBeenCalled()

    store.ready(firstSim.owner)

    const saved = readWindows(path)
    const savedSecond = saved.find(item => item.id === displayModeIds.second)
    expect(savedSecond).toBeDefined()
    expect(savedSecond!.maximized, `second window maximized flag must survive pre-showMode save: ${JSON.stringify(savedSecond)}`).toBe(true)
    expect(savedSecond!.bounds).toEqual(posB)
    expect(savedSecond!.secondary).toBe(true)
    expect(saved.find(item => item.id === displayModeIds.first)).toMatchObject({
      maximized: false, secondary: false, bounds: posA,
    })
  })

  it.each(['move then debounce save', 'move then immediately push to hidden corner'] as const)(
    'attributes a cross-screen window to Electron getDisplayMatching display on %s',
    (scenario) => {
      // Primary macMonitor is first in getAllDisplays; left external display is second with negative coordinates.
      const leftExternal = { id: 2, workArea: { x: -1920, y: 0, width: 1920, height: 1440 } }
      const screens = new SimScreens([macMonitor, leftExternal], 1)
      expect(screens.service.getAllDisplays().map(item => item.id)).toEqual([1, 2])
      const app = new SimApp(directory, screens)
      const boundsOnLeft: Rectangle = { x: -900, y: 100, width: 1000, height: 800 }
      // Overlap with primary is 100 DIP wide, overlap with left external is 900 DIP wide -> Electron matches left display.
      expect(screens.service.getDisplayMatching(boundsOnLeft).id).toBe(leftExternal.id)
      expect(intersectionArea(boundsOnLeft, macArea)).toBe(100 * 800)
      expect(intersectionArea(boundsOnLeft, leftExternal.workArea)).toBe(900 * 800)

      const hiddenCorner: Rectangle = { x: 2559, y: 1408, width: 1000, height: 800 }
      expect(hasUsableTopArea(hiddenCorner, macMonitor.workArea)).toBe(false)
      expect(hasUsableTopArea(hiddenCorner, leftExternal.workArea)).toBe(false)

      app.writeSnapshots(snapshotOf([savedWindow(displayModeIds.first, boundsOnLeft, leftExternal)]))
      const store = app.launch()
      const prepared = store.prepare(store.initial)
      const sim = new SimulatedWindow(prepared.id, { ...boundsOnLeft })
      store.bind(prepared.id, sim.owner, store.initial, false)
      store.showMode(sim.owner, store.initial)
      store.ready(sim.owner)

      const path = join(directory, 'window-restore.json')
      if (scenario === 'move then debounce save') {
        sim.moveTo({ x: boundsOnLeft.x - 10, y: boundsOnLeft.y }, 'move')
        const expectedBounds: Rectangle = { x: boundsOnLeft.x - 10, y: boundsOnLeft.y, width: 1000, height: 800 }
        expect(screens.service.getDisplayMatching(expectedBounds).id).toBe(leftExternal.id)
        vi.advanceTimersByTime(350)
        store.finish()
        const saved = readWindows(path).find(item => item.id === displayModeIds.first)!
        expect(saved.display).toBe(leftExternal.id)
        expect(saved.area).toEqual(leftExternal.workArea)
        expect(saved.bounds).toEqual(expectedBounds)
      } else {
        sim.moveTo(boundsOnLeft, 'move')
        vi.advanceTimersByTime(50)
        sim.moveTo({ x: hiddenCorner.x, y: hiddenCorner.y }, 'move')
        store.finish()
        const saved = readWindows(path).find(item => item.id === displayModeIds.first)!
        expect(saved.display, `display must come from matched display of the recorded usable bounds: ${JSON.stringify(saved)}`).toBe(leftExternal.id)
        expect(saved.area).toEqual(leftExternal.workArea)
        expect(saved.bounds).toEqual(boundsOnLeft)
      }
    },
  )
})
