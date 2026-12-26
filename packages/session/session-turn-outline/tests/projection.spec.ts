/**
 * The `turnOutline` projection unit: mounting the plugin beside the
 * projection registry serves the whole-log turn outline (turn number,
 * `turn/start` seq, bounded prompt and final-response previews);
 * compositions without the registry are unaffected; unmounting the plugin
 * removes the key (HMR safety). The response buffers as a draft and commits
 * at `turn/end`, keeping the identity-gated change feed at three pushes per
 * turn. Narrow fold paths with fabricated envelopes (non-human sources,
 * regressive turn numbers) run against the exported definition directly.
 */

import { describe, expect, expectTypeOf, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as SessionTurnOutlinePlugin from '@deepseek-ai/dsh-session-turn-outline'
import { turnOutlineProjectionDefinition } from '@deepseek-ai/dsh-session-turn-outline/src/projection.ts'
import type { TurnOutlineEntry, TurnOutlineState } from '@deepseek-ai/dsh-session-turn-outline/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { checkpointRowsOf, createLiveSession, MemorySessionDataService, restoreCheckpoint } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { DecodedSessionLog } from '@deepseek-ai/dsh-agent-loop-testkit'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-rewind': { readonly kind: 'dsh-rewind' }
    'test-injector': { kind: 'test-injector' } & ContextFormed
  }
}

async function harness(withOutlinePlugin: boolean): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  if (withOutlinePlugin) await ctx.plugin(SessionTurnOutlinePlugin)
  return { ctx, session: await createLiveSession(ctx, { id: brandString<SessionId>('outlined') }) }
}

/** The complete decoded log of a live Session, for a checkpoint replay. */
function logOf(session: Session): DecodedSessionLog {
  return {
    header: session.header,
    events: session.snapshotEvents(),
    inheritedEventCount: session.inheritedEventCount,
    eventState: 'shared-frozen',
  }
}

/** Append one human prompt; returns its seq. */
function appendPrompt(session: Session, text: string): SessionSeq {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' }).seq
}

/** Append one assembled assistant message with a single text block. */
function appendAssistant(session: Session, turn: number, step: number, text: string): void {
  session.append('assistant/message', {
    stream: [],
    turn,
    step,
    message: createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
  }, { surfaceOp: 'append' })
}

function endTurn(session: Session, turn: number): SessionSeq {
  return session.append('turn/end', { turn, reason: { kind: 'completed' } }).seq
}

function outlineOf(ctx: Context, session: Session): readonly TurnOutlineEntry[] {
  return ctx.sessionProjections.getProjections(session).values.turnOutline as readonly TurnOutlineEntry[]
}

describe('user input positions', () => {
  it('publishes only human event positions and preserves them across unrelated events', async () => {
    const { ctx, session } = await harness(true)
    const changes: SessionSeq[] = []
    ctx.sessionProjections.onChanged((_session, key, _value, seq) => {
      if (key === 'userInputPositions') changes.push(seq)
    })
    const initial = appendPrompt(session, 'outside a turn')
    session.append('turn/start', { turn: 1 })
    const first = appendPrompt(session, 'first')
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'context' }], source: { kind: 'test-injector', form: 'relay' },
    }), { surfaceOp: 'append' })
    appendAssistant(session, 1, 1, 'answer')
    const steer = appendPrompt(session, 'steer')
    endTurn(session, 1)
    appendPrompt(session, 'between turns')
    session.append('turn/start', { turn: 3 })
    const last = appendPrompt(session, 'next')
    const positions = [{ turn: 1, seq: first }, { turn: 1, seq: steer }, { turn: 3, seq: last }]
    expect(ctx.sessionProjections.getProjections(session).values.userInputPositions).toEqual(positions)
    expect(changes).toEqual([initial, first, steer, last])
    expect(checkpointRowsOf(ctx, session).userInputPositions?.val).toEqual({ openTurn: 3, positions })
  })

  it('restores an open turn and removes withdrawn inputs across later turns on replay', async () => {
    const { ctx, session } = await harness(true)
    session.append('turn/start', { turn: 1 })
    const kept = appendPrompt(session, 'kept')
    const checkpoint = checkpointRowsOf(ctx, session)
    const extra = appendPrompt(session, 'kept steer')
    const cut = appendPrompt(session, 'withdrawn steer')
    endTurn(session, 1)
    session.append('turn/start', { turn: 2 })
    const end = appendPrompt(session, 'withdrawn next turn')
    session.append('user/message', createUserMessage({ content: [], source: { kind: 'dsh-rewind' } }), {
      surfaceOp: { op: 'replace', startSeq: cut, endSeq: end }, sourceEventSeqs: [cut, end],
    })
    session.append('turn/start', { turn: 3 })
    const next = appendPrompt(session, 'new branch')
    const log = logOf(session)
    const full = restoreCheckpoint(ctx, {}, log)
    expect(full.snapshot.values.userInputPositions).toEqual([{ turn: 1, seq: kept }, { turn: 1, seq: extra }, { turn: 3, seq: next }])
    expect(restoreCheckpoint(ctx, checkpoint, log)).toEqual(full)
    const row = checkpoint.userInputPositions!
    const duplicate = { turn: 1, seq: kept }
    const invalid = { ...row, val: { openTurn: 1, positions: [duplicate, duplicate] } }
    expect(restoreCheckpoint(ctx, { userInputPositions: invalid }, log)).toEqual(full)
    expect(restoreCheckpoint(ctx, { userInputPositions: { ...row, ver: 0 } }, log)).toEqual(full)
  })
})

describe('turn outline projection unit', () => {
  it('exposes the turn boundary as a branded event identity', () => {
    expectTypeOf<TurnOutlineEntry['seq']>().toEqualTypeOf<ReturnType<typeof SessionSeq>>()
  })

  it('serves an empty outline before any turn starts', async () => {
    const { ctx, session } = await harness(true)
    expect(outlineOf(ctx, session)).toEqual([])
    expect(checkpointRowsOf(ctx, session).turnOutline)
      .toEqual({ ver: 4, seq: -1, val: { turns: [], sources: {}, draft: '' } })
  })

  it('folds each turn with its boundary seq, first prompt, and turn-end response', async () => {
    const { ctx, session } = await harness(true)
    const firstBoundary = session.append('turn/start', { turn: 1 }).seq
    appendPrompt(session, 'hello world')
    appendPrompt(session, 'a later steer must not replace the prompt')
    appendAssistant(session, 1, 1, 'first draft answer')
    appendAssistant(session, 1, 2, 'final answer of turn one')
    endTurn(session, 1)
    const secondBoundary = session.append('turn/start', { turn: 2 }).seq
    appendPrompt(session, 'second prompt')
    expect(outlineOf(ctx, session)).toEqual([
      { turn: 1, seq: firstBoundary, prompt: 'hello world', response: 'final answer of turn one' },
      { turn: 2, seq: secondBoundary, prompt: 'second prompt', response: '' },
    ])
  })

  it('keeps the response empty while its turn is still open (draft only commits at turn/end)', async () => {
    const { ctx, session } = await harness(true)
    session.append('turn/start', { turn: 1 })
    appendPrompt(session, 'prompt')
    appendAssistant(session, 1, 1, 'streamed but unsettled')
    expect(outlineOf(ctx, session)[0]?.response).toBe('')
    expect(checkpointRowsOf(ctx, session).turnOutline?.val).toMatchObject({ draft: 'streamed but unsettled' })
    endTurn(session, 1)
    expect(outlineOf(ctx, session)[0]?.response).toBe('streamed but unsettled')
  })

  it('reads a bounded slice of one oversized text block instead of the whole payload', async () => {
    const { ctx, session } = await harness(true)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `giant ${'g'.repeat(500_000)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    appendAssistant(session, 1, 1, `answer ${'a'.repeat(500_000)}`)
    endTurn(session, 1)
    const entry = outlineOf(ctx, session)[0]
    expect(entry?.prompt).toMatch(/^giant g+…$/)
    expect(entry?.prompt).toHaveLength(50)
    expect(entry?.response).toMatch(/^answer a+…$/)
    expect(entry?.response).toHaveLength(120)
  })

  it('collapses whitespace and caps previews at their card budgets with an ellipsis', async () => {
    const { ctx, session } = await harness(true)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: `  spaced\n\nprompt\t${'p'.repeat(80)}` },
        { type: 'text', text: 'never reached past the budget' },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    appendAssistant(session, 1, 1, `answer ${'r'.repeat(200)}`)
    endTurn(session, 1)
    const entry = outlineOf(ctx, session)[0]
    expect(entry?.prompt).toMatch(/^spaced prompt p+…$/)
    expect(entry?.prompt).toHaveLength(50)
    expect(entry?.response).toMatch(/^answer r+…$/)
    expect(entry?.response).toHaveLength(120)
  })

  it('ignores non-human user/message sources and pre-turn prompts', async () => {
    const { ctx, session } = await harness(true)
    appendPrompt(session, 'queued before any turn')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'injected context' }],
      source: { kind: 'test-injector', form: 'relay' },
    }), { surfaceOp: 'append' })
    expect(outlineOf(ctx, session)).toEqual([
      { turn: 1, seq: 1, prompt: '', response: '' },
    ])
  })

  it('pushes at most three times per turn: boundary, prompt, and settled response', async () => {
    const { ctx, session } = await harness(true)
    const changes: { seq: SessionSeq; last: TurnOutlineEntry | undefined }[] = []
    ctx.sessionProjections.onChanged((_session, key, value, seq) => {
      if (key !== 'turnOutline') return
      changes.push({ seq, last: (value as readonly TurnOutlineEntry[]).at(-1) })
    })
    const boundarySeq = session.append('turn/start', { turn: 1 }).seq
    session.append('step/start', { turn: 1, step: 1 })
    const promptSeq = appendPrompt(session, 'hello')
    appendPrompt(session, 'second human message in the same turn')
    appendAssistant(session, 1, 1, 'draft one')
    appendAssistant(session, 1, 2, 'draft two')
    session.append('step/end', { turn: 1, step: 2 })
    const endSeq = endTurn(session, 1)
    expect(changes.map(change => change.seq)).toEqual([boundarySeq, promptSeq, endSeq])
    expect(changes.at(-1)?.last?.response).toBe('draft two')
  })

  it('keeps quiet on a draftless turn end and an empty in-turn prompt', async () => {
    const { ctx, session } = await harness(true)
    session.append('turn/start', { turn: 1 })
    // Whitespace-only prompt text normalizes to nothing: the entry stays unlabeled.
    appendPrompt(session, ' \t  ')
    endTurn(session, 1)
    expect(outlineOf(ctx, session)).toEqual([{ turn: 1, seq: 0, prompt: '', response: '' }])
  })

  it('bounds preview reading and keeps repeated or empty drafts quiet (fabricated envelopes)', () => {
    const def = turnOutlineProjectionDefinition
    const assistant = (blocks: readonly unknown[]): SessionEvent => ({
      type: 'assistant/message',
      seq: SessionSeq(9),
      time: 0,
      data: { message: { content: blocks } },
    }) as unknown as SessionEvent
    const base: TurnOutlineState = { sources: {}, turns: [{ turn: 1, seq: SessionSeq(0), prompt: 'p', response: '' }], draft: '' }
    // Non-text blocks are skipped; whitespace-heavy short blocks cross the raw
    // reading bound early, so the collapsed (short) draft still marks the
    // unread remainder with an ellipsis.
    const airy = Array.from({ length: 40 }, (_, index) => ({ type: 'text', text: `w${String(index)}${' '.repeat(20)}` }))
    const buffered = def.apply(base, assistant([{ type: 'tool-call' }, ...airy]))
    expect(buffered.draft.startsWith('w0 w1 ')).toBe(true)
    expect(buffered.draft.endsWith('…')).toBe(true)
    expect(buffered.draft.length).toBeLessThan(120)
    // The same draft again, or a text-free message, changes nothing.
    expect(def.apply(buffered, assistant([{ type: 'tool-call' }, ...airy]))).toBe(buffered)
    expect(def.apply(buffered, assistant([{ type: 'text', text: '   ' }]))).toBe(buffered)
    // A draft with no entry to commit into clears itself at the boundary…
    const end = {
      type: 'turn/end',
      seq: SessionSeq(11),
      time: 0,
      data: { turn: 1, reason: { kind: 'completed' } },
    } as unknown as SessionEvent
    expect(def.apply({ turns: [], sources: {}, draft: 'orphan' }, end)).toEqual({ turns: [], sources: {}, draft: '' })
    // …and a re-settled identical response keeps the entries' identity.
    const settled: TurnOutlineState = { sources: {}, turns: [{ turn: 1, seq: SessionSeq(0), prompt: 'p', response: 'done' }], draft: 'done' }
    const recommitted = def.apply(settled, end)
    expect(recommitted.turns).toBe(settled.turns)
    expect(recommitted.draft).toBe('')
  })

  it('skips a boundary that does not advance the turn number (fabricated envelope)', () => {
    const state: TurnOutlineState = { sources: {}, turns: [{ turn: 2, seq: SessionSeq(5), prompt: 'kept', response: '' }], draft: '' }
    const regressive = {
      type: 'turn/start',
      seq: SessionSeq(9),
      time: 0,
      data: { turn: 2 },
    } as unknown as SessionEvent
    expect(turnOutlineProjectionDefinition.apply(state, regressive)).toBe(state)
  })

  it('keeps an empty first prompt when a later steering message is rewound', async () => {
    const { ctx, session } = await harness(true)
    const boundary = session.append('turn/start', { turn: 1 }).seq
    const first = appendPrompt(session, ' ')
    const cut = appendPrompt(session, 'withdrawn steer')
    const retained = [{ turn: 1, seq: boundary, prompt: '', response: '' }]
    expect(outlineOf(ctx, session)).toEqual(retained)
    const checkpoint = checkpointRowsOf(ctx, session)
    const obsolete = {
      ver: 3, seq: cut,
      val: { turns: [{ ...retained[0], prompt: 'withdrawn steer' }], sources: { 1: { prompt: first } }, draft: '' },
    }
    session.append('user/message', createUserMessage({ content: [], source: { kind: 'dsh-rewind' } }), {
      surfaceOp: { op: 'replace', startSeq: cut, endSeq: cut }, sourceEventSeqs: [cut],
    })
    expect(outlineOf(ctx, session)).toEqual(retained)
    const log = logOf(session)
    const full = restoreCheckpoint(ctx, {}, log)
    expect(restoreCheckpoint(ctx, checkpoint, log)).toEqual(full)
    expect(restoreCheckpoint(ctx, { turnOutline: obsolete }, log)).toEqual(full)
    expect(full.snapshot.values.turnOutline).toEqual(retained)
  })

  it('keeps the retained prompt and clears its rewound response when the cut is inside a turn', async () => {
    const { ctx, session } = await harness(true)
    const boundary = session.append('turn/start', { turn: 1 }).seq
    appendPrompt(session, 'retained')
    const cut = appendPrompt(session, 'withdrawn steer')
    appendAssistant(session, 1, 1, 'withdrawn answer')
    endTurn(session, 1)
    session.append('turn/start', { turn: 2 })
    appendPrompt(session, 'withdrawn next turn')
    const old = checkpointRowsOf(ctx, session).turnOutline!
    const sources = session.surface.nodes.slice(session.surface.nodes.indexOf(cut))
    session.append('user/message', createUserMessage({ content: [], source: { kind: 'dsh-rewind' } }), {
      surfaceOp: { op: 'replace', startSeq: cut, endSeq: sources.at(-1)! },
      sourceEventSeqs: [...sources],
    })
    expect(outlineOf(ctx, session)).toEqual([{ turn: 1, seq: boundary, prompt: 'retained', response: '' }])
    const log = logOf(session)
    const fromInit = restoreCheckpoint(ctx, {}, log)
    expect(restoreCheckpoint(ctx, { turnOutline: old }, log)).toEqual(fromInit)
    expect(restoreCheckpoint(ctx, { turnOutline: { ...old, ver: 2 } }, log)).toEqual(fromInit)
    expect(fromInit.snapshot.values.turnOutline).toEqual(outlineOf(ctx, session))
  })

  it('folds turns already in the log when the plugin mounts late (lazy cell build)', async () => {
    const { ctx, session } = await harness(false)
    session.append('turn/start', { turn: 1 })
    appendPrompt(session, 'pre-mount prompt')
    await ctx.plugin(SessionTurnOutlinePlugin)
    expect(outlineOf(ctx, session)).toEqual([{ turn: 1, seq: 0, prompt: 'pre-mount prompt', response: '' }])
  })

  it('has no key without the plugin and drops it when the plugin unloads (HMR safety)', async () => {
    const { ctx, session } = await harness(false)
    expect('turnOutline' in ctx.sessionProjections.getProjections(session).values).toBe(false)
    const fiber = await ctx.plugin(SessionTurnOutlinePlugin)
    session.append('turn/start', { turn: 1 })
    expect(ctx.sessionProjections.getProjections(session).values.userInputPositions).toEqual([])
    expect('turnOutline' in ctx.sessionProjections.getProjections(session).values).toBe(true)
    await fiber.dispose()
    expect(ctx.sessionProjections.getProjections(session).values).not.toHaveProperty('userInputPositions')
    expect('turnOutline' in ctx.sessionProjections.getProjections(session).values).toBe(false)
  })

  it('rejects a persisted checkpoint whose turns are not strictly increasing', async () => {
    const { ctx, session } = await harness(true)
    const checkpoint = checkpointRowsOf(ctx, session)
    const row = checkpoint.turnOutline
    expect(row).toBeDefined()
    // A rejected row is discarded: the key refolds from `init` as if the row were absent.
    const fromInit = restoreCheckpoint(ctx, {}, logOf(session))
    const rejected = restoreCheckpoint(ctx, {
      ...checkpoint,
      turnOutline: {
        ...row!,
        val: {
          turns: [
            { turn: 2, seq: 1, prompt: '', response: '' },
            { turn: 2, seq: 4, prompt: '', response: '' },
          ],
          sources: {},
          draft: '',
        },
      },
    }, logOf(session))
    expect(rejected.checkpoint.turnOutline).toEqual(fromInit.checkpoint.turnOutline)
    expect(rejected.snapshot.error).toBeUndefined()
    const increasing = {
      turns: [
        { turn: 1, seq: 1, prompt: 'ok', response: 'done' },
        { turn: 2, seq: 4, prompt: '', response: '' },
      ],
      sources: {},
      draft: '',
    }
    expect(restoreCheckpoint(ctx, {
      ...checkpoint,
      turnOutline: { ...row!, val: increasing },
    }, logOf(session)).checkpoint.turnOutline?.val).toEqual(increasing)
  })
})
