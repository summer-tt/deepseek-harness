/** Owner-private SQLite state outside the Session log. A mutation holds one write transaction across all slots. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import type { Bookmark } from '../bookmark-types.ts'
import { bookmarkKey, type BookmarkEdit, type BookmarkResult, type BookmarkSnapshot } from './wire.ts'

const EXCERPT_CODE_POINTS = 200
const identifier = z.string().min(1).max(1024).regex(/^[^\u0000-\u001f]+$/)
const coordinate = z.int().nonnegative()
const excerptText = z.string().min(1).max(EXCERPT_CODE_POINTS * 2)
  .refine(value => Array.from(value).length <= EXCERPT_CODE_POINTS && !value.includes('\u0000'))

// Persisted position payloads stay strictly on the legacy field set so an older build's strict parser reads every row.
const storedBookmark = z.strictObject({
  letter: z.string().regex(/^[a-zA-Z]$/),
  updatedAt: coordinate,
  note: z.string().max(1024).optional(),
  position: z.strictObject({
    sessionId: identifier,
    variant: z.enum(['main', 'embedded']),
    ownerId: identifier.optional(),
    seq: coordinate,
    turnSeq: coordinate.optional(),
    key: identifier,
    part: identifier.optional(),
    offset: coordinate,
    ratio: z.number().min(0).max(1).optional(),
    fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
    pending: z.boolean().optional(),
    disclosures: z.array(identifier).max(64).optional(),
  }),
})
const bookmark = storedBookmark.extend({ excerpt: excerptText.optional() })
const edit = z.strictObject({
  changes: z.array(z.strictObject({
    key: z.string().regex(/^(?:[A-Z]|[a-z]:[^\u0000-\u001f]{1,1024})$/),
    revision: coordinate,
    bookmark: bookmark.nullable(),
  })).min(1).max(128),
})

/** Reject malformed batches before locking the database.
 * @param request - proposed slot mutations.
 * @returns Whether every destination and payload is valid and unambiguous.
 */
export function validEdit(request: BookmarkEdit): boolean {
  if (!edit.safeParse(request).success) return false
  const seen = new Set<string>()
  for (const change of request.changes) {
    if (seen.has(change.key) || (change.bookmark && bookmarkKey(change.bookmark) !== change.key)) return false
    seen.add(change.key)
  }
  return true
}

function snapshot(db: DatabaseSync): BookmarkSnapshot {
  let revision = 0
  const rows = db.prepare(`SELECT b.slot, b.revision, b.payload, e.revision AS excerpt_revision, e.excerpt AS excerpt_text
    FROM bookmarks b LEFT JOIN bookmark_excerpts e ON e.slot = b.slot ORDER BY b.slot`).all()
  const slots = rows.map((row) => {
    const version = Number(row.revision)
    revision = Math.max(revision, version)
    const value = row.payload === null ? null : JSON.parse(String(row.payload)) as Bookmark
    if (value !== null && (!storedBookmark.safeParse(value).success || bookmarkKey(value) !== row.slot)) {
      throw new HarnessError('Invalid bookmark data', 'BOOKMARK_INVALID_DATA')
    }
    // Only an excerpt written in the same committed revision of a live slot belongs to that bookmark.
    let excerpt: string | undefined
    if (row.excerpt_revision !== null && Number(row.excerpt_revision) === version
      && typeof row.excerpt_text === 'string' && excerptText.safeParse(row.excerpt_text).success) {
      excerpt = row.excerpt_text
    }
    let merged: Bookmark | null = null
    if (value !== null) merged = excerpt !== undefined ? { ...value, excerpt } : { ...value }
    return { key: String(row.slot), revision: version, bookmark: merged }
  })
  return { revision, slots }
}

/** Read the catalog or change multiple slots atomically.
 * @param root - private directory for this Host owner.
 * @param request - optional batch to compare and swap under one write transaction.
 * @returns The committed snapshot or the current snapshot on conflict.
 */
export function bookmarkTransaction(root: string, request?: BookmarkEdit): BookmarkResult {
  if (request && !validEdit(request)) throw new HarnessError('Invalid bookmark edit', 'BOOKMARK_INVALID_EDIT')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(root, 'bookmarks.sqlite'))
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS bookmarks (
      slot TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT
    ) STRICT`)
    db.exec(`CREATE TABLE IF NOT EXISTS bookmark_excerpts (
      slot TEXT PRIMARY KEY, revision INTEGER NOT NULL, excerpt TEXT NOT NULL
    ) STRICT`)
    if (!request) return { conflict: false, snapshot: snapshot(db) }
    db.exec('BEGIN IMMEDIATE')
    const original = snapshot(db)
    const versions = new Map(original.slots.map(item => [item.key, item.revision]))
    if (request.changes.some(item => item.revision !== (versions.get(item.key) ?? 0))) {
      db.exec('ROLLBACK')
      return { conflict: true, snapshot: original }
    }
    // Deleting a slot erases the payload but retains its version to reject stale undo/recreate operations.
    const put = db.prepare('INSERT OR REPLACE INTO bookmarks(slot,revision,payload) VALUES (?,?,?)')
    const putExcerpt = db.prepare('INSERT OR REPLACE INTO bookmark_excerpts(slot,revision,excerpt) VALUES (?,?,?)')
    const dropExcerpt = db.prepare('DELETE FROM bookmark_excerpts WHERE slot = ?')
    for (const { key, bookmark: value } of request.changes) {
      if (value === null) {
        put.run(key, original.revision + 1, null)
      } else {
        const { excerpt: _excerpt, ...rest } = value
        const stored = storedBookmark.parse(rest)
        put.run(key, original.revision + 1, JSON.stringify(stored))
      }
      if (value?.excerpt !== undefined) putExcerpt.run(key, original.revision + 1, value.excerpt)
      else dropExcerpt.run(key)
    }
    // A write from an older binary only touches `bookmarks`; drop its orphaned side rows in the same transaction.
    db.exec(`DELETE FROM bookmark_excerpts WHERE NOT EXISTS (
      SELECT 1 FROM bookmarks b WHERE b.slot = bookmark_excerpts.slot AND b.revision = bookmark_excerpts.revision
    )`)
    const result = snapshot(db)
    db.exec('COMMIT')
    return { conflict: false, snapshot: result }
  } finally {
    // Closing also rolls back an interrupted batch.
    db.close()
  }
}
