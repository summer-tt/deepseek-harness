import type { Context } from '@deepseek-ai/cordis'
import type { DraftStashRequest, DraftStashValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { callStash, readStashBlob, type StashRow, type StashTarget } from '../stash.ts'
import { temporaryDraftFailure } from './draft-retry.ts'
import { decode, encode, type SharedFile } from './shared-document.ts'
import { encodeChunk } from './shared-files.ts'

interface Destination {
  sessionId: SessionId
  draftGeneration: string
  version: number
  workspaceId: StashTarget['workspaceId']
  requestId: string
}

interface Pending {
  version: number
  claim?: { key: string; workspaceId: StashTarget['workspaceId']; scope?: string | undefined; id: string }
}

/** A target binding owns one transfer. Only the final mutation enters the shared draft writer. */
export interface StashTransfer {
  ctx: Context
  sessionId: SessionId
  target: StashTarget
  scope: string
  version: number
  draftGeneration: string
  authorization: AbortSignal
  signal: AbortSignal
  check(): void
  commit(send: () => Promise<DraftStashValue>, copies?: ReadonlyMap<string, Blob>): Promise<void>
}

async function retry<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try { return await send() } catch (error) {
      signal.throwIfAborted()
      if (attempt >= 2 || !temporaryDraftFailure(error)) throw error
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
        const timer = setTimeout(done, 250 * (attempt + 1))
        signal.addEventListener('abort', done, { once: true })
      })
    }
  }
}

function request(ctx: Context, target: StashTarget, input: DraftStashRequest, signal: AbortSignal) {
  return retry(signal, () => {
    if (!ctx.get('stashDirectory')?.current(target)) throw new Error('Stash access changed')
    return callStash(ctx, input, signal)
  })
}

function destination(t: StashTransfer): Destination {
  return { sessionId: t.sessionId, draftGeneration: t.draftGeneration, version: t.version,
    workspaceId: t.target.workspaceId, requestId: randomUUID() }
}

function receipt(dest: Destination, result: DraftStashValue) {
  const { draft } = result
  if (draft && (draft.generation !== dest.draftGeneration || draft.sessionId !== dest.sessionId
    || !Number.isSafeInteger(draft.version) || draft.version <= dest.version)) throw new Error('Invalid Stash receipt')
  return draft
}

async function checkCommit(ctx: Context, target: StashTarget, dest: Destination, signal: AbortSignal) {
  return receipt(dest, await request(ctx, target, { ...dest, action: 'check' }, signal))
}

/**
 * Save the confirmed session revision. No editor mutation precedes the Host commit.
 * @param t - Confirmed destination and serialized commit path.
 */
export async function stashDraft(t: StashTransfer): Promise<void> {
  const dest = destination(t)
  const input: DraftStashRequest = { ...dest, action: 'stash', ...(t.target.preset ? { preset: t.target.preset } : {}) }
  await t.commit(async () => {
    try { return await request(t.ctx, t.target, input, t.authorization) } catch (error) {
      const draft = await checkCommit(t.ctx, t.target, dest, t.authorization)
      if (!draft) throw error
      return { draft }
    }
  })
}

// Persist identities only. Web Locks keep another tab from checking a live transfer.
// Without cross-tab locking, keep recovery local to the initiating tab.
function locks(): LockManager | undefined { return navigator.locks }
function journal() { return locks() ? localStorage : sessionStorage }
function prefix(scope: string) { return `dsh.unstash.${scope}.` }
async function exclusive(key: string, run: () => Promise<void>) {
  const manager = locks()
  if (!manager) return run()
  await manager.request(key, { ifAvailable: true }, async (lock) => { if (lock) await run() })
}

async function settle(ctx: Context, source: StashTarget, id: string, requestId: string, signal: AbortSignal, committed: boolean) {
  await request(ctx, source, { workspaceId: source.workspaceId, action: committed ? 'finish' : 'release', id, requestId }, signal)
}

/**
 * Reconcile interrupted transfers only for the same owner, generation and source grant.
 * Never repeat a restore or store document content during recovery.
 * @param ctx - Conversation services.
 * @param sessionId - Destination session.
 * @param scope - Active authorization and draft generation namespace.
 * @param draftGeneration - Authorized destination generation.
 * @param signal - Binding lifetime.
 */
export async function recoverUnstash(ctx: Context, sessionId: SessionId, scope: string, draftGeneration: string,
  signal: AbortSignal): Promise<void> {
  const store = journal()
  const start = prefix(scope)
  const keys = Object.keys(store).filter(key => key.startsWith(start))
  if (!keys.length) return
  const directory = ctx.get('stashDirectory')
  const target = directory?.target(sessionId)
  if (!directory || !target) throw new Error('Stash directory unavailable')
  const sources = await directory.sources(sessionId, false, signal)
  await Promise.all(keys.map(key => exclusive(key, async () => {
    const record = store.getItem(key)
    if (!record) return
    const { claim, version } = JSON.parse(record) as Pending
    const requestId = key.slice(start.length)
    const draft = await checkCommit(ctx, target, { sessionId, draftGeneration,
      workspaceId: target.workspaceId, version, requestId }, signal)
    if (claim) {
      const source = sources.find(item => item.key === claim.key && item.workspaceId === claim.workspaceId)
      if (!source || directory.scope(source) !== claim.scope) throw new Error('Stash source unavailable')
      await settle(ctx, source, claim.id, requestId, signal, !!draft)
    }
    store.removeItem(key)
  })))
}

async function copyFile(t: StashTransfer, dest: Destination, row: StashRow, file: SharedFile, check: () => void) {
  const { ctx, target, signal } = t
  const blob = await retry(signal, () => { check(); return readStashBlob(ctx, row, file.blobId, file.size, signal) })
  if (blob.size !== file.size) throw new Error('Invalid Stash attachment size')
  const blobId = randomUUID()
  let offset = 0
  do {
    check()
    const end = Math.min(file.size, offset + 192 * 1024)
    const data = await encodeChunk(blob.slice(offset, end))
    check()
    const reply = await request(ctx, target, { ...dest, action: 'upload', blobId, offset, total: file.size, data }, signal)
    if (reply.blob?.blobId !== blobId || reply.blob.offset !== end || reply.blob.total !== file.size) {
      throw new Error('Unconfirmed Stash attachment')
    }
    offset = end
  } while (offset < file.size)
  return { file: { ...file, blobId, key: blobId }, blob }
}

/**
 * Copy the selected document and each original blob to new destination IDs. Apply never claims the source.
 * @param t - Guarded session binding.
 * @param row - Immutable source identity and attachment count.
 * @param keep - Leave the item available for reuse.
 * @param progress - Number of complete file transfers and expected total.
 */
export async function restoreDraft(t: StashTransfer, row: StashRow, keep: boolean,
  progress: (done: number, total: number) => void): Promise<void> {
  const { ctx, target, signal, authorization } = t
  const { source, id } = row
  const dest = destination(t)
  const check = () => {
    t.check()
    if (!ctx.get('stashDirectory')?.current(source)) throw new Error('Stash source changed')
  }
  const origin = { workspaceId: source.workspaceId, id }
  const result = await request(ctx, source, { ...origin, action: 'read' }, signal)
  check()
  const doc = decode(result.document ?? '')
  if ((!doc.draft.text && !doc.attachments.length) || doc.attachments.length !== row.attachmentCount
    || doc.attachments.some(file => !file.blobId)) throw new Error('Incomplete Stash')
  // A different workspace or preset cannot inherit reference identities or command claims.
  const draft = source.key === target.key && row.preset === target.preset ? doc.draft : { text: doc.draft.text, references: [] }
  const key = prefix(t.scope) + dest.requestId
  await exclusive(key, async () => {
    check()
    const pending: Pending = { version: dest.version }
    const store = journal()
    store.setItem(key, JSON.stringify(pending))
    let committed = false
    let verification: ReturnType<typeof checkCommit> | undefined
    const verify = () => verification ??= checkCommit(ctx, target, dest, authorization)
    try {
      const attachments: SharedFile[] = []
      const copies = new Map<string, Blob>()
      progress(0, doc.attachments.length)
      for (const file of doc.attachments) {
        const copy = await copyFile(t, dest, row, file, check)
        attachments.push(copy.file)
        copies.set(copy.file.key, copy.blob)
        check()
        progress(attachments.length, doc.attachments.length)
      }
      check()
      if (!keep) {
        pending.claim = { key: source.key, workspaceId: source.workspaceId, scope: ctx.get('stashDirectory')?.scope(source), id }
        store.setItem(key, JSON.stringify(pending))
        await request(ctx, source, { ...origin, action: 'claim', requestId: dest.requestId }, signal)
      }
      const input: DraftStashRequest = { ...dest, action: 'restore', ...(target.preset ? { preset: target.preset } : {}),
        document: encode({ draft, attachments }), attachmentCount: attachments.length,
        summary: draft.text.trim().split('\n', 1)[0]?.slice(0, 120) ?? '' }
      await t.commit(async () => {
        check()
        // A cancelled view cannot retract a dispatched write. Resolve its outcome under the original authorization.
        try {
          const value = await request(ctx, target, input, authorization)
          if (!receipt(dest, value)) throw new Error('Missing Stash receipt')
          return value
        } catch (error) {
          const confirmed = await verify()
          if (!confirmed) throw error
          return { draft: confirmed }
        }
      }, copies)
      committed = true
    } finally {
      // A negative check fences late uploads/commits and discards this operation's staging files only.
      if (!committed) committed = !!await verify()
      if (pending.claim) await settle(ctx, source, id, dest.requestId, authorization, committed)
      store.removeItem(key)
    }
  })
}
