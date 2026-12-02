import type { Context } from '@deepseek-ai/cordis'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, IconCloseOutlineRegular,
  FileTypeIcon, fileSizeText, IconEditOutlineRegular, InlineEditor, IconQueueOutlineRegular, IconSendOutlineRegular,
  Button, IconDragHandleOutlineRegular, IconTrashOutlineRegular, Menu, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { QueueAction } from '@deepseek-ai/dsh-api-session-controller/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { UserTextFacts } from '../index.ts'
import { NS } from '../locales.ts'
import type { QueueEditView } from '../contract/queue-edit.ts'
import { canEditQueueRow, noQueueEdit, queueActionsAvailable, type QueueEditor } from './editor.ts'
import css from './QueueDock.module.css'

const EMPTY_QUEUE = [] as const
const QUEUE_TEXT_FACTS: Readonly<Partial<UserTextFacts>> = {
  collapseWhitespace: true,
  trimWhitespace: true,
}

function textOf(content: InboxState['next-turn'][number]['content']): string | null {
  if (!content.every(block => block.type === 'text')) return null
  return content.map(block => block.text).join('')
}

/** Queue operations injected by the session-scoped registration. */
export interface QueueDockInjected {
  updateQueue: (itemId: MessageId, action: QueueAction) => Promise<void>
  beginEdit?: (itemId: MessageId, revision: number, confirmed: boolean) => Promise<boolean>
  hooks: { queueEdit: ObservableSnapshot<QueueEditView> }
  notify: (level: 'info' | 'error', text: string) => void
  /** Resolve one durable queued image into a session-scoped browser URL. */
  loadImage: (attachment: ImageAttachmentRef) => Promise<string>
}

/**
 * Durable references carried by one queued row. Inbox projections are wire data
 * despite their typed face, so an image block without a reference is skipped
 * rather than trusted.
 * @param content - the row's wire content blocks.
 * @returns the row's durable image references in block order.
 */
function queueAttachments(content: InboxState['next-turn'][number]['content']): Array<
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }
  | { readonly type: 'file'; readonly attachment: FileAttachmentRef }
> {
  const attachments: Array<
    | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }
    | { readonly type: 'file'; readonly attachment: FileAttachmentRef }
  > = []
  for (const block of content) {
    if (block.type === 'image') {
      const { attachment } = block as { attachment?: ImageAttachmentRef }
      if (attachment !== undefined) attachments.push({ type: 'image', attachment })
    }
    if (block.type === 'file') {
      const { attachment } = block as { attachment?: FileAttachmentRef }
      if (attachment !== undefined) attachments.push({ type: 'file', attachment })
    }
  }
  return attachments
}

/** Compact file identity used beside queue thumbnails. */
function QueueFile({ attachment, label }: { attachment: FileAttachmentRef; label: string }) {
  return (
    <span className={css.file} aria-label={label} title={attachment.name}>
      <span className={css.fileIcon} aria-hidden><FileTypeIcon path={attachment.name} size={16} /></span>
      <span className={css.fileName}>{attachment.name}</span>
      <span className={css.fileSize}>{fileSizeText(attachment.bytes)}</span>
    </span>
  )
}

/** One durable queued image as a fixed-size thumbnail; a load failure keeps the empty placeholder. */
function QueueThumb({ attachment, loadImage, label }: {
  attachment: ImageAttachmentRef
  loadImage: QueueDockInjected['loadImage']
  label: string
}) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    loadImage(attachment).then(
      (resolved) => { if (alive) setUrl(resolved) },
      () => { /* placeholder retained; the durable transcript surfaces read errors */ },
    )
    return () => { alive = false }
  }, [attachment, loadImage])
  return url === null
    ? <span className={css.thumb} aria-hidden />
    : <img className={css.thumb} src={url} alt={label} />
}

/** Full props of a dock entry: InputZone owner share + session standard kit + global seat + the locale seat. */
export type QueueDockProps = PropsRuntime<'conversation.input.dock'> & InjectFace<QueueDockInjected> & PropsLocale<'conversation'>
  & PropsRenderFactories

/**
 * Queue strip: one item renders directly; multiple items default to a
 * collapsible count header; an empty queue renders nothing. Local queued submissions
 * show sending status and disabled actions until their Host queue rows arrive.
 */
export function QueueDock({
  input, useSession, useProjection, useAccess, updateQueue, beginEdit, useQueueEdit, notify, loadImage, renderFactorySlot, t,
}: QueueDockProps) {
  const inbox = useProjection('inbox') as unknown as InboxState | undefined
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  const queue = useMemo(() => {
    const rows = inbox?.['next-turn'] ?? EMPTY_QUEUE
    const inChat = new Set(pendingSubmissions.filter(item => item.placement === 'transcript').map(item => item.requestId))
    return inChat.size === 0 ? rows : rows.filter(({ source }) => (
      source.kind !== 'user' || !('rpcId' in source) || !inChat.has(source.rpcId)
    ))
  }, [inbox, pendingSubmissions])
  const pendingQueue = useMemo(() => {
    const admitted = new Set(queue.flatMap(({ source }) => (
      source.kind === 'user' && 'rpcId' in source ? [source.rpcId] : []
    )))
    return pendingSubmissions.filter(submission => (
      submission.placement === 'queued' && !admitted.has(submission.requestId)
    ))
  }, [pendingSubmissions, queue])
  const rowCount = queue.length + pendingQueue.length
  const running = useSession(s => s.running)
  const queueMutable = useSession(s => s.subagent === null || s.subagent.address.mode === 'continuable')
  const legacyAllowed = useAccess('session/updateQueue')
  const available = useSession(s => queueActionsAvailable(s, inbox))
  const verified = useSession(s => s.queueRouteIdentity !== undefined)
  const allowed = useAccess('session/updateQueueAdvanced')
  const advanced = available && allowed && beginEdit !== undefined
  const editView = useQueueEdit(state => state)
  const held = inbox?.queueEdit?.itemId
  const moveRows = useMemo(() => queue.filter(row => row.source.kind === 'user' && row.id !== held), [queue, held])
  const revision = inbox?.queueRevision
  const [confirmation, setConfirmation] = useState<{ kind: 'begin' | 'restore'; itemId: MessageId; revision: number }>()
  const [menuId, setMenuId] = useState<MessageId>()
  const menuAnchor = useRef<HTMLButtonElement | null>(null)
  const [drop, setDrop] = useState<{ itemId: MessageId; position: 'before' | 'after' }>()
  const drag = useRef<{ itemId: MessageId; revision: number; startY: number; startX: number; moved: boolean }>(undefined)
  const mutation = useRef(false)
  const suppressHandleClick = useRef(false)
  const [editing, setEditing] = useState<{ id: MessageId; text: string } | null>(null)
  const [busy, setBusy] = useState<MessageId | null>(null)
  const [collapsed, setCollapsed] = useState(true)
  const listId = useId()

  useEffect(() => {
    if (rowCount === 0 && !collapsed) setCollapsed(true)
    if (editing !== null && (!queueMutable || !queue.some(row => row.id === editing.id))) setEditing(null)
  }, [collapsed, editing, queue, queueMutable, rowCount])

  useEffect(() => {
    drag.current = undefined
    setDrop(undefined)
    setMenuId(undefined)
  }, [revision, advanced])

  if (rowCount === 0) return null

  const interactionActive = queueMutable && (editing !== null || busy !== null || held !== undefined)
  const expanded = !collapsed || interactionActive
  const busyQueue = busy !== null || editView.busy
  const beginBusy = busyQueue || editView.retryKind !== undefined || (input.phase !== 'plain' && input.phase !== 'claimed')
  const movable = advanced && moveRows.length > 1
  const listVisible = rowCount === 1 || expanded

  const applyAction = async (
    itemId: MessageId,
    action: QueueAction,
    failure: string,
  ): Promise<boolean> => {
    if (mutation.current) return false
    mutation.current = true
    setBusy(itemId)
    try {
      await updateQueue(itemId, action)
      return true
    } catch (_error) {
      notify('error', failure)
      return false
    } finally {
      mutation.current = false
      setBusy(null)
    }
  }

  const move = async (itemId: MessageId, anchorItemId: MessageId, position: 'before' | 'after', expectedQueueRevision: number): Promise<void> => {
    if (!advanced || busyQueue || itemId === anchorItemId) return
    await applyAction(itemId, { kind: 'move', anchorItemId, position, expectedQueueRevision }, t('queue.moveFailed'))
  }

  const moveAdjacent = (itemId: MessageId, direction: -1 | 1): (void) => {
    if (revision === undefined) return
    const index = moveRows.findIndex(row => row.id === itemId)
    const anchor = moveRows[index + direction]
    if (index !== -1 && anchor !== undefined) void move(itemId, anchor.id, direction === -1 ? 'before' : 'after', revision)
  }

  const dropTarget = (event: PointerEvent<HTMLButtonElement>) => {
    const active = drag.current
    if (active === undefined || active.revision !== revision || !movable) return undefined
    const row = event.currentTarget.ownerDocument.elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('[data-queue-move-row]')
    if (row === null || row === undefined || row.closest('ul')?.id !== listId) return undefined
    const item = queue.find(item => item.id === row.dataset.queueMoveRow && item.id !== active.itemId)
    if (item === undefined) return undefined
    const rect = row.getBoundingClientRect()
    return { itemId: item.id, position: event.clientY < (rect.top + rect.bottom) / 2 ? 'before' as const : 'after' as const }
  }

  const endDrag = (): (void) => {
    drag.current = undefined
    setDrop(undefined)
  }

  const requestEdit = (itemId: MessageId): (void) => {
    if (!advanced || !verified || beginBusy || revision === undefined) return
    if (input.draft !== '' || input.attachmentIds.length > 0 || input.phase === 'claimed') {
      setConfirmation({ kind: 'begin', itemId, revision })
    } else void beginEdit(itemId, revision, true)
  }

  const confirm = (): (void) => {
    if (confirmation === undefined || !advanced) return
    const { kind, itemId, revision: expectedQueueRevision } = confirmation
    setConfirmation(undefined)
    if (kind === 'begin') {
      if (verified && !beginBusy) void beginEdit(itemId, expectedQueueRevision, true)
    } else void applyAction(itemId, { kind: 'restoreEdit', expectedQueueRevision }, t('queue.restoreFailed'))
  }

  const saveEdit = async (): Promise<void> => {
    if (editing === null || !legacyAllowed || editing.text.trim() === '' || editing.id === held) return
    if (await applyAction(
      editing.id,
      { kind: 'edit', content: [{ type: 'text', text: editing.text }] },
      t('queue.editFailed'),
    )) setEditing(null)
  }

  return (
    <div className={css.dock} data-queue-dock="">
      <div className={css.panel}>
        {rowCount > 1 && (
          <button
            type="button"
            className={css.header}
            aria-controls={listId}
            aria-expanded={expanded}
            disabled={interactionActive}
            onClick={() => { setCollapsed(value => !value) }}
          >
            <span className={css.lead} aria-hidden><IconQueueOutlineRegular /></span>
            <span className={css.count}>{t('queue.count', { n: rowCount })}</span>
            {!listVisible && pendingQueue.length > 0 && (
              <span className={css.status} role="status">{t('queue.sending')}</span>
            )}
            <span className={css.chevron} aria-hidden>
              {expanded ? <IconChevronDownOutlineRegular /> : <IconChevronUpOutlineRegular />}
            </span>
          </button>
        )}
        <ul id={listId} className={css.list} hidden={!listVisible}>
          {listVisible && queue.map((row) => {
            const attachments = queueAttachments(row.content)
            const text = textOf(row.content)
            const paused = row.id === held
            const owns = paused && editView.ownedItem === row.id
            const canResume = owns && editView.draft === undefined
            const canMove = movable && row.source.kind === 'user' && !paused
            const enhancedEdit = advanced && verified && canEditQueueRow(row)
            const canEdit = enhancedEdit ? held === undefined : text !== null && legacyAllowed
            return (
              <li key={row.id} className={css.row} data-queue-move-row={canMove ? row.id : undefined}
                data-queue-drop={drop?.itemId === row.id ? drop.position : undefined}>
                {/* Single-item strip has no count header, so the row itself carries the queue glyph. */}
                {rowCount === 1 && <span className={css.lead} aria-hidden><IconQueueOutlineRegular /></span>}
                {canMove && revision !== undefined && (
                  <Tooltip portal label={t('queue.move')} side="bottom" delayMs={500}>
                    <button type="button" className={`${css.action} ${css.handle}`} aria-label={t('queue.move')}
                      aria-haspopup="menu" aria-expanded={menuId === row.id} aria-keyshortcuts="ArrowUp ArrowDown"
                      aria-disabled={busyQueue || undefined}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                        event.preventDefault()
                        event.stopPropagation()
                        moveAdjacent(row.id, event.key === 'ArrowUp' ? -1 : 1)
                      }}
                      onClick={(event) => {
                        if (event.detail > 0 && suppressHandleClick.current) {
                          suppressHandleClick.current = false
                          return
                        }
                        if (busyQueue || mutation.current) return
                        menuAnchor.current = event.currentTarget
                        setMenuId(current => current === row.id ? undefined : row.id)
                      }}
                      onPointerDown={(event) => {
                        if (busyQueue || event.button !== 0 || !event.isPrimary) return
                        suppressHandleClick.current = false
                        drag.current = { itemId: row.id, revision, startX: event.clientX, startY: event.clientY, moved: false }
                        event.currentTarget.setPointerCapture(event.pointerId)
                      }}
                      onPointerMove={(event) => {
                        const active = drag.current
                        if (active?.itemId !== row.id) return
                        if (!active.moved && Math.hypot(event.clientX - active.startX, event.clientY - active.startY) < 5) return
                        active.moved = true
                        suppressHandleClick.current = true
                        setMenuId(undefined)
                        setDrop(dropTarget(event))
                      }}
                      onPointerUp={(event) => {
                        const active = drag.current
                        const target = active?.moved === true ? dropTarget(event) : undefined
                        endDrag()
                        if (active !== undefined && target !== undefined) {
                          void move(active.itemId, target.itemId, target.position, active.revision)
                        }
                      }}
                      onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
                      <IconDragHandleOutlineRegular size={16} />
                    </button>
                  </Tooltip>
                )}
                {menuId === row.id && canMove && (
                  <Menu open anchor={null} anchorRef={menuAnchor} side="top" portal autoFocus compact
                    items={[
                      { id: 'up', label: t('queue.moveUp'), disabled: moveRows[0]?.id === row.id },
                      { id: 'down', label: t('queue.moveDown'), disabled: moveRows.at(-1)?.id === row.id },
                    ]}
                    onSelect={(id) => { setMenuId(undefined); moveAdjacent(row.id, id === 'up' ? -1 : 1) }}
                    onClose={() => { setMenuId(undefined) }} />
                )}
                {paused ? <span className={`${css.preview} ${css.paused}`} role="status">{t('queue.paused')}</span>
                  : editing?.id === row.id
                    ? (
                      <InlineEditor
                        value={editing.text}
                        label={t('queue.edit')}
                        onChange={(text) => { setEditing({ id: row.id, text }) }}
                        onSave={() => { void saveEdit() }}
                        onCancel={() => { setEditing(null) }}
                      />
                    )
                    : (
                      <>
                        {attachments.length > 0 && (
                          <span className={css.attachments}>
                            {attachments.map((item, index) => item.type === 'image'
                              ? (
                                <QueueThumb
                                  key={`${item.attachment.attachmentId}:${index}`}
                                  attachment={item.attachment}
                                  loadImage={loadImage}
                                  label={t('queue.image')}
                                />
                              )
                              : (
                                <QueueFile
                                  key={`${item.attachment.attachmentId}:${item.attachment.name}:${index}`}
                                  attachment={item.attachment}
                                  label={t('queue.file', { name: item.attachment.name })}
                                />
                              ))}
                          </span>
                        )}
                        <span className={css.preview}>{renderFactorySlot('conversation.user.text', {
                          text: row.content.filter(block => block.type === 'text').map(block => block.text).join(''),
                          facts: QUEUE_TEXT_FACTS,
                          interactive: false, ellipsis: true,
                        })}</span>
                      </>
                    )}
                {paused && advanced && revision !== undefined && (canResume || !owns) && (
                  <Button size="sm" variant="ghost" disabled={beginBusy} onClick={() => {
                    if (canResume) requestEdit(row.id)
                    else setConfirmation({ kind: 'restore', itemId: row.id, revision })
                  }}>{t(canResume ? 'queue.resume' : 'queue.restore')}</Button>
                )}
                {!paused && queueMutable && <div className={css.actions}>
                  {editing?.id === row.id
                    ? (
                      <>
                        <Tooltip portal label={t('queue.save')} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.save')}
                            disabled={busyQueue || !legacyAllowed || editing.text.trim() === ''}
                            onClick={() => { void saveEdit() }}
                          >
                            <IconCheckOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip portal label={t('queue.cancelEdit')} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.cancelEdit')}
                            disabled={busy !== null}
                            onClick={() => { setEditing(null) }}
                          >
                            <IconCloseOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                      </>
                    )
                    : (
                      <>
                        <Tooltip portal label={t('queue.edit')} side="bottom" delayMs={500} disabled={!canEdit}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.edit')}
                            title={!canEdit ? t(enhancedEdit ? 'queue.editUnavailable' : 'queue.edit.unsupported') : undefined}
                            disabled={(enhancedEdit ? beginBusy : busyQueue) || !canEdit}
                            onClick={() => {
                              if (enhancedEdit) requestEdit(row.id)
                              else if (text !== null) setEditing({ id: row.id, text })
                            }}
                          >
                            <IconEditOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip portal label={t('queue.remove')} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.remove')}
                            disabled={busyQueue || !legacyAllowed}
                            onClick={() => {
                              void applyAction(
                                row.id,
                                { kind: 'remove' },
                                t('queue.removeFailed'),
                              )
                            }}
                          >
                            <IconTrashOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip portal label={t('queue.steer')} side="bottom" delayMs={500} disabled={!running}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.steer')}
                            title={running ? undefined : t('queue.steer.unavailable')}
                            disabled={busyQueue || !running || !legacyAllowed}
                            onClick={() => {
                              void applyAction(
                                row.id,
                                { kind: 'steer' },
                                t('queue.steerFailed'),
                              )
                            }}
                          >
                            <IconSendOutlineRegular />
                          </button>
                        </Tooltip>
                      </>
                    )}
                </div>}
              </li>
            )
          })}
          {listVisible && pendingQueue.map((submission) => {
            return (
              <li key={submission.requestId} className={`${css.row} ${css.pendingRow}`} data-submission-echo="">
                {rowCount === 1 && <span className={css.lead} aria-hidden><IconQueueOutlineRegular /></span>}
                {submission.attachments.length > 0 && (
                  <span className={css.attachments}>
                    {submission.attachments.map((attachment, index) => attachment.type === 'image'
                      ? (
                        <img
                          key={`${attachment.value.previewUrl}:${index}`}
                          className={css.thumb}
                          src={attachment.value.previewUrl}
                          alt={t('queue.image')}
                        />
                      )
                      : (
                        <QueueFile
                          key={`${attachment.value.attachmentId}:${attachment.value.name}:${index}`}
                          attachment={attachment.value}
                          label={t('queue.file', { name: attachment.value.name })}
                        />
                      ))}
                  </span>
                )}
                <span className={css.preview}>{renderFactorySlot('conversation.user.text', {
                  text: submission.text,
                  facts: QUEUE_TEXT_FACTS,
                  interactive: false, ellipsis: true,
                })}</span>
                <span className={css.status} role="status">{t('queue.sending')}</span>
                {queueMutable && <div className={css.actions}>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.edit')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconEditOutlineRegular size={14} />
                  </button>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.remove')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconTrashOutlineRegular size={14} />
                  </button>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.steer')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconSendOutlineRegular />
                  </button>
                </div>}
              </li>
            )
          })}
        </ul>
      </div>
      <Modal open={confirmation !== undefined} onClose={() => { setConfirmation(undefined) }}
        title={t(confirmation?.kind === 'restore' ? 'queue.restore' : 'queue.edit')}
        closeLabel={t('queue.cancelEdit')}
        description={t(confirmation?.kind === 'restore' ? 'queue.restoreConfirm' : 'queue.draftConfirm')}
        footer={<>
          <Button variant="outline" onClick={() => { setConfirmation(undefined) }}>{t('queue.keepDraft')}</Button>
          <Button variant="primary" disabled={!advanced || beginBusy || (confirmation?.kind === 'begin' && !verified)} onClick={confirm}>
            {t(confirmation?.kind === 'restore' ? 'queue.restore' : 'queue.edit')}
          </Button>
        </>} />
    </div>
  )
}

/**
 * Register queue controls backed by the scoped Conversation service.
 * @param editorFor - resolve the editor for the addressed Session binding.
 * @returns the Queue Dock plugin entry.
 */
export const queueDockEntry = (editorFor?: (id: SessionId) => QueueEditor) => ({
  name: 'conversation-queue-dock',
  inject: ['slots', 'conversation', 'sessions', 'uiConversation'],
  apply(ctx: Context): void {
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
      name: 'conversation.input.dock',
      id: 'queue',
      order: 20,
      locale: NS,
      inject: (sessionId: SessionId): QueueDockInjected => {
        const actx = ctx.sessions.scope(sessionId)
        if (actx === undefined) throw new Error(`queue dock: session "${sessionId}" resolved no scope`)
        const conversation = actx.get('conversation')
        if (conversation === undefined) throw new Error('queue dock: conversation service unavailable')
        const editor = editorFor?.(sessionId)
        return {
          hooks: { queueEdit: editor?.view ?? noQueueEdit },
          ...(editor === undefined ? {} : {
            beginEdit: (itemId: MessageId, revision: number, confirmed: boolean) => editor.begin(itemId, revision, confirmed),
          }),
          updateQueue: (itemId, action) => conversation.updateQueue(itemId, action),
          notify: (level, text) => { conversation.input.for(actx).notify(level, text) },
          loadImage: attachment => ctx.uiConversation.imageUrl(sessionId, attachment),
        }
      },
    }, QueueDock))
  },
})
