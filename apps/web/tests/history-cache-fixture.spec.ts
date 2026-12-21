/** Replay inputs for Session history caching and navigation without a browser or running Host. */
import { expect, it } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { cacheHistoryFixture } from './history-cache-fixture.ts'
import { parseSeedFixture } from './scaffold.ts'

it('keeps a cached Session title, reasoning and completed turns in seed order', async () => {
  const log = await cacheHistoryFixture('cache-seed', [
    { prompt: 'First prompt', reply: 'First reply', reasoning: 'Retained reasoning' },
    { prompt: 'Second prompt', reply: 'Second reply' },
  ], 'Cache seed')
  const { header, events } = parseSeedFixture(log)
  expect(header).toMatchObject({ id: 'cache-seed', createdAt: 0 })
  const first = events.find(event => event.type === 'user/message')
  expect(first).toBeDefined()
  expect(events.find(event => event.type === 'session/title')?.data).toMatchObject({ title: 'Cache seed', messageSeqs: [first!.seq] })
  expect(events.filter(event => event.type === 'assistant/message').map(event => event.data.message.content)).toEqual([
    [{ type: 'reasoning', text: 'Retained reasoning' }, { type: 'text', text: 'First reply' }],
    [{ type: 'text', text: 'Second reply' }],
  ])
  expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
})

it('keeps the default tool cadence and supports dense, separately addressable tool calls', async () => {
  const options = { markerPrefix: 'SEEK', title: 'History', turns: 8 }
  const ordinary = parseSeedFixture((await createChatScrollFixture(options)).log)
  expect(ordinary.events.filter(event => event.type === 'tool/call').map(event => event.data.turn)).toEqual([8, 8])
  const dense = parseSeedFixture((await createChatScrollFixture({ ...options, toolCallsPerTurn: 8 })).log)
  const calls = dense.events.filter(event => event.type === 'tool/call').map(event => event.data.callId)
  expect(new Set(calls).size).toBe(64)
  expect(dense.events.filter(event => event.type === 'tool/result').map(event => event.data.message.toolCallId)).toEqual(calls)
})
