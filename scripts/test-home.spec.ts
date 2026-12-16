import { execFileSync, spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, inject, it, onTestFinished } from 'vitest'
import { createTestRoots } from './test-home-root.ts'
import { testEnvironment } from './test-environment.ts'

it('confines both the worker and its child to the project fixture before collection', () => {
  expect(dirname(homedir())).toBe(inject('testHomeRoot'))
  expect(dirname(tmpdir())).toBe(inject('testTempRoot'))
  expect(process.env.USERPROFILE).toBe(homedir())
  const child = execFileSync(process.execPath, ['-e', `
    const keys = ['DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR',
      'DEEPSEEK_API_KEY', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'GIT_CONFIG_GLOBAL', 'XDG_CONFIG_HOME',
      'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'DSH_BUNDLED_SKILL_DIR', 'DSH_FUTURE_PROFILE_PATH',
      'NPM_CONFIG_USERCONFIG', 'npm_config_userconfig', 'GOOGLE_APPLICATION_CREDENTIALS', 'EXAMPLE_PRIVATE_SESSION']
    console.log(JSON.stringify([require('node:os').homedir(), require('node:os').tmpdir(), keys.filter(name => name in process.env)]))
  `], { encoding: 'utf8' })
  expect(JSON.parse(child)).toEqual([homedir(), tmpdir(), []])
})

it('keeps live credentials specific to the requesting provider and rejects unknown inherited settings', () => {
  const env = {
    DEEPSEEK_API_KEY: 'model', ANTHROPIC_API_KEY: 'alternate', DSH_STAGEHAND_MODEL_API_KEY: 'browser',
    DSH_FUTURE_PROFILE_PATH: 'private', EXAMPLE_PRIVATE_SESSION: 'private', DBUS_SESSION_BUS_ADDRESS: 'bus',
  }
  for (const [file, live, expected] of [
    ['resume.e2e.ts', false, []], ['resume.e2e.ts', true, ['DEEPSEEK_API_KEY']],
    ['provider-apis.e2e.ts', true, ['ANTHROPIC_API_KEY']],
    ['browser-use-stagehand-native/tests/native.e2e.ts', true, ['DSH_STAGEHAND_MODEL_API_KEY']],
    ['native-containment.spec.ts', false, ['DBUS_SESSION_BUS_ADDRESS']],
  ] as const) {
    const selected = testEnvironment(env, homedir(), tmpdir(), file, live)
    expect(Object.keys(env).filter(key => key in selected)).toEqual(expected)
  }
})

it('keeps the web slice assignment in replay without exposing provider settings', () => {
  const file = 'apps/web/tests/forge-panel.e2e.ts'
  const slice = `${file}#2`
  const env = { DSH_SNAPSHOT: 'replay', DSH_WEB_SNAPSHOT_SLICE: slice, DEEPSEEK_API_KEY: 'fixture' }
  const selected = testEnvironment(env, homedir(), tmpdir(), file, false)
  expect(selected).toMatchObject({ DSH_SNAPSHOT: 'replay', DSH_WEB_SNAPSHOT_SLICE: slice })
  expect(selected).not.toHaveProperty('DEEPSEEK_API_KEY')
})

it('limits endpoint and model overrides to their provider suites across platform paths', () => {
  const env = {
    DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_SEARCH_API_TEST_BASE_URL: 'search-api', DEEPSEEK_SEARCH_BASE_URL: 'search',
    DEEPSEEK_SEARCH_MODEL: 'search-model', DEEPSEEK_FLASH_E2E: '1', DEEPSEEK_IN_HISTORY_MODEL: 'history',
    DSH_STAGEHAND_MODEL_API_KEY: 'stagehand', AZURE_OPENAI_API_KEY: 'azure',
  }
  for (const [file, expected] of [
    ['web-deepseek-api/tests/web-deepseek-api.e2e.ts', ['DEEPSEEK_API_KEY', 'DEEPSEEK_SEARCH_API_TEST_BASE_URL']],
    ['web-search-deepseek/tests/deepseek.e2e.ts', ['DEEPSEEK_API_KEY', 'DEEPSEEK_SEARCH_BASE_URL', 'DEEPSEEK_SEARCH_MODEL']],
    ['llm-deepseek/tests/runtime.e2e.ts', ['DEEPSEEK_API_KEY', 'DEEPSEEK_FLASH_E2E', 'DEEPSEEK_IN_HISTORY_MODEL']],
    ['llm-deepseek/tests/adapter.e2e.ts', ['DEEPSEEK_API_KEY', 'DEEPSEEK_IN_HISTORY_MODEL']],
    ['browser-use-stagehand-native/tests/native.e2e.ts', ['DSH_STAGEHAND_MODEL_API_KEY']],
    ['llm-pi-ai/tests/provider-apis.e2e.ts', ['AZURE_OPENAI_API_KEY']],
  ] as const) {
    const selected = testEnvironment(env, homedir(), tmpdir(), file.replaceAll('/', '\\'), true)
    expect(Object.keys(env).filter(key => key in selected)).toEqual(expected)
  }
})

it('keeps the opted-in SSH test isolated from provider credentials and other workers', () => {
  const env = { DSH_SSH_TEST_CONFIG: 'fixture', SSH_AUTH_SOCK: 'socket', DEEPSEEK_API_KEY: 'model', DSH_HOME: 'private' }
  const ssh = testEnvironment(env, homedir(), tmpdir(), 'packages/ssh/ssh/tests/live.e2e.ts', false)
  expect(Object.keys(env).filter(key => key in ssh)).toEqual(['DSH_SSH_TEST_CONFIG', 'SSH_AUTH_SOCK'])
  const other = testEnvironment(env, homedir(), tmpdir(), 'bootstrap.e2e.ts', false)
  expect(Object.keys(env).filter(key => key in other)).toEqual([])
})

it('reclaims aborted worker files without following links or deleting a concurrent run', () => {
  const first = createTestRoots()
  onTestFinished(first.dispose)
  const second = createTestRoots()
  onTestFinished(second.dispose)
  const profile = join(second.home, '.dsh')
  mkdirSync(profile)
  const marker = join(profile, 'user-settings')
  writeFileSync(marker, 'private', { mode: 0o600 })
  const before = statSync(marker)
  symlinkSync(profile, join(first.temp, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  const env = testEnvironment({ ...process.env, HOME: second.home, DSH_HOME: profile, NPM_CONFIG_USERCONFIG: marker },
    first.home, first.temp, 'local.spec.ts', false)
  const child = spawnSync(process.execPath, ['-e', `
    const os = require('node:os'), fs = require('node:fs'), path = require('node:path')
    if (process.env.DSH_HOME || process.env.NPM_CONFIG_USERCONFIG) process.exit(2)
    for (const folder of [os.homedir(), os.tmpdir()]) fs.writeFileSync(path.join(folder, 'residue'), 'unfinished')
    process.exit(17)
  `], { env, timeout: 5000 })
  expect(child.error).toBeUndefined()
  expect(child.signal).toBeNull()
  expect(child.status).toBe(17)
  for (const folder of [first.home, first.temp]) expect(existsSync(join(folder, 'residue'))).toBe(true)
  first.dispose()
  for (const folder of [first.home, first.temp]) expect(existsSync(folder)).toBe(false)
  expect(existsSync(second.temp)).toBe(true)
  expect(readFileSync(marker, 'utf8')).toBe('private')
  expect(statSync(marker)).toMatchObject({ ino: before.ino, mode: before.mode, mtimeMs: before.mtimeMs })
})
