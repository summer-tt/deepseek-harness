// @vitest-environment jsdom
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { DraftStashRequest, DraftStashValue } from '@deepseek-ai/dsh-api-session-controller/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { DraftAttachmentId } from '../src/client/contract/input.ts'
import type { SessionInputShell } from '../src/client/input/facade.ts'
import { decode, encode, type DraftFrame, type DraftRemote } from '../src/client/input/shared-document.ts'
import { SharedDraft } from '../src/client/input/shared-draft.ts'
import type { AttachmentRegistry } from '../src/client/input/shared-files.ts'
import { recoverUnstash } from '../src/client/input/stash-transfer.ts'
import type { StashRow, StashTarget } from '../src/client/stash.ts'

const target: StashTarget = { key: 'target', host: 'test', path: '/foo', preset: 'B', workspaceId: 'dest' as StashTarget['workspaceId'] }
const source: StashTarget = { ...target, key: 'source', host: 'other', workspaceId: 'src' as StashTarget['workspaceId'] }
const row: StashRow = { source, id: randomUUID(), createdAt: 1, summary: '', preset: 'A', attachmentCount: 2, imageCount: 2 }
const photos = ['first', 'second'].map((name) => {
  const key = randomUUID()
  return { name, type: 'image/png', key, blobId: key, size: 3, loaded: 3 }
})
const bytes = ['AAEC', 'AwQF']
const documentOf = (text: string, attachments = [] as typeof photos) => encode({ draft: { text, references: [] }, attachments })

async function fixture(initial = 'original') {
  const sessionId = randomUUID() as SessionId
  const generation = randomUUID()
  let frame: DraftFrame = { sessionId, generation, version: 5, document: documentOf(initial), attachmentCount: 0,
    summary: '', updatedAt: 1, viewers: 1 }
  const files = new Map<string, string>()
  const uploads = new Map<string, string>()
  const registry = {
    createDrafts: (_id: SessionId, input: File[]) => input.map((file) => {
      const id = randomUUID()
      files.set(id, file.name)
      return { id, file }
    }),
    resolveDraftAttachments: () => [],
    releaseDraftAttachment: (id: string) => { files.delete(id) },
  } as unknown as AttachmentRegistry
  const followQueue: DraftFrame[] = []
  let wakeFollow: (() => void) | undefined
  const pushFollow = (next: DraftFrame) => {
    followQueue.push(next)
    wakeFollow?.()
    wakeFollow = undefined
  }
  const rpc: DraftRemote = {
    async readDraft() { return { ok: true, value: frame } },
    async *followDraft(_request, signal) {
      yield frame
      while (!signal.aborted) {
        const next = followQueue.shift()
        if (next !== undefined) { yield next; continue }
        await new Promise<void>((resolve) => {
          wakeFollow = resolve
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    },
    async writeDraft(input) {
      frame = { ...frame, document: input.document, attachmentCount: input.attachmentCount, version: frame.version + 1 }
      return { ok: true, value: frame }
    },
    async draftBlob({ blobId }) {
      return { ok: true, value: { blobId, data: uploads.get(blobId)!, offset: 0, total: 3 } }
    },
  }
  const state = createSnapshotStore({ draft: '', phase: 'plain', attachmentIds: [] as readonly DraftAttachmentId[], draftRev: 0 })
  const shell = {
    state, editor: { isComposing: () => false },
    get snapshot() { return state.getSnapshot() },
    get draftSnapshot() { return { text: state.getSnapshot().draft, references: [] } },
    adoptDraft({ text }: { text: string }, attachmentIds: DraftAttachmentId[]) {
      const previous = state.getSnapshot()
      state.set({ ...previous, draft: text, attachmentIds, draftRev: previous.draftRev + 1 })
      return previous.attachmentIds
    },
  } as unknown as SessionInputShell
  const replace = (document: string) => {
    frame = { ...frame, document, version: frame.version + 1, attachmentCount: decode(document).attachments.length }
    return { draft: frame }
  }
  const actions: DraftStashRequest[] = []
  const invoke = async (input: DraftStashRequest): Promise<DraftStashValue> => {
    switch (input.action) {
      case 'read': return { document: documentOf('', photos) }
      case 'blob': return { blob: { offset: 0, total: 3, data: bytes[photos.findIndex(p => p.key === input.blobId)]!, blobId: input.blobId! } }
      case 'upload': {
        uploads.set(input.blobId!, input.data!)
        return { blob: { blobId: input.blobId!, total: 3, offset: 3 } }
      }
      case 'stash': return replace('')
      case 'restore': return replace(input.document!)
      case 'check': return frame.version > input.version! ? { draft: frame } : {}
      default: return {}
    }
  }
  const handle = vi.fn(invoke)
  const directory = { current: vi.fn(() => true), target: () => target, sources: async () => [source], scope: () => 'paired' }
  const sessions = { async draftStash(input: DraftStashRequest) { actions.push(input); return { ok: true, value: await handle(input) } } }
  const ctx = { get: (key: string) => key === 'sessions' ? sessions : directory } as unknown as Context
  const open = async () => {
    const shared = new SharedDraft(sessionId, shell, rpc, () => registry, ctx)
    shared.authorize('viewer')
    onTestFinished(() => shared.dispose())
    await shared.flush()
    return shared
  }
  const shared = await open()
  const cancel = new AbortController()
  const progress = vi.fn()
  const restore = (keep = false) => shared.restoreStash(row, keep, target, cancel.signal, progress)
  const edit = (draft: string) => { state.set({ ...shell.snapshot, draft, phase: 'plain', draftRev: shell.snapshot.draftRev + 1 }) }
  return { shared, shell, open, restore, edit, cancel, progress, actions, handle, invoke, files, uploads, directory, generation,
    rpc, ctx, sessionId, pushFrame: pushFollow }
}

afterEach(() => { localStorage.clear(); sessionStorage.clear() })

it('flushes unsaved content and clears only the confirmed draft generation', async () => {
  const f = await fixture()
  f.edit('new text')
  await f.shared.stash(target)
  expect(f.actions).toEqual([expect.objectContaining({ action: 'stash', version: 6, draftGeneration: f.generation, preset: 'B' })])
  expect(f.shell.snapshot.draft).toBe('')
  await expect(f.shared.stash(target)).rejects.toThrow()
})

it.each([true, false])('copies pure images to fresh IDs in order, keeping the source only for Apply (%s)', async (keep) => {
  const f = await fixture()
  await f.restore(keep)
  expect(f.shell.snapshot.draft).toBe('')
  expect(f.shell.snapshot.attachmentIds.map(id => f.files.get(id))).toEqual(['first', 'second'])
  expect([...f.uploads.values()]).toEqual(bytes)
  for (const photo of photos) expect(f.uploads.has(photo.key)).toBe(false)
  expect(f.progress.mock.calls).toEqual([[0, 2], [1, 2], [2, 2]])
  const changes = f.actions.filter(a => ['claim', 'restore', 'finish', 'release'].includes(a.action))
  expect(changes.map(a => a.action)).toEqual(keep ? ['restore'] : ['claim', 'restore', 'finish'])
  expect(new Set(changes.map(a => a.requestId)).size).toBe(1)
  expect(changes.find(a => a.action === 'restore')).toMatchObject({ version: 5, workspaceId: target.workspaceId })
  await f.shared.stash(target)
  expect(f.shell.snapshot.attachmentIds).toHaveLength(0)
  expect(f.files.size).toBe(0)
})

it.each(['cancel', 'edit', 'revoke', 'badChunk'])('abandons partial uploads and protects the active draft on %s', async (mode) => {
  const f = await fixture()
  f.handle.mockImplementation(async (input) => {
    const result = await f.invoke(input)
    if (input.action === 'upload') {
      if (mode === 'cancel') f.cancel.abort()
      if (mode === 'edit') f.edit('edited')
      if (mode === 'revoke') f.directory.current.mockReturnValue(false)
      if (mode === 'badChunk') return {}
    }
    return result
  })
  await expect(f.restore()).rejects.toThrow()
  expect(f.shell.snapshot.draft).toBe(mode === 'edit' ? 'edited' : 'original')
  expect(f.actions.some(a => ['claim', 'restore', 'finish'].includes(a.action))).toBe(false)
  if (mode !== 'revoke') expect(f.actions.at(-1)?.action).toBe('check')
})

it('rejects overlapping restores and reports a late edit as a conflict', async () => {
  const f = await fixture()
  const first = f.restore()
  await expect(f.restore()).rejects.toThrow()
  f.handle.mockImplementation(async (input) => {
    if (input.action === 'restore') f.edit('keep this edit')
    return f.invoke(input)
  })
  await first
  expect(f.shared.view.getSnapshot().status).toBe('conflict')
  expect(f.shell.snapshot.draft).toBe('keep this edit')
  expect(f.actions.at(-1)?.action).toBe('finish')
})

it('checks a refused commit before releasing its claim', async () => {
  const f = await fixture()
  f.handle.mockImplementation(async (input) => {
    if (input.action === 'restore') throw new Error('version conflict')
    return f.invoke(input)
  })
  await expect(f.restore()).rejects.toThrow('version conflict')
  expect(f.actions.slice(-3).map(a => a.action)).toEqual(['restore', 'check', 'release'])
  expect(f.shell.snapshot.draft).toBe('original')
})

it('adopts the confirmed target after a lost acknowledgement without downloading the same images twice', async () => {
  const f = await fixture()
  const download = vi.spyOn(f.rpc, 'draftBlob')
  f.handle.mockImplementation(async (input) => {
    const result = await f.invoke(input)
    if (input.action === 'restore') throw new Error('missing reply')
    return result
  })
  await f.restore()
  expect(f.actions.slice(-3).map(a => a.action)).toEqual(['restore', 'check', 'finish'])
  expect(f.shell.snapshot.attachmentIds).toHaveLength(2)
  expect(download).not.toHaveBeenCalled()
})

it('retries a lost upload acknowledgement with the same bytes and identifiers', async () => {
  const f = await fixture()
  let first = true
  f.handle.mockImplementation(async (input) => {
    const result = await f.invoke(input)
    if (input.action === 'upload' && first) {
      first = false
      throw Object.assign(new Error('missing reply'), { code: 'network' })
    }
    return result
  })
  await f.restore(true)
  const uploads = f.actions.filter(a => a.action === 'upload')
  expect(uploads).toHaveLength(3)
  expect(uploads[0]).toEqual(uploads[1])
})

it.each([true, false])('retains reference identities only within the original combination (same=%s)', async (same) => {
  const f = await fixture('')
  const draft = { text: '@a', references: [{ source: 'file', ref: '/foo/a', label: 'a', clipboardText: '@a', offset: 0, length: 2 }] }
  f.handle.mockImplementation(async input => input.action === 'read' ? { document: encode({ draft, attachments: [] }) } : f.invoke(input))
  const entry = { ...row, source: same ? target : source, preset: 'B', attachmentCount: 0, imageCount: 0 }
  await f.shared.restoreStash(entry, true, target, f.cancel.signal, f.progress)
  const restored = decode(f.actions.find(a => a.action === 'restore')?.document ?? '')
  expect(restored.draft).toEqual(same ? draft : { text: '@a', references: [] })
})

it('does not reconcile an in-flight transfer from another tab', async () => {
  const keys = new Set<string>()
  const manager = { async request(key: string, _options: unknown, run: (lock: object | null) => Promise<void>) {
    if (keys.has(key)) return run(null)
    keys.add(key)
    try { await run({}) } finally { keys.delete(key) }
  } }
  Object.defineProperty(navigator, 'locks', { configurable: true, value: manager })
  onTestFinished(() => { Reflect.deleteProperty(navigator, 'locks') })
  const f = await fixture()
  const claimed = Promise.withResolvers<undefined>()
  const resume = Promise.withResolvers<undefined>()
  f.handle.mockImplementation(async (input) => {
    if (input.action === 'claim') { claimed.resolve(undefined); await resume.promise }
    return f.invoke(input)
  })
  const pending = f.restore()
  await claimed.promise
  try {
    expect(Object.keys(localStorage).some(key => key.startsWith('dsh.unstash.'))).toBe(true)
    const scope = `dsh.shared-draft.${JSON.stringify(['viewer', f.sessionId, f.generation])}`
    await recoverUnstash(f.ctx, f.sessionId, scope, f.generation, new AbortController().signal)
    expect(f.actions.some(a => a.action === 'check')).toBe(false)
  } finally { resume.resolve(undefined); await pending }
  expect(Object.keys(localStorage).some(key => key.startsWith('dsh.unstash.'))).toBe(false)
})

it('reconciles a lost source acknowledgement on reentry without restoring twice', async () => {
  const f = await fixture()
  f.handle.mockImplementation(async (input) => {
    if (input.action === 'finish') throw new Error('interrupted')
    return f.invoke(input)
  })
  await expect(f.restore()).rejects.toThrow('interrupted')
  await f.shared.dispose()
  f.handle.mockImplementation(f.invoke)
  await f.open()
  await vi.waitFor(() => { expect(f.actions.at(-1)?.action).toBe('finish') })
  expect(f.actions.filter(a => a.action === 'restore')).toHaveLength(1)
  expect(f.actions.at(-1)?.requestId).toBe(f.actions.find(a => a.action === 'claim')?.requestId)
  expect(Object.keys(sessionStorage).filter(key => key.startsWith('dsh.unstash.'))).toHaveLength(0)
})

it('cancels a stash after its flush wait without dispatching a write', async () => {
  const f = await fixture()
  f.edit('new text')
  const release = Promise.withResolvers<undefined>()
  onTestFinished(() => { release.resolve(undefined) })
  const original = f.rpc.writeDraft.bind(f.rpc)
  const writeDraft = vi.fn(async (input: Parameters<DraftRemote['writeDraft']>[0]) => {
    await release.promise
    return original(input)
  })
  f.rpc.writeDraft = writeDraft
  const cancel = new AbortController()
  const running = f.shared.stash(target, cancel.signal)
  await vi.waitFor(() => { expect(writeDraft).toHaveBeenCalled() })
  cancel.abort()
  release.resolve(undefined)
  await expect(running).rejects.toThrow()
  expect(f.actions.some(action => action.action === 'stash')).toBe(false)
  expect(f.shell.snapshot.draft).toBe('new text')

  // The cancelled attempt leaves authorization and the editor usable for a later explicit stash.
  await f.shared.stash(target, new AbortController().signal)
  expect(f.actions.filter(action => action.action === 'stash')).toHaveLength(1)
  expect(f.shell.snapshot.draft).toBe('')
})

it('cancels a stash queued at commit after its flush completed without dispatching a write', async () => {
  const f = await fixture()
  f.edit('new text')
  const writeRelease = Promise.withResolvers<undefined>()
  onTestFinished(() => { writeRelease.resolve(undefined) })
  const original = f.rpc.writeDraft.bind(f.rpc)
  const writeDraft = vi.fn(async (input: Parameters<DraftRemote['writeDraft']>[0]) => {
    await writeRelease.promise
    return original(input)
  })
  f.rpc.writeDraft = writeDraft
  const openStarted = Promise.withResolvers<undefined>()
  let openRequest: { onerror?: () => void } | undefined
  vi.stubGlobal('indexedDB', {
    open: vi.fn(() => {
      openRequest = {}
      openStarted.resolve(undefined)
      return openRequest
    }),
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const cancel = new AbortController()
  const running = f.shared.stash(target, cancel.signal)
  await vi.waitFor(() => { expect(writeDraft).toHaveBeenCalled() })
  // Queue a remote empty-draft receive behind the flush write; it blocks in history protection,
  // so the flush finishes while the stash commit waits in `serial`.
  f.pushFrame({ sessionId: f.sessionId, generation: f.generation, version: 6, document: documentOf(''),
    attachmentCount: 0, summary: '', updatedAt: 2, viewers: 1 })
  writeRelease.resolve(undefined)
  await openStarted.promise
  expect(f.actions.some(action => action.action === 'stash')).toBe(false)
  cancel.abort()
  openRequest?.onerror?.()
  await expect(running).rejects.toMatchObject({ name: 'AbortError' })
  expect(f.actions.some(action => action.action === 'stash')).toBe(false)
  expect(f.shell.snapshot.draft).toBe('new text')
})

it('cancels between the completed flush and the stash dispatch', async () => {
  const f = await fixture()
  f.edit('new text')
  const cancel = new AbortController()
  const original = f.rpc.writeDraft.bind(f.rpc)
  f.rpc.writeDraft = async (input) => {
    const result = await original(input)
    cancel.abort()
    return result
  }
  await expect(f.shared.stash(target, cancel.signal)).rejects.toThrow()
  expect(f.actions.some(action => action.action === 'stash')).toBe(false)
  expect(f.shell.snapshot.draft).toBe('new text')
})

it.each([false, true])('confirms a dispatched stash receipt after cancellation without another write (missing reply %s)', async (missingReply) => {
  const f = await fixture()
  f.edit('new text')
  const dispatched = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  f.handle.mockImplementation(async (input) => {
    if (input.action === 'stash') {
      const result = await f.invoke(input)
      dispatched.resolve(undefined)
      await release.promise
      if (missingReply) throw new Error('missing reply')
      return result
    }
    return f.invoke(input)
  })
  const cancel = new AbortController()
  const running = f.shared.stash(target, cancel.signal)
  await dispatched.promise
  cancel.abort()
  release.resolve(undefined)
  await running
  expect(f.actions.filter(action => action.action === 'stash')).toHaveLength(1)
  expect(f.shell.snapshot.draft).toBe('')
  if (missingReply) expect(f.actions.at(-1)?.action).toBe('check')
})

it('settles a dispatched restore receipt after cancellation without a second write', async () => {
  const f = await fixture()
  const dispatched = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  f.handle.mockImplementation(async (input) => {
    const result = await f.invoke(input)
    if (input.action === 'restore') {
      dispatched.resolve(undefined)
      await release.promise
      throw new Error('missing reply')
    }
    return result
  })
  const running = f.restore()
  await dispatched.promise
  f.cancel.abort()
  release.resolve(undefined)
  await running
  expect(f.actions.filter(action => action.action === 'restore')).toHaveLength(1)
  expect(f.actions.slice(-3).map(action => action.action)).toEqual(['restore', 'check', 'finish'])
  expect(f.shell.snapshot.attachmentIds).toHaveLength(2)
})

it('cancels a claimed restore before dispatch and releases its source', async () => {
  const f = await fixture()
  f.handle.mockImplementation(async (input) => {
    const result = await f.invoke(input)
    if (input.action === 'claim') f.cancel.abort()
    return result
  })
  await expect(f.restore()).rejects.toThrow()
  expect(f.actions.some(action => action.action === 'restore')).toBe(false)
  expect(f.actions.some(action => action.action === 'finish')).toBe(false)
  expect(f.actions.at(-1)?.action).toBe('release')
  expect(f.shell.snapshot.draft).toBe('original')
  expect(Object.keys(localStorage).some(key => key.startsWith('dsh.unstash.'))).toBe(false)
})
