import { useLayoutEffect, useRef, useState } from 'react'
import { HISTORY_MERGE_TAG, HISTORY_PUSH_TAG } from 'lexical'
import type { DraftReference, Occurrence, SessionlessDraftEditorProps, SessionlessDraftFileReference } from '../../contract/draft-editor.ts'
import { ComposerContentEditable } from './ComposerContentEditable.tsx'
import { DecoratorPortals } from './DecoratorPortals.tsx'
import type { SessionChipActions } from './SessionChip.tsx'
import { DraftEditorRuntime } from './runtime.ts'
import { rescanTextRefs } from './text-ref.ts'

const EMPTY_LEXICON = new Map()

function sameReferences(before: readonly Pick<Occurrence, 'offset' | 'length' | 'label' | 'clipboardText' | 'appearance'>[], after: typeof before): boolean {
  return before.length === after.length && before.every((node, index) => {
    const next = after[index]
    return next !== undefined && node.offset === next.offset && node.length === next.length
      && node.clipboardText === next.clipboardText && node.label === next.label && node.appearance === next.appearance
  })
}

function fileReferencesOf(occurrences: readonly Occurrence[]): SessionlessDraftFileReference[] {
  return occurrences.flatMap(({ offset, length, label, clipboardText, appearance }) =>
    appearance === 'file' || appearance === 'folder' ? [{ offset, length, label, clipboardText, appearance }] : [])
}

/** Bind the native editor to a draft owned outside the Session Controller. */
export function SessionlessDraftEditor({
  text, references, fileReferences, referenceLexicon = EMPTY_LEXICON, handle, onTextChange, onSelectionChange,
  placeholder, sessionActions, ...surface
}: SessionlessDraftEditorProps & { sessionActions?: SessionChipActions }) {
  const current = useRef({ onTextChange, onSelectionChange })
  const lexicon = useRef(referenceLexicon)
  const syncing = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const [runtime] = useState(() => new DraftEditorRuntime({
    onUpdate: () => {
      const previous = runtime.refreshProjection()
      const next = runtime.projection
      if (!syncing.current && (previous.clipboardText !== next.clipboardText || !sameReferences(previous.occurrences, next.occurrences))) {
        current.current.onTextChange(next.clipboardText, fileReferencesOf(next.occurrences))
      }
      current.current.onSelectionChange()
    },
    quoteLabels: () => ({ remove: '' }),
    openReference: () => false,
    lexicon: () => lexicon.current,
    resolveLexicon: () => undefined,
  }))

  useLayoutEffect(() => { current.current = { onTextChange, onSelectionChange } }, [onTextChange, onSelectionChange])
  useLayoutEffect(() => runtime.register(), [runtime])
  useLayoutEffect(() => {
    if (lexicon.current === referenceLexicon) return
    lexicon.current = referenceLexicon
    rescanTextRefs(runtime.editor)
  }, [referenceLexicon, runtime])
  useLayoutEffect(() => {
    handle.current = {
      read() {
        const { clipboardText, selection } = runtime.projection
        const focused = root.current !== null && root.current.ownerDocument.activeElement === root.current
        return {
          text: clipboardText, focused,
          start: selection === null ? null : runtime.clipboardOffset(selection.start),
          end: selection === null ? null : runtime.clipboardOffset(selection.end),
        }
      },
      focus: () => { root.current?.focus() },
      select: (offset) => { runtime.selectClipboardOffset(offset) },
    }
    return () => { handle.current = null }
  }, [handle, runtime])
  useLayoutEffect(() => {
    const { clipboardText, occurrences, caret } = runtime.projection
    const sameText = clipboardText === text
    const nodes: DraftReference[] = [
      ...references.map(reference => ({ ...reference, appearance: 'session' as const, source: 'session', ref: reference.clipboardText })),
      ...(fileReferences ?? []).map(reference => ({ ...reference, source: 'reference', ref: reference.clipboardText })),
    ].sort((a, b) => a.offset - b.offset)
    if (sameText && sameReferences(occurrences, nodes)) return
    const offset = sameText && caret !== null ? runtime.clipboardOffset(caret) : undefined
    syncing.current = true
    try {
      const focused = root.current !== null && root.current.ownerDocument.activeElement === root.current
      runtime.restoreDraft(text, nodes, [], undefined, focused && !sameText ? HISTORY_PUSH_TAG : HISTORY_MERGE_TAG)
      if (offset !== undefined) runtime.selectClipboardOffset(offset)
    } finally { syncing.current = false }
  }, [fileReferences, references, runtime, text])
  return (
    <>
      <ComposerContentEditable {...surface} editor={runtime.editor} editorRef={root} data-placeholder={placeholder} />
      <DecoratorPortals editor={runtime.editor} sessionActions={sessionActions} />
    </>
  )
}
