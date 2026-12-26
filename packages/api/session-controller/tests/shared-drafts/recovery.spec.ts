import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, test, vi } from 'vitest'
import type { SharedDraftStore } from '../../src/shared-drafts/index.ts'
import type { SessionRequestId } from '../../src/types.ts'

const a = brandString<SessionId>('session-a')
const b = brandString<SessionId>('session-b')
const requestId = brandString<SessionRequestId>('original')
const retryId = brandString<SessionRequestId>('replacement')
const prompt = { sessionId: a, draftVersion: 1, requestId, mode: 'queue', content: [{ type: 'text', text: '分析项目' }] } as const
const accepted = async () => ({ accepted: true as const })
function edit(sessionId: SessionId, version: number, summary = '分析项目') {
  return { sessionId, version, summary, document: JSON.stringify({ draft: { text: summary }, attachments: [] }), attachmentCount: 0 }
}

type Lookup = (id: SessionId, request: SessionRequestId) => Promise<boolean>
const fixture = test.extend<{ reopen: (lookup?: Lookup) => SharedDraftStore }>({
  reopen: async ({}, use) => {
    const { SharedDraftStore } = await import('../../src/shared-drafts/index.ts')
    const directory = await mkdtemp(join(tmpdir(), 'draft-recovery-'))
    try { await use((lookup = async () => false) => new SharedDraftStore(directory, lookup)) }
    finally { await rm(directory, { recursive: true, force: true }) }
  },
})

fixture('autosave preserves a rename until the title or the entire draft is explicitly cleared', async ({ reopen }) => {
  const store = reopen()
  const named = await store.writeDraft({ ...edit(a, 0), title: '会话计划' })
  const auto = await reopen().writeDraft(edit(a, named.version, '补充计划'))
  expect(auto.title).toBe('会话计划')
  expect(await store.listDrafts([a])).toMatchObject([{ title: '会话计划', summary: '补充计划' }])
  const untitled = await store.writeDraft({ ...edit(a, auto.version, auto.summary), title: '' })
  expect(untitled.title).toBeUndefined()
  expect(untitled.document).toBe(auto.document)
  const renamed = await store.writeDraft({ ...edit(a, untitled.version, auto.summary), title: '新标题' })
  expect(renamed.title).toBe('新标题')
  const cleared = await store.writeDraft({ ...edit(a, renamed.version), document: '', summary: '' })
  expect(cleared.title).toBeUndefined()
  expect((await reopen().writeDraft(edit(a, cleared.version))).title).toBeUndefined()
})

fixture('a prior plugin receipt cannot claim an unsent draft after a different request failed', async ({ reopen }) => {
  const store = reopen(async (id, request) => id === a && request === retryId)
  const saved = await store.writeDraft(edit(a, 0))
  await expect(store.send(prompt, async () => { throw new Error('rejected') })).rejects.toThrow('rejected')
  const submit = vi.fn(accepted)
  await expect(store.send({ ...prompt, requestId: retryId }, submit)).rejects.toThrow()
  expect(submit).not.toHaveBeenCalled()
  expect(await store.readDraft({ sessionId: a })).toEqual(saved)
  await store.send(prompt, submit)
  expect(submit).toHaveBeenCalledTimes(1)
  expect(await reopen().readDraft({ sessionId: a })).toMatchObject({ sentVersion: saved.version, document: '' })
})

fixture('two live stores at one Host directory serialize writes and admission by Session', async ({ reopen }) => {
  const left = reopen()
  const right = reopen()
  const [winner, peer] = await Promise.all([
    left.writeDraft(edit(a, 0)), right.writeDraft(edit(a, 0, '另一端的修改')),
  ])
  expect(winner.version).toBe(1)
  expect(peer).toEqual(winner)
  const first = { ...prompt, content: [{ type: 'text' as const, text: winner.summary }] }
  const submit = vi.fn(accepted)
  const results = await Promise.allSettled([
    left.send(first, submit), right.send({ ...first, requestId: retryId }, submit),
  ])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(submit).toHaveBeenCalledTimes(1)
  expect(await reopen().readDraft({ sessionId: a })).toMatchObject({ version: 2, sentVersion: 1, document: '' })
})

fixture('a subscriber observes edits and acceptance from a second live store', async ({ reopen }) => {
  const viewer = reopen()
  const editor = reopen()
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)])
  const stream = viewer.followDraft({ sessionId: a }, signal)[Symbol.asyncIterator]()
  try {
    expect((await stream.next()).value).toMatchObject({ viewers: 1, version: 0 })
    const next = stream.next()
    await editor.writeDraft(edit(a, 0))
    expect((await next).value).toMatchObject({ viewers: 1, version: 1, summary: '分析项目' })
    const sent = stream.next()
    await editor.send(prompt, accepted)
    expect((await sent).value).toMatchObject({ viewers: 1, version: 2, sentVersion: 1, document: '' })
  } finally {
    controller.abort()
    await stream.return?.()
  }
  expect((await editor.readDraft({ sessionId: a })).viewers).toBe(0)
})

fixture('stale queue and steer requests cannot send a replaced draft or clear a sibling', async ({ reopen }) => {
  const store = reopen()
  await store.writeDraft(edit(a, 0))
  const sibling = await store.writeDraft(edit(b, 0))
  const latest = await store.writeDraft(edit(a, 1, '分析项目，只读'))
  const submit = vi.fn(accepted)
  for (const mode of ['queue', 'steer'] as const) {
    await expect(store.send({ ...prompt, mode }, submit)).rejects.toThrow()
  }
  expect(submit).not.toHaveBeenCalled()
  expect(await store.readDraft({ sessionId: a })).toEqual(latest)
  await store.send({ ...prompt, mode: 'steer', draftVersion: 2, content: [{ type: 'text', text: latest.summary }] }, submit)
  expect(submit).toHaveBeenCalledTimes(1)
  expect(await store.readDraft({ sessionId: a })).toMatchObject({ document: '', sentVersion: 2 })
  expect(await reopen().readDraft({ sessionId: b })).toEqual(sibling)
})

fixture('unknown admission survives restart and blocks both retry identities while another Session works', async ({ reopen }) => {
  let offline = false
  const lookup = async () => {
    if (offline) throw new Error('native log offline')
    return false
  }
  const store = reopen(lookup)
  await store.writeDraft(edit(a, 0))
  await expect(store.send(prompt, async () => {
    offline = true
    throw new Error('lost response')
  })).rejects.toThrow()
  const restarted = reopen(lookup)
  const submit = vi.fn(accepted)
  await expect(restarted.send(prompt, submit)).rejects.toThrow()
  await expect(restarted.send({ ...prompt, requestId: retryId }, submit)).rejects.toThrow()
  expect(submit).not.toHaveBeenCalled()
  const sibling = await restarted.writeDraft(edit(b, 0))
  const confirmed = reopen(async (id, request) => id === a && request === requestId)
  await expect(confirmed.send(prompt, submit)).resolves.toEqual({ accepted: true })
  expect(submit).not.toHaveBeenCalled()
  expect(await confirmed.readDraft({ sessionId: b })).toEqual(sibling)
  expect(await confirmed.readDraft({ sessionId: a })).toMatchObject({ document: '', sentVersion: 1 })
})

fixture('an edit racing admission must refresh before it can replace the sent revision', async ({ reopen }) => {
  const store = reopen()
  await store.writeDraft(edit(a, 0))
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const sending = store.send(prompt, async () => {
    entered.resolve(undefined)
    await release.promise
    return accepted()
  })
  await Promise.race([entered.promise, sending])
  const stale = store.writeDraft(edit(a, 1, '尚未发送的补充'))
  release.resolve(undefined)
  const [sent] = await Promise.allSettled([sending, stale])
  expect(sent.status).toBe('fulfilled')
  const cleared = await store.readDraft({ sessionId: a })
  expect(cleared).toMatchObject({ version: 2, sentVersion: 1, document: '' })
  const fresh = await store.writeDraft(edit(a, cleared.version, '尚未发送的补充'))
  const restarted = reopen()
  const duplicate = vi.fn(accepted)
  await restarted.send(prompt, duplicate)
  expect(duplicate).not.toHaveBeenCalled()
  expect(await restarted.readDraft({ sessionId: a })).toEqual(fresh)
})
