/** Structured-clone history window validation shared by Desktop IPC handlers. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import type { HistoryPrefix } from './history-cache-pages.ts'
import {
  DESKTOP_HISTORY_PAGE_SIZE, fitsPrivateSeekWindow,
  retainedWeightWithin, type DesktopHistoryScope, type DesktopHistoryWindow,
} from '@deepseek-ai/dsh-api-session-controller/desktop-history-cache'
import type { SessionHistoryInvalidation, SessionHistoryRecord, SessionWireHeader } from '@deepseek-ai/dsh-api-session-controller/types'

const epoch = z.string().min(1).max(256)
const seq = z.number().int().min(0)
const id = z.string().min(1).max(1024).transform(value => value as SessionHistoryInvalidation['sessionId'])
const serverId = z.string().regex(/^[0-9a-f]{8}$/u)
const scope = z.object({ serverId, cacheEpoch: epoch, cacheRevision: seq }) satisfies z.ZodType<DesktopHistoryScope>

/** Shared fields for renderer requests and private Host replies. */
export const historyFields = { epoch, seq, id, serverId, scope }

const header = z.object({ version: seq, id, createdAt: seq, isSeeded: z.boolean(), cwd: z.string().optional(),
  parentSession: id.optional(), origin: z.literal('subagent').optional(), delegationDepth: seq.optional(), agentPreset: z.string().optional() })
const entry = z.strictObject({ type: z.literal('event'), event: z.strictObject({
  type: z.string().min(1), seq, time: z.number().int(), data: z.unknown().refine(value => value !== undefined),
  ignorable: z.literal(true).optional(), sourceEventSeqs: z.unknown().optional(), surfaceOp: z.unknown().optional(),
}) })
const remotePage = z.object({
  cursor: seq, historyVersion: epoch, hasMore: z.boolean(), header: header.optional(),
  records: z.array(entry).max(DESKTOP_HISTORY_PAGE_SIZE),
})

/**
 * @param records Structurally decoded history records.
 * @param start First expected journal offset.
 * @param end Exclusive end when the request specifies a length.
 * @returns Whether every requested offset has exactly one durable event.
 */
export function isHistoryRange(records: readonly { event: { seq: number; type: string } }[], start: number, end?: number): boolean {
  return (end === undefined || records.length === end - start)
    && records.every(({ event }, index) => event.seq === start + index && event.type !== 'assistant/live-chunk')
}

const prefixProof = z.object({ previousHistoryVersion: epoch, unchangedBeforeSeq: seq })

/**
 * @param value Private local or relay page response.
 * @param cursor Last event the Host attested.
 * @returns A bounded version transition, or no permission to reuse previous offsets.
 */
export function readHistoryPrefix(value: unknown, cursor: number): HistoryPrefix | undefined {
  if (typeof value !== 'object' || value === null || !('previousHistoryVersion' in value)) return undefined
  const proof = prefixProof.safeParse(value)
  return proof.success && proof.data.unchangedBeforeSeq <= cursor + 1 ? proof.data : undefined
}

export function readPrivateRelayPage(value: unknown, throughSeq: number, beforeSeq: number): {
  readonly historyVersion: string
  readonly prefix?: HistoryPrefix
  readonly records: readonly SessionHistoryRecord[]
  readonly header?: SessionWireHeader
} | undefined {
  const parsed = remotePage.safeParse(value)
  if (!parsed.success || parsed.data.cursor !== throughSeq) return undefined
  const { records, historyVersion, hasMore } = parsed.data
  const start = Math.floor((beforeSeq - 1) / DESKTOP_HISTORY_PAGE_SIZE) * DESKTOP_HISTORY_PAGE_SIZE
  if (hasMore !== (start > 0) || !isHistoryRange(records, start, beforeSeq)) return undefined
  const prefix = readHistoryPrefix(value, throughSeq)
  return { historyVersion, records: records as readonly SessionHistoryRecord[], ...(prefix === undefined ? {} : { prefix }),
    ...(parsed.data.header === undefined ? {} : { header: parsed.data.header as SessionWireHeader }) }
}

// Validate each structured-cloned entry independently. The pool selects the suffix under its current byte budget.
const entries = z.custom<z.infer<typeof entry>[]>((value) => {
  if (!Array.isArray(value)) return false
  for (const item of value) if (!entry.safeParse(item).success) return false
  return true
})
const window = z.object({ header, entries,
  hasMore: z.boolean(), historyVersion: epoch.optional() })

/**
 * @param input Legacy renderer suffix payload.
 * @returns A validated contiguous event window, or undefined when omitted.
 */
export function readWindow(input: unknown): DesktopHistoryWindow | undefined {
  if (input === undefined) return undefined
  const value = window.parse(input)
  const start = value.entries[0]?.event.seq ?? 0
  if (value.hasMore !== (start > 0) || !isHistoryRange(value.entries, start)) {
    throw new HarnessError('Invalid Desktop history range', 'DESKTOP_HISTORY_RANGE_INVALID')
  }
  // The product Client validates event-specific payloads before accepting a follow baseline.
  return value as DesktopHistoryWindow
}

/**
 * @param value Exact history range supplied by the private Host child.
 * @param startSeq Inclusive first offset the caller requested.
 * @returns A bounded, structurally validated window, or a cache miss.
 */
export function readPrivateHistoryWindow(value: unknown, startSeq: number): DesktopHistoryWindow | undefined {
  if (typeof value !== 'object' || value === null || !('entries' in value) || !Array.isArray(value.entries)
    || value.entries.length > DESKTOP_HISTORY_PAGE_SIZE) return undefined
  const { header, entries } = value as {
    readonly header: SessionWireHeader
    readonly entries: readonly SessionHistoryRecord[]
  }
  if (!fitsPrivateSeekWindow(header, entries, startSeq, retainedWeightWithin)) return undefined
  const result = window.safeParse(value)
  return result.success ? result.data as DesktopHistoryWindow : undefined
}
