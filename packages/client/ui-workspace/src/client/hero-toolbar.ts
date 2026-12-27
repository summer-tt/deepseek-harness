import { createElement, type ReactNode } from 'react'

// Session slots require a bound Session. Preserve only the presentation of
// closed controls for a same-workspace handoff. Never retain DOM, listeners,
// ids, URLs, menus, draft text or a reference to the previous Session.
const tags = new Set(['div', 'span', 'button', 'strong', 'small', 'svg', 'g', 'path', 'circle', 'rect', 'line', 'polyline'])
const geometry = ['viewBox', 'width', 'height', 'd', 'x', 'y', 'rx', 'cx', 'cy', 'r', 'points', 'transform',
  'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'fill-rule', 'clip-rule']

function appearance(node: Node, key: number): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent
  if (!(node instanceof Element) || !tags.has(node.localName) || node.matches('[hidden], [role="menu"], [role="dialog"], [role="listbox"]')) return null
  const props: Record<string, unknown> = { key, className: node.getAttribute('class') ?? undefined }
  if (node.localName === 'button') props.type = 'button'
  if (node instanceof SVGElement) {
    for (const name of geometry) {
      const value = node.getAttribute(name)
      if (value !== null) props[name.replace(/-([a-z])/gu, (_, ch: string) => ch.toUpperCase())] = value
    }
    for (const name of ['fill', 'stroke']) {
      const value = node.getAttribute(name)
      if (value === 'none' || value === 'currentColor') props[name] = value
    }
    const symbol = node.getAttribute('data-icon')
    if (symbol && /^[\w-]+$/u.test(symbol) && document.getElementById(symbol)?.localName === 'symbol') {
      return createElement('svg', { ...props, 'data-icon': symbol }, createElement('use', { href: `#${symbol}` }))
    }
  }
  return createElement(node.localName, props, Array.from(node.childNodes, appearance))
}

export function toolbarPreview(sessionId: string) {
  const body = Array.from(document.querySelectorAll<HTMLElement>('[data-conversation-variant="main"]'))
    .find(el => el.dataset.conversationSession === sessionId)
  const card = body?.querySelector('[data-composer-card]:not([data-queue-edit])')
  const modes = card?.querySelector('[data-hero-modes]')
  const controls = card?.querySelector('[data-hero-controls]')
  if (!modes || !controls || controls.hasAttribute('hidden')) return undefined
  return { modes: appearance(modes, 0), controls: appearance(controls, 1) }
}
