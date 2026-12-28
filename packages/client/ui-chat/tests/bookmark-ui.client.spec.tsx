// @vitest-environment jsdom
/** Floating bookmark manager keyboard, scope, privacy and entry-point contracts. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { BookmarkManager } from '../src/client/bookmarks/ui/Manager.tsx'
import { BookmarkOverlay } from '../src/client/bookmarks/ui/Views.tsx'
import { registerBookmarkUI } from '../src/client/bookmarks/ui/index.ts'
import { en, zh } from '../src/client/bookmarks/ui/locale.ts'
import type { BookmarkAction, BookmarkRow, BookmarkSnapshot, View } from '../src/client/bookmarks/ui/types.ts'
import { mountMarkers } from '../src/client/bookmarks/markers.ts'
import { capturePosition } from '../src/client/bookmarks/position.ts'

afterEach(cleanup)

const baseRows: BookmarkRow[] = [
  { id: 'main:a', sessionId: 'main', letter: 'a', title: 'Main session', note: 'alpha note', preview: 'alpha excerpt', code: 'ok', order: 1 },
  { id: 'side:a', sessionId: 'side', letter: 'a', title: 'Side session', note: 'side note', preview: 'side excerpt', code: 'ok', order: 2 },
  { id: 'X', sessionId: 'other', letter: 'X', title: 'Other session', note: 'global note', preview: 'global excerpt', code: 'ok', order: 3 },
]

const baseState: BookmarkSnapshot = {
  sessionId: 'main', open: true, rows: baseRows, history: [
    { id: 'visit:0', sessionId: 'main', letter: '', title: 'Visited place', preview: 'visited excerpt', code: 'ok' },
  ], undo: true,
}

const t: View['t'] = (key) => {
  const template = en[key as keyof typeof en] ?? key
  return template
}

function mount(overrides: Partial<BookmarkSnapshot> = {}, translate: View['t'] = t) {
  const dispatch = vi.fn<(action: BookmarkAction) => void>()
  const state: BookmarkSnapshot = { ...baseState, ...overrides }
  render(<BookmarkManager t={translate} state={state} dispatch={dispatch} />)
  return dispatch
}

function rowIds(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map(row => row.dataset.bookmarkId ?? '')
}

function click(name: string | RegExp) {
  const button = screen.getByRole('button', { name })
  fireEvent.pointerDown(button)
  fireEvent.click(button)
}

function searchBox(): HTMLElement {
  return screen.getByRole('combobox', { name: en.search })
}

function pressKey(target: Element, key: string, init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  fireEvent(target, event)
  return event.defaultPrevented
}

describe('passive keyboard hints', () => {
  it.each([en, zh])('shows only a passive positioning hint on m without changing focus', (copy) => {
    const dispatch = vi.fn()
    const translate: View['t'] = key => copy[key as keyof typeof en] ?? key
    function view(prefix?: string) {
      return <><button type="button">Transcript</button><BookmarkOverlay t={translate} dispatch={dispatch}
        useBookmarks={select => select({ ...baseState, open: false, ...(prefix !== undefined ? { prefix } : {}) })} /></>
    }
    const { rerender } = render(view())
    const target = screen.getByRole('button')
    target.focus()
    rerender(view('m'))
    const hint = screen.getByRole('status', { name: copy.position })
    expect(document.activeElement).toBe(target)
    expect(hint.querySelector('button, input, [tabindex]')).toBeNull()
    expect(Array.from(hint.querySelectorAll('kbd'), key => key.textContent)).toEqual(['↑↓', '←→', 'Shift + ↑↓', 'a–z / A–Z', 'Esc'])
    for (const word of [copy.block, copy.heading, copy.line, copy.confirm, copy.cancel]) expect(hint.textContent).toContain(word)
    rerender(view('dm'))
    expect(screen.queryByRole('status', { name: copy.position })).toBeNull()
    expect(screen.getByText(copy.deleteHint)).toBeTruthy()
    rerender(view(''))
    expect(screen.getByText('ma / mA')).toBeTruthy()
    const passive = screen.getByRole('status')
    expect(passive.querySelector('button, input, [tabindex]')).toBeNull()
    expect(passive.textContent).toContain('da / dA / dmm')
    expect(passive.textContent).toContain(copy.keyRemove)
    expect(passive.textContent).not.toContain('dma / dmA')
    rerender(view())
    expect(screen.queryByRole('status')).toBeNull()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('renders only the manager inside the overlay when open', () => {
    render(<BookmarkOverlay t={t} dispatch={vi.fn()} useBookmarks={select => select({ ...baseState, open: true })} />)
    expect(screen.getByRole('dialog', { name: en.title })).toBeTruthy()
    expect(screen.getByText('alpha excerpt')).toBeTruthy()
  })
})

it('shows the remaining keys for the lowercase m bookmark without changing jump hints', () => {
  const rows = [{ id: 'm:side', sessionId: 'main', letter: 'm', title: 'Bookmark' }]
  const view = (prefix?: string) => <BookmarkOverlay t={t} dispatch={vi.fn()}
    useBookmarks={select => select({ ...baseState, open: false, rows, ...(prefix !== undefined ? { prefix } : {}) })} />
  const { rerender } = render(view('d'))
  const letterCells = (): string[] => Array.from(
    Array.from(screen.getByRole('status').querySelectorAll('kbd')).slice(1),
    el => el.textContent ?? '',
  )
  expect(letterCells()).toEqual(['mm'])
  for (const prefix of ['dm', "'"]) {
    rerender(view(prefix))
    expect(letterCells()).toEqual(['m'])
  }
})

describe('entry-point removal', () => {
  it('registers only the shell overlay and no sidebar tab or guide entry', () => {
    const ctx = new Context()
    const slotsInject = vi.fn<(name: string, callback: () => unknown) => unknown>(
      (_name, callback) => callback(),
    )
    const register = vi.fn<(definition: { name: string; id?: string }, component: unknown) => () => void>(
      () => () => {},
    )
    ctx.provide('locale', { register: vi.fn() } as never)
    ctx.provide('slots', { inject: slotsInject, register } as never)
    registerBookmarkUI(ctx, { getSnapshot: () => baseState, subscribe: () => () => {}, dispatch: () => {} })
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]?.[0]).toMatchObject({ name: 'shell.overlay', id: 'chat.bookmarks' })
    expect(slotsInject).toHaveBeenCalledWith('shell.overlay', expect.any(Function))
  })

  it('offers no add-bookmark button or letter-creation picker in the manager', () => {
    mount()
    expect(screen.queryByText('Mark this position')).toBeNull()
    expect(screen.queryByText('标记当前位置')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Global [A-Z]$/u })).toBeNull()
  })

  it('uses the excerpt/description search label, puts Undo in the heading and keeps notice rows out when empty', () => {
    const dispatch = mount({ undo: true, busy: false })
    const search = screen.getByRole('combobox', { name: 'Search excerpts and notes' })
    expect(search.getAttribute('placeholder')).toBe('Search excerpts and notes')
    expect(screen.queryByRole('status')).toBeNull()
    expect(document.querySelector('[data-bookmark-ui="notice"]')).toBeNull()

    const undoButton = screen.getByRole('button', { name: en.undo })
    const heading = document.querySelector('[data-bookmark-ui="manager"] h2')?.parentElement
    expect(heading?.contains(undoButton)).toBe(true)
    expect(heading?.contains(screen.getByRole('button', { name: en.history }))).toBe(true)
    fireEvent.click(undoButton)
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'undo' })

    cleanup()
    mount({ undo: true, notice: 'Bookmark deleted' })
    expect(screen.getByText('Bookmark deleted')).toBeTruthy()
  })

  it('toggles the shortcut help disclosure from its summary and keeps full key hints inside', () => {
    mount()
    const footer = document.querySelector('[data-bookmark-ui="shortcuts"]') as HTMLElement
    const details = footer.querySelector('details') as HTMLDetailsElement
    const summary = screen.getByText(en.help).closest('summary')!
    expect(summary.getAttribute('aria-label')).toBe(en.help)
    // Wide test viewport (1024px) starts open; collapse then expand again.
    expect(details.open).toBe(true)
    fireEvent.click(summary)
    expect(details.open).toBe(false)

    fireEvent.click(summary)
    expect(details.open).toBe(true)
    expect(footer.textContent).toContain('Ctrl/⌘+Shift+Backspace')
    expect(footer.textContent).toContain('Ctrl/⌘+Enter')
  })

  it('starts shortcut help collapsed on a 320px narrow viewport and expands cleanly', () => {
    const originalWidth = window.innerWidth
    window.innerWidth = 320
    try {
      mount()
      const details = document.querySelector('[data-bookmark-ui="shortcuts"] details') as HTMLDetailsElement
      expect(details.open).toBe(false)
      fireEvent.click(screen.getByText(en.help).closest('summary')!)
      expect(details.open).toBe(true)
      expect(details.textContent).toContain('Ctrl/⌘+Shift+Backspace')
    } finally {
      window.innerWidth = originalWidth
    }
  })

  it('never renders an empty-letter plus marker on paragraph hover', () => {
    const host = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.chatNodeKey = 'assistant/2'
    row.dataset.chatGroupPart = 'response'
    row.dataset.chatReadingSeq = '23'
    row.dataset.chatAnchorSeq = '20'
    const paragraph = document.createElement('p')
    paragraph.textContent = 'hello world'
    paragraph.getBoundingClientRect = () => new DOMRect(20, 20, 200, 20)
    row.getBoundingClientRect = () => new DOMRect(20, 20, 200, 20)
    host.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400)
    row.append(paragraph)
    host.append(row)
    document.body.append(host)
    const range = document.createRange()
    range.selectNodeContents(paragraph)
    range.getBoundingClientRect = () => new DOMRect(20, 20, 50, 20)
    Range.prototype.getBoundingClientRect = () => new DOMRect(20, 20, 50, 20)
    const position = capturePosition(host, host, { sessionId: 'main' as never, variant: 'main' }, paragraph)
    if (!position) throw new Error('missing position')
    const onOpen = vi.fn()
    const markers = mountMarkers(host, host, onOpen, 'Add bookmark')
    markers.update([{ letter: 'a', position }])
    paragraph.dispatchEvent(new Event('pointerover', { bubbles: true }))
    return new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        expect(host.querySelector('[data-bookmark-letter=""]')).toBeNull()
        expect(host.querySelector('[aria-label="Add bookmark"]')).toBeNull()
        const button = host.querySelector<HTMLButtonElement>('[data-bookmark-letter="a"]')
        expect(button).not.toBeNull()
        button?.click()
        expect(onOpen).toHaveBeenCalledWith('a', button)
        markers.dispose()
        expect(host.querySelector('[data-bookmark-layer]')).toBeNull()
        Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
        host.remove()
        resolve()
      })
    })
  })
})

describe('scope and all-sessions filtering', () => {
  it('defaults to current-session lowercase plus all uppercase globals', () => {
    mount()
    expect(rowIds()).toEqual(['main:a', 'X'])
    const allTab = screen.getByRole('tab', { name: en.all })
    expect(allTab.getAttribute('aria-selected')).toBe('true')
    expect(rowIds()).not.toContain('side:a')
  })

  it('switches Session and Global tabs and extends lowercase via the All sessions switch', () => {
    mount()
    fireEvent.click(screen.getByRole('tab', { name: en.session }))
    expect(rowIds()).toEqual(['main:a'])
    expect(screen.getByRole('switch', { name: en.allSessions }).hasAttribute('disabled')).toBe(false)

    fireEvent.click(screen.getByRole('tab', { name: en.global }))
    expect(rowIds()).toEqual(['X'])
    expect(screen.getByRole('switch', { name: en.allSessions }).hasAttribute('disabled')).toBe(true)

    fireEvent.click(screen.getByRole('tab', { name: en.all }))
    const toggle = screen.getByRole('switch', { name: en.allSessions })
    fireEvent.click(toggle)
    expect(rowIds()).toEqual(['main:a', 'side:a', 'X'])
  })

  it('executes row actions by full row id when two sessions share letter a', () => {
    const dispatch = mount()
    fireEvent.click(screen.getByRole('switch', { name: en.allSessions }))
    const sideRow = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
      .find(row => row.dataset.bookmarkId === 'side:a')!
    expect(rowIds()).toEqual(['main:a', 'side:a', 'X'])
    fireEvent.click(sideRow.querySelector('button')!)
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'jump', id: 'side:a' })

    // Move keyboard selection from the top down to side:a.
    pressKey(searchBox(), 'ArrowUp')
    pressKey(searchBox(), 'ArrowDown')
    const refreshedSide = document.querySelector<HTMLElement>('[data-bookmark-id="side:a"]')!
    expect(refreshedSide.getAttribute('aria-selected')).toBe('true')
    pressKey(searchBox(), 'Enter')
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'jump', id: 'side:a' })
  })
})

describe('search over excerpt and description only', () => {
  it('matches substring over note and ok preview, never title, letter, sessionId, status or fuzzy sequences', () => {
    mount()
    const input = searchBox()
    fireEvent.change(input, { target: { value: 'global note' } })
    expect(rowIds()).toEqual(['X'])

    // Fuzzy subsequence across non-adjacent characters must not match substring keys.
    fireEvent.change(input, { target: { value: 'gbnl' } })
    expect(rowIds()).toEqual([])

    // Session titles are not searchable fields.
    fireEvent.change(input, { target: { value: 'Other session' } })
    expect(rowIds()).toEqual([])
    // Letter and sessionId alone are not searchable fields.
    fireEvent.change(input, { target: { value: 'main' } })
    expect(rowIds()).toEqual([])
  })

  it('never indexes hidden excerpts or status strings of unverified or revoked rows', () => {
    const rows: BookmarkRow[] = [
      { id: 'main:a', sessionId: 'main', letter: 'a', title: 'Main session', preview: 'secret withdrawn text', note: 'safe note', status: 'Content withdrawn', code: 'rewound' },
      { id: 'main:b', sessionId: 'main', letter: 'b', title: 'Main session', preview: 'ok excerpt here', note: 'b note', code: 'ok' },
      { id: 'main:c', sessionId: 'main', letter: 'c', title: 'Main session', preview: 'pending secret', code: 'pending' },
    ]
    mount({ rows })
    const input = searchBox()
    fireEvent.change(input, { target: { value: 'secret withdrawn' } })
    expect(rowIds()).toEqual([])
    expect(screen.queryByText('secret withdrawn text')).toBeNull()

    fireEvent.change(input, { target: { value: 'Content withdrawn' } })
    expect(rowIds()).toEqual([])

    fireEvent.change(input, { target: { value: 'pending secret' } })
    expect(rowIds()).toEqual([])
    expect(screen.queryByText('pending secret')).toBeNull()

    fireEvent.change(input, { target: { value: 'safe note' } })
    expect(rowIds()).toEqual(['main:a'])
  })

  it('searches code point 200 (including emoji) from the persisted 200-code-point excerpt, never position 201 onward', () => {
    // Code point 200 is an emoji (surrogate pair); the stored excerpt is truncated at 200 code points.
    const boundaryPreview = `${'字'.repeat(199)}😀尾随`
    expect(Array.from(boundaryPreview).indexOf('😀')).toBe(199)
    const persistedExcerpt = Array.from(boundaryPreview).slice(0, 200).join('')
    expect(persistedExcerpt.endsWith('😀')).toBe(true)
    mount({ rows: [
      { id: 'm:1', sessionId: 'main', letter: 'm', title: 'M', preview: persistedExcerpt, code: 'ok' },
      { id: 'n:1', sessionId: 'main', letter: 'n', title: 'N', preview: 'unrelated excerpt', code: 'ok' },
    ] })
    const input = searchBox()
    fireEvent.change(input, { target: { value: '😀' } })
    expect(rowIds()).toEqual(['m:1'])
    fireEvent.change(input, { target: { value: `${'字'.repeat(199)}😀` } })
    expect(rowIds()).toEqual(['m:1'])
    fireEvent.change(input, { target: { value: '尾随' } })
    expect(rowIds()).toEqual([])
  })
})

describe('validity and status facet', () => {
  it('shows Available only for ok, Checking for unverified, and supports exact code filtering and restore/retry', () => {
    const rows: BookmarkRow[] = [
      { id: 'a', sessionId: 'main', letter: 'a', title: 'S', code: 'ok', preview: 'ok text' },
      { id: 'b', sessionId: 'main', letter: 'b', title: 'S', code: 'pending', status: 'Streaming' },
      { id: 'c', sessionId: 'main', letter: 'c', title: 'S' },
      { id: 'd', sessionId: 'main', letter: 'd', title: 'S', code: 'archived', status: 'Conversation archived', restore: true, note: 'archived note' },
      { id: 'e', sessionId: 'main', letter: 'e', title: 'S', code: 'rewound', status: 'Content withdrawn', note: 'rewound note' },
    ]
    const dispatch = mount({ rows })
    const statusOf = (id: string) => document.querySelector<HTMLElement>(`[data-bookmark-id="${id}"] [data-bookmark-status]`)!
    expect(statusOf('a').textContent).toBe(en.available)
    expect(statusOf('b').textContent).toBe('Streaming')
    expect(statusOf('c').textContent).toBe(en.checking)
    expect(statusOf('c').dataset.bookmarkStatus).toBe('pending')

    const select = screen.getByLabelText(en.filter)
    fireEvent.change(select, { target: { value: 'ok' } })
    expect(rowIds()).toEqual(['a'])

    fireEvent.change(select, { target: { value: 'pending' } })
    expect(rowIds()).toEqual(['b', 'c'])

    fireEvent.change(select, { target: { value: 'issues' } })
    expect(rowIds()).toEqual(['b', 'c', 'd', 'e'])

    fireEvent.change(select, { target: { value: 'archived' } })
    expect(rowIds()).toEqual(['d'])
    click(en.restore)
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'restore', id: 'd' })

    fireEvent.change(select, { target: { value: 'rewound' } })
    click(en.retry)
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'retry', id: 'e' })
  })
})

describe('keyboard selection, shortcuts and native-control arbitration', () => {
  it('autofocuses the search box and moves selection with arrow keys without wrapping', () => {
    const dispatch = mount()
    const input = searchBox()
    expect(document.activeElement).toBe(input)
    expect(input.getAttribute('aria-activedescendant')).toBe('bookmark-option-main%3Aa')

    pressKey(input, 'ArrowUp')
    expect(document.querySelector('[data-bookmark-id="main:a"]')?.getAttribute('aria-selected')).toBe('true')

    pressKey(input, 'ArrowDown')
    expect(document.querySelector('[data-bookmark-id="X"]')?.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe('bookmark-option-X')

    pressKey(input, 'ArrowDown')
    expect(document.querySelector('[data-bookmark-id="X"]')?.getAttribute('aria-selected')).toBe('true')
    expect(dispatch).not.toHaveBeenCalled()

    pressKey(input, 'Enter')
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'jump', id: 'X' })
  })

  it('deletes only with Ctrl/⌘+Shift+Backspace and keeps native Ctrl+Backspace and Backspace editing', () => {
    const dispatch = mount()
    const input = searchBox()
    expect(pressKey(input, 'Backspace', { ctrlKey: true })).toBe(false)
    expect(pressKey(input, 'Backspace')).toBe(false)
    expect(pressKey(input, 'z', { ctrlKey: true })).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()

    expect(pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true })).toBe(true)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith({ type: 'delete', id: 'main:a' })
  })

  it('moves selection to neighbor only after delete succeeds, keeps it on failure, and blocks repeat or in-flight deletes', () => {
    const dispatch = vi.fn<(action: BookmarkAction) => void>()
    const props = { t, dispatch }
    const view = (rows: readonly BookmarkRow[], busy = false) =>
      <BookmarkManager {...props} state={{ ...baseState, rows, busy }} />

    const { rerender } = render(view(baseRows))
    const input = searchBox()

    // Held key repeat never triggers a delete.
    expect(pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true, repeat: true })).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()

    // Start delete of main:a; selection must not move before commit.
    pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-bookmark-id="main:a"]')?.getAttribute('aria-selected')).toBe('true')

    // While delete is in flight, neither repeat nor fresh non-repeat deletes another row.
    rerender(view(baseRows, true))
    pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true, repeat: true })
    pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true })
    expect(dispatch).toHaveBeenCalledTimes(1)

    // Failure: busy settles false and main:a remains in rows; selection stays on main:a.
    rerender(view(baseRows, false))
    expect(document.querySelector('[data-bookmark-id="main:a"]')?.getAttribute('aria-selected')).toBe('true')
    expect(document.querySelector('[data-bookmark-id="X"]')?.getAttribute('aria-selected')).toBe('false')

    // Retry and succeed: once main:a leaves rows, selection moves to neighbor X.
    pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true })
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'delete', id: 'main:a' })
    rerender(view(baseRows, true))
    rerender(view([baseRows[1]!, baseRows[2]!], false))
    expect(document.querySelector('[data-bookmark-id="X"]')?.getAttribute('aria-selected')).toBe('true')

    // Meta modifier on macOS deletes X next; with no neighbor it clears selection when the last visible row is gone.
    pressKey(input, 'Backspace', { metaKey: true, shiftKey: true })
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'delete', id: 'X' })
    rerender(view([baseRows[2]!], true))
    rerender(view([baseRows[2]!], false))
    // X is still present (write not yet committed): selection stays on X.
    expect(document.querySelector('[data-bookmark-id="X"]')?.getAttribute('aria-selected')).toBe('true')
  })

  it('does not delete or jump when no row is visible or selected row was filtered away', () => {
    const dispatch = mount()
    const input = searchBox()
    fireEvent.change(input, { target: { value: 'no such text anywhere' } })
    expect(rowIds()).toEqual([])
    pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true })
    pressKey(input, 'Enter')
    pressKey(input, 'Enter', { ctrlKey: true })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('resets the explicit selection when the query changes so stale ids cannot be deleted', () => {
    const dispatch = mount()
    const input = searchBox()
    pressKey(input, 'ArrowDown')
    expect(document.querySelector('[data-bookmark-id="X"]')?.getAttribute('aria-selected')).toBe('true')
    fireEvent.change(input, { target: { value: 'alpha' } })
    expect(rowIds()).toEqual(['main:a'])
    pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true })
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'delete', id: 'main:a' })
  })

  it('leaves select, scope tabs and IME composition gestures to their native owners', () => {
    const dispatch = mount()
    const select = screen.getByLabelText(en.filter)
    pressKey(select, 'ArrowDown')
    pressKey(select, 'ArrowUp')
    pressKey(select, 'Enter')
    pressKey(select, 'Backspace', { ctrlKey: true, shiftKey: true })
    pressKey(select, 'Enter', { ctrlKey: true })
    expect(dispatch).not.toHaveBeenCalled()
    expect(screen.queryByLabelText(en.note)).toBeNull()

    const scopeTab = document.getElementById('bookmark-scope-all')!
    pressKey(scopeTab, 'ArrowDown')
    expect(document.getElementById('bookmark-scope-session')?.getAttribute('aria-selected')).toBe('true')
    pressKey(document.getElementById('bookmark-scope-session')!, 'Enter')
    expect(dispatch).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('tab', { name: en.all }))
    const input = searchBox()
    for (const [key, init] of [
      ['Enter', {}], ['Backspace', { ctrlKey: true, shiftKey: true }], ['Enter', { ctrlKey: true }], ['ArrowDown', {}],
    ] as const) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, ...init, isComposing: true, bubbles: true, cancelable: true }))
      const legacy = new KeyboardEvent('keydown', { key, ...init, bubbles: true, cancelable: true })
      Object.defineProperty(legacy, 'keyCode', { value: 229 })
      input.dispatchEvent(legacy)
    }
    expect(dispatch).not.toHaveBeenCalled()
    expect(screen.queryByLabelText(en.note)).toBeNull()
  })

  it('keeps native search-box undo with state.undo=true and only undoes bookmarks on non-field targets', () => {
    const dispatch = mount({ undo: true })
    const input = searchBox()
    expect(pressKey(input, 'z', { ctrlKey: true })).toBe(false)
    expect(pressKey(input, 'z', { metaKey: true })).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()

    const root = document.querySelector<HTMLElement>('[data-bookmark-ui="manager"]')!
    root.tabIndex = -1
    root.focus()
    expect(pressKey(root, 'z', { ctrlKey: true })).toBe(true)
    expect(dispatch).toHaveBeenCalledWith({ type: 'undo' })
  })

  it('deletes only the exact selected row id across state updates and never falls back to another row when gone', () => {
    const dispatch = mount({ undo: true })
    const input = searchBox()
    pressKey(input, 'ArrowDown') // selects X
    pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true })
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'delete', id: 'X' })

    // Simulate X still being present on a conflict, and search filtering it out; Ctrl+Shift+Backspace must not hit main:a silently.
    fireEvent.change(input, { target: { value: 'no-match-at-all' } })
    pressKey(input, 'Backspace', { ctrlKey: true, shiftKey: true })
    expect(dispatch.mock.calls.filter(([action]) => action.type === 'delete')).toHaveLength(1)
  })

  it('never lets Ctrl/⌘+Backspace or description-editor shortcuts delete a bookmark', () => {
    const dispatch = mount()
    const input = searchBox()
    pressKey(input, 'Enter', { ctrlKey: true })
    const noteInput = screen.getByLabelText<HTMLInputElement>(en.note)
    expect(document.activeElement).toBe(noteInput)

    pressKey(noteInput, 'Backspace')
    pressKey(noteInput, 'Backspace', { ctrlKey: true })
    pressKey(noteInput, 'Backspace', { ctrlKey: true, shiftKey: true })
    expect(dispatch).not.toHaveBeenCalled()

    fireEvent.change(noteInput, { target: { value: '  updated note  ' } })
    pressKey(noteInput, 'Enter')
    expect(dispatch).toHaveBeenCalledWith({ type: 'note', id: 'main:a', note: 'updated note' })
    expect(screen.queryByLabelText(en.note)).toBeNull()
    expect(document.activeElement).toBe(searchBox())
  })

  it('cancels the editor on Escape without saving, then closes on a second Escape', () => {
    const dispatch = mount()
    pressKey(searchBox(), 'Enter', { ctrlKey: true })
    const noteInput = screen.getByLabelText<HTMLInputElement>(en.note)
    fireEvent.change(noteInput, { target: { value: 'draft not saved' } })
    pressKey(noteInput, 'Escape')
    expect(dispatch).not.toHaveBeenCalled()
    expect(screen.queryByLabelText(en.note)).toBeNull()
    expect(document.activeElement).toBe(searchBox())

    pressKey(searchBox(), 'Escape')
    expect(dispatch).toHaveBeenCalledWith({ type: 'close' })
  })

  it('ignores IME-composing keys while editing a note', () => {
    mount()
    pressKey(searchBox(), 'Enter', { ctrlKey: true })
    const noteInput = screen.getByLabelText<HTMLInputElement>(en.note)
    noteInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
    noteInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }))
    expect(screen.getByLabelText(en.note)).toBeTruthy()
  })
})

describe('touch actions, rename and history', () => {
  it('closes only the letter picker after rename and keeps the editor draft editable across success or failure', () => {
    const dispatch = vi.fn<(action: BookmarkAction) => void>()
    const view = (rows: readonly BookmarkRow[], busy = false) =>
      <BookmarkManager t={t} dispatch={dispatch} state={{ ...baseState, rows, busy }} />
    const { rerender } = render(view(baseRows))

    const row = screen.getByText('alpha note').closest('[role="option"]') as HTMLElement
    fireEvent.click(within(row).getByText(en.edit))
    const draft = screen.getByLabelText<HTMLInputElement>(en.note)
    fireEvent.change(draft, { target: { value: 'unsaved draft' } })

    click(en.rename)
    fireEvent.click(within(row).getByRole('button', { name: new RegExp(`^${en.local}`, 'u') }))
    fireEvent.click(screen.getByRole('button', { name: `${en.renameLetter} z` }))

    expect(dispatch).toHaveBeenLastCalledWith({ type: 'rename', id: 'main:a', letter: 'z' })
    // Picker is closed, editor and its unsaved draft remain.
    expect(screen.queryByRole('button', { name: `${en.renameLetter} z` })).toBeNull()
    expect(screen.getByLabelText<HTMLInputElement>(en.note).value).toBe('unsaved draft')

    // Failure: busy cycle finishes and id main:z never appears. Editor stays on main:a.
    rerender(view(baseRows, true))
    rerender(view(baseRows, false))
    expect(screen.getByLabelText<HTMLInputElement>(en.note).value).toBe('unsaved draft')
    expect(document.querySelector('[data-bookmark-editor="main:a"]')).not.toBeNull()

    // Success on retry: commit main:z. Editor stays open, draft survives, next save uses the new id.
    click(en.rename)
    fireEvent.click(within(document.querySelector('[data-bookmark-id="main:a"]') as HTMLElement).getByRole('button', { name: new RegExp(`^${en.local}`, 'u') }))
    fireEvent.click(screen.getByRole('button', { name: `${en.renameLetter} z` }))
    const renamedRow: BookmarkRow = { ...baseRows[0]!, id: 'main:z', letter: 'z' }
    rerender(view([renamedRow, baseRows[1]!, baseRows[2]!], true))
    rerender(view([renamedRow, baseRows[1]!, baseRows[2]!], false))

    const renamedEditor = document.querySelector('[data-bookmark-editor="main:z"]')
    expect(renamedEditor).not.toBeNull()
    const inputAfter = screen.getByLabelText<HTMLInputElement>(en.note)
    expect(inputAfter.value).toBe('unsaved draft')
    fireEvent.click(within(document.querySelector('[data-bookmark-id="main:z"]') as HTMLElement).getByRole('button', { name: en.save }))
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'note', id: 'main:z', note: 'unsaved draft' })
    expect(screen.queryByLabelText(en.note)).toBeNull()
  })

  it('exposes move, remove and undo actions by full row id and never emits set', () => {
    const dispatch = mount()
    const row = screen.getByText('alpha note').closest('[role="option"]') as HTMLElement
    fireEvent.click(within(row).getByText(en.edit))
    fireEvent.click(within(row).getByText(en.move))
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'move', id: 'main:a' })
    fireEvent.click(within(row).getByText(en.remove))
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'delete', id: 'main:a' })

    click(en.undo)
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'undo' })
    expect(dispatch.mock.calls.some(([action]) => action.type === 'set')).toBe(false)
  })

  it('keeps reading history and restore-by-id in the history view without edit actions', () => {
    const dispatch = mount()
    fireEvent.click(screen.getByRole('button', { name: en.history }))
    expect(rowIds()).toEqual(['visit:0'])
    expect(screen.queryByText(en.edit)).toBeNull()
    pressKey(searchBox(), 'Enter')
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'history', id: 'visit:0' })
  })
})

describe('layout hierarchy and visual contracts (task-50)', () => {
  const sheet = readFileSync(
    resolve(import.meta.dirname, '../src/client/bookmarks/ui/Bookmarks.module.css'),
    'utf8',
  )

  it('keeps all-sessions beside the scope control on desktop and nav/markers on a single row', () => {
    mount({ undo: true })
    const scopeGroup = document.getElementById('bookmark-scope-all')?.parentElement?.parentElement
    const allSessionsSwitch = screen.getByRole('switch', { name: en.allSessions })
    expect(scopeGroup?.contains(allSessionsSwitch)).toBe(true)
    // Scope group precedes the search+status row in the filter stack.
    const filters = scopeGroup?.parentElement as HTMLElement
    expect(Array.from(filters.children).indexOf(scopeGroup as HTMLElement)).toBeLessThan(
      Array.from(filters.children).indexOf(searchBox().closest('label')?.parentElement as HTMLElement),
    )
    // Previous, Next, Return and Show markers share one tools row container.
    const navRow = screen.getByRole('button', { name: en.previous }).parentElement
    expect(navRow).not.toBeNull()
    for (const label of [en.previous, en.next, en.return, en.markers]) {
      expect(navRow?.textContent).toContain(label)
    }
    expect(sheet).toMatch(/\.toolsRow\s*\{[^}]*flex-wrap:\s*wrap/u)
  })

  it('hides summary keycap shorthand when expanded and shows expand affordance when collapsed', () => {
    mount()
    const details = document.querySelector('[data-bookmark-ui="shortcuts"] details') as HTMLDetailsElement
    const summary = details.querySelector('summary') as HTMLElement
    // Desktop starts open: no duplicate quick-key caps in summary, chevron marked open.
    expect(details.open).toBe(true)
    expect(summary.getAttribute('aria-expanded')).toBe('true')
    expect(summary.querySelector('[aria-hidden="true"] [class*="quickKeys"], [class*="quickKeys"]')).toBeNull()

    fireEvent.click(summary)
    expect(details.open).toBe(false)
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(summary.querySelector('[class*="quickKeys"] kbd')).not.toBeNull()
    expect(sheet).toMatch(/\.helpChevron\s*\{[^}]*border-bottom/u)
    expect(sheet).toMatch(/\.helpSummary:focus-visible\s*\{[^}]*outline/u)
  })

  it('aligns letter gutter with title, status and Edit, styles description primary and clamps excerpt to 3 full lines', () => {
    mount()
    const firstItem = document.querySelector('[role="option"]') as HTMLElement
    const letter = firstItem.querySelector('kbd')!
    const body = firstItem.querySelector('[class*="rowBody"]')!
    expect(letter.parentElement?.firstElementChild).toBe(letter)
    expect(letter.parentElement?.contains(body)).toBe(true)

    const header = body.querySelector('[class*="titleGroup"]') as HTMLElement
    expect(header.querySelector('[data-bookmark-source]')).not.toBeNull()
    expect(header.querySelector('[data-bookmark-status]')).not.toBeNull()
    // Single jump button per row (tabIndex=-1 for listbox keyboard model) plus a separate Edit button.
    const buttons = within(firstItem).getAllByRole('button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]?.getAttribute('tabindex')).toBe('-1')
    expect(buttons[0]?.textContent).toContain('alpha note')
    expect(buttons[0]?.textContent).toContain('Main session')
    expect(within(firstItem).getByRole('button', { name: en.edit })).toBeTruthy()

    const noteEl = firstItem.querySelector('[data-bookmark-note]') as HTMLElement
    const excerptEl = firstItem.querySelector('[data-bookmark-excerpt]') as HTMLElement
    expect(noteEl.textContent).toBe('alpha note')
    expect(excerptEl.textContent).toBe('alpha excerpt')
    expect(sheet).toMatch(/\.note\s*\{[^}]*--dsw-alias-label-primary/u)
    expect(sheet).toMatch(/\.preview\s*\{[^}]*--dsw-alias-label-secondary/u)
    // Full 3 lines at 20px line-height: max-height equals 60px so no partial 4th line peeks through.
    const previewBlock = /\.preview\s*\{([^}]*)\}/u.exec(sheet)?.[1] ?? ''
    expect(previewBlock).toContain('white-space: normal')
    expect(previewBlock).toContain('-webkit-line-clamp: 3')
    expect(previewBlock).toContain('overflow: hidden')
    expect(previewBlock).toContain('line-height: 20px')
    expect(previewBlock).toContain('max-height: 60px')
    expect(previewBlock).toContain('overflow-wrap: anywhere')

    // Selected and focused rows have both fill and edge indicator.
    expect(sheet).toMatch(/\.item\[aria-selected="true"\]\s*\{[^}]*background:[^}]*box-shadow:\s*inset/u)
  })

  it('narrow layout folds search and status cleanly with full-width search and non-overlapping select', () => {
    const narrow = sheet.split('@media (max-width: 560px)')[1] ?? ''
    expect(narrow).toMatch(/\.searchBar\s*\{\s*flex-wrap:\s*wrap/u)
    expect(narrow).toMatch(/\.search\s*\{\s*flex:\s*1 1 100%/u)
    const selectBlock = /\.searchBar select\s*\{([^}]*)\}/u.exec(narrow)?.[1] ?? ''
    expect(selectBlock).toContain('min-width: 136px')
    expect(selectBlock).toContain('max-width: 100%')
  })

  it('keeps Chinese multi-status, long CJK text, editing and expanded shortcut help interactive without regressions', () => {
    const zhT: View['t'] = key => zh[key as keyof typeof zh] ?? key
    const longCjk = '这是很长的一段中文摘录内容'.repeat(40)
    const rows: BookmarkRow[] = [
      { id: '中文甲', sessionId: 'main', letter: 'a', title: '会话甲：关于分布式锁与幂等性的详细讨论记录', note: '重点结论：必须加版本号校验', preview: `${longCjk}\n\n   ${longCjk}`, code: 'ok' },
      { id: 'B', sessionId: 'other', letter: 'B', title: '另一工作区的长标题会话示例用于检查标题截断表现是否自然换行', note: '全局对照笔记', preview: '正常对照摘录内容', code: 'ok' },
      { id: 'main:c', sessionId: 'main', letter: 'c', title: '归档会话示例', note: '归档描述仍可阅读', status: zh.statusArchived, code: 'archived', restore: true },
      { id: 'main:d', sessionId: 'main', letter: 'd', title: '回退会话示例', note: '回退说明', status: zh.statusRewound, code: 'rewound' },
    ]
    const dispatch = vi.fn<(action: BookmarkAction) => void>()
    render(<BookmarkManager t={zhT} state={{ sessionId: 'main', open: true, rows, history: [], undo: true, notice: '已删除书签 b' }} dispatch={dispatch} />)

    expect(screen.getByText('已删除书签 b')).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '搜索摘录和描述' })).toBeTruthy()
    // Status text in Chinese for archived row.
    const archivedOption = document.querySelector('[data-bookmark-id="main:c"]')!
    expect(archivedOption.querySelector('[data-bookmark-status]')?.textContent).toBe(zh.statusArchived)
    expect(within(archivedOption as HTMLElement).getByRole('button', { name: zh.restore })).toBeTruthy()

    // Open Edit on the long-text row, edit note, keep text intact.
    fireEvent.click(within(document.querySelector('[data-bookmark-id="中文甲"]') as HTMLElement).getByRole('button', { name: zh.edit }))
    const noteInput = screen.getByLabelText<HTMLInputElement>(zh.note)
    expect(noteInput.value).toBe('重点结论：必须加版本号校验')
    fireEvent.change(noteInput, { target: { value: '更新后的中文描述：补充回退约束' } })
    fireEvent.click(screen.getByRole('button', { name: zh.save }))
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'note', id: '中文甲', note: '更新后的中文描述：补充回退约束' })

    // Collapse and expand shortcut help on narrow-like rendering path and verify Chinese labels.
    const summary = screen.getByText(zh.help).closest('summary')!
    fireEvent.click(summary)
    fireEvent.click(summary)
    const footer = document.querySelector('[data-bookmark-ui="shortcuts"]') as HTMLElement
    expect(footer.textContent).toContain('编辑描述')
    expect(footer.textContent).toContain('Ctrl/⌘+Shift+Backspace')
  })
})
