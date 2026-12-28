/** Composer-focused navigation keeps the focused draft, selection, and stable transcript geometry in Web. */
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ChatScrollFixture } from './chat-scroll-fixture.ts'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

const FIXTURE = await createChatScrollFixture({
  markerPrefix: 'NAV',
  title: 'COMPOSER_NAVIGATION_SCROLL',
  turns: 28,
})
const SINGLE = await longLastReply(1)
const MULTIPLE = await longLastReply(2)
const SESSION_ID = 'composer-navigation-scroll-e2e'
const DRAFT = 'test draft 387'
const HALF_UP = 'ControlOrMeta+Alt+KeyU'
const HALF_DOWN = 'ControlOrMeta+Alt+KeyD'
const TURN_FIRST = 'ControlOrMeta+Shift+Home'
const TURN_LAST = 'ControlOrMeta+Shift+End'
const TURN_PREVIOUS = 'ControlOrMeta+Shift+ArrowUp'
const TURN_NEXT = 'ControlOrMeta+Shift+ArrowDown'
const TOLERANCE = 2
const COMPOSER_STATE = { focused: true, text: DRAFT, selected: 'st dr', anchor: 2, focus: 7 }

async function longLastReply(turns: number): Promise<ChatScrollFixture> {
  const fixture = await createChatScrollFixture({ markerPrefix: `LONG${turns}`, title: `LONG_REPLY_${turns}`, turns })
  const marker = fixture.markers.assistant(turns)
  const prose = ' This final answer spans several screens of the transcript.'.repeat(180)
  return { ...fixture, log: fixture.log.replace(marker, marker + prose) }
}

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
  readonly active: string
  readonly activeTranscript: boolean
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
      active: document.activeElement?.tagName ?? '',
      activeTranscript: document.activeElement instanceof Element
        && document.activeElement.closest('[data-conversation-scroll]') !== null,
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

function expectMarkerMoved(before: Snapshot, after: Snapshot, sign: 1 | -1, label: string): void {
  const shift = commonMarkerShift(before, after)
  if (shift === undefined) {
    throw new Error(`${label}: no visible turn marker survived: ${JSON.stringify({ before, after })}`)
  }
  expect(sign * shift.delta, `${label}: turn ${shift.turn} moved ${shift.delta}px`).toBeGreaterThan(0)
}

function composerState(state: Snapshot) {
  return {
    focused: state.focused, text: state.text, selected: state.selected, anchor: state.anchor, focus: state.focus,
  }
}

function expectComposerPreserved(state: Snapshot, label: string): void {
  expect(composerState(state), `${label}: focus, draft, and selection must survive`).toEqual(COMPOSER_STATE)
}

async function expectComposerRestored(page: Page, label: string): Promise<void> {
  await expect.poll(async () => composerState(await snapshot(page)), { timeout: 15_000 }).toEqual(COMPOSER_STATE)
  expect((await snapshot(page)).focused, label).toBe(true)
}

async function pressComposerKey(page: Page, key: string): Promise<{ before: Snapshot; after: Snapshot }> {
  const before = await snapshot(page)
  await page.keyboard.press(key)
  await settle(page)
  const after = await snapshot(page)
  expectComposerPreserved(after, key)
  return { before, after }
}

describe('web e2e: composer navigation scroll', () => {
  let scaffold: WebScaffold
  let browser: Browser

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, FIXTURE.log, SESSION_ID)
    await seedSession(scaffold, SINGLE.log, `${SESSION_ID}-single`)
    await seedSession(scaffold, MULTIPLE.log, `${SESSION_ID}-multiple`)
    browser = await chromium.launch()
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  const withFixture = async (
    name: string,
    run: (page: Page, tripwire: ReturnType<typeof watchConsole>) => Promise<void>,
    fixture = FIXTURE,
  ): Promise<void> => {
    const page = await newEnglishPage(browser, 840)
    const tripwire = watchConsole(page)
    try {
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
      await page.getByText('Ungrouped', { exact: true }).waitFor({ timeout: 30_000 })
      await openFixture(page, fixture)
      await settle(page)
      await run(page, tripwire)
    } catch (error) {
      await saveFailureShot(page, name)
      throw error
    } finally {
      await page.context().close()
    }
  }

  const prepareComposer = async (page: Page): Promise<ReturnType<Page['locator']>> => {
    const input = page.locator('[data-conversation-content] [data-composer-input][contenteditable="true"]').first()
    await input.waitFor({ timeout: 15_000 })
    await writeComposerDraft(page, input, DRAFT)
    await selectDraft(input, 2, 7)
    await settle(page)
    return input
  }

  it('jumps to the start on gg and the live bottom on Shift+G without leaving the transcript', async () => {
    await withFixture('web-e2e-transcript-jumps', async (page, tripwire) => {
      await prepareComposer(page)
      await page.keyboard.press('Escape')
      const initial = await snapshot(page)
      expect(initial.top).toBeGreaterThan(initial.height)
      for (const key of ['g', 'Escape', 'g']) await page.keyboard.press(key)
      expect((await snapshot(page)).top).toBe(initial.top)
      await page.keyboard.press('g')
      await settle(page)
      expect(await snapshot(page)).toMatchObject({ top: 0, activeTranscript: true })
      await page.keyboard.press('Shift+KeyG')
      await settle(page)
      const end = await snapshot(page)
      expect(end.max - end.top).toBeLessThanOrEqual(1)
      expect(end.activeTranscript).toBe(true)
      await page.keyboard.press('i')
      await expectComposerRestored(page, 'return after gg and G')
      expect(tripwire.pageErrors).toEqual([])
    })
  }, 180_000)

  it('scrolls by 48 pixels per j/k press or repeat after Escape and restores the selection on i', async () => {
    await withFixture('web-e2e-composer-small-scroll', async (page, tripwire) => {
      await prepareComposer(page)
      const initial = await snapshot(page)
      await page.keyboard.press('Escape')
      const transcript = page.locator('[data-conversation-scroll]:focus')
      expect(await transcript.count()).toBe(1)
      expect((await snapshot(page)).top).toBe(initial.top)
      await page.keyboard.press('k')
      await settle(page)
      const up = await snapshot(page)
      expectMarkerShift(initial, up, 48, 'small up')
      await page.keyboard.press('Control+KeyE')
      await settle(page)
      expectMarkerShift(up, await snapshot(page), -48, 'Control+E')
      await page.keyboard.press('Control+KeyY')
      await settle(page)
      expectMarkerShift(initial, await snapshot(page), 48, 'Control+Y')
      for (const oldKey of ['ControlOrMeta+Alt+KeyE', 'ControlOrMeta+Alt+KeyY']) {
        await page.keyboard.press(oldKey)
        expect((await snapshot(page)).top, oldKey).toBe(up.top)
      }
      await page.keyboard.press('j')
      await settle(page)
      const down = await snapshot(page)
      expectMarkerShift(up, down, -48, 'small down')
      for (let i = 0; i < 5; i++) await page.keyboard.down('KeyK')
      await page.keyboard.up('KeyK')
      await settle(page)
      const after = await snapshot(page)
      expectMarkerShift(down, after, 240, 'repeated small up')
      expect(await transcript.count()).toBe(1)
      await page.keyboard.press('i')
      await expectComposerRestored(page, 'return from transcript')
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    })
  }, 180_000)

  it('keeps composer focus, selection, draft, and half-page geometry across first and mid-transcript U/D round trips', async () => {
    await withFixture('web-e2e-composer-navigation-scroll', async (page, tripwire) => {
      await prepareComposer(page)
      const initial = await snapshot(page)
      expect(initial).toMatchObject(COMPOSER_STATE)
      expect(initial.max - initial.top, 'fixture must open at the transcript bottom').toBeLessThanOrEqual(1)
      expect(initial.max).toBeGreaterThan(initial.height * 2)

      const firstUp = await pressComposerKey(page, HALF_UP)
      expectMarkerShift(firstUp.before, firstUp.after, firstUp.before.height / 2, 'first U')
      const firstDown = await pressComposerKey(page, HALF_DOWN)
      expectMarkerShift(firstDown.before, firstDown.after, -firstDown.before.height / 2, 'first D')
      expect(firstDown.after.max - firstDown.after.top).toBeLessThanOrEqual(1)

      for (let index = 0; index < 5; index += 1) {
        const step = await pressComposerKey(page, HALF_UP)
        expectMarkerShift(step.before, step.after, step.before.height / 2, `mid-page U ${String(index + 1)}`)
      }
      await settle(page)
      const midBefore = await snapshot(page)
      expect(midBefore.max - midBefore.top).toBeGreaterThan(midBefore.height)
      expect(midBefore.top).toBeGreaterThan(midBefore.height)
      const midUp = await pressComposerKey(page, HALF_UP)
      expectMarkerShift(midUp.before, midUp.after, midUp.before.height / 2, 'mid-page U')
      const midDown = await pressComposerKey(page, HALF_DOWN)
      expectMarkerShift(midDown.before, midDown.after, -midDown.before.height / 2, 'mid-page D')
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    })
  }, 180_000)

  it('navigates first and last turns from the focused composer while leaving plain Home and End alone', async () => {
    await withFixture('web-e2e-composer-first-last', async (page, tripwire) => {
      const input = await prepareComposer(page)
      const initial = await snapshot(page)
      expect(initial).toMatchObject(COMPOSER_STATE)
      await page.keyboard.press('Home')
      await settle(page)
      const afterHome = await snapshot(page)
      expect([afterHome.top, afterHome.marks, afterHome.text]).toEqual([initial.top, initial.marks, DRAFT])
      await page.keyboard.press('End')
      await settle(page)
      const afterEnd = await snapshot(page)
      expect([afterEnd.top, afterEnd.marks, afterEnd.text]).toEqual([initial.top, initial.marks, DRAFT])
      await selectDraft(input, 2, 7)

      await page.keyboard.press(TURN_FIRST)
      await expect.poll(async () => (await snapshot(page)).marks.some(mark => mark.turn === '1'), { timeout: 10_000 }).toBe(true)
      await settle(page)
      const first = await snapshot(page)
      expectComposerPreserved(first, 'first turn')
      expect(first.marks.some(mark => mark.turn === '1')).toBe(true)
      await page.keyboard.press(TURN_LAST)
      await expect.poll(async () => (await snapshot(page)).marks.some(mark => mark.turn === '28'), { timeout: 10_000 }).toBe(true)
      await settle(page)
      const last = await snapshot(page)
      expectComposerPreserved(last, 'last turn')
      expect(last.marks.some(mark => mark.turn === '28')).toBe(true)
      expect(last.top).toBeGreaterThan(first.top)
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    })
  }, 180_000)

  it('jumps to the bottom of the only turn from the top, middle and bottom and follows new content', async () => {
    await withFixture('web-e2e-composer-only-turn', async (page, tripwire) => {
      await prepareComposer(page)
      const { after: first } = await pressComposerKey(page, TURN_FIRST)
      expect(first.top).toBeLessThanOrEqual(TOLERANCE)
      expect(first.max).toBeGreaterThan(first.height * 2)

      const jumpToBottom = async (from: string) => {
        const { after } = await pressComposerKey(page, TURN_LAST)
        expect(after.max - after.top, `distance from bottom after jumping from ${from}`).toBeLessThanOrEqual(TOLERANCE)
        return after
      }
      const last = await jumpToBottom('top')
      await page.locator('[data-conversation-scroll]').hover()
      await page.mouse.wheel(0, -last.max / 2)
      await settle(page)
      const middle = await snapshot(page)
      expect(middle.top).toBeGreaterThan(middle.max / 3)
      expect(middle.top).toBeLessThan(middle.max * 2 / 3)
      await jumpToBottom('middle')
      const bottom = await jumpToBottom('bottom')

      // Grow the same rendered response without starting a second turn.
      await page.locator('[data-conversation-scroll]').getByText(SINGLE.markers.assistant(1)).evaluate((element) => {
        element.append(' Additional response text.'.repeat(100))
      })
      await settle(page)
      const grown = await snapshot(page)
      expect(grown.max).toBeGreaterThan(bottom.max + 100)
      expect(grown.max - grown.top).toBeLessThanOrEqual(TOLERANCE)
      expectComposerPreserved(grown, 'growing response')
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    }, SINGLE)
  }, 180_000)

  it('lands at the final prompt when a multi-turn chat ends with a long reply', async () => {
    await withFixture('web-e2e-composer-long-last-turn', async (page, tripwire) => {
      await prepareComposer(page)
      await pressComposerKey(page, TURN_FIRST)
      const { after } = await pressComposerKey(page, TURN_LAST)
      const port = page.locator('[data-conversation-scroll]')
      const prompt = port.getByText(MULTIPLE.markers.user(2))
      const y = await prompt.evaluate(element => element.getBoundingClientRect().top
        - element.closest('[data-conversation-scroll]')!.getBoundingClientRect().top)
      expect(y).toBeGreaterThanOrEqual(0)
      expect(y).toBeLessThanOrEqual(160)
      expect(after.max - after.top).toBeGreaterThan(after.height)
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    }, MULTIPLE)
  }, 180_000)

  it.each(['transcript', 'body'] as const)(
    'keeps main-session background navigation working after %s focus', async (focus) => {
      await withFixture(`web-e2e-composer-background-${focus}`, async (page, tripwire) => {
        await page.locator('[data-conversation-scroll]').first().click()
        const clicked = await snapshot(page)
        expect(clicked.focused).toBe(false)
        if (focus === 'transcript') {
          expect(clicked.active).toBe('DIV')
          expect(clicked.activeTranscript).toBe(true)
        } else {
          await page.evaluate(() => {
            const active = document.activeElement
            if (active instanceof HTMLElement) active.blur()
          })
        }
        const background = await snapshot(page)
        expect(background.focused).toBe(false)
        if (focus === 'body') expect(background.active).toMatch(/^(BODY|HTML)$/)
        const initial = background

        await page.keyboard.press(TURN_FIRST)
        await expect.poll(async () => (await snapshot(page)).marks.some(mark => mark.turn === '1'), { timeout: 10_000 }).toBe(true)
        await settle(page)
        const first = await snapshot(page)
        expect(first.top).toBeLessThan(initial.top)
        await page.keyboard.press(HALF_DOWN)
        await settle(page)
        const afterDown = await snapshot(page)
        expectMarkerShift(first, afterDown, -first.height / 2, `${focus} Ctrl+Home then Ctrl+D`)

        await page.keyboard.press(TURN_LAST)
        await expect.poll(async () => (await snapshot(page)).marks.some(mark => mark.turn === '28'), { timeout: 10_000 }).toBe(true)
        await settle(page)
        const last = await snapshot(page)
        await page.keyboard.press(HALF_UP)
        await settle(page)
        const afterUp = await snapshot(page)
        expectMarkerShift(last, afterUp, last.height / 2, `${focus} Ctrl+End then Ctrl+U`)

        const beforePrevious = await snapshot(page)
        await page.keyboard.press(TURN_PREVIOUS)
        await settle(page)
        const afterPrevious = await snapshot(page)
        expectMarkerMoved(beforePrevious, afterPrevious, 1, `${focus} previous turn`)
        const beforeNext = await snapshot(page)
        await page.keyboard.press(TURN_NEXT)
        await settle(page)
        const afterNext = await snapshot(page)
        expectMarkerMoved(beforeNext, afterNext, -1, `${focus} next turn`)

        const guarded = await snapshot(page)
        const searchButton = page.getByRole('button', { name: 'Search sessions' })
        await searchButton.focus()
        await page.keyboard.press(HALF_DOWN)
        await page.keyboard.press(TURN_FIRST)
        await settle(page)
        expect(await snapshot(page)).toMatchObject({ top: guarded.top, marks: guarded.marks })
        if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
        const search = page.getByRole('textbox', { name: 'Search session names', exact: true })
        await search.focus()
        await page.keyboard.press(HALF_DOWN)
        await page.keyboard.press(TURN_FIRST)
        await settle(page)
        expect(await snapshot(page)).toMatchObject({ top: guarded.top, marks: guarded.marks })
        expect(tripwire.pageErrors).toEqual([])
        expect(tripwire.warnings).toEqual([])
      })
    },
    180_000,
  )

  it('restores the composer draft and selection with i after floating-window focus is removed', async () => {
    await withFixture('web-e2e-composer-background-focus', async (page, tripwire) => {
      await prepareComposer(page)
      await page.evaluate(() => {
        const floating = document.createElement('input')
        floating.id = 'composer-nav-floating'
        floating.style.position = 'fixed'
        floating.style.top = '4px'
        floating.style.left = '4px'
        document.body.append(floating)
        floating.focus()
      })
      await expect.poll(() => page.evaluate(() => document.activeElement?.id ?? '')).toBe('composer-nav-floating')
      await page.keyboard.press('i')
      expect(await page.evaluate(() => (document.getElementById('composer-nav-floating') as HTMLInputElement).value)).toBe('i')
      expect((await snapshot(page)).focused).toBe(false)
      await page.evaluate(() => { document.getElementById('composer-nav-floating')?.remove() })
      await expect.poll(() => page.evaluate(() => document.activeElement?.tagName ?? '')).toMatch(/^(BODY|HTML)$/)
      await page.keyboard.press('i')
      await expectComposerRestored(page, 'after background i')

      await page.evaluate(() => {
        document.documentElement.tabIndex = -1
        document.documentElement.focus()
      })
      await expect.poll(() => page.evaluate(() => document.activeElement === document.documentElement)).toBe(true)
      await page.keyboard.press('i')
      await expectComposerRestored(page, 'after documentElement i')
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    })
  }, 180_000)

  it('focuses the composer from an ordinary composer-card button and replaces the restored selection with a typed i', async () => {
    await withFixture('web-e2e-composer-model-button', async (page, tripwire) => {
      await prepareComposer(page)
      await page.evaluate(() => {
        const card = document.querySelector('[data-conversation-content] [data-composer-card]')
        if (card === null) throw new Error('composer card is missing')
        const button = document.createElement('button')
        button.id = 'composer-model-button'
        button.type = 'button'
        button.setAttribute('aria-haspopup', 'dialog')
        button.setAttribute('aria-expanded', 'false')
        card.append(button)
        button.focus()
      })
      await expect.poll(() => page.evaluate(() => document.activeElement?.id ?? '')).toBe('composer-model-button')
      expect((await snapshot(page)).focused).toBe(false)
      await page.keyboard.press('i')
      const expectedDraft = `${DRAFT.slice(0, 2)}i${DRAFT.slice(7)}`
      await expectComposerRestored(page, 'after model button i')
      await page.keyboard.type('i')
      await expect.poll(async () => (await snapshot(page)).text, { timeout: 10_000 }).toBe(expectedDraft)
      expect((await snapshot(page)).focused).toBe(true)
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    })
  }, 180_000)
})
