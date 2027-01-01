import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'

import { hasShell, inSubshell, seededDraws, SHELLS } from 'src/platform/bash/__testutils__/realShells.js'
import { whatRuns } from 'src/platform/bash/whatRuns.js'

const textsOf = (source: string): string[] => whatRuns(source, '/w').commands.map(({ text }) => text)

describe('the commands a text runs', () => {
  test.each([
    ['A=1 rm "$x" 2>&1', ['A=1 rm "$x"', 'rm "$x"']],
    ['timeout -k 5 10s nice -n 5 rm x', ['timeout -k 5 10s nice -n 5 rm x', 'nice -n 5 rm x', 'rm x']],
    ['timeout $((60 * 5)) rm x', ['timeout $((60 * 5)) rm x', 'rm x']],
    ['xargs -0n 1 -I{} rm {}', ['xargs -0n 1 -I{} rm {}', 'rm {}']],
    ['sudo --user root -- /bin/rm x', ['sudo --user root -- /bin/rm x', '/bin/rm x', 'rm x']],
    ['"rm" x', ['"rm" x', 'rm x']],
    ['.venv/bin/python x', ['.venv/bin/python x']],
    ['find . -exec a {} \\; -o -exec b {} + -print', ['find . -exec a {} \\; -o -exec b {} + -print', 'a {}', 'b {}']],
    ['bash -eo pipefail -c "cd a; rm x"', ['bash -eo pipefail -c "cd a; rm x"', 'cd a', 'rm x']],
    ["sh -c 'a=1; rm x'", ["sh -c 'a=1; rm x'", 'rm x']],
    // This `-c` is the script's.
    ['bash run.sh -c rm', ['bash run.sh -c rm']],
    ['command -v rm', ['command -v rm']],
    ['exec 2>/dev/null', ['exec']],
    // Names every object has.
    ['constructor x; __proto__', ['constructor x', '__proto__']],
    ['', []],
  ])('%j', (source, commands) => {
    expect(textsOf(source)).toEqual(commands)
  })

  // A model that repeats itself writes these. Each command costs a check.
  test.each(['$(', '"$(', 'env ', 'eval ', 'find . -exec ', '( ', 'if ', 'cd a; '])('%j ten thousand times is read in part', repeated => {
    const source = repeated.repeat(10_000)
    const read = whatRuns(source, '/w').commands.reduce((sum, { text, cwd }) => sum + text.length + cwd.length, 0)
    expect(read).toBeLessThan(40 * source.length)
  })

  test.each([
    ['a long script', `${Array.from({ length: 2_000 }, (_, i) => `echo ${i}`).join('\n')}\nrm x`],
    ['a chain anyone would write', `${'env A=1 '.repeat(8)}rm x`],
    ['one of `find`', `${'find . -exec '.repeat(8)}rm x`],
    ['what nests deeper than calls can', `((${'1+'.repeat(20_000)}1)); rm x`],
    ['a value that doubles', `S=ab; ${'S=$S$S; '.repeat(60)}rm x`],
    ['short commands in a long directory', `cd /t/${'a'.repeat(200)}; ${'ls; '.repeat(200)}rm x`],
  ])('%s is read whole', (_, source) => {
    expect(textsOf(source)).toContain('rm x')
  })

  test('what overflows the parser is no text it reads, and no exception', () => {
    expect(textsOf(`rm x; ${'f() '.repeat(50_000)}`)).toEqual([])
  })
})

test('every redirection of a text, with the path the shell reads', () => {
  const cwd = '/w'
  expect(whatRuns('while read l; do cat "$l" 2>&1; done < "a b" >> $LOG', cwd).redirections).toEqual([
    { operator: '<', target: 'a b', cwd },
    { operator: '>>', target: '$LOG', cwd },
    { operator: '>&', target: '1', cwd },
  ])
  // A block opens its files before its commands run.
  expect(whatRuns('{ cd a; } > f', cwd).redirections).toEqual([{ operator: '>', target: 'f', cwd }])
  expect(whatRuns('cd a; b > c', cwd).redirections).toEqual([{ operator: '>', target: 'c', cwd: '/w/a' }])
})

describe('the directory a command runs in', () => {
  test.each([
    ['cd a; HERE', '/w/a'],
    ['cd a && x || HERE', '/w/a'],
    ['cd /t/x; pushd "../y z"; HERE', '/t/y z'],
    ['command cd -P a; HERE', '/w/a'],
    ['{ cd a; HERE; }', '/w/a'],
    ['S=/t/x; W="$S/y"; cd "${W}/z"; HERE', '/t/x/y/z'],
    ['cd a; (x; HERE)', '/w/a'],
    ['cd a; echo "$(HERE)"', '/w/a'],
    ["cd a; sh -c 'HERE'", '/w/a'],
    ["sh -c 'cd a; HERE'", '/w/a'],
    ['HERE; cd a', '/w'],
    ['(cd a && x); HERE', '/w'],
    ['D="$(cd a && pwd)"; HERE', '/w'],
    ['cd a | x; HERE', '/w'],
    ['x | HERE; cd a', '/w'],
    ['f() { cd a; }; HERE', '/w'],
    ["sh -c 'cd a'; HERE", '/w'],
    ['cd a; cd b; cd -; HERE', '/w/a'],
    ['cd a; cd -; cd -; HERE', '/w/a'],
    ['pushd a; pushd b; popd; HERE', '/w/a'],
    ['pushd a; pushd b; popd; popd; HERE', '/w'],
    ['pushd a; cd b; popd; HERE', '/w'],
    ['cd; HERE', homedir()],
    // Nobody knows, so it is judged from where the shell was.
    ['cd $d; HERE', '/w'],
    ['S=$(x); cd $S/a; HERE', '/w'],
    ['cd a; cd $d; cd -; HERE', '/w/a'],
    ['for d in */; do cd $d; x; cd ..; HERE; done', '/w'],
    ['cd $d; cd /t; cd x; HERE', '/t/x'],
    ['cd -; popd; HERE', '/w'],
    ['if [ -d a ]; then cd a; fi; HERE', '/w'],
  ])('%j: %s', (source, cwd) => {
    const found = whatRuns(source.replace('HERE', 'rm x'), '/w').commands.filter(({ text }) => text === 'rm x')
    expect(found).toEqual([{ text: 'rm x', cwd }])
  })
})

/**
 * `zap` is a program that leaves the directory it ran in behind. Random
 * commands have it where the shell runs it or where it is only a word, and
 * `whatRuns` must list it exactly when it ran, and there. Every branch below is
 * one the shell takes.
 */
describe('a program is listed exactly when the shell runs it, and where', () => {
  /** Any command may stand in these, one of these included. */
  const BLOCKS = [
    'CMD', '(CMD)', '{ CMD; }', '{ ! CMD; }', '{ CMD & wait; }', '{ M=${1:-a b}; CMD; }', '{ true && CMD; }', '{ false || CMD; }', 'true | CMD',
    'if true; then CMD; fi', 'if false; then :; elif CMD; then :; fi', 'if false; then :; else CMD; fi',
    'for i in 1 2; do CMD; done', 'for i in 1\ndo\n  CMD\ndone', 'while CMD; do break; done', 'until CMD; do break; done',
    'case a in (b) :;; (a) CMD;; esac', '{ f() { CMD; }; f; }', 'echo "x $(CMD) y"', 'x=$(CMD)', 't=(a $(CMD) b)', 'cat <(CMD)',
    '{ cd sub && CMD; }', '(cd sub; CMD)', 'if true; then cd sub; CMD; fi', '{ (cd sub); CMD; }', '{ cd sub | cat; CMD; }',
    '{ x=$(cd sub); CMD; }', '{ cd sub; cd ..; CMD; }', '{ CMD; cd sub; }', '{ S=sub; cd "$S" && CMD; }', '{ S=sub; W=$S/sub; cd ${W}; CMD; }',
    '{ cd sub; cd sub; cd -; CMD; }', '{ pushd sub; pushd sub; popd; CMD; }', '{ pushd sub; cd sub; popd; CMD; }',
  ]
  /** These take lines of their own, so they stand in no other. */
  const LINES = ['cat <<EOF\n$(CMD)\nEOF', 'echo a # b \\\nCMD', "cat <<'EOF' > h\n$'x' ${b.map(c => c)}\nEOF\nCMD"]
  /** Only a program and its arguments may stand in these. */
  const RUNNERS = [
    'A=1 CMD', '2>/dev/null CMD', 'echo `CMD`', 'echo ${UNSET:-$(CMD)}', 'env CMD', 'env -u Q B=1 CMD', 'command CMD', 'nice -n 1 CMD',
    'nohup CMD', '(exec CMD)', 'echo a | xargs -n 1 CMD', 'echo a | xargs -I {} env A={} CMD', 'find . -maxdepth 0 -exec CMD {} \\;',
    'find . -maxdepth 0 -name . -exec true \\; -exec CMD {} +', 'eval CMD', 'eval "true; CMD"', "sh -c 'CMD'", "bash -ec 'true; CMD'",
    "sh -c 'a=1; CMD'", "(cd sub; sh -c 'CMD')",
  ]
  const WORDS = [
    'echo zap', 'echo do zap', "echo 'a; zap'", 'echo "a && zap" \'$(zap)\'', 'x=zap', 't=(\n  zap\n  a\n)', '# zap', 'echo a # ; zap',
    'case b in zap) :;; a|zap) :;; esac', 'for zap in a; do :; done', 'for i in zap; do :; done', '[ -n zap ]', 'command -v zap',
    "cat <<'EOF'\n$'x'\nzap\n$(zap)\nEOF", 'cat <<EOF\nzap\nEOF', 'echo a > zap.txt', 'find . -maxdepth 0 -name zap', 'echo a | xargs echo zap',
    'env | grep zap', 'echo $((1 + 1)) zap', 'printf %s "\\$(zap)"', 'git -c a.b=zap --version', 'find . -maxdepth 0 -exec true {} \\; -o -name zap',
  ]
  const { random, pick, times } = seededDraws(20261231)
  const oneThatRunsIt = (depth: number): string => {
    if (random() < 0.3) return 'zap x'
    if (depth === 0 || random() < 0.3) return pick(RUNNERS).replace('CMD', 'zap x')
    return pick(BLOCKS).replace('CMD', () => oneThatRunsIt(depth - 1))
  }
  const commands = Array.from({ length: 500 }, (_, i) => {
    const lines = times(3, () => pick(WORDS))
    const block = random() < 0.2 ? pick(LINES) : 'CMD'
    if (i % 2 === 0) lines.splice(Math.floor(random() * (lines.length + 1)), 0, block.replace('CMD', () => oneThatRunsIt(2)))
    return lines.join('\n')
  })
  let dir: string
  /** The directories `zap` is listed in. */
  const listedIn = (command: string): string[] => [
    ...new Set(whatRuns(command, dir).commands.flatMap(({ text, cwd }) => (/^zap(?:\s|$)/.test(text) ? [cwd] : []))),
  ]

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'what-runs-')))
    mkdirSync(join(dir, 'sub/sub/sub/sub/sub'), { recursive: true })
    writeFileSync(join(dir, 'zap'), '#!/bin/sh\npwd -P >> "$RAN"\n', { mode: 0o755 })
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test('enough of the random commands have it where it runs, and enough have not', () => {
    const running = commands.filter(command => listedIn(command).length > 0).length
    expect(Math.min(running, commands.length - running)).toBeGreaterThan(200)
  })

  for (const [name, ...flags] of SHELLS) {
    test.skipIf(!hasShell(name))(`in ${name}`, () => {
      const ran = (i: number): string => join(dir, `${name}-${i}`)
      // In a file: Linux takes no argument of 128 KB.
      const script = join(dir, `${name}.sh`)
      writeFileSync(script, commands.map((c, i) => `RAN='${ran(i)}' ; export RAN\n${inSubshell(c)} >/dev/null 2>&1 </dev/null`).join('\n'))
      spawnSync(name, [...flags, script], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir } })
      const wrong = commands.filter((command, i) => {
        const where = existsSync(ran(i)) ? readFileSync(ran(i), 'utf8').trim().split('\n') : []
        const listed = listedIn(command)
        return listed.length === 0 ? where.length > 0 : !listed.every(each => where.includes(each))
      })
      expect(wrong).toEqual([])
    }, 60_000)
  }
})
