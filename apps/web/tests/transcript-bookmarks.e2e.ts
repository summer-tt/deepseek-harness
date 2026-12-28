/** Exercise the assembled shortcuts, Host endpoints, Chat DOM and return navigation together. */
import { chromium, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

async function read(page: Page, marker: string) {
  const text = page.getByText(marker, { exact: false }).last()
  await text.waitFor({ timeout: 12000 })
  await text.evaluate((el) => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  })
}

it.skipIf(webSnapshotMode() === 'record')('sets and visits private transcript bookmarks in an assembled Chat', async () => {
  const fixture = await createChatScrollFixture({ markerPrefix: 'BOOKMARK', title: 'Bookmarks test', turns: 8 })
  const other = await createChatScrollFixture({ markerPrefix: 'DEPARTURE', title: 'Return here', turns: 3 })
  const host = await launchWebScaffold()
  try {
    await seedSession(host, fixture.log, 'bookmarks-assembled')
    await seedSession(host, other.log, 'bookmarks-departure')
    const browser = await chromium.launch()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30000 })
      const search = page.getByRole('button', { name: 'Search sessions' })
      if (await search.getAttribute('aria-expanded') !== 'true') await search.click()
      await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(fixture.markers.user(1))
      await page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem').first().click({ timeout: 12000 })
      await read(page, fixture.markers.assistant(8))
      await page.keyboard.press('m')
      await page.keyboard.press('a')
      const notice = page.locator('[data-bookmark-ui="notice"]')
      await expect.poll(() => notice.allTextContents().then(values => values.join()), { timeout: 5000 }).toContain('Bookmark set')
      await page.keyboard.press('m')
      await page.keyboard.press('Shift+/')
      const manager = page.locator('[data-bookmark-ui="manager"]')
      await manager.waitFor({ timeout: 3000 })
      expect(await manager.innerText()).toContain('a')
      await page.keyboard.press('Escape')
      await manager.waitFor({ state: 'hidden', timeout: 3000 })
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await page.keyboard.press("'")
      await page.keyboard.press('a')
      await expect.poll(() => page.locator(':focus [data-bookmark-letter="a"]').count(), { timeout: 5000 }).toBe(1)
      await page.keyboard.press('d')
      await page.keyboard.press('m')
      await page.keyboard.press('a')
      await expect.poll(() => notice.allTextContents().then(values => values.join())).toContain('Bookmark deleted')
      await read(page, fixture.markers.assistant(8))
      await page.keyboard.press('m')
      await page.keyboard.press('Shift+c')
      await expect.poll(() => notice.allTextContents().then(values => values.join()), { timeout: 5000 }).toContain('Bookmark set C')
      await page.reload({ waitUntil: 'load' })
      if (await search.getAttribute('aria-expanded') !== 'true') await search.click()
      await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(other.markers.user(1))
      await page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem').first().click({ timeout: 12000 })
      await read(page, other.markers.assistant(3))
      await page.keyboard.press("'")
      await page.keyboard.press('Shift+c')
      await expect.poll(() => page.locator(':focus [data-bookmark-letter="C"]').count(), { timeout: 8000 }).toBe(1)
      await page.keyboard.press("'")
      await page.keyboard.press("'")
      await expect.poll(() => page.locator(':focus [data-chat-node-key]').allTextContents().then(values => values.join()),
        { timeout: 8000 }).toContain(other.markers.assistant(3))
    } finally { await browser.close() }
  } finally { await host.close() }
}, 90000)
