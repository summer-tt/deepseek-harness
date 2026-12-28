/** Conversation scroll steps clamp at both ends. */
import { describe, expect, it } from 'vitest'
import { conversationScrollTop } from '../src/client/focus-targets.ts'

describe('conversationScrollTop', () => {
  it('uses a fixed small step and stops at either edge', () => {
    expect(conversationScrollTop(800, 401, 2_000, 'up', 'small')).toBe(752)
    expect(conversationScrollTop(800, 600, 2_000, 'down', 'small')).toBe(848)
    expect(conversationScrollTop(20, 400, 2_000, 'up', 'small')).toBe(0)
    expect(conversationScrollTop(1_590, 400, 2_000, 'down', 'small')).toBe(1_600)
    expect(conversationScrollTop(0, 400, 300, 'down', 'small')).toBe(0)
  })

  it('moves by half the target scrollport clientHeight', () => {
    expect(conversationScrollTop(800, 400, 2_000, 'down', 'half-page')).toBe(1_000)
    expect(conversationScrollTop(800, 400, 2_000, 'up', 'half-page')).toBe(600)
    expect(conversationScrollTop(800, 401, 2_000, 'down', 'half-page')).toBe(1_000.5)
    expect(conversationScrollTop(800, 401, 2_000, 'up', 'half-page')).toBe(599.5)
  })

  it('clamps at the top and bottom without wrapping', () => {
    expect(conversationScrollTop(50, 400, 2_000, 'up', 'half-page')).toBe(0)
    expect(conversationScrollTop(0, 400, 2_000, 'up', 'half-page')).toBe(0)
    expect(conversationScrollTop(1_500, 400, 2_000, 'down', 'half-page')).toBe(1_600)
    expect(conversationScrollTop(1_600, 400, 2_000, 'down', 'half-page')).toBe(1_600)
    expect(conversationScrollTop(1_600, 400, 2_000, 'up', 'half-page')).toBe(1_400)
  })

  it('leaves content shorter than the viewport at its clamped position', () => {
    expect(conversationScrollTop(0, 400, 300, 'down', 'half-page')).toBe(0)
    expect(conversationScrollTop(0, 400, 400, 'up', 'half-page')).toBe(0)
    expect(conversationScrollTop(0, 0, 1_000, 'down', 'half-page')).toBe(0)
  })
})
