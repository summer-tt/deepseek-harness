/** Single-writer Desktop connection journal, independent of Host and renderer lifetimes. */
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { connectionRecord } from './connection-record.ts'

const ranks = { off: 0, error: 1, warn: 2, info: 3, debug: 4 }
const retentionMs = 7 * 24 * 60 * 60 * 1000
const maxPending = 512
const maxBatchBytes = 64 * 1024
const maxFileBytes = 10 * 1024 * 1024
const logFlags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK

function timestamp(line: string): number {
  try {
    const record = JSON.parse(line) as { ts?: unknown } | null
    return typeof record?.ts === 'string' ? Date.parse(record.ts) : Number.NaN
  } catch { return Number.NaN }
}

interface MainEvent {
  event: 'system.suspend' | 'system.resume' | 'host.started' | 'host.exited' | 'renderer.unresponsive'
    | 'renderer.responsive' | 'renderer.gone' | 'window.created' | 'window.closed' | 'event_loop.lag'
  level: 'info' | 'warn' | 'error'
  pid?: number | undefined
  code?: number | null
  signal?: NodeJS.Signals | null
  reason?: string
  expected?: boolean
  lagMs?: number
  windowId?: number
}

async function inspect(path: string) {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1) throw new HarnessError('Unsafe connection log', 'DESKTOP_CONNECTION_LOG_UNSAFE')
    return stat
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Bounded FIFO with a single writer and at most 50 MiB across active and rotated files. */
export class ConnectionDiagnostics {
  private readonly desktopId = randomUUID()
  private readonly pending: string[] = []
  private readonly threshold: number
  private writing: Promise<void> | undefined
  private nextCleanup = 0
  private retryAfter = 0
  private rendererLimitUntil = 0
  private rendererCount = 0

  constructor(private readonly directory: string, level = process.env.DSH_CONNECTION_LOG_LEVEL) {
    const configured = level?.trim().toLowerCase() ?? 'info'
    this.threshold = Object.hasOwn(ranks, configured) ? ranks[configured as keyof typeof ranks] : ranks.info
  }

  /** Avoid starting lag monitoring when warnings cannot be recorded. */
  get monitorLag(): boolean { return this.threshold >= ranks.warn }

  /** Only called with main-owned lifecycle data. */
  main(record: MainEvent): void {
    this.enqueue({ component: 'main', ...record })
  }

  /** The child process ID is supplied by the spawn owner. */
  host(input: unknown, pid: number | undefined): void {
    if (typeof input === 'object' && input !== null && 'component' in input && input.component === 'renderer') {
      this.renderer(input)
      return
    }
    const record = connectionRecord(input, 'host')
    if (record !== undefined) this.enqueue({ ...record, pid })
  }

  /** Bound renderer traffic separately so it cannot starve Host records. */
  renderer(input: unknown, windowId?: number): void {
    const now = Date.now()
    const record = connectionRecord(input, 'renderer')
    if (record === undefined) return
    if (now >= this.rendererLimitUntil) {
      this.rendererLimitUntil = now + 1000
      this.rendererCount = 0
    }
    if (++this.rendererCount > 64 || this.pending.length >= maxPending / 2) return
    if (windowId !== undefined) this.enqueue({ ...record, windowId })
    else {
      const receivedAt = typeof input === 'object' && input !== null && 'receivedAt' in input ? input.receivedAt : undefined
      this.enqueue({ ...record, receivedAt: typeof receivedAt === 'number' && Number.isSafeInteger(receivedAt) && receivedAt >= 0 ? receivedAt : now })
    }
  }

  private enqueue(record: { level: keyof typeof ranks } & Record<string, unknown>): void {
    // The Host filters before IPC and can enable temporary debug output without restarting Desktop.
    const hostDebug = record.level === 'debug' && this.threshold === ranks.info &&
      ((record.component === 'host' && !!process.env.DSH_CONNECTION_DEBUG_FILE) || record.component === 'zen-remote')
    if ((!hostDebug && ranks[record.level] > this.threshold) || this.pending.length >= maxPending || Date.now() < this.retryAfter) return
    const ts = typeof record.ts === 'number' && Number.isSafeInteger(record.ts) && record.ts >= 0 && record.ts <= 8_640_000_000_000_000
      ? record.ts : Date.now()
    this.pending.push(JSON.stringify({ ...record, ts: new Date(ts).toISOString(), desktopId: this.desktopId }) + '\n')
    this.writing ??= this.flush()
  }

  private async flush(): Promise<void> {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      if (!(await lstat(this.directory)).isDirectory()) throw new HarnessError('Unsafe connection log directory', 'DESKTOP_CONNECTION_LOG_UNSAFE')
      while (this.pending.length !== 0) {
        let batch = ''
        while (this.pending.length !== 0 && batch.length < maxBatchBytes) batch += this.pending.shift() ?? ''
        await this.append(batch)
      }
    } catch {
      // Never retry synchronously or propagate disk failures to the IPC handlers.
      this.pending.length = 0
      this.retryAfter = Date.now() + 30_000
      console.warn('Desktop connection log temporarily unavailable')
    } finally { this.writing = undefined }
  }

  private archive(index: number): string { return join(this.directory, `connection.${String(index)}.jsonl`) }

  // Bound the routine scan to the first record. A file spanning the cutoff needs a single atomic rewrite.
  private async prune(path: string, cutoff: number): Promise<void> {
    const stat = await inspect(path)
    if (stat === undefined) return
    if (stat.mtimeMs < cutoff || stat.size > maxFileBytes) {
      await unlink(path)
      return
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let content: string
    try {
      const opened = await file.stat()
      if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxFileBytes) throw new HarnessError('Unsafe connection log handle', 'DESKTOP_CONNECTION_LOG_UNSAFE')
      const buffer = Buffer.alloc(2048)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      const first = buffer.toString('utf8', 0, bytesRead).split('\n', 1)[0] ?? ''
      if (timestamp(first) >= cutoff) return
      content = await file.readFile('utf8')
    } finally { await file.close() }
    const retained = content.split('\n').filter(line => timestamp(line) >= cutoff)
    if (retained.length === 0) await unlink(path)
    else await writeFileAtomic(path, retained.join('\n') + '\n', { mode: 0o600 })
  }

  private async rotate(current: string): Promise<void> {
    const moves: [string, string][] = []
    for (let index = 1; index <= 4; index++) {
      const path = this.archive(index)
      const stat = await inspect(path)
      if (stat === undefined) continue
      if (index === 4 || stat.size > maxFileBytes) {
        await unlink(path)
        continue
      }
      moves.push([path, this.archive(index + 1)])
    }
    for (const [from, to] of moves.reverse()) await rename(from, to)
    await rename(current, this.archive(1))
  }

  private async append(batch: string): Promise<void> {
    const current = join(this.directory, 'connection.jsonl')
    const now = Date.now()
    if (now >= this.nextCleanup) {
      await this.prune(current, now - retentionMs)
      for (let i = 1; i <= 4; i++) await this.prune(this.archive(i), now - retentionMs)
      this.nextCleanup = now + 60 * 60 * 1000
    }
    const stat = await inspect(current)
    if (stat !== undefined && stat.size + Buffer.byteLength(batch) > maxFileBytes) await this.rotate(current)
    const file = await open(current, logFlags, 0o600)
    try {
      const opened = await file.stat()
      if (!opened.isFile() || opened.nlink !== 1) throw new HarnessError('Unsafe connection log handle', 'DESKTOP_CONNECTION_LOG_UNSAFE')
      if (process.platform !== 'win32' && (opened.mode & 0o077) !== 0) await file.chmod(0o600)
      await file.writeFile(batch)
    } finally { await file.close() }
  }

  /** Never stall shutdown or installer handoff for a blocked filesystem. */
  async drain(): Promise<void> {
    if (this.writing === undefined) return
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([this.writing, new Promise<void>((resolve) => { timer = setTimeout(resolve, 500) })])
    } finally { clearTimeout(timer) }
  }
}
