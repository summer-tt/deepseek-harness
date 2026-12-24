/** Touch and inertial-scroll lifecycle for one iOS WebKit scrollport. */

const IDLE_SETTLE_MS = 180
const IOS_DEVICE = /iPhone|iPad|iPod/
const APPLE_WEBKIT = /AppleWebKit/

/** Lifecycle handle bound to one scrollport. */
export interface IosMomentum {
  /** Whether a finger is down or released inertia is still moving the port. */
  readonly active: boolean
  /** Unbind listeners and cancel a pending settlement without calling onSettle. */
  dispose(): void
}

/** iPadOS desktop mode reports MacIntel with touch points; standalone PWAs and WebViews omit `Safari/`. */
function isIosWebKit(): boolean {
  const { userAgent, platform, maxTouchPoints } = navigator
  if (!APPLE_WEBKIT.test(userAgent)) return false
  return IOS_DEVICE.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1)
}

/**
 * Track touch, inertia, and settlement on one port.
 * @param port - Scrollport receiving the touch and scroll events.
 * @param onSettle - Called once after the last finger lifts and movement stops.
 * @returns A handle on iOS WebKit, or undefined on other platforms without binding listeners.
 */
export function trackIosMomentum(port: HTMLElement, onSettle: () => void): IosMomentum | undefined {
  if (!isIosWebKit()) return undefined
  let active = false
  let touching = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const targets = new Set<EventTarget>()

  const stopTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const settle = (): void => {
    if (!active || touching) return
    stopTimer()
    active = false
    onSettle()
  }
  const arm = (): void => {
    stopTimer()
    timer = setTimeout(() => {
      timer = undefined
      settle()
    }, IDLE_SETTLE_MS)
  }
  const releaseTargets = () => {
    for (const target of targets) {
      target.removeEventListener('touchend', touchEnd, true)
      target.removeEventListener('touchcancel', touchEnd, true)
    }
    targets.clear()
  }
  const touchStart = (event: Event): void => {
    stopTimer()
    touching = true
    active = true
    // A virtual row may leave the document before its finger lifts. The
    // last finger of a multi-touch gesture may also land outside this port.
    for (const target of [port.ownerDocument, event.target]) {
      if (!target || targets.has(target)) continue
      targets.add(target)
      target.addEventListener('touchend', touchEnd, { capture: true, passive: true })
      target.addEventListener('touchcancel', touchEnd, { capture: true, passive: true })
    }
  }
  const touchEnd = (event: Event): void => {
    if (!touching || ('touches' in event && (event as TouchEvent).touches.length > 0)) return
    touching = false
    releaseTargets()
    arm()
  }
  const onScroll = (event: Event): void => {
    if (event.target !== port || !active || touching) return
    arm()
  }
  const onScrollEnd = (event: Event): void => {
    if (event.target === port) settle()
  }
  const dispose = (): void => {
    active = false
    touching = false
    stopTimer()
    releaseTargets()
    port.removeEventListener('touchstart', touchStart, true)
    port.removeEventListener('scroll', onScroll)
    port.removeEventListener('scrollend', onScrollEnd)
  }
  port.addEventListener('touchstart', touchStart, { capture: true, passive: true })
  port.addEventListener('scroll', onScroll, { passive: true })
  port.addEventListener('scrollend', onScrollEnd, { passive: true })
  return {
    get active() { return active },
    dispose,
  }
}
