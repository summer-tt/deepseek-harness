import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, test, vi } from 'vitest'
import type { SharedDraftStore } from '../../src/shared-drafts/index.ts'
import type { PromptContentPart, SessionRequestId } from '../../src/types.ts'

const sessionId = brandString<SessionId>('session-image')
const other = brandString<SessionId>('session-other')
const chunk = 192 * 1024
const fixture = test.extend<{ reopen: () => SharedDraftStore }>({
  reopen: async ({}, use) => {
    const { SharedDraftStore } = await import('../../src/shared-drafts/index.ts')
    const directory = await mkdtemp(join(tmpdir(), 'draft-attachments-'))
    try { await use(() => new SharedDraftStore(directory, async () => false)) }
    finally { await rm(directory, { recursive: true, force: true }) }
  },
})

function attachment(key: string, size: number, loaded = size, ready = true) {
  return { key, blobId: ready ? key : '', size, loaded, name: '附件.txt', type: 'text/plain' }
}
function edit(version: number, ...attachments: ReturnType<typeof attachment>[]) {
  return {
    sessionId, version, summary: '说明', attachmentCount: attachments.length,
    document: JSON.stringify({ draft: { text: '说明' }, attachments }),
  }
}
function prompt(draftVersion: number) {
  return {
    sessionId, draftVersion, requestId: brandString<SessionRequestId>(randomUUID()),
    content: [{ type: 'text', text: '说明' }], mode: 'queue',
  } as const
}

fixture('persists progress, attachment order and binary chunks across independent Host reopens', async ({ reopen }) => {
  const first = reopen()
  const key = randomUUID()
  const empty = randomUUID()
  const total = chunk + 2
  const address = { sessionId, blobId: key }
  const head = Buffer.alloc(chunk, 0xff).toString('base64')
  const tail = Buffer.from([0, 128]).toString('base64')
  const pending = await first.writeDraft(edit(0, attachment(key, total, 0, false)))
  await first.draftBlob({ ...address, offset: 0, total, data: head })
  const progress = await first.writeDraft(edit(pending.version, attachment(key, total, chunk, false)))
  const second = reopen()
  expect(await second.readDraft({ sessionId })).toEqual(progress)
  await expect(second.draftBlob({ ...address, offset: 0 })).rejects.toThrow()
  await second.draftBlob({ ...address, offset: 0, total, data: head })
  const submit = vi.fn(async () => ({ accepted: true as const }))
  await expect(second.send(prompt(progress.version), submit)).rejects.toThrow()
  expect(submit).not.toHaveBeenCalled()
  await second.draftBlob({ ...address, offset: chunk, total, data: tail })
  await second.draftBlob({ sessionId, blobId: empty, offset: 0, total: 0, data: '' })
  const ready = edit(progress.version, attachment(empty, 0), attachment(key, total))
  await second.writeDraft(ready)
  const reader = reopen()
  expect(await reader.readDraft({ sessionId })).toMatchObject({ document: ready.document, attachmentCount: 2 })
  expect(await reader.draftBlob({ ...address, offset: 0 })).toMatchObject({ offset: 0, total, data: head })
  expect(await reader.draftBlob({ ...address, offset: chunk })).toMatchObject({ offset: chunk, total, data: tail })
  expect(await reader.draftBlob({ sessionId, blobId: empty, offset: 0 })).toMatchObject({ total: 0, data: '' })
  const attempt = prompt(progress.version + 1)
  await expect(reader.send(attempt, submit)).rejects.toThrow()
  expect(submit).not.toHaveBeenCalled()
  type Receipt = Extract<PromptContentPart, { type: 'file' }>['receiptId']
  const files = [empty, key].map(id => ({ type: 'file' as const, receiptId: brandString<Receipt>(`receipt-${id}`) }))
  const complete = { ...attempt, content: [...attempt.content, ...files] }
  await reader.send(complete, submit)
  await reopen().send(complete, submit)
  expect(submit).toHaveBeenCalledTimes(1)
  expect(await reopen().readDraft({ sessionId })).toMatchObject({ document: '', attachmentCount: 0 })
})

fixture('removing one attachment retires only its bytes', async ({ reopen }) => {
  const store = reopen()
  const removed = attachment(randomUUID(), 1)
  const kept = attachment(randomUUID(), 1)
  for (const { blobId } of [removed, kept]) {
    await store.draftBlob({ sessionId, blobId, offset: 0, total: 1, data: 'YQ==' })
  }
  await store.writeDraft(edit(0, removed, kept))
  const trimmed = await store.writeDraft(edit(1, kept))
  const reader = reopen()
  expect(await reader.draftBlob({ sessionId, blobId: kept.blobId, offset: 0 })).toMatchObject({ data: 'YQ==' })
  await expect(reader.writeDraft(edit(trimmed.version, removed, kept))).rejects.toThrow()
  expect(await reader.draftBlob({ sessionId, blobId: kept.blobId, offset: 0 })).toMatchObject({ data: 'YQ==' })
})

fixture('deleting the entire draft retires its bytes without touching a sibling with the same blob ID', async ({ reopen }) => {
  const store = reopen()
  const row = attachment(randomUUID(), 1)
  for (const id of [sessionId, other]) {
    await store.draftBlob({ sessionId: id, blobId: row.blobId, offset: 0, total: 1, data: 'YQ==' })
    await store.writeDraft({ ...edit(0, row), sessionId: id })
  }
  const deleted = await store.writeDraft({ ...edit(1), document: '', summary: '' })
  const reader = reopen()
  expect(await reader.draftBlob({ sessionId: other, blobId: row.blobId, offset: 0 })).toMatchObject({ data: 'YQ==' })
  await expect(reader.writeDraft(edit(deleted.version, row))).rejects.toThrow()
})

fixture('rejection retains uploaded bytes until the native submission succeeds', async ({ reopen }) => {
  const store = reopen()
  const row = attachment(randomUUID(), 1)
  const address = { sessionId, blobId: row.blobId, offset: 0 }
  await store.draftBlob({ ...address, total: 1, data: 'YQ==' })
  const saved = await store.writeDraft(edit(0, row))
  type Receipt = Extract<PromptContentPart, { type: 'file' }>['receiptId']
  const attempt = prompt(saved.version)
  const request = { ...attempt, content: [...attempt.content, { type: 'file' as const, receiptId: brandString<Receipt>('receipt-a') }] }
  await expect(store.send(request, async () => { throw new Error('rejected') })).rejects.toThrow('rejected')
  expect(await reopen().draftBlob(address)).toMatchObject({ data: 'YQ==' })
  await store.send(request, async () => ({ accepted: true }))
  await expect(reopen().writeDraft(edit(saved.version + 1, row))).rejects.toThrow()
})

fixture('a known blob ID cannot grant access in another Session or replace referenced bytes', async ({ reopen }) => {
  const store = reopen()
  const blobId = randomUUID()
  const address = { sessionId, blobId, offset: 0 }
  await store.draftBlob({ ...address, total: 1, data: 'YQ==' })
  const saved = await store.writeDraft(edit(0, attachment(blobId, 1)))
  await expect(store.draftBlob({ ...address, sessionId: other })).rejects.toThrow()
  await expect(store.writeDraft({ ...edit(0, attachment(blobId, 1)), sessionId: other })).rejects.toThrow()
  await expect(store.draftBlob({ ...address, total: 1, data: 'Yg==' })).rejects.toThrow()
  expect(await store.readDraft({ sessionId })).toEqual(saved)
  expect(await store.draftBlob(address)).toMatchObject({ data: 'YQ==' })
})

fixture('revoked writes and uploads leave no accessible bytes or revised draft', async ({ reopen }) => {
  const store = reopen()
  const key = randomUUID()
  const address = { sessionId, blobId: key, offset: 0 }
  const saved = await store.writeDraft(edit(0, attachment(key, 1, 0, false)))
  const revoked = AbortSignal.abort(new Error('access revoked'))
  await expect(store.writeDraft({ ...edit(saved.version), document: '', summary: '' }, revoked)).rejects.toThrow()
  await expect(store.draftBlob({ ...address, total: 1, data: 'YQ==' }, revoked)).rejects.toThrow()
  const restarted = reopen()
  await expect(restarted.draftBlob(address)).rejects.toThrow()
  expect(await restarted.readDraft({ sessionId })).toEqual(saved)
})

fixture('late upload completion cannot restore a deleted pending draft', async ({ reopen }) => {
  const store = reopen()
  const blobId = randomUUID()
  await store.writeDraft(edit(0, attachment(blobId, 1, 0, false)))
  const deleted = await store.writeDraft({ ...edit(1), document: '', summary: '' })
  await store.draftBlob({ sessionId, blobId, offset: 0, total: 1, data: 'YQ==' })
  expect(await store.writeDraft(edit(1, attachment(blobId, 1)))).toEqual(deleted)
  expect(await reopen().listDrafts([sessionId])).toEqual([])
})

fixture('refuses incomplete references and malformed upload boundaries before publishing a draft', async ({ reopen }) => {
  const store = reopen()
  const blobId = randomUUID()
  const address = { sessionId, blobId, offset: 0, total: 1, data: 'YQ==' }
  for (const change of [
    { offset: -1 }, { offset: 1, total: 2 }, { total: 0 }, { data: '!!!!' },
    { data: Buffer.alloc(chunk + 1).toString('base64'), total: chunk + 1 },
  ]) await expect(store.draftBlob({ ...address, ...change })).rejects.toThrow()
  await expect(store.writeDraft(edit(0, attachment(blobId, 1)))).rejects.toThrow()
  await store.draftBlob(address)
  await expect(store.writeDraft(edit(0, attachment(blobId, 2)))).rejects.toThrow()
  expect(await store.listDrafts([sessionId])).toEqual([])
})
