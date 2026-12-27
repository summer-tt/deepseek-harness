/** Portable drafts. The catalog and its blobs have no lifetime dependency on a Session log. */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, copyFile, link, mkdir, open, rename, rm, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { DraftStashItem, DraftStashRequest, DraftStashValue } from '../types.ts'
import type { SharedDraftStore } from './index.ts'
import { attachmentsOf, transferBlob, verifyBlobs } from './blobs.ts'
import { draftPath, saveRecord, syncParent, type DraftRecord } from './storage.ts'

export interface StashTarget { sessionId: SessionId; directory: string; store: SharedDraftStore }
type Allows = (sessionId: SessionId, generation?: string) => boolean
type Observe = (sessionId: SessionId) => Promise<void>
const uuid = z.uuid()
const metadata = z.object({
  id: uuid, createdAt: z.int().nonnegative(), title: z.string().optional(), preset: z.string().optional(),
  summary: z.string(), attachmentCount: z.int().nonnegative(), imageCount: z.int().nonnegative(),
})
const PAGE = 50
const LIMIT = 50_000

function invalid(): never {
  throw new RemoteError('gateway/bad-request', 'Stash unavailable or changed.', {})
}

function itemOf(raw: unknown): DraftStashItem {
  try {
    const { title, preset, ...item } = metadata.parse(JSON.parse(String(raw)))
    return { ...item, ...(title ? { title } : {}), ...(preset ? { preset } : {}) }
  } catch { return invalid() }
}

function digest(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function operation(request: DraftStashRequest): string {
  const id = request.requestId
  if (!id || id.length > 128) invalid()
  return digest([request.workspaceId, id])
}

function parse(document: string) {
  try {
    const value = z.object({ draft: z.looseObject({ text: z.string() }), attachments: z.array(z.unknown()) })
      .parse(JSON.parse(document))
    if (!value.draft.text && !value.attachments.length) return undefined
    return { text: value.draft.text, document: JSON.stringify(value) }
  } catch { return invalid() }
}

function init(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY, workspace TEXT, source TEXT, created INTEGER, metadata TEXT, document TEXT, search TEXT,
    claim TEXT UNIQUE, generation TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_workspace ON items(workspace, created DESC);
  CREATE TABLE IF NOT EXISTS claims (operation TEXT PRIMARY KEY, id TEXT, state TEXT, source TEXT);
  CREATE TABLE IF NOT EXISTS edits (operation TEXT PRIMARY KEY, target TEXT, payload TEXT, state TEXT, staged TEXT, backup TEXT);
  CREATE INDEX IF NOT EXISTS pending_edits ON edits(state) WHERE state='prepared';`)
}

function transaction(db: DatabaseSync, run: () => void): void {
  db.exec('BEGIN IMMEDIATE')
  try { run(); db.exec('COMMIT') } catch (error) { db.exec('ROLLBACK'); throw error }
}

function entryDirectory(root: string, id: string): string {
  if (!uuid.safeParse(id).success) invalid()
  return join(root, id)
}

/**
 * Publishing the staged draft by rename consumes its unique file. Its absence proves publication even
 * if native edits have advanced the Session since a crash. Resolve before exposing any catalog items.
 */
async function reconcile(root: string, db: DatabaseSync): Promise<void> {
  for (const row of db.prepare("SELECT * FROM edits WHERE state='prepared'").all()) {
    const staged = String(row.staged)
    if (!/^[a-f0-9]{64}\.json$/.test(staged)) invalid()
    const path = join(root, staged)
    try { await access(path) } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      db.prepare("UPDATE edits SET state='done' WHERE operation=?").run(String(row.operation))
      continue
    }
    transaction(db, () => {
      db.prepare('DELETE FROM items WHERE id=?').run(row.backup ?? null)
      db.prepare('DELETE FROM edits WHERE operation=?').run(String(row.operation))
    })
    await rm(path, { force: true })
    if (row.backup) await rm(entryDirectory(root, String(row.backup)), { recursive: true, force: true })
  }
}

async function installFiles(fromDirectory: string, directory: string, current: DraftRecord, signal: AbortSignal, installed: string[]) {
  const rows = attachmentsOf(current)
  if (!rows.length) return rows
  await verifyBlobs(fromDirectory, current, true)
  await mkdir(directory, { mode: 0o700, recursive: true })
  await syncParent(directory)
  for (const file of rows) {
    signal.throwIfAborted()
    const from = `${draftPath(fromDirectory, current.sessionId)}.${file.blobId}.blob`
    const to = `${draftPath(directory, current.sessionId)}.${file.blobId}.blob`
    // Completed uploads are immutable, so unlinking the source leaves the stash's link intact.
    try { await link(from, to) } catch (error) {
      if (!(error instanceof Error && 'code' in error && ['EXDEV', 'EPERM', 'ENOTSUP', 'EMLINK'].includes(String(error.code)))) throw error
      await copyFile(from, to, constants.COPYFILE_EXCL)
      const copy = await open(to, 'r+')
      try { await copy.sync() } finally { await copy.close() }
    }
    installed.push(to)
    await syncParent(to)
  }
  return rows
}

function replacement(request: DraftStashRequest, current: DraftRecord): DraftRecord {
  const { version, sessionId, accepted, configured, title } = current
  const restore = request.action === 'restore'
  const input = restore && request.document ? parse(request.document) : undefined
  if (restore && (!input || request.attachmentCount === undefined)) invalid()
  const empty = configured ? JSON.stringify({ draft: { text: '', references: [] }, attachments: [], configured }) : ''
  return { sessionId, accepted, version: version + 1, updatedAt: Date.now(), document: input?.document ?? empty,
    summary: input ? request.summary ?? input.text.slice(0, 200) : '', attachmentCount: input ? request.attachmentCount ?? 0 : 0,
    ...(configured ? { configured } : {}), ...(title && (input || configured) ? { title } : {}) }
}

async function edit(root: string, db: DatabaseSync, request: DraftStashRequest, target: StashTarget,
  signal: AbortSignal, guard: () => void): Promise<DraftStashValue> {
  const op = operation(request)
  const key = digest([target.sessionId, request.draftGeneration, request.version])
  const upload = join(root, `upload-${digest([op, key])}`)
  if (request.version === undefined || !Number.isSafeInteger(request.version) || request.version < 0) invalid()
  if (request.action === 'upload') {
    const { blobId, offset, total, data } = request
    if (!blobId || offset === undefined || total === undefined || data === undefined
      || db.prepare('SELECT 1 FROM edits WHERE operation=?').get(op)) invalid()
    await mkdir(upload, { mode: 0o700, recursive: true })
    guard()
    return { blob: await transferBlob(upload, { sessionId: target.sessionId, blobId, offset, total, data }, signal) }
  }
  const payload = digest([request.action, request.document, request.attachmentCount, request.summary, request.preset])
  const draft = await target.store.replaceFromStash(target.sessionId, signal, async (current) => {
    guard()
    const prior = db.prepare('SELECT * FROM edits WHERE operation=?').get(op)
    if (prior && prior.target !== key) invalid()
    if (request.action === 'check') {
      if (prior?.state === 'done') return current
      db.prepare("INSERT OR IGNORE INTO edits(operation,target,state) VALUES (?,?,'cancelled')").run(op, key)
      return undefined
    }
    if (prior) {
      if (prior.payload !== payload || prior.state !== 'done') invalid()
      return current
    }
    if (current.version !== request.version) invalid()
    const input = current.document ? parse(current.document) : undefined
    if (!input && request.action === 'stash') invalid()
    const next = replacement(request, current)
    const id = randomUUID()
    const staged = join(root, `${digest([op, randomUUID()])}.json`)
    let prepared = false
    let published = false
    const installed: string[] = []
    try {
      let item: DraftStashItem | undefined
      let search = ''
      if (input) {
        if (Number(db.prepare('SELECT count(*) AS n FROM items').get()?.n) >= LIMIT) invalid()
        const rows = await installFiles(target.directory, entryDirectory(root, id), current, signal, [])
        item = { id, createdAt: Date.now(), summary: current.summary.slice(0, 300), attachmentCount: rows.length,
          imageCount: rows.filter(row => row.type.startsWith('image/')).length,
          ...(request.preset ? { preset: request.preset } : {}), ...(current.title ? { title: current.title } : {}) }
        search = [input.text, ...rows.map(row => row.name)].join('\n').toLowerCase()
      }
      await installFiles(upload, target.directory, next, signal, installed)
      await saveRecord(root, next, signal, staged)
      guard()
      transaction(db, () => {
        if (item && input) db.prepare(`INSERT INTO items(id, workspace, source, created, metadata, document, search, generation)
          VALUES (?,?,?,?,?,?,?,?)`).run(id, request.workspaceId, current.sessionId, item.createdAt,
          JSON.stringify(item), input.document, search, basename(target.directory))
        db.prepare('INSERT INTO edits VALUES (?,?,?,?,?,?)').run(op, key, payload, 'prepared', basename(staged), item?.id ?? null)
      })
      prepared = true
      const dest = `${draftPath(target.directory, current.sessionId)}.json`
      guard()
      await rename(staged, dest)
      published = true
      await syncParent(dest)
      await syncParent(staged)
      db.prepare("UPDATE edits SET state='done' WHERE operation=?").run(op)
      return next
    } catch (error) {
      if (!published) for (const path of installed) await unlink(path)
      if (!prepared) {
        await rm(staged, { force: true })
        await rm(entryDirectory(root, id), { recursive: true, force: true })
      }
      throw error
    }
  })
  await rm(upload, { recursive: true, force: true })
  return draft ? { draft: { ...draft, generation: basename(target.directory) } } : {}
}

async function list(db: DatabaseSync, request: DraftStashRequest, allows: Allows, observe?: Observe): Promise<DraftStashValue> {
  const start = Number(request.cursor ?? 0)
  if (!Number.isSafeInteger(start) || start < 0) invalid()
  const items: DraftStashItem[] = []
  let total = 0
  const search = request.search?.trim().toLowerCase() ?? ''
  const where = "FROM items WHERE workspace=? AND (?='' OR instr(search,?) OR instr(lower(json_extract(metadata,'$.title')),?))"
  const args = [request.workspaceId, search, search, search]
  if (observe) {
    for (const row of db.prepare(`SELECT DISTINCT source ${where}`).iterate(...args)) {
      const id = SessionId(String(row.source))
      if (allows(id)) await observe(id)
    }
  }
  const rows = db.prepare(`SELECT source,metadata,generation ${where} ORDER BY created DESC,rowid DESC`)
  for (const row of rows.iterate(...args)) {
    if (!allows(SessionId(String(row.source)), String(row.generation))) continue
    if (total++ >= start && items.length < PAGE) items.push(itemOf(row.metadata))
  }
  return { items, total, ...(total > start + PAGE ? { cursor: String(start + PAGE) } : {}) }
}

async function source(root: string, db: DatabaseSync, request: DraftStashRequest, signal: AbortSignal,
  allows: Allows, observe?: Observe): Promise<DraftStashValue> {
  const { action, workspaceId, id, blobId, offset } = request
  if (action === 'list') return list(db, request, allows, observe)
  if (!id) invalid()
  const directory = entryDirectory(root, id)
  const row = db.prepare('SELECT source,metadata,document,claim,generation FROM items WHERE workspace=? AND id=?').get(workspaceId, id)
  const op = ['claim', 'release', 'finish'].includes(action) ? operation(request) : ''
  const prior = op && db.prepare('SELECT * FROM claims WHERE operation=?').get(op)
  // A competing client may have consumed the item before this claimant could cancel.
  if (action === 'release' && !row && !prior) return {}
  if (prior && (prior.id !== id || !allows(SessionId(String(prior.source))))) invalid()
  if (prior && ((action === 'finish' && prior.state === 'finish') || (action === 'release' && prior.state === 'release'))) return {}
  if (!row || !allows(SessionId(String(row.source)))) invalid()
  const sessionId = SessionId(String(row.source))
  await observe?.(sessionId)
  signal.throwIfAborted()
  if (!allows(sessionId, String(row.generation))) invalid()
  const item = itemOf(row.metadata)
  const document = String(row.document)
  if (action === 'read') return { item, document }
  if (action === 'blob') {
    if (!blobId || offset === undefined || !attachmentsOf({ document, attachmentCount: item.attachmentCount })
      .some(file => file.blobId === blobId)) invalid()
    const blob = await transferBlob(directory, { sessionId, blobId, offset }, signal)
    if (!allows(sessionId, String(row.generation))) invalid()
    return { blob }
  }
  if (action === 'rename') {
    if (request.title === undefined || request.title.length > 256) invalid()
    const updated = { ...item, title: request.title.trim() }
    db.prepare('UPDATE items SET metadata=? WHERE id=?').run(JSON.stringify(updated), id)
    return { item: updated }
  }
  if (action === 'claim' || action === 'release') {
    if ((prior && prior.state !== 'claim') || (row.claim && row.claim !== op && action === 'claim')) invalid()
    transaction(db, () => {
      db.prepare('INSERT OR REPLACE INTO claims VALUES (?,?,?,?)').run(op, id, action, String(row.source))
      if (action === 'claim') db.prepare('UPDATE items SET claim=? WHERE id=?').run(op, id)
      else db.prepare('UPDATE items SET claim=NULL WHERE id=? AND claim=?').run(id, op)
    })
    return {}
  }
  if (action === 'finish' ? row.claim !== op : action !== 'delete' || row.claim !== null) invalid()
  transaction(db, () => {
    if (action === 'finish') db.prepare("UPDATE claims SET state='finish' WHERE operation=?").run(op)
    db.prepare('DELETE FROM items WHERE id=?').run(id)
  })
  await rm(directory, { recursive: true, force: true })
  return {}
}

/** One writer across local Host processes; acquire the native Session lock only after this lock. */
export async function draftStash(directory: string, request: DraftStashRequest, target: StashTarget | undefined,
  signal: AbortSignal, guard: () => void, allows: Allows, observe?: Observe): Promise<DraftStashValue> {
  const root = join(directory, 'stash')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const path = join(root, 'catalog.sqlite')
  return withFileLock(path, async () => {
    guard()
    const db = new DatabaseSync(path)
    try {
      init(db)
      await reconcile(root, db)
      guard()
      return target ? await edit(root, db, request, target, signal, guard) : await source(root, db, request, signal, allows, observe)
    } finally { db.close() }
  }, { signal })
}
