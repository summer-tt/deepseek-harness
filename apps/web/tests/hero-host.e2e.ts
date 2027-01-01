import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Locator, type Page } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'

const name = '@fixture/hero-host'
const answer = '已收到首条消息'

// Only discovery and the remote address are synthetic. Delegate the selected workspace to
// the scaffold Host so that allocation, binding, draft sync and submission all use real RPCs.
const client = `window.__ModuleLoader__.load({
  id: '${name}',
  factory() {
    return { inject: ['sessionHosts', 'uiWorkspace'], apply(ctx) {
      const { local } = ctx.sessionHosts
      const ref = { providerId: 'fixture', hostId: 'peer' }
      const workspaceId = 'fixture-peer-workspace'
      const discovery = { phase: 'ready', hosts: [
        { ref, label: '远端主机', icon: '◆', generation: 1, phase: 'ready', capabilities: { connectBlank: true } },
      ] }
      const calls = []
      let empty = window.emptyPeer
      let cancelled = false
      const peer = {
        ...local, ref,
        renderWorkspaceAdder({ renderTarget, onAdded }) {
          return renderTarget(() => {
            if (!cancelled) { cancelled = true; return }
            empty = false
            onAdded(workspaceId)
          })
        },
        async readWorkspaces(signal) {
          if (window.failPeer) throw new Error('Peer unavailable')
          const baseline = await local.readWorkspaces(signal)
          if (empty) return { ...baseline, items: [] }
          return { ...baseline, items: baseline.items.map(item => ({ ...item, workspaceId, title: '远端项目' })) }
        },
        async connectBlank(request, signal) {
          calls.push(request.workspaceId)
          if (request.workspaceId !== workspaceId) throw new Error('Wrong workspace')
          const { items } = await local.readWorkspaces(signal)
          return local.connectBlank({ ...request, workspaceId: items[0].workspaceId }, signal)
        },
      }
      ctx.effect(() => {
        const dispose = ctx.sessionHosts.registerProvider({
          id: ref.providerId,
          hosts: { getSnapshot: () => discovery, subscribe: () => () => {} },
          resolve: id => id === ref.hostId ? peer : undefined,
          hostForWorkspace: id => id === workspaceId ? ref.hostId : undefined,
        })
        window.heroHostCalls = calls
        const openDraft = () => { ctx.uiWorkspace.openSessionDraft() }
        window.addEventListener('fixture-open-draft', openDraft)
        return () => {
          window.removeEventListener('fixture-open-draft', openDraft)
          delete window.heroHostCalls
          dispose()
        }
      })
    } }
  },
})`

async function openHero(send = false, options?: { viewport: { width: number; height: number }; hasTouch: boolean }, emptyPeer = false,
  start: 'manual' | 'remembered' = 'remembered', mac = false) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hero-host-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const manifest = join(dir, 'package.json')
  await writeFile(manifest, JSON.stringify({
    name, version: '1.0.0', type: 'module', main: 'index.js', exports: { '.': './index.js', './client': './client.js' },
    dsh: { client: { platform: 'web' } },
  }))
  await writeFile(join(dir, 'index.js'), 'export function apply() {}')
  await writeFile(join(dir, 'client.js'), client)
  const replayOverride = join(dir, 'reply.json')
  if (send) await writeFile(replayOverride, JSON.stringify([{ kind: 'chunks', chunks: [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: answer },
    { type: 'block-end', index: 0, block: { type: 'text', text: answer } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ] }]))
  const scaffold = await launchWebScaffold({ extraInstallAnchors: [manifest],
    ...send ? { replayOverride, replayFixture: join(dir, 'override-only.jsonl') } : {},
  })
  onTestFinished(() => scaffold.close())
  const executablePath = process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH
  const browser = await chromium.launch(executablePath ? { executablePath } : {})
  onTestFinished(() => browser.close())
  const context = await browser.newContext({ locale: 'zh-CN', ...options })
  const page = await context.newPage()
  if (mac) await page.addInitScript(() => { Object.defineProperty(navigator, 'platform', { value: 'MacIntel' }) })
  page.setDefaultTimeout(8000)
  const check = watchConsole(page)
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd, '本地项目')
  await page.addInitScript(() => { localStorage.setItem('dsh.locale', 'zh') })
  if (emptyPeer) await page.addInitScript(() => { Object.assign(window, { emptyPeer: true }) })
  if (start === 'remembered') await page.addInitScript((workspaceId) => {
    const key = `dsh.navigation.v1.choice:${new URL('.', document.baseURI).pathname}`
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify([{ host: { providerId: 'core', hostId: 'local' }, workspaceId }]))
  }, workspace.id)
  await page.goto(scaffold.authenticatedUrl)
  if (start === 'manual') {
    await page.getByText('本地项目', { exact: true }).first().hover()
    expect(workspace.sessionIds).toHaveLength(0)
    await page.getByRole('button', { name: '在“本地项目”中新建会话', exact: true }).click()
  }
  const editor = page.locator('[data-composer-input][contenteditable="true"]').last()
  await editor.waitFor()
  const host = page.getByTestId('hero-host')
  expect(await host.count()).toBe(0)
  const entryId = await scaffold.ctx.loader.create({ name })
  const calls = () => page.evaluate(() => (window as Window & { heroHostCalls?: string[] }).heroHostCalls)
  await expect.poll(calls, { timeout: 10_000 }).toEqual([])
  return { page, editor, host, calls, workspace, check, scaffold, entryId }
}

it.each(['button', 'shortcut'] as const)('global New via %s asks again after another window changes the target scope', async (entry) => {
  const { page, editor, host, workspace, scaffold, calls, check } = await openHero(true, undefined, false, 'manual', true)
  await host.waitFor()
  await editor.fill('打开已有对话')
  const [original] = await Promise.all([scaffold.whenTurnSettled(), page.getByRole('button', { name: '发送消息', exact: true }).click()])
  await page.getByText(answer, { exact: true }).first().waitFor()
  if (entry === 'shortcut') {
    await page.reload()
    await page.locator(`[data-conversation-session="${original}"]`).waitFor()
    await expect.poll(calls).toEqual([])
  }
  await editor.fill('保留在原会话')
  const other = await page.context().newPage()
  await other.goto(scaffold.authenticatedUrl)
  await other.evaluate((workspaceId) => {
    const key = `dsh.navigation.v1.choice:${new URL('.', document.baseURI).pathname}`
    localStorage.setItem(key, JSON.stringify([{ host: { providerId: 'core', hostId: 'local' }, workspaceId, scope: 'old' }]))
  }, workspace.id)
  await other.close()
  const before = [...workspace.sessionIds]
  const requests: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path === '/api/session/allocateBlank' || path === '/api/session/prompt') requests.push(path)
  })
  if (entry === 'button') await page.getByRole('button', { name: '新建会话', exact: true }).filter({ hasText: '新会话' }).click()
  else await page.keyboard.press('Meta+Alt+KeyN')
  await page.locator('[data-composer-input][contenteditable="false"]').waitFor()
  await host.waitFor()
  expect(await page.getByText(/草稿或工作区已不可用/).count()).toBe(0)
  expect(requests).toEqual([])
  expect(workspace.sessionIds).toEqual(before)
  await capture(page, `choose-again-${entry}`)
  if (entry === 'button') {
    await page.getByText('本地项目', { exact: true }).first().hover()
    await page.getByRole('button', { name: '在“本地项目”中新建会话', exact: true }).click()
  } else {
    await host.click()
    await page.getByRole('menu').getByText('远端主机', { exact: true }).click()
  }
  const added = () => workspace.sessionIds.filter(id => !before.includes(id))
  await expect.poll(added).toHaveLength(1)
  await page.locator(`[data-conversation-session="${added()[0]}"]`).waitFor()
  await editor.waitFor()
  expect(await editor.textContent()).toBe('')
  expect(await calls()).toEqual(entry === 'button' ? [] : ['fixture-peer-workspace'])
  const draft = await scaffold.ctx.sessionController.readDraft({ sessionId: original }, new AbortController().signal)
  expect(draft.document).toContain('保留在原会话')
  expect(requests).toEqual(['/api/session/allocateBlank'])
  expect(check.pageErrors).toEqual([])
})

it('keeps the local editor and its draft when the Host provider unloads and returns', async () => {
  const { page, editor, host, calls, workspace, check, scaffold, entryId } = await openHero()
  await host.waitFor()
  await editor.fill('本机草稿')
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const before = [...workspace.sessionIds]
  const original = await editor.elementHandle()
  scaffold.ctx.loader.remove(entryId)
  await host.waitFor({ state: 'detached' })
  await expect.poll(calls).toBeUndefined()
  await page.keyboard.press('End')
  await page.keyboard.type('local')
  await expect.poll(() => editor.textContent()).toBe('本机草稿local')
  await scaffold.ctx.loader.create({ name })
  await host.waitFor()
  expect(await editor.evaluate((node, first) => node === first && document.activeElement === node, original)).toBe(true)
  expect(await editor.textContent()).toBe('本机草稿local')
  expect(await calls()).toEqual([])
  expect(workspace.sessionIds).toEqual(before)
  expect(check.pageErrors).toEqual([])
})

it('replaces the new session home while Desktop waits and restores its controls on keyboard cancellation', async () => {
  const scaffold = await launchWebScaffold({})
  onTestFinished(() => scaffold.close())
  const executablePath = process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH
  const browser = await chromium.launch(executablePath ? { executablePath } : {})
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'zh-CN' })
  page.setDefaultTimeout(8000)
  await page.addInitScript(() => {
    localStorage.setItem('dsh.locale', 'zh')
    localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'waiting', host: { providerId: 'core', hostId: 'local' } }))
    Object.assign(window, { dshDesktop: { windowRestore: { id: 'restore-test', migrate: true } } })
  })
  await page.goto(scaffold.authenticatedUrl)
  const cancel = page.getByRole('button', { name: '取消恢复' })
  await cancel.waitFor()
  const headline = page.getByText('探索未至之境', { exact: true })
  expect(await headline.isVisible()).toBe(false)
  expect(await page.locator('[data-composer-input]:visible').count()).toBe(0)
  await capture(page, 'restoring')
  await cancel.press('Enter')
  await headline.waitFor()
  expect(await cancel.count()).toBe(0)
})

async function capture(page: Page, stage: string) {
  const dir = process.env.DSH_UI_REVIEW_OUTPUT
  if (!dir) return
  await page.screenshot({ path: join(dir, `${stage}.png`), animations: 'disabled' })
  await writeFile(join(dir, `${stage}.json`), JSON.stringify(await page.evaluate(() => ({
    title: document.title, width: innerWidth, height: innerHeight,
    timings: performance.getEntriesByType('mark').filter(entry => entry.name.startsWith('dsh.newSession.'))
      .map(({ name, startTime }) => ({ name, startTime })),
    viewport: { top: visualViewport?.offsetTop, height: visualViewport?.height },
    dark: document.body.hasAttribute('data-ds-dark-theme'),
    panel: document.getElementById(document.querySelector('[data-draft-indicator]')?.getAttribute('aria-controls') ?? '')?.getBoundingClientRect().toJSON() as DOMRectInit | undefined,
    controls: Array.from(document.querySelectorAll('button, [role="menu"], [data-composer-input], [data-composer-card], [data-draft-status]'), node => ({
      label: node.getAttribute('aria-label'), text: node.textContent, rect: node.getBoundingClientRect().toJSON() as DOMRectInit,
      expanded: node.getAttribute('aria-expanded'),
    })),
  })), null, 2))
}

it('opens the native Hero from global New with multiple hosts and reserves the draft picker for explicit management', async () => {
  const { page, editor, host, workspace, check } = await openHero()
  const before = [...workspace.sessionIds]
  await capture(page, 'before-new')
  await page.getByRole('button', { name: '新建会话', exact: true }).filter({ hasText: '新会话' }).click()
  const picker = page.getByTestId('draft-picker')
  await expect.poll(async () => await picker.isVisible() || workspace.sessionIds.length > before.length, { timeout: 10_000 }).toBe(true)
  if (!await picker.isVisible()) {
    const id = workspace.sessionIds.find(value => !before.includes(value))
    await page.locator(`[data-conversation-session="${id}"]`).waitFor()
  }
  await capture(page, 'global-new')
  expect(await picker.count()).toBe(0)
  await host.waitFor()
  await page.getByRole('button', { name: '选择工作区' }).waitFor()
  await page.getByRole('button', { name: '标准模式' }).waitFor()
  await editor.fill('保留这条草稿')
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  expect(await page.getByRole('button', { name: '草稿', exact: true }).count()).toBe(0)
  expect(await page.getByRole('button', { name: '保存草稿并新建' }).count()).toBe(0)
  expect(await page.getByTestId('draft-back').count()).toBe(0)
  await page.getByRole('button', { name: '视图选项' }).click()
  await page.getByRole('menuitem', { name: '草稿', exact: true }).click()
  await picker.getByText('保留这条草稿').first().waitFor()
  expect(await page.getByTestId('draft-create').count()).toBe(0)
  expect(await picker.locator('select:not([data-testid="draft-host"], [data-testid="draft-workspace"])').count()).toBe(0)
  await capture(page, 'draft-list')
  expect(check.pageErrors).toEqual([])
})

it.each([
  { viewport: { width: 390, height: 844 }, hasTouch: true },
  { viewport: { width: 1280, height: 720 }, hasTouch: false },
])('keeps the full Hero editor width without a sync button at $viewport.width px', async (options) => {
  const { page, editor, host, check } = await openHero(false, options)
  await host.waitFor()
  await editor.click({ trial: true })
  const card = page.locator('[data-composer-card]').filter({ has: editor })
  const layout = () => Promise.all([card.boundingBox(), editor.boundingBox()])
  const before = await layout()
  await editor.fill('保留这条草稿')
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const stage = `draft-${options.viewport.width}`
  await capture(page, stage)
  expect(await card.locator('[data-draft-status="synced"]').isHidden()).toBe(true)
  expect(await page.locator('[data-draft-indicator]').count()).toBe(0)
  await page.getByText(/已同步/).waitFor({ state: 'hidden' })
  const [frame, input] = await layout()
  expect([frame, input]).toEqual(before)
  expect(input!.width).toBeCloseTo(frame!.width - 4, 0)
  await editor.fill('长文本与草稿状态不重叠。'.repeat(120))
  await card.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const scroll = (await card.locator('[data-input-scroll]').boundingBox())!
  expect(scroll.width).toBeCloseTo(frame!.width - 4, 0)
  expect(await page.locator('[data-draft-indicator]').count()).toBe(0)
  expect(check.pageErrors).toEqual([])
})

it('keeps the draft panel inside the visual viewport across touch layouts', async () => {
  const phone = { width: 320, height: 568 }
  const { page, editor, host, check } = await openHero(false, { viewport: phone, hasTouch: true })
  await host.waitFor()
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.locator('body[data-ds-dark-theme]').waitFor()
  const card = page.locator('[data-composer-card]').filter({ has: editor })
  await card.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  await page.route('**/api/session/writeDraft', route => route.fulfill({ status: 422 }))
  const indicator = card.locator('[data-draft-tone="error"] button[data-draft-indicator]')
  const draft = '请保留这条草稿，点按状态时不要发送。'
  await editor.fill(draft)
  await indicator.waitFor({ timeout: 10_000 })
  for (const size of [phone, { width: 768, height: 1024 }, { width: 844, height: 390 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size)
    if (size.width === 1440) {
      await page.addStyleTag({ content: '[data-composer-card] { width: 280px !important; flex: none !important; }' })
      expect((await card.boundingBox())!.width).toBe(280)
    }
    await indicator.tap()
    const panel = page.locator(`[id="${await indicator.getAttribute('aria-controls')}"]`)
    await panel.waitFor()
    const stage = `touch-${size.width}`
    await capture(page, stage)
    const button = (await indicator.boundingBox())!
    const input = (await card.locator('[data-input-scroll]').boundingBox())!
    expect.soft(Math.min(button.width, button.height), stage).toBeGreaterThanOrEqual(40)
    expect(button.y + button.height <= input.y || button.y >= input.y + input.height).toBe(true)
    expect(await panel.textContent()).toContain('草稿保存失败')
    const fits = () => panel.evaluate((node) => {
      const rect = node.getBoundingClientRect()
      const view = window.visualViewport!
      return rect.left >= view.offsetLeft && rect.right <= view.offsetLeft + view.width
        && rect.top >= view.offsetTop && rect.bottom <= view.offsetTop + view.height
    })
    expect(await fits()).toBe(true)
    if (size.width === phone.width) {
      // Chromium's headless touchscreen does not open an OS keyboard.
      const keyboard = (top: number | null) => page.evaluate((offset) => {
        const view = window.visualViewport!
        if (offset === null) {
          Reflect.deleteProperty(view, 'offsetTop')
          Reflect.deleteProperty(view, 'height')
        } else {
          Object.defineProperties(view, {
            offsetTop: { configurable: true, value: offset },
            height: { configurable: true, value: 180 },
          })
        }
        view.dispatchEvent(new Event('resize'))
        view.dispatchEvent(new Event('scroll'))
      }, top)
      try {
        await keyboard(button.y - 10)
        await page.evaluate(() => new Promise<void>((resolve) => {
          requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
        }))
        await capture(page, `${stage}-keyboard`)
        expect.soft(await fits(), 'keyboard').toBe(true)
        const send = (await card.locator('[data-composer-primary-action]').boundingBox())!
        const details = (await panel.boundingBox())!
        expect(details.y >= send.y + send.height || details.y + details.height <= send.y
          || details.x + details.width <= send.x).toBe(true)
      } finally {
        await keyboard(null)
      }
    }
    await editor.tap()
    await panel.waitFor({ state: 'hidden' })
    expect(await editor.textContent()).toBe(draft)
    expect(await page.getByRole('button', { name: '发送消息', exact: true }).isEnabled()).toBe(true)
  }
  expect(check.pageErrors).toEqual([])
})

it('keeps the draft selection, focus and a single Host confirmation across pointer-opened Hero pickers', async () => {
  const { page, editor, host, calls, check, workspace } = await openHero()
  await host.waitFor()
  const before = [...workspace.sessionIds]
  const focus = () => editor.evaluate(node => document.activeElement === node)
  const folder = page.getByRole('button', { name: '选择工作区', exact: true })
  const tooltipState = async (trigger: Locator) => {
    await trigger.hover()
    const bubble = page.locator('[role="tooltip"]')
    await bubble.waitFor({ timeout: 2000 })
    const observed = {
      aria: await bubble.getAttribute('aria-label'),
      shortcut: await bubble.getAttribute('data-has-shortcut'),
      text: await bubble.textContent(),
    }
    await page.mouse.move(5, 5)
    await bubble.waitFor({ state: 'detached', timeout: 2000 }).catch(() => {})
    return observed
  }
  expect(await host.getAttribute('aria-keyshortcuts')).toBeNull()
  expect(await folder.getAttribute('aria-keyshortcuts')).toBeNull()
  expect(await tooltipState(host)).toEqual({ aria: null, shortcut: null, text: '切换 Host' })
  expect(await tooltipState(folder)).toEqual({ aria: null, shortcut: null, text: '选择工作区' })
  await editor.fill('keep this draft')
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+ArrowLeft')
  await host.click()
  const search = page.locator('.hero-picker input:focus')
  await search.waitFor()
  await capture(page, 'hero-pointer-host')
  await page.keyboard.press('Escape')
  await page.getByRole('menu').waitFor({ state: 'hidden' })
  await expect.poll(focus).toBe(true)
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('t')
  expect(await editor.textContent()).toBe('keep this draft')
  await folder.click()
  const menu = page.getByRole('menu')
  const current = menu.getByText('本地项目', { exact: true })
  await current.waitFor()
  await current.click()
  await menu.waitFor({ state: 'hidden' })
  const folderFocused = () => folder.evaluate(node => document.activeElement === node)
  await expect.poll(folderFocused).toBe(true)
  expect(await focus()).toBe(false)
  expect(await folder.getAttribute('aria-expanded')).toBe('false')
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('t')
  expect(await editor.textContent()).toBe('keep this draft')
  expect([...workspace.sessionIds]).toEqual(before)
  expect(await calls()).toEqual([])
  await folder.click()
  const enterItem = menu.getByText('本地项目', { exact: true })
  await enterItem.waitFor()
  await enterItem.focus()
  await page.keyboard.press('Enter')
  await menu.waitFor({ state: 'hidden' })
  await expect.poll(focus).toBe(true)
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('t')
  expect(await editor.textContent()).toBe('keep this draft')
  expect([...workspace.sessionIds]).toEqual(before)
  expect(await calls()).toEqual([])
  await host.click()
  await search.waitFor()
  await page.keyboard.insertText('远端')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect.poll(calls).toEqual(['fixture-peer-workspace'])
  await expect.poll(() => workspace.sessionIds.filter(id => !before.includes(id))).toHaveLength(1)
  const id = workspace.sessionIds.find(value => !before.includes(value))!
  await page.locator(`[data-conversation-session="${id}"]`).waitFor()
  await expect.poll(focus).toBe(true)
  expect(check.pageErrors).toEqual([])
})

it.each([
  { platform: 'Linux x86_64', mac: false, chords: [
    { key: 'h', code: 'KeyH' },
    { key: 'd', code: 'KeyD' },
  ] },
  { platform: 'MacIntel', mac: true, chords: [
    { key: 'h', code: 'KeyH' },
    { key: 'd', code: 'KeyD' },
  ] },
])('leaves Hero target chords to the editor and passes them through outside it in bare Core on $platform', async ({ mac, chords }) => {
  const { page, editor, host, check } = await openHero(false, undefined, false, 'remembered', mac)
  await host.waitFor()
  const focus = () => editor.evaluate(node => document.activeElement === node)
  await editor.click()
  await editor.fill('draft')
  if (mac) {
    // Mac Control+H/D are Lexical's backward/forward delete keys inside the editor, never Hero chords.
    await page.keyboard.press('End')
    const backward = await editor.evaluate((node) => {
      const event = new KeyboardEvent('keydown', {
        key: 'h', code: 'KeyH', ctrlKey: true, bubbles: true, cancelable: true,
      })
      node.dispatchEvent(event)
      return event.defaultPrevented
    })
    expect(backward).toBe(true)
    await expect.poll(() => editor.textContent()).toBe('draf')
    await editor.fill('draft')
    await editor.evaluate((node) => {
      const text = node.querySelector('[data-lexical-text]')?.firstChild ?? node.firstChild
      if (text !== null) window.getSelection()?.collapse(text, 0)
    })
    const forward = await editor.evaluate((node) => {
      const event = new KeyboardEvent('keydown', {
        key: 'd', code: 'KeyD', ctrlKey: true, bubbles: true, cancelable: true,
      })
      node.dispatchEvent(event)
      return event.defaultPrevented
    })
    expect(forward).toBe(true)
    await expect.poll(() => editor.textContent()).toBe('raft')
  } else {
    const outcomes = await editor.evaluate((node, data) => data.chords.map((chord) => {
      const event = new KeyboardEvent('keydown', {
        key: chord.key, code: chord.code, ctrlKey: false, altKey: true, shiftKey: true,
        bubbles: true, cancelable: true,
      })
      node.dispatchEvent(event)
      return event.defaultPrevented
    }), { chords })
    expect(outcomes).toEqual([false, false])
    expect(await editor.textContent()).toBe('draft')
  }
  expect(await page.locator('[role="menu"]').count()).toBe(0)
  expect(await host.getAttribute('aria-expanded')).toBe('false')
  expect(await page.locator('[data-hero-workspace]').getAttribute('aria-expanded')).toBe('false')
  await expect.poll(focus).toBe(true)
  const scrollOutcomes = await page.locator('[data-conversation-scroll]').evaluate((node, data) =>
    data.chords.map((chord) => {
      const event = new KeyboardEvent('keydown', {
        key: chord.key, code: chord.code, ctrlKey: data.mac, altKey: !data.mac, shiftKey: !data.mac,
        bubbles: true, cancelable: true,
      })
      node.dispatchEvent(event)
      return event.defaultPrevented
    }), { mac, chords })
  expect(scrollOutcomes).toEqual([false, false])
  expect(await page.locator('[role="menu"]').count()).toBe(0)
  await host.click()
  const search = page.locator('.hero-picker input:focus')
  await search.waitFor()
  const openOutcomes = await search.evaluate((node, data) => data.chords.map((chord) => {
    const event = new KeyboardEvent('keydown', {
      key: chord.key, code: chord.code, ctrlKey: data.mac, altKey: !data.mac, shiftKey: !data.mac,
      bubbles: true, cancelable: true,
    })
    node.dispatchEvent(event)
    return event.defaultPrevented
  }), { mac, chords })
  expect(openOutcomes).toEqual([false, false])
  expect(await host.getAttribute('aria-expanded')).toBe('true')
  expect(await page.getByRole('menu').count()).toBe(1)
  await page.keyboard.press('Escape')
  await page.getByRole('menu').waitFor({ state: 'hidden' })
  await expect.poll(focus).toBe(true)
  expect(check.pageErrors).toEqual([])
})

it('keeps image preview on pointer and arrow keys while unbound image digits pass through in bare Core', async () => {
  const { page, editor, check } = await openHero()
  await editor.fill('image draft')
  const bytes = await page.locator('[data-composer-card]').screenshot({ animations: 'disabled' })
  await editor.evaluate((node, data) => {
    const transfer = new DataTransfer()
    for (const name of ['one.png', 'two.png']) transfer.items.add(new File([new Uint8Array(data)], name, { type: 'image/png' }))
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  }, [...bytes])
  const images = page.locator('[data-composer-card] img')
  await images.nth(1).waitFor()
  await page.keyboard.down('Alt')
  await page.waitForTimeout(300)
  expect(await page.getByText(/^(Alt|⌥|⌘)[12]$/u).count()).toBe(0)
  const consumed = await editor.evaluate((node) => {
    const event = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true, cancelable: true })
    node.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(consumed).toBe(false)
  await page.keyboard.up('Alt')
  expect(await page.getByRole('dialog').count()).toBe(0)
  await images.nth(1).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('2 / 2').waitFor()
  await capture(page, 'hero-pointer-preview')
  await page.keyboard.press('ArrowRight')
  await dialog.getByText('1 / 2').waitFor()
  await page.keyboard.press('ArrowLeft')
  await dialog.getByText('2 / 2').waitFor()
  await dialog.getByRole('button', { name: '上一张图片', exact: true }).click()
  await dialog.getByText('1 / 2').waitFor()
  await dialog.getByRole('button', { name: '下一张图片', exact: true }).click()
  await dialog.getByText('2 / 2').waitFor()
  await page.keyboard.press('Escape')
  await expect.poll(() => editor.evaluate(node => document.activeElement === node)).toBe(true)
  expect(await editor.textContent()).toBe('image draft')
  expect(check.pageErrors).toEqual([])
})

it('keeps workspace choices under their own button and preserves the current draft on reselection', async () => {
  const { page, editor, host, workspace, calls, check } = await openHero()
  await host.waitFor()
  const before = [...workspace.sessionIds]
  const folder = page.getByRole('button', { name: '选择工作区', exact: true })
  await expect.poll(() => folder.textContent()).toBe('本地项目')
  await editor.fill('保留正在编辑的内容')
  await folder.click()
  const menu = page.getByRole('menu')
  const current = menu.getByText('本地项目', { exact: true })
  await current.waitFor()
  expect(await menu.locator('input').count()).toBe(0)
  expect(await host.getAttribute('aria-expanded')).toBe('false')
  expect(await menu.getByText('远端项目').count()).toBe(0)
  await capture(page, 'workspaces')
  await current.click()
  await menu.waitFor({ state: 'hidden' })
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  await page.getByRole('button', { name: '标准模式', exact: true }).click()
  await menu.getByText('聊天模式', { exact: true }).waitFor()
  await capture(page, 'presets')
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })
  expect(await editor.textContent()).toBe('保留正在编辑的内容')
  expect([...workspace.sessionIds]).toEqual(before)
  expect(await calls()).toEqual([])
  expect(check.pageErrors).toEqual([])
})

it.each(['manual', 'remembered'] as const)('keeps a local allocation and cancels automatic delivery when peer discovery fails (%s)', async (start) => {
  const { page, host, calls, editor, check, workspace, scaffold } = await openHero(false, undefined, false, start)
  await host.waitFor()
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const before = [...workspace.sessionIds]
  const choice = await page.evaluate(() => {
    const key = `dsh.navigation.v1.choice:${new URL('.', document.baseURI).pathname}`
    return (JSON.parse(localStorage.getItem(key) ?? '[]') as { preset?: string }[])[0]?.preset
  })
  expect(choice).toBe(start === 'manual' ? 'standard' : undefined)
  let prompts = 0
  page.on('request', (request) => { if (new URL(request.url()).pathname.endsWith('/api/session/prompt')) prompts++ })
  await page.evaluate(() => { Object.assign(window, { failPeer: true }) })
  const release = Promise.withResolvers<undefined>()
  let allocations = 0
  await page.route('**/api/session/allocateBlank', async (route) => {
    allocations++
    await release.promise
    await route.continue()
  })
  const pending = page.locator('[data-pending-hero]')
  try {
    await page.getByRole('button', { name: '新建会话', exact: true }).filter({ hasText: '新会话' }).click()
    const field = pending.locator('[data-composer-input]')
    await field.fill('只保留在本机')
    await field.press('Enter')
    await pending.getByRole('button', { name: '取消发送' }).waitFor()
    await host.click()
    await page.getByRole('menu').getByText('远端主机', { exact: true }).click()
    await page.getByText(/已取消自动发送/).first().waitFor()
    expect(await field.isEditable()).toBe(true)
    expect(await field.textContent()).toBe('只保留在本机')
    await capture(page, 'cancelled-on-switch')
  } finally { release.resolve(undefined) }
  await pending.waitFor({ state: 'detached' })
  expect(await editor.textContent()).toBe('只保留在本机')
  const added = workspace.sessionIds.filter(id => !before.includes(id))
  expect(added).toHaveLength(1)
  const sessionId = added[0]!
  const selected = page.locator(`[data-conversation-session="${sessionId}"]`)
  await selected.waitFor()
  expect(scaffold.ctx.sessions.get(sessionId)?.header.agentPreset).toBe('standard')
  const readLocal = async () => {
    const value = await scaffold.ctx.sessionController.readDraft({ sessionId }, new AbortController().signal)
    return (JSON.parse(value.document || '{}') as { draft?: { text: string } }).draft?.text
  }
  await expect.poll(readLocal).toBe('只保留在本机')
  expect(await calls()).toEqual([])
  await page.reload()
  await selected.waitFor()
  expect(scaffold.ctx.sessions.get(sessionId)?.header.agentPreset).toBe('standard')
  await expect.poll(() => editor.textContent()).toBe('只保留在本机')
  expect(await readLocal()).toBe('只保留在本机')
  expect(prompts).toBe(0)
  expect(allocations).toBe(1)
  expect(await calls()).toEqual([])
  expect(check.pageErrors).toEqual([])
})

it.each(['settings', 'text with references and attachments'])('keeps concurrent %s intact while allocating a local blank', async (change) => {
  const { page, host, calls, workspace, scaffold, check } = await openHero(false, undefined, false, 'manual')
  await host.waitFor()
  const initial = [...workspace.sessionIds]
  const controller = scaffold.ctx.sessionController
  const signal = new AbortController().signal
  const release = Promise.withResolvers<undefined>()
  const text = 'review @main.ts'
  const document = JSON.stringify({
    draft: { text, references: [{ source: 'reference', ref: '@main.ts', clipboardText: '@main.ts',
      label: 'main.ts', appearance: 'file', offset: 7, length: 8 }] },
    attachments: [{ key: 'a9cf7b1c-b785-42cd-85f5-7cdc38990587', blobId: '', name: 'notes.txt', type: 'text/plain', size: 3, loaded: 0 }],
  })
  let prompts = 0
  page.on('request', (request) => { if (new URL(request.url()).pathname.endsWith('/api/session/prompt')) prompts++ })
  await page.route('**/api/session/allocateBlank', async (route) => {
    const response = await route.fetch()
    await release.promise
    await route.fulfill({ response })
  })
  const pending = page.locator('[data-pending-hero]')
  const field = pending.locator('[data-composer-input]')
  const added = () => workspace.sessionIds.filter(id => !initial.includes(id))
  try {
    await page.getByRole('button', { name: '新建会话', exact: true }).filter({ hasText: '新会话' }).click()
    await field.fill('本机未发送')
    await field.press('Enter')
    await pending.getByRole('button', { name: '取消发送' }).waitFor()
    await expect.poll(added).toHaveLength(1)
    const sessionId = added()[0]!
    if (change === 'settings') {
      await controller.readDraft({ sessionId }, signal)
      scaffold.ctx.sessions.get(sessionId)!.append('permission/preset', { preset: 'workspace-write' })
      await expect.poll(() => controller.readDraft({ sessionId }, signal)).toMatchObject({ configured: true })
    } else {
      await controller.writeDraft({ sessionId, version: 0, document, summary: text, attachmentCount: 1 }, signal)
    }
  } finally { release.resolve(undefined) }
  await pending.getByRole('button', { name: '重试' }).waitFor()
  expect(await field.textContent()).toBe('本机未发送')
  const saved = await controller.readDraft({ sessionId: added()[0]! }, signal)
  if (change === 'settings') {
    expect(saved).toMatchObject({ version: 1, configured: true, attachmentCount: 0 })
    expect(JSON.parse(saved.document)).toMatchObject({ draft: { text: '' } })
  } else {
    expect(saved).toMatchObject({ version: 1, document, attachmentCount: 1 })
  }
  expect(prompts).toBe(0)
  expect(await calls()).toEqual([])
  expect(check.pageErrors).toEqual([])
})

it('accepts input on the selected Host while allocation is blocked and adopts it once connected', async () => {
  const { page, host, editor, calls, check } = await openHero()
  await host.waitFor()
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const release = Promise.withResolvers<undefined>()
  await page.route('**/api/session/allocateBlank', async (route) => {
    await release.promise
    await route.continue()
  })
  const pending = page.locator('[data-pending-hero]')
  try {
    await host.click()
    const menu = page.getByRole('menu')
    await menu.getByText('远端主机', { exact: true }).click()
    await menu.waitFor({ state: 'hidden' })
    const input = pending.locator('[data-composer-input]')
    await input.waitFor()
    expect(await host.getByText('远端主机', { exact: true }).isVisible()).toBe(true)
    await input.fill('远端输入')
    await expect.poll(calls).toEqual(['fixture-peer-workspace'])
    await capture(page, 'switch-before-allocation')
  } finally { release.resolve(undefined) }
  await pending.waitFor({ state: 'detached' })
  await expect.poll(() => editor.textContent()).toBe('远端输入')
  expect(check.pageErrors).toEqual([])
})

it.each(['Escape', 'Enter', 'click'])('keeps a reopened Host search focused through binding until %s', async (key) => {
  const { page, host, editor, calls, check } = await openHero()
  await host.waitFor()
  await page.locator('[data-draft-status="synced"]').waitFor({ state: 'attached' })
  const release = Promise.withResolvers<undefined>()
  await page.route('**/api/session/allocateBlank', async (route) => {
    await release.promise
    await route.continue()
  })
  const pending = page.locator('[data-pending-hero]')
  const menu = page.getByRole('menu')
  try {
    await host.click()
    await menu.getByText('远端主机', { exact: true }).click()
    await pending.locator('[data-composer-input]').fill('仅远端')
    await page.evaluate(() => { performance.clearMarks('dsh.newSession.bound') })
    await host.click()
    const search = page.locator('.hero-picker input:focus')
    await search.fill('机')
    await search.press('ArrowDown')
    const original = await search.elementHandle()
    if (!original) throw new Error('Missing focused Host search')
    const active = await search.getAttribute('aria-activedescendant')
    expect(active).toBeTruthy()
    if (key === 'click') {
      await menu.getByText('本机', { exact: true }).hover()
      await page.mouse.down()
    }
    release.resolve(undefined)
    await page.waitForFunction(() => performance.getEntriesByName('dsh.newSession.bound').length > 0)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await menu.isVisible()).toBe(true)
    if (key === 'click') {
      await page.mouse.up()
    } else {
      expect(await original.evaluate(node => node === document.activeElement)).toBe(true)
      expect(await search.inputValue()).toBe('机')
      expect(await search.getAttribute('aria-activedescendant')).toBe(active)
      await capture(page, `reopened-host-${key}`)
      if (key === 'Enter') await search.fill('本机')
      await search.press(key)
    }
    await menu.waitFor({ state: 'hidden' })
    await pending.waitFor({ state: 'detached' })
    await expect.poll(() => editor.textContent()).toBe(key === 'Escape' ? '仅远端' : '')
    expect(await calls()).toEqual(['fixture-peer-workspace'])
    expect(check.pageErrors).toEqual([])
  } finally { release.resolve(undefined) }
})

it('switches Hosts before choosing a Workspace', async () => {
  const { page, host, editor, calls, check } = await openHero()
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-open-draft')))
  await page.getByRole('button', { name: '选择工作区', exact: true }).waitFor()
  await host.click()
  await page.getByRole('menu').getByText('远端主机', { exact: true }).click()
  await editor.waitFor()
  expect(await calls()).toEqual(['fixture-peer-workspace'])
  expect(check.pageErrors).toEqual([])
})

it('switches back from an empty Host without adding a Workspace', async () => {
  const { page, host, editor, calls, check } = await openHero(false, undefined, true)
  const menu = page.getByRole('menu')
  await host.click()
  await menu.getByText('远端主机', { exact: true }).click()
  await host.getByText('远端主机', { exact: true }).waitFor()
  await host.click()
  await menu.getByText('本机', { exact: true }).click()
  await host.getByText('本机', { exact: true }).waitFor()
  await editor.waitFor()
  expect(await calls()).toEqual([])
  expect(check.pageErrors).toEqual([])
})

it('waits for the first workspace on an empty peer and keeps the peer selected after cancelling add', async () => {
  const { page, host, calls, check } = await openHero(false, undefined, true)
  await host.click()
  const menu = page.getByRole('menu')
  await menu.getByText('远端主机', { exact: true }).click()
  await host.getByText('远端主机', { exact: true }).waitFor().catch(async (error: unknown) => {
    await capture(page, 'empty-host')
    throw error
  })
  const folder = page.getByRole('button', { name: '选择工作区', exact: true })
  for (let i = 0; i < 2; i++) {
    await folder.click()
    const add = menu.getByText(/^添加工作区/)
    await add.waitFor()
    expect(await calls()).toEqual([])
    expect(await menu.getByText('本地项目').count()).toBe(0)
    await add.click()
    await menu.waitFor({ state: 'hidden' })
  }
  await expect.poll(calls, { timeout: 5000 }).toEqual(['fixture-peer-workspace'])
  expect(check.pageErrors).toEqual([])
})

it('closes the Host menu after one choice and sends the first message on the selected Host', async () => {
  const { page, editor, host, calls, workspace, check, scaffold } = await openHero(true)
  await host.waitFor()
  const before = [...workspace.sessionIds]
  await page.setViewportSize({ width: 390, height: 844 })
  await capture(page, 'narrow')
  const triggerIcon = host.locator('[data-hero-host-icon="local"] svg')
  expect(await triggerIcon.count()).toBe(1)
  expect((await triggerIcon.boundingBox())!.width).toBe(16)
  expect((await triggerIcon.boundingBox())!.x).toBeLessThan((await host.getByText('本机', { exact: true }).boundingBox())!.x)
  await host.click()
  const menu = page.getByRole('menu')
  const current = await host.textContent()
  await menu.getByText(current!, { exact: true }).click()
  await menu.waitFor({ state: 'hidden' })
  expect(await calls()).toEqual([])
  expect([...workspace.sessionIds]).toEqual(before)
  await host.click()
  const peer = menu.getByText('远端主机', { exact: true })
  await peer.waitFor()
  const localIcon = menu.locator('[data-hero-host-icon="local"] svg path')
  expect(await localIcon.getAttribute('d')).toMatch(/^M6 14h4m-2-3v3/)
  expect(await triggerIcon.locator('path').getAttribute('d')).toBe(await localIcon.getAttribute('d'))
  expect(await triggerIcon.evaluate(node => getComputedStyle(node).color))
    .toBe(await localIcon.evaluate(node => getComputedStyle(node).color))
  const remoteIcon = menu.locator('[data-hero-host-icon="remote"]')
  expect(await remoteIcon.textContent()).toBe('◆')
  expect(await remoteIcon.getAttribute('aria-hidden')).toBe('true')
  expect((await remoteIcon.boundingBox())!.x).toBeLessThan((await peer.boundingBox())!.x)
  await capture(page, 'hosts')
  await peer.click()
  await menu.waitFor({ state: 'hidden' })
  expect(await menu.getByText(/^远端项目/).count()).toBe(0)
  expect(await page.getByTestId('draft-picker').count()).toBe(0)
  await expect.poll(() => workspace.sessionIds.filter(id => !before.includes(id)), { timeout: 10_000 }).toHaveLength(1)
  const id = workspace.sessionIds.find(value => !before.includes(value))!
  await page.locator(`[data-conversation-session="${id}"]`).waitFor()
  expect(await calls()).toEqual(['fixture-peer-workspace'])
  await editor.fill('首条消息')
  const [sent] = await Promise.all([scaffold.whenTurnSettled(), page.getByRole('button', { name: '发送消息', exact: true }).click()])
  expect(sent).toBe(id)
  await page.getByText(answer, { exact: true }).first().waitFor()
  await capture(page, 'first-send')
  expect(check.pageErrors).toEqual([])
})
