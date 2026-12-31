// Bounded local draft history: policy fixtures plus a minimal IndexedDB transaction double.
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DraftAttachmentId } from '../src/client/contract/input.ts'
import type { ComposerAttachment } from '../src/client/contract/slots.ts'
import {
  captureDraftHistoryCopies, countMissingDraftHistoryImages, DraftHistoryError, listDraftHistory,
  planDraftHistoryRetention, readDraftHistory, saveDraftHistory, saveDraftHistoryBatch, trimDraftHistoryBytes,
  type DraftHistoryEntry,
} from '../src/client/input/draft-history.ts'
import { decode, encode, type DraftRemote, type SharedFile } from '../src/client/input/shared-document.ts'
import { SharedFiles, type AttachmentRegistry } from '../src/client/input/shared-files.ts'

const SCOPE = `dsh.shared-draft.${JSON.stringify(['owner-1', 'session-1', 'generation-1'])}`
const OTHER_SCOPE = `dsh.shared-draft.${JSON.stringify(['owner-1', 'session-1', 'generation-2'])}`
const TTL = 24 * 60 * 60 * 1000
const MAX_BYTES = 128 * 1024 * 1024

function attachmentRow(key: string, size: number, name = 'pic.png', type = 'image/png'): SharedFile {
  return { key, blobId: '', name, type, size, loaded: 0 }
}

function draftDocument(text: string, rows: readonly SharedFile[] = []): string {
  return encode({ draft: { text, references: [] }, attachments: [...rows] })
}

function realFile(content: readonly number[], name = 'pic.png', type = 'image/png'): File {
  return new File([new Uint8Array(content)], name, { type })
}

/** A Blob with a chosen byte size that never allocates its payload. */
function sizedBlob(size: number): Blob {
  return new SizedBlob(size)
}

class SizedBlob extends Blob {
  constructor(private readonly byteSize: number) { super() }

  override get size(): number { return this.byteSize }
}

// Minimal IndexedDB double for the two draft-history stores. Every transaction is serialized per database,
// snapshots both stores when it starts, delivers request callbacks as microtasks and commits on a later task.
interface MemoryRecord { key: unknown; value: unknown }
interface MemoryStore { keyPath: string | string[]; records: Map<string, MemoryRecord> }
interface MemoryDatabase { version: number; stores: Map<string, MemoryStore>; queue: Promise<void> }
interface TestRequest<T = unknown> {
  result?: T
  error?: unknown
  onsuccess?: () => void
  onerror?: () => void
  onupgradeneeded?: () => void
  onblocked?: () => void
}

function token(key: unknown): string { return JSON.stringify(key) }

function valueKey(value: unknown, keyPath: string | string[]): unknown {
  const record = value as Record<string, unknown>
  return Array.isArray(keyPath) ? keyPath.map(part => record[part]) : record[keyPath]
}

function compareKeys(a: unknown, b: unknown): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      const diff = compareKeys(a[index], b[index])
      if (diff) return diff
    }
    return a.length - b.length
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0
  return 0
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneValue(item)]))
  }
  return value
}

class MemoryTransaction {
  error: unknown = null
  oncomplete: (() => void) | null = null
  onabort: (() => void) | null = null
  private finished = false
  private started = false
  private work!: Map<string, Map<string, MemoryRecord>>
  private readonly ops: (() => void)[] = []
  private commitTimer: ReturnType<typeof setTimeout> | undefined
  private release!: () => void
  private putCount = 0

  constructor(private readonly factory: MemoryIndexedDB, private readonly state: MemoryDatabase,
    private readonly names: readonly string[]) {
    state.queue = state.queue.then(() => new Promise<void>((resolve) => {
      this.release = resolve
      if (this.finished) { resolve(); return }
      this.start()
    }))
  }

  private start(): void {
    this.work = new Map(this.names.map(name => [name, new Map(this.state.stores.get(name)!.records)]))
    this.started = true
    this.drain()
  }

  private drain(): void {
    if (this.finished || !this.started) return
    while (this.ops.length) this.ops.shift()!()
    if (this.commitTimer !== undefined) return
    this.commitTimer = setTimeout(() => {
      this.commitTimer = undefined
      if (this.finished) return
      if (this.ops.length) { this.drain(); return }
      for (const [name, records] of this.work) this.state.stores.get(name)!.records = records
      this.finished = true
      this.release()
      this.oncomplete?.()
    }, 0)
  }

  objectStore(name: string) {
    const map = () => this.work.get(name)!
    const enqueue = <T>(operation: string, execute: () => T): TestRequest<T> => {
      if (this.finished) throw new DOMException('The transaction has finished.', 'TransactionInactiveError')
      const request: TestRequest<T> = {}
      this.ops.push(() => {
        let value: T
        try {
          if (operation === 'put') {
            this.putCount += 1
            if (this.factory.putError !== undefined) throw this.factory.putError
            if (this.factory.putErrorAt === this.putCount) {
              throw this.factory.putErrorValue ?? new DOMException('Storage full', 'QuotaExceededError')
            }
          }
          value = execute()
        } catch (error) {
          queueMicrotask(() => {
            if (this.finished) return
            request.error = error
            request.onerror?.()
            this.abortWith(error)
          })
          return
        }
        queueMicrotask(() => {
          if (this.finished) return
          request.result = value
          request.onsuccess?.()
        })
      })
      if (this.started) this.drain()
      return request
    }
    return {
      getAll: () => enqueue('getAll', () => [...map().values()].sort((a, b) => compareKeys(a.key, b.key)).map(record => cloneValue(record.value))),
      getAllKeys: () => enqueue('getAllKeys', () => [...map().values()].sort((a, b) => compareKeys(a.key, b.key)).map(record => record.key)),
      put: (value: unknown) => enqueue('put', () => {
        const key = valueKey(value, this.state.stores.get(name)!.keyPath)
        map().set(token(key), { key, value: cloneValue(value) })
        return key
      }),
      delete: (key: unknown) => enqueue('delete', () => { map().delete(token(key)) }),
    }
  }

  abort(): void {
    if (this.finished) throw new DOMException('The transaction has finished.', 'InvalidStateError')
    this.finished = true
    this.ops.length = 0
    if (this.commitTimer !== undefined) clearTimeout(this.commitTimer)
    if (this.started) this.release()
    queueMicrotask(() => { this.onabort?.() })
  }

  private abortWith(error: unknown): void {
    if (this.finished) return
    this.error = error
    this.abort()
  }
}

class MemoryIndexedDB {
  readonly databases = new Map<string, MemoryDatabase>()
  openMode: 'ok' | 'throw' | 'error' | 'blocked' = 'ok'
  openError: unknown
  putError: unknown
  putErrorAt: number | undefined
  putErrorValue: unknown
  transactionError: Error | undefined
  openCalls = 0
  closed = 0

  open(name: string, version = 1): TestRequest {
    this.openCalls += 1
    if (this.openMode === 'throw') throw this.openError ?? new Error('open failed')
    const request: TestRequest = {}
    queueMicrotask(() => {
      if (this.openMode === 'error') {
        request.error = this.openError ?? new Error('open failed')
        request.onerror?.()
        return
      }
      if (this.openMode === 'blocked') { request.onblocked?.(); return }
      let state = this.databases.get(name)
      if (!state) {
        state = { version: 0, stores: new Map(), queue: Promise.resolve() }
        this.databases.set(name, state)
      }
      const database = state
      const connection = {
        objectStoreNames: { contains: (store: string) => database.stores.has(store) },
        createObjectStore: (store: string, options?: { keyPath?: string | string[] }) => {
          database.stores.set(store, { keyPath: options?.keyPath ?? '', records: new Map() })
          return {}
        },
        transaction: (names: string | string[]) => {
          if (this.transactionError !== undefined) throw this.transactionError
          return new MemoryTransaction(this, database, Array.isArray(names) ? names : [names])
        },
        close: () => { this.closed += 1 },
      }
      request.result = connection
      if (database.version < version) {
        request.onupgradeneeded?.()
        database.version = version
      }
      request.onsuccess?.()
    })
    return request
  }
}

let factory: MemoryIndexedDB
let clock: number

function storeRecords(name: string): Map<string, MemoryRecord> {
  return factory.databases.get('dsh-draft-history')!.stores.get(name)!.records
}

function storedValue(name: string, key: unknown): Record<string, unknown> {
  const record = storeRecords(name).get(token(key))
  if (!record) throw new Error('missing stored record')
  return record.value as Record<string, unknown>
}

beforeEach(() => {
  clock = 1_700_000_000_000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  factory = new MemoryIndexedDB()
  vi.stubGlobal('indexedDB', factory)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('draft history copies and document integrity', () => {
  it('captures ordered attachment copies and their total bytes', async () => {
    const first = randomUUID()
    const second = randomUUID()
    const blobs = new Map([[first, realFile([1, 2, 3])], [second, sizedBlob(0)]])
    const document = draftDocument('crossed', [attachmentRow(first, 3), attachmentRow(second, 0)])
    const captured = captureDraftHistoryCopies(document, blobs)
    expect(captured.keys).toEqual([first, second])
    expect(captured.bytes).toBe(3)
    expect(captured.copies.map(copy => copy.key)).toEqual([first, second])
    expect(await captured.copies[0]!.blob.arrayBuffer()).toEqual(await blobs.get(first)!.arrayBuffer())
  })

  it('ignores unrelated copies and accepts a document without attachments', () => {
    const extra = randomUUID()
    const captured = captureDraftHistoryCopies(draftDocument('text'), new Map([[extra, sizedBlob(5)]]))
    expect(captured).toEqual({ keys: [], bytes: 0, copies: [] })
  })

  it('rejects missing and size-mismatched attachment copies', () => {
    const key = randomUUID()
    const document = draftDocument('text', [attachmentRow(key, 4)])
    expect(() => captureDraftHistoryCopies(document, new Map())).toThrow(DraftHistoryError)
    try {
      captureDraftHistoryCopies(document, new Map())
    } catch (error) {
      expect(error).toMatchObject({ code: 'incomplete' })
    }
    try {
      captureDraftHistoryCopies(document, new Map([[key, sizedBlob(2)]]))
    } catch (error) {
      expect(error).toMatchObject({ code: 'incomplete' })
    }
  })

  it('rejects a malformed document as an integrity failure', () => {
    expect(() => captureDraftHistoryCopies('{broken', new Map())).toThrow(DraftHistoryError)
    try {
      captureDraftHistoryCopies('{broken', new Map())
    } catch (error) {
      expect(error).toMatchObject({ code: 'integrity' })
    }
  })

  it('counts missing and size-mismatched attachments without reading stored bytes', () => {
    const present = randomUUID()
    const mismatched = randomUUID()
    const missing = randomUUID()
    const document = decode(draftDocument('text', [
      attachmentRow(present, 3), attachmentRow(mismatched, 4), attachmentRow(missing, 5),
    ]))
    const sizes = new Map<string, number>([[present, 3], [mismatched, 5]])
    expect(countMissingDraftHistoryImages(document, key => sizes.get(key))).toBe(2)
    expect(countMissingDraftHistoryImages(decode(draftDocument('plain')), () => undefined)).toBe(0)
  })
})

describe('draft history retention policy', () => {
  interface RetentionItem { id: string; scope: string; createdAt: number; sequence: number }

  function item(scope: string, createdAt: number, sequence: number): RetentionItem {
    return { id: randomUUID(), scope, createdAt, sequence }
  }

  it('expires entries at exactly 24 hours and keeps entries just inside the window', () => {
    const now = 1_700_000_000_000
    const inside = item(SCOPE, now - TTL + 1, 1)
    const expired = item(SCOPE, now - TTL, 2)
    const retained = planDraftHistoryRetention([inside, expired], now)
    expect(retained.kept).toEqual([inside])
    expect(retained.removed).toEqual([expired])
  })

  it('keeps the ten newest entries per scope and orders same-millisecond entries by sequence', () => {
    const now = 1_700_000_000_000
    const entries = Array.from({ length: 12 }, (_, index) => item(SCOPE, now, index + 1))
    const retained = planDraftHistoryRetention(entries, now)
    expect(retained.kept).toHaveLength(10)
    expect(retained.kept.map(entry => entry.sequence)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3])
    expect(retained.removed.map(entry => entry.sequence).sort()).toEqual([1, 2])
  })

  it('keeps at most one hundred entries globally while preserving per-scope caps', () => {
    const now = 1_700_000_000_000
    const entries = Array.from({ length: 110 }, (_, index) => item(`scope-${Math.floor(index / 10)}`, now + index, index + 1))
    const retained = planDraftHistoryRetention(entries, now)
    expect(retained.kept).toHaveLength(100)
    expect(retained.removed).toHaveLength(10)
    expect(retained.removed.map(entry => entry.sequence).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    for (const scope of new Set(entries.map(entry => entry.scope))) {
      const expected = scope === 'scope-0' ? 0 : 10
      expect(retained.kept.filter(entry => entry.scope === scope)).toHaveLength(expected)
    }
  })

  it('always keeps the protected snapshot and counts it toward scope and global limits', () => {
    const now = 1_700_000_000_000
    const protectedEntry = item(SCOPE, now - 10_000, 100)
    const existing = Array.from({ length: 10 }, (_, index) => item(SCOPE, now + index, index + 1))
    const retained = planDraftHistoryRetention(existing, now, [protectedEntry])
    expect(retained.kept).toHaveLength(10)
    expect(retained.kept[0]).toBe(protectedEntry)
    expect(retained.removed.map(entry => entry.sequence)).toEqual([1])
    const many = Array.from({ length: 100 }, (_, index) => item(`scope-${index}`, now + index, index + 1))
    const global = planDraftHistoryRetention(many, now, [item(OTHER_SCOPE, now - 1, 1000)])
    expect(global.kept).toHaveLength(100)
    expect(global.kept[0]).toBeDefined()
    expect(global.removed).toHaveLength(1)
  })

  it('retains nothing without existing or protected entries', () => {
    expect(planDraftHistoryRetention([], 1_700_000_000_000)).toEqual({ kept: [], removed: [] })
  })

  it('does not duplicate a protected entry that is also present in the existing list', () => {
    const now = 1_700_000_000_000
    const protectedEntry = item(SCOPE, now, 2)
    const other = item(SCOPE, now, 1)
    const retained = planDraftHistoryRetention([protectedEntry, other], now, [protectedEntry])
    expect(retained.kept).toEqual([protectedEntry, other])
    expect(retained.removed).toEqual([])
  })

  it('protects every batch entry beyond count limits and evicts only other records', () => {
    const now = 1_700_000_000_000
    const existing = Array.from({ length: 110 }, (_, index) => item(`scope-${index % 11}`, now + index, index + 1))
    const batch = [item('scope-0', now - 5, 500), item('scope-0', now - 6, 501), item('scope-1', now - 7, 502)]
    const retained = planDraftHistoryRetention(existing, now, batch)
    expect(retained.kept).toHaveLength(100)
    expect(retained.kept.slice(0, 3)).toEqual(batch)
    expect(retained.removed).toHaveLength(existing.length - 97)
    for (const entry of batch) expect(retained.removed).not.toContain(entry)
    const alone = planDraftHistoryRetention(existing, now, Array.from({ length: 101 }, (_, index) => item('scope-x', now, 1000 + index)))
    expect(alone.kept).toHaveLength(101)
    expect(alone.removed).toEqual(existing)
  })
})

describe('draft history byte cap', () => {
  interface ByteItem { id: string; scope: string; copies: string[]; createdAt: number; sequence: number }

  function byteItem(id: string, scope: string, copies: string[], createdAt: number, sequence = 1): ByteItem {
    return { id, scope, copies, createdAt, sequence }
  }

  it('allows exactly 128 MiB and evicts the oldest snapshot when one byte more is needed', () => {
    const now = 1_700_000_000_000
    const sizes = new Map([['a', MAX_BYTES / 2], ['b', MAX_BYTES / 2], ['c', 1]])
    const sizeOf = (_scope: string, key: string) => sizes.get(key)
    const a = byteItem('a', SCOPE, ['a'], now, 1)
    const b = byteItem('b', SCOPE, ['b'], now + 1, 2)
    expect(trimDraftHistoryBytes([a, b], sizeOf).map(entry => entry.id)).toEqual(['a', 'b'])
    const c = byteItem('c', SCOPE, ['c'], now + 2, 3)
    expect(trimDraftHistoryBytes([a, b, c], sizeOf).map(entry => entry.id)).toEqual(['b', 'c'])
  })

  it('counts shared same-scope keys once and keeps scope identities separate', () => {
    const sizes = new Map([['a', MAX_BYTES / 2], ['c', MAX_BYTES / 2]])
    const sizeOf = (_scope: string, key: string) => sizes.get(key)
    const first = byteItem('first', SCOPE, ['a'], 1, 1)
    const second = byteItem('second', SCOPE, ['a'], 2, 2)
    const third = byteItem('third', SCOPE, ['c'], 3, 3)
    expect(trimDraftHistoryBytes([first, second, third], sizeOf).map(entry => entry.id)).toEqual(['first', 'second', 'third'])
    const other = byteItem('other', OTHER_SCOPE, ['a'], 4, 4)
    expect(trimDraftHistoryBytes([first, second, third, other], sizeOf).map(entry => entry.id)).toEqual(['third', 'other'])
  })

  it('evicts from the oldest timestamp and sequence and never evicts the protected snapshot', () => {
    const sizes = new Map([['a', MAX_BYTES / 2], ['b', MAX_BYTES / 2], ['c', MAX_BYTES / 2], ['d', 1]])
    const sizeOf = (_scope: string, key: string) => sizes.get(key)
    const a = byteItem('a', SCOPE, ['a'], 1, 2)
    const b = byteItem('b', SCOPE, ['b'], 1, 1)
    const c = byteItem('c', SCOPE, ['c'], 1, 3)
    const d = byteItem('d', SCOPE, ['d'], 0, 9)
    expect(trimDraftHistoryBytes([c, a, b], sizeOf).map(entry => entry.id)).toEqual(['c', 'a'])
    expect(trimDraftHistoryBytes([a, b, c, d], sizeOf, new Set(['d'])).map(entry => entry.id)).toEqual(['c', 'd'])
  })

  it('treats missing blob sizes as zero and handles empty lists', () => {
    const missing = byteItem('missing', SCOPE, ['unknown'], 1, 1)
    expect(trimDraftHistoryBytes([missing], () => undefined)).toEqual([missing])
    expect(trimDraftHistoryBytes([], () => 1)).toEqual([])
    const oversizedProtected = byteItem('protected', SCOPE, ['protected'], 1, 1)
    expect(trimDraftHistoryBytes([oversizedProtected], () => MAX_BYTES + 1, new Set(['protected']))).toEqual([oversizedProtected])
  })

  it('never evicts any protected snapshot while old snapshots exceed the byte cap', () => {
    const sizes = new Map([['a', MAX_BYTES / 2], ['b', MAX_BYTES / 2], ['c', 1]])
    const sizeOf = (_scope: string, key: string) => sizes.get(key)
    const first = byteItem('first', SCOPE, ['a'], 1, 1)
    const second = byteItem('second', SCOPE, ['b'], 2, 2)
    const old = byteItem('old', SCOPE, ['c'], 0, 3)
    const kept = trimDraftHistoryBytes([old, first, second], sizeOf, new Set(['first', 'second']))
    expect(kept.map(entry => entry.id)).toEqual(['first', 'second'])
  })
})

describe('draft history storage', () => {
  it('round-trips metadata and original bytes, isolates exact scopes and orders newest first', async () => {
    const key = randomUUID()
    const content = [1, 2, 3, 250]
    const document = draftDocument('first', [attachmentRow(key, content.length)])
    await saveDraftHistory(SCOPE, { reason: 'conflict', document, version: 7, writer: 'writer-a' }, new Map([[key, realFile(content)]]))
    clock += 1000
    const secondDocument = draftDocument('second')
    await saveDraftHistory(SCOPE, { reason: 'resolve', document: secondDocument, version: 8 }, new Map())
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ reason: 'resolve', document: secondDocument, version: 8, createdAt: clock })
    expect(entries[0]!.writer).toBeUndefined()
    expect(entries[0]!.missingImageCount).toBeUndefined()
    expect(entries[1]).toMatchObject({ reason: 'conflict', document, version: 7, writer: 'writer-a', createdAt: clock - 1000 })
    expect(entries[1]!.missingImageCount).toBeUndefined()
    expect(await listDraftHistory(OTHER_SCOPE)).toEqual([])
    expect(await readDraftHistory(OTHER_SCOPE, entries[1]!.id)).toBeUndefined()
    const restored = await readDraftHistory(SCOPE, entries[1]!.id)
    expect(restored?.entry).toEqual(entries[1])
    expect(await restored!.copies.get(key)!.arrayBuffer()).toEqual(new Uint8Array(content).buffer)
    expect(storeRecords('entries').size).toBe(2)
    expect(storeRecords('blobs').size).toBe(1)
    expect(factory.openCalls).toBe(factory.closed)
  })

  it('merges consecutive snapshots with the same document and keeps the latest time, reason, writer and version', async () => {
    const key = randomUUID()
    const document = draftDocument('same', [attachmentRow(key, 3)])
    await saveDraftHistory(SCOPE, { reason: 'conflict', document, version: 1, writer: 'writer-a' },
      new Map([[key, realFile([1, 2, 3])]]))
    const first = (await listDraftHistory(SCOPE))[0]!
    clock += 500
    await saveDraftHistory(SCOPE, { reason: 'resolve', document, version: 2, writer: 'writer-b' },
      new Map([[key, realFile([4, 5, 6])]]))
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toEqual({ ...first, createdAt: clock, reason: 'resolve', version: 2, writer: 'writer-b' })
    expect(storeRecords('entries').size).toBe(1)
    expect(storeRecords('blobs').size).toBe(1)
    clock += 500
    await saveDraftHistory(SCOPE, { reason: 'restore', document, version: 3 }, new Map([[key, realFile([7, 8, 9])]]))
    const merged = await listDraftHistory(SCOPE)
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({ id: first.id, createdAt: clock, reason: 'restore', version: 3, writer: 'writer-b' })
    expect(merged[0]!.missingImageCount).toBeUndefined()
  })

  it('does not evict older distinct snapshots when the same latest document is saved repeatedly', async () => {
    const documents: string[] = []
    const keys: string[] = []
    for (let index = 0; index < 10; index++) {
      const key = randomUUID()
      keys.push(key)
      const document = draftDocument(`draft-${index}`, [attachmentRow(key, 1)])
      documents.push(document)
      await saveDraftHistory(SCOPE, { reason: 'resolve', document, version: index }, new Map([[key, realFile([index])]]))
      clock += 1
    }
    const duplicate = documents[9]!
    for (let index = 0; index < 5; index++) {
      await saveDraftHistory(SCOPE, { reason: 'disconnect', document: duplicate, version: 10 + index },
        new Map([[keys[9]!, realFile([index])]]))
      clock += 1
    }
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(10)
    expect(new Set(entries.map(entry => entry.document))).toEqual(new Set(documents))
    expect(entries[0]).toMatchObject({ document: duplicate, reason: 'disconnect', version: 14, createdAt: clock - 1 })
    expect(storeRecords('entries').size).toBe(10)
    expect(storeRecords('blobs').size).toBe(10)
  })

  it('refills missing attachment bytes when a duplicate document is saved again', async () => {
    const key = randomUUID()
    const document = draftDocument('repair', [attachmentRow(key, 3)])
    await saveDraftHistory(SCOPE, { reason: 'conflict', document, version: 1 }, new Map([[key, realFile([1, 2, 3])]]))
    const first = (await listDraftHistory(SCOPE))[0]!
    storeRecords('blobs').delete(token([SCOPE, key]))
    expect((await listDraftHistory(SCOPE))[0]!.missingImageCount).toBe(1)
    clock += 10
    await saveDraftHistory(SCOPE, { reason: 'resolve', document, version: 2 }, new Map([[key, realFile([4, 5, 6])]]))
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ id: first.id, reason: 'resolve', version: 2 })
    expect(entries[0]!.missingImageCount).toBeUndefined()
    expect((await readDraftHistory(SCOPE, entries[0]!.id))?.copies.get(key)?.size).toBe(3)
    expect(storeRecords('blobs').size).toBe(1)
  })

  it('keeps snapshots before and after a different document separate (A, B, A)', async () => {
    const documentA = draftDocument('A')
    const documentB = draftDocument('B')
    await saveDraftHistory(SCOPE, { reason: 'conflict', document: documentA, version: 1 }, new Map())
    clock += 1
    await saveDraftHistory(SCOPE, { reason: 'resolve', document: documentB, version: 2 }, new Map())
    clock += 1
    await saveDraftHistory(SCOPE, { reason: 'replace', document: documentA, version: 3 }, new Map())
    const entries = await listDraftHistory(SCOPE)
    expect(entries.map(entry => decode(entry.document).draft.text)).toEqual(['A', 'B', 'A'])
    expect(new Set(entries.map(entry => entry.id)).size).toBe(3)
    expect(storeRecords('entries').size).toBe(3)
  })

  it('merges concurrent saves of the same document into one snapshot', async () => {
    const key = randomUUID()
    const document = draftDocument('concurrent-duplicate', [attachmentRow(key, 2)])
    await Promise.all([
      saveDraftHistory(SCOPE, { reason: 'conflict', document, version: 1, writer: 'writer-a' },
        new Map([[key, realFile([1, 2])]])),
      saveDraftHistory(SCOPE, { reason: 'resolve', document, version: 2, writer: 'writer-b' },
        new Map([[key, realFile([1, 2])]])),
    ])
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ document, reason: 'resolve', version: 2, writer: 'writer-b' })
    expect(storeRecords('entries').size).toBe(1)
    expect(storeRecords('blobs').size).toBe(1)
    expect((await readDraftHistory(SCOPE, entries[0]!.id))?.copies.get(key)?.size).toBe(2)
  })

  it('deduplicates identical scope keys and rejects a conflicting size without changing stored copies', async () => {
    const key = randomUUID()
    const first = draftDocument('first', [attachmentRow(key, 4)])
    await saveDraftHistory(SCOPE, { reason: 'replace', document: first, version: 1 }, new Map([[key, realFile([1, 2, 3, 4])]]))
    await saveDraftHistory(SCOPE, { reason: 'replace', document: draftDocument('second', [attachmentRow(key, 4)]), version: 2 },
      new Map([[key, realFile([5, 6, 7, 8])]]))
    expect(storeRecords('blobs').size).toBe(1)
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(2)
    for (const entry of entries) {
      expect((await readDraftHistory(SCOPE, entry.id))?.copies.get(key)?.size).toBe(4)
    }
    const failure = await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('third', [attachmentRow(key, 5)]), version: 3 },
      new Map([[key, sizedBlob(5)]])).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DraftHistoryError)
    expect((failure as DraftHistoryError).code).toBe('integrity')
    expect(await listDraftHistory(SCOPE)).toHaveLength(2)
    expect(storeRecords('blobs').size).toBe(1)
  })

  it('rejects missing, mismatched and oversized single snapshots before opening the database', async () => {
    const key = randomUUID()
    const missing = await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('text', [attachmentRow(key, 4)]), version: 0 }, new Map())
      .catch((error: unknown) => error)
    expect(missing).toMatchObject({ code: 'incomplete' })
    const mismatched = await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('text', [attachmentRow(key, 4)]), version: 0 },
      new Map([[key, sizedBlob(3)]])).catch((error: unknown) => error)
    expect(mismatched).toMatchObject({ code: 'incomplete' })
    const oversized = await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('text', [attachmentRow(key, MAX_BYTES + 1)]), version: 0 },
      new Map([[key, sizedBlob(MAX_BYTES + 1)]])).catch((error: unknown) => error)
    expect(oversized).toMatchObject({ code: 'limit' })
    expect(factory.openCalls).toBe(0)
    const exact = draftDocument('exact', [attachmentRow(key, MAX_BYTES)])
    await saveDraftHistory(SCOPE, { reason: 'conflict', document: exact, version: 0 }, new Map([[key, sizedBlob(MAX_BYTES)]]))
    const listed = await listDraftHistory(SCOPE)
    expect(listed).toHaveLength(1)
    expect(listed[0]!.missingImageCount).toBeUndefined()
    const restored = await readDraftHistory(SCOPE, listed[0]!.id)
    expect(restored?.copies.get(key)?.size).toBe(MAX_BYTES)
  })

  it('rolls back atomic writes when a put fails and keeps the previous complete snapshot', async () => {
    const key = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'resolve', document: draftDocument('kept', [attachmentRow(key, 3)]), version: 1 },
      new Map([[key, realFile([1, 2, 3])]]))
    const quota = new DOMException('Storage full', 'QuotaExceededError')
    factory.putError = quota
    const nextKey = randomUUID()
    const failure = await saveDraftHistory(SCOPE, { reason: 'replace', document: draftDocument('lost', [attachmentRow(nextKey, 2)]), version: 2 },
      new Map([[nextKey, realFile([8, 9])]])).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DraftHistoryError)
    expect((failure as DraftHistoryError).code).toBe('transaction')
    expect((failure as DraftHistoryError).cause).toBe(quota)
    factory.putError = undefined
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(1)
    expect(decode(entries[0]!.document).draft.text).toBe('kept')
    expect(entries[0]!.missingImageCount).toBeUndefined()
    expect(storeRecords('entries').size).toBe(1)
    expect(storeRecords('blobs').size).toBe(1)
    expect((await readDraftHistory(SCOPE, entries[0]!.id))?.copies.get(key)?.size).toBe(3)
    expect(factory.openCalls).toBe(factory.closed)
  })

  it('reports unavailable storage and transaction startup failures without throwing synchronously', async () => {
    vi.stubGlobal('indexedDB', undefined)
    await expect(listDraftHistory(SCOPE)).rejects.toMatchObject({ name: 'DraftHistoryError', code: 'unavailable' })
    await expect(readDraftHistory(SCOPE, 'missing')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('text'), version: 0 }, new Map()))
      .rejects.toMatchObject({ code: 'unavailable' })
    vi.stubGlobal('indexedDB', factory)
    const denied = new DOMException('Access denied', 'SecurityError')
    factory.openMode = 'throw'
    factory.openError = denied
    const thrown = await listDraftHistory(SCOPE).catch((error: unknown) => error)
    expect(thrown).toMatchObject({ code: 'unavailable', cause: denied })
    factory.openMode = 'error'
    factory.openError = denied
    await expect(listDraftHistory(SCOPE)).rejects.toMatchObject({ code: 'unavailable', cause: denied })
    factory.openMode = 'blocked'
    await expect(listDraftHistory(SCOPE)).rejects.toMatchObject({ code: 'unavailable' })
    factory.openMode = 'ok'
    factory = new MemoryIndexedDB()
    vi.stubGlobal('indexedDB', factory)
    const closed = new Error('Database closed')
    factory.transactionError = closed
    const started = await listDraftHistory(SCOPE).catch((error: unknown) => error)
    expect(started).toMatchObject({ code: 'transaction', cause: closed })
    expect(factory.openCalls).toBe(factory.closed)
    expect(factory.openCalls).toBe(1)
  })

  it('expires snapshots at 24 hours on list, read and save and removes unreferenced bytes', async () => {
    const key = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'disconnect', document: draftDocument('old', [attachmentRow(key, 2)]), version: 0 },
      new Map([[key, realFile([1, 2])]]))
    clock += TTL - 1
    expect(await listDraftHistory(SCOPE)).toHaveLength(1)
    const listed = await listDraftHistory(SCOPE)
    clock += 1
    expect(await readDraftHistory(SCOPE, listed[0]!.id)).toBeUndefined()
    expect(await listDraftHistory(SCOPE)).toEqual([])
    expect(storeRecords('entries').size).toBe(0)
    expect(storeRecords('blobs').size).toBe(0)
    const olderKey = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'disconnect', document: draftDocument('older', [attachmentRow(olderKey, 2)]), version: 0 },
      new Map([[olderKey, realFile([5, 6])]]))
    clock += TTL
    const freshKey = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'disconnect', document: draftDocument('fresh', [attachmentRow(freshKey, 2)]), version: 0 },
      new Map([[freshKey, realFile([3, 4])]]))
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(1)
    expect(decode(entries[0]!.document).draft.text).toBe('fresh')
    expect(storeRecords('entries').size).toBe(1)
    expect(storeRecords('blobs').size).toBe(1)
    expect(storeRecords('blobs').has(token([SCOPE, olderKey]))).toBe(false)
  })

  it('keeps the ten newest snapshots per scope on save and removes their evicted blobs', async () => {
    const documents: string[] = []
    const keys: string[] = []
    for (let index = 0; index < 12; index++) {
      const key = randomUUID()
      keys.push(key)
      const document = draftDocument(`draft-${index}`, [attachmentRow(key, 1)])
      documents.push(document)
      await saveDraftHistory(SCOPE, { reason: 'resolve', document, version: index }, new Map([[key, realFile([index])]]))
      clock += 1
    }
    const entries = await listDraftHistory(SCOPE)
    const expected = documents.slice(2).reverse().map(document => decode(document).draft.text)
    expect(entries.map(entry => decode(entry.document).draft.text)).toEqual(expected)
    expect(storeRecords('entries').size).toBe(10)
    expect(storeRecords('blobs').size).toBe(10)
    for (const key of keys.slice(0, 2)) {
      expect(storeRecords('blobs').has(token([SCOPE, key]))).toBe(false)
    }
  })

  it('flags missing copies on list and rejects partial reads without fabricating bytes', async () => {
    const brokenKey = randomUUID()
    const intactKey = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('broken', [attachmentRow(brokenKey, 3)]), version: 1 },
      new Map([[brokenKey, realFile([1, 2, 3])]]))
    clock += 1
    await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('intact', [attachmentRow(intactKey, 2)]), version: 1 },
      new Map([[intactKey, realFile([4, 5])]]))
    storeRecords('blobs').delete(token([SCOPE, brokenKey]))
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(2)
    const broken = entries.find(entry => decode(entry.document).draft.text === 'broken')!
    const intact = entries.find(entry => decode(entry.document).draft.text === 'intact')!
    expect(broken.missingImageCount).toBe(1)
    expect(intact.missingImageCount).toBeUndefined()
    expect((await readDraftHistory(SCOPE, intact.id))?.copies.get(intactKey)?.size).toBe(2)
    const failure = await readDraftHistory(SCOPE, broken.id).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DraftHistoryError)
    expect((failure as DraftHistoryError).code).toBe('incomplete')
    expect('missingImageCount' in storedValue('entries', broken.id)).toBe(false)
  })

  it('drops a corrupt stored blob record and reports the snapshot as missing its image', async () => {
    const key = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'replace', document: draftDocument('corrupt-blob', [attachmentRow(key, 2)]), version: 1 },
      new Map([[key, sizedBlob(2)]]))
    const listed = await listDraftHistory(SCOPE)
    storeRecords('blobs').set(token([SCOPE, key]), {
      key: [SCOPE, key],
      value: { scope: SCOPE, key: key, size: 9, blob: sizedBlob(2) },
    })
    const after = await listDraftHistory(SCOPE)
    expect(after[0]!.missingImageCount).toBe(1)
    expect(storeRecords('blobs').size).toBe(0)
    await expect(readDraftHistory(SCOPE, listed[0]!.id)).rejects.toMatchObject({ code: 'incomplete' })
  })

  it('rejects corrupt records and mismatched references in the requested scope while cleaning other scopes', async () => {
    const key = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'restore', document: draftDocument('scoped', [attachmentRow(key, 2)]), version: 1 },
      new Map([[key, sizedBlob(2)]]))
    await saveDraftHistory(OTHER_SCOPE, { reason: 'restore', document: draftDocument('other'), version: 1 }, new Map())
    const scoped = (await listDraftHistory(SCOPE))[0]!
    const other = (await listDraftHistory(OTHER_SCOPE))[0]!
    const otherRecord = storedValue('entries', other.id)
    storeRecords('entries').set(token(other.id), { key: other.id, value: { ...otherRecord, reason: 'bogus' } })
    expect(await listDraftHistory(SCOPE)).toHaveLength(1)
    expect(storeRecords('entries').has(token(other.id))).toBe(false)
    const scopedRecord = storedValue('entries', scoped.id)
    storeRecords('entries').set(token(scoped.id), { key: scoped.id, value: { ...scopedRecord, reason: 'bogus' } })
    await expect(listDraftHistory(SCOPE)).rejects.toMatchObject({ code: 'integrity' })
    await expect(readDraftHistory(SCOPE, scoped.id)).rejects.toMatchObject({ code: 'integrity' })
    storeRecords('entries').set(token(scoped.id), { key: scoped.id, value: { ...scopedRecord, document: '{broken' } })
    await expect(listDraftHistory(SCOPE)).rejects.toMatchObject({ code: 'integrity' })
    storeRecords('entries').set(token(scoped.id), { key: scoped.id, value: { ...scopedRecord, copies: [] } })
    await expect(readDraftHistory(SCOPE, scoped.id)).rejects.toMatchObject({ code: 'integrity' })
    storeRecords('entries').set(token(scoped.id), { key: scoped.id, value: scopedRecord })
    expect(await readDraftHistory(SCOPE, scoped.id)).toBeDefined()
  })

  it('serializes concurrent saves and reads without partial entries', async () => {
    const saves = Array.from({ length: 12 }, (_, index) => {
      const key = randomUUID()
      const document = draftDocument(`concurrent-${index}`, [attachmentRow(key, 1)])
      return { key, index, promise: saveDraftHistory(SCOPE, { reason: 'resolve', document, version: index }, new Map([[key, realFile([index])]])) }
    })
    const concurrentList = listDraftHistory(SCOPE)
    await Promise.all([...saves.map(save => save.promise), concurrentList])
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(10)
    expect(storeRecords('entries').size).toBe(10)
    expect(storeRecords('blobs').size).toBe(10)
    for (const entry of entries) {
      const restored = await readDraftHistory(SCOPE, entry.id)
      expect(restored).toBeDefined()
      const row = decode(entry.document).attachments[0]!
      expect(restored!.copies.get(row.key)?.size).toBe(row.size)
    }
    const texts = new Set(entries.map(entry => decode(entry.document).draft.text))
    expect(texts.size).toBe(10)
  })
})

describe('draft history batch storage', () => {
  type HistoryInput = Omit<DraftHistoryEntry, 'id' | 'createdAt' | 'missingImageCount'>

  function batchEntry(entry: HistoryInput, copies: ReadonlyMap<string, Blob> = new Map()) {
    return { entry, copies }
  }

  it('saves a batch sharing attachments with deduplicated bytes and restores every version in order', async () => {
    const shared = randomUUID()
    const bytes = [1, 2, 3, 4]
    const frozen = draftDocument('frozen', [attachmentRow(shared, bytes.length)])
    const current = draftDocument('current', [attachmentRow(shared, bytes.length)])
    await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: frozen, version: 1, writer: 'writer-a' }, new Map([[shared, realFile(bytes)]])),
      batchEntry({ reason: 'resolve', document: current, version: 2, writer: 'writer-b' }, new Map([[shared, realFile(bytes)]])),
    ])
    const entries = await listDraftHistory(SCOPE)
    expect(entries.map(entry => decode(entry.document).draft.text)).toEqual(['current', 'frozen'])
    expect(entries.every(entry => entry.createdAt === clock)).toBe(true)
    expect(storeRecords('entries').size).toBe(2)
    expect(storeRecords('blobs').size).toBe(1)
    for (const entry of entries) {
      expect(entry.missingImageCount).toBeUndefined()
      const restored = await readDraftHistory(SCOPE, entry.id)
      expect(new Uint8Array(await restored!.copies.get(shared)!.arrayBuffer())).toEqual(new Uint8Array(bytes))
    }
  })

  it('accepts exactly 128 MiB of deduplicated batch attachments and rejects one byte more without writing', async () => {
    const shared = randomUUID()
    const other = randomUUID()
    const extra = randomUUID()
    const half = MAX_BYTES / 2
    const sharedDoc = draftDocument('shared', [attachmentRow(shared, half), attachmentRow(other, half)])
    const repeatedDoc = draftDocument('repeated', [attachmentRow(shared, half)])
    await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: sharedDoc, version: 1 },
        new Map([[shared, sizedBlob(half)], [other, sizedBlob(half)]])),
      batchEntry({ reason: 'resolve', document: repeatedDoc, version: 2 }, new Map([[shared, sizedBlob(half)]])),
    ])
    expect(storeRecords('blobs').size).toBe(2)
    expect(await listDraftHistory(SCOPE)).toHaveLength(2)
    const opened = factory.openCalls
    const overDoc = draftDocument('over', [attachmentRow(shared, half), attachmentRow(other, half), attachmentRow(extra, 1)])
    const failure = await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: overDoc, version: 3 },
        new Map([[shared, sizedBlob(half)], [other, sizedBlob(half)], [extra, sizedBlob(1)]])),
    ]).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DraftHistoryError)
    expect((failure as DraftHistoryError).code).toBe('limit')
    expect(factory.openCalls).toBe(opened)
    expect(storeRecords('entries').size).toBe(2)
    expect(storeRecords('blobs').size).toBe(2)
  })

  it('reuses a stored attachment across new batch snapshots without duplicate bytes', async () => {
    const shared = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('before', [attachmentRow(shared, 4)]), version: 1 },
      new Map([[shared, realFile([1, 2, 3, 4])]]))
    await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: draftDocument('after-one', [attachmentRow(shared, 4)]), version: 2 },
        new Map([[shared, realFile([1, 2, 3, 4])]])),
      batchEntry({ reason: 'resolve', document: draftDocument('after-two', [attachmentRow(shared, 4)]), version: 3 },
        new Map([[shared, realFile([1, 2, 3, 4])]])),
    ])
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(3)
    expect(entries.every(entry => entry.missingImageCount === undefined)).toBe(true)
    expect(storeRecords('entries').size).toBe(3)
    expect(storeRecords('blobs').size).toBe(1)
  })

  it('rejects missing, mismatched and conflicting batch copies before opening the database', async () => {
    const key = randomUUID()
    const otherKey = randomUUID()
    const validDoc = draftDocument('valid', [attachmentRow(otherKey, 2)])
    const targetDoc = draftDocument('target', [attachmentRow(key, 2)])
    const missing = await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: validDoc, version: 1 }, new Map([[otherKey, realFile([1, 2])]])),
      batchEntry({ reason: 'resolve', document: targetDoc, version: 2 }),
    ]).catch((error: unknown) => error)
    expect(missing).toMatchObject({ code: 'incomplete' })
    const mismatched = await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: validDoc, version: 1 }, new Map([[otherKey, realFile([1, 2])]])),
      batchEntry({ reason: 'resolve', document: targetDoc, version: 2 }, new Map([[key, sizedBlob(3)]])),
    ]).catch((error: unknown) => error)
    expect(mismatched).toMatchObject({ code: 'incomplete' })
    const conflict = await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: draftDocument('small', [attachmentRow(key, 3)]), version: 1 },
        new Map([[key, sizedBlob(3)]])),
      batchEntry({ reason: 'resolve', document: draftDocument('large', [attachmentRow(key, 5)]), version: 2 },
        new Map([[key, sizedBlob(5)]])),
    ]).catch((error: unknown) => error)
    expect(conflict).toMatchObject({ code: 'integrity' })
    expect(factory.openCalls).toBe(0)
    expect(factory.databases.has('dsh-draft-history')).toBe(false)
  })

  it('rejects a batch conflicting with a stored attachment size and keeps existing history intact', async () => {
    const key = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('previous', [attachmentRow(key, 3)]), version: 1 },
      new Map([[key, realFile([1, 2, 3])]]))
    const previous = (await listDraftHistory(SCOPE))[0]!
    const freshKey = randomUUID()
    const failure = await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: draftDocument('fresh', [attachmentRow(freshKey, 2)]), version: 2 },
        new Map([[freshKey, sizedBlob(2)]])),
      batchEntry({ reason: 'resolve', document: draftDocument('conflict', [attachmentRow(key, 5)]), version: 3 },
        new Map([[key, sizedBlob(5)]])),
    ]).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DraftHistoryError)
    expect((failure as DraftHistoryError).code).toBe('integrity')
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toEqual(previous)
    expect(storeRecords('entries').size).toBe(1)
    expect(storeRecords('blobs').size).toBe(1)
    expect(storeRecords('blobs').has(token([SCOPE, freshKey]))).toBe(false)
    expect((await readDraftHistory(SCOPE, previous.id))?.copies.get(key)?.size).toBe(3)
  })

  it('rolls back a batch when a write fails midway, keeping previous records and no partial batch', async () => {
    const previousKey = randomUUID()
    await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('previous', [attachmentRow(previousKey, 3)]), version: 1 },
      new Map([[previousKey, realFile([1, 2, 3])]]))
    const firstKey = randomUUID()
    const secondKey = randomUUID()
    factory.putErrorAt = 3
    factory.putErrorValue = new DOMException('Storage full', 'QuotaExceededError')
    const failure = await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: draftDocument('first', [attachmentRow(firstKey, 2)]), version: 2 },
        new Map([[firstKey, realFile([4, 5])]])),
      batchEntry({ reason: 'resolve', document: draftDocument('second', [attachmentRow(secondKey, 2)]), version: 3 },
        new Map([[secondKey, realFile([6, 7])]])),
    ]).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DraftHistoryError)
    expect((failure as DraftHistoryError).code).toBe('transaction')
    factory.putErrorAt = undefined
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(1)
    expect(decode(entries[0]!.document).draft.text).toBe('previous')
    expect(storeRecords('entries').size).toBe(1)
    expect(storeRecords('blobs').size).toBe(1)
    expect(storeRecords('blobs').has(token([SCOPE, firstKey]))).toBe(false)
    expect(storeRecords('blobs').has(token([SCOPE, secondKey]))).toBe(false)
    expect((await readDraftHistory(SCOPE, entries[0]!.id))?.copies.get(previousKey)?.size).toBe(3)
  })

  it('keeps every batch snapshot when count limits must evict older entries with newer timestamps', async () => {
    const oldDocs: string[] = []
    for (let index = 0; index < 10; index++) {
      const key = randomUUID()
      const document = draftDocument(`old-${index}`, [attachmentRow(key, 1)])
      oldDocs.push(document)
      await saveDraftHistory(SCOPE, { reason: 'resolve', document, version: index }, new Map([[key, realFile([index])]]))
      clock += 10
    }
    clock -= 2000
    const batchKeys = [randomUUID(), randomUUID()]
    const batchDocs = batchKeys.map((key, index) => draftDocument(`batch-${index}`, [attachmentRow(key, 2)]))
    await saveDraftHistoryBatch(SCOPE, batchDocs.map((document, index) => batchEntry(
      { reason: 'resolve', document, version: 100 + index },
      new Map([[batchKeys[index]!, realFile([index, index])]]),
    )))
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(10)
    const texts = entries.map(entry => decode(entry.document).draft.text)
    const expected = ['batch-1', 'batch-0', ...oldDocs.slice(2).map(document => decode(document).draft.text)]
    expect(new Set(texts)).toEqual(new Set(expected))
    expect(texts).not.toContain('old-0')
    expect(texts).not.toContain('old-1')
    expect(storeRecords('entries').size).toBe(10)
    expect(storeRecords('blobs').size).toBe(10)
    for (const text of ['batch-0', 'batch-1']) {
      const entry = entries.find(item => decode(item.document).draft.text === text)!
      expect(entry.missingImageCount).toBeUndefined()
      const row = decode(entry.document).attachments[0]!
      expect((await readDraftHistory(SCOPE, entry.id))?.copies.get(row.key)?.size).toBe(2)
    }
  })

  it('evicts old records instead of a protected batch when the remaining byte cap is smaller than old bytes', async () => {
    const oldKey = randomUUID()
    const oldSize = 100 * 1024 * 1024
    await saveDraftHistory(SCOPE, { reason: 'conflict', document: draftDocument('old-heavy', [attachmentRow(oldKey, oldSize)]), version: 1 },
      new Map([[oldKey, sizedBlob(oldSize)]]))
    const oldEntry = (await listDraftHistory(SCOPE))[0]!
    clock -= 2000
    const batchKey = randomUUID()
    const batchSize = 64 * 1024 * 1024
    await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'resolve', document: draftDocument('batch-heavy', [attachmentRow(batchKey, batchSize)]), version: 2 },
        new Map([[batchKey, sizedBlob(batchSize)]])),
    ])
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(1)
    expect(decode(entries[0]!.document).draft.text).toBe('batch-heavy')
    expect(entries[0]!.missingImageCount).toBeUndefined()
    expect(await readDraftHistory(SCOPE, oldEntry.id)).toBeUndefined()
    expect(storeRecords('blobs').has(token([SCOPE, oldKey]))).toBe(false)
    expect(storeRecords('blobs').size).toBe(1)
    expect((await readDraftHistory(SCOPE, entries[0]!.id))?.copies.get(batchKey)?.size).toBe(batchSize)
  })

  it('protects the identifier reused by a consecutive duplicate batch entry against count eviction', async () => {
    const oldKeys: string[] = []
    const oldDocs: string[] = []
    for (let index = 0; index < 10; index++) {
      const key = randomUUID()
      oldKeys.push(key)
      const document = draftDocument(`slot-${index}`, [attachmentRow(key, 1)])
      oldDocs.push(document)
      await saveDraftHistory(SCOPE, { reason: 'resolve', document, version: index }, new Map([[key, realFile([index])]]))
      clock += 1
    }
    const latest = (await listDraftHistory(SCOPE))[0]!
    clock -= 5000
    const incomingKey = randomUUID()
    const incomingDoc = draftDocument('incoming', [attachmentRow(incomingKey, 1)])
    await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'conflict', document: oldDocs[9]!, version: 50, writer: 'writer-new' },
        new Map([[oldKeys[9]!, realFile([9])]])),
      batchEntry({ reason: 'resolve', document: incomingDoc, version: 51, writer: 'writer-new' },
        new Map([[incomingKey, realFile([7])]])),
    ])
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(10)
    const merged = entries.find(entry => entry.id === latest.id)!
    expect(merged).toMatchObject({
      id: latest.id, document: oldDocs[9], reason: 'conflict', version: 50, writer: 'writer-new', createdAt: clock,
    })
    expect(merged.missingImageCount).toBeUndefined()
    const incoming = entries.find(entry => decode(entry.document).draft.text === 'incoming')!
    expect(incoming).toMatchObject({ reason: 'resolve', version: 51, writer: 'writer-new' })
    const expected = ['incoming', ...oldDocs.slice(1).map(document => decode(document).draft.text)]
    expect(new Set(entries.map(entry => decode(entry.document).draft.text))).toEqual(new Set(expected))
    expect(storeRecords('entries').size).toBe(10)
    expect(storeRecords('blobs').size).toBe(10)
  })

  it('merges consecutive duplicate documents inside one batch into a single protected snapshot', async () => {
    const key = randomUUID()
    const document = draftDocument('repeat', [attachmentRow(key, 2)])
    await saveDraftHistoryBatch(SCOPE, [
      batchEntry({ reason: 'conflict', document, version: 1, writer: 'writer-one' }, new Map([[key, realFile([1, 2])]])),
      batchEntry({ reason: 'restore', document, version: 2 }, new Map([[key, realFile([3, 4])]])),
    ])
    const entries = await listDraftHistory(SCOPE)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ document, reason: 'restore', version: 2, writer: 'writer-one' })
    expect(entries[0]!.missingImageCount).toBeUndefined()
    expect(storeRecords('entries').size).toBe(1)
    expect(storeRecords('blobs').size).toBe(1)
    expect((await readDraftHistory(SCOPE, entries[0]!.id))?.copies.get(key)?.size).toBe(2)
  })

  it('resolves an empty batch without opening storage', async () => {
    await saveDraftHistoryBatch(SCOPE, [])
    expect(factory.openCalls).toBe(0)
  })
})

describe('SharedFiles.copies', () => {
  const rpc: DraftRemote = {
    readDraft: () => Promise.reject(new Error('unused')),
    writeDraft: () => Promise.reject(new Error('unused')),
    followDraft: async function* () { /* unused */ },
    draftBlob: () => Promise.reject(new Error('unused')),
  }

  it('captures live original files synchronously and omits rows without one', () => {
    const imageId = brandString<DraftAttachmentId>('attachment-image')
    const file = realFile([9, 8, 7], 'photo.png')
    const image: ComposerAttachment = { kind: 'image', id: imageId, file, previewUrl: 'blob:photo' }
    const registry: AttachmentRegistry = {
      createDrafts: () => [],
      resolveDraftAttachments: ids => ids.flatMap(id => id === imageId ? [image] : []),
      releaseDraftAttachment: () => {},
    }
    const failures: number[] = []
    const files = new SharedFiles(brandString<SessionId>('session-1'), rpc, () => registry, () => { failures.push(1) })
    const rows = files.capture([imageId], [], undefined)
    expect(rows).toHaveLength(1)
    const missingRow = attachmentRow(randomUUID(), 3)
    const copies = files.copies([...rows, missingRow])
    expect(copies.size).toBe(1)
    expect(copies.get(rows[0]!.key)).toBe(file)
    expect(copies.has(missingRow.key)).toBe(false)
    expect(failures).toEqual([])
    files.clear()
    expect(files.copies(rows).size).toBe(0)
  })
})
