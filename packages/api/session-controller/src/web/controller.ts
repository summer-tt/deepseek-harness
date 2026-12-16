/** Web opening aggregation over one observation and a shared transforming buffer. */

import type { Context } from '@deepseek-ai/cordis'
import { RemoteError, remoteErrorOf, type PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { HistoryController } from '../history/controller.ts'
import { MAX_OPENING_RECORDS, addressId, entryFor, fitsHistoryJson, rejectNotFound } from '../history.ts'
import { EventListener, ListenerBuffer } from '../history/listener.ts'
import { history, projections, resolveHistoryRequest, validateObservationAddress } from '../history/controller.ts'
import { claimedDesktopOpening, confirmedDesktopOpening } from '../history/version.ts'
import type { SessionEventsPage, SessionFollowFrame, SessionFollowRequest } from '../types.ts'

const MAX_EXPANDED_JSON_BYTES = 2 * 1024 * 1024
/** Upper bound on how long a cold opening can wait for a versioned live snapshot. */
export const MAX_HISTORY_OPENING_WAIT_MS = 100

type Opening = Extract<SessionFollowFrame, { type: 'snapshot' }>
type Attester = ReturnType<HistoryController['localHistory']>

/** Combines opening data and consumes transformed listener output from one queue. */
export class WebController {

  /**
   * @param ctx - Host context carrying Session queries and identity projections.
   * @param historyController - passive reading and listener construction.
   * @param promote - background activation requested before an opening snapshot is delivered.
   * @param historyOpeningWaitMs - shared budget for activation and a fresh live observation. Zero skips the wait.
   */
  constructor(
    private readonly ctx: Context,
    private readonly historyController: HistoryController,
    private readonly promote: (observation: SessionObservation) => Promise<void> | void,
    private readonly historyOpeningWaitMs = MAX_HISTORY_OPENING_WAIT_MS,
  ) {}

  /**
   * Open a history snapshot and follow uncovered history and assistant notifications.
   * @param request - Session identity, page budget, assistant output and optional activation (default false).
   * @param signal - cancellation for opening and streaming.
   * @param peer - transport-supplied caller identity.
   * @param relayAuthorized - rechecks the paired Host grant for relay openings.
   * @returns an opening snapshot followed by uncovered queued increments.
   */
  async *follow(request: SessionFollowRequest, signal: AbortSignal, peer?: PeerScope,
    relayAuthorized?: () => boolean): AsyncIterable<SessionFollowFrame> {
    const sessionId = addressId(request.address)
    const spec = resolveHistoryRequest(request)
    const attester = () => relayAuthorized === undefined ? this.historyController.localHistory(request, peer)
      : this.historyController.relayOpening(request, relayAuthorized)
    const initialAttester = attester()
    const start = request.historyWindowStart
    if (start !== undefined && (!Number.isSafeInteger(start) || start < 0 || Object.is(start, -0))) {
      throw new RemoteError('gateway/bad-request', 'historyWindowStart must be a non-negative safe integer', {})
    }
    using queue = new ListenerBuffer<SessionFollowFrame>(this.ctx, signal)
    using listener = new EventListener(this.ctx, sessionId, signal, queue)
    const streams = this.historyController.streamsListener
    using assistantListener = request.assistantStream === true
      ? streams.bind(sessionId, signal, queue)
      : undefined
    const snapshot = async (observation: SessionObservation, attest: Attester): Promise<Opening> => {
      validateObservationAddress(request.address, observation)
      const ordinary = async () => {
        const page = await expandOpeningHistory(observation, await history(observation, spec), start)
        return attest?.(observation, page) ?? page
      }
      const page = attest !== undefined && request.desktopHistoryOpening === undefined
        && spec.beforeSeq === undefined && spec.throughSeq === undefined
        ? await this.historyController.browserOpening(spec, peer, relayAuthorized, observation, attest, ordinary)
        : undefined
      return {
        type: 'snapshot', header: { ...observation.header }, projections: projections(observation),
        ...(page ?? await ordinary()),
      }
    }
    const query = { sessionId, projection: true }
    using initial = await this.historyController.usingObservation(query, signal)
      .catch((error: unknown) => {
        if (remoteErrorOf(error)?.code === 'session/not-found') rejectNotFound(request.address)
        throw error
      })
    let opening = await snapshot(initial, initialAttester)
    signal.throwIfAborted()
    if (request.activate === true && initial.header.origin !== 'subagent' && initial.source === 'prepared') {
      const pending = this.startActivation(initial)
      const verified = () => relayAuthorized?.() ?? this.historyController.verifiedBrowser(request, peer)
      if (pending && opening.hasMore && this.historyOpeningWaitMs > 0 && verified()) {
        // Keep the prepared fallback intact. The live read owns its lease even if the deadline wins.
        const liveOpening = await this.liveOpening(pending, signal, (readSignal) => {
          const attest = attester()
          if (attest === undefined || this.ctx.sessions.get(sessionId) === undefined) return undefined
          return this.historyController.usingObservation(query, readSignal, live =>
            live.source === 'live' && verified() ? snapshot(live, attest) : undefined)
        })
        if (liveOpening?.historyVersion !== undefined && verified()
          && this.historyController.isCurrentHistoryVersion(sessionId, liveOpening.historyVersion)) opening = liveOpening
      }
    }
    // A claim is confirmed only against the version this request itself attested for its own opening.
    const claim = initialAttester === undefined ? undefined : claimedDesktopOpening(request.desktopHistoryOpening)
    signal.throwIfAborted()
    const current = relayAuthorized === undefined ? this.historyController.isCurrentDesktopOpening(request, peer, opening)
      : relayAuthorized() && this.historyController.isCurrentRelayOpening(sessionId, opening)
    const local = claim !== undefined && current ? confirmedDesktopOpening(opening, claim) : undefined
    if (local !== undefined) opening = { ...opening, ...local }
    listener.setCursor(opening.cursor)
    if (assistantListener !== undefined) {
      const { baseline: assistantStream, ordinal } = assistantListener.snapshot()
      opening = { ...opening, assistantStream }
      assistantListener.setOrdinalCut(ordinal)
    }
    initial[Symbol.dispose]()
    yield opening
    yield* queue.items()
  }

  private startActivation(observation: SessionObservation): Promise<void> | void {
    const promotion = observation.retain()
    try {
      return this.promote(promotion)
    } catch (error: unknown) {
      promotion[Symbol.dispose]()
      throw error
    }
  }

  private async liveOpening(
    pending: Promise<void>, signal: AbortSignal, read: (signal: AbortSignal) => Promise<Opening | undefined> | undefined,
  ): Promise<Opening | undefined> {
    using timer = deadline(signal, this.historyOpeningWaitMs, 'session/history-opening-timeout')
    signal.throwIfAborted()
    const stop = Promise.withResolvers<undefined>()
    const cancel = () => { stop.resolve(undefined) }
    timer.signal.addEventListener('abort', cancel, { once: true })
    try {
      await Promise.race([pending, stop.promise])
      if (timer.signal.aborted) return undefined
      return await Promise.race([read(timer.signal), stop.promise])
    } finally {
      timer.signal.removeEventListener('abort', cancel)
    }
  }
}

/** Reuse the default page and its observation when an earlier opening start fits. */
async function expandOpeningHistory(
  observation: SessionObservation,
  page: SessionEventsPage,
  start: number | undefined,
): Promise<SessionEventsPage> {
  const first = page.records[0]?.event.seq
  if (start === undefined || first === undefined || start >= first) return page
  const count = page.cursor - start + 1
  if (count > MAX_OPENING_RECORDS) return page

  const older = (await observation.data.readEvents(SessionLogOffset(start), SessionLogOffset(first))).map(entryFor)
  const records = [...older, ...page.records]
  // Include JSON array delimiters and separators. A rejected expansion keeps the complete default page.
  if (!fitsHistoryJson(records, MAX_EXPANDED_JSON_BYTES - (count + 1))) return page
  return { ...page, records, hasMore: start > 0 }
}
