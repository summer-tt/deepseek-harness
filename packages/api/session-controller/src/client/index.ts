/** Client Session object layer, Agent scopes, and Remote lifecycle wiring. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionHistoryCacheUsage } from './sessions/manager.ts'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import { typertOwnedValue } from '@deepseek-ai/dsh-typert-protocol'
import { createSessionControlStream } from './transport.ts'
import { ClientSessions } from './sessions/service.ts'
import type { SessionRemotes } from './sessions/remotes.ts'
import type {} from '../remote-events.ts'
import { desktopHistoryBridge } from './sessions/desktop-history.ts'
import type { SessionHistoryCacheBudget } from '../history-cache-budget.ts'

export type { SessionHistoryCacheBudget } from '../history-cache-budget.ts'

export {
  createSessionControlStream,
  SessionEventStream,
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from './transport.ts'
export type {
  ClientSessionPageRequest,
  SessionControlStream,
  SessionControlStreamOptions,
  SessionEventStreamOptions,
  SessionJournalChange,
  SessionRemote,
} from './transport.ts'
export { createScope, scopeOf } from './scope.ts'
export type { AgentContext, AgentScopeHandle } from './scope.ts'
export { SessionCreateError, SessionForkError } from './sessions/service.ts'
export type { SessionBinding, SessionListState, SessionSummary } from './sessions/service.ts'
export type {
  SessionListPhase,
  SessionListSnapshot,
  SessionSearchResultItem,
  SessionProjectionSnapshot,
} from './sessions/manager.ts'
export type { Session } from './sessions/session.ts'
export type {
  ProjectionsBaseline,
  ProjectionValueStore,
  SessionProjectionMap,
  UseProjection,
} from './sessions/projection-store.ts'
export type {
  BeginSubmissionInput,
  ISession,
  PendingSubmissionRetirement,
  ProjectionsFace,
  SessionFace,
  SessionReadingPosition,
  SubmissionHandle,
} from './contract/session.ts'
export type {
  ISessions, SessionReference, SessionRetainInfo, SessionRetainOptions, SessionTarget,
} from './contract/sessions.ts'
export { MutableSessionEventSource } from './contract/events.ts'
export type {
  AssistantLiveChunkEvent,
  SessionAssistantSettlementEntry,
  SessionEventChange,
  SessionEventLike,
  SessionEventLikeEntry,
  SessionEventSource,
  SessionEventWindow,
  SessionLiveEventEntry,
  SessionTransientEventEntry,
} from './contract/events.ts'
export type {
  HistoryAvailability,
  OpenState,
  PendingSubmission,
  PendingSubmissionAttachment,
  PendingSubmissionFileAttachment,
  PendingSubmissionImage,
  PendingSubmissionImageAttachment,
  PendingSubmissionPlacement,
  PromptError,
  SessionSnapshot,
} from './contract/snapshot.ts'

/** Consumer-owned reference labels; extend this map through the package's canonical /client entry. */
export interface SessionReferenceSourceMap {
  /** Temporary Client Controller work, including fork-title preparation. */
  controllerOperation: unknown
  /** A Client Gateway invocation's synchronous Context ownership. */
  gateway: unknown
}

/** Declaration-merge-extensible labels carried by independent Client references. */
export type SessionReferenceSource = Extract<keyof SessionReferenceSourceMap, string>

/**
 * Owner-declared parts of a retained Session beyond its history stream, each counted independently.
 * Owners extend it by augmenting this package's canonical `/client` module specifier; the Controller assigns no meaning to a key.
 */
export interface SessionRetainFacetMap {}

/** Declaration-merge-extensible facet names a reference may retain. */
export type SessionRetainFacet = Extract<keyof SessionRetainFacetMap, string>

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Ask background readers to yield capacity while an authorized foreground follow waits.
     * @param id - Local address of the refused foreground Session.
     * @mode emit
     */
    'session/stream-pressure'(id: import('@deepseek-ai/dsh-session/types').SessionId): void
  }
  interface Context {
    /** Client Session object layer and Agent scope owner. */
    sessions: import('./contract/sessions.ts').ISessions
    /** Inactive history cache policy for this product document. */
    sessionHistoryCache: {
      /** Desktop shares its retained history cache across the profile’s product windows. */
      readonly scope?: 'desktop-app'
      /** Estimated page budget and authorized allocations, without history records. */
      readonly usage: ObservableSnapshot<SessionHistoryCacheUsage>
      /**
       * Apply both limits immediately to inactive entries. Ignore invalid budgets.
       * @param budget - positive whole MiB values whose byte counts are safe integers.
       */
      setBudget(budget: SessionHistoryCacheBudget, revision?: number): void
    }
  }
}

/** Required Remote and Context projection services. */
export const inject = [
  'connection',
  'fileUpload',
  'typert',
  'remote',
  'remoteAccess',
  'remote.commands',
  'remote.session',
  'remote.subagents',
]

/**
 * Install Client Session state and its reconnecting control stream.
 * @param ctx - Client Cordis context.
 */
export function apply(ctx: Context): void {
  const remotes = ctx.remote as unknown as SessionRemotes
  const connection = ctx.get('connection') as ConnectionHandle
  const control = createSessionControlStream(remotes, {
    accept: (frame) => { sessions.handleControlFrame(frame) },
    failed: (error) => { console.error('[session-controller] control stream failed:', error) },
  })
  const desktopHistory = desktopHistoryBridge()
  const sessions = new ClientSessions(ctx, remotes, () => { control.restart() },
    (sessionId, action) => ctx.remoteAccess.source('session', sessionId, action ?? 'session/follow'), desktopHistory, () => { connection.reconnect() },
    counts => connection.reportDiagnostic?.({ event: 'connection.history_recovery', ...counts }),
    report => connection.reportDiagnostic?.({ ...report }))
  ctx.remote.$on('api-session/relay-snapshot', (snapshot) => { sessions.handleRelaySnapshot(snapshot) })
  ctx.remote.$on('api-session/relay-sync-state', (notice) => { sessions.handleRelaySyncState(notice) })
  ctx.remote.$on('api-session/added', (summary) => { sessions.handleSessionAdded(summary) })
  // Relay snapshots own the roster update. Their companion events serve other subscribers even if this window missed a snapshot.
  ctx.remote.$on('api-session/removed', (sessionId, source) => {
    if (source === undefined) sessions.handleSessionRemoved(sessionId)
  })
  ctx.remote.$on('api-session/title-refreshed', (sessionId, hints) => { sessions.handleTitleRefresh(sessionId, hints) })
  ctx.remote.$on('api-session/status', (sessionId, running, source) => {
    if (source === undefined) sessions.handleSessionStatus(sessionId, running)
  })
  ctx.remote.$on('api-session/activity', (sessionId, updatedAt) => {
    sessions.handleSessionActivity(sessionId, updatedAt)
  })
  ctx.remote.$on('api-session/error', (sessionId, message) => {
    sessions.handleSessionError(sessionId, message)
  })

  ctx.remote.$on('api-session/history-owner', (owner) => { sessions.handleHistoryOwner(owner) })
  ctx.remote.$on('api-session/history-route', (route) => { sessions.handleHistoryRoute(route) })
  ctx.remote.$on('api-session/history-unshared', (invalidation) => { sessions.handleHistoryUnshared(invalidation) })
  ctx.remote.$on('api-session/history-rewound', (invalidation) => { sessions.handleHistoryRewound(invalidation) })
  ctx.on('connection/history-authorization-ended', ({ generation }) => { sessions.endHistoryAuthorization(generation, false) })
  ctx.on('connection/authentication-rejected', ({ generation }) => { sessions.endHistoryAuthorization(generation, true) })

  const connected = (): void => {
    const generation = connection.generation.getSnapshot()
    sessions.connectHistory(generation?.id, generation?.host.eventClientId)
    if (generation === undefined) return
    // A ready control baseline may arrive before Cordis delivers connection/reset.
    sessions.handleConnected()
    control.restart()
    control.start()
  }
  ctx.effect(() => connection.generation.subscribe(connected), 'session-controller.client.generation')
  connected()
  ctx.typert.contexts.registerClient('agent', {
    identity: candidate => sessions.sessionOf(candidate)?.sessionId,
    resolve: (sessionId) => {
      const reference = sessions.retainAgentScope(sessionId)
      return typertOwnedValue(reference.binding.ctx, () => { reference.release() })
    },
  })
  ctx.effect(() => async () => { await control.dispose() }, 'session-controller.client.control')
  ctx.provide('sessionHistoryCache', {
    usage: sessions.historyUsage,
    ...(desktopHistory === undefined ? {} : { scope: 'desktop-app' as const }),
    setBudget: (budget: SessionHistoryCacheBudget, revision?: number) => { sessions.setHistoryCacheBudget(budget, revision) },
  })
}
