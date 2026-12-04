/** Submit a read position only while its exact completion is committed in the main Chat. */
import { useLayoutEffect, type RefObject } from 'react'
import type { UnreadCompletion } from '@deepseek-ai/dsh-client-ui-session/client'
import type { ChatViewSlotProps } from '../contract/slots.ts'

/**
 * Acknowledge a rendered completion when the product window becomes visible and focused.
 * @param completion - Current Host receipt matched against this Chat's completed Turn.
 * @param epoch - Accepted history generation displayed by this Chat.
 * @param ref - Committed main Chat element.
 * @param mark - Binding-specific dispatch that rechecks the current authority.
 */
export function useCompletionRead(
  completion: UnreadCompletion | undefined,
  epoch: number | undefined,
  ref: RefObject<HTMLDivElement>,
  mark: ChatViewSlotProps['markCompletionRead'],
): void {
  useLayoutEffect(() => {
    const element = ref.current
    const doc = element?.ownerDocument
    const view = doc?.defaultView
    if (completion === undefined || element === null || doc === undefined || view == null) return
    let current: AbortController | undefined
    const abort = (): void => {
      current?.abort()
      current = undefined
    }
    const inspect = (): void => {
      if (!element.isConnected || doc.visibilityState !== 'visible' || !doc.hasFocus()
        || element.closest('[hidden], [inert]') !== null
        || element.checkVisibility?.({ visibilityProperty: true }) === false) {
        abort()
        return
      }
      if (current !== undefined) return
      const request = new AbortController()
      current = request
      void mark(completion, epoch, request.signal).finally(() => {
        if (current === request) current = undefined
      })
    }
    doc.addEventListener('visibilitychange', inspect)
    view.addEventListener('focus', inspect)
    view.addEventListener('blur', abort)
    inspect()
    return () => {
      doc.removeEventListener('visibilitychange', inspect)
      view.removeEventListener('focus', inspect)
      view.removeEventListener('blur', abort)
      abort()
    }
  }, [completion, epoch, ref, mark])
}
