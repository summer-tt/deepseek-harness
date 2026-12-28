/** DOM and keymap bindings installed by the InputBar's existing effects. */
import type { RefObject } from 'react'
import type { LexicalEditor } from 'lexical'
import { $getRoot } from 'lexical'
import { focusWithoutRing, isMobileDevice } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ComposerKeyboard, ComposerOccurrenceId } from '../../contract/draft-editor.ts'
import type { BusyEnterBehavior } from '../../contract/composer-submission.ts'
import { resolveQueueEditMode, resolveSubmitMode } from '../submission-policy.ts'
import { registerComposerKeymap } from './keymap.ts'
import { DRAFT_SUBMITTED_TAG } from './runtime.ts'

/**
 * Transfer mobile editor focus after a submission empties the draft.
 * A control the user already focused retains focus.
 * @param editor - the Session-owned editor.
 * @param destination - stable, focusable non-text element that retains keyboard position.
 * @param editorRef - the initiating view’s editor element. Omitted for a dedicated editor.
 * @returns the update-listener cleanup.
 */
export function installDraftKeyboardDismissal(
  editor: LexicalEditor,
  destination: RefObject<HTMLElement | null>,
  editorRef?: RefObject<HTMLElement | null>,
): () => void {
  return editor.registerUpdateListener(({ editorState, tags }) => {
    if (!tags.has(DRAFT_SUBMITTED_TAG) || !isMobileDevice()) return
    const input = editor.getRootElement()
    if (input === null || (editorRef !== undefined && editorRef.current !== input) || input.ownerDocument.activeElement !== input) return
    if (editorState.read(() => $getRoot().getTextContentSize() === 0) && destination.current !== null) {
      focusWithoutRing(destination.current, { preventScroll: true })
    }
  })
}

interface DraftViewGate {
  locked: boolean
  machineBusy: boolean
  /** Whether a transferred queue row occupies this composer, where Enter delivers that row. */
  queueEditing: boolean
  /** Whether that row's target turn is still open to Steer. */
  queueCanSteer: boolean
  canSteerQueue: boolean
  offline?: boolean
  running: boolean
  steeringAvailable: boolean
  busyEnter: BusyEnterBehavior
  intakeFiles: (files: readonly File[], directories?: ReadonlySet<File>) => void
  uploadsPending: boolean
  /** Toast text explaining why pending uploads hold the send. */
  uploadsHeldText: string
  showToast: (text: string) => void
  canAcceptDrop: boolean
}

/**
 * Reveal the DOM selection within the draft's own scrollport.
 * @param scrollRef - the InputBar-owned scrollport reference.
 */
export function revealDraftSelection(scrollRef: RefObject<HTMLDivElement | null>): void {
  const scrollEl = scrollRef.current
  if (scrollEl === null || scrollEl.scrollHeight <= scrollEl.clientHeight) return
  const selection = window.getSelection()
  if (selection === null || selection.rangeCount === 0) return
  const range = selection.getRangeAt(0)
  let rect = range.getBoundingClientRect()
  if (rect.height === 0 && rect.width === 0) {
    // A collapsed caret at an empty line reports a zero rect in some
    // engines; the anchor's element box is the line the caret sits on. A
    // text anchor has no box of its own, so its parent element's box is used.
    const anchor = selection.anchorNode
    const line = (anchor as Partial<Element> | null)?.getBoundingClientRect?.() ?? anchor?.parentElement?.getBoundingClientRect()
    if (line === undefined) return
    rect = line
  }
  const box = scrollEl.getBoundingClientRect()
  if (rect.bottom > box.bottom) scrollEl.scrollTop += rect.bottom - box.bottom
  else if (rect.top < box.top) scrollEl.scrollTop -= box.top - rect.top
}

/**
 * Focus the borrowed editor and reveal its restored selection.
 * @param editor - the Session-owned editor.
 * @param revealSelection - reveal the selection after Lexical restores it.
 */
export function focusDraftEditor(editor: LexicalEditor, revealSelection: () => void): void {
  // Lexical's focus() restores the editor selection but never calls the DOM
  // focus itself; preventScroll keeps the conversation scrollport still.
  editor.getRootElement()?.focus({ preventScroll: true })
  editor.focus(() => { revealSelection() })
}

/**
 * Forward wheel movement at the draft's edge to its conversation scrollport.
 * @param scrollRef - the InputBar-owned scrollport reference.
 * @returns the listener cleanup, or undefined when the element is absent.
 */
export function installDraftWheel(scrollRef: RefObject<HTMLDivElement | null>): (() => void) | undefined {
  const el = scrollRef.current
  if (el === null) return
  const onWheel = (e: WheelEvent): void => {
    const host = el.closest('[data-conversation-scroll]')
    if (host === null || e.deltaY === 0) return
    const atTop = el.scrollTop <= 0
    const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
    if ((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atEnd)) return
    e.preventDefault()
    host.scrollTop += e.deltaY
  }
  el.addEventListener('wheel', onWheel, { passive: false })
  return () => { el.removeEventListener('wheel', onWheel) }
}

/**
 * Bind this view's file dialog through the existing keyboard face.
 * @param keyboard - the Session-owned composer operations.
 * @param gate - live intake availability retained by InputBar.
 * @param fileInputRef - the view's native file input.
 * @returns the picker unbind disposer.
 */
export function installDraftFilePicker(
  keyboard: ComposerKeyboard,
  gate: RefObject<Pick<DraftViewGate, 'canAcceptDrop'>>,
  fileInputRef: RefObject<HTMLInputElement | null>,
): () => void {
  return keyboard.bindFilePicker({
    available: () => gate.current.canAcceptDrop && fileInputRef.current !== null && !fileInputRef.current.disabled,
    open: () => { fileInputRef.current?.click() },
  })
}

/**
 * Bind editor gestures to the view's live guards and Session operations.
 * @param editor - the borrowed Session-owned editor.
 * @param keyboard - the existing composer keyboard operations.
 * @param gate - live view values read by the installed handlers.
 * @param composerId - mounted composer supplying the gesture.
 * @param editorRef - this composer’s editable element.
 * @returns the keymap disposer.
 */
export function installDraftKeymap(
  editor: LexicalEditor,
  keyboard: ComposerKeyboard,
  gate: RefObject<DraftViewGate>,
  composerId: ComposerOccurrenceId,
  editorRef: RefObject<HTMLDivElement | null>,
): () => void {
  return registerComposerKeymap(editor, {
    ownsEditorRoot: () => editorRef.current !== null && editorRef.current === editor.getRootElement(),
    arbitrate: (key, composing) => gate.current.offline ? 'pass' : keyboard.arbitrate(key, composing, composerId),
    space: () => {
      if (gate.current.offline || gate.current.machineBusy || gate.current.locked) return false
      return keyboard.space()
    },
    dismissPopup: () => { keyboard.dismissPopup() },
    recallHistory: (direction) => {
      if (gate.current.machineBusy || gate.current.locked || gate.current.queueEditing) return false
      return keyboard.recallHistory(direction)
    },
    canSubmit: () => !gate.current.offline && !gate.current.locked && !gate.current.machineBusy,
    submit: (accelerated) => {
      const g = gate.current
      // Empty-draft accelerated Enter acts on the queue instead of the
      // (empty) draft: the machine rejects empty drafts, so the gesture
      // steers every still-pending queued message into the running turn.
      if (accelerated && g.canSteerQueue) {
        keyboard.steerQueue()
        return
      }
      if (g.uploadsPending) {
        g.showToast(g.uploadsHeldText)
        return
      }
      const gesture = accelerated ? 'accelerated' : 'enter'
      const mode = g.queueEditing
        ? resolveQueueEditMode(accelerated, g.steeringAvailable, g.queueCanSteer)
        : resolveSubmitMode(g.busyEnter, g.running, gesture, g.steeringAvailable)
      keyboard.submit(mode, 'enter', composerId)
    },
    intakeFiles: (files, directories) => { gate.current.intakeFiles(files, directories) },
    pasteText: (text) => {
      if (gate.current.machineBusy || gate.current.locked) return
      keyboard.paste(text)
    },
  })
}
