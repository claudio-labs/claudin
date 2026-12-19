/**
 * A git/gh command piped into a read-only filter, run by the batch runner
 * against a real repository (census 12-18, plan §7). A filter other than a
 * head/tail trim means "this is the shape I want": the body goes back as the
 * pipeline printed it, never re-summarized, and a `grep` that matched nothing
 * answers instead of failing the batch.
 *
 * The census cases encode the fixed behavior and fail until it lands;
 * `controls` pins what must not move.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { cleanupAllRepos, git, repoWithCommits, writeRepoFile } from 'src/tools/GitTool/__fixtures__/repo.js'
import { batchFailed, formatGitBatchResult, runGitBatch } from 'src/tools/GitTool/run.js'

afterAll(() => cleanupAllRepos())

function runIn(root: string, commands: string[]) {
  return runWithCwdOverride(root, () =>
    runGitBatch({ commands, abortSignal: new AbortController().signal, timeoutMs: 30_000 }),
  )
}

/** 300 changed lines, unstaged: a ~25 KB diff, well past the diff budget's pivot. */
function bigDiffRepo(): string {
  const root = repoWithCommits(1)
  const lines = Array.from({ length: 300 }, (_, i) => `original line ${i} with some padding text`)
  writeRepoFile(root, 'big.txt', `${lines.join('\n')}\n`)
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'big'])
  writeRepoFile(root, 'big.txt', `${lines.map(l => l.replace('original', 'changed')).join('\n')}\n`)
  return root
}

describe('census 12-18: a filtered read comes back as the pipeline printed it', () => {
  test("census 12-18: `git diff | grep -v '^ '` on a 25 KB diff comes back filtered, not pivoted to a stat table", async () => {
    const result = await runIn(bigDiffRepo(), [`git diff | grep -v '^ '`])
    const outcome = result.outcomes[0]
    expect(outcome?.exitCode).toBe(0)
    const out = outcome?.output ?? ''
    // Lines from the middle of the filtered diff: the pivot drops every hunk.
    expect(out).toContain('-original line 150 with some padding text')
    expect(out).toContain('+changed line 150 with some padding text')
    expect(out).not.toContain('hunks omitted')
  }, 60_000)

  test('census 12-18: `git log --oneline | grep <nothing>` answers, not "Exit code 1" that stops the write after it', async () => {
    const root = repoWithCommits(2)
    const result = await runIn(root, ['git log --oneline | grep zzz-no-such-subject', 'git tag after-no-match'])
    expect(formatGitBatchResult(result)).not.toContain('Exit code 1')
    expect(result.outcomes[0]?.answer ?? '').toContain('No line matched the filter.')
    expect(batchFailed(result)).toBe(false)
    // A query that found nothing says nothing against the write queued behind it.
    expect(result.notRun).toEqual([])
    expect(git(root, ['tag', '--list', 'after-no-match']).trim()).toBe('after-no-match')
  }, 60_000)

  describe('controls', () => {
    test('`git log --oneline | head -1` is unchanged: the newest commit, nothing else', async () => {
      const root = repoWithCommits(2)
      const result = await runIn(root, ['git log --oneline | head -1'])
      expect(result.outcomes[0]?.exitCode).toBe(0)
      expect(batchFailed(result)).toBe(false)
      expect(formatGitBatchResult(result)).toBe(git(root, ['log', '--oneline', '-1']).trim())
    }, 60_000)

    test('a head trim is still budgeted: `git diff | head -400` on the same diff gets the stat table', async () => {
      const result = await runIn(bigDiffRepo(), ['git diff | head -400'])
      expect(result.outcomes[0]?.exitCode).toBe(0)
      expect(result.outcomes[0]?.output ?? '').toContain('hunks omitted')
    }, 60_000)

    test('a git failure in front of the filter stays an error, with its diagnosis', async () => {
      const result = await runIn(repoWithCommits(2), ['git log nosuchref | grep x'])
      expect(batchFailed(result)).toBe(true)
      expect(result.outcomes[0]?.answer).toBeUndefined()
      expect(formatGitBatchResult(result)).toContain('revision does not exist')
    }, 60_000)

    test("a filter's own failure is an error: only a last grep/rg finding nothing answers", async () => {
      const result = await runIn(repoWithCommits(2), ['git log --oneline | cut -c'])
      expect(result.outcomes[0]?.exitCode).not.toBe(0)
      expect(result.outcomes[0]?.answer).toBeUndefined()
      expect(batchFailed(result)).toBe(true)
    }, 60_000)

    test('a write that succeeded in front of a grep that found nothing is not a failure either', async () => {
      const root = repoWithCommits(1)
      const result = await runIn(root, ['git tag first-tag 2>&1 | grep zzz', 'git tag second-tag'])
      expect(result.outcomes[0]?.answer).toBe('No line matched the filter.')
      expect(result.notRun).toEqual([])
      expect(git(root, ['tag', '--list']).trim().split('\n')).toEqual(['first-tag', 'second-tag'])
    }, 60_000)
  })
})
