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
import type {
  DesktopHistoryOpening, DesktopHistoryVersionRange, DesktopHistoryVersionReceipt, HistoryPrefix, SessionEventsPage,
  SessionFollowRequest, SessionHistoryRecord, SessionPageRequest,
} from '../types.ts'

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
  /** Track the delivered cut separately from sources that could move a later message cutoff. */
  opening?: {
    start: number
    earliestSource: number
    messages: number
    maxMessages: number
    minMessages?: number
    minTurns?: number
  }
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
        const opening = previous.opening
        if (opening !== undefined && (event.type === 'user/message' || event.type === 'assistant/message')) {
          for (const seq of event.sourceEventSeqs ?? []) opening.earliestSource = Math.min(opening.earliestSource, seq)
          // Turn boundaries only advance. A source can pull the cut backwards only when
          // a new message lets paginate reach maxMessages before the previous turn boundary.
          opening.messages++
          if (opening.messages >= opening.maxMessages) opening.start = opening.earliestSource
        }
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
   * Resolve an opted-in local request to its live top-level Session.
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
   * Issue or advance a history receipt for the observed Session generation.
   * @param session Live Session captured before acquiring the observation.
   * @param observation Exact cut used to read the page.
   * @param page Response to the current request.
   * @param knownHistoryVersion Prior version held by this caller.
   * @returns The page with a receipt only if its cut belongs to the current live generation.
   */
  async attest(
    session: Session | undefined, observation: SessionObservation, page: SessionEventsPage, knownHistoryVersion?: string,
  ): Promise<SessionEventsPage> {
    if (session === undefined || observation.source !== 'live' || observation.header !== session.header) return page
    const active = () => this.ctx.sessions.get(session.id) === session && session.currentBatchPublication === undefined
    if (!active()) return page
    let current = this.sessions.get(session)
    let firstCut = -1
    if (current === undefined) {
      const events = await observation.data.readEvents(SessionLogOffset(0), SessionLogOffset(observation.cursor + 1))
      if (!active()) return page
      current = this.sessions.get(session)
      if (current === undefined) firstCut = events.findLast(isHistoryRewindMarker)?.seq ?? -1
    }
    const cursor = session.seq - 1
    if ((current?.checkedCursor ?? observation.cursor) !== cursor) return page
    const generation: SessionVersion = current ?? { firstCut, checkedCursor: cursor }
    if (page.cursor < generation.firstCut) return page
    const receipt = generation.receipt
    generation.receipt = receipt === undefined ? { version: randomUUID(), cursor: page.cursor }
      : { version: receipt.version, cursor: Math.max(receipt.cursor, page.cursor) }
    this.sessions.set(session, generation)
    return { ...page, historyVersion: generation.receipt.version, ...prefixOf(generation, knownHistoryVersion) }
  }

  /**
   * Include one overlapping record so the Client can verify the retained browser window.
   * @param request Verified browser follow with resolved pagination settings.
   * @param observation Live cut captured for this opening.
   * @param attest Recheck the Session and grant captured before the observation.
   * @param ordinary Read and attest the complete opening on a miss.
   * @returns One overlapping event and the unseen tail when the held window covers the ordinary page.
   */
  async browserOpening(
    request: SessionFollowRequest & { maxMessages: number }, observation: SessionObservation,
    attest: (observation: SessionObservation, page: SessionEventsPage) => Promise<SessionEventsPage>,
    ordinary: () => Promise<SessionEventsPage>,
  ): Promise<SessionEventsPage & { knownHistoryEndSeq?: number }> {
    const { id } = observation.header
    const live = this.ctx.sessions.get(id)
    if (live === undefined || observation.source !== 'live' || live.header !== observation.header
      || observation.cursor !== live.seq - 1) return ordinary()
    const { historyWindowStart: start, knownHistoryEndSeq: end, knownHistoryVersion, maxMessages, turnWindow } = request
    const previous = this.sessions.get(live)?.opening
    const cursor = observation.cursor
    if (previous !== undefined && previous.maxMessages === maxMessages
      && previous.minMessages === turnWindow?.minMessages && previous.minTurns === turnWindow?.minTurns
      && start !== undefined && start <= previous.start && bounded(end) && end > start + 1 && end <= cursor + 1
      && knownHistoryVersion !== undefined && this.current(id)?.version === knownHistoryVersion) {
      // Live appends can extend the checked journal beyond the last receipt. Attest this exact cut before reading it.
      const page = await attest(observation, { cursor, records: [], hasMore: true })
      if (page.historyVersion === knownHistoryVersion) {
        const range = await this.readRange(id, { startSeq: end - 1, endSeq: cursor + 1 })
        if (range?.records !== undefined && range.version === knownHistoryVersion && range.liveCursor === cursor) {
          // If the unseen messages alone could end the page, let ordinary pagination select the exact cutoff.
          let messages = 0
          for (const { event } of range.records) {
            if (event.seq >= end && (event.type === 'user/message' || event.type === 'assistant/message')) messages++
          }
          if (messages < (turnWindow?.minMessages ?? maxMessages)) {
            const confirmed = await attest(observation, { cursor, records: range.records, hasMore: true })
            if (confirmed.historyVersion === knownHistoryVersion) return { ...confirmed, knownHistoryEndSeq: end }
          }
        }
      }
    }
    const page = await ordinary()
    const generation = this.sessions.get(live)
    const first = page.records[0]?.event.seq
    if (generation !== undefined && page.historyVersion !== undefined && first !== undefined
      && generation.receipt?.version === page.historyVersion && generation.checkedCursor === cursor) {
      // Count all messages conservatively, including any extra records from a range extension.
      let earliestSource = first
      let messages = 0
      for (const { event } of page.records) {
        if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
        messages++
        if (!Array.isArray(event.sourceEventSeqs)) continue
        for (const seq of event.sourceEventSeqs) if (typeof seq === 'number') earliestSource = Math.min(earliestSource, seq)
      }
      generation.opening = {
        start: first, earliestSource, messages, maxMessages,
        ...(turnWindow === undefined ? {} : { minMessages: turnWindow.minMessages, minTurns: turnWindow.minTurns }),
      }
    }
    return page
  }

  /**
   * Compare a prepared opening with the latest live version and cursor.
   * @param id Session that supplied the opening.
   * @param page Opening already attested for the request.
   * @returns Whether the opening still reaches the current live cut.
   */
  isCurrentOpening(id: SessionId, page: SessionEventsPage): boolean {
    const current = this.current(id)
    return current !== undefined && page.historyVersion === current.version && page.cursor === current.liveCursor
  }

  /**
   * Look up a receipt while the live journal is current and outside batch publication.
   * @param id Canonical top-level Session id requested by Desktop Main.
   * @param knownHistoryVersion Prior version retained by Desktop Main.
   * @returns The newest exact cut authorized for the current generation.
   */
  current(id: SessionId, knownHistoryVersion?: string): DesktopHistoryVersionReceipt | undefined {
    const live = this.ctx.sessions.get(id)
    if (live === undefined || live.currentBatchPublication !== undefined) return undefined
    const current = this.sessions.get(live)
    const liveCursor = live.seq - 1
    if (current?.checkedCursor !== liveCursor || current.receipt === undefined) return undefined
    const prefix = prefixOf(current, knownHistoryVersion)
    return { ...current.receipt, liveCursor, ...prefix }
  }

  /**
   * Read a bounded private range and recheck its version after the asynchronous read.
   * @param id Live Session whose attested records the caller needs.
   * @param range Half-open range within the last confirmed cut.
   * @param knownHistoryVersion Prior version retained by the caller.
   * @returns Records within budget, or undefined if the Session or generation changed during the read.
   */
  async readRange(
    id: SessionId, range: DesktopHistoryVersionRange, knownHistoryVersion?: string,
  ): Promise<DesktopHistoryVersionReceipt | undefined> {
    const live = this.ctx.sessions.get(id)
    const receipt = this.current(id, knownHistoryVersion)
    if (live === undefined || receipt === undefined) return undefined
    const { startSeq, endSeq } = range
    if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || startSeq < 0
      || startSeq >= endSeq || endSeq > receipt.cursor + 1 || endSeq - startSeq > MAX_RANGE_RECORDS) return undefined
    const chunk = range.historyChunk
    if (chunk !== undefined && !isChunkRequest(chunk)) return undefined
    const first = chunk === undefined || chunk.offset === 0
    const slice = first ? await live.readEvents(SessionLogOffset(startSeq), SessionLogOffset(endSeq)) : []
    const latest = this.current(id, knownHistoryVersion)
    if (latest?.version !== receipt.version || this.ctx.sessions.get(id) !== live) return undefined
    const response = { ...latest, header: live.header }
    const metadata: SeekReplyMetadata = { ...response, startSeq, endSeq }
    const records = pageRecords(slice)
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
