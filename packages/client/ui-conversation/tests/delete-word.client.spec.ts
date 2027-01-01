// @vitest-environment jsdom
/** Backward word deletion transactions on a mounted composer through conversationNavigation and the real Lexical editor. */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { LexicalCommand, LexicalEditor } from 'lexical'
import {
  $getSelection, $isRangeSelection, $nodesOfType, REDO_COMMAND, UNDO_COMMAND,
} from 'lexical'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ReferenceInsert } from '../src/client/contract/draft-editor.ts'
import type { CommandClaim } from '../src/client/contract/input.ts'
import { createConversationNavigation } from '../src/client/conversation-navigation.ts'
import type { ConversationNavigation } from '../src/client/conversation-navigation.ts'
import { ReferenceChipNode } from '../src/client/input/editor/chip-node.tsx'
import { CommandChipNode } from '../src/client/input/editor/command-chip-node.tsx'
import { deleteBackwardBy } from '../src/client/input/editor/delete-word.ts'
import { $composerLayout, $detectOffsetOfPoint } from '../src/client/input/editor/projection.ts'
import { QuoteNode } from '../src/client/input/editor/QuoteNode.tsx'
import { DraftEditorRuntime } from '../src/client/input/editor/runtime.ts'
import { $selectDetectSpan } from '../src/client/input/editor/span-map.ts'

const ATOMIC = '\uFFFC'
const QUOTE_LABELS = { remove: 'Remove quote' }
const GOAL_CLAIM: CommandClaim = {
  name: 'goal',
  token: '/goal ',
  submit: () => Promise.resolve({ kind: 'success' }),
}
const FILE_REFERENCE: ReferenceInsert = {
  source: 'file',
  ref: 'src/client/index.ts',
  label: 'index.ts',
  appearance: 'file',
  clipboardText: '@src/client/index.ts',
}

type SelectionDirection = 'forward' | 'backward'
type PreviousStart = (text: string, end: number) => number

/** Policy returning a Promise despite the synchronous contract, to exercise runtime validation. */
const asyncStart = (() => Promise.resolve(6)) as never

/** Sessions double that fails when the editor operation touches a Session. */
function blockedSessions(): ISessions {
  return new Proxy({} as ISessions, {
    get: (_target, property) => {
      throw new Error(`deleteBackwardBy read sessions.${String(property)}`)
    },
  })
}

/** Policy stub that always reports one fixed UTF-16 start offset. */
function fixedStart(start: number): PreviousStart {
  return () => start
}

/** Simple whitespace boundary stub for multi-step transactions; never a production segmenter. */
function previousSpaceStart(text: string, end: number): number {
  const before = text.slice(0, end).replace(/ +$/u, '')
  return before.lastIndexOf(' ') + 1
}

/** Cursor-keyed policy stub for the `/goal 发布` command-chip sequence. */
function commandChipStart(_text: string, end: number): number {
  if (end === 4) return 2
  if (end === 2 || end === 1) return 0
  return end
}

/** Call the optional service method while keeping its receiver and failing loudly when assembly omitted it. */
function callDeleteBackwardBy(
  service: ConversationNavigation, target: Element, repeat: boolean, previousStart: PreviousStart,
): boolean {
  if (service.deleteBackwardBy === undefined) {
    throw new Error('conversationNavigation.deleteBackwardBy is unavailable')
  }
  return service.deleteBackwardBy(target, repeat, previousStart)
}

interface EditorBench {
  readonly root: HTMLDivElement
  readonly editor: LexicalEditor
  readonly runtime: DraftEditorRuntime
  readonly service: ConversationNavigation
  deleteBy(previousStart: PreviousStart, repeat?: boolean, target?: Element): boolean
  detect(): string
  clip(): string
  caret(): number | null
  seed(text: string): void
  select(start: number, end?: number, direction?: SelectionDirection): void
  undo(): void
  redo(): void
}

/** Mount one real DraftEditorRuntime on a contenteditable composer root with a focused DOM selection. */
function mountEditor(
  service: ConversationNavigation = createConversationNavigation(blockedSessions(), deleteBackwardBy).service,
): EditorBench {
  // jsdom has no Range geometry; these cases observe selection and focus, not scrolling.
  const geometry = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() })
  onTestFinished(() => {
    if (geometry === undefined) Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
    else Object.defineProperty(Range.prototype, 'getBoundingClientRect', geometry)
  })
  const root = document.createElement('div')
  root.setAttribute('data-composer-input', '')
  root.setAttribute('contenteditable', 'true')
  root.tabIndex = 0
  document.body.append(root)
  const runtime = new DraftEditorRuntime({
    onUpdate: () => { runtime.refreshProjection() },
    quoteLabels: () => QUOTE_LABELS,
    openReference: () => false,
    lexicon: () => new Map(),
    resolveLexicon: () => undefined,
  })
  const dispose = runtime.register()
  const { editor } = runtime
  onTestFinished(() => {
    dispose()
    editor.setRootElement(null)
    root.remove()
  })
  editor.setRootElement(root)
  root.focus()

  const read = () => editor.getEditorState().read(() => {
    const layout = $composerLayout()
    const selection = $getSelection()
    let range: { start: number; end: number } | null = null
    if ($isRangeSelection(selection)) {
      const anchor = $detectOffsetOfPoint(layout, selection.anchor)
      const focus = $detectOffsetOfPoint(layout, selection.focus)
      if (anchor !== null && focus !== null) range = { start: Math.min(anchor, focus), end: Math.max(anchor, focus) }
    }
    return {
      detect: layout.detectText,
      clip: layout.clipboardText,
      caret: range !== null && range.start === range.end ? range.start : null,
    }
  })

  const select = (start: number, end = start, direction: SelectionDirection = 'forward'): void => {
    editor.update(() => {
      if (!$selectDetectSpan({ start, end })) throw new Error(`detect span ${String(start)}..${String(end)} did not map`)
      if (direction === 'forward' || start === end) return
      const selection = $getSelection()
      if (!$isRangeSelection(selection)) throw new Error('expected a range selection')
      const anchor = { key: selection.anchor.key, offset: selection.anchor.offset, type: selection.anchor.type }
      selection.anchor.set(selection.focus.key, selection.focus.offset, selection.focus.type)
      selection.focus.set(anchor.key, anchor.offset, anchor.type)
    }, { discrete: true })
  }

  const replay = (command: LexicalCommand<void>): void => {
    editor.dispatchCommand(command, undefined)
    editor.update(() => {}, { discrete: true })
  }

  return {
    root,
    editor,
    runtime,
    service,
    deleteBy: (previousStart, repeat = false, target = root) =>
      callDeleteBackwardBy(service, target, repeat, previousStart),
    detect: () => read().detect,
    clip: () => read().clip,
    caret: () => read().caret,
    seed: (text) => { runtime.setDraft(text) },
    select,
    undo: () => { replay(UNDO_COMMAND) },
    redo: () => { replay(REDO_COMMAND) },
  }
}

/** Seed `/goal <text>` with the leading token claimed as a command chip. */
function seedCommand(bench: EditorBench, text: string): void {
  bench.seed(text)
  bench.select(5)
  expect(bench.runtime.insertCommand({ start: 0, end: 5 }, GOAL_CLAIM, ' ')).toBe(true)
}

/** Assert one rejected deletion leaves the draft, clipboard projection, caret, and focus untouched. */
function expectRejected(bench: EditorBench, previousStart: PreviousStart): void {
  const before = { detect: bench.detect(), clip: bench.clip(), caret: bench.caret() }
  expect(bench.deleteBy(previousStart)).toBe(false)
  expect(bench.detect()).toBe(before.detect)
  expect(bench.clip()).toBe(before.clip)
  expect(bench.caret()).toBe(before.caret)
  expect(document.activeElement).toBe(bench.root)
}

describe('conversationNavigation.deleteBackwardBy', () => {
  it('is assembled only when the editor operation is supplied', () => {
    const absent = createConversationNavigation(blockedSessions()).service
    expect('deleteBackwardBy' in absent).toBe(false)
    expect('deleteWordBackward' in absent).toBe(false)

    const present = createConversationNavigation(blockedSessions(), deleteBackwardBy).service
    expect(typeof present.deleteBackwardBy).toBe('function')
    expect('deleteWordBackward' in present).toBe(false)
  })

  it.each([
    { draft: 'alpha beta', caret: 10, start: 6, result: 'alpha ', next: 6 },
    { draft: '检查 src/client/index.ts', caret: 22, start: 3, result: '检查 ', next: 3 },
    { draft: '分析日志', caret: 4, start: 2, result: '分析', next: 2 },
  ])('deletes the detect span chosen by the policy for $draft', ({ draft, caret, start, result, next }) => {
    const bench = mountEditor()
    const previousStart = vi.fn(fixedStart(start))
    bench.seed(draft)
    bench.select(caret)
    expect(bench.deleteBy(previousStart)).toBe(true)
    expect(bench.detect()).toBe(result)
    expect(bench.clip()).toBe(result)
    expect(bench.caret()).toBe(next)
    expect(document.activeElement).toBe(bench.root)
    expect(previousStart).toHaveBeenCalledOnce()
    expect(previousStart).toHaveBeenCalledWith(draft, caret)
  })

  it.each(['forward', 'backward'] as const)('removes a %s selection instead of consulting the policy', (direction) => {
    const bench = mountEditor()
    const previousStart = vi.fn(fixedStart(0))
    bench.seed('alpha beta gamma')
    bench.select(6, 10, direction)
    const dom = document.getSelection()
    expect(dom?.rangeCount).toBe(1)
    expect(dom?.anchorOffset).toBe(direction === 'backward' ? 10 : 6)
    expect(dom?.focusOffset).toBe(direction === 'backward' ? 6 : 10)
    expect(bench.deleteBy(previousStart)).toBe(true)
    expect(previousStart).not.toHaveBeenCalled()
    expect(bench.detect()).toBe('alpha  gamma')
    expect(bench.caret()).toBe(6)
    expect(document.activeElement).toBe(bench.root)
    bench.undo()
    expect(bench.detect()).toBe('alpha beta gamma')
  })

  it.each(['forward', 'backward'] as const)('removes a %s selection across lines without consulting the policy', (direction) => {
    const bench = mountEditor()
    const previousStart = vi.fn(fixedStart(0))
    bench.seed('one\ntwo\nthree')
    bench.select(1, 8, direction)
    expect(bench.deleteBy(previousStart)).toBe(true)
    expect(previousStart).not.toHaveBeenCalled()
    expect(bench.detect()).toBe('othree')
    expect(bench.caret()).toBe(1)
  })

  it('keeps consecutive deletions as independent undo and redo steps', () => {
    const bench = mountEditor()
    bench.seed('alpha beta gamma')
    bench.select(16)
    expect(bench.deleteBy(previousSpaceStart)).toBe(true)
    expect(bench.detect()).toBe('alpha beta ')
    expect(bench.caret()).toBe(11)
    expect(bench.deleteBy(previousSpaceStart)).toBe(true)
    expect(bench.detect()).toBe('alpha ')
    expect(bench.caret()).toBe(6)
    expect(bench.deleteBy(previousSpaceStart)).toBe(true)
    expect(bench.detect()).toBe('')
    expect(bench.caret()).toBe(0)

    bench.undo()
    expect(bench.detect()).toBe('alpha ')
    expect(bench.caret()).toBe(6)
    bench.undo()
    expect(bench.detect()).toBe('alpha beta ')
    expect(bench.caret()).toBe(11)
    bench.redo()
    expect(bench.detect()).toBe('alpha ')
    expect(bench.caret()).toBe(6)
    bench.redo()
    expect(bench.detect()).toBe('')
    expect(bench.caret()).toBe(0)
    expect(document.activeElement).toBe(bench.root)
  })

  it('accepts the start of the draft without changing text or adding history', () => {
    const start = mountEditor()
    start.seed('alpha')
    start.select(0)
    expect(start.deleteBy(fixedStart(0))).toBe(true)
    expect(start.detect()).toBe('alpha')
    expect(start.caret()).toBe(0)

    const bench = mountEditor()
    bench.seed('alpha beta')
    bench.select(10)
    expect(bench.deleteBy(previousSpaceStart)).toBe(true)
    expect(bench.detect()).toBe('alpha ')
    bench.select(0)
    expect(bench.deleteBy(fixedStart(0))).toBe(true)
    expect(bench.deleteBy(fixedStart(0))).toBe(true)
    expect(bench.detect()).toBe('alpha ')
    expect(bench.caret()).toBe(0)
    bench.undo()
    expect(bench.detect()).toBe('alpha beta')
    expect(bench.caret()).toBe(10)
  })

  it('accepts an equal-length policy start without changing text or adding history', () => {
    const bench = mountEditor()
    bench.seed('alpha beta gamma')
    bench.select(16)
    expect(bench.deleteBy(previousSpaceStart)).toBe(true)
    expect(bench.detect()).toBe('alpha beta ')
    bench.select(6)
    expect(bench.deleteBy(fixedStart(6))).toBe(true)
    expect(bench.detect()).toBe('alpha beta ')
    expect(bench.caret()).toBe(6)
    bench.undo()
    expect(bench.detect()).toBe('alpha beta gamma')
    expect(bench.caret()).toBe(16)
  })

  it('removes a reference chip with its trailing space as one unit and restores it on undo', () => {
    const bench = mountEditor()
    bench.seed('查看 ')
    bench.select(3)
    expect(bench.runtime.insertReference({ start: 3, end: 3 }, FILE_REFERENCE, '')).toBe(true)
    expect(bench.detect()).toBe(`查看 ${ATOMIC} `)
    expect(bench.clip()).toBe('查看 @src/client/index.ts ')
    expect(bench.caret()).toBe(5)
    expect(bench.editor.getEditorState().read(() => $nodesOfType(ReferenceChipNode))).toHaveLength(1)
    expect(bench.root.querySelector('[data-composer-chip]')).not.toBeNull()

    const previousStart = vi.fn(fixedStart(3))
    expect(bench.deleteBy(previousStart)).toBe(true)
    expect(previousStart).toHaveBeenCalledOnce()
    expect(previousStart).toHaveBeenCalledWith(`查看 ${ATOMIC} `, 5)
    expect(bench.detect()).toBe('查看 ')
    expect(bench.clip()).toBe('查看 ')
    expect(bench.caret()).toBe(3)
    expect(bench.editor.getEditorState().read(() => $nodesOfType(ReferenceChipNode))).toHaveLength(0)
    expect(bench.root.querySelector('[data-composer-chip]')).toBeNull()

    bench.undo()
    expect(bench.detect()).toBe(`查看 ${ATOMIC} `)
    expect(bench.caret()).toBe(5)
    expect(bench.editor.getEditorState().read(() => $nodesOfType(ReferenceChipNode))).toHaveLength(1)
    expect(bench.root.querySelector('[data-composer-chip]')).not.toBeNull()
  })

  it('removes a quote block with its trailing space as one unit and restores it on undo', () => {
    const bench = mountEditor()
    bench.seed('引用 ')
    bench.select(3)
    expect(bench.runtime.insertQuote('quoted text', QUOTE_LABELS)).toBe(true)
    expect(bench.detect()).toBe(`引用 ${ATOMIC} `)
    expect(bench.caret()).toBe(5)
    expect(bench.editor.getEditorState().read(() => $nodesOfType(QuoteNode))).toHaveLength(1)
    expect(bench.root.querySelector('[data-composer-quote]')).not.toBeNull()

    const previousStart = vi.fn(fixedStart(3))
    expect(bench.deleteBy(previousStart)).toBe(true)
    expect(previousStart).toHaveBeenCalledWith(`引用 ${ATOMIC} `, 5)
    expect(bench.detect()).toBe('引用 ')
    expect(bench.caret()).toBe(3)
    expect(bench.editor.getEditorState().read(() => $nodesOfType(QuoteNode))).toHaveLength(0)
    expect(bench.root.querySelector('[data-composer-quote]')).toBeNull()

    bench.undo()
    expect(bench.detect()).toBe(`引用 ${ATOMIC} `)
    expect(bench.caret()).toBe(5)
    expect(bench.editor.getEditorState().read(() => $nodesOfType(QuoteNode))).toHaveLength(1)
    expect(bench.root.querySelector('[data-composer-quote]')).not.toBeNull()
  })

  it('removes the command separator first and deletes the chip only on the second fresh press', () => {
    const bench = mountEditor()
    seedCommand(bench, '/goal 发布')
    expect(bench.detect()).toBe(`${ATOMIC} 发布`)
    expect(bench.clip()).toBe('/goal 发布')
    bench.select(4)
    const previousStart = vi.fn(commandChipStart)
    const chip = (): Element | null => bench.root.querySelector('[data-composer-command]')

    expect(bench.deleteBy(previousStart)).toBe(true)
    expect(previousStart).toHaveBeenLastCalledWith(`${ATOMIC} 发布`, 4)
    expect(bench.detect()).toBe(`${ATOMIC} `)
    expect(bench.clip()).toBe('/goal ')
    expect(bench.caret()).toBe(2)

    expect(bench.deleteBy(previousStart)).toBe(true)
    expect(previousStart).toHaveBeenLastCalledWith(`${ATOMIC} `, 2)
    expect(bench.clip()).toBe('/goal')
    expect(bench.detect()).toBe(ATOMIC)
    expect(bench.caret()).toBe(1)
    expect(chip()?.hasAttribute('data-selected')).toBe(false)

    expect(bench.deleteBy(previousStart)).toBe(true)
    expect(bench.clip()).toBe('/goal')
    expect(chip()?.hasAttribute('data-selected')).toBe(true)
    expect(bench.root.hasAttribute('data-composer-chip-selected')).toBe(true)

    expect(bench.deleteBy(previousStart)).toBe(true)
    expect(bench.clip()).toBe('')
    expect(bench.detect()).toBe('')
    expect(chip()).toBeNull()
    expect(document.activeElement).toBe(bench.root)

    bench.undo()
    expect(bench.detect()).toBe(ATOMIC)
    expect(bench.editor.getEditorState().read(() => $nodesOfType(CommandChipNode))).toHaveLength(1)
    expect(chip()).not.toBeNull()
    bench.undo()
    expect(bench.detect()).toBe(`${ATOMIC} `)
  })

  it('keeps a selected command chip intact across repeated key signals', () => {
    const bench = mountEditor()
    seedCommand(bench, '/goal 发布')
    bench.select(4)
    const chip = (): Element | null => bench.root.querySelector('[data-composer-command]')

    expect(bench.deleteBy(commandChipStart, true)).toBe(true)
    expect(bench.clip()).toBe('/goal ')
    expect(bench.deleteBy(commandChipStart, true)).toBe(true)
    expect(bench.clip()).toBe('/goal')
    expect(bench.deleteBy(commandChipStart, true)).toBe(true)
    expect(bench.clip()).toBe('/goal')
    expect(chip()?.hasAttribute('data-selected')).toBe(true)
    expect(bench.root.hasAttribute('data-composer-chip-selected')).toBe(true)

    expect(bench.deleteBy(commandChipStart, true)).toBe(true)
    expect(bench.deleteBy(commandChipStart, true)).toBe(true)
    expect(bench.clip()).toBe('/goal')
    expect(chip()?.hasAttribute('data-selected')).toBe(true)

    expect(bench.deleteBy(commandChipStart, false)).toBe(true)
    expect(bench.clip()).toBe('')
    expect(bench.detect()).toBe('')
    expect(chip()).toBeNull()
  })

  it('deletes on the home composer without a Session or a registered occurrence', () => {
    const bench = mountEditor()
    expect(bench.service.getSnapshot()).toEqual([])
    bench.seed('home draft')
    bench.select(10)
    expect(bench.deleteBy(previousSpaceStart)).toBe(true)
    expect(bench.detect()).toBe('home ')
    expect(bench.caret()).toBe(5)
    expect(document.activeElement).toBe(bench.root)
  })

  it('rejects another root, lost focus, an unbound composer, and a detached root', () => {
    const service = createConversationNavigation(blockedSessions(), deleteBackwardBy).service
    const first = mountEditor(service)
    const second = mountEditor(service)
    first.seed('alpha beta')
    second.seed('gamma delta')
    first.root.focus()
    first.select(10)
    const policy = fixedStart(6)

    expect(first.deleteBy(policy, false, second.root)).toBe(false)
    expect(first.detect()).toBe('alpha beta')
    expect(second.detect()).toBe('gamma delta')

    second.root.focus()
    expect(first.deleteBy(policy, false, first.root)).toBe(false)
    expect(first.detect()).toBe('alpha beta')
    expect(second.detect()).toBe('gamma delta')

    const outside = document.createElement('button')
    document.body.append(outside)
    onTestFinished(() => { outside.remove() })
    outside.focus()
    expect(first.deleteBy(policy)).toBe(false)
    expect(first.detect()).toBe('alpha beta')

    const unbound = document.createElement('div')
    unbound.setAttribute('data-composer-input', '')
    unbound.setAttribute('contenteditable', 'true')
    unbound.tabIndex = 0
    unbound.textContent = 'unbound draft'
    document.body.append(unbound)
    onTestFinished(() => { unbound.remove() })
    unbound.focus()
    window.getSelection()?.collapse(unbound.firstChild ?? unbound, 0)
    expect(first.deleteBy(policy, false, unbound)).toBe(false)

    first.root.focus()
    first.select(10)
    first.root.remove()
    expect(first.deleteBy(policy)).toBe(false)
    expect(first.detect()).toBe('alpha beta')
  })

  it('rejects a root whose editor was rebound to another element', () => {
    const bench = mountEditor()
    bench.seed('swap draft')
    bench.root.focus()
    bench.select(10)
    const replacement = document.createElement('div')
    replacement.setAttribute('data-composer-input', '')
    replacement.setAttribute('contenteditable', 'true')
    replacement.tabIndex = 0
    document.body.append(replacement)
    onTestFinished(() => { replacement.remove() })
    bench.editor.setRootElement(replacement)
    expect(bench.deleteBy(fixedStart(5), false, bench.root)).toBe(false)
    expect(bench.detect()).toBe('swap draft')
  })

  it('rejects disabled roots and active composition without touching the draft', () => {
    const aria = mountEditor()
    aria.seed('alpha beta')
    aria.select(10)
    aria.root.setAttribute('aria-disabled', 'true')
    expect(aria.deleteBy(fixedStart(6))).toBe(false)
    expect(aria.detect()).toBe('alpha beta')
    expect(aria.caret()).toBe(10)

    const readonly = mountEditor()
    readonly.seed('alpha beta')
    readonly.select(10)
    readonly.root.setAttribute('contenteditable', 'false')
    readonly.editor.setEditable(false)
    expect(readonly.deleteBy(fixedStart(6))).toBe(false)
    expect(readonly.detect()).toBe('alpha beta')

    const composing = mountEditor()
    composing.seed('alpha beta')
    composing.select(5)
    const event = new CompositionEvent('compositionstart', { bubbles: true })
    Object.defineProperty(event, 'timeStamp', { configurable: true, value: 1_000_000 })
    composing.root.dispatchEvent(event)
    expect(composing.editor.isComposing()).toBe(true)
    expect(composing.deleteBy(fixedStart(0))).toBe(false)
    expect(composing.detect()).toBe('alpha beta')
    expect(composing.caret()).toBe(5)
  })

  it('rejects missing selections and DOM selections outside the root', () => {
    const bench = mountEditor()
    bench.seed('alpha beta')
    bench.select(10)

    const outside = document.createElement('div')
    outside.textContent = 'outside'
    document.body.append(outside)
    onTestFinished(() => { outside.remove() })
    window.getSelection()?.collapse(outside.firstChild ?? outside, 0)
    expect(bench.deleteBy(fixedStart(6))).toBe(false)
    expect(bench.detect()).toBe('alpha beta')

    window.getSelection()?.removeAllRanges()
    expect(bench.deleteBy(fixedStart(6))).toBe(false)
    expect(bench.detect()).toBe('alpha beta')

    bench.select(10)
    expect(bench.deleteBy(fixedStart(6))).toBe(true)
    expect(bench.detect()).toBe('alpha ')
  })

  it('rejects a policy that throws without changing the draft', () => {
    const bench = mountEditor()
    bench.seed('alpha beta')
    bench.select(10)
    const policy: PreviousStart = () => { throw new Error('policy failed') }
    expectRejected(bench, policy)
  })

  it('rejects an asynchronous policy result without changing the draft', () => {
    const bench = mountEditor()
    bench.seed('alpha beta')
    bench.select(10)
    expectRejected(bench, asyncStart)
  })

  it.each([
    ['a fractional start', 1.5],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
  ] as const)('rejects %s without changing the draft', (_label, start) => {
    const bench = mountEditor()
    bench.seed('alpha beta')
    bench.select(10)
    expectRejected(bench, fixedStart(start))
  })

  it.each([
    ['a negative start', -1],
    ['a start past the caret', 11],
    ['a start past the draft', 99],
  ] as const)('rejects %s without changing the draft', (_label, start) => {
    const bench = mountEditor()
    bench.seed('alpha beta')
    bench.select(10)
    expectRejected(bench, fixedStart(start))
  })

  it.each([
    { name: 'a combining sequence', draft: 'cafe\u0301', caret: 5, start: 4 },
    { name: 'a surrogate pair', draft: 'a😀', caret: 3, start: 2 },
    { name: 'a ZWJ emoji', draft: '👩\u200d💻', caret: 5, start: 3 },
    { name: 'a regional indicator pair', draft: '🇨🇳', caret: 4, start: 2 },
  ])('rejects a policy start that splits $name', ({ draft, caret, start }) => {
    const bench = mountEditor()
    bench.seed(draft)
    bench.select(caret)
    expectRejected(bench, fixedStart(start))
  })

  it('rejects a range whose caret splits a grapheme', () => {
    const bench = mountEditor()
    bench.seed('😀')
    bench.select(1)
    expect(bench.caret()).toBe(1)
    expectRejected(bench, fixedStart(0))
  })

  it('deletes a whole CRLF line break as one transaction', () => {
    const bench = mountEditor()
    bench.seed('abc\r\ndef')
    bench.select(5)
    expect(bench.deleteBy(fixedStart(3))).toBe(true)
    expect(bench.detect()).toBe('abcdef')
    expect(bench.clip()).toBe('abcdef')
    expect(bench.caret()).toBe(3)
    bench.undo()
    expect(bench.detect()).toBe('abc\r\ndef')
    expect(bench.caret()).toBe(5)
  })

  it.each([
    { name: 'start', caret: 5, start: 4 },
    { name: 'caret', caret: 4, start: 3 },
  ])('rejects a range that splits CRLF at its $name', ({ caret, start }) => {
    const bench = mountEditor()
    bench.seed('abc\r\ndef')
    bench.select(caret)
    expectRejected(bench, fixedStart(start))
  })

  it('rejects a range that includes text before a reference chip', () => {
    const bench = mountEditor()
    bench.seed('查看 ')
    bench.select(3)
    expect(bench.runtime.insertReference({ start: 3, end: 3 }, FILE_REFERENCE, '')).toBe(true)
    bench.select(5)
    expect(bench.detect()).toBe(`查看 ${ATOMIC} `)
    expectRejected(bench, fixedStart(0))
  })

  it('rejects a range that includes horizontal whitespace before a reference chip', () => {
    const bench = mountEditor()
    bench.seed('查看 ')
    bench.select(3)
    expect(bench.runtime.insertReference({ start: 3, end: 3 }, FILE_REFERENCE, '')).toBe(true)
    bench.select(5)
    expectRejected(bench, fixedStart(2))
  })

  it('rejects a range that includes a reference chip and following text', () => {
    const bench = mountEditor()
    bench.seed('查看 后续')
    bench.select(3)
    expect(bench.runtime.insertReference({ start: 3, end: 3 }, FILE_REFERENCE, '')).toBe(true)
    bench.select(7)
    expect(bench.detect()).toBe(`查看 ${ATOMIC} 后续`)
    expectRejected(bench, fixedStart(3))
  })

  it('rejects a range that includes a quote and following text', () => {
    const bench = mountEditor()
    bench.seed('引用 后续')
    bench.select(3)
    expect(bench.runtime.insertQuote('quoted text', QUOTE_LABELS)).toBe(true)
    bench.select(7)
    expect(bench.detect()).toBe(`引用 ${ATOMIC} 后续`)
    expectRejected(bench, fixedStart(3))
  })

  it('deletes only the single trailing atomic unit in a two-chip draft', () => {
    const bench = mountEditor()
    bench.seed('查看 ')
    bench.select(3)
    expect(bench.runtime.insertReference({ start: 3, end: 3 }, FILE_REFERENCE, '')).toBe(true)
    expect(bench.runtime.insertReference({ start: 5, end: 5 }, FILE_REFERENCE, '')).toBe(true)
    bench.select(7)
    expect(bench.detect()).toBe(`查看 ${ATOMIC} ${ATOMIC} `)
    expect(bench.deleteBy(fixedStart(5))).toBe(true)
    expect(bench.detect()).toBe(`查看 ${ATOMIC} `)
    expect(bench.caret()).toBe(5)
    expect(bench.editor.getEditorState().read(() => $nodesOfType(ReferenceChipNode))).toHaveLength(1)
  })

  it('rejects a range that spans two atomic chips', () => {
    const bench = mountEditor()
    bench.seed('查看 ')
    bench.select(3)
    expect(bench.runtime.insertReference({ start: 3, end: 3 }, FILE_REFERENCE, '')).toBe(true)
    expect(bench.runtime.insertReference({ start: 5, end: 5 }, FILE_REFERENCE, '')).toBe(true)
    bench.select(7)
    expect(bench.detect()).toBe(`查看 ${ATOMIC} ${ATOMIC} `)
    expectRejected(bench, fixedStart(3))
  })

  it('rejects a command chip range that reaches past its separator whitespace', () => {
    const bench = mountEditor()
    seedCommand(bench, '/goal 发布')
    bench.select(4)
    expect(bench.detect()).toBe(`${ATOMIC} 发布`)
    expectRejected(bench, fixedStart(0))
  })

  it('adds no undo step when a policy result is rejected', () => {
    const bench = mountEditor()
    bench.seed('alpha beta gamma')
    bench.select(16)
    expect(bench.deleteBy(previousSpaceStart)).toBe(true)
    expect(bench.detect()).toBe('alpha beta ')
    expect(bench.caret()).toBe(11)

    expect(bench.deleteBy(() => { throw new Error('policy failed') })).toBe(false)
    expect(bench.deleteBy(asyncStart)).toBe(false)
    expect(bench.deleteBy(fixedStart(10.5))).toBe(false)
    expect(bench.deleteBy(fixedStart(-1))).toBe(false)
    expect(bench.deleteBy(fixedStart(12))).toBe(false)
    expect(bench.detect()).toBe('alpha beta ')
    expect(bench.caret()).toBe(11)

    bench.undo()
    expect(bench.detect()).toBe('alpha beta gamma')
    expect(bench.caret()).toBe(16)
    bench.redo()
    expect(bench.detect()).toBe('alpha beta ')
    expect(bench.caret()).toBe(11)
  })
})
