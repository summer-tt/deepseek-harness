/** Own skipped files and failed collections as well as normally completed suites. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    testHomeRoot: string
    testTempRoot: string
    liveProvider: boolean
  }
}

/**
 * Keep sandbox fixtures outside the platform's automatically writable temp directories.
 * @param project - Vitest project allocating private per-file homes.
 * @returns cleanup after the last worker exits.
 */
export default function setup(project: TestProject): () => void {
  const roots = createTestRoots()
  try {
    project.provide('testHomeRoot', roots.home)
    project.provide('testTempRoot', roots.temp)
    return roots.dispose
  } catch (error) {
    roots.dispose()
    throw error
  }
}

/**
 * Allocate both directories in the parent so a failed worker cannot bypass their cleanup.
 * @returns Independent roots and the disposer for just this run.
 */
export function createTestRoots() {
  const home = mkdtempSync(join(import.meta.dirname, '../node_modules/.dsh-test-'))
  const remove = (path: string): void => { rmSync(path, { recursive: true, force: true, maxRetries: 3 }) }
  try {
    const temp = mkdtempSync(join(tmpdir(), 'vt-'))
    return { home, temp, dispose: () => { try { remove(temp) } finally { remove(home) } } }
  } catch (error) {
    remove(home)
    throw error
  }
}
