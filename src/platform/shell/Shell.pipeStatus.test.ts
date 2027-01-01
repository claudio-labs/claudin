// Census 12-18, §8b: a red exit hidden behind a pipe. The wrapper runs the
// command without pipefail, so `bun test 2>&1 | grep -E 'pass|fail'` exits
// with grep's 0 and the failing runner's 1 is lost before anything in the
// harness can read it (linux 56ab0905: a `(fail)` line, and no is_error).
// exec() resolves with `pipeStatus`, the status of every segment of the last
// pipeline, captured inside the eval (the eval resets PIPESTATUS), in bash and
// in zsh. Red until the capture lands: the field does not exist yet.
//
// exec() picks its shell once per process (getShellConfig is memoized), so
// each shell's describe points CLAUDIN_SHELL at it, drops the memo, and puts
// both back after — the next file builds its own provider.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { findSuitableShell } from 'src/platform/shell/runningShell.js'
import { exec, getShellConfig, setCwd } from 'src/platform/shell/Shell.js'
import { pwd } from 'src/shared/fs/cwd.js'
import type { ExecResult } from 'src/shared/proc/ShellCommand.js'

const T = 30_000
/** `bun test 2>&1 | grep -E 'pass|fail'` on a red suite, without bun. */
const RED_RUNNER_PIPE = `sh -c 'echo "1 fail"; exit 1' 2>&1 | grep -E 'pass|fail'`
/** Where the capture would leave its status file (`claude-<id>-ps`). */
const PS_FILE_RE = /^claude-[0-9a-f]{4}-ps$/

const SHELLS = [
  { name: 'bash', path: Bun.which('bash') },
  { name: 'zsh', path: Bun.which('zsh') },
]

/** The result's per-segment statuses; read through a cast while the field does not exist. */
function pipeStatusOf(result: ExecResult): number[] | undefined {
  return (result as ExecResult & { pipeStatus?: number[] }).pipeStatus
}

async function run(command: string): Promise<ExecResult> {
  const shellCommand = await exec(command, new AbortController().signal, 'bash', { timeout: T })
  return shellCommand.result
}

function statusFiles(): string[] {
  return readdirSync(tmpdir())
    .filter(name => PS_FILE_RE.test(name))
    .sort()
}

function useShell(path: string | undefined): void {
  if (path === undefined) delete process.env.CLAUDIN_SHELL
  else process.env.CLAUDIN_SHELL = path
  findSuitableShell.cache.clear?.()
  getShellConfig.cache.clear?.()
}

for (const shell of SHELLS) {
  describe.skipIf(shell.path === null)(`exec() under ${shell.name}`, () => {
    const savedShell = process.env.CLAUDIN_SHELL
    beforeAll(() => useShell(shell.path ?? undefined))
    afterAll(() => useShell(savedShell))

    describe('census 12-18: the statuses of the last pipeline reach ExecResult', () => {
      test(`linux 56ab0905: a red \`bun test 2>&1 | grep -E 'pass|fail'\` stand-in resolves with pipeStatus [1, 0] (${shell.name})`, async () => {
        const before = statusFiles()
        const result = await run(RED_RUNNER_PIPE)
        expect(result.code).toBe(0)
        expect(result.stdout.trim()).toBe('1 fail')
        expect(pipeStatusOf(result)).toEqual([1, 0])
        // The status file is read and removed in the same step as the cwd file.
        expect(statusFiles()).toEqual(before)
      }, T)

      test(`\`yes | head -1\` records yes's SIGPIPE as 141 (${shell.name})`, async () => {
        const result = await run('yes | head -1')
        expect(result.code).toBe(0)
        expect(result.stdout).toBe('y\n')
        expect(pipeStatusOf(result)).toEqual([141, 0])
      }, T)

      // The statuses are checked against the run's own exit code: the last one
      // must be it. A pipeline that exits non-zero keeps them.
      test(`\`true | false\` exits 1 and resolves with pipeStatus [0, 1] (${shell.name})`, async () => {
        const result = await run('true | false')
        expect(result.code).toBe(1)
        expect(pipeStatusOf(result)).toEqual([0, 1])
      }, T)

      test(`a heredoc on the command's last line still closes, and records [0, 0] (${shell.name})`, async () => {
        const result = await run("cat <<'EOF' | grep b\na\nb\nEOF")
        expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: 'b\n' })
        expect(pipeStatusOf(result)).toEqual([0, 0])
      }, T)
    })

    describe('controls', () => {
      test(`exec() really runs ${shell.name} here`, async () => {
        const result = await run('echo ${ZSH_VERSION:+zsh}${BASH_VERSION:+bash}')
        expect(result.stdout.trim()).toBe(shell.name)
      }, T)

      test(`a command without a pipe runs as today and has no pipeStatus (${shell.name})`, async () => {
        const result = await run('echo hi')
        expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: 'hi\n' })
        expect(pipeStatusOf(result)).toBeUndefined()
      }, T)

      test(`\`exit 3\` after a pipe keeps exit 3 and records nothing (${shell.name})`, async () => {
        const before = statusFiles()
        const result = await run('false | true; exit 3')
        expect(result.code).toBe(3)
        expect(pipeStatusOf(result)).toBeUndefined()
        expect(statusFiles()).toEqual(before)
      }, T)

      test(`cwd tracking after \`cd X && a | b\` is unchanged (${shell.name})`, async () => {
        const startedIn = pwd()
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pipe-status-cwd-')))
        try {
          const result = await run(`cd ${dir} && echo a | cat`)
          expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: 'a\n' })
          expect(pwd()).toBe(dir)
        } finally {
          setCwd(startedIn)
          rmSync(dir, { recursive: true, force: true })
        }
      }, T)

      test(`under a CLAUDIN_SHELL_PREFIX that names it a piped command records them too (${shell.name})`, async () => {
        const saved = process.env.CLAUDIN_SHELL_PREFIX
        process.env.CLAUDIN_SHELL_PREFIX = `${shell.path} -c`
        try {
          const before = statusFiles()
          const result = await run('(echo a; exit 3) | cat')
          expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: 'a\n' })
          expect(pipeStatusOf(result)).toEqual([3, 0])
          expect(statusFiles()).toEqual(before)
        } finally {
          if (saved === undefined) delete process.env.CLAUDIN_SHELL_PREFIX
          else process.env.CLAUDIN_SHELL_PREFIX = saved
        }
      }, T)
    })
  })
}
