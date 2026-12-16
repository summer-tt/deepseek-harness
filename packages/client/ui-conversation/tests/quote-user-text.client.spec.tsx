/** Quote draft persistence and prompt serialization remain composer-owned. */
import { describe, expect, it, vi } from 'vitest'
import { formatQuoteText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { parseStoredDraft } from '../src/client/draft.ts'
import { serializeDraftPrompt } from '../src/client/input/prompt.ts'
import { editPrompt } from '../src/client/edited-prompt.ts'

describe('quote draft spans', () => {
  it('validates canonical clipboard text and refuses overlapping references or empty quotes', () => {
    const quote = { offset: 0, length: 7, text: 'quote' }
    const draft = { text: '> quote', references: [], quotes: [quote] }
    expect(parseStoredDraft(draft)).toEqual(draft)
    expect(parseStoredDraft({ ...draft, text: 'changed' })).toBeUndefined()
    expect(parseStoredDraft({ ...draft, quotes: [{ ...quote, text: ' ' }] })).toBeUndefined()
    expect(parseStoredDraft({ ...draft, references: [{ source: 'file', ref: 'quote', label: 'quote', clipboardText: 'quote', offset: 2, length: 5 }] })).toBeUndefined()
    expect(parseStoredDraft({ ...draft, quotes: [quote, quote] })).toBeUndefined()
  })

  it('restores a stored quote summary and leaves summary-less drafts without one', () => {
    const summary = { label: 'a.ts R1', title: 'src/a.ts', detail: 'R1', body: 'why' }
    const draft = { text: '> quote', references: [], quotes: [{ offset: 0, length: 7, text: 'quote', summary }] }
    expect(parseStoredDraft(JSON.parse(JSON.stringify(draft)))).toEqual(draft)
    const { detail: _detail, ...withoutDetail } = summary
    const brief = { ...draft, quotes: [{ offset: 0, length: 7, text: 'quote', summary: withoutDetail }] }
    expect(parseStoredDraft(JSON.parse(JSON.stringify(brief)))).toEqual(brief)
    expect(parseStoredDraft({ text: '> quote', references: [], quotes: [{ offset: 0, length: 7, text: 'quote' }] })?.quotes?.[0]?.summary).toBeUndefined()
    expect(parseStoredDraft({ ...draft, quotes: [{ offset: 0, length: 7, text: 'quote', summary: { label: 'a.ts' } }] })).toBeUndefined()
  })

  it('leaves pasted shell continuations unmarked and drops a quote edited into a continuation', () => {
    const text = "jq '\n> .items[]\n> ' data.json"
    const plain = serializeDraftPrompt({ text, references: [] }, vi.fn())
    expect(plain).toStrictEqual({ text })
    const quoted = { text: '> .items', quoteRanges: [{ start: 0, end: 8 }] }
    expect(editPrompt(quoted, text)).toStrictEqual({ text })
    expect(editPrompt(quoted, '> .items[]')).toStrictEqual({ text: '> .items[]' })
    expect(editPrompt(quoted, 'cmd > .items')).toStrictEqual({ text: 'cmd > .items' })
  })

  it('distinguishes deletion of the explicit quote from deletion of its identical plain copy', () => {
    const quoteRanges = [{ start: 0, end: 5 }]
    const previous = { text: '> foo\n\n> foo', quoteRanges }
    expect(editPrompt(previous, '> foo', 5)).toStrictEqual({ text: '> foo', quoteRanges })
    expect(editPrompt(previous, '> foo', 0)).toStrictEqual({ text: '> foo' })
  })

  it('drops an explicit quote when its selection is replaced with identical text', () => {
    const previous = { text: '> foo', quoteRanges: [{ start: 0, end: 5 }] }
    expect(editPrompt(previous, previous.text, 5, { start: 0, end: 5 })).toStrictEqual({ text: previous.text })
  })

  it('serializes reference owners outside quotes into ordinary Markdown text', async () => {
    const serialize = vi.fn(() => Promise.resolve('@[Session](dsh-session:id)'))
    const quote = '/review @literal'
    const quoted = formatQuoteText(quote)
    const prompt = await serializeDraftPrompt({
      text: '@session ' + quoted,
      references: [{ source: 'session', ref: 'id', label: 'Session', clipboardText: '@session', offset: 0, length: 8 }],
      quotes: [{ offset: 9, length: quoted.length, text: quote }],
    }, serialize)
    expect(serialize).toHaveBeenCalledExactlyOnceWith('session', 'id')
    const prefix = '@[Session](dsh-session:id)\n\n'
    expect(prompt).toEqual({
      text: prefix + quoted,
      quoteRanges: [{ start: prefix.length, end: prefix.length + quoted.length }],
    })
  })
})
