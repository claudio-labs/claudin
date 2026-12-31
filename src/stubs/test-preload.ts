import { afterAll, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The config dir also names the Keychain item the logins are in, so on the
// developer's own a suite that reaches the storage, or starts the CLI, changes
// their real logins: bootSnapshot.test.ts signed the released Claudin out
// (2026-12-23). The workers of test:parallel come with one of their own.
if (!process.env.CLAUDIN_CONFIG_DIR) {
  const configDir = mkdtempSync(join(tmpdir(), 'claudin-test-config-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  const remove = () => rmSync(configDir, { recursive: true, force: true })
  // The runner loads this file anew for each test file it isolates, and never
  // fires `exit`. A bench script that preloads it has no hooks, only `exit`.
  try {
    afterAll(remove)
  } catch {
    process.on('exit', remove)
  }
}

// Suites stub fetch to see what a Codex-backend request sends; with the Codex
// WebSocket on (its runtime default) that request would open a real socket to
// chatgpt.com instead. Tests of the socket path set it to 1 themselves.
process.env.CLAUDIN_CODEX_WEBSOCKET ??= '0'
// A suite that puts a Codex profile in the config would otherwise ask
// chatgpt.com for the account's model list, with whatever Codex credentials
// the machine holds. The tests of that fetch set it to 1 themselves.
process.env.CLAUDIN_CODEX_MODELS_FETCH ??= '0'

// INERT, kept for documentation. Bun ≥1.3.9 resolves `bun:bundle` natively
// before `mock.module` (or a bundler plugin) can intercept it — the same
// resolution order that forced scripts/build/build.ts to rewrite `feature()` calls in
// the source text instead of shimming the module. Tests see every flag as false
// because that is Bun's own runtime default, not because of this mock, and
// returning `true` from here changes nothing (verified 2026-08-12 while adding
// `--flags=ship` to scripts/bench/perf/dump-system-prompt.ts, which therefore
// dumps from the built bundle rather than from here).
mock.module('bun:bundle', () => {
  return { feature: (_flag: string) => false }
})

mock.module('@anthropic-ai/sandbox-runtime', () => {
  const SandboxRuntimeConfigSchema = { parse: () => ({}) }

  class SandboxViolationStore {
    getViolations(): unknown[] { return [] }
    clear(): void {}
  }

  class SandboxManager {
    async start(): Promise<void> {}
    async stop(): Promise<void> {}
    async runCommand(_cmd: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    static isSupportedPlatform(): boolean { return false }
    static checkDependencies(_opts?: unknown): { errors: string[]; warnings: string[] } {
      return { errors: ['sandbox-runtime not available in open build'], warnings: [] }
    }
    static getFsReadConfig(): Record<string, unknown> { return {} }
    static getFsWriteConfig(): Record<string, unknown> { return {} }
    static getNetworkRestrictionConfig(): Record<string, unknown> { return {} }
    static getIgnoreViolations(): Record<string, unknown> { return {} }
    static getAllowUnixSockets(): boolean { return false }
    static getAllowLocalBinding(): boolean { return false }
    static getEnableWeakerNestedSandbox(): boolean { return false }
    static getProxyPort(): number | undefined { return undefined }
    static getSocksProxyPort(): number | undefined { return undefined }
    static getLinuxHttpSocketPath(): string | undefined { return undefined }
    static getLinuxSocksSocketPath(): string | undefined { return undefined }
    static async waitForNetworkInitialization(): Promise<void> {}
    static getSandboxViolationStore(): SandboxViolationStore { return new SandboxViolationStore() }
    static annotateStderrWithSandboxFailures(stderr: string): string { return stderr }
    static cleanupAfterCommand(): void {}
    static wrapWithSandbox(command: string, _args?: unknown): { command: string; args: string[] } {
      return { command, args: [] }
    }
    static async initialize(_config?: unknown, _cb?: unknown): Promise<void> {}
    static updateConfig(_config: unknown): void {}
    static reset(): void {}
  }

  return { SandboxRuntimeConfigSchema, SandboxManager, SandboxViolationStore }
})
