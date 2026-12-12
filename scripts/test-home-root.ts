/** Own skipped files and failed collections as well as normally completed suites. */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    testHomeRoot: string
  }
}

/**
 * Keep sandbox fixtures outside the platform's automatically writable temp directories.
 * @param project - Vitest project allocating private per-file homes.
 * @returns cleanup after the last worker exits.
 */
export default function setup(project: TestProject): () => void {
  const root = mkdtempSync(join(import.meta.dirname, '../node_modules/.dsh-test-'))
  project.provide('testHomeRoot', root)
  return () => { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
}
