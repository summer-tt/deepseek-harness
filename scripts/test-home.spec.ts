import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { expect, inject, it } from 'vitest'

it('confines both the worker and its child to the project fixture before collection', () => {
  expect(dirname(homedir())).toBe(inject('testHomeRoot'))
  expect(process.env.USERPROFILE).toBe(homedir())
  const child = execFileSync(process.execPath, ['-e', `
    const keys = ['DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR',
      'DEEPSEEK_API_KEY', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'GIT_CONFIG_GLOBAL', 'XDG_CONFIG_HOME']
    console.log(JSON.stringify([require('node:os').homedir(), keys.filter(name => name in process.env)]))
  `], { encoding: 'utf8' })
  expect(JSON.parse(child)).toEqual([homedir(), []])
})
