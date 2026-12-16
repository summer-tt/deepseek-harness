import { homedir } from 'node:os'
import { expect, it } from 'vitest'
import { codingHarness } from './harness.ts'

it.each([undefined, 'todo_write', 'bash'] as const)('only registers the requested headless tool (%s)', async (tool) => {
  const ctx = await codingHarness(homedir(), tool === undefined ? { persistenceRoot: homedir() } : { tool })
  try {
    for (const name of ['todo_write', 'bash']) expect(ctx.tools.get(name) !== undefined).toBe(tool === name)
    if (tool === 'bash') {
      const policy = { mode: 'workspace-write', workspaceRoot: homedir() }
      expect(ctx.sandboxPolicy.resolve()).toMatchObject(policy)
      expect(ctx.shell.resolve({ command: 'pwd' })).toMatchObject({ workdir: homedir(), sandboxPolicy: policy })
    } else {
      expect(ctx.get('shell')).toBeUndefined()
    }
  } finally { await ctx.fiber.dispose() }
})
