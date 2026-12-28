/**
 * Decorator render loop: portals every decorator node's React face into its
 * host element (what @lexical/react's composer does internally, scoped to
 * this composer's needs). Chip DOM identity rides the NodeKey — text edits
 * around a chip never remount its portal.
 */
import * as React from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'
import type { LexicalEditor, NodeKey } from 'lexical'
import { SessionChip, type SessionChipActions } from './SessionChip.tsx'
import { ReferenceChip, type ReferenceChipProps } from './ReferenceChip.tsx'

/** Portal-loop props. */
export interface DecoratorPortalsProps {
  /** The bound editor; null (no-session) renders nothing. */
  readonly editor: LexicalEditor | null
  readonly sessionActions?: SessionChipActions | undefined
}

/**
 * Render every decorator's React face into its editor host element.
 * @param props - the editor to observe.
 * @returns the live portal set.
 */
export function DecoratorPortals({ editor, sessionActions }: DecoratorPortalsProps): ReactNode {
  const [decorators, setDecorators] = React.useState<Record<NodeKey, React.JSX.Element>>(
    () => editor === null ? {} : editor.getDecorators<React.JSX.Element>(),
  )
  React.useLayoutEffect(() => {
    if (editor === null) return
    setDecorators(editor.getDecorators<React.JSX.Element>())
    return editor.registerDecoratorListener<React.JSX.Element>((next) => { setDecorators(next) })
  }, [editor])
  if (editor === null) return null
  return (
    <>
      {Object.entries(decorators).map(([key, jsx]) => {
        const el = editor.getElementByKey(key)
        if (!el) return null
        if (sessionActions && jsx.type === ReferenceChip && React.isValidElement<ReferenceChipProps>(jsx) && jsx.props.sessionWire) {
          return createPortal(<SessionChip editor={editor} nodeKey={key} actions={sessionActions}
            wire={jsx.props.sessionWire} label={jsx.props.label} />, el, key)
        }
        return createPortal(jsx, el, key)
      })}
    </>
  )
}
