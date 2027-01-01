/** Protected main-Hero picker navigation shared with keyboard command owners. */

/** Main Hero picker the keyboard action toggles. */
export type HeroPickerKind = 'host' | 'workspace'

/** Main Hero picker navigation provided as `ctx.heroNavigation`. */
export interface HeroNavigation {
  /**
   * Prepare one protected Host or Workspace picker toggle on the mounted main Hero.
   * @param kind - picker to toggle or switch to.
   * @param target - focused element or original input target; null selects the active element.
   * @returns a one-shot action for the captured Hero and picker, or undefined when unavailable.
   */
  preparePicker(kind: HeroPickerKind, target: Element | null): (() => void) | undefined
}

/** Mounted main Hero occurrence that validates and prepares its picker actions. */
export interface HeroNavigationSurface {
  /** Main Conversation content root of the mounted Hero. */
  readonly element: Element
  /**
   * Prepare one picker toggle for this occurrence.
   * @param kind - picker to toggle or switch to.
   * @param target - focused element or original input target; null selects the active element.
   * @returns the prepared action, or undefined when this Hero or picker cannot accept it.
   */
  preparePicker(kind: HeroPickerKind, target: Element | null): (() => void) | undefined
}

/** Per-Client Hero navigation service and mounted-Hero registration. */
export interface HeroNavigationRegistry {
  /** Value provided as the `heroNavigation` service. */
  readonly service: HeroNavigation
  /**
   * Publish one mounted main Hero until its content unmounts or leaves the Hero phase.
   * @param surface - mounted Hero surface.
   * @returns idempotent disposer withdrawing this surface.
   */
  readonly register: (surface: HeroNavigationSurface) => () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Protected picker navigation for the main Hero, provided while Conversation is mounted. */
    heroNavigation: HeroNavigation
  }
}

/**
 * Create the per-Client Hero picker navigation registry.
 * @returns the service and its mounted-Hero registration function.
 */
export function createHeroNavigation(): HeroNavigationRegistry {
  const surfaces = new Set<{ readonly surface: HeroNavigationSurface; active: boolean }>()
  return {
    service: {
      preparePicker(kind, target) {
        for (const registration of [...surfaces].reverse()) {
          if (!registration.active || !registration.surface.element.isConnected) continue
          const action = registration.surface.preparePicker(kind, target)
          if (action === undefined) continue
          let spent = false
          return () => {
            if (spent || !registration.active || !registration.surface.element.isConnected) return
            spent = true
            action()
          }
        }
        return undefined
      },
    },
    register: (surface) => {
      const registration = { surface, active: true }
      surfaces.add(registration)
      return () => {
        if (!registration.active) return
        registration.active = false
        surfaces.delete(registration)
      }
    },
  }
}
