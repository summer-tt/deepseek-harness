/**
 * Host-workspace discovery for `@file` completion. The index contains paths
 * only: selected values remain ordinary prompt text and file contents stay
 * behind the model-facing `read` tool.
 *
 * @module @deepseek-ai/dsh-file-reference-local/src/search
 */

import { lstat, readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference'
import {
  isFileSearchPolicy,
  type FileSearchPolicy,
  type ReferenceSearchPolicyRequest,
  type ReferenceSearchPolicyResolver,
} from '@deepseek-ai/dsh-util-text-search'

export { activeAtToken, formatFileMention } from '@deepseek-ai/dsh-file-reference/grammar'

/** Default maximum file and directory candidates rendered for one query. */
export const DEFAULT_FILE_SEARCH_MAX_RESULTS = 20
/** Default maximum entries retained in one workspace search index. */
export const DEFAULT_FILE_SEARCH_MAX_ENTRIES = 50_000
/**
 * Directory basenames omitted from traversal unless the deployment overrides
 * them: version-control and dependency stores plus build-output names that no
 * ecosystem also uses for sources. Generated files carry the basenames of the
 * sources that produced them, so an unfiltered tree both spends the entry
 * budget twice and ranks `dist/x.js` beside `src/x.ts` for every query.
 *
 * `lib` is deliberately absent: Ruby gems and many npm packages keep their
 * sources there, and excluding it would make `@` miss those sources entirely
 * and silently. A workspace that builds into `lib` adds it through
 * `excludedDirectories`.
 */
export const DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES = [
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.gradle',
] as const

/** Resolved limits and exclusions for one workspace index. */
export interface FileSearchConfig {
  /** Maximum ranked candidates returned for one query. */
  maxResults: number
  /** Maximum indexed files and directories. */
  maxEntries: number
  /** Directory basenames never traversed or offered. */
  excludedDirectories: readonly string[]
}

interface SearchEntry {
  readonly path: string
  readonly name: string
  readonly kind: FileReferenceCandidate['kind']
  readonly visible: boolean
}

interface RankedPath {
  entry: SearchEntry
  score: number
}

interface IndexGeneration {
  controller: AbortController
  promise: Promise<SearchEntry[]>
}

/** A completed traversal and the invalidation counter it observed at its start. */
interface SettledIndex {
  entries: SearchEntry[]
  startedAt: number
}

/**
 * Cancellable, reusable fuzzy index rooted at one agent working directory.
 * Directory-scoped queries list live state; bare fuzzy queries share one
 * bounded traversal. Only the first query of a workspace waits for that
 * traversal — an invalidated index keeps answering while its replacement
 * builds behind the caret.
 */
export class WorkspaceFileSearch {
  private readonly excludedDirectories: ReadonlySet<string>
  private readonly resolvePolicy: ReferenceSearchPolicyResolver | undefined
  private readonly workspaceOwner: object = {}
  private directoryOwner: { readonly directory: string; readonly owner: object } | undefined
  private settled: SettledIndex | undefined
  private generation: IndexGeneration | undefined
  /** Monotonic invalidation counter; a settled index below it is stale. */
  private invalidations = 0
  private disposed = false

  constructor(
    private readonly root: string,
    private readonly config: FileSearchConfig,
    resolvePolicy?: ReferenceSearchPolicyResolver,
  ) {
    if (!Number.isSafeInteger(config.maxResults) || config.maxResults <= 0) {
      throw new Error('file search maxResults must be a positive safe integer')
    }
    if (!Number.isSafeInteger(config.maxEntries) || config.maxEntries <= 0) {
      throw new Error('file search maxEntries must be a positive safe integer')
    }
    if (config.excludedDirectories.some(name => name.length === 0 || name.includes('/') || name.includes('\\'))) {
      throw new Error('file search excludedDirectories entries must be non-empty directory basenames')
    }
    this.excludedDirectories = new Set(config.excludedDirectories)
    this.resolvePolicy = resolvePolicy
  }

  /**
   * Return ranked path candidates for the current token.
   * @param rawQuery - path text following `@` or `@"`.
   * @param signal - cancels this caller's wait without killing an index shared by a newer query.
   * @returns at most `maxResults` deterministic candidates.
   */
  async list(rawQuery: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    signal.throwIfAborted()
    if (this.disposed) return []
    const query = rawQuery.replaceAll('\\', '/')
    const slash = query.lastIndexOf('/')
    if (query === '' || slash >= 0) {
      const directory = slash < 0 ? '' : query.slice(0, slash + 1)
      const fragment = slash < 0 ? '' : query.slice(slash + 1)
      return this.listDirectory(directory, fragment, signal)
    }
    const indexed = await this.indexFor(signal)
    signal.throwIfAborted()
    const includeHidden = query.startsWith('.') || query.includes('/.')
    return this.rankTargets(indexed, query, this.config.maxResults, includeHidden, 'workspace', this.workspaceOwner, signal)
  }

  /**
   * Mark the index stale so a later bare query observes a fresh tree.
   *
   * The stale entries are kept and keep answering: a rebuild costs one
   * traversal of the whole workspace, and putting that in front of the caret
   * is what a caller invalidating on every tool result would otherwise pay.
   */
  invalidate(): void {
    this.invalidations += 1
  }

  /** Abort traversal and make later queries return no candidates. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation?.controller.abort(new Error('file search index disposed'))
    this.generation = undefined
    this.settled = undefined
    this.directoryOwner = undefined
  }

  /**
   * The entries a bare fuzzy query ranks. Only the first query of a workspace
   * waits for a traversal; afterwards a stale index answers immediately and
   * its replacement builds in the background.
   * @param signal - cancels this caller's wait without killing a shared traversal.
   * @returns indexed paths, at most one invalidation behind the tree.
   */
  private async indexFor(signal: AbortSignal): Promise<readonly SearchEntry[]> {
    const settled = this.settled
    if (settled === undefined) return waitForPromise(this.ensureIndex(), signal)
    if (settled.startedAt < this.invalidations) {
      void this.ensureIndex().catch(() => {
        // A background refresh failure is not this caller's error: the stale
        // entries still answer and `settled.startedAt` stays behind, so the
        // next bare query starts a fresh attempt.
      })
    }
    return settled.entries
  }

  private ensureIndex(): Promise<SearchEntry[]> {
    if (this.generation !== undefined) return this.generation.promise
    const controller = new AbortController()
    const startedAt = this.invalidations
    const generation = {
      controller,
      promise: Promise.resolve([] as SearchEntry[]),
    } satisfies IndexGeneration
    generation.promise = this.scanWorkspace(controller.signal).then(
      (entries) => {
        /* v8 ignore next -- disposal aborts this traversal, so it reaches the
         * rejection handler instead; the guard only covers a scan that finished
         * its last directory in the instant before the abort landed, and must
         * not hand a disposed index its entries back. */
        if (this.disposed) return entries
        this.generation = undefined
        this.settled = { entries, startedAt }
        return entries
      },
      (error: unknown) => {
        /* v8 ignore next -- dispose clears `generation` synchronously; this only protects an unexpected scan failure */
        if (this.generation === generation) this.generation = undefined
        throw error
      },
    )
    this.generation = generation
    return generation.promise
  }

  private async scanWorkspace(signal: AbortSignal): Promise<SearchEntry[]> {
    const indexed: SearchEntry[] = []
    const directories: { absolute: string; relative: string; visible: boolean }[] = [{
      absolute: this.root,
      relative: '',
      visible: true,
    }]
    for (let cursor = 0; cursor < directories.length && indexed.length < this.config.maxEntries; cursor += 1) {
      signal.throwIfAborted()
      const directory = directories[cursor]
      /* v8 ignore next 3 -- cursor is bounded by this exact queue's length. */
      if (directory === undefined) {
        throw new Error('file search selected a missing directory')
      }
      // The root is not a subtree: an unreadable branch costs its own
      // candidates, but an unreadable root means the traversal learned
      // nothing. Letting that settle would publish an empty index over
      // entries that are still good and leave no invalidation to retry from.
      const entries = cursor === 0
        ? await readWorkspaceRoot(directory.absolute, signal)
        : await readDirectory(directory.absolute, signal)
      for (const entry of entries) {
        signal.throwIfAborted()
        const path = directory.relative === '' ? entry.name : `${directory.relative}/${entry.name}`
        const isDirectory = entry.isDirectory()
        if (!isDirectory && !entry.isFile()) continue
        if (isDirectory && this.excludedDirectories.has(entry.name)) continue
        const visible = directory.visible && !entry.name.startsWith('.')
        indexed.push({
          path,
          name: entry.name,
          kind: isDirectory ? 'directory' : 'file',
          visible,
        })
        if (isDirectory) {
          directories.push({
            absolute: join(directory.absolute, entry.name),
            relative: path,
            visible,
          })
        }
        if (indexed.length >= this.config.maxEntries) break
      }
    }
    return indexed
  }

  private async listDirectory(
    displayDirectory: string,
    fragment: string,
    signal: AbortSignal,
  ): Promise<FileReferenceCandidate[]> {
    if (displayDirectory.split('/').some(segment => this.excludedDirectories.has(segment))) return []
    const absolute = await resolveDisplayDirectory(this.root, displayDirectory, signal)
    if (absolute === undefined) return []
    const entries = await readDirectory(absolute, signal)
    signal.throwIfAborted()
    const targets: SearchEntry[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') && !fragment.startsWith('.')) continue
      const isDirectory = entry.isDirectory()
      if (!isDirectory && !entry.isFile()) continue
      if (isDirectory && this.excludedDirectories.has(entry.name)) continue
      targets.push({
        path: `${displayDirectory}${entry.name}`,
        name: entry.name,
        kind: isDirectory ? 'directory' : 'file',
        visible: true,
      })
    }
    return this.rankTargets(targets, fragment, this.config.maxResults, true, 'directory', this.ownerForDirectory(displayDirectory), signal)
  }

  private ownerForDirectory(directory: string): object {
    if (this.directoryOwner?.directory !== directory) {
      this.directoryOwner = { directory, owner: {} }
    }
    return this.directoryOwner.owner
  }

  private rankTargets(
    targets: readonly SearchEntry[],
    query: string,
    limit: number,
    includeHidden: boolean,
    kind: 'workspace' | 'directory',
    owner: object,
    signal: AbortSignal,
  ): FileReferenceCandidate[] {
    const visible = targets.filter(target => includeHidden || target.visible)
    let policy: FileSearchPolicy | undefined
    if (this.resolvePolicy !== undefined) {
      try {
        const request: ReferenceSearchPolicyRequest = {
          kind,
          query,
          owner,
          limit: this.config.maxEntries,
        }
        const selected = this.resolvePolicy(request)
        if (isFileSearchPolicy(selected)) policy = selected
      } catch (_error: unknown) {
        signal.throwIfAborted()
      }
    }
    signal.throwIfAborted()
    if (policy === undefined) return this.rankVisible(visible, query, limit, kind, undefined)
    try {
      return this.rankVisible(visible, query, limit, kind, policy)
    } catch (_error: unknown) {
      signal.throwIfAborted()
      return this.rankVisible(visible, query, limit, kind, undefined)
    }
  }

  private rankVisible(
    targets: readonly SearchEntry[],
    query: string,
    limit: number,
    kind: 'workspace' | 'directory',
    policy: FileSearchPolicy | undefined,
  ): FileReferenceCandidate[] {
    const needle = query.toLowerCase()
    const ranked: RankedPath[] = []
    for (const target of targets) {
      let score = this.scoreTarget(target, needle)
      if (policy !== undefined) {
        let name: string
        if (kind === 'workspace') name = target.path
        else name = target.name
        const extra = policy.score(name)
        if (typeof extra === 'number' && Number.isFinite(extra) && (score === undefined || extra > score)) {
          score = extra
        }
      }
      if (score !== undefined) ranked.push({ entry: target, score })
    }
    ranked.sort((left, right) =>
      right.score - left.score
      || kindRank(left.entry.kind) - kindRank(right.entry.kind)
      || (query === '' ? 0 : left.entry.path.length - right.entry.path.length)
      || compareText(left.entry.path, right.entry.path))
    return ranked.slice(0, limit).map(({ entry }) => ({ path: entry.path, kind: entry.kind }))
  }

  private scoreTarget(
    target: SearchEntry,
    needle: string,
  ): number | undefined {
    if (needle === '') return 0
    const directoryBonus = target.kind === 'directory' ? 25 : 0
    const path = target.path.toLowerCase()
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (name === needle) return 1_000 + directoryBonus
    if (name.startsWith(needle)) return 900 + directoryBonus
    if (name.includes(needle)) return 700 + directoryBonus
    if (path.includes(needle)) return 500 + directoryBonus
    const subsequence = subsequenceScore(path, needle)
    return subsequence === undefined ? undefined : 300 + subsequence + directoryBonus
  }
}

async function resolveDisplayDirectory(
  root: string,
  displayDirectory: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const resolvedRoot = resolve(root)
  const absolute = resolve(resolvedRoot, displayDirectory === '' ? '.' : displayDirectory)
  const fromRoot = relative(resolvedRoot, absolute)
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) return undefined
  /* v8 ignore next -- only Windows can produce a cross-volume absolute relative path */
  if (isAbsolute(fromRoot)) return undefined
  let current = resolvedRoot
  for (const segment of fromRoot.split(sep).filter(Boolean)) {
    signal.throwIfAborted()
    current = join(current, segment)
    try {
      const status = await lstat(current)
      signal.throwIfAborted()
      if (status.isSymbolicLink() || !status.isDirectory()) return undefined
    } catch (_error: unknown) {
      signal.throwIfAborted()
      return undefined
    }
  }
  return absolute
}

async function readWorkspaceRoot(absolute: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const entries = await readdir(absolute, { withFileTypes: true })
  signal.throwIfAborted()
  return entries.sort((left, right) => compareText(left.name, right.name))
}

async function readDirectory(absolute: string, signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    const entries = await readdir(absolute, { withFileTypes: true })
    signal.throwIfAborted()
    return entries.sort((left, right) => compareText(left.name, right.name))
  } catch (_error: unknown) {
    /* v8 ignore start -- Windows chmod cannot make the unreadable-directory fixture fail readdir; POSIX behavior covers this fallback. */
    signal.throwIfAborted()
    // An unreadable/missing subtree contributes no candidates; other readable
    // branches remain useful and autocomplete is advisory.
    return []
    /* v8 ignore stop */
  }
}

function subsequenceScore(target: string, query: string): number | undefined {
  let targetIndex = 0
  let gap = 0
  for (const character of query) {
    const found = target.indexOf(character, targetIndex)
    if (found < 0) return undefined
    gap += found - targetIndex
    targetIndex = found + 1
  }
  return Math.max(0, 100 - gap)
}

function kindRank(kind: FileReferenceCandidate['kind']): number {
  return kind === 'directory' ? 0 : 1
}

function compareText(left: string, right: string): number {
  /* v8 ignore next -- entries and candidates are unique; host enumeration
   * order determines which comparison direction sort requests. */
  return left < right ? -1 : left > right ? 1 : 0
}

function waitForPromise<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  /* v8 ignore next -- `list()` checks this signal immediately before its synchronous call into this helper */
  if (signal.aborted) return Promise.reject(errorReason(signal.reason, 'file search aborted'))
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => { rejectPromise(errorReason(signal.reason, 'file search aborted')) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolvePromise(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(errorReason(error, 'file search index failed'))
      },
    )
  })
}

function errorReason(reason: unknown, fallback: string): Error {
  return reason instanceof Error ? reason : new Error(fallback, { cause: reason })
}
