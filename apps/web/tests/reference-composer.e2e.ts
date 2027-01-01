// Web e2e scenario: the shipped composition discovers local files and cold
// sessions through the real Host, groups both domains in the shared @ menu,
// and projects each pick as a complete inline range without issuing a model call.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Locator, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ReplayOverrideDoc } from '@deepseek-ai/dsh-llm-replay'
import { abbreviateHomePath } from '@deepseek-ai/dsh-util-workspace-path'
import {
  SESSION_FORMAT_VERSION,
  type SessionId,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { openSyntheticSession } from './synthetic-session.ts'
import type {} from '@deepseek-ai/dsh-session-reference/types'
import type {} from '@deepseek-ai/dsh-session-title'
import {
  assertFixtureInventory,
  captureStableAria,
  compareOrRefreshGolden,
  launchWebScaffold,
  seedSession,
  readPersistedEvents,
  watchConsole,
  webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, pinBrowserClock, saveFailureShot, WEB_FIXTURE_TIME, writeComposerDraft } from './support.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const SNAPSHOT_DIR = fileURLToPath(new URL('./expected/reference-composer', import.meta.url))
const MENU_EXPECTED = join(SNAPSHOT_DIR, 'menu.expected.md')
const ORDER_EXPECTED = join(SNAPSHOT_DIR, 'order.expected.md')
const MODE = webSnapshotMode()
const SOURCE_SESSION_ID = 'reference-source-session'
const TARGET_SESSION_ID = 'reference-order-target-session'

async function settledSourceOption(menu: Locator): Promise<Locator> {
  await expect.poll(
    () => menu.getByRole('option', { name: new RegExp(TARGET_SESSION_ID) }).count(),
    { timeout: 15_000 },
  ).toBe(0)
  const source = menu.getByRole('option', { name: new RegExp(SOURCE_SESSION_ID) })
  await expect.poll(() => source.count(), { timeout: 15_000 }).toBe(1)
  return source
}

/** Copy the composer's selection through a page-local clipboard, which parallel browser workers cannot disturb. */
function copiedText(input: Locator): Promise<string> {
  return input.evaluate((node) => {
    const clipboardData = new DataTransfer()
    node.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }))
    return clipboardData.getData('text/plain')
  })
}

// Clear retained suggestions and insert one complete query so an intermediate
// prefix cannot satisfy the caller's wait for a ready result row.
async function replaceReferenceQuery(page: Page, input: Locator, text: string): Promise<void> {
  await writeComposerDraft(page, input, '')
  await page.getByRole('listbox', { name: 'Trigger suggestions' }).waitFor({ state: 'hidden' })
  await input.click()
  await page.keyboard.insertText(text)
}

/** Build one closed source session with a stable title for reference discovery. */
async function sourceSessionFixture(
  id = SOURCE_SESSION_ID,
  title = 'Research notes',
): Promise<string> {
  await using fixture = await openSyntheticSession(id)
  const { session } = fixture
  session.append('turn/start', {
    turn: 1,
  })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Research context for the reference menu.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title,
    messageSeqs: [user.seq],
    source: { kind: 'fallback' },
  })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return [
    JSON.stringify({
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: '{{sessionId}}',
      createdAt: 0,
      cwd: '{{cwd}}',
      isSeeded: false,
      delegationDepth: 0,
    }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)),
    '',
  ].join('\n')
}

/** Build one target log with the direct message durably before its recalled context. */
async function targetSessionFixture(): Promise<string> {
  await using fixture = await openSyntheticSession(TARGET_SESSION_ID)
  const { session } = fixture
  session.append('turn/start', { turn: 1 })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '@Research notes what changed?' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '## Referenced sessions\n\n<referenced-sessions>snapshot</referenced-sessions>' }],
    source: {
      kind: 'session-reference',
      form: 'recall',
      version: 1,
      references: [{
        sessionId: SOURCE_SESSION_ID,
        label: 'Research notes',
        capturedThroughSeq: SessionSeq(4),
        compacted: false,
        originalMessages: 2,
        retainedMessages: 2,
        omittedMessages: 0,
        omittedBytes: 0,
        truncated: false,
        inputIndex: 0,
      }],
    },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Reference order target',
    messageSeqs: [user.seq],
    source: { kind: 'fallback' },
  })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return [
    JSON.stringify({
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: '{{sessionId}}',
      createdAt: 0,
      cwd: '{{cwd}}',
      isSeeded: false,
      delegationDepth: 0,
    }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)),
    '',
  ].join('\n')
}

describe.skipIf(MODE === 'record')('web e2e: file and session references through the real host', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const targetCreatedAt = WEB_FIXTURE_TIME - 60_000
    await seedSession(scaffold, await sourceSessionFixture(), SOURCE_SESSION_ID, undefined, { createdAt: targetCreatedAt - 1 })
    await seedSession(scaffold, await targetSessionFixture(), TARGET_SESSION_ID, undefined, { createdAt: targetCreatedAt })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    await pinBrowserClock(page)
    tripwire = watchConsole(page)
    // Fixture files land before the workspace connects so the Host's file
    // index never races their creation (the connect helper mkdirs the same
    // directory and tolerates it existing).
    await mkdir(join(scaffold.workspaceCwd, 'workspace'), { recursive: true })
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'reference.txt'), 'reference fixture\n')
    await mkdir(join(scaffold.workspaceCwd, 'workspace', 'folderx'), { recursive: true })
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'folderx', 'child.txt'), 'child fixture\n')
    // Two levels down: the breadcrumb needs a step above the current one to
    // return to, and a bare '@' lists only the top level, so the deeper tree
    // stays out of the menu golden.
    await mkdir(join(scaffold.workspaceCwd, 'workspace', 'folderx', 'nested'), { recursive: true })
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'folderx', 'nested', 'leaf.txt'), 'leaf fixture\n')
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'folderx', 'nested', 'space name.txt'), 'space fixture\n')
    const plans = join(scaffold.workspaceCwd, 'workspace', 'folderx', '技术设计')
    await mkdir(plans)
    await writeFile(join(plans, '协调方案.md'), 'plan fixture\n')
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('groups both sources and projects files and sessions as structured inline icon labels', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-composer'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    await writeComposerDraft(page, input, '@')
    // Files and sessions arrive independently. Select the same row for either arrival order.
    await menu.getByRole('option', { name: /reference-source-session/ }).waitFor()
    await menu.getByRole('option', { name: /folderx/ }).hover()
    // Session rows are dated from the live Host list, so their age bucket
    // advances while the suite runs.
    const snapshot = await captureStableAria(
      page, '[role="listbox"]', scaffold.workspaceCwd, {
        normalizeAge: true,
        replacements: [[abbreviateHomePath(scaffold.workspaceCwd, homedir()), '{{cwd}}']],
      },
    )
    await compareOrRefreshGolden(MENU_EXPECTED, snapshot, MODE)
    expect(snapshot).toContain('Files & folders')
    expect(snapshot).toContain('Sessions')
    expect(snapshot).not.toContain('text: reference Files & folders')
    expect(snapshot).toContain('reference.txt')
    // A seed reaches disk as a log alone, and the Host labels a session from
    // its projections: no checkpoint, so the row is its id. The fixture's own
    // title (`Research notes`) is unreachable here by construction, and the
    // package suite owns the titled paths.
    expect(snapshot).toContain(SOURCE_SESSION_ID)
    expect(snapshot).not.toContain('Research notes')
    expect(snapshot).not.toContain('text: Subagents')

    await writeComposerDraft(page, input, '@reference')
    // The open menu keeps the previous query's rows while the new one loads
    // (stale-while-revalidate), and rows are keyed by index, so a click
    // resolved against a stale row lands on whatever settles into that slot.
    // `folderx/` matches only the bare '@' query: its disappearance marks the
    // settled result set.
    await expect.poll(() => menu.getByRole('option', { name: /folderx/ }).count(), { timeout: 15_000 }).toBe(0)
    await menu.getByRole('option', { name: /reference\.txt/ }).click()
    // The pick lands an atomic chip: a real DOM capsule carrying the domain
    // icon and the label (the canonical reference text lives on the node and
    // expands on submit; the surface text is the label plus the separator).
    const fileReference = page.locator('[data-composer-chip]').last()
    await expect.poll(() => fileReference.textContent()).toBe('reference.txt')
    await expect.poll(() => fileReference.locator('svg').count()).toBe(1)
    await expect.poll(() => input.textContent()).toBe('reference.txt ')
    // The serialized pick names the file by absolute path, so the sent text names it after the Session's directory moves.
    await page.keyboard.press('ControlOrMeta+A')
    expect(await copiedText(input)).toBe(`@${join(scaffold.workspaceCwd, 'workspace', 'reference.txt')} `)

    await writeComposerDraft(page, input, '@reference-source')
    await (await settledSourceOption(menu)).click()
    const sessionReference = page.locator('[data-composer-chip]').last()
    await expect.poll(() => sessionReference.textContent()).toBe(SOURCE_SESSION_ID)
    await expect.poll(() => sessionReference.locator('svg').count()).toBe(1)
    await expect.poll(() => input.textContent()).toBe(`${SOURCE_SESSION_ID} `)

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('finds a Chinese path by its literal text and inserts the original absolute path', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-chinese-path'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })
    await replaceReferenceQuery(page, input, '@协调')
    await menu.getByRole('option', { name: /协调方案\.md/ }).waitFor()
    await menu.getByRole('option', { name: /协调方案\.md/ }).click()
    const fileReference = page.locator('[data-composer-chip]').last()
    await expect.poll(() => fileReference.textContent()).toBe('协调方案.md')
    await expect.poll(() => fileReference.locator('svg').count()).toBe(1)
    await expect.poll(() => input.textContent()).toBe('协调方案.md ')
    await page.keyboard.press('ControlOrMeta+A')
    expect(await copiedText(input)).toBe(`@${join(scaffold.workspaceCwd, 'workspace', 'folderx', '技术设计', '协调方案.md')} `)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('typing a trigger directly ahead of a chip inserts without disturbing it', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-type-ahead'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    await writeComposerDraft(page, input, '@reference.txt')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(0)
    await expect.poll(() => menu.getByRole('option').allTextContents()).toEqual(['reference.txt'])
    await menu.getByRole('option', { name: 'reference.txt', exact: true }).click()
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(1)

    // The #2813 gesture: collapse the caret to the document start, directly
    // ahead of the chip, and open the trigger menu there.
    await input.click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('@reference-source')
    await (await settledSourceOption(menu)).click()

    // Both chips survive the boundary insert: the session chip lands ahead of
    // the intact file chip.
    const chips = input.locator('[data-composer-chip]')
    await expect.poll(() => chips.count()).toBe(2)
    await expect.poll(() => chips.first().textContent()).toBe(SOURCE_SESSION_ID)
    await expect.poll(() => chips.last().textContent()).toBe('reference.txt')
    await expect.poll(() => input.textContent()).toBe(`${SOURCE_SESSION_ID} reference.txt `)

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('arrows step across a chip in one move and Backspace removes it whole', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-keyboard'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    await writeComposerDraft(page, input, '@reference.txt')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(0)
    await expect.poll(() => menu.getByRole('option').allTextContents()).toEqual(['reference.txt'])
    await menu.getByRole('option', { name: 'reference.txt', exact: true }).click()
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(1)

    // First ArrowLeft crosses the trailing space; the second steps across the
    // chip in one move — no keyboard-selected intermediate state — and typing
    // continues normally on the far side.
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('pre')
    await expect.poll(() => input.textContent()).toBe('prereference.txt ')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(1)

    // A collapsed Backspace directly ahead of the chip removes the typed
    // character only; the chip's identity is untouched (#2814's gesture).
    await page.keyboard.press('Backspace')
    await expect.poll(() => input.textContent()).toBe('prreference.txt ')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(1)

    // ArrowRight steps back across the chip; Backspace directly behind it
    // removes the whole chip in one keystroke.
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Backspace')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(0)
    await expect.poll(() => input.textContent()).toBe('pr ')

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('keeps a file path typed by hand in typed order', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-typed-path'))
    const input = page.locator('[data-composer-input]').first()

    // No menu pick: every character of the path arrives as its own key press.
    await writeComposerDraft(page, input, '@folderx/nested/leaf.txt')
    await expect.poll(() => input.textContent()).toBe('@folderx/nested/leaf.txt')
    // The caret follows the last character, and the sentence's period stays outside the reference.
    await page.keyboard.type('. Done')
    await expect.poll(() => input.textContent()).toBe('@folderx/nested/leaf.txt. Done')
    await expect.poll(() => input.locator('[data-composer-text-ref]').allTextContents())
      .toEqual(['@folderx/nested/leaf.txt'])

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('settles a folder as an atomic chip; Tab and the chevron drill instead', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-folder'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    // Settle: Enter on the highlighted folder row resolves the folder itself
    // as an atomic chip — folder glyph, no trigger character, one unit.
    await replaceReferenceQuery(page, input, '@folderx')
    // First folder query on this page: allow the Host index a cold start.
    await menu.getByRole('option', { name: /^folderx\// }).waitFor({ timeout: 60_000 })
    await page.keyboard.press('Enter')
    const chip = input.locator('[data-composer-chip]').last()
    await expect.poll(() => chip.textContent()).toBe('folderx/')
    await expect.poll(() => chip.locator('svg').count()).toBe(1)
    await expect.poll(() => input.textContent()).toBe('folderx/ ')

    // Tab drills: the literal descent text stays editable and the open menu
    // lists the folder's children.
    await replaceReferenceQuery(page, input, '@folderx')
    await menu.getByRole('option', { name: /^folderx\// }).waitFor()
    await page.keyboard.press('Tab')
    await expect.poll(() => input.textContent()).toBe('@folderx/')
    await menu.getByRole('option', { name: /child\.txt/ }).waitFor()

    // The row chevron drills the same way by pointer, header included: a
    // pointer descent reaches the same listing a Tab descent does.
    await replaceReferenceQuery(page, input, '@folderx')
    const row = menu.getByRole('option', { name: /^folderx\// })
    await row.waitFor()
    await row.getByRole('button', { name: 'Browse folder' }).click()
    await expect.poll(() => input.textContent()).toBe('@folderx/')
    await menu.getByRole('option', { name: /child\.txt/ }).waitFor()
    await expect.poll(() => page.getByRole('navigation', { name: 'Folder navigation' })
      .getByRole('button').allTextContents()).toEqual(['Workspace', 'folderx'])
    // The listing knows it was drilled into, so its rows drop the location the
    // header already carries.
    await expect.poll(() => menu.getByRole('option', { name: /child\.txt/ }).textContent())
      .toBe('child.txt')
    await page.keyboard.press('Escape')

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('a drilled listing carries a breadcrumb back to the workspace root', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-breadcrumb'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })
    const crumbs = page.getByRole('navigation', { name: 'Folder navigation' })

    // A path the user typed carries its own context: no header.
    await replaceReferenceQuery(page, input, '@folderx/')
    await menu.getByRole('option', { name: /child\.txt/ }).waitFor({ timeout: 60_000 })
    await expect.poll(() => crumbs.count()).toBe(0)

    // The same listing reached by drilling owes the user the way back.
    await replaceReferenceQuery(page, input, '@folderx')
    await menu.getByRole('option', { name: /^folderx\// }).waitFor()
    await page.keyboard.press('Tab')
    await menu.getByRole('option', { name: /child\.txt/ }).waitFor()
    await crumbs.waitFor()
    await expect.poll(() => crumbs.getByRole('button').allTextContents())
      .toEqual(['Workspace', 'folderx'])
    // The listed folder is where the menu already is: its crumb is inert, and
    // the rows drop the location the header now carries.
    await expect.poll(() => crumbs.getByRole('button', { name: 'folderx' }).isDisabled()).toBe(true)
    await expect.poll(() => menu.getByRole('option', { name: /child\.txt/ }).textContent())
      .toBe('child.txt')

    // A crumb above the current step re-lists that directory and keeps the
    // header, which now names the step it returned to.
    await replaceReferenceQuery(page, input, '@folderx/nested')
    await expect.poll(() => menu.getByRole('option', { name: /child\.txt/ }).count()).toBe(0)
    const nested = menu.getByRole('option', { name: /^nested\// })
    await nested.waitFor()
    await nested.getByRole('button', { name: 'Browse folder' }).click()
    await expect.poll(() => input.textContent()).toBe('@folderx/nested/')
    await expect.poll(() => crumbs.getByRole('button').allTextContents())
      .toEqual(['Workspace', 'folderx', 'nested'])
    await crumbs.getByRole('button', { name: 'folderx' }).click()
    await expect.poll(() => input.textContent()).toBe('@folderx/')
    await expect.poll(() => crumbs.getByRole('button').allTextContents())
      .toEqual(['Workspace', 'folderx'])

    // Clicking the root crumb rewrites the token back to a bare trigger.
    await crumbs.getByRole('button', { name: 'Workspace' }).click()
    await expect.poll(() => input.textContent()).toBe('@')
    await expect.poll(() => crumbs.count()).toBe(0)
    await menu.getByRole('option', { name: /^folderx\// }).waitFor()
    await page.keyboard.press('Escape')

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('renders the direct message followed by its logged recall as a collapsed Context row', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-order'))
    const group = page.getByRole('treeitem', { name: /Ungrouped/ })
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    // Both logs were written behind the running Host and have no cache rows, so
    // cold listing uses their shared Workspace fallback. Explicit creation
    // times keep the target first without opening either body for a title.
    const groupSection = group.locator('xpath=ancestor::*[contains(@class, "groupSection")][1]')
    const target = groupSection.locator('[role="treeitem"]').nth(1)
    await target.waitFor({ timeout: 15_000 })
    await target.click()
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: 'Research notes' }).waitFor({ timeout: 15_000 })
    const events = await readPersistedEvents(scaffold, brandString<SessionId>(TARGET_SESSION_ID))
    const inputs = events.filter(event => event.type === 'user/message')
    expect(inputs.map(event => event.data.source.kind)).toEqual(['user', 'session-reference'])
    expect(inputs[0]?.seq).toBeLessThan(inputs[1]!.seq)
    expect(JSON.stringify(inputs[1]?.data)).toContain('<referenced-sessions>snapshot</referenced-sessions>')
    const snapshot = (await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd))
      .split(TARGET_SESSION_ID).join('{{targetId}}')
    await compareOrRefreshGolden(ORDER_EXPECTED, snapshot, MODE)
    expect(snapshot).toContain('Research notes what changed?')
    expect(snapshot).not.toContain('Session recall Research notes')
    // The completed Turn mounts its process rows only when opened.
    await page.getByRole('button', { name: /^Completed in / }).click()
    await page.getByText('Injected context', { exact: true }).click()
    const recall = page.locator('[data-chat-flow-kind="context"]')
    await recall.waitFor({ timeout: 5000 })
    expect(await recall.count()).toBe(1)
    expect(await recall.locator('[data-context-recall-icon]').count()).toBe(1)
    expect(await recall.locator('[aria-expanded]').getAttribute('aria-expanded')).toBe('false')
    // The recall follows the direct message, matching their logged order.
    expect(await page.locator('[data-chat-flow-kind="user"], [data-chat-flow-kind="context"]')
      .evaluateAll(rows => rows.map(row => row.getAttribute('data-chat-flow-kind')))).toEqual(['user', 'context'])

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, ['menu.expected.md', 'order.expected.md'])
  })

  it('adds a sidebar file after retained selection without sending and undoes it as one edit', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-add-to-chat'))
    const group = page.getByRole('treeitem', { name: /Ungrouped/ })
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    await page.locator(`[data-row-key="session:${TARGET_SESSION_ID}"]`).click()
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: 'Research notes' }).waitFor()
    const input = page.locator('[data-composer-input]').first()
    const suggestions = page.getByRole('listbox', { name: 'Trigger suggestions' })
    const directory = join(scaffold.workspaceCwd, 'workspace', 'folderx', 'nested')
    const file = join(directory, 'space name.txt')
    const sessionId = brandString<SessionId>(TARGET_SESSION_ID)
    const beforeEvents = (await readPersistedEvents(scaffold, sessionId))
      .filter(event => event.type === 'user/message' || event.type.startsWith('turn/'))
    const beforeMessages = await page.locator('[data-chat-flow-kind="user"]').count()

    // An absolute query compares the same resource spelling as the sidebar.
    await replaceReferenceQuery(page, input, `@"${directory}/`)
    const option = suggestions.getByRole('option', { name: /^space name\.txt/ })
    await option.waitFor({ timeout: 15_000 })
    await option.click()
    const chip = input.locator('[data-composer-chip]')
    await expect.poll(() => chip.textContent()).toBe('space name.txt')
    const pickerAppearance = await chip.evaluate(node => ({
      source: node.getAttribute('data-composer-chip'),
      label: node.textContent,
      icons: node.querySelectorAll('svg').length,
    }))
    await page.keyboard.press('ControlOrMeta+A')
    const pickerClipboard = await copiedText(input)
    expect(pickerClipboard).toBe(`@"${file}" `)
    await writeComposerDraft(page, input, '')

    const column = page.locator('[data-rightbar-col]')
    await page.locator('[data-sidebar-right-expand]').click()
    await column.locator('[data-sidebar-right-guide-entry="files"]').click()
    const navigator = column.locator('[data-files-navigator]:visible')
    await navigator.waitFor()
    for (const name of ['workspace', 'folderx', 'nested']) {
      const folder = navigator.getByRole('button', { name, exact: true })
      await folder.waitFor()
      if (await folder.getAttribute('aria-expanded') !== 'true') await folder.click()
    }
    const row = navigator.getByRole('button', { name: 'space name.txt', exact: true })
    await row.waitFor()
    const draft = 'Review selected, then finish.'
    await writeComposerDraft(page, input, draft)
    const word = await input.evaluate((node) => {
      const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()
      if (text === null) throw new Error('Composer draft has no text')
      const range = document.createRange()
      range.setStart(text, 'Review '.length)
      range.setEnd(text, 'Review selected'.length)
      const rect = range.getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })
    await page.mouse.dblclick(word.x, word.y)
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('selected')
    // Copy observes the editor's committed selection, not only the native range.
    await expect.poll(() => copiedText(input)).toBe('selected')

    await row.click({ button: 'right' })
    const menu = page.getByRole('menu')
    const action = menu.getByRole('menuitem', { name: 'Add to chat', exact: true })
    await action.waitFor()
    expect(await menu.getByRole('menuitem').last().textContent()).toBe('Add to chat')
    expect(await action.isEnabled()).toBe(true)
    await action.click()
    await menu.waitFor({ state: 'hidden' })
    await expect.poll(() => input.evaluate(node => node === document.activeElement)).toBe(true)
    await expect.poll(() => input.textContent()).toBe('Review selected space name.txt , then finish.')
    expect(await chip.evaluate(node => ({
      source: node.getAttribute('data-composer-chip'),
      label: node.textContent,
      icons: node.querySelectorAll('svg').length,
    }))).toEqual(pickerAppearance)
    await page.keyboard.press('ControlOrMeta+A')
    const menuClipboard = await copiedText(input)
    expect(menuClipboard).toBe(`Review selected ${pickerClipboard}, then finish.`)

    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(() => input.textContent()).toBe(draft)
    expect(await chip.count()).toBe(0)
    expect(await input.evaluate(node => node === document.activeElement)).toBe(true)
    expect(await page.locator('[data-chat-flow-kind="user"]').count()).toBe(beforeMessages)
    expect((await readPersistedEvents(scaffold, sessionId))
      .filter(event => event.type === 'user/message' || event.type.startsWith('turn/'))).toEqual(beforeEvents)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
  it('references a Session row dropped on the composer after the retained selection and undoes it as one edit', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-session-drop'))
    const group = page.getByRole('treeitem', { name: /Ungrouped/ })
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    await page.locator(`[data-row-key="session:${TARGET_SESSION_ID}"]`).click()
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: 'Research notes' }).waitFor()
    const input = page.locator('[data-composer-input]').first()
    const chip = input.locator('[data-composer-chip]')
    const sessionId = brandString<SessionId>(TARGET_SESSION_ID)
    // Opening a Session records its own settings events; a sent draft would add a message or a turn.
    const conversationEvents = async () => (await readPersistedEvents(scaffold, sessionId))
      .filter(event => event.type === 'user/message' || event.type.startsWith('turn/'))
    const beforeEvents = await conversationEvents()
    const rowOrder = () => page.locator('[data-row-key^="session:"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-row-key')))
    const beforeOrder = await rowOrder()

    // The source Session has no title in the list or on the Host, so the @ menu's pick and the drop spell one mention.
    await replaceReferenceQuery(page, input, '@reference-source')
    await (await settledSourceOption(page.getByRole('listbox', { name: 'Trigger suggestions' }))).click()
    await expect.poll(() => chip.textContent()).toBe(SOURCE_SESSION_ID)
    await page.keyboard.press('ControlOrMeta+A')
    const pickerClipboard = await copiedText(input)
    expect(pickerClipboard).toMatch(/^@\[reference-source-session\]\(dsh-session-id:[\w-]+\) $/)

    // A collapsed right Sidebar offers its own drop target over the area it would open in, which reaches over the composer.
    const collapse = page.getByRole('button', { name: 'Collapse right sidebar' })
    if (await collapse.count() > 0) await collapse.click()
    await page.locator('[data-sidebar-right-expand]').waitFor()
    const draft = 'Compare selected, then finish.'
    await writeComposerDraft(page, input, draft)
    const word = await input.evaluate((node) => {
      const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()
      if (text === null) throw new Error('Composer draft has no text')
      const range = document.createRange()
      range.setStart(text, 'Compare '.length)
      range.setEnd(text, 'Compare selected'.length)
      const rect = range.getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })
    await page.mouse.dblclick(word.x, word.y)
    // Copy observes the editor's committed selection, which the drop inserts after.
    await expect.poll(() => copiedText(input)).toBe('selected')

    const row = (await page.locator(`[data-row-key="session:${SOURCE_SESSION_ID}"]`).boundingBox())!
    const composer = (await page.locator('[data-composer-card]').filter({ has: input }).boundingBox())!
    const x = composer.x + composer.width / 2
    const y = composer.y + composer.height / 2
    await page.mouse.move(row.x + 30, row.y + row.height / 2)
    await page.mouse.down()
    await page.mouse.move(row.x + 40, row.y + row.height / 2 + 10, { steps: 3 })
    const target = page.locator('[data-drop-zone]').filter({ hasText: 'Reference this session' })
    const sidebarTarget = page.locator('[data-drop-zone]').filter({ hasText: 'Open in sidebar' })
    await sidebarTarget.waitFor()
    const card = (zone: Locator): Promise<string> => zone.evaluate(element => getComputedStyle(element.firstElementChild!).visibility)
    // Away from the composer only the Sidebar's card shows; keep the pointer moving so dragover keeps arriving.
    await expect.poll(() => card(target)).toBe('hidden')
    expect(await card(sidebarTarget)).toBe('visible')
    await expect.poll(async () => {
      await page.mouse.move(x + 1, y)
      await page.mouse.move(x, y)
      return card(target)
    }, { timeout: 15_000 }).toBe('visible')
    // Over the composer only its own card shows, though the Sidebar's target covers the same point.
    await expect.poll(() => card(sidebarTarget)).toBe('hidden')
    await page.mouse.up()

    // The selected word stays, and the reference follows it.
    await expect.poll(() => input.textContent()).toBe(`Compare selected ${SOURCE_SESSION_ID} , then finish.`)
    // The targets leave when the drag ends, after the drop itself.
    await expect.poll(() => page.locator('[data-drop-zone]').count()).toBe(0)
    expect(await chip.evaluate(node => ({ label: node.textContent, icons: node.querySelectorAll('svg').length })))
      .toEqual({ label: SOURCE_SESSION_ID, icons: 1 })
    // The keyboard is back in the draft with the caret after the reference.
    await expect.poll(() => input.evaluate(node => node === document.activeElement)).toBe(true)
    // One insertion is one undo step, however slowly the keys would have arrived.
    await page.keyboard.insertText('too')
    await expect.poll(() => input.textContent()).toBe(`Compare selected ${SOURCE_SESSION_ID} too, then finish.`)
    await page.keyboard.press('ControlOrMeta+A')
    expect(await copiedText(input)).toBe(`Compare selected ${pickerClipboard}too, then finish.`)

    await page.keyboard.press('ControlOrMeta+Z')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(() => input.textContent()).toBe(draft)
    expect(await chip.count()).toBe(0)
    // The drop neither reordered the list, opened the Session aside, nor sent anything.
    expect(await rowOrder()).toEqual(beforeOrder)
    expect(await page.locator('[data-sidebar-chat]').count()).toBe(0)
    expect(await conversationEvents()).toEqual(beforeEvents)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  async function renameSource(title: string): Promise<void> {
    const group = page.getByRole('treeitem', { name: /Ungrouped/ })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    await page.locator(`[data-row-key="session:${TARGET_SESSION_ID}"]`).click()
    const source = page.locator(`[data-row-key="session:${SOURCE_SESSION_ID}"]`)
    await source.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Rename session', exact: true })
    await dialog.getByLabel('Session name').fill(title)
    await dialog.getByRole('button', { name: 'Rename', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await expect.poll(() => source.textContent()).toContain(title)
  }

  it('finds a renamed Session by its literal title and switches identity to snapshot without changing its target', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-session-identity'))
    const title = 'Release notes'
    await renameSource(title)
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })
    const row = menu.getByRole('option').filter({ hasText: title })
    const payload = Buffer.from(JSON.stringify(SOURCE_SESSION_ID)).toString('base64url')
    await replaceReferenceQuery(page, input, '@Release')
    await row.waitFor()
    // The private enhancement controls are absent from the default composition.
    expect(await page.getByRole('group', { name: 'Reference scope' }).count()).toBe(0)
    await row.click()
    for (const [mode, next, scheme] of [
      ['identity', 'Include conversation snapshot', 'dsh-session'],
      ['context', 'Identity only', 'dsh-session-id'],
    ]) {
      const chip = input.locator(`[data-session-mode="${mode}"]`)
      expect(await chip.textContent()).toBe(title)
      expect(await chip.locator('span').evaluate(label => getComputedStyle(label, '::before').content)).toBe('none')
      expect(await chip.locator('svg').evaluate(icon => getComputedStyle(icon).fill !== 'none')).toBe(mode === 'context')
      await chip.click()
      await page.getByText(next!, { exact: false }).last().click()
      await input.click()
      await page.keyboard.press('ControlOrMeta+A')
      expect(await copiedText(input)).toBe(`@[${title}](${scheme}:${payload}) `)
    }

    await replaceReferenceQuery(page, input, '@@Release')
    await row.waitFor()
    await row.click()
    await expect.poll(() => input.locator('[data-session-mode="context"]').textContent()).toBe(title)
    await page.keyboard.press('ControlOrMeta+A')
    expect(await copiedText(input)).toBe(`@[${title}](dsh-session:${payload}) `)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('restricts @@ to sessions and keeps a picked file separate from prose', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-double-at'))
    const title = 'reference.txt Release notes'
    await renameSource(title)
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })
    const row = menu.getByRole('option').filter({ hasText: title })
    const file = menu.getByRole('option', { name: /^reference\.txt(?: workspace)?$/ })
    await replaceReferenceQuery(page, input, '@@')
    await row.waitFor()
    expect(await menu.getByText('Plugins', { exact: true }).count()).toBe(0)
    expect(await file.count()).toBe(0)
    expect(await page.getByRole('group', { name: 'Reference scope' }).count()).toBe(0)
    await page.getByText('@@ includes session history in model context when sent', { exact: true }).waitFor()

    await replaceReferenceQuery(page, input, '@reference')
    await file.waitFor()
    await row.waitFor()
    await replaceReferenceQuery(page, input, '@@reference')
    await row.waitFor()
    expect(await file.count()).toBe(0)
    await row.click()
    await expect.poll(() => input.textContent()).toBe(`${title} `)
    await expect.poll(() => input.locator('[data-composer-chip]').allTextContents()).toEqual([title])
    await input.click()
    await page.keyboard.press('ControlOrMeta+A')
    expect(await copiedText(input)).toBe(`@[${title}](dsh-session:${Buffer.from(JSON.stringify(SOURCE_SESSION_ID)).toString('base64url')}) `)

    await replaceReferenceQuery(page, input, '@reference')
    await file.click()
    await page.keyboard.type('Release notes')
    await expect.poll(() => input.textContent()).toBe(title)
    expect(await input.locator('[data-composer-chip]').allTextContents()).toEqual(['reference.txt'])
    await menu.waitFor({ state: 'hidden' })
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})

// Override-only replay answers the real Host turn without a real model; the
// allowlisted DSH_UI_REVIEW_OUTPUT records composer, sent, and reloaded DOM.
const IDENTITY_SOURCE_ID = 'bubble-identity-source'
const CONTEXT_SOURCE_ID = 'bubble-context-source'
const BUBBLE_REPLY = 'Session reference bubble reply.'

function replyChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 16, outputTokens: 4 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Read reference chips from a composer or sent bubble as comparable DOM evidence. */
function captureChips(root: Element) {
  const svgInfo = (svg: SVGElement) => ({
    artwork: {
      viewBox: svg.getAttribute('viewBox'),
      fill: svg.getAttribute('fill'),
      paths: [...svg.querySelectorAll('path')].map(path => ({
        d: path.getAttribute('d'),
        stroke: path.getAttribute('stroke'),
        fillRule: path.getAttribute('fill-rule'),
      })),
    },
    presentation: {
      fillStyle: getComputedStyle(svg).fill,
      width: svg.getAttribute('width'),
      height: svg.getAttribute('height'),
    },
  })
  const beforeChain = (element: Element) => {
    const chain: Array<{ tag: string; classes: string; before: string }> = []
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      chain.push({
        tag: node.tagName.toLowerCase(),
        classes: node.getAttribute('class') ?? '',
        before: getComputedStyle(node, '::before').content,
      })
      if (node === root) break
    }
    return chain
  }
  const chips = [...root.querySelectorAll('[data-session-mode]')].map((chip) => {
    const svgs = [...chip.querySelectorAll('svg')]
    const first = svgs[0]
    return {
      mode: chip.getAttribute('data-session-mode'),
      refChip: chip.getAttribute('data-ref-chip'),
      title: chip.getAttribute('title'),
      label: chip.textContent,
      svgCount: svgs.length,
      svg: first === undefined ? null : svgInfo(first),
      beforeChain: beforeChain(chip),
    }
  })
  const otherChips = [...root.querySelectorAll('[data-composer-chip], [data-ref-chip]')]
    .filter(chip => !chip.hasAttribute('data-session-mode') && chip.querySelector('[data-session-mode]') === null)
    .map(chip => ({
      kind: chip.getAttribute('data-ref-chip') ?? chip.getAttribute('data-composer-chip'),
      label: chip.textContent,
      title: chip.getAttribute('title'),
      svgCount: chip.querySelectorAll('svg').length,
      beforeChain: beforeChain(chip),
    }))
  return { text: root.textContent, chips, otherChips, html: root.outerHTML }
}

function prefixFree(chain: readonly { before: string }[]): boolean {
  return chain.every(entry => !entry.before.includes('@'))
}

/** Write optional phase evidence into DSH_UI_REVIEW_OUTPUT when the runner carries it. */
async function savePhaseEvidence(page: Page, phase: string, payload: unknown): Promise<void> {
  const dir = process.env.DSH_UI_REVIEW_OUTPUT
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await page.screenshot({ path: join(dir, `${phase}.png`), fullPage: true, animations: 'disabled' })
  await writeFile(join(dir, `${phase}.json`), `${JSON.stringify(payload, null, 2)}\n`)
}

describe.skipIf(MODE === 'record')('web e2e: sent session reference bubbles', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let replayDir: string | undefined

  beforeAll(async () => {
    replayDir = await mkdtemp(join(tmpdir(), 'dsh-reference-bubbles-'))
    const replayOverride = join(replayDir, 'replay.override.json')
    const doc: ReplayOverrideDoc = [{ kind: 'chunks', chunks: replyChunks(BUBBLE_REPLY) }]
    await writeFile(replayOverride, JSON.stringify(doc))
    scaffold = await launchWebScaffold({ replayFixture: join(replayDir, 'override-only.jsonl'), replayOverride })
    const baseTime = WEB_FIXTURE_TIME - 120_000
    await seedSession(scaffold, await sourceSessionFixture(IDENTITY_SOURCE_ID, 'Identity source'), IDENTITY_SOURCE_ID, undefined, { createdAt: baseTime })
    await seedSession(scaffold, await sourceSessionFixture(CONTEXT_SOURCE_ID, 'Context source'), CONTEXT_SOURCE_ID, undefined, { createdAt: baseTime + 60_000 })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await mkdir(join(scaffold.workspaceCwd, 'workspace'), { recursive: true })
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'reference.txt'), 'reference fixture\n')
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    if (replayDir !== undefined) await rm(replayDir, { recursive: true, force: true })
  })

  it('keeps identity and context references as single matching bubbles after sending and reloading', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-bubbles'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    await writeComposerDraft(page, input, 'Bubble prefix')
    await page.keyboard.insertText(' @bubble-identity')
    await menu.getByRole('option', { name: new RegExp(IDENTITY_SOURCE_ID) }).click()
    await menu.waitFor({ state: 'hidden' })
    await page.keyboard.insertText('Bubble middle')
    await page.keyboard.insertText(' @@bubble-context')
    await menu.getByRole('option', { name: new RegExp(CONTEXT_SOURCE_ID) }).click()
    await menu.waitFor({ state: 'hidden' })
    await page.keyboard.insertText('Bubble tail')
    await page.keyboard.insertText(' @reference')
    await menu.getByRole('option', { name: /^reference\.txt(?: workspace)?$/ }).click()
    await menu.waitFor({ state: 'hidden' })
    await page.keyboard.insertText('Bubble end')
    const expectedDraft = `Bubble prefix ${IDENTITY_SOURCE_ID} Bubble middle ${CONTEXT_SOURCE_ID} Bubble tail reference.txt Bubble end`
    await expect.poll(() => input.textContent()).toBe(expectedDraft)

    const composer = await input.evaluate(captureChips)
    await savePhaseEvidence(page, 'phase-1-composer', { phase: 'composer', capture: composer })
    expect(composer.chips.map(chip => [chip.mode, chip.label, chip.title])).toEqual([
      ['identity', IDENTITY_SOURCE_ID, `${IDENTITY_SOURCE_ID} · @ Identity only`],
      ['context', CONTEXT_SOURCE_ID, `${CONTEXT_SOURCE_ID} · @@ Include conversation snapshot`],
    ])
    for (const chip of composer.chips) {
      expect(chip.svgCount).toBe(1)
      expect(prefixFree(chip.beforeChain)).toBe(true)
    }
    const composerArtwork = composer.chips.map(chip => chip.svg?.artwork)
    expect(composerArtwork.map(artwork => artwork?.fill)).toEqual(['none', 'currentColor'])
    expect(composer.chips.map(chip => chip.svg?.presentation.fillStyle === 'none')).toEqual([true, false])
    expect(composer.otherChips.map(chip => [chip.label, chip.svgCount])).toEqual([['reference.txt', 1]])
    expect(composer.otherChips.every(chip => prefixFree(chip.beforeChain))).toBe(true)

    const settled = scaffold.whenTurnSettled(30_000)
    await input.press('Enter')
    await page.getByText(BUBBLE_REPLY, { exact: true }).waitFor({ timeout: 15_000 })
    const sessionId = await settled
    await expect.poll(() => input.textContent(), { timeout: 10_000 }).toBe('')

    const messages = (await readPersistedEvents(scaffold, sessionId))
      .flatMap(event => event.type === 'user/message' ? [event.data] : [])
    const direct = messages.find(message => message.source.kind === 'user')
    const directText = direct?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') ?? ''
    expect(directText).toContain('<session-identity>')
    expect(directText).toContain(`"label":"${IDENTITY_SOURCE_ID}"`)
    expect(directText).toContain(`@${CONTEXT_SOURCE_ID}`)
    expect(directText).toContain(join(scaffold.workspaceCwd, 'workspace', 'reference.txt'))
    expect(messages.filter(message => message.source.kind === 'session-reference')).toHaveLength(1)

    const userRows = page.locator('[data-chat-flow-kind="user"]')
    await expect.poll(() => userRows.count(), { timeout: 15_000 }).toBe(1)
    const bubble = userRows.locator('[data-message-bubble]').first()
    await expect.poll(() => bubble.locator('[data-ref-chip]').count(), { timeout: 15_000 }).toBe(3)
    const expectedBubble = `Bubble prefix ${IDENTITY_SOURCE_ID} Bubble middle ${CONTEXT_SOURCE_ID} Bubble tail reference.txt Bubble end`
    const sent = await bubble.evaluate(captureChips)
    await savePhaseEvidence(page, 'phase-2-sent', { phase: 'sent', capture: sent, reply: BUBBLE_REPLY })
    expect(sent.text).toBe(expectedBubble)
    expect(sent.chips.map(chip => [chip.refChip, chip.mode, chip.label, chip.title])).toEqual([
      ['session', 'identity', IDENTITY_SOURCE_ID, `@${IDENTITY_SOURCE_ID}`],
      ['session', 'context', CONTEXT_SOURCE_ID, `@${CONTEXT_SOURCE_ID}`],
    ])
    for (const chip of sent.chips) {
      expect(chip.svgCount).toBe(1)
      expect(prefixFree(chip.beforeChain)).toBe(true)
    }
    expect(sent.chips.map(chip => chip.svg?.artwork)).toEqual(composerArtwork)
    expect(sent.chips.map(chip => chip.svg?.presentation.fillStyle === 'none')).toEqual([true, false])
    expect(sent.otherChips.map(chip => [chip.kind, chip.label, chip.svgCount])).toEqual([['file', 'reference.txt', 1]])
    expect(sent.otherChips.every(chip => prefixFree(chip.beforeChain))).toBe(true)

    await page.reload({ waitUntil: 'load' })
    await expect.poll(() => userRows.count(), { timeout: 15_000 }).toBe(1)
    const reloadedBubble = userRows.locator('[data-message-bubble]').first()
    await page.getByText(BUBBLE_REPLY, { exact: true }).waitFor({ timeout: 15_000 })
    await expect.poll(() => reloadedBubble.locator('[data-ref-chip]').count(), { timeout: 15_000 }).toBe(3)
    const history = await reloadedBubble.evaluate(captureChips)
    await savePhaseEvidence(page, 'phase-3-history', { phase: 'history', capture: history, reply: BUBBLE_REPLY })
    const comparable = (capture: typeof history) => ({
      text: capture.text,
      chips: capture.chips,
      otherChips: capture.otherChips,
    })
    expect(comparable(history)).toEqual(comparable(sent))
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})
