/**
 * Every case here drives a REAL failure through the fixtures and feeds git's
 * own bytes to the diagnoser. No test asserts against a string someone believed
 * git emits — that is the point: modern git rejects a stale push with
 * `(fetch first)`, not the "non-fast-forward" wording an invented regex would
 * have matched.
 *
 * `exec()` interleaves stdout and stderr onto one fd, so the tests concatenate
 * the two exactly as the tool sees them.
 */
import { chmodSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, describe, expect, test } from 'bun:test'
import {
  cleanupAllFakeGh,
  GH_NOT_AUTHENTICATED,
  GH_RATE_LIMITED,
  installFakeGh,
  type FakeGhRule,
} from 'src/tools/GitTool/__fixtures__/fakeGh.js'
import {
  cleanupAllRepos,
  conflictingBranches,
  detachedHeadRepo,
  emptyRepo,
  git,
  gitTry,
  repoBehindOrigin,
  repoWithCommits,
  repoWithFailingPreCommitHook,
  repoWithOrigin,
  repoWithUnreachableOrigin,
  writeRepoFile,
} from 'src/tools/GitTool/__fixtures__/repo.js'
import {
  diagnose,
  diagnoseGitFailure,
  filesGitWouldOverwrite,
  filterNoMatchAnswer,
  isEnvironmentalFailure,
  readOnlyAnswer,
} from 'src/tools/GitTool/errors.js'

afterAll(() => {
  cleanupAllRepos()
  cleanupAllFakeGh()
})

const NON_BLANK_RE = /\S/

/** Run git for real and hand back what the Git tool would see. */
function fail(cwd: string, args: string[]): { output: string; code: number } {
  const run = gitTry(cwd, args)
  expect(run.code).not.toBe(0)
  return { output: `${run.stdout}${run.stderr}`, code: run.code }
}

function diagnoseReal(cwd: string, args: string[]): string {
  const { output, code } = fail(cwd, args)
  const line = diagnose(`git ${args.join(' ')}`, code, output)
  expect(line).not.toBeNull()
  return line ?? ''
}

describe('repository state', () => {
  test('not a git repository', () => {
    expect(diagnoseReal(tmpdir(), ['status'])).toContain('Not inside a git repository')
  })

  test('empty repo has no history to show', () => {
    const line = diagnoseReal(emptyRepo(), ['log', '--oneline', '-10'])
    expect(line).toContain('no commits yet')
  })
})

describe('conflicts', () => {
  test('merge conflict names the file and both exits', () => {
    const repo = conflictingBranches()
    const line = diagnoseReal(repo.path, ['merge', repo.feature])
    expect(line).toContain('Merge conflict')
    expect(line).toContain(repo.conflictPath)
    expect(line).toContain('git merge --abort')
  })

  test('rebase conflict names rebase --continue, not merge', () => {
    const repo = conflictingBranches()
    const line = diagnoseReal(repo.path, ['rebase', repo.feature])
    expect(line).toContain('git rebase --continue')
    expect(line).toContain(repo.conflictPath)
  })

  test('cherry-pick conflict names cherry-pick --continue', () => {
    const repo = conflictingBranches()
    const sha = git(repo.path, ['rev-parse', repo.feature]).trim()
    const line = diagnoseReal(repo.path, ['cherry-pick', sha])
    expect(line).toContain('git cherry-pick --continue')
  })

  test('revert conflict names revert --continue', () => {
    const repo = conflictingBranches()
    const sha = git(repo.path, ['rev-parse', 'HEAD']).trim()
    git(repo.path, ['checkout', '-q', repo.feature])
    const line = diagnoseReal(repo.path, ['revert', '--no-edit', sha])
    expect(line).toContain('git revert --continue')
  })

  test('stash pop conflict says the entry was kept', () => {
    const root = repoWithCommits(2)
    writeRepoFile(root, 'src/app.ts', 'stashed\n')
    git(root, ['stash'])
    writeRepoFile(root, 'src/app.ts', 'other\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', 'conflicting'])
    const line = diagnoseReal(root, ['stash', 'pop'])
    expect(line).toContain('stash entry was kept')
  })

  test('the operation is read from the hint, not the command that hit it', () => {
    // A conflict raised by `git pull` belongs to the merge it ran.
    const repo = conflictingBranches()
    const { output, code } = fail(repo.path, ['rebase', repo.feature])
    expect(diagnose('git pull', code, output)).toContain('git rebase --continue')
  })
})

describe('an operation already in progress', () => {
  test('a second rebase reports the unfinished one', () => {
    const repo = conflictingBranches()
    fail(repo.path, ['rebase', repo.feature])
    const line = diagnoseReal(repo.path, ['rebase', repo.feature])
    expect(line).toContain('rebase is already in progress')
    expect(line).toContain('--abort')
  })

  test('committing mid-conflict names the unresolved files', () => {
    const repo = conflictingBranches()
    fail(repo.path, ['merge', repo.feature])
    const line = diagnoseReal(repo.path, ['commit', '-m', 'x'])
    expect(line).toContain('unresolved conflicts')
    expect(line).toContain('git add')
  })

  test('checkout mid-conflict reports the dirty index', () => {
    const repo = conflictingBranches()
    fail(repo.path, ['merge', repo.feature])
    const line = diagnoseReal(repo.path, ['checkout', repo.feature])
    expect(line).toContain('unresolved conflicts')
  })
})

describe('working tree in the way', () => {
  test('checkout that would overwrite local changes', () => {
    const repo = conflictingBranches()
    writeRepoFile(repo.path, repo.conflictPath, 'dirty local\n')
    const line = diagnoseReal(repo.path, ['checkout', repo.feature])
    expect(line).toContain('would be overwritten by checkout')
    expect(line).toContain('git stash')
  })

  test('filesGitWouldOverwrite lists the paths git names, and nothing for a refusal that names none', () => {
    const repo = conflictingBranches()
    writeRepoFile(repo.path, repo.conflictPath, 'dirty local\n')
    expect(filesGitWouldOverwrite(fail(repo.path, ['checkout', repo.feature]).output)).toEqual([repo.conflictPath])
    expect(filesGitWouldOverwrite(fail(repo.path, ['rebase', repo.feature]).output)).toBeNull()
  })

  test('rebase with a dirty tree', () => {
    const repo = conflictingBranches()
    writeRepoFile(repo.path, repo.conflictPath, 'dirty\n')
    const line = diagnoseReal(repo.path, ['rebase', repo.feature])
    expect(line).toContain('needs a clean tree')
  })

  test('a pull that rebases over unstaged changes names --autostash', () => {
    // The 2026-10-05..11 census: 7 pulls refused this way, every one over files
    // the harness itself had written, and git's text named no way forward.
    const { path } = repoWithOrigin()
    git(path, ['config', 'pull.rebase', 'true'])
    writeRepoFile(path, 'src/app.ts', 'dirty\n')
    expect(diagnoseReal(path, ['pull'])).toContain('git pull --autostash')
    // `--ff-only` does not avoid it: pull.rebase still picks the rebase.
    expect(diagnoseReal(path, ['pull', '--ff-only'])).toContain('git pull --autostash')
  })

  test('a pull that rebases over staged changes names --autostash too', () => {
    const { path } = repoWithOrigin()
    git(path, ['config', 'pull.rebase', 'true'])
    writeRepoFile(path, 'src/app.ts', 'staged\n')
    git(path, ['add', 'src/app.ts'])
    expect(diagnoseReal(path, ['pull'])).toContain('git pull --autostash')
  })

  test('a pull that would overwrite local changes names no --autostash', () => {
    // A would-overwrite refusal means the incoming commits touch the dirty
    // files, so `--autostash` would leave the tree conflicted with exit 0 and
    // the stash kept (review of fix/census-2026-10-30).
    const { path } = repoBehindOrigin()
    git(path, ['reset', '-q', '--hard', 'HEAD~1'])
    git(path, ['config', 'pull.rebase', 'false'])
    writeRepoFile(path, 'src/app.ts', 'dirty\n')
    const line = diagnoseReal(path, ['pull', '--ff-only'])
    expect(line).toContain('would be overwritten by merge')
    expect(line).toContain('git stash')
    expect(line).not.toContain('--autostash')
  })

  test('a rebase over a dirty tree names --autostash', () => {
    const repo = conflictingBranches()
    writeRepoFile(repo.path, repo.conflictPath, 'dirty\n')
    expect(diagnoseReal(repo.path, ['rebase', repo.feature])).toContain('git rebase --autostash')
  })

  test('a checkout that would overwrite names no --autostash it does not have', () => {
    const repo = conflictingBranches()
    writeRepoFile(repo.path, repo.conflictPath, 'dirty local\n')
    expect(diagnoseReal(repo.path, ['checkout', repo.feature])).not.toContain('--autostash')
  })
})

describe('remote failures', () => {
  test('push rejected because the remote moved on', () => {
    const { path } = repoBehindOrigin()
    const line = diagnoseReal(path, ['push', 'origin', 'main'])
    expect(line).toContain('the remote has commits you do not have')
    expect(line).toContain('git pull --rebase')
  })

  test('--force-with-lease refused on stale info', () => {
    const { path } = repoBehindOrigin()
    const line = diagnoseReal(path, ['push', '--force-with-lease', 'origin', 'main'])
    expect(line).toContain('stale')
  })

  test('a server-side hook declining the push', () => {
    const { path, remote } = repoWithOrigin()
    const hook = join(remote, 'hooks', 'update')
    writeFileSync(hook, '#!/bin/sh\necho "update hook says no" >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    writeRepoFile(path, 'src/app.ts', 'export const version = 9\n')
    git(path, ['add', '-A'])
    git(path, ['commit', '-q', '-m', 'y'])
    const line = diagnoseReal(path, ['push', 'origin', 'main'])
    expect(line).toContain('server-side hook')
  })

  test('a local pre-push hook rejecting', () => {
    const { path } = repoWithOrigin()
    const hook = join(path, '.git', 'hooks', 'pre-push')
    writeFileSync(hook, '#!/bin/sh\necho "pre-push says no" >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    writeRepoFile(path, 'src/app.ts', 'export const version = 5\n')
    git(path, ['add', '-A'])
    git(path, ['commit', '-q', '-m', 'x'])
    const line = diagnoseReal(path, ['push', 'origin', 'main'])
    expect(line).toContain('pre-push')
  })

  test('unreachable remote', () => {
    const { path } = repoWithUnreachableOrigin()
    expect(diagnoseReal(path, ['fetch', 'origin'])).toContain('could not be reached')
  })

  test('no push destination configured', () => {
    expect(diagnoseReal(repoWithCommits(2), ['push'])).toContain('No remote is configured')
  })

  test('divergent branches with no strategy', () => {
    const { path } = repoBehindOrigin()
    expect(diagnoseReal(path, ['pull', 'origin', 'main'])).toContain('diverged')
  })

  test('detached HEAD has no branch to push', () => {
    const { path } = repoWithOrigin()
    git(path, ['checkout', '-q', '--detach', 'HEAD~1'])
    expect(diagnoseReal(path, ['push', 'origin'])).toContain('HEAD is detached')
  })

  test('detached HEAD is reported for pull too', () => {
    const { path } = repoWithOrigin()
    git(path, ['checkout', '-q', '--detach', 'HEAD~1'])
    expect(diagnoseReal(path, ['pull'])).toContain('HEAD is detached')
  })

  test('an unreachable remote outranks the detached HEAD behind it', () => {
    // git resolves the remote first, so this really is a remote failure — the
    // diagnosis must follow git, not the repo state we happen to know about.
    const root = detachedHeadRepo()
    git(root, ['remote', 'add', 'origin', tmpdir()])
    expect(diagnoseReal(root, ['pull'])).toContain('could not be reached')
  })
})

describe('commit failures', () => {
  test('nothing staged', () => {
    const root = repoWithCommits(2)
    writeRepoFile(root, 'src/app.ts', 'unstaged edit\n')
    expect(diagnoseReal(root, ['commit', '-m', 'nope'])).toContain('Nothing to commit')
  })

  test('clean tree', () => {
    expect(diagnoseReal(repoWithCommits(2), ['commit', '-m', 'nope'])).toContain(
      'Nothing to commit',
    )
  })

  test('a pre-commit hook rejecting — git itself prints nothing', () => {
    const root = repoWithFailingPreCommitHook()
    const { output, code } = fail(root, ['commit', '-m', 'blocked'])
    // The whole output is the hook's; there is no git marker to key on, which
    // is why the diagnosis is inferred from the command and worded as a guess.
    expect(output.trim()).toBe('pre-commit says no')
    const line = diagnose('git commit -m blocked', code, output)
    expect(line).toContain('most likely by a git hook')
  })
})

describe('bad arguments', () => {
  test('unknown revision', () => {
    expect(diagnoseReal(repoWithCommits(2), ['diff', 'nosuchref'])).toContain(
      'revision does not exist',
    )
  })

  test('a --format split at its space names the quoted form', () => {
    // What bash hands git for `git log -5 --format=%h %s`.
    const line = diagnoseReal(repoWithCommits(2), ['log', '-5', '--format=%h', '%s'])
    expect(line).toContain("git read `%s` as a revision")
    expect(line).toContain("`--format='%h %s'`")
    expect(
      diagnoseReal(repoWithCommits(2), ['log', '--pretty=format:%h', '%an', '%s', '-3']),
    ).toContain("`--pretty='format:%h %an %s'`")
  })

  test('the quoted form keeps every word of the split value', () => {
    const root = repoWithCommits(2)
    // git names `%s`; the bare `-` between is part of the format.
    expect(diagnoseReal(root, ['log', '--format=%h', '-', '%s'])).toContain(
      "`--format='%h - %s'`",
    )
    // git names `by`, a word with no placeholder: the `%an` after it counts.
    expect(diagnoseReal(root, ['log', '--format=%h', 'by', '%an'])).toContain(
      "`--format='%h by %an'`",
    )
    // A ref after the placeholders is not swallowed into the format.
    expect(diagnoseReal(root, ['log', '--format=%h', '%an', '%s', 'main'])).toContain(
      "`--format='%h %an %s'`",
    )
  })

  test('the split is named on the flag it happened in', () => {
    const root = repoWithCommits(2)
    expect(
      diagnoseReal(root, ['log', '--format=%h', '--date=format:%Y', '%H']),
    ).toContain("`--date='format:%Y %H'`")
    // A bare `--format` takes its value from the next argument.
    expect(diagnoseReal(root, ['log', '--format', '%h', '%s'])).toContain(
      "`--format='%h %s'`",
    )
  })

  test('a value holding an apostrophe is double-quoted', () => {
    expect(
      diagnose(
        "git log --format=%h's %s",
        128,
        "fatal: ambiguous argument '%s': unknown revision or path not in the working tree.",
      ),
    ).toContain('`--format="%h\'s %s"`')
    expect(
      diagnose(
        'git log --format=%h %s',
        128,
        "fatal: ambiguous argument '%s': unknown revision or path not in the working tree.",
      ),
    ).toContain("`--format='%h %s'`")
  })

  test('no placeholder past the flag, or a value already quoted, stays an unknown revision', () => {
    const root = repoWithCommits(2)
    expect(diagnoseReal(root, ['log', '%s'])).toContain('revision does not exist')
    // A misspelled branch after a format, and a non-format flag before a bad ref.
    expect(diagnoseReal(root, ['log', '--format=%h', 'maain'])).toContain(
      'revision does not exist',
    )
    expect(diagnoseReal(root, ['log', '--since=2.weeks', 'maain'])).toContain(
      'revision does not exist',
    )
    // Another option between the flag and the word git named: not the split.
    expect(diagnoseReal(root, ['log', '--format=%h', '--oneline', '%s'])).toContain(
      'revision does not exist',
    )
    expect(diagnoseReal(root, ['log', '--since=2.weeks', '-3', '%s'])).toContain(
      'revision does not exist',
    )
    expect(
      diagnose(
        "git log --format='%h %s' %an",
        128,
        "fatal: ambiguous argument '%an': unknown revision or path not in the working tree.",
      ),
    ).toContain('revision does not exist')
  })

  test('pathspec matching nothing', () => {
    expect(diagnoseReal(repoWithCommits(2), ['checkout', 'does-not-exist'])).toContain(
      'does-not-exist',
    )
  })

  test('branch delete refused', () => {
    expect(diagnoseReal(repoWithCommits(2), ['branch', '-d', 'main'])).toContain(
      'refused to delete',
    )
  })

  test('unknown subcommand', () => {
    expect(diagnoseReal(repoWithCommits(2), ['frobnicate'])).toContain('not a git subcommand')
  })
})

function runFakeGh(args: string[], rule: FakeGhRule): string {
  const fake = installFakeGh([rule], { fallback: rule })
  try {
    const res = Bun.spawnSync(['gh', ...args], { env: fake.env })
    return `${res.stdout.toString()}${res.stderr.toString()}`
  } finally {
    fake.cleanup()
  }
}

describe('gh', () => {
  test('not authenticated', () => {
    const output = runFakeGh(['pr', 'view', '12'], GH_NOT_AUTHENTICATED)
    expect(output).toContain('gh auth login')
    expect(diagnose('gh pr view 12', 4, output)).toContain('not authenticated')
  })

  test('rate limited', () => {
    const output = runFakeGh(['api', 'repos/x/y'], GH_RATE_LIMITED)
    expect(diagnose('gh api repos/x/y', 1, output)).toContain('rate-limited')
  })

  test('gh missing from PATH', () => {
    // The tool runs through bash, so the real text is the shell's, not Node's.
    const res = Bun.spawnSync(['/bin/bash', '-c', 'gh pr view'], { env: { PATH: '/nonexistent' } })
    const output = `${res.stdout.toString()}${res.stderr.toString()}`
    expect(output).toContain('command not found')
    expect(diagnose('gh pr view', 127, output)).toContain('not installed')
  })

  test('gh missing from PATH, as zsh says it', () => {
    const output = '(eval):1: command not found: gh\n'
    expect(diagnose('gh pr view', 127, output)).toContain('not installed')
    expect(isEnvironmentalFailure('gh pr view', 127, output)).toBe(true)
  })

  test('no pull request for the branch', () => {
    const output = runFakeGh(['pr', 'view'], {
      match: '',
      stderr: 'no pull requests found for branch "feat/x"\n',
      exitCode: 1,
    })
    expect(diagnose('gh pr view', 1, output)).toContain('No pull request matches')
  })

  test('a git diagnosis never leaks into a gh command', () => {
    // `nothing to commit` is a git signature; a gh failure carrying it must not
    // be diagnosed as a commit problem.
    expect(diagnose('gh pr list', 1, 'nothing to commit, working tree clean')).toBeNull()
  })
})

describe('the fold', () => {
  test('the raw output is preserved in full, diagnosis first', () => {
    const repo = conflictingBranches()
    const { output, code } = fail(repo.path, ['merge', repo.feature])
    const folded = diagnoseGitFailure(`git merge ${repo.feature}`, code, output)
    expect(folded.endsWith(output)).toBe(true)
    expect(folded.length).toBeGreaterThan(output.length)
    expect(folded.split('\n')[0]).toContain('Merge conflict')
  })

  test('an unrecognised failure is returned untouched', () => {
    const raw = 'error: something nobody has seen before\n'
    expect(diagnoseGitFailure('git bisect run ./x', 1, raw)).toBe(raw)
  })

  test('a diagnosis with empty output stands alone', () => {
    const folded = diagnoseGitFailure('git commit -m x', 1, '   ')
    expect(folded).toContain('most likely by a git hook')
    expect(folded).not.toContain('\n\n')
  })
})

/**
 * A non-zero exit that IS the reply to a read. The 2026-10-16..19 census saw
 * four `gh pr checks` come back `is_error` for checks that failed or did not
 * exist yet — what the model asked, both times.
 */
describe('read-only answers', () => {
  const RUN = 'https://github.com/o/r/actions/runs/38076085366/job/114283200164'

  test('a failed check names the check and the command that shows its log', () => {
    // `gh pr checks` exits 1 when a check failed; the rows are tab-separated.
    const output = runFakeGh(['pr', 'checks', '4'], {
      match: '',
      stdout: `smoke-and-tests\tfail\t32s\t${RUN}\t\nlint\tpass\t9s\thttps://github.com/o/r/actions/runs/38076085366/job/2\t\n`,
      exitCode: 1,
    })
    const answer = readOnlyAnswer('gh pr checks 4', 1, output)?.text
    expect(answer).toContain('1 check failed: smoke-and-tests')
    expect(answer).toContain('`gh run view 38076085366 --log-failed`')
  })

  test('failed checks in two runs name both runs, once each', () => {
    const output =
      `a\tfail\t1s\t${RUN}\t\n` +
      'b\tfail\t1s\thttps://github.com/o/r/actions/runs/38076085366/job/3\t\n' +
      'c\tfail\t1s\thttps://github.com/o/r/actions/runs/99/job/4\t\n'
    const answer = readOnlyAnswer('gh pr checks 4', 1, output)?.text
    expect(answer).toContain('3 checks failed: a, b, c')
    expect(answer).toContain('`gh run view 38076085366 --log-failed`')
    expect(answer).toContain('`gh run view 99 --log-failed`')
    expect(answer?.match(/38076085366/g)).toHaveLength(1)
  })

  test('a failed check with no run URL still answers', () => {
    const answer = readOnlyAnswer('gh pr checks 4', 1, 'external\tfail\t0\thttps://ci.example.test/x\t\n')?.text
    expect(answer).toContain('1 check failed: external')
    expect(answer).not.toContain('gh run view')
  })

  test('no checks yet is an answer, with the reason', () => {
    const output = runFakeGh(['pr', 'checks', '5'], {
      match: '',
      stderr: "no checks reported on the 'feat/x' branch\n",
      exitCode: 1,
    })
    expect(readOnlyAnswer('gh pr checks 5', 1, output)?.text).toContain('No checks are registered for this branch yet')
  })

  test('no required checks is an answer too', () => {
    expect(readOnlyAnswer('gh pr checks 5 --required', 1, "no required checks reported on the 'feat/x' branch\n")).toEqual({
      text: 'No check is required on this branch.',
      stopsWrites: true,
    })
  })

  test('a failed check whose row a filter left out is still an answer', () => {
    // 2026-12-20..24 census: gh exited 1 over a row the filter dropped, and
    // the rows it kept were all pending.
    for (const [command, output] of [
      ["gh pr checks 4 | grep -v -E 'skipping|lint' | cut -f1,2", 'build\tpending\ndocs\tpending\n'],
      ['gh pr checks 4 | grep -v fail', ''],
    ] as const) {
      expect({ command, answer: readOnlyAnswer(command, 1, output) }).toEqual({
        command,
        answer: { text: expect.stringContaining('A check failed'), stopsWrites: true },
      })
    }
    // gh failing on its own prints a message, not rows, and with no filter no row was left out.
    expect(readOnlyAnswer('gh pr checks 4 | grep -v lint', 1, 'HTTP 502: Bad Gateway\n')).toBeNull()
    expect(readOnlyAnswer('gh pr checks 4', 1, 'build\tpending\n')).toBeNull()
  })

  test('a branch outside any stack is an answer', () => {
    const output =
      '✗ current branch "main" is not part of a stack\n' +
      'Checkout an existing stack using `gh stack checkout` or create a new stack using `gh stack init`\n'
    expect(readOnlyAnswer('gh stack view --short', 2, output)).toEqual({
      text: 'This branch is not part of a stack.',
      stopsWrites: true,
    })
    expect(readOnlyAnswer('gh stack view --short', 2, 'not a git repository\n')).toBeNull()
    expect(readOnlyAnswer('gh stack rebase', 2, output)).toBeNull()
  })

  test('a merge that conflicts is the answer of merge-tree, and a revision it cannot read is not', () => {
    const conflict = '5687b06e\na.txt\n\nAuto-merging a.txt\nCONFLICT (content): Merge conflict in a.txt\n'
    expect(readOnlyAnswer('git merge-tree --write-tree --name-only a b', 1, conflict)).toEqual({
      text: 'They do not merge cleanly: `merge-tree` exits 1 on a conflict.',
      stopsWrites: true,
    })
    expect(readOnlyAnswer('git merge-tree --write-tree a nope', 1, 'merge-tree: nope - not something we can merge\n')).toBeNull()
  })

  test('no upstream is an answer', () => {
    const answer = readOnlyAnswer('git rev-parse --abbrev-ref @{u}', 128, "fatal: no upstream configured for branch 'feat/x'\n")
    expect(answer?.text).toContain('`feat/x` has no upstream')
  })

  test('a checks answer still stops a write behind it; no upstream does not', () => {
    // Neither is an error, but a failed or missing check is no green light for
    // the `gh pr merge` or `git push` the model queued after reading it.
    expect(readOnlyAnswer('gh pr checks 4', 1, `x\tfail\t1s\t${RUN}\t\n`)?.stopsWrites).toBe(true)
    expect(readOnlyAnswer('gh pr checks 4', 1, "no checks reported on the 'feat/x' branch\n")?.stopsWrites).toBe(true)
    expect(readOnlyAnswer('git rev-parse @{u}', 128, "fatal: no upstream configured for branch 'x'\n")?.stopsWrites).toBe(false)
  })

  test('a query that found nothing is an answer, and does not stop a write', () => {
    // 2026-12-01 census, E1: each of these exits 1 with nothing to say.
    const repo = repoWithCommits(2)
    const queries: Array<[string[], string]> = [
      [['grep', '-n', 'NOT-IN-ANY-FILE'], 'No matches found.'],
      [['check-ignore', 'src/app.ts'], 'None of the given paths is ignored.'],
      [['config', '--get', 'census.missing'], 'The key is not set.'],
      [['config', '--get-all', 'census.missing'], 'The key is not set.'],
      [['-C', repo, 'grep', 'NOT-IN-ANY-FILE'], 'No matches found.'],
    ]
    for (const [args, text] of queries) {
      const { output, code } = fail(repo, args)
      expect(code).toBe(1)
      expect(readOnlyAnswer(`git ${args.join(' ')}`, code, output)).toEqual({ text, stopsWrites: false })
    }
  })

  test('a condition that is false is an answer, and its "no" still stops the writes behind it', () => {
    // Until the 2026-12-13..18 census this stayed an error, the only way its
    // "no" could stop the writes; `stopsWrites` does that now.
    const repo = repoWithCommits(2)
    writeRepoFile(repo, 'src/app.ts', 'export const version = 99\n')
    for (const [args, text] of [
      [['merge-base', '--is-ancestor', 'HEAD', 'HEAD~1'], 'No: `HEAD` is not an ancestor of `HEAD~1`.'],
      [['-C', repo, 'merge-base', '--is-ancestor', 'HEAD', 'HEAD~1'], 'No: `HEAD` is not an ancestor of `HEAD~1`.'],
      [['diff', '--quiet'], 'There are differences: `--quiet` exits 1 when the diff is not empty.'],
      [['diff', '--exit-code', '--stat'], 'There are differences: `--exit-code` exits 1 when the diff is not empty.'],
      // Asked explicitly, the condition wins over `--no-index`'s query.
      [['diff', '--no-index', '--quiet', 'src/app.ts', 'README.md'], 'There are differences: `--quiet` exits 1 when the diff is not empty.'],
    ] as const) {
      const { output, code } = fail(repo, [...args])
      expect(code).toBe(1)
      expect(readOnlyAnswer(`git ${args.join(' ')}`, code, output)).toEqual({ text, stopsWrites: true })
    }
    // A flag after `--` is a path, and a diff with no condition flag is no condition.
    expect(readOnlyAnswer('git diff HEAD -- --quiet', 1, '')).toBeNull()
    expect(readOnlyAnswer('git diff a b', 1, '')).toBeNull()
    expect(readOnlyAnswer('git merge-base A B', 1, '')).toBeNull()
    expect(readOnlyAnswer('git log --oneline', 1, '')).toBeNull()
    expect(readOnlyAnswer('git --no-pager', 1, '')).toBeNull()
  })

  test('a query that failed, or exited other than 1, is no answer', () => {
    const repo = repoWithCommits(2)
    // Git exits 1 for an invalid key too, and says so.
    const invalidKey = fail(repo, ['config', '--get', 'nosection'])
    expect(invalidKey.code).toBe(1)
    expect(readOnlyAnswer('git config --get nosection', invalidKey.code, invalidKey.output)).toBeNull()
    const badPattern = fail(repo, ['grep', '-E', 'a('])
    expect(badPattern.code).not.toBe(1)
    expect(readOnlyAnswer("git grep -E 'a('", badPattern.code, badPattern.output)).toBeNull()
    // A config read that is not a `--get` is not a lookup this knows.
    expect(readOnlyAnswer('git config --list', 1, '')).toBeNull()
    expect(readOnlyAnswer('git grep x', 1, 'error: something went wrong\n')).toBeNull()
    expect(readOnlyAnswer('git grep x', 2, '')).toBeNull()
    // `gh grep` is a popular extension, not git's grep.
    expect(readOnlyAnswer('gh grep x', 1, '')).toBeNull()
  })

  test('the same text from another command, or another exit, is no answer', () => {
    const failed = `smoke-and-tests\tfail\t32s\t${RUN}\t\n`
    // Only `pr checks` exits 1 for a failed check; another command's `fail` row is not that.
    expect(readOnlyAnswer('gh run list', 1, failed)).toBeNull()
    expect(readOnlyAnswer('gh pr checks 4', 4, failed)).toBeNull()
    expect(readOnlyAnswer('gh pr checks 4', 1, 'HTTP 502: Bad Gateway\n')).toBeNull()
  })
})

/**
 * The 2026-12-13..18 census (Linux + Mac). The first two groups encode the
 * fixed behavior and fail until it lands; `controls` pins what must not move.
 * Every failure is still git's own, driven through the fixtures.
 */
describe('census 12-18: diagnoses the Git tool had no line for', () => {
  /** `diagnoseReal` without its not-null gate, so a miss names the sentence it lacked. */
  function diagnosisOf(cwd: string, args: string[]): string {
    const { output, code } = fail(cwd, args)
    return diagnose(`git ${args.join(' ')}`, code, output) ?? ''
  }

  describe('`rev-parse --short` handed more than one revision', () => {
    // `--short` and `--verify` resolve ONE revision; given two, git prints
    // only "Needed a single revision". Mac: 16 rows, 5 of them Git errors.
    test('census 12-18: mac `git rev-parse --short HEAD origin/main` names one call per revision, not a bare "Needed a single revision"', () => {
      const line = diagnosisOf(repoWithCommits(2), ['rev-parse', '--short', 'HEAD', 'origin/main'])
      expect(line).toContain('`git rev-parse --short HEAD`')
      expect(line).toContain('`git rev-parse --short origin/main`')
    })

    test('census 12-18: mac `git rev-parse --short HEAD HEAD~1`, both revisions real, gets the same split', () => {
      const line = diagnosisOf(repoWithCommits(2), ['rev-parse', '--short', 'HEAD', 'HEAD~1'])
      expect(line).toContain('`git rev-parse --short HEAD`')
      expect(line).toContain('`git rev-parse --short HEAD~1`')
    })

    test('census 12-18: mac aff50112 `git rev-parse --short=10` with three revisions keeps the width in the split', () => {
      const line = diagnosisOf(repoWithCommits(3), ['rev-parse', '--short=10', 'HEAD', 'HEAD~1', 'HEAD~2'])
      expect(line).toContain('`git rev-parse --short=10 HEAD`')
      expect(line).toContain('`git rev-parse --short=10 HEAD~2`')
    })

    test('each call keeps a `-C` before the subcommand, and `--verify` alone is dropped to resolve them all', () => {
      const root = repoWithCommits(2)
      const line = diagnosisOf(root, ['-C', root, 'rev-parse', '--verify', 'HEAD', 'HEAD~1'])
      expect(line).toContain(`\`git -C ${root} rev-parse --verify HEAD~1\``)
      expect(line).toContain('drop `--verify` to resolve them all in one call')
    })

    test('one revision is a missing ref, and none is no diagnosis', () => {
      expect(diagnosisOf(repoWithCommits(2), ['rev-parse', '--short', 'nosuchref'])).toContain('revision does not exist')
      expect(diagnose('git rev-parse --verify', 128, 'fatal: Needed a single revision\n')).toBeNull()
      expect(diagnose('git show --verify A B', 128, 'fatal: Needed a single revision\n')).toBeNull()
      expect(diagnose('git rev-parse A B', 128, 'fatal: Needed a single revision\n')).toBeNull()
    })
  })

  describe('`bad revision`: the form git uses once a `--` follows', () => {
    test("census 12-18: mac `git log -5 --format=%h %ad %s --date=short -- bootstrap` gets the quoted-format hint, not a bare \"bad revision '%ad'\"", () => {
      const root = repoWithCommits(2)
      const args = ['log', '-5', '--format=%h', '%ad', '%s', '--date=short', '--', 'bootstrap']
      expect(fail(root, args).output).toContain("fatal: bad revision '%ad'")
      expect(diagnosisOf(root, args)).toContain("`--format='%h %ad %s'`")
    })

    test('census 12-18: a misspelled branch before `--` ("bad revision") gets the generic unknown-revision line, not nothing', () => {
      const root = repoWithCommits(2)
      const args = ['log', '-5', '--format=%h', 'maain', '--', 'bootstrap']
      expect(fail(root, args).output).toContain("fatal: bad revision 'maain'")
      expect(diagnosisOf(root, args)).toContain('revision does not exist')
    })
  })

  describe('controls', () => {
    test('ONE revision under `--short`/`--verify` prints the same line and is never told to split', () => {
      const root = repoWithCommits(2)
      for (const args of [
        ['rev-parse', '--short', 'nosuchref'],
        ['rev-parse', '--verify', 'nosuchref'],
      ]) {
        const { output, code } = fail(root, args)
        expect(output).toContain('fatal: Needed a single revision')
        // A split would re-send this very command as its first element.
        const line = diagnose(`git ${args.join(' ')}`, code, output) ?? ''
        expect(line).not.toContain(`\`git ${args.join(' ')}\``)
      }
    })

    test('a misspelled branch next to a format keeps the generic line, in both wordings', () => {
      const root = repoWithCommits(2)
      expect(diagnoseReal(root, ['log', '--format=%h', 'maain'])).toContain('revision does not exist')
      expect(diagnosisOf(root, ['log', '-5', '--format=%h', 'maain', '--', 'bootstrap'])).not.toContain('unquoted space')
    })

    test('the ambiguous-argument split keeps its hint (the second command of the same 12-18 batch)', () => {
      const line = diagnoseReal(repoWithCommits(2), ['log', '-S', 'x', '--format=%h', '%ad', '%s', '--date=short'])
      expect(line).toContain("`--format='%h %ad %s'`")
    })
  })
})

/**
 * Plan §2 c′: `readOnlyAnswer` is where the meaning of a git/gh exit lives,
 * for the Git tool and, through it, for Bash. A CONDITION's "no" becomes an
 * answer that still stops the writes queued behind it — the `gh pr checks`
 * mechanism — and `diff --no-index` is a query like `diff`.
 */
describe('census 12-18: a git condition is an answer that still stops writes', () => {
  /** A repo with `a.txt` and `b.txt` untracked, different, side by side. */
  function twoFiles(): string {
    const root = repoWithCommits(2)
    writeRepoFile(root, 'a.txt', 'a\n')
    writeRepoFile(root, 'b.txt', 'b\n')
    return root
  }

  /** Any answer: the wording is the fix's to choose, the `stopsWrites` is not. */
  const answering = (stopsWrites: boolean) => ({ text: expect.stringMatching(NON_BLANK_RE), stopsWrites })

  test('census 12-18: `git merge-base --is-ancestor A B` exit 1 is the answer "no" that stops writes, not an error', () => {
    const repo = repoWithCommits(2)
    const args = ['merge-base', '--is-ancestor', 'HEAD', 'HEAD~1']
    const { output, code } = fail(repo, args)
    expect(code).toBe(1)
    expect(readOnlyAnswer(`git ${args.join(' ')}`, code, output)).toEqual(answering(true))
  })

  test('census 12-18: `git diff --quiet` / `--exit-code` exit 1 is the answer "there are changes" that stops writes, not an error', () => {
    const repo = repoWithCommits(2)
    writeRepoFile(repo, 'src/app.ts', 'export const version = 99\n')
    for (const args of [
      ['diff', '--quiet'],
      ['diff', '--exit-code', '--stat'],
    ]) {
      const { output, code } = fail(repo, args)
      expect(code).toBe(1)
      expect({ args, answer: readOnlyAnswer(`git ${args.join(' ')}`, code, output) }).toEqual({
        args,
        answer: answering(true),
      })
    }
  })

  test('census 12-18: `git diff --no-index a b` exit 1 is the query answer "they differ", not an error, and stops no write', () => {
    const root = twoFiles()
    const { output, code } = fail(root, ['diff', '--no-index', 'a.txt', 'b.txt'])
    expect(code).toBe(1)
    expect(output).toContain('+b')
    expect(readOnlyAnswer('git diff --no-index a.txt b.txt', code, output)).toEqual(answering(false))
  })

  describe('controls', () => {
    test('a condition or a --no-index diff that FAILED, with `error:`/`fatal:`, stays an error', () => {
      const root = twoFiles()
      for (const args of [
        // exit 1 with git's own error line: a missing file is no "differ"
        ['diff', '--no-index', 'a.txt', 'missing.txt'],
        ['diff', '--exit-code', '--no-index', 'a.txt', 'missing.txt'],
        // exit 128: the revision is not there, so there is no "no" to report
        ['merge-base', '--is-ancestor', 'HEAD', 'nosuchref'],
        ['diff', '--quiet', 'nosuchref'],
      ]) {
        const { output, code } = fail(root, args)
        expect({ args, answer: readOnlyAnswer(`git ${args.join(' ')}`, code, output) }).toEqual({ args, answer: null })
      }
    })

    test('the answers that exist keep their text and their stopsWrites', () => {
      const repo = repoWithCommits(2)
      for (const [args, text] of [
        [['grep', '-n', 'NOT-IN-ANY-FILE'], 'No matches found.'],
        [['check-ignore', 'src/app.ts'], 'None of the given paths is ignored.'],
        [['config', '--get', 'census.missing'], 'The key is not set.'],
      ] as const) {
        const { output, code } = fail(repo, [...args])
        expect(readOnlyAnswer(`git ${args.join(' ')}`, code, output)).toEqual({ text, stopsWrites: false })
      }
      expect(
        readOnlyAnswer('git rev-parse --abbrev-ref @{u}', 128, "fatal: no upstream configured for branch 'feat/x'\n"),
      ).toEqual({ text: expect.stringContaining('`feat/x` has no upstream'), stopsWrites: false })
      expect(readOnlyAnswer('gh pr checks 4', 1, 'lint\tfail\t1s\thttps://ci.example.test/x\t\n')).toEqual({
        text: expect.stringContaining('1 check failed: lint'),
        stopsWrites: true,
      })
    })
  })
})

/**
 * Plan §7: with git at 0, a pipeline's non-zero exit is its last filter's, and
 * only a last `grep`/`rg` that matched no line (exit 1) is an answer.
 */
describe('filterNoMatchAnswer', () => {
  const NO_MATCH = { text: 'No line matched the filter.', stopsWrites: false }

  test('a last grep or rg exiting 1 matched no line: that is the answer', () => {
    expect(filterNoMatchAnswer('git log | grep x', 1)).toEqual(NO_MATCH)
    expect(filterNoMatchAnswer('git log | head -3 | rg x', 1)).toEqual(NO_MATCH)
  })

  test('a grep that failed (exit 2), or one in front of another filter, is no answer', () => {
    expect(filterNoMatchAnswer('git log | grep x', 2)).toBeNull()
    expect(filterNoMatchAnswer('git log | grep x | cut -c1-5', 1)).toBeNull()
    expect(filterNoMatchAnswer('git log | wc -l', 1)).toBeNull()
  })
})
