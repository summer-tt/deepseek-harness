/** Shared Session bubble glyph: outlined for an identity, filled for a snapshot. */
import type { ReactNode } from 'react'
import { ReferenceIconRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Props for the Session identity or snapshot bubble glyph. */
export interface SessionBubbleIconProps {
  /** `identity` outlines the bubble; `context` includes the snapshot and fills it. */
  readonly mode: 'identity' | 'context'
  /** Rendered glyph edge in CSS pixels; callers with em-based surfaces may override it through CSS. */
  readonly size: number
  /** Optional class for caller-owned sizing and alignment. */
  readonly className?: string | undefined
}

/**
 * Render the Session bubble glyph shared by composer chips and sent user text.
 * @param props - Session mode, pixel size, and optional CSS class.
 * @returns the outlined identity bubble or the filled snapshot bubble.
 */
export function SessionBubbleIcon({ mode, size, className }: SessionBubbleIconProps): ReactNode {
  if (mode === 'context') {
    return <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M8 1a7 7 0 1 1-3.45 13.09L1.3 15l.93-3.05A7 7 0 0 1 8 1ZM5 6.15h6v1.2H5zM5 8.65h3.5v1.2H5z" />
    </svg>
  }
  return <ReferenceIconRegular kind="session" size={size} className={className} />
}
