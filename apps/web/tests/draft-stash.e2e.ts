/** Core Web regression without a Stash plugin: no Stash UI or shortcuts, ordinary drafts and sending keep working. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, watchConsole, type LaunchOptions, type WebScaffold } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const timeout = 15_000
const output = process.env.DSH_UI_REVIEW_OUTPUT
const workspaceTitle = 'Stash workspace'
const editor = (page: Page) => page.locator('[data-composer-input][contenteditable="true"]').last()
const stashControls = (page: Page) => page.getByRole('button', { name: /^(Stash this draft|Browse Stash|Unstash latest)$/ })

async function openSession(options: LaunchOptions = {}) {
  const scaffold = await launchWebScaffold(options)
  onTestFinished(() => scaffold.close())
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd, workspaceTitle)
  const fixture = await createChatScrollFixture({ markerPrefix: 'STASH', title: 'Existing conversation', turns: 1 })
  const id = await seedSession(scaffold, fixture.log, 'session-stash-existing')
  await workspace.attachSession(id)
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  if (output) onTestFailed(async () => {
    await page.screenshot({ path: join(output, 'failed.png'), animations: 'disabled' }).catch(() => undefined)
  })
  const consoleLog = watchConsole(page)
  await page.addInitScript((sessionId) => {
    localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId }))
  }, id)
  await page.goto(scaffold.authenticatedUrl)
  await page.locator(`[data-conversation-session="${id}"]`).waitFor({ timeout: 30_000 })
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout })
  return { page, id, scaffold, consoleLog, workspace }
}

async function readStashCatalog(scaffold: WebScaffold, workspaceId: WorkspaceId) {
  return scaffold.ctx.sessionController.draftStash({ workspaceId, action: 'list' }, new AbortController().signal)
}

it('renders no Stash controls and leaves Stash shortcuts to the browser without a Stash plugin', async () => {
  const { page, id, scaffold, consoleLog, workspace } = await openSession()
  expect(await stashControls(page).count()).toBe(0)
  expect(await page.locator('[data-slot="conversation.input.stash"] button').count()).toBe(0)

  const text = 'Ordinary draft keeps working'
  await editor(page).fill(text)
  await expect.poll(() => editor(page).textContent({ timeout }), { timeout }).toBe(text)
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout })

  // Dispatch synthetic keydown events: a real browser Ctrl+S would open its own save dialog, but these events
  // still prove Core neither intercepts nor stops the shortcuts without an installed Stash plugin.
  const shortcuts = await page.evaluate(() => {
    const surface = document.querySelector('[data-composer-input][contenteditable="true"]')
    if (!(surface instanceof HTMLElement)) throw new Error('composer surface missing')
    return [{}, { shiftKey: true }, { altKey: true }].map((modifiers) => {
      let reachedDocument = false
      const observe = () => { reachedDocument = true }
      document.addEventListener('keydown', observe)
      const event = new KeyboardEvent('keydown', {
        key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true, ...modifiers,
      })
      const dispatched = surface.dispatchEvent(event)
      document.removeEventListener('keydown', observe)
      return { ...modifiers, dispatched, defaultPrevented: event.defaultPrevented, reachedDocument }
    })
  })
  expect(shortcuts).toEqual([
    { dispatched: true, defaultPrevented: false, reachedDocument: true },
    { shiftKey: true, dispatched: true, defaultPrevented: false, reachedDocument: true },
    { altKey: true, dispatched: true, defaultPrevented: false, reachedDocument: true },
  ])
  expect(await page.getByRole('dialog').count()).toBe(0)
  expect(await page.locator('[data-stash-row]').count()).toBe(0)
  expect(await editor(page).textContent()).toBe(text)

  const saved = await scaffold.ctx.sessionController.readDraft({ sessionId: id }, new AbortController().signal)
  expect(saved.document).toContain(text)
  expect(await readStashCatalog(scaffold, workspace.id)).toMatchObject({ items: [], total: 0 })
  expect(consoleLog.pageErrors).toEqual([])
  expect(consoleLog.warnings).toEqual([])
})

it('syncs and sends an ordinary draft without a Stash plugin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-draft-stash-regression-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const answer = 'Ordinary reply without Stash'
  const replayOverride = join(dir, 'reply.json')
  await writeFile(replayOverride, JSON.stringify([{ kind: 'chunks', chunks: [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: answer },
    { type: 'block-end', index: 0, block: { type: 'text', text: answer } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ] }]))
  const { page, id, scaffold, consoleLog, workspace } = await openSession({
    replayOverride, replayFixture: join(dir, 'override-only.jsonl'),
  })
  const prompt = 'Send this ordinary draft'
  const settled = scaffold.whenTurnSettled()
  await editor(page).fill(prompt)
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout })
  await editor(page).press('Enter')
  await settled
  await page.getByText(answer, { exact: true }).first().waitFor({ timeout })
  await expect.poll(async () => {
    const draft = await scaffold.ctx.sessionController.readDraft({ sessionId: id }, new AbortController().signal)
    return draft.document
  }, { timeout }).not.toContain(prompt)
  expect(await readStashCatalog(scaffold, workspace.id)).toMatchObject({ items: [], total: 0 })
  expect(await stashControls(page).count()).toBe(0)
  expect(consoleLog.pageErrors).toEqual([])
  expect(consoleLog.warnings).toEqual([])
})
