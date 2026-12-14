/** Inputs inherited by isolated test files. Keep application settings out of worker subprocesses. */
import { join } from 'node:path'

const runtime = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'PROGRAMW6432', 'PROGRAMDATA', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'PSMODULEPATH',
  'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'LANG', 'LANGUAGE', 'TZ', 'PWD', 'HOSTNAME',
  'CI', 'GITHUB_ACTIONS', 'RUNNER_OS', 'RUNNER_ARCH', 'NO_COLOR', 'FORCE_COLOR', 'NODE_ENV', 'NODE_V8_COVERAGE',
  'VITEST', 'VITEST_MODE', 'VITEST_WORKER_ID', 'VITEST_POOL_ID', 'VITEST_V8_COVERAGE', 'VITEST_FORK_ID',
  'NPM_EXECPATH', 'NPM_NODE_EXECPATH', 'NPM_CONFIG_USER_AGENT', 'COREPACK_HOME', 'PLAYWRIGHT_BROWSERS_PATH',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'SDKROOT', 'DEVELOPER_DIR',
  'PYTHONDONTWRITEBYTECODE', 'PYTHONUTF8', 'PYTHONIOENCODING', 'VIRTUAL_ENV', 'GOMAXPROCS', 'RUST_BACKTRACE',
  'DSH_SNAPSHOT', 'DSH_EXAMPLE_MODE', 'DSH_REQUIRE_BUILT_CLI_SMOKE', 'DSH_EXPECT_SANDBOX_RUNNER',
  'DSH_HISTORY_SEEK_SAMPLES', 'DSH_PLAYWRIGHT_EXECUTABLE_PATH', 'DSH_PRIMARY_RUNTIME', 'DSH_PACKAGED_RUNTIME', 'DSH_BROWSER_EXECUTABLE',
  'DSH_AUTO_REVIEW_CERTIFICATION', 'DSH_AUTO_REVIEW_SCREENSHOT_DIR', 'DSH_STAGEHAND_E2E', 'DSH_TRANSLATION_LIVE',
  'DSH_TRANSLATION_DEEPSEEK_LIVE', 'DSH_OAR_E2E', 'DSH_OAR_NATIVE_PERMISSIONS', 'DSH_COMPUTER_USE_NATIVE_E2E',
  'DSH_COMPUTER_USE_MCP_EXECUTABLE', 'DSH_COMPUTER_USE_MCP_ARGS', 'DSH_SPEECH_E2E_MODEL', 'DSH_SPEECH_E2E_VAD',
  'DSH_SPEECH_E2E_PRECISION', 'DSH_OFFICE_TEST_CARRIER', 'DSH_OFFICE_TEST_EXECUTABLE', 'DSH_OFFICE_TEST_ENTRY',
  'DSH_OFFICE_TEST_API', 'DSH_OFFICE_TRACE_DIR', 'DSH_OFFICE_TEST_PROXY', 'MODEL_NAME',
])

/**
 * Select only the credentials the current provider test can use.
 * @param file - current spec path, with either platform separator.
 * @returns Names allowed from the invoking shell or the provider environment file.
 */
export function providerKeys(file: string): string[] {
  if (file.endsWith('provider-apis.e2e.ts')) return [
    'DSH_PI_AI_OPENAI_BASE_URL', 'DSH_PI_AI_OPENAI_MODEL', 'AZURE_OPENAI_API_KEY',
    'DSH_PI_AI_ANTHROPIC_BASE_URL', 'DSH_PI_AI_ANTHROPIC_MODEL', 'ANTHROPIC_API_KEY',
  ]
  if (file.includes('browser-use-stagehand-native')) return ['DSH_STAGEHAND_MODEL', 'DSH_STAGEHAND_MODEL_API_KEY']
  return ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL']
}

/**
 * Construct the per-file environment without mutating the caller or its filesystem.
 * @param env - invoking environment.
 * @param home - private operating-system home.
 * @param temp - private temporary directory.
 * @param file - spec requesting native resources.
 * @param provider - whether this file is authorized to use a live model.
 * @returns Worker and subprocess settings.
 */
export function testEnvironment(env: NodeJS.ProcessEnv, home: string, temp: string, file: string, provider: boolean): NodeJS.ProcessEnv {
  const allowed = new Set(provider ? providerKeys(file) : [])
  if (file.endsWith('native-containment.spec.ts')) {
    allowed.add('XDG_RUNTIME_DIR')
    allowed.add('DBUS_SESSION_BUS_ADDRESS')
  }
  const result: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    const key = name.toUpperCase()
    if (runtime.has(key) || allowed.has(key) || /^LC_[A-Z]+$/.test(key)) result[name] = value
  }
  if (process.platform === 'win32') {
    result.APPDATA = join(home, 'AppData', 'Roaming')
    result.LOCALAPPDATA = join(home, 'AppData', 'Local')
  }
  return { ...result, HOME: home, USERPROFILE: home, TEMP: temp, TMP: temp, TMPDIR: temp,
    // Nested pnpm exec must not auto-install dependencies or run prepare hooks before the tested command.
    pnpm_config_verify_deps_before_run: 'false',
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', DSH_TELEMETRY_DISABLED: '1' }
}
