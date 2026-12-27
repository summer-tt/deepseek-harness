/** Private, atomic Session draft records outside the conversation log. */
import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionRequestId } from '../types.ts'

const receipt = z.strictObject({
  requestId: z.string().min(1).transform(value => brandString<SessionRequestId>(value)),
  version: z.int().positive(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
})
const record = z.strictObject({
  sessionId: z.string().min(1).transform(value => brandString<SessionId>(value)),
  version: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
  document: z.string(),
  summary: z.string(),
  title: z.string().optional(),
  configured: z.literal(true).optional(),
  attachmentCount: z.int().nonnegative(),
  pending: receipt.optional(),
  accepted: z.array(receipt),
})

/** The pending request is durable before native admission starts. */
export type DraftRecord = z.infer<typeof record>

/**
 * Hash the Session identity to derive a common prefix for its draft and attachment files.
 * @param directory - Host-owned draft storage root.
 * @param sessionId - opaque Session identity, never interpreted as a path.
 * @returns the stable file prefix for this Session.
 */
export function draftPath(directory: string, sessionId: SessionId): string {
  return join(directory, createHash('sha256').update(JSON.stringify(sessionId)).digest('hex'))
}

/**
 * Validate the stored draft and receipt sequence without exposing private input in parse errors.
 * @param directory - Host-owned draft storage root.
 * @param sessionId - authorized Session identity.
 * @returns the validated record or an empty version-zero record if the file is absent.
 */
export async function loadRecord(directory: string, sessionId: SessionId): Promise<DraftRecord> {
  let bytes: string
  try {
    bytes = await readFile(`${draftPath(directory, sessionId)}.json`, 'utf8')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    return { sessionId, version: 0, updatedAt: 0, document: '', summary: '', attachmentCount: 0, accepted: [] }
  }
  // JSON and schema diagnostics can include the user's private input.
  try {
    const parsed = record.parse(JSON.parse(bytes))
    if (parsed.sessionId === sessionId && (parsed.pending === undefined || parsed.pending.version === parsed.version)
      && parsed.accepted.every((entry, index) => entry.version < parsed.version
        && entry.version > (parsed.accepted[index - 1]?.version ?? 0))) return parsed
  } catch (_error) {
    // Reject malformed records without including raw values in the error.
  }
  throw new Error('Invalid stored Session draft')
}

/**
 * Flush the parent directory on POSIX and skip directory synchronization on Windows.
 * @param path - newly committed file or directory entry.
 * @returns after the parent directory entry has been flushed on POSIX.
 */
export async function syncParent(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const directory = await open(dirname(path), 'r')
  try { await directory.sync() } finally { await directory.close() }
}

/**
 * Atomically replace a Session draft with a flushed private file and sync its parent directory.
 * @param directory - private Host storage root.
 * @param value - complete next record under the Session's write lock.
 * @param signal - revocation signal unless settling a prior submission.
 * @param destination - private staging file for a recoverable stash operation.
 * @returns after publishing a flushed replacement in the same directory.
 */
export async function saveRecord(directory: string, value: DraftRecord, signal?: AbortSignal, destination?: string): Promise<void> {
  const path = destination ?? `${draftPath(directory, value.sessionId)}.json`
  const temporary = join(directory, `${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true })
    signal?.throwIfAborted()
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
  await syncParent(path)
}
