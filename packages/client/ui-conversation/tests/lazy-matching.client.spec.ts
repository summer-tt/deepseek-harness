// @vitest-environment jsdom
/** Regression coverage for lazy trigger matching across composition and burst edits. */
import { Context } from '@deepseek-ai/cordis'
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { InputTriggerController, SubmitOutcome } from '../src/client/contract/input.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'

const commandAttachments = {
  serialize: () => Promise.resolve([]),
  release: () => {},
  unsupportedNotice: (token: string) => token,
}

function makeShell(track: ReturnType<typeof vi.fn>) {
  const ctx = new Context()
  const root = document.createElement('div')
  root.contentEditable = 'true'
  document.body.append(root)
  const inputTriggers = {
    track,
    lexicon: { getSnapshot: () => new Map(), subscribe: () => () => {} },
  } as unknown as InputTriggerController
  const shell = new SessionInputShell({
    actx: ctx,
    inputTriggers: () => inputTriggers,
    defaultSink: () => Promise.resolve<SubmitOutcome>({ kind: 'success' }),
    commandAttachments,
  })
  shell.editor.setRootElement(root)
  onTestFinished(() => {
    shell.dispose()
    ctx.fiber.dispose()
    root.remove()
  })
  return { shell, root }
}

function replaceDraft(shell: SessionInputShell, text: string): void {
  shell.editor.update(() => {
    const root = $getRoot()
    root.clear()
    root.append($createParagraphNode().append($createTextNode(text)))
    root.selectEnd()
  }, { discrete: true })
}

describe('lazy matching', () => {
  it('does not track during composition and tracks the final query after compositionend', async () => {
    vi.useFakeTimers()
    const track = vi.fn()
    const { shell, root } = makeShell(track)
    replaceDraft(shell, '@')
    track.mockClear()

    const composing = vi.spyOn(shell.editor, 'isComposing').mockReturnValue(true)
    replaceDraft(shell, '@a')
    replaceDraft(shell, '@ab')
    expect(track).not.toHaveBeenCalled()

    root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'c' }))
    replaceDraft(shell, '@abc')
    composing.mockReturnValue(false)
    await vi.runAllTimersAsync()

    expect(track).toHaveBeenCalledTimes(1)
    expect(track).toHaveBeenLastCalledWith('@abc', 4, { tier: 'plain' }, shell.snapshot.draftRev, undefined)
    vi.useRealTimers()
  })
})
