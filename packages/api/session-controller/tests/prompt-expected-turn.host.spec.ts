/** Exact-turn steering through the Session Remote and the real AgentLoop. */
import { Context } from '@deepseek-ai/cordis'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { PeerId, PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'
import { createSessionTestController } from './test-remote.ts'

async function setup() {
  const ctx = new Context()
  const releases: (() => void)[] = []
  onTestFinished(async () => {
    for (const release of releases) release()
    await ctx.fiber.dispose()
  })
  await ctx.plugin(TypertRegistry)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter(Array.from({ length: 3 }, () => textResponse('done')))
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], adapter))
  await createSessionTestController(ctx, { defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }), cwd: '/workspace' })
  await ctx.plugin(TypertGateway)
  const agent = await ctx.agentLoop.create(SessionId('expected-turn'), { provider: 'mock', model: 'mock' })
  const owner: PeerScope = {
    id: 'expected-turn-peer' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'answer',
    signal: new AbortController().signal, dispose: () => Promise.resolve(),
  }
  const prompt = (request: SessionPromptRequest) => ctx.typertGateway.invoke({
    peer: owner, namespace: 'session', method: 'prompt', args: { request },
  })
  const request = (id: string, extra: Partial<SessionPromptRequest> = {}): SessionPromptRequest => ({
    sessionId: agent.id, requestId: id as SessionRequestId, mode: 'queue', content: [{ type: 'text', text: id }], ...extra,
  })
  const barrier = () => {
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const unblock = () => { release.resolve(undefined) }
    releases.push(unblock)
    return {
      entered: entered.promise,
      enter: () => { entered.resolve(undefined) },
      released: release.promise,
      release: unblock,
    }
  }
  const holdTurn = (number: number) => {
    const hold = barrier()
    ctx.on('agent/pre-step', async ({ turn, step }, next) => {
      if (turn === number && step === 1) {
        hold.enter()
        await hold.released
      }
      return next()
    })
    return hold
  }
  const holdPrompt = () => {
    const hold = barrier()
    const admit = ctx.attachments.admitPromptContent.bind(ctx.attachments)
    vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementationOnce(async (content) => {
      hold.enter()
      await hold.released
      return admit(content)
    })
    return hold
  }
  const currentTurn = () => {
    const startSeq = ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq
    if (startSeq === null) throw new Error('no open turn')
    return { startSeq }
  }
  return { ctx, agent, adapter, prompt, request, holdTurn, holdPrompt, currentTurn }
}

function insertions(session: Session) {
  return session.snapshotEvents().flatMap(event => event.type === 'agent/inbox/spliced'
    ? event.data.inserted.map(message => [event.data.target, message.source])
    : [])
}

it('rejects an unstripped relay route epoch on the Host before admission', async () => {
  const { agent, prompt, request } = await setup()
  await expect(prompt(request('relay-only', { expectedRouteEpoch: 'route-epoch' }))).rejects.toMatchObject({ code: 'gateway/bad-request' })
  expect(insertions(agent.session)).toEqual([])
})

it('confirms queue draft delivery only after flush and probes its receipt without sending again', async () => {
  const { ctx, agent, prompt, request } = await setup()
  const send = request('queue-draft', { queueEditDelivery: 'send' })
  const check = request('queue-draft', { queueEditDelivery: 'check', content: [{ type: 'text', text: '' }] })
  const flush = vi.spyOn(ctx.sessions, 'flush').mockResolvedValueOnce(false).mockResolvedValue(true)
  await expect(prompt(check)).rejects.toMatchObject({ code: 'session/prompt-receipt-not-found' })
  await expect(prompt(send)).rejects.toMatchObject({ code: 'session/prompt-persistence-uncertain' })
  await expect(prompt(check)).resolves.toEqual({ accepted: true })
  await expect(prompt(send)).resolves.toEqual({ accepted: true })
  await expect(prompt({ ...send, mode: 'steer' })).rejects.toMatchObject({ code: 'gateway/bad-request' })
  await agent.whenIdle()
  expect(flush).toHaveBeenCalledTimes(3)
  expect(insertions(agent.session)).toEqual([['next-turn', { kind: 'user', rpcId: 'queue-draft' }]])
})

it('inserts steering into the exact open turn and acknowledges its retry after the turn closes', async () => {
  const { agent, adapter, prompt, request, holdTurn, currentTurn } = await setup()
  const original = holdTurn(1)
  await expect(prompt(request('original'))).resolves.toEqual({ accepted: true })
  await original.entered
  const steer = request('steering', { mode: 'steer', expectedTurn: currentTurn() })
  await expect(prompt(steer)).resolves.toEqual({ accepted: true })
  original.release()
  await agent.whenIdle()
  await expect(prompt(steer)).resolves.toEqual({ accepted: true })
  await expect(prompt({ ...steer, requestId: 'stale' as SessionRequestId })).rejects.toMatchObject({
    code: 'session/prompt-turn-unavailable', details: { sessionId: agent.id, ...steer.expectedTurn },
  })
  expect(insertions(agent.session)).toEqual([
    ['next-turn', { kind: 'user', rpcId: 'original' }],
    ['next-step', { kind: 'user', rpcId: 'steering' }],
  ])
  expect(adapter.requests).toHaveLength(2)
  expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
})

it('rejects a stale turn after attachment preparation even while a successor turn is running', async () => {
  const { agent, prompt, request, holdTurn, holdPrompt, currentTurn } = await setup()
  const original = holdTurn(1)
  const successor = holdTurn(2)
  await prompt(request('original'))
  await original.entered
  const expectedTurn = currentTurn()
  const admission = holdPrompt()
  const prompting = prompt(request('stale', { mode: 'steer', expectedTurn }))
  const rejected = expect(prompting).rejects.toMatchObject({
    code: 'session/prompt-turn-unavailable', details: { sessionId: agent.id, ...expectedTurn },
  })
  await admission.entered
  await prompt(request('successor'))
  original.release()
  await successor.entered
  expect(currentTurn().startSeq).not.toBe(expectedTurn.startSeq)
  admission.release()
  await rejected
  expect(insertions(agent.session)).toEqual([
    ['next-turn', { kind: 'user', rpcId: 'original' }],
    ['next-turn', { kind: 'user', rpcId: 'successor' }],
  ])
  expect(agent.inbox.nextStep).toEqual([])
  successor.release()
  await agent.whenIdle()
})

it('rejects the original turn after cancellation while its durable boundary remains open', async () => {
  const { agent, prompt, request, holdTurn, currentTurn } = await setup()
  const original = holdTurn(1)
  await prompt(request('original'))
  await original.entered
  const expectedTurn = currentTurn()
  agent.cancel({ kind: 'user' }, { keepInbox: true })
  expect(agent.status).toBe('running')
  expect(currentTurn()).toEqual(expectedTurn)
  await expect(prompt(request('cancelled', { mode: 'steer', expectedTurn }))).rejects.toMatchObject({
    code: 'session/prompt-turn-unavailable', details: { sessionId: agent.id, ...expectedTurn },
  })
  expect(insertions(agent.session)).toEqual([['next-turn', { kind: 'user', rpcId: 'original' }]])
  original.release()
  await agent.whenIdle()
})

it('recovers concurrent acceptance after attachment preparation and turn cancellation', async () => {
  const { agent, prompt, request, holdTurn, holdPrompt, currentTurn } = await setup()
  const original = holdTurn(1)
  await prompt(request('original'))
  await original.entered
  const steer = request('steering', { mode: 'steer', expectedTurn: currentTurn() })
  const admission = holdPrompt()
  const first = prompt(steer)
  await admission.entered
  await expect(prompt(steer)).resolves.toEqual({ accepted: true })
  agent.cancel({ kind: 'user' })
  original.release()
  await agent.whenIdle()
  admission.release()
  await expect(first).resolves.toEqual({ accepted: true })
  expect(insertions(agent.session)).toEqual([
    ['next-turn', { kind: 'user', rpcId: 'original' }],
    ['next-step', { kind: 'user', rpcId: 'steering' }],
  ])
})

it('rejects invalid opt-ins and retains the original steer behavior when the field is omitted', async () => {
  const { agent, adapter, prompt, request } = await setup()
  const expectedTurn = { startSeq: SessionSeq(0) }
  await expect(prompt(request('invalid-queue', { expectedTurn }))).rejects.toMatchObject({ code: 'gateway/bad-request' })
  await expect(prompt(request('invalid-empty', { mode: 'steer', content: [], expectedTurn }))).rejects.toMatchObject({ code: 'gateway/bad-request' })
  await expect(prompt(request('invalid-seq', { mode: 'steer', expectedTurn: { startSeq: -1 as SessionSeq } })))
    .rejects.toMatchObject({ code: 'gateway/bad-request' })
  expect(insertions(agent.session)).toEqual([])
  await expect(prompt(request('ordinary-steer', { mode: 'steer' }))).resolves.toEqual({ accepted: true })
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(1)
  expect(insertions(agent.session)).toEqual([['next-step', { kind: 'user', rpcId: 'ordinary-steer' }]])
})
