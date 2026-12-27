import type { HTMLAttributes } from 'react'
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular } from './icons/index.tsx'
import { modalSelector } from './useModalLayer.ts'
import { observeComposition } from './keyboard-composition.ts'
import css from './ImageLightbox.module.css'

/** Lightbox strings the owner resolves from its own locale namespace. */
export interface ImageLightboxLabels {
  /** Accessible name of the preview dialog. */
  dialog: string
  /** Accessible label of the close control. */
  close: string
}

/**
 * Document-level original-image preview opened from an attachment or thumbnail.
 * Closes on Escape, backdrop press, or the close control, and restores focus
 * to the opener on unmount. Rendered through a body portal: an opener inside
 * a transformed or filtered ancestor would otherwise trap the fixed backdrop
 * in that ancestor's box instead of covering the viewport.
 *
 * @param props.src - the original image URL.
 * @param props.alt - the image's alt text.
 * @param props.labels - dialog and close-control strings.
 * @param props.contextMenuProps - optional original-image gesture bindings.
 * @param props.onClose - dismiss callback owned by the opener.
 * @param props.restoreFocus - optional return to a draft selection instead of the invoking control.
 * @param props.gallery - optional multi-image navigation and localized control labels.
 * @param props.onShortcut - optional direct image selection from a keyboard shortcut.
 * @returns the modal preview dialog.
 */
export function ImageLightbox({ src, alt, labels, onClose, contextMenuProps, restoreFocus, gallery, onShortcut }: {
  src: string
  alt: string
  labels: ImageLightboxLabels
  onClose: () => void
  restoreFocus?: (() => void) | undefined
  onShortcut?: ((event: KeyboardEvent) => void) | undefined
  gallery?: {
    position: string
    previous: string
    next: string
    hint: string
    step: (direction: -1 | 1) => void
  } | undefined
  contextMenuProps?: Pick<HTMLAttributes<HTMLElement>, 'onContextMenu' | 'onKeyDown' | 'tabIndex'> | undefined
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const dialog = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    return () => {
      if (restoreFocus) restoreFocus()
      else opener?.focus()
    }
  }, [restoreFocus])

  useEffect(() => {
    const composition = observeComposition(document)
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || composition.guards(event) || !dialog.current
        || [...document.querySelectorAll(modalSelector)].at(-1) !== dialog.current) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
      if (event.key === 'Tab') {
        event.preventDefault()
        const buttons = [...dialog.current.querySelectorAll('button')]
        const index = buttons.findIndex(button => button === document.activeElement)
        buttons[(index + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus()
        return
      }
      if (gallery && !(event.altKey || event.ctrlKey || event.shiftKey || event.metaKey)
        && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault()
        event.stopPropagation()
        gallery.step(event.key === 'ArrowLeft' ? -1 : 1)
        return
      }
      onShortcut?.(event)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      composition.dispose()
    }
  }, [gallery, onClose, onShortcut])

  return createPortal(
    <div
      className={css.backdrop}
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label={labels.dialog}
    >
      <div className={css.stage} data-gallery={gallery ? '' : undefined} data-hero-preview={restoreFocus ? '' : undefined}>
        <div className={css.mask} aria-hidden="true" onMouseDown={onClose} />
        <img className={css.image} src={src} alt={alt} {...contextMenuProps} />
        <button ref={closeRef} type="button" className={css.close} aria-label={labels.close} onClick={onClose}>
          <IconCloseOutlineRegular size={16} />
        </button>
        {gallery && <>
          <span className={css.position} aria-live="polite">{gallery.position}</span>
          <button type="button" className={css.previous} aria-label={gallery.previous} onClick={() => { gallery.step(-1) }}>
            <IconChevronLeftOutlineRegular size={18} />
          </button>
          <button type="button" className={css.next} aria-label={gallery.next} onClick={() => { gallery.step(1) }}>
            <IconChevronRightOutlineRegular size={18} />
          </button>
          <span className={css.hint}>{gallery.hint}</span>
        </>}
      </div>
    </div>,
    document.body,
  )
}
