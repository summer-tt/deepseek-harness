import type {
  SessionDraftBlobRequest, SessionDraftBlobValue, SessionDraftRequest, SessionDraftValue, SessionWriteDraftRequest,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { z } from 'zod'
import type { DraftSnapshot } from '../contract/draft-editor.ts'
import { parseStoredDraft } from '../draft.ts'

const attachment = z.object({
  key: z.uuid(), blobId: z.union([z.uuid(), z.literal('')]), name: z.string(), type: z.string(),
  size: z.number().int().nonnegative(), loaded: z.number().int().nonnegative(),
}).refine(file => file.loaded <= file.size && (!file.blobId || (file.blobId === file.key && file.loaded === file.size)))
const record = z.object({ draft: z.unknown(), attachments: z.array(attachment), configured: z.literal(true).optional() })
/** Stable attachment key, file metadata and confirmed upload progress in a draft. */
export type SharedFile = z.infer<typeof attachment>
/** Editor snapshot, ordered attachments and optional configuration marker shared across clients. */
export interface Document { draft: DraftSnapshot; attachments: SharedFile[]; configured?: true }
/** Versioned session draft snapshot returned by the Host. */
export type DraftFrame = SessionDraftValue
type Response<T> = { ok: true; value: T } | { ok: false; error: { code: string } }
/** Host operations for reading, writing and following drafts and transferring attachment chunks. */
export interface DraftRemote {
  readDraft(request: SessionDraftRequest, signal?: AbortSignal): Promise<Response<DraftFrame>>
  writeDraft(request: SessionWriteDraftRequest, signal?: AbortSignal): Promise<Response<DraftFrame>>
  followDraft(request: SessionDraftRequest, signal: AbortSignal): AsyncIterable<DraftFrame>
  draftBlob(request: SessionDraftBlobRequest, signal?: AbortSignal): Promise<Response<SessionDraftBlobValue>>
}

/**
 * Parse a stored draft and validate its editor snapshot and attachment keys.
 * @param value - Serialized document or the empty string for a cleared draft.
 * @returns The validated document with an empty editor and attachment list for a cleared draft.
 * @throws If the document is malformed or contains duplicate attachment keys.
 */
export function decode(value: string): Document {
  if (!value) return { draft: { text: '', references: [] }, attachments: [] }
  const parsed = record.parse(JSON.parse(value))
  const draft = parseStoredDraft(parsed.draft)
  if (!draft || new Set(parsed.attachments.map(file => file.key)).size !== parsed.attachments.length) {
    throw new Error('Invalid shared draft')
  }
  return { draft, attachments: parsed.attachments, ...(parsed.configured ? { configured: true } : {}) }
}

/**
 * Serialize with sorted object keys so clients can compare snapshots by value.
 * @param doc - Draft document to serialize.
 * @returns Canonical JSON or an empty string when text, attachments and configuration are all absent.
 */
export function encode(doc: Document): string {
  // Lexical, restored storage and the transport can construct keys in different orders.
  return doc.draft.text || doc.attachments.length || doc.configured ? canonical(doc) : ''
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_name, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

function plain(draft: DraftSnapshot): boolean {
  return !draft.references.length && !draft.quotes?.length && !draft.command
}

/** Find one changed interval, never splitting a UTF-16 surrogate pair. */
function edit(base: string, next: string) {
  let start = 0
  let end = base.length
  let stop = next.length
  while (start < end && base[start] === next[start]) start++
  if (start && /[\uD800-\uDBFF]/u.test(base.charAt(start - 1))) start--
  while (end > start && stop > start && base[end - 1] === next[stop - 1]) { end--; stop-- }
  if (/[\uDC00-\uDFFF]/u.test(base.charAt(end))) { end++; stop++ }
  return { start, end, text: next.slice(start, stop) }
}

/**
 * Merge independent changes while treating references and quotes as indivisible UTF-16 spans.
 * @param base - Last snapshot common to both clients.
 * @param mine - Locally edited document.
 * @param theirs - Incoming Host document.
 * @returns The merged document or undefined if the edits require user resolution.
 */
export function merge(base: Document, mine: Document, theirs: Document): Document | undefined {
  const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
  const files = same(mine.attachments, base.attachments) ? theirs.attachments
    : same(theirs.attachments, base.attachments) || same(mine.attachments, theirs.attachments) ? mine.attachments : undefined
  if (!files) return
  if (same(mine.draft, base.draft)) return { ...theirs, attachments: files }
  if (same(theirs.draft, base.draft) || same(mine.draft, theirs.draft)) return { ...theirs, draft: mine.draft, attachments: files }
  if (![base, mine, theirs].every(doc => plain(doc.draft))) return
  const text = base.draft.text
  const a = edit(text, mine.draft.text)
  const b = edit(text, theirs.draft.text)
  const [left, right] = a.start < b.start ? [a, b] : [b, a]
  if (left.start === right.start || left.end > right.start) return
  const combined = text.slice(0, left.start) + left.text + text.slice(left.end, right.start) + right.text + text.slice(right.end)
  return { ...theirs, draft: { text: combined, references: [] }, attachments: files }
}

/**
 * Append local content on request, shifting its reference and quote offsets.
 * @param remote - Document whose text and attachments come first.
 * @param local - Document to append after a newline when both texts are nonempty.
 * @returns The combined document, skipping local attachments whose keys already occur remotely.
 */
export function append(remote: Document, local: Document): Document {
  const separator = remote.draft.text && local.draft.text ? '\n' : ''
  const shift = remote.draft.text.length + separator.length
  const quotes = [...remote.draft.quotes ?? [], ...local.draft.quotes?.map(q => ({ ...q, offset: q.offset + shift })) ?? []]
  const present = new Set(remote.attachments.map(file => file.key))
  return {
    ...remote,
    draft: {
      ...(shift ? remote.draft : local.draft), text: remote.draft.text + separator + local.draft.text,
      references: [...remote.draft.references, ...local.draft.references.map(r => ({ ...r, offset: shift + r.offset }))],
      ...(quotes.length ? { quotes } : {}),
    },
    attachments: [...remote.attachments, ...local.attachments.filter(file => !present.has(file.key))],
  }
}

/**
 * Extract content added after the original text, rebasing reference and quote offsets.
 * @param base - Original document whose text must remain a prefix.
 * @param mine - Locally edited document.
 * @returns The text suffix and new attachments, or undefined if the prefix changed or nothing was added.
 */
export function additions(base: Document, mine: Document): Document | undefined {
  const start = base.draft.text.length
  if (!mine.draft.text.startsWith(base.draft.text)) return
  const previous = new Set(base.attachments.map(file => file.key))
  const quotes = mine.draft.quotes?.filter(q => q.offset >= start).map(q => ({ ...q, offset: q.offset - start }))
  const result = { draft: { text: mine.draft.text.slice(start),
    references: mine.draft.references.filter(r => r.offset >= start).map(r => ({ ...r, offset: r.offset - start })),
    ...(quotes?.length ? { quotes } : {}),
  }, attachments: mine.attachments.filter(file => !previous.has(file.key)) }
  return encode(result) ? result : undefined
}
