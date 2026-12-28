import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type Locator, type Page } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, watchConsole } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const timeout = 15_000
const output = process.env.DSH_UI_REVIEW_OUTPUT
const workspaceTitle = 'Stash workspace'
const editor = (page: Page) => page.locator('[data-composer-input][contenteditable="true"]').last()
const images = (page: Page) => page.getByRole('group', { name: 'Pending attachments' }).locator('img')

async function openSession() {
  const scaffold = await launchWebScaffold()
  onTestFinished(() => scaffold.close())
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd, workspaceTitle)
  const fixture = await createChatScrollFixture({ markerPrefix: 'STASH', title: 'Existing conversation', turns: 1 })
  const id = await seedSession(scaffold, fixture.log, 'session-stash-existing')
  await workspace.attachSession(id)
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  if (output) onTestFailed(async () => {
    await page.screenshot({ path: join(output, 'failed.png'), animations: 'disabled' })
  })
  const consoleLog = watchConsole(page)
  await page.addInitScript((sessionId) => {
    localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId }))
  }, id)
  await page.goto(scaffold.authenticatedUrl)
  await page.locator(`[data-conversation-session="${id}"]`).waitFor({ timeout: 30_000 })
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout })
  return { page, id, scaffold, consoleLog }
}

async function expectImages(locator: Locator, widths: number[]) {
  await expect.poll(() => locator.evaluateAll(nodes => nodes.map((node) => {
    if (!(node instanceof HTMLImageElement) || !node.complete) return 0
    return node.naturalWidth
  })), { timeout }).toEqual(widths)
}

async function checkLayout(page: Page, panel: Locator, width: number, colorScheme: 'light' | 'dark') {
  await page.emulateMedia({ colorScheme })
  await page.setViewportSize({ width, height: 844 })
  for (const name of ['Apply', 'Unstash']) {
    await panel.getByRole('button', { name, exact: true }).click({ trial: true, timeout })
  }
  const layout = await panel.evaluate((element) => {
    const rect = (node: Element) => {
      const { left, right, top, bottom } = node.getBoundingClientRect()
      return { left, right, top, bottom }
    }
    const controls = Array.from(element.querySelectorAll('button, input'), control => ({
      label: control.getAttribute('aria-label') ?? control.textContent,
      rect: rect(control),
    }))
    return { rect: rect(element), background: getComputedStyle(element).backgroundColor, controls }
  })
  if (output) {
    const prefix = join(output, `stash-${width}-${colorScheme}`)
    await page.screenshot({ path: `${prefix}.png`, animations: 'disabled' })
    await writeFile(`${prefix}.json`, JSON.stringify(layout, null, 2))
  }
  for (const rect of [layout.rect, ...layout.controls.map(control => control.rect)]) {
    expect(rect.left).toBeGreaterThanOrEqual(0)
    expect(rect.right).toBeLessThanOrEqual(width)
  }
}

async function expectDraft(page: Page, text: string, widths: number[]) {
  await expect.poll(() => editor(page).textContent({ timeout }), { timeout }).toBe(text)
  await expectImages(images(page), widths)
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout })
}

async function uploadPair(page: Page) {
  // Distinct image dimensions expose substitutions and reordering even if filenames survive.
  const encoded = await page.evaluate(() => [24, 48].map((width) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = 16
    const context = canvas.getContext('2d')!
    context.fillStyle = width === 24 ? 'red' : 'blue'
    context.fillRect(0, 0, width, canvas.height)
    return canvas.toDataURL('image/png').split(',')[1]!
  }))
  await page.locator('input[type="file"]').setInputFiles(encoded.map((data, index) => ({
    name: `chart-${index}.png`, mimeType: 'image/png', buffer: Buffer.from(data, 'base64'),
  })))
  await expectDraft(page, '', [24, 48])
}

it('stashes a draft and restores it with the same shortcut in an empty composer', async () => {
  const { page, consoleLog } = await openSession()
  const text = 'Continue after the interruption'
  await editor(page).fill(text)
  await editor(page).press('Control+s')
  await expectDraft(page, '', [])
  await editor(page).press('Control+s')
  await expectDraft(page, text, [])
  expect(consoleLog.pageErrors).toEqual([])
  expect(consoleLog.warnings).toEqual([])
})

it('applies an image-only stash to a new session, preserves the displaced draft and consumes the original only on Unstash', async () => {
  const { page, id, scaffold, consoleLog } = await openSession()
  await uploadPair(page)
  await page.getByRole('button', { name: 'Stash this draft', exact: true }).click({ timeout })
  await expectDraft(page, '', [])
  await expect.poll(async () => {
    const source = await scaffold.ctx.sessionController.readDraft({ sessionId: id }, new AbortController().signal)
    return source.attachmentCount
  }, { timeout }).toBe(0)

  await page.getByText(workspaceTitle, { exact: true }).first().hover({ timeout })
  await page.getByRole('button', { name: `New session in ${workspaceTitle}`, exact: true }).click({ timeout })
  const target = page.locator(`[data-conversation-session]:not([data-conversation-session="${id}"])`)
  await target.waitFor({ timeout })
  const targetId = await target.getAttribute('data-conversation-session')
  await expectDraft(page, '', [])
  const original = 'Keep my target prompt'
  await editor(page).fill(original)
  await editor(page).press('Control+Alt+s')
  const rows = page.locator('[data-stash-row]')
  const panel = page.getByRole('dialog').filter({ has: rows })
  const thumbnails = panel.locator('[data-stash-preview] img')
  await rows.click({ timeout })
  await expectImages(thumbnails, [24, 48])
  for (const width of [1280, 390]) {
    await checkLayout(page, panel, width, 'light')
    await checkLayout(page, panel, width, 'dark')
  }
  await panel.getByRole('button', { name: 'Apply', exact: true }).click({ timeout })
  await expectDraft(page, '', [24, 48])
  await page.setViewportSize({ width: 1280, height: 844 })

  for (const index of [0, 1]) {
    await page.getByRole('button', { name: `Remove image chart-${index}.png`, exact: true }).click({ force: true, timeout })
  }
  await expectDraft(page, '', [])
  await editor(page).press('Control+Alt+s')
  await expect.poll(() => rows.count(), { timeout }).toBe(2)
  await rows.filter({ hasNotText: original }).click({ timeout })
  await expectImages(thumbnails, [24, 48])
  await panel.getByRole('button', { name: 'Unstash', exact: true }).click({ timeout })
  await expectDraft(page, '', [24, 48])

  await editor(page).press('Control+Alt+s')
  await rows.filter({ hasText: original }).waitFor({ timeout })
  expect(await rows.count()).toBe(1)
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden', timeout })
  await editor(page).press('Control+Shift+s')
  await expectDraft(page, original, [])
  expect(await target.getAttribute('data-conversation-session')).toBe(targetId)
  expect(consoleLog.pageErrors).toEqual([])
  expect(consoleLog.warnings).toEqual([])
})
