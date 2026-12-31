import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LocalFileReferenceService from '../src/index.ts'
import {
  DEFAULT_FILE_SEARCH_MAX_ENTRIES,
  WorkspaceFileSearch,
} from '../src/search.ts'

interface DraftPolicyRequest {
  readonly kind: string
  readonly query: string
  readonly owner: object
  readonly limit: number
}

interface FileSearchPolicy {
  score(name: string): number | undefined
}

type ResolvePolicy = (request: DraftPolicyRequest) => FileSearchPolicy | undefined

const roots: string[] = []
const searches: WorkspaceFileSearch[] = []

afterEach(async () => {
  for (const search of searches.splice(0)) search.dispose()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(paths: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-draft-policy-'))
  roots.push(root)
  for (const path of paths) {
    const absolute = join(root, path)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, 'content')
  }
  return root
}

function createDraftSearch(root: string, resolvePolicy?: ResolvePolicy): WorkspaceFileSearch {
  const index = resolvePolicy === undefined
    ? LocalFileReferenceService.createWorkspaceSearch(root)
    : LocalFileReferenceService.createWorkspaceSearch(root, resolvePolicy)
  searches.push(index)
  return index
}

describe('LocalFileReferenceService.createWorkspaceSearch draft policy', () => {
  it('keeps one-argument calls compatible without a policy resolver', async () => {
    const root = await workspace(['example.txt'])
    // oxlint-disable-next-line typescript/unbound-method -- static method ignores `this`; pins one-argument signature.
    const createWithOneArgument: (root: string) => WorkspaceFileSearch = LocalFileReferenceService.createWorkspaceSearch
    const index = createWithOneArgument(root)
    searches.push(index)

    expect(index).toBeInstanceOf(WorkspaceFileSearch)
    await expect(index.list('example', new AbortController().signal)).resolves.toEqual([
      { path: 'example.txt', kind: 'file' },
    ])
  })

  it('invokes the optional resolver with one query request and applies its injected extra score', async () => {
    const noise = Array.from({ length: 25 }, (_, index) => `noise-${String(index + 1).padStart(2, '0')}.txt`)
    const root = await workspace(['alpha.txt', 'beta.txt', ...noise, 'src/coordinator.ts'])
    const requests: DraftPolicyRequest[] = []
    const scoreCalls: string[] = []
    const resolvePolicy = vi.fn<ResolvePolicy>((request) => {
      requests.push(request)
      if (request.kind !== 'workspace') return undefined
      return {
        score(name) {
          scoreCalls.push(name)
          return name === 'src/coordinator.ts' ? 470 : undefined
        },
      }
    })
    const index = createDraftSearch(root, resolvePolicy)
    const signal = new AbortController().signal

    await expect(index.list('zzpolicyquery', signal)).resolves.toEqual([
      { path: 'src/coordinator.ts', kind: 'file' },
    ])
    expect(resolvePolicy).toHaveBeenCalledTimes(1)
    expect(resolvePolicy.mock.calls[0]).toHaveLength(1)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      kind: 'workspace',
      query: 'zzpolicyquery',
      limit: DEFAULT_FILE_SEARCH_MAX_ENTRIES,
    })
    expect(requests[0]!.owner).toBeTypeOf('object')
    expect(Object.keys(requests[0]!.owner)).toEqual([])
    expect(scoreCalls).toContain('src/coordinator.ts')
    expect(scoreCalls).toContain('alpha.txt')

    await expect(index.list('zzpolicyquery', signal)).resolves.toEqual([
      { path: 'src/coordinator.ts', kind: 'file' },
    ])
    expect(resolvePolicy).toHaveBeenCalledTimes(2)
    expect(requests).toHaveLength(2)
    expect(requests[1]!.owner).toBe(requests[0]!.owner)
  })

  it('combines injected static-factory policy scores with native matches by maximum', async () => {
    const root = await workspace(['alpha.txt', 'beta.txt', 'gamma.txt'])
    const index = createDraftSearch(root, (request) => {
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

    await expect(index.list('alpha', new AbortController().signal)).resolves.toEqual([
      { path: 'beta.txt', kind: 'file' },
      { path: 'alpha.txt', kind: 'file' },
      { path: 'gamma.txt', kind: 'file' },
    ])
  })

  it('passes directory browsing its trailing segment to the injected resolver', async () => {
    const root = await workspace(['src/coordinator.ts', 'src/other.ts'])
    const requests: DraftPolicyRequest[] = []
    const scoreCalls: string[] = []
    const index = createDraftSearch(root, (request) => {
      requests.push(request)
      if (request.kind !== 'directory') return undefined
      return {
        score(name) {
          scoreCalls.push(name)
          return name === 'coordinator.ts' ? 470 : undefined
        },
      }
    })

    await expect(index.list('src/zzdirectoryquery', new AbortController().signal)).resolves.toEqual([
      { path: 'src/coordinator.ts', kind: 'file' },
    ])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ kind: 'directory', query: 'zzdirectoryquery' })
    expect(typeof requests[0]!.limit).toBe('number')
    expect(requests[0]!.limit).toBeGreaterThan(0)
    expect(requests[0]!.owner).toBeTypeOf('object')
    expect(scoreCalls).toEqual(expect.arrayContaining(['coordinator.ts', 'other.ts']))
    expect(scoreCalls).not.toContain('src/coordinator.ts')
  })

  it('keeps injected policy resolvers isolated between static workspace indices', async () => {
    const first = await workspace(['first.txt'])
    const second = await workspace(['second.txt'])
    const firstRequests: DraftPolicyRequest[] = []
    const secondRequests: DraftPolicyRequest[] = []
    const firstIndex = createDraftSearch(first, (request) => {
      firstRequests.push(request)
      return { score: name => name === 'first.txt' ? 470 : undefined }
    })
    const secondIndex = createDraftSearch(second, (request) => {
      secondRequests.push(request)
      return { score: name => name === 'second.txt' ? 470 : undefined }
    })
    const signal = new AbortController().signal

    await expect(firstIndex.list('zzpolicyquery', signal)).resolves.toEqual([
      { path: 'first.txt', kind: 'file' },
    ])
    await expect(secondIndex.list('zzpolicyquery', signal)).resolves.toEqual([
      { path: 'second.txt', kind: 'file' },
    ])
    expect(firstRequests).toHaveLength(1)
    expect(secondRequests).toHaveLength(1)
    expect(firstRequests[0]!.owner).not.toBe(secondRequests[0]!.owner)
  })

  it('falls back to native search when the injected resolver or score throws and preserves cancellation', async () => {
    const root = await workspace(['alpha.txt', 'beta.txt', 'gamma.txt'])
    const attempts: DraftPolicyRequest[] = []
    let fail: 'resolver' | 'score' = 'resolver'
    const index = createDraftSearch(root, (request) => {
      attempts.push(request)
      if (fail === 'resolver') throw new Error('injected draft resolver failure')
      return {
        score(name) {
          if (name === 'beta.txt') return 1000
          if (name === 'gamma.txt') throw new Error('injected draft score failure')
          return undefined
        },
      }
    })
    const signal = new AbortController().signal

    await expect(index.list('gamma', signal)).resolves.toEqual([{ path: 'gamma.txt', kind: 'file' }])
    fail = 'score'
    await expect(index.list('gamma', signal)).resolves.toEqual([{ path: 'gamma.txt', kind: 'file' }])
    expect(attempts).toHaveLength(2)

    const controller = new AbortController()
    controller.abort(new Error('draft search cancelled'))
    await expect(index.list('gamma', controller.signal)).rejects.toThrow('draft search cancelled')
  })
})
