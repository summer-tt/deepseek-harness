/** Authenticated, bounded browser reporting independent of the WebSocket being diagnosed. */
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { clientEvents, projectRecovery, uuid } from './diagnostic.ts'

/** Best-effort receiver of projected connection events. */
export type DiagnosticSink = (record: Record<string, unknown>) => void

const MAX_BYTES = 16 * 1024
const MAX_RECORDS = 10
const LEVELS = new Set(['info', 'debug', 'warn', 'error'])

/** Accept only opaque UUIDs.
 * @param value - Untrusted correlation field.
 * @returns The UUIDv4 string or undefined for an invalid field.
 */
export function diagnosticId(value: unknown): string | undefined {
  return typeof value === 'string' && uuid.test(value) ? value : undefined
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseRecords(body: unknown): Record<string, unknown>[] | undefined {
  if (!object(body) || !Array.isArray(body.records) || body.records.length < 1 || body.records.length > MAX_RECORDS) return
  const records: Record<string, unknown>[] = []
  for (const entry of body.records as unknown[]) {
    if (!object(entry) || typeof entry.event !== 'string' || !clientEvents.has(entry.event)
      || typeof entry.level !== 'string' || !LEVELS.has(entry.level)) return
    const record: Record<string, unknown> = { event: entry.event, level: entry.level, component: 'renderer' }
    for (const key of ['connectionId', 'previousConnectionId']) {
      if (entry[key] !== undefined) {
        const id = diagnosticId(entry[key])
        if (id === undefined) return
        record[key] = id
      }
    }
    for (const key of ['code', 'attempt', 'attempts', 'generation', 'durationMs', 'delayMs', 'timeoutMs', 'ts']) {
      const value = entry[key]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) record[key] = value
    }
    if (typeof entry.wasClean === 'boolean') record.wasClean = entry.wasClean
    for (const key of ['serverId', 'routeEpoch']) {
      if (entry[key] !== undefined && typeof entry[key] !== 'string') return
      if (typeof entry[key] === 'string') record[key] = entry[key]
    }
    if (typeof entry.available === 'boolean') record.available = entry.available
    if (typeof entry.suspended === 'boolean') record.suspended = entry.suspended
    if (entry.source === 'history-route' || entry.source === 'connect-history') record.source = entry.source
    projectRecovery(entry, record)
    records.push(record)
  }
  return records
}

/** One per-Host budget bounds work even when callers cycle credentials or report malformed batches.
 * @param admit - Checks current browser admission.
 * @param emit - Receives each validated record.
 * @returns The authenticated browser diagnostics endpoint.
 */
export function browserDiagnosticsRoute(admit: (peer: PeerScope) => boolean, emit: DiagnosticSink): WebRoute {
  let tokens = 40
  let last = performance.now()
  return {
    kind: 'exact', path: '/api/connection/diagnostics', auth: 'required',
    async handler(req, res, peer) {
      const finish = (status: number): void => {
        if (!req.complete) res.setHeader('Connection', 'close')
        res.writeHead(status)
        res.end()
      }
      if (peer === undefined || !admit(peer)) { finish(403); return }
      if (req.method !== 'POST') { finish(405); return }
      const now = performance.now()
      tokens = Math.min(40, tokens + (now - last) / 500)
      last = now
      if (tokens < 1) { finish(429); return }
      tokens--
      if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') { finish(415); return }
      if (Number(req.headers['content-length']) > MAX_BYTES) { finish(413); return }
      const chunks: Buffer[] = []
      let size = 0
      let records: Record<string, unknown>[] | undefined
      try {
        for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
          size += chunk.length
          if (size > MAX_BYTES) { finish(413); return }
          chunks.push(chunk)
        }
        records = parseRecords(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        finish(400)
        return
      }
      if (records === undefined) { finish(400); return }
      if (!admit(peer)) { finish(403); return }
      for (const record of records) emit(record)
      finish(204)
    },
  }
}
