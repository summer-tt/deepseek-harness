/** Zen Remote virtual IDs carry the route that published the Session. */
export function sessionRoute(id: string): string | undefined {
  return /^zr~([a-f0-9]{8})~.+$/us.exec(id)?.[1]
}

/** Cross-Host chips copy and serialize as text without a native snapshot link. */
export function formatSessionTarget(label: string, locator?: string): string {
  const safeLabel = label.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ')
    .replaceAll('[', '［').replaceAll(']', '］').replaceAll('dsh-session:', 'dsh-session꞉').trim()
  const target = locator === undefined ? 'DSH session target unavailable from this Host' : `DSH session target: ${locator}`
  return `@${safeLabel} [${target}]`
}

/** Browser codec for catalog rows that have no Host-formatted mention yet. */
export function catalogSessionMention(label: string, id: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify(id))
  const payload = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
  return `@[${label.replace(/[\\\]]/gu, '\\$&')}](dsh-session:${payload})`
}
