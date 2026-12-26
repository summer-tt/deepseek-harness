import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { ok } from '@deepseek-ai/dsh-remote-mock'
import { expect, vi } from 'vitest'
import { ClientSessions } from '../src/client/sessions/service.ts'
import type { SessionAllocateBlankRequest, SessionRequestId } from '../src/types.ts'
import { sessionWorld } from './remote/session.client.ts'

const it = createClientTest({ roster: webApp.closure(['@deepseek-ai/dsh-api-gateway']) })
const sessionId = brandString<SessionId>('session-allocated')

it('publishes an allocated blank before retain without calling legacy create', async ({ mock, start }) => {
  mock.load(sessionWorld)
  const { ctx } = await start()
  const owner = new Context()
  // Observe the native AbortSignal before the wire mock strips non-wire parameters.
  const allocateBlank = vi.fn(async () => ok({ sessionId, replayed: false }))
  const session = Object.create(ctx.remote.session, { allocateBlank: { value: allocateBlank } }) as typeof ctx.remote.session
  const remote = Object.create(ctx.remote, { session: { value: session } }) as typeof ctx.remote
  try {
    const sessions = new ClientSessions(owner, remote)
    const request = { workspaceId: brandString<SessionAllocateBlankRequest['workspaceId']>('work'), openRequestId: 'window-a', agentPreset: 'standard' }
    const signal = new AbortController().signal
    expect(await sessions.allocateBlank(request, signal)).toBe(sessionId)
    expect(allocateBlank).toHaveBeenCalledExactlyOnceWith(request, signal)
    expect(mock.remote.session.create).not.toHaveBeenCalled()
    expect(sessions.list.getSnapshot().byId[sessionId]).toMatchObject({ id: sessionId, blank: true })
    using reference = sessions.retain(sessionId, { source: 'controllerOperation' })
    await reference.ready
    expect(sessions.binding(sessionId)).toBe(reference.binding)
  } finally { await owner.fiber.dispose() }
}, 60_000)

it('forwards the version with the native request ID and leaves independent plugin sends unversioned', async ({ mock, start }) => {
  mock.load(sessionWorld)
  const { ctx } = await start()
  const owner = new Context()
  try {
    const sessions = new ClientSessions(owner, ctx.remote)
    mock.remote.session.create.mockResolvedValue(ok({ sessionId }))
    await sessions.create({ sessionId })
    using reference = sessions.retain(sessionId, { source: 'controllerOperation' })
    await reference.ready
    const { session } = reference.binding
    const requestId = brandString<SessionRequestId>('request-a')
    mock.remote.session.prompt.mockResolvedValue(ok({ accepted: true as const }))
    await session.prompt([{ type: 'text', text: 'hello' }], 'queue', undefined, requestId, undefined, undefined, undefined, 7)
    expect(mock.remote.session.prompt.mock.calls[0]?.[0]).toMatchObject({ requestId, sessionId, draftVersion: 7 })
    await session.prompt([{ type: 'text', text: 'hello' }], 'queue')
    expect(mock.remote.session.prompt.mock.calls[1]?.[0]).not.toHaveProperty('draftVersion')
    expect(mock.remote.session.prompt.mock.calls[1]?.[0]).not.toHaveProperty('draftGeneration')
    const followupId = brandString<SessionRequestId>('request-b')
    await session.prompt([{ type: 'text', text: 'follow-up' }], 'steer', undefined, followupId, undefined, undefined, undefined, 9, 'generation-a')
    expect(mock.remote.session.prompt.mock.calls[2]?.[0]).toMatchObject({
      sessionId, mode: 'steer', requestId: followupId, draftVersion: 9, draftGeneration: 'generation-a',
    })
  } finally { await owner.fiber.dispose() }
}, 60_000)
