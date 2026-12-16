/** Independent Session snapshots and passive event subscriptions. */

import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError, remoteErrorOf, type PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { isChunkRequest } from './chunks.ts'
import { DesktopHistoryVersions } from './version.ts'
import { DESKTOP_HISTORY_SEEK_BYTES, DESKTOP_HISTORY_SEEK_RECORDS } from '../history-reply-budget.ts'
import {
  DEFAULT_MAX_MESSAGES, paginate, pageRecords, entryFor, addressId,
  validateHistoryWindow, validateAddress, rejectNotFound, fitsHistoryJson,
} from '../history.ts'
import { EventListener, ProjectionListener } from './listener.ts'
import { SessionAssistantStreamsListener } from './assistant-stream.ts'
import type {
  DesktopHistoryVersionRange, DesktopHistoryVersionReceipt, SessionEventFrame, SessionEventsPage, SessionFollowRequest, SessionPageRequest,
  HistoryChunk, HistoryPrefix, SessionWireHeader,
  SessionObserveEventRequest, SessionProjectionsRequest, SessionProjectionFrame,
  SessionAddress, SessionProjectionBaseline, SessionProjectionValues, SessionProjectionsValue, SessionWaitOutput, SessionHistoryRecord,
} from '../types.ts'


const relayOverhead = Buffer.byteLength(JSON.stringify({ type: 'relay-history-page', requestId: Number.MAX_SAFE_INTEGER, page: null }))
  - 'null'.length + 'zr~00000000~'.length

interface RelayHistoryChunk extends HistoryPrefix {
  readonly header: SessionWireHeader
  readonly cursor: number
  readonly hasMore: boolean
  readonly historyVersion: string
  readonly historyChunk: HistoryChunk
}

/** Session snapshots do not share lifetime with passive subscriptions. */
export class HistoryController {

  /** Reconnect state for this controller's assistant subscriptions. */
  readonly streamsListener: SessionAssistantStreamsListener
  private desktopVersions: DesktopHistoryVersions | undefined
  private desktopPeer: PeerScope | undefined
  private desktopRevoked: ((id: SessionId) => void) | undefined

  private versions(): DesktopHistoryVersions {
    return this.desktopVersions ??= new DesktopHistoryVersions(this.ctx, id => this.desktopRevoked?.(id))
  }

  /**
   * Bind private range reads and revocation notices to the first registered Desktop peer.
   * @param peer Authenticated browser peer of the local Desktop Host.
   * @param revoked Private Desktop recipient of synchronous revocations.
   * @returns The current-version lookup for the private Host control channel.
   */
  registerDesktopHistory(peer: PeerScope, revoked: (id: SessionId) => void):
  (id: SessionId, range?: DesktopHistoryVersionRange, knownHistoryVersion?: string) => Promise<DesktopHistoryVersionReceipt | undefined> {
    this.desktopPeer ??= peer
    this.desktopRevoked ??= revoked
    const versions = this.versions()
    const authorized = () => this.desktopPeer === peer && !peer.signal.aborted
    return async (id, range, known) => {
      if (!authorized()) return undefined
      const result = range === undefined ? versions.current(id, known) : await versions.readRange(id, range, known)
      return authorized() ? result : undefined
    }
  }

  /**
   * Check whether the supplied peer can request a local browser history version.
   * @param request Browser request before acquiring its observation.
   * @param peer Transport-supplied caller identity.
   * @returns Whether a live opening may carry a local browser version.
   */
  verifiedBrowser(request: SessionPageRequest, peer: PeerScope | undefined): boolean {
    return request.browserHistoryVersion === true && request.verifiedHistoryWindow === true
      && request.localHistoryVersion === undefined && peer !== undefined && this.ctx.get('connection')?.isBrowserPeer(peer) === true
      && request.address.kind === 'session' && request.historyRouteEpoch === undefined && !request.address.sessionId.startsWith('zr~')
  }

  /**
   * Capture a live Session and recheck the local grant when the page is ready.
   * @param request Exact history read request.
   * @param peer Transport-supplied caller identity.
   * @returns A callback to attach a receipt after acquiring a matching live observation.
   */
  localHistory(request: SessionPageRequest, peer: PeerScope | undefined):
    ((observation: SessionObservation, page: SessionEventsPage) => Promise<SessionEventsPage>) | undefined {
    const browser = this.verifiedBrowser(request, peer)
    const versions = browser ? this.versions() : this.desktopVersions
    if (versions === undefined || peer === undefined || peer.signal.aborted || (!browser && this.desktopPeer !== peer)) return undefined
    const session = versions.candidate(browser ? { ...request, localHistoryVersion: true } : request)
    if (session === undefined) return undefined
    return async (observation, page) => {
      const proven = await versions.attest(session, observation, page, request.knownHistoryVersion)
      const allowed = browser ? this.verifiedBrowser(request, peer) : this.desktopPeer === peer && !peer.signal.aborted
      return allowed ? proven : page
    }
  }

  /**
   * Reuse verified browser history through the local connection or an authorized relay.
   * @param request Follow request with resolved pagination settings.
   * @param peer Transport-supplied caller identity.
   * @param relayAuthorized Current authorization on a verified relay leg.
   * @param observation Exact opening cut.
   * @param attest Receipt issuer captured before acquiring the observation.
   * @param ordinary Complete opening on a cache miss.
   * @returns A versioned browser opening only while its route is authorized.
   */
  browserOpening(
    request: SessionFollowRequest & { maxMessages: number }, peer: PeerScope | undefined,
    relayAuthorized: (() => boolean) | undefined, observation: SessionObservation,
    attest: (observation: SessionObservation, page: SessionEventsPage) => Promise<SessionEventsPage>,
    ordinary: () => Promise<SessionEventsPage>,
  ): Promise<SessionEventsPage & { knownHistoryEndSeq?: number }> | undefined {
    const verified = relayAuthorized === undefined ? this.verifiedBrowser(request, peer)
      : request.remoteHistoryPageVersion === 4 && relayAuthorized()
    if (!verified || this.desktopVersions === undefined) return undefined
    return this.desktopVersions.browserOpening(request, observation, attest, ordinary)
  }

  /**
   * Recheck the registered Desktop peer and live cursor before omitting opening records.
   * @param request Follow request that acquired the opening observation.
   * @param peer Transport-supplied caller identity.
   * @param page The opening already attested for this request.
   * @returns Whether the live Session still has this exact cut and version.
   */
  isCurrentDesktopOpening(request: SessionPageRequest, peer: PeerScope | undefined, page: SessionEventsPage): boolean {
    const versions = this.desktopVersions
    return versions !== undefined && peer !== undefined && !peer.signal.aborted && this.desktopPeer === peer && request.address.kind === 'session'
      && versions.isCurrentOpening(request.address.sessionId, page)
  }

  /** @param ctx - Host context carrying Session reads and projections. */
  constructor(private readonly ctx: Context) {
    this.streamsListener = new SessionAssistantStreamsListener(this.ctx)
  }

  /**
   * Read a passive page of Session events at an exact cut.
   * @param request - Session identity and optional cut and page window.
   * @param signal - read cancellation.
   * @param peer - transport-supplied caller identity.
   * @returns a page at the supplied cut, or the observed log end when omitted.
   */
  async events(request: SessionPageRequest, signal: AbortSignal, peer?: PeerScope): Promise<SessionEventsPage> {
    const spec = resolveHistoryRequest(request)
    if (request.maxEvents !== undefined && !this.verifiedBrowser(request, peer)) {
      throw new RemoteError('gateway/bad-request', 'maxEvents requires an authenticated browser peer', {})
    }
    const desktop = this.localHistory(request, peer)
    try {
      return await this.usingObservation({ sessionId: addressId(request.address), projection: request.address.kind === 'subagent' }, signal, async (observation) => {
        validateObservationAddress(request.address, observation)
        const page = await history(observation, spec, desktop && this.desktopVersions)
        signal.throwIfAborted()
        return desktop?.(observation, page) ?? page
      })
    } catch (error: unknown) {
      if (remoteErrorOf(error)?.code === 'session/not-found') rejectNotFound(request.address)
      throw error
    }
  }

  /**
   * Read an attested page for a private relay caller, checking its current authorization at both ends.
   * This method is deliberately absent from the public Session contract.
   * @param request Page requested by the paired device.
   * @param signal Cancellation from the relay invoke.
   * @param authorized Relay-owned check of the event leg, sharing and service identity.
   * @returns The page only while the authorization and the attested history version are current.
   */
  async relayEvents(request: SessionPageRequest, signal: AbortSignal, authorized: () => boolean):
  Promise<SessionEventsPage | RelayHistoryChunk | { readonly historyVersion: string; readonly notModified: true } | undefined> {
    signal.throwIfAborted()
    if (!authorized() || request.remoteHistoryPageVersion !== 4 || request.address.kind !== 'session') return undefined
    const { sessionId } = request.address
    if (sessionId.startsWith('zr~')) return undefined
    const versions = this.versions()
    const session = this.ctx.sessions.get(sessionId)
    // The relay consumes the browser's route proof before forwarding the private request.
    const spec = resolveHistoryRequest({ ...request, verifiedHistoryWindow: true })
    const chunk = request.historyChunk
    if (chunk !== undefined && (!isChunkRequest(chunk) || request.browserHistoryVersion === true)) return undefined
    if (request.browserHistoryVersion === true) {
      if (request.ifRemoteHistoryVersion !== undefined || session === undefined) return undefined
      const page = await this.usingObservation({ sessionId, projection: false }, signal, async (observation) => {
        validateObservationAddress(request.address, observation)
        return versions.attest(session, observation, await history(observation, spec, versions), request.knownHistoryVersion)
      })
      signal.throwIfAborted()
      if (!authorized() || page.historyVersion === undefined
        || versions.current(sessionId)?.version !== page.historyVersion) return undefined
      return page
    }
    const version = request.ifRemoteHistoryVersion
    if (version !== undefined) {
      if (typeof version !== 'string' || version.length === 0 || version.length > 256
        || spec.throughSeq === undefined || spec.beforeSeq === undefined || spec.beforeSeq - 1 > spec.throughSeq) return undefined
      const receipt = versions.current(sessionId)
      if (receipt?.version === version) {
        return !chunk?.offset && spec.throughSeq <= receipt.cursor && authorized()
          ? { historyVersion: version, notModified: true } : undefined
      }
      // A conditional miss can return a new page only for a known rewind of this live Session.
      if (!versions.hasPredecessor(session, version)) return undefined
    }
    const page = await this.usingObservation({ sessionId, projection: false }, signal, async (observation) => {
      validateObservationAddress(request.address, observation)
      const cursor = historyCursor(observation, spec.throughSeq)
      if (cursor > observation.cursor) return undefined
      const end = Math.min(cursor + 1, spec.beforeSeq ?? cursor + 1)
      const start = end === 0 ? 0 : Math.floor((end - 1) / DESKTOP_HISTORY_SEEK_RECORDS) * DESKTOP_HISTORY_SEEK_RECORDS
      if (session === undefined || observation.source !== 'live' || observation.header !== session.header) return undefined
      // The observation fixes the cut and the live journal is append-only within its version.
      // Reading directly avoids materializing the entire observation for every aligned page.
      const records = chunk?.offset ? [] : pageRecords(await session.readEvents(SessionLogOffset(start), SessionLogOffset(end)))
      const proven = await versions.attest(
        session, observation, { cursor, records, hasMore: start > 0 }, version ?? request.knownHistoryVersion,
      )
      if (version !== undefined && proven.previousHistoryVersion !== version) return undefined
      return { ...proven, header: observation.header }
    })
    signal.throwIfAborted()
    if (!authorized() || page?.historyVersion === undefined
      || versions.current(sessionId)?.version !== page.historyVersion) return undefined
    // The receiving Host wraps the page for Desktop Main and adds the virtual Session prefix to its header.
    const wireLimit = chunk === undefined ? DESKTOP_HISTORY_SEEK_BYTES : DESKTOP_HISTORY_SEEK_BYTES - relayOverhead
    if (!chunk?.offset && fitsHistoryJson([page], wireLimit)) return page
    if (chunk === undefined) return undefined
    const { records, historyVersion, ...metadata } = page
    const end = Math.min(page.cursor + 1, spec.beforeSeq ?? page.cursor + 1)
    const start = Math.floor((end - 1) / DESKTOP_HISTORY_SEEK_RECORDS) * DESKTOP_HISTORY_SEEK_RECORDS
    const historyChunk = versions.chunks.read(chunk, historyVersion, start, end, records, { ...metadata, historyVersion }, wireLimit)
    return historyChunk === undefined ? undefined : { ...metadata, historyVersion, historyChunk }
  }

  /**
   * Attest a follow opening reached through the private authenticated relay service.
   * @param request Follow request addressed to the owning Host.
   * @param authorized Check that the relay still has access to this Session.
   * @returns A callback that rechecks authorization before issuing a version, or undefined for an ineligible request.
   */
  relayOpening(request: SessionPageRequest, authorized: () => boolean): ReturnType<HistoryController['localHistory']> {
    if (!authorized() || request.address.kind !== 'session' || request.address.sessionId.startsWith('zr~')) return undefined
    const session = this.ctx.sessions.get(request.address.sessionId)
    const versions = this.versions()
    return async (observation, page) => {
      if (!authorized()) return page
      const proven = await versions.attest(session, observation, page, request.knownHistoryVersion)
      return authorized() ? proven : page
    }
  }

  /**
   * Check whether the relay can acknowledge a cached opening without resending its records.
   * @param id Local Session identity on the owning Host.
   * @param page Versioned opening prepared for this relay.
   * @returns Whether the version and cursor still match the live Session.
   */
  isCurrentRelayOpening(id: SessionId, page: SessionEventsPage): boolean {
    return this.desktopVersions?.isCurrentOpening(id, page) === true
  }

  /**
   * Check the attested live generation immediately before sending its response.
   * @param id Local Session identity on the owning Host.
   * @param version History version attached to the response.
   * @returns Whether the live Session still accepts the supplied version.
   */
  isCurrentHistoryVersion(id: SessionId, version: string): boolean {
    return this.desktopVersions?.current(id)?.version === version
  }

  /**
   * Subscribe to Session events without reading or activating the Session.
   * @param request - Session address to subscribe.
   * @param signal - stream cancellation.
   * @returns subscription readiness followed by event frames; readiness does not establish existence.
   */
  async *observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    using listener = new EventListener(this.ctx, addressId(request.address), signal)
    yield { type: 'ready' }
    yield* listener.events()
  }

  /**
   * Read exact projections or migration cache hints without activating the Session.
   * @param request - Session identity whose exact projection baseline is required.
   * @param signal - read cancellation.
   * @returns exact sequenced values, migration cache hints, or null when absent.
   */
  async projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    const { sessionId } = request
    if (sessionId.length === 0) {
      throw new RemoteError('gateway/bad-request', 'sessionId must not be empty', {})
    }
    try {
      signal.throwIfAborted()
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) {
        const snapshot = this.ctx.sessionProjections.getProjections(live)
        // A unit stopped by a failed transition fails the read as its own fold did.
        if ('error' in snapshot) throw snapshot.error
        return { kind: 'sequenced', asOfSeq: snapshot.asOfSeq, values: snapshot.values as SessionProjectionValues }
      } else {
        const stored = await this.ctx.get('sessionPersistence')?.stat(sessionId, { signal })
        signal.throwIfAborted()
        if (stored?.formatStatus === 'migration-required') {
          const cached = this.ctx.sessionProjections.getProjectionsFromCache(stored.header)
          return { kind: 'migration-required', values: { ...cached?.values } as SessionProjectionValues }
        }
        return await this.usingObservation({ sessionId: request.sessionId, projection: true }, signal, observation => ({
          kind: 'sequenced' as const,
          ...projections(observation),
        }))
      }
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') {
        return null
      }
      if (signal.aborted || code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'Session projection read was cancelled', {}, { cause: error })
      }
      if (remoteErrorOf(error) !== undefined) throw error
      throw new RemoteError('gateway/internal', 'Session projection read failed', {}, { cause: error })
    }
  }

  /**
   * Subscribe to projection changes without reading a baseline.
   * @param request - Session identity to subscribe without reading a baseline.
   * @param signal - stream cancellation.
   * @returns readiness followed by one change frame per driven event, listing every key it published.
   */
  async *observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    using listener = new ProjectionListener(this.ctx, request.sessionId, signal)
    yield { type: 'ready' }
    yield* listener.changes()
  }

  /**
   * Read bounded committed assistant messages through a stopping cursor.
   * @param sessionId - Session whose committed assistant messages are requested.
   * @param afterSeq - exclusive lower bound.
   * @param throughSeq - inclusive stopping-state cursor.
   * @param maxMessages - positive assistant record limit.
   * @param signal - caller cancellation, independent of a completed wait deadline.
   * @returns newest-first assistant messages and whether further matching records were omitted.
   */
  async assistantOutput(
    sessionId: SessionId, afterSeq: number, throughSeq: number, maxMessages: number, signal: AbortSignal,
  ): Promise<SessionWaitOutput> {
    return this.usingObservation({ sessionId, projection: false }, signal, (observation) => {
      if (throughSeq > observation.cursor) {
        throw new RemoteError('gateway/internal', 'Session history no longer covers the wait cursor', {})
      }
      const records: SessionHistoryRecord[] = []
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const events = observation.events
      for (let index = throughSeq; index > afterSeq; index--) {
        const event = events[index] as SessionEvent
        if (event.type !== 'assistant/message' || !isAppendSurfaceEvent(event)) continue
        if (records.length === maxMessages) return { records, truncated: true }
        records.push(entryFor(event))
      }
      return { records, truncated: false }
    })
  }

  /**
   * Acquire a read without activating a Session; projections are opt-in.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - omitted to transfer lease ownership to the caller.
   * @returns a lease the caller must dispose.
   */
  usingObservation(
    request: { readonly sessionId: SessionId; readonly projection: boolean }, signal: AbortSignal, callback?: undefined,
  ): Promise<SessionObservation>
  /**
   * Keep the borrowed lease alive until the callback settles, then dispose it.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - synchronous or asynchronous computation; retain a separate lease if it must escape.
   * @returns the callback result; read and callback failures propagate.
   */
  usingObservation<T>(
    request: { readonly sessionId: SessionId; readonly projection: boolean }, signal: AbortSignal,
    callback: (observation: SessionObservation) => T,
  ): Promise<Awaited<T>>
  async usingObservation<T>(
    { sessionId, projection }: { readonly sessionId: SessionId; readonly projection: boolean }, signal: AbortSignal,
    callback?: (observation: SessionObservation) => T,
  ): Promise<SessionObservation | Awaited<T>> {
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, { signal, projectionMode: projection ? 'all' : 'none' })
    } catch (error: unknown) {
      const code = (error as { readonly code?: unknown } | null | undefined)?.code
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
      }
      if (code === 'SESSION_QUERY_ABORTED') {
        // Keep the query's own message: cancellation detail was visible before this mapping.
        throw new RemoteError('gateway/cancelled',
          error instanceof Error ? error.message : 'Session read was cancelled', {}, { cause: error })
      }
      throw error
    }
    try {
      signal.throwIfAborted()
    } catch (error: unknown) {
      observation[Symbol.dispose]()
      throw error
    }
    if (callback === undefined) return observation
    using ownedObservation = observation
    return await callback(ownedObservation)
  }
}

/**
 * Validate an Address against the exact read used by a Controller.
 * @param address - caller-supplied Session address.
 * @param observation - borrowed read; subagent addresses require projections.
 */
export function validateObservationAddress(address: SessionAddress, observation: SessionObservation): void {
  if (observation.header.cwd === undefined) rejectNotFound(address)
  validateAddress(address, observation.header, observation.inheritedEventCount, observation.projections)
}

function historyCursor(observation: SessionObservation, throughSeq: number | undefined) {
  if (throughSeq === undefined) return observation.cursor
  return throughSeq === -1 ? -1 : SessionSeq(throughSeq)
}

/**
 * Convert a borrowed observation to one page without acquiring or retaining it.
 * @param observation - exact read cut owned by the caller.
 * @param request - validated page window and optional inclusive cut.
 * @param versions - current live ranges available without materializing the entire observation.
 * @returns a chronological page at the requested cut.
 */
export async function history(
  observation: SessionObservation, request: Omit<SessionPageRequest, 'address'> & { readonly maxMessages: number },
  versions?: DesktopHistoryVersions,
): Promise<SessionEventsPage> {
  const cursor = historyCursor(observation, request.throughSeq)
  if (cursor > observation.cursor) {
    throw new RemoteError('gateway/bad-request', `session history cut ${String(cursor)} exceeds ${String(observation.cursor)}`, {})
  }
  if (request.maxEvents !== undefined && request.beforeSeq !== undefined) {
    const end = request.beforeSeq
    const start = Math.max(0, end - request.maxEvents)
    const range = observation.source === 'live' ? await versions?.readRange(observation.header.id, { startSeq: start, endSeq: end }) : undefined
    const records = range?.header === observation.header ? range.records : undefined
    return {
      cursor, hasMore: start > 0,
      records: records ?? pageRecords(await observation.data.readEvents(SessionLogOffset(start), SessionLogOffset(end))),
    }
  }
  const page = paginate(
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    observation.events,
    request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq),
    request.maxMessages,
    cursor,
    request.turnWindow,
  )
  return { cursor, records: pageRecords(page.events), hasMore: page.hasMore }
}

/**
 * Convert the projection baseline without acquiring or retaining its observation.
 * @param observation - projected read cut owned by the caller.
 * @returns the exact baseline; missing projection support fails explicitly.
 */
export function projections(observation: SessionObservation): SessionProjectionBaseline {
  const snapshot = observation.projections
  if (snapshot === undefined) throw new RemoteError('session/projections-unavailable', 'Session projections are unavailable', {})
  return { asOfSeq: snapshot.asOfSeq, values: snapshot.values as SessionProjectionValues }
}

/**
 * Validate and resolve the history page window.
 * @param request - external history window.
 * @returns the validated request with an explicit message budget.
 */
export function resolveHistoryRequest(request: SessionPageRequest): SessionPageRequest & { readonly maxMessages: number } {
  if (request.throughSeq !== undefined
    && (!Number.isSafeInteger(request.throughSeq) || request.throughSeq < -1 || Object.is(request.throughSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'throughSeq must be an integer greater than or equal to -1', {})
  }
  if (request.beforeSeq !== undefined
    && (!Number.isSafeInteger(request.beforeSeq) || request.beforeSeq < 0 || Object.is(request.beforeSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'beforeSeq must be a non-negative safe integer', {})
  }
  if (request.maxEvents !== undefined && (!Number.isSafeInteger(request.maxEvents)
    || request.maxEvents <= 0 || request.maxEvents > DESKTOP_HISTORY_SEEK_RECORDS || request.turnWindow !== undefined
    || request.browserHistoryVersion !== true || request.verifiedHistoryWindow !== true || request.address.kind !== 'session'
    || request.throughSeq === undefined || request.beforeSeq === undefined || request.beforeSeq > request.throughSeq + 1)) {
    throw new RemoteError('gateway/bad-request', 'maxEvents requires a bounded, verified browser history page', {})
  }
  validateHistoryWindow(request)
  return { ...request, maxMessages: request.maxMessages ?? DEFAULT_MAX_MESSAGES }
}
