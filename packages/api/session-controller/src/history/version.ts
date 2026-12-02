/** Process-local receipts for exact Desktop history reads. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { fitsHistoryJson, pageRecords } from '../history.ts'
import { isHistoryRewindMarker } from '../history-version-marker.ts'
import type { DesktopHistoryVersionRange, DesktopHistoryVersionReceipt, SessionEventsPage, SessionPageRequest } from '../types.ts'

const MAX_RANGE_RECORDS = 256
const MAX_RANGE_BYTES = 256 * 1024

interface SessionVersion {
  readonly firstCut: number
  checkedCursor: number
  receipt?: DesktopHistoryVersionReceipt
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
   * @param id Canonical top-level Session id requested by Desktop Main.
   * @param range Optional half-open range to read from the same live Session.
   * @returns The newest exact cut authorized for the current generation and any requested records within budget.
   */
  current(id: SessionId, range?: DesktopHistoryVersionRange): DesktopHistoryVersionReceipt | undefined {
    const live = this.ctx.sessions.get(id)
    if (live === undefined || live.currentBatchPublication !== undefined) return undefined
    const current = this.sessions.get(live)
    const receipt = current?.checkedCursor === live.seq - 1 ? current.receipt : undefined
    if (receipt === undefined || range === undefined) return receipt
    const { startSeq, endSeq } = range
    if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || startSeq < 0
      || startSeq >= endSeq || endSeq > receipt.cursor + 1 || endSeq - startSeq > MAX_RANGE_RECORDS) return undefined
    // This synchronous IPC authorizer reads only the requested bounded slice of the live append-only log.
    const records = pageRecords(live.snapshotEvents(SessionLogOffset(startSeq), SessionLogOffset(endSeq)))
    const response = { ...receipt, header: live.header, records }
    const metadata = { ...receipt, header: live.header, type: 'history-version', requestId: Number.MAX_SAFE_INTEGER, records: [] }
    return fitsHistoryJson([metadata, ...records], MAX_RANGE_BYTES - (records.length - 1)) ? response : undefined
  }
}
