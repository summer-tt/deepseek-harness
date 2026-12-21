import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'
import { standardDecoratorPlugin, vitestExecArgv } from './vitest.shared.ts'

// New suites default to keyless. Only explicit provider suites retry transient API failures.
const provider = [
  'apps/cli/tests/github-webhook-real.e2e.ts',
  'apps/cli/tests/profiles/headless/tests/{coding-task,compaction,full-loop,real-model,resume,todo-write}.e2e.ts',
  'apps/cli/tests/profiles/sdk/{dynamic-tool-cache,office-cli}.e2e.ts',
  'apps/cli/tests/profiles/acp/tests/hooks.e2e.ts',
  'packages/context/agent-instructions/tests/agent-instructions.e2e.ts',
  'packages/core/agent-loop/tests/request-cache.e2e.ts',
  'packages/experimental/translator/tests/deepseek.e2e.ts',
  'packages/fs/tool-fs/tests/fs-tools.e2e.ts',
  'packages/llm/llm-deepseek/tests/{adapter,runtime}.e2e.ts',
  'packages/llm/llm-pi-ai/tests/{adapter,provider-apis}.e2e.ts',
  'packages/session/session-title-first-prompt-llm/tests/provider.e2e.ts',
  'packages/skill/skill-office/tests/{docx-validation,render-tools,xlsx-validation}.e2e.ts',
  'packages/subagent/subagent-{claude-code,codex}/tests/real-deepseek.e2e.ts',
  'packages/subagent/subagent-spawn-in-process/tests/spawn-in-process.e2e.ts',
  'packages/subagent/subagent-acp/tests/subagent-acp.e2e.ts',
  'packages/web/web-deepseek-api/tests/web-deepseek-api.e2e.ts',
  'packages/web/web-search-deepseek/tests/deepseek.e2e.ts',
  'packages/workflow/workflow-ptc/tests/workflow-ptc.e2e.ts',
]
const mixed = [
  'apps/cli/tests/profiles/acp/tests/{acp,escalation}.e2e.ts',
  'apps/cli/tests/profiles/headless/tests/ptc.e2e.ts',
  'packages/experimental/auto-review/tests/auto-review.e2e.ts',
  'packages/experimental/browser-use-stagehand-native/tests/native.e2e.ts',
]
const ssh = 'packages/ssh/ssh/tests/live.e2e.ts'
const local = ['packages/*/*/tests/**/*.e2e.ts', 'apps/cli/tests/**/*.e2e.ts', 'apps/desktop/tests/**/*.e2e.ts']

const DEFAULT_E2E_MAX_WORKERS = 4

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback

  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`)
  }
  return value
}

const e2eMaxWorkers = positiveIntFromEnv('DSH_E2E_MAX_WORKERS', DEFAULT_E2E_MAX_WORKERS)

export default defineConfig({
  // Same resolution note as vitest.config.ts: bare workspace names resolve
  // through the tsconfig.base.json paths facade (no include = match-all, so
  // client-package sources get mapping too — dropping /client subpath imports
  // onto package exports would load browser dist bundles into node).
  // Built-artifact e2e suites are unaffected: their built-ness lives in
  // subprocesses and createRequire lookups, which bypass vite resolution
  // entirely.
  plugins: [tsconfigPaths({ projects: ['./tsconfig.base.json'] }), standardDecoratorPlugin()],
  test: {
    execArgv: vitestExecArgv,
    globalSetup: ['./scripts/test-home-root.ts'],
    sequence: { setupFiles: 'list' },
    setupFiles: ['./scripts/test-home.ts', './scripts/test-proxy-environment.ts'],
    projects: [
      { extends: true, test: {
        name: 'local', include: local, provide: { liveProvider: false },
        exclude: [
          '**/*.expected.e2e.ts',
          'packages/experimental/inspector/tests/client-browser.e2e.ts',
          'packages/client/ui-device-info/tests/built-lib.e2e.ts',
          ...provider, ...mixed, ssh,
        ],
      } },
      { extends: true, test: {
        name: 'ssh', include: [ssh], provide: { liveProvider: false }, setupFiles: './scripts/test-keyless.ts',
      } },
      ...[provider, mixed].map(files => ({
        extends: true as const,
        test: {
          name: files === provider ? 'provider' : 'mixed', include: files,
          retry: files === provider ? { count: 2, condition: /\b(?:ECONNRESET|ETIMEDOUT|HTTP (?:429|502|503|504))\b/ } : 0,
          provide: { liveProvider: true },
          setupFiles: './scripts/test-provider-env.ts',
        },
      })),
    ],
    testTimeout: 120_000,
    hookTimeout: 30_000,
    retry: 0,
    // Run files in a bounded pool: enough lower-level parallelism to keep CI
    // and local with-key runs moving, while leaving a resource knob for shared
    // API quotas (`DSH_E2E_MAX_WORKERS=1` restores serial execution).
    fileParallelism: e2eMaxWorkers > 1,
    maxWorkers: e2eMaxWorkers,
  },
})
