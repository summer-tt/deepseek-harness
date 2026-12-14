/**
 * Scoped data for one historical reading region rendered by the ordinary Chat flow.
 *
 * The flow receives its stores through the slot injection face, which is keyed by Session
 * id. A historical region and the live window belong to the *same* Session, so injection
 * cannot distinguish them and the region cannot receive different data that way. This
 * context is the smallest way to hand the same shared consumers a second, independent set
 * of stores without widening any public slot or changing ordinary key resolution.
 */
import { createContext, useContext, type ReactNode } from 'react'
import type { ConversationGroupedView } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ProcessGroupData } from '../contract/process-groups.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import type {
  ChatFlowSlotProps, UseChat, UseChatNode, UseChatNodeProcess,
} from '../contract/slots.ts'

/** The stores one Chat flow reads, scoped to the window it renders. */
export interface ChatFlowScope {
  readonly useChat: UseChat
  readonly useChatNode: UseChatNode
  readonly useChatNodeBottom: ChatFlowSlotProps['useChatNodeBottom']
  readonly useChatNodeProcess: UseChatNodeProcess
  readonly useChatGroup: ChatFlowSlotProps['useChatGroup']
  readonly grouped: ConversationGroupedView<ProcessGroupData> | undefined
  readonly nodeStore: ChatSnapshot['nodes']
}

const SCOPE = createContext<ChatFlowScope | undefined>(undefined)

/**
 * @param props - one scope and the subtree that renders it.
 * @returns the subtree with that scope visible to a Chat flow.
 */
export function ChatFlowScopeProvider({ scope, children }: {
  readonly scope: ChatFlowScope
  readonly children: ReactNode
}): ReactNode {
  return <SCOPE.Provider value={scope}>{children}</SCOPE.Provider>
}

/** @returns The scope this flow was rendered under, or undefined for the live window. */
export function useChatFlowScope(): ChatFlowScope | undefined {
  return useContext(SCOPE)
}
