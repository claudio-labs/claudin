// Integration tests for the bash output filter hook in BashTool.
//
// These tests verify that applyBashOutputFilter() — the Phase 3 integration
// helper exported from BashTool.tsx — correctly honours the
// `bashOutputFilterEnabled` config flag, the
// `CLAUDIN_DISABLE_BASH_OUTPUT_FILTER` kill switch, and the backgroundTaskId
// guard.
//
// The outputFilter internals (pipeline stages, individual filters, markers)
// are covered under src/tools/shared/outputFilter/Bash/ — structural.test.ts for
// the planner/applier contract, registry.test.ts for routing, and one suite per
// family in filters/. This suite tests only the BashTool integration boundary.
//
// Mocking strategy — follows the project convention (no mock.module()):
//   • Config  → saveGlobalConfig() mutates TEST_GLOBAL_CONFIG_FOR_TESTING
//               (NODE_ENV=test path in getGlobalConfig). Restored in afterEach.
//   • Env var → process.env mutation with save/restore in afterEach.
//   • ExecResult → plain object literals (no shell subprocess needed here).

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { getGlobalConfig, resetGlobalConfigForTests, saveGlobalConfig } from 'src/platform/config/config.js'
import type { ExecResult } from 'src/shared/proc/ShellCommand.js'
import { BashTool, fitOverBudgetRead } from 'src/tools/BashTool/BashTool.js'
import { renderNotShownNote } from 'src/tools/BashTool/creditShownFiles.js'
import {
  applyBashOutputFilter,
  planBashFilterForExecution,
  shouldFilterOutput,
} from 'src/tools/BashTool/runShellCommand.js'
import type { BashToolInput } from 'src/tools/BashTool/bashSchemas.js'
import { getBytesSaved, resetBytesSaved } from 'src/agent/context/tokensSaved.js'
import { shellErrorPrefix } from 'src/agent/tools/toolErrors.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Minimal ExecResult for a successful foreground command. */
function makeResult(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    stdout: 'some output\n',
    stderr: '',
    code: 0,
    interrupted: false,
    ...overrides,
  }
}

/** Sample output that matches the ls-la filter (registered in Phase 6.1.2). */
const LS_LA_SAMPLE = [
  'total 64',
  'drwxr-xr-x  2 root root 4096 Jan  1 00:00 .',
  'drwxr-xr-x 19 root root 4096 Jan  1 00:00 ..',
  '-rw-r--r--  1 root root  220 Jan  1 00:00 .bash_logout',
  '-rw-r--r--  1 root root 3526 Jan  1 00:00 .bashrc',
  '-rw-r--r--  1 root root  807 Jan  1 00:00 .profile',
].join('\n') + '\n'

// ---------------------------------------------------------------------------
// State management helpers
// ---------------------------------------------------------------------------

let savedBashOutputFilterEnabled: boolean | undefined

function enableFilter(): void {
  saveGlobalConfig(c => ({ ...c, bashOutputFilterEnabled: true }))
}

function disableFilter(): void {
  saveGlobalConfig(c => ({ ...c, bashOutputFilterEnabled: false }))
}

beforeEach(() => {
  savedBashOutputFilterEnabled = getGlobalConfig().bashOutputFilterEnabled
})

afterEach(() => {
  saveGlobalConfig(c => ({
    ...c,
    bashOutputFilterEnabled: savedBashOutputFilterEnabled,
  }))
})

afterAll(() => {
  resetGlobalConfigForTests()
})

// ---------------------------------------------------------------------------
// Suite 1 — config guard
// ---------------------------------------------------------------------------

describe('bash output filter — config guard', () => {
  test('flag explicitly false → passthrough, no markers', () => {
    disableFilter()

    const result = makeResult({ stdout: LS_LA_SAMPLE })
    applyBashOutputFilter(result, 'ls -la')

    expect(result.stdout).toBe(LS_LA_SAMPLE)
    expect(result.stdout).not.toContain('<bash-output-filtered')
  })

  test('config enabled + ls -la → stdout wrapped with filter markers', () => {
    enableFilter()

    const result = makeResult({ stdout: LS_LA_SAMPLE })
    applyBashOutputFilter(result, 'ls -la')

    expect(result.stdout).toContain('<bash-output-filtered')
    expect(result.stdout).toContain('reduction=')
    // Closing tag present (well-formed XML)
    expect(result.stdout).toContain('</bash-output-filtered>')
  })

  // Kill switch tested via shouldFilterOutput (pure function) in Suite 3.

  test('net reduction is recorded in the tokens-saved counter', () => {
    // git-log filter caps at maxLines: 50, so a 1000-line log nets a real
    // reduction past the marker overhead. Guards the recordBytesSaved wire in
    // applyBashOutputFilter — remove it and this fails.
    enableFilter()
    resetBytesSaved()

    const bigLog =
      Array.from(
        { length: 1000 },
        (_, i) => `commit ${i} some message line here padding padding`,
      ).join('\n') + '\n'
    const result = makeResult({ stdout: bigLog })
    applyBashOutputFilter(result, 'git log')

    expect(result.stdout).toContain('<bash-output-filtered')
    expect(getBytesSaved()).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// Suite 2 — guard conditions
// ---------------------------------------------------------------------------

describe('bash output filter — guard conditions', () => {
  test('background task → stdout unchanged even when config is enabled', () => {
    enableFilter()

    const result = makeResult({
      stdout: LS_LA_SAMPLE,
      backgroundTaskId: 'bg-task-123',
    })
    applyBashOutputFilter(result, 'ls -la')

    // backgroundTaskId guard → passthrough
    expect(result.stdout).toBe(LS_LA_SAMPLE)
    expect(result.stdout).not.toContain('<bash-output-filtered')
  })

  test('ls -la + empty stdout → returns empty string, no marker (pipeline short-circuits at line 61 of index.ts)', () => {
    // applyBashFilterToStdout: `if (rawStdout === "") return ""` — empty output
    // is always a passthrough regardless of which filter matched the command.
    enableFilter()

    const result = makeResult({ stdout: '' })
    applyBashOutputFilter(result, 'ls -la')

    expect(result.stdout).toBe('')
    expect(result.stdout).not.toContain('<bash-output-filtered')
  })

  test('command with no registered filter + empty stdout → passthrough, no crash', () => {
    // Separate axis from above: no filter matched AND stdout is empty.
    // Guard: !plan.filter && !plan.rewrite → return rawStdout (which is '').
    enableFilter()

    const result = makeResult({ stdout: '' })
    applyBashOutputFilter(result, 'date')

    expect(result.stdout).toBe('')
    expect(result.stdout).not.toContain('<bash-output-filtered')
  })

  test('command with non-zero exit code → no filter marker (isError path in applyBashFilterToStdout)', () => {
    // applyBashFilterToStdout skips the pipeline on errors and does not add
    // a filter marker. With rewrite=null this is a pure passthrough.
    enableFilter()

    const stderr = 'ls: cannot access \'/nonexistent\': No such file or directory\n'
    const result = makeResult({ stdout: stderr, code: 2 })
    applyBashOutputFilter(result, 'ls -la /nonexistent')

    // Error path: pipeline is skipped, no filter marker
    expect(result.stdout).not.toContain('filter="ls-la"')
    // Original error message preserved
    expect(result.stdout).toContain('No such file or directory')
  })

  test('command with no matching filter → passthrough, no marker', () => {
    enableFilter()

    const output = 'Tue Jan  1 00:00:00 UTC 2000\n'
    const result = makeResult({ stdout: output })
    applyBashOutputFilter(result, 'date')

    // date has no registered filter → filter=null + rewrite=null → passthrough
    expect(result.stdout).toBe(output)
    expect(result.stdout).not.toContain('<bash-output-filtered')
  })
})

// ---------------------------------------------------------------------------
// Suite 2b — pre-exec rewrite plan (planBashFilterForExecution)
// ---------------------------------------------------------------------------

describe('bash output filter — pre-exec rewrite plan', () => {
  let savedRewriteEnabled: boolean | undefined

  beforeEach(() => {
    savedRewriteEnabled = getGlobalConfig().bashOutputFilterRewriteEnabled
    enableFilter()
  })

  afterEach(() => {
    saveGlobalConfig(c => ({
      ...c,
      bashOutputFilterRewriteEnabled: savedRewriteEnabled,
    }))
  })

  test('foreground git log → plan rewrites to --oneline (the command that will execute)', () => {
    const plan = planBashFilterForExecution({ command: 'git log' } as BashToolInput)
    expect(plan.effectiveCommand).toBe('git log --oneline')
    expect(plan.rewrite).toEqual({ from: 'git log', to: 'git log --oneline' })
  })

  test('run_in_background → no rewrite (output goes to disk, keep the asked-for command)', () => {
    const plan = planBashFilterForExecution({
      command: 'git log',
      run_in_background: true,
    } as BashToolInput)
    expect(plan.effectiveCommand).toBe('git log')
    expect(plan.rewrite).toBeNull()
  })

  test('bashOutputFilterRewriteEnabled: false → filter kept, rewrite suppressed', () => {
    saveGlobalConfig(c => ({ ...c, bashOutputFilterRewriteEnabled: false }))
    const plan = planBashFilterForExecution({ command: 'git log' } as BashToolInput)
    expect(plan.effectiveCommand).toBe('git log')
    expect(plan.rewrite).toBeNull()
    expect(plan.filter?.name).toBe('git-log')
  })

  test('master flag off → no rewrite either (never execute a command the filter will not annotate)', () => {
    disableFilter()
    const plan = planBashFilterForExecution({ command: 'git log' } as BashToolInput)
    expect(plan.effectiveCommand).toBe('git log')
    expect(plan.rewrite).toBeNull()
  })

  test('applyBashOutputFilter without a plan never emits a rewrite marker', () => {
    // Legacy/no-plan callers did not execute a rewritten command — the marker
    // must not claim one. `git log` would plan a rewrite if allowed.
    const result = makeResult({ stdout: 'commit abc123\nAuthor: x\n\n    msg\n' })
    applyBashOutputFilter(result, 'git log')
    expect(result.stdout).not.toContain('<bash-output-rewritten')
    expect(result.stdout).not.toContain('actual=')
  })

  test('backgrounded run with an executed rewrite → disclosure note, no markers', () => {
    // The background guard skips filtering (output goes to disk), but the
    // rewritten command IS what's running — the model must learn that before
    // it reads the task output file.
    const plan = planBashFilterForExecution({ command: 'git log' } as BashToolInput)
    expect(plan.rewrite).not.toBeNull()
    const result = makeResult({ stdout: 'partial output', backgroundTaskId: 'bg-99' })
    applyBashOutputFilter(result, 'git log', plan)
    expect(result.stdout).toContain('partial output')
    expect(result.stdout).toContain('running: git log --oneline')
    expect(result.stdout).not.toContain('<bash-output-')
  })

  test('semantic error verdict (even with exit code 0) skips the pipeline', () => {
    // call() folds interpretCommandResult.isError into the filter's isError —
    // semantically-failed output must reach the model untouched.
    const result = makeResult({ stdout: LS_LA_SAMPLE, code: 0 })
    applyBashOutputFilter(result, 'ls -la', undefined, true)
    expect(result.stdout).toBe(LS_LA_SAMPLE)
    expect(result.stdout).not.toContain('<bash-output-filtered')
  })
})

// ---------------------------------------------------------------------------
// Suite 3 — kill switch (shouldFilterOutput pure-function tests)
// ---------------------------------------------------------------------------

describe('bash output filter — kill switch (shouldFilterOutput)', () => {
  // isBashOutputFilterDisabled is captured at module load time — runtime env
  // mutations have no effect. shouldFilterOutput is the extracted pure function
  // that encapsulates the guard logic, making the kill-switch path testable
  // without a subprocess.

  test('kill switch active → returns false regardless of flag', () => {
    expect(shouldFilterOutput(true, true, undefined)).toBe(false)
    expect(shouldFilterOutput(false, true, undefined)).toBe(false)
  })

  test('kill switch inactive + flag enabled + no backgroundTaskId → returns true', () => {
    expect(shouldFilterOutput(true, false, undefined)).toBe(true)
  })

  test('kill switch inactive + flag explicitly disabled → returns false', () => {
    expect(shouldFilterOutput(false, false, undefined)).toBe(false)
  })

  test('kill switch inactive + flag undefined (default) → returns true', () => {
    expect(shouldFilterOutput(undefined, false, undefined)).toBe(true)
  })

  test('kill switch inactive + backgroundTaskId set → returns false', () => {
    // Guard composition: kill switch off but backgroundTaskId blocks filter
    expect(shouldFilterOutput(true, false, 'bg-456')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Suite 4 — regression: filter off preserves raw output
// ---------------------------------------------------------------------------

describe('bash output filter — regression (filter off)', () => {
  // Filter is now default-on; explicitly disable for these passthrough tests.
  beforeEach(() => disableFilter())

  test('ls -la with config off → raw output preserved exactly, no markers', () => {
    const result = makeResult({ stdout: LS_LA_SAMPLE })
    applyBashOutputFilter(result, 'ls -la')

    expect(result.stdout).toBe(LS_LA_SAMPLE)
    expect(result.stdout).not.toContain('<bash-output-filtered')
    // Spot-check raw content is intact
    expect(result.stdout).toContain('total 64')
    expect(result.stdout).toContain('drwxr-xr-x')
  })

  test('echo output with config off → output unchanged', () => {
    const sentinel = `sentinel-${Date.now()}`
    const result = makeResult({ stdout: `${sentinel}\n` })
    applyBashOutputFilter(result, `echo ${sentinel}`)

    expect(result.stdout).toContain(sentinel)
    expect(result.stdout).not.toContain('<bash-output-filtered')
  })
})

// ---------------------------------------------------------------------------
// Suite 4 — integration smoke (filter enabled, real filter interaction)
// ---------------------------------------------------------------------------

describe('bash output filter — integration smoke', () => {
  test('ps aux output with filter enabled → wrapped with markers, not empty', () => {
    enableFilter()

    // A realistic listing, not four rows. The marker is only emitted when it
    // costs less than the filter saved, and `ps-aux` saves by stripping kthread
    // rows and capping at 50 lines — so the fixture needs enough of both for the
    // wrapper to pay for itself, or this asserts on the suppression path.
    const psOutput =
      [
        'USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND',
        'root           1  0.0  0.0 168928 11452 ?        Ss   00:00   0:01 /sbin/init',
        'user        1234  0.1  0.5 123456  5678 pts/0    S+   00:01   0:00 bash',
        ...Array.from(
          { length: 20 },
          (_, i) =>
            `root      ${100 + i}  0.0  0.0      0     0 ?        S    00:00   0:00 [kworker/${i}:0H-events]`,
        ),
        ...Array.from(
          { length: 60 },
          (_, i) =>
            `user   ${2000 + i}  0.0  0.3 987654  4321 ?        Sl   00:0${i % 10}   0:00 /usr/lib/some/long/path/worker-${i} --flag`,
        ),
      ].join('\n') + '\n'

    const result = makeResult({ stdout: psOutput })
    applyBashOutputFilter(result, 'ps aux')

    expect(result.stdout).toContain('<bash-output-filtered')
    expect(result.stdout).toContain('</bash-output-filtered>')
    // Should not be empty inside the marker
    const lines = result.stdout.split('\n').filter(Boolean)
    expect(lines.length).toBeGreaterThan(1)
  })

  test('applyBashOutputFilter returns the same result object (mutates in place)', () => {
    enableFilter()

    const result = makeResult({ stdout: LS_LA_SAMPLE })
    const returned = applyBashOutputFilter(result, 'ls -la')

    // Must return the same reference (not a copy)
    expect(returned).toBe(result)
  })

  test('python3 --version (no registered filter) with filter enabled → passthrough, no crash', () => {
    enableFilter()

    const output = 'Python 3.11.0\n'
    const result = makeResult({ stdout: output })
    applyBashOutputFilter(result, 'python3 --version')

    // No filter registered for python3 → pure passthrough
    expect(result.stdout).toBe(output)
    expect(result.stdout).not.toContain('<bash-output-filtered')
  })
})

// ---------------------------------------------------------------------------
// Suite 5 — the double-processing guard
// ---------------------------------------------------------------------------
//
// Verifies that bash output already wrapped in <bash-output-filtered> markers
// is NOT re-processed by the bash filter pipeline. The filter pipeline must
// short-circuit on already-filtered input to prevent double-wrapping.

describe('bash output filter — the double-processing guard', () => {
  test('already-filtered output is not re-wrapped when passed through the pipeline again', () => {
    enableFilter()

    // Simulate output that already went through the filter (e.g. from a
    // sub-agent that also runs with filter enabled).
    const preFiltered = [
      '<bash-output-filtered filter="ls-la" lines_in="6" lines_out="2" reduction="67%">',
      'drwxr-xr-x  2 root root 4096 Jan  1 00:00 .',
      '-rw-r--r--  1 root root  220 Jan  1 00:00 .bash_logout',
      '</bash-output-filtered>',
    ].join('\n') + '\n'

    const result = makeResult({ stdout: preFiltered })
    applyBashOutputFilter(result, 'ls -la')

    // Must NOT contain a nested <bash-output-filtered inside the outer one
    const markerCount = (result.stdout.match(/<bash-output-filtered/g) ?? []).length
    expect(markerCount).toBe(1)
  })

  test('the filter reduces a long listing and says so', () => {
    enableFilter()

    // ls-like output long enough for its spec to reduce.
    const lines = Array.from(
      { length: 300 },
      (_, i) => `-rw-r--r--  1 user group ${1000 + i} Jan  1 00:00 file-${i.toString().padStart(4, '0')}.ts`,
    )
    const bigLsOutput = ['total 300', ...lines].join('\n') + '\n'

    const result = makeResult({ stdout: bigLsOutput })
    applyBashOutputFilter(result, 'ls -la')

    // Filter should have applied (markers present)
    expect(result.stdout).toContain('<bash-output-filtered')
    expect(result.stdout).toContain('</bash-output-filtered>')

    // Filtered output must be strictly smaller than the original
    expect(result.stdout.length).toBeLessThan(bigLsOutput.length)
  })

  test('filter off → full output reaches downstream unchanged', () => {
    disableFilter()

    const lines = Array.from(
      { length: 50 },
      (_, i) => `-rw-r--r--  1 user group ${100 + i} Jan  1 00:00 file-${i}.ts`,
    )
    const raw = ['total 50', ...lines].join('\n') + '\n'

    const result = makeResult({ stdout: raw })
    applyBashOutputFilter(result, 'ls -la')

    // No filtering applied — downstream sees the original content
    expect(result.stdout).toBe(raw)
    expect(result.stdout).not.toContain('<bash-output-filtered')
  })
})

// ---------------------------------------------------------------------------
// Suite 6 — catch path (fail-open / belt-and-suspenders)
// ---------------------------------------------------------------------------

describe('bash output filter — catch path (fail-open)', () => {
  // applyBashOutputFilter wraps planBashFilter + applyBashFilterToStdout in a
  // try/catch. Both functions internally use safeApply, so the catch in
  // applyBashOutputFilter is currently unreachable without mocking internals.
  //
  // This suite tests the observable guarantee: `result.stdout` is always
  // returned unchanged when the filter pipeline is a no-op — verifying that
  // the fail-open contract holds end-to-end across all code paths.
  //
  // If the catch ever becomes reachable (e.g. safeApply removed from
  // planBashFilter), the integration tests in Suite 1 would catch the
  // regression. A direct unit test requires mock.module which this file
  // deliberately avoids to keep test isolation simple.

  test('result.stderr is never mutated regardless of filter path', () => {
    enableFilter()

    const originalStderr = 'some error on stderr\n'
    const result = makeResult({ stdout: LS_LA_SAMPLE, stderr: originalStderr })
    applyBashOutputFilter(result, 'ls -la')

    // filter only touches stdout — stderr must be preserved exactly
    expect(result.stderr).toBe(originalStderr)
  })

  test('result object identity preserved — always returns same reference', () => {
    // Verifies fail-open contract: every code path (guard passthrough, filter
    // applied, catch) returns the original result object, never a copy.
    enableFilter()

    const result = makeResult({ stdout: LS_LA_SAMPLE })
    const returned = applyBashOutputFilter(result, 'ls -la')
    expect(returned).toBe(result)

    // Also verify for the guard passthrough path (backgroundTaskId set)
    const result2 = makeResult({ stdout: LS_LA_SAMPLE, backgroundTaskId: 'bg-1' })
    const returned2 = applyBashOutputFilter(result2, 'ls -la')
    expect(returned2).toBe(result2)

    // And for the config-off path (no filter applied)
    disableFilter()
    const result3 = makeResult({ stdout: LS_LA_SAMPLE })
    const returned3 = applyBashOutputFilter(result3, 'ls -la')
    expect(returned3).toBe(result3)
  })
})

// ---------------------------------------------------------------------------
// Suite 7 — a pure read too long to show whole (fitOverBudgetRead)
// ---------------------------------------------------------------------------

type BashFilter = typeof import('src/tools/shared/outputFilter/Bash/index.js')

const PASSTHROUGH_FLAG = 'CLAUDIN_BASH_READ_LANE'

/**
 * The pass-through's flag is read once at module load, so each arm gets its
 * own instance of the filter, loaded with the variable set as it needs it —
 * whatever the developer's shell exports.
 */
async function loadFilter(passthrough: boolean): Promise<BashFilter> {
  const prior = process.env[PASSTHROUGH_FLAG]
  // On by default: the off arm has to say `=0`.
  process.env[PASSTHROUGH_FLAG] = passthrough ? '1' : '0'
  try {
    return await import(
      `src/tools/shared/outputFilter/Bash/index.js?fit=${passthrough}-${Date.now()}`
    )
  } finally {
    if (prior === undefined) delete process.env[PASSTHROUGH_FLAG]
    else process.env[PASSTHROUGH_FLAG] = prior
  }
}

describe('a pure read too long to show whole — fitOverBudgetRead', () => {
  // Twenty modules, ~59k printed: the dump session-cache-ab 20260924-170553 r1
  // got as a saved file with a preview, and read back whole.
  const LOOP = 'for f in dump/*.ts; do echo "=== $f"; cat $f; done'
  let dir: string
  let on: BashFilter
  let off: BashFilter
  let printed: string

  beforeAll(async () => {
    on = await loadFilter(true)
    off = await loadFilter(false)
    dir = mkdtempSync(join(tmpdir(), 'bash-fit-'))
    mkdirSync(join(dir, 'dump'))
    for (let i = 0; i < 20; i++) {
      const lines = Array.from({ length: 80 }, (_, n) => `export const f${i}_${n} = '${'x'.repeat(12)}'`)
      writeFileSync(join(dir, 'dump', `f${String(i).padStart(2, '0')}.ts`), `${lines.join('\n')}\n`)
    }
    printed = execFileSync('bash', ['-c', LOOP], { cwd: dir, encoding: 'utf8' })
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** What the shell hands BashTool for a run past its 30 KB: the head, and the file it spilled to. */
  const spilled = () =>
    makeResult({
      stdout: printed.slice(0, 30_000),
      outputFilePath: join(dir, 'task.output'),
      outputFileSize: printed.length,
      outputTaskId: 'bfit',
    })

  test('the whole files that fit, the spill dropped, and no preview of a saved file', async () => {
    enableFilter()
    expect(printed.length).toBeGreaterThan(55_000)
    const plan = on.planBashFilter(LOOP, { allowRewrite: false })
    const fit = (await fitOverBudgetRead(spilled(), plan, dir, on.overBudgetFileRead))!
    expect(fit).not.toBeNull()
    expect(fit.result.outputFilePath).toBeUndefined()
    expect(fit.result.outputTaskId).toBeUndefined()
    expect(fit.result.stdout.length).toBeLessThanOrEqual(28_000)
    expect(printed.startsWith(fit.result.stdout)).toBe(true)
    expect(fit.fitted.notShown.length).toBeGreaterThan(0)

    // Mapped as BashTool maps it once the filter has run: the files in the
    // read wrapper, the line naming the rest, and nothing persisted.
    const content = String(
      BashTool.mapToolResultToToolResultBlockParam(
        {
          stdout: on.applyBashFilterToStdout(fit.result.stdout, false, plan),
          stderr: '',
          interrupted: false,
          readNote: renderNotShownNote(fit.fitted, 28_000)!,
        },
        'toolu_fit',
      ).content,
    )
    expect(content).toStartWith('<bash-output-read>=== dump/f00.ts\n')
    expect(content).toContain(
      `</bash-output-read>\nNot shown — over the 28k a Bash result shows whole: ${fit.fitted.notShown.join(', ')}. cat them in another call, or Read them.`,
    )
    expect(content).not.toContain('<persisted-output>')
    expect(content.length).toBeLessThan(30_000)
  })

  test('a read with a listing segment keeps today: nothing fitted', async () => {
    enableFilter()
    const command = `ls dump; ${LOOP}`
    const plan = on.planBashFilter(command, { allowRewrite: false })
    expect(await fitOverBudgetRead(spilled(), plan, dir, on.overBudgetFileRead)).toBeNull()
  })

  test('with the flag off, nothing fitted', async () => {
    enableFilter()
    const plan = off.planBashFilter(LOOP, { allowRewrite: false })
    expect(await fitOverBudgetRead(spilled(), plan, dir, off.overBudgetFileRead)).toBeNull()
  })

  test('where the filter does not run, nor an interrupted run: nothing fitted', async () => {
    const plan = on.planBashFilter(LOOP, { allowRewrite: false })
    enableFilter()
    expect(
      await fitOverBudgetRead({ ...spilled(), interrupted: true }, plan, dir, on.overBudgetFileRead),
    ).toBeNull()
    disableFilter()
    expect(await fitOverBudgetRead(spilled(), plan, dir, on.overBudgetFileRead)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Suite 8 — call() with both flags on: what reaches the result
// ---------------------------------------------------------------------------

// Suite 7 pins fitOverBudgetRead, and creditShownFiles.test.ts the credit.
// What call() makes of them — the fitted stdout in place of the spill, the
// not-shown line and the credit's line on `readNote`, the credited paths on
// `creditedFiles`, a failed run left as the shell printed it — shows only in
// what call() returns. Both flags are read at module load, by modules this
// file has already loaded with them off, so call() runs in a child process
// started with them on, the way lazyToolModuleLoad.test.ts runs its probe.

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')

/** The child: BashTool.call() on each of PROBE_COMMANDS, in PROBE_DIR, printed as JSON. */
const CALL_PROBE = `
const src = path => ${JSON.stringify(join(REPO_ROOT, 'src'))} + '/' + path
const { setOriginalCwd } = await import(src('platform/bootstrap/state.js'))
const { setCwd } = await import(src('platform/shell/Shell.js'))
const { getDefaultAppState } = await import(src('terminal/state/AppStateStore.js'))
const { createFileStateCacheWithSizeLimit, READ_FILE_STATE_CACHE_SIZE } = await import(src('shared/fs/fileStateCache.js'))
const { SandboxManager } = await import(src('platform/sandbox/sandbox-adapter.js'))
const { BashTool } = await import(src('tools/BashTool/BashTool.js'))
// The sandbox stub hands back its first argument, the command, where the real
// one returns the output a failed run's ShellError carries.
SandboxManager.annotateStderrWithSandboxFailures = (_command, output) => output
setOriginalCwd(process.env.PROBE_DIR)
setCwd(process.env.PROBE_DIR)
const results = []
for (const command of JSON.parse(process.env.PROBE_COMMANDS)) {
  // Each command starts where the session does: a cd moves the shell's cwd
  // for whatever runs after it.
  setCwd(process.env.PROBE_DIR)
  let appState = getDefaultAppState()
  const context = {
    abortController: new AbortController(),
    getAppState: () => appState,
    setAppState: update => { appState = update(appState) },
    readFileState: createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE),
  }
  try {
    const { data } = await BashTool.call({ command }, context)
    results.push({ data, read: [...context.readFileState.keys()] })
  } catch (e) {
    results.push({ failed: { output: e.stderr, code: e.code } })
  }
}
process.stdout.write(JSON.stringify(results))
process.exit(0)
`

type CallResult = {
  data?: { stdout: string; readNote?: string; creditedFiles?: string[]; persistedOutputPath?: string }
  read?: string[]
  failed?: { output: string; code: number }
}

describe('call() with both flags on — what reaches the result', () => {
  const A = 'export const a = 1\nexport const aa = 2\n'
  const B = 'export const b = 1\nexport const bb = 2\n'
  // sub/a.ts differs from a.ts, so a path resolved in the wrong directory
  // cannot be found in the output.
  const SUB_A = 'export const subA = 1\nexport const subAa = 2\n'
  const ONE_LINE = 'export {}\n'
  const LOOP = 'for f in dump/*.ts; do echo "=== $f"; cat $f; done'
  const COUNT_AS_READ = 'files printed whole — they count as read: Edit, Patch and Write accept them without a Read.)'
  const dumpName = (i: number) => `dump/f${String(i).padStart(2, '0')}.ts`
  let dir: string
  let configDir: string
  let fits: CallResult
  let overBudget: CallResult
  let failed: CallResult
  let afterCd: CallResult
  let overBudgetAfterCd: CallResult
  let failedSpill: CallResult

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'bash-call-')))
    configDir = mkdtempSync(join(tmpdir(), 'bash-call-config-'))
    mkdirSync(join(dir, 'dump'))
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'a.ts'), A)
    writeFileSync(join(dir, 'b.ts'), B)
    writeFileSync(join(dir, 'sub', 'a.ts'), SUB_A)
    writeFileSync(join(dir, 'sub', 'one.txt'), ONE_LINE)
    for (let i = 0; i < 20; i++) {
      const lines = Array.from({ length: 80 }, (_, n) => `export const f${i}_${n} = '${'x'.repeat(12)}'`)
      writeFileSync(join(dir, dumpName(i)), `${lines.join('\n')}\n`)
    }
    // A checked-out tree predates the commands run in it, and the credit
    // refuses a file dated at or after the command started.
    const before = new Date(Date.now() - 60_000)
    for (const path of [
      'a.ts',
      'b.ts',
      join('sub', 'a.ts'),
      join('sub', 'one.txt'),
      ...readdirSync(join(dir, 'dump')).map(name => join('dump', name)),
    ]) {
      utimesSync(join(dir, path), before, before)
    }
    const env: Record<string, string | undefined> = {
      ...process.env,
      NODE_ENV: 'test',
      NODE_NO_WARNINGS: '1',
      CLAUDIN_CONFIG_DIR: configDir,
      CLAUDIN_BASH_READ_LANE: '1',
      CLAUDIN_BASH_READ_CREDIT: '1',
      PROBE_DIR: dir,
      PROBE_COMMANDS: JSON.stringify([
        'cat a.ts b.ts',
        LOOP,
        `${LOOP}; cat missing.ts`,
        'cd sub && cat a.ts one.txt',
        'cd dump && for f in *.ts; do echo "=== $f"; cat $f; done',
        // ~70k: past the 30k a run keeps in memory, then a failure.
        `seq -f 'test %g ok' 1 6000; echo 'SUMMARY: 3 failed'; exit 1`,
      ]),
    }
    // The limits these results are read against, whatever the shell exports.
    delete env.CLAUDIN_DISABLE_BASH_OUTPUT_FILTER
    delete env.BASH_MAX_OUTPUT_LENGTH
    const child = spawnSync(process.execPath, ['--preload', './src/stubs/test-preload.ts', '-e', CALL_PROBE], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env,
      timeout: 60_000,
    })
    if (child.status !== 0) {
      throw new Error(`call() probe failed (exit ${child.status})\nstdout: ${child.stdout}\nstderr: ${child.stderr}`)
    }
    ;[fits, overBudget, failed, afterCd, overBudgetAfterCd, failedSpill] = JSON.parse(child.stdout) as CallResult[]
    // The child's own bound, not the runner's 5 s default: on a loaded CI
    // runner the child took over 5 s (2026-11-12) and the suite failed.
  }, 60_000)

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(configDir, { recursive: true, force: true })
  })

  // A failing run that spilled kept only its first 30k in stdout; its error
  // is the page of the whole saved output, so its end — the summary — is on
  // disk, at the line count the pointer gives.
  test('a failing run past 30k: the error is a page of the saved file, which holds the summary', () => {
    const output = failedSpill.failed!.output
    expect(failedSpill.failed!.code).toBe(1)
    expect(output).toStartWith('<persisted-output>')
    // The page leaves room for exactly what formatError puts in front of it,
    // so the error still fits Bash's line and the tool loop never pages it again.
    expect(`${shellErrorPrefix(1, false)}${output}`.length).toBeLessThanOrEqual(30_000)
    const shown = Number(/^Lines 1-(\d+) of \d+ are below; Read the file with offset=\d+ and limit=\d+ for the next page\.$/m.exec(output)![1])
    const file = readFileSync(/Full output saved to: (\S+)\n/.exec(output)![1]!, 'utf8').trimEnd().split('\n')
    expect(file.at(-1)).toBe('SUMMARY: 3 failed')
    expect(file).toHaveLength(6001)
    const page = output.slice(output.indexOf('\n\n') + 2, output.indexOf('\n</persisted-output>'))
    expect(page).toBe(file.slice(0, shown).join('\n'))
  })

  test('a read that fits: its bytes in the read wrapper, its files counted as read, and the result says so', () => {
    const data = fits.data!
    expect(data.stdout).toBe(`<bash-output-read>${A}${B}</bash-output-read>`)
    expect(data.creditedFiles).toEqual([join(dir, 'a.ts'), join(dir, 'b.ts')])
    expect(data.readNote).toBe(`(2 ${COUNT_AS_READ}`)
    // Registered in the call's read state too (an LRU, most recent first).
    expect(fits.read?.toSorted()).toEqual([join(dir, 'a.ts'), join(dir, 'b.ts')])
  })

  test('a read past 28k: the whole files that fit, the rest named once, then the credit line', () => {
    const data = overBudget.data!
    expect(data.persistedOutputPath).toBeUndefined()
    expect(data.stdout).toStartWith('<bash-output-read>=== dump/f00.ts\n')
    expect(data.stdout).toEndWith("_79 = 'xxxxxxxxxxxx'\n</bash-output-read>")
    const shown = data.creditedFiles?.length ?? 0
    expect(shown).toBeGreaterThan(5)
    expect(data.creditedFiles).toEqual(Array.from({ length: shown }, (_, i) => join(dir, dumpName(i))))
    const notShown = Array.from({ length: 20 - shown }, (_, k) => dumpName(shown + k))
    // The line naming what was left out comes first and the credit's after it,
    // which does not name those files again as not counted.
    expect(data.readNote?.split('\n')).toEqual([
      `Not shown — over the 28k a Bash result shows whole: ${notShown.join(', ')}. cat them in another call, or Read them.`,
      `(${shown} ${COUNT_AS_READ}`,
    ])
  })

  // Errors are sacred: output the exit code calls a failure skips the filter,
  // and the fit with it. Past the 30k the run keeps in memory its error is the
  // page of the saved output, from its first line, in whole lines.
  test('a failed read is not fitted: its error is a page of everything the shell printed', () => {
    expect(failed.data).toBeUndefined()
    expect(failed.failed?.code).toBe(1)
    const output = failed.failed?.output ?? ''
    expect(output).toStartWith('<persisted-output>')
    const page = output.slice(output.indexOf('\n\n') + 2, output.indexOf('\n</persisted-output>'))
    expect(page).toStartWith('=== dump/f00.ts\n')
    // Not the whole files within 28k: lines up to the page's budget.
    expect(page.length).toBeGreaterThan(28_000)
    const file = readFileSync(/Full output saved to: (\S+)\n/.exec(output)![1]!, 'utf8')
    expect(file).toContain('missing.ts')
  })

  // The `cd` moves the shell's cwd, and getCwd() is sub/ once the command has
  // run. The paths it names resolve from where it started: through sub/ once,
  // not twice.
  test('a read after a cd: its files found from where the command started, and named from there', () => {
    const data = afterCd.data!
    expect(data.stdout).toBe(`<bash-output-read>${SUB_A}${ONE_LINE}</bash-output-read>`)
    expect(data.creditedFiles).toEqual([join(dir, 'sub', 'a.ts')])
    expect(data.readNote).toBe(
      '(1 file printed whole — it counts as read: Edit, Patch and Write accept it without a Read.) ' +
        'Not counted: sub/one.txt (one line).',
    )
    expect(afterCd.read).toEqual([join(dir, 'sub', 'a.ts')])
  })

  test('a read past 28k after a cd: fitted to the whole files, the rest named from where it started', () => {
    const data = overBudgetAfterCd.data!
    expect(data.persistedOutputPath).toBeUndefined()
    expect(data.stdout).toStartWith('<bash-output-read>=== f00.ts\n')
    const shown = data.creditedFiles?.length ?? 0
    expect(shown).toBeGreaterThan(5)
    expect(data.creditedFiles).toEqual(Array.from({ length: shown }, (_, i) => join(dir, dumpName(i))))
    const notShown = Array.from({ length: 20 - shown }, (_, k) => dumpName(shown + k))
    expect(data.readNote?.split('\n')).toEqual([
      `Not shown — over the 28k a Bash result shows whole: ${notShown.join(', ')}. cat them in another call, or Read them.`,
      `(${shown} ${COUNT_AS_READ}`,
    ])
  })
})
