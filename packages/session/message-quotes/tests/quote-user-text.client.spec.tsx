// @vitest-environment jsdom
/** Quote display consumes decoded text without evaluating its contents. */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { formatQuoteText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { UserTextRegistry } from '@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/user-text-registry.ts'
import type { UserTextFacts } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { quoteRule } from '../src/client/quote-rule.ts'
import { createUserTextFixture } from '../../../client/ui-conversation/tests/user-text-component-fixture.client.tsx'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

function quoted(excerpt: string, prefix = '', facts: Partial<UserTextFacts> = {}) {
  const text = prefix + formatQuoteText(excerpt)
  return { text, facts: { ...facts, quoteRanges: [{ start: prefix.length, end: text.length }] } }
}

describe('quote UserText', () => {
  it('keeps ordinary text masking and reference decoration outside quotes', () => {
    const secret = 'sk-1234567890abcdefghijklmnopqrstuvwxyz'
    const excerpt = `${secret} @inside.md /review **literal**`
    const renderText = createUserTextFixture()
    const input = quoted(excerpt, `${secret} @outside.md\n\n`, { skillNames: ['review'] })
    const view = render(<>{renderText(input)}</>)
    expect(view.container.querySelectorAll('[data-secret]')).toHaveLength(1)
    expect(view.container.querySelector('[data-ref-chip]')?.textContent).toBe('outside.md')
    expect(view.container.querySelector('[data-quote-preview-text]')?.textContent).toBe(excerpt)
    expect(view.container.querySelector('[data-quote-preview] [data-secret], [data-quote-preview] [data-ref-chip]')).toBeNull()
  })

  it.each([
    'before\n\n> typed\n\nafter',
    '$ echo \\\n> first \\\n> second',
    '```bash\n> output.txt\n```',
    '> pasted\r\n> text',
  ])('preserves unmarked text and line breaks in %j', (text) => {
    const renderText = createUserTextFixture()
    const view = render(<>{renderText({ text, facts: {} })}</>)
    expect(view.container.querySelector('[data-quote-preview]')).toBeNull()
    expect(view.container.textContent).toBe(text)
  })

  it('previews only the selected occurrence when the same text is pasted and quoted', () => {
    const prefix = '📝\n> same\n\n'
    const input = quoted('same', prefix)
    const renderText = createUserTextFixture()
    const view = render(<>{renderText({ ...input, text: input.text + '\n\n> same' })}</>)
    expect(view.container.querySelectorAll('[data-quote-preview]')).toHaveLength(1)
    expect(view.container.textContent).toBe('📝\n> same same > same')
  })

  it('shows a blank line beside a quote inline and each further newline as a line break', () => {
    const renderText = createUserTextFixture()
    const text = '> first\n\nanswer\n\n\n> second\n\n\n> third\n\n\n\n> fourth\n\n> fifth\n\n\nnext\ncontinue'
    const quoteRanges = [...text.matchAll(/^> .+$/gmu)].map(({ 0: quote, index }) => ({ start: index, end: index + quote.length }))
    const view = render(<>{renderText({ text, facts: { quoteRanges } })}</>)
    expect(view.container.querySelectorAll('[data-quote-preview]')).toHaveLength(5)
    expect(view.container.textContent).toBe('first answer\nsecond\nthird\n\nfourth fifth\nnext\ncontinue')
  })

  it('keeps nested quote markers literal in the excerpt', () => {
    const renderText = createUserTextFixture()
    const view = render(<>{renderText(quoted('> nested'))}</>)
    expect(view.container.querySelectorAll('[data-quote-preview]')).toHaveLength(1)
    expect(view.container.querySelector('[data-quote-preview-text]')?.textContent).toBe('> nested')
  })

  it('keeps recognized Session labels in the same plain text as the rest of the quote', () => {
    const renderText = createUserTextFixture()
    const excerpt = 'before @Quote source after'
    const input = quoted(excerpt, '@Quote source\n\n', { sessionLabels: ['Quote source'] })
    const view = render(<>{renderText(input)}</>)
    expect(view.container.querySelectorAll('[data-ref-chip]')).toHaveLength(1)
    const quotedText = view.container.querySelector('[data-quote-preview-text]')!
    expect(quotedText.textContent).toBe(excerpt)
    expect(quotedText.childElementCount).toBe(0)
  })

  it('preserves credential spelling and reference syntax in the excerpt and full-text card', async () => {
    const secret = 'sk-1234567890abcdefghijklmnopqrstuvwxyz'
    const input = quoted(`${secret} @notes.md /review`)
    const renderText = createUserTextFixture()
    const view = render(<>{renderText({ ...input, interactive: true })}</>)
    expect(view.container.querySelector('[data-quote-preview-text]')?.textContent).toBe(`${secret} @notes.md /review`)
    expect(view.container.querySelector('[data-secret]')).toBeNull()
    expect(view.container.querySelector('[data-ref-chip]')).toBeNull()
    expect(view.container.querySelector('button')).toBeNull()
    fireEvent.pointerEnter(view.container.querySelector('[data-quote-preview]')!)
    await waitFor(() => {
      expect(document.querySelector('[data-quote-popover]')?.textContent).toBe(`${secret} @notes.md /review`)
      expect(document.querySelector('[data-quote-popover] [data-secret]')).toBeNull()
    })
  })

  it('retains parsed quote nodes across unchanged evaluations', async () => {
    const ctx = new Context()
    try {
      const registry = new UserTextRegistry(ctx)
      registry.register(quoteRule)
      const evaluate = registry.createEvaluator()
      const text = 'before\n\n> quote\n\nafter'
      const plain = evaluate({ text, facts: {} })
      expect(plain).toEqual([{ id: 'text', start: 0, end: text.length, data: { text } }])
      const facts = { quoteRanges: [{ start: 8, end: 15 }] }
      const initial = evaluate({ text, facts })
      expect(initial.find(node => node.id === 'quote')).toMatchObject({ start: 8, end: 15, data: { text: 'quote' } })
      expect(evaluate({ text, facts })).toBe(initial)
      expect(evaluate({ text, facts: {} })).toBe(plain)
    } finally { await ctx.fiber.dispose() }
  })

  it('preserves source offsets while displaying consecutive quote blocks and their separators', async () => {
    const ctx = new Context()
    try {
      const registry = new UserTextRegistry(ctx)
      registry.register(quoteRule)
      const text = 'before\n\n> first\n> line\n\n> second\n\nafter'
      const facts: Readonly<Partial<UserTextFacts>> = { quoteRanges: [{ start: 8, end: 22 }, { start: 24, end: 32 }] }
      const nodes = registry.createEvaluator()({ text, facts })
      expect(nodes.filter(node => node.id === 'quote')).toEqual([
        { id: 'quote', start: 8, end: 22, data: { text: 'first\nline' } },
        { id: 'quote', start: 24, end: 32, data: { text: 'second' } },
      ])
      expect(nodes.filter(node => node.id === 'text' && node.data.display === ' ')).toEqual([
        { id: 'text', start: 6, end: 8, data: { text: '\n\n', display: ' ' } },
        { id: 'text', start: 22, end: 24, data: { text: '\n\n', display: ' ' } },
        { id: 'text', start: 32, end: 34, data: { text: '\n\n', display: ' ' } },
      ])
      expect(nodes.map(node => text.slice(node.start, node.end)).join('')).toBe(text)
      const context = { read: <Key extends keyof UserTextFacts>(key: Key) => facts[key] }
      expect(quoteRule.match(text, 10, context)).toMatchObject({ id: 'text', start: 22, end: 24 })
      expect(quoteRule.match(text, 23, context)).toMatchObject({ id: 'quote', start: 24, end: 32 })
      expect(quoteRule.match(text, 34, context)).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })
})
