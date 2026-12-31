/**
 * Types shared by optional reference-search policies.
 *
 * @module @deepseek-ai/dsh-util-text-search
 */

import type {} from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Extend reference search with optional synchronous matching and ranking.
     * @param request - source kind, query, stable owner, and cache capacity.
     * @mode bail
     */
    'reference/search-policy'(request: ReferenceSearchPolicyRequest): ReferenceSearchPolicy | undefined
  }
}

/**
 * Source kinds that may accept an optional synchronous search policy.
 * `draft-title` scores one complete draft label without path splitting.
 */
export type ReferenceSearchKind = 'workspace' | 'directory' | 'external' | 'session' | 'draft-title'

/** One synchronous policy request for a reference search query. */
export interface ReferenceSearchPolicyRequest {
  /** Source kind that owns visibility, exclusions, and limits. */
  readonly kind: ReferenceSearchKind
  /** Query text; directory browsing passes its trailing segment. */
  readonly query: string
  /** Stable empty object owned by one index or directory for policy-local cache isolation. */
  readonly owner: object
  /** Maximum cache entries the policy may retain for this owner. */
  readonly limit: number
}

/** Optional extra file score; undefined means no enhanced match. */
export interface FileSearchPolicy {
  /**
   * Score one visible workspace-relative path or directory entry name.
   * @param name - path for workspace search, trailing segment for directory browsing.
   * @returns an extra score, or undefined for no enhanced hit.
   */
  score(name: string): number | undefined
}

/** Session fields offered to a search policy after eligibility checks. */
export interface SessionSearchFields {
  /** Real title eligible for spelling search; absent when the row has only a fallback label. */
  readonly title?: string
  /** Literal display text for title ranking; may be a fallback label when title is absent. */
  readonly rankText?: string
  /** Display names matched as substrings or fuzzy subsequences. */
  readonly fuzzy: readonly (string | undefined)[]
  /** Ids and paths matched only as contiguous substrings. */
  readonly substring: readonly (string | undefined)[]
}

/** One session match result; undefined from match excludes the candidate. */
export interface SessionSearchMatch {
  /** Whether the match is weaker than direct matches. */
  readonly skipped: boolean
  /** Title relevance rank, lower first. */
  readonly rank: number
  /** Total matching score, lower values rank later; omitted means zero. */
  readonly score?: number
}

/** Optional session matching and ranking; undefined from match excludes the candidate. */
export interface SessionSearchPolicy {
  /**
   * Match one eligible session candidate.
   * @param fields - real title plus fuzzy and substring fields.
   * @returns match ranking, or undefined to exclude the candidate.
   */
  match(fields: SessionSearchFields): SessionSearchMatch | undefined
}

/** One session candidate matched by a search policy. */
export interface SessionSearchHit<T> {
  /** Candidate in the caller's input order. */
  readonly item: T
  /** Whether the match is weaker than direct matches. */
  readonly skipped: boolean
  /** Title relevance rank, lower first. */
  readonly rank: number
  /** Matching score, higher first; omitted policy scores normalize to zero. */
  readonly score: number
}

/** Policy returned by a `reference/search-policy` listener. */
export type ReferenceSearchPolicy = FileSearchPolicy | SessionSearchPolicy

/**
 * Synchronous resolver receiving one policy request and returning a policy when claimed.
 * @param request - source kind, query, stable owner, and cache capacity.
 * @returns a file or session policy, or undefined when unclaimed.
 */
export type ReferenceSearchPolicyResolver = (
  request: ReferenceSearchPolicyRequest,
) => ReferenceSearchPolicy | undefined

/**
 * Convert policy matches for an ordered session candidate list.
 * @param items - eligible candidates in display order.
 * @param policy - selected session search policy.
 * @param fields - extracts policy fields for one candidate.
 * @returns matched candidates in input order with omitted scores normalized to zero.
 */
export function matchSessionCandidates<T>(
  items: readonly T[],
  policy: SessionSearchPolicy,
  fields: (item: T) => SessionSearchFields,
): SessionSearchHit<T>[] {
  const matches: SessionSearchHit<T>[] = []
  for (const item of items) {
    const match = policy.match(fields(item))
    if (match === undefined) continue
    matches.push({
      item,
      skipped: match.skipped,
      rank: match.rank,
      score: match.score ?? 0,
    })
  }
  return matches
}

/**
 * Test whether a claimed policy provides file scoring.
 * @param policy - policy returned by a search-policy listener.
 * @returns true when the policy has a callable score method.
 */
export function isFileSearchPolicy(policy: ReferenceSearchPolicy | undefined): policy is FileSearchPolicy {
  return typeof policy === 'object' && 'score' in policy && typeof policy.score === 'function'
}

/**
 * Test whether a claimed policy provides session matching.
 * @param policy - policy returned by a search-policy listener.
 * @returns true when the policy has a callable match method.
 */
export function isSessionSearchPolicy(policy: ReferenceSearchPolicy | undefined): policy is SessionSearchPolicy {
  return typeof policy === 'object' && 'match' in policy && typeof policy.match === 'function'
}
