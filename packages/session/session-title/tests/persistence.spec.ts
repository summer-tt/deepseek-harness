import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionTitleService, { foldSessionTitle, SessionTitleProviderId, type SessionTitleProviderRequest } from '@deepseek-ai/dsh-session-title'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createLiveSession, prepareStoredSession } from '@deepseek-ai/dsh-agent-loop-testkit'

const CONFIG = {
  fallbackMaxWords: 5,
  fallbackMaxBytes: 40,
  maxTitleBytes: 80,
} as const

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function appendPersistedTitle(ctx: Context, id: SessionId): Promise<void> {
  const session = await createLiveSession(ctx, { id })
  session.append('turn/start', {
    turn: 1,
  })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Persist this session title' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await ctx.sessionTitle.refresh(session)
}

async function expectPersistedTitle(ctx: Context, id: SessionId): Promise<void> {
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    const { events } = await handle.read()
    expect(foldSessionTitle(events)).toMatchObject({
      title: 'Persist this session title',
      messageSeqs: [1],
      source: { kind: 'fallback' },
      eventSeq: 3,
    })
    expect(events.map(event => event.type)).toEqual([
      'turn/start',
      'user/message',
      'turn/end',
      'session/title',
    ])
  } finally {
    await handle.close()
  }
}

describe('session title persistence round trips', () => {
  it.each(['interrupted', 'failed', 'pinned', 'completed'])('restores a %s initial task title', async (status) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-initial-title-'))
    roots.push(root)
    const id = brandString<SessionId>('initial-task')
    const generate = vi.fn(async ({ messages }: SessionTitleProviderRequest) => {
      const [first] = messages
      if (!first) throw new Error('missing initial task')
      return { title: 'Generated', messageSeqs: [first.seq] }
    })
    async function boot() {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
      await ctx.plugin(SessionTitleService, CONFIG)
      return ctx
    }
    const writer = await boot()
    try {
      const session = await createLiveSession(writer, { id })
      if (status === 'pinned') writer.sessionTitle.setInitialTitle(session, 'Pinned')
      session.append('turn/start', { turn: 1 })
      const source = { kind: 'seed' as const, initialSessionTitleInput: { prefix: 'header\n\n' } }
      const task = session.append('user/message', createUserMessage({
        source, content: [{ type: 'text', text: 'header\n\nTask' }],
      }), { surfaceOp: 'append' })
      session.append('request/header', { header: { config: { provider: 'main', model: 'chat' } }, reason: 'initial' })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      if (status !== 'pinned') await writer.sessionTitle.refresh(session)
      if (status === 'failed') session.append('session/title', {
        title: 'Task', source: { kind: 'fallback', automaticFailed: true }, messageSeqs: [task.seq],
      })
      if (status === 'completed') session.append('session/title', {
        title: 'Done', source: { kind: 'provider', provider: SessionTitleProviderId('test') }, messageSeqs: [task.seq],
      })
      await writer.sessions.flush(session)
    } finally {
      await writer.fiber.dispose()
    }
    const reader = await boot()
    try {
      reader.sessionTitle.register({ id: SessionTitleProviderId('test'), automatic: 'first-prompt', generate })
      const data = await reader.sessionData.open(id, { mode: 'write' })
      try {
        const session = prepareStoredSession(reader, data, { mode: 'restore' })
        await data.flush()
        const detach = reader.sessions.enter(session)
        try {
          reader.sessions.announce(session)
          const expected = new Map([['interrupted', 'Generated'], ['pinned', 'Pinned'], ['failed', 'Task'], ['completed', 'Done']])
          await expect.poll(() => reader.sessionTitle.get(session)?.title).toBe(expected.get(status))
          if (status === 'pinned') expect(reader.sessionTitle.get(session)?.source.kind).toBe('agent')
          expect(generate).toHaveBeenCalledTimes(status === 'interrupted' ? 1 : 0)
        } finally {
          detach()
        }
      } finally {
        await data.close()
      }
    } finally {
      await reader.fiber.dispose()
    }
  })

  it('round-trips through a remounted JSONL backend', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-title-jsonl-'))
    roots.push(root)
    const id = brandString<SessionId>('title-jsonl')
    const writer = new Context()
    await writer.plugin(SessionStore)
    await writer.plugin(PersistedSessionDataService)
    await writer.plugin(SessionProjectionRegistry)
    await writer.plugin(AgentRegistry)
    await writer.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await writer.plugin(SessionTitleService, CONFIG)
    await appendPersistedTitle(writer, id)
    await writer.fiber.dispose()

    const reader = new Context()
    await reader.plugin(SessionStore)
    await reader.plugin(PersistedSessionDataService)
    await reader.plugin(SessionProjectionRegistry)
    await reader.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await expectPersistedTitle(reader, id)
    await reader.fiber.dispose()
  })
})
