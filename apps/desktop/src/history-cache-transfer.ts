/** Pull-driven Desktop reads. A caller can have at most one unfinished IPC reply per transfer. */
import { Buffer } from 'node:buffer'
import {
  DESKTOP_HISTORY_CHUNK_UNITS, DESKTOP_HISTORY_IPC_BYTES, retainedWeightWithin,
  type DesktopHistoryReadChunk, type DesktopHistorySeekWindow, type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'

/** All blocks name the full logical range. Only successful completion authorizes assembly. */
export type HistoryBlocks<W extends Window> = AsyncGenerator<W, true | undefined>
type Window = DesktopHistoryWindow | Omit<DesktopHistorySeekWindow, 'header'>
type Chunk = Pick<DesktopHistoryReadChunk, 'data' | 'done'>
type Reader = AsyncGenerator<Window | Chunk, void>
type Transfer = {
  client: object
  ticket: number
  reader: Reader
  controller: AbortController
  index: number
  pulling: boolean
  timeout?: NodeJS.Timeout
}

/** Collect an internal request. IPC readers use the generator directly so an untrusted range cannot preallocate its response. */
export async function collectWindows<W extends Window>(blocks: HistoryBlocks<W>): Promise<W | undefined> {
  const first = await blocks.next()
  if (first.done) return undefined
  const entries = [...first.value.entries]
  for (;;) {
    const next = await blocks.next()
    if (next.done) return next.value ? { ...first.value, entries } : undefined
    entries.push(...next.value.entries)
  }
}

async function* single(window: Promise<Window | undefined>): HistoryBlocks<Window> {
  const result = await window
  if (!result) return undefined
  yield result
  return true
}

/** One JSON line for metadata and one per event. A large event may span multiple IPC fragments. */
async function* replies(blocks: HistoryBlocks<Window>, current: () => boolean): Reader {
  const first = await blocks.next()
  if (first.done || !current()) return
  const { entries: initial, ...metadata } = first.value
  const entries: DesktopHistoryWindow['entries'][number][] = []
  const overhead = retainedWeightWithin({ ...metadata, entries }, DESKTOP_HISTORY_IPC_BYTES)
  let remaining = overhead === undefined ? -1 : DESKTOP_HISTORY_IPC_BYTES - overhead
  let data = ''
  function* encode(value: unknown): Generator<Chunk> {
    const line = JSON.stringify(value) + '\n'
    for (let offset = 0; offset < line.length;) {
      const end = Math.min(line.length, offset + DESKTOP_HISTORY_CHUNK_UNITS - data.length)
      data += line.slice(offset, end)
      offset = end
      if (data.length === DESKTOP_HISTORY_CHUNK_UNITS) {
        yield { data, done: false }
        data = ''
      }
    }
  }
  let split = false
  function* begin(): Generator<Chunk> {
    yield* encode(metadata)
    for (const entry of entries) yield* encode(entry)
    entries.length = 0
  }
  let batch = initial
  for (;;) {
    for (const entry of batch) {
      if (!split) {
        const weight = retainedWeightWithin(entry, remaining - 8)
        if (weight !== undefined) {
          remaining -= weight + 8
          entries.push(entry)
          continue
        }
        split = true
        yield* begin()
      }
      yield* encode(entry)
    }
    if (!current()) return
    const next = await blocks.next()
    if (!current()) return
    if (next.done) {
      if (!next.value) return
      break
    }
    batch = next.value.entries
  }
  if (!split) {
    const inline = { ...metadata, entries }
    if (remaining >= DESKTOP_HISTORY_IPC_BYTES * 2 / 3 || Buffer.byteLength(JSON.stringify(inline)) <= DESKTOP_HISTORY_IPC_BYTES) {
      yield inline
      return
    }
    yield* begin()
  }
  yield* encode(null)
  yield { data, done: true }
}

/** Active IPC reads belong to a live document and ticket, even while awaiting a private Host response. */
export class DesktopHistoryTransfers {
  private serial = 0
  private readonly reads = new Map<number, Transfer>()

  constructor(private readonly admitted: (client: object, ticket: number) => boolean) {}

  start(client: object, ticket: number, read: (signal: AbortSignal) => Promise<Window | undefined> | HistoryBlocks<Window>) {
    if (!this.admitted(client, ticket) || this.reads.size >= 16) return undefined
    let count = 0
    for (const item of this.reads.values()) if (item.client === client && ++count >= 4) return undefined
    const id = ++this.serial
    const controller = new AbortController()
    const source = read(controller.signal)
    const reader = replies('next' in source ? source : single(source), () => this.reads.has(id) && this.admitted(client, ticket))
    this.reads.set(id, { client, ticket, index: 0, reader, controller, pulling: false })
    return this.pull(client, ticket, id, 0)
  }

  async pull(client: object, ticket: number, id: number, index: number): Promise<Window | DesktopHistoryReadChunk | undefined> {
    const item = this.reads.get(id)
    if (!item || item.client !== client || item.ticket !== ticket || item.pulling || item.index !== index) return undefined
    item.pulling = true
    let keep = false
    try {
      if (!this.admitted(client, ticket)) return undefined
      const next = await item.reader.next()
      if (next.done || this.reads.get(id) !== item || !this.admitted(client, ticket)) return undefined
      if ('entries' in next.value) return next.value
      keep = !next.value.done
      return { transferId: id, index: item.index++, ...next.value }
    } finally {
      item.pulling = false
      clearTimeout(item.timeout)
      if (keep) {
        // Bound abandoned partial responses even when a document never explicitly cancels.
        item.timeout = setTimeout(() => { this.cancel(client, ticket, id) }, 30_000).unref()
      } else this.cancel(client, ticket, id)
    }
  }

  cancel(client: object, ticket: number, id: number): void {
    const item = this.reads.get(id)
    if (item?.client !== client || item.ticket !== ticket) return
    clearTimeout(item.timeout)
    this.reads.delete(id)
    item.controller.abort()
    void item.reader.return(undefined)
  }

  drop(ticket: number): void {
    for (const [id, item] of this.reads) if (item.ticket === ticket) this.cancel(item.client, ticket, id)
  }

  clear(): void {
    for (const [id, item] of this.reads) this.cancel(item.client, item.ticket, id)
  }
}
