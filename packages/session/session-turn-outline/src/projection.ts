/**
 * The `turnOutline` projection unit: a pure fold of `turn/start` boundaries,
 * first human prompts, and final assistant responses into the whole-log turn
 * outline the chat rail renders for turns outside a client's paged event
 * window.
 *
 * `turn/start` — not the prompt `user/message` — anchors each entry because
 * its seq is the load-through target for a jump: the loop logs `turn/start`
 * before the turn's prompt and steps, so a window paged back through that seq
 * contains the whole turn. Previews mirror the rail's loaded-turn previews
 * (space-joined text blocks, collapsed whitespace, an ellipsis when clipped)
 * with budgets sized to the rail card's clamps — one prompt line, up to three
 * response lines — so a turn shows the same words before and after its events
 * load. The response commits at `turn/end` from a draft of the newest
 * text-bearing assistant message; draft-only applies keep the `turns` array's
 * identity, so the identity-gated change feed pushes at most three times per
 * turn (boundary, prompt, response).
 *
 * @module @deepseek-ai/dsh-session-turn-outline/projection
 */

import { z } from 'zod'
import type { ZodType } from 'zod'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { TurnOutlineEntry, TurnOutlineState, UserInputPosition } from './types.ts'

/** Prompt budget: one rail-card line (13px over ~276px), ASCII worst case included. */
const PROMPT_PREVIEW_LIMIT = 50
/** Response budget: three rail-card lines (12px over ~276px). */
const RESPONSE_PREVIEW_LIMIT = 120

type MessageContent = SessionEvent<'user/message'>['data']['content']

/** Space-join text blocks, collapse whitespace, and cap at `limit` with a trailing ellipsis when clipped. */
function preview(content: MessageContent, limit: number): string {
  let text = ''
  let unread = false
  for (const block of content) {
    if (block.type !== 'text') continue
    if (text.length >= limit * 2) {
      unread = true
      break
    }
    // Per-block bound: the fold runs on every message event, so a single
    // multi-megabyte block must not be concatenated (and regex-normalized)
    // whole for a preview this short.
    const clipped = block.text.length > limit * 2
    const chunk = clipped ? block.text.slice(0, limit * 2) : block.text
    text += text === '' ? chunk : ` ${chunk}`
    if (clipped) {
      unread = true
      break
    }
  }
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length > limit - 1) return `${normalized.slice(0, limit - 1).trimEnd()}…`
  return unread ? `${normalized}…` : normalized
}

const eventSeq = z.number().int().nonnegative().transform(SessionSeq)

function rewindStart(event: SessionEvent<'user/message'>): SessionSeq | undefined {
  const kind: string = event.data.source.kind
  if (kind === 'dsh-rewind' && event.surfaceOp !== 'append'
    && event.sourceEventSeqs?.includes(event.surfaceOp.startSeq)) return event.surfaceOp.startSeq
  return undefined
}

interface InputState {
  readonly openTurn: number | null
  readonly positions: readonly UserInputPosition[]
}

const positionsSchema: ZodType<readonly UserInputPosition[]> = z.array(z.object({
  turn: z.number().int().nonnegative(),
  seq: eventSeq,
}).strict()).refine(entries => entries.every((entry, i) => entry.seq > (entries[i - 1]?.seq ?? -1)),
  'user input positions must be strictly increasing by event sequence')

/** Exact input locations. Turn boundaries alone preserve the published array. */
export const userInputPositionsProjectionDefinition = {
  key: 'userInputPositions',
  stateVersion: 1,
  stateSchema: z.object({ openTurn: z.number().int().nonnegative().nullable(), positions: positionsSchema }).strict(),
  init: (): InputState => ({ openTurn: null, positions: [] }),
  apply: (state, event) => {
    switch (event.type) {
      case 'turn/start': return { ...state, openTurn: event.data.turn }
      case 'turn/end': return { ...state, openTurn: null }
      case 'user/message': {
        const start = rewindStart(event)
        if (start !== undefined) {
          const index = state.positions.findIndex(input => input.seq >= start)
          return { openTurn: null, positions: index < 0 ? state.positions : state.positions.slice(0, index) }
        }
        if (state.openTurn === null || event.surfaceOp !== 'append' || event.data.source.kind !== 'user') return state
        return { ...state, positions: [...state.positions, { turn: state.openTurn, seq: event.seq }] }
      }
      default: return state
    }
  },
  wire: { viewSchema: positionsSchema, view: state => state.positions, summary: false },
} satisfies ProjectionDefinition<'userInputPositions', InputState>

const turnOutlineEntriesSchema: ZodType<readonly TurnOutlineEntry[]> = z.array(z.object({
  turn: z.number().int().nonnegative(),
  seq: eventSeq,
  prompt: z.string().max(PROMPT_PREVIEW_LIMIT),
  response: z.string().max(RESPONSE_PREVIEW_LIMIT),
}).strict()).superRefine((turns, context) => {
  let previous = -1
  for (const entry of turns) {
    if (entry.turn <= previous) {
      context.addIssue({ code: 'custom', message: 'turn outline entries must be strictly increasing by turn' })
      return
    }
    previous = entry.turn
  }
})

const turnOutlineStateSchema: ZodType<TurnOutlineState> = z.object({
  turns: turnOutlineEntriesSchema,
  sources: z.record(z.coerce.number().int().nonnegative(), z.object({
    prompt: eventSeq.optional(),
    response: eventSeq.optional(),
  }).strict()),
  draft: z.string().max(RESPONSE_PREVIEW_LIMIT),
  draftSeq: eventSeq.optional(),
}).strict()

const EMPTY_OUTLINE: TurnOutlineState = { turns: [], sources: {}, draft: '' }

/** Remove the rewound suffix, including turns whose boundary precedes their first prompt. */
function rewind(state: TurnOutlineState, start: SessionSeq): TurnOutlineState {
  const firstRemoved = state.turns.findIndex(entry =>
    entry.seq >= start || (state.sources[entry.turn]?.prompt ?? -1) >= start)
  const turns = firstRemoved === -1 ? state.turns : state.turns.slice(0, firstRemoved)
  const sources = Object.fromEntries(turns.map(entry => [entry.turn, state.sources[entry.turn] ?? {}]))

  // Rewinding a later message in a turn can leave its first prompt visible.
  const last = turns.at(-1)
  const source = last === undefined ? undefined : sources[last.turn]
  if (last !== undefined && source?.response !== undefined && source.response >= start) {
    sources[last.turn] = source.prompt === undefined ? {} : { prompt: source.prompt }
    return { turns: [...turns.slice(0, -1), { ...last, response: '' }], sources, draft: '' }
  }
  return { turns, sources, draft: '' }
}

/** The `turnOutline` unit registered on `ctx.sessionProjections` (exported for the unit spec). */
export const turnOutlineProjectionDefinition = {
  key: 'turnOutline',
  stateVersion: 4,
  stateSchema: turnOutlineStateSchema,
  init: () => EMPTY_OUTLINE,
  apply: (state, event) => {
    // Every uninteresting event returns the same reference (Object.is gates
    // the drive), and draft-only changes keep `turns` identity (the raw-view
    // identity gate then keeps the change feed quiet).
    switch (event.type) {
      case 'turn/start': {
        const last = state.turns.at(-1)
        // Order guard: a boundary that does not advance the turn number keeps
        // the outline sorted, and a retried turn's previews land on the
        // standing entry.
        if (last !== undefined && event.data.turn <= last.turn) return state
        return {
          turns: [...state.turns, { turn: event.data.turn, seq: event.seq, prompt: '', response: '' }],
          sources: state.sources,
          draft: '',
        }
      }
      case 'user/message': {
        const start = rewindStart(event)
        if (start !== undefined) return rewind(state, start)
        if (event.data.source.kind !== 'user') return state
        const last = state.turns.at(-1)
        if (last === undefined || last.prompt !== '') return state
        const source = state.sources[last.turn]
        // The first human message owns the preview even when it contains only images.
        if (source?.prompt !== undefined) return state
        const sources = { ...state.sources, [last.turn]: { ...source, prompt: event.seq } }
        const prompt = preview(event.data.content, PROMPT_PREVIEW_LIMIT)
        if (prompt === '') return { ...state, sources }
        return { ...state, turns: [...state.turns.slice(0, -1), { ...last, prompt }], sources }
      }
      case 'assistant/message': {
        // Newest text-bearing message wins; an identical preview can have a new source.
        const draft = preview(event.data.message.content, RESPONSE_PREVIEW_LIMIT)
        if (draft === '' || (draft === state.draft && event.seq === state.draftSeq)) return state
        return { ...state, draft, draftSeq: event.seq }
      }
      case 'turn/end': {
        if (state.draft === '') return state
        const last = state.turns.at(-1)
        if (last === undefined) return { turns: state.turns, sources: state.sources, draft: '' }
        const sources = state.draftSeq === undefined ? state.sources : {
          ...state.sources, [last.turn]: { ...state.sources[last.turn], response: state.draftSeq },
        }
        const turns = last.response === state.draft ? state.turns
          : [...state.turns.slice(0, -1), { ...last, response: state.draft }]
        return { turns, sources, draft: '' }
      }
      default:
        return state
    }
  },
  wire: {
    viewSchema: turnOutlineEntriesSchema,
    view: state => state.turns,
    summary: false,
  },
} satisfies ProjectionDefinition<'turnOutline', TurnOutlineState>
