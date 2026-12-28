/** Built-in Environment section: one shared title over the rows other plugins register. */
import type { ReactNode } from 'react'
import type { PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { EnvironmentSectionProps } from './slots.ts'

/** @param props - active panel controls and the Chat-owned bookmark outlet.
 * @returns Chat bookmarks for this Session.
 */
export function BookmarkSection({ dismissOverlay, renderSlot }: PropsRuntime<'conversation.session.panel.section'>
  & PropsRenderSlots<'conversation.chat.bookmarks'>): ReactNode {
  return renderSlot('conversation.chat.bookmarks', { dismissOverlay })
}

/**
 * Render the Environment rows with the section's owner values. The rows render
 * straight into the section body, so a section without rows renders nothing
 * and the panel hides it.
 * @param props - the section's owner values and child renderer.
 * @returns the row outlet.
 */
export function EnvironmentSection({ presentation, dismissOverlay, renderSlot }: EnvironmentSectionProps): ReactNode {
  return renderSlot('conversation.session.panel.environment.row', { presentation, dismissOverlay })
}
