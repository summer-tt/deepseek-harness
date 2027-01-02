import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { JsonBlock } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConversationLocationDataStore, ConversationTurnDataMap } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNodeHookContext, ChatNodeOwnerProps, ChatFlowSlotProps, UsePresentation } from '../contract/slots.ts'
import { hasAssistantReplyContent } from '../contract/assistant-content.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import type { RelayRun } from '../contract/relay-runs.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import { isAtOrOutside } from '../contract/group-tree.ts'
import { turnProcessAlwaysOpen } from '../contract/turn-process.ts'
import { turnProcessOpen } from '../stores.ts'
import { hiddenOrCollapsing } from './flow-motion.ts'
import { isCommunicationCard } from './relay-card.ts'
import { stepRunsGrouped } from './step-process.ts'
import { useGroupContent } from './use-group-content.ts'
import { RelaySummary } from './RelaySummary.tsx'
import css from './ChatView.module.css'

interface ChatNodeSeatProps extends ChatNodeOwnerProps {
  readonly nodeKey: string
  /** A replaced Builder must rebind keyed hooks even when references and keys survive. */
  readonly nodeStore: ChatNodeStore
  readonly useChatNode: ChatFlowSlotProps['useChatNode']
  readonly useChatNodeProcess: ChatFlowSlotProps['useChatNodeProcess']
  readonly usePresentation: UsePresentation
  readonly useStore: ChatFlowSlotProps['useStore']
  readonly actions: ChatFlowSlotProps['actions']
  readonly renderSlot: ChatFlowSlotProps['renderSlot']
  readonly t: ChatFlowSlotProps['t']
  readonly useChatNodeBottom: ChatFlowSlotProps['useChatNodeBottom']
  readonly deferCollapse: boolean
  readonly useGroupAction: ChatFlowSlotProps['useGroupAction']
  readonly relay?: RelayRun | undefined
}

type RoutedChatNodeOwner = {
  [Kind in ChatNode['kind']]: ChatNodeOwnerProps & { readonly node: ChatNode<Kind> }
}[ChatNode['kind']]

function turnDataOf(node: ChatNode | undefined): ConversationLocationDataStore<ConversationTurnDataMap> | undefined {
  const location = node?.location
  return location?.kind === 'turn' || location?.kind === 'step' ? location.turn.data : undefined
}

/**
 * Subscribe, apply Turn-process visibility, and dispatch one stable Context key.
 * Policy reads select this seat's own conclusion, so a mode change re-renders
 * only seats whose visibility actually changes.
 */
export const ChatNodeSeat = memo(function ChatNodeSeat({
  nodeKey, groupPart, useChatNode, useChatNodeProcess, usePresentation,
  cwd, openFile, inspectCall, inspectRequest, forkAt, canFork,
  loadImage, useStore, actions, renderSlot, t, useChatNodeBottom, deferCollapse, useGroupAction, relay,
}: ChatNodeSeatProps) {
  const bottom = useChatNodeBottom(nodeKey)
  const node = useChatNode(nodeKey)
  const relayId = relay?.id
  const relayFirst = relay !== undefined && relay.firstKey === nodeKey
  const relayOpen = useStore(state => relayId !== undefined && state.expandedDisclosures.standalone?.[relayId] === true)
  const revealRelay = useCallback(() => {
    if (relayId !== undefined) actions.setDisclosureOpen('standalone', relayId, true)
  }, [actions, relayId])
  const toggleRelay = useCallback(() => {
    if (relayId !== undefined) actions.setDisclosureOpen('standalone', relayId, !relayOpen)
  }, [actions, relayId, relayOpen])
  const routedNode = node as ChatNode | undefined
  const communicationCard = isCommunicationCard(routedNode)
  const location = node?.location
  const renderedTurn = location?.kind === 'turn' || location?.kind === 'step' ? location.turn : undefined
  const turn = renderedTurn?.turn
  const forkFromNode = useCallback<ChatNodeOwnerProps['forkAt']>((seq, boundary = renderedTurn) => {
    if (canFork !== false && boundary?.end?.seq === seq) forkAt(seq, boundary)
  }, [canFork, forkAt, renderedTurn])
  const processPresentation = useChatNodeProcess(nodeKey)
  const processSpec = processPresentation?.spec
  const storedOpen = useStore(state => processSpec !== undefined
    && turnProcessOpen(state, processSpec, bottom === true && deferCollapse))
  const liveProcess = processPresentation !== undefined && !processPresentation.turnClosed
  const interleavedInput = processPresentation?.hasInterleavedInput === true
  const alwaysOpen = liveProcess || interleavedInput || turnProcessAlwaysOpen(routedNode)
  const processOpen = alwaysOpen || storedOpen
  const setOpen = useCallback((open: boolean) => {
    if (processSpec !== undefined && !alwaysOpen) {
      actions.setTurnProcessOpen(processSpec.turn, processSpec.answerStep ?? 0, open)
    }
  }, [actions, processSpec, alwaysOpen])
  const foldCompleted = usePresentation(policy => policy.foldCompletedTurns)
  const keepReplies = usePresentation(policy => policy.foldedReplies === 'all')
  // A loaded end makes a partial historical Turn eligible without its start.
  const processWindowReady = processSpec !== undefined
    && processPresentation !== undefined
    && foldCompleted
    && processPresentation.turn === processSpec.turn
    && (processPresentation.turnStarted || processPresentation.turnClosed)
  // With every reply kept, an Assistant reply stays outside whole-Turn folding; its reasoning remains process content.
  const hasReply = routedNode?.kind === 'assistant-step' && groupPart !== 'reasoning'
    && hasAssistantReplyContent(routedNode.data.blocks)
  const replyRow = keepReplies && hasReply
  const inProcess = routedNode !== undefined && !isAtOrOutside(routedNode, 'turn')
  const ownerKey = inProcess && turn !== undefined ? turn : 'standalone'
  const disclosures = useStore((state) => {
    const open = state.expandedDisclosures[ownerKey]
    if (!open) return undefined
    const prefix = JSON.stringify(nodeKey) + '/'
    const keys = Object.keys(open).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length))
    return keys.length ? JSON.stringify(keys) : undefined
  })
  const processMember = inProcess
    && processWindowReady
    && !replyRow
    && routedNode.anchorSeq >= processSpec.processStartSeq
    && (liveProcess || processSpec.answerAnchorSeq === null || routedNode.anchorSeq < processSpec.answerAnchorSeq
      || (groupPart === 'reasoning' && routedNode.kind === 'assistant-step' && routedNode.data.step === processSpec.answerStep))
  const processAnswer = routedNode !== undefined
    && processWindowReady
    && !liveProcess
    && groupPart !== 'reasoning'
    && routedNode.kind === 'assistant-step'
    && routedNode.data.step === processSpec.answerStep
  const ownsDisclosure = routedNode?.kind === 'turn-process' || processAnswer || replyRow
  const foldable = processWindowReady
    && (liveProcess || processMember || ownsDisclosure)
  const turnProcess = useMemo(() => processSpec === undefined
    ? undefined
    : {
      spec: processSpec,
      foldable,
      hasContent: !interleavedInput && (processSpec.inlineReasoning || (keepReplies
        ? processPresentation?.hasNonReplyProcess === true
        : processPresentation?.hasExternalProcess === true)),
      open: processOpen,
      setOpen,
    }, [
    foldable, interleavedInput, keepReplies, processOpen, processSpec,
    processPresentation?.hasExternalProcess, processPresentation?.hasNonReplyProcess, setOpen,
  ])
  const controllerInactive = routedNode?.kind === 'turn-process'
    && foldCompleted && !foldable
  const processHidden = controllerInactive || (foldable && processMember && !processOpen)
  const revealProcess = useCallback(() => {
    if (processMember) setOpen(true)
  }, [processMember, setOpen])
  const relayClosed = relayId !== undefined && !relayOpen
  const relayMemberHidden = relay !== undefined && !relayFirst && relayClosed
  const relayFirstHidden = relay !== undefined && relayFirst && relayClosed
  const contentHidden = (processHidden && processMember) || relayClosed
  const revealWrapper = useCallback(() => {
    if (relayMemberHidden) revealRelay()
    revealProcess()
  }, [relayMemberHidden, revealRelay, revealProcess])
  const truncatedLabel = useCallback((total: number) => t('json.truncated', { total }), [t])
  const { mounted, onHidden } = useGroupContent(contentHidden, hasReply)
  const wrapperRef = useGroupAction(processHidden || relayMemberHidden, revealWrapper,
    processMember || relayMemberHidden ? onHidden : undefined)
  const revealCard = useCallback(() => {
    if (relayFirstHidden) revealRelay()
  }, [relayFirstHidden, revealRelay])
  const cardRef = useGroupAction(relayFirstHidden, revealCard, relayFirstHidden ? onHidden : undefined)
  const [disclosureReset] = useState(() => createSnapshotStore(0))
  const turnData = turnDataOf(routedNode)
  const hookContext = useMemo<ChatNodeHookContext>(() => ({
    turnData, disclosureReset, useGroupAction, usePresentation,
    disclosureScope: { owner: ownerKey, nodeKey, useStore, actions },
  }), [turnData, disclosureReset, useGroupAction, usePresentation, ownerKey, nodeKey, useStore, actions])
  // Automatic folds bypass setTurnProcessOpen. Focus protection can still veto the hide.
  const reset = useStore(state => processMember && processHidden && turn !== undefined
    && state.expandedDisclosures[turn] !== undefined)
  useEffect(() => {
    if (processMember && processHidden && wrapperRef.current !== null && hiddenOrCollapsing(wrapperRef.current)) {
      disclosureReset.set(disclosureReset.getSnapshot() + 1)
      if (reset && turn !== undefined) actions.resetDisclosures(turn)
    }
  }, [processMember, processHidden, wrapperRef, disclosureReset, actions, reset, turn])
  const turnOpen = routedNode?.location.kind === 'turn' || routedNode?.location.kind === 'step'
    ? routedNode.location.turn.status === 'open'
    : false
  const stepRunsGroupedHere = usePresentation(policy =>
    stepRunsGrouped(policy.stepGrouping, turnOpen, bottom === true && deferCollapse))
  const owner = useMemo<ChatNodeOwnerProps | null>(() => {
    if (node === undefined) return null
    return {
      ...groupPart === undefined ? {} : { groupPart },
      cwd,
      openFile,
      inspectCall,
      inspectRequest,
      forkAt: forkFromNode,
      canFork,
      loadImage,
      turnProcess,
      stepRunsGrouped: stepRunsGroupedHere,
    }
  }, [
    node, groupPart, cwd, openFile, inspectCall, inspectRequest, canFork, forkFromNode,
    loadImage, turnProcess, stepRunsGroupedHere,
  ])
  if (routedNode === undefined || owner === null) return null
  // Runtime dispatch owns the correlation: every Node's discriminant is the
  // keyed-slot entry passed alongside that same Node. TypeScript does not
  // distribute an object containing a union into a union of objects itself.
  const routedOwner = { ...owner, node: routedNode } as RoutedChatNodeOwner
  const flowKey = groupPart === undefined || groupPart === 'response' ? routedNode.key : JSON.stringify([routedNode.key, groupPart])
  const nodeContent = mounted && renderSlot('conversation.chat.node', routedOwner, {
    entryKey: routedNode.kind,
    hookContext,
    fallback: (
      <JsonBlock
        label={t('message.unknownSurface', { type: routedNode.kind })}
        payload={routedNode.data}
        truncatedLabel={truncatedLabel}
      />
    ),
  })
  const relayCardContent = (
    <div key="relay-card" ref={cardRef} className={css.relayCard} data-chat-relay-card="">
      {nodeContent}
    </div>
  )
  const relayChildren = relay !== undefined && relayFirst
    ? [<RelaySummary key="relay-summary" run={relay} open={relayOpen} onToggle={toggleRelay} t={t} />, relayCardContent]
    : [relayCardContent]
  return (
    <div
      ref={wrapperRef}
      className={css.flowItem}
      data-chat-anchor-key={flowKey}
      data-chat-flow-key={flowKey}
      data-chat-paging-anchor={routedNode.kind !== 'turn-process' || undefined}
      data-chat-node-key={routedNode.key}
      data-chat-anchor-seq={routedNode.anchorSeq}
      data-chat-disclosures={disclosures}
      data-chat-disclosure-turn={ownerKey === 'standalone' ? undefined : ownerKey}
      data-chat-turn-start-seq={renderedTurn?.start?.seq}
      data-chat-reading-seq={routedNode.readingSeq === undefined && Number.isSafeInteger(routedNode.anchorSeq)
        ? routedNode.anchorSeq : routedNode.readingSeq ?? undefined}
      data-chat-group-part={groupPart}
      data-chat-flow-kind={routedNode.kind}
      data-chat-turn={turn}
      data-turn-process-member={processMember || undefined}
      data-turn-process-hidden={processHidden || undefined}
    >
      {communicationCard ? relayChildren : nodeContent}
    </div>
  )
})
