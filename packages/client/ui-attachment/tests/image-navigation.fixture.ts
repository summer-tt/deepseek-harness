/** Shared keyboard policy and DOM helpers for ui-attachment image shortcut specs. */
import { fireEvent } from '@testing-library/react'

/** Pure keyboard policy supplied by the plugin that owns draft image shortcut commands. */
export interface ImageNavigationPolicy {
  hintDelayMs: number
  keys(index: number): readonly string[] | undefined
  isHint(event: KeyboardEvent): boolean
  index(event: KeyboardEvent, count: number): number | undefined
}

/** Modifier used by a fixture policy. */
export type PolicyModifier = 'alt' | 'meta'

function modifierDown(event: KeyboardEvent, modifier: PolicyModifier): boolean {
  return modifier === 'meta' ? event.metaKey && !event.altKey : event.altKey && !event.metaKey
}

function compositionOrAltGraph(event: KeyboardEvent): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- IME 229 covers engines without isComposing.
  return event.isComposing || event.keyCode === 229 || (event.getModifierState?.('AltGraph') ?? false)
}

/** Pure Navigator-style policy fixture: matching only, no event mutation. */
export function makePolicy(options: {
  modifier?: PolicyModifier
  hintDelayMs?: number
  keys?: (index: number) => readonly string[] | undefined
  isHint?: (event: KeyboardEvent) => boolean
  index?: (event: KeyboardEvent, count: number) => number | undefined
} = {}): ImageNavigationPolicy {
  const modifier = options.modifier ?? 'alt'
  const label = modifier === 'meta' ? '⌘' : 'Alt'
  const hintKey = modifier === 'meta' ? 'Meta' : 'Alt'
  return {
    hintDelayMs: options.hintDelayMs ?? 150,
    keys: options.keys ?? (index => index >= 0 && index < 9 ? [label, String(index + 1)] : undefined),
    isHint: options.isHint ?? (event => event.key === hintKey && modifierDown(event, modifier)
      && !event.ctrlKey && !event.shiftKey && !compositionOrAltGraph(event)),
    index: options.index ?? ((event, count) => {
      if (!modifierDown(event, modifier) || event.ctrlKey || event.shiftKey || compositionOrAltGraph(event)) {
        return undefined
      }
      const digit = /^Digit([1-9])$/u.exec(event.code)?.[1]
      if (digit === undefined) return undefined
      const target = Number(digit) - 1
      return target < Math.min(9, count) ? target : undefined
    }),
  }
}

/** Dispatch the modifier's own keydown. */
export function hold(modifier: PolicyModifier = 'alt'): void {
  fireEvent.keyDown(window, modifier === 'meta'
    ? { key: 'Meta', code: 'MetaLeft', metaKey: true }
    : { key: 'Alt', code: 'AltLeft', altKey: true })
}

/** Dispatch the modifier keyup that clears held hints. */
export function release(modifier: PolicyModifier = 'alt'): void {
  fireEvent.keyUp(window, { key: modifier === 'meta' ? 'Meta' : 'Alt' })
}

/** Dispatch a direct-selection keydown for one digit code. */
export function jump(code: string, modifier: PolicyModifier = 'alt'): boolean {
  return fireEvent.keyDown(window, modifier === 'meta' ? { code, metaKey: true } : { code, altKey: true })
}

/** Find the open original-image preview dialog, ignoring other dialogs in the document. */
export function previewDialog(): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(dialog => dialog.querySelector('img') !== null)
}

/** Read the open original-image preview's image source. */
export function previewSrc(): string | null | undefined {
  return previewDialog()?.querySelector('img')?.getAttribute('src')
}
