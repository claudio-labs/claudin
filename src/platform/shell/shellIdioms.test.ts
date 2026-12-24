// The bash a model writes, run through the real provider in each shell a user
// may have. `lacks` is what a shell cannot do however it is set up: a case in
// it must FAIL there, so a shell that gains one turns this red as a loss does.
// For zsh several of those have an option that costs more than it gives:
// bashProvider.ts ZSH_OPTIONS_ON says which and why.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createBashShellProvider } from 'src/platform/shell/bashProvider.js'

type Idiom = { command: string; stdout: string; code?: number }

const IDIOMS: Record<string, Idiom> = {
  'an unquoted $VAR splits': { command: `F="a b"; for x in $F; do printf '[%s]' "$x"; done`, stdout: '[a][b]' },
  'a quoted "$VAR" does not': { command: `F="a b"; printf '[%s]' "$F"`, stdout: '[a b]' },
  'a command kept in a variable': { command: 'C="printf %s ok"; $C', stdout: 'ok' },
  'a glob kept in a variable': { command: 'G="*.x"; echo $G', stdout: 'one.x two.x\n' },
  'arrays start at 0': { command: 'a=(x y z); echo "${a[0]} ${a[@]:1:2} ${#a[@]}"', stdout: 'x y z 3\n' },
  '"${a[@]}" keeps each word': { command: `a=("x y" z); printf '[%s]' "\${a[@]}"`, stdout: '[x y][z]' },
  'array indexes': { command: 'a=(x y); echo "${!a[@]}"', stdout: '0 1\n' },
  'echo prints a backslash as it is': { command: `echo '{"a":"x\\ny"}'`, stdout: '{"a":"x\\ny"}\n' },
  '$VAR:word is not a modifier': { command: 'V=main; echo $V:head.txt "$V:test"', stdout: 'main:head.txt main:test\n' },
  'BASH_REMATCH': { command: '[[ ab12 =~ ([0-9]+) ]] && echo "${BASH_REMATCH[1]}"', stdout: '12\n' },
  '> over a file that exists': { command: 'echo a > c; echo b > c; cat c', stdout: 'b\n' },
  'a glob that matches nothing': { command: 'ls nothing*.zz 2>/dev/null || echo none', stdout: 'none\n' },
  'heredoc': { command: "cat <<'EOF'\n$x `y`\nEOF", stdout: '$x `y`\n' },
  'process substitution': { command: 'diff <(echo a) <(echo a) && echo same', stdout: 'same\n' },
  'set -e stops at the failure': { command: 'set -e; false; echo STILL', stdout: '', code: 1 },
  'set -e over several lines': { command: 'set -euo pipefail\nfalse | cat\necho STILL', stdout: '', code: 1 },
  'set -e in a subshell': { command: '(set -e; false; echo STILL)', stdout: '', code: 1 },
  'set -e lets a handled failure pass': { command: 'set -e; false || echo handled; echo end', stdout: 'handled\nend\n' },
  'trap ERR': { command: "trap 'echo caught' ERR; false; true", stdout: 'caught\n' },
  'trap EXIT': { command: "trap 'echo bye' EXIT; echo hi", stdout: 'hi\nbye\n' },
  'a failure keeps its status': { command: '(exit 7)', stdout: '', code: 7 },
  'exit keeps its status': { command: 'exit 3', stdout: '', code: 3 },
  'PIPESTATUS': { command: 'false | true; echo "${PIPESTATUS[0]}"', stdout: '1\n' },
  '${!name}': { command: 'n=v; v=ok; echo "${!n}"', stdout: 'ok\n' },
  'read -a': { command: 'read -r -a L <<< "a b"; echo "${L[1]}"', stdout: 'b\n' },
  'type -t': { command: 'type -t cd', stdout: 'builtin\n' },
  'a variable named status': { command: 'status=5; echo $status', stdout: '5\n' },
  '${v^^}': { command: 'v=ab; echo "${v^^}"', stdout: 'AB\n' },
  'mapfile': { command: `mapfile -t L < <(printf 'a\\nb\\n'); echo "\${#L[@]}"`, stdout: '2\n' },
  'associative arrays': { command: 'declare -A m=([k]=1); echo "${!m[@]}"', stdout: 'k\n' },
}

const ZSH_LACKS = [
  'an unquoted $VAR splits', 'a command kept in a variable', 'a glob kept in a variable', 'arrays start at 0', '$VAR:word is not a modifier', 'BASH_REMATCH',
  'array indexes', 'PIPESTATUS', '${!name}', 'read -a', 'type -t', 'a variable named status',
  '${v^^}', 'mapfile', 'associative arrays',
]
const BASH_3_LACKS = ['${v^^}', 'mapfile', 'associative arrays']

function bashMajor(path: string): number {
  return Number(spawnSync(path, ['-c', 'echo ${BASH_VERSINFO[0]}'], { encoding: 'utf8' }).stdout)
}

const SHELLS = [
  { name: 'bash', path: '/bin/bash', lacks: bashMajor('/bin/bash') < 4 ? BASH_3_LACKS : [] },
  { name: 'zsh', path: Bun.which('zsh'), lacks: ZSH_LACKS },
]

for (const { name, path, lacks } of SHELLS) {
  describe.skipIf(path === null)(`bash idioms under ${name}`, () => {
    let dir: string
    const cwdFiles: string[] = []
    beforeAll(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'idioms-')))
      mkdirSync(join(dir, 'sub'))
      writeFileSync(join(dir, 'one.x'), '')
      writeFileSync(join(dir, 'two.x'), '')
    })
    afterAll(() => {
      for (const file of cwdFiles) rmSync(file, { force: true })
      rmSync(dir, { recursive: true, force: true })
    })

    /** What Shell.ts exec() does; an empty HOME and ZDOTDIR keep the developer's rc files out. */
    async function run(command: string) {
      const provider = await createBashShellProvider(path!, { skipSnapshot: true })
      const { commandString, cwdFilePath } = await provider.buildExecCommand(command, {
        id: `idiom-${name}-${process.pid}-${cwdFiles.length}`,
        useSandbox: false,
      })
      cwdFiles.push(cwdFilePath)
      const result = spawnSync(path!, provider.getSpawnArgs(commandString), {
        encoding: 'utf8',
        cwd: dir,
        env: { ...process.env, HOME: dir, ZDOTDIR: dir },
        timeout: 10_000,
      })
      return { ...result, cwd: existsSync(cwdFilePath) ? readFileSync(cwdFilePath, 'utf8').trim() : null }
    }

    for (const [idiom, { command, stdout, code = 0 }] of Object.entries(IDIOMS)) {
      const missing = lacks.includes(idiom)
      test(`${missing ? 'lacks' : 'runs'}: ${idiom}`, async () => {
        const result = await run(command)
        const got = { stdout: result.stdout, code: result.status }
        if (missing) expect(got).not.toEqual({ stdout, code })
        else expect(got).toEqual({ stdout, code })
      })
    }

    test('the cwd is recorded after a success and not after a failure', async () => {
      expect((await run('cd sub')).cwd).toBe(join(dir, 'sub'))
      expect((await run('cd sub; false')).cwd).toBeNull()
    })

    test('the wrapper ends a login shell without its logout file', async () => {
      writeFileSync(join(dir, '.bash_logout'), 'echo LOGOUT\n')
      expect((await run('echo ok; false')).stdout).toBe('ok\n')
      rmSync(join(dir, '.bash_logout'))
    })

    test('set -x does not trace how the status is kept', async () => {
      expect((await run('set -x; true')).stderr).not.toContain('__cs')
    })

    test('an ERR trap fires once for one failure', async () => {
      const { stdout, status } = await run("trap 'echo caught' ERR; false")
      expect({ stdout, status }).toEqual({ stdout: 'caught\n', status: 1 })
    })

    test('a file name cannot run code, name another file or become $HOME', async () => {
      const names = join(dir, 'names')
      mkdirSync(names)
      writeFileSync(join(names, 'payload.sh'), 'echo ran > ../ran\n')
      for (const file of ['*(e:sh payload.sh:)', 'file(1).txt', 'file1.txt', '~']) writeFileSync(join(names, file), '')
      const { stdout } = await run('cd names; for f in *; do : $f; done; F="file(1).txt"; ls $F; T="~"; echo $T')
      expect(existsSync(join(dir, 'ran'))).toBe(false)
      expect(stdout).toEndWith('file(1).txt\n~\n')
    })

    test('an array without an index: every element in zsh, the first in bash', async () => {
      expect((await run("a=('x y' z); printf '[%s]' $a")).stdout).toBe(name === 'zsh' ? '[x y][z]' : '[x][y]')
    })

    test('a line that puts a folder first in PATH, as an rc file does, keeps the rest', async () => {
      const line = name === 'zsh' ? 'path=(/no/such $path)' : 'PATH="/no/such:$PATH"'
      expect((await run(`${line}; ls -d sub`)).stdout).toBe('sub\n')
    })
  })
}
