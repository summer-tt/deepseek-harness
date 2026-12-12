/** Give each spec a private operating-system home before its imports and suite collection. */
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterAll, inject } from 'vitest'

const home = mkdtempSync(join(inject('testHomeRoot'), 'home-'))
const original = new Map<string, string | undefined>()
function set(name: string, value?: string): void {
  original.set(name, process.env[name])
  if (value === undefined) Reflect.deleteProperty(process.env, name)
  else process.env[name] = value
}

afterAll(() => {
  for (const [key, value] of original) {
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

// Playwright installs browser executables outside the repository. Keep the executable
// location while redirecting browser profiles and all user configuration to the fixture.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  const cache = process.platform === 'win32' ? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches')
      : process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache')
  set('PLAYWRIGHT_BROWSERS_PATH', join(cache, 'ms-playwright'))
}
for (const key of Object.keys(process.env)) {
  if (/^DSH_(HOME|AGENTS_HOME|PROFILE|PROFILE_DIR|INSTALL_DIR|PERMISSION_MODE|SESSION_ID)$/i.test(key)
    || /^(ZR_.*|GIT_(CONFIG.*|DIR|WORK_TREE)|SSH_AUTH_SOCK|XDG_.*_HOME)$/i.test(key)) set(key)
}
set('HOME', home)
set('USERPROFILE', home)
if (process.platform === 'win32') {
  set('APPDATA', join(home, 'AppData', 'Roaming'))
  set('LOCALAPPDATA', join(home, 'AppData', 'Local'))
}
