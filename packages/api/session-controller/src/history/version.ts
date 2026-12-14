/** Process-local receipts for exact Desktop history reads. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { fitsHistoryJson, pageRecords } from '../history.ts'
import { DESKTOP_WARM_OPENING_BYTES, DESKTOP_WARM_OPENING_RECORDS } from '../history-cache-budget.ts'
import { DESKTOP_HISTORY_SEEK_RECORDS, fitsHistoryReply, type SeekReplyMetadata } from '../history-reply-budget.ts'
import { fitsPrivateSeekWindow } from '../desktop-history-cache.ts'
import { retainedWeightWithin } from '../history-cache-retention.ts'
import { HistoryChunks, isChunkRequest } from './chunks.ts'
import { isHistoryRewindMarker } from '../history-version-marker.ts'
import type { DesktopHistoryOpening, DesktopHistoryVersionRange, DesktopHistoryVersionReceipt, HistoryPrefix, SessionEventsPage, SessionHistoryRecord, SessionPageRequest } from '../types.ts'

// One attested range and one exact seek answer are the same size, so a window Main
// retains and a window the Host re-reads are accepted or refused by the same numbers.
const MAX_RANGE_RECORDS = DESKTOP_HISTORY_SEEK_RECORDS
/** Bound on an accepted history version string received from the wire. */
const MAX_VERSION_LENGTH = 256
/**
 * Read a caller's claimed opening range, ignoring any value that is not a
 * bounded, finite, half-open range under a plausible version string.
 * @param value Wire-supplied `desktopHistoryOpening`, if any.
 * @returns The usable claim, otherwise undefined; an unusable claim is not an error.
 */
export function claimedDesktopOpening(value: unknown): DesktopHistoryOpening | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { historyVersion, startSeq, endSeq } = value as {
    readonly historyVersion?: unknown
    readonly startSeq?: unknown
    readonly endSeq?: unknown
  }
  if (typeof historyVersion !== 'string' || historyVersion.length === 0
    || historyVersion.length > MAX_VERSION_LENGTH) return undefined
  if (!bounded(startSeq) || !bounded(endSeq) || startSeq >= endSeq) return undefined
  if (endSeq - startSeq > DESKTOP_WARM_OPENING_RECORDS) return undefined
  return { historyVersion, startSeq, endSeq }
}

/**
 * Confirm a caller's claim against the opening this request actually computed.
 * A confirmation replaces the opening's records with an empty array, because the
 * caller already holds exactly those bytes; the cursor, further-history flag and
 * everything computed beyond the records stay untouched.
 * @param page Opening page already carrying its local history version, if any.
 * @param claim Caller's claimed range, already read from the request.
 * @returns The confirmation to merge into the snapshot, or undefined to send the ordinary opening.
 */
export function confirmedDesktopOpening(
  page: SessionEventsPage, claim: DesktopHistoryOpening | undefined,
): { readonly records: readonly SessionHistoryRecord[]; readonly desktopHistoryOpening: DesktopHistoryOpening } | undefined {
  const version = page.historyVersion
  if (claim === undefined || version === undefined || claim.historyVersion !== version) return undefined
  const first = page.records[0]?.event.seq
  const last = page.records.at(-1)?.event.seq
  // A claim covers only a dense run ending exactly at this cut; an empty, gapped,
  // clipped or retargeted opening keeps its ordinary records.
  if (first === undefined || last === undefined || last !== page.cursor) return undefined
  if (!page.records.every((record, index) => record.event.seq === first + index)) return undefined
  if (claim.startSeq !== first || claim.endSeq !== last + 1) return undefined
  if (!fitsHistoryJson([[], ...page.records], DESKTOP_WARM_OPENING_BYTES - (page.records.length - 1))) return undefined
  return { records: [], desktopHistoryOpening: { historyVersion: version, startSeq: first, endSeq: last + 1 } }
}

function bounded(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// Keep only UUIDs and exclusive boundaries. An older caller can always request an ordinary page.
const MAX_PREDECESSORS = 32
interface SessionVersion {
  readonly prefixes?: ReadonlyMap<string, number>
  readonly firstCut: number
  checkedCursor: number
  receipt?: Pick<DesktopHistoryVersionReceipt, 'version' | 'cursor'>
}

function prefixOf(generation: SessionVersion, version: string | undefined): HistoryPrefix {
  if (typeof version !== 'string' || version.length > MAX_VERSION_LENGTH) return {}
  const end = generation.prefixes?.get(version)
  return end === undefined ? {} : { previousHistoryVersion: version, unchangedBeforeSeq: end }
}

/** Authorizes cache reuse only within a live Session, with explicit prefix evidence after rewind. */
export class DesktopHistoryVersions {
  private readonly sessions = new WeakMap<Session, SessionVersion>()
  /** Local and relay readers share immutable bytes under the exact same live generation. */
  readonly chunks = new HistoryChunks()

  /**
   * @param ctx Host context carrying the live Session store and append notifications.
   * @param revoked Notifies private consumers when a published version is revoked.
   */
  constructor(private readonly ctx: Context, revoked: (id: SessionId) => void) {
    ctx.on('session/event', (session, event) => {
      const previous = this.sessions.get(session)
      if (isHistoryRewindMarker(event)) {
        const prefixes = new Map<string, number>()
        const op = event.surfaceOp
        if (previous?.checkedCursor === event.seq - 1 && op !== undefined && op !== 'append'
          && op.startSeq >= 0 && op.startSeq <= op.endSeq && op.endSeq < event.seq) {
          const end = op.startSeq
          if (previous.receipt !== undefined) prefixes.set(previous.receipt.version, end)
          for (const [version, before] of previous.prefixes ?? []) {
            if (prefixes.size >= MAX_PREDECESSORS) break
            prefixes.set(version, Math.min(before, end))
          }
        }
        this.sessions.set(session, { firstCut: event.seq, checkedCursor: event.seq, prefixes })
      } else if (previous?.checkedCursor === event.seq - 1) {
        previous.checkedCursor = event.seq
        return
      } else {
        this.sessions.delete(session)
      }
      if (previous?.receipt !== undefined) {
        this.chunks.revoke(previous.receipt.version)
        revoked(session.id)
      }
    })
    ctx.on('session/disposed', (session) => {
      const receipt = this.sessions.get(session)?.receipt
      this.sessions.delete(session)
      if (receipt !== undefined) {
        this.chunks.revoke(receipt.version)
        revoked(session.id)
      }
    })
  }

  /**
   * @param request Exact page or follow request from the authenticated local peer.
   * @returns The Session identity to match across acquisition of the observation.
   */
  candidate(request: SessionPageRequest): Session | undefined {
    if (request.localHistoryVersion !== true || request.address.kind !== 'session'
      || request.historyRouteEpoch !== undefined || request.address.sessionId.startsWith('zr~')) return undefined
    return this.ctx.sessions.get(request.address.sessionId)
  }

  /**
   * Check whether the Host still knows the requested generation.
   * @param session Session whose earlier receipt the relay presented.
   * @param version Previously attested history version.
   * @returns Whether a conditional read may attempt to confirm a surviving prefix.
   */
  hasPredecessor(session: Session | undefined, version: string): boolean {
    return session !== undefined && this.sessions.get(session)?.prefixes?.has(version) === true
  }

  /**
   * @param session Live Session captured before acquiring the observation.
   * @param observation Exact cut used to read the page.
   * @param page Response to the current request.
   * @param knownHistoryVersion Prior version held by this caller.
   * @returns The page with a receipt only if its cut belongs to the current live generation.
   */
  attest(
    session: Session | undefined, observation: SessionObservation, page: SessionEventsPage, knownHistoryVersion?: string,
  ): SessionEventsPage {
    if (session === undefined || observation.source !== 'live' || observation.header !== session.header
      || this.ctx.sessions.get(session.id) !== session || session.currentBatchPublication !== undefined) return page
    const current = this.sessions.get(session)
    const cursor = session.seq - 1
    if ((current?.checkedCursor ?? observation.cursor) !== cursor) return page
    const generation = current ?? { firstCut: observation.events.findLast(isHistoryRewindMarker)?.seq ?? -1, checkedCursor: cursor }
    if (page.cursor < generation.firstCut) return page
    const receipt = generation.receipt
    generation.receipt = receipt === undefined ? { version: randomUUID(), cursor: page.cursor }
      : { version: receipt.version, cursor: Math.max(receipt.cursor, page.cursor) }
    this.sessions.set(session, generation)
    return { ...page, historyVersion: generation.receipt.version, ...prefixOf(generation, knownHistoryVersion) }
  }

  /**
   * @param id Session that supplied the opening.
   * @param page Opening already attested for the request.
   * @returns Whether the opening still reaches the current live cut.
   */
  isCurrentOpening(id: SessionId, page: SessionEventsPage): boolean {
    const current = this.current(id)
    return current !== undefined && page.historyVersion === current.version && page.cursor === current.liveCursor
  }

  /**
   * @param id Canonical top-level Session id requested by Desktop Main.
   * @param range Optional half-open range to read from the same live Session.
   * @param knownHistoryVersion Prior version retained by Desktop Main.
   * @returns The newest exact cut authorized for the current generation and any requested records within budget.
   */
  current(id: SessionId, range?: DesktopHistoryVersionRange, knownHistoryVersion?: string): DesktopHistoryVersionReceipt | undefined {
    const live = this.ctx.sessions.get(id)
    if (live === undefined || live.currentBatchPublication !== undefined) return undefined
    const current = this.sessions.get(live)
    const liveCursor = live.seq - 1
    if (current?.checkedCursor !== liveCursor || current.receipt === undefined) return undefined
    const prefix = prefixOf(current, knownHistoryVersion)
    const receipt = { ...current.receipt, liveCursor, ...prefix }
    if (range === undefined) return receipt
    const { startSeq, endSeq } = range
    if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || startSeq < 0
      || startSeq >= endSeq || endSeq > receipt.cursor + 1 || endSeq - startSeq > MAX_RANGE_RECORDS) return undefined
    const chunk = range.historyChunk
    if (chunk !== undefined && !isChunkRequest(chunk)) return undefined
    const first = chunk === undefined || chunk.offset === 0
    const slice = first ? live.snapshotEvents(SessionLogOffset(startSeq), SessionLogOffset(endSeq)) : []
    const metadata: SeekReplyMetadata = {
      header: live.header, version: receipt.version, cursor: receipt.cursor,
      liveCursor: receipt.liveCursor, startSeq, endSeq, ...prefix,
    }
    const records = pageRecords(slice)
    const response = { ...receipt, header: live.header }
    if (first && fitsHistoryReply(metadata, records)
      && (chunk === undefined || fitsPrivateSeekWindow(live.header, records, startSeq, retainedWeightWithin))) {
      return { ...response, records }
    }
    if (chunk === undefined) return undefined
    const historyChunk = this.chunks.read(chunk, receipt.version, startSeq, endSeq, records,
      { type: 'history-version', requestId: Number.MAX_SAFE_INTEGER, ...response })
    return historyChunk === undefined ? undefined : { ...response, historyChunk }
  }
}
