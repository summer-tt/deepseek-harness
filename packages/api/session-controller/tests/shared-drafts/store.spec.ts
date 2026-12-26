/** Shared input and native receipt recovery across Host restarts. */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { assert, expect, test, vi } from 'vitest'
import type { SharedDraftStore } from '../../src/shared-drafts/index.ts'
import type { SessionRequestId } from '../../src/types.ts'

const a = brandString<SessionId>('session-a')
const b = brandString<SessionId>('session-b')
const requestId = brandString<SessionRequestId>('request-1')
const attempt = { sessionId: a, mode: 'queue', draftVersion: 1, requestId, content: [{ type: 'text', text: 'hello' }] } as const
const accepted = async () => ({ accepted: true as const })
function edit(version: number, summary = 'hello', sessionId = a) {
  return { sessionId, version, summary, document: JSON.stringify({ draft: { text: summary }, attachments: [] }), attachmentCount: 0 }
}

const fixture = test.extend<{ directory: string; Store: typeof SharedDraftStore; store: SharedDraftStore }>({
  directory: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'draft-host-'))
    try { await use(directory) } finally { await rm(directory, { recursive: true, force: true }) }
  },
  Store: async ({}, use) => use((await import('../../src/shared-drafts/index.ts')).SharedDraftStore),
  store: async ({ directory, Store }, use) => use(new Store(directory, async () => false)),
})

fixture('simultaneous CAS writes return the winning snapshot and deletion prevents stale resurrection', async ({ store, directory, Store }) => {
  const [left, right] = await Promise.all([store.writeDraft(edit(0)), store.writeDraft(edit(0, 'other'))])
  expect(right).toEqual(left)
  expect(left).toMatchObject({ version: 1, sessionId: a, viewers: 0 })
  expect(['hello', 'other']).toContain(left.summary)
  const restarted = new Store(directory, async () => false)
  expect(await restarted.readDraft({ sessionId: a })).toEqual(left)
  const deleted = await restarted.writeDraft({ ...edit(1), document: '', summary: '' })
  const afterDelete = new Store(directory, async () => false)
  expect(await afterDelete.writeDraft(edit(1))).toEqual(deleted)
  expect(deleted).toMatchObject({ version: 2, document: '' })
  expect(await afterDelete.listDrafts([a])).toEqual([])
})

fixture('lists only authorized summaries and viewing leaves edit timestamps unchanged', async ({ store }) => {
  const saved = await store.writeDraft({ ...edit(0), title: 'One' })
  await store.writeDraft(edit(0, 'two', b))
  const abort = new AbortController()
  const one = store.followDraft({ sessionId: a }, abort.signal)[Symbol.asyncIterator]()
  const two = store.followDraft({ sessionId: a }, abort.signal)[Symbol.asyncIterator]()
  expect((await one.next()).value).toEqual({ ...saved, viewers: 1 })
  expect((await two.next()).value).toEqual({ ...saved, viewers: 2 })
  expect((await one.next()).value).toEqual({ ...saved, viewers: 2 })
  const rows = await store.listDrafts([a, a])
  expect(rows).toEqual([{ sessionId: a, version: 1, title: 'One', summary: 'hello', updatedAt: saved.updatedAt, viewers: 2, attachmentCount: 0 }])
  await two.return?.()
  expect((await one.next()).value).toMatchObject({ viewers: 1 })
  const next = one.next()
  const updated = await store.writeDraft(edit(1, 'new'))
  expect((await next).value).toEqual(updated)
  abort.abort()
  expect((await store.readDraft({ sessionId: a })).viewers).toBe(0)
  expect((await one.next()).done).toBe(true)
})

fixture('only one request submits a version, and replay leaves a subsequent identical message intact', async ({ store, directory, Store }) => {
  await store.writeDraft(edit(0))
  let count = 0
  const submit = () => { count++; return accepted() }
  const another = brandString<SessionRequestId>('request-2')
  const results = await Promise.allSettled([store.send(attempt, submit), store.send({ ...attempt, requestId: another }, submit)])
  expect(results).toMatchObject([
    { status: 'fulfilled', value: { accepted: true } },
    { status: 'rejected', reason: { code: 'session/reuse-conflict' } },
  ])
  expect(count).toBe(1)
  expect(await store.readDraft({ sessionId: a })).toMatchObject({ version: 2, document: '', sentVersion: 1 })
  const restarted = new Store(directory, async () => false)
  await restarted.writeDraft(edit(2))
  await restarted.send(attempt, submit)
  expect(await restarted.readDraft({ sessionId: a })).toMatchObject({ version: 3, summary: 'hello', sentVersion: 1 })
  await expect(restarted.send({ ...attempt, draftVersion: 3 }, submit)).rejects.toMatchObject({ code: 'session/reuse-conflict' })
  await restarted.send({ ...attempt, requestId: another, draftVersion: 3 }, submit)
  expect(count).toBe(2)
})

fixture('an unknown receipt blocks replacement until the native log confirms admission', async ({ directory, Store }) => {
  let unknown = false
  const store = new Store(directory, async () => {
    if (unknown) throw new Error('log unavailable')
    return false
  })
  await store.writeDraft(edit(0))
  await expect(store.send(attempt, async () => { unknown = true; throw new Error('lost response') })).rejects.toThrow()
  await expect(store.writeDraft(edit(1, 'overwrite'))).rejects.toThrow()
  const restarted = new Store(directory, async (id, request) => id === a && request === requestId)
  expect(await restarted.readDraft({ sessionId: a })).toMatchObject({ sentVersion: 1, version: 2, document: '' })
  await expect(restarted.send(attempt, async () => { throw new Error('duplicate') })).resolves.toEqual({ accepted: true })
})

fixture('a confirmed rejection preserves the original draft for an edit or retry', async ({ store }) => {
  const original = await store.writeDraft(edit(0))
  await expect(store.send(attempt, async () => { throw new Error('rejected') })).rejects.toThrow('rejected')
  expect(await store.readDraft({ sessionId: a })).toEqual(original)
  await store.send(attempt, accepted)
})

fixture('corrupt records are never replaced with an empty draft', async ({ store, directory, Store }) => {
  await store.writeDraft(edit(0))
  const files = await readdir(directory, { recursive: true, withFileTypes: true })
  const file = files.find(entry => entry.isFile() && entry.name.endsWith('.json'))
  assert(file)
  const record = join(file.parentPath, file.name)
  await writeFile(record, '{invalid')
  const restarted = new Store(directory, async () => false)
  await expect(restarted.writeDraft(edit(0))).rejects.toThrow()
  expect(await readFile(record, 'utf8')).toBe('{invalid')
})

fixture('configuration changes protect an otherwise empty blank across restart', async ({ store, directory, Store }) => {
  await store.configurationChanged(a, true)
  const restarted = new Store(directory, async () => false)
  const saved = await restarted.readDraft({ sessionId: a })
  expect(saved).toMatchObject({ version: 1, attachmentCount: 0, configured: true })
  expect(JSON.parse(saved.document)).toEqual({ draft: { text: '', references: [] }, attachments: [], configured: true })
  expect(await restarted.listDrafts([a])).toMatchObject([{ sessionId: a, version: 1, configured: true }])
})

fixture('configuration changes leave an established conversation without input unlisted and unversioned', async ({ store, directory }) => {
  await store.configurationChanged(a, false)
  expect(await readdir(directory, { recursive: true })).toEqual([])
  expect(await store.readDraft({ sessionId: a })).toMatchObject({ version: 0, document: '' })
  expect(await store.listDrafts([a])).toEqual([])
})

fixture('configuration changes preserve text, reference offsets, title and attachment bytes on a blank', async ({ store, directory, Store }) => {
  const key = randomUUID()
  const address = { sessionId: a, blobId: key, offset: 0 }
  await store.draftBlob({ ...address, total: 1, data: 'YQ==' })
  const draft = { text: '📁 附件', references: [{ start: 3, end: 5, name: '附件' }] }
  const attachments = [{ key, blobId: key, size: 1, loaded: 1, name: '附件.txt', type: 'text/plain' }]
  const document = JSON.stringify({ draft, attachments })
  await store.writeDraft({ ...edit(0, draft.text), title: 'One', document, attachmentCount: 1 })
  await store.configurationChanged(a, true)
  const restarted = new Store(directory, async () => false)
  const updated = await restarted.readDraft({ sessionId: a })
  expect(updated).toMatchObject({ version: 2, summary: draft.text, title: 'One', attachmentCount: 1, document, configured: true })
  expect(await restarted.listDrafts([a])).toMatchObject([{ sessionId: a, version: 2, configured: true }])
  expect(await restarted.draftBlob(address)).toMatchObject({ data: 'YQ==' })
})

fixture('configuration changes invalidate a stale follow-up send and publish the unchanged input', async ({ store }) => {
  const saved = await store.writeDraft(edit(0))
  const abort = new AbortController()
  try {
    const viewer = store.followDraft({ sessionId: a }, abort.signal)[Symbol.asyncIterator]()
    expect((await viewer.next()).value).toMatchObject({ version: 1 })
    await store.configurationChanged(a, false)
    const updated = await store.readDraft({ sessionId: a })
    expect(updated).toMatchObject({ version: 2, document: saved.document })
    expect((await viewer.next()).value).toEqual(updated)
    const submit = vi.fn(accepted)
    await expect(store.send(attempt, submit)).rejects.toMatchObject({ code: 'session/reuse-conflict' })
    expect(submit).not.toHaveBeenCalled()
    expect(await store.writeDraft(edit(1, 'stale'))).toEqual(updated)
    await store.send({ ...attempt, draftVersion: 2 }, submit)
    expect(submit).toHaveBeenCalledTimes(1)
  } finally { abort.abort() }
})
