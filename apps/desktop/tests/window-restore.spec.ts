import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, Display } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
