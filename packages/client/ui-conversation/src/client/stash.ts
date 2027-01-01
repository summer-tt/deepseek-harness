import type { Context } from '@deepseek-ai/cordis'
import type { DraftStashItem, DraftStashRequest, DraftStashValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { SharedDraft } from './input/shared-draft.ts'
import { decode } from './input/shared-document.ts'

/** A routed workspace and the display identity of its Host. Retain object identity for authorization. */
export interface StashTarget {
  workspaceId: WorkspaceId
  host: string
  path: string
  preset?: string
  key: string
}

/** Resolve workspace paths and invalidate results when access changes. */
export interface StashDirectory {
  /**
   * Resolve the active composer destination.
   * @param id - Bound session.
   * @returns An authorized target if available.
   */
  target(id: SessionId): StashTarget | undefined
  /**
   * Enumerate authorized workspaces across connected Hosts.
   * @param id - Destination session.
   * @param current - Restrict by exact absolute path across all Hosts and presets.
   * @param signal - Picker lifetime.
   * @param onPartial - Report failed directory reads.
   * @returns Available routes for listing entries.
   */
  sources(id: SessionId, current: boolean, signal: AbortSignal, onPartial?: () => void): Promise<readonly StashTarget[]>
  /**
   * Recheck an issued route.
   * @param source - Original route object.
   * @returns Whether the grant is still valid.
   */
  current(source: StashTarget): boolean
  /**
   * Identify a grant for interrupted transfer recovery.
   * @param target - Original route object.
   * @returns A scope identifier where available.
   */
  scope(target: StashTarget): string | undefined
  /**
   * Invalidate visible entries when access changes.
   * @param sources - Displayed routes including the destination.
   * @param signal - Lifetime of this page.
   * @param onInvalid - Close and discard the page.
   */
  watch(sources: readonly StashTarget[], signal: AbortSignal, onInvalid: () => void): void
}

/** A list entry bound to its original route, even after reordering. */
export interface StashRow extends DraftStashItem { source: StashTarget }
/** Preview data is scoped to the open menu. */
export interface StashPreview { text: string; images: readonly Blob[]; files: readonly string[] }
/** Operations bound to the composer that opened the menu. */
export interface StashActions {
  target: StashTarget
  list(current: boolean, search: string, limit: number, signal: AbortSignal): Promise<{ rows: StashRow[]; total: number; partial: boolean }>
  watch(rows: readonly StashRow[], signal: AbortSignal, onInvalid: () => void): void
  preview(row: StashRow, signal: AbortSignal): Promise<StashPreview>
  stash(signal?: AbortSignal): Promise<void>
  restore(row: StashRow, keep: boolean, signal: AbortSignal, progress: (done: number, total: number) => void): Promise<void>
  remove(row: StashRow): Promise<void>
  rename(row: StashRow, title: string): Promise<void>
}

/** Protected composer capabilities supplied to the optional Stash actions provider. */
export interface StashBinding {
  /** Bound Session. */
  readonly sessionId: SessionId
  /** Authorized destination captured at invocation. */
  readonly target: StashTarget
  /**
   * Recheck the current destination, route grant, and draft authorization.
   * @param row - Entry whose source route must also remain authorized.
   */
  validate(row?: StashRow): void
  /**
   * Move the confirmed active draft to the bound destination.
   * @param signal - Optional caller cancellation until commit dispatch.
   */
  stash(signal?: AbortSignal): Promise<void>
  /**
   * Restore one entry through the protected transfer and confirmation path.
   * @param row - Selected entry and its original route.
   * @param keep - Apply without consuming the source.
   * @param signal - Cancels the operation until commit dispatch.
   * @param progress - Completed and expected attachment counts.
   */
  restore(row: StashRow, keep: boolean, signal: AbortSignal, progress: (done: number, total: number) => void): Promise<void>
  /**
   * Decode the protected document and read its attachments without accepting revoked routes or truncated chunks.
   * @param row - Selected entry and its original route.
   * @param signal - Preview lifetime.
   * @returns Decoded text, images, and non-image file names.
   */
  readPreview(row: StashRow, signal: AbortSignal): Promise<StashPreview>
}

/** Optional Stash plugin service supplying composer-scoped actions. */
export interface StashActionsProvider {
  /**
   * Bind actions to one composer authorization.
   * @param binding - Protected Session, route, and transfer capabilities.
   * @returns Actions bound to the composer that opened Stash.
   */
  create(binding: StashBinding): StashActions
}

/** Invoke the optional routed endpoint, retaining error codes for transfer recovery. */
export async function callStash(ctx: Context, request: DraftStashRequest, signal?: AbortSignal): Promise<DraftStashValue> {
  signal?.throwIfAborted()
  const remote = ctx.get('sessions')
  if (!remote?.draftStash) throw new Error('Stash unavailable')
  const result = await remote.draftStash(request, signal)
  if (!result.ok) throw Object.assign(new Error('Stash request failed'), { code: result.error.code })
  return result.value
}

function checkSource(ctx: Context, source: StashTarget): void {
  if (!ctx.get('stashDirectory')?.current(source)) throw new Error('Stash access changed')
}

/** Read the immutable attachment in bounded chunks without accepting stale routes or truncated data. */
export async function readStashBlob(ctx: Context, row: StashRow, blobId: string, size: number, signal: AbortSignal): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = []
  let offset = 0
  do {
    checkSource(ctx, row.source)
    const { blob } = await callStash(ctx, { action: 'blob', workspaceId: row.source.workspaceId, id: row.id, blobId, offset }, signal)
    signal.throwIfAborted()
    checkSource(ctx, row.source)
    if (blob?.blobId !== blobId || blob.total !== size || blob.offset !== offset || blob.data === undefined) {
      throw new Error('Invalid Stash attachment')
    }
    const bytes = Uint8Array.from(atob(blob.data), char => char.charCodeAt(0))
    if (bytes.length > 192 * 1024 || offset + bytes.length > size || (size && !bytes.length)) throw new Error('Invalid Stash chunk')
    parts.push(bytes)
    offset += bytes.length
  } while (offset < size)
  return new Blob(parts)
}

/**
 * Bind every operation to the original shell and route, never to a later active tab.
 * @param ctx - Conversation services.
 * @param id - Bound Session.
 * @param resolve - Current shared draft binding, or undefined while the composer is unavailable.
 * @param registration - Optional provider registration lifetime captured by the binding.
 * @returns Actions created by the installed Stash provider, or undefined without one.
 */
export function getStashActions(ctx: Context, id: SessionId, resolve: () => SharedDraft | undefined,
  registration?: AbortSignal): StashActions | undefined {
  const directory = ctx.get('stashDirectory')
  const target = directory?.target(id)
  const draft = resolve()
  const provider = ctx.get('stashActionsProvider')
  if (!directory || !target || !draft || draft.legacy || !provider) return undefined
  const validate = (row?: StashRow): void => {
    registration?.throwIfAborted()
    if (ctx.get('stashActionsProvider') !== provider) throw new Error('Stash registration changed')
    const current = directory?.target(id)
    if (!current || !target || current.key !== target.key || current.preset !== target.preset || resolve() !== draft) {
      throw new Error('Stash target changed')
    }
    checkSource(ctx, target)
    if (row) checkSource(ctx, row.source)
  }
  const combine = (...signals: (AbortSignal | undefined)[]): AbortSignal | undefined => {
    const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
    if (active.length === 0) return undefined
    return active.length === 1 ? active[0] : AbortSignal.any(active)
  }
  return provider.create({
    sessionId: id,
    target,
    validate,
    async stash(signal) {
      validate()
      const merged = combine(registration, signal)
      merged?.throwIfAborted()
      await draft.stash(target, merged)
    },
    async restore(row, keep, signal, progress) {
      validate(row)
      const merged = combine(registration, signal) ?? signal
      merged.throwIfAborted()
      await draft.restoreStash(row, keep, target, merged, progress)
    },
    async readPreview(row, signal) {
      validate(row)
      const result = await callStash(ctx, { workspaceId: row.source.workspaceId, action: 'read', id: row.id }, signal)
      validate(row)
      if (!result.document) throw new Error('Stash unavailable')
      const doc = decode(result.document)
      const images: Blob[] = []
      const files: string[] = []
      for (const file of doc.attachments) {
        if (file.type.startsWith('image/')) {
          const image = await readStashBlob(ctx, row, file.blobId, file.size, signal)
          images.push(image.slice(0, image.size, file.type))
        } else files.push(file.name)
        validate(row)
      }
      signal.throwIfAborted()
      validate(row)
      return { text: doc.draft.text, images, files }
    },
  })
}
