import { devices, webkit } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession } from './scaffold.ts'
import { connectFreshWorkspace } from './support.ts'

it('keeps a reading row steady across cold virtual windows during an iPhone drag', async () => {
  const scaffold = await launchWebScaffold({})
  onTestFinished(() => scaffold.close())
  const browser = await webkit.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({
    ...devices['iPhone 13'], locale: 'en-US', viewport: { width: 1280, height: 900 },
  })
  const fixture = await createChatScrollFixture({ markerPrefix: 'IOS', title: 'Cold scroll', turns: 40 })
  await seedSession(scaffold, fixture.log, 'ios-chat-momentum')
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await connectFreshWorkspace(page, scaffold.workspaceCwd, 'ios-chat-momentum')
  await page.getByRole('button', { name: 'Search sessions' }).click()
  await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(fixture.markers.user(40))
  await page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem').click()
  await page.getByText(fixture.markers.assistant(40), { exact: false }).last().waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('[data-chat-windowed]').waitFor()
  const result = await page.locator('[data-conversation-scroll]').evaluate(async (port) => {
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => { resolve() }))
    await document.fonts.ready
    for (let i = 0; i < 6; i++) await frame()
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
    let writes = 0
    Object.defineProperty(port, 'scrollTop', {
      configurable: true, get: () => Number(descriptor.get!.call(port)),
      set: (value: number) => { writes++; descriptor.set!.call(port, value) },
    })
    const topRow = () => {
      const y = port.getBoundingClientRect().top
      return [...port.querySelectorAll<HTMLElement>('[data-chat-flow-key]')].find((row) => {
        const rect = row.getBoundingClientRect()
        return rect.bottom > y && rect.top < y + port.clientHeight && rect.height > 0
      })!
    }
    // Native position steps bypass the instrumented setter. Playwright has no
    // compositor fling on iOS, so hold the gesture across the whole trajectory.
    const first = topRow()
    let drift = 0
    port.dispatchEvent(new Event('touchstart', { bubbles: true }))
    for (let step = 0; step < 48; step++) {
      const row = topRow()
      const y = row.getBoundingClientRect().top
      descriptor.set!.call(port, port.scrollTop - 64)
      await frame()
      await frame()
      drift = Math.max(drift, Math.abs(row.getBoundingClientRect().top - y - 64))
    }
    const activeWrites = writes
    const anchor = topRow()
    const before = anchor.getBoundingClientRect().top
    port.dispatchEvent(new Event('touchend', { bubbles: true }))
    port.dispatchEvent(new Event('scrollend'))
    await frame()
    await frame()
    return { activeWrites, writes, drift, recycled: !first.isConnected, shift: anchor.getBoundingClientRect().top - before }
  })
  expect(result.recycled).toBe(true)
  expect(result.activeWrites).toBe(0)
  expect(result.writes).toBe(1)
  expect(result.drift).toBeLessThanOrEqual(2)
  expect(Math.abs(result.shift)).toBeLessThanOrEqual(2)
  const shrink = await page.locator('[data-conversation-scroll]').evaluate(async (port) => {
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => { resolve() }))
    port.scrollTop = port.scrollHeight - port.clientHeight - 80
    for (let i = 0; i < 8; i++) await frame()
    const y = port.getBoundingClientRect().top
    const rows = [...port.querySelectorAll<HTMLElement>('[data-chat-flow-key]')]
    const above = rows.filter(row => row.getBoundingClientRect().bottom < y && row.getBoundingClientRect().height > 30).slice(-4)
    const visible = rows.find(row => row.getBoundingClientRect().bottom > y && row.getBoundingClientRect().height > 0)!
    const before = visible.getBoundingClientRect().top
    const height = above.reduce((sum, row) => sum + row.getBoundingClientRect().height, 0)
    const room = port.scrollHeight - port.clientHeight - port.scrollTop
    port.dispatchEvent(new Event('touchstart', { bubbles: true }))
    for (const row of above) {
      row.style.height = '10px'
      row.style.overflow = 'hidden'
    }
    await frame()
    await frame()
    const moving = visible.getBoundingClientRect().top - before
    port.dispatchEvent(new Event('touchend', { bubbles: true }))
    port.dispatchEvent(new Event('scrollend'))
    await frame()
    return { room, height, moving, settled: visible.getBoundingClientRect().top - before }
  })
  expect(shrink.height).toBeGreaterThan(shrink.room + 40)
  expect(Math.abs(shrink.moving)).toBeLessThanOrEqual(2)
  expect(Math.abs(shrink.settled)).toBeLessThanOrEqual(2)
})
