import type { Context } from '@deepseek-ai/cordis'
import type { DraftStashRequest, DraftStashValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SharedDraft } from '../src/client/input/shared-draft.ts'
import { expect, it, vi } from 'vitest'
import { getStashActions, type StashDirectory, type StashTarget } from '../src/client/stash.ts'

function route(key: string): StashTarget {
  return { key, host: key, workspaceId: key as StashTarget['workspaceId'], path: '/projects/dsh' }
}
const local = route('local')
const remote = route('remote')
const signal = new AbortController().signal
const item = (createdAt: number) => ({ id: String(createdAt), attachmentCount: 0, imageCount: 0, summary: 'test', createdAt })

function setup(handler: (request: DraftStashRequest) => DraftStashValue) {
  const directory: StashDirectory = { target: () => local, current: () => true, watch: vi.fn(), scope: () => undefined,
    sources: async () => [local, remote] }
  const sessions = { draftStash: vi.fn(async (request: DraftStashRequest) => ({ ok: true, value: handler(request) })) }
  const ctx = { get: (key: string) => key === 'sessions' ? sessions : directory } as unknown as Context
  const draft = { stash: vi.fn(), restoreStash: vi.fn() }
  const actions = getStashActions(ctx, 'session' as SessionId, () => draft as unknown as SharedDraft)!
  return { actions, draft, directory, sessions }
}

it('merges the newest results from every authorized workspace and keeps the source route for mutations', async () => {
  const { actions, sessions } = setup((req) => {
    if (req.action !== 'list') return {}
    if (req.workspaceId === local.workspaceId) return { items: [item(2)], total: 1 }
    return req.cursor ? { items: [item(1)], total: 2 } : { items: [item(3)], total: 2, cursor: 'next' }
  })
  const { rows, total, partial } = await actions.list(true, ' test ', 2, signal)
  expect(total).toBe(3)
  expect(partial).toBe(false)
  expect(rows.map(row => row.id)).toEqual(['3', '2'])
  expect(rows[0]?.source).toBe(remote)
  expect(sessions.draftStash).toHaveBeenCalledWith(expect.objectContaining({ search: 'test', cursor: 'next' }), signal)
  await actions.rename(rows[0]!, 'renamed')
  expect(sessions.draftStash).toHaveBeenLastCalledWith({ action: 'rename', workspaceId: remote.workspaceId, id: '3', title: 'renamed' }, undefined)
})

it('reports missing sources and rejects stale actions when the active preset changes', async () => {
  const { actions, directory, draft } = setup((req) => {
    if (req.workspaceId === remote.workspaceId) throw new Error('Offline')
    return { items: [item(1)] }
  })
  const result = await actions.list(false, '', 5, signal)
  expect(result.partial).toBe(true)
  directory.target = () => ({ ...local, preset: 'new' })
  await expect(actions.restore(result.rows[0]!, true, signal, vi.fn())).rejects.toThrow('changed')
  expect(draft.restoreStash).not.toHaveBeenCalled()
})

it('does not return a partial image or data received after a source revocation', async () => {
  let revoked = false
  const blobId = '67a9c250-8640-48db-9f85-cdf03d61fb5f'
  const { actions, directory } = setup((req) => {
    if (req.action === 'read') return { document: JSON.stringify({ draft: { text: '', references: [] },
      attachments: [{ key: blobId, blobId, name: 'image.png', size: 2, loaded: 2, type: 'image/png' }] }) }
    if (revoked) directory.current = source => source !== remote
    return { blob: { offset: 0, total: 2, blobId, data: 'YQ==' } }
  })
  const row = { ...item(1), source: remote, attachmentCount: 1, imageCount: 1 }
  await expect(actions.preview(row, signal)).rejects.toThrow('Invalid Stash attachment')
  revoked = true
  await expect(actions.preview(row, signal)).rejects.toThrow('access changed')
})
