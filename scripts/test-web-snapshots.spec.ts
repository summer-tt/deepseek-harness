import { availableParallelism } from 'node:os'
import { expect, it } from 'vitest'
import { webSnapshotRuns } from './run-web-snapshots.ts'
import { WEB_SNAPSHOT_SERIAL_FILES } from './web-snapshot-projects.ts'

const replay = { DSH_SNAPSHOT: 'replay', DSH_WEB_SNAPSHOT_WORKERS: '2' }

it('forwards focused runs once without introducing unrelated browser files', () => {
  const filters = ['apps/web/tests/hmr-live.e2e.ts', '-t', 'a pattern with spaces']
  expect(webSnapshotRuns(filters, replay)).toEqual([filters])
})

it('leaves recording, refresh and unsharded single-worker runs serial', () => {
  for (const mode of ['record', 'refresh']) expect(webSnapshotRuns([], { ...replay, DSH_SNAPSHOT: mode })).toEqual([[]])
  expect(webSnapshotRuns([], { ...replay, DSH_WEB_SNAPSHOT_WORKERS: '1' })).toEqual([[]])
})

it('runs serial files only on the final shard, even with a single worker per shard', () => {
  const pool = ['--project=web', '--project=web-slice:*', '--fileParallelism']
  const first = webSnapshotRuns([], { ...replay, DSH_WEB_SNAPSHOT_WORKERS: '1', DSH_WEB_SNAPSHOT_SHARD: '1/2' })
  expect(first).toEqual([[...pool, '--maxWorkers=1', '--shard=1/2']])
  const last = webSnapshotRuns([], { ...replay, DSH_WEB_SNAPSHOT_SHARD: '2/2' })
  expect(last).toEqual([
    ...WEB_SNAPSHOT_SERIAL_FILES.map(file => ['--project=web-serial', file]),
    [...pool, '--maxWorkers=2', '--shard=2/2'],
  ])
})

it('uses a bounded default for unset or empty CI worker settings and rejects malformed limits', () => {
  const runs = webSnapshotRuns([], { DSH_SNAPSHOT: 'replay' })
  expect(webSnapshotRuns([], { DSH_SNAPSHOT: 'replay', DSH_WEB_SNAPSHOT_WORKERS: '' })).toEqual(runs)
  const workers = Math.min(availableParallelism(), 4)
  if (workers === 1) expect(runs).toEqual([[]])
  else expect(runs.at(-1)).toContain(`--maxWorkers=${String(workers)}`)
  for (const raw of ['0', '-1', '2x']) {
    expect(() => webSnapshotRuns([], { ...replay, DSH_WEB_SNAPSHOT_WORKERS: raw })).toThrow('DSH_WEB_SNAPSHOT_WORKERS')
  }
})
