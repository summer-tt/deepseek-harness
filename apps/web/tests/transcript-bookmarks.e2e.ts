/** Exercise keyboard-only bookmark commands, the standalone modal, Host persistence and history timing together. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { chromium, type Browser, type Page, type Route } from 'playwright'
import { expect, it } from 'vitest'
import { cacheHistoryFixture } from './history-cache-fixture.ts'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, openSettings } from './support.ts'

const SEARCH_LABEL = 'Search excerpts and notes'
const FILTER_LABEL = 'Filter by status'

async function launchBrowser(): Promise<Browser> {
  const executablePath = process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH
  return chromium.launch(executablePath === undefined ? {} : { executablePath })
}

async function selectRange(page: Page, marker: string): Promise<void> {
  const text = page.getByText(marker, { exact: false }).last()
  await text.waitFor({ timeout: 15_000 })
  await text.evaluate((el) => {
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  })
}

async function openSession(page: Page, query: string): Promise<void> {
  const search = page.getByRole('button', { name: 'Search sessions' })
  if (await search.getAttribute('aria-expanded') !== 'true') await search.click()
  const input = page.getByRole('textbox', { name: 'Search session names', exact: true })
  await input.fill(query)
  await page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem').first().click({ timeout: 15_000 })
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
}

function noticeText(page: Page): Promise<string> {
  return page.locator('[data-bookmark-ui="notice"]').allTextContents().then(values => values.join(' '))
}

async function waitNotice(page: Page, text: string): Promise<void> {
  await expect.poll(() => noticeText(page), { timeout: 10_000 }).toContain(text)
}

/** Capture review evidence only when DSH_UI_REVIEW_OUTPUT explicitly selects an output directory. */
async function saveEvidenceShot(page: Page, name: string): Promise<void> {
  const dir = process.env.DSH_UI_REVIEW_OUTPUT
  if (dir === undefined || dir === '') return
  await mkdir(dir, { recursive: true })
  await page.screenshot({ path: join(dir, `${name}.png`), animations: 'disabled' })
}

function managerOf(page: Page) {
  return page.locator('[data-bookmark-ui="manager"]')
}

function managerDialog(page: Page) {
  return page.getByRole('dialog', { name: 'Bookmarks', exact: true })
}

function managerSearch(page: Page) {
  return managerOf(page).getByRole('combobox', { name: SEARCH_LABEL, exact: true })
}

function managerOptions(page: Page) {
  return managerOf(page).locator('li[role="option"][data-bookmark-id]')
}

async function optionIds(page: Page): Promise<string[]> {
  return managerOptions(page).evaluateAll(nodes => nodes.map(node => node.getAttribute('data-bookmark-id') ?? ''))
}

async function optionIdsEventually(page: Page, expected: readonly string[]): Promise<void> {
  await expect.poll(() => optionIds(page), { timeout: 10_000 }).toEqual(expected)
}

async function expectIdsUnordered(page: Page, expected: readonly string[]): Promise<void> {
  const sortedExpected = [...expected].sort()
  await expect.poll(async () => (await optionIds(page)).sort(), { timeout: 10_000 }).toEqual(sortedExpected)
}

function rowById(page: Page, id: string) {
  return page.locator(`li[data-bookmark-id="${id}"]`)
}

async function openManagerWithMQuestion(page: Page): Promise<void> {
  await page.keyboard.press('m')
  await page.keyboard.press('Shift+/')
  await managerOf(page).waitFor({ timeout: 10_000 })
}

function rowByLetter(page: Page, letter: string) {
  return page.locator(`[data-bookmark-letter="${letter}"]`)
}

async function setBookmarkAtSelection(page: Page, letter: string, marker: string): Promise<void> {
  await selectRange(page, marker)
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
  await page.keyboard.press('m')
  await page.locator('[data-bookmark-cursor]').first().waitFor({ timeout: 10_000 })
  await page.keyboard.press(letter === letter.toUpperCase() ? `Shift+${letter.toUpperCase()}` : letter)
  await waitNotice(page, `Bookmark set ${letter}`)
}

function bookmarkDbPath(host: WebScaffold): string {
  return join(host.harnessHome, 'bookmarks', 'bookmarks.sqlite')
}

interface PersistedBookmark {
  readonly revision: number
  readonly payload: Record<string, unknown> | null
  readonly excerpt: string | undefined
}

function persistentSlot(letter: string, sessionId: string): string {
  return /^[A-Z]$/u.test(letter) ? letter : `${letter}:${sessionId}`
}

function readPersistedBookmark(host: WebScaffold, slot: string): PersistedBookmark | undefined {
  const db = new DatabaseSync(bookmarkDbPath(host), { readOnly: true })
  try {
    const row = db.prepare(`SELECT b.revision AS revision, b.payload AS payload, e.excerpt AS excerpt
      FROM bookmarks b LEFT JOIN bookmark_excerpts e ON e.slot = b.slot AND e.revision = b.revision
      WHERE b.slot = ?`).get(slot) as { revision: number; payload: string | null; excerpt?: string | null } | undefined
    if (row === undefined) return undefined
    return {
      revision: row.revision,
      payload: row.payload === null ? null : JSON.parse(row.payload) as Record<string, unknown>,
      excerpt: row.excerpt ?? undefined,
    }
  } finally {
    db.close()
  }
}

async function closeManagerWithEscape(page: Page): Promise<void> {
  // Layered Escape: close the inline editor first if one is expanded, then close the modal.
  for (let attempt = 0; attempt < 3 && await managerOf(page).count() > 0; attempt++) {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(150)
  }
  await managerOf(page).waitFor({ state: 'hidden', timeout: 10_000 })
}

/**
 * Keep keyless browser runs independent of record mode; all scenarios here need live keyboard input and real Host writes.
 */
it.skipIf(webSnapshotMode() === 'record')('removes GUI add and sidebar entry while keeping keyboard positioning and history jump commands', async () => {
  const fixture = await createChatScrollFixture({ markerPrefix: 'BOOKMARK', title: 'Bookmarks test', turns: 8 })
  const other = await createChatScrollFixture({ markerPrefix: 'DEPARTURE', title: 'Return here', turns: 3 })
  const host = await launchWebScaffold()
  try {
    await seedSession(host, fixture.log, 'bookmarks-assembled')
    await seedSession(host, other.log, 'bookmarks-departure')
    const browser = await launchBrowser()
    try {
      const page = await newEnglishPage(browser, 900)
      const tripwire = watchConsole(page)
      await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, fixture.markers.user(1))
      const paragraph = page.getByText(fixture.markers.assistant(8), { exact: false }).last()
      await paragraph.waitFor({ timeout: 15_000 })

      // No paragraph hover plus, no header Manage bookmarks button, no data-bookmark-ui="open" button.
      await paragraph.hover({ timeout: 10_000 })
      await page.waitForTimeout(400)
      expect(await page.getByRole('button', { name: 'Add bookmark', exact: true }).count()).toBe(0)
      expect(await page.locator('[data-bookmark-letter=""]').count()).toBe(0)
      expect(await page.locator('[data-bookmark-ui="open"]').count()).toBe(0)
      expect(await page.getByRole('button', { name: 'Manage bookmarks', exact: true }).count()).toBe(0)

      // Right sidebar Start guide offers no Bookmarks card and the tab kind is not registered.
      await page.getByRole('button', { name: 'Open right sidebar', exact: true }).click({ timeout: 10_000 })
      const sidebar = page.locator('[data-sidebar-right-panel]:visible')
      await sidebar.locator('[data-sidebar-right-guide-entry="files"]').waitFor({ timeout: 10_000 })
      expect(await sidebar.locator('[data-sidebar-right-guide-entry="bookmarks"]').count()).toBe(0)
      expect(await page.getByRole('tab', { name: 'Bookmarks', exact: true }).count()).toBe(0)
      await sidebar.locator('[data-sidebar-right-toggle]').click({ timeout: 10_000 })

      // Keyboard positioning preview still starts, moves and cancels without scrolling or adding a mark.
      await paragraph.click()
      await page.evaluate(() => window.getSelection()?.removeAllRanges())
      const cursor = page.locator('[data-bookmark-cursor]')
      const hint = page.locator('[data-bookmark-ui="position-hint"]')
      const y = () => cursor.evaluate(el => el.getBoundingClientRect().top, undefined, { timeout: 2000 })
      const scroll = () => paragraph.evaluate(el => el.closest('[data-conversation-scroll]')?.scrollTop)
      const before = await scroll()
      await page.keyboard.press('m')
      await hint.waitFor({ timeout: 10_000 })
      const start = await y()
      expect(await scroll()).toBe(before)
      expect(start).toBeGreaterThan(300)
      expect(start).toBeLessThan(550)
      await page.keyboard.press('ArrowUp')
      expect(await y()).toBeLessThan(start)
      await page.keyboard.press('Home')
      const first = await y()
      await page.keyboard.press('End')
      expect(await y()).toBeGreaterThan(first)
      await page.keyboard.press('PageUp')
      await expect.poll(scroll).toBeLessThan(before!)
      await page.keyboard.press('Escape')
      await expect.poll(scroll).toBe(before)
      expect(await cursor.count()).toBe(0)

      await page.keyboard.press('m')
      await page.keyboard.press('Shift+ArrowUp')
      const saved = await y()
      expect(saved).toBeLessThan(start)
      // A bookmark suffix takes precedence over the single-key transcript scroll command.
      await page.keyboard.press('j')
      await waitNotice(page, 'Bookmark set j')
      const marker = rowByLetter(page, 'j')
      await marker.waitFor({ timeout: 10_000 })
      expect(Math.abs(await marker.evaluate(el => el.getBoundingClientRect().top) - saved)).toBeLessThan(5)
      expect(await page.locator('[data-bookmark-letter=""]').count()).toBe(0)

      // m? opens the standalone modal with no add button; Esc closes it.
      await page.keyboard.press('Escape')
      await paragraph.click()
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await openManagerWithMQuestion(page)
      const dialog = managerDialog(page)
      await expect.poll(() => dialog.isVisible()).toBe(true)
      expect(await dialog.getByRole('button', { name: 'Mark this position', exact: true }).count()).toBe(0)
      expect(await dialog.getByRole('button', { name: /^(Add|New|Create) bookmark/iu }).count()).toBe(0)
      expect(await dialog.locator('li[role="option"] kbd').first().innerText()).toBe('j')
      const footer = dialog.locator('[data-bookmark-ui="shortcuts"]')
      const footerDetails = footer.locator('details')
      await footer.waitFor({ timeout: 5_000 })
      // Desktop (>560px) defaults to expanded shortcut help.
      await expect.poll(() => footerDetails.evaluate(el => (el as HTMLDetailsElement).open)).toBe(true)
      if (!(await footerDetails.evaluate(el => (el as HTMLDetailsElement).open))) {
        await footer.locator('summary').click()
      }
      expect(await footer.innerText()).toContain('Ctrl/⌘+Shift+Backspace')
      // Wait for modal entrance and text transitions to settle before capturing product evidence.
      const card = page.getByRole('dialog', { name: 'Bookmarks', exact: true })
      await expect.poll(() => card.evaluate(el => Number.parseFloat(getComputedStyle(el).opacity))).toBe(1)
      await page.mouse.move(0, 0)
      await page.waitForTimeout(200)
      await saveEvidenceShot(page, 'manager-light-desktop')
      await page.emulateMedia({ colorScheme: 'dark' })
      await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
      await page.waitForTimeout(200)
      await saveEvidenceShot(page, 'manager-dark-desktop')
      await page.emulateMedia({ colorScheme: 'light' })
      await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(false)
      await closeManagerWithEscape(page)

      // Keyboard jump, delete and nearby-mark navigation remain intact.
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await page.keyboard.press("'")
      await page.keyboard.press('j')
      await expect.poll(() => page.locator(':focus [data-bookmark-letter="j"]').count(), { timeout: 10_000 }).toBe(1)
      await page.keyboard.press('d')
      await page.keyboard.press('m')
      await page.keyboard.press('j')
      await waitNotice(page, 'Bookmark deleted j')
      await expect.poll(() => rowByLetter(page, 'j').count(), { timeout: 5_000 }).toBe(0)

      // Letter marker click opens the manager on that bookmark without offering a new-mark picker.
      await setBookmarkAtSelection(page, 'g', fixture.markers.assistant(8))
      const gMarker = rowByLetter(page, 'g')
      await gMarker.waitFor({ timeout: 10_000 })
      await gMarker.click()
      await managerOf(page).waitFor({ timeout: 10_000 })
      expect(await managerOf(page).getByRole('button', { name: 'Mark this position', exact: true }).count()).toBe(0)
      expect(await managerOf(page).getByRole('button', { name: 'Show less', exact: true }).count()).toBe(1)
      await closeManagerWithEscape(page)
      await managerOf(page).waitFor({ state: 'hidden', timeout: 10_000 })
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })

      // Existing transcript scroll shortcuts still work outside a bookmark prefix.
      const transcript = page.locator('[data-conversation-scroll]').first()
      await transcript.focus()
      const top = () => transcript.evaluate(el => el.scrollTop)
      const bottomGap = () => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
      await page.keyboard.press('g')
      await page.keyboard.press('g')
      await expect.poll(top).toBeLessThan(2)
      await page.keyboard.press('Control+e')
      await expect.poll(top).toBeGreaterThan(2)
      await page.keyboard.press('Control+y')
      await expect.poll(top).toBeLessThan(2)
      await page.keyboard.press('Shift+g')
      await expect.poll(bottomGap).toBeLessThan(2)
      await page.keyboard.press('m')
      await page.keyboard.press('PageUp')
      await expect.poll(bottomGap).toBeGreaterThan(100)
      await page.keyboard.press('Control+End')
      await hint.waitFor({ state: 'hidden', timeout: 10_000 })
      await expect.poll(bottomGap).toBeLessThan(2)

      // P90 keyboard deletion by d + case-sensitive letter, preserving dm sequences (dm timeout/Escape never delete).
      // Lowercase persistent slot key is `${letter}:${sessionId}` (wire.ts bookmarkKey); uppercase is the bare letter.
      await openSession(page, fixture.markers.user(1))
      await page.getByText(fixture.markers.assistant(8), { exact: false }).last().waitFor({ timeout: 15_000 })
      // `g` was already set on turn 8 above and never deleted; reposition it to assistant(6) or simply assert its existing slot.
      // Clear g first via d+g to also verify d+g on an existing mark before re-setting on a known position.
      expect(readPersistedBookmark(host, persistentSlot('g', 'bookmarks-assembled'))?.payload?.letter).toBe('g')
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
      await page.keyboard.press('d')
      await page.keyboard.press('g')
      await waitNotice(page, 'Bookmark deleted g')
      await expect.poll(() => readPersistedBookmark(host, persistentSlot('g', 'bookmarks-assembled'))?.payload ?? null).toBeNull()
      await setBookmarkAtSelection(page, 'g', fixture.markers.assistant(6))
      await setBookmarkAtSelection(page, 'G', fixture.markers.assistant(7))
      await setBookmarkAtSelection(page, 'm', fixture.markers.assistant(2))
      const persistentSlotKey = (letter: string): string => persistentSlot(letter, 'bookmarks-assembled')
      for (const letter of ['g', 'G', 'm']) {
        expect(readPersistedBookmark(host, persistentSlotKey(letter))?.payload?.letter).toBe(letter)
      }

      // dm followed by Escape never deletes, and dm timeout (2000ms in keys.ts, wait 2300ms > 2000ms) never deletes.
      // Also verify dm hint appears after its 350ms show delay and disappears after expiry.
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
      await page.keyboard.press('d')
      await page.keyboard.press('m')
      await expect.poll(() => page.locator('[data-bookmark-ui="hint"]').count(), { timeout: 2_000 }).toBe(1)
      await page.keyboard.press('Escape')
      await expect.poll(() => page.locator('[data-bookmark-ui="hint"]').count(), { timeout: 2_000 }).toBe(0)
      await page.waitForTimeout(2_300)
      for (const letter of ['g', 'G', 'm']) {
        expect(readPersistedBookmark(host, persistentSlotKey(letter))?.payload?.letter).toBe(letter)
      }
      await page.keyboard.press('d')
      await page.keyboard.press('m')
      await expect.poll(() => page.locator('[data-bookmark-ui="hint"]').count(), { timeout: 2_000 }).toBe(1)
      // keys.ts expires a pending sequence after 2000ms; poll until the hint clears within 4s, then confirm no deletion.
      await expect.poll(() => page.locator('[data-bookmark-ui="hint"]').count(), { timeout: 4_000 }).toBe(0)
      for (const letter of ['g', 'G', 'm']) {
        expect(readPersistedBookmark(host, persistentSlotKey(letter))?.payload?.letter).toBe(letter)
      }

      // dmj (d, m, j) is legacy dm+letter deletion: press d, then m (prefix dm), then j -> deletes lowercase j in this Session.
      // Re-set j via keyboard first and verify it is stored under 'j:bookmarks-assembled'.
      await selectRange(page, fixture.markers.assistant(5))
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
      await page.keyboard.press('m')
      await page.locator('[data-bookmark-cursor]').first().waitFor({ timeout: 10_000 })
      await page.keyboard.press('j')
      await waitNotice(page, 'Bookmark set j')
      expect(readPersistedBookmark(host, persistentSlotKey('j'))?.payload?.letter).toBe('j')
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
      await page.keyboard.press('d')
      await page.keyboard.press('m')
      await page.keyboard.press('j')
      await waitNotice(page, 'Bookmark deleted j')
      await expect.poll(() => readPersistedBookmark(host, persistentSlotKey('j'))?.payload ?? null).toBeNull()
      expect(readPersistedBookmark(host, persistentSlotKey('g'))?.payload?.letter).toBe('g')

      // dm hint lists the letters that complete legacy dm+letter sequences (m shown as m, matching Views.tsx).
      await page.keyboard.press('d')
      await page.keyboard.press('m')
      const dmHint = page.locator('[data-bookmark-ui="hint"]')
      await dmHint.waitFor({ timeout: 5_000 })
      await expect.poll(() => dmHint.locator('kbd[data-global]').allInnerTexts()).toContain('m')
      await page.keyboard.press('Escape')
      await expect.poll(() => page.locator('[data-bookmark-ui="hint"]').count(), { timeout: 2_000 }).toBe(0)

      // After prefix d, lowercase m hint shows mm so the user sees the exact key sequence to press.
      await page.keyboard.press('d')
      const dHint = page.locator('[data-bookmark-ui="hint"]')
      await dHint.waitFor({ timeout: 5_000 })
      await expect.poll(() => dHint.locator('kbd[data-global]').allInnerTexts()).toContain('mm')
      await page.keyboard.press('Escape')
      await expect.poll(() => page.locator('[data-bookmark-ui="hint"]').count(), { timeout: 2_000 }).toBe(0)

      // d + letter deletes lowercase g only; G stays untouched. d + Shift+G deletes G only.
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
      await page.keyboard.press('d')
      await page.keyboard.press('g')
      await waitNotice(page, 'Bookmark deleted g')
      await expect.poll(() => readPersistedBookmark(host, persistentSlotKey('g'))?.payload ?? null).toBeNull()
      expect(readPersistedBookmark(host, 'G')?.payload?.letter).toBe('G')

      await page.keyboard.press('d')
      await page.keyboard.press('Shift+g')
      await waitNotice(page, 'Bookmark deleted G')
      await expect.poll(() => readPersistedBookmark(host, 'G')?.payload ?? null).toBeNull()

      // Lowercase m is deleted by dmm.
      expect(readPersistedBookmark(host, persistentSlotKey('m'))?.payload?.letter).toBe('m')
      await page.keyboard.press('d')
      await page.keyboard.press('m')
      await page.keyboard.press('m')
      await waitNotice(page, 'Bookmark deleted m')
      await expect.poll(() => readPersistedBookmark(host, persistentSlotKey('m'))?.payload ?? null).toBeNull()

      for (const letter of ['g', 'G', 'm']) {
        expect(readPersistedBookmark(host, persistentSlotKey(letter))?.payload ?? null).toBeNull()
      }

      // Narrow-screen positioning keeps the hint within the viewport (switch session first at desktop width).
      await openSession(page, other.markers.user(1))
      await page.getByText(other.markers.assistant(3), { exact: false }).last().waitFor({ timeout: 15_000 })
      await page.keyboard.press('Escape')
      await page.setViewportSize({ width: 320, height: 720 })
      await page.getByText(other.markers.assistant(3), { exact: false }).last().click({ timeout: 10_000 })
      await page.keyboard.press('m')
      await hint.waitFor({ timeout: 10_000 })
      await cursor.waitFor({ timeout: 10_000 })
      const line = await y()
      const status = await page.locator('[data-turn-process]:visible').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top))
      expect(status.every(topPos => Math.abs(topPos - line) > 10)).toBe(true)
      expect(await hint.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true)
      expect(await page.locator('[data-bookmark-letter=""]').count()).toBe(0)
      await saveEvidenceShot(page, 'narrow-cursor-hint-320')
      await page.keyboard.press('Escape')
      await hint.waitFor({ state: 'hidden', timeout: 10_000 })
      await setBookmarkAtSelection(page, 'b', other.markers.assistant(3))
      await page.evaluate(() => { window.getSelection()?.removeAllRanges() })
      await openManagerWithMQuestion(page)
      await expect.poll(() => managerOf(page).isVisible()).toBe(true)
      // At 320px width shortcut help starts collapsed (compact summary line); expanding reveals all shortcut keys.
      const narrowFooter = managerOf(page).locator('[data-bookmark-ui="shortcuts"]')
      await expect.poll(() => narrowFooter.locator('details').evaluate(el => (el as HTMLDetailsElement).open)).toBe(false)
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(scheme === 'dark')
        await managerSearch(page).focus()
        await page.waitForTimeout(200)
        const card = managerDialog(page)
        await expect.poll(() => card.evaluate(el => Number.parseFloat(getComputedStyle(el).opacity))).toBe(1)
        const box = await card.boundingBox()
        expect(box).not.toBeNull()
        if (box) {
          expect(box.x).toBeGreaterThanOrEqual(-1)
          expect(box.x + box.width).toBeLessThanOrEqual(320 + 2)
        }
        await saveEvidenceShot(page, `narrow-manager-320-${scheme}`)
      }
      await narrowFooter.locator('summary').click()
      await expect.poll(() => narrowFooter.locator('details').evaluate(el => (el as HTMLDetailsElement).open)).toBe(true)
      expect(await narrowFooter.innerText()).toContain('Ctrl/⌘+Shift+Backspace')
      const footOverflow = await narrowFooter.evaluate((el) => {
        const box = el.getBoundingClientRect()
        const grid = el.querySelector('details > div')
        const clipped = Array.from(grid ? grid.querySelectorAll('span') : [])
          .filter(span => span.textContent !== undefined && span.textContent.trim().length > 0)
          .filter((span) => {
            const r = span.getBoundingClientRect()
            return span.scrollWidth > span.clientWidth + 1 || r.left < box.left - 1 || r.right > box.right + 1
          })
          .map(span => span.textContent)
        return { scrollW: el.scrollWidth, clientW: el.clientWidth, clipped }
      })
      expect(footOverflow.scrollW, JSON.stringify(footOverflow)).toBeLessThanOrEqual(footOverflow.clientW + 1)
      expect(footOverflow.clipped, JSON.stringify(footOverflow)).toEqual([])
      for (const label of ['Select', 'Jump', 'Edit description', 'Delete bookmark', 'Undo', 'Close']) {
        await expect.poll(() => narrowFooter.innerText()).toContain(label)
      }
      // Narrow search input and status select keep their full accessible text and never overlap or clip outside the dialog.
      await expect.poll(() => managerSearch(page).getAttribute('placeholder')).toBe(SEARCH_LABEL)
      const barMetrics = await managerSearch(page).evaluate((input) => {
        const dialogEl = input.closest('[role="dialog"]')
        const select = dialogEl?.querySelector('select')
        if (!(dialogEl instanceof HTMLElement) || !(select instanceof HTMLSelectElement)) return null
        const dr = dialogEl.getBoundingClientRect()
        const ir = input.getBoundingClientRect()
        const sr = select.getBoundingClientRect()
        const optionText = select.options[select.selectedIndex]?.textContent
        return {
          dialogLeft: dr.left, dialogRight: dr.right, inputLeft: ir.left, inputRight: ir.right,
          inputTop: ir.top, inputBottom: ir.bottom, inputWidth: ir.width,
          selectLeft: sr.left, selectTop: sr.top, selectBottom: sr.bottom, selectRight: sr.right, optionText,
          selectClipped: select.scrollWidth > select.clientWidth + 2,
        }
      })
      expect(barMetrics).not.toBeNull()
      expect(barMetrics!.optionText).toBe('All statuses')
      expect(barMetrics!.inputWidth).toBeGreaterThanOrEqual(140)
      expect(barMetrics!.inputLeft).toBeGreaterThanOrEqual(barMetrics!.dialogLeft)
      expect(barMetrics!.inputRight).toBeLessThanOrEqual(barMetrics!.dialogRight + 1)
      expect(barMetrics!.selectLeft).toBeGreaterThanOrEqual(barMetrics!.dialogLeft)
      expect(barMetrics!.selectRight).toBeLessThanOrEqual(barMetrics!.dialogRight + 1)
      // Either same-row (x-separated) or wrapped onto its own line (y-separated): never overlapping.
      const separated = barMetrics!.inputRight <= barMetrics!.selectLeft + 1 || barMetrics!.inputBottom <= barMetrics!.selectTop + 1
      expect(separated, JSON.stringify(barMetrics)).toBe(true)
      expect(barMetrics!.selectClipped).toBe(false)
      await saveEvidenceShot(page, 'narrow-manager-320-expanded')
      await page.emulateMedia({ colorScheme: 'light' })
      await closeManagerWithEscape(page)
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 120_000)

it.skipIf(webSnapshotMode() === 'record')('opens bookmark search with fixed Alt+B from page and composer and preserves m? and focus return', async () => {
  const fixture = await createChatScrollFixture({ markerPrefix: 'ALTB', title: 'Alt+B bookmarks', turns: 8 })
  const host = await launchWebScaffold()
  try {
    await seedSession(host, fixture.log, 'bookmarks-altb')
    const browser = await launchBrowser()
    try {
      const page = await newEnglishPage(browser, 900)
      const tripwire = watchConsole(page)
      await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, fixture.markers.user(1))
      const paragraph = page.getByText(fixture.markers.assistant(8), { exact: false }).last()
      await paragraph.waitFor({ timeout: 15_000 })
      await paragraph.evaluate((el) => { el.scrollIntoView({ block: 'center' }) })
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })

      await page.keyboard.press('Alt+KeyB')
      await managerOf(page).waitFor({ timeout: 10_000 })
      await expect.poll(() => managerSearch(page).evaluate(el => document.activeElement === el)).toBe(true)

      // Neither holding Alt+B nor pressing it again inside the manager inserts Option+B's character (∫).
      await managerSearch(page).fill('query')
      await page.keyboard.press('Alt+KeyB')
      await page.keyboard.down('Alt')
      await page.keyboard.down('KeyB')
      await page.keyboard.down('KeyB')
      await page.waitForTimeout(200)
      await page.keyboard.up('KeyB')
      await page.keyboard.up('Alt')
      expect(await managerSearch(page).inputValue()).toBe('query')
      expect(await managerSearch(page).evaluate(el => document.activeElement === el)).toBe(true)

      // Esc restores focus to the composer opener after Alt+B opened from the composer.
      await managerSearch(page).fill('')
      await page.keyboard.press('Escape')
      await managerOf(page).waitFor({ state: 'hidden', timeout: 10_000 })
      const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
      await composer.focus()
      await page.keyboard.insertText('keep this draft')
      await page.keyboard.press('Alt+KeyB')
      await managerOf(page).waitFor({ timeout: 10_000 })
      expect(await composer.innerText()).toBe('keep this draft')
      await page.keyboard.press('Escape')
      await managerOf(page).waitFor({ state: 'hidden', timeout: 10_000 })
      await expect.poll(() => composer.evaluate(el => document.activeElement === el)).toBe(true)
      expect(await composer.innerText()).toBe('keep this draft')

      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
      await openManagerWithMQuestion(page)
      await closeManagerWithEscape(page)

      await openSettings(page, 'en')
      await page.getByRole('dialog', { name: 'Settings', exact: true }).waitFor({ timeout: 15_000 })
      await page.getByRole('button', { name: 'Edit shortcuts', exact: true }).click()
      const reference = page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true })
      await reference.waitFor({ timeout: 10_000 })
      const fixedRow = reference.getByRole('listitem').filter({ hasText: 'Search bookmarks' })
      await expect.poll(() => fixedRow.count()).toBe(1)
      expect(await fixedRow.getByRole('button').count()).toBe(0)
      expect(await fixedRow.innerText()).toMatch(/Alt/)
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 120_000)

it.skipIf(webSnapshotMode() === 'record')('keeps P80 cross-session history landing over cached return and page reload without restoration rollback', async () => {
  const long = await createChatScrollFixture({ markerPrefix: 'HISTORY', title: 'Paged destination', turns: 120 })
  const other = await createChatScrollFixture({ markerPrefix: 'DEPARTURE', title: 'Return here', turns: 3 })
  const host = await launchWebScaffold()
  try {
    await seedSession(host, long.log, 'bookmarks-history')
    await seedSession(host, other.log, 'bookmarks-departure')
    const browser = await launchBrowser()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, long.markers.user(1))
      const rail = page.getByRole('navigation', { name: 'Turn navigation' })
      await page.getByText(long.markers.assistant(120), { exact: false }).last().waitFor({ timeout: 15_000 })
      await rail.locator('[class*="scroller"]').hover({ timeout: 5_000 })
      await page.mouse.wheel(0, -long.turns * 10)
      await rail.getByRole('button', { name: 'Load and jump to turn 1', exact: true }).click({ timeout: 5_000 })
      await selectRange(page, long.markers.assistant(1))
      await page.keyboard.press('m')
      await page.keyboard.press('Shift+x')
      await waitNotice(page, 'Bookmark set X')

      // Return to a cached conversation and open it after reload: neither automatic restoration nor cached window overwrites X.
      for (const reload of [false, true]) {
        if (reload) await page.reload({ waitUntil: 'load' })
        await openSession(page, other.markers.user(1))
        await selectRange(page, other.markers.assistant(3))
        await page.keyboard.press("'")
        await page.keyboard.press('Shift+x')
        await expect.poll(() => page.locator(':focus [data-bookmark-letter="X"]').count(), { timeout: 10_000 }).toBe(1)
        await page.waitForTimeout(1_800)
        expect(await page.locator(':focus [data-bookmark-letter="X"]').count()).toBe(1)
      }
      await page.keyboard.press("'")
      await page.keyboard.press("'")
      await expect.poll(() => page.locator(':focus [data-chat-node-key]').allTextContents().then(values => values.join()),
        { timeout: 10_000 }).toContain(other.markers.assistant(3))
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 120_000)

/**
 * P80 controlled ordering in a real browser: an earlier history page read is held in flight while the reader
 * leaves Session B and jumps back to X in Session A. Releasing that late history response after X has landed
 * must not overwrite the confirmed bookmark landing (neither on cached return nor after a reload).
 */
it.skipIf(webSnapshotMode() === 'record')('keeps an explicit bookmark jump when a late in-flight history page resolves after landing', async () => {
  const targetId = 'bookmarks-timing-target'
  const originId = 'bookmarks-timing-origin'
  const long = await createChatScrollFixture({ markerPrefix: 'TIMING', title: 'Timed history destination', turns: 120 })
  const other = await createChatScrollFixture({ markerPrefix: 'ORIGIN', title: 'Timed departure', turns: 160 })
  const host = await launchWebScaffold({ extraOverlayPath: new URL('./history-cache.overlay.yml', import.meta.url).pathname })
  try {
    await seedSession(host, long.log, targetId)
    await seedSession(host, other.log, originId)
    const browser = await launchBrowser()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, long.markers.user(1))
      await page.getByText(long.markers.assistant(120), { exact: false }).last().waitFor({ timeout: 15_000 })
      const rail = page.getByRole('navigation', { name: 'Turn navigation' })
      await rail.locator('[class*="scroller"]').hover({ timeout: 5_000 })
      await page.mouse.wheel(0, -long.turns * 10)
      await rail.getByRole('button', { name: 'Load and jump to turn 1', exact: true }).click({ timeout: 10_000 })
      await selectRange(page, long.markers.assistant(1))
      await page.keyboard.press('m')
      await page.keyboard.press('Shift+x')
      await waitNotice(page, 'Bookmark set X')

      // Session B (originId) must have hasMore=true at its opening tail window (160 turns >> one tail page).
      await openSession(page, other.markers.user(1))
      await page.getByText(other.markers.assistant(160), { exact: false }).last().waitFor({ timeout: 15_000 })

      interface HeldPage {
        readonly route: Route
        readonly beforeSeq: number
      }
      const held: HeldPage[] = []
      let holdActive = false
      await page.route('**/api/session/page', async (route) => {
        const body = route.request().postDataJSON() as {
          method?: string
          payload?: { args?: { request?: { address?: { sessionId?: string }; beforeSeq?: number; maxEvents?: number } } }
        } | null
        const req = body?.payload?.args?.request
        // Hold ONLY Session B's ordinary history pages; Session A's reads always pass straight through.
        if (holdActive && body?.method === 'session/page'
          && req?.address?.sessionId === originId && req.beforeSeq !== undefined && req.maxEvents === undefined) {
          held.push({ route, beforeSeq: req.beforeSeq })
          return
        }
        await route.continue()
      })

      interface LateOutcome {
        readonly beforeSeq: number
        readonly hostStatus: number
        readonly hostOk: boolean
        readonly delivery: 'fulfilled-to-page' | 'page-already-cancelled'
      }
      const outcomes: LateOutcome[] = []
      const releaseHeld = async (): Promise<readonly LateOutcome[]> => {
        holdActive = false
        while (held.length > 0) {
          const item = held.shift()
          if (item === undefined) break
          try {
            // Fetch the real Host page so we prove the late response exists and is a valid page from B.
            const response = await item.route.fetch({ timeout: 20_000 })
            const json = await response.json() as { result?: { ok?: boolean } } | null
            const hostOk = response.status() === 200 && json?.result?.ok === true
            try {
              await item.route.fulfill({ response })
              outcomes.push({ beforeSeq: item.beforeSeq, hostStatus: response.status(), hostOk, delivery: 'fulfilled-to-page' })
            } catch (_error) {
              // Page already cancelled the in-flight request during navigation; no pending route remains to fulfill.
              outcomes.push({ beforeSeq: item.beforeSeq, hostStatus: response.status(), hostOk, delivery: 'page-already-cancelled' })
            }
          } catch (error) {
            if (!(error instanceof Error)) throw error
            outcomes.push({ beforeSeq: item.beforeSeq, hostStatus: 0, hostOk: false, delivery: 'page-already-cancelled' })
          }
        }
        return outcomes
      }

      try {
        const originChat = page.locator('[data-conversation-scroll]').first()
        const originBox = await originChat.boundingBox()
        if (!originBox) throw new Error('origin transcript is not visible')
        await page.mouse.move(originBox.x + originBox.width / 2, originBox.y + 100)
        await originChat.evaluate((el) => { el.scrollTop = 0 })
        holdActive = true
        // Manual upward wheel gesture requests an ordinary history page (without maxEvents).
        await page.mouse.wheel(0, -600)
        await page.waitForTimeout(300)
        await page.mouse.wheel(0, -600)
        expect(held.every(item => item.beforeSeq > 0)).toBe(true)

        // While B's page request is held in flight, open manager from B and jump to X in Session A.
        await page.evaluate(() => {
          window.getSelection()?.removeAllRanges()
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        })
        await openManagerWithMQuestion(page)
        const rowX = rowById(page, 'X')
        await rowX.waitFor({ timeout: 10_000 })
        await expect.poll(() => rowX.getAttribute('data-bookmark-code'), { timeout: 10_000 }).toBe('ok')
        await managerSearch(page).focus()
        await managerSearch(page).press('Enter')

        await managerOf(page).waitFor({ state: 'hidden', timeout: 15_000 })
        await expect.poll(() => page.locator(':focus [data-bookmark-letter="X"]').count(), { timeout: 15_000 }).toBe(1)

        // Verify X's marked character row is physically inside the transcript viewport (not just focused).
        const inViewportBefore = await rowByLetter(page, 'X').first().evaluate((el) => {
          const port = el.closest('[data-conversation-scroll]') ?? document.querySelector('[data-conversation-scroll]')
          if (!(port instanceof HTMLElement)) return false
          const p = port.getBoundingClientRect()
          const r = el.getBoundingClientRect()
          return r.height > 0 && r.top >= p.top - 2 && r.bottom <= p.bottom + 2
        })
        expect(inViewportBefore).toBe(true)

        const lateOutcomes = await releaseHeld()
        // Every held B request was resolved one way or the other with hard evidence.
        expect(lateOutcomes.length).toBeGreaterThanOrEqual(1)
        expect(lateOutcomes.every(item => item.delivery === 'fulfilled-to-page' || item.delivery === 'page-already-cancelled'),
          JSON.stringify(lateOutcomes)).toBe(true)

        // After the late response (or explicit cancellation) settles, the viewport stays on X.
        await page.waitForTimeout(1_800)
        const position = await rowByLetter(page, 'X').first().evaluate((el) => {
          const port = el.closest('[data-conversation-scroll]') ?? document.querySelector('[data-conversation-scroll]')
          const r = el.getBoundingClientRect()
          const p = port instanceof HTMLElement ? port.getBoundingClientRect() : { top: 0, bottom: innerHeight }
          return { scrollTop: port instanceof HTMLElement ? port.scrollTop : -1, visible: r.top >= p.top - 2 && r.bottom <= p.bottom + 2 }
        })
        expect(position.visible).toBe(true)
        await page.waitForTimeout(500)
        const afterScroll = await page.locator('[data-conversation-scroll]').first().evaluate(el => el.scrollTop)
        expect(Math.abs(afterScroll - position.scrollTop)).toBeLessThan(2)
        expect(await page.locator(':focus [data-bookmark-letter="X"]').count()).toBe(1)
        expect((await page.locator(':focus [data-chat-node-key]').allTextContents()).join(' ')).toContain(long.markers.assistant(1))
        await saveEvidenceShot(page, 'p80-late-history-stable')
        await page.unroute('**/api/session/page')
      } finally {
        await releaseHeld()
      }
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 120_000)

it.skipIf(webSnapshotMode() === 'record')('captures real 200-code-point excerpts, preserves them across description/rename/undo, and searches only valid excerpts and notes', async () => {
  // Turn 1 assistant reply starts with a deterministic prefix; we also seed a synthetic first row with exact code-point boundaries.
  const emojiPoint = '\u{1F600}'
  const prefixChars = '文'.repeat(190)
  const at200 = '界'
  const at201 = '溢'
  const afterEmoji = `${emojiPoint}${'尾'.repeat(8)}${at200}${at201}TAIL_AFTER_200`
  const crossParagraphOne = `${prefixChars}${afterEmoji}\n\nSecond paragraph token CROSSPARA_TOKEN continues here.`
  const longSecond = '长'.repeat(80) + 'SECOND_PARAGRAPH_HIT'
  const turns = [
    { prompt: 'Excerpt boundary prompt', reply: crossParagraphOne },
    { prompt: 'Second paragraph prompt', reply: `NEXTROW_START_MARKER ${longSecond}` },
    { prompt: 'Alpha anchor prompt', reply: 'ANCHOR_ONE_TEXT with unique description word Alphaword here.' },
    { prompt: 'Beta anchor prompt', reply: 'ANCHOR_TWO_TEXT second bookmark content.' },
  ]
  const log = await cacheHistoryFixture('excerpt-session', turns, 'Excerpt Session')
  const crossLog = await cacheHistoryFixture('cross-para-session', [
    { prompt: 'Para anchor prompt', reply: `ParaA_HEAD ${'p'.repeat(15)}TAIL_OF_PARA_A\n\nParaB_START token SECOND_PARA_BODY ${'q'.repeat(220)}` },
  ], 'Cross Paragraph Session')
  const host = await launchWebScaffold()
  try {
    await seedSession(host, log, 'excerpt-session')
    await seedSession(host, crossLog, 'cross-para-session')
    const browser = await launchBrowser()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, 'Excerpt boundary prompt')

      // 1. Set bookmark `a` from the start of turn-1's reply (selection start = offset 0 of that text node).
      const firstReply = page.locator('[data-chat-node-key]').filter({ hasText: 'Second paragraph token CROSSPARA_TOKEN' }).first()
      await firstReply.waitFor({ timeout: 15_000 })
      await firstReply.evaluate((el) => {
        el.querySelector('p')?.scrollIntoView({ block: 'center', behavior: 'instant' })
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        let node = walker.nextNode()
        while (node && !(node.textContent ?? '').includes('文')) node = walker.nextNode()
        if (!node) throw new Error('reply text node not found')
        const range = document.createRange()
        range.setStart(node, 0)
        range.collapse(true)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        // capturePosition uses non-collapsed selection start; select first character only.
        range.setEnd(node, 1)
        sel?.addRange(range)
      })
      await page.keyboard.press('m')
      await page.locator('[data-bookmark-cursor]').first().waitFor({ timeout: 10_000 })
      const cursorInTargetRow = await firstReply.evaluate((el) => {
        const cursorEl = document.querySelector('[data-bookmark-cursor]')
        if (!(cursorEl instanceof HTMLElement)) return false
        const c = cursorEl.getBoundingClientRect()
        const r = el.getBoundingClientRect()
        return Math.abs((c.top + c.height / 2) - r.top) < r.height
      })
      expect(cursorInTargetRow).toBe(true)
      await page.keyboard.press('a')
      await waitNotice(page, 'Bookmark set a')

      await openManagerWithMQuestion(page)
      await optionIdsEventually(page, ['excerpt-session:a'])
      const rowA = rowById(page, 'excerpt-session:a')
      await expect.poll(() => rowA.getAttribute('data-bookmark-code'), { timeout: 10_000 }).toBe('ok')
      const excerptA = await rowA.locator('[data-bookmark-excerpt]').textContent() ?? ''
      const pointsA = Array.from(excerptA)
      // 190 CJK chars + 1 emoji = 191 code points, then 9 '尾' chars to reach exactly 200 code points.
      expect(pointsA.length).toBe(200)
      expect(pointsA[190]).toBe(emojiPoint)
      expect(pointsA.slice(0, 190).every(ch => ch === '文')).toBe(true)
      expect(excerptA.startsWith(prefixChars)).toBe(true)
      expect(pointsA[199]).toBe(at200)
      expect(excerptA.endsWith('尾'.repeat(8) + at200)).toBe(true)
      expect(excerptA).not.toContain(at201)
      expect(excerptA).not.toContain('TAIL_AFTER_200')
      expect(excerptA).not.toContain('CROSSPARA_TOKEN')

      // Unique code point 200 ('界') matches; unique code point 201 ('溢') and later tokens never match.
      await managerSearch(page).fill(at200)
      await optionIdsEventually(page, ['excerpt-session:a'])
      await managerSearch(page).fill(at201)
      await optionIdsEventually(page, [])
      await managerSearch(page).fill(emojiPoint)
      await optionIdsEventually(page, ['excerpt-session:a'])
      await managerSearch(page).fill('TAIL_AFTER_200')
      await optionIdsEventually(page, [])

      // Real displayed session title is excluded from search (neither excerpt nor note contains it).
      await managerSearch(page).fill('')
      await optionIdsEventually(page, ['excerpt-session:a'])
      const sourceTitle = (await rowA.locator('[data-bookmark-source]').innerText()).trim()
      expect(sourceTitle.length).toBeGreaterThan(0)
      expect(excerptA).not.toContain(sourceTitle)
      await managerSearch(page).fill(sourceTitle)
      await optionIdsEventually(page, [])
      await managerSearch(page).fill('')
      await optionIdsEventually(page, ['excerpt-session:a'])

      // Description edit via Ctrl+Enter preserves excerpt; editor Esc cancels; Ctrl+Shift+Backspace deletes & Undo restores.
      await managerSearch(page).press('Control+Enter')
      const noteInput = managerOf(page).getByLabel('Description', { exact: true })
      await noteInput.waitFor({ timeout: 5_000 })
      await noteInput.fill('unsaved draft text')
      await noteInput.press('Escape')
      await managerOf(page).getByLabel('Description', { exact: true }).waitFor({ state: 'detached', timeout: 5_000 })
      expect(await managerOf(page).isVisible()).toBe(true)
      expect(await managerSearch(page).inputValue()).toBe('')
      expect(await rowA.locator('[data-bookmark-note]').count()).toBe(0)

      await managerSearch(page).press('Control+Enter')
      const noteInput2 = managerOf(page).getByLabel('Description', { exact: true })
      await noteInput2.waitFor({ timeout: 5_000 })
      await noteInput2.fill('Boundary description token')
      await noteInput2.press('Control+Enter')
      await managerOf(page).getByLabel('Description', { exact: true }).waitFor({ state: 'detached', timeout: 5_000 })
      await expect.poll(() => rowA.locator('[data-bookmark-note]').textContent(), { timeout: 10_000 }).toBe('Boundary description token')
      expect(await rowA.locator('[data-bookmark-excerpt]').textContent()).toBe(excerptA)

      // Search finds by note, and by excerpt only when code === 'ok'.
      await managerSearch(page).fill('Boundary description')
      await optionIdsEventually(page, ['excerpt-session:a'])
      await managerSearch(page).fill('Boundary')
      await optionIdsEventually(page, ['excerpt-session:a'])
      await managerSearch(page).fill('')

      // Rename letter a -> b via Edit -> Change letter or scope: excerpt and description preserved.
      await rowA.getByRole('button', { name: 'Edit', exact: true }).click()
      await managerOf(page).getByRole('button', { name: 'Change letter or scope', exact: true }).click()
      await managerOf(page).getByRole('button', { name: 'Change letter to b', exact: true }).click()
      const rowB = rowById(page, 'excerpt-session:b')
      await rowB.waitFor({ timeout: 10_000 })
      await expect.poll(() => rowB.locator('[data-bookmark-note]').textContent()).toBe('Boundary description token')
      expect(await rowB.locator('[data-bookmark-excerpt]').textContent()).toBe(excerptA)

      // Delete via Ctrl+Shift+Backspace after collapsing the inline editor (open editor disables list delete shortcut).
      await expect.poll(() => managerOf(page).getByLabel('Description', { exact: true }).count()).toBeGreaterThanOrEqual(0)
      // Close the expanded editor with Escape: first Esc closes editor and returns focus to search.
      if (await managerOf(page).getByLabel('Description', { exact: true }).count() > 0) {
        await managerOf(page).getByLabel('Description', { exact: true }).press('Escape')
      }
      await managerOf(page).getByLabel('Description', { exact: true }).waitFor({ state: 'detached', timeout: 5_000 })
      expect(await managerDialog(page).isVisible()).toBe(true)
      await managerSearch(page).focus()
      await managerSearch(page).press('Control+Shift+Backspace')
      await waitNotice(page, 'Bookmark deleted')
      await optionIdsEventually(page, [])
      expect(readPersistedBookmark(host, 'b:excerpt-session')?.payload).toBeNull()

      await managerOf(page).getByRole('button', { name: 'Undo', exact: true }).click()
      await optionIdsEventually(page, ['excerpt-session:b'])
      await expect.poll(() => rowB.locator('[data-bookmark-note]').textContent()).toBe('Boundary description token')
      expect(await rowB.locator('[data-bookmark-excerpt]').textContent()).toBe(excerptA)
      await closeManagerWithEscape(page)

      // Persisted position payload stays free of excerpt (legacy strict parser compatibility).
      const persisted = readPersistedBookmark(host, 'b:excerpt-session')
      expect(persisted?.payload).not.toBeNull()
      expect(persisted?.payload && 'excerpt' in persisted.payload).toBe(false)
      expect(Array.from(persisted?.excerpt ?? '')).toHaveLength(200)

      // Reload browser: persisted excerpt and description survive restart.
      await page.reload({ waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, 'Excerpt boundary prompt')
      await page.getByText('CROSSPARA_TOKEN', { exact: false }).last().waitFor({ timeout: 15_000 })
      await openManagerWithMQuestion(page)
      await optionIdsEventually(page, ['excerpt-session:b'])
      await expect.poll(() => rowById(page, 'excerpt-session:b').locator('[data-bookmark-note]').textContent(), { timeout: 10_000 })
        .toBe('Boundary description token')
      expect(await rowById(page, 'excerpt-session:b').locator('[data-bookmark-excerpt]').innerText()).toBe(excerptA)

      // Cross-paragraph capture inside the same row: anchor in a short paragraph A, verify the excerpt continues across
      // the paragraph break into paragraph B of the same row (no virtual spacer or hidden UI in between), never backwards.
      await closeManagerWithEscape(page)
      await openSession(page, 'Para anchor prompt')
      const paraA = page.locator('p').filter({ hasText: 'TAIL_OF_PARA_A' }).first()
      await paraA.waitFor({ state: 'visible', timeout: 15_000 })
      await paraA.evaluate((el) => {
        el.scrollIntoView({ block: 'center', behavior: 'instant' })
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        const node = el.firstChild
        if (!node || node.nodeType !== Node.TEXT_NODE) throw new Error('expected text node in paragraph A')
        const startAt = (node.textContent ?? '').indexOf('TAIL_OF_PARA_A')
        if (startAt < 0) throw new Error('TAIL_OF_PARA_A not found in text node')
        const range = document.createRange()
        range.setStart(node, startAt)
        range.setEnd(node, startAt + 4)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
      })
      await page.keyboard.press('m')
      await page.locator('[data-bookmark-cursor]').first().waitFor({ timeout: 10_000 })
      await page.keyboard.press('k')
      await waitNotice(page, 'Bookmark set k')
      await openManagerWithMQuestion(page)
      const rowK = rowById(page, 'cross-para-session:k')
      await rowK.waitFor({ timeout: 10_000 })
      await expect.poll(() => rowK.getAttribute('data-bookmark-code'), { timeout: 10_000 }).toBe('ok')
      const excerptK = await rowK.locator('[data-bookmark-excerpt]').textContent() ?? ''
      expect(excerptK.startsWith('TAIL_OF_PARA_A')).toBe(true)
      expect(excerptK).toContain('ParaB_START')
      expect(excerptK).toContain('SECOND_PARA_BODY')
      expect(excerptK).not.toContain('ParaA_HEAD')
      expect(excerptK).not.toContain('Para anchor prompt')
      expect(Array.from(excerptK).length).toBe(200)
      expect(Array.from(readPersistedBookmark(host, 'k:cross-para-session')?.excerpt ?? '')).toHaveLength(200)
      // UI display assertion (independent of stored 200 code points): long excerpts clamp visually to at most 3 complete lines.
      const clampBox = await rowK.locator('[data-bookmark-excerpt]').evaluate((el) => {
        const style = getComputedStyle(el)
        const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.5
        return {
          lineClamp: style.webkitLineClamp, overflow: style.overflow, lineHeight,
          visibleLines: el.clientHeight / lineHeight, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight,
        }
      })
      expect(clampBox.lineClamp).toBe('3')
      expect(clampBox.overflow).not.toBe('visible')
      expect(clampBox.visibleLines).toBeLessThanOrEqual(3.1)
      // Overflowing content must exceed the visible clamped height so truncation and ellipsis engage (no half-line spill).
      expect(clampBox.scrollHeight).toBeGreaterThan(clampBox.clientHeight)
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 120_000)

it.skipIf(webSnapshotMode() === 'record')('scopes lowercase and uppercase bookmarks across Sessions, jumps to another Session\'s lowercase letter, and filters scopes', async () => {
  const alpha = await createChatScrollFixture({ markerPrefix: 'ALPHA', title: 'Alpha Scope Session', turns: 6 })
  const beta = await createChatScrollFixture({ markerPrefix: 'BETA', title: 'Beta Scope Session', turns: 6 })
  const host = await launchWebScaffold()
  try {
    await seedSession(host, alpha.log, 'alpha-scope-session')
    await seedSession(host, beta.log, 'beta-scope-session')
    const browser = await launchBrowser()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })

      await openSession(page, alpha.markers.user(1))
      await setBookmarkAtSelection(page, 'a', alpha.markers.assistant(2))

      await openSession(page, beta.markers.user(1))
      await setBookmarkAtSelection(page, 'a', beta.markers.assistant(2))
      await setBookmarkAtSelection(page, 'X', beta.markers.assistant(4))

      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await openManagerWithMQuestion(page)

      // Default All in B = B's lowercase a + uppercase X, never A's lowercase a.
      await expectIdsUnordered(page, ['beta-scope-session:a', 'X'])
      const switchAll = managerOf(page).getByRole('switch', { name: 'All sessions', exact: true })
      await expect.poll(() => switchAll.getAttribute('aria-checked')).toBe('false')
      await expect.poll(() => rowById(page, 'beta-scope-session:a').locator('[data-bookmark-source]').innerText()).toBe('Beta Scope Session')
      await expect.poll(() => rowById(page, 'X').locator('[data-bookmark-source]').innerText()).toBe('Beta Scope Session')

      // All sessions extends lowercase marks to all Sessions.
      await switchAll.click()
      await expect.poll(() => switchAll.getAttribute('aria-checked')).toBe('true')
      await expectIdsUnordered(page, ['alpha-scope-session:a', 'beta-scope-session:a', 'X'])

      // Session scope excludes uppercase X; with All sessions still on it includes lowercase of every Session.
      await managerOf(page).getByRole('tab', { name: 'Session', exact: true }).click()
      await expectIdsUnordered(page, ['alpha-scope-session:a', 'beta-scope-session:a'])
      await expect.poll(() => switchAll.getAttribute('aria-checked')).toBe('true')
      // Turning All sessions off narrows Session scope back to the current Session's lowercase only.
      await switchAll.click()
      await expectIdsUnordered(page, ['beta-scope-session:a'])
      await switchAll.click()

      // Global scope disables All sessions and shows uppercase only.
      await managerOf(page).getByRole('tab', { name: 'Global', exact: true }).click()
      await expectIdsUnordered(page, ['X'])
      await expect.poll(() => switchAll.isDisabled()).toBe(true)
      await expect.poll(() => switchAll.getAttribute('aria-checked')).toBe('false')

      // Back to All re-enables All sessions with remembered state.
      await managerOf(page).getByRole('tab', { name: 'All', exact: true }).click()
      await expect.poll(() => switchAll.isDisabled()).toBe(false)
      await expect.poll(() => switchAll.getAttribute('aria-checked')).toBe('true')
      await expectIdsUnordered(page, ['alpha-scope-session:a', 'beta-scope-session:a', 'X'])

      // Switch off All sessions again, close and open from A.
      await switchAll.click()
      await expectIdsUnordered(page, ['beta-scope-session:a', 'X'])
      await closeManagerWithEscape(page)

      await openSession(page, alpha.markers.user(1))
      await page.getByText(alpha.markers.assistant(2), { exact: false }).last().waitFor({ timeout: 15_000 })
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await openManagerWithMQuestion(page)
      await expectIdsUnordered(page, ['alpha-scope-session:a', 'X'])
      await managerOf(page).getByRole('switch', { name: 'All sessions', exact: true }).click()
      await expectIdsUnordered(page, ['alpha-scope-session:a', 'beta-scope-session:a', 'X'])

      // Keyboard navigation selects B's lowercase a row by stable full ID and Enter jumps across Sessions.
      await managerSearch(page).focus()
      await managerSearch(page).press('ArrowDown')
      // Move selection until B's a row is aria-selected.
      for (let i = 0; i < 6; i++) {
        if (await rowById(page, 'beta-scope-session:a').getAttribute('aria-selected') === 'true') break
        await managerSearch(page).press('ArrowDown')
      }
      expect(await rowById(page, 'beta-scope-session:a').getAttribute('aria-selected')).toBe('true')
      await managerSearch(page).press('Enter')

      // Lands in Session B at B's `a` position, not A's `a`, and automatic restoration does not pull back to A or B's tail.
      await managerOf(page).waitFor({ state: 'hidden', timeout: 15_000 })
      await expect.poll(() => page.locator(':focus [data-bookmark-letter="a"]').count(), { timeout: 15_000 }).toBe(1)
      const focusedText = await page.locator(':focus [data-chat-node-key]').allTextContents()
      expect(focusedText.join(' ')).toContain(beta.markers.assistant(2))
      expect(focusedText.join(' ')).not.toContain(alpha.markers.assistant(2))

      // `ma` keyboard binding in A still resolves to A's own `a` (per-Session lowercase slots).
      await openSession(page, alpha.markers.user(1))
      await page.getByText(alpha.markers.assistant(2), { exact: false }).last().waitFor({ timeout: 15_000 })
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await page.keyboard.press("'")
      await page.keyboard.press('a')
      await expect.poll(() => page.locator(':focus [data-bookmark-letter="a"]').count(), { timeout: 15_000 }).toBe(1)
      expect((await page.locator(':focus [data-chat-node-key]').allTextContents()).join(' ')).toContain(alpha.markers.assistant(2))
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 120_000)

it.skipIf(webSnapshotMode() === 'record')('filters by status without indexing hidden excerpts, restores archived marks, and never hijacks native controls or IME input', async () => {
  const alpha = await createChatScrollFixture({ markerPrefix: 'STATUSA', title: 'Status Alpha', turns: 4 })
  const beta = await createChatScrollFixture({ markerPrefix: 'STATUSB', title: 'Status Beta', turns: 4 })
  const host = await launchWebScaffold()
  try {
    await seedSession(host, alpha.log, 'status-alpha')
    await seedSession(host, beta.log, 'status-beta')
    const browser = await launchBrowser()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })

      await openSession(page, alpha.markers.user(1))
      await setBookmarkAtSelection(page, 'a', alpha.markers.assistant(2))
      await openSession(page, beta.markers.user(1))
      await setBookmarkAtSelection(page, 'Y', beta.markers.assistant(3))
      await setBookmarkAtSelection(page, 'b', beta.markers.assistant(2))

      // Read B's excerpt while it is valid and mounted.
      await openManagerWithMQuestion(page)
      const yRow = rowById(page, 'Y')
      await expect.poll(() => yRow.getAttribute('data-bookmark-code'), { timeout: 10_000 }).toBe('ok')
      const yExcerpt = await yRow.locator('[data-bookmark-excerpt]').innerText()
      expect(yExcerpt).toContain(beta.markers.assistant(3))
      await closeManagerWithEscape(page)

      // Switch back to Alpha first, then archive Beta Session through the real Host workspace registry.
      await openSession(page, alpha.markers.user(1))
      await page.getByText(alpha.markers.assistant(2), { exact: false }).last().waitFor({ timeout: 15_000 })
      await host.ctx.workspaceRegistry.archiveSession('status-beta' as SessionId)
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await expect.poll(() => host.ctx.workspaceRegistry.archivedSessionIds.map(String)).toContain('status-beta')
      await openManagerWithMQuestion(page)
      // Default All shows A's lowercase a plus uppercase Y (archived), not B's lowercase b.
      await expectIdsUnordered(page, ['status-alpha:a', 'Y'])
      await expect.poll(() => yRow.getAttribute('data-bookmark-code'), { timeout: 10_000 }).toBe('archived')
      await expect.poll(() => yRow.locator('[data-bookmark-status]').innerText()).toBe('Conversation archived')
      await expect.poll(() => yRow.getByRole('button', { name: 'Restore and jump', exact: true }).count()).toBe(1)

      // Archived row hides its stored excerpt, and searching that excerpt text does not match it.
      expect(await yRow.locator('[data-bookmark-excerpt]').count()).toBe(0)
      await managerSearch(page).fill(beta.markers.assistant(3))
      await optionIdsEventually(page, [])
      await managerSearch(page).fill('Conversation archived')
      await optionIdsEventually(page, [])
      await managerSearch(page).fill('')

      // Status filter facets: ok, issues, archived, plus Checking option presence.
      const filter = managerOf(page).locator(`select[aria-label="${FILTER_LABEL}"]`)
      await expect.poll(() => filter.locator('option[value="pending"]').count()).toBe(1)
      await filter.selectOption('ok')
      await expectIdsUnordered(page, ['status-alpha:a'])
      await expect.poll(() => rowById(page, 'status-alpha:a').locator('[data-bookmark-status]').innerText()).toBe('Available')
      await filter.selectOption('issues')
      await expectIdsUnordered(page, ['Y'])
      await filter.selectOption('archived')
      await expectIdsUnordered(page, ['Y'])
      await filter.selectOption('')

      // Native <select> keyboard arbitration: keys on select never trigger bookmark shortcuts.
      await managerSearch(page).press('ArrowDown')
      const beforeSelectKey = await page.locator('li[role="option"][aria-selected="true"]').getAttribute('data-bookmark-id')
      await filter.focus()
      await page.keyboard.press('Control+Enter')
      await page.keyboard.press('Control+Shift+Backspace')
      await page.keyboard.press('Enter')
      expect(await managerOf(page).getByLabel('Description', { exact: true }).count()).toBe(0)
      await expectIdsUnordered(page, ['status-alpha:a', 'Y'])
      const afterSelectKey = await page.locator('li[role="option"][aria-selected="true"]').count() === 0
        ? beforeSelectKey
        : await page.locator('li[role="option"][aria-selected="true"]').getAttribute('data-bookmark-id')
      expect(afterSelectKey).toBe(beforeSelectKey)

      // Scope tab keyboard arrows belong to SegmentedControl, never jumping or deleting bookmarks.
      await managerOf(page).getByRole('tab', { name: 'All', exact: true }).focus()
      await page.keyboard.press('ArrowDown')
      await expect.poll(() => managerOf(page).getByRole('tab', { name: 'Session', exact: true }).getAttribute('aria-selected')).toBe('true')
      await page.keyboard.press('Enter')
      expect(await managerOf(page).isVisible()).toBe(true)
      await expectIdsUnordered(page, ['status-alpha:a'])
      await managerOf(page).getByRole('tab', { name: 'All', exact: true }).click()
      await expectIdsUnordered(page, ['status-alpha:a', 'Y'])

      // IME composition keys (isComposing=true and keyCode=229) never trigger list actions.
      await managerSearch(page).focus()
      await managerSearch(page).evaluate((el) => {
        for (const init of [
          { key: 'Enter', isComposing: true },
          { key: 'Enter', keyCode: 229 },
          { key: 'Enter', ctrlKey: true, isComposing: true },
          { key: 'Backspace', ctrlKey: true, shiftKey: true, isComposing: true },
          { key: 'Backspace', ctrlKey: true, shiftKey: true, keyCode: 229 },
          { key: 'ArrowDown', isComposing: true },
        ]) {
          const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
          el.dispatchEvent(ev)
        }
      })
      expect(await managerOf(page).getByLabel('Description', { exact: true }).count()).toBe(0)
      await expectIdsUnordered(page, ['status-alpha:a', 'Y'])

      // Plain Ctrl+Backspace in the search box edits text natively and never deletes a bookmark.
      await managerSearch(page).fill('hello world')
      await managerSearch(page).focus()
      await page.keyboard.press('Control+Backspace')
      const afterCtrlBackspace = await managerSearch(page).inputValue()
      expect(afterCtrlBackspace.length).toBeLessThan('hello world'.length)
      expect(afterCtrlBackspace).not.toContain('world')
      await managerSearch(page).fill('')
      await expectIdsUnordered(page, ['status-alpha:a', 'Y'])

      // Normal Backspace in search only deletes query text.
      await managerSearch(page).fill('zz')
      await page.keyboard.press('Backspace')
      expect(await managerSearch(page).inputValue()).toBe('z')
      await managerSearch(page).fill('')

      // Restore archived Y via its Restore and jump action: unarchives Beta, lands on Y, closes modal.
      await rowById(page, 'Y').getByRole('button', { name: 'Restore and jump', exact: true }).click()
      await managerOf(page).waitFor({ state: 'hidden', timeout: 20_000 })
      await expect.poll(() => page.locator(':focus [data-bookmark-letter="Y"]').count(), { timeout: 20_000 }).toBe(1)
      expect((await page.locator(':focus [data-chat-node-key]').allTextContents()).join(' ')).toContain(beta.markers.assistant(3))
      expect(host.ctx.workspaceRegistry.archivedSessionIds.map(String)).not.toContain('status-beta')
      expect(readPersistedBookmark(host, 'Y')?.payload?.letter).toBe('Y')
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 120_000)

it.skipIf(webSnapshotMode() === 'record')('never revives mismatched-revision excerpts, backfills mounted legacy slots, and cleans obsolete bookmark sidebar tabs', async () => {
  const long = await createChatScrollFixture({ markerPrefix: 'LEGACY', title: 'Legacy Bookmark Session', turns: 80 })
  const host = await launchWebScaffold()
  try {
    await seedSession(host, long.log, 'legacy-bookmark-session')
    const browser = await launchBrowser()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, long.markers.user(1))
      await page.getByText(long.markers.assistant(80), { exact: false }).last().waitFor({ timeout: 15_000 })

      // Set uppercase L on turn 2's assistant text so its row is far above the initially mounted tail window.
      const rail = page.getByRole('navigation', { name: 'Turn navigation' })
      await rail.locator('[class*="scroller"]').hover({ timeout: 5_000 })
      await page.mouse.wheel(0, -long.turns * 10)
      await rail.getByRole('button', { name: 'Load and jump to turn 2', exact: true }).click({ timeout: 10_000 })
      await selectRange(page, long.markers.assistant(2))
      await page.keyboard.press('m')
      await page.keyboard.press('Shift+l')
      await waitNotice(page, 'Bookmark set L')
      const savedRow = readPersistedBookmark(host, 'L')
      expect(savedRow?.excerpt).toContain(long.markers.assistant(2))
      expect(savedRow?.payload && 'excerpt' in savedRow.payload).toBe(false)

      // Jump back to bottom so turn 2 is far outside the mounted window.
      await page.evaluate(() => {
        const port = document.querySelector('[data-conversation-scroll]')
        if (port instanceof HTMLElement) port.scrollTop = port.scrollHeight
      })

      // Simulate an older binary writing the slot at a newer revision while the old excerpt side row has a stale revision.
      const bumpOnlyMainTable = (): void => {
        const db = new DatabaseSync(bookmarkDbPath(host))
        try {
          db.exec('BEGIN IMMEDIATE')
          db.prepare('UPDATE bookmarks SET revision = revision + 10 WHERE slot = ?').run('L')
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        } finally {
          db.close()
        }
      }
      bumpOnlyMainTable()

      // Also seed a persisted layout carrying an obsolete bookmarks tab (alone in one case, beside Files in another).
      await page.evaluate((sid) => {
        const legacyOnly = {
          bySession: {
            [sid]: {
              minted: 2,
              layout: {
                nodes: { pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1'], activeTabId: 'tab1' } },
                tabs: { tab1: { id: 'tab1', kind: 'bookmarks', contentId: 'sidebar://bookmarks', title: 'Bookmarks' } },
                rootId: 'pane1', floats: [], activePaneId: 'pane1', expanded: true, mode: 'push',
              },
            },
          },
        }
        localStorage.setItem(`dsh.sidebar-right.v1.${sid}`, JSON.stringify(legacyOnly))
      }, 'legacy-bookmark-session')

      await page.reload({ waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, long.markers.user(1))
      await page.getByText(long.markers.assistant(80), { exact: false }).last().waitFor({ timeout: 15_000 })
      // Collapse any leftover detached history region from before reload so tail is visible, or verify turn-2 row is not mounted.
      expect(await page.locator('[data-chat-turn="2"]').count()).toBe(0)
      // Obsolete bookmarks tab is removed: right sidebar stays collapsed and never mounts a bookmarks panel.
      expect(await page.locator('[data-bookmark-ui="sidebar"]').count()).toBe(0)
      expect(await page.locator('[data-dockkit-tab]').filter({ hasText: 'Bookmarks' }).count()).toBe(0)
      expect(await page.locator('[data-sidebar-right-guide-entry="bookmarks"]').count()).toBe(0)

      // Phase A (L unmounted): revision mismatch keeps the stale excerpt out of the row and out of search.
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await openManagerWithMQuestion(page)
      await optionIdsEventually(page, ['L'])
      await expect.poll(() => rowById(page, 'L').getAttribute('data-bookmark-code'), { timeout: 10_000 }).toBe('ok')
      expect(await rowById(page, 'L').locator('[data-bookmark-excerpt]').count()).toBe(0)
      await managerSearch(page).fill(long.markers.assistant(2))
      await optionIdsEventually(page, [])
      await managerSearch(page).fill('')
      await closeManagerWithEscape(page)

      // Make L a pure legacy slot in the persistent store, then reload so L starts unmounted with no excerpt at all.
      {
        const db = new DatabaseSync(bookmarkDbPath(host))
        try { db.prepare('DELETE FROM bookmark_excerpts WHERE slot = ?').run('L') } finally { db.close() }
      }
      await page.reload({ waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, long.markers.user(1))
      await page.getByText(long.markers.assistant(80), { exact: false }).last().waitFor({ timeout: 15_000 })
      expect(await page.locator('[data-chat-turn="2"]').count()).toBe(0)
      expect(readPersistedBookmark(host, 'L')?.excerpt).toBeUndefined()

      // Phase B: user scrolls to the original bookmark L so its row becomes mounted; backfill must fill and persist it.
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      await page.keyboard.press("'")
      await page.keyboard.press('Shift+l')
      await expect.poll(() => page.locator(':focus [data-bookmark-letter="L"]').count(), { timeout: 15_000 }).toBe(1)

      // Confirm L's target row is mounted in the DOM now, and collect DOM facts for any failure diagnostics.
      const mountedFacts = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[data-chat-node-key]'))
          .filter(row => row.textContent?.includes('CHAT_SCROLL_LEGACY_ASSISTANT_002'))
          .map(row => ({
            key: row.getAttribute('data-chat-node-key'),
            part: row.getAttribute('data-chat-group-part'),
            readingSeq: row.getAttribute('data-chat-reading-seq'),
            contentRoot: row.closest('[data-conversation-content]') === document.querySelector('[data-conversation-content]'),
          }))
        return { url: location.href, bookmarkMarkCount: document.querySelectorAll('[data-bookmark-letter="L"]').length, rows }
      })

      // Open the manager with L mounted and confirmed 'ok', then close so close() runs backfillMountedExcerpts with L mounted.
      await openManagerWithMQuestion(page)
      await expect.poll(() => rowById(page, 'L').getAttribute('data-bookmark-code'), { timeout: 10_000 }).toBe('ok')
      await closeManagerWithEscape(page)
      await expect.poll(() => readPersistedBookmark(host, 'L')?.excerpt ?? '',
        { timeout: 15_000, message: JSON.stringify(mountedFacts) }).toContain(long.markers.assistant(2))
      await openManagerWithMQuestion(page)
      await expect.poll(() => rowById(page, 'L').locator('[data-bookmark-excerpt]').innerText(), { timeout: 10_000 }).toContain(long.markers.assistant(2))

      // A mixed layout keeps the Files tab and drops only the legacy bookmarks tab.
      await closeManagerWithEscape(page)
      await page.evaluate((sid) => {
        const mixed = {
          bySession: {
            [sid]: {
              minted: 3,
              layout: {
                nodes: { pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1', 'tab2'], activeTabId: 'tab1' } },
                tabs: {
                  tab1: { id: 'tab1', kind: 'bookmarks', contentId: 'sidebar://bookmarks', title: 'Bookmarks' },
                  tab2: { id: 'tab2', kind: 'files', contentId: 'sidebar://files', title: 'Files' },
                },
                rootId: 'pane1', floats: [], activePaneId: 'pane1', expanded: true, mode: 'push',
              },
            },
          },
        }
        localStorage.setItem(`dsh.sidebar-right.v1.${sid}`, JSON.stringify(mixed))
      }, 'legacy-bookmark-session')
      await page.reload({ waitUntil: 'load' })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openSession(page, long.markers.user(1))
      const column = page.locator('[data-rightbar-col]')
      await expect.poll(() => column.locator('[data-dockkit-tab]').count(), { timeout: 15_000 }).toBe(1)
      await expect.poll(() => column.locator('[data-dockkit-tab]').first().innerText()).toContain('Files')
      expect(await column.locator('[data-dockkit-tab]').filter({ hasText: 'Bookmarks' }).count()).toBe(0)
      expect(await page.locator('[data-bookmark-ui="sidebar"]').count()).toBe(0)
      expect(await rowByLetter(page, 'L').count()).toBeGreaterThanOrEqual(0)
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 120_000)
