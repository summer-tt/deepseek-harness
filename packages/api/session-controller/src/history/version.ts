/** Process-local receipts for exact Desktop history reads. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { fitsHistoryJson, pageRecords } from '../history.ts'
import { DESKTOP_WARM_OPENING_BYTES, DESKTOP_WARM_OPENING_RECORDS } from '../history-cache-budget.ts'
import { DESKTOP_HISTORY_SEEK_BYTES, DESKTOP_HISTORY_SEEK_RECORDS, exceedsEncodedBudget, fitsHistoryReply } from '../history-reply-budget.ts'
import { isHistoryRewindMarker } from '../history-version-marker.ts'
import type { DesktopHistoryOpening, DesktopHistoryVersionRange, DesktopHistoryVersionReceipt, SessionEventsPage, SessionHistoryRecord, SessionPageRequest } from '../types.ts'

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

interface SessionVersion {
  readonly firstCut: number
  checkedCursor: number
  receipt?: Pick<DesktopHistoryVersionReceipt, 'version' | 'cursor'>
}

/** Authorizes cache reuse only while the same live Session and rewind generation survive. */
export class DesktopHistoryVersions {
  private readonly sessions = new WeakMap<Session, SessionVersion>()

  /**
   * @param ctx Host context carrying the live Session store and append notifications.
   * @param peer Local Desktop browser peer authenticated by the Host.
   * @param revoked Sends revocation to Desktop Main on its private channel.
   */
  constructor(private readonly ctx: Context, readonly peer: PeerScope, revoked: (id: SessionId) => void) {
    ctx.on('session/event', (session, event) => {
      const previous = this.sessions.get(session)
      if (isHistoryRewindMarker(event)) {
        this.sessions.set(session, { firstCut: event.seq, checkedCursor: event.seq })
      } else if (previous?.checkedCursor === event.seq - 1) {
        previous.checkedCursor = event.seq
        return
      } else {
        this.sessions.delete(session)
      }
      if (previous?.receipt !== undefined) revoked(session.id)
    })
    ctx.on('session/disposed', (session) => {
      const hadReceipt = this.sessions.get(session)?.receipt !== undefined
      this.sessions.delete(session)
      if (hadReceipt) revoked(session.id)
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
   * @param session Live Session captured before acquiring the observation.
   * @param observation Exact cut used to read the page.
   * @param page Response to the current request.
   * @returns The page with a receipt only if its cut belongs to the current live generation.
   */
  attest(session: Session | undefined, observation: SessionObservation, page: SessionEventsPage): SessionEventsPage {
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
    return { ...page, historyVersion: generation.receipt.version }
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
   * @returns The newest exact cut authorized for the current generation and any requested records within budget.
   */
  current(id: SessionId, range?: DesktopHistoryVersionRange): DesktopHistoryVersionReceipt | undefined {
    const live = this.ctx.sessions.get(id)
    if (live === undefined || live.currentBatchPublication !== undefined) return undefined
    const current = this.sessions.get(live)
    const liveCursor = live.seq - 1
    const claim = current?.checkedCursor === liveCursor ? current.receipt : undefined
    if (claim === undefined) return undefined
    const receipt = { ...claim, liveCursor }
    if (range === undefined) return receipt
    const { startSeq, endSeq } = range
    if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || startSeq < 0
      || startSeq >= endSeq || endSeq > receipt.cursor + 1 || endSeq - startSeq > MAX_RANGE_RECORDS) return undefined
    // This synchronous IPC authorizer reads only the requested bounded slice of the live append-only log.
    const slice = live.snapshotEvents(SessionLogOffset(startSeq), SessionLogOffset(endSeq))
    // Bound the work before any record is encoded: an element alone is already wider than
    // the remaining allowance, so a refusal costs no serialization.
    if (exceedsEncodedBudget(slice, DESKTOP_HISTORY_SEEK_BYTES)) return undefined
    const records = pageRecords(slice)
    const response = { ...receipt, header: live.header, records }
    // One shared measurement over the widest envelope any seek answer can carry, so this
    // read and the Desktop cache accept exactly the same windows. The envelope is priced
    // from its widest possible shape rather than this instance, so a field added to either
    // reply cannot silently widen the accepted set on one side only.
    return fitsHistoryReply(records) ? response : undefined
  }
}
