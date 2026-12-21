/** Recognizes the durable transcript marker emitted by dsh-rewind-plugin 0.25. */

/**
 * Detect a transcript replacement that invalidates cached history.
 * @param event Committed Session event or decoded wire event.
 * @returns Whether the event replaces the transcript range identified by a rewind marker.
 */
export function isHistoryRewindMarker(event: {
  readonly type: string
  readonly data: unknown
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: unknown
}): boolean {
  const { type, data, surfaceOp, sourceEventSeqs } = event
  if (type !== 'user/message' || !record(data) || typeof data.id !== 'string' || data.id.length === 0
    || !record(data.source) || data.source.kind !== 'dsh-rewind') return false
  return record(surfaceOp) && surfaceOp.op === 'replace'
    && Array.isArray(sourceEventSeqs) && sourceEventSeqs.length > 0
    && sourceEventSeqs.every(seq => Number.isSafeInteger(seq) && seq >= 0)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
