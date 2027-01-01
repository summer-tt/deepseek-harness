import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ComposerAttachment, ComposerAttachmentsProps, ComposerImageAttachment,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  IconCloseFillRegular, IconRefreshOutlineRegular, IconWarningOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { AttachmentRail } from '../AttachmentRail.tsx'
import type { AttachmentRailItem } from '../AttachmentRail.tsx'
import { DropOverlay } from '../DropOverlay.tsx'
import { FileCard } from '../FileCard.tsx'
import { ImageLightbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { attachmentRailLabels, dropOverlayLabels, fileCardLabels, lightboxLabels } from './labels.ts'
import { installDocumentDropEvents } from './drop-events.ts'
import { useImageKeyboard } from './image-shortcuts.ts'
import type { ImageNavigationPolicy } from './image-navigation.ts'
import type {
  HostObservable, InjectFace, SnapshotSelectorHook,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './ComposerAttachments.module.css'

/** Rail item retaining its browser-owned attachment for callbacks. */
interface ComposerRailItem extends AttachmentRailItem {
  attachment: ComposerAttachment
}

/** Slot-injected business face of the composer attachment rail. */
export interface ComposerAttachmentsInjected {
  /** Read a file drag owned by this document. */
  readonly readFileDrag: (transfer: DataTransfer) => File | undefined
  /** Active draft image keyboard policy, bound by the renderer as the `useImagePolicy` hook. */
  readonly hooks: {
    readonly imagePolicy: HostObservable<ImageNavigationPolicy | undefined>
  }
}

/** Composer attachment rail props; direct renders without slot injection omit the image policy hook. */
export type ComposerAttachmentsComponentProps =
  & ComposerAttachmentsInput
  & Omit<InjectFace<ComposerAttachmentsInjected>, 'useImagePolicy'>
  & {
    /** Active draft image keyboard policy hook supplied by slot injection. */
    readonly useImagePolicy?: SnapshotSelectorHook<ImageNavigationPolicy | undefined>
  }

/** Direct renders without slot injection run with no registered keyboard policy. */
const useNoImagePolicy: SnapshotSelectorHook<ImageNavigationPolicy | undefined> = select => select(undefined)

/** The owner share and locale seat the attachment rail reads from its slot props. */
type ComposerAttachmentsInput = Pick<ComposerAttachmentsProps,
  | 'attachments' | 'canAcceptDrop' | 'onAddFiles' | 'onRemoveAttachment' | 'uploads' | 'onRetryFile'
  | 'uploadFailureText' | 'dropLimits' | 't' | 'useDocumentPortal' | 'rememberHeroComposer'>

/** One rail item: the pending-file card, or the image thumbnail with its progress and removal. */
function ComposerRailCard({ attachment, uploads, t, uploadFailureText, onRemove, onRetry, onOpenPreview, shortcut, showHints, hero }: {
  readonly shortcut: readonly string[] | undefined
  readonly showHints: boolean
  readonly hero: boolean
  readonly attachment: ComposerAttachment
  readonly uploads: ComposerAttachmentsInput['uploads']
  readonly t: ComposerAttachmentsInput['t']
  readonly uploadFailureText: ComposerAttachmentsInput['uploadFailureText']
  readonly onRemove: ComposerAttachmentsInput['onRemoveAttachment']
  readonly onRetry: ComposerAttachmentsInput['onRetryFile']
  readonly onOpenPreview: (attachment: ComposerImageAttachment) => void
}) {
  const remove = useCallback((): void => { onRemove(attachment.id) }, [attachment.id, onRemove])
  const retry = useCallback((): void => { onRetry(attachment.id) }, [attachment.id, onRetry])
  const upload = uploads[attachment.id]
  if (attachment.kind === 'file') {
    return (
      <FileCard
        name={attachment.file.name || t('file.label')}
        bytes={attachment.file.size}
        state={upload === undefined || upload.status === 'uploading'
          ? 'uploading'
          : upload.status === 'ready' ? 'ready' : 'error'}
        {...upload?.status === 'uploading' && upload.total !== undefined && upload.total > 0
          ? { progress: upload.loaded / upload.total }
          : {}}
        labels={fileCardLabels(t, attachment.file.name)}
        onRemove={remove}
        onRetry={retry}
      />
    )
  }
  // An uploading image shows its progress; a failed upload turns the thumbnail into its retry
  // control, except one the Host refused, which explains why and leaves removal as the way out.
  // The refusal is the only explanation of its warning, so a tap or click also pins it.
  const name = attachment.file.name || t('image.pending')
  const refusal = upload?.status === 'error' && upload.reason !== undefined
    ? uploadFailureText(upload.reason)
    : undefined
  return (
    <div className={css.imageItem}>
      {refusal !== undefined
        ? (
          <Tooltip label={refusal} side="top" delayMs={300} portal openOnClick>
            <button
              type="button"
              className={`${css.thumbnail} ${css.thumbnailFailed} ${css.thumbnailRefused}`}
              aria-label={refusal}
            >
              <img src={attachment.previewUrl} alt="" />
              <span className={css.failureGlyph} aria-hidden><IconWarningOutlineRegular size={16} /></span>
            </button>
          </Tooltip>
        )
        : upload?.status === 'error'
          ? (
            <Tooltip label={t('file.uploadFailed')} side="top" delayMs={300} portal>
              <button
                type="button"
                className={`${css.thumbnail} ${css.thumbnailFailed}`}
                aria-label={t('file.retry', { name })}
                onClick={() => { onRetry(attachment.id) }}
              >
                <img src={attachment.previewUrl} alt="" />
                <span className={css.failureGlyph} aria-hidden><IconRefreshOutlineRegular size={16} /></span>
              </button>
            </Tooltip>
          )
          : (
            <Tooltip label={t('image.openOriginal')} shortcutKeys={shortcut} disabled={!hero} side="top" delayMs={300} portal>
              <button
                type="button"
                className={css.thumbnail}
                title={hero ? undefined : t('image.openOriginal')}
                aria-busy={upload?.status === 'uploading'}
                onMouseDown={hero ? (event) => { if (event.button === 0) event.preventDefault() } : undefined}
                onClick={() => { onOpenPreview(attachment) }}
              >
                <img src={attachment.previewUrl} alt={name} />
              </button>
            </Tooltip>
          )}
      {showHints && shortcut !== undefined && shortcut.length > 0
        && <span className={css.shortcut} aria-hidden>{shortcut.join('')}</span>}
      {upload?.status === 'uploading' && (
        <span className={css.progressTrack} aria-hidden>
          <span
            className={css.progressBar}
            style={upload.total === undefined || upload.total <= 0
              ? undefined
              : { width: `${String(Math.min(1, upload.loaded / upload.total) * 100)}%` }}
          />
        </span>
      )}
      <button
        type="button"
        className={css.remove}
        aria-label={t('image.remove', { name })}
        onClick={() => { onRemove(attachment.id) }}
      >
        <IconCloseFillRegular size={12} />
      </button>
    </div>
  )
}

/** Draft image previews, pending-file cards, drop target, and original-image preview. */
export function ComposerAttachments({
  attachments, canAcceptDrop, onAddFiles, onRemoveAttachment, uploads, onRetryFile, uploadFailureText, dropLimits, t, readFileDrag,
  useDocumentPortal, rememberHeroComposer, useImagePolicy,
}: ComposerAttachmentsComponentProps) {
  const Portal = useDocumentPortal()
  const rail = useRef<HTMLDivElement>(null)
  const [preview, setPreview] = useState<{ id: ComposerImageAttachment['id']; restore: (() => void) | undefined } | null>(null)
  const imagePolicy = (useImagePolicy ?? useNoImagePolicy)(value => value)
  const images = useMemo(() => attachments.filter((item): item is ComposerImageAttachment => item.kind === 'image'), [attachments])
  const current = images.findIndex(image => image.id === preview?.id)
  const image = images[current]
  const hero = rememberHeroComposer !== undefined
  const openPreview = useCallback((item: ComposerImageAttachment) => {
    setPreview({ id: item.id, restore: rememberHeroComposer?.() })
  }, [rememberHeroComposer])
  const selectImage = useCallback((index: number) => {
    const item = images[index]
    if (!item) return
    if (preview) setPreview({ ...preview, id: item.id })
    else openPreview(item)
  }, [images, openPreview, preview])
  const enabled = hero && imagePolicy !== undefined && images.length > 0
  const { showHints, select } = useImageKeyboard(
    rail, imagePolicy, images.length, enabled && preview === null, selectImage,
  )
  const [dragActive, setDragActive] = useState(false)
  const dragDepth = useRef(0)
  const closePreview = useCallback(() => { setPreview(null) }, [])
  useEffect(() => {
    if (preview && !image) setPreview(null)
  }, [image, preview])

  useEffect(() => {
    return installDocumentDropEvents(canAcceptDrop, onAddFiles, dragDepth, setDragActive, readFileDrag)
  }, [canAcceptDrop, onAddFiles, readFileDrag])

  const railItems = useMemo<ComposerRailItem[]>(() => attachments.map(attachment => ({
    id: attachment.id,
    attachment,
  })), [attachments])
  const renderRailItem = useCallback((item: ComposerRailItem) => {
    const index = images.findIndex(candidate => candidate.id === item.id)
    const shortcut = hero && imagePolicy !== undefined && index >= 0 ? imagePolicy.keys(index) : undefined
    return <ComposerRailCard
      hero={hero}
      shortcut={shortcut}
      showHints={showHints}
      attachment={item.attachment}
      uploads={uploads}
      t={t}
      uploadFailureText={uploadFailureText}
      onRemove={onRemoveAttachment}
      onRetry={onRetryFile}
      onOpenPreview={openPreview}
    />
  }, [images, hero, imagePolicy, showHints, onRemoveAttachment, onRetryFile, openPreview, t, uploadFailureText, uploads])

  return (
    <>
      {dragActive && (
        <DropOverlay
          Portal={Portal}
          disabled={!canAcceptDrop}
          labels={dropOverlayLabels(t, canAcceptDrop, dropLimits)}
        />
      )}
      {railItems.length > 0 && (
        <div ref={rail} className={css.rail}>
          <AttachmentRail
            items={railItems}
            labels={attachmentRailLabels(t)}
            renderItem={renderRailItem}
          />
        </div>
      )}
      {preview && image && (
        <ImageLightbox
          src={image.previewUrl}
          alt={image.file.name || t('image.original')}
          labels={lightboxLabels(t)}
          onClose={closePreview}
          restoreFocus={preview.restore}
          onShortcut={enabled ? select : undefined}
          gallery={images.length > 1 ? {
            position: `${String(current + 1)} / ${String(images.length)}`,
            previous: t('image.previous'), next: t('image.next'), hint: t('image.navigationHint'),
            step: (direction) => {
              const target = images[(current + direction + images.length) % images.length]
              if (target) setPreview(state => state === null ? null : { ...state, id: target.id })
            },
          } : undefined}
        />
      )}
    </>
  )
}
