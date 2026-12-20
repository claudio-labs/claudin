// The 2026-12-12..18 census, Bash side: a query's non-zero exit came back as
// a tool error — 28 of the 62 exit-1/2 error rows on Linux, 17 of 108 on the
// Mac. Three causes: a loop reads as `do`/`done`, so every loop fell to the
// default; the `&& echo` strip ran over the whole line instead of its last
// statement; and the table had no row for cmp, `command -v`, a partial `ls`,
// or git/gh, whose exits the Git tool already reads (GitTool/errors.ts
// `readOnlyAnswer`). Commands are the corpus ones, shortened. Each
// `census 12-18` test is red on main; each control pins an exit that must stay
// an error, or a leniency that must stay.
import { describe, expect, test } from 'bun:test'

import { interpretCommandResult, isQueryAnswer } from 'src/tools/BashTool/commandSemantics.js'

const isError = (command: string, exitCode: number, stdout = '') =>
  interpretCommandResult(command, exitCode, stdout, '').isError

// The third argument is new with the fix (BashTool passes rawStdout, which the
// `ls` rule reads); today it is ignored. Drop the cast once the signature has it.
const answer = (command: string, exitCode: number, stdout = '') =>
  (isQueryAnswer as (command: string, exitCode: number, stdout?: string) => boolean)(command, exitCode, stdout)

describe("loops: the body's last statement decides", () => {
  const cases: Array<[string, string]> = [
    [
      'linux ecc9a525 4631: for … do echo; diff a b; done',
      'cd out && for f in Bash Read; do echo "===== $f"; diff cc-2.1.332/tools/$f.txt cc-2.1.352/tools/$f.txt; done',
    ],
    [
      'linux 08c613e1 3769: for … do echo; diff m-$f n-$f; done',
      'cd cdl && for f in cache-control.html dnssec.js; do echo "=== $f"; diff m-$f n-$f; done',
    ],
    [
      'linux dbda1102 9241: for … do echo; grep -n …; done',
      'for f in src/a.test.ts src/b.test.ts; do echo "=== $f"; grep -n "AgentTool\\.tsx" $f; done',
    ],
    [
      'linux 64b47fe7 13076: for … do echo; grep -n …; done (multi-line body)',
      'for f in go kotlin; do\n  echo "== $f"\n  grep -n "^import" src/x/$f.test.ts\ndone',
    ],
    [
      'mac 33edafa9 1388: for … do printf; grep -c …; done',
      "for f in e2e-bayt-2.log e2e-nonroot.log; do printf '%s: ' $f; grep -c 'CassetteMiss' $S/$f; done",
    ],
    [
      'linux dbda1102 11488: for … do echo; rg -n …; done',
      'for f in data/set fs/x; do echo "=== $f"; rg -n "from" "src/shared/$f.ts" -o | head -20; rg -n "import" "src/shared/$f.ts" -o; done',
    ],
    [
      'linux dbda1102 8739: for … do a=$(grep -c); [ … ] && echo …; done',
      'for f in $T $H; do a=$(grep -c "fetch" $f); [ "$a" != "0" ] && echo "$f set=$a"; done',
    ],
    [
      'linux dbda1102 8806: for c in $(git log); do p=$(…); [ -n "$p" ] && echo; done',
      'for c in $(git log --reverse --format=%h main..HEAD); do p=$(git show --name-only $c | grep -E "^src/"); [ -n "$p" ] && echo "$c: $p"; done',
    ],
    [
      'linux dbda1102 9529: nested for … done; cmp a b && echo identical; done',
      'for F in NONE A; do for T in before after; do (bun test x > $S/d-$T.log 2>&1); done; cmp $S/dump-before-$F.txt $S/dump-after-$F.txt && echo "  $F: byte-identical"; done',
    ],
    ['while read …; do grep …; done < list', 'while read l; do grep -n "$l" f; done < list'],
    ['for … do [ -f $f ] && echo $f; done 2>/dev/null', 'for f in a b; do [ -f $f ] && echo $f; done 2>/dev/null'],
  ]
  for (const [name, command] of cases) {
    test(`census 12-18: ${name}`, () => {
      expect(isError(command, 1, 'some output\n')).toBe(false)
      expect(answer(command, 1)).toBe(true)
    })
  }
})

describe('the line exits with its last statement', () => {
  test('census 12-18: linux 4bde8f6a 5043: …; done; [ "$p" -le 1 ] && echo "NOT an ancestor"', () => {
    const command =
      'p=$$; while [ "$p" -gt 1 ]; do p=$(awk \'{print $4}\' /proc/$p/stat); done; [ "$p" -le 1 ] && echo "55318 is NOT an ancestor"'
    expect(isError(command, 1)).toBe(false)
    expect(answer(command, 1)).toBe(true)
  })

  test("census 12-18: make; diff a b && echo same — `;` discards make's status, so exit 1 is diff's", () => {
    expect(isError('make; diff a b && echo same', 1)).toBe(false)
    expect(answer('make; diff a b && echo same', 1)).toBe(true)
  })

  test('a trailing & ends a statement: make & diff a b && echo same exits 1 with diff', () => {
    expect(isError('make & diff a b && echo same', 1)).toBe(false)
    expect(answer('make & diff a b && echo same', 1)).toBe(true)
  })

  test('census 12-18: linux dbda1102 8792/8811: an && run of tests only, ending in echo, is their answer', () => {
    expect(isError('[ "$c" = 0 ] && [ "$w" != 0 ] && echo "$f writes?=$w"', 1)).toBe(false)
    expect(answer('[ "$c" = 0 ] && [ "$w" != 0 ] && echo "$f writes?=$w"', 1)).toBe(true)
    const loop =
      'for f in $T $H; do s=$(grep -c "spyOn(" $f); r=$(grep -cE "mockRestore" $f); [ "$s" -gt 0 ] && [ "$r" -eq 0 ] && echo "$f spyOn=$s restore=$r"; done'
    expect(isError(loop, 1)).toBe(false)
    expect(answer(loop, 1)).toBe(true)
  })
})

describe('table rows', () => {
  test('census 12-18: cmp a b exit 1 is "Files differ", like diff', () => {
    expect(interpretCommandResult('cmp a.bin b.bin', 1, '', '')).toEqual({ isError: false, message: 'Files differ' })
    expect(answer('cmp a.bin b.bin', 1)).toBe(true)
  })

  test('census 12-18: command -v rtk / command -V rtk exit 1 is "not found"', () => {
    for (const command of ['command -v rtk', 'command -V rtk']) {
      expect(isError(command, 1)).toBe(false)
      expect(answer(command, 1)).toBe(true)
    }
  })

  test('census 12-18: linux dbda1102 8413: ls a/*.test.* b/*.test.* 2>/dev/null exit 2 with a listing', () => {
    const command = 'ls src/permissions/autoMode*.test.* src/platform/useSettingsChange*.test.* 2>/dev/null'
    const listing = 'src/permissions/autoModeGate.test.ts\n'
    expect(isError(command, 2, listing)).toBe(false)
    expect(answer(command, 2, listing)).toBe(true)
  })

  test('census 12-18: mac 71b4a902 6460: ls a b (BSD exit 1, stderr merged) with one path listed', () => {
    const command = 'ls app/v2/__init__.py tests/services/__init__.py'
    const out = 'ls: tests/services/__init__.py: No such file or directory\napp/v2/__init__.py\n'
    expect(isError(command, 1, out)).toBe(false)
    expect(answer(command, 1, out)).toBe(true)
  })
})

// The Bash `git`/`gh` row delegates to the Git tool's reading of the same
// exit (readOnlyAnswer), for a segment the git grammar calls read-only. A
// QUERY's exit is its answer; a CONDITION's "no" (merge-base --is-ancestor,
// diff --quiet, a failed CI check) is not an error either, but must still stop
// the writes queued behind it, so isQueryAnswer stays false for it.
describe('git and gh segments read as the Git tool reads them', () => {
  test('census 12-18: linux 64b47fe7 14995 / mac 417baa51 8985: git check-ignore -v exit 1 is "not ignored"', () => {
    const linux = 'git status --short; git check-ignore -v src/x.test.ts'
    const mac = 'head -12 uv.lock; ls -a | head -20; git check-ignore -v .venv'
    for (const command of ['git check-ignore -v f', linux, mac]) {
      expect(isError(command, 1, '?? src/x.test.ts\n')).toBe(false)
      expect(answer(command, 1, '?? src/x.test.ts\n')).toBe(true)
    }
  })

  test('census 12-18: git grep exit 1 is "no matches"', () => {
    expect(isError('git grep -n needle', 1)).toBe(false)
    expect(answer('git grep -n needle', 1)).toBe(true)
  })

  // The grammar refuses an unescaped `$`, so the row escapes each one first.
  // The tokenizer has resolved the line's own escapes (`\\` to `\`, `\$` to
  // `$`): a search for the literal text `\$HOME` reaches the row as `"\$HOME"`,
  // and its `\$` is copied as a pair, not escaped again into `\\$` — a
  // backslash and an expansion, which the grammar refuses.
  test('git grep -n "\\\\\\$HOME" f (the literal text \\$HOME) exit 1 is "no matches": a backslash pair is copied whole', () => {
    expect(isError('git grep -n "\\\\\\$HOME" f', 1)).toBe(false)
    expect(answer('git grep -n "\\\\\\$HOME" f', 1)).toBe(true)
  })

  test('census 12-18: linux 08c613e1 3860: git diff --no-index a b exit 1 with a diff is "they differ"', () => {
    const diff = 'diff --git a/m b/h\n--- a/m\n+++ b/h\n@@ -1 +1 @@\n-x\n+y\n'
    for (const command of [
      'git diff --no-index $S/main-shared.js web/static/shared.js',
      'diff <(cat h) m | head -5; git diff --no-index --stat m h',
    ]) {
      expect(isError(command, 1, diff)).toBe(false)
      expect(answer(command, 1, diff)).toBe(true)
    }
  })

  test('census 12-18: mac 7e35c2ef 5240: git merge-base --is-ancestor exit 1 is not an error, but still stops writes', () => {
    const corpus =
      "printf '%s\\n' '--- is #13490 at the tip?'; git log --oneline -3 origin/x; git merge-base --is-ancestor 7d07e83da1 origin/x && echo \"#13490 is built on #13337's head\""
    for (const command of ['git merge-base --is-ancestor A B', corpus]) {
      expect(isError(command, 1, 'log\n')).toBe(false)
      expect(answer(command, 1, 'log\n')).toBe(false)
    }
  })

  test('census 12-18: git diff --quiet / --exit-code exit 1 reads like merge-base: no error, still stops writes', () => {
    for (const command of ['git diff --quiet', 'git diff --exit-code -- src']) {
      expect(isError(command, 1)).toBe(false)
      expect(answer(command, 1)).toBe(false)
    }
  })

  test('census 12-18: gh pr checks exit 1 with a failed row is the state of CI, and still stops writes', () => {
    const rows = 'build\tfail\t1m2s\thttps://github.com/o/r/actions/runs/123/job/456\t\nlint\tpass\t20s\thttps://github.com/o/r/actions/runs/123/job/457\t\n'
    expect(isError('gh pr checks 4', 1, rows)).toBe(false)
    expect(answer('gh pr checks 4', 1, rows)).toBe(false)
  })
})

describe('controls', () => {
  test('cd missing && grep x f exit 1 stays lenient (12-01 E1: cd and grep are not told apart)', () => {
    expect(isError('cd missing && grep x f', 1)).toBe(false)
  })

  test('cd d && diff a b && echo same and make && diff a b && echo same stay errors (which one failed is a guess)', () => {
    expect(isError('cd d && diff a b && echo same', 1)).toBe(true)
    expect(isError('make && diff a b && echo same', 1)).toBe(true)
  })

  test('an && run with a write before the echo stays an error, even after a test', () => {
    expect(isError('[ -f a ] && rm a && echo gone', 1)).toBe(true)
    expect(answer('[ -f a ] && rm a && echo gone', 1)).toBe(false)
  })

  test('a loop whose last body command is bun test stays an error', () => {
    const command = 'for f in a b; do echo "== $f"; bun test $f; done'
    expect(isError(command, 1)).toBe(true)
    expect(answer(command, 1)).toBe(false)
  })

  test('a loop piped into another command reads that command', () => {
    expect(isError('for f in a b; do grep -c x $f; done | sort', 1)).toBe(true)
  })

  test('if … fi is not looked into', () => {
    expect(isError('if [ -f x ]; then grep a x; fi', 1)).toBe(true)
  })

  test('ls … 2>/dev/null exit 2 with empty stdout, and ls -d /x 2>&1 with only an ls: line, stay errors', () => {
    expect(isError('ls biome.json* .eslintrc* eslint.config.* 2>/dev/null', 2, '')).toBe(true)
    expect(answer('ls biome.json* .eslintrc* eslint.config.* 2>/dev/null', 2, '')).toBe(false)
    const missing = "ls: cannot access '/etc/claude-code': No such file or directory\n"
    expect(isError('ls -d /etc/claude-code 2>&1', 2, missing)).toBe(true)
    expect(answer('ls -d /etc/claude-code 2>&1', 2, missing)).toBe(false)
  })

  test('grep exit 2 stays an error, also inside a loop and after ;', () => {
    expect(isError('grep x missing', 2)).toBe(true)
    expect(isError('for f in a b; do grep x $f; done', 2)).toBe(true)
    expect(isError("cd w; grep -n 'mise' ~/.zshrc ~/.zprofile ~/.zshenv 2>/dev/null", 2)).toBe(true)
  })

  test('command make (not -v) keeps the default', () => {
    expect(isError('command make', 1)).toBe(true)
  })

  test('git push and git diff a b exit 1, and merge-base exit 128, stay errors', () => {
    expect(isError('git push origin main', 1)).toBe(true)
    expect(isError('git diff a b', 1)).toBe(true)
    expect(isError('git merge-base --is-ancestor A B', 128)).toBe(true)
  })

  // "no upstream" is an answer for a read (`git log @{u}..`), never for a
  // write: a rebase onto a missing upstream did not happen.
  test("git rebase @{u} exit 128 with fatal: no upstream configured stays an error", () => {
    const out = "fatal: no upstream configured for branch 'feat'\n"
    expect(isError('git rebase @{u}', 128, out)).toBe(true)
    expect(answer('git rebase @{u}', 128, out)).toBe(false)
  })

  test('git grep exit 1 with a fatal: line stays an error (a failed query, not "no match")', () => {
    expect(isError('git grep -n needle', 1, "fatal: ambiguous argument 'nope': unknown revision\n")).toBe(true)
    expect(answer('git grep -n needle', 1, "fatal: ambiguous argument 'nope': unknown revision\n")).toBe(false)
  })
})
