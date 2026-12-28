/** Owner-private SQLite state outside the Session log. A mutation holds one write transaction across all slots. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import type { Bookmark } from '../bookmark-types.ts'
import { bookmarkKey, type BookmarkEdit, type BookmarkResult, type BookmarkSnapshot } from './wire.ts'

const identifier = z.string().min(1).max(1024).regex(/^[^\u0000-\u001f]+$/)
const coordinate = z.int().nonnegative()
const bookmark = z.strictObject({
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
  const slots = db.prepare('SELECT slot, revision, payload FROM bookmarks ORDER BY slot').all().map((row) => {
    const version = Number(row.revision)
    revision = Math.max(revision, version)
    const value = row.payload === null ? null : JSON.parse(String(row.payload)) as Bookmark
    if (value !== null && (!bookmark.safeParse(value).success || bookmarkKey(value) !== row.slot)) {
      throw new HarnessError('Invalid bookmark data', 'BOOKMARK_INVALID_DATA')
    }
    return { key: String(row.slot), revision: version, bookmark: value }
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
    for (const { key, bookmark: value } of request.changes) {
      put.run(key, original.revision + 1, value === null ? null : JSON.stringify(value))
    }
    const result = snapshot(db)
    db.exec('COMMIT')
    return { conflict: false, snapshot: result }
  } finally {
    // Closing also rolls back an interrupted batch.
    db.close()
  }
}
