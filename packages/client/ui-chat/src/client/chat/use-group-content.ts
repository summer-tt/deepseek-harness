/** Lifetime of detail content inside a stable, searchable Chat row. */
import { useCallback, useState } from 'react'

/**
 * Keep a visible subtree through its closing animation. Cancelled folds never commit a hide.
 * @param hidden - requested visibility of the row or its enclosing group.
 * @param preserve - retain already mounted content for live controls and stateful replies.
 * @returns whether to render the content and the callback for a committed hide.
 */
export function useGroupContent(hidden: boolean, preserve: boolean): { mounted: boolean; onHidden: () => void } {
  const [phase, setPhase] = useState<'absent' | 'visible' | 'hidden'>(hidden ? 'absent' : 'visible')
  if (!hidden && phase !== 'visible') setPhase('visible')
  const onHidden = useCallback(() => {
    setPhase(current => current === 'visible' ? 'hidden' : current)
  }, [])
  return { mounted: !hidden || phase === 'visible' || (preserve && phase === 'hidden'), onHidden }
}
