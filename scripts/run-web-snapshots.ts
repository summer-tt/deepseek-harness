/** Run serial browser owners before one bounded snapshot pool. */
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { pnpmInvocation } from './pnpm-invocation.ts'

const serialFiles = [
  'apps/web/tests/hmr-live.e2e.ts',
  'apps/web/tests/client-plugin-live.e2e.ts',
  // Recorded SVG streaming retains live heartbeat assertions; reserve its browser CPU budget.
  'apps/web/tests/present-svg.e2e.ts',
]
const filters = process.argv.slice(2)
process.env.DSH_SNAPSHOT ??= 'replay'
const workerRaw = process.env.DSH_WEB_SNAPSHOT_WORKERS ?? String(Math.min(availableParallelism(), 4))
const workers = Number.parseInt(workerRaw, 10)
if (!Number.isSafeInteger(workers) || workers < 1 || String(workers) !== workerRaw) {
  throw new Error(`DSH_WEB_SNAPSHOT_WORKERS must be a positive integer, got ${JSON.stringify(workerRaw)}.`)
}
const invocation = pnpmInvocation(['exec', 'vitest', 'run', '--config', 'vitest.web.config.ts'])
process.exitCode = await runSnapshots()

async function runSnapshots(): Promise<number> {
  // Vitest owns filter parsing. A focused run must never expand to unrelated serial files.
  if (filters.length > 0 || process.env.DSH_SNAPSHOT !== 'replay' || workers === 1) {
    return run(invocation.command, [...invocation.args, ...filters])
  }
  for (const file of serialFiles) {
    const status = await run(invocation.command, [...invocation.args, file])
    if (status !== 0) return status
  }
  return run(invocation.command, [
    ...invocation.args,
    ...serialFiles.map(file => `--exclude=${file}`),
    '--fileParallelism',
    `--maxWorkers=${String(workers)}`,
  ])
}

function run(command: string, args: string[]): Promise<number> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (exitCode, signalCode) => {
      if (signalCode !== null) {
        console.error(`web snapshots terminated by ${signalCode}`)
        resolveRun(1)
        return
      }
      resolveRun(exitCode ?? 1)
    })
  })
}
