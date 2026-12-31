/**
 * Optional description parts for session candidates.
 *
 * @module @deepseek-ai/dsh-client-ui-reference/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionOrigin } from '@deepseek-ai/dsh-session/types'

/** Request for optional description parts on one session candidate. */
export interface CandidateDescriptionRequest {
  /** Session origin when the visible catalog records one. */
  readonly origin?: SessionOrigin
  /** Visible side-chat parent title, omitted when the parent is unavailable. */
  readonly parentTitle?: string
}

/** Optional description parts claimed for one session candidate. */
export interface CandidateDescription {
  /** Short label placed after the Host label and before duplicate hints. */
  readonly label: string
  /** Optional detail placed where the native detail would appear. */
  readonly detail?: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Add optional localized description parts to one session candidate.
     * @param request - session origin and visible side-chat parent title.
     * @mode bail
     */
    'reference/candidate-description'(request: CandidateDescriptionRequest): CandidateDescription | undefined
  }
}

/**
 * Resolve optional description parts for one session candidate.
 * @param ctx - client context that owns the source.
 * @param request - session origin and visible side-chat parent title.
 * @returns the claimed label and detail, or undefined when unclaimed.
 */
export function candidateDescriptionOf(
  ctx: ClientContext,
  request: CandidateDescriptionRequest,
): CandidateDescription | undefined {
  let selected: unknown
  try {
    selected = ctx.bail('reference/candidate-description', request)
  } catch (_error: unknown) {
    ctx.logger.warn('ui-reference: candidate description policy failed; using native description')
    return undefined
  }
  if (typeof selected !== 'object' || selected === null) return undefined
  if (!('label' in selected) || typeof selected.label !== 'string') return undefined
  let detail: string | undefined
  if ('detail' in selected && typeof selected.detail === 'string') detail = selected.detail
  if (detail === undefined) return { label: selected.label }
  return { label: selected.label, detail }
}
