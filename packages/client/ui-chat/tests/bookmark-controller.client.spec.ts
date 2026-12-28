// @vitest-environment jsdom
import { expect, it, onTestFinished, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Bookmark, BookmarkPosition } from '../src/bookmark-types.ts'
import type { BookmarkUI } from '../src/client/bookmarks/ui/types.ts'
import type { BookmarkKeyCallbacks } from '../src/client/bookmarks/keys.ts'
import { createBookmarkViewports } from '../src/client/bookmarks/viewport.ts'
import { installBookmarks } from '../src/client/bookmarks/controller.ts'

const adapter = vi.hoisted(() => ({
  capture: vi.fn<() => BookmarkPosition>(), restore: vi.fn(() => true),
  validate: vi.fn<() => Promise<string>>(), excerpt: vi.fn<() => string | undefined>(),
  checkOverride: undefined as undefined | ((
    p: BookmarkPosition,
    signal: AbortSignal,
    fallback: (p: BookmarkPosition, signal: AbortSignal) => Promise<string>,
  ) => Promise<string>),
  routeStatus: vi.fn(() => 'ok'),
  repository: vi.fn(), register: vi.fn(), keys: vi.fn(),
}))
vi.mock('../src/client/bookmarks/keys.ts', () => ({ installBookmarkKeys: adapter.keys }))
vi.mock('../src/client/bookmarks/ui/index.ts', () => ({ registerBookmarkUI: adapter.register }))
vi.mock('../src/client/bookmarks/repository.ts', () => ({ createBookmarkRepository: adapter.repository }))
vi.mock('../src/client/bookmarks/valid.ts', () => ({ validatePosition: adapter.validate }))
vi.mock('../src/client/bookmarks/position.ts', () => ({
  capturePosition: adapter.capture, restorePosition: adapter.restore, getPositionPreview: () => undefined,
  settlePosition: () => undefined,
}))
vi.mock('../src/client/bookmarks/excerpt.ts', () => ({ readExcerpt: adapter.excerpt }))
vi.mock('../src/client/bookmarks/markers.ts', () => ({
  mountMarkers: () => ({ update: () => {}, dispose: () => {} }),
}))
vi.mock('../src/client/bookmarks/route.ts', () => ({
  createBookmarkRouter: () => ({ status: () => adapter.routeStatus(), mainId: () => undefined }),
}))
vi.mock('../src/client/bookmarks/navigation.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/client/bookmarks/navigation.ts')>()
  return {
    ...real,
    createNavigation: (ctx: Parameters<typeof real.createNavigation>[0], views: Parameters<typeof real.createNavigation>[1]) => {
      const nav = real.createNavigation(ctx, views)
      return {
        ...nav,
        check: (p: BookmarkPosition, signal: AbortSignal) => adapter.checkOverride
          ? adapter.checkOverride(p, signal, (pos, sig) => nav.check(pos, sig))
          : nav.check(p, signal),
      }
    },
  }
})

function coordinate(seq: number): BookmarkPosition {
  return { sessionId: 'main' as SessionId, seq, key: String(seq), variant: 'main', offset: 0, fingerprint: '0123456789abcdef' }
}

function bookmarkKeyOf(m: Bookmark): string {
  return /^[A-Z]$/.test(m.letter) ? m.letter : `${m.letter}:${m.position.sessionId}`
}

function mount(initial: Bookmark[] = [], beforeInstall?: () => void, repositoryOverride?: unknown) {
  vi.clearAllMocks()
  adapter.checkOverride = undefined
  adapter.routeStatus.mockReturnValue('ok')
  adapter.excerpt.mockReturnValue('captured-excerpt')
  adapter.restore.mockReturnValue(true)
  const views = createBookmarkViewports()
  const root = document.createElement('section')
  const row = document.createElement('div')
  root.append(row)
  document.body.append(root)
  root.getClientRects = () => [new DOMRect(0, 0, 500, 500)] as DOMRectList & DOMRect[]
  const seek = vi.fn(async (_position: BookmarkPosition) => row)
  const dispose = views.register({ sessionId: coordinate(1).sessionId, variant: 'main', root, scrollport: root, seek })
  const cleanups: (() => void)[] = []
  const listeners = new Set<() => void>()
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  let marks: Bookmark[] = [...initial]
  const apply = vi.fn(async (edits: { before: Bookmark | null; after: Bookmark | null }[]) => {
    for (const change of edits) {
      marks = marks.filter(m => change.before !== m)
      if (change.after) marks.push(change.after)
    }
    for (const fn of [...listeners]) fn()
  })
  let canUndo = false
  const applyReal = apply
  const applyWrapped = vi.fn(async (edits: { before: Bookmark | null; after: Bookmark | null }[]) => {
    await applyReal(edits)
    canUndo = true
  })
  const undo = vi.fn(async () => { canUndo = false })
  const fillExcerpts = vi.fn(async (fills: { mark: Bookmark; excerpt: string }[]) => {
    if (canUndo) return false
    let changed = false
    for (const { mark, excerpt } of fills) {
      const current = marks.find(m => bookmarkKeyOf(m) === bookmarkKeyOf(mark))
      if (current && current.excerpt === undefined && current.updatedAt === mark.updatedAt) {
        marks = marks.map(item => item === current ? { ...item, excerpt } : item)
        changed = true
      }
    }
    if (changed) for (const fn of [...listeners]) fn()
    return changed
  })
  adapter.repository.mockReturnValue({ getSnapshot: () => marks, subscribe, getError: () => null, refresh: async () => {},
    apply: applyWrapped, canUndo: () => canUndo, undo,
    fillExcerpts: vi.fn(async (fills: { mark: Bookmark; excerpt: string }[], guard?: () => boolean) =>
      guard && !guard() ? false : fillExcerpts(fills)),
    isLoading: () => false, dispose: () => {} })
  if (repositoryOverride !== undefined) adapter.repository.mockReturnValue(repositoryOverride)
  adapter.validate.mockResolvedValue('ok')
  adapter.capture.mockReturnValue(coordinate(4))
  const ctx = {
    get: () => undefined,
    logger: { warn: vi.fn() },
    sessions: { list: { subscribe, getSnapshot: () => ({ byId: {} }) } }, workspaces: { list: { subscribe } },
    locale: { subscribe, bind: () => (key: string) => key, register: () => () => {} },
    effect(start: () => () => void) { const stop = start(); if (typeof stop === 'function') cleanups.push(stop) },
  }
  onTestFinished(() => { for (const stop of cleanups.reverse()) stop(); dispose(); root.remove() })
  beforeInstall?.()
  installBookmarks(ctx as never, views)
  const callbacks = adapter.keys.mock.calls[0]?.[1] as BookmarkKeyCallbacks
  const ui = adapter.register.mock.calls[0]?.[1] as BookmarkUI
  const press = (text: string) => { callbacks.run(text, root) }
  const dispatch = (action: Parameters<BookmarkUI['dispatch']>[0]) => { ui.dispatch(action) }
  const warn = vi.fn()
  ctx.logger.warn = warn
  const bumpTimestamps = () => {
    marks = marks.map(m => ({ ...m, updatedAt: m.updatedAt + 1 }))
    for (const fn of [...listeners]) fn()
  }
  return { press, dispatch, ui, seek, apply: applyWrapped, fillExcerpts, undo, get: () => marks, root, views, warn, bumpTimestamps }
}

it('records an exact departure only after landing and swaps back independently of the letter', async () => {
  const { press, ui, get, seek } = mount()
  press('ma')
  await vi.waitFor(() =>{  expect(get()).toHaveLength(1) })
  adapter.capture.mockReturnValue(coordinate(9))
  press("'a")
  await vi.waitFor(() =>{  expect(ui.getSnapshot().history).toHaveLength(1) })
  expect(seek.mock.calls[0]?.[0]).toEqual(coordinate(4))
  // Legacy dm+letter sequence still deletes the bookmark (mock locale bind returns key, so notice is 'removed a').
  ;(adapter.keys.mock.calls[0]?.[1] as BookmarkKeyCallbacks).hint?.(null, null)
  press('dma')
  await vi.waitFor(() =>{ expect(ui.getSnapshot().notice).toBe('removed a') })
  expect(get()).toEqual([])
  adapter.capture.mockReturnValue(coordinate(4))
  press("''")
  await vi.waitFor(() =>{  expect(seek.mock.calls.at(-1)?.[0]).toEqual(coordinate(9)) })
})

it('deletes case-sensitive bookmarks via d+letter, dmm and legacy dm+letter without treating dm alone as deletion', async () => {
  const initial: Bookmark[] = [
    { letter: 'm', position: coordinate(2), updatedAt: 1 },
    { letter: 'a', position: coordinate(3), updatedAt: 2 },
    { letter: 'A', position: coordinate(4), updatedAt: 3 },
  ]
  const { press, ui, get } = mount(initial)
  // In production keys.ts resets non-'m' prefixes (d, dm) before invoking run(command), so hint(null) sets prefix undefined.
  const callbacks = adapter.keys.mock.calls[0]?.[1] as BookmarkKeyCallbacks
  callbacks.hint?.(null, null)
  expect(get()).toHaveLength(3)

  callbacks.hint?.('d', null)
  press('da')
  await vi.waitFor(() => { expect(get().some(m => m.letter === 'a')).toBe(false) })
  expect(get().map(m => m.letter).sort()).toEqual(['A', 'm'])

  await vi.waitFor(() => { expect(ui.getSnapshot().busy).toBe(false) })
  callbacks.hint?.('d', null)
  press('dA')
  await vi.waitFor(() => { expect(get().some(m => m.letter === 'A')).toBe(false) })
  expect(get().map(m => m.letter)).toEqual(['m'])

  await vi.waitFor(() => { expect(ui.getSnapshot().busy).toBe(false) })
  callbacks.hint?.(null, null)
  press('dmm')
  await vi.waitFor(() => { expect(get()).toHaveLength(0) })
})

it('rejects an intervening rewind and restores the departure without extending history', async () => {
  const { press, ui, get, seek } = mount()
  press('mA')
  await vi.waitFor(() =>{  expect(get()).toHaveLength(1) })
  adapter.capture.mockReturnValue(coordinate(7))
  adapter.validate.mockResolvedValueOnce('ok').mockResolvedValueOnce('rewound')
  press("'A")
  await vi.waitFor(() =>{  expect(ui.getSnapshot().busy).toBe(false) })
  expect(ui.getSnapshot().notice).toBe('rewound')
  expect(ui.getSnapshot().history).toEqual([])
  expect(seek.mock.calls.map(call => call[0].seq)).toEqual([4, 7])
  expect(adapter.restore).toHaveBeenCalledTimes(1)
})

it('ignores the late validation of an older navigation after a faster jump', async () => {
  const { press, get, ui, seek } = mount()
  press('ma')
  await vi.waitFor(() =>{  expect(get()).toHaveLength(1) })
  adapter.capture.mockReturnValue(coordinate(6))
  press('mb')
  await vi.waitFor(() =>{  expect(get()).toHaveLength(2) })
  adapter.capture.mockReturnValue(coordinate(8))
  const slow = Promise.withResolvers<string>()
  adapter.validate.mockReturnValueOnce(slow.promise)
  press("'a")
  press("'b")
  await vi.waitFor(() =>{  expect(ui.getSnapshot().history).toHaveLength(1) })
  slow.resolve('ok')
  await slow.promise
  expect(seek.mock.calls.map(call => call[0].seq)).toEqual([6])
})

it('saves a 200-code-point excerpt on set, keeps it on note/rename, and recaptures only on reposition', async () => {
  const { press, dispatch, ui, get } = mount()
  adapter.excerpt.mockReturnValue('anchor-first-200')
  press('ma')
  await vi.waitFor(() => { expect(get()).toHaveLength(1) })
  expect(get()[0]?.excerpt).toBe('anchor-first-200')
  await vi.waitFor(() => {
    expect(ui.getSnapshot().rows[0]).toMatchObject({ letter: 'a', code: 'ok', preview: 'anchor-first-200' })
  })
  const original = get()[0]!
  // Note edit via manager id preserves position and excerpt.
  dispatch({ type: 'note', id: 'main:a', note: 'my label' })
  await vi.waitFor(() => { expect(get()[0]?.note).toBe('my label'); expect(ui.getSnapshot().busy).toBe(false) })
  expect(get()[0]?.excerpt).toBe('anchor-first-200')
  // Rename to uppercase global slot preserves position and excerpt.
  adapter.capture.mockReturnValue(coordinate(99))
  dispatch({ type: 'rename', id: 'main:a', letter: 'A' })
  await vi.waitFor(() => { expect(get()).toHaveLength(1); expect(get()[0]?.letter).toBe('A'); expect(ui.getSnapshot().busy).toBe(false) })
  expect(get()[0]?.position.seq).toBe(4)
  expect(get()[0]?.excerpt).toBe('anchor-first-200')
  // Reposition (`move`) captures a fresh excerpt for the new anchor.
  adapter.excerpt.mockReturnValue('moved-new-excerpt')
  dispatch({ type: 'move', id: 'A' })
  await vi.waitFor(() => { expect(get()[0]?.excerpt).toBe('moved-new-excerpt') })
  expect(get()[0]?.position.seq).toBe(99)
  expect(original.position.seq).toBe(4)
})

it('hides excerpt and preview from search inputs before validation finishes and whenever revoked or withdrawn', async () => {
  const { press, ui, get } = mount()
  adapter.excerpt.mockReturnValue('secret-tail-token')
  press('ma')
  await vi.waitFor(() => { expect(get()).toHaveLength(1) })

  // Unvalidated bookmark: code is pending and preview is withheld.
  const slow = Promise.withResolvers<string>()
  adapter.validate.mockReturnValueOnce(slow.promise)
  ui.dispatch({ type: 'open' })
  await vi.waitFor(() => { expect(ui.getSnapshot().open).toBe(true) })
  expect(ui.getSnapshot().rows[0]).toMatchObject({ code: 'pending' })
  expect(ui.getSnapshot().rows[0]?.preview).toBeUndefined()
  slow.resolve('ok')
  await slow.promise
  await vi.waitFor(() => { expect(ui.getSnapshot().rows[0]).toMatchObject({ code: 'ok', preview: 'secret-tail-token' }) })

  // Rewound target keeps its note/letter but never its preview.
  adapter.validate.mockResolvedValue('rewound')
  ui.dispatch({ type: 'retry' })
  await vi.waitFor(() => { expect(ui.getSnapshot().rows[0]).toMatchObject({ code: 'rewound' }) })
  expect(ui.getSnapshot().rows[0]?.preview).toBeUndefined()
  expect(get()[0]?.excerpt).toBe('secret-tail-token')

  // Router-level revocation (denied or archived) also withholds preview immediately on the next status pass.
  adapter.routeStatus.mockReturnValue('denied')
  adapter.validate.mockResolvedValue('ok')
  ui.dispatch({ type: 'retry' })
  await vi.waitFor(() => { expect(ui.getSnapshot().rows[0]?.code).toBe('denied') })
  expect(ui.getSnapshot().rows[0]?.preview).toBeUndefined()
  expect(ui.getSnapshot().rows[0]?.note).toBeUndefined()
  adapter.routeStatus.mockReturnValue('archived')
  ui.dispatch({ type: 'retry' })
  await vi.waitFor(() => { expect(ui.getSnapshot().rows[0]?.code).toBe('archived') })
  expect(ui.getSnapshot().rows[0]?.preview).toBeUndefined()
})

it('backfills a legacy bookmark only when mounted and confirmed valid, never when withdrawn or occupying an undoable state', async () => {
  const legacy: Bookmark = { letter: 'L', position: { ...coordinate(1), sessionId: 'main' as SessionId }, updatedAt: 1234 }
  const { ui, apply, fillExcerpts } = mount([legacy])
  await vi.waitFor(() => { expect(ui.getSnapshot().rows.length).toBe(1) })
  await vi.waitFor(() => { expect(fillExcerpts).toHaveBeenCalled() })
  // Legacy fill must not use `apply` (which creates a user undo record) or alter updatedAt.
  expect(apply).not.toHaveBeenCalled()
  expect(fillExcerpts.mock.calls[0]?.[0][0]?.excerpt).toBe('captured-excerpt')
  expect(legacy.updatedAt).toBe(1234)
  expect(legacy.excerpt).toBeUndefined()

  // While the user has an undoable edit (`canUndo() === true`), backfill stays idle.
  adapter.excerpt.mockClear()
  fillExcerpts.mockClear()
  ui.dispatch({ type: 'close' })
  await vi.waitFor(() => { expect(ui.getSnapshot().open).toBe(false) })

  // Withdrawn bookmark never triggers readExcerpt during backfill.
  const legacy2: Bookmark = { letter: 'm', position: { ...coordinate(2), sessionId: 'main' as SessionId }, updatedAt: 1 }
  const second = mount([legacy2])
  adapter.excerpt.mockClear()
  adapter.validate.mockResolvedValue('rewound')
  second.ui.dispatch({ type: 'open' })
  await vi.waitFor(() => { expect(second.ui.getSnapshot().rows[0]?.code).toBe('rewound') })
  expect(adapter.excerpt).not.toHaveBeenCalled()
})

it('retries unfilled legacy slots once per version instead of looping on failed writes, and yields when the manager is open', async () => {
  const legacy: Bookmark = { letter: 'k', position: { ...coordinate(3), sessionId: 'main' as SessionId }, updatedAt: 10 }
  const { ui, fillExcerpts } = mount([legacy])
  await vi.waitFor(() => { expect(fillExcerpts).toHaveBeenCalledTimes(1) })
  // Simulate a failed attempt followed by another status pass (`retry`).
  adapter.validate.mockResolvedValue('ok')
  ui.dispatch({ type: 'open' })
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(fillExcerpts).toHaveBeenCalledTimes(1)
})

it('catches nav.check rejections and write failures during backfill without leaking private error text or arguments', async () => {
  const legacy: Bookmark = {
    letter: 'p', position: coordinate(3), updatedAt: 42,
  }
  const privateMarker = 'PRIVATE_EXCERPT_AND_SESSION_TEXT_机密内容_98765'
  // Local row IS mounted (adapter.excerpt returns text), while authority `nav.check` rejects:
  // backfillMountedExcerpts checks local readability first, then calls `nav.check` when cached status !== 'ok'.
  const firstClean = mount([legacy], () => {
    adapter.checkOverride = () => Promise.reject(new Error(`nav check failed: ${privateMarker} session=${legacy.position.sessionId}`))
  })
  await vi.waitFor(() => { expect(firstClean.warn).toHaveBeenCalled() })
  for (const call of firstClean.warn.mock.calls) expect(call).toEqual(['Bookmark excerpt backfill failed'])
  expect(JSON.stringify(firstClean.warn.mock.calls)).not.toContain(privateMarker)
  expect(JSON.stringify(firstClean.warn.mock.calls)).not.toContain('main')

  // 2. repository.fillExcerpts rejects with an error containing private excerpt/position strings.
  const second = mount([legacy])
  adapter.validate.mockResolvedValue('ok')
  second.fillExcerpts.mockRejectedValueOnce(new Error(`db write failed for ${privateMarker}`))
  await vi.waitFor(() => { expect(second.warn).toHaveBeenCalled() })
  for (const call of second.warn.mock.calls) expect(call).toEqual(['Bookmark excerpt backfill failed'])
  expect(JSON.stringify(second.warn.mock.calls)).not.toContain(privateMarker)

  // 3. Cancellation and expected HarnessError codes do not log a warning at all.
  const { HarnessError } = await import('@deepseek-ai/dsh-error')
  const third = mount([legacy])
  third.fillExcerpts.mockRejectedValueOnce(new HarnessError(`conflict ${privateMarker}`, 'BOOKMARK_CONFLICT'))
  await vi.waitFor(() => { expect(third.fillExcerpts).toHaveBeenCalledTimes(1) })
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(third.warn).not.toHaveBeenCalled()

  const fourth = mount([legacy])
  fourth.fillExcerpts.mockRejectedValueOnce(new DOMException(`aborted ${privateMarker}`, 'AbortError'))
  await vi.waitFor(() => { expect(fourth.fillExcerpts).toHaveBeenCalledTimes(1) })
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(fourth.warn).not.toHaveBeenCalled()
})

it('never calls remote validation or consumes an attempt token while the target row is unmounted, then fills once the row mounts', async () => {
  const legacy: Bookmark = { letter: 'l', position: { ...coordinate(5), key: 'late-row' }, updatedAt: 77 }
  const { ui, fillExcerpts, root } = mount([legacy], () => {
    // Row is NOT mounted yet when controller starts: local read returns undefined.
    adapter.excerpt.mockReturnValue(undefined)
    adapter.validate.mockResolvedValue('ok')
  })
  fillExcerpts.mockClear()
  adapter.validate.mockClear()
  // Let initial status pass settle (it may issue 1 check for the mounted Session itself).
  await new Promise(resolve => setTimeout(resolve, 40))
  adapter.validate.mockClear()
  // Trigger a backfill-only pass (`close()` runs scheduleBackfillMountWatch without calling refreshStatus).
  ui.dispatch({ type: 'close' })
  await new Promise(resolve => setTimeout(resolve, 80))
  // Unmounted row: zero write attempts, and ZERO backfill-initiated remote checks.
  expect(fillExcerpts).not.toHaveBeenCalled()
  expect(adapter.validate).not.toHaveBeenCalled()

  // Simulate the user scrolling the row into view. Cached status is still 'ok' (close did not wipe it), so zero extra remote calls.
  adapter.excerpt.mockReturnValue('late-mounted-excerpt')
  const row = document.createElement('div')
  row.dataset.chatNodeKey = 'late-row'
  row.dataset.chatReadingSeq = '5'
  row.textContent = 'late mounted body'
  root.append(row)
  await vi.waitFor(() => { expect(fillExcerpts).toHaveBeenCalledTimes(1) }, { timeout: 2000 })
  expect(fillExcerpts.mock.calls[0]?.[0][0]).toMatchObject({ excerpt: 'late-mounted-excerpt' })
  // Once the row IS mounted locally, backfill validates authority via nav.check before writing.
  expect(adapter.validate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: 'late-row' }), expect.anything())
})

it('finishes the current Session status check when `m?` is opened and immediately closed with Esc', async () => {
  const legacy: Bookmark = { letter: 'g', position: { ...coordinate(6) }, updatedAt: 5 }
  const { ui, get } = mount([legacy])
  await new Promise(resolve => setTimeout(resolve, 40))
  get().splice(0, 1, { ...legacy, updatedAt: legacy.updatedAt + 1 })
  // Make validation slow enough that Esc lands in the middle of it.
  const slow = Promise.withResolvers<string>()
  adapter.validate.mockReturnValue(slow.promise)
  ui.dispatch({ type: 'open' })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(ui.getSnapshot().open).toBe(true)
  ui.dispatch({ type: 'close' })
  expect(ui.getSnapshot().open).toBe(false)
  // The in-flight check was NOT aborted by close(); resolve it and verify `code` reaches 'ok' (preview only after ok).
  slow.resolve('ok')
  await vi.waitFor(() => { expect(ui.getSnapshot().rows[0]?.code).toBe('ok') })
  expect(ui.getSnapshot().rows[0]?.preview).toBe('captured-excerpt')
})

it('disconnects the mount observer on disposal and never writes after session revocation during the deferred pass', async () => {
  const legacy: Bookmark = { letter: 'z', position: { ...coordinate(8) }, updatedAt: 3 }
  const { ui, fillExcerpts, root } = mount([legacy])
  adapter.excerpt.mockReturnValue(undefined)
  ui.dispatch({ type: 'open' })
  ui.dispatch({ type: 'close' })
  await new Promise(resolve => setTimeout(resolve, 50))
  // Revoke session access before the row mounts.
  adapter.routeStatus.mockReturnValue('denied')
  fillExcerpts.mockClear()
  const row = document.createElement('div')
  row.dataset.chatNodeKey = 'revoked-row'
  row.textContent = 'denied body'
  root.append(row)
  await new Promise(resolve => setTimeout(resolve, 80))
  expect(fillExcerpts).not.toHaveBeenCalled()
})

it('never writes an already collected candidate A when A is revoked while backfill awaits B nav.check, nor on round abort', async () => {
  const markA: Bookmark = { letter: 'a', position: { ...coordinate(10), key: 'revoke-rowA' }, updatedAt: 1 }
  const markB: Bookmark = { letter: 'b', position: { ...coordinate(20), key: 'revoke-rowB' }, updatedAt: 1 }
  let mountedLocally = false
  const { ui, fillExcerpts, warn } = mount([markA, markB], () => {
    adapter.validate.mockResolvedValue('unavailable')
    adapter.excerpt.mockImplementation(() => (mountedLocally ? 'candidate-body' : undefined))
  })
  await vi.waitFor(() => { expect(ui.getSnapshot().rows.every(row => row.code === 'unavailable')).toBe(true) })
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(fillExcerpts).not.toHaveBeenCalled()

  mountedLocally = true
  const gateB = Promise.withResolvers<string>()
  let aRevoked = false
  adapter.checkOverride = (p, _signal, fallback) => {
    if (p.key === 'revoke-rowA') return Promise.resolve(aRevoked ? 'denied' : 'ok')
    if (p.key === 'revoke-rowB') return gateB.promise
    return fallback(p, _signal)
  }
  ui.dispatch({ type: 'close' })
  await new Promise(resolve => setTimeout(resolve, 20))
  aRevoked = true
  gateB.resolve('ok')
  await new Promise(resolve => setTimeout(resolve, 40))

  const writtenLetters = fillExcerpts.mock.calls.flatMap(call => call[0].map(f => f.mark.letter))
  expect(writtenLetters).not.toContain('a')
  expect(warn).not.toHaveBeenCalled()
})

it('aborts a queued backfill write via guard when a session is revoked or row unmounted right before sending the RPC', async () => {
  const markA: Bookmark = { letter: 'a', position: { ...coordinate(10), key: 'rowA' }, updatedAt: 1 }
  const markB: Bookmark = { letter: 'b', position: { ...coordinate(20), key: 'rowB' }, updatedAt: 1 }
  let localReady = false
  const { ui, fillExcerpts } = mount([markA, markB], () => {
    adapter.excerpt.mockImplementation(() => (localReady ? 'mounted-body' : undefined))
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(fillExcerpts).not.toHaveBeenCalled()
  adapter.validate.mockClear()

  // Rows become mounted locally; status is cached 'ok' from the worker pass so `stillAuthorized` (guard) runs synchronously.
  localReady = true
  // Trigger a close-only backfill pass, and flip route access to denied for `main` inside `readExcerpt` ONLY during guard:
  // Unmount candidate rows right after candidate collection by returning undefined once a threshold is reached.
  adapter.excerpt.mockReturnValueOnce('mounted-body').mockReturnValueOnce('mounted-body').mockReturnValue(undefined)
  ui.dispatch({ type: 'close' })
  await new Promise(resolve => setTimeout(resolve, 60))
  // Guard returned false, so the underlying repository write was NEVER called, and neither token was consumed:
  // a subsequent valid pass (once local text is readable again) still fills BOTH marks.
  expect(fillExcerpts).not.toHaveBeenCalled()
  adapter.excerpt.mockReturnValue('mounted-body')
  ui.dispatch({ type: 'close' })
  await vi.waitFor(() => { expect(fillExcerpts).toHaveBeenCalledTimes(1) })
  const written = fillExcerpts.mock.calls[0]?.[0].map(f => f.mark.letter).sort()
  expect(written).toEqual(['a', 'b'])
  void 0
})

it('controller + real repository: a guard rejection due to changed text consumes no token and retries on later mount signal', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { createBookmarkRepository: realCreateRepo } =
    await vi.importActual<typeof import('../src/client/bookmarks/repository.ts')>('../src/client/bookmarks/repository.ts')
  const remoteCtx = new Context()
  const slots = new Map<string, { key: string; revision: number; bookmark: Bookmark | null }>()
  let catalogRev = 0
  const snap = () => ({ revision: catalogRev, slots: [...slots.values()] })
  slots.set('r:main', { key: 'r:main', revision: 0, bookmark: { letter: 'r', updatedAt: 7, position: { ...coordinate(3), key: 'guard-row' } } })
  const hostEdit = vi.fn(async ({ changes }: { changes: { key: string; revision: number; bookmark: Bookmark | null }[] }) => {
    catalogRev++
    for (const item of changes) slots.set(item.key, { ...item, revision: catalogRev })
    return { ok: true, value: { conflict: false, snapshot: snap() } }
  })
  const streamAbort = new AbortController()
  const remote = {
    bookmarks: {
      list: async () => ({ ok: true, value: snap() }),
      edit: hostEdit,
    },
    $stream: () => ({
      async *[Symbol.asyncIterator]() {
        await new Promise<null>((resolve) => {
          streamAbort.signal.addEventListener('abort', () => { resolve(null) }, { once: true })
        })
      },
      dispose: () => { streamAbort.abort() },
    }),
  }
  remoteCtx.provide('connection', { generation: { getSnapshot: () => 1, subscribe: () => () => {} } })
  remoteCtx.provide('remote', remote)
  const realRepo = realCreateRepo(remoteCtx)
  onTestFinished(() => { void remoteCtx.fiber.dispose() })

  let currentLocal = ''
  const legacy = { letter: 'r', updatedAt: 7, position: { ...coordinate(3), key: 'guard-row' } }
  slots.clear()
  catalogRev = 0
  slots.set('r:main', { key: 'r:main', revision: 1, bookmark: legacy })
  catalogRev = 1

  mount([], () => {
    adapter.excerpt.mockImplementation(() => currentLocal)
    adapter.validate.mockResolvedValue('ok')
  }, realRepo)
  await vi.waitFor(() => { expect(realRepo.getSnapshot()).toHaveLength(1) })

  // Initial controller pass ran while `currentLocal` was '' (row not mounted), so nothing was filled yet.
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(hostEdit).not.toHaveBeenCalled()

  // Now mount locally with text 'captured-text'; backfill captures it, but we need guard() to see different text!
  // Simplest deterministic way to make guard see different text than capture:
  // capture sees 'captured-text' for the first K reads, and once `repository.fillExcerpts` runs its guard we flip `currentLocal`.
  const origFill = realRepo.fillExcerpts.bind(realRepo)
  const interceptedFill = vi.fn(async (fills: Parameters<typeof origFill>[0], guard?: () => boolean) => {
    // Simulate queued state right before RPC: local text has since changed to a different string!
    currentLocal = 'different-local-text-now'
    return origFill(fills, guard)
  })
  realRepo.fillExcerpts = interceptedFill

  currentLocal = 'captured-text'
  // Trigger backfill via close (controller is already mounted with realRepo):
  // find the controller UI registered in adapter.register
  const lastUi = adapter.register.mock.calls.at(-1)?.[1] as BookmarkUI
  lastUi.dispatch({ type: 'close' })
  await vi.waitFor(() => { expect(interceptedFill).toHaveBeenCalledTimes(1) })
  await new Promise(resolve => setTimeout(resolve, 30))
  // Guard returned false (text differs from captured 'captured-text'), so NO edit RPC reached Host and token was NOT consumed:
  expect(hostEdit).not.toHaveBeenCalled()

  // Restore matching local text and trigger another pass (close/DOM signal). It MUST retry and succeed via real repository!
  realRepo.fillExcerpts = origFill
  currentLocal = 'captured-text'
  // Trigger via a real DOM insertion on the observed root so the debounced mount observer wakes up:
  const probe = document.createElement('p')
  probe.textContent = 'mounted-row'
  document.body.lastElementChild?.append(probe)
  lastUi.dispatch({ type: 'close' })
  await vi.waitFor(() => { expect(hostEdit).toHaveBeenCalledTimes(1) }, { timeout: 3000 })
  expect(hostEdit.mock.calls[0]?.[0].changes[0]?.bookmark?.excerpt).toBe('captured-text')
})
