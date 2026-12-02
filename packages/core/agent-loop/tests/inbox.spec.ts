import { unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, onTestFinished } from 'vitest'
import { inboxProjectionDefinition, ReactLoopInbox } from '../src/inbox.ts'

function unsupportedInbox(): Agent['inbox'] {
  const rejectMutation = (): never => {
    throw new Error('this test Agent does not support Inbox mutations')
  }
  return {
    nextTurn: [], nextStep: [], clear: rejectMutation, append: rejectMutation,
    prepend: rejectMutation, replace: rejectMutation, remove: rejectMutation, splice: rejectMutation,
  }
}

function stubAgent(rawId: string, overrides: Partial<Agent> = {}): Agent {
  const id = SessionId(rawId)
  const session = overrides.session ?? Session.create(id)
  const ctx = overrides.ctx ?? new Context()
  return {
    id,
    options: {},
    session,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx,
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
    ...overrides,
  }
}

async function inboxAgent(rawId: string): Promise<{
  ctx: Context
  session: Session
  agent: Agent
  inbox: ReactLoopInbox
}> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
  const session = ctx.sessions.create(SessionId(rawId))
  const agent = stubAgent(rawId, { ctx, session })
  const inbox = new ReactLoopInbox(() => projection.stateOf(session), session, agentEvents(ctx, agent))
  Object.assign(agent, { inbox })
  return { ctx, session, agent, inbox }
}

async function reconstructPersistedInbox(
  rawId: string,
  populate: (session: Session) => void,
): Promise<Error> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId(rawId))
  populate(session)
  await ctx.plugin(SessionProjectionRegistry)
  const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
  const agent = stubAgent(rawId, { ctx, session })
  const inbox = new ReactLoopInbox(() => projection.stateOf(session), session, agentEvents(ctx, agent))
  try {
    void inbox.nextTurn
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('persisted inbox reconstruction unexpectedly succeeded')
}

describe('ReactLoopInbox', () => {
  it('retains inbox reads after the shared registration is released', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
    const session = ctx.sessions.create(SessionId('inbox-projection'))
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'pending' }],
      source: { kind: 'user' },
    })
    session.append('agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [pending],
    })
    const agent = stubAgent('inbox-projection', { ctx, session })
    const dispatch = agentEvents(ctx, agent)
    const first = new ReactLoopInbox(() => projection.stateOf(session), session, dispatch)
    const second = new ReactLoopInbox(() => projection.stateOf(session), session, dispatch)

    expect(first.nextTurn).toEqual([pending])
    expect(second.nextTurn).toEqual([pending])
    expect(ctx.sessionProjections.snapshot(session).values.inbox).toEqual({
      'next-turn': [pending],
      'next-step': [],
      queueRevision: 1, queueActionsVersion: 2,
    })
    const row = ctx.sessionProjections.checkpoint(session).inbox

    await projection.dispose()
    expect(ctx.sessionProjections.checkpoint(session)).toHaveProperty('inbox', row)
    expect(ctx.sessionProjections.checkpoint(ctx.sessions.create())).not.toHaveProperty('inbox')
    expect(first.nextTurn).toEqual([pending])
    first.clear()
    expect(second.nextTurn).toEqual([])
    expect(ctx.sessionProjections.snapshot(session).values.inbox).toBeUndefined()
  })

  it('rejects invalid durable coordinates and duplicate identities during reconstruction', async () => {
    const outOfRange = await reconstructPersistedInbox('invalid-inbox-range', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [],
      })
    })
    expect(outOfRange.message).toBe('invalid persisted inbox splice at session seq 0')
    expect((outOfRange.cause as Error).message).toBe('invalid inbox splice')

    const pending = createUserMessage({
      content: [{ type: 'text', text: 'duplicate' }],
      source: { kind: 'user' },
    })
    const duplicate = await reconstructPersistedInbox('invalid-inbox-duplicate', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, inserted: [pending],
      })
      session.append('agent/inbox/spliced', {
        target: 'next-step', start: 0, inserted: [pending],
      })
    })
    expect(duplicate.message).toBe('invalid persisted inbox splice at session seq 1')
    expect((duplicate.cause as Error).message).toBe(`message "${pending.id}" is already pending`)
  })

  it('projects inherited inbox events in a forked session', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
    const parent = ctx.sessions.create(SessionId('inbox-fork-parent'))
    const parentAgent = stubAgent('inbox-fork-parent', { ctx, session: parent })
    const parentInbox = new ReactLoopInbox(() => projection.stateOf(parent), parent, agentEvents(ctx, parentAgent))
    const inherited = createUserMessage({
      content: [{ type: 'text', text: 'parent pending' }],
      source: { kind: 'user' },
    })
    parentInbox.append('next-turn', inherited)
    const child = ctx.sessions.fork(parent, undefined, SessionId('inbox-fork-child'))
    const childAgent = stubAgent('inbox-fork-child', { ctx, session: child })
    const childInbox = new ReactLoopInbox(() => projection.stateOf(child), child, agentEvents(ctx, childAgent))

    expect(child.inheritedEventCount).toBe(parent.snapshotEvents().length)
    expect(childInbox.nextTurn).toEqual([inherited])

    const own = createUserMessage({
      content: [{ type: 'text', text: 'child pending' }],
      source: { kind: 'user' },
    })
    childInbox.append('next-turn', own)
    expect(childInbox.nextTurn).toEqual([inherited, own])

  })

  it('moves a prompt with one durable event and leaves other queue and step work in order', async () => {
    const { ctx, session, inbox } = await inboxAgent('inbox-move')
    const prompt = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const first = prompt('first')
    const middle = prompt('middle')
    const last = prompt('last')
    const step = prompt('step')
    const auxiliary = createUserMessage({ content: [], source: { kind: 'system-prompt' } })
    inbox.splice('next-turn', 0, 0, [first, auxiliary, middle, last])
    const revision = session.seq
    inbox.append('next-step', step)
    const before = session.seq
    const notifications: string[] = []
    ctx.on('agent/inbox/discarded', () => { notifications.push('discarded') })
    ctx.on('agent/inbox/inserted', () => { notifications.push('inserted') })

    expect(inbox.moveNextTurn(first.id, last.id, 'after', 0)).toEqual({ kind: 'stale', queueRevision: revision })
    expect(inbox.moveNextTurn(first.id, auxiliary.id, 'after', revision)).toMatchObject({ kind: 'invalid-anchor' })
    expect(inbox.moveNextTurn(auxiliary.id, first.id, 'after', revision)).toMatchObject({ kind: 'ineligible' })
    expect(inbox.moveNextTurn(first.id, first.id, 'before', revision)).toMatchObject({ kind: 'invalid-anchor' })
    expect(inbox.moveNextTurn(step.id, first.id, 'after', revision)).toMatchObject({ kind: 'missing' })
    expect(inbox.moveNextTurn(middle.id, last.id, 'before', revision)).toMatchObject({ kind: 'unchanged' })
    expect(session.seq).toBe(before)

    expect(inbox.moveNextTurn(first.id, last.id, 'after', revision)).toEqual({ kind: 'applied', queueRevision: before + 1 })
    expect(inbox.nextTurn).toEqual([auxiliary, middle, last, first])
    expect(inbox.nextStep).toEqual([step])
    expect(notifications).toEqual([])
    expect(session.snapshotEvents().at(-1)).toMatchObject({
      type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 4, inserted: [auxiliary, middle, last, first] },
    })
  })

  it('transfers one prompt, keeps its original receipt private, and leaves ordinary work claimable', async () => {
    const { ctx, session, inbox } = await inboxAgent('inbox-transfer')
    const original = createUserMessage({ content: [{ type: 'text', text: 'original' }], source: { kind: 'user' } })
    const later = createUserMessage({ content: [{ type: 'text', text: 'later' }], source: { kind: 'user' } })
    const transferId = 'original-owner'
    const notifications: string[] = []
    ctx.on('agent/inbox/discarded', () => { notifications.push('discarded') })
    ctx.on('agent/inbox/claimed', () => { notifications.push('claimed') })
    inbox.splice('next-turn', 0, 0, [original, later])
    expect(inbox.transferQueueEdit(original.id, transferId, 1, true)).toEqual({ kind: 'receipt-missing', queueRevision: 1 })
    expect(inbox.transferQueueEdit(original.id, transferId, 0)).toEqual({ kind: 'stale', queueRevision: 1 })
    expect(inbox.transferQueueEdit(original.id, transferId, 1)).toEqual({ kind: 'applied', queueRevision: 2, editContent: original.content })
    expect(ctx.sessionProjections.snapshot(session).values.inbox).toEqual({
      'next-turn': [later], 'next-step': [], queueRevision: 2, queueActionsVersion: 2,
    })
    expect(JSON.stringify(session.snapshotEvents())).not.toContain(transferId)
    expect(notifications).toEqual([])
    expect(inbox.remove(original.id)).toBe(false)
    expect(inbox.claim('next-turn', 1)).toEqual([later])
    expect(inbox.transferQueueEdit(later.id, transferId, 3, true)).toMatchObject({ kind: 'receipt-missing' })
    expect(inbox.transferQueueEdit(original.id, 'another-owner', 3)).toMatchObject({ kind: 'missing' })
    expect(inbox.transferQueueEdit(original.id, transferId, 1)).toEqual({ kind: 'replayed', queueRevision: 3, editContent: original.content })
    expect(session.seq).toBe(3)
  })

  it('replays queue changes from usable, missing, and obsolete checkpoints', async () => {
    const { ctx, session, inbox } = await inboxAgent('inbox-checkpoint')
    const prompt = createUserMessage({ content: [{ type: 'text', text: 'transfer' }], source: { kind: 'user' } })
    const next = createUserMessage({ content: [], source: { kind: 'user' } })
    inbox.splice('next-turn', 0, 0, [prompt, next])
    inbox.transferQueueEdit(prompt.id, 'owner', 1)
    const registry = ctx.sessionProjections
    const checkpoint = registry.checkpoint(session)
    const currentRow = checkpoint.inbox
    if (currentRow === undefined) throw new Error('expected an inbox checkpoint')
    expect(inbox.claim('next-turn', 1)).toEqual([next])
    const full = registry.restore({}, session.snapshotEvents(), SessionLogOffset(0), session.header, session.inheritedEventCount)
    const floor = registry.restoreFloor(checkpoint)
    if (floor === undefined) throw new Error('expected a checkpoint replay floor')
    expect(floor).toBe(1)
    expect(registry.restore(checkpoint, session.snapshotEvents(floor), floor, session.header, session.inheritedEventCount)).toEqual(full)
    const obsolete = { inbox: { ...currentRow, ver: 1 } }
    expect(registry.viewCheckpoint(obsolete).inbox).toBeUndefined()
    const fromObsolete = registry.restore(
      obsolete, session.snapshotEvents(), SessionLogOffset(0), session.header, session.inheritedEventCount,
    )
    expect(fromObsolete).toEqual(full)
    expect(full.snapshot.values.inbox).toEqual({ 'next-turn': [], 'next-step': [], queueRevision: 3, queueActionsVersion: 2 })
  })

  it('updates the projection cell before session observers run', async () => {
    const { ctx, session, inbox } = await inboxAgent('inbox-live-projection')
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'direct' }],
      source: { kind: 'user' },
    })
    let observed: readonly UserMessage[] | undefined
    ctx.on('session/event', (subject, event) => {
      if (subject === session && event.type === 'agent/inbox/spliced') {
        observed = inbox.nextTurn
      }
    })

    inbox.append('next-turn', pending)

    expect(observed).toEqual([pending])
    expect(ctx.sessionProjections.snapshot(session).values.inbox).toEqual({
      'next-turn': [pending], 'next-step': [], queueRevision: 1, queueActionsVersion: 2,
    })
  })

  it('replaces a pending message by identity across both lists', async () => {
    const { ctx, agent } = await inboxAgent('replace-inbox')
    const inserted: UserMessage[] = []
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/inserted', ({ message }) => void inserted.push(message))
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const original = createUserMessage({
      content: [{ type: 'text', text: 'original' }],
      source: { kind: 'user' },
    })
    const nextStep = createUserMessage({
      content: [{ type: 'text', text: 'step' }],
      source: { kind: 'user' },
    })
    const replacement = createUserMessage({
      content: [{ type: 'text', text: 'replacement' }],
      source: { kind: 'user' },
    })
    const editedStep = freezeMessage({
      ...nextStep,
      content: [{ type: 'text', text: 'edited step' }],
    })
    agent.inbox.append('next-turn', original)
    agent.inbox.append('next-step', nextStep)

    expect(agent.inbox.replace(createUserMessage({
      content: [{ type: 'text', text: 'missing' }],
      source: { kind: 'user' },
    }).id, replacement)).toBe(false)
    expect(agent.inbox.replace(original.id, replacement)).toBe(true)
    expect(agent.inbox.replace(nextStep.id, editedStep)).toBe(true)
    expect(agent.inbox.nextTurn).toEqual([replacement])
    expect(agent.inbox.nextStep).toEqual([editedStep])
    expect(discarded).toEqual([original, nextStep])
    expect(inserted).toEqual([original, nextStep, replacement, editedStep])
    expect(() => { agent.inbox.replace(editedStep.id, replacement) })
      .toThrow(`message "${replacement.id}" is already pending`)
  })

  it('normalizes splice coordinates, rejects duplicate identities, and reports missing removals', async () => {
    const { agent } = await inboxAgent('splice-inbox')
    const first = createUserMessage({
      content: [{ type: 'text', text: 'first' }],
      source: { kind: 'user' },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'second' }],
      source: { kind: 'user' },
    })
    const prefixed = createUserMessage({
      content: [{ type: 'text', text: 'prefixed' }],
      source: { kind: 'user' },
    })

    agent.inbox.splice('next-turn', Number.NaN, Number.NaN, [first, second])
    expect(agent.inbox.nextTurn).toEqual([first, second])
    expect(agent.inbox.splice('next-turn', -1, 1, [])).toEqual([second])
    agent.inbox.prepend('next-turn', prefixed)
    expect(agent.inbox.nextTurn).toEqual([prefixed, first])
    expect(agent.inbox.remove(second.id)).toBe(false)
    expect(() => { agent.inbox.append('next-step', first) }).toThrow(`message "${first.id}" is already pending`)
  })

  it('clears both pending lists as durable cancellations', async () => {
    const { ctx, session, agent } = await inboxAgent('clear-inbox')
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const nextTurn = createUserMessage({ content: [{ type: 'text', text: 'turn' }], source: { kind: 'user' } })
    const nextStep = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', nextTurn)
    agent.inbox.append('next-step', nextStep)
    const beforeClear = session.snapshotEvents().length

    agent.inbox.clear()

    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])
    expect(discarded).toEqual([nextStep, nextTurn])
    expect(session.snapshotEvents().slice(beforeClear).map(event => event.type === 'agent/inbox/spliced'
      ? event.data
      : event.type)).toEqual([
      { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
      { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
    ])

    agent.inbox.clear()
    expect(session.snapshotEvents()).toHaveLength(beforeClear + 2)
  })
})
