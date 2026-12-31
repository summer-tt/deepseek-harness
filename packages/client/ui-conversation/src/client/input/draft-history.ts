import { HarnessError } from '@deepseek-ai/dsh-error'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import { decode, type Document } from './shared-document.ts'

const DATABASE = 'dsh-draft-history'
const VERSION = 1
const ENTRIES = 'entries'
const BLOBS = 'blobs'
const TTL = 24 * 60 * 60 * 1000
const PER_SCOPE = 10
const MAX_ENTRIES = 100
const MAX_BYTES = 128 * 1024 * 1024
const REASONS = ['disconnect', 'revoke', 'conflict', 'resolve', 'replace', 'restore'] as const

/** Why a local history snapshot was captured. */
export type DraftHistoryReason = typeof REASONS[number]

/** Metadata for one locally stored snapshot. Listed missing-image counts are computed, not stored. */
export interface DraftHistoryEntry {
  id: string
  createdAt: number
  reason: DraftHistoryReason
  document: string
  version: number
  /** Original draft writer, kept for diagnostics and excluded from scope isolation. */
  writer?: string
  /** Attachments whose stored bytes are missing or size-mismatched; present only on listed entries. */
  missingImageCount?: number
}

/** Failure classes reported by local draft history storage. */
export type DraftHistoryErrorCode = 'unavailable' | 'transaction' | 'incomplete' | 'limit' | 'integrity'

/** Local draft history failure with a machine-routable code, preserving the underlying browser error. */
export class DraftHistoryError extends HarnessError {
  declare readonly code: DraftHistoryErrorCode

  constructor(message: string, code: DraftHistoryErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'DraftHistoryError'
  }
}

const storedEntrySchema = z.object({
  id: z.string().min(1),
  scope: z.string().min(1),
  createdAt: z.number(),
  reason: z.enum(REASONS),
  document: z.string(),
  version: z.number(),
  writer: z.string().optional(),
  copies: z.array(z.string()),
  sequence: z.number().int().nonnegative(),
})
type StoredEntry = z.infer<typeof storedEntrySchema>

const storedBlobSchema = z.object({
  scope: z.string().min(1),
  key: z.string().min(1),
  size: z.number().int().nonnegative(),
  blob: z.instanceof(Blob),
}).refine(record => record.blob.size === record.size, { message: 'Stored attachment size does not match its blob' })
type StoredBlob = z.infer<typeof storedBlobSchema>

interface HistoryStores {
  entries: IDBObjectStore
  blobs: IDBObjectStore
}

interface HistorySnapshot {
  entries: unknown[]
  entryKeys: IDBValidKey[]
  blobs: unknown[]
  blobKeys: IDBValidKey[]
}

interface PendingBlob {
  key: string
  size: number
  blob: Blob
}

interface CapturedCopy {
  key: string
  blob: Blob
}

function blobKey(scope: string, key: string): string {
  return JSON.stringify([scope, key])
}

function byNewest(a: { createdAt: number; sequence: number }, b: { createdAt: number; sequence: number }): number {
  return b.createdAt - a.createdAt || b.sequence - a.sequence
}

function latestForScope(entries: readonly StoredEntry[], scope: string): StoredEntry | undefined {
  let latest: StoredEntry | undefined
  for (const entry of entries) {
    if (entry.scope !== scope) continue
    if (!latest || byNewest(entry, latest) < 0) latest = entry
  }
  return latest
}

function decodeHistoryDocument(document: string): Document {
  try {
    return decode(document)
  } catch (cause) {
    throw new DraftHistoryError('Draft history document is invalid', 'integrity', { cause })
  }
}

/**
 * Validate a snapshot's attachment copies against its encoded document.
 * @param document - Encoded shared draft document.
 * @param copies - Original attachment bytes keyed by stable attachment key.
 * @returns Attachment keys in document order, total bytes and the validated copies.
 * @throws {DraftHistoryError} With `integrity` for an invalid document or `incomplete` for a missing or size-mismatched copy.
 */
export function captureDraftHistoryCopies(document: string, copies: ReadonlyMap<string, Blob>): {
  keys: string[]
  bytes: number
  copies: CapturedCopy[]
} {
  const parsed = decodeHistoryDocument(document)
  const keys: string[] = []
  const captured: CapturedCopy[] = []
  let bytes = 0
  for (const row of parsed.attachments) {
    const blob = copies.get(row.key)
    if (!blob) throw new DraftHistoryError('Draft history attachment copy is missing', 'incomplete')
    if (blob.size !== row.size) throw new DraftHistoryError('Draft history attachment copy size does not match the document', 'incomplete')
    keys.push(row.key)
    captured.push({ key: row.key, blob })
    bytes += row.size
  }
  return { keys, bytes, copies: captured }
}

/**
 * Select snapshots retained by the 24-hour and count limits.
 * @param existing - Stored snapshots before this operation, excluding protected entries.
 * @param now - Current wall-clock time in milliseconds.
 * @param protectedEntries - Newly written snapshots that must remain retained, even beyond count limits.
 * @returns Retained snapshots and the existing snapshots removed by expiry or count limits.
 */
export function planDraftHistoryRetention<T extends { scope: string; createdAt: number; sequence: number }>(
  existing: readonly T[], now: number, protectedEntries: readonly T[] = [],
): { kept: T[]; removed: T[] } {
  const live = existing.filter(entry => now - entry.createdAt < TTL)
  const sorted = [...live].sort(byNewest)
  const protectedSet = new Set(protectedEntries)
  const kept: T[] = [...protectedEntries]
  const counts = new Map<string, number>()
  for (const entry of kept) counts.set(entry.scope, (counts.get(entry.scope) ?? 0) + 1)
  for (const entry of sorted) {
    if (protectedSet.has(entry)) continue
    if (kept.length >= MAX_ENTRIES) break
    const count = counts.get(entry.scope) ?? 0
    if (count >= PER_SCOPE) continue
    kept.push(entry)
    counts.set(entry.scope, count + 1)
  }
  const retained = new Set(kept)
  return { kept, removed: existing.filter(entry => !retained.has(entry)) }
}

/**
 * Evict the oldest snapshots until deduplicated attachment bytes fit the global limit.
 * @param entries - Snapshots retained by time and count limits.
 * @param sizeOf - Stored byte size for a scope-scoped attachment key, or undefined when absent.
 * @param protectedIds - Snapshot identifiers that must not be evicted.
 * @returns Snapshots that fit the byte limit.
 */
export function trimDraftHistoryBytes<T extends {
  id: string
  scope: string
  copies: readonly string[]
  createdAt: number
  sequence: number
}>(entries: readonly T[], sizeOf: (scope: string, key: string) => number | undefined, protectedIds?: ReadonlySet<string>): T[] {
  const kept = [...entries]
  const totalBytes = (items: readonly T[]): number => {
    const seen = new Set<string>()
    let bytes = 0
    for (const entry of items) {
      for (const key of entry.copies) {
        const id = blobKey(entry.scope, key)
        if (seen.has(id)) continue
        seen.add(id)
        bytes += sizeOf(entry.scope, key) ?? 0
      }
    }
    return bytes
  }
  let bytes = totalBytes(kept)
  while (bytes > MAX_BYTES) {
    const oldest = kept.filter(entry => !protectedIds?.has(entry.id)).sort((a, b) => byNewest(b, a))[0]
    if (!oldest) break
    kept.splice(kept.indexOf(oldest), 1)
    bytes = totalBytes(kept)
  }
  return kept
}

/**
 * Count document attachments whose stored copy is missing or has a different size.
 * @param document - Decoded shared draft document.
 * @param sizeOf - Stored byte size for one attachment key, or undefined when absent.
 * @returns Number of missing or size-mismatched attachments.
 */
export function countMissingDraftHistoryImages(document: Document, sizeOf: (key: string) => number | undefined): number {
  let missing = 0
  for (const row of document.attachments) {
    if (sizeOf(row.key) !== row.size) missing += 1
  }
  return missing
}

function verifyStoredReferences(entry: StoredEntry, document: Document): void {
  const stored = [...entry.copies].sort()
  const required = document.attachments.map(row => row.key).sort()
  if (stored.length !== required.length || stored.some((key, index) => key !== required[index])) {
    throw new DraftHistoryError('Draft history references do not match its document', 'integrity')
  }
}

function publicEntry(entry: StoredEntry, missing = 0): DraftHistoryEntry {
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    reason: entry.reason,
    document: entry.document,
    version: entry.version,
    ...(entry.writer === undefined ? {} : { writer: entry.writer }),
    ...(missing > 0 ? { missingImageCount: missing } : {}),
  }
}

function rawScope(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('scope' in value)) return undefined
  return value.scope
}

function validEntries(raw: readonly unknown[], keys: readonly IDBValidKey[], strictScope: string): {
  entries: StoredEntry[]
  invalidKeys: IDBValidKey[]
} {
  const entries: StoredEntry[] = []
  const invalidKeys: IDBValidKey[] = []
  for (const [index, value] of raw.entries()) {
    const parsed = storedEntrySchema.safeParse(value)
    if (parsed.success) {
      entries.push(parsed.data)
      continue
    }
    if (rawScope(value) === strictScope) throw new DraftHistoryError('Stored draft history entry is invalid', 'integrity')
    const key = keys[index]
    if (key !== undefined) invalidKeys.push(key)
  }
  return { entries, invalidKeys }
}

function validBlobs(raw: readonly unknown[], keys: readonly IDBValidKey[]): {
  blobs: Map<string, StoredBlob>
  invalidKeys: IDBValidKey[]
} {
  const blobs = new Map<string, StoredBlob>()
  const invalidKeys: IDBValidKey[] = []
  for (const [index, value] of raw.entries()) {
    const parsed = storedBlobSchema.safeParse(value)
    if (parsed.success) {
      blobs.set(blobKey(parsed.data.scope, parsed.data.key), parsed.data)
      continue
    }
    const key = keys[index]
    if (key !== undefined) invalidKeys.push(key)
  }
  return { blobs, invalidKeys }
}

function referencedBlobKeys(entries: readonly StoredEntry[]): Set<string> {
  const keys = new Set<string>()
  for (const entry of entries) {
    for (const key of entry.copies) keys.add(blobKey(entry.scope, key))
  }
  return keys
}

function removalRequests(stores: HistoryStores, existing: readonly StoredEntry[], kept: readonly StoredEntry[],
  blobs: ReadonlyMap<string, StoredBlob>, invalidEntryKeys: readonly IDBValidKey[],
  invalidBlobKeys: readonly IDBValidKey[]): Promise<unknown>[] {
  const writes: Promise<unknown>[] = []
  const keptIds = new Set(kept.map(entry => entry.id))
  for (const entry of existing) {
    if (!keptIds.has(entry.id)) writes.push(requestResult(stores.entries.delete(entry.id)))
  }
  for (const key of invalidEntryKeys) writes.push(requestResult(stores.entries.delete(key)))
  const referenced = referencedBlobKeys(kept)
  for (const [id, blob] of blobs) {
    if (!referenced.has(id)) writes.push(requestResult(stores.blobs.delete([blob.scope, blob.key])))
  }
  for (const key of invalidBlobKeys) writes.push(requestResult(stores.blobs.delete(key)))
  return writes
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => { resolve(request.result) }
    request.onerror = () => { reject(request.error ?? new Error('Draft history request failed')) }
  })
}

async function readSnapshot(stores: HistoryStores): Promise<HistorySnapshot> {
  const [entries, entryKeys, blobs, blobKeys] = await Promise.all([
    requestResult(stores.entries.getAll()),
    requestResult(stores.entries.getAllKeys()),
    requestResult(stores.blobs.getAll()),
    requestResult(stores.blobs.getAllKeys()),
  ])
  return { entries, entryKeys, blobs, blobKeys }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (cause?: unknown): void => {
      if (settled) return
      settled = true
      reject(new DraftHistoryError('Draft history storage is unavailable', 'unavailable', cause === undefined ? undefined : { cause }))
    }
    let factory: IDBFactory
    try {
      if (typeof indexedDB === 'undefined' || typeof indexedDB.open !== 'function') {
        fail()
        return
      }
      factory = indexedDB
    } catch (cause) {
      fail(cause)
      return
    }
    let opening: IDBOpenDBRequest
    try {
      opening = factory.open(DATABASE, VERSION)
    } catch (cause) {
      fail(cause)
      return
    }
    opening.onupgradeneeded = () => {
      const database = opening.result
      if (!database.objectStoreNames.contains(ENTRIES)) database.createObjectStore(ENTRIES, { keyPath: 'id' })
      if (!database.objectStoreNames.contains(BLOBS)) database.createObjectStore(BLOBS, { keyPath: ['scope', 'key'] })
    }
    opening.onerror = () => { fail(opening.error ?? undefined) }
    opening.onblocked = () => { fail() }
    opening.onsuccess = () => {
      if (settled) {
        opening.result.close()
        return
      }
      settled = true
      resolve(opening.result)
    }
  })
}

async function withHistory<T>(work: (stores: HistoryStores) => Promise<T>): Promise<T> {
  const database = await openDatabase()
  try {
    let transaction: IDBTransaction
    try {
      transaction = database.transaction([ENTRIES, BLOBS], 'readwrite')
    } catch (cause) {
      throw new DraftHistoryError('Draft history transaction could not start', 'transaction', { cause })
    }
    let stores: HistoryStores
    try {
      stores = { entries: transaction.objectStore(ENTRIES), blobs: transaction.objectStore(BLOBS) }
    } catch (cause) {
      try { transaction.abort() } catch { /* The transaction has already finished. */ }
      throw new DraftHistoryError('Draft history stores are unavailable', 'unavailable', { cause })
    }
    const finished = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => { resolve() }
      transaction.onabort = () => {
        reject(new DraftHistoryError('Draft history transaction was aborted', 'transaction', { cause: transaction.error ?? undefined }))
      }
    })
    let value: T
    try {
      value = await work(stores)
    } catch (error) {
      try { transaction.abort() } catch { /* The transaction has already finished. */ }
      await finished.catch(() => { /* The abort settles the transaction promise. */ })
      throw error instanceof DraftHistoryError ? error
        : new DraftHistoryError('Draft history transaction failed', 'transaction', { cause: error })
    }
    await finished
    return value
  } finally {
    database.close()
  }
}

interface BatchInput {
  entry: Omit<DraftHistoryEntry, 'id' | 'createdAt' | 'missingImageCount'>
  copies: ReadonlyMap<string, Blob>
}

interface PreparedBatchEntry {
  entry: BatchInput['entry']
  required: ReturnType<typeof captureDraftHistoryCopies>
}

function prepareBatch(scope: string, entries: readonly BatchInput[]): {
  prepared: PreparedBatchEntry[]
  pending: Map<string, PendingBlob>
} {
  const prepared: PreparedBatchEntry[] = []
  const pending = new Map<string, PendingBlob>()
  let bytes = 0
  for (const item of entries) {
    const required = captureDraftHistoryCopies(item.entry.document, item.copies)
    prepared.push({ entry: item.entry, required })
    for (const copy of required.copies) {
      const id = blobKey(scope, copy.key)
      const previous = pending.get(id)
      if (previous) {
        if (previous.size !== copy.blob.size) {
          throw new DraftHistoryError('Draft history attachments in the batch conflict in size', 'integrity')
        }
        continue
      }
      pending.set(id, { key: copy.key, size: copy.blob.size, blob: copy.blob })
      bytes += copy.blob.size
    }
  }
  if (bytes > MAX_BYTES) throw new DraftHistoryError('Draft history batch exceeds the local attachment limit', 'limit')
  return { prepared, pending }
}

/**
 * Persist a batch of snapshots and their original attachment bytes in one IndexedDB transaction.
 * Entries are ordered oldest to newest; consecutive entries with the same document merge into the latest
 * retained snapshot of the scope. Every snapshot produced by the batch is protected from count and byte
 * eviction, including identifiers reused by consecutive duplicate merging, while eviction applies only to
 * older records outside the batch.
 * @param scope - Exact full draft scope, including owner, session and generation.
 * @param entries - Snapshots to persist with original attachment bytes keyed by stable attachment key.
 * @returns Resolves after the transaction commits, or immediately when the batch is empty.
 * @throws {DraftHistoryError} With `limit` when deduplicated batch attachments exceed 128 MiB,
 *   `incomplete` for a missing or size-mismatched copy, `integrity` for conflicting sizes or corrupt records,
 *   `unavailable` when storage cannot open, or `transaction` when the transaction fails.
 */
export async function saveDraftHistoryBatch(scope: string, entries: readonly BatchInput[]): Promise<void> {
  if (entries.length === 0) return
  const { prepared, pending } = prepareBatch(scope, entries)
  const createdAt = Date.now()
  await withHistory(async (stores) => {
    const snapshot = await readSnapshot(stores)
    const existing = validEntries(snapshot.entries, snapshot.entryKeys, scope)
    const { blobs, invalidKeys: invalidBlobKeys } = validBlobs(snapshot.blobs, snapshot.blobKeys)
    for (const [id, item] of pending) {
      const stored = blobs.get(id)
      if (stored && stored.size !== item.size) {
        throw new DraftHistoryError('Draft history attachment conflicts with the stored copy', 'integrity')
      }
    }
    let sequence = existing.entries.reduce((max, item) => Math.max(max, item.sequence), 0) + 1
    const live = existing.entries.filter(item => createdAt - item.createdAt < TTL)
    const protectedIds = new Set<string>()
    for (const item of prepared) {
      const previous = latestForScope(live, scope)
      const duplicate = previous?.document === item.entry.document ? previous : undefined
      const writer = duplicate ? item.entry.writer ?? duplicate.writer : item.entry.writer
      const latest = {
        createdAt,
        reason: item.entry.reason,
        version: item.entry.version,
        ...(writer === undefined ? {} : { writer }),
        copies: item.required.keys,
        sequence,
      }
      const record: StoredEntry = duplicate
        ? { ...duplicate, ...latest }
        : { id: randomUUID(), scope, document: item.entry.document, ...latest }
      sequence += 1
      protectedIds.add(record.id)
      if (duplicate) live[live.indexOf(duplicate)] = record
      else live.push(record)
    }
    const protectedRecords = live.filter(item => protectedIds.has(item.id))
    const others = existing.entries.filter(item => !protectedIds.has(item.id))
    const retained = planDraftHistoryRetention(others, createdAt, protectedRecords)
    const sizeOf = (itemScope: string, key: string): number | undefined => blobs.get(blobKey(itemScope, key))?.size
      ?? (itemScope === scope ? pending.get(blobKey(itemScope, key))?.size : undefined)
    const kept = trimDraftHistoryBytes(retained.kept, sizeOf, protectedIds)
    const writes = removalRequests(stores, existing.entries, kept, blobs, existing.invalidKeys, invalidBlobKeys)
    for (const [id, item] of pending) {
      if (blobs.has(id)) continue
      writes.push(requestResult(stores.blobs.put({ scope, key: item.key, size: item.size, blob: item.blob })))
    }
    for (const record of protectedRecords) writes.push(requestResult(stores.entries.put(record)))
    await Promise.all(writes)
  })
}

/**
 * Persist one snapshot and its original attachment bytes in a single IndexedDB transaction.
 * A snapshot whose document equals the newest retained snapshot of the same scope merges into it,
 * keeping the latest time, reason, writer and version while refilling missing attachment bytes.
 * @param scope - Exact full draft scope, including owner, session and generation.
 * @param entry - Snapshot reason, encoded document, Host baseline version and optional writer.
 * @param copies - Current original attachment bytes keyed by stable attachment key.
 * @returns Resolves after the transaction commits.
 * @throws {DraftHistoryError} When storage is unavailable, attachments are missing or oversized, or the transaction fails.
 */
export async function saveDraftHistory(scope: string,
  entry: Omit<DraftHistoryEntry, 'id' | 'createdAt' | 'missingImageCount'>,
  copies: ReadonlyMap<string, Blob>): Promise<void> {
  await saveDraftHistoryBatch(scope, [{ entry, copies }])
}

interface RetainedHistory {
  blobs: Map<string, StoredBlob>
  kept: StoredEntry[]
}

async function loadRetainedHistory(stores: HistoryStores, scope: string, now: number): Promise<RetainedHistory> {
  const snapshot = await readSnapshot(stores)
  const existing = validEntries(snapshot.entries, snapshot.entryKeys, scope)
  const { blobs, invalidKeys: invalidBlobKeys } = validBlobs(snapshot.blobs, snapshot.blobKeys)
  const retained = planDraftHistoryRetention(existing.entries, now)
  const sizeOf = (itemScope: string, key: string): number | undefined => blobs.get(blobKey(itemScope, key))?.size
  const kept = trimDraftHistoryBytes(retained.kept, sizeOf)
  const writes = removalRequests(stores, existing.entries, kept, blobs, existing.invalidKeys, invalidBlobKeys)
  if (writes.length) await Promise.all(writes)
  return { blobs, kept }
}

/**
 * List retained snapshots for one exact scope, newest first.
 * @param scope - Exact full draft scope, including owner, session and generation.
 * @returns Snapshot metadata for the scope; entries with missing stored copies include `missingImageCount`.
 * @throws {DraftHistoryError} When storage is unavailable or a stored record for the scope is corrupt.
 */
export async function listDraftHistory(scope: string): Promise<DraftHistoryEntry[]> {
  const now = Date.now()
  return withHistory(async (stores) => {
    const { blobs, kept } = await loadRetainedHistory(stores, scope, now)
    return kept.filter(entry => entry.scope === scope).sort(byNewest).map((entry) => {
      const document = decodeHistoryDocument(entry.document)
      verifyStoredReferences(entry, document)
      return publicEntry(entry, countMissingDraftHistoryImages(document, key => blobs.get(blobKey(scope, key))?.size))
    })
  })
}

/**
 * Read one retained snapshot and all of its stored attachment bytes for one exact scope.
 * @param scope - Exact full draft scope, including owner, session and generation.
 * @param id - Snapshot identifier returned by listing.
 * @returns The snapshot metadata and copies keyed by attachment key, or undefined when absent or expired.
 * @throws {DraftHistoryError} When storage is unavailable, a stored record is corrupt, or a referenced copy is missing or size-mismatched.
 */
export async function readDraftHistory(scope: string, id: string): Promise<{
  entry: DraftHistoryEntry
  copies: ReadonlyMap<string, Blob>
} | undefined> {
  const now = Date.now()
  return withHistory(async (stores) => {
    const { blobs, kept } = await loadRetainedHistory(stores, scope, now)
    const record = kept.find(entry => entry.id === id && entry.scope === scope)
    if (!record) return undefined
    const document = decodeHistoryDocument(record.document)
    verifyStoredReferences(record, document)
    const copies = new Map<string, Blob>()
    for (const row of document.attachments) {
      const stored = blobs.get(blobKey(scope, row.key))
      if (!stored || stored.size !== row.size) {
        throw new DraftHistoryError('Draft history attachment is missing or incomplete', 'incomplete')
      }
      copies.set(row.key, stored.blob)
    }
    return { entry: publicEntry(record), copies }
  })
}
