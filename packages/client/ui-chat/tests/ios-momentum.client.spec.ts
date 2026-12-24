// @vitest-environment jsdom
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { trackIosMomentum } from '../src/client/chat/ios-momentum.ts'

const pwa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  [pwa, 'iPhone', 5, true],
  ['Macintosh AppleWebKit/605.1.15', 'MacIntel', 5, true],
  ['Macintosh AppleWebKit/605.1.15', 'MacIntel', 0, false],
  ['Android AppleWebKit/537.36', 'Linux armv8l', 5, false],
  ['iPhone', 'iPhone', 5, false],
] as const)('tracks WebKit gestures on %s with platform %s and %i touch points', (userAgent, platform, maxTouchPoints, tracked) => {
  vi.stubGlobal('navigator', { userAgent, platform, maxTouchPoints })
  const port = document.createElement('div')
  const add = vi.spyOn(port, 'addEventListener')
  const gesture = trackIosMomentum(port, vi.fn())
  expect(!!gesture).toBe(tracked)
  if (!tracked) expect(add).not.toHaveBeenCalled()
  gesture?.dispose()
})

function fixture() {
  vi.useFakeTimers()
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(pwa)
  const port = document.createElement('div')
  const row = document.createElement('div')
  document.body.append(port)
  port.append(row)
  const settle = vi.fn()
  const gesture = trackIosMomentum(port, settle)!
  onTestFinished(() => { gesture.dispose(); port.remove() })
  return { port, row, gesture, settle }
}

it('waits for the last finger even when it lifts outside the port', () => {
  const { row, port, settle } = fixture()
  row.dispatchEvent(new Event('touchstart'))
  row.dispatchEvent(Object.assign(new Event('touchend'), { touches: [{}] }))
  port.dispatchEvent(new Event('scrollend'))
  vi.advanceTimersByTime(500)
  expect(settle).not.toHaveBeenCalled()
  document.body.dispatchEvent(new Event('touchend'))
  port.dispatchEvent(new Event('scrollend'))
  vi.advanceTimersByTime(500)
  expect(settle).toHaveBeenCalledOnce()
})

it('receives the release of an unmounted touch target and waits until inertia is idle', () => {
  const { port, row, gesture, settle } = fixture()
  row.dispatchEvent(new Event('touchstart'))
  row.remove()
  row.dispatchEvent(new Event('touchend'))
  vi.advanceTimersByTime(120)
  port.dispatchEvent(new Event('scroll'))
  vi.advanceTimersByTime(120)
  expect(gesture.active).toBe(true)
  vi.advanceTimersByTime(60)
  expect(gesture.active).toBe(false)
  expect(settle).toHaveBeenCalledOnce()
})

it('ignores nested scrollend and extends a gesture across a second drag', () => {
  const { port, row, settle } = fixture()
  port.dispatchEvent(new Event('touchstart'))
  port.dispatchEvent(new Event('touchend'))
  row.dispatchEvent(new Event('scrollend', { bubbles: true }))
  port.dispatchEvent(new Event('touchstart'))
  vi.advanceTimersByTime(300)
  expect(settle).not.toHaveBeenCalled()
  port.dispatchEvent(new Event('touchcancel'))
  port.dispatchEvent(new Event('scrollend'))
  port.dispatchEvent(new Event('scrollend'))
  expect(settle).toHaveBeenCalledOnce()
})

it.each([true, false])('detaches without settling while touching or coasting (released=%s)', (released) => {
  const { port, row, gesture, settle } = fixture()
  row.dispatchEvent(new Event('touchstart'))
  if (released) row.dispatchEvent(new Event('touchend'))
  gesture.dispose()
  port.dispatchEvent(new Event('touchstart'))
  row.dispatchEvent(new Event('touchend'))
  vi.advanceTimersByTime(500)
  expect(gesture.active).toBe(false)
  expect(settle).not.toHaveBeenCalled()
})
