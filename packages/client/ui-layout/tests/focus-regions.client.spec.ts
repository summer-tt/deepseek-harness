/** Left/right focus movement stays within the sidebar -> main -> rightbar order. */
import { describe, expect, it } from 'vitest'
import { adjacentFocusRegion } from '../src/client/service.ts'

describe('adjacentFocusRegion', () => {
  it('moves between the left sidebar, main conversation, and right sidebar', () => {
    expect(adjacentFocusRegion('main', 'left')).toBe('sidebar')
    expect(adjacentFocusRegion('main', 'right')).toBe('rightbar')
    expect(adjacentFocusRegion('sidebar', 'right')).toBe('main')
    expect(adjacentFocusRegion('rightbar', 'left')).toBe('main')
  })

  it('stops at both ends of the region order', () => {
    expect(adjacentFocusRegion('sidebar', 'left')).toBeUndefined()
    expect(adjacentFocusRegion('rightbar', 'right')).toBeUndefined()
  })

  it('never moves focus across regions while a modal owns input', () => {
    for (const region of ['sidebar', 'main', 'rightbar'] as const) {
      expect(adjacentFocusRegion(region, 'left', true)).toBeUndefined()
      expect(adjacentFocusRegion(region, 'right', true)).toBeUndefined()
    }
  })
})
