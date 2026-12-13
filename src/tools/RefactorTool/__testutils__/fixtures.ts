// What Refactor's fixture suites share: the toolchains a fixture is compiled
// or run with, and the one call their fixture source cannot spell.

/**
 * Whether `bin` runs here (`go version`, `lua -v`): a test needing it is
 * skipped where it does not. Looked up first: Bun.spawnSync throws for an
 * executable not on PATH, which at module load fails the whole suite.
 */
export function hasToolchain(bin: string, ...args: string[]): boolean {
  if (Bun.which(bin) === null) return false
  return Bun.spawnSync([bin, ...(args.length > 0 ? args : ['--version'])], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
}

/**
 * `mock.module`, for fixture SOURCE that calls it. Written as a literal in a
 * test file, `mock.module('…'` is read by src/__tests__/mockModuleTargets.test.ts
 * as a mock of that suite, which then fails on a target that does not resolve.
 */
export const MOCK_MODULE = 'mock.module'
