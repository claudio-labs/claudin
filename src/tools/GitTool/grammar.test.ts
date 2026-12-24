import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import {
  acceptsGitCommand,
  ghCommandPair,
  inPlaceGitSubcommandOf,
  isWatchGitCommand,
  parseGitCommand,
} from 'src/tools/GitTool/grammar.js'
import { isReadOnlyGitBatch, isReadOnlyGitCommand } from 'src/tools/GitTool/readOnly.js'

describe('inPlaceGitSubcommandOf', () => {
  test('names the subcommand past valueless globals', () => {
    expect(inPlaceGitSubcommandOf('git pull --rebase')).toBe('pull')
    expect(inPlaceGitSubcommandOf('git --no-pager switch main')).toBe('switch')
  })

  test('is null for a command pointed at another repository, and for gh', () => {
    expect(inPlaceGitSubcommandOf('git -C ../other checkout main')).toBeNull()
    expect(inPlaceGitSubcommandOf('git --git-dir=/x/.git pull')).toBeNull()
    expect(inPlaceGitSubcommandOf('gh pr checks')).toBeNull()
  })
})

describe('accept / refuse', () => {
  test('accepts a plain git or gh command', () => {
    expect(acceptsGitCommand('git status')).toBe(true)
    expect(acceptsGitCommand('gh pr view 12')).toBe(true)
  })

  test('accepts quoted arguments — otherwise `git commit -m` is unreachable', () => {
    // The shared hasShellComposition() treats quotes as composition, which is
    // right for a redirect and fatal here.
    expect(acceptsGitCommand('git commit -m "fix: thing"')).toBe(true)
    expect(acceptsGitCommand("git commit -m 'fix: thing'")).toBe(true)
  })

  test('refuses shell operators and names the list as the alternative', () => {
    for (const cmd of [
      'git add -A && git commit -m x',
      'git diff || git status',
      'git status; git diff',
      'git log > out.txt',
    ]) {
      const parsed = parseGitCommand(cmd)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.reason).toContain('shell operator')
    }
  })

  describe('a trailing head/tail trim', () => {
    // 13 refusals in the 2026-09-14..20 corpus: the Bash → Git redirect
    // strips the trim before suggesting the command, the model sends it with
    // the trim anyway, and the tool refused the very pipe it had been sent.
    test('is accepted, classified on the core, and runs as sent', () => {
      for (const [cmd, core] of [
        ['git log --oneline main..HEAD | head -8', 'git log --oneline main..HEAD'],
        ['git diff main...HEAD --stat | tail -5', 'git diff main...HEAD --stat'],
        ['gh run view 35182561024 --log-failed 2>&1 | tail -n 120', 'gh run view 35182561024 --log-failed'],
        ['git ls-files .claudin/memory/team | head -5', 'git ls-files .claudin/memory/team'],
      ] as const) {
        const parsed = parseGitCommand(cmd)
        expect(parsed.ok).toBe(true)
        if (parsed.ok) {
          expect(parsed.command).toBe(cmd)
          expect(parsed.core).toBe(core)
          expect(parsed.readOnly).toBe(true)
        }
      }
      expect(isReadOnlyGitBatch(['git status', 'git log --oneline | head -3'])).toBe(true)
    })

    test('does not turn a mutating command read-only', () => {
      expect(isReadOnlyGitCommand('git push origin main 2>&1 | tail -3')).toBe(false)
    })

    // Census 12-18: a filter past head/tail is accepted too (the block at the
    // end of this file), but its output is no longer the shape the renderers
    // parse, so it is marked `raw` and comes back as printed.
    test('a filter other than head/tail is accepted and marked raw', () => {
      for (const [cmd, filters] of [
        ['git diff | grep -c "^+"', ['grep -c "^+"']],
        ['git log | head -5 | grep fix', ['head -5', 'grep fix']],
        ['git show HEAD:a.ts | cat', ['cat']],
      ] as const) {
        const parsed = parseGitCommand(cmd)
        expect(parsed.ok && { filters: parsed.filters, raw: parsed.raw }).toEqual({ filters, raw: true })
      }
      for (const cmd of ['git log | head -5', 'git log | head -5 | tail -2', 'git push 2>&1']) {
        const parsed = parseGitCommand(cmd)
        expect({ cmd, raw: parsed.ok && parsed.raw }).toEqual({ cmd, raw: false })
      }
    })

    test('a tail that carries more than a trim is still a shell hazard', () => {
      for (const cmd of [
        'git log --oneline | head -5; rm -rf x',
        'git log --oneline | head -5 > out.txt',
        'git log --oneline | head -5 && git push',
      ]) {
        const parsed = parseGitCommand(cmd)
        expect(parsed.ok).toBe(false)
        if (!parsed.ok) expect(parsed.reason).toContain('shell operator')
      }
    })

    test('a pipe inside a quoted message is not a trim', () => {
      const parsed = parseGitCommand('git commit -m "docs: see | head -5 for the shape"')
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(parsed.core).toBe(parsed.command)
        expect(parsed.args).toEqual(['commit', '-m', 'docs: see | head -5 for the shape'])
      }
    })
  })

  test('refuses an unquoted newline, which shell-quote does not see as an operator', () => {
    // parse('git status\nrm -rf /') yields tokens with no `op` entry at all,
    // so this can only be caught by the scan, never by the tokenizer.
    const parsed = parseGitCommand('git status\nrm -rf /')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toContain('newline')
  })

  test('accepts a multi-line quoted message — the commit body case', () => {
    const command = 'git commit -m "feat: the subject\n\nThe body, on its own line."'
    const parsed = parseGitCommand(command)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      // ONE token, newlines intact: what reaches git is what was written.
      expect(parsed.args).toEqual([
        'commit',
        '-m',
        'feat: the subject\n\nThe body, on its own line.',
      ])
    }
  })

  test('accepts operators that are literal because they are quoted', () => {
    for (const cmd of [
      'git commit -m "fix: a; b"',
      'git commit -m "fix: a | b"',
      'git commit -m "fix" --author="A Name <a@b.co>"',
      "git commit -m 'fix: a; b'",
    ]) {
      expect(acceptsGitCommand(cmd)).toBe(true)
    }
  })

  test('accepts prose punctuation inside a quoted message', () => {
    // Nothing here is ambiguous: bash builds exactly one argument out of each
    // message, and the fidelity test below pins that. These were refused only
    // because the Bash permission path's balance heuristic counted quotes and
    // brackets in the message TEXT, so an English apostrophe was enough to
    // send a commit to Bash.
    for (const cmd of [
      `git commit -m "fix: it's fine"`,
      `git commit -m "fix: guard renderBody( against an empty outline"`,
      `git commit -m "fix: drop the stray ] the parser left behind"`,
      `git commit -m "fix: suppress the \\"Generated with Claude Code\\" footer"`,
      `gh pr create --title t --body "Each arm's own spread dwarfs the delta."`,
    ]) {
      const parsed = parseGitCommand(cmd)
      expect(parsed.ok ? '' : `${cmd} → ${parsed.ok ? '' : parsed.reason}`).toBe('')
    }
  })

  test('the resolved tokens are the argv bash itself would build', () => {
    // The classification below only means something if these tokens are the
    // words git receives. Ask bash instead of trusting shell-quote: swap the
    // binary for a printf that dumps its argv NUL-separated.
    for (const command of [
      `git commit -m "fix: it's fine"`,
      `git commit -m "feat: subject\n\nBody with a ; and a | in it."`,
      `git commit -m "fix: suppress the \\"Generated with Claude Code\\" footer"`,
      `git commit -m 'costs $50 and runs \`date\`'`,
      'git stash push -m "wip -p thing"',
      'git branch --list "-D x"',
      `gh pr create --title t --body '## Summary\n- fixes \`foo()\`'`,
      // A backslash continues the line, except inside single quotes.
      'git diff --\\\noutput=f --st\\\nat "--grep=a\\\nb"',
      "git commit -m 'a\\\nb'",
    ]) {
      const parsed = parseGitCommand(command)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) continue
      const probe = command.replace(/^(git|gh) /, 'printf "%s\\0" ')
      const argv = execFileSync('bash', ['-c', probe], { encoding: 'utf8' })
        .split('\0')
        .slice(0, -1)
      expect(parsed.args).toEqual(argv)
    }
  })

  test('known divergence: shell-quote keeps the backslash of an escaped backtick', () => {
    // Inside "…" bash turns \` into a literal backtick and drops the
    // backslash; shell-quote keeps both characters. Pinned rather than fixed:
    // the difference lives inside an argument VALUE, never in a flag position,
    // and execution passes the raw string to bash (`run.ts`), so what git
    // receives is bash's answer either way.
    const command = 'git commit -m "fix: guard \\`renderBody()\\`"'
    const parsed = parseGitCommand(command)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.args[2]).toContain('\\`')
    const argv = execFileSync(
      'bash',
      ['-c', command.replace(/^git /, 'printf "%s\\0" ')],
      { encoding: 'utf8' },
    )
      .split('\0')
      .slice(0, -1)
    expect(argv[2]).toBe('fix: guard `renderBody()`')
  })

  test('a message quoted the way the commit protocol prescribes always survives', () => {
    // `getBashGitInstructionsBody` tells the model: '…' when the message holds
    // a backtick or a `$`; otherwise "…" with a backslash before every `"` and
    // `\`, plus the backtick and `$` when an apostrophe rules '…' out. This is
    // that rule, applied to the shapes real commit bodies actually take. Both
    // halves matter — the grammar must accept it, and bash must rebuild the
    // message byte-for-byte, since accepting a command that reaches git
    // mangled is worse than refusing it.
    const encode = (message: string): string => {
      const expands = /[`$]/.test(message)
      if (expands && !message.includes("'")) return `git commit -m '${message}'`
      const escapes = expands ? /([\\"`$])/g : /([\\"])/g
      return `git commit -m "${message.replace(escapes, '\\$1')}"`
    }

    for (const message of [
      "fix: each arm's own spread dwarfs the delta",
      'fix: guard `renderBody()` against an empty outline',
      'fix: suppress the "Generated with Claude Code" footer',
      "fix: `scanDockerfile` — a comment inside a `\\`-continuation keeps it open",
      'fix: costs $50, and it\'s `date` that reports it',
      'feat: subject line\n\nA body paragraph; with an operator | in it.\n\n- a bullet\n- another',
      'docs: close the #123 issue and the (#456) one',
    ]) {
      const command = encode(message)
      const parsed = parseGitCommand(command)
      expect(parsed.ok ? '' : `${message} → ${parsed.ok ? '' : parsed.reason}`).toBe('')
      const argv = execFileSync(
        'bash',
        ['-c', command.replace(/^git /, 'printf "%s\\0" ')],
        { encoding: 'utf8' },
      )
        .split('\0')
        .slice(0, -1)
      expect(argv).toEqual(['commit', '-m', message])
    }
  })

  test('refuses expansion the shell would perform before git saw it', () => {
    const substitution = parseGitCommand('git commit -m "$(date)"')
    expect(substitution.ok).toBe(false)
    if (!substitution.ok) {
      expect(substitution.reason).toContain('command substitution')
    }

    // Silent corruption is the point: bash turns "costs $50" into "costs 0".
    const variable = parseGitCommand('git commit -m "costs $50"')
    expect(variable.ok).toBe(false)
    if (!variable.ok) expect(variable.reason).toContain("single quotes")

    const backtick = parseGitCommand('gh pr create --title t --body "see `date`"')
    expect(backtick.ok).toBe(false)
    if (!backtick.ok) expect(backtick.reason).toContain('backtick')
  })

  test('accepts $ and backticks inside single quotes, where bash leaves them alone', () => {
    // A PR body is markdown: backticks are the normal case, not an edge one.
    expect(
      acceptsGitCommand("gh pr create --title t --body '## Summary\n- fixes `foo()`'"),
    ).toBe(true)
    expect(acceptsGitCommand("git commit -m 'costs $50'")).toBe(true)
  })

  test('refuses an unterminated quote instead of guessing where it ends', () => {
    const parsed = parseGitCommand('git commit -m "fix: thing')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toContain('unterminated quote')
  })

  describe('the unterminated-quote refusal points at the quote', () => {
    // 2026-12-01 census, E2: the command shown is cut at 120 characters, and a
    // stray quote past that never showed, so the model resent it unchanged.
    function reasonFor(command: string): string {
      const parsed = parseGitCommand(command)
      expect(parsed.ok).toBe(false)
      return parsed.ok ? '' : parsed.reason
    }

    test('names the quote and what surrounds it', () => {
      expect(reasonFor('git commit -m "fix: thing')).toBe(
        '`git commit -m "fix: thing` has an unterminated quote: the `"` opening at `git commit -m "fix: thing` is never closed.',
      )
      expect(reasonFor("git log --grep='never closed")).toContain("the `'` opening at `git log --grep='never closed`")
    })

    test('a quote past the shown 120 characters still shows, with … where the excerpt is cut', () => {
      const command = `git log --format=%s --grep=${'x'.repeat(130)} -- "a b" "src/one two`
      const reason = reasonFor(command)
      expect(reason).toContain('…` has an unterminated quote')
      expect(reason).toContain('the `"` opening at `…xxxxxxxxxxxxxx -- "a b" "src/one two` is never closed.')
    })

    test('slices what the model wrote, though earlier words were quoted for it', () => {
      // `--grep=#123` is put in single quotes before the scan, which shifts
      // every offset after it.
      const reason = reasonFor('git log --grep=#123 --format=%h "--author=me')
      expect(reason).toContain('the `"` opening at `…--grep=#123 --format=%h "--author=me` is never closed.')
    })

    test('after a closed quote, the open one is named', () => {
      const reason = reasonFor(`git commit -m "done" --author='Some One`)
      expect(reason).toContain("the `'` opening at `…mmit -m \"done\" --author='Some One` is never closed.")
    })

    test('an excerpt spanning lines is shown on one', () => {
      const reason = reasonFor('git commit -m "subject\n\nbody line\nmore')
      expect(reason).toContain('`git commit -m "subject body line more` is never closed.')
    })
  })

  test('quotes a mid-word # before shell-quote can drop the rest of the line', () => {
    // bash treats a mid-word `#` as literal and shell-quote does not; quoted,
    // both read the argument git gets.
    const parsed = parseGitCommand('git log --grep=#123')
    expect(parsed.ok && parsed.command).toBe("git log --grep='#123'")
    expect(acceptsGitCommand("git log --grep='#123'")).toBe(true)
    expect(acceptsGitCommand('git log # a comment')).toBe(false)
  })

  test('reads flags from resolved tokens, not from inside a message', () => {
    // Whitespace-splitting saw the `-p` in the message and refused this as
    // patch mode, which it never was.
    expect(acceptsGitCommand('git stash push -m "wip -p thing"')).toBe(true)
    // The real flag is still caught.
    const patchy = parseGitCommand('git stash push -p')
    expect(patchy.ok).toBe(false)
    if (!patchy.ok) expect(patchy.reason).toContain('patch/interactive')
  })

  test('quoting a write flag does not make it a pattern', () => {
    // git sees the same token either way: `git branch --list "-D x"` stops on
    // an unknown switch (exit 129), it does not list by a pattern.
    expect(isReadOnlyGitCommand('git branch --list "-D x"')).toBe(false)
    expect(isReadOnlyGitCommand('git branch -D x')).toBe(false)
    expect(isReadOnlyGitCommand('git branch --list "D x"')).toBe(true)
  })

  test('refuses a command that is not git or gh', () => {
    const parsed = parseGitCommand('ls -la')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toContain('does not start with')
  })

  test('refuses an empty command', () => {
    expect(parseGitCommand('   ').ok).toBe(false)
  })
})

/**
 * The whole inventory, in one table. A future edit that flips an entry fails
 * here by name rather than silently widening what plan mode admits.
 */
const CLASSIFICATION: ReadonlyArray<readonly [string, boolean]> = [
  // --- always-read git subcommands -------------------------------------
  ['git status', true],
  ['git diff', true],
  ['git diff HEAD~1 -- src/', true],
  ['git log -5', true],
  ['git show abc123', true],
  ['git blame src/x.ts', true],
  ['git shortlog -sn', true],
  ['git describe --tags', true],
  ['git ls-files', true],
  ['git ls-tree HEAD', true],
  ['git ls-remote origin', true],
  ['git cat-file -p HEAD', true],
  ['git rev-parse HEAD', true],
  ['git rev-list --count HEAD', true],
  ['git name-rev HEAD', true],
  ['git merge-base main HEAD', true],
  ['git for-each-ref', true],
  ['git cherry main', true],
  ['git range-diff main...HEAD', true],
  ['git diff-tree -r HEAD', true],
  ['git whatchanged -2', true],
  ['git grep needle', true],
  ['git check-ignore dist', true],
  ['git check-attr text -- a.ts', true],
  ['git count-objects -v', true],
  ['git verify-commit HEAD', true],
  ['git var GIT_EDITOR', true],
  ['git version', true],
  ['git help log', true],
  // Global options resolve through to the real subcommand.
  ['git --no-pager log -3', true],
  ['git --no-pager diff', true],

  // --- plain mutations --------------------------------------------------
  ['git add -A', false],
  ['git commit -m x', false],
  ['git push', false],
  ['git pull', false],
  ['git checkout main', false],
  ['git switch main', false],
  ['git restore src/x.ts', false],
  ['git reset --hard', false],
  ['git revert HEAD', false],
  ['git cherry-pick abc', false],
  ['git merge main', false],
  ['git rebase main', false],
  ['git clean -fd', false],
  ['git mv a b', false],
  ['git rm a', false],
  ['git apply p.patch', false],
  ['git gc', false],
  // Writes refs despite touching no worktree file.
  ['git fetch', false],
  ['git fetch --all', false],

  // --- `-C` / `-c` re-point git; never read-only ------------------------
  ['git -C /other status', false],
  ['git -c core.pager=cat log', false],

  // --- branch -----------------------------------------------------------
  ['git branch', true],
  ['git branch -l', true],
  ['git branch -a', true],
  ['git branch -r', true],
  ['git branch -v', true],
  ['git branch --contains HEAD', true],
  ['git branch --merged main', true],
  ['git branch --list feat/*', true],
  ['git branch feat/new', false],
  ['git branch -d old', false],
  ['git branch -D old', false],
  ['git branch -m old new', false],
  ['git branch -f main HEAD', false],
  ['git branch --set-upstream-to origin/main', false],

  // --- tag --------------------------------------------------------------
  ['git tag', true],
  ['git tag -l', true],
  ['git tag -n', true],
  ['git tag -n5', true],
  ['git tag --list v1*', true],
  ['git tag --contains HEAD', true],
  ['git tag v1.0.0', false],
  ['git tag -d v1.0.0', false],
  ['git tag -a v1 -m msg', false],
  ['git tag -f v1', false],

  // --- stash / worktree / submodule / notes / bisect / reflog ----------
  ['git stash list', true],
  ['git stash show', true],
  ['git stash', false],
  ['git stash push', false],
  ['git stash pop', false],
  ['git stash drop', false],
  ['git worktree list', true],
  ['git worktree add ../wt', false],
  ['git worktree remove ../wt', false],
  ['git submodule status', true],
  ['git submodule summary', true],
  ['git submodule update --init', false],
  ['git notes list', true],
  ['git notes show', true],
  ['git notes add -m x', false],
  ['git bisect log', true],
  ['git bisect view', true],
  ['git bisect start', false],
  ['git bisect good', false],
  ['git reflog show', true],
  ['git reflog exists refs/heads/main', true],
  ['git reflog expire --expire=now', false],

  // --- config -----------------------------------------------------------
  ['git config --get user.name', true],
  ['git config --get-all remote.origin.url', true],
  ['git config --list', true],
  ['git config -l', true],
  ['git config user.name Someone', false],
  ['git config --unset user.name', false],
  ['git config --add remote.origin.url x', false],

  // --- remote -----------------------------------------------------------
  ['git remote', true],
  ['git remote -v', true],
  ['git remote show origin', true],
  ['git remote get-url origin', true],
  ['git remote add upstream url', false],
  ['git remote remove upstream', false],
  ['git remote set-url origin url', false],
  ['git remote prune origin', false],

  // --- gh reads ---------------------------------------------------------
  ['gh pr list', true],
  ['gh pr view 12', true],
  ['gh pr diff 12', true],
  ['gh pr checks', true],
  ['gh pr status', true],
  ['gh issue list', true],
  ['gh issue view 3', true],
  ['gh issue status', true],
  ['gh run list', true],
  ['gh run view 99', true],
  ['gh workflow list', true],
  ['gh workflow view ci', true],
  ['gh stack view --json', true],
  ['gh stack submit --auto', false],
  ['gh stack rebase', false],
  ['gh release list', true],
  ['gh release view v1', true],
  ['gh repo view', true],
  ['gh repo list', true],
  ['gh label list', true],
  ['gh secret list', true],
  ['gh variable list', true],
  ['gh cache list', true],
  ['gh gist list', true],
  ['gh gist view abc', true],
  ['gh auth status', true],
  ['gh status', true],
  ['gh search repos cli', true],
  ['gh search issues bug', true],

  // --- gh writes --------------------------------------------------------
  // Writes the working tree despite living under the `pr` family.
  ['gh pr checkout 12', false],
  ['gh pr create --title t --body b', false],
  ['gh pr merge 12', false],
  ['gh pr close 12', false],
  ['gh pr comment 12 --body hi', false],
  ['gh pr edit 12 --title t', false],
  ['gh pr review 12 --approve', false],
  ['gh issue create --title t --body b', false],
  ['gh issue close 3', false],
  ['gh issue comment 3 --body hi', false],
  ['gh run rerun 99', false],
  ['gh run cancel 99', false],
  ['gh workflow run ci', false],
  ['gh workflow enable ci', false],
  ['gh release create v1', false],
  ['gh release upload v1 f', false],
  ['gh secret set NAME', false],
  ['gh label create bug', false],
  ['gh repo create name', false],
  ['gh repo fork', false],
  // Opens a browser — a side effect, and a hang risk headless.
  ['gh browse', false],

  // --- gh api method sniffing -------------------------------------------
  ['gh api repos/o/r', true],
  ['gh api repos/o/r --method GET', true],
  ['gh api repos/o/r -X GET', true],
  ['gh api repos/o/r -X POST', false],
  ['gh api repos/o/r -XPOST', false],
  ['gh api repos/o/r --method=PATCH', false],
  ['gh api repos/o/r --method DELETE', false],
  ['gh api repos/o/r -f name=x', false],
  ['gh api repos/o/r -F count=1', false],
  ['gh api repos/o/r --field name=x', false],
  ['gh api repos/o/r --input body.json', false],

  // --- fail-closed defaults ---------------------------------------------
  ['git frobnicate', false],
  ['gh weather today', false],
  ['gh pr frobnicate', false],
]

describe('read-only classification (fail-closed)', () => {
  for (const [command, expected] of CLASSIFICATION) {
    test(`${command} → ${expected ? 'read' : 'mutating'}`, () => {
      expect(isReadOnlyGitCommand(command)).toBe(expected)
    })
  }

  test('an unrecognised subcommand defaults to mutating', () => {
    // The fail-closed default, pinned on its own: a command nobody has
    // classified must never widen what plan mode admits.
    expect(isReadOnlyGitCommand('git totally-new-subcommand')).toBe(false)
    expect(isReadOnlyGitCommand('gh totally-new-family sub')).toBe(false)
    expect(isReadOnlyGitCommand('gh onlyfamily')).toBe(false)
  })

  test('a refused command is never read-only', () => {
    // Otherwise a refusal would still open the plan-mode door.
    expect(isReadOnlyGitCommand('git diff | tee out.txt')).toBe(false)
    expect(isReadOnlyGitCommand('git add -p')).toBe(false)
  })

  test('a batch is read-only only when every element is', () => {
    expect(isReadOnlyGitBatch(['git status', 'git diff'])).toBe(true)
    expect(isReadOnlyGitBatch(['git status', 'git commit -m x'])).toBe(false)
    expect(isReadOnlyGitBatch([])).toBe(false)
  })
})

describe('watch classification', () => {
  test('the two `gh` forms that poll, and nothing else', () => {
    expect(isWatchGitCommand('gh run watch 31442753617')).toBe(true)
    expect(isWatchGitCommand('gh run watch --compact')).toBe(true)
    expect(isWatchGitCommand('gh pr checks --watch')).toBe(true)
    expect(isWatchGitCommand('gh pr checks 72 --watch --fail-fast')).toBe(true)

    // Same commands without the flag, and the neighbours that never poll.
    expect(isWatchGitCommand('gh pr checks 72')).toBe(false)
    expect(isWatchGitCommand('gh run view 31442753617')).toBe(false)
    expect(isWatchGitCommand('gh run rerun 31442753617')).toBe(false)
    expect(isWatchGitCommand('git status')).toBe(false)
    // Fail-closed: a refused command is not a watch either.
    expect(isWatchGitCommand('gh pr checks --watch; echo done')).toBe(false)
  })

  test('a watch with a trailing trim is refused, and told why', () => {
    // `tail` buffers until the command ends, so the idle watchdog would read
    // the watch as silent and stop it as a stall.
    const parsed = parseGitCommand('gh pr checks --watch | tail -5')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toContain('is a watch')
    expect(isWatchGitCommand('gh pr checks --watch | tail -5')).toBe(false)
  })

  test('`gh run watch` is read-only, so plan mode admits it', () => {
    // It only polls the API. Before this it classified as a mutation and was
    // barred from plan mode while `gh pr checks --watch` — the same operation
    // through a different command — was allowed.
    expect(isReadOnlyGitCommand('gh run watch 31442753617')).toBe(true)
    expect(isReadOnlyGitCommand('gh pr checks 72 --watch')).toBe(true)
  })
})

describe('ghCommandPair', () => {
  test('resolves the family and action, or declines', () => {
    expect(ghCommandPair('gh pr checks 72 --watch')).toBe('pr checks')
    expect(ghCommandPair('gh run watch 1')).toBe('run watch')
    expect(ghCommandPair('git status')).toBeNull()
    expect(ghCommandPair('gh status')).toBeNull()
  })
})

describe('interactive forms are declined, not run', () => {
  const CASES: ReadonlyArray<readonly [string, string]> = [
    ['git add -p', 'hang'],
    ['git add --patch', 'hang'],
    ['git add -i', 'hang'],
    ['git checkout -p', 'hang'],
    ['git restore -p', 'hang'],
    ['git stash push -p', 'hang'],
    ['git clean -i', 'hang'],
    ['git rebase -i HEAD~3', 'rebasing nothing'],
    ['git rebase --interactive HEAD~3', 'rebasing nothing'],
    ['git commit', '-m'],
    ['git commit -a', '-m'],
    ['git commit --amend', '-m'],
    ['git tag -a v1', '-m'],
    ['git config --edit', 'editor'],
    ['git mergetool', 'merge program'],
    ['git difftool', 'prompts'],
    ['git send-email', 'prompts'],
    ['gh auth login', 'terminal'],
    ['gh pr create', 'prompts interactively'],
    ['gh issue create', 'prompts interactively'],
  ]

  for (const [command, needle] of CASES) {
    test(`${command} is refused`, () => {
      const parsed = parseGitCommand(command)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.reason).toContain(needle)
    })
  }

  test('the refusal costs microseconds, not a timeout', () => {
    // The point of declining these is that `git add -p` would otherwise block
    // on a stdin nobody writes to until the 2-minute default timeout.
    const started = performance.now()
    for (let i = 0; i < 1000; i++) parseGitCommand('git add -p')
    expect(performance.now() - started).toBeLessThan(200)
  })

  const ALLOWED: readonly string[] = [
    'git commit -m "msg"',
    'git commit -am "msg"',
    'git commit --amend --no-edit',
    'git commit -F msg.txt',
    'git commit --fixup HEAD',
    'git tag -a v1 -m "release"',
    'git tag v1',
    'git rebase main',
    'git add -A',
    'git add .',
    'git difftool --no-prompt',
    'gh pr create --title t --body b',
    'gh auth status',
  ]
  for (const command of ALLOWED) {
    test(`${command} is NOT refused`, () => {
      expect(acceptsGitCommand(command)).toBe(true)
    })
  }
})

// An operator glued inside one argument is an argument that needs quotes, not
// a second command. Naming the fix (b40b178b, 2026-11-08) still cost a
// refusal and a resend per shape; the tool now writes the quotes itself, and
// git receives exactly the characters the model wrote. The cases are the
// refusals of the 2026-11-04..09 and 11-19..26 censuses.
describe('a plain argument bash would misread is quoted and runs', () => {
  for (const [session, cmd, word, quoted] of [
    [
      '32d3ba9c 11-04',
      "gh api repos/ferrous-networking/ferrous-dns/issues?milestone=2&state=open --jq '.[] | {number,title}'",
      'repos/ferrous-networking/ferrous-dns/issues?milestone=2&state=open',
      "gh api 'repos/ferrous-networking/ferrous-dns/issues?milestone=2&state=open' --jq '.[] | {number,title}'",
    ],
    [
      'b40b178b 11-08 05:13',
      'git log --format=%s -60 --all --grep=^test(',
      '--grep=^test(',
      "git log --format=%s -60 --all --grep='^test('",
    ],
    [
      'b40b178b 11-08 05:25',
      'git log --format=%s -300 origin/main --grep=(web) --grep=(dashboard) --grep=(ui)',
      '--grep=(web)',
      "git log --format=%s -300 origin/main --grep='(web)' --grep='(dashboard)' --grep='(ui)'",
    ],
    [
      'a8f84f21 11-26',
      'git log --oneline --grep=#298 -i',
      '--grep=#298',
      "git log --oneline --grep='#298' -i",
    ],
    [
      '9ed0875a 11-24',
      'git branch --sort=-committerdate --format=%(refname:short)',
      '--format=%(refname:short)',
      "git branch --sort=-committerdate --format='%(refname:short)'",
    ],
  ] as const) {
    test(`${session}: \`${word}\` is quoted`, () => {
      const parsed = parseGitCommand(cmd)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) return
      expect(parsed.command).toBe(quoted)
      expect(parsed.args).toContain(word)
      // Quoting twice changes nothing.
      const again = parseGitCommand(parsed.command)
      expect(again.ok && again.command).toBe(quoted)
    })
  }

  // Bash's permission check asks for a flag NAME in quotes ("quoted
  // characters in flag names"), so `'--grep=#298'` asked where a user's
  // `Bash(git log:*)` allowed `--grep='#298'`. Only a flag's value is quoted.
  test('a flag is quoted after its =, any other word whole', () => {
    expect(parseGitCommand('git log --grep=#1')).toMatchObject({ command: "git log --grep='#1'" })
    expect(parseGitCommand('git log -S#1')).toMatchObject({ command: "git log '-S#1'" })
    expect(parseGitCommand('gh api a/b?c=1&d=2')).toMatchObject({ command: "gh api 'a/b?c=1&d=2'" })
  })

  test('a # mid-word keeps the arguments after it', () => {
    const parsed = parseGitCommand('git log --oneline --grep=#298 -i')
    expect(parsed.ok && parsed.args).toEqual(['log', '--oneline', '--grep=#298', '-i'])
    expect(isReadOnlyGitCommand('git log --oneline --grep=#298 -i')).toBe(true)
  })

  test('a # that starts a word is a comment, and says so', () => {
    const parsed = parseGitCommand('git log --oneline # the recent ones')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toContain('starts a comment')
  })

  test('a # in a word that also holds a quote names the quoting fix', () => {
    const parsed = parseGitCommand('git log --grep="fix"#298')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.reason).toContain('`#`')
      expect(parsed.reason).toContain('beside quotes')
      expect(parsed.reason).toContain('single quotes')
    }
  })

  test('a quoted message keeps its # ( ) & exactly as written', () => {
    for (const cmd of ['git commit -m "fix (#12) & more"', "git commit -m 'fix (#12) & more'"]) {
      const parsed = parseGitCommand(cmd)
      expect(parsed.ok && parsed.command).toBe(cmd)
      expect(parsed.ok && parsed.args).toEqual(['commit', '-m', 'fix (#12) & more'])
    }
  })

  // 2026-11-26 review: the walker ended a "…" at its first ", so a \" inside
  // one let a word of the message be quoted, and git committed other bytes.
  test('a \\" inside a double-quoted message leaves the message alone', () => {
    const cmd = 'git commit -m "say \\" --grep=(x) ok"'
    const parsed = parseGitCommand(cmd)
    expect(parsed.ok && parsed.command).toBe(cmd)
    expect(parsed.ok && parsed.args).toEqual(['commit', '-m', 'say " --grep=(x) ok'])
  })

  test('a # beside other shell characters names them, not quotes', () => {
    for (const cmd of ['git log ~/a#b', 'git log --grep=a{b}#c', 'git log a#b|c']) {
      const parsed = parseGitCommand(cmd)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) {
        expect(parsed.reason).toContain('beside other characters bash reads specially')
        expect(parsed.reason).toContain('single quotes')
      }
    }
  })

  // A word the tool cannot quote itself (the `|` beside the `(`) is still one
  // argument: the refusal names it and its quoted form, not the list.
  test('an operator inside an argument that also holds another one names the quoting fix', () => {
    const parsed = parseGitCommand('git log --grep=(web|ui)')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.reason).toContain('inside the argument `--grep=(web|ui)`')
      expect(parsed.reason).toContain("--grep='(web|ui)'")
      expect(parsed.reason).not.toContain('one plain command per list element')
    }
  })

  test('a refusal shows the command as it was sent, not as quoted', () => {
    const parsed = parseGitCommand('git log --grep=#1 # the recent ones')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.reason).toContain('`git log --grep=#1 # the recent ones`')
      expect(parsed.reason).not.toContain("--grep='#1'")
    }
  })

  test('a quoted --grep=(web) and its siblings parse unchanged', () => {
    const cmd = "git log --format=%s -300 origin/main '--grep=(web)' '--grep=(dashboard)' '--grep=(ui)'"
    const parsed = parseGitCommand(cmd)
    expect(parsed.ok && parsed.command).toBe(cmd)
  })

  describe('what must not change', () => {
    test('a separator between commands keeps the list advice', () => {
      for (const cmd of [
        'git add -A && git commit -m x',
        'git diff |& grep "^+++"',
        'git status; git diff',
        'git log > out.txt',
        'git status &',
      ]) {
        const parsed = parseGitCommand(cmd)
        expect(parsed.ok).toBe(false)
        if (!parsed.ok) {
          expect(parsed.reason).toContain('shell operator')
          expect(parsed.reason).toContain('one plain command per list element')
        }
      }
    })

    test('an operator that ends its word, or a word that already holds a quote, keeps the list advice', () => {
      for (const cmd of ['git status&', "git log --grep='fix'(x", 'git diff HEAD~1&&git status']) {
        const parsed = parseGitCommand(cmd)
        expect(parsed.ok).toBe(false)
        if (!parsed.ok) expect(parsed.reason).toContain('one plain command per list element')
      }
    })

    test('command substitution keeps its own message', () => {
      const parsed = parseGitCommand('git log --oneline $(git merge-base HEAD origin/main)..origin/main')
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.reason).toContain('command substitution')
    })

    test('every shape bash reads as more than one argument stays refused', () => {
      for (const cmd of [
        'git log a&&b',
        'git log a& b',
        'git log >&2',
        'git log a>&b',
        'git log x #comment',
        'git log (x)',
        'git log &x',
        'git log a;b(c)',
        'git log "a"#b',
        'git log --format=%ad|%s',
        'git log a(b\nrm -rf x',
      ]) {
        expect({ cmd, ok: parseGitCommand(cmd).ok }).toEqual({ cmd, ok: false })
      }
    })
  })
})

// --- census 12-18 -------------------------------------------------------------
// The groups below encode the fixed behavior and fail until it lands; each
// `controls` block pins what must not move. Verdicts go through the tool
// object: `GitTool.isReadOnly` survives the read-only verdict moving out of
// this module, and `GitTool.validateInput` is where a filter Bash does not
// judge read-only is refused, which the grammar alone does not see.

/** What the tool says before anything runs: null when the call is accepted. */
async function refusalOf(command: string): Promise<string | null> {
  const result = await GitTool.validateInput?.({ commands: [command] })
  if (result === undefined) return 'no validateInput'
  return result.result ? null : result.message
}

describe('census 12-18: `git stash` forms that only print a diff', () => {
  test('census 12-18: linux `git stash show -p stash@{0} -- Cargo.toml` is accepted and read-only, not refused as interactive', () => {
    const cmd = 'git stash show -p stash@{0} -- Cargo.toml'
    const parsed = parseGitCommand(cmd)
    expect(parsed.ok ? 'accepted' : parsed.reason).toBe('accepted')
    expect(GitTool.isReadOnly({ commands: [cmd] })).toBe(true)
  })

  test('census 12-18: `git stash list -p` / `git stash show --patch` are accepted and read-only, not refused as interactive', () => {
    for (const cmd of ['git stash list -p', 'git stash show --patch']) {
      const parsed = parseGitCommand(cmd)
      expect({ cmd, verdict: parsed.ok ? 'accepted' : parsed.reason }).toEqual({ cmd, verdict: 'accepted' })
      expect({ cmd, readOnly: GitTool.isReadOnly({ commands: [cmd] }) }).toEqual({ cmd, readOnly: true })
    }
  })

  describe('controls', () => {
    test('the stash forms that read a terminal stay refused, and so do add/checkout/restore -p', () => {
      for (const cmd of [
        'git stash -p',
        'git stash --patch',
        'git stash push -p',
        'git stash push --patch -- a.ts',
        'git stash save -p',
        'git add -p',
        'git checkout -p',
        'git restore -p',
      ]) {
        const parsed = parseGitCommand(cmd)
        expect(parsed.ok ? `${cmd} ACCEPTED` : parsed.reason).toContain('hang')
      }
    })
  })
})

/**
 * The first filter after a git/gh pipeline the model sent to Bash, census
 * 12-18 (Linux / Mac): grep 291/482, sed 72/261, cut 45/109, cat 42/119,
 * wc 26/63. Each filter here is one Bash's validator already allows with no rule.
 */
const READ_ONLY_FILTERED: readonly string[] = [
  'git log --oneline -20 | grep fix',
  'git diff --stat | wc -l',
  'git show HEAD:src/x.ts | sed -n 1,40p',
  'git log --format=%s | cut -c1-80 | head -5',
  'git branch -a | grep -v remotes',
  'git show HEAD:a.ts | cat -n',
  'gh pr view 1 --json files | jq .files',
]

describe('census 12-18: a pipe into a read-only filter', () => {
  test('census 12-18: linux+mac `git … | grep/wc/sed -n/cut/cat/jq` is accepted, not refused for its pipe', async () => {
    const refused: string[] = []
    for (const cmd of READ_ONLY_FILTERED) {
      const reason = await refusalOf(cmd)
      if (reason !== null) refused.push(`${cmd} -> ${reason.slice(0, 90)}`)
    }
    expect(refused).toEqual([])
  })

  test('census 12-18: `git log | grep x` and the other filtered reads are read-only, so plan mode runs them', () => {
    expect(READ_ONLY_FILTERED.filter(cmd => !GitTool.isReadOnly({ commands: [cmd] }))).toEqual([])
    expect(GitTool.isReadOnly({ commands: ['git log | grep x'] })).toBe(true)
    expect(GitTool.isReadOnly({ commands: ['git status', 'git log --oneline -20 | grep fix'] })).toBe(true)
  })

  describe('controls', () => {
    test('a mutating core stays mutating behind a filter', () => {
      expect(GitTool.isReadOnly({ commands: ['git push | tail -3'] })).toBe(false)
      expect(GitTool.isReadOnly({ commands: ['git push origin main 2>&1 | tail -3'] })).toBe(false)
    })

    test('a filter that writes, runs, expands or redirects is refused, and is never read-only', async () => {
      const accepted: string[] = []
      const readOnly: string[] = []
      for (const cmd of [
        "git log | sed -i 's/a/b/' notes.txt",
        'git ls-files | xargs rm',
        'git log | tee f',
        'git log | sh',
        'git log > f',
        'git log --oneline | head -5 > out.txt',
        'git log | grep fix; rm -rf x',
        'git log | grep "$X"',
        "git log | awk '{print $1}'",
        'gh run watch 1 | grep fail',
      ]) {
        if ((await refusalOf(cmd)) === null) accepted.push(cmd)
        if (GitTool.isReadOnly({ commands: [cmd] })) readOnly.push(cmd)
      }
      expect({ accepted, readOnly }).toEqual({ accepted: [], readOnly: [] })
    })

    test('only a `|` bash reads as a pipe cuts the command, and only `2>&1` may close the git command', () => {
      for (const [cmd, core, filters] of [
        ["git log --format='%h|%s' | head -3", "git log --format='%h|%s'", ['head -3']],
        ['git log 2>&1 | grep x', 'git log', ['grep x']],
        ["git log | grep 'a|b' | wc -l", 'git log', ["grep 'a|b'", 'wc -l']],
        ['git log|head -3', 'git log', ['head -3']],
      ] as const) {
        const parsed = parseGitCommand(cmd)
        expect(parsed.ok && { core: parsed.core, filters: parsed.filters }).toEqual({ core, filters })
      }
      for (const cmd of ['git log || true', 'git log |& grep x', 'git log >| out.txt', 'git log | grep x 2>&1']) {
        const parsed = parseGitCommand(cmd)
        expect({ cmd, reason: parsed.ok ? 'ACCEPTED' : parsed.reason }).toEqual({
          cmd,
          reason: expect.stringContaining('shell operator'),
        })
      }
    })

    test('a pipe into nothing, or into a program that is not a filter, says what to do', () => {
      for (const cmd of ['git log |', 'git log | | grep x']) {
        const parsed = parseGitCommand(cmd)
        expect(parsed.ok ? 'ACCEPTED' : parsed.reason).toContain('has a pipe with no command after it')
      }
      const parsed = parseGitCommand('git ls-files | xargs rm')
      expect(parsed.ok ? 'ACCEPTED' : parsed.reason).toContain('pipes into `xargs`, which is not a filter this tool runs')
      expect(parsed.ok ? 'ACCEPTED' : parsed.reason).toContain('Use Bash for that pipeline.')
      // awk stays in Bash (plan §7): the grammar refuses it for its verb, before any argument is read.
      const awk = parseGitCommand("git log | awk '{print $1}'")
      expect(awk.ok ? 'ACCEPTED' : awk.reason).toContain('pipes into `awk`, which is not a filter this tool runs')
    })

    test('a head/tail trim is unchanged: accepted, read on its core, sent as written', async () => {
      for (const [cmd, core] of [
        ['git log --oneline main..HEAD | head -8', 'git log --oneline main..HEAD'],
        ['git diff main...HEAD --stat | tail -5', 'git diff main...HEAD --stat'],
      ] as const) {
        expect(await refusalOf(cmd)).toBeNull()
        expect(GitTool.isReadOnly({ commands: [cmd] })).toBe(true)
        const parsed = parseGitCommand(cmd)
        expect(parsed.ok && { command: parsed.command, core: parsed.core }).toEqual({ command: cmd, core })
      }
    })
  })
})
