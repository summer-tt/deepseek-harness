// @vitest-environment jsdom
/** Composer layout keeps projection text and offsets stable across every segment kind. */
import {
  $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot, createEditor,
  type Point,
} from 'lexical'
import { describe, expect, it } from 'vitest'
import { ReferenceChipNode } from '../src/client/input/editor/chip-node.tsx'
import { $composerLayout, $detectOffsetOfPoint, ATOMIC_CHAR } from '../src/client/input/editor/projection.ts'

describe('composer layout projection', () => {
  it('preserves text, atomic chips, line breaks, paragraph gaps, and offsets', () => {
    const editor = createEditor({ nodes: [ReferenceChipNode], onError: (error) => { throw error } })
    let textBefore!: ReturnType<typeof $createTextNode>
    let chip!: ReferenceChipNode
    let linebreak!: ReturnType<typeof $createLineBreakNode>
    let textAfter!: ReturnType<typeof $createTextNode>
    let secondBlockText!: ReturnType<typeof $createTextNode>

    editor.update(() => {
      textBefore = $createTextNode('ab')
      chip = new ReferenceChipNode({
        source: 'reference', ref: '@one', label: 'one', clipboardText: '@one',
      })
      linebreak = $createLineBreakNode()
      textAfter = $createTextNode('c')
      secondBlockText = $createTextNode('de')
      $getRoot().append(
        $createParagraphNode().append(textBefore, chip, linebreak, textAfter),
        $createParagraphNode().append(secondBlockText),
      )
    }, { discrete: true })

    editor.getEditorState().read(() => {
      const layout = $composerLayout()
      expect(layout.detectText).toBe(`ab${ATOMIC_CHAR}\nc\nde`)
      expect(layout.clipboardText).toBe('ab@one\nc\nde')
      expect(layout.detectLength).toBe(8)
      expect(layout.segments.map(segment => ({
        kind: segment.kind,
        detectStart: segment.detectStart,
        detectLength: segment.detectLength,
        clipboardStart: segment.clipboardStart,
        clipboardLength: segment.clipboardLength,
      }))).toEqual([
        { kind: 'text', detectStart: 0, detectLength: 2, clipboardStart: 0, clipboardLength: 2 },
        { kind: 'chip', detectStart: 2, detectLength: 1, clipboardStart: 2, clipboardLength: 4 },
        { kind: 'linebreak', detectStart: 3, detectLength: 1, clipboardStart: 6, clipboardLength: 1 },
        { kind: 'text', detectStart: 4, detectLength: 1, clipboardStart: 7, clipboardLength: 1 },
        { kind: 'gap', detectStart: 5, detectLength: 1, clipboardStart: 8, clipboardLength: 1 },
        { kind: 'text', detectStart: 6, detectLength: 2, clipboardStart: 9, clipboardLength: 2 },
      ])
      expect($detectOffsetOfPoint(layout, { type: 'text', key: textBefore.getKey(), offset: 1 } as Point)).toBe(1)
      expect($detectOffsetOfPoint(layout, { type: 'text', key: chip.getKey(), offset: 0 } as Point)).toBe(2)
      expect($detectOffsetOfPoint(layout, { type: 'text', key: textAfter.getKey(), offset: 1 } as Point)).toBe(5)
      expect($detectOffsetOfPoint(layout, { type: 'element', key: secondBlockText.getParentOrThrow().getKey(), offset: 0 } as Point)).toBe(6)
    })
  })
})
