/** Give each spec a private home and temp directory before importing its modules. */
import { mkdtempSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, inject } from 'vitest'
import { testEnvironment } from './test-environment.ts'

const home = mkdtempSync(join(inject('testHomeRoot'), 'home-'))
const temp = mkdtempSync(join(inject('testTempRoot'), 't'))
const original = { ...process.env }
const file = expect.getState().testPath ?? ''
const next = testEnvironment(original, home, temp, file, inject('liveProvider'))

// Browser installations can be shared. Profiles and user configuration stay private.
function browserCacheRoot(): string {
  if (process.platform === 'win32') return original.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches')
  return original.XDG_CACHE_HOME ?? join(homedir(), '.cache')
}
if (!next.PLAYWRIGHT_BROWSERS_PATH) next.PLAYWRIGHT_BROWSERS_PATH = join(browserCacheRoot(), 'ms-playwright')

function replaceEnvironment(values: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) if (!(key in values)) Reflect.deleteProperty(process.env, key)
  Object.assign(process.env, values)
}

// Late stream opens can outlive afterAll. The parent removes both roots once workers exit.
afterAll(() => { replaceEnvironment(original) })
replaceEnvironment(next)
