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
  stash(): Promise<void>
  restore(row: StashRow, keep: boolean, signal: AbortSignal, progress: (done: number, total: number) => void): Promise<void>
  remove(row: StashRow): Promise<void>
  rename(row: StashRow, title: string): Promise<void>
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

async function listRows(ctx: Context, sources: readonly StashTarget[], search: string, limit: number, signal: AbortSignal) {
  const rows: StashRow[] = []
  let total = 0
  let failures = 0
  let next = 0
  // Fetch only the prefix needed from each ordered stream. Bound simultaneous relay calls across Hosts.
  async function worker() {
    while (next < sources.length) {
      const source = sources[next++]
      if (!source) return
      let cursor: string | undefined
      const found: StashRow[] = []
      let count = 0
      try {
        do {
          checkSource(ctx, source)
          const page = await callStash(ctx, { action: 'list', workspaceId: source.workspaceId,
            ...search ? { search } : {}, ...cursor ? { cursor } : {} }, signal)
          checkSource(ctx, source)
          if (!page.items || (page.cursor && (!page.items.length || page.cursor === cursor))) throw new Error('Invalid Stash page')
          for (const item of page.items) found.push({ ...item, source })
          count = page.total ?? found.length
          cursor = page.cursor
        } while (cursor && found.length < limit)
        total += count
        rows.push(...found.slice(0, limit))
      } catch {
        signal.throwIfAborted()
        failures++
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(sources.length, 6) }, worker))
  signal.throwIfAborted()
  if (failures && failures === sources.length) throw new Error('Stash unavailable')
  for (const source of new Set(rows.map(row => row.source))) checkSource(ctx, source)
  rows.sort((a, b) => b.createdAt - a.createdAt || a.source.key.localeCompare(b.source.key) || a.id.localeCompare(b.id))
  return { rows: rows.slice(0, limit), total, partial: failures > 0 }
}

/** Bind every mutation to the original shell and route, never to a later active tab. */
export function getStashActions(ctx: Context, id: SessionId, resolve: () => SharedDraft | undefined): StashActions | undefined {
  const directory = ctx.get('stashDirectory')
  const target = directory?.target(id)
  const draft = resolve()
  if (!directory || !target || !draft || draft.legacy) return undefined
  function validate(row?: StashRow) {
    const current = directory?.target(id)
    if (!current || !target || current.key !== target.key || current.preset !== target.preset || resolve() !== draft) {
      throw new Error('Stash target changed')
    }
    checkSource(ctx, target)
    if (row) checkSource(ctx, row.source)
  }
  return {
    target,
    async list(current, search, limit, signal) {
      validate()
      const state = { partial: false }
      const sources = await directory.sources(id, current, signal, () => { state.partial = true })
      const result = await listRows(ctx, sources, search.trim(), limit, signal)
      validate()
      return { ...result, partial: state.partial || result.partial }
    },
    watch(rows, signal, onInvalid) {
      directory.watch([...new Set([target, ...rows.map(row => row.source)])], signal, onInvalid)
    },
    async preview(row, signal) {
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
      }
      signal.throwIfAborted()
      validate(row)
      return { text: doc.draft.text, images, files }
    },
    async stash() { validate(); await draft.stash(target) },
    async restore(row, keep, signal, progress) {
      validate(row)
      await draft.restoreStash(row, keep, target, signal, progress)
    },
    async remove(row) {
      validate(row)
      await callStash(ctx, { action: 'delete', workspaceId: row.source.workspaceId, id: row.id })
    },
    async rename(row, title) {
      validate(row)
      await callStash(ctx, { action: 'rename', workspaceId: row.source.workspaceId, id: row.id, title })
    },
  }
}
