import { chmod, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LocalFileReferenceService from '../src/index.ts'
import { activeAtToken, DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES, formatFileMention, WorkspaceFileSearch } from '../src/search.ts'

const pinyinControl = vi.hoisted(() => ({
  prepared: [] as string[],
}))

vi.mock('@deepseek-ai/dsh-util-text-search', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-util-text-search')>()
  return {
    ...actual,
    preparePinyin: vi.fn((text: string) => {
      pinyinControl.prepared.push(text)
      return actual.preparePinyin(text)
    }),
  }
})

it('can list an authorized draft workspace through the package entry without an Agent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'draft-files-'))
  try {
    await writeFile(join(root, 'example.txt'), 'example')
    expect(LocalFileReferenceService.defaultExcludedDirectories).toEqual(DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES)
    const index = LocalFileReferenceService.createWorkspaceSearch(root)
    try {
      expect(await index.list('example', new AbortController().signal)).toMatchObject([{ path: 'example.txt' }])
    } finally { index.dispose() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

const fsControl = vi.hoisted(() => ({
  /** Absolute path whose `readdir` rejects; the injectable stand-in for chmod 0. */
  denyReaddir: undefined as string | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: vi.fn((async (path: unknown, ...rest: never[]) => {
      if (fsControl.denyReaddir !== undefined && String(path) === fsControl.denyReaddir) {
        throw Object.assign(new Error('EACCES: injected unreadable directory'), { code: 'EACCES' })
      }
      return (actual.readdir as (path: unknown, ...args: never[]) => Promise<unknown>)(path, ...rest)
    }) as typeof actual.readdir),
  }
})

const searches: WorkspaceFileSearch[] = []
const roots: string[] = []
/** Permission-stripped directories; restored before cleanup can remove them. */
const locks: string[] = []

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-file-autocomplete-'))
  roots.push(root)
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'docs'), { recursive: true })
  await mkdir(join(root, '.hidden'), { recursive: true })
  await mkdir(join(root, 'node_modules', 'ignored-package'), { recursive: true })
  await writeFile(join(root, 'README.md'), 'readme')
  await writeFile(join(root, 'src', 'tui.spec.ts'), 'test')
  await writeFile(join(root, 'src', 'terminal-view.ts'), 'view')
  await writeFile(join(root, 'docs', 'design notes.md'), 'design')
  await writeFile(join(root, '.hidden', 'secret.txt'), 'hidden')
  await writeFile(join(root, 'node_modules', 'ignored-package', 'index.js'), 'ignored')
  try {
    await symlink(join(root, 'src', 'tui.spec.ts'), join(root, 'linked-test.ts'))
  } catch (_symlinkDenied) {
    // Windows may deny symlink creation without Developer Mode; the product
    // still skips every non-file/non-directory Dirent on platforms that expose one.
  }
  return root
}

async function filesIn(paths: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-file-autocomplete-'))
  roots.push(root)
  for (const path of paths) {
    const absolute = join(root, path)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, 'content')
  }
  return root
}

function search(root: string, overrides: Partial<ConstructorParameters<typeof WorkspaceFileSearch>[1]> = {}): WorkspaceFileSearch {
  const instance = new WorkspaceFileSearch(root, {
    maxResults: overrides.maxResults ?? 20,
    maxEntries: overrides.maxEntries ?? 10_000,
    excludedDirectories: overrides.excludedDirectories ?? ['.git', 'node_modules'],
  })
  searches.push(instance)
  return instance
}

afterEach(async () => {
  for (const locked of locks.splice(0)) await chmod(locked, 0o700).catch(() => undefined)
  for (const instance of searches.splice(0)) instance.dispose()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  pinyinControl.prepared.length = 0
  vi.mocked(readdir).mockClear()
})

describe('file-reference grammar', () => {
  it('recognizes boundary and quoted mentions without treating emails as references', () => {
    expect(activeAtToken('@src/tu', 7)).toEqual({ prefix: '@src/tu', query: 'src/tu', quoted: false })
    expect(activeAtToken('read @"docs/design n', 20)).toEqual({
      prefix: '@"docs/design n',
      query: 'docs/design n',
      quoted: true,
    })
    expect(activeAtToken('mail a@b.test', 13)).toBeUndefined()
    expect(activeAtToken('done @src/x" next', 17)).toBeUndefined()
  })

  it('formats files, directories, quotes, and rejects unsafe editor values', () => {
    expect(formatFileMention({ path: 'src/index.ts', kind: 'file' }, false)).toBe('@src/index.ts')
    expect(formatFileMention({ path: 'src', kind: 'directory' }, false)).toBe('@src/')
    expect(formatFileMention({ path: 'docs/design notes.md', kind: 'file' }, false))
      .toBe('@"docs/design notes.md"')
    expect(formatFileMention({ path: 'docs/design notes', kind: 'directory' }, false))
      .toBe('@"docs/design notes/')
    expect(formatFileMention({ path: 'README.md', kind: 'file' }, true)).toBe('@"README.md"')
    expect(formatFileMention({ path: 'bad\nname', kind: 'file' }, false)).toBeUndefined()
    expect(formatFileMention({ path: 'bad "name".md', kind: 'file' }, false)).toBeUndefined()
    expect(formatFileMention({ path: 'bad"name.md', kind: 'file' }, false)).toBeUndefined()
  })
})

describe('WorkspaceFileSearch', () => {
  it('lists live directory levels, descends, quotes spaces, and filters hidden/excluded entries', async () => {
    const root = await workspace()
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('', signal)).toEqual([
      { path: 'docs', kind: 'directory' },
      { path: 'src', kind: 'directory' },
      { path: 'README.md', kind: 'file' },
    ])
    expect(await files.list('src/', signal)).toEqual([
      { path: 'src/terminal-view.ts', kind: 'file' },
      { path: 'src/tui.spec.ts', kind: 'file' },
    ])
    expect(await files.list('src/ts', signal)).toEqual([
      { path: 'src/tui.spec.ts', kind: 'file' },
      { path: 'src/terminal-view.ts', kind: 'file' },
    ])
    expect(await files.list('docs/design n', signal)).toEqual([
      { path: 'docs/design notes.md', kind: 'file' },
    ])
    expect(await files.list('node_modules/', signal)).toEqual([])
    expect(await files.list('.hidden/', signal)).toEqual([
      { path: '.hidden/secret.txt', kind: 'file' },
    ])
    const absoluteSrc = `${join(root, 'src').replaceAll('\\', '/')}/`
    expect(await files.list(`${absoluteSrc}tui`, signal)).toEqual([
      { path: `${absoluteSrc}tui.spec.ts`, kind: 'file' },
      { path: `${absoluteSrc}terminal-view.ts`, kind: 'file' },
    ])
    expect(await files.list('~/.dsh-file-autocomplete-missing/', signal)).toEqual([])
    expect(await files.list('../', signal)).toEqual([])
    expect(await files.list('README.md/', signal)).toEqual([])
  })

  it('does not traverse directory symlinks during direct completion', async () => {
    const root = await workspace()
    const outside = await mkdtemp(join(tmpdir(), 'dsh-file-autocomplete-outside-'))
    roots.push(outside)
    await writeFile(join(outside, 'outside-secret.txt'), 'secret')
    await symlink(
      outside,
      join(root, 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('escape/', signal)).toEqual([])
    expect(await files.list('escape/outside', signal)).toEqual([])
  })

  it('ranks basename and subsequence fuzzy matches across the bounded workspace index', async () => {
    const root = await workspace()
    await writeFile(join(root, 'src', 'tspc-helper.ts'), 'helper')
    const files = search(root, { maxResults: 2 })
    const signal = new AbortController().signal

    expect(await files.list('tspc', signal)).toEqual([
      { path: 'src/tspc-helper.ts', kind: 'file' },
      { path: 'src/tui.spec.ts', kind: 'file' },
    ])
    expect(await files.list('README.md', signal)).toEqual([
      { path: 'README.md', kind: 'file' },
    ])
    expect(await files.list('terminal', signal)).toEqual([
      { path: 'src/terminal-view.ts', kind: 'file' },
    ])
    expect(await files.list('secret', signal)).toEqual([])
    expect(await files.list('.hidden', signal)).toEqual([
      { path: '.hidden', kind: 'directory' },
      { path: '.hidden/secret.txt', kind: 'file' },
    ])
  })

  it('serves an invalidated index while its replacement builds, then swaps it in', async () => {
    const root = await workspace()
    const files = search(root)
    const signal = new AbortController().signal
    expect(await files.list('fresh-file', signal)).toEqual([])
    await writeFile(join(root, 'fresh-file.ts'), 'fresh')
    // No invalidation: the settled traversal is still the answer.
    expect(await files.list('fresh-file', signal)).toEqual([])
    files.invalidate()
    // The stale entries answer this query; the rebuild runs behind the caret.
    expect(await files.list('fresh-file', signal)).toEqual([])
    await vi.waitFor(async () => {
      expect(await files.list('fresh-file', signal)).toEqual([
        { path: 'fresh-file.ts', kind: 'file' },
      ])
    })
    files.dispose()
    expect(await files.list('fresh-file', signal)).toEqual([])
    files.dispose()
  })

  it('keeps the stale entries when the workspace root is unreadable, and retries once it returns', async () => {
    const root = await workspace()
    const files = search(root)
    const signal = new AbortController().signal
    expect(await files.list('README', signal)).toEqual([{ path: 'README.md', kind: 'file' }])
    const rootReads = () => vi.mocked(readdir).mock.calls.filter(([path]) => String(path) === root).length
    const initialReads = rootReads()

    // A root that vanishes under a live index: an unreadable branch costs its
    // own candidates, but an unreadable root must not be published as an
    // empty workspace over entries that are still good.
    await rm(root, { recursive: true, force: true })
    files.invalidate()
    expect(await files.list('README', signal)).toEqual([{ path: 'README.md', kind: 'file' }])
    await vi.waitFor(async () => {
      expect(await files.list('README', signal)).toEqual([{ path: 'README.md', kind: 'file' }])
      expect(rootReads()).toBeGreaterThan(initialReads + 1)
    })

    // A retry can read the root as soon as it exists; publish its files together.
    const replacement = await mkdtemp(`${root}-replacement-`)
    roots.push(replacement)
    await writeFile(join(replacement, 'restored.ts'), 'restored')
    await rename(replacement, root)
    await vi.waitFor(async () => {
      expect(await files.list('restored', signal)).toEqual([{ path: 'restored.ts', kind: 'file' }])
    })
  })

  // chmod 0 can only deny directory reads on POSIX to a non-root owner:
  // Windows exposes no directory permission bits for readdir, and root
  // bypasses them. Where the fixture stays readable the sealed candidate is
  // indexed, so the unreadable-branch behavior is pinned on POSIX non-root.
  it.runIf(
    process.getuid !== undefined && process.getuid() !== 0,
  )('lets an unreadable subtree cost only its own candidates', async () => {
    const root = await workspace()
    const locked = join(root, 'locked')
    await mkdir(locked, { recursive: true })
    await writeFile(join(locked, 'sealed.ts'), 'sealed')
    await chmod(locked, 0o000)
    locks.push(locked)
    const files = search(root)
    const signal = new AbortController().signal

    // The branch itself yields nothing, and the rest of the tree still does.
    expect(await files.list('sealed', signal)).toEqual([])
    expect(await files.list('README', signal)).toEqual([{ path: 'README.md', kind: 'file' }])
    // The directory is still offered: only reading through it fails.
    expect(await files.list('locked', signal)).toEqual([{ path: 'locked', kind: 'directory' }])
  })

  // The chmod-0 fixture above cannot be built on Windows (no directory
  // permission bits) or as root (bits are bypassed). An injected readdir
  // failure keeps the unreadable-branch behavior covered on every platform.
  it('lets an injected readdir failure cost only its own candidates', async () => {
    const root = await workspace()
    const locked = join(root, 'locked')
    await mkdir(locked, { recursive: true })
    await writeFile(join(locked, 'sealed.ts'), 'sealed')
    fsControl.denyReaddir = locked
    try {
      const files = search(root)
      const signal = new AbortController().signal

      // The branch itself yields nothing, and the rest of the tree still does.
      expect(await files.list('sealed', signal)).toEqual([])
      expect(await files.list('README', signal)).toEqual([{ path: 'README.md', kind: 'file' }])
      // The directory is still offered: only reading through it fails.
      expect(await files.list('locked', signal)).toEqual([{ path: 'locked', kind: 'directory' }])
    } finally {
      fsControl.denyReaddir = undefined
    }
  })

  it('enforces the entry cap', async () => {
    const root = await workspace()
    const capped = search(root, { maxEntries: 2 })
    expect(await capped.list('README', new AbortController().signal)).toEqual([
      { path: 'README.md', kind: 'file' },
    ])
  })

  it('never traverses an excluded build output, so generated twins cannot outrank sources', async () => {
    const root = await workspace()
    await mkdir(join(root, 'dist'), { recursive: true })
    await writeFile(join(root, 'dist', 'terminal-view.js'), 'built')
    const files = search(root, { excludedDirectories: [...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES] })
    expect(await files.list('terminal-view', new AbortController().signal)).toEqual([
      { path: 'src/terminal-view.ts', kind: 'file' },
    ])
    expect(await files.list('dist/', new AbortController().signal)).toEqual([])
  })

  it('still offers a `lib` tree, where several ecosystems keep their sources', async () => {
    const root = await workspace()
    await mkdir(join(root, 'lib'), { recursive: true })
    await writeFile(join(root, 'lib', 'gem-entry.rb'), 'source')
    const files = search(root, { excludedDirectories: [...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES] })
    expect(await files.list('gem-entry', new AbortController().signal)).toEqual([
      { path: 'lib/gem-entry.rb', kind: 'file' },
    ])
  })

  it('cancels individual callers, skips missing directories, and validates limits', async () => {
    const root = await workspace()
    expect(() => search(root, { maxResults: 0 })).toThrow('maxResults')
    expect(() => search(root, { maxEntries: 1.5 })).toThrow('maxEntries')
    expect(() => search(root, { excludedDirectories: ['nested/name'] })).toThrow('basenames')

    const files = search(root)
    expect(await files.list('missing/', new AbortController().signal)).toEqual([])

    const preAborted = new AbortController()
    preAborted.abort(new Error('pre-aborted'))
    await expect(files.list('tui', preAborted.signal)).rejects.toThrow('pre-aborted')

    files.invalidate()
    const running = new AbortController()
    const pending = files.list('tui', running.signal)
    running.abort(new Error('superseded'))
    await expect(pending).rejects.toThrow('superseded')

    files.invalidate()
    const nonErrorAbort = new AbortController()
    const nonErrorPending = files.list('tui', nonErrorAbort.signal)
    nonErrorAbort.abort('cancelled')
    await expect(nonErrorPending).rejects.toThrow('file search aborted')
  })

  it('matches Chinese file and directory names by full pinyin, initials, incomplete syllables, and ü=v', async () => {
    const root = await filesIn([
      '协调/计划.md',
      '修改协调者.md',
      '旅行.md',
      '重庆.md',
    ])
    const files = search(root)
    const signal = new AbortController().signal

    for (const query of ['xietiao', 'xie', 'xiet', 'xt']) {
      expect(await files.list(query, signal)).toEqual([
        { path: '协调', kind: 'directory' },
        { path: '修改协调者.md', kind: 'file' },
        { path: '协调/计划.md', kind: 'file' },
      ])
    }
    expect(await files.list('xiugai', signal)).toEqual([
      { path: '修改协调者.md', kind: 'file' },
    ])
    expect(await files.list('lvxing', signal)).toEqual([
      { path: '旅行.md', kind: 'file' },
    ])
    expect(await files.list('chongqing', signal)).toEqual([
      { path: '重庆.md', kind: 'file' },
    ])
    expect(await files.list('x', signal)).toEqual([])
  })

  it('ranks literal matches above full pinyin prefix, contains, literal fuzzy, and initials', async () => {
    const root = await filesIn(['xie.md', '协调.md', '修改协调者.md', 'x-i-e.md', 'xt.md', 'x-t.md'])
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('xie', signal)).toEqual([
      { path: 'xie.md', kind: 'file' },
      { path: '协调.md', kind: 'file' },
      { path: '修改协调者.md', kind: 'file' },
      { path: 'x-i-e.md', kind: 'file' },
    ])
    expect(await files.list('xt', signal)).toEqual([
      { path: 'xt.md', kind: 'file' },
      { path: 'x-t.md', kind: 'file' },
      { path: '协调.md', kind: 'file' },
      { path: '修改协调者.md', kind: 'file' },
    ])
  })

  it('matches Chinese directory entries by the last fragment only and keeps visibility and exclusions', async () => {
    const root = await filesIn([
      '协调/计划.md',
      '协调/说明.md',
      '.hidden/协调.md',
      'node_modules/协调.md',
      '.秘密.md',
      '秘密公开.md',
    ])
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('协调/', signal)).toEqual([
      { path: '协调/计划.md', kind: 'file' },
      { path: '协调/说明.md', kind: 'file' },
    ])
    expect(await files.list('协调/ji', signal)).toEqual([
      { path: '协调/计划.md', kind: 'file' },
    ])
    expect(await files.list('协调/xietiao', signal)).toEqual([])
    expect(await files.list('协调/xie', signal)).toEqual([])
    expect(await files.list('.hidden/xietiao', signal)).toEqual([
      { path: '.hidden/协调.md', kind: 'file' },
    ])
    expect(await files.list('node_modules/', signal)).toEqual([])
    expect(await files.list('xietiao', signal)).toEqual([
      { path: '协调', kind: 'directory' },
      { path: '协调/计划.md', kind: 'file' },
      { path: '协调/说明.md', kind: 'file' },
    ])
    expect(await files.list('mimi', signal)).toEqual([
      { path: '秘密公开.md', kind: 'file' },
    ])
    expect(await files.list('.秘密', signal)).toEqual([
      { path: '.秘密.md', kind: 'file' },
    ])
  })

  it('finds Chinese matches after scanning more than maxResults candidates', async () => {
    const english = Array.from({ length: 25 }, (_, index) => `alpha-${String(index + 1).padStart(2, '0')}.txt`)
    const root = await filesIn([
      ...english,
      '修改协调者.md',
      ...english.map(name => `big/${name}`),
      'big/修改协调者.md',
    ])
    const files = search(root, { maxResults: 20 })
    const signal = new AbortController().signal

    expect(await files.list('xietiao', signal)).toEqual([
      { path: '修改协调者.md', kind: 'file' },
      { path: 'big/修改协调者.md', kind: 'file' },
    ])
    expect(await files.list('big/xietiao', signal)).toEqual([
      { path: 'big/修改协调者.md', kind: 'file' },
    ])
  })

  it('matches a Chinese filename progressively as pinyin characters are typed', async () => {
    const root = await filesIn(['协调计划.md'])
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('x', signal)).toEqual([])
    for (const query of ['xi', 'xie', 'xiet', 'xieti', 'xietia', 'xietiao', 'xietiaoj', 'xietiaoji']) {
      expect(await files.list(query, signal)).toEqual([{ path: '协调计划.md', kind: 'file' }])
    }
  })

  it('prepares readings once per unique Chinese segment, skips pure English, and reuses keys', async () => {
    const root = await filesIn([
      'alpha.txt',
      'src/beta.ts',
      '协调/计划.md',
      '协调/说明.md',
      '修改协调者.md',
    ])
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('alpha.txt', signal)).toEqual([{ path: 'alpha.txt', kind: 'file' }])
    expect(pinyinControl.prepared).toEqual([])
    expect(await files.list('xietiao', signal)).toEqual([
      { path: '协调', kind: 'directory' },
      { path: '修改协调者.md', kind: 'file' },
      { path: '协调/计划.md', kind: 'file' },
      { path: '协调/说明.md', kind: 'file' },
    ])
    expect(pinyinControl.prepared).toHaveLength(4)
    expect(pinyinControl.prepared).toEqual(expect.arrayContaining(['协调', '计划.md', '说明.md', '修改协调者.md']))
    const conversions = pinyinControl.prepared.length

    expect(await files.list('xt', signal)).toEqual([
      { path: 'alpha.txt', kind: 'file' },
      { path: '协调', kind: 'directory' },
      { path: '修改协调者.md', kind: 'file' },
      { path: '协调/计划.md', kind: 'file' },
      { path: '协调/说明.md', kind: 'file' },
    ])
    expect(await files.list('xieti', signal)).toEqual([
      { path: '协调', kind: 'directory' },
      { path: '修改协调者.md', kind: 'file' },
      { path: '协调/计划.md', kind: 'file' },
      { path: '协调/说明.md', kind: 'file' },
    ])
    expect(await files.list('协调/ji', signal)).toEqual([
      { path: '协调/计划.md', kind: 'file' },
    ])
    expect(pinyinControl.prepared).toHaveLength(conversions)
  })

  it('reuses prepared readings for unchanged paths across invalidation and clears on dispose', async () => {
    const root = await filesIn(['稳定.md', '旧协调.md'])
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('xietiao', signal)).toEqual([{ path: '旧协调.md', kind: 'file' }])
    expect(pinyinControl.prepared).toHaveLength(2)
    const initial = pinyinControl.prepared.length

    await rm(join(root, '旧协调.md'))
    await writeFile(join(root, '新协调.md'), 'new')
    files.invalidate()
    await vi.waitFor(async () => {
      expect(await files.list('xinxietiao', signal)).toEqual([{ path: '新协调.md', kind: 'file' }])
    })
    expect(pinyinControl.prepared).toHaveLength(initial + 1)
    expect(pinyinControl.prepared.filter(text => text === '稳定.md')).toHaveLength(1)
    expect(await files.list('jiuxietiao', signal)).toEqual([])
    files.dispose()
    expect(await files.list('xietiao', signal)).toEqual([])
  })

  it('searches Chinese directory names and deeper path segments', async () => {
    const root = await filesIn(['项目/协调/说明.md'])
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('xiangmu', signal)).toEqual([
      { path: '项目', kind: 'directory' },
      { path: '项目/协调', kind: 'directory' },
      { path: '项目/协调/说明.md', kind: 'file' },
    ])
    expect(await files.list('xietiao', signal)).toEqual([
      { path: '项目/协调', kind: 'directory' },
      { path: '项目/协调/说明.md', kind: 'file' },
    ])
    expect(await files.list('shuoming', signal)).toEqual([
      { path: '项目/协调/说明.md', kind: 'file' },
    ])
  })

  it('matches Chinese directories for English-named files and prefers literal fuzzy over initials', async () => {
    const root = await filesIn(['协调/design.md', '协调/x-t.md'])
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('xietiao', signal)).toEqual([
      { path: '协调', kind: 'directory' },
      { path: '协调/x-t.md', kind: 'file' },
      { path: '协调/design.md', kind: 'file' },
    ])
    expect(await files.list('xt', signal)).toEqual([
      { path: '协调/x-t.md', kind: 'file' },
      { path: '协调', kind: 'directory' },
      { path: '协调/design.md', kind: 'file' },
    ])
  })

  it('keeps the basename score when both basename and parent pinyin match', async () => {
    const root = await filesIn(['协调/协调计划.md'])
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('xietiao', signal)).toEqual([
      { path: '协调', kind: 'directory' },
      { path: '协调/协调计划.md', kind: 'file' },
    ])
  })

  it('bounds prepared readings to maxEntries without churning cached segments', async () => {
    const root = await filesIn(['甲.md', '乙.md', '丙.md'])
    const files = search(root, { maxEntries: 2 })
    const signal = new AbortController().signal

    expect(await files.list('./bi', signal)).toEqual([{ path: './丙.md', kind: 'file' }])
    expect(pinyinControl.prepared).toHaveLength(3)
    expect(await files.list('./bin', signal)).toEqual([{ path: './丙.md', kind: 'file' }])
    expect(pinyinControl.prepared).toHaveLength(4)
    expect(await files.list('./bing', signal)).toEqual([{ path: './丙.md', kind: 'file' }])
    expect(pinyinControl.prepared).toHaveLength(5)
    expect(pinyinControl.prepared.slice(3)).toEqual(['甲.md', '甲.md'])
  })

  it('keeps a Han segment without a dictionary reading cached without reconverting it', async () => {
    const root = await filesIn(['𠀀.md'])
    const files = search(root)
    const signal = new AbortController().signal

    expect(await files.list('./xie', signal)).toEqual([])
    expect(await files.list('./xie', signal)).toEqual([])
    expect(pinyinControl.prepared).toEqual(['𠀀.md'])
  })
})
