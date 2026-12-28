import { useLayoutEffect, useMemo, useRef } from 'react'
import { $createRangeSelectionFromDom, $setSelection, SKIP_DOM_SELECTION_TAG } from 'lexical'
import type { ComposerBarOwnerProps } from '../../contract/slots.ts'
import { DraftEditorRuntime } from './runtime.ts'
import { COMPOSITION_END_GUARD_MS, isComposingEvent } from './keymap.ts'

type Opening = NonNullable<ComposerBarOwnerProps['openingDraft']>

/**
 * Bind a local Lexical document to the resident input until the authorized Session takes over.
 * @param opening - per-target draft owned by Workspace navigation.
 * @returns the local editor and its input handlers, or null outside the opening phase.
 */
export function useOpeningEditor(opening: Opening | undefined) {
  const input = opening?.input
  const current = useRef(opening)
  useLayoutEffect(() => { current.current = opening }, [opening])
  const draft = useMemo(() => {
    if (!input) return null
    const lexicon = new Map()
    const local = new DraftEditorRuntime({
      restoreSessionMentions: true,
      onUpdate: () => {
        local.refreshProjection()
        const owner = current.current
        if (!owner || owner.input !== input || input.sendRequested) return
        const { clipboardText, selection } = local.projection
        if (selection) input.selection = [local.clipboardOffset(selection.start), local.clipboardOffset(selection.end)]
        if (input.text !== clipboardText) {
          input.text = clipboardText
          owner.onEdit()
        }
      },
      quoteLabels: () => ({ remove: '' }), openReference: () => false,
      lexicon: () => lexicon, resolveLexicon: () => undefined,
    })
    let composing = false
    let ending: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      clearTimeout(ending)
      ending = undefined
      if (!composing) return
      composing = false
      if (current.current?.input === input) current.current.onComposition(false)
    }
    const syncSelection = (root: HTMLElement, text?: string) => {
      const selection = root.ownerDocument.getSelection()
      const inside = selection && root.contains(selection.anchorNode) && root.contains(selection.focusNode)
      if (!inside && !text) return
      local.editor.update(() => {
        if (inside) {
          const range = $createRangeSelectionFromDom(selection, local.editor)
          if (range) $setSelection(range)
        }
        if (text) local.paste(text)
      }, { discrete: true, ...!text && { tag: SKIP_DOM_SELECTION_TAG } })
    }
    return {
      runtime: local,
      finish,
      events: {
        // Leaving for another control can precede the document's selectionchange.
        onBlurCapture: (event: React.FocusEvent<HTMLDivElement>) => {
          if (!composing && !input.sendRequested) syncSelection(event.currentTarget)
        },
        onCompositionStart: () => {
          clearTimeout(ending)
          composing = true
          current.current?.onComposition(true)
        },
        onCompositionEnd: () => {
          // Keep the local document through Lexical's final update and the IME's trailing key.
          clearTimeout(ending)
          ending = setTimeout(finish, COMPOSITION_END_GUARD_MS)
        },
        onKeyDownCapture: (event: React.KeyboardEvent<HTMLDivElement>) => {
          if (event.key !== 'Enter' && event.key !== 'Escape') return
          if (isComposingEvent(event.nativeEvent, () => composing || local.editor.isComposing())) {
            // Skip Lexical's line break without suppressing native candidate selection.
            event.stopPropagation()
            return
          }
          current.current?.onKey(event)
        },
        onPasteCapture: (event: React.ClipboardEvent<HTMLDivElement>) => {
          const { clipboardData } = event
          if (!clipboardData.files.length) return
          event.preventDefault()
          event.stopPropagation()
          if (input.sendRequested || current.current?.input !== input) return
          const files = Array.from(clipboardData.files)
          const text = clipboardData.getData('text/plain')
          // Capture precedes Lexical's paste command and can precede selectionchange.
          if (text) syncSelection(event.currentTarget, text)
          current.current.onFiles(files)
        },
      },
    }
  }, [input])
  useLayoutEffect(() => {
    if (!draft || !input) return
    const { runtime } = draft
    const unregister = runtime.register()
    if (input.text) runtime.setDraft(input.text, false, input.selection)
    else runtime.restoreDraft('', [])
    const root = runtime.editor.getRootElement()
    root?.focus({ preventScroll: true })
    if (!input.text) runtime.selectClipboardOffset(0)
    if (root && root.ownerDocument.activeElement === root) current.current?.onFocus()
    return () => { draft.finish(); unregister() }
  }, [draft, input])
  return draft
}
