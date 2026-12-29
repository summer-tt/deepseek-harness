/** Editor-facing ranges, reference projections, and the composer keyboard interface. */
import type { HTMLAttributes, RefObject } from 'react'
import type { LexicalEditor } from 'lexical'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { QuoteSummary } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InputState } from './input.ts'
import type { InputSubmitMode } from './composer-submission.ts'

/** Browser-local identity of one mounted composer, independent of its Session. */
export type ComposerOccurrenceId = Branded<'ComposerOccurrenceId'>

/** Pick-time draft span guarded by the input revision. */
export interface TokenSpan {
  readonly start: number
  readonly end: number
  readonly draftRev: number
}

/** Structured reference inserted by an input-trigger source. */
export interface ReferenceInsert {
  readonly source: string
  readonly ref: string
  readonly label: string
  readonly appearance?: 'session' | 'file' | 'folder'
  readonly clipboardText: string
}

/** Persisted reference data without the current editor's occurrence identity. */
export type DraftReference = Omit<Occurrence, 'occurrenceId'>

/** One atomic quote in clipboard-text coordinates. */
export interface DraftQuote {
  readonly offset: number
  readonly length: number
  /** Selected text before Markdown quote prefixes are added. */
  readonly text: string
  /** Readable display the inserting owner supplied; the draft text and the sent message still carry `text`. */
  readonly summary?: QuoteSummary | undefined
}

/**
 * Persisted command chip opening a draft. The claim itself (its submit
 * closure) is not persisted; the input rebuilds it from the token through the
 * trigger pipeline when the draft is restored.
 */
export interface DraftCommand {
  /** Claim token with its argument separator, e.g. `/goal `; the draft text starts with the token without the separator. */
  readonly token: string
}

/**
 * Editor-independent content. Reference spans are ordered, non-overlapping UTF-16
 * ranges whose text equals clipboardText and that follow a leading command
 * token; runtime node identities are excluded.
 */
export interface DraftSnapshot {
  readonly text: string
  readonly references: readonly DraftReference[]
  readonly command?: DraftCommand
  readonly quotes?: readonly DraftQuote[]
}

/** Plain initial text or an existing document with explicit reference identities. */
export type DraftInput = string | DraftSnapshot

/** Keyboard keys intercepted by an open trigger menu. */
export type ArbitrateKey = 'up' | 'down' | 'enter' | 'escape' | 'tab' | 'tabBack'

/** Trigger-menu keyboard routing result. */
export type ArbitrateOutcome = 'consumed' | 'pick-highlighted' | 'pass'

/**
 * The InputBar-exclusive keyboard/DOM command face: synchronous
 * returns and event-handler semantics that must not enter the public provide
 * channel. Handed to the composer-bar entry through its own inject —
 * package-internal, never across a plugin boundary. The session shell
 * satisfies it structurally. Text editing itself rides the shell's Lexical
 * editor (exposed here for the contenteditable binding); the members below
 * are the submit-plane and trigger-pipeline verbs the editor does not own.
 */
export interface ComposerKeyboard {
  /** Live machine state for event-handler reads (render reads go through useInput). */
  readonly snapshot: InputState
  /** The shell-owned Lexical editor the composer binds its contenteditable to. */
  readonly editor: LexicalEditor
  /** Set the occurrence that currently owns the shared editor root, or clear it when detached. */
  setEditorComposer?(composerId: ComposerOccurrenceId | undefined): void
  /**
   * @param seq - Error notice sequence within this Session input.
   * @returns Whether this composer can announce the current notice for the first time.
   */
  claimErrorNotice?(seq: number): boolean
  /** Submit with an explicit delivery mode resolved by the submission policy (Enter gestures and the primary Send button). */
  submit(mode: InputSubmitMode, source?: 'click' | 'enter', composerId?: ComposerOccurrenceId): void
  /** Cancel a pending upload wait owned by this mounted composer. */
  cancelPendingSend?(composerId?: ComposerOccurrenceId): void
  /**
   * Steer every still-pending queued message into the running turn (the
   * empty-draft accelerated-Enter gesture; the queue dock's per-row steer
   * button is the same operation applied to the whole queue).
   */
  steerQueue(): void
  /** Insert pasted plain text over the current editor selection (reference-placeholder-sanitized). */
  paste(text: string): void
  /**
   * The live selection as a detect-coordinate span (menu-launcher synthetic
   * hits replace it on pick); an absent selection answers a collapsed span at
   * the document end.
   */
  caretSpan(): EditSelection
  /** Keyboard arbitration while the menu is open ('pass' when no pipeline). */
  arbitrate(key: ArbitrateKey, composing: boolean, composerId?: ComposerOccurrenceId): ArbitrateOutcome
  /** Space adjudication; true = the input applied a claim — caller preventDefaults. */
  space(): boolean
  /** Dismiss the popupSelect shell (any interaction outside the box). */
  dismissPopup(): void
  /**
   * Replace the draft with the text of an adjacent human prompt in the loaded
   * Session history; the caller passes only arrows with the caret at the
   * draft end. Browsing starts from an empty draft and continues only while
   * the draft is the unedited prompt it last showed, so typed or edited text
   * is never replaced; moving past the newest prompt returns to the empty
   * draft. Each step is an ordinary undoable edit.
   * @param direction - history direction.
   * @returns whether an adjacent prompt exists and the replacement is scheduled;
   * inside a key command it runs after that update, and the caller consumes the key.
   */
  recallHistory(direction: 'older' | 'newer'): boolean
  /**
   * Bind the mounted composer's file action and live intake availability.
   * @param picker - availability query and native file-dialog opener.
   * @returns the unbind disposer.
   */
  bindFilePicker(picker: { available(): boolean; open(): void }): () => void
}

/** Half-open [start, end) range/selection in detect-projection coordinates. */
export interface EditSelection {
  readonly start: number
  readonly end: number
}

/**
 * One reference occurrence projected from the editor's chip nodes, in
 * clipboard-text coordinates. Identity is occurrenceId — a stable per-shell
 * assignment per chip NodeKey, so same-named references stay independently
 * addressable and survive undo. label/appearance/clipboardText are the
 * owner's insert-time projections cached on the node (invalid flips instead
 * of dropping the occurrence).
 */
export interface Occurrence {
  /** Shell-assigned stable identity (monotonic per shell, keyed by NodeKey). */
  readonly occurrenceId: number
  /** Owning source name (serializer routing key). */
  readonly source: string
  /** Owner-scoped reference id. */
  readonly ref: string
  /** Offset in the clipboard-text projection. */
  readonly offset: number
  /** Length in the clipboard-text projection; the occurrence occupies exactly [offset, offset+length). */
  readonly length: number
  /** Inline display label (insert-time cache). */
  readonly label: string
  /** Optional domain glyph (insert-time cache). */
  readonly appearance?: ReferenceInsert['appearance']
  /** Clipboard / persistence projection, e.g. `/name` (insert-time cache, never the model form). */
  readonly clipboardText: string
  /** Owner-resolution failure flag: the chip renders the failure treatment. */
  readonly invalid?: boolean
}

/** Serialized text and selection offsets for a draft owned by a Hero layer. */
export interface SessionlessDraftEditorHandle {
  read(): { readonly text: string; readonly focused: boolean; readonly start: number | null; readonly end: number | null }
  focus(): void
  select(offset: number): void
}

/** File or directory references settled in a Hero draft, in clipboard-text coordinates. */
export type SessionlessDraftFileReference = Pick<DraftReference, 'offset' | 'length' | 'label' | 'clipboardText'> & {
  readonly appearance: 'file' | 'folder'
}

/** The Hero layer owns routing, completion and submission; Core owns editing and reference nodes. */
export interface SessionlessDraftEditorProps extends HTMLAttributes<HTMLDivElement> {
  readonly text: string
  readonly references: readonly Pick<DraftReference, 'offset' | 'length' | 'label' | 'clipboardText'>[]
  readonly fileReferences?: readonly SessionlessDraftFileReference[]
  /** Names recognized as editable inline references in this draft. */
  readonly referenceLexicon?: ReadonlyMap<'/' | '@', readonly string[]>
  readonly handle: RefObject<SessionlessDraftEditorHandle | null>
  readonly editable: boolean
  readonly placeholder: string
  readonly onTextChange: (text: string, fileReferences: readonly SessionlessDraftFileReference[]) => void
  readonly onSelectionChange: () => void
}
