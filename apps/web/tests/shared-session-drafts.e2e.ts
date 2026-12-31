import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Locator, type Page, type Request, type Route, type WebSocketRoute } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { pngSize } from './png-size.ts'
import { acknowledgeReloadConnectionLoss, launchWebScaffold, watchConsole, type LaunchOptions, type WebScaffold } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const editor = (page: Page) => page.locator('[data-composer-input][contenteditable="true"]').last()
const title = 'Drafts workspace'
const newButton = (page: Page) => page.getByRole('button', { name: `New session in ${title}`, exact: true })
async function selected(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (JSON.parse(localStorage.getItem('dsh.sessions.current') ?? '{}') as { sessionId?: string }).sessionId)
}

async function openEmptyHost(page: Page, scaffold: WebScaffold) {
  const unexpected: string[] = []
  const observe = (request: Request) => {
    const path = new URL(request.url()).pathname
    if (path === '/api/workspace/initializeDefault' || path === '/api/session/allocateBlank') unexpected.push(path)
  }
  page.on('request', observe)
  await page.goto(scaffold.authenticatedUrl)
  await page.getByRole('button', { name: 'Add workspace', exact: true }).waitFor({ timeout: 30_000 })
  // Until a workspace is chosen the sessionless Hero cannot accept input.
  await page.locator('[data-hero-workspace]:enabled').waitFor()
  await page.locator('[data-composer-input][contenteditable="false"]').waitFor()
  expect(await selected(page)).toBeUndefined()
  return () => {
    page.off('request', observe)
    expect(unexpected).toEqual([])
  }
}

async function windows(options: LaunchOptions = {}, prepare?: (page: Page) => Promise<void>) {
  const scaffold = await launchWebScaffold(options)
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const pages = await Promise.all([newEnglishPage(browser), newEnglishPage(browser)] as const)
  await prepare?.(pages[0])
  const checks = pages.map(page => watchConsole(page))
  const checkStartup = await Promise.all(pages.map(page => openEmptyHost(page, scaffold)))
  // Add the test workspace only after startup, so automatic navigation cannot satisfy the assertions.
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd, title)
  const seed = await scaffold.ctx.agents.create({
    sessionId: brandString<SessionId>('session-shared-draft-seed'),
    meta: { cwd: scaffold.workspaceCwd },
    agentOptions: scaffold.ctx.agentDefaultModel.currentSelection(),
  })
  await workspace.attachSession(seed.agent.id)
  await Promise.all(pages.map(async (page) => {
    await page.getByText(title, { exact: true }).first().hover({ timeout: 15_000 })
    expect(await selected(page)).toBeUndefined()
  }))
  for (const verify of checkStartup) verify()
  return { scaffold, workspace, pages, seed, tripwires: checks, check: (disconnected = false) => {
    for (const check of checks) {
      expect(check.pageErrors).toEqual([])
      expect(check.warnings.filter(message => !disconnected || !/^\[connection\] connection lost, retry #\d+$/.test(message))).toEqual([])
    }
  } }
}

function create(page: Page) {
  return waitForAllocation(page, () => newButton(page).click({ timeout: 10_000 }))
}

async function waitForAllocation(page: Page, trigger: () => Promise<void>) {
  const [response] = await Promise.all([
    page.waitForResponse('**/api/session/allocateBlank', { timeout: 15_000 }),
    trigger(),
  ])
  const body = await response.json() as { result: { value: { sessionId: string } } }
  expect(body).toMatchObject({ result: { ok: true } })
  const id = body.result.value.sessionId
  expect(id).toBeTypeOf('string')
  await page.locator(`[data-conversation-session="${id}"]`).waitFor({ timeout: 15_000 })
  await editor(page).waitFor({ timeout: 15_000 })
  await expect.poll(() => selected(page)).toBe(id)
  return id
}

async function expectInput(page: Page, text: string) {
  await expect.poll(() => editor(page).textContent({ timeout: 5_000 }), { timeout: 10_000 }).toBe(text)
}

async function openDraft(page: Page, sessionId: string, scaffold: WebScaffold) {
  // Wait for this particular Session's first write. The previous empty state can also say Synced.
  await expect.poll(async () => {
    const row = await scaffold.ctx.sessionController.readDraft({
      sessionId: brandString<SessionId>(sessionId),
    }, new AbortController().signal)
    return !!row.document
  }, { timeout: 10_000 }).toBe(true)
  await page.getByRole('button', { name: 'View options' }).click({ timeout: 10_000 })
  await page.getByRole('menuitem', { name: 'Drafts', exact: true }).click({ timeout: 10_000 })
  await page.locator(`[data-draft-session="${sessionId}"]`).click({ timeout: 10_000 })
  await expect.poll(() => selected(page)).toBe(sessionId)
}

it('opens an editable Hero before allocation and adopts input once without changing the previous draft', async () => {
  const { pages: [page, other], scaffold, check } = await windows({}, async (first) => {
    await first.addInitScript(() => { Object.defineProperty(navigator, 'platform', { value: 'MacIntel' }) })
  })
  const original = await create(page)
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  await editor(page).fill('previous draft')
  const release = Promise.withResolvers<undefined>()
  let allocations = 0
  await page.route('**/api/session/allocateBlank', async (route) => {
    allocations++
    await release.promise
    await route.continue()
  })
  const field = page.locator('[data-pending-hero] [data-composer-input]')
  const pendingCard = page.locator('[data-pending-hero]')
  const heroGeometry = () => page.evaluate(() => {
    const card = document.querySelector('[data-conversation-variant="main"] [data-composer-card]')!
    const controls = [...card.querySelectorAll('button, [data-preview-control]')].filter(el => el.getBoundingClientRect().width)
    return [document.querySelector('[data-hero-workspace]')!, card.querySelector('[data-composer-input]')!, ...controls].map((el) => {
      const { x, y, width, height } = el.getBoundingClientRect()
      return [x, y, width, height].map(Math.round)
    })
  })
  let pendingGeometry: number[][] = []
  let resident: Awaited<ReturnType<typeof field.elementHandle>>
  let opening: Awaited<ReturnType<typeof pendingCard.boundingBox>> = null
  try {
    await editor(page).blur()
    await editor(page).evaluate((el) => {
      el.addEventListener('focus', () => { performance.mark('draft-refocus') }, { once: true })
      window.addEventListener('keydown', (event) => {
        if (event.code === 'KeyN') performance.mark('new-key')
      }, { capture: true })
    })
    await page.keyboard.press('Meta+Alt+KeyN')
    await expect.poll(() => editor(page).evaluate(el => document.activeElement === el)).toBe(true)
    await expectInput(page, 'previous draft')
    expect(await selected(page)).toBe(original)
    expect(allocations).toBe(0)
    expect(await pendingCard.count()).toBe(0)
    await page.getByText(title, { exact: true }).first().hover({ timeout: 3000 })
    await newButton(page).evaluate((button) => {
      performance.clearMarks('dsh.newSession.focus')
      button.addEventListener('click', () => { performance.mark('draft-new-click') }, { once: true, capture: true })
    })
    await newButton(page).click()
    await field.waitFor({ timeout: 3000 })
    resident = await field.elementHandle()
    expect(await field.evaluate(el => el instanceof HTMLElement && el.isContentEditable && document.activeElement === el)).toBe(true)
    opening = await pendingCard.boundingBox()
    await page.keyboard.insertText('abcd')
    await page.keyboard.press('ArrowLeft')
    await newButton(page).click()
    await expect.poll(() => allocations).toBe(1)
    expect(await field.textContent()).toBe('abcd')
    pendingGeometry = await heroGeometry()
    expect(pendingGeometry[1]![2]).toBe(Math.round(opening!.width) - 4)
    expect(pendingGeometry[1]![3]).toBe(52)
    expect(await pendingCard.locator('[data-preview-control]').count()).toBeGreaterThan(0)
    expect(await pendingCard.locator('[data-preview-control]').allTextContents()).toEqual(expect.arrayContaining(['']))
    expect(await selected(page)).toBe(original)
    const dir = process.env.DSH_UI_REVIEW_OUTPUT
    if (dir) {
      const timings = await page.evaluate(() => ({
        keyToFocusMs: performance.measure('refocus', 'new-key', 'draft-refocus').duration,
        clickToFocusMs: performance.measure('focus', 'draft-new-click', 'dsh.newSession.focus').duration,
      }))
      await writeFile(join(dir, 'focus.json'), JSON.stringify({ ...timings, allocationBlocked: true }))
      await page.screenshot({ path: join(dir, 'opening.png') })
    }
  } finally {
    release.resolve(undefined)
  }
  await pendingCard.waitFor({ state: 'detached', timeout: 5000 })
  expect(await editor(page).evaluate((el, before) => el === before, resident)).toBe(true)
  await expectInput(page, 'abcd')
  const ready = await editor(page).evaluate((el) => {
    const card = el.closest('[data-composer-card]')
    if (!card) throw new Error('Missing composer card')
    const { x, y, width, height } = card.getBoundingClientRect()
    return { x, y, width, height }
  })
  const output = process.env.DSH_UI_REVIEW_OUTPUT
  if (output) {
    const timings = await page.evaluate(() => {
      const start = performance.getEntriesByName('draft-new-click')[0]!.startTime
      return performance.getEntriesByType('mark').filter(row => row.name.startsWith('dsh.newSession.') && row.startTime >= start)
        .map(row => ({ phase: row.name, elapsedMs: row.startTime - start }))
    })
    await writeFile(join(output, 'geometry.json'), JSON.stringify({ opening, ready, timings }))
    await page.screenshot({ path: join(output, 'ready.png') })
  }
  if (!opening) throw new Error('Missing pending composer card')
  expect(await heroGeometry()).toEqual(pendingGeometry)
  for (const key of ['x', 'y', 'width', 'height'] as const) expect(Math.abs(ready[key] - opening[key])).toBeLessThanOrEqual(2)
  expect(await selected(page)).not.toBe(original)
  await page.keyboard.insertText('!')
  await expectInput(page, 'abc!d')
  expect(allocations).toBe(1)
  await openDraft(other, original, scaffold)
  await expectInput(other, 'previous draft')
  check()
})

it('keeps the native attachment rail, wrapped text and mixed paste caret in place across allocation', async () => {
  const { pages: [page], check } = await windows()
  await page.setViewportSize({ width: 1440, height: 900 })
  await create(page)
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const release = Promise.withResolvers<undefined>()
  await page.route('**/api/session/allocateBlank', async (route) => {
    await release.promise
    await route.continue()
  })
  const rail = page.getByRole('group', { name: 'Pending attachments' })
  const pending = page.locator('[data-pending-hero]')
  const image = await readFile(new URL('../../../snapshots/session/read-image/workspace/red.png', import.meta.url))
  const text = '连续输入中文，检查跨行换行位置。'.repeat(10)
  const geometry = async () => {
    await rail.locator('img').evaluate(async (img: HTMLImageElement) => { await img.decode() }, undefined, { timeout: 5000 })
    return Promise.all([rail.boundingBox(), page.locator('[data-composer-card]').boundingBox()])
  }
  let opening
  try {
    await newButton(page).click()
    const field = pending.locator('[data-composer-input]')
    await field.waitFor({ timeout: 5000 })
    await page.keyboard.insertText(`${text}xy`)
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('Shift+ArrowLeft')
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('x')
    await field.evaluate((el, bytes) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', '粘贴')
      clipboardData.items.add(new File([new Uint8Array(bytes)], 'red.png', { type: 'image/png' }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }, [...image])
    expect(await field.textContent()).toBe(`${text}粘贴y`)
    opening = await geometry()
    await page.keyboard.press('Enter')
    expect(await field.getAttribute('aria-readonly')).not.toBe('true')
  } finally {
    release.resolve(undefined)
  }
  await pending.waitFor({ state: 'detached', timeout: 5000 })
  await expectInput(page, `${text}粘贴y`)
  expect(await geometry()).toEqual(opening)
  await page.keyboard.insertText('!')
  await expectInput(page, `${text}粘贴!y`)
  check()
})

it('keeps the opening editor focused through IME confirmation after the Host is ready', async () => {
  const { pages: [page], check } = await windows()
  const previous = await create(page)
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const ime = await page.context().newCDPSession(page)
  await page.evaluate(() => { performance.clearMarks('dsh.newSession.bound') })
  const release = Promise.withResolvers<undefined>()
  await page.route('**/api/session/allocateBlank', async (route) => {
    await release.promise
    await route.continue()
  })
  const pending = page.locator('[data-pending-hero] [data-composer-input]')
  try {
    await newButton(page).click()
    await pending.waitFor({ timeout: 3000 })
    await ime.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 })
  } finally { release.resolve(undefined) }
  await page.waitForFunction(() => performance.getEntriesByName('dsh.newSession.bound').length > 0, undefined, { timeout: 5000 })
  expect(await selected(page)).toBe(previous)
  const field = await pending.elementHandle({ timeout: 3000 })
  await ime.send('Input.insertText', { text: '中文' })
  await pending.waitFor({ state: 'detached', timeout: 5000 })
  expect(await editor(page).evaluate((el, before) => el === before && el === document.activeElement, field)).toBe(true)
  await expectInput(page, '中文')
  expect(await selected(page)).not.toBe(previous)
  check()
})

it('cancels or delivers a pending plain message only in the newly selected Session', async () => {
  const { pages: [page], scaffold, check } = await replay('New session response')
  const original = await create(page)
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const release = Promise.withResolvers<undefined>()
  await page.route('**/api/session/allocateBlank', async (route) => {
    await release.promise
    await route.continue()
  })
  const field = page.locator('[data-pending-hero] [data-composer-input]')
  const settled = scaffold.whenTurnSettled()
  try {
    await newButton(page).click()
    await field.fill('Edit this')
    await field.press('Shift+Enter')
    await page.keyboard.insertText('next')
    expect(await field.innerText()).toBe('Edit this\nnext')
    await field.press('Control+Enter')
    await field.press('Meta+Enter')
    expect(await field.isEditable()).toBe(true)
    await field.fill('Edit this')
    await field.press('Enter')
    await page.getByRole('button', { name: 'Cancel send', exact: true }).click({ timeout: 3000 })
    await field.fill('Send this once')
    await field.press('Enter')
    expect(await field.isEditable()).toBe(false)
    expect(await selected(page)).toBe(original)
  } finally {
    release.resolve(undefined)
  }
  const sent = await settled
  expect(sent).not.toBe(original)
  await expect.poll(() => selected(page)).toBe(sent)
  await expectInput(page, '')
  await expect.poll(() => page.getByText('Send this once', { exact: true }).count()).toBeGreaterThan(0)
  expect(await page.getByText('Edit this', { exact: true }).count()).toBe(0)
  check()
})

it('keeps the editable Hero on failure and resumes the local draft after returning', async () => {
  const { pages: [page] } = await windows({}, async (first) => {
    await first.addInitScript(() => { Object.defineProperty(navigator, 'platform', { value: 'MacIntel' }) })
  })
  const id = await create(page)
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  await page.route('**/api/session/allocateBlank', route => route.fulfill({ status: 422 }), { times: 1 })
  await newButton(page).click()
  const field = page.locator('[data-pending-hero] [data-composer-input]')
  await field.fill('Not lost')
  await page.locator('[data-pending-hero]').getByRole('button', { name: 'Retry' }).waitFor({ timeout: 5000 })
  if (process.env.DSH_UI_REVIEW_OUTPUT) {
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.setViewportSize({ width: 480, height: 720 })
    await page.mouse.click(450, 200)
    await field.click()
    await page.screenshot({ path: join(process.env.DSH_UI_REVIEW_OUTPUT, 'retry.png'), animations: 'disabled' })
    await page.setViewportSize({ width: 1680, height: 1000 })
  }
  await field.press('Escape')
  await editor(page).waitFor()
  expect(await selected(page)).toBe(id)
  await expectInput(page, '')
  // Global New restores the remembered preset. Only the explicit workspace target owns the parked input.
  const remembered = await waitForAllocation(page, () => page.keyboard.press('Meta+Alt+KeyN'))
  expect(remembered).not.toBe(id)
  await expectInput(page, '')
  await page.getByText(title, { exact: true }).first().hover({ timeout: 3000 })
  const restored = await create(page)
  expect([id, remembered]).not.toContain(restored)
  await expectInput(page, 'Not lost')
})

it('saves confirmed words after cancelling a long composition without advertising an error', async () => {
  const { scaffold, pages: [first, other], check } = await windows()
  const id = await create(first)
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const ime = await first.context().newCDPSession(first)
  const compose = (text: string) => ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  const writes: string[] = []
  first.on('request', (request) => {
    if (request.url().endsWith('/api/session/writeDraft')) writes.push(request.postData() ?? '')
  })
  await editor(first).click()
  const alerts = await first.evaluateHandle(() => {
    const observed: string[] = []
    const observer = new MutationObserver((changes) => {
      for (const change of changes) {
        if (change.oldValue === 'error' || (change.oldValue === 'true' && (change.target as Element).hasAttribute('data-draft-indicator'))) {
          observed.push(change.attributeName ?? '')
        }
      }
    })
    observer.observe(document.body, { subtree: true, attributeOldValue: true, attributeFilter: ['data-draft-status', 'aria-expanded'] })
    return { observer, observed }
  })
  for (const [pinyin, word] of [['kuai', '快'], ['su', '速'], ['shu', '输'], ['ru', '入']] as const) {
    await compose(pinyin)
    await ime.send('Input.insertText', { text: word })
  }
  await compose('quxiao')
  await first.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 650)))
  expect(await first.locator('[data-draft-status="error"], [data-draft-indicator][aria-expanded="true"]').count()).toBe(0)
  expect(writes).toEqual([])
  await compose('')
  await expectInput(first, '快速输入')
  await openDraft(other, id, scaffold)
  await expectInput(other, '快速输入')
  expect(writes).toHaveLength(1)
  expect(writes[0]).not.toContain('quxiao')
  expect(await alerts.evaluate(({ observer, observed }) => { observer.disconnect(); return observed })).toEqual([])
  await alerts.dispose()
  check()
})

it('delays the save failure notice and clears it after a manual retry', async () => {
  const { scaffold, pages: [first, other], check } = await windows()
  const id = await create(first)
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const requests = { read: 0, write: 0 }
  first.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.endsWith('/api/session/readDraft')) requests.read++
    if (path.endsWith('/api/session/writeDraft')) requests.write++
  })
  await first.route('**/api/session/writeDraft', route => route.fulfill({ status: 422 }), { times: 1 })
  const start = await first.evaluate(() => performance.now())
  await editor(first).fill('主动重试')
  await first.locator('[data-draft-status="error"]').waitFor({ state: 'attached', timeout: 5000 })
  const indicator = first.locator('[data-draft-tone="error"] [data-draft-indicator]')
  const progress = first.locator('[data-draft-progress]')
  const retry = first.getByRole('button', { name: 'Retry', exact: true })
  expect(await indicator.isVisible()).toBe(false)
  await indicator.waitFor({ timeout: 10_000 })
  expect(await first.evaluate(() => performance.now()) - start).toBeGreaterThanOrEqual(5000)
  expect((await indicator.innerText()).trim()).not.toBe('')
  expect(await indicator.innerText()).toContain('Draft could not be saved')
  expect(await indicator.getAttribute('aria-expanded')).toBe('false')
  await indicator.focus()
  await first.keyboard.press('Enter')
  await expect.poll(() => indicator.getAttribute('aria-expanded')).toBe('true')
  await first.keyboard.press('Escape')
  await expect.poll(() => indicator.getAttribute('aria-expanded')).toBe('false')
  expect(await indicator.evaluate(el => document.activeElement === el)).toBe(true)
  await indicator.click()
  await expect.poll(() => indicator.getAttribute('aria-expanded')).toBe('true')
  const panel = first.locator(`[id="${await indicator.getAttribute('aria-controls')}"]`)
  await panel.getByRole('status').filter({ hasText: 'Draft could not be saved' }).waitFor({ timeout: 5000 })
  const expectBusy = async (message: string) => {
    expect(await indicator.isVisible()).toBe(true)
    expect(await indicator.innerText()).toContain(message)
    await progress.waitFor({ timeout: 2000 })
    expect(await progress.innerText()).toContain('Retrying…')
    expect(await first.locator('[data-draft-status][data-draft-retrying]').count()).toBe(1)
    expect(await indicator.getAttribute('aria-expanded')).toBe('true')
    expect(await panel.isVisible()).toBe(true)
    await expect.poll(() => retry.getAttribute('aria-busy')).toBe('true')
    expect(await retry.isDisabled()).toBe(true)
  }
  const expectRetryable = async (message: string) => {
    await expect.poll(async () => (await indicator.innerText()).includes(message), { timeout: 2000 }).toBe(true)
    await expect.poll(() => progress.count(), { timeout: 2000 }).toBe(0)
    await expect.poll(() => retry.isDisabled()).toBe(false)
    expect(await retry.getAttribute('aria-busy')).toBeNull()
    expect(await indicator.getAttribute('aria-expanded')).toBe('true')
    expect(await panel.getByRole('status').innerText()).toContain(message)
    expect(await first.locator('[data-draft-status][data-draft-retrying]').count()).toBe(0)
  }
  const pressBusyRetry = async () => {
    await retry.dispatchEvent('click')
    await retry.evaluate((button: HTMLButtonElement) => { button.click() })
  }
  // Hold one draft request until its release, cleaning up an unheld route if an assertion fails first.
  const holdDraft = async (endpoint: 'readDraft' | 'writeDraft', outcome: 'fail' | 'pass') => {
    const pattern = `**/api/session/${endpoint}`
    const arrived = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const finished = Promise.withResolvers<undefined>()
    let reached = false
    let released = false
    await first.route(pattern, async (route) => {
      reached = true
      arrived.resolve(undefined)
      await release.promise
      if (outcome === 'fail') await route.fulfill({ status: 422 })
      else await route.continue()
      finished.resolve(undefined)
    }, { times: 1 })
    return {
      arrived: arrived.promise,
      release: async () => {
        if (released) return
        released = true
        release.resolve(undefined)
        if (reached) await finished.promise
        else await first.unroute(pattern)
      },
    }
  }
  let reads = requests.read
  let writes = requests.write
  // Hold readDraft: the alert, open details and progress stay, and repeated clicks add no requests.
  const readHold = await holdDraft('readDraft', 'fail')
  try {
    await retry.click({ timeout: 5000 })
    await readHold.arrived
    await expectBusy('Draft could not be saved')
    await pressBusyRetry()
    await readHold.release()
    await expectRetryable('Draft could not be loaded')
    expect(requests.read).toBe(reads + 1)
    expect(requests.write).toBe(writes)
  } finally { await readHold.release() }
  // Hold writeDraft after a successful read: the alert and progress stay until the write fails.
  reads = requests.read
  writes = requests.write
  const writeHold = await holdDraft('writeDraft', 'fail')
  try {
    await retry.click({ timeout: 5000 })
    await writeHold.arrived
    await expectBusy('Draft could not be loaded')
    await pressBusyRetry()
    await writeHold.release()
    await expectRetryable('Draft could not be saved')
    expect(requests.read).toBe(reads + 1)
    expect(requests.write).toBe(writes + 1)
  } finally { await writeHold.release() }
  // Hold the successful write: the alert clears only after the Host confirms it.
  reads = requests.read
  writes = requests.write
  const finalHold = await holdDraft('writeDraft', 'pass')
  try {
    await retry.click({ timeout: 5000 })
    await finalHold.arrived
    await expectBusy('Draft could not be saved')
    await pressBusyRetry()
    await finalHold.release()
    await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 5000 })
    await expect.poll(() => first.locator('[data-draft-indicator]').count(), { timeout: 5000 }).toBe(0)
    expect(await first.locator('[data-draft-status][data-draft-retrying]').count()).toBe(0)
    expect(await first.locator('[data-draft-progress]').count()).toBe(0)
    expect(requests.read).toBe(reads + 1)
    expect(requests.write).toBe(writes + 1)
  } finally { await finalHold.release() }
  await openDraft(other, id, scaffold)
  await expectInput(other, '主动重试')
  check()
})

it.each([false, true])('recovers a transient draft write without duplicating an acknowledged revision, persisted: %s', async (persisted) => {
  const { scaffold, pages: [first, other], check } = await windows()
  const id = await create(first)
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  let writes = 0
  await first.route('**/api/session/writeDraft', async (route) => {
    if (++writes > 1) return route.continue()
    if (persisted) await route.fetch()
    await route.fulfill({ status: 503, body: 'temporarily unavailable' })
  })
  const failure = first.waitForResponse(response => response.url().endsWith('/api/session/writeDraft') && response.status() === 503)
  const notices = await first.evaluateHandle(() => {
    let shown = false
    const observer = new MutationObserver((changes) => {
      for (const change of changes) {
        for (const node of Array.from(change.addedNodes)) {
          if (node instanceof Element && (node.matches('[data-draft-indicator]') || node.querySelector('[data-draft-indicator]'))) shown = true
        }
      }
    })
    observer.observe(document.body, { subtree: true, childList: true })
    return () => { observer.disconnect(); return shown }
  })
  await editor(first).fill('跨设备恢复草稿')
  await failure
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 5000 })
  expect(await notices.evaluate(stop => stop())).toBe(false)
  await notices.dispose()
  await openDraft(other, id, scaffold)
  await expectInput(other, '跨设备恢复草稿')
  expect(writes).toBe(persisted ? 1 : 2)
  check()
})

it('preserves Chinese text and UTF-16 cursor offsets across edits from either browser', async () => {
  const { scaffold, pages: [first, other], check } = await windows()
  const id = await create(first)
  await editor(first).click()
  await first.keyboard.insertText('中文🌱草稿')
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 5_000 })
  await openDraft(other, id, scaffold)
  await expectInput(other, '中文🌱草稿')
  await editor(other).press('End')
  await other.keyboard.press('ArrowLeft')
  await other.keyboard.press('ArrowLeft')
  await other.keyboard.insertText('共享')
  await expectInput(other, '中文🌱共享草稿')
  await expectInput(first, '中文🌱共享草稿')
  await editor(first).press('End')
  await first.keyboard.insertText('，继续')
  await expectInput(other, '中文🌱共享草稿，继续')
  check()
})

async function pasteRedImage(page: Page) {
  const image = await readFile(new URL('../../../snapshots/session/read-image/workspace/red.png', import.meta.url))
  await editor(page).evaluate((el, bytes) => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([new Uint8Array(bytes)], 'red.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, [...image])
  return image
}

it('reuses a pasted image receipt and restores the shared draft in an independent browser', async () => {
  const { scaffold, pages: [first, other], check } = await replay('Image received')
  const id = await create(first)
  const read = () => scaffold.ctx.sessionController.readDraft({ sessionId: brandString<SessionId>(id) }, new AbortController().signal)
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 10_000 })
  const blobs: unknown[] = []
  let uploads = 0
  first.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.endsWith('/api/session/uploadFileBinary')) uploads++
    if (path.endsWith('/api/session/draftBlob')) {
      const envelope = request.postDataJSON() as { payload: { args: { request: unknown } } }
      blobs.push(envelope.payload.args.request)
    }
  })
  await editor(first).fill('Review image')
  const image = await pasteRedImage(first)
  await first.locator('button[aria-busy="false"]', { has: first.getByRole('img', { name: 'red.png' }) }).waitFor({ timeout: 10_000 })
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 10_000 })
  const saved = await read()
  expect(saved.attachmentCount).toBe(1)
  expect(saved.generation).toBeTypeOf('string')
  const document = JSON.parse(saved.document) as { attachments: { blobId: string }[] }
  await openDraft(other, id, scaffold)
  await expectInput(other, 'Review image')
  const rail = other.getByRole('group', { name: 'Pending attachments' })
  const restored = await rail.locator('img').evaluate(async (img: HTMLImageElement) => {
    await img.decode()
    return [...new Uint8Array(await (await fetch(img.src)).arrayBuffer())]
  }, undefined, { timeout: 10_000 })
  expect(restored).toEqual([...image])
  const [prompt] = await Promise.all([first.waitForRequest('**/api/session/prompt'), send(scaffold, first, id)])
  const { payload } = prompt.postDataJSON() as { payload: { args: { request: { content: { type: string; receiptId?: string }[] } } } }
  const receiptId = payload.args.request.content.find(part => part.type === 'file')?.receiptId
  if (!receiptId) throw new Error('Sent image has no receipt')
  expect(saved.document).not.toContain(receiptId)
  await expectInput(other, '')
  await expect.poll(() => rail.locator('img').count()).toBe(0)
  await expect.poll(read).toMatchObject({ document: '', attachmentCount: 0 })
  expect(uploads).toBe(1)
  expect(blobs).toHaveLength(1)
  expect.soft(blobs[0]).not.toHaveProperty('data')
  expect(blobs[0]).toMatchObject({
    sessionId: id, draftGeneration: saved.generation, blobId: document.attachments[0]!.blobId, offset: 0, total: image.length,
    imageReceipt: { receiptId, sha256: createHash('sha256').update(image).digest('hex'), mediaType: 'image/png' },
  })
  check()
})

it.each(['draftBlob', 'uploadFileBinary'] as const)('waits for a pasted image when %s finishes last on an older Host', async (last) => {
  const { scaffold, pages: [page], seed, check } = await replay('Initial answer', 'Image received')
  await page.route('**/api/session/readDraft', async (route) => {
    const response = await route.fetch()
    const json = await response.json() as { result: { value?: { imageReceiptReuse?: boolean } } }
    if (json.result.value) delete json.result.value.imageReceiptReuse
    await route.fulfill({ response, json })
  })
  const source = seed.agent.session
  source.append('turn/start', { turn: 1 })
  source.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Source' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await scaffold.ctx.sessionController.rename({ sessionId: seed.agent.id, title: 'DraftSource' })
  const id = await create(page)
  await editor(page).fill('Initial message')
  await send(scaffold, page, id)
  const input = editor(page)
  await input.click()
  await page.keyboard.insertText('Compare @DraftSource')
  await page.getByRole('option', { name: /DraftSource/ }).click({ timeout: 10_000 })
  const reference = input.locator('[data-composer-chip]')
  await expect.poll(() => reference.allTextContents()).toEqual(['DraftSource'])
  await page.setViewportSize({ width: 390, height: 844 })

  const release = Promise.withResolvers<undefined>()
  const thumb = page.locator('button', { has: page.getByRole('img', { name: 'red.png' }) })
  const sendButton = page.getByRole('button', { name: 'Send message', exact: true })
  const cancel = page.getByRole('button', { name: 'Cancel send', exact: true })
  const prompts: string[] = []
  const chunks: unknown[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/api/session/prompt')) prompts.push(request.postData() ?? '')
    if (new URL(request.url()).pathname.endsWith('/api/session/draftBlob')) chunks.push(request.postDataJSON())
  })
  let held = false
  await page.route(url => url.pathname.endsWith(`/api/session/${last}`), async (route) => {
    held = true
    await release.promise
    await route.continue()
  })
  try {
    const first = last === 'draftBlob' ? 'uploadFileBinary' : 'draftBlob'
    const completed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/api/session/${first}`), { timeout: 10_000 })
    await pasteRedImage(page)
    expect((await completed).ok()).toBe(true)
    await expect.poll(() => held, { timeout: 10_000 }).toBe(true)
    if (last === 'uploadFileBinary') await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 10_000 })
    expect.soft(await thumb.getAttribute('aria-busy', { timeout: 5000 })).toBe('true')
    if (last === 'draftBlob') await sendButton.click({ timeout: 5000 })
    else await input.press('Enter')
    const output = process.env.DSH_UI_REVIEW_OUTPUT
    if (output && last === 'draftBlob') await page.screenshot({ path: join(output, 'image-wait.png') })
    await cancel.waitFor({ timeout: 5000 })
    await input.press('Enter')
    expect(await cancel.isVisible()).toBe(true)
    expect(await reference.allTextContents()).toEqual(['DraftSource'])
    expect(prompts).toHaveLength(0)
    if (last === 'uploadFileBinary') {
      await cancel.click()
      await sendButton.waitFor({ timeout: 5000 })
    }
  } finally {
    release.resolve(undefined)
  }
  if (last === 'uploadFileBinary') {
    await expect.poll(() => thumb.getAttribute('aria-busy', { timeout: 5000 })).toBe('false')
    expect(await reference.allTextContents()).toEqual(['DraftSource'])
    expect(prompts).toHaveLength(0)
    await sendButton.click()
  }
  await page.getByText('Image received', { exact: true }).first().waitFor({ timeout: 15_000 })
  await expectInput(page, '')
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain(id)
  expect(prompts[0]).toContain('Compare')
  expect(prompts[0]).toContain('DraftSource')
  expect(prompts[0]).toContain('receiptId')
  expect(chunks[0]).toHaveProperty('payload.args.request.data', expect.any(String))
  expect(chunks[0]).not.toHaveProperty('payload.args.request.imageReceipt')
  check()
})

it('restores pending files and decodes the uploaded image in both independent browsers', async () => {
  const { scaffold, pages: [first, other], check } = await windows()
  const id = await create(first)
  const rail = (page: Page) => page.getByRole('group', { name: 'Pending attachments' })
  const image = await readFile(new URL('../../../snapshots/session/read-image/workspace/red.png', import.meta.url))
  await first.locator('input[type="file"]').setInputFiles([
    { name: 'first.txt', mimeType: 'text/plain', buffer: Buffer.from('来自第一个窗口') },
    { name: 'red.png', mimeType: 'image/png', buffer: image },
  ])
  await rail(first).getByTitle('first.txt').waitFor({ timeout: 10_000 })
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 15_000 })
  await openDraft(other, id, scaffold)
  await rail(other).getByTitle('first.txt').waitFor({ timeout: 10_000 })
  await rail(other).locator('img').evaluate(async (img: HTMLImageElement) => { await img.decode() }, undefined, { timeout: 10_000 })
  await other.locator('input[type="file"]').setInputFiles({ name: 'second.txt', mimeType: 'text/plain', buffer: Buffer.from('来自第二个窗口') })
  await rail(first).getByTitle('second.txt').waitFor({ timeout: 15_000 })
  for (const page of [first, other]) {
    expect(await rail(page).locator(':scope > *').count()).toBe(3)
    expect(await selected(page)).toBe(id)
  }
  check()
})

it('allocates separate sessions when two independent windows click New in the same workspace', async () => {
  const { pages, workspace, check } = await windows()
  const ids = await Promise.all(pages.map(create))
  for (const id of ids) expect(workspace.sessionIds).toContain(id)
  expect(ids[0]).not.toBe(ids[1])
  check()
})

it('opens a writable fresh composer on the first and subsequent workspace clicks', async () => {
  const scaffold = await launchWebScaffold({})
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const check = watchConsole(page)
  const checkStartup = await openEmptyHost(page, scaffold)
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd, title)
  const seen = new Set<string>()
  for (let i = 0; i < 4; i++) {
    await page.getByText(title, { exact: true }).first().hover({ timeout: 15_000 })
    const previous = await selected(page)
    const count = scaffold.ctx.agents.list().length
    if (i === 0) {
      checkStartup()
      expect(previous).toBeUndefined()
    }
    // Measure from the actual click, excluding Playwright's pointer travel and actionability waits.
    await newButton(page).evaluate((button) => {
      button.addEventListener('click', () => { performance.mark('draft-new-click') }, { once: true, capture: true })
    })
    await newButton(page).click({ timeout: 10_000 })
    const timing = await page.waitForFunction((oldId) => {
      const id = (JSON.parse(localStorage.getItem('dsh.sessions.current') ?? '{}') as { sessionId?: string }).sessionId
      const box = document.querySelector<HTMLElement>('[data-composer-input][contenteditable="true"]')
      if (!id || oldId === id || !box || box.textContent || !box.getClientRects().length || box.closest('[inert]')) return null
      return { id, ms: performance.measure('draft-editor-ready', 'draft-new-click').duration }
    }, previous, { timeout: 15_000 })
    const result = await timing.jsonValue()
    if (!result) throw new Error('The new editor was not ready')
    const { id, ms } = result
    const after = scaffold.ctx.agents.list().length
    expect(workspace.sessionIds).toContain(id)
    expect(seen.has(id)).toBe(false)
    seen.add(id)
    await editor(page).fill(`draft ${i}`)
    await expectInput(page, `draft ${i}`)
    await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 10_000 })
    console.log('draft-open', { index: i, ms, before: count, after, synced: scaffold.ctx.agents.list().length })
  }
  expect(check.pageErrors).toEqual([])
  expect(check.warnings).toEqual([])
})

it('keeps a saved draft bound to its exact session across new and back navigation', async () => {
  const { scaffold, pages: [first, other], workspace, check } = await windows()
  const original = await create(first)
  await editor(first).fill('草稿 A')
  let allocations = 0
  first.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/session/allocateBlank') allocations++
  })
  await editor(first).blur()
  await first.getByRole('button', { name: 'New session', exact: true }).filter({ hasText: 'New Session' }).click({ timeout: 5_000 })
  await expect.poll(() => editor(first).evaluate(el => document.activeElement === el)).toBe(true)
  await expectInput(first, '草稿 A')
  expect(await selected(first)).toBe(original)
  expect(allocations).toBe(0)
  await first.getByText(title, { exact: true }).first().hover({ timeout: 3000 })
  const next = await create(first)
  expect(next).not.toBe(original)
  expect(allocations).toBe(1)
  expect(workspace.sessionIds).toContain(next)
  await expectInput(first, '')
  await editor(first).fill('草稿 B')
  await first.getByTestId('draft-back').click()
  await expect.poll(() => selected(first)).toBe(original)
  await expect.poll(() => first.getByTestId('draft-back').count()).toBe(0)
  await expectInput(first, '草稿 A')
  expect(await selected(other)).toBeUndefined()
  await openDraft(other, next, scaffold)
  await expectInput(other, '草稿 B')
  expect(await selected(other)).toBe(next)
  expect(await selected(first)).toBe(original)
  expect(allocations).toBe(1)
  check()
})

async function send(scaffold: WebScaffold, page: Page, id: string) {
  const sendButton = page.getByRole('button', { name: 'Send message', exact: true })
  await sendButton.waitFor({ timeout: 10_000 })
  const [actual] = await Promise.all([scaffold.whenTurnSettled(), sendButton.click()])
  expect(actual).toBe(id)
  await expectInput(page, '')
}

async function replayOptions(...answers: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-draft-replay-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const replayOverride = join(dir, 'replay.override.json')
  await writeFile(replayOverride, JSON.stringify(answers.map(text => ({
    kind: 'chunks', chunks: [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  }))))
  return { replayFixture: join(dir, 'override-only.jsonl'), replayOverride }
}

async function replay(...answers: string[]) {
  return windows(await replayOptions(...answers))
}

it.each([false, true])('protects offline edits after the other browser sends, reload before reconnect: %s', async (reload) => {
  let offline = false
  let sockets: WebSocketRoute[] = []
  const { scaffold, pages: [first, other], check } = await windows(await replayOptions('Only the previous version was sent'), async (page) => {
    await page.routeWebSocket(url => url.pathname.endsWith('/api/remote.mux'), async (client) => {
      if (offline) {
        await client.close({ code: 1012, reason: 'offline draft scenario' })
        return
      }
      sockets = [client, client.connectToServer()]
    })
  })
  const id = await create(first)
  const base = '分析项目'
  const addition = '，只分析，不改代码'
  await editor(first).fill(base)
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 5_000 })
  await openDraft(other, id, scaffold)
  await expectInput(other, base)
  expect(await selected(first)).toBe(id)
  expect(sockets).toHaveLength(2)
  offline = true
  await Promise.all(sockets.map(socket => socket.close({ code: 1012, reason: 'offline draft scenario' })))
  await first.locator('[data-draft-status="local"]').waitFor({ state: 'attached', timeout: 10_000 })
  await editor(first).fill(base + addition, { timeout: 5_000 })
  await expectInput(first, base + addition)
  expect(await selected(first)).toBe(id)
  await expectInput(other, base)
  await send(scaffold, other, id)
  await other.getByText('Only the previous version was sent', { exact: true }).first().waitFor({ timeout: 10_000 })
  if (reload) await first.reload({ waitUntil: 'commit' })
  offline = false
  const conflict = first.locator('[data-draft-status="conflict"]')
  await conflict.waitFor({ state: 'attached', timeout: 20_000 })
  await conflict.locator('[data-draft-indicator][aria-expanded="true"]').waitFor({ timeout: 2000 })
  expect(await conflict.innerText()).toContain('Another device sent the previous version. Your changes were not sent.')
  expect(await conflict.innerText()).toContain(base + addition)
  expect(await selected(first)).toBe(id)
  await expectInput(other, '')
  if (reload) {
    // Rotate with a real conflict already open. Its recovery actions must stay reachable.
    const details = conflict.locator('[role="status"]').locator('..')
    for (const size of [{ width: 320, height: 568 }, { width: 844, height: 390 }]) {
      await first.setViewportSize(size)
      await expect.poll(() => details.evaluate((node) => {
        const box = node.getBoundingClientRect()
        return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth
          && box.height > 30 && node.scrollWidth <= node.clientWidth
      })).toBe(true)
    }
  }
  await conflict.getByRole('button', { name: 'Restore additions only' }).click({ timeout: 5_000 })
  await expectInput(first, addition)
  await expectInput(other, addition)
  check(true)
})

it('sends B while another viewer edits A and returns to the latest version of A', async () => {
  const { scaffold, pages: [first, other], check } = await replay('Answer in B')
  const original = await create(first)
  await editor(first).fill('保留草稿 A')
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 5_000 })
  await openDraft(other, original, scaffold)
  await expectInput(other, '保留草稿 A')
  await newButton(first).click()
  await expect.poll(() => selected(first), { timeout: 5_000 }).toSatisfy(id => !!id && id !== original)
  const next = (await selected(first))!
  await expectInput(first, '')
  expect(await selected(other)).toBe(original)
  await editor(other).fill('另一窗口更新了草稿 A')
  await other.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 5_000 })
  await editor(first).fill('仅发送 B')
  await send(scaffold, first, next)
  await first.getByText('Answer in B', { exact: true }).first().waitFor({ timeout: 10_000 })
  await first.getByTestId('draft-back').click({ timeout: 10_000 })
  await expect.poll(() => selected(first)).toBe(original)
  await expectInput(first, '另一窗口更新了草稿 A')
  await expectInput(other, '另一窗口更新了草稿 A')
  expect(await selected(other)).toBe(original)
  check()
})

it('shares an unsent follow-up when the second window restores an existing conversation', async () => {
  const { scaffold, pages: [first, other], check } = await replay('Existing answer')
  const original = await create(first)
  await editor(first).fill('Draft follow-up example')
  await send(scaffold, first, original)
  await first.getByText('Existing answer', { exact: true }).first().waitFor({ timeout: 10_000 })
  // Use the existing startup restoration path independently of the draft picker.
  await other.evaluate((sessionId) => { localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId })) }, original)
  await other.reload()
  await expect.poll(() => selected(other)).toBe(original)
  await other.getByText('Existing answer', { exact: true }).first().waitFor({ timeout: 10_000 })
  await editor(first).fill('追问尚未发送')
  await expectInput(other, '追问尚未发送')
  await editor(other).fill('追问已在另一窗口编辑')
  await expectInput(first, '追问已在另一窗口编辑')
  check()
})

it('shares the same composer between isolated browsers before and after the first turn', async () => {
  const { scaffold, pages: [first, other], check } = await replay('First answer', 'Second answer')
  const original = await create(first)
  await editor(first).fill('第一条消息')
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 5_000 })
  await openDraft(other, original, scaffold)
  await expectInput(other, '第一条消息')
  await editor(other).fill('第一条消息，已修改')
  await expectInput(first, '第一条消息，已修改')
  await send(scaffold, first, original)
  await expectInput(other, '')
  await other.getByText('First answer', { exact: true }).first().waitFor()
  await editor(first).fill('继续追问')
  await expectInput(other, '继续追问')
  await first.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 5000 })
  expect(await first.locator('[data-draft-indicator]').count()).toBe(0)
  const cardWidth = await editor(first).evaluate(node => node.closest('[data-composer-card]')!.getBoundingClientRect().width)
  expect((await editor(first).boundingBox())!.width).toBeCloseTo(cardWidth - 4, 0)
  await send(scaffold, other, original)
  await expectInput(first, '')
  await first.getByText('Second answer', { exact: true }).first().waitFor()
  expect(await selected(first)).toBe(original)
  expect(await selected(other)).toBe(original)
  check()
})

const attachmentRail = (page: Page) => page.getByRole('group', { name: 'Pending attachments' })
// The 32x32 red PNG from the Mac repro, kept byte-identical to compare restored bytes exactly.
const RED_RETRY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAK0lEQVR42u3OIQEAAAwEoetfeovxBoGnq1tKQEBAQEBAQEBAQEBAQEBgHXhUDfhqeP5ugAAAACp0RVh0Q29tbWVudAB4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4D5e0UgAAAABJRU5ErkJggg==', 'base64')

async function pasteImageBytes(page: Page, name: string, bytes: Uint8Array) {
  await editor(page).evaluate((el, payload) => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([new Uint8Array(payload.bytes)], payload.name, { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, { name, bytes: [...bytes] })
}

async function syntheticPng(page: Page, fill: string, width = 40, height = 24): Promise<Buffer> {
  const encoded = await page.evaluate(({ fill, width, height }) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Missing canvas context')
    context.fillStyle = fill
    context.fillRect(0, 0, width, height)
    context.fillStyle = '#ffffff'
    context.fillRect(2, 2, Math.max(1, width - 4), 3)
    return canvas.toDataURL('image/png').split(',')[1] ?? ''
  }, { fill, width, height })
  return Buffer.from(encoded, 'base64')
}

async function imageBytes(locator: Locator): Promise<number[]> {
  return locator.evaluate(async (img: HTMLImageElement) => {
    await img.decode()
    return [...new Uint8Array(await (await fetch(img.src)).arrayBuffer())]
  })
}

interface HostDraftRow {
  draft: { text: string }
  attachments: { key: string; blobId: string; name: string; size: number; loaded: number }[]
}

function parseHostDraft(document: string): HostDraftRow {
  if (document === '') return { draft: { text: '' }, attachments: [] }
  return JSON.parse(document) as HostDraftRow
}

function readHostDraft(scaffold: WebScaffold, id: string) {
  return scaffold.ctx.sessionController.readDraft({ sessionId: brandString<SessionId>(id) }, new AbortController().signal)
}

async function waitForHostDraft(scaffold: WebScaffold, id: string,
  accept: (row: Awaited<ReturnType<typeof readHostDraft>>) => boolean, timeout = 20_000) {
  await expect.poll(async () => accept(await readHostDraft(scaffold, id)), { timeout }).toBe(true)
  return readHostDraft(scaffold, id)
}

async function readHostAttachment(scaffold: WebScaffold, id: string, blobId: string): Promise<Buffer> {
  const value = await scaffold.ctx.sessionController.draftBlob({
    sessionId: brandString<SessionId>(id), blobId, offset: 0,
  }, new AbortController().signal)
  if (value.data === undefined) throw new Error('The Host draft attachment returned no bytes')
  return Buffer.from(value.data, 'base64')
}

async function indexedFileBytes(page: Page): Promise<number[][]> {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('dsh-queue-edit-images', 1)
      request.onupgradeneeded = () => { request.result.createObjectStore('files') }
      request.onsuccess = () => { resolve(request.result) }
      request.onerror = () => { reject(request.error ?? new Error('Draft image database could not open')) }
    })
    try {
      const lists = await new Promise<File[][]>((resolve, reject) => {
        const request = database.transaction('files', 'readonly').objectStore('files').getAll()
        request.onsuccess = () => { resolve(request.result as File[][]) }
        request.onerror = () => { reject(request.error ?? new Error('Draft image files could not be read')) }
      })
      const bytes: number[][] = []
      for (const files of lists) {
        for (const file of files) bytes.push([...new Uint8Array(await file.arrayBuffer())])
      }
      return bytes
    } finally { database.close() }
  })
}

async function draftHistorySummary(page: Page): Promise<{ entries: number; blobs: number; bytes: number }> {
  return page.evaluate(async () => {
    const databases = await indexedDB.databases()
    if (!databases.some(row => row.name === 'dsh-draft-history')) return { entries: 0, blobs: 0, bytes: 0 }
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('dsh-draft-history')
      request.onsuccess = () => { resolve(request.result) }
      request.onerror = () => { reject(request.error ?? new Error('Draft history database could not open')) }
    })
    try {
      const entries = await new Promise<number>((resolve, reject) => {
        const request = database.transaction('entries', 'readonly').objectStore('entries').count()
        request.onsuccess = () => { resolve(request.result) }
        request.onerror = () => { reject(request.error ?? new Error('Draft history entries could not be counted')) }
      })
      const blobs = await new Promise<{ size: number }[]>((resolve, reject) => {
        const request = database.transaction('blobs', 'readonly').objectStore('blobs').getAll()
        request.onsuccess = () => { resolve(request.result as { size: number }[]) }
        request.onerror = () => { reject(request.error ?? new Error('Draft history blobs could not be read')) }
      })
      return { entries, blobs: blobs.length, bytes: blobs.reduce((sum, row) => sum + row.size, 0) }
    } finally { database.close() }
  })
}

function holdNextWrite(page: Page) {
  const reached = Promise.withResolvers<undefined>()
  const gate = Promise.withResolvers<undefined>()
  let waiting = true
  onTestFinished(() => {
    waiting = false
    gate.resolve(undefined)
  })
  return {
    install: () => page.route('**/api/session/writeDraft', async (route) => {
      if (!waiting) return route.continue()
      waiting = false
      reached.resolve(undefined)
      await gate.promise
      try {
        await route.continue()
      } catch (error) {
        if (!page.isClosed()) throw error
      }
    }),
    reached: reached.promise,
    release: () => {
      waiting = false
      gate.resolve(undefined)
    },
  }
}

async function captureReviewScreens(page: Page, name: string) {
  const dir = process.env.DSH_UI_REVIEW_OUTPUT
  if (!dir) return
  await mkdir(dir, { recursive: true })
  const viewport = page.viewportSize() ?? { width: 1680, height: 1000 }
  try {
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(size)
        await page.evaluate(async () => {
          await document.fonts.ready
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
          })
        })
        await page.screenshot({ path: join(dir, `${name}-${colorScheme}-${size.width}.png`), animations: 'disabled' })
      }
    }
  } finally {
    await page.emulateMedia({ colorScheme: 'light' })
    await page.setViewportSize(viewport)
  }
}

it('restores a text and image draft byte-for-byte from browser storage across reload', async () => {
  const { scaffold, pages: [page], tripwires, check } = await windows()
  const id = await create(page)
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 10_000 })
  let blocked = true
  const block = (route: Route) => blocked
    ? route.fulfill({ status: 503, body: 'temporarily unavailable' })
    : route.continue()
  await page.route('**/api/session/writeDraft', block)
  await page.route('**/api/session/draftBlob', block)
  const text = '刷新后恢复草稿文字与图片'
  const image = await readFile(new URL('../../../snapshots/session/read-image/workspace/red.png', import.meta.url))
  await editor(page).fill(text)
  await pasteImageBytes(page, 'red.png', image)
  await expectInput(page, text)
  const railImage = attachmentRail(page).getByRole('img', { name: 'red.png' })
  await railImage.waitFor({ timeout: 10_000 })
  await expect.poll(async () => (await indexedFileBytes(page))
    .some(bytes => bytes.length === image.length && bytes.every((value, index) => value === image[index])), { timeout: 10_000 }).toBe(true)
  expect((await readHostDraft(scaffold, id)).document).toBe('')
  const warningsBeforeReload = tripwires[0]!.warnings.length
  await page.reload({ waitUntil: 'commit' })
  await editor(page).waitFor({ timeout: 15_000 })
  await expectInput(page, text)
  await railImage.waitFor({ timeout: 10_000 })
  expect(await imageBytes(railImage)).toEqual([...image])
  expect((await readHostDraft(scaffold, id)).document).toBe('')
  blocked = false
  await page.evaluate(() => { window.dispatchEvent(new Event('online')) })
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 20_000 })
  const saved = await waitForHostDraft(scaffold, id, row => row.attachmentCount === 1 && row.document.includes(text)
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== ''))
  const savedDocument = parseHostDraft(saved.document)
  expect(savedDocument.draft.text).toBe(text)
  expect(savedDocument.attachments).toHaveLength(1)
  expect(savedDocument.attachments[0]).toMatchObject({ name: 'red.png', size: image.length, loaded: image.length })
  expect(await readHostAttachment(scaffold, id, savedDocument.attachments[0]!.blobId)).toEqual(image)
  acknowledgeReloadConnectionLoss(tripwires[0]!, warningsBeforeReload)
  check()
})

it('freezes a text and image conflict, saves the chosen local version and preserves original bytes', async () => {
  const { scaffold, pages: [local, remote], check } = await windows()
  const id = await create(local)
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 10_000 })
  const baseImage = await readFile(new URL('../../../snapshots/session/read-image/workspace/red.png', import.meta.url))
  const localImage = await syntheticPng(local, '#1e78d2')
  const remoteImage = await syntheticPng(remote, '#dc3c28')
  const baseText = '基础草稿文字'
  await editor(local).fill(baseText)
  await pasteImageBytes(local, 'base.png', baseImage)
  await waitForHostDraft(scaffold, id, row => row.attachmentCount === 1 && row.document.includes(baseText)
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== ''))
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 15_000 })
  await openDraft(remote, id, scaffold)
  await expectInput(remote, baseText)
  await attachmentRail(remote).getByRole('img', { name: 'base.png' }).waitFor({ timeout: 10_000 })
  const prompts: string[] = []
  for (const page of [local, remote]) {
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/api/session/prompt')) prompts.push('prompt')
    })
  }
  const hold = holdNextWrite(local)
  await hold.install()
  const localText = '本机并发改写的文字'
  await editor(local).fill(localText)
  await pasteImageBytes(local, 'local.png', localImage)
  await hold.reached
  const remoteText = '远端并发改写的文字'
  await editor(remote).fill(remoteText)
  await pasteImageBytes(remote, 'remote.png', remoteImage)
  const remoteDraft = await waitForHostDraft(scaffold, id, row => row.attachmentCount === 2 && row.document.includes(remoteText)
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== ''))
  hold.release()
  const conflict = local.locator('[data-draft-status="conflict"]')
  await conflict.waitFor({ state: 'attached', timeout: 20_000 })
  await conflict.locator('[data-draft-indicator][aria-expanded="true"]').waitFor({ timeout: 5000 })
  const panel = local.locator('[data-draft-panel]')
  const localGroup = panel.locator('[data-draft-conflict-local]')
  const remoteGroup = panel.locator('[data-draft-conflict-remote]')
  await expect.poll(() => localGroup.locator('[data-draft-conflict-preview]').textContent()).toBe(localText)
  await expect.poll(() => remoteGroup.locator('[data-draft-conflict-preview]').textContent()).toBe(remoteText)
  expect(await localGroup.innerText()).toContain('Local version')
  expect(await remoteGroup.innerText()).toContain('Host version')
  expect(await localGroup.locator('[data-draft-conflict-files]').textContent()).toBe('base.png, local.png')
  expect(await remoteGroup.locator('[data-draft-conflict-files]').textContent()).toBe('base.png, remote.png')
  expect(await localGroup.locator('[data-draft-conflict-chars]').textContent()).toBe(`Characters: ${Array.from(localText).length}`)
  expect(await localGroup.locator('[data-draft-conflict-files-count]').textContent()).toBe('Attachments: 2')
  expect(await remoteGroup.locator('[data-draft-conflict-chars]').textContent()).toBe(`Characters: ${Array.from(remoteText).length}`)
  expect(await remoteGroup.locator('[data-draft-conflict-files-count]').textContent()).toBe('Attachments: 2')
  expect(await panel.locator('[data-draft-conflict-sent]').count()).toBe(0)
  expect(await panel.locator('[data-draft-conflict-empty]').count()).toBe(0)
  await captureReviewScreens(local, 'draft-conflict')
  await panel.locator('[data-draft-choice="local"]').click({ timeout: 5000 })
  await Promise.all([
    local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 20_000 }),
    local.getByRole('alert').filter({ hasText: 'Draft changes saved' }).first().waitFor({ timeout: 20_000 }),
  ])
  await local.locator('[data-draft-status="conflict"]').waitFor({ state: 'detached', timeout: 5000 })
  await local.locator('[data-draft-panel]').waitFor({ state: 'detached', timeout: 5000 })
  const saved = await waitForHostDraft(scaffold, id, row => row.version > remoteDraft.version
    && parseHostDraft(row.document).draft.text === localText
    && parseHostDraft(row.document).attachments.length === 2
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== ''))
  const savedDocument = parseHostDraft(saved.document)
  expect(savedDocument.attachments.map(file => file.name)).toEqual(['base.png', 'local.png'])
  for (const [index, original] of [baseImage, localImage].entries()) {
    const row = savedDocument.attachments[index]!
    expect(row).toMatchObject({ size: original.length, loaded: original.length })
    expect(await readHostAttachment(scaffold, id, row.blobId)).toEqual(original)
  }
  await expectInput(remote, localText)
  await expectInput(local, localText)
  for (const page of [local, remote]) {
    for (const [name, original] of [['base.png', baseImage], ['local.png', localImage]] as const) {
      const image = attachmentRail(page).getByRole('img', { name })
      await image.waitFor({ timeout: 10_000 })
      expect(await imageBytes(image)).toEqual([...original])
    }
  }
  expect(prompts).toEqual([])
  check()
})

it('lists saved text-and-image history across reload and restores one without sending', async () => {
  const { scaffold, pages: [local, remote], tripwires, check } = await windows()
  const id = await create(local)
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 10_000 })
  const baseImage = await readFile(new URL('../../../snapshots/session/read-image/workspace/red.png', import.meta.url))
  const savedImage = await syntheticPng(local, '#2d9a5b')
  const remoteImage = await syntheticPng(remote, '#b04ad8')
  const baseText = '历史基础文字'
  await editor(local).fill(baseText)
  await pasteImageBytes(local, 'base.png', baseImage)
  await waitForHostDraft(scaffold, id, row => row.attachmentCount === 1 && row.document.includes(baseText)
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== ''))
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 15_000 })
  await openDraft(remote, id, scaffold)
  await expectInput(remote, baseText)
  await attachmentRail(remote).getByRole('img', { name: 'base.png' }).waitFor({ timeout: 10_000 })
  const prompts: string[] = []
  for (const page of [local, remote]) {
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/api/session/prompt')) prompts.push('prompt')
    })
  }
  const hold = holdNextWrite(local)
  await hold.install()
  const localText = '本机被历史保存的图文'
  await editor(local).fill(localText)
  await pasteImageBytes(local, 'saved.png', savedImage)
  await hold.reached
  const remoteText = '远端覆盖后的文字'
  await editor(remote).fill(remoteText)
  await pasteImageBytes(remote, 'remote.png', remoteImage)
  await waitForHostDraft(scaffold, id, row => row.attachmentCount === 2 && row.document.includes(remoteText)
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== ''))
  hold.release()
  const conflict = local.locator('[data-draft-status="conflict"]')
  await conflict.waitFor({ state: 'attached', timeout: 20_000 })
  await conflict.locator('[data-draft-indicator][aria-expanded="true"]').waitFor({ timeout: 5000 })
  await expect.poll(async () => {
    const summary = await draftHistorySummary(local)
    return summary.entries > 0 && summary.blobs > 0 && summary.bytes > 0
  }, { timeout: 10_000 }).toBe(true)
  await local.locator('[data-draft-panel] [data-draft-choice="remote"]').click({ timeout: 5000 })
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 20_000 })
  await expectInput(local, remoteText)
  const warningsBeforeReload = tripwires[0]!.warnings.length
  await local.reload({ waitUntil: 'commit' })
  await editor(local).waitFor({ timeout: 15_000 })
  await expectInput(local, remoteText)
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 20_000 })
  const toggle = local.locator('[data-draft-history-toggle]')
  await toggle.waitFor({ timeout: 15_000 })
  await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('false')
  await toggle.click({ timeout: 5000 })
  await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('true')
  const panel = local.locator('[data-draft-history-panel]')
  await panel.waitFor({ timeout: 5000 })
  await panel.locator('ul[data-draft-history-list]').waitFor({ timeout: 15_000 })
  const items = panel.locator('li[data-draft-history-item]')
  await expect.poll(() => items.count(), { timeout: 10_000 }).toBeGreaterThan(0)
  const createdAt = await items.locator('time[data-draft-history-time]')
    .evaluateAll(nodes => nodes.map(node => Date.parse(node.getAttribute('datetime') ?? '')))
  expect(createdAt).toEqual([...createdAt].sort((left, right) => right - left))
  const saved = items.filter({ hasText: localText }).first()
  await saved.waitFor({ timeout: 10_000 })
  const savedTime = saved.locator('time[data-draft-history-time]')
  expect(await savedTime.getAttribute('datetime')).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
  expect((await savedTime.innerText()).trim()).not.toBe('')
  expect(await saved.locator('[data-draft-history-reason-text]').textContent()).toMatch(/^(Before conflict|Before resolution)$/u)
  expect(await saved.locator('[data-draft-history-preview]').textContent()).toBe(localText)
  expect(await saved.locator('[data-draft-history-chars]').textContent()).toBe(`Characters: ${Array.from(localText).length}`)
  expect(await saved.locator('[data-draft-history-files]').textContent()).toBe('Attachments: 2')
  expect(await saved.locator('[data-draft-history-missing]').count()).toBe(0)
  const entryId = await saved.getAttribute('data-draft-history-id')
  expect(entryId).toBeTruthy()
  expect(await saved.locator('[data-draft-history-restore]').getAttribute('value')).toBe(entryId)
  expect(await saved.locator('[data-draft-history-restore]').isDisabled()).toBe(false)
  await captureReviewScreens(local, 'draft-history')
  const beforeRestore = await draftHistorySummary(local)
  await saved.locator('[data-draft-history-restore]').click({ timeout: 5000 })
  await Promise.all([
    panel.waitFor({ state: 'detached', timeout: 20_000 }),
    local.getByRole('alert').filter({ hasText: 'Draft restored from history' }).first().waitFor({ timeout: 20_000 }),
  ])
  await expectInput(local, localText)
  await expect.poll(() => editor(local).evaluate(el => document.activeElement === el)).toBe(true)
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 20_000 })
  for (const [name, original] of [['base.png', baseImage], ['saved.png', savedImage]] as const) {
    const image = attachmentRail(local).getByRole('img', { name })
    await image.waitFor({ timeout: 10_000 })
    expect(await imageBytes(image)).toEqual([...original])
  }
  const restored = await waitForHostDraft(scaffold, id, row => parseHostDraft(row.document).draft.text === localText
    && parseHostDraft(row.document).attachments.length === 2
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== ''))
  const restoredDocument = parseHostDraft(restored.document)
  expect(restoredDocument.attachments.map(file => file.name)).toEqual(['base.png', 'saved.png'])
  for (const [index, original] of [baseImage, savedImage].entries()) {
    expect(await readHostAttachment(scaffold, id, restoredDocument.attachments[index]!.blobId)).toEqual(original)
  }
  const afterRestore = await draftHistorySummary(local)
  expect(afterRestore.entries).toBeGreaterThan(beforeRestore.entries)
  await toggle.click({ timeout: 5000 })
  await panel.waitFor({ timeout: 5000 })
  const backup = panel.locator('li[data-draft-history-item][data-draft-history-reason="restore"]')
    .filter({ hasText: remoteText }).first()
  await backup.waitFor({ timeout: 10_000 })
  expect(await backup.locator('[data-draft-history-preview]').textContent()).toBe(remoteText)
  expect(await backup.locator('[data-draft-history-files]').textContent()).toBe('Attachments: 2')
  expect(prompts).toEqual([])
  acknowledgeReloadConnectionLoss(tripwires[0]!, warningsBeforeReload)
  check()
})

it('keeps a restored red image and new edits after an upload rejection, then retries byte-for-byte', async () => {
  const { scaffold, pages: [local, remote], check } = await windows()
  const id = await create(local)
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 10_000 })
  expect(RED_RETRY_PNG).toHaveLength(154)
  expect(pngSize(RED_RETRY_PNG)).toEqual([32, 32])
  const savedText = '本机历史中的红色图片草稿'
  const currentText = '远端替换后的文字草稿'
  const addition = '，恢复后继续输入'
  await editor(local).fill(savedText)
  await pasteImageBytes(local, 'red.png', RED_RETRY_PNG)
  await waitForHostDraft(scaffold, id, row => row.attachmentCount === 1 && row.document.includes(savedText)
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== ''))
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 15_000 })
  await openDraft(remote, id, scaffold)
  await expectInput(remote, savedText)
  await attachmentRail(remote).getByRole('img', { name: 'red.png' }).waitFor({ timeout: 10_000 })
  const prompts: string[] = []
  for (const page of [local, remote]) {
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/api/session/prompt')) prompts.push('prompt')
    })
  }
  // A clean replacement on the Host protects the previous local text and image in history.
  await editor(remote).fill(currentText)
  await waitForHostDraft(scaffold, id, row => parseHostDraft(row.document).draft.text === currentText
    && parseHostDraft(row.document).attachments.length === 1
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== ''))
  await expectInput(local, currentText)
  await expect.poll(async () => (await draftHistorySummary(local)).entries, { timeout: 10_000 }).toBeGreaterThan(0)
  // Reject the native image upload so the restored draft is adopted locally without Host confirmation.
  let blocked = true
  let rejected = 0
  let accepted = 0
  await local.route(url => url.pathname.endsWith('/api/session/uploadFileBinary'), (route) => {
    if (blocked) {
      rejected += 1
      return route.fulfill({ status: 422, body: 'upload rejected' })
    }
    accepted += 1
    return route.continue()
  })
  await local.locator('[data-draft-history-toggle]').click({ timeout: 5000 })
  const historyPanel = local.locator('[data-draft-history-panel]')
  await historyPanel.waitFor({ timeout: 5000 })
  await historyPanel.locator('ul[data-draft-history-list]').waitFor({ timeout: 15_000 })
  const entry = historyPanel.locator('li[data-draft-history-item]').filter({ hasText: savedText }).first()
  await entry.waitFor({ timeout: 10_000 })
  await entry.locator('[data-draft-history-restore]').click({ timeout: 5000 })
  await historyPanel.waitFor({ state: 'detached', timeout: 20_000 })
  const pending = local.locator('[data-draft-status][data-restore-pending]')
  await pending.waitFor({ timeout: 20_000 })
  expect(await pending.getAttribute('data-draft-tone')).toBe('local')
  const pendingIndicator = pending.locator('[data-draft-indicator]')
  await pendingIndicator.waitFor({ timeout: 5000 })
  const pendingMessage = 'Restored on this device. Sync to the Host is not complete. Keep this window open and retry sync.'
  await expect.poll(() => pendingIndicator.innerText(), { timeout: 5000 }).toContain(pendingMessage)
  expect(await pending.innerText()).not.toMatch(/restore failed|current draft was kept|synced|\bRPC\b|HTTPS?\s*\d{3}|gateway\//iu)
  await expect.poll(() => pendingIndicator.getAttribute('aria-expanded'), { timeout: 5000 }).toBe('false')
  expect(await local.getByText('Draft restored from history', { exact: true }).count()).toBe(0)
  expect(await local.locator('[data-draft-history-restore-failed]').count()).toBe(0)
  await expectInput(local, savedText)
  // The restored red thumbnail stays visible as a retry image without any RPC or transport code.
  const rail = attachmentRail(local)
  const retryThumb = rail.getByRole('button', { name: 'Retry uploading red.png', exact: true })
  await retryThumb.waitFor({ timeout: 10_000 })
  expect(await retryThumb.getAttribute('aria-label')).toBe('Retry uploading red.png')
  const restoredImage = rail.locator('button[aria-label="Retry uploading red.png"] img')
  expect(await imageBytes(restoredImage)).toEqual([...RED_RETRY_PNG])
  await retryThumb.hover()
  const retryTooltip = local.getByRole('tooltip').first()
  await retryTooltip.waitFor({ timeout: 5000 })
  expect(await retryTooltip.innerText()).toBe('Upload failed; click to retry')
  expect(await retryTooltip.innerText()).not.toMatch(/HTTP\s*\d{3}|gateway\/|\bRPC\b/iu)
  await local.mouse.move(0, 0)
  expect(await local.locator('[data-composer-card]').innerText())
    .not.toMatch(/HTTP\s*\d{3}|gateway\/|\bRPC\b|file upload transport failed/iu)
  // The Host keeps the locally adopted text with the pending row at loaded 0 and no blob ID.
  await waitForHostDraft(scaffold, id, (row) => {
    const document = parseHostDraft(row.document)
    const attachment = document.attachments[0]
    return document.draft.text === savedText && document.attachments.length === 1
      && attachment?.name === 'red.png' && attachment.size === 154 && attachment.loaded === 0 && attachment.blobId === ''
  })
  expect(rejected).toBeGreaterThan(0)
  await pendingIndicator.click({ timeout: 5000 })
  const statusPanel = local.locator('[data-draft-panel]')
  await statusPanel.waitFor({ timeout: 5000 })
  const pendingPanel = statusPanel.locator('[data-draft-restore-pending]')
  await pendingPanel.waitFor({ timeout: 5000 })
  expect(await statusPanel.locator('[data-draft-panel-status]').innerText()).toContain(pendingMessage)
  expect(await pendingPanel.innerText()).not.toMatch(/HTTP\s*\d{3}|gateway\/|file upload transport failed/iu)
  expect(await statusPanel.locator('[data-draft-retry]').count()).toBe(0)
  const retrySync = pendingPanel.locator('button[data-draft-restore-retry]')
  await retrySync.waitFor({ timeout: 5000 })
  expect(await retrySync.innerText()).toContain('Retry sync')
  expect(await retrySync.isDisabled()).toBe(false)
  await local.keyboard.press('Escape')
  await statusPanel.waitFor({ state: 'detached', timeout: 5000 })
  // Reopening history while unsynced still lists the protected pre-restore version.
  await local.locator('[data-draft-history-toggle]').click({ timeout: 5000 })
  const reopened = local.locator('[data-draft-history-panel]')
  await reopened.waitFor({ timeout: 5000 })
  await reopened.locator('ul[data-draft-history-list]').waitFor({ timeout: 15_000 })
  const restoreEntry = reopened.locator('li[data-draft-history-item][data-draft-history-reason="restore"]')
    .filter({ hasText: currentText }).first()
  await restoreEntry.waitFor({ timeout: 10_000 })
  expect(await restoreEntry.locator('[data-draft-history-preview]').textContent()).toBe(currentText)
  expect(await restoreEntry.locator('[data-draft-history-files]').textContent()).toBe('Attachments: 1')
  await reopened.locator('li[data-draft-history-item]').filter({ hasText: savedText }).first().waitFor({ timeout: 5000 })
  const beforeRetry = await draftHistorySummary(local)
  await local.keyboard.press('Escape')
  await reopened.waitFor({ state: 'detached', timeout: 5000 })
  // Edits made while sync is incomplete survive in the editor and reach the Host on retry.
  await editor(local).click({ timeout: 5000 })
  await editor(local).press('End')
  await local.keyboard.insertText(addition)
  await expectInput(local, savedText + addition)
  blocked = false
  await pendingIndicator.click({ timeout: 5000 })
  await statusPanel.waitFor({ timeout: 5000 })
  const retryButton = statusPanel.locator('button[data-draft-restore-retry]')
  await retryButton.waitFor({ timeout: 5000 })
  await retryButton.click({ timeout: 5000 })
  await pending.waitFor({ state: 'detached', timeout: 20_000 })
  await local.locator('[data-draft-status="synced"]').waitFor({ state: 'attached', timeout: 20_000 })
  expect(accepted).toBeGreaterThan(0)
  const saved = await waitForHostDraft(scaffold, id, row => parseHostDraft(row.document).draft.text === savedText + addition
    && parseHostDraft(row.document).attachments.length === 1
    && parseHostDraft(row.document).attachments.every(file => file.blobId !== '' && file.loaded === file.size))
  const savedDocument = parseHostDraft(saved.document)
  expect(savedDocument.attachments[0]).toMatchObject({ name: 'red.png', size: 154, loaded: 154 })
  expect(await readHostAttachment(scaffold, id, savedDocument.attachments[0]!.blobId)).toEqual(RED_RETRY_PNG)
  await expectInput(local, savedText + addition)
  const finalImage = attachmentRail(local).getByRole('img', { name: 'red.png' })
  await finalImage.waitFor({ timeout: 10_000 })
  expect(await imageBytes(finalImage)).toEqual([...RED_RETRY_PNG])
  expect(prompts).toEqual([])
  const afterRetry = await draftHistorySummary(local)
  expect(afterRetry.entries).toBe(beforeRetry.entries)
  await local.locator('[data-draft-history-toggle]').click({ timeout: 5000 })
  const finalPanel = local.locator('[data-draft-history-panel]')
  await finalPanel.waitFor({ timeout: 5000 })
  await finalPanel.locator('ul[data-draft-history-list]').waitFor({ timeout: 15_000 })
  await finalPanel.locator('li[data-draft-history-item][data-draft-history-reason="restore"]')
    .filter({ hasText: currentText }).first().waitFor({ timeout: 10_000 })
  check()
})
