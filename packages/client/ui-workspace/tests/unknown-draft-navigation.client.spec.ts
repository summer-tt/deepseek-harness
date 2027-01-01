// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { DraftNavigation } from '../src/client/draft-navigation.ts'

const sid = (value: string): SessionId => brandString<SessionId>(value)
const wid = (value: string): WorkspaceId => brandString<WorkspaceId>(value)

const WORK = wid('work')
const OTHER = wid('other')
const DRAFT_GENERATION = 'generation-a'

interface BenchOptions {
  strictReject?: SessionId
  navigationReject?: SessionId
}

function bench(options: BenchOptions = {}) {
  let current: SessionId | undefined = sid('A')
  const workspaces = {
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: WORK, sessionIds: [sid('A'), sid('C')] },
          { workspaceId: OTHER, sessionIds: [] },
        ],
        archivedSessionIds: [],
      }),
    },
  }
  const flushDraft = vi.fn(async (id: SessionId): Promise<void> => {
    if (id === options.strictReject) throw new Error('strict flush unavailable')
  })
  const flushForNavigation = vi.fn(async (id: SessionId): Promise<void> => {
    if (id === options.navigationReject) throw new Error('unsafe navigation flush')
  })
  const canLeaveImmediately = vi.fn(() => false)
  const draftReturnGeneration = vi.fn((id: SessionId) => id === sid('A') ? DRAFT_GENERATION : undefined)
  const draft = (sessionId: SessionId, generation?: string) => ({
    ok: true as const,
    value: {
      sessionId,
      ...(generation === undefined ? {} : { generation }),
      version: 4,
      updatedAt: 1,
      summary: 'existing draft',
      attachmentCount: 0,
      viewers: 0,
      document: JSON.stringify({ draft: { text: 'existing draft', references: [] }, attachments: [] }),
    },
  })
  const readDraft = vi.fn(async (request: { sessionId: SessionId; draftGeneration?: string }) =>
    draft(request.sessionId, request.draftGeneration))
  const writeDraft = vi.fn(async () => ({ ok: true as const, value: draft(sid('A')).value }))
  const listDrafts = vi.fn(async () => ({ ok: true as const, value: { items: [] } }))
  const services: Record<string, unknown> = {
    conversation: {
      flushDraft,
      flushForNavigation,
      hasDraftContent: (id: SessionId) => id === sid('A'),
      input: { canLeaveImmediately, draftReturnGeneration },
    },
    'remote.session': { readDraft, writeDraft, listDrafts },
  }
  const remoteAccess = { source: () => ({ getSnapshot: () => true }) }
  const layout = { beginNavigation: () => new AbortController().signal }
  const ctx = {
    locale: { bind: () => (key: string) => key },
    layout,
    remoteAccess,
    get: (name: string) => services[name],
  } as never
  const sent = vi.fn()
  const open = vi.fn((id: SessionId) => { current = id })
  const connect = vi.fn(async (workspaceId: WorkspaceId, openRequestId: string) => {
    expect(openRequestId).toMatch(/\S/)
    current = workspaceId === OTHER ? sid('B2') : sid('B')
  })
  const lifetime = new AbortController().signal
  const drafts = new DraftNavigation(ctx, workspaces as never, lifetime, {
    sent, current: () => current, open, connect,
  })
  return {
    drafts, current: () => current, flushDraft, flushForNavigation, canLeaveImmediately,
    draftReturnGeneration, readDraft, writeDraft, connect, open, sent,
  }
}

afterEach(() => { vi.restoreAllMocks() })

describe('unknown draft navigation', () => {
  it('uses the navigation flush when creating a blank Session and keeps the interrupted draft as the return target', async () => {
    const b = bench()
    await b.drafts.create(WORK)
    expect(b.flushForNavigation).toHaveBeenCalledExactlyOnceWith(sid('A'))
    expect(b.flushDraft).not.toHaveBeenCalled()
    expect(b.connect).toHaveBeenCalledOnce()
    expect(b.connect.mock.calls[0]?.[0]).toBe(WORK)
    expect(b.current()).toBe(sid('B'))
    expect(b.drafts.canReturn.getSnapshot()).toBe(true)
    expect(b.draftReturnGeneration).toHaveBeenCalledWith(sid('A'))

    await b.drafts.back()
    expect(b.readDraft).toHaveBeenCalledExactlyOnceWith(
      { sessionId: sid('A'), draftGeneration: DRAFT_GENERATION }, expect.any(AbortSignal))
    expect(b.open).toHaveBeenCalledExactlyOnceWith(sid('A'))
    expect(b.sent).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
    expect(b.flushDraft).not.toHaveBeenCalledWith(sid('A'))
    expect(b.drafts.canReturn.getSnapshot()).toBe(false)
  })

  it('rejects New without allocating or clearing the current Session when the navigation flush is unavailable', async () => {
    const b = bench({ navigationReject: sid('A') })
    await expect(b.drafts.create(WORK)).rejects.toThrow('unsafe navigation flush')
    expect(b.connect).not.toHaveBeenCalled()
    expect(b.current()).toBe(sid('A'))
    expect(b.drafts.canReturn.getSnapshot()).toBe(false)
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('keeps explicit save and draft update/delete on the strict flush path', async () => {
    const b = bench({ strictReject: sid('A') })
    await expect(b.drafts.create(WORK, undefined, undefined, true)).rejects.toThrow('strict flush unavailable')
    expect(b.flushDraft).toHaveBeenCalledWith(sid('A'))
    expect(b.flushForNavigation).not.toHaveBeenCalled()
    expect(b.connect).not.toHaveBeenCalled()
    expect(b.current()).toBe(sid('A'))

    b.flushDraft.mockClear()
    await expect(b.drafts.update(sid('A'), 4, 'renamed', DRAFT_GENERATION)).rejects.toThrow('strict flush unavailable')
    expect(b.flushDraft).toHaveBeenCalledWith(sid('A'))
    expect(b.flushForNavigation).not.toHaveBeenCalled()
    expect(b.readDraft).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
    await expect(b.drafts.update(sid('A'), 4, undefined, DRAFT_GENERATION)).rejects.toThrow('strict flush unavailable')
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('opens another draft through the safe navigation flush instead of the strict save', async () => {
    const b = bench({ strictReject: sid('A') })
    await b.drafts.open(sid('C'), WORK)
    expect(b.flushForNavigation).toHaveBeenCalledWith(sid('A'))
    expect(b.flushDraft).not.toHaveBeenCalledWith(sid('A'))
    expect(b.readDraft).toHaveBeenCalledExactlyOnceWith({ sessionId: sid('C') }, expect.any(AbortSignal))
    expect(b.open).toHaveBeenCalledExactlyOnceWith(sid('C'))
    expect(b.writeDraft).not.toHaveBeenCalled()
    expect(b.sent).not.toHaveBeenCalled()
  })

  it('does not open another draft when the navigation flush rejects', async () => {
    const b = bench({ strictReject: sid('A'), navigationReject: sid('A') })
    await expect(b.drafts.open(sid('C'), WORK)).rejects.toThrow()
    expect(b.readDraft).not.toHaveBeenCalled()
    expect(b.open).not.toHaveBeenCalled()
    expect(b.current()).toBe(sid('A'))
    expect(b.writeDraft).not.toHaveBeenCalled()
  })

  it('does not carry an interrupted draft into a blank created in another Workspace', async () => {
    const b = bench()
    await b.drafts.create(OTHER)
    expect(b.flushForNavigation).toHaveBeenCalledWith(sid('A'))
    expect(b.connect).toHaveBeenCalledOnce()
    expect(b.connect.mock.calls[0]?.[0]).toBe(OTHER)
    expect(b.draftReturnGeneration).not.toHaveBeenCalled()
    expect(b.drafts.canReturn.getSnapshot()).toBe(false)
    expect(b.readDraft).not.toHaveBeenCalled()
    expect(b.writeDraft).not.toHaveBeenCalled()
    expect(b.current()).toBe(sid('B2'))
  })
})
