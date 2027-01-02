import { describe, expect, it } from 'vitest'
import type { GroupKey, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatConversationViewNode } from '../src/client/contract/chat-nodes.ts'
import type { ChatSnapshot } from '../src/client/contract/snapshot.ts'
import type { RelayRunTestOptions } from './relay-fixture.client.ts'
import {
  assistantNode, flatEntries, relayNode, relayRunOptions, relayTriggerNode, sendNode, snapshotOf,
  steeringNode, testTurn, testTurnEndReason, toolCallNode, turnErrorNode, turnProcessNode, unknownNode,
  unknownRelayNode, userNode,
} from './relay-fixture.client.ts'
import { relayRuns } from '../src/client/contract/relay-runs.ts'

function fold(snapshot: ChatSnapshot, options: RelayRunTestOptions = {}) {
  return relayRuns(flatEntries(snapshot), snapshot.nodes, relayRunOptions(options))
}

function groupedEntries(snapshot: ChatSnapshot, collapsedKeys: readonly string[]): readonly RenderEntry[] {
  const result: RenderEntry[] = []
  let collapsed = false
  for (const entry of flatEntries(snapshot)) {
    if (entry.kind === 'node' && collapsedKeys.includes(entry.key)) {
      if (!collapsed) {
        result.push({ kind: 'group', key: 'process-group' as GroupKey })
        collapsed = true
      }
      continue
    }
    result.push(entry)
  }
  return result
}

describe('relay run grouping', () => {
  it('folds only runs of at least three consecutive relays, at any length', () => {
    const cases: readonly { count: number; mapped: number }[] = [
      { count: 0, mapped: 0 },
      { count: 1, mapped: 0 },
      { count: 2, mapped: 0 },
      { count: 3, mapped: 3 },
      { count: 11, mapped: 11 },
    ]
    for (const { count, mapped } of cases) {
      const turn = testTurn(7)
      const nodes = Array.from({ length: count }, (_, index) => relayNode(turn, index + 1))
      const snapshot = snapshotOf(nodes, [turn])
      const runs = fold(snapshot)
      expect(runs.size, `count ${count}`).toBe(mapped)
      if (count < 3) {
        for (const node of nodes) expect(runs.has(node.key)).toBe(false)
        continue
      }
      const first = nodes[0]!
      const last = nodes[count - 1]!
      const run = runs.get(first.key)
      expect(run).toBeDefined()
      if (run === undefined) continue
      expect(run.firstKey).toBe(first.key)
      expect(run.received).toBe(count)
      expect(run.sent).toBe(0)
      expect(run.failed).toBe(0)
      expect(run.startTime).toBe(first.data.time)
      expect(run.endTime).toBe(last.data.time)
      expect(run.id).toContain(String(turn.turn))
      expect(run.id).toContain(last.key)
      for (const node of nodes) expect(runs.get(node.key)).toBe(run)
    }
  })

  it('groups both relay kinds and both root send tools, counting failure in the middle without splitting', () => {
    const turn = testTurn(1)
    const first = relayNode(turn, 1, { sourceKind: 'dsh-agent-message', text: 'local relay' })
    const received = [
      first,
      relayNode(turn, 2, { sourceKind: 'agent-message', text: 'subagent relay' }),
      sendNode(turn, 3, { name: 'send_agent_message', state: 'ok', callTime: 2_500, time: 3_000 }),
      relayNode(turn, 4, { sourceKind: 'dsh-agent-message' }),
      relayNode(turn, 5, { sourceKind: 'agent-message' }),
      sendNode(turn, 6, { name: 'send_message', state: 'failed' }),
      relayNode(turn, 7),
      relayNode(turn, 8, { sourceKind: 'agent-message' }),
      relayNode(turn, 9),
      relayNode(turn, 10),
      sendNode(turn, 11, { name: 'send_agent_message', state: 'pending' }),
    ]
    const snapshot = snapshotOf(received, [turn])
    const runs = fold(snapshot)
    expect(runs.size).toBe(11)
    const run = runs.get(first.key)
    expect(run).toBeDefined()
    if (run === undefined) return
    expect(run.firstKey).toBe(first.key)
    expect(run.received).toBe(8)
    expect(run.sent).toBe(3)
    expect(run.failed).toBe(1)
    expect(run.startTime).toBe(first.data.time)
    expect(run.endTime).toBe(11_000)
    for (const node of received) expect(runs.get(node.key)).toBe(run)
  })

  it('uses send call time with result fallback and counts every failed send', () => {
    const turn = testTurn(1)
    const nodes = [
      sendNode(turn, 1, { state: 'failed', name: 'send_agent_message', callTime: 1_000, time: 5_000 }),
      sendNode(turn, 2, { state: 'failed', name: 'send_message', callTime: 2_000, time: 6_000 }),
      sendNode(turn, 3, { state: 'failed', time: 7_000, callTime: null }),
    ]
    const runs = fold(snapshotOf(nodes, [turn]))
    expect(runs.size).toBe(3)
    const run = runs.get(nodes[0]!.key)
    expect(run).toBeDefined()
    if (run === undefined) return
    expect(run.received).toBe(0)
    expect(run.sent).toBe(3)
    expect(run.failed).toBe(3)
    expect(run.startTime).toBe(1_000)
    expect(run.endTime).toBe(7_000)
  })

  it('leaves a non-finite edge card time undefined instead of inventing a bound', () => {
    const turn = testTurn(1)
    const missingStart = [
      relayNode(turn, 1, { time: Number.NaN }),
      relayNode(turn, 2, { time: 2_000 }),
      relayNode(turn, 3, { time: 3_000 }),
    ]
    const first = fold(snapshotOf(missingStart, [turn])).get(missingStart[0]!.key)
    expect(first?.startTime).toBeUndefined()
    expect(first?.endTime).toBe(3_000)

    const missingEnd = [
      relayNode(turn, 1, { time: 1_000 }),
      relayNode(turn, 2, { time: 2_000 }),
      relayNode(turn, 3, { time: Number.NaN }),
    ]
    const last = fold(snapshotOf(missingEnd, [turn])).get(missingEnd[0]!.key)
    expect(last?.startTime).toBe(1_000)
    expect(last?.endTime).toBeUndefined()
  })

  it('does not fold an open turn or a manually opened whole-Turn detail', () => {
    const openTurn = testTurn(1, { closed: false })
    const openNodes = [relayNode(openTurn, 1), relayNode(openTurn, 2), relayNode(openTurn, 3)]
    expect(fold(snapshotOf(openNodes, [openTurn])).size).toBe(0)

    const turn = testTurn(1)
    const nodes = [
      turnProcessNode(turn, 0.5, { answerStep: 2, answerAnchorSeq: 10 }),
      relayNode(turn, 1), relayNode(turn, 2), relayNode(turn, 3),
    ]
    const snapshot = snapshotOf(nodes, [turn])
    expect(fold(snapshot).size).toBe(3)
    expect(fold(snapshot, { turnProcesses: [{ turn: 1, answerStep: 2 }] }).size).toBe(0)
    expect(fold(snapshot, { turnProcesses: [{ turn: 1, answerStep: 2, collapsed: true }] }).size).toBe(3)
    expect(fold(snapshot, { turnProcesses: [{ turn: 1, answerStep: 1 }] }).size).toBe(3)
  })

  it('defers the latest exchange under next-input timing, with or without a whole-Turn control', () => {
    const first = testTurn(1)
    const latest = testTurn(2)
    const firstNodes = [
      userNode(first, 1), turnProcessNode(first, 1.5), relayNode(first, 2), relayNode(first, 3), relayNode(first, 4),
    ]
    const latestNodes = [
      userNode(latest, 10), turnProcessNode(latest, 10.5), relayNode(latest, 11), relayNode(latest, 12), relayNode(latest, 13),
    ]
    const withControl = snapshotOf([...firstNodes, ...latestNodes], [first, latest])
    expect(fold(withControl).size).toBe(6)
    const deferred = fold(withControl, { deferCollapse: true })
    expect(deferred.size).toBe(3)
    expect(deferred.has(firstNodes[2]!.key)).toBe(true)
    expect(deferred.has(latestNodes[2]!.key)).toBe(false)

    const firstPlain = [
      userNode(first, 1), relayNode(first, 2), relayNode(first, 3), relayNode(first, 4),
    ]
    const latestPlain = [
      userNode(latest, 10), relayNode(latest, 11), relayNode(latest, 12), relayNode(latest, 13),
    ]
    const withoutControl = snapshotOf([...firstPlain, ...latestPlain], [first, latest])
    expect(fold(withoutControl).size).toBe(6)
    const deferredPlain = fold(withoutControl, { deferCollapse: true })
    expect(deferredPlain.size).toBe(3)
    expect(deferredPlain.has(firstPlain[1]!.key)).toBe(true)
    expect(deferredPlain.has(latestPlain[1]!.key)).toBe(false)
  })

  it.each(['aborted', 'interrupted', 'error'] as const)('folds terminal %s turns unless a visible error row splits them', (reason) => {
    const turn = testTurn(1, { reason: testTurnEndReason(reason) })
    const plain = [turnProcessNode(turn, 0.5), relayNode(turn, 1), relayNode(turn, 2), relayNode(turn, 3)]
    expect(fold(snapshotOf(plain, [turn])).size).toBe(3)

    const split = [
      turnProcessNode(turn, 0.5),
      relayNode(turn, 1), relayNode(turn, 2), relayNode(turn, 3),
      turnErrorNode(turn, 4),
      relayNode(turn, 5), relayNode(turn, 6), relayNode(turn, 7),
    ]
    const runs = fold(snapshotOf(split, [turn]))
    expect(runs.size).toBe(6)
    expect(runs.get(split[1]!.key)?.received).toBe(3)
    expect(runs.get(split[5]!.key)?.received).toBe(3)
    expect(runs.get(split[1]!.key)).not.toBe(runs.get(split[5]!.key))
    expect(runs.has(split[4]!.key)).toBe(false)

    const shortTail = [
      turnProcessNode(turn, 0.5), relayNode(turn, 1), relayNode(turn, 2), turnErrorNode(turn, 3), relayNode(turn, 4),
    ]
    expect(fold(snapshotOf(shortTail, [turn])).size).toBe(0)
  })

  it('splits on visible replies, user interjections, turn triggers, and unrecognized visible rows', () => {
    const turn = testTurn(1)
    const around = (middle: ChatConversationViewNode) => [
      relayNode(turn, 1), relayNode(turn, 2), relayNode(turn, 3), middle,
      relayNode(turn, 5), relayNode(turn, 6), relayNode(turn, 7),
    ]
    const splits = [
      around(assistantNode(turn, 4, { text: 'visible reply' })),
      around(steeringNode(turn, 4)),
      around(userNode(turn, 4, { groupTree: 'input' })),
      around(relayTriggerNode(turn, 4)),
      around(unknownNode(turn, 4)),
      around(unknownRelayNode(turn, 4)),
    ]
    for (const nodes of splits) {
      const runs = fold(snapshotOf(nodes, [turn]))
      expect(runs.size).toBe(6)
      const first = runs.get(nodes[0]!.key)
      const second = runs.get(nodes[4]!.key)
      expect(first?.received).toBe(3)
      expect(second?.received).toBe(3)
      expect(first).not.toBe(second)
      expect(runs.has(nodes[3]!.key)).toBe(false)
    }
  })

  it('leaves one- and two-row edges unfolded around a visible separator', () => {
    const turn = testTurn(1)
    const twoThenThree = [
      relayNode(turn, 1), relayNode(turn, 2), assistantNode(turn, 3, { text: 'reply' }),
      relayNode(turn, 4), relayNode(turn, 5), relayNode(turn, 6),
    ]
    const runs = fold(snapshotOf(twoThenThree, [turn]))
    expect(runs.size).toBe(3)
    expect(runs.has(twoThenThree[0]!.key)).toBe(false)
    expect(runs.get(twoThenThree[3]!.key)?.received).toBe(3)

    const threeThenTwo = [
      relayNode(turn, 1), relayNode(turn, 2), relayNode(turn, 3), assistantNode(turn, 4, { text: 'reply' }),
      relayNode(turn, 5), relayNode(turn, 6),
    ]
    const tailRuns = fold(snapshotOf(threeThenTwo, [turn]))
    expect(tailRuns.size).toBe(3)
    expect(tailRuns.get(threeThenTwo[0]!.key)?.received).toBe(3)
    expect(tailRuns.has(threeThenTwo[4]!.key)).toBe(false)
  })

  it('skips hidden process and reasoning rows while keeping that content attached to the run', () => {
    const turn = testTurn(1)
    const nodes = [
      userNode(turn, 1),
      turnProcessNode(turn, 0.5, { controlAnchorSeq: 5, processStartSeq: 5, answerAnchorSeq: 12, answerStep: 2, toolCallCount: 1 }),
      relayNode(turn, 2), relayNode(turn, 3),
      toolCallNode(turn, 5),
      assistantNode(turn, 6, { reasoning: 'hidden thinking', step: 1 }),
      relayNode(turn, 8), relayNode(turn, 9),
      assistantNode(turn, 12, { text: 'final answer', step: 2 }),
    ]
    const runs = fold(snapshotOf(nodes, [turn]))
    expect(runs.size).toBe(4)
    const run = runs.get(nodes[2]!.key)
    expect(run).toBeDefined()
    if (run === undefined) return
    expect(run.received).toBe(4)
    expect(run.firstKey).toBe(nodes[2]!.key)
    expect(runs.has(nodes[4]!.key)).toBe(false)
    expect(runs.has(nodes[5]!.key)).toBe(false)
    expect(runs.has(nodes[8]!.key)).toBe(false)
  })

  it('keeps non-final replies folded away with keepReplies=false and lets them split with keepReplies=true', () => {
    const turn = testTurn(1)
    const nodes = [
      userNode(turn, 1),
      turnProcessNode(turn, 0.5, { controlAnchorSeq: 2, processStartSeq: 2, answerAnchorSeq: 8, answerStep: 2, messageCount: 1 }),
      relayNode(turn, 2), relayNode(turn, 3), relayNode(turn, 4),
      assistantNode(turn, 5, { text: 'intermediate reply', step: 1 }),
      relayNode(turn, 6), relayNode(turn, 7),
      assistantNode(turn, 8, { text: 'final answer', step: 2 }),
    ]
    const snapshot = snapshotOf(nodes, [turn])
    const folded = fold(snapshot, { keepReplies: false })
    expect(folded.size).toBe(5)
    expect(folded.get(nodes[2]!.key)?.received).toBe(5)
    const visible = fold(snapshot, { keepReplies: true })
    expect(visible.size).toBe(3)
    expect(visible.get(nodes[2]!.key)?.received).toBe(3)
    expect(visible.has(nodes[6]!.key)).toBe(false)
  })

  it('splits on a visible whole-Turn control row between relay runs', () => {
    const turn = testTurn(1, { reason: testTurnEndReason('error') })
    const nodes = [
      relayNode(turn, 1), relayNode(turn, 2), relayNode(turn, 3),
      turnProcessNode(turn, 4, { controlAnchorSeq: 4 }),
      relayNode(turn, 5), relayNode(turn, 6), relayNode(turn, 7),
    ]
    const snapshot = snapshotOf(nodes, [turn])
    const runs = fold(snapshot)
    expect(snapshot.order).toEqual([
      nodes[0]!.key, nodes[1]!.key, nodes[2]!.key, nodes[3]!.key,
      nodes[4]!.key, nodes[5]!.key, nodes[6]!.key,
    ])
    expect(runs.size).toBe(6)
    expect(runs.get(nodes[0]!.key)?.received).toBe(3)
    expect(runs.get(nodes[4]!.key)?.received).toBe(3)
    expect(runs.get(nodes[0]!.key)).not.toBe(runs.get(nodes[4]!.key))
    expect(runs.has(nodes[3]!.key)).toBe(false)
  })

  it('skips a folded process group between relays and splits on a visible process group', () => {
    const turn = testTurn(1)
    const nodes = [
      userNode(turn, 1),
      turnProcessNode(turn, 0.5, { controlAnchorSeq: 5, processStartSeq: 5, answerAnchorSeq: 12, answerStep: 2, toolCallCount: 1 }),
      relayNode(turn, 2), relayNode(turn, 3), relayNode(turn, 4),
      toolCallNode(turn, 5),
      relayNode(turn, 8), relayNode(turn, 9), relayNode(turn, 10),
      assistantNode(turn, 12, { text: 'final answer', step: 2 }),
    ]
    const snapshot = snapshotOf(nodes, [turn])
    const foldedEntries = groupedEntries(snapshot, [nodes[5]!.key])
    const foldedRuns = relayRuns(foldedEntries, snapshot.nodes, relayRunOptions())
    expect(foldedRuns.size).toBe(6)
    expect(foldedRuns.get(nodes[2]!.key)?.received).toBe(6)

    const failedTurn = testTurn(1, { reason: testTurnEndReason('error') })
    const failedNodes = [
      userNode(failedTurn, 1),
      relayNode(failedTurn, 2), relayNode(failedTurn, 3), relayNode(failedTurn, 4),
      toolCallNode(failedTurn, 5),
      relayNode(failedTurn, 8), relayNode(failedTurn, 9), relayNode(failedTurn, 10),
    ]
    const failedSnapshot = snapshotOf(failedNodes, [failedTurn])
    const visibleGroupEntries = groupedEntries(failedSnapshot, [failedNodes[4]!.key])
    const splitRuns = relayRuns(visibleGroupEntries, failedSnapshot.nodes, relayRunOptions())
    expect(splitRuns.size).toBe(6)
    expect(splitRuns.get(failedNodes[1]!.key)?.received).toBe(3)
    expect(splitRuns.get(failedNodes[5]!.key)?.received).toBe(3)
    expect(splitRuns.get(failedNodes[1]!.key)).not.toBe(splitRuns.get(failedNodes[5]!.key))
  })

  it('splits at Turn boundaries even when relay rows are adjacent across Turns', () => {
    const first = testTurn(1)
    const second = testTurn(2)
    const nodes = [
      relayNode(first, 1), relayNode(first, 2), relayNode(first, 3),
      relayNode(second, 10), relayNode(second, 11), relayNode(second, 12),
    ]
    const runs = fold(snapshotOf(nodes, [first, second]))
    expect(runs.size).toBe(6)
    const firstRun = runs.get(nodes[0]!.key)
    const secondRun = runs.get(nodes[3]!.key)
    expect(firstRun?.received).toBe(3)
    expect(secondRun?.received).toBe(3)
    expect(firstRun?.endTime).toBe(nodes[2]!.data.time)
    expect(secondRun?.startTime).toBe(nodes[3]!.data.time)
    expect(firstRun).not.toBe(secondRun)

    const short = [
      relayNode(first, 1), relayNode(first, 2),
      relayNode(second, 10), relayNode(second, 11),
    ]
    expect(fold(snapshotOf(short, [first, second])).size).toBe(0)
  })

  it('keeps the run identity stable when older history prepends a member, and reflects a new tail', () => {
    const turn = testTurn(1)
    const tail = [relayNode(turn, 10), relayNode(turn, 11), relayNode(turn, 12)]
    const initial = fold(snapshotOf(tail, [turn]))
    const id = initial.get(tail[0]!.key)?.id
    expect(id).toBeDefined()

    const prepended = [relayNode(turn, 9), ...tail]
    const extended = fold(snapshotOf(prepended, [turn]))
    const run = extended.get(prepended[0]!.key)
    expect(run).toBeDefined()
    expect(run?.id).toBe(id)
    expect(run?.firstKey).toBe(prepended[0]!.key)
    expect(run?.received).toBe(4)
    expect(extended.get(tail[2]!.key)).toBe(run)

    const appended = [...tail, relayNode(turn, 13)]
    const next = fold(snapshotOf(appended, [turn]))
    expect(next.get(tail[0]!.key)?.id).not.toBe(id)
  })

  it('recounts a send receipt update in place while keeping the same run identity', () => {
    const turn = testTurn(1)
    const prefix = [relayNode(turn, 1), relayNode(turn, 2)]
    const pending = [...prefix, sendNode(turn, 3, { state: 'pending', callId: 'send-1' })]
    const before = fold(snapshotOf(pending, [turn]))
    const run = before.get(prefix[0]!.key)
    expect(run?.sent).toBe(1)
    expect(run?.failed).toBe(0)
    expect(run?.id).toBeDefined()

    const failed = [...prefix, sendNode(turn, 3, { state: 'failed', callId: 'send-1' })]
    const afterFailure = fold(snapshotOf(failed, [turn]))
    expect(afterFailure.get(prefix[0]!.key)?.sent).toBe(1)
    expect(afterFailure.get(prefix[0]!.key)?.failed).toBe(1)
    expect(afterFailure.get(prefix[0]!.key)?.id).toBe(run?.id)

    const accepted = [...prefix, sendNode(turn, 3, { state: 'ok', callId: 'send-1' })]
    const afterAcceptance = fold(snapshotOf(accepted, [turn]))
    expect(afterAcceptance.get(prefix[0]!.key)?.sent).toBe(1)
    expect(afterAcceptance.get(prefix[0]!.key)?.failed).toBe(0)
    expect(afterAcceptance.get(prefix[0]!.key)?.id).toBe(run?.id)
  })

  it('counts result-only sends and folds closed incomplete Turns that lack a load-start and a control', () => {
    const complete = testTurn(1)
    const incomplete = { ...testTurn(1), start: undefined }
    const first = relayNode(incomplete, 1)
    const second = relayNode(incomplete, 2)
    const resultOnly = [
      first, second,
      sendNode(incomplete, 3, { state: 'result-only', time: 3_000 }),
    ]
    const runs = fold(snapshotOf(resultOnly, [incomplete]))
    expect(runs.size).toBe(3)
    const run = runs.get(first.key)
    expect(run?.received).toBe(2)
    expect(run?.sent).toBe(1)
    expect(run?.failed).toBe(0)
    expect(run?.startTime).toBe(first.data.time)
    expect(run?.endTime).toBe(3_000)

    const completeSnapshot = snapshotOf(
      [relayNode(complete, 1), relayNode(complete, 2), relayNode(complete, 3)],
      [complete],
    )
    expect(fold(completeSnapshot).size).toBe(3)
  })
})
