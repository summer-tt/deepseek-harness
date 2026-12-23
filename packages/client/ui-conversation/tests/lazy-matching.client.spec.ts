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

  it('re-tracks the final editor commit when it arrives after compositionend reconciliation', async () => {
    vi.useFakeTimers()
    const track = vi.fn()
    const { shell, root } = makeShell(track)
    replaceDraft(shell, '@')
    track.mockClear()
    const composing = vi.spyOn(shell.editor, 'isComposing').mockReturnValue(true)
    root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    await vi.runAllTimersAsync()

    // macOS IME can deliver compositionend before Lexical's final text commit.
    // The reconciliation update therefore sees the pre-commit projection while
    // the editor is still composing, then the final commit arrives afterwards.
    // jsdom does not reliably invoke the empty reconciliation update's timer
    // callback, so this assertion protects the pending retry through the final
    // commit path without claiming that the stale `@` track ran here.
    replaceDraft(shell, '@协调')
    expect(track.mock.calls.map(([query]) => query)).toEqual(['@协调'])
    expect(track).toHaveBeenLastCalledWith('@协调', 3, { tier: 'plain' }, shell.snapshot.draftRev, undefined)
    composing.mockReturnValue(false)
    vi.useRealTimers()
  })

  it('tracks the final draft when compositionend is followed only by marker cleanup mutation', async () => {
    vi.useFakeTimers()
    const track = vi.fn()
    const { shell, root } = makeShell(track)
    replaceDraft(shell, '@')
    track.mockClear()
    vi.spyOn(shell.editor, 'isComposing').mockReturnValue(true)

    root.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    root.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: '卡顿' }))
    root.dispatchEvent(new InputEvent('beforeinput', {
      bubbles: true,
      data: '卡顿',
      inputType: 'insertCompositionText',
      isComposing: true,
    }))
    root.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      data: '卡顿',
      inputType: 'insertCompositionText',
      isComposing: true,
    }))
    // The input event has already committed the final semantic draft while the
    // browser still leaves its zero-width composition marker in the DOM.
    replaceDraft(shell, '@卡顿')
    root.textContent = '@卡顿\u200b'

    root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '卡顿' }))
    // The browser now only removes the marker from the DOM. No editor update
    // or input event carries the already-final semantic draft any further.
    root.textContent = '@卡顿'
    await vi.runAllTimersAsync()

    expect(shell.snapshot.draft).toBe('@卡顿')
    expect(track.mock.calls.map(([query]) => query)).toEqual(['@卡顿'])
    expect(track).toHaveBeenLastCalledWith('@卡顿', 3, { tier: 'plain' }, shell.snapshot.draftRev, undefined)
    vi.useRealTimers()
  })
})
