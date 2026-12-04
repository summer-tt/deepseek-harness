/** Session-specific adapters for Gateway-owned Remote stream lifecycles. */

import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import {
  isRemoteFailure,
  RemoteJournalStream,
  RemoteSnapshotStream,
  RemoteStreamCarrierError,
  type ClientRemote,
  type RemoteJournalChange,
  type RemoteJournalFrame,
} from '@deepseek-ai/dsh-api-gateway/client'
import type {
  DesktopHistoryOpening,
  SessionAddress,
  SessionAssistantStreamBaseline,
  SessionAssistantStreamFrame,
  SessionControlFrame,
  SessionFollowFrame,
  SessionHistoryRecord,
  SessionPage,
  SessionPageRequest,
  SessionProjectionBaseline,
  SessionWireHeader,
} from '../types.ts'
import { DESKTOP_HISTORY_PAGE_SIZE, type DesktopHistorySeekWindow, type DesktopHistoryStagedOpening } from '../desktop-history-cache.ts'
import {
  historyEntries,
  historyRecordFirstSeq,
  historyRecordLastSeq,
} from './sessions/history-records.ts'
import type { HistoryAuthorization } from './sessions/history-cache.ts'
import type { SessionLiveEventEntry } from './contract/events.ts'
import type { SessionRemotes } from './sessions/remotes.ts'
import { assertSessionWireEvent } from './session-wire-event.ts'

export {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from '../types.ts'

/** Pagination fields bound to an already-addressed Session journal. */
export type ClientSessionPageRequest = Omit<SessionPageRequest, 'address' | 'throughSeq' | 'historyRouteEpoch' | 'verifiedHistoryWindow'>

/** Complete generated `ctx.remote.session` namespace. */
export type SessionRemote = ClientRemote['session']

/** Opening metadata carried only by a follow snapshot, never by loadOlder pages. */
interface SessionJournalPage extends SessionPage {
  readonly authority: boolean
  readonly authorization?: HistoryAuthorization
  readonly header?: SessionWireHeader
  readonly historyVersion?: string
  /**
   * Exact half-open range this authoritative opening covered, recorded so Main can
   * offer it as a warm hint to a later open of the same generation.
   */
  readonly acceptedOpening?: DesktopHistoryOpening
  /** These records came from an acknowledged warm body rather than from the Host. */
  readonly staged?: true
  readonly projections?: SessionProjectionBaseline
  readonly assistantStream?: SessionAssistantStreamBaseline
}

/** One complete publication from the Session journal stream. */
export type SessionJournalChange =
  | {
    readonly type: 'replace' | 'prepend'
    readonly page: SessionJournalPage
    readonly entries: readonly SessionLiveEventEntry[]
    readonly hasMore: boolean
  }
  | { readonly type: 'append'; readonly entry: SessionLiveEventEntry }
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }

function toSessionJournalChange(
  change: RemoteJournalChange<
    SessionJournalPage, SessionHistoryRecord, SessionAssistantStreamFrame
  >,
): SessionJournalChange {
  switch (change.type) {
    case 'replace':
    case 'prepend':
      return { ...change, entries: historyEntries(change.entries) }
    case 'append': {
      return {
        type: 'append',
        entry: change.entry as unknown as SessionLiveEventEntry,
      }
    }
    case 'notification':
      return { type: 'assistant-stream', frame: change.notification }
  }
}

type SessionControlBaselineFrame = Extract<SessionControlFrame, { type: 'baseline' }>
type SessionControlDeltaFrame = Exclude<SessionControlFrame, SessionControlBaselineFrame>

/** Gateway-owned control snapshot stream configured for Session frames. */
export type SessionControlStream = RemoteSnapshotStream<
  SessionControlBaselineFrame,
  SessionControlDeltaFrame
>

/** Domain sinks used by the Host-wide Session control stream. */
export interface SessionControlStreamOptions {
  /** Apply a complete baseline or one later update. */
  readonly accept: (frame: SessionControlFrame) => void
  /** Observe a retryable carrier loss before reconnection. */
  readonly carrierFailed?: (error: RemoteStreamCarrierError) => void
  /** Publish a terminal business or protocol failure. */
  readonly failed: (error: unknown) => void
}

/** Domain sinks used by one addressed Session event journal. */
export interface SessionEventStreamOptions {
  /** Resolve the current verified grant and the start of the visible durable window. */
  readonly history?: () => { readonly authorization: HistoryAuthorization; readonly start?: number } | undefined
  /** Local Desktop cache capability, bound to this journal's active ticket. */
  readonly desktopHistory?: {
    readonly read: (request: ClientSessionPageRequest, throughSeq: number, version: string) => Promise<SessionPage | undefined>
    readonly versionLost: (compatibility: boolean) => void
    /** Main's staged opening body this follow may offer as a hint; none keeps the ordinary opening. */
    readonly opening?: () => Promise<DesktopHistoryStagedOpening | undefined>
    /**
     * Read this binding's permission synchronously at the moment of use. The asynchronous
     * Main revocation notice can arrive after the staged body was chosen, so the staged
     * bypass path re-reads permission immediately before it publishes any held record.
     * @returns Whether the ticket, owner, and every addressed resource are still permitted.
     */
    readonly available?: () => boolean
    /**
     * Re-check the chosen opening against Main's current ticket, version, and live cut.
     * The body is never transferred again; only the descriptor crosses.
     * @param opening Descriptor the held body was read for.
     * @returns Whether Main still authorizes publishing that body.
     */
    readonly revalidate?: (opening: DesktopHistoryOpening) => Promise<boolean>
    /**
     * Read one exact target window that is never prepended as an older page.
     * @param startSeq Inclusive first wanted offset.
     * @param endSeq Exclusive last wanted offset.
     * @param version Generation from the accepted opening.
     * @returns The exact requested entries, or a miss the caller must resolve itself.
     */
    readonly seek?: (startSeq: number, endSeq: number, version: string) => Promise<DesktopHistorySeekWindow | undefined>
  }
  /** Apply one complete event-window change. */
  readonly publish: (change: SessionJournalChange) => void
  /**
   * Decide whether an opening may commit, before the stream accepts its generation or moves
   * its cursor. A false answer leaves the stream uncommitted and waiting.
   */
  readonly admitOpening?: (page: SessionJournalPage) => boolean
  /** Observe a retryable carrier loss before reconnection. */
  readonly carrierFailed?: (error: RemoteStreamCarrierError) => void
  /** Publish a terminal stream, page, or protocol failure after opening. */
  readonly failed: (error: unknown) => void
}

/**
 * Create the Host-wide Session control snapshot stream.
 * @param remote - generated Session namespace and Gateway stream factory.
 * @param options - Session state destinations.
 * @returns an unstarted stream owned by the Client Session runtime.
 */
export function createSessionControlStream(
  remote: SessionRemotes,
  options: SessionControlStreamOptions,
): SessionControlStream {
  const stream = remote.$stream<SessionControlFrame>({
    name: 'session control stream',
    open: signal => remote.session.control(signal),
    ended: accepted => accepted
      ? new RemoteStreamCarrierError('session control stream ended without a terminal result')
      : new Error('session control stream ended before its opening snapshot'),
    ...(options.carrierFailed === undefined ? {} : { carrierFailed: options.carrierFailed }),
  })
  return new RemoteSnapshotStream(stream, {
    name: 'session control stream',
    isSnapshot: (frame): frame is SessionControlBaselineFrame => frame.type === 'baseline',
    replace: options.accept,
    update: options.accept,
    failed: options.failed,
  })
}

/** Gateway-owned event journal bound to one ordinary or direct-subagent Session address. */
export class SessionEventStream extends RemoteJournalStream<
  SessionJournalPage,
  SessionHistoryRecord,
  number,
  ClientSessionPageRequest,
  SessionAssistantStreamFrame
> {
  private followAuthorization: HistoryAuthorization | undefined
  private requestedAuthorization: HistoryAuthorization | undefined
  private historyVersion: string | undefined
  /** A rejected warm acknowledgement forbids another hint from this stream. */
  private warmOpeningRefused = false

  /** Read one aligned relay page without changing the ordinary follow or pagination cursor. */
  async readAttestedRelayPage(
    throughSeq: number, beforeSeq: number, signal: AbortSignal,
  ): Promise<(SessionJournalPage & { readonly cursor: number }) | undefined> {
    const authorization = this.sessionOptions.history?.()?.authorization
    if (authorization?.route?.historyPageVersion !== 4 || this.address.kind !== 'session') return undefined
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq <= 0
      || !Number.isSafeInteger(throughSeq) || beforeSeq - 1 > throughSeq) return undefined
    const result = await this.remote.session.page({ address: this.address, throughSeq, beforeSeq,
      remoteHistoryPageVersion: 4, ...verifiedFields(authorization) }, signal)
    signal.throwIfAborted()
    if (this.sessionOptions.history?.()?.authorization !== authorization) return undefined
    if (!result.ok) {
      if (isRemoteFailure(result.error) && ['history-version-unsupported', 'history-version-unavailable'].includes(result.error.code)) return undefined
      throw result.error
    }
    const { records, cursor, hasMore, historyVersion } = result.value
    if (typeof historyVersion !== 'string' || historyVersion.length === 0 || historyVersion.length > 256 || cursor !== throughSeq) return undefined
    const start = Math.floor((beforeSeq - 1) / DESKTOP_HISTORY_PAGE_SIZE) * DESKTOP_HISTORY_PAGE_SIZE
    if (records.length !== beforeSeq - start || hasMore !== (start > 0)) return undefined
    for (const [index, record] of records.entries()) {
      assertSessionWireEvent(record.event)
      if (record.event.seq !== start + index) return undefined
    }
    return { records, cursor, hasMore, historyVersion, authorization, authority: false }
  }

  /** The authority captured at dispatch, including when an opening rejects before its first frame. */
  get requestAuthority(): HistoryAuthorization | undefined { return this.requestedAuthorization }

  /**
   * @param remote - generated Session namespace and Gateway stream factory.
   * @param address - durable ordinary-Session or direct-subagent address.
   * @param options - Session event-window destinations.
   */
  constructor(
    private readonly remote: SessionRemotes,
    private readonly address: SessionAddress,
    private readonly sessionOptions: SessionEventStreamOptions,
  ) {
    super(remote, {
      name: 'session event stream',
      emptyCursor: -1,
      entries: page => page.records,
      hasMore: page => page.hasMore,
      allowRewind: page => page.authority,
      ...(sessionOptions.admitOpening === undefined
        ? {}
        : { admitOpening: (page: SessionJournalPage) => sessionOptions.admitOpening?.(page) === true }),
      first: historyRecordFirstSeq,
      last: historyRecordLastSeq,
      compare: (left, right) => left - right,
      follows: (left, right) => right === left + 1,
      publish: (change) => { sessionOptions.publish(toSessionJournalChange(change)) },
      ...(sessionOptions.carrierFailed === undefined
        ? {}
        : { carrierFailed: sessionOptions.carrierFailed }),
      failed: sessionOptions.failed,
    })
  }

  /** @inheritdoc */
  protected override async * follow(
    request: ClientSessionPageRequest,
    signal: AbortSignal,
  ): AsyncIterable<RemoteJournalFrame<
    SessionHistoryRecord, number, SessionJournalPage, SessionAssistantStreamFrame
  >> {
    let assistantRevision: number | undefined
    const history = this.sessionOptions.history?.()
    const authorization = history?.authorization
    this.requestedAuthorization = authorization
    const localVersion = this.sessionOptions.desktopHistory !== undefined
      && authorization !== undefined && authorization.route === undefined
    // The warm body is only offered beside the exact version it was accepted under, and only
    // until this stream learns the held range is stale for its own generation.
    const staged = localVersion && !this.warmOpeningRefused ? await this.stagedOpening() : undefined
    signal.throwIfAborted()
    for await (const frame of this.remote.session.follow({
      address: this.address,
      activate: true,
      assistantStream: true,
      ...this.repairRequest(request),
      ...verifiedFields(authorization),
      ...(localVersion ? { localHistoryVersion: true } : {}),
      ...(staged === undefined ? {} : { desktopHistoryOpening: openingOf(staged) }),
      ...(history?.start === undefined ? {} : { historyWindowStart: history.start }),
    }, signal)) {
      signal.throwIfAborted()
      if (authorization !== undefined && this.sessionOptions.history?.()?.authorization !== authorization) {
        throw new RemoteStreamCarrierError('session history authorization changed during follow')
      }
      if (frame.type === 'snapshot') {
        // The acknowledgement is wire data, so it is read as unknown instead of being trusted
        // to the declared type. Retiring the hint before every throw bounds the re-follow.
        const acknowledged = staged !== undefined && acknowledges(staged, frame)
        // Permission can drop between choosing the held body and the acknowledgement. This path
        // bypasses the Host's records, so it reads permission synchronously rather than trusting
        // the asynchronous revocation notice to have arrived.
        const permitted = (): boolean => this.sessionOptions.desktopHistory?.available?.() !== false
        // An unsolicited claim names bytes nobody offered, so it cannot be honoured either way.
        const unsolicited = staged === undefined && frame.desktopHistoryOpening !== undefined
        // This stream already gave up its hint and re-followed without one. A second unusable
        // answer proves the Host itself is faulty, so retrying again would loop forever.
        const refused = this.warmOpeningRefused
        const unusable = unsolicited
          || (staged !== undefined && !usableAcknowledgement(staged, frame, acknowledged, authorization))
        if (unusable) {
          this.warmOpeningRefused = true
          throw refused ? warmProtocolFault() : new RemoteStreamCarrierError('session warm opening was not a usable acknowledgement')
        }
        if (acknowledged && !permitted()) {
          this.warmOpeningRefused = true
          throw new RemoteStreamCarrierError('session warm opening lost permission before publication')
        }
        // Main re-checks its own ticket, version, and live cut: the asynchronous revocation
        // notice and the cut read that produced this body can both be stale by now.
        if (acknowledged && staged !== undefined
          && await this.sessionOptions.desktopHistory?.revalidate?.(openingOf(staged)) === false) {
          this.warmOpeningRefused = true
          throw new RemoteStreamCarrierError('session warm opening was refused on revalidation')
        }
        // A stale claim the Host ignored leaves the Host's own opening authoritative.
        if (staged !== undefined && !acknowledged) this.warmOpeningRefused = true
        const records = acknowledged ? staged.entries : frame.records
        if (authorization !== undefined) assertOpening(this.address, frame, records)
        // The body reaches the event source only after the same event-local acceptance the Host's records get.
        for (const record of records) assertSessionWireEvent(record.event)
        if (frame.assistantStream === undefined) {
          throw new RemoteError(
            'gateway/internal',
            'session assistant stream omitted its opted-in opening baseline',
            {},
          )
        }
        // Last check before the held records leave this stream: nothing above this line published.
        if (acknowledged && !permitted()) {
          this.warmOpeningRefused = true
          throw new RemoteStreamCarrierError('session warm opening lost permission before publication')
        }
        assistantRevision = frame.assistantStream.revision
        this.followAuthorization = authorization
        const version = localVersion && 'historyVersion' in frame && typeof frame.historyVersion === 'string'
          ? frame.historyVersion : undefined
        this.historyVersion = version
        // assertOpening established that the published records end exactly at this cursor.
        const openingEnd = frame.cursor + 1
        yield {
          type: 'opened',
          cursor: frame.cursor,
          page: {
            records,
            hasMore: frame.hasMore,
            authority: authorization !== undefined,
            ...(authorization === undefined ? {} : { authorization, header: frame.header }),
            ...(version === undefined ? {} : { historyVersion: version }),
            ...(version === undefined || records[0] === undefined
              ? {} : { acceptedOpening: { historyVersion: version, startSeq: records[0].event.seq, endSeq: openingEnd } }),
            ...(acknowledged ? { staged: true as const } : {}),
            projections: frame.projections,
            assistantStream: frame.assistantStream,
          },
        }
        continue
      }
      if (frame.type === 'assistant-stream') {
        const expected = (assistantRevision ?? 0) + 1
        if (frame.frame.revision !== expected) {
          throw new RemoteStreamCarrierError(
            `session assistant stream skipped revision ${String(expected)}`,
          )
        }
        assistantRevision = frame.frame.revision
        yield { type: 'notification', notification: frame.frame }
        continue
      }
      assertSessionWireEvent(frame.event)
      if (this.historyVersion !== undefined && isHistoryRewindMarker(frame.event)) {
        this.historyVersion = undefined
        this.sessionOptions.desktopHistory?.versionLost(false)
        signal.throwIfAborted()
      }
      yield { type: 'entry', entry: frame }
    }
  }

  /**
   * Withdraw this stream's warm hint and re-follow so the Host's own opening decides.
   * Retiring the hint before the restart is what bounds it: the replacement follow never
   * offers a body again, so a repeated refusal cannot loop.
   */
  retireWarmOpening(): void {
    this.warmOpeningRefused = true
    this.restart()
  }

  /**
   * Read Main's staged opening body for this follow.
   * @returns The held body, or undefined when Main has no current candidate.
   */
  private async stagedOpening(): Promise<DesktopHistoryStagedOpening | undefined> {
    try {
      return await this.sessionOptions.desktopHistory?.opening?.()
    } catch (_error) {
      // A failed cache read is a miss; the Host sends its ordinary opening.
      return undefined
    }
  }

  /** @inheritdoc */
  protected override async readPage(
    request: ClientSessionPageRequest,
    throughSeq: number,
    signal: AbortSignal,
  ): Promise<SessionJournalPage> {
    const authorization = this.followAuthorization
    const version = this.historyVersion
    const current = (): void => {
      signal.throwIfAborted()
      if (authorization !== undefined && this.sessionOptions.history?.()?.authorization !== authorization) {
        throw new RemoteStreamCarrierError('session history authorization changed during page read')
      }
    }
    const end = Math.min(throughSeq + 1, request.beforeSeq ?? throughSeq + 1)
    if (version !== undefined && request.beforeSeq === end) {
      const cached = await this.sessionOptions.desktopHistory?.read(request, throughSeq, version)
      current()
      if (cached !== undefined && version === this.historyVersion) {
        try {
          for (const record of cached.records) assertSessionWireEvent(record.event)
          assertRange(cached.records, cached.hasMore, end)
          return { ...cached, authority: false, historyVersion: version, ...(authorization === undefined ? {} : { authorization }) }
        } catch (_error) { /* Malformed cache data is a miss. */ }
      }
    }
    const localVersion = this.sessionOptions.desktopHistory !== undefined
      && authorization !== undefined && authorization.route === undefined
    const versionFields = localVersion ? { localHistoryVersion: true as const } : {}
    const result = await this.remote.session.page(
      { address: this.address, throughSeq, ...request, ...verifiedFields(authorization), ...versionFields },
      signal,
    )
    current()
    if (!result.ok) throw result.error
    const { cursor, records, hasMore } = result.value
    for (const record of records) assertSessionWireEvent(record.event)
    if (authorization !== undefined) {
      if (cursor !== throughSeq) throw invalidHistory('page cursor differs from the requested log cut')
      assertRange(records, hasMore, end)
    }
    const pageVersion = localVersion && 'historyVersion' in result.value && typeof result.value.historyVersion === 'string'
      ? result.value.historyVersion : undefined
    if (version !== undefined && version !== pageVersion) {
      this.historyVersion = undefined
      this.sessionOptions.desktopHistory?.versionLost(pageVersion === undefined)
      throw new RemoteStreamCarrierError('session history version changed during page read')
    }
    return { records, hasMore, authority: false,
      ...(pageVersion === undefined ? {} : { historyVersion: pageVersion }), ...(authorization === undefined ? {} : { authorization }) }
  }

  /** @inheritdoc */
  protected override repairRequest(
    request: ClientSessionPageRequest,
  ): ClientSessionPageRequest {
    return {
      ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
      ...(request.turnWindow === undefined ? {} : { turnWindow: request.turnWindow }),
    }
  }
}

function verifiedFields(authorization: HistoryAuthorization | undefined): Pick<SessionPageRequest, 'verifiedHistoryWindow' | 'historyRouteEpoch'> {
  if (authorization === undefined) return {}
  const route = authorization.route
  return { verifiedHistoryWindow: true, ...(route === undefined ? {} : { historyRouteEpoch: route.routeEpoch }) }
}

/**
 * @param staged Main's held opening body.
 * @returns The hint range without the body the Host recomputes for itself.
 */
function openingOf(staged: DesktopHistoryStagedOpening): DesktopHistoryOpening {
  return { historyVersion: staged.historyVersion, startSeq: staged.startSeq, endSeq: staged.endSeq }
}

/**
 * @param staged Held body this follow offered.
 * @param frame Opening the Host answered with.
 * @returns Whether the Host confirmed exactly the offered version and range.
 */
function acknowledges(
  staged: DesktopHistoryStagedOpening, frame: Extract<SessionFollowFrame, { type: 'snapshot' }>,
): boolean {
  const ack: unknown = frame.desktopHistoryOpening
  if (typeof ack !== 'object' || ack === null || Array.isArray(ack)) return false
  const { historyVersion, startSeq, endSeq } = ack as Record<string, unknown>
  // The opening's own version and the claimed one must agree; two versions cannot describe one cut.
  return historyVersion === staged.historyVersion && historyVersion === frame.historyVersion
    && startSeq === staged.startSeq && endSeq === staged.endSeq
}

/**
 * Decide whether a held body may replace this opening.
 * An offer the Host did not confirm is only usable when the Host clearly ignored it: its own
 * records are present and it made no claim. Anything else it sent is unusable, so the caller
 * retires the hint and re-follows.
 * @param staged Held body this follow offered.
 * @param frame Opening the Host answered with.
 * @param acknowledged Whether the Host confirmed the exact offered range.
 * @param authorization Grant captured when this follow was dispatched.
 * @returns Whether the Host's answer leaves a publishable opening.
 */
function usableAcknowledgement(
  staged: DesktopHistoryStagedOpening,
  frame: Extract<SessionFollowFrame, { type: 'snapshot' }>,
  acknowledged: boolean,
  authorization: HistoryAuthorization | undefined,
): boolean {
  // A Host that made no claim left the held body unused, whether or not it had records to
  // send: an empty Session legitimately opens with no records at all.
  if (!acknowledged) return frame.desktopHistoryOpening === undefined
  // Confirmed: the body must be dense, end at the reported cut, and match the opening metadata.
  if (frame.records.length > 0) return false
  const { entries, startSeq, endSeq } = staged
  if (endSeq !== frame.cursor + 1 || entries.length !== endSeq - startSeq
    || entries.some((record, index) => record.event.seq !== startSeq + index)) return false
  return authorization === undefined || openingMatches(frame, entries)
}

/**
 * Check the acknowledgement metadata without publishing anything.
 * @param frame Host-supplied opening metadata.
 * @param records Records that would be published in place of the Host's.
 * @returns Whether the address, cut, and record range are all consistent.
 */
function openingMatches(frame: Extract<SessionFollowFrame, { type: 'snapshot' }>, records: readonly SessionHistoryRecord[]): boolean {
  const { header, cursor, projections, hasMore } = frame
  if (!Number.isSafeInteger(cursor) || cursor < -1 || Object.is(cursor, -0)
    || typeof projections !== 'object' || projections === null || projections.asOfSeq !== cursor) return false
  if (typeof header !== 'object' || header === null) return false
  const start = records[0]?.event.seq ?? cursor + 1
  return start === cursor + 1 - records.length && hasMore === start > 0
    && records.every((record, index) => record.event.seq === start + index)
    && (cursor >= 0 || records.length === 0)
}

/**
 * Validate one opening against its address, cut, and effective records.
 * @param address Addressed Session this follow opened.
 * @param frame Host-supplied opening metadata.
 * @param records Records that will be published: the Host's, or an acknowledged warm body.
 */
function assertOpening(
  address: SessionAddress,
  frame: Extract<SessionFollowFrame, { type: 'snapshot' }>,
  records: readonly SessionHistoryRecord[],
): void {
  const { header, cursor, projections, hasMore } = frame
  if (!Number.isSafeInteger(cursor) || cursor < -1 || Object.is(cursor, -0) || projections.asOfSeq !== cursor) {
    throw invalidHistory('opening cursor differs from the projection cut')
  }
  const sameAddress = address.kind === 'session'
    ? header.id === address.sessionId && header.origin !== 'subagent'
    : header.id === address.childSessionId && header.origin === 'subagent'
      && header.parentSession === address.parentSessionId
      && (address.mode === 'unknown' || projections.values.subagent?.mode === address.mode)
  if (!sameAddress) throw invalidHistory('opening header differs from the requested address')
  assertRange(records, hasMore, cursor + 1)
}

function assertRange(records: readonly SessionHistoryRecord[], hasMore: boolean, end: number): void {
  const start = records[0]?.event.seq ?? end
  if (start !== end - records.length || hasMore !== (start > 0)
    || records.some((entry, index) => entry.event.seq !== start + index)
    || (end > 0 && records.length === 0)) {
    throw invalidHistory('records do not cover the declared range')
  }
}

function invalidHistory(message: string): RemoteError<'gateway/internal'> {
  return new RemoteError('gateway/internal', `session history: ${message}`, {})
}

/**
 * Terminal answer for a Host that keeps claiming an opening this stream already withdrew.
 * It is deliberately not a RemoteStreamCarrierError, so the stream stops instead of
 * re-following: the carrier is healthy; the Host's answers contradict themselves.
 * @returns The protocol failure to surface.
 */
function warmProtocolFault(): RemoteError<'gateway/internal'> {
  return invalidHistory('Host acknowledged a warm opening this stream had already withdrawn')
}

function isHistoryRewindMarker(event: SessionHistoryRecord['event']): boolean {
  const { data, surfaceOp } = event
  return event.type === 'user/message' && typeof surfaceOp === 'object' && surfaceOp !== null
    && 'op' in surfaceOp && surfaceOp.op === 'replace' && typeof data === 'object' && data !== null
    && 'source' in data && typeof data.source === 'object' && data.source !== null
    && 'kind' in data.source && data.source.kind === 'dsh-rewind'
}
