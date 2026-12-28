/** Focus switch between the main and active side conversation transcripts and composers. */
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, type WebScaffold } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const SIDECHAT = fileURLToPath(new URL('../../../packages/experimental/client-ui-sidechat', import.meta.url))
const FIXTURE = await createChatScrollFixture({
  markerPrefix: 'FOCUS', title: 'COMPOSER_FOCUS_SWITCH', turns: 4,
})
const MAIN_DRAFT = 'main alpha'
const SIDE_DRAFT = 'side beta'
const MAIN_RANGE = [2, 6] as const
const SIDE_RANGE = [5, 9] as const

function read(target: Locator) {
  return target.evaluate((element) => {
    const selection = window.getSelection()
    return {
      text: element.textContent ?? '',
      focused: document.activeElement === element,
      selected: selection?.toString() ?? '',
      selection: [selection?.anchorOffset ?? null, selection?.focusOffset ?? null] as const,
    }
  })
}

async function waitFor(target: Locator, expected: Awaited<ReturnType<typeof read>>) {
  await expect.poll(() => read(target), { timeout: 5_000 }).toEqual(expected)
}

async function select(target: Locator, [start, end]: readonly [number, number]) {
  await target.evaluate((element, [a, b]) => {
    element.focus()
    const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()
    if (!(text instanceof Text)) throw new Error('composer draft text is missing')
    const selection = window.getSelection()
    if (selection === null) throw new Error('browser selection is unavailable')
    selection.setBaseAndExtent(text, a, text, b)
  }, [start, end] as const)
  await target.page().waitForTimeout(200)
}

describe('web e2e: composer focus switch', () => {
  let scaffold: WebScaffold
  let browser: Browser

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ profile: { packages: [{ dir: SIDECHAT, enabled: true }] } })
    browser = await chromium.launch()
  })

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it.each(['desktop', 'web'] as const)(
    'switches main and side composer focus with %s keys and types into each restored selection',
    async (runtime) => {
      const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
      const sessionId = await seedSession(scaffold, FIXTURE.log, `composer-focus-switch-${runtime}`)
      await workspace.attachSession(sessionId)
      const page = await newEnglishPage(browser)
      try {
        await page.addInitScript(({ sessionId, runtime }) => {
          if (runtime === 'web') {
            Object.defineProperty(navigator, 'platform', { value: 'Win32' })
          } else {
            Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })
            const setPlatform = () => {
              if (document.documentElement) document.documentElement.dataset.platform = 'darwin'
            }
            setPlatform()
            document.addEventListener('readystatechange', setPlatform)
            document.addEventListener('DOMContentLoaded', setPlatform)
            Object.defineProperty(window, 'dshDesktop', { value: { keyboard: { subscribe: () => () => {} } } })
          }
          localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId }))
        }, { sessionId, runtime })
        await page.goto(scaffold.authenticatedUrl)
        const main = page.locator('[data-composer-input][contenteditable="true"]:not([data-sidebar-chat] *)').first()
        await main.waitFor({ timeout: 15_000 })
        await page.getByText(FIXTURE.markers.assistant(FIXTURE.turns), { exact: false }).last().waitFor({ timeout: 15_000 })
        await main.fill('/side')
        await main.press('Enter')
        const side = page.locator('[data-sidechat] [data-composer-input][contenteditable="true"]').first()
        await side.waitFor({ timeout: 15_000 })
        await page.waitForTimeout(300)
        await main.fill(MAIN_DRAFT)
        await side.fill(SIDE_DRAFT)
        await select(side, SIDE_RANGE)
        await select(main, MAIN_RANGE)
        expect(await read(main)).toMatchObject({
          text: MAIN_DRAFT, focused: true, selected: MAIN_DRAFT.slice(...MAIN_RANGE), selection: MAIN_RANGE,
        })
        const rightKey = runtime === 'desktop' ? 'Control+l' : 'Control+Alt+l'
        const leftKey = runtime === 'desktop' ? 'Control+h' : 'Control+Alt+h'

        const mainHistory = page.locator('[data-conversation-variant="main"] [data-conversation-scroll]')
        const sideHistory = page.locator('[data-sidechat] [data-conversation-scroll]')
        await page.keyboard.press('Escape')
        expect(await mainHistory.evaluate(element => element === document.activeElement)).toBe(true)
        await page.keyboard.press('l')
        expect(await sideHistory.evaluate(element => element === document.activeElement)).toBe(true)
        await page.keyboard.press('i')
        await waitFor(side, {
          text: SIDE_DRAFT, focused: true, selected: SIDE_DRAFT.slice(...SIDE_RANGE), selection: SIDE_RANGE,
        })
        await page.keyboard.press('Escape')
        expect(await sideHistory.evaluate(element => element === document.activeElement)).toBe(true)
        await page.keyboard.press('h')
        expect(await mainHistory.evaluate(element => element === document.activeElement)).toBe(true)
        await page.keyboard.press('i')
        await waitFor(main, {
          text: MAIN_DRAFT, focused: true, selected: MAIN_DRAFT.slice(...MAIN_RANGE), selection: MAIN_RANGE,
        })

        await page.keyboard.press(rightKey)
        await waitFor(side, {
          text: SIDE_DRAFT, focused: true, selected: SIDE_DRAFT.slice(...SIDE_RANGE), selection: SIDE_RANGE,
        })
        expect((await read(main)).text).toBe(MAIN_DRAFT)
        await page.keyboard.type('hjkl')
        const sideExpected = `${SIDE_DRAFT.slice(0, SIDE_RANGE[0])}hjkl${SIDE_DRAFT.slice(SIDE_RANGE[1])}`
        await expect.poll(async () => (await read(side)).text, { timeout: 5_000 }).toBe(sideExpected)
        expect((await read(main)).text).toBe(MAIN_DRAFT)

        await page.keyboard.press(leftKey)
        await waitFor(main, {
          text: MAIN_DRAFT, focused: true, selected: MAIN_DRAFT.slice(...MAIN_RANGE), selection: MAIN_RANGE,
        })
        await page.keyboard.type('y')
        const mainExpected = `${MAIN_DRAFT.slice(0, MAIN_RANGE[0])}y${MAIN_DRAFT.slice(MAIN_RANGE[1])}`
        await expect.poll(async () => (await read(main)).text, { timeout: 5_000 }).toBe(mainExpected)
        expect((await read(side)).text).toBe(sideExpected)
      } finally {
        await page.close()
      }
    },
    120_000,
  )
})
