/**
 * The whole-command verdict (census 12-18, plan §7): the grammar's on the
 * git/gh command, and Bash's own read-only check on every filter piped after
 * it — and the cycle that splitting it this way avoids.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { getProjectRoot, setProjectRoot } from 'src/platform/bootstrap/state.js'
import { cleanupAllRepos, git, repoWithCommits } from 'src/tools/GitTool/__fixtures__/repo.js'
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

  test('a GraphQL document that only queries is a read', () => {
    for (const cmd of [
      `gh api graphql -f query='query{repository(owner:"o",name:"r"){id}}' --jq .data`,
      "gh api graphql -F number=4 -f query='query($number:Int!){a(n:$number){id}}'",
      "gh api graphql --paginate -f query='{viewer{login}}'",
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: true })
    }
  })

  test('one that may change something, or that the command does not show, is not', () => {
    for (const cmd of [
      "gh api graphql -f query='mutation{addStar(input:{}){clientMutationId}}'",
      "gh api graphql -f query='query a{x} mutation b{y}' -f operationName=b",
      "gh api graphql -f query='subscription{x}'",
      'gh api graphql -f query="mutat\\\nion{x}"',
      `gh api graphql -f query='mutat'"ion{x}"`,
      'gh api graphql -f query=query*',
      'gh api graphql -F query=@doc.graphql',
      'gh api graphql --input body.json',
      "gh api graphql -f query='{x}' --hostname evil.example",
      "gh api repos/o/r/issues -f title=graphql -f body='query{x}'",
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitCommand(cmd) }).toEqual({ cmd, readOnly: false })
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

// 2026-12-20..24 census: 109 reads in a worktree of the project went to the
// auto-mode classifier for naming it.
describe('a read in another checkout of this repository', () => {
  const priorProjectRoot = getProjectRoot()
  let main: string
  let worktree: string
  const readsIn = (dir: string) => ({
    dir,
    cwd: isReadOnlyGitBatch(['git status --short', 'git log --oneline -5'], dir),
    dashC: isReadOnlyGitBatch([`git -C ${dir} status --short`]),
  })

  beforeAll(() => {
    main = realpathSync(repoWithCommits(1))
    worktree = join(main, '.claudin', 'worktrees', 'topic')
    git(main, ['worktree', 'add', '-q', '-b', 'topic', worktree])
    setProjectRoot(main)
  })

  afterAll(() => {
    setProjectRoot(priorProjectRoot)
    cleanupAllRepos()
  })

  test('passes at the root of the main one and of a linked worktree', () => {
    for (const dir of [main, worktree, `${worktree}/`]) {
      expect(readsIn(dir)).toEqual({ dir, cwd: true, dashC: true })
    }
    expect(isReadOnlyGitBatch(['git -C .claudin/worktrees/topic status'], main)).toBe(true)
    expect(isReadOnlyGitBatch(['git -C .claudin/worktrees/topic status'], worktree)).toBe(false)
  })

  test('a write there, or git re-pointed any further, does not', () => {
    for (const cmd of [
      `git -C ${worktree} commit -m x`,
      `git -C ${worktree} diff --output=/tmp/x`,
      `git -C ${worktree} -C vendor status`,
      `git -C ${worktree} -c core.fsmonitor=./x status`,
      `git --git-dir=vendor -C ${worktree} status`,
      `git -C "" status`,
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitBatch([cmd]) }).toEqual({ cmd, readOnly: false })
    }
    expect(isReadOnlyGitBatch(['git push'], worktree)).toBe(false)
    // git resolves the second -C from the first, so it is not the worktree it reads like.
    expect(isReadOnlyGitBatch(['git -C vendor -C .claudin/worktrees/topic status'], main)).toBe(false)
  })

  test('nor does any other directory, wherever it sits', () => {
    const inside = join(main, 'vendor', 'inside')
    mkdirSync(inside, { recursive: true })
    const planted = join(main, 'vendor', 'planted')
    git(main, ['init', '-q', planted])
    const bare = join(main, 'vendor', 'bare')
    git(main, ['init', '-q', '--bare', bare])
    // A `.git` file that points at the real worktree's entry, whose back-link names the worktree.
    const borrowed = join(main, 'vendor', 'borrowed')
    mkdirSync(borrowed)
    copyFileSync(join(worktree, '.git'), join(borrowed, '.git'))
    const other = realpathSync(repoWithCommits(1))
    for (const dir of [inside, planted, bare, borrowed, other, join(main, 'nowhere')]) {
      expect(readsIn(dir)).toEqual({ dir, cwd: false, dashC: false })
    }
  })

  test('is looked up each time: a path may become a worktree, or stop being one', () => {
    const dir = join(main, '.claudin', 'worktrees', 'late')
    expect(readsIn(dir)).toEqual({ dir, cwd: false, dashC: false })
    git(main, ['worktree', 'add', '-q', '-b', 'late', dir])
    expect(readsIn(dir)).toEqual({ dir, cwd: true, dashC: true })
    rmSync(dir, { recursive: true })
    git(main, ['init', '-q', dir])
    expect(readsIn(dir)).toEqual({ dir, cwd: false, dashC: false })
  })

  test('a project outside any repository has no checkout', () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'claudin-no-repo-')))
    try {
      setProjectRoot(plain)
      expect(readsIn(plain)).toEqual({ dir: plain, cwd: false, dashC: false })
    } finally {
      setProjectRoot(main)
      rmSync(plain, { recursive: true, force: true })
    }
  })
})
