import { describe, expect, test } from 'bun:test'

import {
  PR_CHECKS_POLL,
  PR_CHECKS_WATCH,
  RUN_WATCH,
} from 'src/tools/GitTool/__fixtures__/watchPolls.js'
import { NO_WIN_RATIO, summarizeGitOutput } from 'src/tools/GitTool/budget.js'
import {
  DIFF_PIVOT_CHARS,
  summarizeDiffFiles,
} from 'src/tools/GitTool/parsers/diff.js'
import { renderRunLog } from 'src/tools/GitTool/parsers/gh.js'
import { renderStatusShort } from 'src/tools/GitTool/parsers/status.js'
import { nameDiffFilesOnce } from 'src/tools/shared/outputFilter/Bash/noise.js'

/** A unified diff for `path` with `hunks` hunks of `linesPerHunk` added lines. */
function makeDiff(path: string, hunks: number, linesPerHunk: number): string {
  const parts = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`]
  for (let h = 0; h < hunks; h++) {
    parts.push(`@@ -${h * 50 + 1},3 +${h * 50 + 1},${linesPerHunk + 3} @@`)
    parts.push(' context line')
    for (let l = 0; l < linesPerHunk; l++) {
      parts.push(`+added line ${h}-${l} with enough text to matter`)
    }
    parts.push(' trailing context')
  }
  return parts.join('\n')
}

/**
 * `gh pr view` / `gh issue view` plain text: a header block, then a body.
 * No dashes-only line, so it stays one part — the shape `renderIssueView`
 * budgets.
 */
function makeIssueView(bodyChars: number): string {
  return ['title:\tSome pull request', 'state:\tOPEN', 'x'.repeat(bodyChars)].join(
    '\n',
  )
}

/** A tab-separated table, the shape `gh pr list` / `gh run list` return. */
function makeTable(rows: number): string {
  return Array.from(
    { length: rows },
    (_, i) =>
      `${i}\tSome pull request title number ${i} with a reasonably long subject\tfeat/branch-${i}\tOPEN`,
  ).join('\n')
}

describe('summarizeGitOutput dispatch', () => {
  test('leaves a command with no summarizer untouched', () => {
    const output = 'abc123 some commit subject\n'.repeat(50)
    expect(summarizeGitOutput('git log --oneline -50', output)).toBe(output)
  })

  test('leaves empty output untouched', () => {
    expect(summarizeGitOutput('git diff', '')).toBe('')
  })

  test('finds the subcommand behind git global options', () => {
    const diff = makeDiff('src/big.ts', 40, 6)
    expect(diff.length).toBeGreaterThan(DIFF_PIVOT_CHARS)
    const viaGlobal = summarizeGitOutput('git -C /repo diff', diff)
    expect(viaGlobal).not.toBe(diff)
    expect(viaGlobal).toBe(summarizeGitOutput('git diff', diff))
  })

  test('--no-pager and -c k=v do not hide the subcommand', () => {
    const diff = makeDiff('src/big.ts', 40, 6)
    expect(summarizeGitOutput('git --no-pager diff', diff)).not.toBe(diff)
    expect(summarizeGitOutput('git -c core.pager=cat diff', diff)).not.toBe(diff)
  })

  test('a renderer that throws returns the raw output', () => {
    // A body that trips the diff detector but has no parseable file section:
    // the renderer must fail open rather than cost the model its output.
    const weird = `@@ -1,1 +1,1 @@\n${'x'.repeat(9_000)}`
    expect(summarizeGitOutput('git diff', weird)).toBe(weird)
  })
})

describe('gh dispatch — family AND action', () => {
  test('`gh pr diff` is a diff, not a description', () => {
    // Keyed on the `pr` family alone this went through renderIssueView, which
    // cut the diff mid-line at the body budget and told the model to fetch
    // "the description" with `--json body`.
    const diff = makeDiff('src/a.ts', 40, 8)
    const out = summarizeGitOutput('gh pr diff 52', diff)
    expect(out).toBe(summarizeGitOutput('git diff', diff))
    expect(out).not.toContain('of the description omitted')
  })

  test('a long `gh pr list` table is returned whole', () => {
    // Same bug, worse outcome: a table has no body to budget, so truncating it
    // at 1200 chars is pure data loss.
    const table = makeTable(120)
    expect(table.length).toBeGreaterThan(3_000)
    expect(summarizeGitOutput('gh pr list --limit 120', table)).toBe(table)
  })

  test('`gh pr view` and `gh issue view` still get the body budget', () => {
    const body = makeIssueView(6_000)
    for (const cmd of ['gh pr view 12', 'gh issue view 7']) {
      const out = summarizeGitOutput(cmd, body)
      expect(out).not.toBe(body)
      expect(out).toContain('of the description omitted')
    }
  })

  test('an unknown gh action falls through unchanged', () => {
    const body = makeIssueView(6_000)
    expect(summarizeGitOutput('gh pr checks 12', body)).toBe(body)
    expect(summarizeGitOutput('gh release view v1.0.8', body)).toBe(body)
  })
})

describe('the no-win guard', () => {
  test('declines a summary that is not at least the ratio smaller', () => {
    // One hunk, already tight: any rendering would be about the same size, so
    // the guard must hand back the original.
    const small = makeDiff('src/a.ts', 1, 2)
    expect(summarizeGitOutput('git diff', small)).toBe(small)
  })

  test('accepts a summary that clears the ratio', () => {
    const big = makeDiff('src/a.ts', 60, 8)
    const out = summarizeGitOutput('git diff', big)
    expect(out).not.toBe(big)
    expect(out.length).toBeLessThanOrEqual(big.length * NO_WIN_RATIO)
  })

  test('the ratio is the published constant, not a local guess', () => {
    expect(NO_WIN_RATIO).toBe(0.7)
  })
})

describe('diff rendering', () => {
  test('pivots a large diff to a stat table naming every file', () => {
    const diff = [makeDiff('src/a.ts', 20, 8), makeDiff('src/b.ts', 20, 8)].join(
      '\n',
    )
    const out = summarizeGitOutput('git diff', diff)
    expect(out).toContain('src/a.ts')
    expect(out).toContain('src/b.ts')
    expect(out).toContain('2 files changed')
    // The pivot is only honest if it says how to get the hunks back.
    expect(out).toContain('git diff -- <path>')
    expect(out).not.toContain('@@ -')
  })

  test('counts adds and removes exactly, ignoring the +++/--- headers', () => {
    const diff = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -1,2 +1,2 @@',
      '-gone',
      '+added',
      ' same',
    ].join('\n')
    expect(summarizeDiffFiles(diff)).toEqual([
      {
        path: 'x.ts',
        added: 1,
        removed: 1,
        isBinary: false,
        isNew: false,
        isDeleted: false,
      },
    ])
  })

  test('a content line starting with `--- ` does not become a phantom file', () => {
    const diff = [
      'diff --git a/doc.md b/doc.md',
      '--- a/doc.md',
      '+++ b/doc.md',
      '@@ -1,3 +1,3 @@',
      '--- a horizontal rule in the removed markdown',
      '+--- a horizontal rule in the added markdown',
      ' unchanged',
    ].join('\n')
    const files = summarizeDiffFiles(diff)
    expect(files.map(f => f.path)).toEqual(['doc.md'])
  })

  test('declines a `--stat` body, which is not a unified diff', () => {
    const stat = ' src/a.ts | 12 ++++++----\n 1 file changed, 8 insertions(+)'
    expect(summarizeGitOutput('git diff --stat', stat)).toBe(stat)
  })

  test('keeps whole hunks and names the ones it dropped', () => {
    // Below the pivot but past the per-file line budget: this is the band the
    // pivot deliberately does not touch.
    const diff = makeDiff('src/a.ts', 14, 6)
    expect(diff.length).toBeLessThan(DIFF_PIVOT_CHARS)
    const out = summarizeGitOutput('git diff', diff)
    expect(out).toContain('more hunks')
    // Never a half hunk: every kept header is followed by its lines.
    const kept = out.split('\n').filter(l => l.startsWith('@@ '))
    expect(kept.length).toBeGreaterThan(0)
    // `git diff -- src/a.ts` would come back under the same per-file budget,
    // so pointing at it sent the model round in a circle: only `full: true`
    // gets the rest.
    expect(out).not.toContain('git diff -- src/a.ts')
    expect(out).toContain('full: true for the rest')
  })

  test('a one-file diff past the pivot names only full: true, not the same file again', () => {
    // Asking for that one file would pivot to the same table.
    const diff = makeDiff('src/huge.ts', 40, 8)
    expect(diff.length).toBeGreaterThan(DIFF_PIVOT_CHARS)
    const out = summarizeGitOutput('git diff -- src/huge.ts', diff)
    expect(out).toContain('hunks omitted')
    expect(out).toContain('full: true')
    expect(out).not.toContain('git diff -- <path>')
  })

  test('a file two commits touch has the hunks of each under its own', () => {
    // Asking for that one file would pivot to the same table.
    const second = makeDiff('src/a.ts', 1, 3).replaceAll('added line', 'second commit')
    const out = summarizeGitOutput('git show A B', `${makeDiff('src/a.ts', 14, 5)}\n${second}\n`)
    const [, first, last] = out.split(/^src\/a\.ts /m)
    expect(first).toContain('added line')
    expect(first).not.toContain('second commit')
    expect(last).toContain('second commit 0-2')
    expect(last).not.toContain('added line')
  })

  test('git show routes through the same renderer', () => {
    const diff = makeDiff('src/a.ts', 40, 8)
    expect(summarizeGitOutput('git show HEAD', diff)).toBe(
      summarizeGitOutput('git diff', diff),
    )
  })

  // The output filter takes out what a header says again (`noise.ts`) before
  // this budget reads it.
  test('a diff that names each file once renders as the one git printed', () => {
    for (const [hunks, lines] of [[2, 40], [40, 6]] as const) {
      const printed = `${makeDiff('src/a.ts', hunks, lines)}\n${makeDiff('src/b.ts', 1, 3)}\n`.replace(
        /^diff --git .*$/gm,
        '$&\nindex 1a2b3c4..5d6e7f8 100644',
      )
      const once = nameDiffFilesOnce(printed)
      expect(once.length).toBeLessThan(printed.length)
      expect(summarizeGitOutput('git diff', once)).toBe(summarizeGitOutput('git diff', printed))
      expect(summarizeDiffFiles(once)).toEqual(summarizeDiffFiles(printed))
    }
  })
})

describe('gh run log rendering', () => {
  const line = (job: string, step: string, ts: string, text: string) =>
    `${job}\t${step}\t${ts} ${text}`

  test('`gh run view --log` reaches the renderer past its flags', () => {
    // The recorded shape carries `--job <id> --repo <o/r>` between the action
    // and `--log`; the dispatch must not read a flag value as the action.
    const raw = Array.from({ length: 100 }, (_, i) =>
      line('smoke-and-tests', 'Run tests', '2026-08-05T03:24:45.1589141Z', `step ${i}`),
    ).join('\n')
    const out = summarizeGitOutput(
      'gh run view --job 92198424809 --repo claudio-labs/claudin --log',
      raw,
    )
    expect(out).not.toBe(raw)
    expect(out).toContain('## smoke-and-tests › Run tests')
    expect(out).not.toContain('2026-08-05T03:24:45')
  })

  test('hoists the repeated job/step prefix and drops the timestamps', () => {
    const raw = [
      line('smoke', 'Run tests', '2026-07-24T21:19:54.2638189Z', 'bun test v1.3'),
      line('smoke', 'Run tests', '2026-07-24T21:19:55.0752376Z', '(pass) one'),
      line('smoke', 'Run tests', '2026-07-24T21:19:55.0764041Z', '(pass) two'),
    ].join('\n')
    const out = renderRunLog(raw)
    expect(out).not.toBeNull()
    expect(out).toContain('## smoke › Run tests')
    expect(out).not.toContain('2026-07-24T21:19:54')
    // The prefix appears once, not once per line.
    expect(out?.match(/smoke/g)).toHaveLength(1)
  })

  test('drops the actions group markers and ANSI escapes', () => {
    const raw = [
      line('j', 's', '2026-07-24T21:19:54.0000000Z', '##[group]Run bun test'),
      line('j', 's', '2026-07-24T21:19:54.0000001Z', '\u001b[36;1mbun test\u001b[0m'),
    ].join('\n')
    const out = renderRunLog(raw)
    expect(out).not.toContain('##[group]')
    expect(out).toContain('bun test')
    expect(out).not.toContain('\u001b[36;1m')
  })

  test('keeps the tail when a log is still oversized, because failures are last', () => {
    const raw = Array.from({ length: 400 }, (_, i) =>
      line('j', 's', '2026-07-24T21:19:54.0000000Z', `step ${i}`),
    ).join('\n')
    const out = renderRunLog(raw) ?? ''
    expect(out).toContain('step 399')
    expect(out).not.toContain('step 10 ')
    expect(out).toContain('earlier log lines omitted')
  })

  test('declines a `gh run list` table, which is also tab-separated', () => {
    // The timestamp, not the tabs, is what makes a line a log line.
    expect(renderRunLog('completed\tsuccess\tCI\tmain\tpush\n')).toBeNull()
    expect(renderRunLog('just some text')).toBeNull()
  })
})

describe('git status rendering', () => {
  test('groups an untracked explosion by directory', () => {
    const lines = Array.from(
      { length: 40 },
      (_, i) => `?? build/artifacts/file-${i}.js`,
    )
    const raw = [' M src/a.ts', ...lines].join('\n')
    const out = renderStatusShort(raw)
    expect(out).toContain(' M src/a.ts')
    expect(out).toContain('40 untracked files')
    expect(out).toContain('build/artifacts/ (40 files)')
  })

  test('leaves a small status alone', () => {
    const raw = [' M src/a.ts', '?? new.ts'].join('\n')
    expect(renderStatusShort(raw)).toBeNull()
  })

  test('declines long-form status output', () => {
    const raw = 'On branch main\nnothing to commit, working tree clean'
    expect(renderStatusShort(raw)).toBeNull()
  })
})

describe('watch routing', () => {
  test('a stack of `gh pr checks --watch` refreshes collapses to the last', () => {
    const collapsed = summarizeGitOutput('gh pr checks 72 --watch', PR_CHECKS_WATCH)
    expect(collapsed).not.toBe(PR_CHECKS_WATCH)
    expect(collapsed).toContain('earlier refreshes omitted')
    expect(collapsed).toContain(PR_CHECKS_POLL)
    expect(collapsed.length).toBeLessThanOrEqual(PR_CHECKS_WATCH.length * NO_WIN_RATIO)
  })

  test('`gh run watch` gets the same treatment', () => {
    expect(summarizeGitOutput('gh run watch 31442753617', RUN_WATCH)).toContain(
      'earlier refreshes omitted',
    )
  })

  test('a single `gh pr checks` pass is left alone', () => {
    // No `--watch` needed to route here, and nothing to collapse when there is
    // only one refresh.
    expect(summarizeGitOutput('gh pr checks 72', PR_CHECKS_POLL)).toBe(PR_CHECKS_POLL)
  })

  test('a `gh run view` log is NOT routed to the watch collapser', () => {
    // The collapser cannot tell a log from a one-check watch by shape — a log
    // has the same job name on every line — so the routing is the guard. If
    // this ever returns one line, `rendererFor` has been widened wrongly.
    const log = Array.from(
      { length: 5 },
      (_, i) =>
        `smoke-and-tests\tRun tests\t2026-07-24T21:19:5${i}.2638189Z line number ${i}`,
    ).join('\n')
    const rendered = summarizeGitOutput('gh run view 1 --log', log)
    expect(rendered).toContain('line number 0')
    expect(rendered).toContain('line number 4')
  })
})
