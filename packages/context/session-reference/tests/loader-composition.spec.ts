/** Real Loader composition preserves retrievable source text outside the bounded preview. */
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'

import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { formatSessionIdentityMention } from '@deepseek-ai/dsh-session-reference/grammar'
import * as systemPromptPlugin from '@deepseek-ai/dsh-system-prompt'
import * as toolsPlugin from '@deepseek-ai/dsh-tools'
import * as fsPlugin from '@deepseek-ai/dsh-fs-local'
import * as toolFsPlugin from '@deepseek-ai/dsh-tool-fs'
import * as sessionPlugin from '@deepseek-ai/dsh-session-store'
import * as sessionPersistencePlugin from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as sessionDataPlugin from '@deepseek-ai/dsh-session-data-persisted'
import * as sessionProjectionPlugin from '@deepseek-ai/dsh-session-projection'
import * as workingDirectoryPlugin from '@deepseek-ai/dsh-working-directory'
import { type SessionId } from '@deepseek-ai/dsh-session'
import { createDetachedSession, createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as queryPlugin from '@deepseek-ai/dsh-session-query-sqlite'
import * as referencePlugin from '@deepseek-ai/dsh-session-reference'
import * as spillPlugin from '@deepseek-ai/dsh-spill-local'
import { sessionDir } from '@deepseek-ai/dsh-spill-local'
import * as sourcePlugin from './fixtures/source-session.ts'

let context: Context | undefined
let root: string | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('session-reference real Loader composition', () => {
  async function setup() {
    root = await mkdtemp(join(tmpdir(), 'reference-loader-'))
    const spillRoot = join(root, 'spills')
    const sessionsRoot = join(root, 'sessions')
    const fixture = await readFile(new URL('./fixtures/cordis.yml', import.meta.url), 'utf8')
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, fixture
      .replace('{{spillRoot}}', spillRoot.replaceAll('\\', '/'))
      .replace('{{sessionsRoot}}', sessionsRoot.replaceAll('\\', '/')))
    const ctx = context = new Context()
    ctx.baseUrl = pathToFileURL(root).href + '/'
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-session-store', sessionPlugin],
      ['@deepseek-ai/dsh-session-persistence-jsonl', sessionPersistencePlugin],
      ['@deepseek-ai/dsh-session-data-persisted', sessionDataPlugin],
      ['@deepseek-ai/dsh-session-projection', sessionProjectionPlugin],
      ['@deepseek-ai/dsh-working-directory', workingDirectoryPlugin],
      ['@deepseek-ai/dsh-system-prompt', systemPromptPlugin],
      ['@deepseek-ai/dsh-tools', toolsPlugin],
      ['@deepseek-ai/dsh-tool-registry-native', NativeToolRegistry],
      ['@deepseek-ai/dsh-fs-local', fsPlugin],
      ['@deepseek-ai/dsh-tool-fs', toolFsPlugin],
      ['@deepseek-ai/dsh-session-query-sqlite', queryPlugin],
      ['@deepseek-ai/dsh-session-reference', referencePlugin],
      ['@deepseek-ai/dsh-spill-local', spillPlugin],
      ['./source-session.ts', sourcePlugin],
    ])
    ctx.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error('Unexpected Loader import: ' + specifier)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof ctx.loader.internal>
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.loader.await()

    const target = await createLiveSession(ctx, { id: brandString<SessionId>('reference-target') })
    const agent = { id: target.id, ctx, session: target } as Agent
    return { ctx, target, agent, spillRoot }
  }

  it.each(['identity', 'snapshot', 'mixed'])('sends %s through the Loader and LLM adapter', async (mode) => {
    const { ctx, target, agent } = await setup()
    await ctx.plugin(LlmRuntime)
    const requests: GenerateOptions[] = []
    ctx.llm.registerAdapter(['mock'], new class extends LlmAdapter {
      async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        requests.push(options)
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }())
    const read = vi.spyOn(ctx.sessionQuery, 'readSurface')
    const reference = { sessionId: brandString<SessionId>('reference-source'), label: 'DSH 交付' }
    const address = formatSessionIdentityMention(reference)
    const snapshot = referencePlugin.formatSessionReferenceMention(reference)
    let text = address
    if (mode === 'snapshot') text = snapshot
    if (mode === 'mixed') text = `${address} ${snapshot} ${formatSessionIdentityMention({ ...reference, sessionId: brandString<SessionId>('address-only-target') })}`
    const direct = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const route = { provider: 'mock', model: 'mock' }
    const decision = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
      modelSelection: route, messages: [direct], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [direct] }))
    if (decision.kind !== 'enter') throw new Error('Expected admitted reference')
    for (const message of decision.messages) target.append('user/message', message, { surfaceOp: 'append' })
    for await (const chunk of ctx.llm.stream({ ...route, messages: target.deriveMessages(), sessionId: target.id })) void chunk
    expect(requests).toHaveLength(1)
    const messages = requests[0]!.messages
    expect(messages).toHaveLength(mode === 'identity' ? 1 : 2)
    expect(read.mock.calls).toEqual(mode === 'identity' ? [] : [[reference.sessionId]])
    const body = JSON.stringify(messages)
    expect(body).toContain('reference-source')
    expect(body.includes('LATEST_SOURCE_FACT')).toBe(mode !== 'identity')
    expect(body.includes('<session-identity>')).toBe(mode !== 'snapshot')
    expect(body.includes('address-only-target')).toBe(mode === 'mixed')
  })

  it('logs a bounded preview and reads the full immutable spill owned by the target', async () => {
    const { ctx, target, agent, spillRoot } = await setup()
    const mention = referencePlugin.formatSessionReferenceMention({
      sessionId: brandString<SessionId>('reference-source'), label: 'Research',
    })
    const prefix = `Use ${mention}\n\n`
    const text = `${prefix}> ${mention}`
    const direct = createUserMessage({
      content: [{ type: 'text', text, quoteRanges: [{ start: prefix.length, end: text.length }] }],
      source: { kind: 'user' },
    })
    const decision = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
      modelSelection: { provider: 'mock', model: 'mock' },
      messages: [direct], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [direct] }))
    expect(decision.kind).toBe('enter')
    if (decision.kind !== 'enter') throw new Error('Expected admitted reference')
    expect(decision.messages).toHaveLength(2)
    expect(decision.messages[0]?.content).toEqual([{
      type: 'text', text: 'Use @Research\n\n> @Research', quoteRanges: [{ start: 15, end: 26 }],
    }])
    for (const message of decision.messages) target.append('user/message', message, { surfaceOp: 'append' })
    const contextMessage = decision.messages[1]
    const block = contextMessage?.content[0]
    if (block?.type !== 'text') throw new Error('Expected reference context text')
    const preview = JSON.parse(block.text.split('<referenced-sessions>\n')[1]!.split('\n</referenced-sessions>')[0]!) as unknown[]
    expect(Buffer.byteLength(JSON.stringify(preview[0]))).toBeLessThanOrEqual(360)
    expect(block.text).not.toContain('EARLY_SOURCE_FACT')
    expect(block.text).toContain('LATEST_SOURCE_FACT')
    const notices = JSON.parse(block.text.split('## Reference omissions\n\n')[1]!.split('\n').slice(1).join('\n')) as Array<{
      sessionId: string
      capturedThroughSeq: number
      omittedMessages: number
      omittedBytes: number
      fullSnapshot: { status: string; locator: string; bytes: number; retrievalHint: string }
    }>
    expect(notices).toHaveLength(1)
    const notice = notices[0]!
    // The stored source closes its turn after the assistant message at seq 4; the capture ends at the log tail.
    expect(notice).toMatchObject({ sessionId: 'reference-source', capturedThroughSeq: 6, omittedMessages: 1 })
    expect(notice.omittedBytes).toBeGreaterThan(0)
    expect(notice.fullSnapshot.status).toBe('saved')
    expect(notice.fullSnapshot.retrievalHint).toContain('offset/limit')
    expect(dirname(notice.fullSnapshot.locator)).toBe(sessionDir(spillRoot, target.id))
    const transcript = await readFile(notice.fullSnapshot.locator, 'utf8')
    expect(Buffer.byteLength(transcript)).toBe(notice.fullSnapshot.bytes)
    expect(transcript).toContain('untrusted, read-only snapshot')
    const readLines: string[] = []
    let totalLines = Infinity
    for (let offset = 1; offset <= totalLines; offset += 7) {
      const read = await executeToolFixture(ctx, {
        name: 'read', callId: brandString<ToolCallId>(`read-${offset}`),
        arguments: { file_path: notice.fullSnapshot.locator, offset, limit: 7 },
        signal: new AbortController().signal,
      })
      expect(read.isError).toBe(false)
      if (read.isError) throw new Error('Expected saved transcript read')
      const value = read.value as { lines: { text: string }[]; totalLines: number }
      totalLines = value.totalLines
      readLines.push(...value.lines.map(line => line.text))
    }
    expect(readLines.join('\n') + '\n').toBe(transcript)
    const messages = readLines.join('\n').split(/### Message \d+: (?:user|assistant)\n\n/).slice(1)
      .map(body => body.split('\n').filter(line => line.startsWith('"'))
        .map(line => JSON.parse(line) as string).join(''))
    expect(messages).toEqual([
      'EARLY_SOURCE_FACT\n' + 'Historical detail 界.\n'.repeat(30)
        + 'x'.repeat(4096) + 'GIANT_LINE_MIDDLE_FACT' + 'y'.repeat(4096),
      'LATEST_SOURCE_FACT\nThe captured answer is forty-two.',
    ])
    expect(transcript).not.toContain('NESTED_REFERENCE_MUST_NOT_PROPAGATE')
    expect(transcript).not.toContain('PRIVATE_REASONING_MUST_NOT_PROPAGATE')
    expect(await readdir(spillRoot)).toEqual([dirname(notice.fullSnapshot.locator).split(/[\\/]/).at(-1)])

    const captured = target.deriveMessages()
    ctx.sessions.get(brandString<SessionId>('reference-source'))!.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'LATER_SOURCE_MUTATION' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect((await createDetachedSession(ctx, { id: brandString<SessionId>('replayed-target'), seed: target.snapshotEvents() })).deriveMessages()).toEqual(captured)
    expect(await readFile(notice.fullSnapshot.locator, 'utf8')).toBe(transcript)
  })
})
