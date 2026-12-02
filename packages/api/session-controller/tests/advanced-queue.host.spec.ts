import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, type AttachmentAdmissionPart, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createSessionTestRemote } from './test-remote.ts'

function text(value: string) { return { type: 'text' as const, text: value } }
function image(value: string): ImageAttachmentRef {
  return { attachmentId: AttachmentId(value), mediaType: 'image/png', bytes: 2, width: 1, height: 1 }
}

async function harness() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('advanced-queue'))
  const newImage = image('new-image')
  const admit = vi.fn(async (content: readonly AttachmentAdmissionPart[]) => content.map(part => part.type === 'image'
    ? { type: 'image' as const, attachment: 'attachment' in part ? part.attachment : newImage } : part))
  ctx.provide('attachments', { admitPromptContent: admit } as never)
  const remote = await createSessionTestRemote(ctx, {
    cwd: '/tmp', defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
  })
  const revision = () => agent.inbox.queueRevision ?? 0
  return { ctx, agent, remote, revision, admit, newImage }
}

it('holds the exact ordered user blocks, validates image indices, and submits once at the current tail', async () => {
  const { ctx, agent, remote, revision, admit, newImage } = await harness()
  const original = createUserMessage({
    source: { kind: 'user' },
    content: [text('first'), { type: 'image', attachment: image('image-1') }, text('middle'), { type: 'image', attachment: image('image-2') }],
  })
  const another = createUserMessage({ source: { kind: 'user' }, content: [text('other')] })
  agent.inbox.append('next-turn', original)
  agent.inbox.append('next-turn', another)
  const request = { sessionId: agent.id, itemId: original.id }
  const editId = randomUUID()
  const begin = { ...request, action: { kind: 'beginEdit' as const, editId, expectedQueueRevision: revision() } }
  const flush = vi.fn()
  ctx.on('session/flush', flush)
  await expect(remote.updateQueueAdvanced(begin)).resolves.toMatchObject({ ok: true, value: { editContent: original.content } })
  await expect(remote.updateQueueAdvanced(begin)).resolves.toMatchObject({ ok: true, value: { editContent: original.content } })
  await expect(remote.updateQueue({ ...request, action: { kind: 'remove' } }))
    .resolves.toMatchObject({ ok: false, error: { code: 'session/queue-conflict', details: { reason: 'held' } } })
  await expect(remote.updateQueueAdvanced({ ...request, action: { kind: 'commitEdit', editId, content: [{ type: 'queue-image', index: 0 }] } }))
    .resolves.toMatchObject({ ok: false, error: { code: 'session/attachment-invalid' } })
  expect(flush).toHaveBeenCalledTimes(2)
  expect(admit).not.toHaveBeenCalled()
  const commit = {
    ...request, action: { kind: 'commitEdit' as const, editId, content: [
      { type: 'queue-image' as const, index: 3 }, text('edit'), { type: 'image' as const, mediaType: 'image/png' as const, data: 'AA==' },
      { type: 'queue-image' as const, index: 1 },
    ] },
  }
  const running = Promise.withResolvers<undefined>()
  const maintenance = agent.runMaintenance(() => running.promise)
  try {
    await expect(remote.updateQueueAdvanced(commit)).resolves.toMatchObject({ ok: true })
    await expect(remote.updateQueueAdvanced(commit)).resolves.toMatchObject({ ok: true })
    expect(agent.inbox.nextTurn.map(message => message.id)).toEqual([another.id, original.id])
    expect(agent.inbox.nextTurn.at(-1)?.content).toEqual([
      original.content[3], text('edit'), { type: 'image', attachment: newImage }, original.content[1],
    ])
    expect(admit).toHaveBeenCalledTimes(1)
  } finally {
    agent.cancel({ kind: 'disposed' })
    running.resolve(undefined)
    await maintenance
  }
})

it('reports uncertain persistence and allows the original begin to replay after recovery', async () => {
  const { ctx, agent, remote, revision } = await harness()
  const pending = createUserMessage({ source: { kind: 'user' }, content: [text('recover me')] })
  agent.inbox.append('next-turn', pending)
  const editId = randomUUID()
  const flush = vi.fn().mockRejectedValueOnce(new Error('test storage unavailable'))
  ctx.on('session/flush', flush)
  const request = { sessionId: agent.id, itemId: pending.id, action: { kind: 'beginEdit', editId, expectedQueueRevision: revision() } } as const
  await expect(remote.updateQueueAdvanced(request)).resolves.toMatchObject({ ok: false, error: { code: 'session/queue-persistence-uncertain' } })
  expect(agent.inbox.queueEdit).toEqual({ itemId: pending.id })
  await expect(remote.updateQueueAdvanced(request)).resolves.toMatchObject({ ok: true, value: { editContent: pending.content } })
  expect(agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/queue-edited')).toHaveLength(1)
})
