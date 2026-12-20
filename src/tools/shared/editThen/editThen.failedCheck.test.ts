// Found by the 12-01 review round (fix/census-2026-12-01): a `then` check that exits non-zero
// must stop the commands after it. runWithBash reads a Bash result that did
// not throw as exit 0 (`reducedExitCode ?? 0`), so every exit the E1 change
// turned from an error into an answer now passes as a green check:
// `test -f x && echo ok`, `grep -q X f && echo found`, a bare `pgrep`/`which`.
// On main the first two ended in `echo` (default semantics → ShellError) and
// pgrep/which had no rule, so all of these failed the check.
// A stripped `| tail` hides its base's exit the same way: the filter runs the
// base alone, and the pipeline the model wrote would have exited 0.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')

const PROBE = `
const src = path => ${JSON.stringify(join(REPO_ROOT, 'src'))} + '/' + path
const { setOriginalCwd } = await import(src('platform/bootstrap/state.js'))
const { setCwd } = await import(src('platform/shell/Shell.js'))
const { getDefaultAppState } = await import(src('terminal/state/AppStateStore.js'))
const { createFileStateCacheWithSizeLimit, READ_FILE_STATE_CACHE_SIZE } = await import(src('shared/fs/fileStateCache.js'))
const { SandboxManager } = await import(src('platform/sandbox/sandbox-adapter.js'))
const { runThen } = await import(src('tools/shared/editThen/editThen.js'))
SandboxManager.annotateStderrWithSandboxFailures = (_command, output) => output
setOriginalCwd(process.env.PROBE_DIR)
setCwd(process.env.PROBE_DIR)
let appState = getDefaultAppState()
const context = {
  abortController: new AbortController(),
  getAppState: () => appState,
  setAppState: update => { appState = update(appState) },
  readFileState: createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE),
  toolUseId: 'toolu_then',
  // The call carrying the checks was allowed by a mode that judged them (editThen.ts unjudgedReason).
  permissionDecisionReason: { type: 'mode', mode: 'bypassPermissions' },
}
const out = {}
for (const check of JSON.parse(process.env.PROBE_CHECKS)) {
  const { runs } = await runThen([check, 'echo SECOND_RAN'], context)
  out[check] = runs.map(r => ({ ran: r.ran, exitCode: r.exitCode }))
}
process.stdout.write(JSON.stringify(out))
process.exit(0)
`

type Run = { ran: boolean; exitCode: number | null }

/** Each check, with the exit its run must report. */
const EXITS: Record<string, number> = {
  'test -f no-such-file-review-repro && echo present': 1,
  'grep -q no-such-text-review-repro /dev/null && echo found': 1,
  'pgrep -x no-such-process-review-repro': 1,
  'which no-such-binary-review-repro': 1,
  // The probe's dir is no repository.
  'git log | tail -5': 128,
}
const CHECKS = Object.keys(EXITS)

describe('a failed `then` check stops the commands after it', () => {
  let probed: Record<string, Run[]>

  test('runs the probe', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'then-repro-')))
    const configDir = mkdtempSync(join(tmpdir(), 'then-repro-config-'))
    try {
      const child = spawnSync(process.execPath, ['--preload', './src/stubs/test-preload.ts', '-e', PROBE], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_ENV: 'test',
          NODE_NO_WARNINGS: '1',
          CLAUDIN_CONFIG_DIR: configDir,
          PROBE_DIR: dir,
          PROBE_CHECKS: JSON.stringify(CHECKS),
        },
        timeout: 60_000,
      })
      if (child.status !== 0) throw new Error(`probe failed (exit ${child.status})\n${child.stdout}\n${child.stderr}`)
      probed = JSON.parse(child.stdout) as Record<string, Run[]>
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(configDir, { recursive: true, force: true })
    }
  }, 60_000)

  for (const check of CHECKS) {
    test(`\`${check}\` exits ${EXITS[check]}: its run reports it, and the next command does not run`, () => {
      const [first, second] = probed[check]!
      expect(first).toEqual({ ran: true, exitCode: EXITS[check]! })
      expect(second!.ran).toBe(false)
    })
  }
})
