/**
 * Run serial browser owners before one bounded snapshot pool of the other projects
 * (scripts/web-snapshot-projects.ts).
 * `DSH_WEB_SNAPSHOT_SHARD=<index>/<count>` runs one weighted shard of the pool
 * (scripts/web-snapshot-sequencer.ts); the serial files, which rewrite the shared
 * build output, run only in the last shard so no other shard needs to wait for them.
 */
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  WEB_SNAPSHOT_POOL_PROJECTS,
  WEB_SNAPSHOT_SERIAL_FILES,
  WEB_SNAPSHOT_SERIAL_PROJECT,
  ownsWebSnapshotSerialFiles,
  parseWebSnapshotShard,
} from './web-snapshot-projects.ts'

const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url))

if (import.meta.main) {
  process.env.DSH_SNAPSHOT ??= 'replay'
  for (const args of webSnapshotRuns(process.argv.slice(2), process.env)) {
    const status = await run(args)
    if (status !== 0) {
      process.exitCode = status
      break
    }
  }
}

/**
 * Plan serial browser runs and the bounded replay pool.
 * @param filters - CLI arguments forwarded unchanged for a focused run.
 * @param env - snapshot mode, shard and optional worker limit.
 * @returns Vitest argument lists in execution order.
 */
export function webSnapshotRuns(filters: string[], env: NodeJS.ProcessEnv): string[][] {
  const workerRaw = env.DSH_WEB_SNAPSHOT_WORKERS || String(Math.min(availableParallelism(), 4))
  const workers = Number.parseInt(workerRaw, 10)
  if (!Number.isSafeInteger(workers) || workers < 1 || String(workers) !== workerRaw) {
    throw new Error(`DSH_WEB_SNAPSHOT_WORKERS must be a positive integer, got ${JSON.stringify(workerRaw)}.`)
  }
  const shard = parseWebSnapshotShard(env.DSH_WEB_SNAPSHOT_SHARD)
  // Vitest owns filter parsing. A focused run must never expand to unrelated serial files.
  if (filters.length > 0 || env.DSH_SNAPSHOT !== 'replay' || (workers === 1 && shard === undefined)) return [filters]

  const serial = ownsWebSnapshotSerialFiles(shard) ? WEB_SNAPSHOT_SERIAL_FILES : []
  const pool = [
    ...WEB_SNAPSHOT_POOL_PROJECTS.map(project => `--project=${project}`),
    '--fileParallelism',
    `--maxWorkers=${String(workers)}`,
  ]
  if (shard !== undefined) pool.push(`--shard=${String(shard.index)}/${String(shard.count)}`)
  return [...serial.map(file => [`--project=${WEB_SNAPSHOT_SERIAL_PROJECT}`, file]), pool]
}

function run(args: string[]): Promise<number> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [vitest, 'run', '--config', 'vitest.web.config.ts', ...args], { stdio: 'inherit' })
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
