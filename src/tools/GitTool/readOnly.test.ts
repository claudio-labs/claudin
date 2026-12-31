/**
 * The whole-command verdict (census 12-18, plan §7): the shell tools' lists on
 * the git/gh command, and Bash's own read-only check on every filter piped
 * after it — and the cycle that splitting it this way avoids.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { getProjectRoot, setProjectRoot } from 'src/platform/bootstrap/state.js'
import { cleanupAllRepos, git, repoWithCommits } from 'src/tools/GitTool/__fixtures__/repo.js'
import { parseGitCommand } from 'src/tools/GitTool/grammar.js'
import { filterRefusal, isReadOnlyGitBatch, isReadOnlyGitCommand, looksReadOnly } from 'src/tools/GitTool/readOnly.js'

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

  const verdictOf = (cmd: string) => ({ cmd, readOnly: isReadOnlyGitCommand(cmd) })

  test('what a session reads is a read', () => {
    for (const cmd of [
      'git show HEAD:a.ts',
      'git log --oneline -i --grep=fix --not main',
      'git rev-list --left-right --count main...HEAD',
      'git rev-parse --verify --quiet topic',
      'git ls-tree -r --name-only HEAD src',
      'git check-ignore -v a.ts',
      'git cherry -v main topic',
      'git range-diff a..b c..d',
      'git merge-tree --write-tree --name-only a b',
      'git show --remerge-diff --stat HEAD',
      'git stash list -p',
      'git config --get-all user.name',
      'git remote get-url origin',
      'gh stack view --short',
      'gh run watch 1 --exit-status',
      'gh pr checks 1 --repo o/r',
      // The slashes of a jq expression name no repository.
      `gh pr view 1 --repo o/r --json title --jq '.a // .b | "\\(.x)/y/z"'`,
      "gh api --paginate repos/{owner}/{repo}/pulls --jq '.[].number'",
      "gh api 'repos/o/r/issues?state=open'",
    ]) {
      expect(verdictOf(cmd)).toEqual({ cmd, readOnly: true })
    }
  })

  // The grammar goes by the subcommand. This has to go by every flag, in every spelling.
  test('a reading subcommand told to do more is not', () => {
    for (const cmd of [
      // write a file
      'git diff --output=/tmp/x HEAD',
      'git diff --outp=/tmp/x HEAD',
      'git log -p --output /tmp/x',
      'git range-diff --output=/tmp/x a..b c..d',
      // run a program
      'git grep -O./run.sh foo',
      'git grep -n5O./run.sh foo',
      'git grep --open-files-in-pager=./run.sh foo',
      'git ls-remote --upload-pack=./run.sh .',
      "git bisect view git -c alias.x='!./run.sh' x",
      'gh search repos x --web',
      // write a key, a branch or a tag, behind an option that takes a value
      'git config --comment -l a.b c',
      'git config --get-all --add a.b c',
      'git config set a.b -l',
      'git branch --format --list evil',
      'git branch -uorigin/main',
      'git tag --color evil',
      // change something on GitHub
      'gh api repos/o/r/issues -ftitle=x',
      'gh api repos/o/r/issues -f title=x',
      'gh api -q graphql repos/o/r/issues -f title=x',
      'gh api -iX DELETE repos/o/r/issues/1',
      'gh pr merge 1',
      // print a secret
      'gh auth status -t',
      'gh auth status -t x',
      "gh pr view 1 --json title -q 'env.GH_TOKEN'",
      "gh api repos/o/r --jq='$ENV.GH_TOKEN'",
    ]) {
      expect(verdictOf(cmd)).toEqual({ cmd, readOnly: false })
    }
  })

  test('nor is one that names another host', () => {
    for (const cmd of [
      'git ls-remote https://evil.example/x',
      'git ls-remote git@evil.example:o/r',
      'gh pr view https://evil.example/o/r/pull/1',
      'gh pr list -R evil/o/r',
      'gh pr list -R=https://evil.example/o/r',
      'gh repo view git@evil.example:o/r',
      'gh pr view --json title -q .title evil.example/o/r',
      'gh api https://evil.example/x',
      'gh api -q .x https://evil.example/x',
      'gh api repos/o/r --hostname evil.example',
    ]) {
      expect(verdictOf(cmd)).toEqual({ cmd, readOnly: false })
    }
  })

  test('nor one bash would still change', () => {
    for (const cmd of [
      'git diff --\\\noutput=/tmp/x HEAD',
      // One word to bash, two to the validators: a closing quote, then the line goes on.
      "gh pr list -R 'evil/o'\\\n/r",
      'git log --oneline \\\r-- a.ts',
      'git log --oneline\r-- a.ts',
      'git diff {--output=/tmp/x,HEAD}',
      'git grep -e -- {-O./run.sh,-e,foo}',
      'git branch evil\u00a0--list',
      'gh pr view {1,evil/o/r}',
      'gh api repos/o/r/*',
    ]) {
      expect(verdictOf(cmd)).toEqual({ cmd, readOnly: false })
    }
  })

  test('a GraphQL document that only queries is a read', () => {
    for (const cmd of [
      `gh api graphql -f query='query{repository(owner:"o",name:"r"){id}}' --jq .data`,
      "gh api graphql -F number=4 -f query='query($number:Int!){a(n:$number){id}}'",
      "gh api graphql --paginate -f query='{viewer{login}}'",
    ]) {
      expect(verdictOf(cmd)).toEqual({ cmd, readOnly: true })
    }
  })

  test('one that may change something, or that the command does not show, is not', () => {
    for (const cmd of [
      "gh api graphql -f query='mutation{addStar(input:{}){clientMutationId}}'",
      "gh api graphql -f query='query a{x} mutation b{y}' -f operationName=b",
      "gh api graphql -f query='subscription{x}'",
      `gh api graphql -f query='mutat'"ion{x}"`,
      'gh api graphql -f query=query*',
      'gh api graphql -F query=@doc.graphql',
      "gh api graphql -F body=@notes.txt -f query='query($body:String!){a(b:$body){id}}'",
      // gh puts the branch's name there after this looked, and a clone names its branches.
      "gh api graphql -F query='{branch}{x}'",
      "gh api graphql --field=query=':branch{x}'",
      "gh api graphql -f query='{x}' -F query='{branch}{x}'",
      'gh api graphql --input body.json',
    ]) {
      expect(verdictOf(cmd)).toEqual({ cmd, readOnly: false })
    }
  })

  test('how a failure is taken goes by the grammar, not by the permission', () => {
    for (const cmd of ['git -C /elsewhere grep x', 'git grep x *.ts', 'git whatchanged -2']) {
      expect({ cmd, looks: looksReadOnly(cmd), runsUnasked: isReadOnlyGitCommand(cmd) }).toEqual({
        cmd,
        looks: true,
        runsUnasked: false,
      })
    }
    for (const cmd of ['git push', 'git -C /elsewhere commit -m x', 'git log | sort -o f']) {
      expect({ cmd, looks: looksReadOnly(cmd) }).toEqual({ cmd, looks: false })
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

  test('census 12-31: a `$` that ends a pattern is no variable', () => {
    expect(refusalOf("git ls-files | grep '\\.sql$'")).toBeNull()
    expect(refusalOf("git ls-files | grep -E '^(a|b$)' | head -3")).toBeNull()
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
      `git -C ${worktree} --git-dir=vendor status`,
    ]) {
      expect({ cmd, readOnly: isReadOnlyGitBatch([cmd]) }).toEqual({ cmd, readOnly: false })
    }
    expect(isReadOnlyGitBatch(['git push'], worktree)).toBe(false)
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
    // git goes through the link before the `..`: this one is `vendor/bare`, not the project.
    symlinkSync(join(bare, 'objects'), join(main, 'link'))
    for (const dir of [inside, planted, bare, borrowed, other, join(main, 'nowhere'), `${main}/link/..`]) {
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
