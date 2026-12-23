/** Composer-focused half-page navigation keeps the focused draft, selection, and stable transcript geometry in Web. */
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { ChatScrollFixture } from './chat-scroll-fixture.ts'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

const FIXTURE = await createChatScrollFixture({
  markerPrefix: 'NAV',
  title: 'COMPOSER_NAVIGATION_SCROLL',
  turns: 28,
})
const SESSION_ID = 'composer-navigation-scroll-e2e'
const DRAFT = 'test draft 387'
const HALF_UP = 'ControlOrMeta+Alt+KeyU'
const HALF_DOWN = 'ControlOrMeta+Alt+KeyD'
const TOLERANCE = 2

interface TurnMark {
  readonly turn: string
  readonly key: string
  readonly y: number
}

interface Snapshot {
  readonly top: number
  readonly height: number
  readonly max: number
  readonly text: string
  readonly focused: boolean
  readonly selected: string
  readonly anchor: number | null
  readonly focus: number | null
  readonly marks: readonly TurnMark[]
}

function snapshot(page: Page): Promise<Snapshot> {
  return page.evaluate(() => {
    const input = document.querySelector<HTMLElement>(
      '[data-conversation-content] [data-composer-input][contenteditable="true"]',
    )
    const port = input?.closest('[data-conversation-content]')?.querySelector<HTMLElement>('[data-conversation-scroll]')
    if (input === null || input === undefined || port === null || port === undefined) {
      throw new Error('composer or conversation scrollport is missing')
    }
    const selection = window.getSelection()
    const viewport = port.getBoundingClientRect()
    return {
      top: port.scrollTop,
      height: port.clientHeight,
      max: port.scrollHeight - port.clientHeight,
      text: input.textContent ?? '',
      focused: document.activeElement === input,
      selected: selection?.toString() ?? '',
      anchor: selection === null ? null : selection.anchorOffset,
      focus: selection === null ? null : selection.focusOffset,
      marks: [...port.querySelectorAll<HTMLElement>('[data-chat-anchor-key]:not([hidden])')].flatMap((element) => {
        const rect = element.getBoundingClientRect()
        const turn = element.getAttribute('data-chat-turn') ?? ''
        const key = element.getAttribute('data-chat-anchor-key') ?? ''
        if (turn === '' || key === '' || rect.bottom <= viewport.top || rect.top >= viewport.bottom) return []
        return [{ turn, key, y: Math.round(rect.top - viewport.top) }]
      }),
    }
  })
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready
    const signature = (): string => {
      const port = document.querySelector<HTMLElement>('[data-conversation-scroll]')
      if (port === null) return 'missing'
      const viewport = port.getBoundingClientRect()
      const marks = [...port.querySelectorAll<HTMLElement>('[data-chat-anchor-key]:not([hidden])')]
        .map(element => `${element.getAttribute('data-chat-anchor-key')}:${Math.round(element.getBoundingClientRect().top - viewport.top)}`)
        .join(',')
      return `${port.scrollTop}:${port.scrollHeight}:${port.clientHeight}:${marks}`
    }
    let current = signature()
    let stableSince = performance.now()
    const deadline = performance.now() + 5_000
    while (performance.now() < deadline) {
      await new Promise<void>(resolve => requestAnimationFrame(() => { resolve() }))
      const next = signature()
      if (next !== current) {
        current = next
        stableSince = performance.now()
      } else if (performance.now() - stableSince >= 200) {
        return
      }
    }
    throw new Error('transcript scroll did not settle')
  })
}

async function nextPaint(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise<void>(resolve => requestAnimationFrame(() => {
      requestAnimationFrame(() => { resolve() })
    }))
  })
}

async function openFixture(page: Page, fixture: ChatScrollFixture): Promise<void> {
  if (await page.locator('[data-sidebar-drawer][data-sidebar-collapsed]').count() > 0) {
    await page.locator('[data-shell-leading]').getByRole('button', { name: 'Open sidebar', exact: true }).click()
  }
  const searchButton = page.getByRole('button', { name: 'Search sessions' })
  if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
  const search = page.getByRole('textbox', { name: 'Search session names', exact: true })
  await search.fill(fixture.markers.user(1))
  const results = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
  await expect.poll(() => results.count(), { timeout: 60_000 }).toBe(1)
  await results.click()
  await page.getByRole('tab', { name: 'Chat', exact: true }).waitFor({ timeout: 30_000 })
  await page.getByText(fixture.markers.assistant(fixture.turns), { exact: false }).last().waitFor({ timeout: 30_000 })
  await nextPaint(page)
}

async function selectDraft(input: ReturnType<Page['locator']>, start: number, end: number): Promise<void> {
  await input.evaluate((element, [from, to]) => {
    const host = element as HTMLElement
    host.focus()
    const text = document.createTreeWalker(host, NodeFilter.SHOW_TEXT).nextNode()
    if (!(text instanceof Text)) throw new Error('composer draft text is missing')
    const selection = window.getSelection()
    if (selection === null) throw new Error('browser selection is unavailable')
    selection.setBaseAndExtent(text, from, text, to)
  }, [start, end] as const)
  await expect.poll(() => input.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('st dr')
}

function commonMarkerShift(before: Snapshot, after: Snapshot): { turn: string; delta: number } | undefined {
  for (const mark of before.marks) {
    const match = after.marks.find(candidate => candidate.key === mark.key && candidate.turn === mark.turn)
    if (match !== undefined) return { turn: mark.turn, delta: match.y - mark.y }
  }
  return undefined
}

function expectMarkerShift(before: Snapshot, after: Snapshot, expected: number, label: string): void {
  const shift = commonMarkerShift(before, after)
  if (shift === undefined) {
    throw new Error(`${label}: no visible turn marker survived: ${JSON.stringify({ before, after })}`)
  }
  expect(
    Math.abs(shift.delta - expected),
    `${label}: turn ${shift.turn} moved ${shift.delta}px, expected ${expected}px; ${JSON.stringify({ before: before.marks, after: after.marks, top: [before.top, after.top] })}`,
  ).toBeLessThanOrEqual(TOLERANCE)
}

describe('web e2e: composer navigation scroll', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, FIXTURE.log, SESSION_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser, 840)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('keeps composer focus, selection, draft, and half-page geometry across first and mid-transcript U/D round trips', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-composer-navigation-scroll'))
    await openFixture(page, FIXTURE)
    await settle(page)
    const input = page.locator('[data-conversation-content] [data-composer-input][contenteditable="true"]').first()
    await input.waitFor({ timeout: 15_000 })
    await writeComposerDraft(page, input, DRAFT)
    await selectDraft(input, 2, 7)
    await settle(page)

    const pressKey = async (key: string) => {
      const before = await snapshot(page)
      await page.keyboard.press(key)
      await settle(page)
      const after = await snapshot(page)
      expect({
        focused: after.focused, text: after.text, selected: after.selected, anchor: after.anchor, focus: after.focus,
      }, `focus, draft, and selection must survive ${key}`).toEqual({
        focused: true, text: DRAFT, selected: 'st dr', anchor: 2, focus: 7,
      })
      return { before, after }
    }

    const initial = await snapshot(page)
    expect(initial).toMatchObject({ focused: true, text: DRAFT, selected: 'st dr', anchor: 2, focus: 7 })
    expect(initial.max - initial.top, 'fixture must open at the transcript bottom').toBeLessThanOrEqual(1)
    expect(initial.max).toBeGreaterThan(initial.height * 2)

    const firstUp = await pressKey(HALF_UP)
    expectMarkerShift(firstUp.before, firstUp.after, firstUp.before.height / 2, 'first U')
    const firstDown = await pressKey(HALF_DOWN)
    expectMarkerShift(firstDown.before, firstDown.after, -firstDown.before.height / 2, 'first D')
    expect(
      firstDown.after.max - firstDown.after.top,
      `first D must return to the transcript bottom: ${JSON.stringify({ top: firstDown.after.top, max: firstDown.after.max })}`,
    ).toBeLessThanOrEqual(1)

    // Leave the bottom by several half-pages so mid-transcript U/D cannot clamp at a boundary.
    for (let index = 0; index < 5; index += 1) {
      const step = await pressKey(HALF_UP)
      expectMarkerShift(step.before, step.after, step.before.height / 2, `mid-page U ${String(index + 1)}`)
    }
    await settle(page)
    const midBefore = await snapshot(page)
    expect(midBefore.max - midBefore.top).toBeGreaterThan(midBefore.height)
    expect(midBefore.top).toBeGreaterThan(midBefore.height)

    const midUp = await pressKey(HALF_UP)
    expectMarkerShift(midUp.before, midUp.after, midUp.before.height / 2, 'mid-page U')

    const midDown = await pressKey(HALF_DOWN)
    expectMarkerShift(midDown.before, midDown.after, -midDown.before.height / 2, 'mid-page D')

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 180_000)
})
