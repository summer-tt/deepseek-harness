/** Pending Inbox recovery from detached persistence through the shipped Web profile. */

import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  captureStableAria, compareOrRefreshGolden, launchWebScaffold,
  watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const SESSION_ID = brandString<SessionId>('cold-inbox-web-e2e')
const PENDING_TEXT = 'Accepted before the Host restarted'
const EXPECTED = fileURLToPath(new URL('./expected/cold-blank-session/queue.expected.md', import.meta.url))

describe('web e2e: cold Inbox recovery', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let groupKey: string

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const createdAt = Date.now() - 60_000
    const handle = await scaffold.ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION, id: SESSION_ID, createdAt,
      cwd: scaffold.workspaceCwd, isSeeded: false, delegationDepth: 0,
    })
    try {
      await handle.append([{
        type: 'agent/inbox/spliced', seq: SessionSeq(0), time: createdAt,
        data: { target: 'next-turn', start: 0, inserted: [createUserMessage({
          content: [{ type: 'text', text: PENDING_TEXT }], source: { kind: 'user' },
        })] },
      }])
    } finally {
      await handle.close()
    }
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    await workspace.attachSession(SESSION_ID)
    groupKey = `workspace:${workspace.id}`
    expect(scaffold.ctx.agents.get(SESSION_ID)).toBeUndefined()
    expect(scaffold.ctx.sessions.get(SESSION_ID)).toBeUndefined()
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('restores a pending row on opening and reload, then removes it from the queue for editing', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-cold-inbox'))
    const group = page.locator(`[data-row-key="${groupKey}"]`)
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') === 'false') await group.click()
    await page.locator(`[data-row-key="session:${SESSION_ID}"]`).click({ timeout: 15_000 })
    const dock = page.locator('[data-queue-dock]')
    await dock.getByText(PENDING_TEXT, { exact: true }).waitFor({ timeout: 15_000 })
    await compareOrRefreshGolden(EXPECTED,
      await captureStableAria(page, '[data-queue-dock]', scaffold.workspaceCwd), webSnapshotMode())
    await page.reload({ waitUntil: 'load' })
    await dock.getByText(PENDING_TEXT, { exact: true }).waitFor({ timeout: 15_000 })
    await dock.getByRole('button', { name: 'Edit queued message', exact: true }).click()
    const input = page.locator('[data-composer-card][data-queue-edit] [data-composer-input]')
    await input.waitFor()
    await expect.poll(() => input.textContent(), { timeout: 5000 }).toBe(PENDING_TEXT)
    await dock.waitFor({ state: 'detached' })
    await input.fill('Edited after recovery')
    await expect.poll(() => input.textContent()).toBe('Edited after recovery')
    expect(await input.isEditable()).toBe(true)
    expect(await dock.count()).toBe(0)
    await page.reload({ waitUntil: 'load' })
    const resume = page.getByRole('button', { name: 'Resume editing', exact: true })
    await resume.waitFor({ timeout: 10_000 })
    expect(await input.count()).toBe(0)
    await resume.click()
    await input.waitFor({ timeout: 10_000 })
    await expect.poll(() => input.textContent()).toBe('Edited after recovery')
    expect(await dock.count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
  })
})
