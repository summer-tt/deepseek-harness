/** Ordered Chat rows, local echoes, and running status share the flow slot's parent. */
import { memo, useMemo, type ReactElement } from 'react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { RelayRun } from '../contract/relay-runs.ts'
import type { ChatFlowSlotProps } from '../contract/slots.ts'
import { ChatNodeSeat } from './ChatNodeSeat.tsx'
import { ChatGroupSeat } from './ChatGroupSeat.tsx'
import { PendingSteeringBubble, PendingSubmissionBubble } from './MessageItem.tsx'
import { chatRenderKey } from './render-entry.ts'
import { RunningStatus } from './RunningStatus.tsx'
import { useRelayRuns } from './use-relay-runs.ts'
import { useVirtualFlow } from './virtual-flow.ts'

/** A local submission echo, or a Host-pending steering item without a local submission. */
type PendingInput = ChatFlowSlotProps['pendingInputs'][number]

/** Whether the echo is a local submission rather than a Host-pending steering item. */
function isLocalSubmission(item: PendingInput): item is PendingSubmission {
  return 'requestId' in item
}

/** Whether the echo is a local submission that opens a new Turn. */
function isTranscriptEcho(item: PendingInput): boolean {
  return isLocalSubmission(item) && item.placement === 'transcript'
}

/** Render the flow without adding a DOM parent or changing keyed row positions. */
export const ChatFlow = memo(function ChatFlow(props: ChatFlowSlotProps) {
  const scope = props.useHistoryScope()
  const {
    entries, pendingInputs, lastInputTurn, deferCollapse,
    useSession, usePresentation, useConnectionState, useStore, actions,
    renderSlot, renderFactorySlot, t, useGroupAction, useGroupHeaderAction,
    cwd, openFile, inspectCall, inspectRequest, forkAt, loadImage,
  } = props
  const live = scope === undefined
  const { useChat, useChatNode, useChatNodeBottom, useChatNodeProcess, useChatGroup } = scope ?? props
  const nodeStore = useChat(snapshot => snapshot.nodes)
  const foldCompleted = usePresentation(policy => policy.foldCompletedTurns)
  const keepReplies = usePresentation(policy => policy.foldedReplies === 'all')
  const turnProcesses = useStore(state => state.turnProcesses)
  const standaloneDisclosures = useStore(state => state.expandedDisclosures.standalone)
  const running = useSession(snapshot => snapshot.running)
  const disconnected = useConnectionState(state => state === 'disconnected' || state === 'connecting')
  // Old rows never carry live activity: the running Turn and its start time belong to the
  // live window, so a historical region reads neither and renders no status row.
  const latestTurnAnchor = useChat(snapshot => live ? snapshot.navigation.items().at(-1)?.anchorKey : undefined)
  const runningStartTime = useChatNode(latestTurnAnchor ?? '', (node) => {
    const location = node?.location
    return location?.kind === 'turn' || location?.kind === 'step'
      ? location.turn.status === 'open' ? location.turn.start?.time : undefined
      : undefined
  })
  const latestTurnOpen = useChatNode(latestTurnAnchor ?? '', (node) => {
    const location = node?.location
    return (location?.kind === 'turn' || location?.kind === 'step') && location.turn.status === 'open'
  })
  const holding = live && !running && latestTurnOpen
  const seatProps = {
    nodeStore, useChatNode, useChatNodeBottom, useChatNodeProcess, usePresentation,
    useStore, actions, renderSlot, t, useGroupAction, deferCollapse,
    cwd, openFile, inspectCall, inspectRequest, loadImage,
    forkAt, canFork: live && props.canFork !== false && typeof forkAt === 'function',
  }
  const liveGroups = props.useConversation(snapshot => live ? snapshot.views.grouped('chat') : undefined)
  const groups = scope === undefined ? liveGroups : scope.grouped
  const foldedRuns = useRelayRuns(useChat, entries, nodeStore, {
    live,
    running,
    latestTurnOpen,
    enabled: foldCompleted,
    keepReplies,
    deferCollapse,
    turnProcesses,
  })
  const relayLayout = useMemo(() => {
    if (foldedRuns.size === 0) return { key: '' }
    const runs = new Map<string, RelayRun>()
    for (const run of foldedRuns.values()) runs.set(run.id, run)
    let key = ''
    for (const run of runs.values()) {
      key += `${run.id}|${run.firstKey}|${standaloneDisclosures?.[run.id] === true ? 1 : 0};`
    }
    // A collapsed run keeps one summary line; its hidden members reserve no height before measurement.
    const estimate = (entry: RenderEntry): number => {
      if (entry.kind !== 'node') return 96
      const run = foldedRuns.get(entry.key)
      if (run === undefined || standaloneDisclosures?.[run.id] === true) return 96
      return entry.key === run.firstKey ? 24 : 0
    }
    return { key, estimate }
  }, [foldedRuns, standaloneDisclosures])
  const { marker, start, end, before, after, memberTarget } = useVirtualFlow(
    entries, nodeStore, groups, props.targetTurn, props.targetKey, actions.setDisclosureOpen, relayLayout,
  )
  const rows = entries.slice(start, end).map((entry) => {
    switch (entry.kind) {
      case 'node': {
        const relay = foldedRuns.get(entry.key)
        return <ChatNodeSeat {...seatProps} key={chatRenderKey(entry)} nodeKey={entry.key}
          {...entry.groupPart === undefined ? {} : { groupPart: entry.groupPart }}
          {...relay === undefined ? {} : { relay }} />
      }
      case 'group':
        return <ChatGroupSeat {...seatProps} key={chatRenderKey(entry)} groupKey={entry.key} memberTarget={memberTarget}
          useChatGroup={useChatGroup} useGroupHeaderAction={useGroupHeaderAction} />
      default:
        return assertNever(entry)
    }
  })
  // Transcript echoes open the running Turn and precede the status; steering
  // and Inbox echoes follow it, so the status stays on the running Turn's tail.
  // The first transcript echo opens the next Turn, whose first claim takes the
  // steering already pending ahead of it before that prompt; those echoes lead
  // the same Turn in claim order.
  const firstTranscript = pendingInputs.findIndex(isTranscriptEcho)
  const leadingRows: ReactElement[] = []
  const openingRows: ReactElement[] = []
  const pendingRows: ReactElement[] = []
  for (const [index, item] of pendingInputs.entries()) {
    const row = isLocalSubmission(item)
      ? <PendingSubmissionBubble key={item.requestId} submission={item}
        loadImage={loadImage} renderFactorySlot={renderFactorySlot} t={t} />
      : <PendingSteeringBubble key={item.id} content={item.content}
        loadImage={loadImage} renderFactorySlot={renderFactorySlot} t={t} />
    if (index <= firstTranscript) leadingRows.push(row)
    else if (isTranscriptEcho(item)) openingRows.push(row)
    else pendingRows.push(row)
  }
  const tail = end === entries.length ? entries.at(-1) : undefined
  const node = tail?.kind === 'node' ? nodeStore.get(tail.key) : undefined
  // An empty opening control follows the echoes that lead its Turn.
  // All rows share this keyed list so inserting the control keeps the echoes mounted.
  if (node?.kind === 'turn-process' && node.location.kind === 'turn'
    && node.location.turn.status === 'open' && node.location.turn.turn !== lastInputTurn) {
    rows.splice(rows.length - 1, 0, ...leadingRows.splice(0))
  }
  // Rows enter before the keyed status and echoes after it, so React never moves its DOM node. The
  // running bit and the Turn's end arrive separately: after the bit clears, an open latest Turn keeps
  // the status slot (hidden) until its actions row takes the slot in the same commit.
  return [
    <div key="virtual-head" ref={marker} data-chat-virtual-spacer="before" aria-hidden="true"
      hidden={!before} style={{ height: before, marginTop: 0 }} />,
    ...rows,
    ...after ? [<div key="virtual-tail" data-chat-virtual-spacer="after" aria-hidden="true" style={{ height: after, marginTop: 0 }} />] : [],
    ...leadingRows, ...openingRows,
    ...live && (running || holding) ? [<RunningStatus key="running" startTime={runningStartTime} paused={disconnected}
      holding={holding} t={t} />] : [],
    ...pendingRows,
  ]
})
