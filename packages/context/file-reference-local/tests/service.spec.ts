import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRegistry from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { FILE_REFERENCE_PROMPT } from '@deepseek-ai/dsh-file-reference'
import LocalFileReferenceService from '../src/index.ts'
import { WorkspaceFileSearch } from '../src/search.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'

const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function harness(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRegistry)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(WorkingDirectory)
  return ctx
}

async function stubAgent(
  ctx: Context,
  id = 'file-reference-agent',
  includeCwd = true,
): Promise<{ agent: Agent; dispose: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-file-reference-service-'))
  roots.push(root)
  await writeFile(join(root, 'README.md'), 'readme')
  const session = await createLiveSession(ctx, { id: brandString<SessionId>(id), meta: includeCwd ? { cwd: root } : {} })
  const agent = {
    id: session.id,
    options: {},
    session,
    status: 'idle',
    acceptsNextStep: false,
    ctx,
    followup() {},
    steer() {},
    inject() {},
    send() {},
    updateInbox() { return 'not-found' as const },
    cancel() {},
    whenIdle: () => Promise.resolve(),
  } as unknown as Agent
  return { agent, dispose: await ctx.agents.register(agent) }
}

describe('LocalFileReferenceService', () => {
  it('defers guidance until optional prompt and tool services become available', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('workingDirectory', { ensure: vi.fn<WorkingDirectory['ensure']>() })
    await ctx.plugin(LocalFileReferenceService)
    try {
      expect(ctx.fileReferences).toBeInstanceOf(LocalFileReferenceService)
      const { agent } = await stubAgent(ctx, 'deferred-prompt')
      expect(ctx.agents.get(agent.id)).toBe(agent)
      await ctx.plugin(SystemPrompt, { personaPrefix: '' })
      await ctx.plugin(ToolRegistry)
      await ctx.plugin(NativeToolRegistry)
      ctx.tools.register(defineContentToolFixture({
        name: 'read', description: 'read a file', parameters: {}, execute: () => Promise.resolve([]),
      }))
      expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain(FILE_REFERENCE_PROMPT)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('serves the addressed workspace and installs file-reference guidance for existing agents', async () => {
    const ctx = await harness()
    const { agent } = await stubAgent(ctx)
    const fiber = ctx.plugin(LocalFileReferenceService, {
      maxResults: 5,
      maxEntries: 100,
      excludedDirectories: ['.git'],
    })
    await fiber
    await expect(ctx.fileReferences.list(agent, 'README', new AbortController().signal))
      .resolves.toEqual([{ path: 'README.md', kind: 'file' }])
    // The guidance mentions the read tool whether or not a read tool is registered.
    expect(ctx.tools.get('read')).toBeUndefined()
    expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain(FILE_REFERENCE_PROMPT)
    await fiber.dispose()
    expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain(FILE_REFERENCE_PROMPT)
  })

  it('rebuilds completion from the current directory after a Session directory change', async () => {
    const ctx = await harness()
    try {
      const { agent } = await stubAgent(ctx)
      const nextRoot = await mkdtemp(join(tmpdir(), 'dsh-file-reference-next-'))
      roots.push(nextRoot)
      await writeFile(join(nextRoot, 'NEXT.md'), 'next')
      await ctx.plugin(LocalFileReferenceService)
      const signal = new AbortController().signal
      expect(await ctx.fileReferences.list(agent, '', signal)).toEqual([{ path: 'README.md', kind: 'file' }])
      const original = agent.session.header.cwd
      await ctx.workingDirectory.set(agent, nextRoot, signal)
      expect(await ctx.fileReferences.list(agent, '', signal)).toEqual([{ path: 'NEXT.md', kind: 'file' }])
      expect(agent.session.header.cwd).toBe(original)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('invalidates cached searches after tool results and disposes them with the agent', async () => {
    const ctx = await harness()
    const { agent, dispose } = await stubAgent(ctx)
    const invalidate = vi.spyOn(WorkspaceFileSearch.prototype, 'invalidate')
    const close = vi.spyOn(WorkspaceFileSearch.prototype, 'dispose')
    await ctx.plugin(LocalFileReferenceService)
    await ctx.fileReferences.list(agent, 'README', new AbortController().signal)

    ctx.emit('session/event', agent.session, { type: 'tool/result', seq: 0, data: {} } as never)
    expect(invalidate).toHaveBeenCalledOnce()
    ctx.emit('session/event', agent.session, { type: 'assistant/message', seq: 0, data: {} } as never)
    expect(invalidate).toHaveBeenCalledOnce()
    const orphan = await createLiveSession(ctx, { id: brandString<SessionId>('file-reference-orphan') })
    ctx.emit('session/event', orphan, { type: 'tool/result', seq: 0, data: {} } as never)
    expect(invalidate).toHaveBeenCalledOnce()

    await dispose()
    expect(close).toHaveBeenCalledOnce()
    ctx.emit('agent/disposed', { agent })
  })

  it('installs guidance for agents announced after the service and validates deployment tunables', async () => {
    const ctx = await harness()
    await ctx.plugin(LocalFileReferenceService)
    const { agent } = await stubAgent(ctx)
    await expect(ctx.fileReferences.list(agent, '', new AbortController().signal))
      .resolves.toEqual([{ path: 'README.md', kind: 'file' }])

    const badResults = await harness()
    expect(() => new LocalFileReferenceService(badResults, { maxResults: 0 })).toThrow('maxResults')
    const badEntries = await harness()
    expect(() => new LocalFileReferenceService(badEntries, { maxEntries: 1.5 })).toThrow('maxEntries')
    const badExclusion = await harness()
    expect(() => new LocalFileReferenceService(badExclusion, { excludedDirectories: ['nested/name'] }))
      .toThrow('excludedDirectories')
    const fractionalResults = await harness()
    expect(() => new LocalFileReferenceService(fractionalResults, { maxResults: 1.5 })).toThrow('maxResults')
    const zeroEntries = await harness()
    expect(() => new LocalFileReferenceService(zeroEntries, { maxEntries: 0 })).toThrow('maxEntries')
    const emptyExclusion = await harness()
    expect(() => new LocalFileReferenceService(emptyExclusion, { excludedDirectories: [''] }))
      .toThrow('excludedDirectories')
    const backslashExclusion = await harness()
    expect(() => new LocalFileReferenceService(backslashExclusion, { excludedDirectories: ['nested\\name'] }))
      .toThrow('excludedDirectories')
  })

  it('deduplicates lifecycle announcements and falls back to the process cwd', async () => {
    const ctx = await harness()
    const fiber = ctx.plugin(LocalFileReferenceService)
    await fiber
    const { agent } = await stubAgent(ctx, 'cwd-fallback', false)
    await ctx.serial('agent/created', { agent, source: 'startup' })
    const list = vi.spyOn(WorkspaceFileSearch.prototype, 'list').mockResolvedValue([])
    await expect(ctx.fileReferences.list(agent, '', new AbortController().signal)).resolves.toEqual([])
    await expect(ctx.fileReferences.list(agent, 'src', new AbortController().signal)).resolves.toEqual([])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('logs rejected prompt cleanup without failing service teardown', async () => {
    const ctx = await harness()
    const fiber = ctx.plugin(LocalFileReferenceService)
    await fiber
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const inject = vi.spyOn(ctx, 'inject')
      .mockReturnValueOnce({ dispose: () => Promise.reject(new Error('error cleanup')) } as never)
      // Deliberately proves cleanup tolerates JavaScript callers rejecting non-Error values.
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors
      .mockReturnValueOnce({ dispose: () => Promise.reject('string cleanup') } as never)
    const first = await stubAgent(ctx, 'cleanup-one')
    const second = await stubAgent(ctx, 'cleanup-two')
    expect(inject).toHaveBeenCalledTimes(2)
    await first.dispose()
    await second.dispose()
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith('file-reference-local: prompt cleanup failed: error cleanup')
      expect(warn).toHaveBeenCalledWith('file-reference-local: prompt cleanup failed: string cleanup')
    })
    await expect(fiber.dispose()).resolves.toBeUndefined()
  })
})

interface FileSearchPolicyRequest {
  readonly kind: string
  readonly query: string
  readonly owner: object
  readonly limit: number
}

interface FileSearchPolicy {
  score(name: string): number | undefined
}

type FileSearchPolicyListener = (request: FileSearchPolicyRequest) => FileSearchPolicy | undefined

function registerFileSearchPolicy(ctx: Context, listener: FileSearchPolicyListener): () => void {
  // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply supplies the original ctx receiver.
  const dispose: unknown = Reflect.apply(ctx.on, ctx, ['reference/search-policy', listener])
  if (typeof dispose !== 'function') throw new Error('search policy registration did not return a disposer')
  return () => { Reflect.apply(dispose, ctx, []) }
}

function loggerText(spies: readonly { mock: { calls: readonly (readonly unknown[])[] } }[]): string {
  const values: unknown[] = []
  for (const spy of spies) {
    for (const call of spy.mock.calls) values.push(...call)
  }
  return values.map((arg) => {
    if (typeof arg === 'string') return arg
    if (arg instanceof Error) return arg.message
    return JSON.stringify(arg) ?? String(arg)
  }).join('\n')
}

async function agentWorkspace(
  ctx: Context,
  id: string,
  paths: readonly string[],
): Promise<{ agent: Agent; root: string }> {
  const { agent } = await stubAgent(ctx, id)
  const root = agent.session.header.cwd as string
  for (const path of paths) {
    const absolute = join(root, path)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, 'content')
  }
  return { agent, root }
}

describe('reference/search-policy workspace file extension', () => {
  it('scores visible workspace paths once before truncation with a stable owner and index-budget limit', async () => {
    const ctx = await harness()
    try {
      const { agent } = await agentWorkspace(ctx, 'policy-workspace', [
        'alpha.txt',
        'beta.txt',
        'src/coordinator.ts',
        'bulk/one.txt',
        'bulk/two.txt',
        '.hidden/secret.md',
        'node_modules/ignored/pkg.md',
      ])
      await ctx.plugin(LocalFileReferenceService, {
        maxResults: 1,
        maxEntries: 37,
        excludedDirectories: ['.git', 'node_modules'],
      })
      const requests: FileSearchPolicyRequest[] = []
      const scoreCalls: string[] = []
      const dispose = registerFileSearchPolicy(ctx, (request) => {
        requests.push(request)
        if (request.kind !== 'workspace') return undefined
        return {
          score(name) {
            scoreCalls.push(name)
            return name === 'src/coordinator.ts' ? 470 : undefined
          },
        }
      })
      const signal = new AbortController().signal

      await expect(ctx.fileReferences.list(agent, 'agent-policy-query', signal)).resolves.toEqual([
        { path: 'src/coordinator.ts', kind: 'file' },
      ])
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ kind: 'workspace', query: 'agent-policy-query', limit: 37 })
      expect(requests[0]!.owner).toBeTypeOf('object')
      expect(Object.keys(requests[0]!.owner)).toEqual([])
      expect(scoreCalls).toContain('src/coordinator.ts')
      expect(scoreCalls).toContain('alpha.txt')
      expect(scoreCalls).not.toContain('.hidden/secret.md')
      expect(scoreCalls).not.toContain('.hidden')
      expect(scoreCalls.some(name => name.startsWith('node_modules/'))).toBe(false)

      await expect(ctx.fileReferences.list(agent, 'agent-policy-query', signal)).resolves.toEqual([
        { path: 'src/coordinator.ts', kind: 'file' },
      ])
      expect(requests).toHaveLength(2)
      expect(requests[1]!.owner).toBe(requests[0]!.owner)
      dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('combines workspace policy scores with native scores by maximum', async () => {
    const ctx = await harness()
    try {
      const { agent } = await agentWorkspace(ctx, 'policy-max', ['alpha.txt', 'beta.txt', 'gamma.txt'])
      await ctx.plugin(LocalFileReferenceService, {
        maxResults: 3,
        maxEntries: 100,
        excludedDirectories: [],
      })
      const dispose = registerFileSearchPolicy(ctx, (request) => {
        if (request.kind !== 'workspace') return undefined
        return {
          score(name) {
            if (name === 'beta.txt') return 1000
            if (name === 'alpha.txt') return 100
            if (name === 'gamma.txt') return 300
            return undefined
          },
        }
      })

      await expect(ctx.fileReferences.list(agent, 'alpha', new AbortController().signal)).resolves.toEqual([
        { path: 'beta.txt', kind: 'file' },
        { path: 'alpha.txt', kind: 'file' },
        { path: 'gamma.txt', kind: 'file' },
      ])
      dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('passes directory browsing its trailing segment and a stable per-directory owner', async () => {
    const ctx = await harness()
    try {
      const { agent } = await agentWorkspace(ctx, 'policy-directory', ['src/coordinator.ts', 'src/other.ts'])
      await ctx.plugin(LocalFileReferenceService, {
        maxResults: 1,
        maxEntries: 100,
        excludedDirectories: [],
      })
      const requests: FileSearchPolicyRequest[] = []
      const scoreCalls: string[] = []
      const dispose = registerFileSearchPolicy(ctx, (request) => {
        requests.push(request)
        if (request.kind !== 'directory') return undefined
        return {
          score(name) {
            scoreCalls.push(name)
            return name === 'coordinator.ts' ? 470 : undefined
          },
        }
      })
      const signal = new AbortController().signal

      await expect(ctx.fileReferences.list(agent, 'src/agent-directory-query', signal)).resolves.toEqual([
        { path: 'src/coordinator.ts', kind: 'file' },
      ])
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ kind: 'directory', query: 'agent-directory-query' })
      expect(typeof requests[0]!.limit).toBe('number')
      expect(requests[0]!.limit).toBeGreaterThan(0)
      expect(scoreCalls).toEqual(expect.arrayContaining(['coordinator.ts', 'other.ts']))
      expect(scoreCalls).not.toContain('src/coordinator.ts')

      await ctx.fileReferences.list(agent, 'src/agent-directory-query', signal)
      expect(requests).toHaveLength(2)
      expect(requests[1]!.owner).toBe(requests[0]!.owner)
      dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('continues past unclaimed listeners, uses the first claimed policy, and restores native search on dispose', async () => {
    const ctx = await harness()
    try {
      const { agent } = await agentWorkspace(ctx, 'policy-bail', ['alpha.txt', 'beta.txt'])
      await ctx.plugin(LocalFileReferenceService, {
        maxResults: 2,
        maxEntries: 100,
        excludedDirectories: [],
      })
      let firstClaimed = false
      let secondReturnsPolicy = true
      const firstCalls: FileSearchPolicyRequest[] = []
      const secondCalls: FileSearchPolicyRequest[] = []
      const first = registerFileSearchPolicy(ctx, (request) => {
        firstCalls.push(request)
        return firstClaimed ? { score: () => undefined } : undefined
      })
      const second = registerFileSearchPolicy(ctx, (request) => {
        secondCalls.push(request)
        return secondReturnsPolicy
          ? { score(name) { return name === 'beta.txt' ? 1000 : undefined } }
          : undefined
      })
      const signal = new AbortController().signal

      await expect(ctx.fileReferences.list(agent, 'alpha', signal)).resolves.toEqual([
        { path: 'beta.txt', kind: 'file' },
        { path: 'alpha.txt', kind: 'file' },
      ])
      expect(firstCalls).toHaveLength(1)
      expect(secondCalls).toHaveLength(1)

      firstClaimed = true
      await expect(ctx.fileReferences.list(agent, 'alpha', signal)).resolves.toEqual([
        { path: 'alpha.txt', kind: 'file' },
      ])
      expect(firstCalls).toHaveLength(2)
      expect(secondCalls).toHaveLength(1)

      firstClaimed = false
      secondReturnsPolicy = false
      await expect(ctx.fileReferences.list(agent, 'alpha', signal)).resolves.toEqual([
        { path: 'alpha.txt', kind: 'file' },
      ])
      expect(firstCalls).toHaveLength(3)
      expect(secondCalls).toHaveLength(2)
      first()
      second()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('isolates owners between workspace indices', async () => {
    const ctx = await harness()
    try {
      const { agent: one } = await agentWorkspace(ctx, 'policy-owner-one', ['one.txt'])
      const { agent: two } = await agentWorkspace(ctx, 'policy-owner-two', ['two.txt'])
      await ctx.plugin(LocalFileReferenceService, {
        maxResults: 5,
        maxEntries: 100,
        excludedDirectories: [],
      })
      const owners: object[] = []
      const dispose = registerFileSearchPolicy(ctx, (request) => {
        owners.push(request.owner)
        return undefined
      })

      await ctx.fileReferences.list(one, 'one', new AbortController().signal)
      await ctx.fileReferences.list(two, 'two', new AbortController().signal)
      expect(owners).toHaveLength(2)
      expect(owners[0]).not.toBe(owners[1])
      dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('falls back to native results on policy errors, preserves cancellation, and keeps query text out of diagnostics', async () => {
    const ctx = await harness()
    try {
      const { agent } = await agentWorkspace(ctx, 'policy-error', ['alpha.txt', 'beta.txt', 'src/coordinator.ts'])
      await ctx.plugin(LocalFileReferenceService, {
        maxResults: 5,
        maxEntries: 100,
        excludedDirectories: [],
      })
      const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
      const error = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
      const debug = vi.spyOn(ctx.logger, 'debug').mockImplementation(() => {})
      const info = vi.spyOn(ctx.logger, 'info').mockImplementation(() => {})
      const attempts: FileSearchPolicyRequest[] = []
      let fail: 'event' | 'score' = 'event'
      const dispose = registerFileSearchPolicy(ctx, (request) => {
        attempts.push(request)
        if (fail === 'event') throw new Error('injected policy event failure')
        return {
          score(name) {
            if (name === 'beta.txt') return 1000
            if (name === 'src/coordinator.ts') throw new Error('injected policy score failure')
            return undefined
          },
        }
      })

      await expect(ctx.fileReferences.list(agent, 'alpha', new AbortController().signal)).resolves.toEqual([
        { path: 'alpha.txt', kind: 'file' },
      ])
      fail = 'score'
      await expect(ctx.fileReferences.list(agent, 'alpha', new AbortController().signal)).resolves.toEqual([
        { path: 'alpha.txt', kind: 'file' },
      ])
      await expect(ctx.fileReferences.list(agent, 'secret-file-query', new AbortController().signal)).resolves.toEqual([])
      expect(attempts).toHaveLength(3)
      expect(loggerText([warn, error, debug, info])).not.toContain('secret-file-query')

      const controller = new AbortController()
      controller.abort(new Error('cancelled policy'))
      await expect(ctx.fileReferences.list(agent, 'alpha', controller.signal)).rejects.toThrow('cancelled policy')
      dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
