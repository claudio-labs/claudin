// The Git side of the 2026-11-29..12-01 census.
//
// E1: a read-only QUERY whose exit 1 means "nothing found" (`git grep`) was
// reported as an error — 3 Git results since 09-01. A CONDITION's exit 1
// (`git merge-base --is-ancestor`) has to keep stopping the writes queued
// behind it: it stayed an error for that until the 12-18 census made it an
// answer that still stops them (`stopsWrites`).
//
// E2: the unterminated-quote refusal printed the command cut at 120 chars, so
// the stray quote at character 145 never showed and the model resent the same
// command.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { parseGitCommand } from 'src/tools/GitTool/grammar.js'
import { batchFailed, formatGitBatchResult, runGitBatch } from 'src/tools/GitTool/run.js'

let repo = ''

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=census', '-c', 'user.email=census@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
  })
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'census1201-git-'))
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1\n')
  git('add', 'a.ts')
  git('commit', '-q', '-m', 'first')
  writeFileSync(join(repo, 'b.ts'), 'export const b = 2\n')
  git('add', 'b.ts')
  git('commit', '-q', '-m', 'second')
})

afterAll(() => {
  rmSync(repo, { recursive: true, force: true })
})

function run(commands: string[]) {
  return runWithCwdOverride(repo, () =>
    runGitBatch({ commands, abortSignal: new AbortController().signal, timeoutMs: 30_000 }),
  )
}

describe('E1 a no-match exit of a git query is an answer', () => {
  test('census 12-01 E1: `git grep` exit 1 with no output is not an error', async () => {
    const result = await run(["git grep -nE 'GOCSPX-'"])
    expect(result.outcomes[0]?.exitCode).toBe(1)
    expect(batchFailed(result)).toBe(false)
    expect(formatGitBatchResult(result)).not.toContain('Exit code 1')
  }, 60_000)

  test('census 12-01 E1: a `git grep` that finds nothing does not stop the queued write', async () => {
    const result = await run(["git grep -n 'GOCSPX-'", 'git tag census-after-grep'])
    expect(result.notRun).toEqual([])
    expect(result.outcomes).toHaveLength(2)
  }, 60_000)

  test('E1 control: `git merge-base --is-ancestor` exit 1 is an answer that still stops the write behind it', async () => {
    const result = await run(['git merge-base --is-ancestor HEAD HEAD~1', 'git tag census-after-condition'])
    expect(result.outcomes[0]?.exitCode).toBe(1)
    expect(result.outcomes[0]?.answer).toBe('No: `HEAD` is not an ancestor of `HEAD~1`.')
    // The write that did not run is what fails the batch, as behind a red `gh pr checks`.
    expect(batchFailed(result)).toBe(true)
    expect(result.notRun).toEqual(['git tag census-after-condition'])
  }, 60_000)

  test('census 12-18: `git merge-base --is-ancestor` exit 1 on its own, or before reads, is not a failure', async () => {
    const result = await run(['git merge-base --is-ancestor HEAD HEAD~1', 'git log --oneline -1'])
    expect(result.notRun).toEqual([])
    expect(batchFailed(result)).toBe(false)
    expect(formatGitBatchResult(result)).not.toContain('Exit code 1')
  }, 60_000)

  test('E1 control: a `git grep` that matches is an ordinary success', async () => {
    const result = await run(["git grep -n 'export const b'"])
    expect(batchFailed(result)).toBe(false)
    expect(formatGitBatchResult(result)).toContain('b.ts')
  }, 60_000)
})

describe('E2 the unterminated-quote refusal hides the stray quote', () => {
  // Sent 2026-11-30T20:32:03Z: the stray `"` is character 145.
  const sent = `gh api "repos/ferrous-networking/ferrous-dns/actions/runs/46389794423/jobs?per_page=100" --jq '.jobs[] | "\\(.name)\\t\\(.status)\\t\\(.conclusion)"'"`

  test('census 12-01 E2: the refusal shows where the unterminated quote opens', () => {
    expect(sent.length).toBeGreaterThan(120)
    const parsed = parseGitCommand(sent)
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    // Today the command is cut at 119 chars + `…`, so this tail never shows.
    expect(parsed.reason).toContain(`conclusion)"'"`)
  })

  test('E2 control: a short unterminated command is refused and shown whole', () => {
    const parsed = parseGitCommand('git commit -m "fix: thing')
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.reason).toContain('`git commit -m "fix: thing`')
    expect(parsed.reason).toContain('unterminated quote')
  })
})
