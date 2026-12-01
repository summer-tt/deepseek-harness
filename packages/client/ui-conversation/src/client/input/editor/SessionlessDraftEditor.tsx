import { useLayoutEffect, useRef, useState } from 'react'
import { HISTORY_MERGE_TAG, HISTORY_PUSH_TAG } from 'lexical'
import type { DraftReference, SessionlessDraftEditorProps } from '../../contract/draft-editor.ts'
import { ComposerContentEditable } from './ComposerContentEditable.tsx'
import { DecoratorPortals } from './DecoratorPortals.tsx'
import { DraftEditorRuntime } from './runtime.ts'

const EMPTY_LEXICON = new Map()

/** Bind the native editor to a draft owned outside the Session Controller. */
export function SessionlessDraftEditor({
  text, references, handle, onTextChange, onSelectionChange, placeholder, ...surface
}: SessionlessDraftEditorProps) {
  const current = useRef({ onTextChange, onSelectionChange })
  const syncing = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const [runtime] = useState(() => new DraftEditorRuntime({
    onUpdate: () => {
      const previous = runtime.refreshProjection()
      const next = runtime.projection
      if (!syncing.current && previous.clipboardText !== next.clipboardText) current.current.onTextChange(next.clipboardText)
      current.current.onSelectionChange()
    },
    quoteLabels: () => ({ remove: '' }),
    openReference: () => false,
    lexicon: () => EMPTY_LEXICON,
    resolveLexicon: () => undefined,
  }))

  useLayoutEffect(() => { current.current = { onTextChange, onSelectionChange } }, [onTextChange, onSelectionChange])
  useLayoutEffect(() => runtime.register(), [runtime])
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
    if (sameText && occurrences.length === references.length && occurrences.every((occurrence, index) => {
      const reference = references[index]
      return occurrence.offset === reference?.offset && occurrence.clipboardText === reference.clipboardText
    })) return
    const offset = sameText && caret !== null ? runtime.clipboardOffset(caret) : undefined
    const nodes: DraftReference[] = references.map(reference => ({
      ...reference, appearance: 'session', source: 'session', ref: reference.clipboardText,
    }))
    syncing.current = true
    try {
      const focused = root.current !== null && root.current.ownerDocument.activeElement === root.current
      runtime.restoreDraft(text, nodes, [], undefined, focused && !sameText ? HISTORY_PUSH_TAG : HISTORY_MERGE_TAG)
      if (offset !== undefined) runtime.selectClipboardOffset(offset)
    } finally { syncing.current = false }
  }, [references, runtime, text])
  return (
    <>
      <ComposerContentEditable {...surface} editor={runtime.editor} editorRef={root} data-placeholder={placeholder} />
      <DecoratorPortals editor={runtime.editor} />
    </>
  )
}
