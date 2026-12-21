import tsconfigPaths from 'vite-tsconfig-paths'
import { configDefaults, defineConfig } from 'vitest/config'
import WebSnapshotSequencer from './scripts/web-snapshot-sequencer.ts'
import { webSnapshotProjects } from './scripts/web-snapshot-projects.ts'
import { standardDecoratorPlugin, vitestExecArgv } from './vitest.shared.ts'

// Replay and refresh must stay keyless even when the developer has provider credentials.
const record = process.env.DSH_SNAPSHOT === 'record'

export default defineConfig({
  // Same resolution note as vitest.config.ts: the tsconfig.base.json paths
  // facade has no include (match-all), so apps/web/tests resolves bare
  // workspace imports to source like every other lane.
  plugins: [
    tsconfigPaths({ projects: ['./tsconfig.base.json'] }),
    standardDecoratorPlugin(),
  ],
  test: {
    execArgv: vitestExecArgv,
    globalSetup: ['./scripts/test-home-root.ts'],
    provide: { liveProvider: record },
    setupFiles: ['./scripts/test-home.ts', './scripts/test-proxy-environment.ts', ...(record ? ['./scripts/test-provider-env.ts'] : [])],
    // Serial, main, and sliced long-file projects; see scripts/web-snapshot-projects.ts.
    projects: webSnapshotProjects([
      'apps/web/tests/**/*.e2e.ts',
      'apps/web/tests/**/*.snapshot.ts',
      'packages/experimental/inspector/tests/client-browser.e2e.ts',
      'packages/client/ui-device-info/tests/built-lib.e2e.ts',
    ], configDefaults.exclude),
    // The replay runner enables parallelism after the exclusive browser tests.
    testTimeout: 180_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    // `--shard` splits CI's two web snapshot machines by file weight, not file count.
    sequence: { setupFiles: 'list', sequencer: WebSnapshotSequencer },
  },
})
