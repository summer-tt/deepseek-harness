/**
 * Conditional-steer availability and refusal classification for the composer.
 *
 * A remote attachment steer is fenced to its verified prompt route and active
 * turn. This module names the reasons it can be known unavailable so the
 * composer can explain a definite refusal and offer an explicit queue action
 * without silently changing delivery modes.
 */
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { DraftAttachmentId } from '../contract/input.ts'

/** Why a remote conditional steer cannot target the current turn. */
export type SteerUnavailableReason = 'capability' | 'route' | 'turn'

/** Definite refusal context retained for one composer draft. */
export interface SteerRefusal {
  /** Classified refusal reason. */
  readonly reason: SteerUnavailableReason
  /** Verified route identity captured at the refusal, when present. */
  readonly identity?: string
  /** Verified route epoch captured at the refusal, when present. */
  readonly epoch?: string
  /** Target turn captured at the refusal, when present. */
  readonly turn?: SessionSeq
  /** Draft attachments present when the refusal was recorded. */
  readonly attachments: readonly DraftAttachmentId[]
}

/** Last loaded turn boundary, used by the composer's conditional-steer hint. */
export interface SteerTurnState {
  /** Whether the loaded event window ends in an active turn or a turn end. */
  readonly phase: 'active' | 'ended' | 'unknown'
  /** Seq of the active turn start when the phase is active. */
  readonly seq?: SessionSeq
}

/** Turn state before any event boundary is loaded. */
export const UNKNOWN_STEER_TURN: SteerTurnState = { phase: 'unknown' }

/** Inputs that decide whether a remote conditional steer is known unavailable. */
export interface SteerAvailability {
  /** Whether the addressed Session is an ordinary relay target. */
  readonly remote: boolean
  /** Whether the Session reports an active agent turn. */
  readonly running: boolean
  /** Whether the composer belongs to a child Session rather than an ordinary Session. */
  readonly subagent: boolean
  /** Whether the draft holds any attachment. */
  readonly hasAttachments: boolean
  /** Whether a non-legacy shared draft can carry the conditional delivery. */
  readonly sharedAvailable: boolean
  /** Session route identity, absent when the route cannot enforce a target turn. */
  readonly routeIdentity: string | undefined
  /** Currently verified route epoch, absent while the route is unverified. */
  readonly routeEpoch: string | undefined
  /** Last loaded turn boundary for this Session. */
  readonly turn: SteerTurnState
}

/** Availability inputs plus the current ordered draft attachment ids. */
export interface SteerRefusalInputs extends SteerAvailability {
  /** Current ordered draft attachment ids. */
  readonly attachments: readonly DraftAttachmentId[]
}

/** Structural shape of a route captured at a submission gesture. */
export interface CapturedRoute {
  /** Local routes never carry relay fencing fields. */
  readonly remote: boolean
  /** Verified route identity, when the Session exposed one. */
  readonly identity?: string
  /** Verified route epoch, when the Session exposed one. */
  readonly epoch?: string
}

/**
 * Whether a prompt error proves the conditional steer was refused before admission.
 * @param code - failure code returned by the session controller.
 * @returns The classified reason, or undefined for unrelated failures.
 */
export function classifySteerError(code: string): SteerUnavailableReason | undefined {
  switch (code) {
    case 'expected-turn-unsupported': return 'capability'
    case 'prompt-route-mismatch': return 'route'
    case 'session/prompt-turn-unavailable': return 'turn'
    default: return undefined
  }
}

/**
 * Classify a client-side refusal from the captured route and Session snapshot.
 * @param route - route captured at the submission gesture.
 * @param state - current Session snapshot carrying the verified route identity.
 * @returns The classified reason, or undefined when the captured route matches.
 */
export function classifyCapturedRoute(
  route: CapturedRoute | undefined,
  state: Pick<SessionSnapshot, 'promptRouteIdentity'>,
): SteerUnavailableReason | undefined {
  if (route?.remote !== true) return undefined
  if (route.epoch === undefined) {
    return route.identity === undefined && state.promptRouteIdentity === undefined ? 'capability' : 'route'
  }
  if (route.identity !== undefined && state.promptRouteIdentity !== undefined
    && route.identity !== state.promptRouteIdentity) return 'route'
  return undefined
}

/**
 * Whether two ordered attachment lists identify the same draft attachments.
 * @param left - first ordered id list.
 * @param right - second ordered id list.
 * @returns whether both lists contain the same ids in the same order.
 */
export function sameAttachmentIds(left: readonly DraftAttachmentId[], right: readonly DraftAttachmentId[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

/**
 * Why the current Session cannot target a turn for a remote attachment steer.
 * @param input - Session, route and turn facts for the composer.
 * @returns The known unavailable reason, or undefined while steer is possible.
 */
export function knownSteerIssue(input: SteerAvailability): SteerUnavailableReason | undefined {
  if (!input.remote || !input.running || input.subagent || !input.hasAttachments || !input.sharedAvailable) return undefined
  if (input.routeIdentity === undefined) return 'capability'
  if (input.routeEpoch === undefined) return 'route'
  if (input.turn.phase === 'ended') return 'turn'
  return undefined
}

/**
 * The definite refusal still in force for the current draft and Session facts.
 * @param refusal - refusal recorded by the failed conditional steer.
 * @param input - current Session, route, turn and attachment facts.
 * @returns The displayed reason, or undefined after recovery, a new turn, or an attachment change.
 */
export function activeSteerRefusal(
  refusal: SteerRefusal | undefined,
  input: SteerRefusalInputs,
): SteerUnavailableReason | undefined {
  if (refusal === undefined) return undefined
  if (!input.remote || !input.running || input.subagent || !input.hasAttachments || !input.sharedAvailable) return undefined
  if (!sameAttachmentIds(refusal.attachments, input.attachments)) return undefined
  switch (refusal.reason) {
    case 'capability':
      return input.routeIdentity === refusal.identity && input.routeEpoch === refusal.epoch ? 'capability' : undefined
    case 'route':
      // Once the route state differs from the refused one, a recovery or fresh route supersedes it.
      return input.routeIdentity === refusal.identity && input.routeEpoch === refusal.epoch ? 'route' : undefined
    case 'turn':
      // A different active turn makes the old ended-turn refusal stale.
      if (input.turn.phase === 'active' && (refusal.turn === undefined || input.turn.seq !== refusal.turn)) return undefined
      return 'turn'
  }
}
