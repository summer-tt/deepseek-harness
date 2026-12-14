/** Chromium switches between two Sessions with the Desktop history bridge installed before boot. */
import { chromium, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, seedSession, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const target = 'desktop-visited'
const other = 'desktop-other'
const version = 'local-visited-v1'
const turns = 12

function transcript(id: string): string {
  const session = Session.create(SessionId(id))
  for (let turn = 1; turn <= turns; turn++) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `${id} prompt ${String(turn)}` }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    session.append('assistant/message', {
      turn, step: 1, stream: [], message: createAssistantMessage({
        content: [{ type: 'text', text: `${id} reply ${String(turn)}. ${'A paragraph of test history. '.repeat(turn)}` }],
        source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return [JSON.stringify({ type: 'session', ...session.header, cwd: '{{cwd}}', delegationDepth: 0 }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)), '',
  ].join('\n')
}

/** Main authorizes each checkout but supplies no records, including on a cache hit. */
async function installBridge(page: Page): Promise<void> {
  await page.addInitScript(({ target, version, turns }) => {
    let ticket = 0
    const targets = new Set<number>()
    const historyCache = {
      subscribe: () => () => {},
      async request(command: string, first?: number | { sessionId?: string }, second?: { historyVersion?: string }) {
        if (command === 'owner' || command === 'renderer') return true
        if (command === 'usage') return {
          revision: ticket, budgetBytes: 200 * 1024 * 1024, sessionBudgetBytes: 20 * 1024 * 1024, usedBytes: 0, entries: [],
        }
        if (command === 'open') {
          const current = ++ticket
          if (typeof first === 'object' && first.sessionId === target) {
            targets.add(current)
            performance.mark('target-open')
            await new Promise((resolve) => { window.addEventListener('release-checkout', resolve, { once: true }) })
          }
          return { ticket: current, paged: true }
        }
        if (typeof first === 'number' && targets.has(first)) {
          if (command === 'retain' && second?.historyVersion === version) performance.mark('target-retained')
          if (command === 'release') performance.mark('target-released')
        }
        return undefined
      },
    }
    Object.defineProperty(window, 'dshDesktop', { value: { protocolVersion: 1, historyCache } })
    document.addEventListener('click', (event) => {
      if (!(event.target instanceof Element) || !event.target.closest(`[data-row-key="session:${target}"]`)) return
      performance.mark('target-click')
      const saved = performance.getEntriesByName('target-position')[0] as PerformanceMark | undefined
      let visible = false
      const sample = () => {
        const chat = document.querySelector<HTMLElement>(`[data-conversation-session="${target}"] [data-conversation-scroll]`)
        if (chat && chat.clientHeight > 0) {
          const bounds = chat.getBoundingClientRect()
          const bubbles = [...chat.querySelectorAll<HTMLElement>('[data-message-bubble]')]
          if (!visible && bubbles.some((bubble) => {
            const row = bubble.getBoundingClientRect()
            return row.bottom > bounds.top && row.top < bounds.bottom && bubble.innerText.includes(target)
          })) {
            visible = true
            performance.mark('target-visible')
          }
          if (visible && bubbles.length === turns && (!saved || Math.abs(chat.scrollTop - Number(saved.detail)) < 1)) {
            performance.mark('target-restored')
            return
          }
        }
        requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    }, true)
  }, { target, version, turns })
}

it.skipIf(webSnapshotMode() === 'record')('shows a visited Desktop Session and restores its position before Main or follow replies', async () => {
  const scaffold = await launchWebScaffold({ deepSeekMissingCredential: true })
  try {
    await seedSession(scaffold, transcript(target), target)
    await seedSession(scaffold, transcript(other), other)
    const executablePath = process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH
    const browser = await chromium.launch(executablePath === undefined ? {} : { executablePath })
    try {
      const page = await newEnglishPage(browser, 600)
      await installBridge(page)
      const checks: boolean[] = []
      let releaseFollow: (() => void) | undefined
      await page.routeWebSocket('**/api/remote.mux', (socket) => {
        const server = socket.connectToServer()
        const sessions = new Set<string>()
        socket.onMessage((message) => {
          const frame = JSON.parse(String(message)) as {
            endpoint?: string
            streamId?: string
            type: string
            payload?: { args?: { request?: {
              address?: { sessionId?: string }
              localHistoryVersion?: true
              verifiedHistoryWindow?: true
            } } }
          }
          const request = frame.payload?.args?.request
          if (frame.type === 'open' && frame.endpoint === 'session/follow' && frame.streamId && request?.address?.sessionId === target) {
            checks.push(request.localHistoryVersion === true && request.verifiedHistoryWindow === true)
            sessions.add(frame.streamId)
          }
          server.send(message)
        })
        const held: (string | Buffer)[] = []
        server.onMessage((message) => {
          const frame = JSON.parse(String(message)) as { streamId?: string; value?: { type: string; historyVersion?: string } }
          if (!frame.streamId || !sessions.has(frame.streamId)) {
            socket.send(message)
            return
          }
          if (frame.value?.type === 'snapshot') {
            // The Web scaffold has no private Desktop peer. Preserve the real records and attest only this synthetic Session.
            frame.value.historyVersion = version
            held.push(JSON.stringify(frame))
            releaseFollow = () => {
              sessions.delete(frame.streamId!)
              for (const item of held.splice(0)) socket.send(item)
              releaseFollow = undefined
            }
          } else if (releaseFollow) held.push(message)
          else socket.send(message)
        })
      })
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const workspace = page.locator('[data-row-key^="workspace:"]').first()
      await workspace.waitFor({ timeout: 15_000 })
      if (await workspace.getAttribute('aria-expanded') === 'false') await workspace.click()
      const row = (id: string) => page.locator(`[data-row-key="session:${id}"]`)
      const chat = page.locator('[data-conversation-scroll]')
      const content = chat.getByText(`${target} prompt 9`, { exact: true })
      const switchAway = async () => {
        await row(other).click()
        await chat.getByText(`${other} prompt 9`, { exact: true }).waitFor()
        expect(await content.count()).toBe(0)
      }
      const measure = async (visit: number, saved?: number) => {
        await row(target).click()
        await page.waitForFunction(n => performance.getEntriesByName('target-open').length === n, visit)
        // Both timings include identical synthetic IPC and network delays. A separate blocked checkout tests ordering.
        const beforeOpen = await page.evaluate(async (n) => {
          await new Promise(resolve => setTimeout(resolve, 500))
          const restored = performance.getEntriesByName('target-restored').length === n
          performance.mark('main-reply')
          window.dispatchEvent(new Event('release-checkout'))
          return restored
        }, visit)
        await expect.poll(() => releaseFollow !== undefined).toBe(true)
        const beforeFollow = await page.evaluate(async (n) => {
          await new Promise(resolve => setTimeout(resolve, 500))
          performance.mark('follow-reply')
          return performance.getEntriesByName('target-restored').length === n
        }, visit)
        releaseFollow?.()
        await content.waitFor()
        await page.waitForFunction(n => performance.getEntriesByName('target-retained').length >= n, visit)
        if (saved !== undefined) await expect.poll(() => chat.evaluate(e => e.scrollTop)).toBeCloseTo(saved, 0)
        await page.waitForFunction(n => performance.getEntriesByName('target-restored').length === n, visit)
        const times = await page.evaluate((n) => {
          const at = (name: string) => performance.getEntriesByName(name)[n - 1]!.startTime
          const sinceClick = (name: string) => Math.round(at(name) - at('target-click'))
          return { visibleMs: sinceClick('target-visible'), restoredMs: sinceClick('target-restored'),
            mainReplyMs: sinceClick('main-reply'), followReplyMs: sinceClick('follow-reply') }
        }, visit)
        return { beforeOpen, beforeFollow, ...times }
      }
      await switchAway()
      const cold = await measure(1)
      await content.evaluate((element) => { element.scrollIntoView({ block: 'center', behavior: 'instant' }) })
      const saved = await chat.evaluate(element => element.scrollTop)
      expect(saved).toBeGreaterThan(0)
      await page.evaluate((top) => { performance.mark('target-position', { detail: top }) }, saved)
      await switchAway()
      await page.waitForFunction(() => performance.getEntriesByName('target-released').length === 1)
      const warm = await measure(2, saved)
      console.info('[desktop-history-l1]', JSON.stringify({ browser: browser.version(), cold, warm, saved }))
      expect(checks).toEqual([true, true])
      expect(cold).toMatchObject({ beforeOpen: false, beforeFollow: false })
      expect(cold.visibleMs).toBeGreaterThanOrEqual(cold.followReplyMs)

      await switchAway()
      await page.waitForFunction(() => performance.getEntriesByName('target-released').length === 2)
      await row(target).click()
      await page.waitForFunction(() => performance.getEntriesByName('target-open').length === 3)
      try {
        await expect.poll(() => content.isVisible(), { timeout: 5_000 }).toBe(true)
        await expect.poll(() => chat.evaluate(e => e.scrollTop)).toBeCloseTo(saved, 0)
        expect(await chat.locator('[data-message-bubble]').count()).toBe(turns)
        expect(checks).toHaveLength(2)
      } finally {
        await page.evaluate(() => window.dispatchEvent(new Event('release-checkout')))
      }
      await expect.poll(() => releaseFollow !== undefined).toBe(true)
      releaseFollow?.()
      await page.waitForFunction(() => performance.getEntriesByName('target-retained').length >= 3)
      expect(checks).toEqual([true, true, true])
      expect(await chat.evaluate(e => e.scrollTop)).toBeCloseTo(saved, 0)
    } finally { await browser.close() }
  } finally { await scaffold.close() }
}, 60_000)
