/** Multi-line inline editor for short saved-on-Enter drafts such as queued messages and goals. */

import { useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import clsx from 'clsx'
import css from './InlineEditor.module.css'

/**
 * Render an autofocused textarea that grows with its text up to six lines, then scrolls.
 * A textarea rather than an input: HTML strips newlines from single-line input values.
 * Enter saves, Shift+Enter breaks the line, Enter during IME composition does nothing,
 * and Escape cancels.
 * @param props.value - current draft text.
 * @param props.label - localized accessible name.
 * @param props.onChange - receives the edited text for a plain draft.
 * @param props.onEdit - receives text, the new caret and the replaced selection for annotated drafts.
 * @param props.onSave - called for a plain Enter.
 * @param props.onCancel - called for Escape.
 * @param props.className - extra class for the editor's placement.
 * @returns the textarea.
 */
export function InlineEditor({ value, label, onChange, onEdit, onSave, onCancel, className }: {
  value: string
  label: string
  onSave: () => void
  onCancel: () => void
  className?: string
} & (
  | { onChange: (value: string) => void; onEdit?: never }
  | { onChange?: never; onEdit: (value: string, caret: number, selection?: { start: number; end: number }) => void }
)) {
  const ref = useRef<HTMLTextAreaElement>(null)

  const selection = useRef<{ start: number; end: number } | undefined>(undefined)
  const trackSelection = onEdit !== undefined
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || !trackSelection) return
    const capture = (): void => {
      selection.current = { start: node.selectionStart, end: node.selectionEnd }
    }
    node.addEventListener('beforeinput', capture)
    return () => { node.removeEventListener('beforeinput', capture) }
  }, [trackSelection])

  useLayoutEffect(() => {
    // The textarea mounts before layout effects run.
    const node = ref.current as HTMLTextAreaElement
    const fit = (): void => {
      node.style.height = 'auto'
      // scrollHeight excludes the border that the border-box height includes.
      node.style.height = `${node.scrollHeight + node.offsetHeight - node.clientHeight}px`
    }
    fit()
    // A width change rewraps the text; the refit height leaves the width unchanged.
    const observer = new ResizeObserver(fit)
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [value])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape') {
      onCancel()
      return
    }
    // keyCode 229 is the legacy IME-composition signal engines emit without isComposing.
    const composing = event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, 'keyCode') === 229
    if (event.key !== 'Enter' || event.shiftKey || composing) return
    event.preventDefault()
    onSave()
  }

  return (
    <textarea
      ref={ref}
      autoFocus
      rows={1}
      className={clsx(css.editor, className)}
      aria-label={label}
      value={value}
      onInput={({ currentTarget }) => {
        // React skips change when a paste replaces a selection with identical text.
        if (currentTarget.value === value && selection.current) {
          onEdit?.(value, currentTarget.selectionStart, selection.current)
          selection.current = undefined
        }
      }}
      onChange={({ currentTarget }) => {
        if (onEdit) onEdit(currentTarget.value, currentTarget.selectionStart, selection.current)
        else onChange(currentTarget.value)
        selection.current = undefined
      }}
      onKeyDown={onKeyDown}
    />
  )
}
