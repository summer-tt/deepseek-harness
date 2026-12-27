import { useLayoutEffect, useState } from 'react'
import { IconArchiveOffOutlineRegular, IconArchiveOutlineRegular, IconChevronUpOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ComposerAttachment, ComposerBarProps } from '../contract/slots.ts'
import type { DraftAttachmentId } from '../contract/input.ts'
import css from './Stash.module.css'

/** @returns The native send glyph used before and after binding. */
export function SendIcon() {
  return <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
    <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" />
  </svg>
}

/**
 * @param props - whether the opening draft is empty.
 * @returns Inactive placeholders with the same geometry as the stash actions.
 */
export function StashPreview({ empty }: { empty: boolean }) {
  return <div className={css.control} inert aria-hidden>
    <button type="button" disabled>{empty ? <IconArchiveOffOutlineRegular size={16} /> : <IconArchiveOutlineRegular size={16} />}</button>
    <button type="button" disabled><IconChevronUpOutlineRegular size={12} /></button>
  </div>
}

/**
 * @param props - browser files, local removal callback and the native attachment renderer.
 * @returns The resident attachment rail without submitting files before allocation.
 */
export function PendingFiles({ files, remove, renderSlot }: Pick<ComposerBarProps, 'renderSlot'> & {
  files: readonly File[]
  remove: (index: number) => void
}) {
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  useLayoutEffect(() => {
    const items = files.map((file, i): ComposerAttachment => {
      const id = String(i) as DraftAttachmentId
      return file.type.startsWith('image/') ? { id, file, kind: 'image', previewUrl: URL.createObjectURL(file) } : { id, file, kind: 'file' }
    })
    setAttachments(previous => items.length || previous.length ? items : previous)
    return () => {
      for (const item of items) if (item.kind === 'image') URL.revokeObjectURL(item.previewUrl)
    }
  }, [files])
  return renderSlot('conversation.input.attachments', {
    attachments, canAcceptDrop: false, uploads: {}, onRemoveAttachment: (id: DraftAttachmentId) => { remove(Number(id)) },
    onRetryFile: () => {}, onAddFiles: () => {}, uploadFailureText: (reason: string) => reason,
  })
}
