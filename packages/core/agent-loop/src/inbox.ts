/**
 * Driver-owned durable agent inbox projection and command facade.
 *
 * @module @deepseek-ai/dsh-agent-loop/inbox
 */

import { createHash } from 'node:crypto'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { assertNever, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionEventMap, UserMessage } from '@deepseek-ai/dsh-session'
import type {
  AgentEventDispatch,
  Inbox as InboxContract,
  InboxQueueEdit,
  InboxQueueEditOutcome,
  InboxQueueMutation,
  InboxQueuePosition,
  InboxTarget,
  InboxWireState,
} from '@deepseek-ai/dsh-agent'
import { z } from 'zod'

const editIdentitySchema = z.object({
  itemId: z.string().min(1).transform(MessageId),
  editKey: z.string().regex(/^[0-9a-f]{64}$/),
}).readonly()

/** Wire validation for pending agent input and the visible edit hold. */
export const inboxProjectionSchema = z.object({
  'next-turn': z.array(z.custom<UserMessage>()).readonly(),
  'next-step': z.array(z.custom<UserMessage>()).readonly(),
  queueRevision: z.number().int().nonnegative().optional(),
  queueEdit: z.object({ itemId: z.string().min(1).transform(MessageId) }).readonly().optional(),
}).readonly()

const inboxStateSchema = inboxProjectionSchema.unwrap().omit({ queueEdit: true }).extend({
  queueRevision: z.number().int().nonnegative(),
  activeEdit: editIdentitySchema.nullable(),
  // Retain one receipt per settled edit for retries after a claim or restore.
  // This history grows with settled edits only and adds O(edits) work on settlement/lookup.
  receipts: z.array(z.object({
    identity: editIdentitySchema,
    kind: z.enum(['commit', 'cancel']),
  }).readonly()).readonly(),
}).readonly()

/** Private projection state, including the edit ownership and settlement evidence. */
export type InboxProjectionState = z.infer<typeof inboxStateSchema>

type QueueMove = SessionEventMap['agent/inbox/queue-moved']
type QueueEdit = SessionEventMap['agent/inbox/queue-edited']
type EditIdentity = z.infer<typeof editIdentitySchema>

function isOrdinary(message: UserMessage): boolean {
  return message.source.kind === 'user'
}

function moveDestination(state: InboxProjectionState, move: QueueMove):
  { kind: 'move'; from: number; to: number } | { kind: 'missing' | 'ineligible' | 'invalid-anchor' | 'held' } {
  const queue = state['next-turn']
  const from = queue.findIndex(message => message.id === move.itemId)
  const item = queue[from]
  if (item === undefined) return { kind: 'missing' }
  if (!isOrdinary(item)) return { kind: 'ineligible' }
  const anchor = queue.findIndex(message => message.id === move.anchorItemId)
  const anchorItem = queue[anchor]
  if (anchorItem === undefined || anchor === from || !isOrdinary(anchorItem)) return { kind: 'invalid-anchor' }
  if (state.activeEdit?.itemId === move.itemId || state.activeEdit?.itemId === move.anchorItemId) {
    return { kind: 'held' }
  }
  return { kind: 'move', from, to: anchor - Number(from < anchor) + Number(move.position === 'after') }
}

function sameEdit(first: EditIdentity | null, second: EditIdentity): boolean {
  return first?.itemId === second.itemId && first.editKey === second.editKey
}

function editOutcome(state: InboxProjectionState, identity: EditIdentity): InboxQueueEditOutcome {
  if (sameEdit(state.activeEdit, identity)) return 'active'
  const receipt = state.receipts.findLast(entry => sameEdit(entry.identity, identity))
  if (receipt === undefined) return 'missing'
  return receipt.kind === 'commit' ? 'committed' : 'canceled'
}

function applyQueueEdit(state: InboxProjectionState, edit: QueueEdit, queueRevision: number): InboxProjectionState {
  const { itemId, editKey, kind } = edit
  const identity = { itemId, editKey }
  const queue = state['next-turn']
  const index = queue.findIndex(message => message.id === itemId)
  const original = queue[index]
  if (original === undefined || !isOrdinary(original)) throw new Error('invalid queue edit item')
  switch (kind) {
    case 'begin':
      if (state.activeEdit !== null || editOutcome(state, identity) !== 'missing') throw new Error('queue edit conflict')
      return { ...state, activeEdit: identity, queueRevision }
    case 'commit':
    case 'cancel': {
      if (!sameEdit(state.activeEdit, identity)) throw new Error('queue edit ownership mismatch')
      const next = edit.kind === 'commit'
        ? [...queue.toSpliced(index, 1), Object.freeze({ ...original, content: edit.content })]
        : queue
      return { ...state, 'next-turn': next, activeEdit: null, queueRevision, receipts: [...state.receipts, { identity, kind }] }
    }
    default:
      return assertNever(kind, 'queue edit')
  }
}

function removesHeldItem(state: InboxProjectionState, target: InboxTarget, start: number, removedCount: number): boolean {
  const held = state.activeEdit
  return held !== null && target === 'next-turn'
    && state[target].slice(start, start + removedCount).some(message => message.id === held.itemId)
}

/** Standard fold that reconstructs pending input and validates durable queue transitions. */
export const inboxProjectionDefinition = {
  key: 'inbox',
  stateSchema: inboxStateSchema,
  init: (): InboxProjectionState => ({ 'next-turn': [], 'next-step': [], queueRevision: 0, activeEdit: null, receipts: [] }),
  apply(state: InboxProjectionState, event) {
    const queueRevision = event.seq + 1
    if (event.type === 'session/end-seed' && event.data.inherited === true) {
      if (state.activeEdit === null && state.receipts.length === 0) return state
      return {
        ...state, activeEdit: null, receipts: [],
        queueRevision,
      }
    }
    if (event.type === 'agent/inbox/queue-edited') {
      try {
        return applyQueueEdit(state, event.data, queueRevision)
      } catch (error: unknown) {
        throw new Error(`invalid persisted queue edit at session seq ${event.seq}`, { cause: error })
      }
    }
    if (event.type === 'agent/inbox/queue-moved') {
      const moved = moveDestination(state, event.data)
      if (moved.kind !== 'move') throw new Error(`invalid persisted queue move at session seq ${event.seq}: ${moved.kind}`)
      const queue = [...state['next-turn']]
      const [item] = queue.splice(moved.from, 1)
      if (item === undefined) throw new Error(`missing queue move item at session seq ${event.seq}`)
      queue.splice(moved.to, 0, item)
      return { ...state, 'next-turn': queue, queueRevision }
    }
    if (event.type !== 'agent/inbox/spliced') return state
    const splice = event.data
    try {
      const inbox = state[splice.target]
      const removedCount = splice.removedCount ?? 0
      if (!Number.isSafeInteger(splice.start) || splice.start < 0 || splice.start > inbox.length
        || !Number.isSafeInteger(removedCount) || removedCount < 0
        || splice.start + removedCount > inbox.length) {
        throw new Error('invalid inbox splice')
      }
      if (removesHeldItem(state, splice.target, splice.start, removedCount)) throw new Error('inbox splice removes a held row')
      const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted)
      const ids = new Set<string>()
      for (const message of splice.target === 'next-turn'
        ? [...next, ...state['next-step']]
        : [...state['next-turn'], ...next]) {
        if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
        ids.add(message.id)
      }
      if (removedCount === 0 && splice.inserted.length === 0) return state
      return splice.target === 'next-turn'
        ? { ...state, 'next-turn': next, queueRevision }
        : { ...state, 'next-step': next }
    } catch (error: unknown) {
      throw new Error(`invalid persisted inbox splice at session seq ${event.seq}`, { cause: error })
    }
  },
  wire: {
    // Pending messages round-trip the Session log as lossless JSON.
    viewSchema: inboxProjectionSchema.unwrap().extend({
      'next-turn': z.array(z.custom<InboxWireState['next-turn'][number]>()).readonly(),
      'next-step': z.array(z.custom<InboxWireState['next-step'][number]>()).readonly(),
    }).readonly(),
    view: ({ 'next-turn': nextTurn, 'next-step': nextStep, queueRevision, activeEdit }: InboxProjectionState) => ({
      'next-turn': nextTurn,
      'next-step': nextStep,
      queueRevision,
      ...(activeEdit === null ? {} : { queueEdit: { itemId: activeEdit.itemId } }),
    }) as unknown as InboxWireState,
  },
  stateVersion: 2,
} satisfies ProjectionDefinition<'inbox', InboxProjectionState>

/**
 * Driver-owned durable Inbox implementation used by ReactLoopAgent and focused
 * provider tests.
 * @param readState - reader for the live Inbox projection state.
 * @param session - session whose durable events store pending input.
 * @param dispatch - agent-scoped notifications for Inbox lifecycle events.
 */
export class ReactLoopInbox implements InboxContract {
  constructor(
    private readonly readState: () => InboxProjectionState,
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
  ) {}

  /** Prompts awaiting individual turns. */
  get nextTurn(): readonly UserMessage[] {
    return this.readState()['next-turn']
  }

  /** Input awaiting the next step boundary. */
  get nextStep(): readonly UserMessage[] {
    return this.readState()['next-step']
  }

  /** Latest durable next-turn mutation, or zero before the first one. */
  get queueRevision(): number {
    return this.readState().queueRevision
  }

  /** Visible hold metadata, independent of the owner token. */
  get queueEdit(): InboxQueueEdit | undefined {
    const active = this.readState().activeEdit
    return active === null ? undefined : { itemId: active.itemId }
  }

  /** Whether either pending-message list contains runnable work. */
  get hasPending(): boolean {
    const state = this.readState()
    return state['next-turn'].length > Number(state.activeEdit !== null) || state['next-step'].length > 0
  }

  /** @inheritdoc */
  moveNextTurn(itemId: MessageId, anchorItemId: MessageId, position: InboxQueuePosition, expectedRevision: number): InboxQueueMutation {
    const state = this.readState()
    const { queueRevision } = state
    if (queueRevision !== expectedRevision) return { kind: 'stale', queueRevision }
    const move = { itemId, anchorItemId, position }
    const moved = moveDestination(state, move)
    if (moved.kind !== 'move') return { kind: moved.kind, queueRevision }
    if (moved.from === moved.to) return { kind: 'unchanged', queueRevision }
    return { kind: 'applied', queueRevision: this.session.append('agent/inbox/queue-moved', move).seq + 1 }
  }

  /** @inheritdoc */
  beginQueueEdit(itemId: MessageId, editId: string, expectedRevision: number): InboxQueueMutation {
    const state = this.readState()
    const { queueRevision, activeEdit } = state
    const identity = this.editIdentity(itemId, editId)
    const outcome = editOutcome(state, identity)
    if (outcome === 'active') return { kind: 'replayed', queueRevision }
    if (outcome !== 'missing') return { kind: 'edit-conflict', queueRevision }
    if (queueRevision !== expectedRevision) return { kind: 'stale', queueRevision }
    if (activeEdit !== null) return { kind: 'held', queueRevision }
    const item = state['next-turn'].find(message => message.id === itemId)
    if (item === undefined) return { kind: 'missing', queueRevision }
    if (!isOrdinary(item)) return { kind: 'ineligible', queueRevision }
    return this.recordEdit({ ...identity, kind: 'begin' })
  }

  /** @inheritdoc */
  queueEditOutcome(itemId: MessageId, editId: string): InboxQueueEditOutcome {
    return editOutcome(this.readState(), this.editIdentity(itemId, editId))
  }

  /** @inheritdoc */
  cancelQueueEdit(itemId: MessageId, editId: string): InboxQueueMutation {
    const identity = this.editIdentity(itemId, editId)
    return this.settleEdit(identity, 'cancel') ?? this.recordEdit({ ...identity, kind: 'cancel' })
  }

  /** @inheritdoc */
  commitQueueEdit(itemId: MessageId, editId: string, replacement: UserMessage): InboxQueueMutation {
    const identity = this.editIdentity(itemId, editId)
    const prior = this.settleEdit(identity, 'commit')
    if (prior !== undefined) return prior
    const content = snapshotJsonValue(replacement.content)
    if (content === undefined) throw new Error('queue edit content must be losslessly JSON-serializable')
    // Materializing caller content can invoke getters. Check ownership again before appending.
    return this.settleEdit(identity, 'commit') ?? this.recordEdit({ ...identity, kind: 'commit', content })
  }

  /** @inheritdoc */
  restoreQueueEdit(itemId: MessageId, expectedRevision: number): InboxQueueMutation {
    const { queueRevision, activeEdit } = this.readState()
    if (queueRevision !== expectedRevision) return { kind: 'stale', queueRevision }
    if (activeEdit?.itemId !== itemId) return { kind: 'edit-conflict', queueRevision }
    return this.recordEdit({ ...activeEdit, kind: 'cancel' })
  }

  private editIdentity(itemId: MessageId, editId: string): EditIdentity {
    return { itemId, editKey: createHash('sha256').update(editId).digest('hex') }
  }

  private recordEdit(edit: QueueEdit): InboxQueueMutation {
    const event = this.session.append('agent/inbox/queue-edited', edit)
    return { kind: 'applied', queueRevision: event.seq + 1 }
  }

  private settleEdit(identity: EditIdentity, kind: 'cancel' | 'commit'): InboxQueueMutation | undefined {
    const state = this.readState()
    const outcome = editOutcome(state, identity)
    if (outcome === 'active') return undefined
    const replayed = outcome === (kind === 'commit' ? 'committed' : 'canceled')
    return { kind: replayed ? 'replayed' : 'edit-conflict', queueRevision: state.queueRevision }
  }

  /** Durably cancel unheld pending input, clearing next-step before next-turn. */
  clear(): void {
    this.splice('next-step', 0, this.nextStep.length, [])
    const heldId = this.readState().activeEdit?.itemId
    const heldIndex = this.nextTurn.findIndex(message => message.id === heldId)
    if (heldIndex < 0) {
      this.splice('next-turn', 0, this.nextTurn.length, [])
      return
    }
    this.splice('next-turn', heldIndex + 1, this.nextTurn.length, [])
    this.splice('next-turn', 0, heldIndex, [])
  }

  /**
   * Remove and return the complete batch proposed for one step.
   * @param target - whether this boundary also consumes one queued turn.
   * @param turn - turn that will own the claimed batch.
   * @returns next-step input followed by the queued turn, when requested.
   */
  claim(target: InboxTarget, turn: number): UserMessage[] {
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    if (target === 'next-turn') {
      const { 'next-turn': queue, activeEdit } = this.readState()
      if (queue.length > 0) {
        const index = queue[0]?.id === activeEdit?.itemId ? 1 : 0
        claimed.push(...this.mutate('next-turn', index, 1, [], false))
      }
    }
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  /**
   * Append one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to append.
   */
  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.readState()[target].length, 0, [message])
  }

  /**
   * Prepend one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to prepend.
   */
  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  /**
   * Replace one pending message in place.
   * @param messageId - identity of the pending message to replace.
   * @param newMessage - replacement message.
   * @returns whether the message was still pending.
   */
  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [newMessage])
    return true
  }

  /**
   * Remove one pending message.
   * @param messageId - identity of the pending message to remove.
   * @returns whether the message was still pending.
   */
  remove(messageId: MessageId): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [])
    return true
  }

  /**
   * Apply standard splice semantics and durably record the normalized result.
   * @param target - pending list to mutate.
   * @param start - splice position.
   * @param deleteCount - maximum number of messages to remove.
   * @param inserted - messages to insert at the resolved position.
   * @returns messages removed by the splice.
   */
  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  /** Locate one pending identity across both owned lists. */
  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    const state = this.readState()
    if (state.activeEdit?.itemId === messageId) return undefined
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = state[target].findIndex(message => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  /** Commit one normalized mutation and publish its live events. */
  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    discardRemoved: boolean,
  ): UserMessage[] {
    const state = this.readState()
    const inbox = state[target]
    const truncatedStart = Math.trunc(start)
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart
    const actualStart = offset < 0
      ? Math.max(inbox.length + offset, 0)
      : Math.min(offset, inbox.length)
    const truncatedDeleteCount = Math.trunc(deleteCount)
    const actualDeleteCount = Math.min(
      Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0),
      inbox.length - actualStart,
    )
    if (actualDeleteCount === 0 && inserted.length === 0) return []
    if (removesHeldItem(state, target, actualStart, actualDeleteCount)) throw new Error('inbox splice removes a held row')
    const candidate = inbox.toSpliced(actualStart, actualDeleteCount, ...inserted)
    const ids = new Set<string>()
    for (const message of target === 'next-turn'
      ? [...candidate, ...state['next-step']]
      : [...state['next-turn'], ...candidate]) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
      ids.add(message.id)
    }
    const outcome = discardRemoved && actualDeleteCount > 0 ? 'canceled' as const : undefined
    const splice: SessionEventMap['agent/inbox/spliced'] = {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    }
    const removed = inbox.slice(actualStart, actualStart + actualDeleteCount)
    const event = this.session.append('agent/inbox/spliced', splice)
    if (discardRemoved) {
      for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message })
    }
    for (const message of event.data.inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message })
    }
    return removed
  }
}
