/**
 * Driver-owned durable agent inbox projection and command facade.
 *
 * @module @deepseek-ai/dsh-agent-loop/inbox
 */

import { createHash } from 'node:crypto'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionEventMap, UserMessage } from '@deepseek-ai/dsh-session'
import type {
  AgentEventDispatch,
  Inbox as InboxContract,
  InboxQueueMutation,
  InboxQueuePosition,
  InboxQueueTransfer,
  InboxQueueTransferReceipt,
  InboxTarget,
  InboxWireState,
} from '@deepseek-ai/dsh-agent'
import { z } from 'zod'

const receiptSchema = z.object({
  itemId: z.string().min(1).transform(MessageId),
  transferKey: z.string().regex(/^[0-9a-f]{64}$/),
  content: z.array(z.custom<UserMessage['content'][number]>()).readonly(),
}).readonly()

/** Wire validation for pending agent input and its next-turn revision. */
export const inboxProjectionSchema = z.object({
  'next-turn': z.array(z.custom<UserMessage>()).readonly(),
  'next-step': z.array(z.custom<UserMessage>()).readonly(),
  queueRevision: z.number().int().nonnegative().optional(),
  queueActionsVersion: z.literal(2).optional(),
}).readonly()

const inboxStateSchema = inboxProjectionSchema.unwrap().omit({ queueActionsVersion: true }).extend({
  queueRevision: z.number().int().nonnegative(),
  // One receipt per actual transfer supplies ordered content on recovery.
  // Storage grows with transferred content and append/lookup cost grows with transfers.
  receipts: z.array(receiptSchema).readonly(),
}).readonly()

/** Private projection state, including durable transfer receipts. */
export type InboxProjectionState = z.infer<typeof inboxStateSchema>

type QueueMove = { itemId: MessageId; anchorItemId: MessageId; position: InboxQueuePosition }

function isOrdinary(message: UserMessage): boolean {
  return message.source.kind === 'user'
}

function moveDestination(state: InboxProjectionState, move: QueueMove):
  { kind: 'move'; from: number; to: number } | { kind: 'missing' | 'ineligible' | 'invalid-anchor' } {
  const queue = state['next-turn']
  const from = queue.findIndex(message => message.id === move.itemId)
  const item = queue[from]
  if (item === undefined) return { kind: 'missing' }
  if (!isOrdinary(item)) return { kind: 'ineligible' }
  const anchor = queue.findIndex(message => message.id === move.anchorItemId)
  const anchorItem = queue[anchor]
  if (anchorItem === undefined || anchor === from || !isOrdinary(anchorItem)) return { kind: 'invalid-anchor' }
  return { kind: 'move', from, to: anchor - Number(from < anchor) + Number(move.position === 'after') }
}

function matchesReceipt(receipt: InboxQueueTransferReceipt, itemId: MessageId, transferKey: string): boolean {
  return receipt.itemId === itemId && receipt.transferKey === transferKey
}

function canTransfer(message: UserMessage): boolean {
  return isOrdinary(message)
    && message.content.every(block => block.type === 'text' || (block.type === 'image' && block.offloaded !== true))
    && message.content.some(block => block.type === 'image' || (block.type === 'text' && block.text.trim().length > 0))
}

/** Standard fold that reconstructs pending input and validates durable queue transitions. */
export const inboxProjectionDefinition = {
  key: 'inbox',
  stateSchema: inboxStateSchema,
  init: (): InboxProjectionState => ({ 'next-turn': [], 'next-step': [], queueRevision: 0, receipts: [] }),
  apply(state: InboxProjectionState, event) {
    const queueRevision = event.seq + 1
    if (event.type === 'session/end-seed' && event.data.inherited === true && state.receipts.length > 0) {
      return { ...state, receipts: [] }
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
      const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted)
      const ids = new Set<string>()
      for (const message of splice.target === 'next-turn'
        ? [...next, ...state['next-step']]
        : [...state['next-turn'], ...next]) {
        if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
        ids.add(message.id)
      }
      const receipt = splice.editReceipt
      let receipts = state.receipts
      if (receipt !== undefined) {
        const removed = inbox[splice.start]
        if (splice.target !== 'next-turn' || removedCount !== 1 || splice.inserted.length !== 0 || splice.outcome !== undefined
          || removed === undefined || removed.id !== receipt.itemId || !canTransfer(removed)
          || !receiptSchema.safeParse(receipt).success || !deepEqualJson(receipt.content, removed.content)
          || receipts.some(row => matchesReceipt(row, receipt.itemId, receipt.transferKey))) {
          throw new Error('invalid inbox transfer receipt')
        }
        receipts = [...receipts, receipt]
      }
      if (removedCount === 0 && splice.inserted.length === 0) return state
      return splice.target === 'next-turn'
        ? { ...state, 'next-turn': next, queueRevision, receipts }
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
    view: ({ 'next-turn': nextTurn, 'next-step': nextStep, queueRevision }: InboxProjectionState) => ({
      'next-turn': nextTurn,
      'next-step': nextStep,
      queueRevision,
      queueActionsVersion: 2,
    }) as unknown as InboxWireState,
  },
  stateVersion: 3,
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

  /** Whether either pending-message list contains work. */
  get hasPending(): boolean {
    const state = this.readState()
    return state['next-turn'].length > 0 || state['next-step'].length > 0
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
    const { from, to } = moved
    const start = Math.min(from, to)
    const removedCount = Math.abs(from - to) + 1
    const inserted = state['next-turn'].slice(start, start + removedCount)
    if (from < to) inserted.push(...inserted.splice(0, 1))
    else inserted.unshift(...inserted.splice(-1, 1))
    const event = this.session.append('agent/inbox/spliced', { target: 'next-turn', start, removedCount, inserted })
    return { kind: 'applied', queueRevision: event.seq + 1 }
  }

  /** @inheritdoc */
  transferQueueEdit(itemId: MessageId, transferId: string, expectedRevision: number, receiptOnly?: true): InboxQueueTransfer {
    const state = this.readState()
    const { queueRevision } = state
    const transferKey = createHash('sha256').update(transferId).digest('hex')
    const prior = state.receipts.findLast(receipt => matchesReceipt(receipt, itemId, transferKey))
    if (prior !== undefined) return { kind: 'replayed', queueRevision, editContent: prior.content }
    if (receiptOnly) return { kind: 'receipt-missing', queueRevision }
    if (queueRevision !== expectedRevision) return { kind: 'stale', queueRevision }
    const start = state['next-turn'].findIndex(message => message.id === itemId)
    const item = state['next-turn'][start]
    if (item === undefined) return { kind: 'missing', queueRevision }
    if (!canTransfer(item)) return { kind: 'ineligible', queueRevision }
    const editReceipt = { itemId, transferKey, content: item.content }
    const event = this.session.append('agent/inbox/spliced', { target: 'next-turn', start, removedCount: 1, inserted: [], editReceipt })
    return { kind: 'applied', queueRevision: event.seq + 1, editContent: item.content }
  }

  /** Durably cancel all pending input, clearing next-step before next-turn. */
  clear(): void {
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  /**
   * Remove and return the complete batch proposed for one step.
   * @param target - whether this boundary also consumes one queued turn.
   * @param turn - turn that will own the claimed batch.
   * @returns next-step input followed by the queued turn, when requested.
   */
  claim(target: InboxTarget, turn: number): UserMessage[] {
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    if (target === 'next-turn') claimed.push(...this.mutate('next-turn', 0, 1, [], false))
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
