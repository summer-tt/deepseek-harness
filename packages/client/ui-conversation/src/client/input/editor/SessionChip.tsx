/** Local reference actions use the editor occurrence key, never a possibly duplicated title. */
import { useCallback, useMemo, useState } from 'react'
import { $getNodeByKey, HISTORY_PUSH_TAG, type LexicalEditor, type NodeKey } from 'lexical'
import { Menu, ReferenceIconRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  formatSessionIdentityMention, formatSessionReferenceMention, sessionWire, sessionWireId,
} from '@deepseek-ai/dsh-session-reference/grammar'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConversationKey } from '../../locales.ts'
import { $isReferenceChipNode } from './chip-node.tsx'
import { ReferenceChip } from './ReferenceChip.tsx'
import css from './ReferenceChip.module.css'
import referenceCss from './composer-editor.module.css'

/** Localized operations owned by the conversation shell. */
export interface SessionChipActions {
  readonly t: (key: Extract<ConversationKey, `sessionChip.${string}`>) => string
  readonly open: ((id: SessionId) => void) | undefined
}

/** An outlined bubble identifies a Session. A filled bubble includes its snapshot. */
export function SessionChip({ editor, nodeKey, wire, label, actions }: {
  editor: LexicalEditor
  nodeKey: NodeKey
  wire: string
  label: string
  actions: SessionChipActions
}) {
  const [open, setOpen] = useState(false)
  const parsed = useMemo(() => sessionWire(wire), [wire])
  const id = useMemo(() => parsed && sessionWireId(parsed.payload), [parsed])
  const close = useCallback(() => { setOpen(false) }, [])
  const choose = useCallback((action: string): void => {
    setOpen(false)
    if (!parsed || !id) return
    if (action === 'open') {
      actions.open?.(id)
      return
    }
    if (!editor.isEditable() || action === parsed.mode) return
    editor.update(() => {
      const chip = $getNodeByKey(nodeKey)
      if (!$isReferenceChipNode(chip) || chip.getReference() !== wire || !chip.isAttached()) return
      if (action === 'remove') {
        chip.remove()
        return
      }
      if (action !== 'identity' && action !== 'context') return
      const format = action === 'identity' ? formatSessionIdentityMention : formatSessionReferenceMention
      chip.setSessionMention(format({ sessionId: id, label: parsed.label }))
    }, { tag: HISTORY_PUSH_TAG, discrete: true })
  }, [actions, editor, id, nodeKey, parsed, wire])
  if (!parsed || parsed.wire !== wire || !id) {
    return <ReferenceChip label={label} appearance="session" invalid={false} />
  }
  const { t } = actions
  const title = `${label} · ${t(`sessionChip.${parsed.mode}`)}`
  return <Menu open={open} portal side="top" selectedId={parsed.mode} autoFocus
    anchor={<button type="button" className={`${referenceCss.reference} ${css.chip} ${css.session}`}
      data-session-mode={parsed.mode} title={title} aria-label={title} aria-haspopup="menu" aria-expanded={open}
      onClick={() => { if (editor.isEditable()) setOpen(value => !value) }}>
      {parsed.mode === 'context'
        ? <svg className={css.icon} width={14} height={14} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path fillRule="evenodd" d="M8 1a7 7 0 1 1-3.45 13.09L1.3 15l.93-3.05A7 7 0 0 1 8 1ZM5 6.15h6v1.2H5zM5 8.65h3.5v1.2H5z" />
        </svg>
        : <ReferenceIconRegular kind="session" size={14} className={css.icon} />}
      <span className={css.label}>{label}</span>
    </button>}
    items={[
      { id: 'identity', label: t('sessionChip.identity') },
      { id: 'context', label: t('sessionChip.context') },
      { type: 'separator', id: 'divider' },
      { id: 'open', label: t('sessionChip.open'), disabled: !actions.open },
      { id: 'remove', label: t('sessionChip.remove') },
    ]}
    onSelect={choose} onClose={close} />
}
