import { describe, expect, test } from 'bun:test'
import { hiddenPipeExit, interpretCommandResult, isQueryAnswer } from 'src/tools/BashTool/commandSemantics.js'

// Pins the exit-code reading BashTool.tsx applies to every command. The table
// rows, the "last segment decides" rule (with its two 12-01 census exceptions)
// and the default are the whole surface. stderr is read by no rule, stdout only
// by the `ls` and `git`/`gh` rows; those rows, and the 12-18 census rules —
// the last statement decides, a loop by its body, an `&&` run of queries is
// their answer — are pinned in commandSemantics.census1218.test.ts. The
// statuses of a pipeline's earlier commands (hiddenPipeExit) are at the end.

const ok = { isError: false, message: undefined }
const failed = (code: number) => ({
  isError: true,
  message: `Command failed with exit code ${code}`,
})

function read(command: string, exitCode: number, stdout = '', stderr = '') {
  return interpretCommandResult(command, exitCode, stdout, stderr)
}

describe('default semantic (a command with no table row)', () => {
  test('exit 0 is success with no message', () => {
    expect(read('ls -la', 0)).toStrictEqual(ok)
  })

  test('any non-zero exit is an error naming the code', () => {
    expect(read('ls nope', 1)).toStrictEqual(failed(1))
    expect(read('ls nope', 2)).toStrictEqual(failed(2))
    expect(read('make', 127)).toStrictEqual(failed(127))
    expect(read('sleep 9', 130)).toStrictEqual(failed(130))
  })

  test('an empty command falls to the default', () => {
    expect(read('', 0)).toStrictEqual(ok)
    expect(read('', 1)).toStrictEqual(failed(1))
  })

  test('the table is matched by exact name, not by path or case', () => {
    expect(read('/usr/bin/grep x f', 1)).toStrictEqual(failed(1))
    expect(read('GREP x f', 1)).toStrictEqual(failed(1))
    expect(read('mygrep x f', 1)).toStrictEqual(failed(1))
  })
})

describe('table rows', () => {
  const rows: Array<[string, string, string]> = [
    ['grep', 'grep -n foo src/a.ts', 'No matches found'],
    ['egrep', 'egrep "a|b" src/a.ts', 'No matches found'],
    ['fgrep', 'fgrep a.b src/a.ts', 'No matches found'],
    ['rg', 'rg foo src', 'No matches found'],
    ['find', 'find / -name x', 'Some directories were inaccessible'],
    ['diff', 'diff a.txt b.txt', 'Files differ'],
    ['test', 'test -f missing', 'Condition is false'],
    ['[', '[ -f missing ]', 'Condition is false'],
    ['pgrep', 'pgrep -f nothing-running', 'No process matched'],
    ['printenv', 'printenv NOPE', 'A named variable is not set'],
  ]

  for (const [name, command, oneMessage] of rows) {
    describe(name, () => {
      test('exit 0 is success with no message', () => {
        expect(read(command, 0)).toStrictEqual(ok)
      })

      test(`exit 1 is an answer: "${oneMessage}"`, () => {
        expect(read(command, 1)).toStrictEqual({
          isError: false,
          message: oneMessage,
        })
      })

      test('exit 2 and above are errors with no message', () => {
        expect(read(command, 2)).toStrictEqual({
          isError: true,
          message: undefined,
        })
        expect(read(command, 3)).toStrictEqual({
          isError: true,
          message: undefined,
        })
        expect(read(command, 130)).toStrictEqual({
          isError: true,
          message: undefined,
        })
      })
    })
  }

  test('xargs of a search: 123, or 1 on BSD, is a run that matched nothing; of anything else, a failure', () => {
    for (const exit of [1, 123]) {
      expect(read('xargs grep -n foo', exit)).toStrictEqual({ isError: false, message: 'No matches found' })
      expect(read('xargs -0 rm', exit)).toStrictEqual(failed(exit))
    }
    expect(read('xargs grep -n foo', 127)).toStrictEqual(failed(127))
  })

  test('wc, head, tail and cat have no row and use the default', () => {
    for (const command of ['wc -l f', 'head -5 f', 'tail f', 'cat f']) {
      expect(read(command, 0)).toStrictEqual(ok)
      expect(read(command, 1)).toStrictEqual(failed(1))
    }
  })

  test('which: exits below 126 count the missing names; 126 and above are errors', () => {
    const missing = { isError: false, message: 'Some names were not found' }
    expect(read('which bun', 0)).toStrictEqual(ok)
    expect(read('which nope-binary', 1)).toStrictEqual(missing)
    expect(read('which a b c', 3)).toStrictEqual(missing)
    expect(read('which a', 125)).toStrictEqual(missing)
    expect(read('which a', 126)).toStrictEqual({ isError: true, message: undefined })
    expect(read('which a', 127)).toStrictEqual({ isError: true, message: undefined })
  })
})

describe('the last segment decides', () => {
  test('a pipeline ending in grep reads grep semantics', () => {
    expect(read('cat f | grep x', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
  })

  test('a pipeline starting with grep reads its last command', () => {
    expect(read('grep x f | wc -l', 1)).toStrictEqual(failed(1))
  })

  test('&&, || and ; chains read their last command', () => {
    expect(read('cd src && grep -r x .', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
    expect(read('false || diff a b', 1)).toStrictEqual({
      isError: false,
      message: 'Files differ',
    })
    expect(read('grep x f; ls', 1)).toStrictEqual(failed(1))
  })

  test('an echo, printf, true or : ending a && run leaves the status to the one command before it', () => {
    const differ = { isError: false, message: 'Files differ' }
    expect(read('diff a b && echo same', 1)).toStrictEqual(differ)
    expect(read('diff a b && printf ok && true && :', 1)).toStrictEqual(differ)
    expect(read('diff a b && echo same', 2)).toStrictEqual({ isError: true, message: undefined })
  })

  test('a trailing echo after two commands, or after ; or ||, still takes the default', () => {
    expect(read('cd d && diff a b && echo same', 1)).toStrictEqual(failed(1))
    expect(read('diff a b; echo done', 1)).toStrictEqual(failed(1))
    expect(read('diff a b || echo differ', 1)).toStrictEqual(failed(1))
    expect(read('diff a b | cat && echo same', 1)).toStrictEqual(failed(1))
  })

  test('a process substitution belongs to the command it feeds', () => {
    const differ = { isError: false, message: 'Files differ' }
    expect(read('diff <(sort a) <(sort b)', 1)).toStrictEqual(differ)
    expect(read('diff <(sort a | uniq) <(sort b; ls)', 1)).toStrictEqual(differ)
    expect(read('diff <(sort a) <(sort b) && echo same', 1)).toStrictEqual(differ)
    expect(read('echo $(diff a b)', 1)).toStrictEqual(failed(1))
  })

  test('each neutral tail on its own leaves the status to the command before it', () => {
    const differ = { isError: false, message: 'Files differ' }
    for (const tail of ['echo same', "printf 'same\\n'", 'true', ':']) {
      expect(read(`diff a b && ${tail}`, 1)).toStrictEqual(differ)
    }
    // A command that can fail is not neutral, and neither is a tail after `;`.
    expect(read('diff a b && cat f', 1)).toStrictEqual(failed(1))
    expect(read('diff a b; true', 1)).toStrictEqual(failed(1))
  })

  test('|| reads its last command, which ran only if the one before failed', () => {
    expect(read('grep x f || grep y f', 1)).toStrictEqual({ isError: false, message: 'No matches found' })
    expect(read('grep x f || rm y', 1)).toStrictEqual(failed(1))
  })

  test('& and |& join commands like ; and |', () => {
    expect(read('make & grep x f', 1)).toStrictEqual({ isError: false, message: 'No matches found' })
    expect(read('grep x f & make', 1)).toStrictEqual(failed(1))
    expect(read('make |& grep error', 1)).toStrictEqual({ isError: false, message: 'No matches found' })
    expect(read('diff a b |& cat', 1)).toStrictEqual(failed(1))
  })

  test('a nested process substitution still belongs to the outer command', () => {
    const differ = { isError: false, message: 'Files differ' }
    expect(read('diff <(sort <(cat a)) b', 1)).toStrictEqual(differ)
    expect(read('diff <(sort <(cat a) | uniq) <(sort b) && echo same', 1)).toStrictEqual(differ)
    expect(read('diff <(sort a) b', 1)).toStrictEqual(differ)
    // Across a newline the next word is a command of its own.
    expect(read('diff <(sort a) <(sort b)\nls', 1)).toStrictEqual(failed(1))
  })

  test('an output process substitution is a redirect target or an argument, not a command', () => {
    const noMatch = { isError: false, message: 'No matches found' }
    expect(read('grep x f > >(tee log)', 1)).toStrictEqual(noMatch)
    expect(read('grep x f | tee >(wc -l)', 1)).toStrictEqual(failed(1))
    expect(read('diff a b > >(tee log) && echo same', 1)).toStrictEqual({ isError: false, message: 'Files differ' })
    // The command after the substitution is a command, not the redirect's target.
    expect(read('grep x f > >(tee log) && rm y', 1)).toStrictEqual(failed(1))
  })

  test('a # comment is not a command', () => {
    const noMatch = { isError: false, message: 'No matches found' }
    expect(read('grep x f # look for x', 1)).toStrictEqual(noMatch)
    expect(read('# look for x\ngrep x f', 1)).toStrictEqual(noMatch)
    expect(read('diff a b && echo same # compare', 1)).toStrictEqual({ isError: false, message: 'Files differ' })
    // The comment ends at its newline: what follows is the next command.
    expect(read('grep x f # look for x\nrm y', 1)).toStrictEqual(failed(1))
    expect(read('# one\n# two\ngrep x f && echo found', 1)).toStrictEqual(noMatch)
    // Nor does it end the line in the grep's place.
    expect(read('grep x f\n# no match is fine', 1)).toStrictEqual(noMatch)
  })

  test('a newline separates commands, and a redirect target is not one', () => {
    expect(read('ls\ngrep x f', 1)).toStrictEqual({ isError: false, message: 'No matches found' })
    expect(read('grep x f\nls', 1)).toStrictEqual(failed(1))
    expect(read('grep x f > /dev/null 2>&1', 1)).toStrictEqual({ isError: false, message: 'No matches found' })
    expect(read('grep x < f', 1)).toStrictEqual({ isError: false, message: 'No matches found' })
    // On a multi-line command a word after a word starts a command, so only
    // the redirection rule keeps `>` and its target out of the list.
    expect(read('ls\ngrep x f > /dev/null', 1)).toStrictEqual({ isError: false, message: 'No matches found' })
  })

  test('a subshell reads as no table command', () => {
    expect(read('(cd d && grep x f)', 1)).toStrictEqual(failed(1))
  })

  test('leading whitespace and a stripped redirect keep the command', () => {
    expect(read('   grep x f', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
    expect(read('grep x f 2>/dev/null', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
    expect(read('rg x 2>&1', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
  })

  test('a leading env assignment hides the command from the table', () => {
    expect(read('LC_ALL=C grep x f', 1)).toStrictEqual(failed(1))
  })
})

describe('stdout and stderr', () => {
  test('are not read by a row that does not ask for them', () => {
    expect(read('grep x f', 1, 'x', 'grep: f: No such file')).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
    expect(read('cat f', 0, '', 'error: boom')).toStrictEqual(ok)
    expect(read('cat f', 1, 'all good', '')).toStrictEqual(failed(1))
  })
})

// The Git tool's grammar refuses a `$`, since it runs what it accepts byte for
// byte; the Bash row asks it only which subcommand and flags the read has.
describe('a git or gh read with a shell expansion in an argument', () => {
  test('a `$` bare, in double quotes or in single quotes still reads as the read it is', () => {
    for (const command of ['git grep -n "$PAT" -- $DIR', "git grep -n \"a\\.b$c\" 'd$e'", 'cd $S && git check-ignore -v "$f"']) {
      expect(read(command, 1).isError).toBe(false)
      expect(isQueryAnswer(command, 1)).toBe(true)
    }
  })

  test('a subcommand from a variable is no read, and a write is never an answer', () => {
    expect(read('git $SUB x', 1)).toStrictEqual(failed(1))
    expect(read('git commit -m "$MSG"', 1)).toStrictEqual(failed(1))
  })
})

describe('isQueryAnswer — the real exit gates judge (then, the response-chain guard)', () => {
  test('a query row\'s non-error exit is its answer', () => {
    for (const command of ['grep x f', 'rg x', 'diff a b', 'test -f x', '[ -f x ]', 'pgrep x', 'printenv NOPE', 'which nope']) {
      expect(isQueryAnswer(command, 1)).toBe(true)
    }
    expect(isQueryAnswer('which a b c', 3)).toBe(true)
  })

  test('find is not a query: its exit 1 may be a -delete or -exec that did not happen', () => {
    expect(isQueryAnswer('find . -name x -delete', 1)).toBe(false)
    expect(isQueryAnswer("find ./d -name '*.tmp' -delete && echo cleaned", 1)).toBe(false)
  })

  test('exit 0, an error exit, and a command with no row are never an answer', () => {
    expect(isQueryAnswer('grep x f', 0)).toBe(false)
    expect(isQueryAnswer('grep x f', 2)).toBe(false)
    expect(isQueryAnswer('which a', 126)).toBe(false)
    expect(isQueryAnswer('bun test', 1)).toBe(false)
    expect(isQueryAnswer('rm -r d', 1)).toBe(false)
  })

  test('judged on the exit-determining command, like the verdict', () => {
    expect(isQueryAnswer('test -f out && echo ok', 1)).toBe(true)
    expect(isQueryAnswer('touch m && printenv NOPE', 1)).toBe(true)
    expect(isQueryAnswer('grep x f | wc -l', 1)).toBe(false)
  })
})

// census 12-18: nothing sets pipefail, so a piped line exits with its last
// command's status and `bun test 2>&1 | grep -E 'pass|fail'` over a red run
// exited 0. The shell's record of the last pipeline (ExecResult.pipeStatus)
// gives the earlier commands' statuses back.
describe('hiddenPipeExit — an earlier command of the last pipeline that failed', () => {
  test('linux 56ab0905: a red runner behind a grep is a failure, not an answer', () => {
    expect(hiddenPipeExit(`bun test x 2>&1 | grep -E 'pass|fail'`, [1, 0])).toEqual({ code: 1, answer: false, command: 'bun test' })
    expect(hiddenPipeExit('cd /tmp && bun test | grep fail', [1, 0])).toEqual({ code: 1, answer: false, command: 'bun test' })
    expect(hiddenPipeExit('bun test 2>&1 |& tee log | grep fail', [1, 0, 0])).toEqual({ code: 1, answer: false, command: 'bun test' })
    expect(hiddenPipeExit('make; bun test | head -5', [2, 0])).toEqual({ code: 2, answer: false, command: 'bun test' })
    expect(hiddenPipeExit('git log nosuchref | head -2', [128, 0])).toEqual({ code: 128, answer: false, command: 'git log' })
  })

  test("a query's exit is its answer, read by the query's own row", () => {
    expect(hiddenPipeExit("printf 'a\\n' | grep zz | wc -l", [0, 1, 0])).toEqual({ code: 1, answer: true })
    expect(hiddenPipeExit('diff <(sort a) <(sort b) | head', [1, 0])).toEqual({ code: 1, answer: true })
    expect(hiddenPipeExit('git grep nope | wc -l', [1, 0])).toEqual({ code: 1, answer: true })
    expect(hiddenPipeExit('for f in a b; do cat $f; done | grep x | wc -l', [0, 1, 0])).toEqual({ code: 1, answer: true })
  })

  // merge-base --is-ancestor exit 1 is no error, but not a query either: the
  // writes queued behind its "no" must not run.
  test("a condition's no behind a pipe is a failure, not an answer", () => {
    expect(hiddenPipeExit('git merge-base --is-ancestor A B | cat', [1, 0])).toEqual({ code: 1, answer: false, command: 'git merge-base' })
    // The rows a `head` leaves may all have passed.
    expect(hiddenPipeExit('gh pr checks 4 | head -1', [1, 0], 'unit\tpass\t5m48s\thttps://github.com/o/r/actions/runs/1/job/2\n')).toEqual({
      code: 1,
      answer: false,
      command: 'gh pr checks',
    })
  })

  // It may have left a `-delete` undone, so it stops what comes next.
  test('a find that could not read a directory is no answer, and no failure to name', () => {
    expect(hiddenPipeExit('find / -name x 2>/dev/null | head -5', [1, 0])).toEqual({ code: 1, answer: false })
    expect(hiddenPipeExit('find / -name x | bun test | cat', [1, 2, 0])).toEqual({ code: 2, answer: false, command: 'bun test' })
    expect(hiddenPipeExit('grep zz f | find / -name x | cat', [1, 1, 0])).toEqual({ code: 1, answer: false })
  })

  // The shell's own `test` exits 1 to say "false". A script of that name has failed.
  test.each(['./scripts/test', 'script/test', 'hatch run test', 'pdm run test', 'pipenv run test'])('a `test` that is a script: %s', script => {
    expect(hiddenPipeExit(`${script} 2>&1 | tail -5`, [1, 0])).toEqual({ code: 1, answer: false, command: 'test' })
  })

  test('where two pipelines could be the one that ran, the worst of them and no name', () => {
    expect(hiddenPipeExit("ls | head -2 && ./check 2>&1 | grep '^error'", [1, 1])).toEqual({ code: 1, answer: false })
    expect(hiddenPipeExit("./check | grep '^error' && grep a f | grep b", [1, 1])).toEqual({ code: 1, answer: false })
    expect(hiddenPipeExit('grep a f | grep b && grep c f | grep d', [1, 1])).toEqual({ code: 1, answer: true })
  })

  test('a failure wins over an answer before it', () => {
    expect(hiddenPipeExit('grep zz f | bun test | cat', [1, 2, 0])).toEqual({ code: 2, answer: false, command: 'bun test' })
    expect(hiddenPipeExit('bun test | grep zz | cat', [1, 1, 0])).toEqual({ code: 1, answer: false, command: 'bun test' })
  })

  test("the reader's cut is no failure: SIGPIPE, and a 120 (python's EPIPE) right before head", () => {
    expect(hiddenPipeExit('yes | head -1', [141, 0])).toBeUndefined()
    expect(hiddenPipeExit('python3 gen.py | head -1', [120, 0])).toBeUndefined()
    expect(hiddenPipeExit('python3 gen.py | tail -1', [120, 0])).toEqual({ code: 120, answer: false, command: 'python3 gen.py' })
    expect(hiddenPipeExit('python3 gen.py | grep x | head -1', [120, 0, 0])).toEqual({ code: 120, answer: false, command: 'python3 gen.py' })
    expect(hiddenPipeExit('echo a | cat', [0, 0])).toBeUndefined()
  })

  test('an xargs whose command head cut off (125) is no failure; a docker 125 is', () => {
    expect(hiddenPipeExit('seq 1 100000 | xargs -n1 echo | head -1', [141, 125, 0])).toBeUndefined()
    expect(hiddenPipeExit('ls | xargs -n1 echo | sort', [0, 125, 0])).toEqual({ code: 125, answer: false, command: 'xargs -n1' })
    expect(hiddenPipeExit('docker run img | head -5', [125, 0])).toEqual({ code: 125, answer: false, command: 'docker run' })
  })

  test("the last status is the line's own, which the verdict already read", () => {
    expect(hiddenPipeExit('cat f | grep x', [0, 1])).toBeUndefined()
    expect(hiddenPipeExit('cat f | bun test', [0, 1])).toBeUndefined()
  })

  test('statuses that do not fit the last pipeline are not guessed at', () => {
    expect(hiddenPipeExit('false | true; sleep 0 &', [1, 0])).toBeUndefined()
    expect(hiddenPipeExit('for i in 1; do false | true; done', [1, 0])).toBeUndefined()
    expect(hiddenPipeExit('{ false | true; }', [1, 0])).toBeUndefined()
    expect(hiddenPipeExit('a | b | c', [1, 0])).toBeUndefined()
    expect(hiddenPipeExit('true | true; false', [1])).toBeUndefined()
    expect(hiddenPipeExit('a | b', undefined)).toBeUndefined()
    expect(hiddenPipeExit('', [1, 0])).toBeUndefined()
  })
})

describe('result shape', () => {
  test('carries exactly isError and message', () => {
    expect(Object.keys(read('grep x f', 1)).sort()).toEqual([
      'isError',
      'message',
    ])
    expect(Object.keys(read('ls', 0)).sort()).toEqual(['isError', 'message'])
  })
})
