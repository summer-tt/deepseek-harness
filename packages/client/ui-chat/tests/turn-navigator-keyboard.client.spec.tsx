// @vitest-environment jsdom
/** Keyboard semantics inside the turn rail itself: one tab stop, arrow/Home/End focus, Enter/Space jump. */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { TurnNavigator } from '../src/client/chat/TurnNavigator.tsx'
import type { TurnRailItem } from '../src/client/chat/turn-rail-items.ts'
import { zh } from '../src/client/locale.ts'
import { installTurnNavigatorObserver } from './turn-navigator-fixture.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const t = makeTranslate(zh, commonZh)

function railItems(count: number): readonly TurnRailItem[] {
  return Array.from({ length: count }, (_, index) => ({
    turn: index + 1,
    prompt: `prompt ${String(index + 1)}`,
    response: '',
    anchor: { kind: 'loaded', key: `turn:${String(index + 1)}` },
  }))
}

function mark(view: ReturnType<typeof render>, turn: number): HTMLElement {
  return view.getByRole('button', { name: `跳转到第 ${String(turn)} 轮` })
}

describe('TurnNavigator keyboard interaction', () => {
  it('exposes one tab stop on the current mark and leaves Tab to the browser', async () => {
    installTurnNavigatorObserver(300)
    const items = railItems(5)
    const view = render(<TurnNavigator items={items} activeTurn={2} busyTurn={null} onNavigate={vi.fn()} t={t} />)
    await view.findByRole('button', { name: '跳转到第 2 轮' })

    const stops = view.getAllByRole('button').filter(button => button.tabIndex === 0)
    expect(stops).toEqual([mark(view, 2)])
    expect(view.getAllByRole('button').filter(button => button.tabIndex === -1)).toHaveLength(4)

    const current = mark(view, 2)
    act(() => { current.focus() })
    expect(fireEvent.keyDown(current, { key: 'Tab' })).toBe(true)
  })

  it('moves focus and preview to adjacent turns with ArrowDown/ArrowUp and stops at the ends', async () => {
    installTurnNavigatorObserver(300)
    const items = railItems(5)
    const view = render(<TurnNavigator items={items} activeTurn={2} busyTurn={null} onNavigate={vi.fn()} t={t} />)
    await view.findByRole('button', { name: '跳转到第 2 轮' })
    const current = mark(view, 2)
    act(() => { current.focus() })

    expect(fireEvent.keyDown(current, { key: 'ArrowDown' })).toBe(false)
    expect(document.activeElement).toBe(mark(view, 3))
    expect(view.getByRole('tooltip').textContent).toBe('prompt 3')
    expect(mark(view, 3).tabIndex).toBe(0)
    expect(mark(view, 2).tabIndex).toBe(-1)

    expect(fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })).toBe(false)
    expect(document.activeElement).toBe(mark(view, 2))
    expect(view.getByRole('tooltip').textContent).toBe('prompt 2')

    const first = mark(view, 1)
    act(() => { first.focus() })
    expect(fireEvent.keyDown(first, { key: 'ArrowUp' })).toBe(false)
    expect(document.activeElement).toBe(first)
    expect(view.getByRole('tooltip').textContent).toBe('prompt 1')

    const last = mark(view, 5)
    act(() => { last.focus() })
    expect(fireEvent.keyDown(last, { key: 'ArrowDown' })).toBe(false)
    expect(document.activeElement).toBe(last)
    expect(view.getByRole('tooltip').textContent).toBe('prompt 5')
  })

  it('moves focus and preview to the first and last turns with Home/End', async () => {
    installTurnNavigatorObserver(300)
    const items = railItems(5)
    const view = render(<TurnNavigator items={items} activeTurn={3} busyTurn={null} onNavigate={vi.fn()} t={t} />)
    await view.findByRole('button', { name: '跳转到第 3 轮' })
    const current = mark(view, 3)
    act(() => { current.focus() })

    expect(fireEvent.keyDown(current, { key: 'Home' })).toBe(false)
    expect(document.activeElement).toBe(mark(view, 1))
    expect(view.getByRole('tooltip').textContent).toBe('prompt 1')

    expect(fireEvent.keyDown(document.activeElement!, { key: 'End' })).toBe(false)
    expect(document.activeElement).toBe(mark(view, 5))
    expect(view.getByRole('tooltip').textContent).toBe('prompt 5')
  })

  it('renders a virtualized far mark before moving focus to it on End', async () => {
    installTurnNavigatorObserver(300)
    const items = railItems(1_000)
    const view = render(<TurnNavigator items={items} activeTurn={500} busyTurn={null} onNavigate={vi.fn()} t={t} />)
    const current = await view.findByRole('button', { name: '跳转到第 500 轮' })
    act(() => { current.focus() })

    fireEvent.keyDown(current, { key: 'End' })
    const last = await view.findByRole('button', { name: '跳转到第 1000 轮' })
    await vi.waitFor(() => { expect(document.activeElement).toBe(last) })
    expect(view.getByRole('tooltip').textContent).toBe('prompt 1000')
  })

  it('confirms the focused turn with Enter and Space without activating adjacent turns', async () => {
    installTurnNavigatorObserver(300)
    const items = railItems(5)
    const onNavigate = vi.fn()
    const view = render(<TurnNavigator items={items} activeTurn={2} busyTurn={null} onNavigate={onNavigate} t={t} />)
    await view.findByRole('button', { name: '跳转到第 2 轮' })
    const current = mark(view, 2)
    act(() => { current.focus() })
    fireEvent.keyDown(current, { key: 'ArrowDown' })
    const focused = mark(view, 3)
    expect(document.activeElement).toBe(focused)

    expect(fireEvent.keyDown(focused, { key: 'Enter' })).toBe(false)
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(items[2])
    expect(fireEvent.keyDown(focused, { key: ' ' })).toBe(false)
    expect(onNavigate).toHaveBeenCalledTimes(2)
    expect(onNavigate).toHaveBeenLastCalledWith(items[2])
  })
})
