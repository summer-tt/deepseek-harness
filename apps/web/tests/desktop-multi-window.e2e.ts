/** Two assembled Desktop renderers sharing one Host, with their preload marker supplied by the fixture. */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold, seedSession } from './scaffold.ts'
import { openSettings, startWithComposerPresetNoticeDismissed, startWithSessionPanelHidden, writeComposerDraft } from './support.ts'

it('keeps Desktop navigation and drafts independent while both windows use the same Host', async () => {
  const scaffold = await launchWebScaffold({})
  onTestFinished(() => scaffold.close())
  await writeFile(join(scaffold.workspaceCwd, 'shared-workspace.txt'), 'Visible from the second window')
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
  const fixture = await readFile(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url), 'utf8')
  const titles = ['First window conversation', 'Second window conversation'] as const
  const sessions = await Promise.all(titles.map(async (title, index) => {
    const id = await seedSession(scaffold, fixture, `desktop-multi-window-${index}`)
    await workspace.attachSession(id)
    await scaffold.ctx.sessionController.rename({ sessionId: id, title })
    return id
  }))
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1550, height: 950 }, locale: 'en-US' })
  const first = await context.newPage()
  const second = await context.newPage()
  for (const page of [first, second]) {
    await startWithComposerPresetNoticeDismissed(page)
    await startWithSessionPanelHidden(page)
  }
  await first.addInitScript(() => { Object.assign(window, { dshDesktop: {} }) })
  await second.addInitScript(() => { Object.assign(window, { dshDesktop: { isSecondaryWindow: true } }) })
  await first.goto(scaffold.authenticatedUrl)
  await second.goto(scaffold.authenticatedUrl)

  const sessionRow = (page: Page, title: string) => page.getByRole('treeitem').filter({ has: page.getByText(title, { exact: true }) })
  const composer = (page: Page) => page.locator('[data-composer-input][contenteditable="true"]')
  const selection = (page: Page, secondary = false) => page.evaluate((isSecondary): unknown => {
    const storage = isSecondary ? sessionStorage : localStorage
    return JSON.parse(storage.getItem('dsh.sessions.current') ?? '{}')
  }, secondary)
  await sessionRow(first, titles[0]).click()
  await sessionRow(second, titles[1]).click()
  await expect.poll(() => selection(first)).toMatchObject({ sessionId: sessions[0] })
  await expect.poll(() => selection(second, true)).toMatchObject({ sessionId: sessions[1] })
  await Promise.all([first.reload(), second.reload()])
  await Promise.all([composer(first).waitFor(), composer(second).waitFor()])
  expect(await selection(first)).toMatchObject({ sessionId: sessions[0] })
  expect(await selection(second, true)).toMatchObject({ sessionId: sessions[1] })

  await sessionRow(second, titles[0]).click()
  const firstDraft = 'Unsent draft for the first window'
  const secondDraft = 'Unsent draft for the second window'
  await writeComposerDraft(first, composer(first), firstDraft)
  await writeComposerDraft(second, composer(second), secondDraft)
  await expect.poll(() => composer(first).textContent()).toBe(firstDraft)
  await expect.poll(() => composer(second).textContent()).toBe(secondDraft)
  await Promise.all([first.reload(), second.reload()])
  await expect.poll(() => composer(first).textContent()).toBe(firstDraft)
  await expect.poll(() => composer(second).textContent()).toBe(secondDraft)

  await openSettings(second, 'en')
  await second.getByRole('dialog', { name: 'Settings' }).waitFor()
  await second.keyboard.press('Escape')
  await second.locator('[data-sidebar-right-expand]').click()
  const rightSidebar = second.locator('[data-rightbar-col]')
  await rightSidebar.locator('[data-sidebar-right-guide-entry="files"]').click()
  await rightSidebar.locator('[data-files-navigator]:visible').getByRole('button', { name: 'shared-workspace.txt', exact: true }).click()
  await expect.poll(() => rightSidebar.locator('[data-textpreview-body]:visible').textContent()).toContain('Visible from the second window')
  await Promise.all([first.reload(), second.reload()])
  await composer(first).waitFor()
  await expect.poll(() => rightSidebar.locator('[data-textpreview-body]:visible').textContent()).toContain('Visible from the second window')
  expect(await first.locator('[data-textpreview-body]:visible').count()).toBe(0)

  await second.close()
  const newTitle = 'Renamed after closing the other window'
  await scaffold.ctx.sessionController.rename({ sessionId: sessions[0]!, title: newTitle })
  await sessionRow(first, newTitle).waitFor()
  expect(await composer(first).textContent()).toBe(firstDraft)
})
