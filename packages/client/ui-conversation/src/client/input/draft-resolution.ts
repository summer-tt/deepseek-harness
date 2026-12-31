import { assertNever } from '@deepseek-ai/dsh-util-values'
import { additions, append, decode, encode, type Document, type DraftFrame, type SharedFile } from './shared-document.ts'

/** User-selectable outcome for a frozen shared-draft conflict. */
export type DraftResolutionChoice = 'remote' | 'local' | 'append' | 'addition'

/** Failure category for a rejected draft resolution or history operation. */
export type DraftResolutionFailure =
  | 'conflict' | 'busy' | 'changed' | 'unavailable' | 'confirm-empty' | 'addition' | 'superseded' | 'missing' | 'pending'
  | 'applied-unsynced'

/** Structured rejection for a conflict choice or history restore, including a restored draft awaiting synchronization. */
export class DraftResolutionError extends Error {
  /** Machine-readable reason for the rejection. */
  readonly reason: DraftResolutionFailure

  /**
   * @param message - Diagnostic description without user content.
   * @param reason - Machine-readable rejection category.
   * @param options - Optional underlying cause.
   */
  constructor(message: string, reason: DraftResolutionFailure, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DraftResolutionError'
    this.reason = reason
  }
}

/** Local candidate frozen at the first conflict, before any display or clear can replace it. */
export interface FrozenConflict {
  /** Baseline revision and canonical document shared before the conflict. */
  readonly base: { readonly version: number; readonly document: string }
  /** Local candidate document and attachment rows, with the copies available at capture time. */
  readonly local: { readonly document: string; readonly files: readonly SharedFile[]; readonly copies: ReadonlyMap<string, Blob> }
  /** Conflicting Host frame with its canonical document and attachment rows. */
  remote: { readonly frame: DraftFrame; readonly document: string; readonly files: readonly SharedFile[] }
  /** Local additions after the baseline when the local candidate kept the baseline as a prefix. */
  readonly additionText: string | undefined
  /** Authorization owner bound to this conflict. */
  readonly owner: string | undefined
  /** Exact history scope bound to this conflict. */
  readonly scope: string | undefined
  /** Draft generation bound to this conflict. */
  readonly generation: string | undefined
  /** Writer that captured this conflict. */
  readonly writer: string
}

/**
 * Freeze the conflicting candidates once so later events cannot mutate what the user compares.
 * @param input - Baseline, local candidate, synchronously captured copies, conflicting frame and identity.
 * @returns The frozen conflict snapshot.
 */
export function createConflict(input: {
  base: { version: number; document: string }
  local: { document: string; copies: ReadonlyMap<string, Blob> }
  remote: DraftFrame
  owner: string | undefined
  scope: string | undefined
  generation: string | undefined
  writer: string
}): FrozenConflict {
  const base = decode(input.base.document)
  const local = decode(input.local.document)
  const remote = decode(input.remote.document)
  const remoteDocument = encode(remote)
  const addition = additions(base, local)
  return {
    base: { version: input.base.version, document: encode(base) },
    local: { document: encode(local), files: [...local.attachments], copies: input.local.copies },
    remote: { frame: { ...input.remote, document: remoteDocument }, document: remoteDocument, files: [...remote.attachments] },
    additionText: addition?.draft.text,
    owner: input.owner,
    scope: input.scope,
    generation: input.generation,
    writer: input.writer,
  }
}

/**
 * Replace the conflicting Host frame when a newer authoritative revision supersedes the displayed one.
 * The frozen local candidate stays unchanged so the comparison does not shift under the user.
 * @param conflict - Frozen conflict to update.
 * @param frame - Newer validated Host frame.
 */
export function refreshConflictRemote(conflict: FrozenConflict, frame: DraftFrame): void {
  const remote = decode(frame.document)
  const document = encode(remote)
  conflict.remote = { frame: { ...frame, document }, document, files: [...remote.attachments] }
}

/**
 * Compute the document selected by a conflict choice from the frozen candidates.
 * @param conflict - Frozen conflict snapshot.
 * @param choice - User's selected outcome.
 * @param confirmEmpty - Whether the user confirmed replacing a non-empty Host version with an empty local draft.
 * @returns Target document whose attachment rows still use the frozen keys.
 * @throws {DraftResolutionError} When the choice requires confirmation or offers no additions.
 */
export function resolveConflict(conflict: FrozenConflict, choice: DraftResolutionChoice, confirmEmpty = false): Document {
  const base = decode(conflict.base.document)
  const local = decode(conflict.local.document)
  const remote = decode(conflict.remote.document)
  switch (choice) {
    case 'remote':
      return remote
    case 'local':
      if (local.draft.text === '' && local.attachments.length === 0
        && (remote.draft.text !== '' || remote.attachments.length > 0) && !confirmEmpty) {
        throw new DraftResolutionError('Overwrite requires confirmation', 'confirm-empty')
      }
      return local
    case 'append':
      return append(remote, local)
    case 'addition': {
      const extra = additions(base, local)
      if (!extra) throw new DraftResolutionError('No local additions', 'addition')
      return append(remote, extra)
    }
    default:
      return assertNever(choice)
  }
}
