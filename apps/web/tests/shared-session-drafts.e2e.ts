import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Page, type Request, type WebSocketRoute } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, watchConsole, type LaunchOptions, type WebScaffold } from './scaffold.ts'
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
  return { scaffold, workspace, pages, seed, check: (disconnected = false) => {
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
