// Census 12-18, §8b and the decision that git's own failure is an error with
// or without a filter. `git log … nosuchref 2>&1 | head -2` exited with head's
// 0, so the `fatal:` line came back as a successful read (mac fc03c313; 6
// such `git … | filter` calls in the window). And a trailing `| tail -N` the
// Bash filter strips (run.ts:442, exitCodeAfterRewrite) reported 0 for a git
// that exited 128. Through runGitBatch, the runner every Git tool call goes
// through, in a throwaway repository. Red until run.ts reads git's own status.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { batchFailed, runGitBatch } from 'src/tools/GitTool/run.js'

const T = 60_000
let repo = ''

function git(...args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.name=pipe-status', '-c', 'user.email=pipe-status@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: repo, stdio: 'ignore' },
  )
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'git-pipe-status-'))
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git('add', 'a.txt')
  git('commit', '-q', '-m', 'first fix')
})

afterAll(() => rmSync(repo, { recursive: true, force: true }))

function run(commands: string[]) {
  return runWithCwdOverride(repo, () =>
    runGitBatch({ commands, abortSignal: new AbortController().signal, timeoutMs: 30_000 }),
  )
}

describe("census 12-18: git's own failure behind a filter is an error", () => {
  test('`git show HEAD:nope.txt | head -5` fails with git\'s 128 and git\'s fatal line', async () => {
    const result = await run(['git show HEAD:nope.txt | head -5'])
    expect(result.outcomes[0]?.exitCode).toBe(128)
    expect(result.outcomes[0]?.output).toContain("fatal: path 'nope.txt' does not exist in 'HEAD'")
    expect(batchFailed(result)).toBe(true)
  }, T)

  test('mac fc03c313: `git log -1 nosuchref 2>&1 | head -2` fails with 128 and the unknown-revision diagnosis', async () => {
    const result = await run(['git log -1 nosuchref 2>&1 | head -2'])
    expect(result.outcomes[0]?.exitCode).toBe(128)
    expect(result.outcomes[0]?.output).toContain('That revision does not exist here.')
    expect(batchFailed(result)).toBe(true)
  }, T)

  test('a stripped `git show HEAD:nope.txt | tail -5` fails with git\'s 128, not the 0 run.ts:442 reports', async () => {
    const result = await run(['git show HEAD:nope.txt | tail -5'])
    expect(result.outcomes[0]?.exitCode).toBe(128)
    expect(result.outcomes[0]?.output).toContain("fatal: path 'nope.txt' does not exist in 'HEAD'")
    expect(batchFailed(result)).toBe(true)
  }, T)
})

describe('controls', () => {
  test('`git log --oneline | head -1` succeeds', async () => {
    const result = await run(['git log --oneline | head -1'])
    expect(result.outcomes[0]?.exitCode).toBe(0)
    expect(result.outcomes[0]?.output).toContain('first fix')
    expect(batchFailed(result)).toBe(false)
  }, T)

  test('a successful `git show HEAD:a.txt | tail -1` stays exit 0', async () => {
    const result = await run(['git show HEAD:a.txt | tail -1'])
    expect(result.outcomes[0]?.exitCode).toBe(0)
    expect(result.outcomes[0]?.output).toContain('one')
    expect(batchFailed(result)).toBe(false)
  }, T)
})
