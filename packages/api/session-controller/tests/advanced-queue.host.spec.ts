import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { SessionRequestId } from '../src/types.ts'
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
  const agent = await loop.create(SessionId('advanced-queue'), {}, { cwd: '/workspace' })
  const readImage = vi.fn(async (ref: ImageAttachmentRef) => ({ ref, data: new Uint8Array([1, 2]) }))
  ctx.provide('attachments', { readImage } as never)
  const remote = await createSessionTestRemote(ctx, {
    cwd: '/tmp', defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
  })
  const revision = () => agent.inbox.queueRevision ?? 0
  return { ctx, agent, remote, revision, readImage }
}

it('atomically transfers ordered blocks, replays the receipt, and keeps an original image readable', async () => {
  const { ctx, agent, remote, revision, readImage } = await harness()
  const ref = image('image-1')
  const original = createUserMessage({
    source: { kind: 'user' },
    content: [text('first'), { type: 'image', attachment: ref }, text('middle'), { type: 'image', attachment: image('image-2') }],
  })
  const another = createUserMessage({ source: { kind: 'user' }, content: [text('other')] })
  agent.inbox.append('next-turn', original)
  agent.inbox.append('next-turn', another)
  const request = { sessionId: agent.id, itemId: original.id }
  const action = { kind: 'transferEdit', transferId: randomUUID(), expectedQueueRevision: revision() } as const
  const flush = vi.fn()
  ctx.on('session/flush', flush)
  await expect(remote.updateQueueAdvanced({ ...request, action: { ...action, receiptOnly: true } }))
    .resolves.toMatchObject({ ok: false, error: { code: 'session/queue-edit-receipt-not-found' } })
  expect(agent.inbox.nextTurn).toEqual([original, another])
  await expect(remote.updateQueueAdvanced({ ...request, action }))
    .resolves.toMatchObject({ ok: true, value: { editContent: original.content } })
  await expect(remote.updateQueueAdvanced({ ...request, action: { ...action, receiptOnly: true } }))
    .resolves.toMatchObject({ ok: true, value: { editContent: original.content } })
  await expect(remote.updateQueue({ ...request, action: { kind: 'remove' } }))
    .resolves.toMatchObject({ ok: false, error: { code: 'session/queue-item-not-found' } })
  expect(agent.inbox.nextTurn).toEqual([another])
  expect(agent.status).toBe('idle')
  await expect(remote.attachment({ sessionId: agent.id, attachment: ref }))
    .resolves.toMatchObject({ ok: true, value: { attachment: ref, data: 'AQI=' } })
  expect(readImage).toHaveBeenCalledWith(ref)
  expect(flush).toHaveBeenCalledTimes(2)
})

it('retires the original upload once and withholds the transfer receipt from history', async () => {
  const { ctx, agent, remote, revision } = await harness()
  const rpcId = 'queued-upload' as SessionRequestId
  const pending = createUserMessage({
    source: { kind: 'user', rpcId }, content: [{ type: 'image', attachment: image('uploaded') }],
  })
  agent.inbox.append('next-turn', pending)
  const retire = vi.spyOn(ctx.fileUploads, 'retirePrompt')
  const action = { kind: 'transferEdit', transferId: randomUUID(), expectedQueueRevision: revision() } as const
  const request = { sessionId: agent.id, itemId: pending.id, action }
  await expect(remote.updateQueueAdvanced(request)).resolves.toMatchObject({ ok: true })
  await expect(remote.updateQueueAdvanced(request)).resolves.toMatchObject({ ok: true, value: { editContent: pending.content } })
  expect(retire).toHaveBeenCalledExactlyOnceWith(agent, rpcId)
  const page = await remote.page({ address: { kind: 'session', sessionId: agent.id } })
  if (!page.ok) throw page.error
  const last = page.value.records.at(-1)?.event
  expect(last).toMatchObject({ type: 'agent/inbox/spliced', data: { queueEditTransferred: true } })
  expect(last?.data).not.toHaveProperty('editReceipt')
  expect(agent.session.snapshotEvents().at(-1)?.data).toHaveProperty('editReceipt')
})

it('reports uncertain persistence and allows transfer receipt recovery without a second deletion', async () => {
  const { ctx, agent, remote, revision } = await harness()
  const pending = createUserMessage({ source: { kind: 'user' }, content: [text('recover me')] })
  agent.inbox.append('next-turn', pending)
  const flush = vi.fn().mockRejectedValueOnce(new Error('test storage unavailable'))
  ctx.on('session/flush', flush)
  const action = { kind: 'transferEdit', transferId: randomUUID(), expectedQueueRevision: revision() } as const
  const request = { sessionId: agent.id, itemId: pending.id, action }
  await expect(remote.updateQueueAdvanced(request)).resolves.toMatchObject({ ok: false, error: { code: 'session/queue-persistence-uncertain' } })
  expect(agent.inbox.nextTurn).toEqual([])
  await expect(remote.updateQueueAdvanced({ ...request, action: { ...action, receiptOnly: true } }))
    .resolves.toMatchObject({ ok: true, value: { editContent: pending.content } })
  const events = agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced' && event.data.editReceipt !== undefined)
  expect(events).toHaveLength(1)
})
