/** Real WebSocket loss without replacing Client plugins or navigating the page. */
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { chromium, type WebSocketRoute } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { launchWebScaffold, seedSession, watchConsole } from './scaffold.ts'
import { newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

it.each([false, true])('retains the mounted application across WebSocket recovery with an active Session: %s', async (activeSession) => {
  const scaffold = await launchWebScaffold({
    extraOverlayPath: fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url)),
  })
  onTestFinished(() => scaffold.close())
  const title = 'Connection recovery session'
  let draft = 'Unsent draft retained across connection recovery'
  if (activeSession) {
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    const seed = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url))
    const sessionId = await seedSession(scaffold, await readFile(seed, 'utf8'), 'connection-recovery-session')
    await workspace.attachSession(sessionId)
    await scaffold.ctx.sessionController.rename({ sessionId, title })
  }
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const console = watchConsole(page)
  onTestFailed(() => saveFailureShot(page, 'web-e2e-connection-recovery'))
  const sockets: { client: WebSocketRoute; server: WebSocketRoute }[] = []
  let readyFrames = 0
  let sessionBaselines = 0
  await page.routeWebSocket(url => url.pathname.endsWith('/api/remote.mux'), (client) => {
    const server = client.connectToServer()
    sockets.push({ client, server })
    const endpoints = new Map<string, string>()
    client.onMessage((message) => {
      if (typeof message === 'string') {
        const frame = JSON.parse(message) as { type?: string; streamId: string; endpoint: string }
        if (frame.type === 'open') endpoints.set(frame.streamId, frame.endpoint)
      }
      server.send(message)
    })
    server.onMessage((message) => {
      if (typeof message === 'string') {
        const frame = JSON.parse(message) as { type?: string; streamId: string; value?: { type?: string } }
        if (frame.type === 'item' && frame.value?.type === 'ready') readyFrames++
        if (frame.type === 'item' && endpoints.get(frame.streamId) === 'session/follow'
          && frame.value?.type === 'snapshot') sessionBaselines++
      }
      client.send(message)
    })
  })
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  const send = page.getByRole('button', { name: 'Send message', exact: true })
  const synced = page.locator('[data-draft-status="synced"]')
  const prompts: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/api/session/prompt')) prompts.push(request.method())
  })
  const selection = () => page.evaluate(() => ({
    focused: document.activeElement?.matches('[data-composer-input]'),
    selected: window.getSelection()?.toString(),
  }))
  if (activeSession) {
    await page.getByRole('treeitem').filter({ has: page.getByText(title, { exact: true }) }).click({ timeout: 20_000 })
    await writeComposerDraft(page, composer, draft)
    await expect.poll(() => sessionBaselines).toBeGreaterThan(0)
    await synced.waitFor({ state: 'attached', timeout: 10_000 })
    expect(await send.isEnabled()).toBe(true)
  } else {
    await page.getByText('Into the Unknown', { exact: true }).waitFor({ timeout: 20_000 })
  }
  await expect.poll(() => readyFrames).toBeGreaterThan(0)
  const root = await page.locator('[data-slot="root"]').elementHandle()
  expect(root).not.toBeNull()
  let navigations = 0
  page.on('framenavigated', () => { navigations++ })

  // Exercise the browser's offline transition before the three socket-only interruptions.
  const interruptions = activeSession ? ['offline', 'socket', 'socket', 'socket'] : ['socket', 'socket', 'socket']
  for (const interruption of interruptions) {
    const previousReady = readyFrames
    const previousBaseline = sessionBaselines
    const active = sockets.at(-1)!
    const offlineEdit = interruption === 'offline'
    if (offlineEdit) {
      await page.keyboard.press('Shift+ArrowLeft')
      expect(await selection()).toEqual({ focused: true, selected: 'y' })
      await page.context().setOffline(true)
      await page.getByRole('button', { name: 'Disconnected, reconnect now', exact: true }).waitFor({ timeout: 5000 })
      await page.locator('[data-draft-status="local"]').waitFor({ state: 'attached', timeout: 5000 })
      expect(await selection()).toEqual({ focused: true, selected: 'y' })
      expect(await composer.isVisible()).toBe(true)
      await page.keyboard.insertText('y 离线')
      draft += ' 离线'
      expect.soft(await send.isDisabled()).toBe(true)
      await page.keyboard.press('Enter')
      expect(await composer.innerText()).toBe(draft)
      expect(prompts).toEqual([])
      await page.keyboard.press('Shift+ArrowLeft')
      expect(await selection()).toEqual({ focused: true, selected: '线' })
      await page.context().setOffline(false)
    } else {
      await Promise.all([
        active.client.close({ code: 1012, reason: 'test connection loss' }),
        active.server.close({ code: 1012, reason: 'test connection loss' }),
      ])
    }
    await expect.poll(() => readyFrames, { timeout: 20_000 }).toBeGreaterThan(previousReady)
    if (activeSession) {
      await expect.poll(() => sessionBaselines, { timeout: 20_000 }).toBeGreaterThan(previousBaseline)
      await synced.waitFor({ state: 'attached', timeout: 10_000 })
      if (offlineEdit) expect(await selection()).toEqual({ focused: true, selected: '线' })
      await expect.poll(() => send.isEnabled()).toBe(true)
      expect(prompts).toEqual([])
    }
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
    }))
    expect(await root!.evaluate(element => element.isConnected)).toBe(true)
    expect(console.pageErrors).toEqual([])
    if (activeSession) expect(await composer.textContent()).toBe(draft)
  }

  expect(navigations).toBe(0)
  if (!activeSession) expect(await page.getByText('Into the Unknown', { exact: true }).isVisible()).toBe(true)
})
