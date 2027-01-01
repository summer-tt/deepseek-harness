/** Reversible keyboard policy registration for main-Hero draft image shortcuts. */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/** Pure keyboard policy supplied by the plugin that owns draft image shortcut commands. */
export interface ImageNavigationPolicy {
  /** Milliseconds the hint key must be held before thumbnail badges appear. */
  readonly hintDelayMs: number
  /**
   * Key labels for the draft image at one rail position.
   * @param index - zero-based index among draft images; generic files are excluded.
   * @returns key labels for the tooltip and badge, or undefined when the image has no direct shortcut.
   */
  keys(index: number): readonly string[] | undefined
  /**
   * Whether a keydown starts the badge hint timer.
   * @param event - live keydown event.
   * @returns true when holding this key should reveal thumbnail badges.
   */
  isHint(event: KeyboardEvent): boolean
  /**
   * Resolve a direct image selection from a keydown event.
   * @param event - live keydown event.
   * @param count - number of draft images currently in the rail.
   * @returns zero-based target image index, or undefined to leave the event alone.
   */
  index(event: KeyboardEvent, count: number): number | undefined
}

/** Where plugins register the keyboard policy for main-Hero draft image previews. */
export interface ImageNavigation {
  /**
   * Register the active image keyboard policy.
   * @param policy - pure policy deciding hint keys, numbering, and direct image selection.
   * @returns idempotent withdrawal that removes this policy and exposes the previously active one.
   */
  register(policy: ImageNavigationPolicy): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Keyboard policy registration for main-Hero draft image shortcuts. */
    imageNavigation: ImageNavigation
  }
}

/** Per-instance image navigation service, policy snapshot source, and withdrawal. */
export interface ImageNavigationOwner {
  /** Service consumed by the plugin that registers image keyboard shortcuts. */
  readonly service: ImageNavigation
  /** Observable policy snapshot read by the attachment rail. */
  readonly source: HostObservable<ImageNavigationPolicy | undefined>
  /** Withdraw the service and drop every registered policy. */
  dispose(): void
}

/**
 * Create the image navigation service and its policy snapshot source for one Client plugin instance.
 * @returns the service, its policy source, and the disposal that withdraws both.
 */
export function createImageNavigation(): ImageNavigationOwner {
  const registrations: { policy: ImageNavigationPolicy }[] = []
  const listeners = new Set<() => void>()
  let active = true
  const publish = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const current = (): ImageNavigationPolicy | undefined => registrations.at(-1)?.policy
  const service: ImageNavigation = {
    register: (policy) => {
      if (!active) return () => {}
      const registration = { policy }
      registrations.push(registration)
      publish()
      let withdrawn = false
      return () => {
        if (withdrawn) return
        withdrawn = true
        const position = registrations.lastIndexOf(registration)
        if (position < 0) return
        registrations.splice(position, 1)
        publish()
      }
    },
  }
  return {
    service,
    source: {
      getSnapshot: current,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    dispose: () => {
      if (!active) return
      active = false
      registrations.length = 0
      publish()
    },
  }
}
