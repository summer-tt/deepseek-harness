/** Bind independent disclosure state to a Chat seat's reset source. */
import { useCallback, useState, useSyncExternalStore } from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ChatNodeHookContext, UseDisclosure } from '../contract/slots.ts'

/**
 * Own one initially collapsed disclosure without an external subscription.
 * @param version - reset generation; unchanged generations retain local open state.
 * @returns the open state, an explicit setter, and a toggle action.
 */
export function useDisclosure(version: number | string = 0): ReturnType<UseDisclosure> {
  const [expandedVersion, setExpandedVersion] = useState<number | string | null>(null)
  const expanded = expandedVersion === version
  const setExpanded = useCallback((open: boolean) => {
    setExpandedVersion(open ? version : null)
  }, [version])
  const toggle = useCallback(() => {
    setExpandedVersion(previous => previous === version ? null : version)
  }, [version])
  return { expanded, setExpanded, toggle }
}

/**
 * Bind a Hook without subscribing until a component calls it.
 * @param reset - stable source whose version advances when the seat is hidden by its Turn.
 * @param scope - Session state for restoring named disclosures. Without a scope all state is local.
 * @returns a Hook whose named disclosures share the owning Node's lifetime across remounts.
 */
export function bindDisclosure(
  reset: ObservableSnapshot<number>, scope?: ChatNodeHookContext['disclosureScope'],
): UseDisclosure {
  const subscribe = (listener: () => void) => reset.subscribe(listener)
  const getSnapshot = () => reset.getSnapshot()
  const useLocal = () => useDisclosure(useSyncExternalStore(subscribe, getSnapshot))
  if (scope === undefined) return useLocal
  const { useStore, actions, nodeKey, owner } = scope
  return function useBoundDisclosure(id) {
    const local = useLocal()
    const key = JSON.stringify([nodeKey, id])
    const expanded = useStore(state => state.expandedDisclosures[owner]?.[key] === true)
    const setExpanded = useCallback((open: boolean) => {
      actions.setDisclosureOpen(owner, key, open)
    }, [actions, owner, key])
    const toggle = useCallback(() => { setExpanded(!expanded) }, [expanded, setExpanded])
    return id === undefined ? local : { expanded, setExpanded, toggle }
  }
}
