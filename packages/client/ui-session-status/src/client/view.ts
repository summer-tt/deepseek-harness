/** The mounted main conversation reports which history generation it actually displays. */
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import { notifySubscribers } from '@deepseek-ai/dsh-client-store'

/** A replacement registration supersedes its predecessor, including late cleanup from a previous render. */
export class ReadingView {
  private current?: { binding: SessionBinding; epoch: number | undefined; active: boolean }
  private readonly listeners = new Set<() => void>()

  /**
   * Replace the registration for the main conversation after a render commits.
   * @param binding - binding used to render the main conversation.
   * @param epoch - rendered history generation, absent for unversioned feeds.
   * @param active - whether the current conversation is displayed without an older page or a pending jump.
   * @returns releases only this registration.
   */
  set(binding: SessionBinding, epoch: number | undefined, active: boolean): () => void {
    const view = { binding, epoch, active }
    this.current = view
    notifySubscribers(this.listeners, '[session-status] Reading view')
    return () => {
      if (this.current !== view) return
      delete this.current
      notifySubscribers(this.listeners, '[session-status] Reading view')
    }
  }

  /**
   * Reject a detached, cached or superseded history window before acknowledging a completion.
   * @param binding - current main-view binding from the Session catalog.
   * @returns whether the rendered history still matches the authorized Session and event window.
   */
  matches(binding: SessionBinding): boolean {
    const view = this.current
    if (!view?.active || view.binding !== binding) return false
    const state = binding.session.getSnapshot()
    return state.openState === 'open' && !state.removed
      && (state.historyAvailability === 'confirmed' || (state.historyAvailability === undefined && view.epoch === undefined))
      && state.historyEpoch === view.epoch && binding.eventSource.getSnapshot().historyEpoch === view.epoch
  }

  /**
   * Observe changes to the rendered conversation independently of Session retention.
   * @param listener - called on main conversation registration and removal.
   * @returns unsubscribe.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}
