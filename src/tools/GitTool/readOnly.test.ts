/**
 * The whole-command verdict (census 12-18, plan §7): the grammar's on the
 * git/gh command, and Bash's own read-only check on every filter piped after
 * it — and the cycle that splitting it this way avoids.
 */
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { parseGitCommand } from 'src/tools/GitTool/grammar.js'
import { filterRefusal, isReadOnlyGitBatch, isReadOnlyGitCommand } from 'src/tools/GitTool/readOnly.js'

function refusalOf(command: string): string | null {
  const parsed = parseGitCommand(command)
  if (!parsed.ok) throw new Error(`the grammar refused \`${command}\`: ${parsed.reason}`)
  return filterRefusal(parsed)
}

/**
 * Filters whose verb and flags only read, but that Bash's safety check
 * (`bashCommandIsSafe`) refuses before its read-only list is asked: a
 * process's environment, and a non-breaking space bash does not split on.
 */
const UNSAFE_READ_FILTERS: readonly string[] = [
  'git log | cat /proc/self/environ',
  'git log | grep x /proc/1/environ',
  'git log | sed -n 1p\u00a0x',
]

describe('isReadOnlyGitCommand', () => {
  test('a read piped into filters Bash calls reads is a read', () => {
    for (const cmd of [
      'git log --oneline | grep fix',
      'git show HEAD:a.ts | sed -n 1,40p',
      'git log --format=%s | cut -c1-80 | sort | uniq -c | head -5',
      "gh pr view 1 --json files | jq '.files[] | .path'",
      'git log 2>&1 | tr a-z A-Z | nl | column -t | wc -l',
      'git show HEAD:a.ts | cat -n | rg x | tail -3',
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: true })
    }
  })

  test('a write in front stays a write, whatever the filter', () => {
    expect(isReadOnlyGitCommand('git push | grep rejected')).toBe(false)
    expect(isReadOnlyGitCommand('git commit -m x | tail -1')).toBe(false)
  })

  test('a filter Bash does not call a read makes the whole command mutating', () => {
    for (const cmd of [
      "git log | sed -i 's/a/b/' notes.txt",
      "git log | sed 's/a/b/w out.txt'",
      'git log | sort -o out.txt',
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: false })
    }
  })

  test("a filter Bash's safety check refuses is no read, though its verb only reads", () => {
    for (const cmd of UNSAFE_READ_FILTERS) {
      // The grammar accepts each one: the verdict below is Bash's, not the grammar's.
      expect({ cmd, parsed: parseGitCommand(cmd).ok }).toEqual({ cmd, parsed: true })
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: false })
      expect({ cmd, refusal: refusalOf(cmd) }).toEqual({ cmd, refusal: expect.stringContaining("Bash's read-only check") })
    }
  })

  test('a reading subcommand told to write a file or run a program is no read', () => {
    for (const cmd of [
      'git diff --output=out.txt HEAD',
      'git log -p --output out.txt',
      'git show --outp=out.txt HEAD',
      'git stash show -p --output=out.txt',
      'git reflog show --output=out.txt',
      'git grep -O./run.sh foo',
      'git grep -nO./run.sh foo',
      'git grep --open-files-in-pager=./run.sh foo',
      'git grep --open=./run.sh foo',
      'git ls-remote --upload-pack=./run.sh origin',
      'git ls-remote --up=./run.sh origin',
      'git ls-remote --exec=./run.sh origin',
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: false })
    }
  })

  test('a write flag counts with its value attached, bundled or abbreviated', () => {
    for (const cmd of [
      'gh api repos/o/r/issues -ftitle=x',
      'gh api repos/o/r/issues -Fbody=x',
      'gh api -iftitle=x repos/o/r/issues',
      'gh api -iXDELETE repos/o/r/issues/1',
      'gh api -iX DELETE repos/o/r/issues/1',
      'git branch -uorigin/main',
      'git branch --set-up=origin/main',
      'git branch --unset-up',
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: false })
    }
  })

  // The verdict is about the arguments git gets, and bash still edits these on the way.
  test('an argument bash would write itself is not vouched for', () => {
    for (const cmd of [
      'git diff --\\\noutput=/tmp/x HEAD',
      'git diff "--\\\noutput=/tmp/x" HEAD',
      'git diff {--output=/tmp/x,HEAD}',
      'git diff --outpu{t=/tmp/x,t-indicator-new=+} HEAD',
      'git diff {-..-}-output=/tmp/x HEAD',
      'git diff {a,--output=/tmp/x{}}',
      'git diff * HEAD',
      "git diff '-'* HEAD",
      'git diff --outpu* HEAD',
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: false })
    }
  })

  test('a glob or a brace that cannot become a flag stays a read', () => {
    for (const cmd of [
      'git log \\\n  --oneline -5',
      'git log --oneline -- *.md',
      'git diff main -- {a,b}.ts',
      'git diff main src/{a,b}.ts',
      'git diff HEAD@{1}..HEAD@{0} --stat',
      'git log @{u}..HEAD --grep=fix*',
      "git log --format='{%h,*}'",
      'gh api repos/{owner}/{repo}/pulls',
      'gh api repos/o/r/issues?state=open',
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: true })
    }
  })

  test('a read sent to an address in the command is no read', () => {
    for (const cmd of [
      'git ls-remote https://example.com/some-text',
      'git ls-remote git@example.com:some/text',
      'git remote show https://example.com/some-text',
      'gh api https://example.com/some-text',
      'gh api --hostname example.com some/text',
      'gh api --hostname=example.com some/text',
      'gh pr view https://example.com/o/r/pull/1',
      'gh pr view https://github.com:x@example.com/o/r/pull/1',
      'gh pr list -R example.com/o/r',
      'gh pr list --repo=example.com/o/r',
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: false })
    }
  })

  test('the options and arguments that only look like those stay reads', () => {
    for (const cmd of [
      'git merge-tree --write-tree --name-only a b',
      'git diff --output-indicator-new=+ HEAD',
      'git ls-files -o --exclude-standard',
      'git grep -n -o -e foo --extended-regexp',
      'git diff -Oorder.txt HEAD',
      'git branch -avv',
      'git branch --contains HEAD --format=%(refname)',
      'gh api -i repos/o/r',
      'gh api -XGET repos/o/r/issues',
      'gh api -iX GET repos/o/r/issues',
      'git log --oneline --since=2026-12-20T10:00',
      'git show HEAD:src/a.ts',
      'git ls-remote origin refs/heads/main',
      'git remote show origin',
      "gh api repos/o/r/pulls/1/comments --jq '.[].html_url'",
      'gh api https://api.github.com/repos/o/r',
      'gh pr view https://github.com/o/r/pull/1',
      'gh pr list -R o/r',
      'gh pr list -R github.com/o/r',
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: true })
    }
  })

  test('a batch is read-only only when every element is', () => {
    expect(isReadOnlyGitBatch(['git status', 'git log | grep x'])).toBe(true)
    expect(isReadOnlyGitBatch(['git status', 'git log | sort -o f'])).toBe(false)
    expect(isReadOnlyGitBatch([])).toBe(false)
  })
})

describe('filterRefusal', () => {
  test('is null when every filter only reads, and for a command with none', () => {
    expect(refusalOf('git diff --stat | wc -l')).toBeNull()
    expect(refusalOf('git status')).toBeNull()
    // A write in front is not the filter's business: it asks like any write.
    expect(refusalOf('git push 2>&1 | tail -3')).toBeNull()
  })

  test('names the filter and sends the pipeline to Bash', () => {
    const reason = refusalOf("git log | sed -i 's/a/b/' notes.txt")
    expect(reason).toContain("pipes into `sed -i 's/a/b/' notes.txt`")
    expect(reason).toContain("Bash's read-only check")
    expect(reason).toContain('Use Bash for that pipeline.')
  })
})

/**
 * The Bash tool reads the grammar (BashTool/redirectLanes.ts → GitTool/
 * redirect.ts, and BashTool/commandSemantics.ts), so the grammar must not
 * read Bash: the filter verdict lives here, in readOnly.ts, for that reason.
 * Each entry is loaded first in a fresh `bun` — one process shares one module
 * graph, so only a clean one shows the load order a cycle breaks — and asked
 * to do its job.
 */
describe('no import cycle through the grammar', () => {
  const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')

  function load(entry: string, use: string): { result: unknown; bashResolves: string[] } {
    const probe = `
import { plugin } from 'bun'
const bashResolves = []
plugin({
  name: 'record-bash-resolves',
  setup(build) {
    build.onResolve({ filter: /.*/ }, args => {
      if (/BashTool\\//.test(args.path) || /\\/BashTool\\//.test(args.importer)) bashResolves.push(args.path)
      return null
    })
  },
})
const mod = await import(${JSON.stringify(resolve(REPO_ROOT, entry))})
const result = ${use}
process.stdout.write(JSON.stringify({ result, bashResolves }))
`
    const run = spawnSync('bun', ['--preload', './src/stubs/test-preload.ts', '-e', probe], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test', NODE_NO_WARNINGS: '1' },
      timeout: 60_000,
    })
    if (run.status !== 0) {
      throw new Error(`loading ${entry} failed (exit ${run.status})\nstdout: ${run.stdout}\nstderr: ${run.stderr}`)
    }
    return JSON.parse(run.stdout.trim())
  }

  test('the grammar loads alone and reaches nothing in BashTool', () => {
    const { result, bashResolves } = load(
      'src/tools/GitTool/grammar.ts',
      "mod.parseGitCommand('git log | grep x').ok",
    )
    expect(result).toBe(true)
    expect(bashResolves).toEqual([])
  }, 60_000)

  test("Bash's redirect lanes load first and still hand a git read to the grammar", () => {
    const { result } = load(
      'src/tools/BashTool/redirectLanes.ts',
      "mod.pickBashRedirect({ command: 'git diff' }, name => name === 'Git', '/', 'advise')?.suggests ?? null",
    )
    expect(result).toBe('Git')
  }, 60_000)
})
