// The snapshot taken from throwaway rc files, then a command run on top of it
// by the real provider: what the user set up has to reach the command, and
// what would only get in its way must not.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createAndSaveSnapshot, createArgv0ShellFunction } from 'src/platform/bash/ShellSnapshot.js'
import { createBashShellProvider } from 'src/platform/shell/bashProvider.js'

const ZSH = Bun.which('zsh')
const T = 30_000
const LINUX = process.platform === 'linux'

/** The first lines of the .bashrc Ubuntu and Debian ship; Arch has the same in one line. */
const DISTRO_GUARD = 'case $- in\n    *i*) ;;\n      *) return;;\nesac\n'
const USER_LINES = `
alias myalias="echo alias-ok"
myfunc() { echo "func-ok 'q' \\"d\\" \\$1"; }
_completion_fn() { :; }
`

describe('ShellSnapshot', () => {
  let home: string
  const saved = { HOME: process.env.HOME, ZDOTDIR: process.env.ZDOTDIR }
  beforeAll(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'snapshot-home-')))
  })
  beforeEach(() => {
    rmSync(home, { recursive: true, force: true })
    mkdirSync(home)
    process.env.HOME = home
    delete process.env.ZDOTDIR
  })
  afterAll(() => {
    for (const name of ['HOME', 'ZDOTDIR'] as const) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    rmSync(home, { recursive: true, force: true })
  })

  async function run(shell: string, command: string): Promise<{ stdout: string; code: number | null }> {
    const provider = await createBashShellProvider(shell)
    const { commandString, cwdFilePath } = await provider.buildExecCommand(command, {
      id: `snapshot-${process.pid}`,
      useSandbox: false,
    })
    const result = spawnSync(shell, provider.getSpawnArgs(commandString), {
      encoding: 'utf8',
      cwd: home,
      env: process.env,
      timeout: 10_000,
    })
    rmSync(cwdFilePath, { force: true })
    return { stdout: result.stdout, code: result.status }
  }

  test.skipIf(!LINUX)('bash: a .bashrc that returns unless interactive still gives its functions and aliases', async () => {
    writeFileSync(join(home, '.bashrc'), DISTRO_GUARD + USER_LINES)
    expect((await run('/bin/bash', 'myalias; myfunc x')).stdout).toBe(`alias-ok\nfunc-ok 'q' "d" $1\n`)
  }, T)

  test('bash: a function bash cannot read back costs that function, not the ones after it', async () => {
    writeFileSync(join(home, '.bashrc'), 'shopt -s extglob\naaa() { [[ $1 == @(x|y) ]] && echo ext-ok; }\nzzz() { echo zzz-ok; }\n')
    expect((await run('/bin/bash', 'aaa x; zzz')).stdout).toBe('ext-ok\nzzz-ok\n')
  }, T)

  test('bash: an rc file that hands a terminal to another shell still gives what comes before', async () => {
    writeFileSync(join(home, '.bashrc'), `${USER_LINES}case $- in *i*) exec true;; esac\n`)
    expect((await run('/bin/bash', 'myalias')).stdout).toBe('alias-ok\n')
  }, T)

  test.skipIf(!LINUX)('bash: a function does not get the rm -i its file aliases', async () => {
    writeFileSync(join(home, '.bashrc'), `${DISTRO_GUARD}alias rm='rm -i'\nclean() { rm "$@"; }\n`)
    expect((await run('/bin/bash', 'touch f; clean f; ls')).stdout).toBe('')
  }, T)

  test('bash: no snapshot at all leaves a shell that works', async () => {
    writeFileSync(join(home, '.bashrc'), 'exec true\n')
    expect(await createAndSaveSnapshot('/bin/bash')).toBeUndefined()
    rmSync(join(home, '.bashrc'))
    expect(await run('/bin/bash', 'echo ok')).toEqual({ stdout: 'ok\n', code: 0 })
  }, T)

  test('bash: taking the snapshot leaves the history file alone', async () => {
    writeFileSync(join(home, '.bash_history'), 'one\ntwo\n')
    writeFileSync(join(home, '.bashrc'), DISTRO_GUARD + 'HISTFILESIZE=1\n' + USER_LINES)
    await createAndSaveSnapshot('/bin/bash')
    expect(readFileSync(join(home, '.bash_history'), 'utf8')).toBe('one\ntwo\n')
  }, T)

  describe.skipIf(ZSH === null)('zsh', () => {
    test('a function keeps the options it was written under', async () => {
      writeFileSync(
        join(home, '.zshrc'),
        "setopt null_glob rc_quotes\nfirst() { local s='x y'; local -a w n; w=($s); n=(/no/*.such); echo \"${#w} ${#n}\"; }\nouter() { first | cat; }\n",
      )
      expect((await run(ZSH!, 'outer')).stdout).toBe('1 0\n')
    }, T)

    test('ZDOTDIR is where .zshrc is read from, exported or set in .zshenv alone', async () => {
      const zdot = join(home, 'cfg')
      mkdirSync(zdot)
      writeFileSync(join(zdot, '.zshrc'), USER_LINES)
      process.env.ZDOTDIR = zdot
      expect((await run(ZSH!, 'myalias')).stdout).toBe('alias-ok\n')
      delete process.env.ZDOTDIR
      writeFileSync(join(home, '.zshenv'), `ZDOTDIR=${zdot}\n`)
      expect((await run(ZSH!, 'myalias')).stdout).toBe('alias-ok\n')
    }, T)
  })

  for (const { name, path, rc } of [
    { name: 'bash', path: '/bin/bash', rc: '.bashrc' },
    { name: 'zsh', path: ZSH, rc: '.zshrc' },
  ]) {
    describe.skipIf(path === null)(`what is left out, ${name}`, () => {
      test('the user options: > replaces a file under noclobber', async () => {
        writeFileSync(join(home, rc), 'set -o noclobber\nset -o nounset\n')
        expect((await run(path!, 'echo a > f; echo b > f; cat f; echo "[$NOPE_X]"')).stdout).toBe('b\n[]\n')
      }, T)

      test('rm, cp and mv aliases that ask first; one that is another command stays', async () => {
        const prefixed = name === 'zsh' ? 'nocorrect rm -i' : 'command rm -i'
        writeFileSync(
          join(home, rc),
          `alias rm='${prefixed}'\nalias cp='/bin/cp -iv'\nalias mv='mv --interactive'\nalias ln='echo my-ln -i'\nalias ll='ls -i'\n`,
        )
        const { stdout } = await run(path!, 'touch f; rm f; [ -e f ] && echo KEPT; alias; ln')
        expect(stdout).not.toContain('KEPT')
        expect(stdout).not.toMatch(/\b(?:rm|cp|mv)=/)
        expect(stdout).toContain("ll='ls -i'")
        expect(stdout).toEndWith('my-ln -i\n')
      }, T)

      test('a handler for a missing command: the shell says it itself', async () => {
        const handler = name === 'zsh' ? 'command_not_found_handler' : 'command_not_found_handle'
        writeFileSync(join(home, rc), `${handler}() { echo "try apt install $1"; }\n`)
        expect((await run(path!, 'no-such-x 2>/dev/null; echo $?')).stdout).toBe('127\n')
      }, T)

      test('an alias over two lines costs none of the ones after it', async () => {
        writeFileSync(join(home, rc), `alias rm='rm -i\n'\nalias zed='echo zed-ok'\n`)
        expect((await run(path!, 'zed')).stdout).toBe('zed-ok\n')
      }, T)
    })

    describe.skipIf(path === null || Bun.which('perl') === null)(`the timeout stand-in, ${name}`, () => {
      const savedPath = process.env.PATH
      beforeAll(() => {
        // A PATH with what a Mac has, and no timeout.
        const bin = mkdtempSync(join(tmpdir(), 'no-timeout-'))
        for (const tool of ['perl', 'sh', 'cat', 'sleep', 'grep', 'sed', 'cut', 'head', 'bash']) {
          writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${Bun.which(tool)} "$@"\n`, { mode: 0o755 })
        }
        process.env.PATH = bin
      })
      afterAll(() => {
        rmSync(process.env.PATH!, { recursive: true, force: true })
        process.env.PATH = savedPath
      })

      test('cuts with 124, keeps the command status, and says what it does not take', async () => {
        const { stdout } = await run(
          path!,
          "timeout 0.3 sleep 5; echo $?; timeout 5s sh -c 'exit 3'; echo $?; echo in | timeout 1m cat; timeout 5 no-such-x 2>/dev/null; echo $?; timeout -k 1 5 true 2>&1",
        )
        expect(stdout).toBe('124\n3\nin\n127\ntimeout: this stand-in takes only DURATION COMMAND\n')
      }, T)

      test('stops what the command started, so a pipe behind it closes', async () => {
        const start = Date.now()
        expect((await run(path!, "timeout 0.3 sh -c 'sleep 8; echo late' | cat")).stdout).toBe('')
        expect(Date.now() - start).toBeLessThan(6_000)
      }, T)

      test('a user alias of that name wins, and costs nothing after it', async () => {
        writeFileSync(join(home, rc), "alias timeout='echo mine'\n")
        // The PATH the snapshot ends with is what puts this one right.
        writeFileSync(join(home, '.zshenv'), 'export PATH=/usr/bin:/bin\n')
        expect((await run(path!, 'timeout 1; echo $PATH')).stdout).toBe(`mine 1\n${process.env.PATH}\n`)
      }, T)

      test('kill $! on one in the background stops its command', async () => {
        const { stdout } = await run(
          path!,
          "timeout 20 sh -c 'echo $$ > pid; exec sleep 9' & P=$!; sleep 0.5; kill $P; sleep 0.5; kill -0 $(cat pid) 2>/dev/null && echo ALIVE || echo stopped",
        )
        expect(stdout).toBe('stopped\n')
      }, T)
    })
  }
})

describe('createArgv0ShellFunction', () => {
  // macOS bash 3.2 has no BASHPID: `[[ $BASHPID != $$ ]]` was then true in the
  // shell itself, and `exec` replaced it with rg in the middle of the command.
  // With BASHPID the same exec ended a subshell: `(rg x; echo after)`.
  test('the command goes on after it, in the shell and in a subshell', () => {
    const fn = createArgv0ShellFunction('rg', 'rg', '/bin/echo')
    for (const command of ['rg found; echo after', '(rg found; echo after)']) {
      const run = spawnSync('/bin/bash', ['-c', `${fn}\n${command}`], { encoding: 'utf8' })
      expect(run.stdout).toBe('found\nafter\n')
    }
  })
})
