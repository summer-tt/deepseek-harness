/** Chromium timing and frame checks for disjoint history in a tool-heavy Web Session. */
import { chromium, type Locator, type Page, type Request } from 'playwright'
import { expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { HISTORY_CACHE_OVERLAY } from './history-cache-fixture.ts'
import { launchWebScaffold, parseSeedFixture, seedSession, watchConsole, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const target = 'history-seek-target'
const other = 'history-seek-other'
const turns = 128
const early = 4
const toolCallsPerTurn = 8
const samples = Number(process.env.DSH_HISTORY_SEEK_SAMPLES ?? 3)
if (!Number.isSafeInteger(samples) || samples < 3) throw new Error('DSH_HISTORY_SEEK_SAMPLES must be an integer of at least 3')
const fixture = await createChatScrollFixture({ markerPrefix: 'SEEK', title: 'Tool-heavy history', turns, toolCallsPerTurn })
const small = await createChatScrollFixture({ markerPrefix: 'OTHER', title: 'Other session', turns: 2 })
const { events } = parseSeedFixture(fixture.log)
const anchor = events.find(event => event.type === 'turn/start' && event.data.turn === early)!.seq
const root = `[data-conversation-session="${target}"] [data-conversation-scroll]`
const prompt = `[data-chat-turn="${early}"][data-chat-flow-kind="user"]`
const latest = `[data-chat-turn="${turns}"][data-chat-group-part="response"]`

type HistoryRequest = {
  address: { sessionId: string }
  beforeSeq?: number
  historyWindowStart?: number
  maxMessages?: number
  maxEvents?: number
  verifiedHistoryWindow?: boolean
  browserHistoryVersion?: boolean
}

function pageRequest(request: Request): HistoryRequest {
  const body = request.postDataJSON() as { payload: { args: { request: HistoryRequest } } }
  return body.payload.args.request
}

/** Inspect response bodies after the landing so reading the payload does not affect the measurement. */
async function pageRead(request: Request) {
  const response = await request.response()
  if (!response?.ok()) throw new Error(`History page failed with ${response?.status() ?? 'no response'}`)
  const { result } = await response.json() as { result: { ok: boolean; value?: { records: { event: SessionEvent }[] } } }
  if (!result.ok || !result.value) throw new Error('History page returned no events page')
  const { records } = result.value
  return { ...pageRequest(request), received: records.length, firstSeq: records[0]?.event.seq, lastSeq: records.at(-1)?.event.seq }
}

async function observeHistory(page: Page) {
  const pages: Request[] = []
  const starts: (number | undefined)[] = []
  const openings: number[] = []
  let hold: Promise<void> | undefined
  page.on('request', (request) => {
    if (!new URL(request.url()).pathname.endsWith('/api/session/page')) return
    if (pageRequest(request).address.sessionId === target) pages.push(request)
  })
  await page.routeWebSocket(url => url.pathname.endsWith('/api/remote.mux'), (socket) => {
    const server = socket.connectToServer()
    const streams = new Map<string, Promise<void> | undefined>()
    socket.onMessage((message) => {
      const frame = JSON.parse(String(message)) as {
        type: string
        endpoint?: string
        streamId: string
        payload?: { args?: { request?: HistoryRequest } }
      }
      const request = frame.payload?.args?.request
      if (frame.type === 'open' && frame.endpoint === 'session/follow' && request?.address.sessionId === target) {
        streams.set(frame.streamId, hold)
        starts.push(request.historyWindowStart)
      }
      server.send(message)
    })
    server.onMessage((message) => {
      const frame = JSON.parse(String(message)) as { streamId: string; value?: { type: string; records: { event: SessionEvent }[] } }
      if (streams.has(frame.streamId) && frame.value?.type === 'snapshot') openings.push(frame.value.records[0]!.event.seq)
      const gate = streams.get(frame.streamId)
      if (gate) void gate.then(() => { socket.send(message) })
      else socket.send(message)
    })
  })
  return { pages, starts, openings, pauseFollow() {
    const gate = Promise.withResolvers<undefined>()
    hold = gate.promise
    return () => { hold = undefined; gate.resolve(undefined) }
  } }
}

/** Time from the actual click. Only count marker text inside the visible scrollport, outside the rail preview. */
async function measure(
  page: Page, button: Locator, atBottom: boolean, history: Awaited<ReturnType<typeof observeHistory>>, restore = false,
) {
  const probe = await button.evaluateHandle((element, { root, prompt, latest, atBottom, user, answer }) => {
    const durations: number[] = []
    const observer = new PerformanceObserver((list) => {
      for (const task of list.getEntries()) durations.push(task.duration)
    })
    const state = { visibleMs: -1, top: 0, wrongFrames: 0, stable: 0, frame: 0 }
    element.addEventListener('click', () => {
      const start = performance.now()
      observer.observe({ type: 'longtask' })
      const sample = () => {
        const host = document.querySelector<HTMLElement>(root)
        const bounds = host?.getBoundingClientRect()
        const visible = (selector: string, marker: string) => {
          if (!host || !bounds) return undefined
          for (const row of host.querySelectorAll<HTMLElement>(selector)) {
            const box = row.getBoundingClientRect()
            if (box.height > 0 && box.bottom > bounds.top && box.top < bounds.bottom && row.textContent?.includes(marker)
              && row.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return box.top - bounds.top
          }
          return undefined
        }
        const first = visible(prompt, user)
        const last = visible(latest, answer)
        const bottom = host && host.scrollHeight - host.clientHeight - host.scrollTop <= 2
        const tail = bottom ? last : undefined
        const offset = atBottom ? tail : first
        if ((atBottom ? first : last) !== undefined) state.wrongFrames++
        if (offset === undefined || Math.abs(offset - state.top) > 1) state.stable = 0
        if (offset !== undefined) {
          if (state.visibleMs < 0) state.visibleMs = performance.now() - start
          state.top = offset
          state.stable++
        }
        state.frame = requestAnimationFrame(sample)
      }
      state.frame = requestAnimationFrame(sample)
    }, { capture: true, once: true })
    return { state, stop() {
      cancelAnimationFrame(state.frame)
      for (const task of observer.takeRecords()) durations.push(task.duration)
      observer.disconnect()
      return { ...state, longTasks: durations.length, longestMs: Math.max(0, ...durations), busyMs: durations.reduce((a, b) => a + b, 0) }
    } }
  }, { root, prompt, latest, atBottom, user: fixture.markers.user(early), answer: fixture.markers.assistant(turns) })
  const count = history.pages.length
  const visits = history.openings.length
  const resume = restore ? history.pauseFollow() : undefined
  try {
    await button.click()
    await page.waitForFunction(probe => probe.state.stable >= 3, probe, { timeout: 30_000 })
    if (resume) {
      await expect.poll(() => history.openings.length, { timeout: 15_000 }).toBe(visits + 1)
      resume()
      await probe.evaluate((probe) => { probe.state.stable = 0 })
      await page.waitForFunction(probe => probe.state.stable >= 5, probe, { timeout: 10_000 })
    }
    const result = await probe.evaluate(probe => probe.stop())
    return { ...result, pages: history.pages.length - count }
  } catch (error) {
    console.error('History landing failed', await probe.evaluate(probe => probe.stop()), history.pages.slice(count).map(pageRequest))
    throw error
  } finally {
    resume?.()
    await probe.dispose()
  }
}

async function runSample() {
  const scaffold = await launchWebScaffold({ extraOverlayPath: HISTORY_CACHE_OVERLAY })
  try {
    await seedSession(scaffold, fixture.log, target)
    await seedSession(scaffold, small.log, other)
    const executablePath = process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH
    const browser = await chromium.launch(executablePath === undefined ? {} : { executablePath })
    try {
      const page = await newEnglishPage(browser, 700)
      const tripwire = watchConsole(page)
      const history = await observeHistory(page)
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const workspace = page.locator('[data-row-key^="workspace:"]').first()
      await workspace.waitFor()
      if (await workspace.getAttribute('aria-expanded') === 'false') await workspace.click()
      const row = (id: string) => page.locator(`[data-row-key="session:${id}"]`)
      const leave = async () => {
        await row(other).click()
        await page.locator(`[data-conversation-session="${other}"]`).getByText(small.markers.user(2), { exact: false }).waitFor()
      }
      await leave()
      const open = await measure(page, row(target), true, history)
      // Seek on the first opening, before a second follow can supply a missing version.
      const rail = page.getByRole('navigation', { name: 'Turn navigation' })
      const scroller = rail.locator('[class*="scroller"]')
      const reveal = async (cold: boolean) => {
        await scroller.hover()
        await page.mouse.wheel(0, -turns * 20)
        const name = cold ? `Load and jump to turn ${early}` : new RegExp(`^(Load and jump|Jump) to turn ${early}$`)
        const button = rail.getByRole('button', { name, exact: true })
        await button.waitFor()
        return button
      }
      const jump = await reveal(true)
      expect(history.openings[0]).toBeGreaterThan(anchor + 256)
      expect(await page.locator(`${root} ${prompt}`).count()).toBe(0)
      const cut = history.pages.length
      const seek = await measure(page, jump, false, history)
      const reads = await Promise.all(history.pages.slice(cut).map(pageRead))
      console.log('History jump', { open, seek, anchor, reads })
      expect.soft(reads).toMatchObject([{
        beforeSeq: anchor + 256, maxEvents: 256, maxMessages: 256, verifiedHistoryWindow: true, browserHistoryVersion: true,
        received: 256, firstSeq: anchor, lastSeq: anchor + 255,
      }])
      await leave()
      const restore = await measure(page, row(target), false, history, true)
      expect.soft(restore.wrongFrames).toBe(0)
      expect.soft(Math.abs(restore.top - seek.top)).toBeLessThanOrEqual(2)
      expect.soft(restore.pages).toBe(0)
      const back = page.getByRole('button', { name: 'Back to bottom', exact: true })
      const bottom = await measure(page, back, true, history)
      await leave()
      const reopen = await measure(page, row(target), true, history, true)
      expect.soft(reopen.wrongFrames).toBe(0)
      expect.soft(reopen.pages).toBe(0)
      await leave()
      const normal = await measure(page, row(target), true, history, true)
      expect.soft(normal.wrongFrames).toBe(0)
      expect.soft(normal.pages).toBe(0)
      const cachedSeek = await measure(page, await reveal(false), false, history)
      expect.soft(cachedSeek.pages).toBe(0)
      expect.soft(Math.abs(cachedSeek.top - seek.top)).toBeLessThanOrEqual(2)
      expect.soft(history.pages.slice(cut + reads.length).map(pageRequest)).toEqual([])
      expect.soft(history.starts.slice(1)).toEqual([history.openings[0], history.openings[0], history.openings[0]])
      expect(tripwire).toEqual({ warnings: [], pageErrors: [] })
      return { open, normal, seek, restore, bottom, reopen, cachedSeek }
    } finally { await browser.close() }
  } finally { await scaffold.close() }
}

it.skipIf(webSnapshotMode() === 'record')('seeks unloaded turns and restores the visible history or tail before follow replies', async () => {
  expect(events.filter(event => event.type === 'tool/call')).toHaveLength(turns * toolCallsPerTurn)
  const results = []
  for (let i = 0; i < samples; i++) {
    const result = await runSample()
    console.log('History sample', i + 1, result)
    results.push(result)
  }
  for (const phase of ['open', 'normal', 'seek', 'restore', 'bottom', 'reopen', 'cachedSeek'] as const) {
    const timings = results.map(result => result[phase].visibleMs).sort((a, b) => a - b)
    const p95Ms = timings[Math.ceil(samples * 0.95) - 1]!
    console.log('History timings', phase, {
      samples, minMs: timings[0], medianMs: timings[Math.floor(samples / 2)], p95Ms, maxMs: timings.at(-1),
      longestMs: Math.max(...results.map(result => result[phase].longestMs)),
    })
    if (phase !== 'open' && phase !== 'seek') expect.soft(p95Ms, `${phase} p95`).toBeLessThanOrEqual(300)
  }
}, samples * 60_000)
