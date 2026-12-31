import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeOf } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { InputTriggerService } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type {
  CandidateRequest, ClientSessionContext, InputTriggerCandidate, InputTriggerPick, InputTriggerServiceContract,
  InputTriggerSource, PickOutcome,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'

type RegisterQueryPolicy = InputTriggerServiceContract['registerQueryPolicy']
export type CoreQueryPolicy = NonNullable<Parameters<RegisterQueryPolicy>[1]>
export type PolicyRequest = Parameters<CoreQueryPolicy['resolve']>[0]
export type PolicyDecision = Exclude<ReturnType<CoreQueryPolicy['resolve']>, undefined>
export type PolicyScope = NonNullable<PolicyDecision['referenceScope']>

export function decision(
  referenceScope: PolicyScope,
  overrides: Partial<PolicyDecision> = {},
): PolicyDecision {
  return {
    referenceScope,
    explicitSession: false,
    multiWord: false,
    consumeEmpty: false,
    keepEmpty: false,
    controls: { ariaLabel: 'Scope', options: [], terms: [] },
    ...overrides,
  }
}

export function policyOf(
  resolve: (request: PolicyRequest) => PolicyDecision | undefined,
): { policy: CoreQueryPolicy; requests: PolicyRequest[] } {
  const requests: PolicyRequest[] = []
  return {
    requests,
    policy: {
      resolve(request) {
        requests.push(request)
        return resolve(request)
      },
    },
  }
}

export interface PendingFetch {
  resolve: (items: readonly InputTriggerCandidate[]) => void
  reject: (error: unknown) => void
  query: string
  request: CandidateRequest
  signal: AbortSignal
  session: ClientSessionContext
}

export function deferredSource(
  trigger: '@' | '/',
  name: string,
  overrides: Partial<InputTriggerSource> = {},
) {
  const pending: PendingFetch[] = []
  const source: InputTriggerSource = {
    trigger,
    name,
    candidates: (session, request) => new Promise<readonly InputTriggerCandidate[]>((resolve, reject) => {
      pending.push({ resolve, reject, query: request.query, request, signal: request.signal, session })
    }),
    onPick: () => undefined,
    ...overrides,
  }
  return { source, pending }
}

export function readySource(
  trigger: '@' | '/',
  name: string,
  items: readonly InputTriggerCandidate[],
  onPick?: (pick: InputTriggerPick) => PickOutcome,
) {
  const picks: InputTriggerPick[] = []
  const source: InputTriggerSource = {
    trigger,
    name,
    candidates: () => Promise.resolve(items),
    onPick: (pick) => {
      picks.push(pick)
      return onPick?.(pick)
    },
  }
  return { source, picks }
}

/** Real InputTriggerService bench resolving session scopes to session ids. */
export async function createServiceBench() {
  const root = new Context()
  const bindings = new Map<SessionId, { sessionId: SessionId; session: { sessionId: SessionId }; ctx: Context }>()
  root.provide('sessions', {
    scopeOf: (c: Context) => scopeOf(c),
    sessionOf: (ctx: Context) => [...bindings.values()].find(binding => binding.ctx === ctx)?.session,
    binding: (id: SessionId) => bindings.get(id),
  } as never)
  await root.plugin(InputTriggerService).await()
  const inputTriggers = root.get('inputTriggers') as InputTriggerService
  const mint = (key: string) => {
    const id = key as SessionId
    const scope = createScope(root, id)
    const binding = { sessionId: id, session: { sessionId: id }, ctx: scope.ctx }
    bindings.set(id, binding)
    scope.ctx.effect(() => () => {
      if (bindings.get(id) === binding) bindings.delete(id)
    })
    return { actx: scope.ctx, fiber: scope.fiber }
  }
  return { root, inputTriggers, mint }
}
