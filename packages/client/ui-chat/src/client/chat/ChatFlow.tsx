/** Ordered Chat rows, local echoes, and running status share the flow slot's parent. */
import { memo, type ReactElement } from 'react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { ChatFlowSlotProps } from '../contract/slots.ts'
import { ChatNodeSeat } from './ChatNodeSeat.tsx'
import { ChatGroupSeat } from './ChatGroupSeat.tsx'
import { PendingSteeringBubble, PendingSubmissionBubble } from './MessageItem.tsx'
import { chatRenderKey } from './render-entry.ts'
import { useChatFlowScope } from './flow-scope.tsx'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import { RunningStatus } from './RunningStatus.tsx'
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
  // A historical region supplies its own stores through the private scope; the live window
  // has none and keeps reading exactly the injected ones.
  const scope = useChatFlowScope()
  const {
    entries, pendingInputs, lastInputTurn, deferCollapse,
    useSession, usePresentation, useConnectionState, useStore, actions,
    renderSlot, renderFactorySlot, t, useGroupAction, useGroupHeaderAction,
    cwd, openFile, inspectCall, forkAt, loadImage,
  } = props
  // Narrowing once keeps the flow's own declarations free of a union between the two shapes.
  const live = scope === undefined
  const useChat: ChatFlowSlotProps['useChat'] = scope === undefined ? props.useChat : scope.useChat
  const useChatNode: ChatFlowSlotProps['useChatNode'] = scope === undefined ? props.useChatNode : scope.useChatNode
  const useChatNodeBottom: ChatFlowSlotProps['useChatNodeBottom'] = scope === undefined
    ? props.useChatNodeBottom : scope.useChatNodeBottom
  const useChatNodeProcess: ChatFlowSlotProps['useChatNodeProcess'] = scope === undefined
    ? props.useChatNodeProcess : scope.useChatNodeProcess
  const useChatGroup: ChatFlowSlotProps['useChatGroup'] = scope === undefined ? props.useChatGroup : scope.useChatGroup
  const nodeStore: ChatFlowSlotProps['useChat'] extends never ? never : ChatNodeStore = scope === undefined
    ? useChat(snapshot => snapshot.nodes) : scope.nodeStore
  const running = useSession(snapshot => snapshot.running)
  const disconnected = useConnectionState(state => state === 'disconnected' || state === 'connecting')
  // Old rows never carry live activity: the running Turn and its start time belong to the
  // live window, so a historical region reads neither and renders no status row.
  const latestTurnAnchor = live ? useChat(snapshot => snapshot.navigation.items().at(-1)?.anchorKey) : undefined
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
  // A historical region must not offer live-only verbs: `forkAt` is validated against the
  // live Session, so a fork from an old row could name a Turn the live window no longer
  // shows. Omitting it removes the action from the row rather than failing a visible click.
  const seatProps = {
    nodeStore, useChatNode, useChatNodeBottom, useChatNodeProcess, usePresentation,
    useStore, actions, renderSlot, t, useGroupAction, deferCollapse,
    cwd, openFile, inspectCall, loadImage,
    ...(live && forkAt !== undefined ? { forkAt } : {}),
  }
  const liveGroups = props.useConversation(snapshot => live ? snapshot.views.grouped('chat') : undefined)
  const groups = scope === undefined ? liveGroups : scope.grouped
  const { marker, start, end, before, after, memberTarget } = useVirtualFlow(
    entries, nodeStore, groups, props.targetTurn, props.targetKey,
  )
  const rows = entries.slice(start, end).map((entry) => {
    switch (entry.kind) {
      case 'node':
        return <ChatNodeSeat {...seatProps} key={chatRenderKey(entry)} nodeKey={entry.key}
          {...entry.groupPart === undefined ? {} : { groupPart: entry.groupPart }} />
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
