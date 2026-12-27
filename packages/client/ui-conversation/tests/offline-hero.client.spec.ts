import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { expect, it } from 'vitest'
import { conversationPhase, EMPTY_CONVERSATION_SNAPSHOT } from '../src/client/contract/snapshot.ts'

const cached: SessionSnapshot = {
  sessionId: brandString<SessionSnapshot['sessionId']>('blank'), blank: true, running: false, subagent: null, removed: false,
  openState: 'loading', openError: null, historyAvailability: 'cached', pendingSubmissions: [],
  hasMore: false, historyWasPartial: false, loadingOlder: false, historyLoadStatus: 'idle',
  promptError: null, lastAgentError: null, promptAttempted: false, awaitingFirstTurn: false,
}
const initial = { ...EMPTY_CONVERSATION_SNAPSHOT, history: { firstSeq: 0, reconciliation: 1 } }

it('keeps a blank session on Hero when initialization events become cached', () => {
  expect(conversationPhase(cached, initial)).toBe('blank')
})

it('preserves cached conversation activity, incomplete history and running sessions', () => {
  expect(conversationPhase({ ...cached, blank: false }, initial)).toBe('active')
  expect(conversationPhase({ ...cached, running: true }, initial)).toBe('active')
  expect(conversationPhase({ ...cached, hasMore: true }, initial)).toBe('active')
  expect(conversationPhase(cached, { ...initial, activeTargets: new Set(['chat']) })).toBe('active')
  expect(conversationPhase(cached, { ...initial, history: { firstSeq: 10, reconciliation: 1 } })).toBe('active')
})
