/** Exercises the real product preload and Main history IPC across independent renderer contexts. */
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { build } from 'vite'
import { beforeAll, expect, it, onTestFinished, vi } from 'vitest'
import {
  BYTES_PER_MIB, fitsHistoryReply, retainedWeightWithin, type SeekReplyMetadata,
  type DesktopHistoryBridge, type DesktopHistoryCommands, type DesktopHistoryNotice,
  type DesktopHistoryScope, type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionAddress, SessionHistoryRoute } from '@deepseek-ai/dsh-api-session-controller/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { DesktopHistoryClient } from '@deepseek-ai/dsh-api-session-controller/src/client/sessions/desktop-history.ts'
import { installDesktopHistoryCache } from '../src/history-cache-ipc.ts'
import { DesktopHistoryPool } from '../src/history-cache.ts'
import { HistoryCacheRetirement } from '../src/history-cache-retirement.ts'
import { DESKTOP_IPC, SECONDARY_WINDOW_ARGUMENT, type DshDesktopProductApi } from '../src/ipc.ts'
import { DesktopProductWindows } from '../src/product-windows.ts'

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, (event: Electron.IpcMainEvent) => void>(),
}))
vi.mock('electron', () => ({
  ipcMain: {
    on(channel: string, listener: (event: Electron.IpcMainEvent) => void) { ipc.listeners.set(channel, listener) },
    handle(channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) {
      if (ipc.handlers.has(channel)) throw new Error(`Duplicate IPC handler for ${channel}`)
      ipc.handlers.set(channel, handler)
    },
  },
}))

type RelayReader = NonNullable<Parameters<DesktopHistoryPool['setRelayPageReader']>[0]>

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
      ipcRenderer: {
        invoke, on: renderer.on.bind(renderer), off: renderer.off.bind(renderer),
        postMessage: (channel: string, _message: unknown, ports: MessagePort[]) => {
          const mainPorts = ports.map(port => ({
            on: (_event: 'message', handler: (event: { data: unknown }) => void) => {
              port.addEventListener('message', (event) => { handler({ data: event.data }) })
            },
            once: (_event: 'close', handler: () => void) => { port.addEventListener('close', handler, { once: true }) },
            start: () => { port.start() },
            close: () => { port.close() },
            postMessage: (message: unknown) => { port.postMessage(message) },
          }))
          const event: Pick<Electron.IpcMainEvent, 'sender' | 'senderFrame' | 'ports'> = {
            sender: this.webContents as Electron.WebContents, senderFrame: frame as Electron.WebFrameMain,
            ports: mainPorts as Electron.MessagePortMain[],
          }
          ipc.listeners.get(channel)?.(event as Electron.IpcMainEvent)
        },
      },
    }
    preload.runInNewContext({
      exports: {},
      require(name: string) {
        if (name !== 'electron') throw new Error(`Unexpected preload import ${name}`)
        return electron
      },
      URL,
      navigation: new EventTarget(),
      location: new URL(frame.url),
      process: { platform: 'linux', argv: secondary ? [SECONDARY_WINDOW_ARGUMENT] : [], isMainFrame: main },
      document: { documentElement: { dataset: {} }, readyState: 'loading' },
      MessageChannel,
      window: { addEventListener() {}, removeEventListener() {} },
    })
    const api = exposed.get('dshDesktop') as HistoryApi | undefined
    if (api === undefined) throw new Error('The preload did not expose dshDesktop')
    return { api, invoke }
  }
}

function setup(retirement?: Parameters<typeof installDesktopHistoryCache>[2]) {
  const windows = new DesktopProductWindows()
  const natives: NativeWindow[] = []
  let available = true
  const pool = installDesktopHistoryCache(windows, () => available, retirement)
  pool.reset(OWNER)
  onTestFinished(() => {
    for (const native of natives) native.close()
    ipc.handlers.clear()
    ipc.listeners.clear()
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

/** Exact metadata one reply for this window travels under. */
function metadataOf(window: DesktopHistoryWindow, range: { readonly startSeq: number; readonly endSeq: number }): SeekReplyMetadata {
  return {
    header: window.header, version: 'v1', cursor: range.endSeq - 1, liveCursor: range.endSeq,
    startSeq: range.startSeq, endSeq: range.endSeq,
  }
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

function inlineEntries(read: DesktopHistoryCommands['page' | 'seek' | 'relaySeek']['result']) {
  if (!read || !('entries' in read)) throw new Error('Expected a complete inline history reply')
  return read.entries
}

async function checkout(bridge: DesktopHistoryBridge, target: SessionAddress, scope?: DesktopHistoryScope) {
  const opened = await bridge.request('open', target, scope)
  if (opened === undefined) throw new Error('The document could not check out history')
  return opened
}

it('registers only a history body that can be published to the document', async () => {
  const publish = vi.fn(() => false)
  const pool = new DesktopHistoryPool(() => {}, publish)
  pool.reset(OWNER)
  const client = {}
  const target = address('publication')
  const body = historyFor(target, 'published history')
  pool.setHistoryVersionReader(async (_id, range) => ({ version: 'v1', cursor: 0, liveCursor: 1, ...(range ? { window: body } : {}) }))
  expect(pool.authorize(client, OWNER)).toBe(true)
  const opened = pool.open(client, target, undefined)
  if (opened === undefined) throw new Error('Missing history ticket')
  expect(publish).not.toHaveBeenCalled()
  const request = { historyVersion: 'v1', startSeq: 0, endSeq: 1 }
  await expect(pool.seek(client, opened.ticket, request)).resolves.toBeUndefined()
  expect(publish).toHaveBeenCalledExactlyOnceWith(client, target, 'v1')
  publish.mockReturnValue(true)
  await expect(pool.seek(client, opened.ticket, request)).resolves.toMatchObject({ entries: body.entries })
  pool.invalidateHistoryVersion(target.sessionId)
  await expect(pool.seek(client, opened.ticket, request)).resolves.toBeUndefined()
  expect(publish).toHaveBeenCalledTimes(2)
})

function trackRetirements(retirement: HistoryCacheRetirement) {
  const retire = vi.spyOn(retirement, 'retire')
  function resultAt(index: number) {
    const call = retire.mock.results[index]
    if (call?.type !== 'return') throw new Error('Missing history retirement')
    return call.value.result
  }
  return { retire, resultAt }
}

it('waits for the document that received history while ignoring an unused checkout', async () => {
  const retirement = new HistoryCacheRetirement('main', { maxRetiredPerScope: 4, maxRetiredTotal: 16, deadlineMs: 800 }, 32)
  const { resultAt } = trackRetirements(retirement)
  const f = setup(retirement)
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const target = address('retired-publication')
  const body = historyFor(target, 'only held by the first window')
  f.pool.setHistoryVersionReader(async (_id, range) => ({ version: 'v1', cursor: 0, liveCursor: 1, ...(range ? { window: body } : {}) }))
  const opened = await checkout(first.history, target)
  await checkout(second.history, target)
  const seek = { historyVersion: 'v1', startSeq: 0, endSeq: 1 }
  await expect(first.history.request('seek', opened.ticket, seek)).resolves.toMatchObject({ entries: body.entries })
  f.pool.invalidateHistoryVersion(target.sessionId)
  const result = resultAt(0)
  await vi.waitFor(() => { expect(first.notices.some(notice => notice.type === 'retire-document')).toBe(true) })
  expect(first.notices.some(notice => notice.type === 'version-invalidated')).toBe(false)
  expect(second.notices.some(notice => notice.type === 'retire-document')).toBe(false)
  expect(second.notices.some(notice => notice.type === 'version-invalidated')).toBe(true)
  await expect(first.history.request('seek', opened.ticket, seek)).resolves.toBeUndefined()
  first.notices.find(notice => notice.type === 'retire-document')?.acknowledge()
  await expect(result).resolves.toMatchObject([{ outcome: 'confirmed', holders: 1, acknowledged: 1 }])

  const reopened = await checkout(first.history, target)
  await expect(first.history.request('seek', reopened.ticket, seek)).resolves.toMatchObject({ entries: body.entries })
  f.pool.invalidateHistoryVersion(target.sessionId)
  const pending = resultAt(1)
  await vi.waitFor(() => { expect(first.notices.filter(notice => notice.type === 'retire-document')).toHaveLength(2) })
  retirement.reset()
  f.pool.reset(OWNER)
  await expect(pending).resolves.toMatchObject([{ outcome: 'unavailable' }])
  await expect(first.history.request('owner', OWNER)).resolves.toBe(true)
  f.pool.setHistoryVersionReader(async (_id, range) => ({ version: 'v1', cursor: 0, liveCursor: 1, ...(range ? { window: body } : {}) }))
  const fresh = await checkout(first.history, target)
  await expect(first.history.request('seek', fresh.ticket, seek)).resolves.toMatchObject({ entries: body.entries })
  f.pool.invalidateHistoryVersion(target.sessionId)
  await vi.waitFor(() => { expect(first.notices.filter(notice => notice.type === 'retire-document')).toHaveLength(3) })
  first.notices.filter(notice => notice.type === 'retire-document').at(-1)?.acknowledge()
  await expect(resultAt(2)).resolves.toMatchObject([{ outcome: 'confirmed', revision: 3 }])
})

it('counts ACKs on the bound port and retires it when the product document navigates', async () => {
  const attach = vi.fn<NonNullable<Parameters<typeof setup>[0]>['attach']>()
  const detach = vi.fn()
  const acknowledge = vi.fn()
  const f = setup({ attach, detach, acknowledge, scope: () => undefined })
  const first = await f.openProduct()
  const channel = attach.mock.calls[0]?.[1]
  if (channel === undefined) throw new Error('Missing product document port')
  const wait = { mainInstance: 'main', scope: { hostProfile: OWNER, address: address('session') }, generation: 1, revision: 1 }
  channel.invalidate(wait)
  await vi.waitFor(() => { expect(first.notices).toHaveLength(1) })
  const [notice] = first.notices
  if (notice?.type !== 'retire-document') throw new Error('Missing retirement request')
  notice.acknowledge()
  await vi.waitFor(() => { expect(acknowledge).toHaveBeenCalledWith(channel, wait) })
  channel.invalidate({ ...wait, revision: 2 })
  await vi.waitFor(() => { expect(first.notices).toHaveLength(2) })
  await first.native.loadURL(APP_URL)
  const late = first.notices[1]
  if (late?.type !== 'retire-document') throw new Error('Missing second retirement request')
  late.acknowledge()
  expect(detach).toHaveBeenCalledWith(channel)
  expect(() => { channel.invalidate({ ...wait, revision: 3 }) }).toThrow('port unavailable')
  const { api } = first.native.loadPreload()
  if (!('historyCache' in api)) throw new Error('Missing replacement product preload')
  const stop = api.historyCache.subscribe(() => {})
  onTestFinished(stop)
  expect(attach).toHaveBeenCalledTimes(2)
  expect(attach.mock.calls[1]?.[1]).not.toBe(channel)
  expect(acknowledge).toHaveBeenCalledOnce()
})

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

async function allocatedWindow(f: ReturnType<typeof setup>) {
  const product = await f.openProduct(true, OWNER)
  const allocation = { address: address('renderer'), estimatedBytes: 32 }
  await expect(product.history.request('renderer', allocation)).resolves.toBe(true)
  return product
}

function destroyContents(native: NativeWindow, frame = native.webContents.mainFrame) {
  const contents = native.webContents
  const read = vi.fn(() => { throw new TypeError('Object has been destroyed') })
  Object.defineProperty(contents, 'mainFrame', { get: read, configurable: true })
  onTestFinished(() => { Object.defineProperty(contents, 'mainFrame', { value: frame }) })
  contents.isDestroyed = () => true
  contents.emit('destroyed')
  return read
}

it('releases consecutive renderer allocations before their BrowserWindows close', async () => {
  const f = setup()
  const first = await allocatedWindow(f)
  const second = await allocatedWindow(f)
  const last = await f.openProduct(false, OWNER)
  for (const { native } of [first, second]) {
    const read = destroyContents(native)
    expect(read).not.toHaveBeenCalled()
  }
  expect((await last.history.request('usage')).usedBytes).toBe(0)
  expect(last.notices).toEqual([{ type: 'usage' }, { type: 'usage' }])
})

it('unsubscribes a live document before releasing its renderer allocation', async () => {
  const f = setup()
  const { native } = await allocatedWindow(f)
  const last = await f.openProduct(false, OWNER)
  const send = vi.spyOn(native.webContents, 'send')
  native.webContents.emit('render-process-gone')
  expect(send).not.toHaveBeenCalled()
  expect((await last.history.request('usage')).usedBytes).toBe(0)
  expect(last.notices).toEqual([{ type: 'usage' }])
})

it.each(['close', 'mainFrame', 'send'])('keeps broadcasting across destruction during %s', async (step) => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const { native } = await allocatedWindow(f)
  const last = await f.openProduct(true, OWNER)
  const contents = native.webContents
  const frame = contents.mainFrame
  const fail = () => {
    destroyContents(native, frame)
    throw new TypeError('Object has been destroyed')
  }
  if (step === 'close') {
    vi.spyOn(first.native.webContents, 'send').mockImplementationOnce(() => {
      native.close()
      Object.defineProperty(native, 'webContents', { get() { throw new TypeError('Object has been destroyed') } })
    })
  } else if (step === 'mainFrame') {
    Object.defineProperty(contents, 'mainFrame', { get: fail, configurable: true })
  } else {
    vi.spyOn(contents, 'send').mockImplementationOnce(fail)
  }
  for (const sessionId of [SessionId('current'), SessionId('next')]) {
    f.pool.invalidateHistoryVersion(sessionId)
    await Promise.resolve()
    expect(last.notices).toContainEqual({ type: 'version-invalidated', sessionId })
  }
  expect((await last.history.request('usage')).usedBytes).toBe(0)
})

it.each(['send failed', 'Object has been destroyed'])('propagates a live renderer send error: %s', async (message) => {
  const f = setup()
  const { native } = await allocatedWindow(f)
  const error = new TypeError(message)
  vi.spyOn(native.webContents, 'send').mockImplementationOnce(() => { throw error })
  expect(() => { f.pool.invalidateHistoryVersion(SessionId('current')) }).toThrow(error)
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

it('removes the legacy suffix and rejects a late legacy release when the route gains v4 pages', () => {
  const pool = new DesktopHistoryPool(() => {})
  const client = {}
  const scope = { serverId: '1234abcd', cacheEpoch: 'pairing', cacheRevision: 1 }
  const target = address(`zr~${scope.serverId}~remote-history`)
  const route = { ...scope, available: true, routeEpoch: 'leg' } as const
  pool.reset(OWNER)
  pool.authorize(client, OWNER)
  pool.route(client, route)
  const legacy = historyFor(target, 'legacy suffix')
  pool.release(client, pool.open(client, target, scope)!.ticket, legacy, false)
  const late = pool.open(client, target, scope)!
  expect(late.window).toEqual(legacy)
  pool.route(client, { ...route, historyPageVersion: 4 })
  pool.release(client, late.ticket, legacy, false)
  expect(pool.open(client, target, scope)).toMatchObject({ paged: true })
  expect(pool.open(client, target, scope)?.window).toBeUndefined()
  expect(pool.usage(client).entries).toEqual([])
})

it('reuses a remote page retained by the recent opening without retaining a second copy', async () => {
  const admitPublication = vi.fn(() => true)
  const pool = new DesktopHistoryPool(() => {}, admitPublication)
  const scope = { serverId: '1234abcd', cacheEpoch: 'pairing', cacheRevision: 1 }
  const target = address(`zr~${scope.serverId}~retained`)
  const history = historyFor(target, 'retained records')
  const page = { cursor: 3, historyVersion: 'host-version', hasMore: false, header: history.header, records: history.entries.slice(0, 1) }
  pool.reset(OWNER)
  const first = {}
  const second = {}
  for (const client of [first, second]) pool.authorize(client, OWNER)
  pool.route(first, { ...scope, available: true, routeEpoch: 'first', historyPageVersion: 4 })
  const proof = { notModified: true, historyVersion: page.historyVersion }
  const read = vi.fn<RelayReader>(async (_id, _scope, _cut, _before, _signal, version) => version === page.historyVersion ? proof : page)
  pool.setRelayPageReader(read)
  const request = { startSeq: 0, endSeq: 1, throughSeq: 3 }
  await pool.relayWarm(first, pool.open(first, target, scope)!.ticket, request)
  expect(admitPublication).not.toHaveBeenCalled()
  const before = pool.usage(first)
  expect(before.usedBytes).toBeGreaterThan(0)
  expect(before.entries).toHaveLength(1)
  expect(pool.usage(second).entries).toEqual([])
  pool.route(second, { ...scope, available: true, routeEpoch: 'second', historyPageVersion: 4 })
  const secondTicket = pool.open(second, target, scope)!.ticket
  const opening = await pool.candidate(second, secondTicket)
  expect(opening?.entries).toEqual(page.records)
  expect(admitPublication).not.toHaveBeenCalled()
  expect(await pool.verify(second, secondTicket, opening!)).toBe(true)
  expect(admitPublication).toHaveBeenCalledExactlyOnceWith(second, target, page.historyVersion, scope)
  const warm = await pool.relaySeek(second, secondTicket, request)
  expect(warm?.entries).toEqual(page.records)
  expect(pool.usage(second).usedBytes).toBe(before.usedBytes)
  expect(read.mock.calls.map(args => args[5])).toEqual([undefined, page.historyVersion, page.historyVersion, page.historyVersion])
  expect(pool.usage(second).entries).toMatchObject([{ address: target, scope }])
  const pendingProof = Promise.withResolvers<typeof proof>()
  pool.setRelayPageReader(() => pendingProof.promise)
  const late = pool.verify(second, secondTicket, opening!)
  pool.invalidateHistoryVersion(target.sessionId, scope)
  pendingProof.resolve(proof)
  await expect(late).resolves.toBe(false)
  expect(admitPublication).toHaveBeenCalledTimes(2)
  expect(pool.usage(second).entries).toEqual([])
})

it('shares an in-progress remote page across documents and retires both holders', async () => {
  const admit = vi.fn(() => true)
  const retire = vi.fn(() => new Set<object>())
  const pool = new DesktopHistoryPool(() => {}, admit, retire)
  const scope = { serverId: '1234abcd', cacheEpoch: 'pairing', cacheRevision: 1 }
  const target = address(`zr~${scope.serverId}~remote-history`)
  pool.reset(OWNER)
  const [first, second] = [{}, {}]
  for (const client of [first, second]) {
    pool.authorize(client, OWNER)
    pool.route(client, { ...scope, available: true, routeEpoch: 'leg' })
  }
  const page = { cursor: 3, historyVersion: 'host-version', hasMore: false,
    records: historyFor(target, 'remote history').entries.slice(0, 1) }
  const gate = Promise.withResolvers<typeof page>()
  const read = vi.fn(() => gate.promise)
  pool.setRelayPageReader(read)
  const range = { startSeq: 0, endSeq: 1, throughSeq: 3 }
  const both = Promise.all([first, second].map(client => pool.relaySeek(client, pool.open(client, target, scope)!.ticket, range)))
  await vi.waitFor(() => { expect(read).toHaveBeenCalledOnce() })
  gate.resolve(page)
  const [one, two] = await both
  expect(one?.entries).toEqual(page.records)
  expect(two).toEqual(one)
  expect(admit.mock.calls).toEqual([[first, target, page.historyVersion, scope], [second, target, page.historyVersion, scope]])
  pool.invalidateHistoryVersion(target.sessionId, scope)
  expect(retire).toHaveBeenCalledExactlyOnceWith(target.sessionId, scope)
})

it('registers the holder only after a private relay seek completes under its original grant', async () => {
  const admitted = vi.fn(() => true)
  const pool = new DesktopHistoryPool(() => {}, admitted)
  const client = {}
  pool.reset(OWNER)
  pool.authorize(client, OWNER)
  const scope = { serverId: '1234abcd', cacheEpoch: 'pairing', cacheRevision: 1 }
  pool.route(client, { ...scope, available: true, routeEpoch: 'leg' })
  const target = address(`zr~${scope.serverId}~remote-history`)
  const value = historyFor(target, 'remote history')
  const page = { cursor: 3, historyVersion: 'host-version', hasMore: false, records: value.entries.slice(0, 1) }
  const checkout = pool.open(client, target, scope)!
  const range = { startSeq: 0, endSeq: 1, throughSeq: 3 }
  const blocked = Promise.withResolvers<typeof page>()
  pool.setRelayPageReader(() => blocked.promise)
  const late = pool.relaySeek(client, checkout.ticket, range)
  pool.invalidateHistoryVersion(target.sessionId, scope)
  blocked.resolve(page)
  await expect(late).resolves.toBeUndefined()
  expect(admitted).not.toHaveBeenCalled()
  pool.setRelayPageReader(async () => page)
  const fresh = pool.open(client, target, scope)!
  await expect(pool.relaySeek(client, fresh.ticket, range)).resolves.toMatchObject({
    entries: page.records, historyVersion: page.historyVersion,
  })
  expect(admitted).toHaveBeenCalledExactlyOnceWith(client, target, page.historyVersion, scope)
})

const relayRange = { startSeq: 0, endSeq: 1, throughSeq: 0 }

function relayFixture(serverId: string) {
  const scope = { serverId, cacheEpoch: 'paired', cacheRevision: 1 }
  const route = { ...scope, routeEpoch: 'leg', available: true, historyPageVersion: 4 } as const
  const target = address(`zr~${serverId}~same-id`)
  const { header, entries } = historyFor(target, serverId)
  const page = { cursor: 0, historyVersion: 'v1', hasMore: false, header, records: entries }
  return { scope, route, target, page }
}

it('keeps local proofs and remote pages bound to the requested Session', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const a = relayFixture('1234abcd')
  const b = relayFixture('deadbeef')
  const read = vi.fn(async () => ({ version: 'v1', cursor: 0, window: historyFor(address('other'), 'wrong') }))
  f.pool.setHistoryVersionReader(read)
  f.pool.setRelayPageReader(async () => b.page)
  await history.request('route', a.route)
  const remote = await checkout(history, a.target, a.scope)
  const range = { historyVersion: 'v1', startSeq: 0, endSeq: 1 }
  await history.request('retain', remote.ticket, range)
  await expect(history.request('seek', remote.ticket, range)).resolves.toBeUndefined()
  expect(read).not.toHaveBeenCalled()
  await expect(history.request('relaySeek', remote.ticket, relayRange)).resolves.toBeUndefined()
  const local = await checkout(history, address('local'))
  await expect(history.request('seek', local.ticket, range)).resolves.toBeUndefined()
  expect((await history.request('usage')).entries).toEqual([])
})

it('drops only the rejected document’s pending read even if it rejoins before the reply', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const target = address('pending-local')
  const window = historyFor(target, 'still available')
  const started = Promise.withResolvers<undefined>()
  const gate = Promise.withResolvers<undefined>()
  f.pool.setHistoryVersionReader(async () => {
    started.resolve(undefined)
    await gate.promise
    return { version: 'v1', cursor: 0, window }
  })
  const range = { historyVersion: 'v1', startSeq: 0, endSeq: 1 }
  const one = await checkout(first.history, target)
  const two = await checkout(second.history, target)
  const late = first.history.request('seek', one.ticket, range)
  await started.promise
  await expect(first.history.request('owner', 'different-peer')).resolves.toBe(false)
  await expect(first.history.request('owner', OWNER)).resolves.toBe(true)
  gate.resolve(undefined)
  await expect(late).resolves.toBeUndefined()
  await expect(second.history.request('seek', two.ticket, range)).resolves.toMatchObject({ entries: window.entries })
})

it('requires each window to confirm a revised grant and ignores a cancelled proof arriving after replacement', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const { scope, route, target, page } = relayFixture('1234abcd')
  const revised = { ...scope, cacheRevision: 2 }
  const started = Promise.withResolvers<AbortSignal | undefined>()
  const pending = Promise.withResolvers<never>()
  f.pool.setRelayPageReader(async (_id, grant, _cut, _end, signal) => {
    if (grant.cacheRevision === revised.cacheRevision) return page
    started.resolve(signal)
    return pending.promise
  })
  await first.history.request('route', route)
  const old = await checkout(first.history, target, scope)
  const late = first.history.request('relaySeek', old.ticket, relayRange)
  const signal = await started.promise
  await second.history.request('route', { ...route, ...revised })
  const fresh = await checkout(second.history, target, revised)
  await expect(second.history.request('relaySeek', fresh.ticket, relayRange)).resolves.toMatchObject({ entries: page.records })
  pending.reject(Object.assign(new Error('old rewind'), { code: 'history-version-changed' }))
  await expect(late).resolves.toBeUndefined()
  await expect(first.history.request('open', target, revised)).resolves.toBeUndefined()
  expect((await first.history.request('usage')).entries).toEqual([])
  expect(signal?.aborted).toBe(true)
  await first.history.request('route', { ...route, ...revised })
  expect((await first.history.request('usage')).entries).toMatchObject([{ address: target, scope: revised }])
})

it('retires released publications by grant revision before admitting a replacement into a full tracker', async () => {
  const retirement = new HistoryCacheRetirement('main', { maxRetiredPerScope: 4, maxRetiredTotal: 16, deadlineMs: 2000 }, 1)
  onTestFinished(() => { retirement.reset() })
  const { retire, resultAt } = trackRetirements(retirement)
  const f = setup(retirement)
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const { target, route, scope, page } = relayFixture('1234abcd')
  const revised = { ...scope, cacheRevision: 2 }
  // A headerless reply reaches both documents without leaving a retained page to enumerate.
  f.pool.setRelayPageReader(async () => ({ ...page, header: undefined }))
  for (const { history } of [first, second]) {
    await history.request('route', route)
    const { ticket } = await checkout(history, target, scope)
    await expect(history.request('relaySeek', ticket, relayRange)).resolves.toMatchObject({ entries: page.records })
    await history.request('release', ticket, undefined, false)
  }
  expect((await first.history.request('usage')).entries).toEqual([])
  await second.history.request('route', { ...route, ...revised })
  const fresh = await checkout(second.history, target, revised)
  await expect(second.history.request('relaySeek', fresh.ticket, relayRange)).resolves.toMatchObject({ entries: page.records })
  await expect(first.history.request('open', target, revised)).resolves.toBeUndefined()
  expect(retire).toHaveBeenCalledExactlyOnceWith(target.sessionId, undefined, scope)
  for (const { notices } of [first, second]) {
    await vi.waitFor(() => { expect(notices).toContainEqual(expect.objectContaining({ type: 'retire-document', scope, sessionId: target.sessionId })) })
    expect(notices.some(notice => notice.type === 'revoked')).toBe(false)
    notices.find(notice => notice.type === 'retire-document')?.acknowledge()
  }
  await expect(resultAt(0)).resolves.toMatchObject([{ outcome: 'confirmed', holders: 2, acknowledged: 2 }])
  f.pool.invalidateHistoryVersion(target.sessionId, scope)
  await expect(second.history.request('relaySeek', fresh.ticket, relayRange)).resolves.toMatchObject({ entries: page.records })
  await first.history.request('route', { ...route, ...revised })
  await checkout(first.history, target, revised)
  f.pool.invalidateHistoryVersion(target.sessionId, revised)
  expect(retire).toHaveBeenCalledTimes(2)
  await vi.waitFor(() => { expect(second.notices).toContainEqual(expect.objectContaining({ type: 'retire-document', scope: revised })) })
  second.notices.filter(notice => notice.type === 'retire-document').at(-1)?.acknowledge()
  await expect(resultAt(1)).resolves.toMatchObject([{ outcome: 'confirmed', holders: 1, acknowledged: 1 }])

  const reopened = await checkout(first.history, target, revised)
  await expect(first.history.request('relaySeek', reopened.ticket, relayRange)).resolves.toMatchObject({ entries: page.records })
  const revoked = { ...revised, cacheRevision: 3 }
  await second.history.request('route', { ...route, ...revoked, available: false, revokedCacheEpoch: revoked.cacheEpoch })
  expect(retire).toHaveBeenLastCalledWith(target.sessionId, undefined, revised)
  expect(first.notices).toContainEqual({ type: 'revoked', scope: revoked })
  await vi.waitFor(() => { expect(first.notices).toContainEqual(expect.objectContaining({ type: 'retire-document', scope: revised })) })
  first.notices.filter(notice => notice.type === 'retire-document').at(-1)?.acknowledge()
  await expect(resultAt(2)).resolves.toMatchObject([{ outcome: 'confirmed', holders: 1, acknowledged: 1 }])
})

it('cancels only the revoked Host while another shared read survives a window closing', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const a = relayFixture('1234abcd')
  const b = relayFixture('deadbeef')
  const started = Promise.withResolvers<undefined>()
  const signals = new Map<string, AbortSignal | undefined>()
  const gate = Promise.withResolvers<undefined>()
  const read = vi.fn<RelayReader>(async (id, scope, _cut, _end, signal) => {
    signals.set(scope.serverId, signal)
    if (signals.size === 2) started.resolve(undefined)
    await gate.promise
    return id === a.target.sessionId ? a.page : b.page
  })
  f.pool.setRelayPageReader(read)
  const requests = []
  for (const { history } of [first, second]) {
    for (const { route, scope, target } of [a, b]) {
      await history.request('route', route)
      const { ticket } = await checkout(history, target, scope)
      requests.push(history.request('relaySeek', ticket, relayRange))
    }
  }
  await started.promise
  await second.history.request('route', { ...a.route, available: false, revokedCacheEpoch: a.scope.cacheEpoch })
  first.native.close()
  gate.resolve(undefined)
  const results = await Promise.all(requests)
  expect(read).toHaveBeenCalledTimes(2)
  expect(signals.get(a.scope.serverId)?.aborted).toBe(true)
  expect(signals.get(b.scope.serverId)?.aborted).toBe(false)
  expect(results.slice(0, 3)).toEqual([undefined, undefined, undefined])
  expect(inlineEntries(results[3])).toEqual(b.page.records)
  expect((await second.history.request('usage')).entries).toMatchObject([{ address: b.target, scope: b.scope }])
})

it('retires both remote holders on a changed opening proof but keeps them across a transient miss', async () => {
  const retirement = new HistoryCacheRetirement('main', { maxRetiredPerScope: 4, maxRetiredTotal: 16, deadlineMs: 2000 }, 32)
  onTestFinished(() => { retirement.reset() })
  const { retire, resultAt } = trackRetirements(retirement)
  const f = setup(retirement)
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const { scope, route, target, page } = relayFixture('1234abcd')
  const proof = { notModified: true, historyVersion: page.historyVersion }
  const read = vi.fn<RelayReader>(async (_id, _scope, _cut, _end, _signal, version) => version === undefined ? page : proof)
  f.pool.setRelayPageReader(read)
  const tickets = []
  for (const { history } of [first, second]) {
    await history.request('route', route)
    const { ticket } = await checkout(history, target, scope)
    tickets.push(ticket)
    await expect(history.request('relaySeek', ticket, relayRange)).resolves.toMatchObject({ entries: page.records })
  }
  await first.history.request('relayWarm', tickets[0]!, relayRange)
  read.mockRejectedValueOnce(new Error('disconnected'))
  await expect(second.history.request('candidate', tickets[1]!)).resolves.toBeUndefined()
  expect(retire).not.toHaveBeenCalled()
  const opening = await second.history.request('candidate', tickets[1]!)
  expect(opening?.entries).toEqual(page.records)
  read.mockRejectedValueOnce(Object.assign(new Error('rewind'), { code: 'history-version-changed' }))
  await expect(second.history.request('verify', tickets[1]!, opening!)).resolves.toBe(false)
  expect(retire).toHaveBeenCalledExactlyOnceWith(target.sessionId, undefined, scope)
  for (const [index, { history, notices }] of [first, second].entries()) {
    await expect(history.request('relaySeek', tickets[index]!, relayRange)).resolves.toBeUndefined()
    expect((await history.request('usage')).entries).toEqual([])
    await vi.waitFor(() => { expect(notices).toContainEqual(expect.objectContaining({ type: 'retire-document', scope })) })
    notices.find(notice => notice.type === 'retire-document')?.acknowledge()
  }
  await expect(resultAt(0)).resolves.toMatchObject([{ outcome: 'confirmed', holders: 2, acknowledged: 2 }])
})

it('retires history only for the exact current remote authorization and refuses late release', async () => {
  const f = setup()
  const product = await f.openProduct(false, OWNER)
  const remote = { serverId: '1234abcd', cacheEpoch: 'pairing', cacheRevision: 2 }
  const target = address(`zr~${remote.serverId}~rewound`)
  const other = address(`zr~${remote.serverId}~unaffected`)
  await product.history.request('route', { ...remote, routeEpoch: 'active', available: true })
  const old = historyFor(target, 'before rewind')
  await product.history.request('release', (await checkout(product.history, target, remote)).ticket, old, false)
  const late = await checkout(product.history, target, remote)
  const otherHistory = historyFor(other, 'other session')
  await product.history.request('release', (await checkout(product.history, other, remote)).ticket, otherHistory, false)
  f.pool.invalidateHistoryVersion(target.sessionId, { ...remote, cacheRevision: 1 })
  expect((await checkout(product.history, target, remote)).window).toEqual(old)
  f.pool.invalidateHistoryVersion(target.sessionId, remote)
  await product.history.request('release', late.ticket, old, false)
  expect(product.notices).toContainEqual({ type: 'version-invalidated', sessionId: target.sessionId, scope: remote })
  expect((await checkout(product.history, target, remote)).window).toBeUndefined()
  expect((await checkout(product.history, other, remote)).window).toEqual(otherHistory)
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

it('reuses bounded, aligned pages across windows with current private Host records', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const target = address('versioned-history')
  const canonical = historyFor(target, 'canonical', 1800)
  const probe = { historyVersion: 'v1', beforeSeq: 1700, throughSeq: 1799, maxMessages: 300, minMessages: 200, minTurns: 2 }
  const calls: Array<{ startSeq: number; endSeq: number } | undefined> = []
  f.pool.setHistoryVersionReader(async (id, range) => {
    expect(id).toBe(target.sessionId)
    calls.push(range)
    return {
      version: 'v1', cursor: 1799, liveCursor: 1799,
      ...(range === undefined ? {} : { window: {
        ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
      } }),
    }
  })
  const a = await checkout(first.history, target)
  const b = await checkout(second.history, target)
  expect(a).toEqual({ ticket: a.ticket, paged: true })
  expect(b.window).toBeUndefined()
  await first.history.request('retain', a.ticket, { historyVersion: 'v1', startSeq: 1536, endSeq: 1792 })
  expect(await second.history.request('page', b.ticket, probe)).toBeUndefined()
  for (let startSeq = 0; startSeq < 1800; startSeq += 256) {
    await first.history.request('retain', a.ticket, { historyVersion: 'v1', startSeq, endSeq: Math.min(startSeq + 256, 1800) })
  }
  const before = await first.history.request('usage')
  await first.history.request('retain', a.ticket, { historyVersion: 'v1', startSeq: 1536, endSeq: 1700 })
  expect(await second.history.request('usage')).toEqual(before)
  const window = await second.history.request('page', b.ticket, probe)
  expect(inlineEntries(window)).toEqual(canonical.entries.slice(1400, 1700))
  expect(window).toMatchObject({ historyVersion: 'v1', hasMore: true })
  const extended = await second.history.request('page', b.ticket, { ...probe, maxMessages: 1100 })
  expect(inlineEntries(extended)).toHaveLength(1100)
  expect(inlineEntries(extended)).toEqual(canonical.entries.slice(600, 1700))
  expect(await second.history.request('page', b.ticket, { ...probe, throughSeq: 1800 })).toBeUndefined()
  expect(await second.history.request('page', b.ticket, { ...probe, historyVersion: 'renderer-version' })).toBeUndefined()
  await expect(first.history.request('retain', a.ticket, { historyVersion: 'v1', startSeq: 255, endSeq: 257 })).rejects.toThrow()
  expect(calls).toContainEqual({ startSeq: 1536, endSeq: 1792 })
})

it('re-reads only the offsets a partially retained range still lacks', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const target = address('partially-retained')
  const canonical = historyFor(target, 'canonical', 1200)
  const calls: Array<{ startSeq: number; endSeq: number } | undefined> = []
  f.pool.setHistoryVersionReader(async (_id, range) => {
    calls.push(range)
    return {
      version: 'v1', cursor: 1199,
      ...(range === undefined ? {} : { window: {
        ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
      } }),
    }
  })
  const opened = await checkout(first.history, target)
  await first.history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 768, endSeq: 900 })
  expect(calls).toEqual([{ startSeq: 768, endSeq: 900 }])
  // Offsets already held for this version never cross the private channel again.
  await first.history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 800, endSeq: 1024 })
  expect(calls).toEqual([{ startSeq: 768, endSeq: 900 }, { startSeq: 900, endSeq: 1024 }])
  await first.history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 768, endSeq: 1024 })
  expect(calls).toHaveLength(2)
})

it('skips a gap another window filled while its first proof was pending', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const target = address('interleaved-retention')
  const canonical = historyFor(target, 'canonical', 1200)
  const gate = Promise.withResolvers<undefined>()
  const called = Promise.withResolvers<undefined>()
  const calls: Array<{ startSeq: number; endSeq: number } | undefined> = []
  let deferred = false
  f.pool.setHistoryVersionReader(async (_id, range) => {
    calls.push(range)
    if (deferred && range?.startSeq === 512) { called.resolve(undefined); await gate.promise }
    return {
      version: 'v1', cursor: 1199,
      ...(range === undefined ? {} : { window: {
        ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
      } }),
    }
  })
  const a = await checkout(first.history, target)
  const b = await checkout(second.history, target)
  // A hole inside one logical page leaves two gaps in a single retention request.
  await second.history.request('retain', b.ticket, { historyVersion: 'v1', startSeq: 640, endSeq: 700 })
  deferred = true
  const pending = first.history.request('retain', a.ticket, { historyVersion: 'v1', startSeq: 512, endSeq: 768 })
  await called.promise
  // The second window closes the trailing gap before the first window's leading proof settles.
  await second.history.request('retain', b.ticket, { historyVersion: 'v1', startSeq: 700, endSeq: 768 })
  calls.length = 0
  gate.resolve(undefined)
  await pending
  expect(calls).toEqual([])
})

it('bounds the private witnesses one alternating page can spend', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('alternating-page')
  const canonical = historyFor(target, 'canonical', 1200)
  const calls: Array<{ startSeq: number; endSeq: number } | undefined> = []
  f.pool.setHistoryVersionReader(async (_id, range) => {
    calls.push(range)
    return {
      version: 'v1', cursor: 1199,
      ...(range === undefined ? {} : { window: {
        ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
      } }),
    }
  })
  const opened = await checkout(history, target)
  // Retain every other offset of one logical page, leaving 128 single-offset gaps behind it.
  for (let seq = 768; seq < 1024; seq += 2) {
    await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: seq, endSeq: seq + 1 })
  }
  calls.length = 0
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 768, endSeq: 1024 })
  // Four witnesses, not the 128 single-offset gaps the page still hides.
  expect(calls).toHaveLength(4)
  for (const call of calls) {
    expect(call).toBeDefined()
    expect(call!.endSeq - call!.startSeq).toBe(1)
    expect(call!.startSeq).toBeGreaterThanOrEqual(768)
    expect(call!.endSeq).toBeLessThanOrEqual(1024)
  }
  // The offsets left uncached stay a normal Host page miss rather than a retained claim.
  expect(await history.request('page', opened.ticket,
    { historyVersion: 'v1', beforeSeq: 1024, throughSeq: 1199, maxMessages: 300, minMessages: 250, minTurns: 1 }))
    .toBeUndefined()
})

it('stops retention after a rejected private witness instead of paying for more', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('rejected-witness')
  const canonical = historyFor(target, 'canonical', 1200)
  const calls: Array<{ startSeq: number; endSeq: number } | undefined> = []
  let refuse = false
  f.pool.setHistoryVersionReader(async (_id, range) => {
    calls.push(range)
    // An unavailable private proof ends this retention; a later retain request retries from the same gap.
    if (refuse) return undefined
    return {
      version: 'v1', cursor: 1199,
      ...(range === undefined ? {} : { window: {
        ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
      } }),
    }
  })
  const opened = await checkout(history, target)
  // Held middle leaves two independent gaps in one request.
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 640, endSeq: 700 })
  calls.length = 0
  refuse = true
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 512, endSeq: 768 })
  // One refused witness ends the attempt; the second gap is not paid for.
  expect(calls).toEqual([{ startSeq: 512, endSeq: 640 }])
  refuse = false
  calls.length = 0
  // The Session stays usable and a later request resumes from the first offset still missing.
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 512, endSeq: 768 })
  expect(calls).toEqual([{ startSeq: 512, endSeq: 640 }, { startSeq: 700, endSeq: 768 }])
})

it('drops pending private proofs and retained pages on version invalidation', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const target = address('version-invalidation')
  const canonical = historyFor(target, 'canonical', 3)
  const gate = Promise.withResolvers<undefined>()
  const called = Promise.withResolvers<undefined>()
  let defer = false
  let missing = false
  f.pool.setHistoryVersionReader(async (_id, _range) => {
    if (defer) { called.resolve(undefined); await gate.promise }
    return missing ? undefined : { version: 'v1', cursor: 2, window: canonical }
  })
  const a = await checkout(first.history, target)
  const b = await checkout(second.history, target)
  const request = { historyVersion: 'v1', beforeSeq: 3, throughSeq: 2, maxMessages: 3, minMessages: 2, minTurns: 2 }
  await first.history.request('retain', a.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 3 })
  missing = true
  expect(await second.history.request('page', b.ticket, request)).toBeUndefined()
  missing = false
  defer = true
  const pending = second.history.request('page', b.ticket, request)
  await called.promise
  f.pool.invalidateHistoryVersion(target.sessionId)
  gate.resolve(undefined)
  expect(await pending).toBeUndefined()
  expect(second.notices).toContainEqual({ type: 'version-invalidated', sessionId: target.sessionId })
  await first.history.request('retain', a.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 3 })
  expect((await first.history.request('usage')).entries).toEqual([])
})

it('evicts the least-recently used logical page across Sessions and bypasses oversized records', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const a = address('lru-a')
  const b = address('lru-b')
  const c = address('lru-c')
  const payload = 'x'.repeat(220 * 1024)
  const rows = new Map([a, b, c].map(target => [target.sessionId, historyFor(target, payload)]))
  const large = address('oversized')
  rows.set(large.sessionId, historyFor(large, 'x'.repeat(2 * BYTES_PER_MIB)))
  f.pool.setHistoryVersionReader(async (id) => {
    const window = rows.get(id)
    return window === undefined ? undefined : { version: 'v1', cursor: 0, window }
  })
  await history.request('budget', { historyCacheSessionMiB: 1, historyCachePageMiB: 1 }, 1)
  const [ta, tb, tc, huge] = await Promise.all([a, b, c, large].map(target => checkout(history, target)))
  const retain = (ticket: number) => history.request('retain', ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })
  const read = (ticket: number) => history.request('page', ticket,
    { historyVersion: 'v1', beforeSeq: 1, throughSeq: 0, minTurns: 1, minMessages: 1, maxMessages: 1 })
  await retain(ta!.ticket)
  await retain(tb!.ticket)
  expect(await read(ta!.ticket)).toBeDefined()
  await retain(tc!.ticket)
  await retain(huge!.ticket)
  expect(await read(tb!.ticket)).toBeUndefined()
  expect(await read(huge!.ticket)).toBeUndefined()
  expect(await read(ta!.ticket)).toBeDefined()
  expect(await read(tc!.ticket)).toBeDefined()
  expect((await history.request('usage')).usedBytes).toBeLessThanOrEqual(BYTES_PER_MIB)
})

it('answers one exact target window without reading the journal between the target and the tail', async () => {
  const f = setup()
  const first = await f.openProduct(false, OWNER)
  const second = await f.openProduct(true, OWNER)
  const target = address('seek-target')
  const canonical = historyFor(target, 'canonical', 1800)
  const calls: Array<{ startSeq: number; endSeq: number } | undefined> = []
  f.pool.setHistoryVersionReader(async (_id, range) => {
    calls.push(range)
    return {
      version: 'v1', cursor: 1799, liveCursor: 1799,
      ...(range === undefined ? {} : { window: {
        ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
      } }),
    }
  })
  const a = await checkout(first.history, target)
  const b = await checkout(second.history, target)
  expect(a.paged).toBe(true)
  // Retain only the deep target page: everything between it and the tail stays absent.
  await first.history.request('retain', a.ticket, { historyVersion: 'v1', startSeq: 1536, endSeq: 1792 })
  // Retention itself spends one private witness; the seek below must add none.
  calls.length = 0
  const window = await second.history.request('seek', b.ticket, { historyVersion: 'v1', startSeq: 1600, endSeq: 1602 })
  expect(inlineEntries(window).map(entry => entry.event.seq)).toEqual([1600, 1601])
  expect(window).toMatchObject({ startSeq: 1600, endSeq: 1602, historyVersion: 'v1' })
  // Retained offsets answer from one version probe: no record body crosses the private channel.
  expect(calls).toEqual([undefined])
  // A seek answer never claims a contiguous continuation.
  expect(window).not.toHaveProperty('hasMore')
})

it('reads an unretained target window as exactly that range from the private Host', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('seek-cold')
  const canonical = historyFor(target, 'canonical', 1800)
  const calls: Array<{ startSeq: number; endSeq: number } | undefined> = []
  f.pool.setHistoryVersionReader(async (_id, range) => {
    calls.push(range)
    return {
      version: 'v1', cursor: 1799, liveCursor: 1799,
      ...(range === undefined ? {} : { window: {
        ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
      } }),
    }
  })
  const opened = await checkout(history, target)
  calls.length = 0
  const window = await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 700, endSeq: 702 })
  expect(inlineEntries(window).map(entry => entry.event.seq)).toEqual([700, 701])
  // The miss probes the version, then names the target range itself: nothing between it and
  // the tail is ever requested, and no call asks for a range reaching the tail.
  expect(calls).toEqual([undefined, { startSeq: 700, endSeq: 702 }])
  // The cold answer carries no continuation flag either: it describes only the offsets asked for.
  expect(window).not.toHaveProperty('hasMore')
})

it('refuses a seek whose window is only partly retained instead of returning a prefix', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('seek-partial')
  const canonical = historyFor(target, 'canonical', 1800)
  f.pool.setHistoryVersionReader(async (_id, range) => ({
    version: 'v1', cursor: 1799, liveCursor: 1799,
    ...(range === undefined ? {} : { window: {
      ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
    } }),
  }))
  const opened = await checkout(history, target)
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 1536, endSeq: 1540 })
  // [1538, 1544) straddles the retained block: the retained part must not be returned as the
  // window, so the answer is the complete span from the private Host, never a shorter run.
  const window = await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 1538, endSeq: 1544 })
  expect(inlineEntries(window).map(entry => entry.event.seq)).toEqual([1538, 1539, 1540, 1541, 1542, 1543])
  expect(window).toMatchObject({ startSeq: 1538, endSeq: 1544 })
  // A window fully inside the retained block answers without asking for its bytes.
  const retained = await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 1536, endSeq: 1540 })
  expect(inlineEntries(retained).map(entry => entry.event.seq)).toEqual([1536, 1537, 1538, 1539])
})

it('refuses a seek that leaves its generation, its range, or its bounds', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('seek-refusals')
  const canonical = historyFor(target, 'canonical', 1800)
  f.pool.setHistoryVersionReader(async (_id, range) => ({
    version: 'v1', cursor: 1799, liveCursor: 1799,
    ...(range === undefined ? {} : { window: {
      ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
    } }),
  }))
  const opened = await checkout(history, target)
  const seek = (request: { historyVersion: string; startSeq: number; endSeq: number }) =>
    history.request('seek', opened.ticket, request)
  // A window the attested cut does not reach and a stale generation are misses.
  expect(await seek({ historyVersion: 'v1', startSeq: 1799, endSeq: 1801 })).toBeUndefined()
  expect(await seek({ historyVersion: 'other', startSeq: 0, endSeq: 2 })).toBeUndefined()
  // An empty window is refused by the transport before any read is attempted.
  await expect(seek({ historyVersion: 'v1', startSeq: 5, endSeq: 5 })).rejects.toThrow()
  const across = await seek({ historyVersion: 'v1', startSeq: 0, endSeq: 257 })
  expect(inlineEntries(across)).toHaveLength(257)
  expect(inlineEntries(across)).toEqual(canonical.entries.slice(0, 257))
  await expect(seek({ historyVersion: 'v1', startSeq: 7, endSeq: 5 })).rejects.toThrow()
  await expect(seek({ historyVersion: 'v1', startSeq: -1, endSeq: 2 })).rejects.toThrow()
  // A valid neighbour still answers, so a refusal is per request rather than a stuck ticket.
  expect(await seek({ historyVersion: 'v1', startSeq: 0, endSeq: 2 })).toBeDefined()
})

it('accepts one legal large record on both the cold and the cached path', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('seek-large-single')
  // A multi-byte cwd makes the envelope heavier than its ASCII length suggests, so an
  // estimate that prices strings by character count cannot stand in for the real bytes.
  const cwd = '/' + Array(12).fill('界'.repeat(80)).join('/')
  const canonical: DesktopHistoryWindow = {
    header: { version: 2, id: target.sessionId, createdAt: 1, isSeeded: false, cwd },
    hasMore: false,
    entries: [0].map(seq => ({
      type: 'event' as const,
      event: {
        type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
        data: { id: `message-${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(130000) }] },
      },
    })),
  }
  const calls: Array<{ startSeq: number; endSeq: number } | undefined> = []
  f.pool.setHistoryVersionReader(async (_id, range) => {
    calls.push(range)
    // The private Host refuses a reply past the shared ceiling, exactly as production does,
    // pricing it with this journal's own header and generation.
    const records = range === undefined ? [] : canonical.entries.slice(range.startSeq, range.endSeq)
    if (range !== undefined && !fitsHistoryReply(metadataOf(canonical, range), records)) return undefined
    return {
      version: 'v1', cursor: 0, liveCursor: 0,
      ...(range === undefined ? {} : { window: { ...canonical, entries: records, hasMore: range.startSeq > 0 } }),
    }
  })
  const opened = await checkout(history, target)
  // Cold: the private Host re-reads the range and answers, because the bytes really fit.
  const cold = await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })
  expect(inlineEntries(cold).map(entry => entry.event.seq)).toEqual([0])
  expect(calls).toContainEqual({ startSeq: 0, endSeq: 1 })
  // Warm: the same record is retained and must answer from the cache with the same verdict.
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })
  expect(await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 }))
    .toMatchObject({ startSeq: 0, endSeq: 1 })
})

it('returns both records across the physical Host reply ceiling on cold and retained reads', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('seek-large-pair')
  const cwd = '/' + Array(12).fill('界'.repeat(80)).join('/')
  // The private reader delivers a complete page after reassembling its bounded transport replies.
  const canonical: DesktopHistoryWindow = {
    header: { version: 2, id: target.sessionId, createdAt: 1, isSeeded: false, cwd },
    hasMore: false,
    entries: [0, 1].map(seq => ({
      type: 'event' as const,
      event: {
        type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
        data: { id: `message-${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(seq === 0 ? 130000 : 131601) }] },
      },
    })),
  }
  expect(fitsHistoryReply(metadataOf(canonical, { startSeq: 0, endSeq: 2 }), canonical.entries)).toBe(false)
  const reads: number[] = []
  f.pool.setHistoryVersionReader(async (_id, range) => {
    const records = range === undefined ? [] : canonical.entries.slice(range.startSeq, range.endSeq)
    if (range) reads.push(range.startSeq)
    return {
      version: 'v1', cursor: 1, liveCursor: 1,
      ...(range === undefined ? {} : { window: { ...canonical, entries: records, hasMore: range.startSeq > 0 } }),
    }
  })
  const opened = await checkout(history, target)
  const range = { historyVersion: 'v1', startSeq: 0, endSeq: 2 }
  expect(inlineEntries(await history.request('seek', opened.ticket, range))).toEqual(canonical.entries)
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 1, endSeq: 2 })
  expect(await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })).toBeDefined()
  expect(await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 1, endSeq: 2 })).toBeDefined()
  reads.length = 0
  expect(inlineEntries(await history.request('seek', opened.ticket, range))).toEqual(canonical.entries)
  expect(reads).toEqual([])
})


it('falls back rather than pricing a cached window without the receipt cursors', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('seek-no-live-cursor')
  const canonical = historyFor(target, 'canonical', 4)
  const probes: Array<'no-range' | 'range'> = []
  f.pool.setHistoryVersionReader(async (_id, range) => {
    probes.push(range === undefined ? 'no-range' : 'range')
    // A Host that reports no live cut cannot have its answer priced, so the cached path must
    // leave the window to the ordinary read instead of assuming a cursor of its own.
    if (range === undefined) return { version: 'v1', cursor: 3 }
    return { version: 'v1', cursor: 3, liveCursor: 3, window: {
      ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
    } }
  })
  const opened = await checkout(history, target)
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 2 })
  probes.length = 0
  const window = await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 2 })
  expect(inlineEntries(window).map(entry => entry.event.seq)).toEqual([0, 1])
  expect(probes).toEqual(['no-range', 'range'])
})

it('reads a dense window over one MiB on both the cold and cached paths', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('seek-heap-defence')
  // Two records of ~6000 small objects each: modest JSON (about 130 KB together) but far
  // more estimated heap, because many small objects cost more than their encoding.
  const dense = (seq: number): DesktopHistoryWindow['entries'][number] => ({
    type: 'event',
    event: {
      type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
      data: { id: `message-${seq}`, role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: Array.from({ length: 6_000 }, (_, i) => ({ i })) }] },
    },
  })
  const canonical: DesktopHistoryWindow = {
    header: { version: 2, id: target.sessionId, createdAt: 1, isSeeded: false },
    hasMore: false,
    entries: [dense(0), dense(1)],
  }
  f.pool.setHistoryVersionReader(async (_id, range) => ({
    version: 'v1', cursor: 1, liveCursor: 1,
    ...(range === undefined ? {} : { window: {
      ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
    } }),
  }))
  const opened = await checkout(history, target)
  expect(retainedWeightWithin(canonical, BYTES_PER_MIB)).toBeUndefined()
  const range = { historyVersion: 'v1', startSeq: 0, endSeq: 2 }
  const cold = await history.request('seek', opened.ticket, range)
  expect(inlineEntries(cold)).toHaveLength(2)
  expect(inlineEntries(cold)).toEqual(canonical.entries)
  // Each record is small enough to retain on its own.
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 1, endSeq: 2 })
  expect(await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })).toBeDefined()
  expect(await history.request('seek', opened.ticket, range)).toEqual(cold)
})

it('measures both paths over one canonical shape, so a trailing flag cannot flip the verdict', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('seek-shape-parity')
  // Sized to sit just inside the declared window shape, which carries `hasMore` on both
  // sides. A path that measured a different shape for the same entries would split here.
  const dense = (seq: number): DesktopHistoryWindow['entries'][number] => ({
    type: 'event',
    event: {
      type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
      data: { id: seq === 1 ? `message-${String(seq)}${'z'.repeat(508)}` : `message-${String(seq)}`,
        role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: Array.from({ length: 5_330 }, (_, i) => ({ i })) }] },
    },
  })
  const canonical: DesktopHistoryWindow = {
    // The header is the same one the ticket was opened for: a mismatched id would make the
    // retained window unusable and the warm half of this case would prove nothing.
    header: { version: 2, id: target.sessionId, createdAt: 1, isSeeded: false },
    hasMore: true,
    entries: [dense(0), dense(1)],
  }
  const traces: Array<{ readonly phase: 'no-range' | 'range'; readonly start?: number; readonly end?: number }> = []
  // Retention is setup: its own witnesses are not what this case measures.
  let recording = true
  f.pool.setHistoryVersionReader(async (id, range) => {
    expect(id).toBe(target.sessionId)
    if (recording) traces.push(range === undefined ? { phase: 'no-range' } : { phase: 'range', start: range.startSeq, end: range.endSeq })
    return {
      version: 'v1', cursor: 1, liveCursor: 1,
      ...(range === undefined ? {} : { window: {
        ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
      } }),
    }
  })
  const opened = await checkout(history, target)
  const cold = await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 2 })
  recording = false
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 1 })
  await history.request('retain', opened.ticket, { historyVersion: 'v1', startSeq: 1, endSeq: 2 })
  recording = true
  const warm = await history.request('seek', opened.ticket, { historyVersion: 'v1', startSeq: 0, endSeq: 2 })
  // This window is inside the defence, so both paths answer it with the same entries.
  expect(inlineEntries(cold).map(entry => entry.event.seq)).toEqual([0, 1])
  expect(inlineEntries(warm).map(entry => entry.event.seq)).toEqual([0, 1])
  // The cold answer spent one exact range read; the warm one answered from the cache after a
  // version probe alone, so no record bytes crossed the private channel for it.
  // The checkout opens with its own version probe; the cold seek then reads exactly the
  // requested range, and the warm seek answers after a probe alone.
  expect(traces).toEqual([
    { phase: 'no-range' },
    { phase: 'range', start: 0, end: 2 },
    { phase: 'no-range' },
  ])
  // The declared shape stays inside the defence, so the case cannot pass for a wrong reason.
  expect(retainedWeightWithin({ header: canonical.header, entries: canonical.entries, hasMore: true },
    Number.MAX_SAFE_INTEGER)).toBeLessThanOrEqual(1024 * 1024)
})

it('carries an exact seek from the client class across the real preload to Main', async () => {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const target = address('client-seek')
  const canonical = historyFor(target, 'canonical', 1800)
  const seen: string[] = []
  f.pool.setHistoryVersionReader(async (_id, range) => ({
    version: 'v1', cursor: 1799, liveCursor: 1799,
    ...(range === undefined ? {} : { window: {
      ...canonical, entries: canonical.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
    } }),
  }))
  const checkout = await history.request('open', target, undefined)
  expect(checkout?.paged).toBe(true)
  // The client class builds its own arguments; driving it is the only way to prove they survive
  // the ContextBridge boundary, which serializes every argument before Main sees it.
  const client = new DesktopHistoryClient(
    { request: (command, ...args) => { seen.push(command); return history.request(command, ...args) },
      subscribe: () => () => {} },
    undefined, () => {}, () => {},
  )
  const window = await client.seek(
    { ticket: checkout!.ticket, address: target, scope: undefined, paged: true },
    { historyVersion: 'v1', startSeq: 1600, endSeq: 1602 },
  )
  expect(seen).toEqual(['seek'])
  expect(window?.entries.map(entry => entry.event.seq)).toEqual([1600, 1601])
})

async function largeHistory(remote = false, count = 1) {
  const f = setup()
  const { history } = await f.openProduct(false, OWNER)
  const scope = remote ? { serverId: '1234abcd', cacheRevision: 1, cacheEpoch: 'grant' } : undefined
  const target = address(scope ? `zr~${scope.serverId}~large-window` : 'large-window')
  const client = new DesktopHistoryClient(history, undefined, () => {}, () => {})
  client.authorize(OWNER)
  onTestFinished(() => { client.dispose() })
  if (scope) client.route({ ...scope, routeEpoch: 'current', available: true, historyPageVersion: 4 })
  const text = count === 1 ? '界🌲"\n'.repeat(450_000) : 'z'
  const log = historyFor(target, text, count)
  const cursor = count - 1
  f.pool.setHistoryVersionReader(async (_id, range) => ({
    version: 'v1', cursor, liveCursor: cursor,
    ...(range === undefined ? {} : { window: {
      ...log, entries: log.entries.slice(range.startSeq, range.endSeq), hasMore: range.startSeq > 0,
    } }),
  }))
  f.pool.setRelayPageReader(async (_id, _scope, cut, before) => {
    const start = Math.floor((before - 1) / 256) * 256
    return { header: log.header, cursor: cut, records: log.entries.slice(start, before), hasMore: start > 0, historyVersion: 'v1' }
  })
  const { ticket } = await checkout(history, target, scope)
  const binding = { address: target, ticket, scope, paged: true as const }
  expect(client.available(binding)).toBe(true)
  const range = { historyVersion: 'v1', startSeq: 0, endSeq: count }
  return { ...f, history, client, binding, range, log }
}

function observeReplies(visit: (command: string, answer: unknown) => void | Promise<void>): void {
  const original = ipc.handlers.get(DESKTOP_IPC.historyRequest)!
  ipc.handlers.set(DESKTOP_IPC.historyRequest, async (event, ...args) => {
    const answer = await original(event, ...args)
    await visit(String(args[0]), answer)
    return answer
  })
}

it.each(['seek', 'relaySeek', 'page'] as const)('assembles one oversized event over bounded %s IPC replies', async (operation) => {
  const { client, history, binding, range, log } = await largeHistory(operation === 'relaySeek')
  if (operation === 'page') await history.request('retain', binding.ticket, range)
  const chunks: unknown[] = []
  observeReplies((command, answer) => {
    if (command === operation || command === 'continueRead') chunks.push(answer)
  })
  const read = () => {
    if (operation === 'seek') return client.seek(binding, range)
    if (operation === 'relaySeek') return client.relaySeek(binding, { startSeq: 0, endSeq: 1, throughSeq: 0 })
    return client.page(binding, { beforeSeq: 1, maxMessages: 1, turnWindow: { minTurns: 1, minMessages: 1 } }, 0, 'v1')
  }
  const result = await read()
  expect(chunks.length).toBeGreaterThan(1)
  for (const [index, part] of chunks.entries()) {
    expect(part).toMatchObject({ index, done: index === chunks.length - 1 })
    expect((part as { data: string }).data).toBeTypeOf('string')
    expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(2 * BYTES_PER_MIB)
    expect(retainedWeightWithin(part, 2 * BYTES_PER_MIB)).toBeDefined()
  }
  expect(result?.entries).toHaveLength(1)
  expect(result?.entries).toEqual(log.entries)
  expect(result?.historyVersion).toBe('v1')
})

it('delivers an unaligned remote range larger than four pages to the Renderer', async () => {
  const { client, binding, log } = await largeHistory(true, 1551)
  const result = await client.relayWindow(binding, 250, 1551, 1550, () => true)
  expect(result?.entries).toHaveLength(1301)
  expect(result?.entries).toEqual(log.entries.slice(250))
})

it.each(['cancel', 'release', 'rewind', 'revoke'] as const)(
  'binds the history transfer to one document and ticket until %s', async (action) => {
    const { pool, openProduct, history, binding, range } = await largeHistory()
    const { ticket, address: target } = binding
    const other = await openProduct(true, OWNER)
    const second = await checkout(history, target)
    const result: unknown = await history.request('seek', ticket, range)
    expect(!!result && typeof result === 'object' && 'transferId' in result).toBe(true)
    expect(result).toMatchObject({ index: 0, done: false })
    const { transferId } = result as { transferId: number }
    expect(transferId).toBeTypeOf('number')
    const pull = (bridge: DesktopHistoryBridge, t: number, index: number) =>
      bridge.request('continueRead', t, transferId, index).catch(() => undefined)
    expect(await pull(other.history, ticket, 1)).toBeUndefined()
    expect(await pull(history, second.ticket, 1)).toBeUndefined()
    expect(await pull(history, ticket, 1)).toMatchObject({ transferId, index: 1, done: false })
    if (action === 'cancel') await history.request('cancelRead', ticket, transferId)
    if (action === 'release') await history.request('release', ticket, undefined, false)
    if (action === 'rewind') pool.invalidateHistoryVersion(target.sessionId)
    if (action === 'revoke') await history.request('revoke', target.sessionId, undefined)
    expect(await pull(history, ticket, 2)).toBeUndefined()
  },
)

it('cancels a partial response when the next chunk is out of order', async () => {
  const { client, binding, range } = await largeHistory()
  let damaged = false
  let cancelled = false
  observeReplies((command, answer) => {
    if (command === 'cancelRead') cancelled = true
    if (command === 'continueRead' && answer && typeof answer === 'object') {
      damaged = true
      Reflect.set(answer, 'index', 0)
    }
  })
  const value = await client.seek(binding, range)
  expect(damaged).toBe(true)
  expect(value).toBeUndefined()
  expect(cancelled).toBe(true)
})

it('reuses every prewarmed relay page in a second window when the displayed range exceeds 512 records', async () => {
  const { pool, binding, log, history, openProduct } = await largeHistory(true, 600)
  const reads: [number, string | undefined][] = []
  pool.setRelayPageReader(async (_id, _scope, cursor, before, _signal, version) => {
    reads.push([before, version])
    if (version === 'v1') return { historyVersion: version, notModified: true }
    const start = Math.floor((before - 1) / 256) * 256
    return { cursor, header: log.header, records: log.entries.slice(start, before), historyVersion: 'v1', hasMore: start > 0 }
  })
  const request = { startSeq: 0, endSeq: 600, throughSeq: 599 }
  await history.request('relayWarm', binding.ticket, request)
  expect(reads.map(([before]) => before).sort((a, b) => a - b)).toEqual([256, 512, 600])
  await history.request('release', binding.ticket, undefined, false)
  const next = await openProduct(true, OWNER)
  await next.history.request('route', { ...binding.scope!, routeEpoch: 'other', available: true, historyPageVersion: 4 })
  const { ticket } = await checkout(next.history, binding.address, binding.scope)
  reads.length = 0
  const window = await next.history.request('relaySeek', ticket, request)
  expect(inlineEntries(window)).toEqual(log.entries)
  expect(reads.length).toBeGreaterThan(0)
  expect(reads.every(([, version]) => version === 'v1')).toBe(true)
})

it('cancels a known transfer when its Renderer releases the ticket during a continuation', async () => {
  const { history, binding, client, range } = await largeHistory()
  let continuations = 0
  let transfer: number | undefined
  let cancelled = false
  observeReplies((command, answer) => {
    if (command === 'seek' && answer && typeof answer === 'object' && 'transferId' in answer) {
      transfer = Number(answer.transferId)
    }
    if (command === 'continueRead' && ++continuations === 1) client.release(binding, undefined, false)
    if (command === 'cancelRead') cancelled = true
  })
  const result = await client.seek(binding, range)
  if (transfer === undefined) throw new Error('Missing transfer id on a multi-MiB seek')
  expect(result === undefined).toBe(true)
  await vi.waitFor(() => { expect(cancelled).toBe(true) })
  expect(continuations).toBe(1)
  expect(await history.request('continueRead', binding.ticket, transfer, 2)).toBeUndefined()
})

it.each(['local', 'relay'] as const)('discards an unfinished transfer when replacing the %s reader', async (kind) => {
  const { pool, binding, history, range } = await largeHistory(kind === 'relay')
  const { ticket } = binding
  const first = kind === 'local' ? await history.request('seek', ticket, range)
    : await history.request('relaySeek', ticket, { startSeq: 0, endSeq: 1, throughSeq: 0 })
  if (!first || !('transferId' in first) || first.done) throw new Error('Expected the first fragment of an unfinished read')
  if (kind === 'local') pool.setHistoryVersionReader(async () => undefined)
  else pool.setRelayPageReader(async () => undefined)
  const late = await history.request('continueRead', ticket, first.transferId, 1)
  expect(late === undefined).toBe(true)
})

it('cancels a known transfer on dispose before a pending continuation returns to the Renderer', async () => {
  const { client, history, binding, range } = await largeHistory()
  const waiting = Promise.withResolvers<boolean>()
  const release = Promise.withResolvers<undefined>()
  let transfer: number | undefined
  let cancelled = false
  observeReplies(async (command, answer) => {
    if (command === 'seek' && answer && typeof answer === 'object' && 'transferId' in answer) transfer = Number(answer.transferId)
    if (command === 'continueRead' && !cancelled) {
      waiting.resolve(true)
      await release.promise
    }
    if (command === 'cancelRead') cancelled = true
  })
  const reading = client.seek(binding, range)
  try {
    expect(await Promise.race([waiting.promise, reading.then(() => false)])).toBe(true)
    if (transfer === undefined) throw new Error('Missing transfer id before continuation')
    client.dispose()
    await vi.waitFor(() => { expect(cancelled).toBe(true) })
    const afterDispose = await history.request('continueRead', binding.ticket, transfer, 2)
    expect(afterDispose === undefined).toBe(true)
  } finally {
    release.resolve(undefined)
    await reading
  }
  expect(await reading).toBeUndefined()
})
