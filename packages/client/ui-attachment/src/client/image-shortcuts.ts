import { useEffect, useState } from 'react'
import type { RefObject } from 'react'
import { modalSelector, observeComposition } from '@deepseek-ai/dsh-client-ui-primitives/client'

/**
 * Leave Command+digits available for browser tabs.
 * @returns The visiting client's image modifier.
 */
export function imageModifier(): '⌘' | '⌥' | 'Alt' {
  const desktop = document.documentElement.dataset.platform
  if (!/darwin|mac|iphone|ipad/iu.test(desktop ?? navigator.platform)) return 'Alt'
  return desktop === undefined ? '⌥' : '⌘'
}

type Modifier = ReturnType<typeof imageModifier>

function matches(event: KeyboardEvent, modifier: Modifier): boolean {
  return !event.ctrlKey && !event.shiftKey && (modifier === '⌘'
    ? event.metaKey && !event.altKey : event.altKey && !event.metaKey)
}

/**
 * Resolve physical digits so Option-modified characters still select the intended image.
 * @param event - eligible non-composing keydown.
 * @param modifier - platform modifier.
 * @param count - number of images in rail order.
 * @returns Zero-based shortcut target when the image exists.
 */
export function imageIndex(event: KeyboardEvent, modifier: Modifier, count: number): number | undefined {
  if (!matches(event, modifier)) return undefined
  const digit = event.code ? /^Digit([1-9])$/u.exec(event.code)?.[1] : event.key
  const index = Number(digit) - 1
  if (!(index >= 0 && index < Math.min(9, count))) return undefined
  event.preventDefault()
  event.stopPropagation()
  return index
}

/**
 * Own Hero image shortcuts only while a visible composer has previewable images.
 * @param rail - local rail used to identify the active composer.
 * @param modifier - platform modifier, absent outside the main Hero or during preview.
 * @param select - resolve a numbered shortcut and open its image.
 * @returns Whether the held modifier should reveal the thumbnail badges.
 */
export function useImageHints(rail: RefObject<HTMLDivElement | null>, modifier: Modifier | undefined,
  select: (event: KeyboardEvent) => void): boolean {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!modifier) return
    const composition = observeComposition(document)
    let timer: number | undefined
    const hide = (): void => {
      window.clearTimeout(timer)
      timer = undefined
      setVisible(false)
    }
    const eligible = (): boolean => {
      const node = rail.current
      if (!node || node.closest('[inert], [aria-hidden="true"]')) return false
      const active = document.activeElement
      const root = node.closest('[data-conversation-content]') ?? node
      return (active === document.body || (root.contains(active) && !!active?.matches(
        '[data-composer-input], [data-composer-card], [data-conversation-scroll], button',
      ))) && !document.querySelector(`${modalSelector}, [role="listbox"], [aria-modal="true"]`)
    }
    const keydown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || composition.guards(event) || !matches(event, modifier)) return
      if (event.key === (modifier === '⌘' ? 'Meta' : 'Alt')) {
        if (!event.repeat && timer === undefined && eligible()) {
          timer = window.setTimeout(() => { if (eligible()) setVisible(true) }, 150)
        }
        return
      }
      hide()
      if (eligible()) select(event)
    }
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('keyup', hide, true)
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', hide)
    document.addEventListener('compositionstart', hide)
    return () => {
      hide()
      composition.dispose()
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('keyup', hide, true)
      window.removeEventListener('blur', hide)
      document.removeEventListener('visibilitychange', hide)
      document.removeEventListener('compositionstart', hide)
    }
  }, [rail, modifier, select])
  return visible
}
