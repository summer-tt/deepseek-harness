import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'

const name = '@fixture/hero-host'
const answer = '已收到首条消息'

// Only discovery and the remote address are synthetic. Delegate the selected workspace to
// the scaffold Host so that allocation, binding, draft sync and submission all use real RPCs.
const client = `window.__ModuleLoader__.load({
  id: '${name}',
  factory() {
    return { inject: ['sessionHosts'], apply(ctx) {
      const { local } = ctx.sessionHosts
      const ref = { providerId: 'fixture', hostId: 'peer' }
      const workspaceId = 'fixture-peer-workspace'
      const discovery = { phase: 'ready', hosts: [
        { ref, label: '远端主机', generation: 1, phase: 'ready', capabilities: { connectBlank: true } },
      ] }
      const calls = []
      const peer = {
        ...local, ref,
        async readWorkspaces(signal) {
          const baseline = await local.readWorkspaces(signal)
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
        return () => { delete window.heroHostCalls; dispose() }
      })
    } }
  },
})`

async function openHero(send = false, options?: { viewport: { width: number; height: number }; hasTouch: boolean }) {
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
  const page = await browser.newPage({ locale: 'zh-CN', ...options })
  page.setDefaultTimeout(8000)
  const check = watchConsole(page)
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd, '本地项目')
  await page.addInitScript(() => { localStorage.setItem('dsh.locale', 'zh') })
  await page.goto(scaffold.authenticatedUrl)
  const editor = page.locator('[data-composer-input][contenteditable="true"]').last()
  await editor.waitFor()
  const host = page.getByTestId('hero-host')
  expect(await host.count()).toBe(0)
  await scaffold.ctx.loader.create({ name })
  const calls = () => page.evaluate(() => (window as Window & { heroHostCalls?: string[] }).heroHostCalls)
  await expect.poll(calls, { timeout: 10_000 }).toEqual([])
  return { page, editor, host, calls, workspace, check, scaffold }
}

async function capture(page: Page, stage: string) {
  const dir = process.env.DSH_UI_REVIEW_OUTPUT
  if (!dir) return
  await page.screenshot({ path: join(dir, `${stage}.png`), animations: 'disabled' })
  await writeFile(join(dir, `${stage}.json`), JSON.stringify(await page.evaluate(() => ({
    title: document.title, width: innerWidth, height: innerHeight,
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
  await page.locator('[data-draft-status="synced"]').waitFor()
  await page.getByTestId('draft-list').click()
  await picker.getByText('保留这条草稿').first().waitFor()
  expect(await page.getByTestId('draft-create').count()).toBe(0)
  expect(await picker.locator('select:not([data-testid="draft-host"], [data-testid="draft-workspace"])').count()).toBe(0)
  await capture(page, 'draft-list')
  expect(check.pageErrors).toEqual([])
})

it.each([
  { viewport: { width: 390, height: 844 }, hasTouch: true },
  { viewport: { width: 1280, height: 720 }, hasTouch: false },
])('shows draft sync inside the composer without moving it at $viewport.width px', async (options) => {
  const { page, editor, host, check } = await openHero(false, options)
  await host.waitFor()
  await editor.click({ trial: true })
  const card = page.locator('[data-composer-card]').filter({ has: editor })
  const layout = () => Promise.all([card.boundingBox(), editor.boundingBox()])
  const before = await layout()
  await editor.fill('保留这条草稿')
  await page.locator('[data-draft-status="synced"]').waitFor()
  const stage = `draft-${options.viewport.width}`
  await capture(page, stage)
  const indicator = card.locator('[data-draft-status="synced"] button[data-draft-indicator]')
  expect(await indicator.count()).toBe(1)
  expect(await indicator.getAttribute('aria-label')).toContain('已同步')
  expect(await indicator.getAttribute('aria-expanded')).toBe('false')
  const description = page.getByText(/已同步/)
  await description.waitFor({ state: 'hidden' })
  const [frame, input] = await layout()
  expect([frame, input]).toEqual(before)
  const button = (await indicator.boundingBox())!
  expect(button.width).toBeGreaterThanOrEqual(28)
  expect(button.height).toBeGreaterThanOrEqual(28)
  expect(button.x).toBeGreaterThanOrEqual(input!.x + input!.width)
  const right = frame!.x + frame!.width - button.x - button.width
  const top = button.y - frame!.y
  for (const inset of [right, top]) {
    expect(inset).toBeGreaterThanOrEqual(0)
    expect(inset).toBeLessThanOrEqual(16)
  }
  expect(await indicator.evaluate((node) => {
    const dot = getComputedStyle(node, '::before')
    return [dot.width, dot.height]
  })).toEqual(['7px', '7px'])

  if (options.hasTouch) await indicator.tap()
  else await indicator.click()
  await description.waitFor()
  expect(await indicator.getAttribute('aria-expanded')).toBe('true')
  await capture(page, `${stage}-open`)
  expect(await layout()).toEqual(before)
  if (options.hasTouch) await editor.tap()
  else await editor.click()
  await description.waitFor({ state: 'hidden' })
  expect(await indicator.getAttribute('aria-expanded')).toBe('false')
  expect(await layout()).toEqual(before)
  await editor.fill('长文本与草稿状态不重叠。'.repeat(120))
  await indicator.waitFor()
  const [tallCard, longInput] = await layout()
  const marker = (await indicator.boundingBox())!
  expect(marker.y - tallCard!.y).toBe(top)
  expect(marker.x).toBeGreaterThanOrEqual(longInput!.x + longInput!.width)
  await indicator.focus()
  await page.keyboard.press('Enter')
  await expect.poll(() => indicator.getAttribute('aria-expanded')).toBe('true')
  await page.keyboard.press('Escape')
  await expect.poll(() => indicator.getAttribute('aria-expanded')).toBe('false')
  expect(check.pageErrors).toEqual([])
})

it('selects a peer workspace inside the Hero menu before connecting and sends the first message', async () => {
  const { page, editor, host, calls, workspace, check, scaffold } = await openHero(true)
  await host.waitFor()
  const before = [...workspace.sessionIds]
  await page.setViewportSize({ width: 390, height: 844 })
  await capture(page, 'narrow')
  await host.click()
  const menu = page.getByRole('menu')
  const peer = menu.getByText('远端主机', { exact: true })
  await peer.waitFor()
  await capture(page, 'hosts')
  await peer.click()
  const project = menu.getByText(/^远端项目/)
  await project.waitFor()
  expect(await menu.count()).toBe(1)
  expect(await peer.count()).toBe(0)
  expect(await host.getAttribute('aria-expanded')).toBe('true')
  await capture(page, 'workspaces')
  expect(await calls()).toEqual([])
  expect([...workspace.sessionIds]).toEqual(before)
  expect(await page.getByTestId('draft-picker').count()).toBe(0)
  await project.click()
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
