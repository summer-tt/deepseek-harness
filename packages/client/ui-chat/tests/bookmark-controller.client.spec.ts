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
  validate: vi.fn<() => Promise<string>>(),
  repository: vi.fn(), register: vi.fn(), keys: vi.fn(),
}))
vi.mock('../src/client/bookmarks/keys.ts', () => ({ installBookmarkKeys: adapter.keys }))
vi.mock('../src/client/bookmarks/ui/index.ts', () => ({ registerBookmarkUI: adapter.register }))
vi.mock('../src/client/bookmarks/repository.ts', () => ({ createBookmarkRepository: adapter.repository }))
vi.mock('../src/client/bookmarks/valid.ts', () => ({ validatePosition: adapter.validate }))
vi.mock('../src/client/bookmarks/position.ts', () => ({
  capturePosition: adapter.capture, restorePosition: adapter.restore, getPositionPreview: () => undefined,
}))
vi.mock('../src/client/bookmarks/route.ts', () => ({ createBookmarkRouter: () => ({ status: () => 'ok' }) }))

function coordinate(seq: number): BookmarkPosition {
  return { sessionId: 'main' as SessionId, seq, key: String(seq), variant: 'main', offset: 0, fingerprint: '0123456789abcdef' }
}

function mount() {
  vi.clearAllMocks()
  const views = createBookmarkViewports()
  const root = document.createElement('section')
  const row = document.createElement('div')
  root.append(row)
  document.body.append(root)
  root.getClientRects = () => [new DOMRect(0, 0, 500, 500)] as DOMRectList & DOMRect[]
  const seek = vi.fn(async (_position: BookmarkPosition) => row)
  const dispose = views.register({ sessionId: coordinate(1).sessionId, variant: 'main', root, scrollport: root, seek })
  const cleanups: (() => void)[] = []
  const subscribe = () => () => {}
  let marks: Bookmark[] = []
  const apply = vi.fn(async (edits: { before: Bookmark | null; after: Bookmark | null }[]) => {
    for (const change of edits) {
      marks = marks.filter(m => change.before !== m)
      if (change.after) marks.push(change.after)
    }
  })
  adapter.repository.mockReturnValue({ getSnapshot: () => marks, subscribe, getError: () => null,
    apply, canUndo: () => false, isLoading: () => false, dispose: () => {} })
  adapter.validate.mockResolvedValue('ok')
  adapter.capture.mockReturnValue(coordinate(4))
  const ctx = {
    sessions: { list: { subscribe, getSnapshot: () => ({ byId: {} }) } }, workspaces: { list: { subscribe } },
    locale: { subscribe, bind: () => (key: string) => key, register: subscribe },
    effect(start: () => () => void) { const stop = start(); if (typeof stop === 'function') cleanups.push(stop) },
  }
  onTestFinished(() => { for (const stop of cleanups.reverse()) stop(); dispose(); root.remove() })
  installBookmarks(ctx as never, views)
  const callbacks = adapter.keys.mock.calls[0]?.[1] as BookmarkKeyCallbacks
  const ui = adapter.register.mock.calls[0]?.[1] as BookmarkUI
  const press = (text: string) => { callbacks.run(text, root) }
  return { press, ui, seek, apply, get: () => marks }
}

it('records an exact departure only after landing and swaps back independently of the letter', async () => {
  const { press, ui, get, seek } = mount()
  press('ma')
  await vi.waitFor(() =>{  expect(get()).toHaveLength(1) })
  adapter.capture.mockReturnValue(coordinate(9))
  press("'a")
  await vi.waitFor(() =>{  expect(ui.getSnapshot().history).toHaveLength(1) })
  expect(seek.mock.calls[0]?.[0]).toEqual(coordinate(4))
  press('dma')
  await vi.waitFor(() =>{  expect(get()).toEqual([]) })
  adapter.capture.mockReturnValue(coordinate(4))
  press("''")
  await vi.waitFor(() =>{  expect(seek.mock.calls.at(-1)?.[0]).toEqual(coordinate(9)) })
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
