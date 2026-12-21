/** Cross-Host Session addresses for the reference menu and composer drop targets. */
import type { ReferenceInsert } from '@deepseek-ai/dsh-client-ui-conversation/client'

/**
 * Extract the Host route from a Zen Remote virtual Session id.
 * @param id - Session id as listed in this client.
 * @returns The Zen Remote route, or undefined for local Sessions.
 */
export function sessionRoute(id: string): string | undefined {
  return /^zr~([a-f0-9]{8})~/u.exec(id)?.[1]
}

/**
 * Escape the Session title so it cannot introduce another target or a snapshot link.
 * @param label - Displayed Session name.
 * @param locator - Peer address relative to the receiving Host, absent when unavailable.
 * @returns Plain text without an active snapshot link.
 */
export function formatSessionTarget(label: string, locator?: string): string {
  const safeLabel = label.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ')
    .replaceAll('[', '［').replaceAll(']', '］').replaceAll('dsh-session:', 'dsh-session꞉').trim()
  const target = locator === undefined ? 'DSH session target unavailable from this Host' : `DSH session target: ${locator}`
  return `@${safeLabel} [${target}]`
}

/**
 * Build a cross-Host chip whose clipboard text matches the text sent to the Host.
 * @param label - Displayed Session name.
 * @param address - Zen's address relative to the composer Host, if available.
 * @param unavailable - Localized chip label when no valid address exists.
 * @returns The plain-text reference shared by picks and drops.
 */
export function crossHostReference(label: string, address: string | undefined, unavailable: string): ReferenceInsert {
  const locator = address !== undefined && /^zr~[a-f0-9]{8}~[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(address)
    ? address : undefined
  const text = formatSessionTarget(label, locator)
  return {
    source: 'reference', ref: text, label: locator === undefined ? unavailable : label,
    appearance: 'session', clipboardText: text,
  }
}
