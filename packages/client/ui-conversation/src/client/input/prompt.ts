/** Serialize semantic draft spans without turning quoted references into gestures. */
import type { DraftSnapshot } from '../contract/draft-editor.ts'
import type { SerializedPrompt } from '../contract/composer-submission.ts'
import { serializePrompt } from '../edited-prompt.ts'

/**
 * Serialize the captured draft through reference codecs, formatting quotes as Markdown.
 * @param draft - one semantic draft revision.
 * @param serializeReference - owner-routed reference serializer.
 * @returns synchronous content without references, otherwise the resolving promise.
 */
export function serializeDraftPrompt(
  draft: DraftSnapshot,
  serializeReference: (source: string, ref: string) => Promise<string>,
): SerializedPrompt | Promise<SerializedPrompt> {
  if (draft.references.length === 0) return serializePrompt(draft)
  return Promise.all(draft.references.map(async reference => ({
    offset: reference.offset, length: reference.length,
    replacement: await serializeReference(reference.source, reference.ref),
  }))).then(references => serializePrompt(draft, references))
}
