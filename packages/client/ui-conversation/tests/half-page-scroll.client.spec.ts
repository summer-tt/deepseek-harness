/** Half-page conversation scrolling steps by exactly half the scrollport height and clamps at both ends. */
import { describe, expect, it } from 'vitest'
import { halfPageScrollTop } from '../src/client/focus-targets.ts'

describe('halfPageScrollTop', () => {
  it('moves by half the target scrollport clientHeight', () => {
    expect(halfPageScrollTop(800, 400, 2_000, 'down')).toBe(1_000)
    expect(halfPageScrollTop(800, 400, 2_000, 'up')).toBe(600)
    expect(halfPageScrollTop(800, 401, 2_000, 'down')).toBe(1_000.5)
    expect(halfPageScrollTop(800, 401, 2_000, 'up')).toBe(599.5)
  })

  it('clamps at the top and bottom without wrapping', () => {
    expect(halfPageScrollTop(50, 400, 2_000, 'up')).toBe(0)
    expect(halfPageScrollTop(0, 400, 2_000, 'up')).toBe(0)
    expect(halfPageScrollTop(1_500, 400, 2_000, 'down')).toBe(1_600)
    expect(halfPageScrollTop(1_600, 400, 2_000, 'down')).toBe(1_600)
    expect(halfPageScrollTop(1_600, 400, 2_000, 'up')).toBe(1_400)
  })

  it('leaves content shorter than the viewport at its clamped position', () => {
    expect(halfPageScrollTop(0, 400, 300, 'down')).toBe(0)
    expect(halfPageScrollTop(0, 400, 400, 'up')).toBe(0)
    expect(halfPageScrollTop(0, 0, 1_000, 'down')).toBe(0)
  })
})
