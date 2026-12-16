/** Authored Session rendering of compact recorded Tool results. */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, fixtureUserPrompts,
  launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { expandOwningTurnProcess, expandTurnProcess, newEnglishPage, saveFailureShot, scrollIntoView } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('../../../snapshots/web/tool-details', import.meta.url))
const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/tool-details/session.v3.jsonl', import.meta.url))
const UI_EXPECTED = fileURLToPath(new URL('../../../snapshots/web/tool-details/ui.expected.md', import.meta.url))
const MODE = webSnapshotMode()
const SEED_ID = 'tool-details-web-e2e'
const PROMPT = 'Show a goal, a to-do list, and reminders.'

describe.skipIf(MODE === 'record')('web e2e: compact Tool details', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    const fixture = await readFile(FIXTURE, 'utf8')
    expect(fixtureUserPrompts(fixture)).toEqual([PROMPT])
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, fixture, SEED_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })

    const groupRow = page.locator('[role="treeitem"]').first()
    await groupRow.waitFor({ timeout: 15_000 })
    await groupRow.click()
    const sessionRow = page.locator('[role="treeitem"]').nth(1)
    await sessionRow.waitFor({ timeout: 10_000 })
    await sessionRow.click()
    const skillRow = page.locator('[data-tool="create_goal"]')
    await expandTurnProcess(page, 1)
    await skillRow.waitFor({ timeout: 15_000 })
  }, 120_000)

  afterAll(async () => {
    try { await browser?.close() } finally { await scaffold?.close() }
  })

  it('expands every recorded tool through its keyed renderer', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-tool-details'))
    // `[data-chat-call-id]` scopes the keyed tool cells: the Schedule client's
    // turn-tail create card carries the same `data-tool` marker without being
    // one of the keyed call views this case walks.
    const rows = page.locator('[data-chat-call-id] [data-tool]')
    const callIds = [
      ...Array.from({ length: 3 }, (_, index) => `details-call-${index + 1}`),
      'details-call-3b',
      ...['c', 'd', 'e', 'f', 'g'].map(suffix => `details-call-3${suffix}`),
      ...Array.from({ length: 41 }, (_, index) => `details-call-${index + 4}`),
    ]
    await expect.poll(() => rows.count()).toBe(callIds.length)
    const snapshots: string[] = []
    for (const id of callIds) {
      const selector = `[data-chat-call-id="${id}"] [data-tool]`
      const row = page.locator(selector)
      await expandOwningTurnProcess(page, row)
      await row.getByRole('button', { expanded: false }).first().click()
      await expect.poll(() => row.getByRole('listitem').count(), { message: id }).toBeGreaterThan(0)
      expect(await row.locator('[class*="ioCard"]').count()).toBe(0)
      expect(await row.getByRole('button', { name: 'Inspect', exact: true }).count()).toBe(1)
      for (const summary of await row.locator('details > summary').all()) await summary.click()
      if (id === 'details-call-1') await row.getByText('Awaiting continuation', { exact: true }).waitFor()
      if (id === 'details-call-8') await row.getByText('1 added · 1 updated · 1 removed', { exact: true }).waitFor({ timeout: 5_000 })
      if (id === 'details-call-9') await expect.poll(() => row.locator('pre').first().textContent()).toContain('"properties"')
      if (id === 'details-call-21') {
        const agentRow = row.getByRole('listitem').first()
        expect(await agentRow.getByRole('button').count()).toBe(0)
        expect(await agentRow.locator('svg').count()).toBe(0)
        // Read both positions in one browser task so scrolling cannot move the viewport between measurements.
        const agentLayout = await agentRow.evaluate((element) => {
          const description = element.querySelector('[class*="heading"] > span')!.getBoundingClientRect()
          const name = element.querySelector('[class*="subtitle"]')!.getBoundingClientRect()
          return { descriptionBottom: description.bottom, nameTop: name.top }
        })
        expect(agentLayout.descriptionBottom).toBeLessThanOrEqual(agentLayout.nameTop)
      }
      // A later disclosure can move this call outside the mounted group window.
      snapshots.push(await captureStableAria(page, selector, scaffold.workspaceCwd))
    }
    const snapshot = snapshots.join('\n')
    await compareOrRefreshGolden(UI_EXPECTED, snapshot, MODE)
    await page.setViewportSize({ width: 360, height: 800 })
    await page.locator('[data-sidebar-collapsed="true"]').waitFor()
    // Revisit the Schedule cards in recording order, including rows outside the virtual group window.
    const group = page.locator('[data-step-process-body]').first()
    await group.evaluate((element) => { element.scrollTop = 0 })
    const revisit = async (id: string, name: string) => {
      const row = group.locator(`[data-chat-call-id="${id}"] [data-tool="${name}"]`)
      await expect.poll(async () => {
        if (await row.count() === 1) return true
        await group.evaluate((element) => { element.scrollTop += element.clientHeight / 2 })
        return false
      }, { timeout: 10_000, message: id }).toBe(true)
      await scrollIntoView(row)
      await row.getByRole('listitem').first().waitFor({ timeout: 5_000 })
      return row
    }
    for (const id of ['details-call-3', 'details-call-3c']) {
      const card = await revisit(id, 'schedule_create')
      expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    }
    const reminders = await revisit('details-call-6', 'schedule_list')
    const list = reminders.getByRole('list').first()
    await list.evaluate((element) => {
      const second = element.children[1]!
      element.scrollTop += second.getBoundingClientRect().top - element.getBoundingClientRect().top
    })
    expect(await list.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
    const geometry = await reminders.evaluate((element) => {
      const title = element.querySelector('ul')!.children[1]!.querySelector('[class*="heading"] > span')!.getBoundingClientRect()
      const inspect = [...element.querySelectorAll('button')]
        .find(button => button.textContent === 'Inspect' || button.textContent === '查看')!.getBoundingClientRect()
      return {
        verticalOverlap: Math.min(title.bottom, inspect.bottom) - Math.max(title.top, inspect.top),
        horizontalGap: inspect.left - title.right,
      }
    })
    expect(geometry.verticalOverlap).toBeGreaterThan(0)
    expect(geometry.horizontalGap).toBeGreaterThanOrEqual(0)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it('keeps the snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['session.v3.jsonl', 'ui.expected.md'])
  })

})
