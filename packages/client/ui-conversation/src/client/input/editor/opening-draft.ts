import { useLayoutEffect, useMemo, useRef } from 'react'
import type { ComposerBarOwnerProps } from '../../contract/slots.ts'
import { DraftEditorRuntime } from './runtime.ts'

type Opening = NonNullable<ComposerBarOwnerProps['openingDraft']>

/**
 * Bind a local Lexical document to the resident input until the authorized Session takes over.
 * @param opening - per-target draft owned by Workspace navigation.
 * @returns the local editor, or null outside the opening phase.
 */
export function useOpeningEditor(opening: Opening | undefined) {
  const input = opening?.input
  const current = useRef(opening)
  useLayoutEffect(() => { current.current = opening }, [opening])
  const runtime = useMemo(() => {
    if (!input) return null
    const lexicon = new Map()
    const local = new DraftEditorRuntime({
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
    return local
  }, [input])
  useLayoutEffect(() => {
    if (!runtime || !input) return
    const unregister = runtime.register()
    const offset = input.selection[1]
    runtime.restoreDraft(input.text, [])
    const root = runtime.editor.getRootElement()
    root?.focus({ preventScroll: true })
    runtime.selectClipboardOffset(offset)
    if (root && root.ownerDocument.activeElement === root) current.current?.onFocus()
    return unregister
  }, [runtime, input])
  return runtime?.editor ?? null
}
