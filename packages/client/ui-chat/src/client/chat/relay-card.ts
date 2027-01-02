/** Identify Chat rows that render ordinary relay or root send cards outside process grouping. */
import type { ChatConversationViewNode, ChatNode } from '../contract/chat-nodes.ts'
import { isRelaySource } from '../contract/relay-runs.ts'

/**
 * Whether one Chat node renders a communication card that can join a folded relay run.
 * @param node - Chat view node from the loaded flow.
 * @returns true for accepted relay contexts and root send tool cards.
 */
export function isCommunicationCard(node: ChatConversationViewNode | undefined): boolean {
  if (node === undefined) return false
  const typed = node as ChatNode
  if (typed.kind === 'context') return isRelaySource(typed.data.source)
  if (typed.kind !== 'tool-call') return false
  const name = typed.data.root.name
  return name === 'send_agent_message' || name === 'send_message'
}
