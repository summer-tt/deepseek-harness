/** Closed conversations for browser and Desktop history cache tests. */
import { fileURLToPath } from 'node:url'
import { createAssistantMessage, createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-title'
import { openSyntheticSession } from './synthetic-session.ts'

/** Only the cache scenarios release idle Sessions immediately on navigation. */
export const HISTORY_CACHE_OVERLAY = fileURLToPath(new URL('./history-cache.overlay.yml', import.meta.url))

interface HistoryTurn {
  readonly prompt: string
  readonly reply: string
  readonly reasoning?: string
}

/**
 * Build a history whose reasoning contributes to cache weight without changing the visible reply.
 * @param id - Synthetic Session id.
 * @param turns - Ordered prompt and reply pairs.
 * @param title - Optional sidebar title attached to the first user message.
 * @returns Session JSONL ready for the Web scaffold's seedSession.
 */
export async function cacheHistoryFixture(id: string, turns: readonly HistoryTurn[], title?: string): Promise<string> {
  await using fixture = await openSyntheticSession(id)
  const { session } = fixture
  for (const [index, { prompt, reply, reasoning }] of turns.entries()) {
    const turn = index + 1
    session.append('turn/start', { turn })
    const user = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: prompt }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    if (turn === 1 && title !== undefined) {
      session.append('session/title', { title, messageSeqs: [user.seq], source: { kind: 'fallback' } })
    }
    session.append('step/start', { turn, step: 1 })
    const content: ContentBlock[] = []
    if (reasoning !== undefined) content.push({ type: 'reasoning', text: reasoning })
    content.push({ type: 'text', text: reply })
    session.append('assistant/message', {
      turn, step: 1, stream: [],
      message: createAssistantMessage({ content, source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return [
    JSON.stringify({ type: 'session', ...session.header, createdAt: 0, cwd: '{{cwd}}', delegationDepth: 0 }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)),
    '',
  ].join('\n')
}
