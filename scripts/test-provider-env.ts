/** Only provider workers read the repository environment file. Shell settings take precedence. */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { expect } from 'vitest'
import { providerKeys } from './test-environment.ts'

const path = resolve(import.meta.dirname, '../.env')
if (existsSync(path)) {
  const values = parseEnv(readFileSync(path, 'utf8'))
  for (const name of providerKeys(expect.getState().testPath ?? '')) {
    const value = values[name]
    if (value !== undefined) process.env[name] ??= value
  }
}
