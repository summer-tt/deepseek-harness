// Preserve geometry only. Model names, permission labels and actions belong to the old Session.
function measure(group: Element) {
  const { width, height, x, y } = group.getBoundingClientRect()
  const buttons = Array.from(group.querySelectorAll('button'), (button) => {
    const rect = button.getBoundingClientRect()
    return { left: rect.x - x, top: rect.y - y, width: rect.width, height: rect.height }
  }).filter(rect => rect.width && rect.height)
  return { width, height, buttons }
}

/**
 * Measure the closed toolbar before the previous Session leaves the main view.
 * @param sessionId - previous Session with the same Host, Workspace and draft scope.
 * @returns Toolbar dimensions when the previous view displayed regular actions.
 */
export function toolbarPreview(sessionId: string) {
  const body = Array.from(document.querySelectorAll<HTMLElement>('[data-conversation-variant="main"]'))
    .find(el => el.dataset.conversationSession === sessionId)
  const card = body?.querySelector('[data-composer-card]:not([data-queue-edit])')
  const modes = card?.querySelector('[data-hero-modes]')
  const controls = card?.querySelector('[data-hero-controls]')
  if (!modes || !controls || controls.hasAttribute('hidden')) return undefined
  return { modes: measure(modes), controls: measure(controls) }
}
