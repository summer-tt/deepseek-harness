/** Exercises the real product preload and Main history IPC across independent renderer contexts. */
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { build } from 'vite'
import { beforeAll, expect, it, onTestFinished, vi } from 'vitest'
import {
  BYTES_PER_MIB, type DesktopHistoryBridge, type DesktopHistoryNotice, type DesktopHistoryScope, type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionAddress, SessionHistoryRoute } from '@deepseek-ai/dsh-api-session-controller/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { installDesktopHistoryCache } from '../src/history-cache-ipc.ts'
import { DESKTOP_IPC, SECONDARY_WINDOW_ARGUMENT, type DshDesktopProductApi } from '../src/ipc.ts'
import { DesktopProductWindows } from '../src/product-windows.ts'

const ipc = vi.hoisted(() => ({ handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>() }))
vi.mock('electron', () => ({
  ipcMain: {
    handle(channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) {
      if (ipc.handlers.has(channel)) throw new Error(`Duplicate IPC handler for ${channel}`)
      ipc.handlers.set(channel, handler)
    },
  },
}))

const APP_URL = 'dsh-app://app/'
const OWNER = 'browser-peer-1'
let preload: Script

beforeAll(async () => {
  const entry = fileURLToPath(new URL('../src/preload-app.ts', import.meta.url))
  const output = await build({
    configFile: false,
    logLevel: 'error',
    plugins: [{
      name: 'electron-preload-import',
      enforce: 'pre',
      resolveId(id) {
        if (id === 'electron') return { id, external: true }
      },
    }],
    build: {
      write: false,
      minify: false,
      target: 'es2024',
      lib: { entry, formats: ['cjs'] },
    },
  })
  const bundle = Array.isArray(output) ? output[0] : output
  if (bundle === undefined || !('output' in bundle)) throw new Error('Expected one preload bundle')
  const [chunk] = bundle.output
  if (chunk?.type !== 'chunk') throw new Error('Missing preload code')
  expect(chunk.imports).toEqual(['electron'])
  preload = new Script(chunk.code, { filename: entry })
})

type HistoryApi = Pick<DshDesktopProductApi, 'protocolVersion'> | DshDesktopProductApi

class NativeWindow extends EventEmitter {
  private destroyed = false
  private renderer: EventEmitter | undefined
  readonly webContents

  constructor(id: number) {
    super()
    this.webContents = Object.assign(new EventEmitter(), {
      id,
      mainFrame: { url: '' },
      isDestroyed: () => this.destroyed,
      send: (channel: string, ...args: unknown[]) => {
        const renderer = this.renderer
        const payload = structuredClone(args)
        queueMicrotask(() => {
          if (renderer === this.renderer) renderer?.emit(channel, {}, ...payload)
        })
      },
    })
  }

  isDestroyed(): boolean { return this.destroyed }

  async loadURL(url: string): Promise<void> {
    this.webContents.emit('did-start-navigation', { url, isSameDocument: false, isMainFrame: true })
    this.renderer = undefined
    this.webContents.mainFrame = { url }
  }

  close(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.renderer = undefined
    this.webContents.emit('destroyed')
    this.emit('closed')
  }

  loadPreload(frame = this.webContents.mainFrame, secondary = false) {
    const renderer = new EventEmitter()
    const main = frame === this.webContents.mainFrame
    if (main) this.renderer = renderer
    const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
      const input = structuredClone(args)
      const handler = ipc.handlers.get(channel)
      if (handler === undefined) throw new Error(`Missing IPC handler for ${channel}`)
      const event = { sender: this.webContents, senderFrame: frame } as IpcMainInvokeEvent
      // Electron supplies the native sender and frame identities separately from the payload.
      try {
        return structuredClone(await Promise.resolve().then(() => handler(event, ...input)))
      } catch (error) {
        throw new Error(structuredClone(String(error)))
      }
    }
    const exposed = new Map<string, unknown>()
    const electron = {
      contextBridge: { exposeInMainWorld: (key: string, value: unknown) => { exposed.set(key, value) } },
      ipcRenderer: { invoke, on: renderer.on.bind(renderer), off: renderer.off.bind(renderer) },
    }
    preload.runInNewContext({
      exports: {},
      require(name: string) {
        if (name !== 'electron') throw new Error(`Unexpected preload import ${name}`)
        return electron
      },
      URL,
      location: new URL(frame.url),
      process: { platform: 'linux', argv: secondary ? [SECONDARY_WINDOW_ARGUMENT] : [], isMainFrame: main },
      document: { documentElement: { dataset: {} }, readyState: 'loading' },
      window: { addEventListener() {} },
    })
    const api = exposed.get('dshDesktop') as HistoryApi | undefined
    if (api === undefined) throw new Error('The preload did not expose dshDesktop')
    return { api, invoke }
  }
}

function setup() {
  const windows = new DesktopProductWindows()
  const natives: NativeWindow[] = []
  let available = true
  const pool = installDesktopHistoryCache(windows, () => available)
  pool.reset(OWNER)
  onTestFinished(() => {
    for (const native of natives) native.close()
    ipc.handlers.clear()
  })
  async function openNative(registered = true) {
    const native = new NativeWindow(natives.length + 1)
    natives.push(native)
    if (registered) {
      const window = native as NativeWindow & BrowserWindow
      windows.add(window)
      await windows.load(window)
    } else {
      await native.loadURL(APP_URL)
    }
    return native
  }
  async function openProduct(secondary = false, owner?: string) {
    const native = await openNative()
    const { api } = native.loadPreload(undefined, secondary)
    if (!('historyCache' in api)) throw new Error('The product preload did not expose its history bridge')
    expect(api.isSecondaryWindow).toBe(secondary)
    const history = api.historyCache
    const notices: DesktopHistoryNotice[] = []
    onTestFinished(history.subscribe((notice) => { notices.push(notice) }))
    if (owner !== undefined) await expect(history.request('owner', owner)).resolves.toBe(owner === OWNER)
    return { native, history, notices }
  }
  return { pool, openNative, openProduct, blockWorkspace: () => { available = false } }
}

function address(id: string): SessionAddress & { kind: 'session' } {
  return { kind: 'session', sessionId: SessionId(id) }
}

function historyFor(target: ReturnType<typeof address>, text: string, count = 1): DesktopHistoryWindow {
  return {
    header: { version: 2, id: target.sessionId, createdAt: 1, isSeeded: false },
    hasMore: false,
    entries: Array.from({ length: count }, (_, seq) => ({
      type: 'event',
      event: {
        type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
        data: { id: `message-${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      },
    })),
  }
}

async function checkout(bridge: DesktopHistoryBridge, target: SessionAddress, scope?: DesktopHistoryScope) {
  const opened = await bridge.request('open', target, scope)
  if (opened === undefined) throw new Error('The document could not check out history')
  return opened
}

it('shares one allocation, isolates cloned payloads, and retains history across a window replacement', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const target = address('shared-session')
  const synthetic = historyFor(target, 'synthetic history', 2)
  const initial = await checkout(first.history, target)
  expect(initial.window).toBeUndefined()
  await first.history.request('release', initial.ticket, synthetic, false)
  const warm = await checkout(second.history, target)
  expect(warm.window).toEqual(synthetic)
  expect(warm.window?.entries[0]).not.toBe(synthetic.entries[0])
  const before = await first.history.request('usage')
  expect(before.entries).toHaveLength(1)
  expect(before.entries[0]?.address).toEqual(target)
  expect(before.usedBytes).toBeGreaterThan(0)
  expect(before.usedBytes).toBe(before.entries[0]?.estimatedBytes)
  expect(await second.history.request('usage')).toEqual(before)
  expect(first.notices).toEqual([{ type: 'usage' }])
  expect(second.notices).toEqual([{ type: 'usage' }])
  expect(first.notices[0]).not.toBe(second.notices[0])

  // Each renderer receives a separate copy of a response and writes the same canonical entry.
  const anotherWarm = await checkout(first.history, target)
  expect(anotherWarm.window).toEqual(warm.window)
  expect(anotherWarm.window?.entries[0]).not.toBe(warm.window?.entries[0])
  await second.history.request('release', warm.ticket, warm.window, false)
  expect((await first.history.request('usage')).usedBytes).toBe(before.usedBytes)
  first.native.close()
  const replacement = await f.openProduct(true)
  await expect(replacement.history.request('open', target, undefined)).resolves.toBeUndefined()
  await expect(replacement.history.request('owner', OWNER)).resolves.toBe(true)
  expect((await checkout(replacement.history, target)).window).toEqual(synthetic)
  expect((await second.history.request('usage')).entries).toHaveLength(1)
  expect(await replacement.history.request('usage')).toEqual(await second.history.request('usage'))
})

it('keeps a newer journal cut when an older asynchronous checkout returns late', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const target = address('interleaved-session')
  const old = historyFor(target, 'older cut', 2)
  const current = historyFor(target, 'confirmed cut', 4)
  const oldRead = await checkout(first.history, target)
  const finishRead = Promise.withResolvers<undefined>()
  const late = finishRead.promise.then(() => first.history.request('release', oldRead.ticket, old, false))
  try {
    expect(oldRead.window).toBeUndefined()
    const newRead = await checkout(second.history, target)
    expect(newRead.window).toBeUndefined()
    await second.history.request('release', newRead.ticket, current, false)
    const beforeLate = await second.history.request('usage')
    finishRead.resolve(undefined)
    await late
    expect(await second.history.request('usage')).toEqual(beforeLate)
    expect((await checkout(first.history, target)).window).toEqual(current)
  } finally {
    finishRead.resolve(undefined)
    await late
  }
})

it.each([true, false])('keeps the replacement journal across concurrent releases (old first: %s)', async (oldFirst) => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const third = await f.openProduct(true, OWNER)
  const target = address('replaced-session-journal')
  const original = historyFor(target, 'old generation', 4)
  const replacement = historyFor(target, 'replacement generation', 2)
  await first.history.request('release', (await checkout(first.history, target)).ticket, original, false)
  const replacing = await checkout(first.history, target)
  const stale = await checkout(second.history, target)
  expect(replacing.window).toEqual(original)
  expect(stale.window).toEqual(original)
  const staleReturn = () => second.history.request('release', stale.ticket, original, false)
  if (oldFirst) await staleReturn()
  await first.history.request('release', replacing.ticket, replacement, true)
  if (!oldFirst) await staleReturn()
  expect((await checkout(third.history, target)).window).toEqual(replacement)
})

it('rejects a stale checkout even after the newer cut is evicted', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const target = address('evicted-newer-cut')
  const older = await checkout(first.history, target)
  const newer = await checkout(second.history, target)
  const text = 'x'.repeat(320 * 1024)
  await second.history.request('release', newer.ticket, historyFor(target, text, 4), false)
  await second.history.request('budget', { historyCacheSessionMiB: 1, historyCachePageMiB: 1 }, 1)
  const replacement = address('replacement-cut')
  const next = await checkout(second.history, replacement)
  await second.history.request('release', next.ticket, historyFor(replacement, text), false)
  const evicted = await second.history.request('usage')
  expect(evicted.entries.map(entry => entry.address)).toEqual([replacement])
  await first.history.request('release', older.ticket, historyFor(target, 'older', 2), false)
  expect(await first.history.request('usage')).toEqual(evicted)
})

it('shrinks retained suffixes and applies one pool budget in settings revision order', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const a = address('large-session-a')
  const b = address('large-session-b')
  const text = 'x'.repeat(320 * 1024)
  await first.history.request('budget', { historyCacheSessionMiB: 3, historyCachePageMiB: 4 }, 10)
  for (const [bridge, target] of [[first.history, a], [second.history, b]] as const) {
    const opened = await checkout(bridge, target)
    await bridge.request('release', opened.ticket, historyFor(target, text, 3), false)
  }
  const full = await second.history.request('usage')
  expect(full.entries).toHaveLength(2)
  expect(full.usedBytes).toBeGreaterThan(3 * BYTES_PER_MIB)
  expect(full.usedBytes).toBeLessThanOrEqual(4 * BYTES_PER_MIB)

  await second.history.request('budget', { historyCacheSessionMiB: 1, historyCachePageMiB: 2 }, 11)
  const trimmed = await first.history.request('usage')
  expect(trimmed.revision).toBeGreaterThan(full.revision)
  expect(trimmed.budgetBytes).toBe(2 * BYTES_PER_MIB)
  expect(trimmed.entries).toHaveLength(2)
  expect(trimmed.usedBytes).toBeLessThan(full.usedBytes)
  expect(trimmed.usedBytes).toBeLessThanOrEqual(trimmed.budgetBytes)
  for (const target of [a, b]) {
    const { window } = await checkout(first.history, target)
    expect(window?.hasMore).toBe(true)
    expect(window?.entries.map(({ event }) => event.seq)).toEqual([2])
  }

  await first.history.request('budget', { historyCacheSessionMiB: 1, historyCachePageMiB: 1 }, 12)
  const limited = await second.history.request('usage')
  expect(limited.revision).toBeGreaterThan(trimmed.revision)
  expect(limited.budgetBytes).toBe(BYTES_PER_MIB)
  expect(limited.usedBytes).toBeLessThanOrEqual(limited.budgetBytes)
  expect(limited.entries.map(entry => entry.address)).toEqual([b])
  expect((await checkout(second.history, a)).window).toBeUndefined()
  await second.history.request('budget', { historyCacheSessionMiB: 3, historyCachePageMiB: 4 }, 11)
  expect(await first.history.request('usage')).toEqual(limited)
})

it('separates paired Host grants, rejects revoked tickets and clears the previous browser identity', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, 'another-browser-peer')
  const local = address('local-synthetic-session')
  const localHistory = historyFor(local, 'local history')
  await first.history.request('release', (await checkout(first.history, local)).ticket, localHistory, false)
  expect((await second.history.request('usage')).entries).toEqual([])
  await expect(second.history.request('open', local, undefined)).resolves.toBeUndefined()
  await expect(second.history.request('owner', OWNER)).resolves.toBe(true)

  const grant: DesktopHistoryScope = { serverId: '1234abcd', cacheEpoch: 'pairing-1', cacheRevision: 1 }
  const route: SessionHistoryRoute = { ...grant, routeEpoch: 'window-a', available: true }
  const proxy = address(`zr~${grant.serverId}~synthetic-session`)
  const otherHost = address('zr~deadbeef~synthetic-session')
  const pairedHistory = historyFor(proxy, 'paired history')
  await first.history.request('route', route)
  const paired = await checkout(first.history, proxy, grant)
  await first.history.request('release', paired.ticket, pairedHistory, false)
  await expect(first.history.request('open', otherHost, grant)).resolves.toBeUndefined()
  await expect(second.history.request('open', proxy, grant)).resolves.toBeUndefined()
  expect((await second.history.request('usage')).entries.map(entry => entry.address)).toEqual([local])
  await second.history.request('route', { ...route, routeEpoch: 'window-b' })
  const orphaned = await checkout(second.history, proxy, grant)
  expect(orphaned.window).toEqual(pairedHistory)
  expect((await second.history.request('usage')).entries.map(entry => entry.address)).toEqual([local, proxy])

  await first.history.request('route', { ...route, available: false, revokedCacheEpoch: grant.cacheEpoch })
  expect(second.notices).toContainEqual({ type: 'revoked', scope: grant })
  await second.history.request('release', orphaned.ticket, pairedHistory, false)
  await second.history.request('route', { ...route, routeEpoch: 'delayed-window-b' })
  await expect(second.history.request('open', proxy, grant)).resolves.toBeUndefined()
  expect((await first.history.request('usage')).entries.map(entry => entry.address)).toEqual([local])
  const replacementGrant = { ...grant, cacheEpoch: 'pairing-2', cacheRevision: 2 }
  await second.history.request('route', { ...replacementGrant, routeEpoch: 'replacement', available: true })
  const freshPairing = await checkout(second.history, proxy, replacementGrant)
  expect(freshPairing.window).toBeUndefined()
  await expect(first.history.request('open', proxy, replacementGrant)).resolves.toBeUndefined()
  await second.history.request('release', freshPairing.ticket, pairedHistory, false)
  await second.history.request('revoke', proxy.sessionId, replacementGrant)
  expect(second.notices).toContainEqual({ type: 'revoked', scope: replacementGrant, sessionId: proxy.sessionId })
  expect((await checkout(second.history, proxy, replacementGrant)).window).toBeUndefined()

  const previousOwner = await checkout(second.history, local)
  f.pool.reset('replacement-browser-peer')
  await expect(first.history.request('owner', OWNER)).resolves.toBe(false)
  expect(first.notices).toContainEqual({ type: 'reset' })
  expect(second.notices).toContainEqual({ type: 'reset' })
  await expect(second.history.request('owner', 'replacement-browser-peer')).resolves.toBe(true)
  await second.history.request('release', previousOwner.ticket, localHistory, false)
  expect((await checkout(second.history, local)).window).toBeUndefined()
  expect((await second.history.request('usage')).entries).toEqual([])
})

it('requires a live, registered top-level product document at preload and Main IPC', async () => {
  const f = setup()
  const main = await f.openProduct(false, OWNER)
  const child = main.native.loadPreload({ url: APP_URL })
  const shellWindow = await f.openNative()
  await shellWindow.loadURL('dsh-app://shell/mandatory-update.html')
  const shell = shellWindow.loadPreload()
  const guestWindow = await f.openNative(false)
  const guest = guestWindow.loadPreload()
  expect(child.api).toEqual({ protocolVersion: 1 })
  expect(shell.api).toEqual({ protocolVersion: 1 })
  expect(guest.api).toHaveProperty('historyCache')
  for (const frame of [child, shell, guest]) {
    await expect(frame.invoke(DESKTOP_IPC.historyRequest, 'owner', OWNER)).rejects.toThrow('Desktop history cache is unavailable')
  }
  const target = address('navigating-session')
  const oldCheckout = await checkout(main.history, target)
  await main.native.loadURL(APP_URL)
  const reloaded = main.native.loadPreload()
  if (!('historyCache' in reloaded.api)) throw new Error('The replacement product document has no history bridge')
  const history = reloaded.api.historyCache
  await expect(history.request('open', target, undefined)).resolves.toBeUndefined()
  await expect(history.request('owner', OWNER)).resolves.toBe(true)
  await history.request('release', oldCheckout.ticket, historyFor(target, 'stale document'), false)
  expect((await checkout(history, target)).window).toBeUndefined()
  await expect(main.history.request('usage')).rejects.toThrow('Desktop history cache is unavailable')
  f.blockWorkspace()
  await expect(history.request('usage')).rejects.toThrow('Desktop history cache is unavailable')
})
