/** Conditional-steer hint styling for compact, wrapping narrow layouts. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/skeleton/InputBar.module.css', import.meta.url)), 'utf8')

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css)
  expect(match, `missing ${selector} rule`).not.toBeNull()
  return match?.[1] ?? ''
}

describe('composer conditional-steer hint styles', () => {
  it('keeps the hint compact, light and wrapped on narrow screens', () => {
    const hint = rule('.steerHint')
    expect(hint).toContain('display: flex')
    expect(hint).toContain('flex-wrap: wrap')
    expect(hint).toContain('gap: 4px 8px')
    expect(hint).toContain('padding: 4px 8px')
    expect(hint).toContain('background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent)')
    expect(hint).toContain('color: var(--dsw-alias-label-secondary)')
    expect(hint).toContain('font-size: 12px')
    expect(hint).toContain('line-height: 18px')
  })

  it('lets the message shrink and wrap while the queue action keeps its width', () => {
    const text = rule('.steerHintText')
    expect(text).toContain('flex: 1 1 160px')
    expect(text).toContain('min-width: 0')
    expect(text).toContain('overflow-wrap: anywhere')
    expect(rule('.steerQueue')).toContain('flex: none')
  })
})
