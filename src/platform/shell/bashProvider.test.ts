import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { spawn, spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { createBashShellProvider } from 'src/platform/shell/bashProvider.js'
import { invalidateSessionEnvCache } from 'src/sessions/sessionEnvironment.js'

/** A piped command's statuses land beside its cwd file: `claude-<id>-cwd` → `claude-<id>-ps`. */
const CWD_SUFFIX_RE = /-cwd$/
const cwdFiles: string[] = []
afterEach(() => {
  for (const file of cwdFiles.splice(0)) {
    rmSync(file, { force: true })
    rmSync(file.replace(CWD_SUFFIX_RE, '-ps'), { force: true })
  }
})

describe('bash provider — job control', () => {
  // A snapshot taken from an interactive shell replays `set -o monitor`
  // (ShellSnapshot.ts copies every option that is on). With job control on,
  // every `&` gets a process group of its own, so the shell's group no longer
  // holds what the command started and a group signal misses it.
  test('a command runs without job control, so what it backgrounds stays in the shell group', async () => {
    const provider = await createBashShellProvider('/bin/bash', { skipSnapshot: true })
    const { commandString, cwdFilePath } = await provider.buildExecCommand(
      'sleep 30 & echo "$(ps -o pgid= -p $!) $(ps -o pgid= -p $$)"; kill $!',
      { id: `jobctl-${process.pid}`, useSandbox: false },
    )
    cwdFiles.push(cwdFilePath)
    const run = spawnSync('bash', ['-c', `set -o monitor; ${commandString}`], { encoding: 'utf8' })
    const [job, shell] = run.stdout.trim().split(/\s+/)
    expect(shell).toBeDefined()
    expect(job).toBe(shell)
  })
})

// A piped command used to be re-parsed and rebuilt word by word with
// shell-quote's quote(), which escapes `~`, `{`, `,` and `}` (1.12): bash then
// saw a literal `~/x` and a literal `{a,b}`. The cases are the commands that
// failed in the 2026-11-04..09 census (and before it, back to 07-14), with the
// paths moved under a throwaway HOME.
describe('bash provider — a piped command keeps what bash expands', () => {
  let home: string
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'pipe-home-'))
    mkdirSync(join(home, '.cache', 'unit'), { recursive: true })
    writeFileSync(join(home, '.cache', 'unit', 'run.sh'), 'echo cap-add-SETUID\n')
    mkdirSync(join(home, 'reg', 'src'), { recursive: true })
    writeFileSync(join(home, 'reg', 'src', 'lib.rs'), 'struct CredentialRef;\n')
    mkdirSync(join(home, 'other'), { recursive: true })
    writeFileSync(join(home, 'other', 'mod.rs'), 'use CredentialRef;\n')
    mkdirSync(join(home, '.claudin'), { recursive: true })
    writeFileSync(join(home, '.claudin', 'config.json'), '{"ollama":true}\n')
    mkdirSync(join(home, 'wt'), { recursive: true })
    writeFileSync(join(home, 'wt', 'notes.txt'), 'one\ntwo\nthree\nfour\n')
  })
  afterAll(() => rmSync(home, { recursive: true, force: true }))

  async function run(command: string): Promise<{ stdout: string; stderr: string; status: number | null }> {
    const provider = await createBashShellProvider('/bin/bash', { skipSnapshot: true })
    const { commandString, cwdFilePath } = await provider.buildExecCommand(command, {
      id: `pipe-${process.pid}-${cwdFiles.length}`,
      useSandbox: false,
    })
    cwdFiles.push(cwdFilePath)
    const result = spawnSync('bash', ['-c', commandString], {
      encoding: 'utf8',
      cwd: home,
      env: { ...process.env, HOME: home },
      timeout: 10_000,
    })
    return { stdout: result.stdout, stderr: result.stderr, status: result.status }
  }

  test('32d3ba9c 11-04: sed -i on ~/ paths, then the script, piped to tail', async () => {
    // `-i.bak`, the one spelling GNU and BSD sed share; the census had a bare `-i`.
    const out = await run(
      "sed -i.bak 's/SETUID/SETUID-SETPCAP/' ~/.cache/unit/run.sh && sed -i.bak \"s/cap-add/cap+add/\" ~/.cache/unit/run.sh && bash ~/.cache/unit/run.sh | tail -1",
    )
    expect(out.stderr).toBe('')
    expect(out.stdout.trim()).toBe('cap+add-SETUID-SETPCAP')
  })

  test('11-09: grep -rn over two ~/ trees, piped to head', async () => {
    const out = await run('grep -rn "CredentialRef" ~/reg/src ~/other | head -5')
    expect(out.stderr).toBe('')
    expect(out.stdout.trim().split('\n').sort()).toEqual([
      `${home}/other/mod.rs:1:use CredentialRef;`,
      `${home}/reg/src/lib.rs:1:struct CredentialRef;`,
    ])
  })

  test('11-03: a bare ~ beside another path, and a ; chain of pipes', async () => {
    const out = await run('ls -d ~ /tmp | tail -2; ls ~/.cache | grep -i unit')
    expect(out.stderr).toBe('')
    expect(out.stdout.trim().split('\n')).toEqual(['/tmp', home, 'unit'])
  })

  test('10-31: ~/ with and without a glob in the same command', async () => {
    const out = await run("ls ~/.claudin/ | head -50; grep -l -i 'ollama' ~/.claudin/*.json 2>/dev/null")
    expect(out.stdout.trim().split('\n')).toEqual(['config.json', `${home}/.claudin/config.json`])
  })

  test('10-27: cd ~/… in front of a pipe', async () => {
    const out = await run('cd ~/wt && cat notes.txt | head -2')
    expect(out.stderr).toBe('')
    expect(out.stdout).toBe('one\ntwo\n')
  })

  test('brace expansion survives a pipe', async () => {
    const out = await run('echo {a,b} x{1..3} | cat')
    expect(out.stdout).toBe('a b x1 x2 x3\n')
  })

  test('a command reading stdin before a pipe gets /dev/null, not the open spawn stdin', async () => {
    // `a && b | c` rebuilt as `a && b < /dev/null | c` left `a` on the spawn's
    // stdin, which the Bash tool keeps open: `read` waited for ever.
    const provider = await createBashShellProvider('/bin/bash', { skipSnapshot: true })
    const { commandString, cwdFilePath } = await provider.buildExecCommand(
      'read -r line && echo got | cat; echo done',
      { id: `pipe-stdin-${process.pid}`, useSandbox: false },
    )
    cwdFiles.push(cwdFilePath)
    const child = spawn('bash', ['-c', commandString], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout.on('data', chunk => (stdout += chunk))
    const exited = await Promise.race([
      new Promise<boolean>(resolve => child.on('close', () => resolve(true))),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2_000)),
    ])
    child.kill('SIGKILL')
    expect(exited).toBe(true)
    expect(stdout).toBe('done\n')
  }, 10_000)

  describe('what must not change', () => {
    test('a quoted ~ stays literal', async () => {
      const out = await run("echo '~/x' \"~/y\" | cat")
      expect(out.stdout).toBe('~/x ~/y\n')
    })

    test('a jq-style != inside single quotes reaches the program intact', async () => {
      const out = await run("echo 'select(.a != .b)' | cat")
      expect(out.stdout).toBe('select(.a != .b)\n')
    })

    test('2>&1 into a pipe, a $VAR and a glob', async () => {
      const out = await run('ls ~/.cache/nothing 2>&1 | grep -c "No such"; V=hi; echo $V | cat; ls ~/wt/*.txt | wc -l')
      // BSD wc pads its count.
      expect(out.stdout.replaceAll(' ', '')).toBe('1\nhi\n1\n')
    })

    test('the first command of a pipe reads /dev/null even with stdin open', async () => {
      const provider = await createBashShellProvider('/bin/bash', { skipSnapshot: true })
      const { commandString, cwdFilePath } = await provider.buildExecCommand('cat | wc -l', {
        id: `pipe-cat-${process.pid}`,
        useSandbox: false,
      })
      cwdFiles.push(cwdFilePath)
      const child = spawn('bash', ['-c', commandString], { stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      child.stdout.on('data', chunk => (stdout += chunk))
      const exited = await Promise.race([
        new Promise<boolean>(resolve => child.on('close', () => resolve(true))),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2_000)),
      ])
      child.kill('SIGKILL')
      expect(exited).toBe(true)
      expect(stdout.trim()).toBe('0')
    }, 10_000)
  })
})

// census 12-18: a piped command writes the statuses of its last pipeline
// beside the cwd file (bashPipeCommand.ts `pipeStatusCapture`), which Shell.ts
// reads into ExecResult.pipeStatus. Everything else keeps today's wrapper.
describe('bash provider — the statuses of a piped command', () => {
  const RED_RUNNER_PIPE = `sh -c 'echo "1 fail"; exit 1' 2>&1 | grep -E 'pass|fail'`
  const savedPrefix = process.env.CLAUDIN_SHELL_PREFIX
  afterEach(() => {
    if (savedPrefix === undefined) delete process.env.CLAUDIN_SHELL_PREFIX
    else process.env.CLAUDIN_SHELL_PREFIX = savedPrefix
  })

  async function build(command: string, id: string, sandboxTmpDir?: string) {
    const provider = await createBashShellProvider('/bin/bash', { skipSnapshot: true })
    const built = await provider.buildExecCommand(command, {
      id,
      sandboxTmpDir,
      useSandbox: sandboxTmpDir !== undefined,
    })
    cwdFiles.push(built.cwdFilePath)
    return built
  }

  function written(path: string | undefined): string | null {
    return path !== undefined && existsSync(path) ? readFileSync(path, 'utf8') : null
  }

  test('a piped command names the file beside its cwd file and writes [1, 0] for a red runner behind grep', async () => {
    const id = `ps-red-${process.pid}`
    const built = await build(RED_RUNNER_PIPE, id)
    expect(built.pipeStatusFilePath).toBe(join(tmpdir(), `claude-${id}-ps`))
    const run = spawnSync('bash', ['-c', built.commandString], { encoding: 'utf8', timeout: 10_000 })
    expect({ status: run.status, stdout: run.stdout }).toEqual({ status: 0, stdout: '1 fail\n' })
    expect(written(built.pipeStatusFilePath)).toBe('1 0')
  })

  test('sandboxed, the file is ps-<id> beside cwd-<id> in the sandbox tmp dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-sandbox-'))
    try {
      const built = await build(RED_RUNNER_PIPE, `sbx-${process.pid}`, dir)
      expect(built.cwdFilePath).toBe(join(dir, `cwd-sbx-${process.pid}`))
      expect(built.pipeStatusFilePath).toBe(join(dir, `ps-sbx-${process.pid}`))
      spawnSync('bash', ['-c', built.commandString], { encoding: 'utf8', timeout: 10_000 })
      expect(written(built.pipeStatusFilePath)).toBe('1 0')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a command without a pipe keeps the wrapper it had, and names no file', async () => {
    const built = await build('echo hi', `ps-nopipe-${process.pid}`)
    expect(built.pipeStatusFilePath).toBeUndefined()
    expect(built.commandString).not.toContain('__cps')
    expect(built.commandString).toContain("eval 'echo hi' \\< /dev/null; { __cs=$?; ")
  })

  test('under a CLAUDIN_SHELL_PREFIX that is bash, a piped command writes them too', async () => {
    process.env.CLAUDIN_SHELL_PREFIX = '/bin/bash -c'
    const built = await build(RED_RUNNER_PIPE, `ps-prefix-bash-${process.pid}`)
    spawnSync('bash', ['-c', built.commandString], { encoding: 'utf8', timeout: 10_000 })
    expect(written(built.pipeStatusFilePath)).toBe('1 0')
  })

  test('under a CLAUDIN_SHELL_PREFIX whose shell is another or unknown, a piped command keeps the wrapper it had', async () => {
    process.env.CLAUDIN_SHELL_PREFIX = '/bin/sh -c'
    const built = await build('echo a | cat', `ps-prefix-${process.pid}`)
    expect(built.pipeStatusFilePath).toBeUndefined()
    expect(built.commandString).not.toContain('__cps')
    expect(built.commandString).toContain("eval 'echo a | cat' < /dev/null && pwd -P >| ")
    const run = spawnSync('bash', ['-c', built.commandString], { encoding: 'utf8', timeout: 10_000 })
    expect({ status: run.status, stdout: run.stdout }).toEqual({ status: 0, stdout: 'a\n' })
  })

  test('a CLAUDIN_SHELL_PREFIX wrapper reaches its own lines after the command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prefix-'))
    try {
      writeFileSync(join(dir, 'audit.sh'), '#!/bin/bash\neval "$1"; echo "[audit] $?"\n', { mode: 0o755 })
      process.env.CLAUDIN_SHELL_PREFIX = join(dir, 'audit.sh')
      const built = await build('echo hi', `prefix-audit-${process.pid}`)
      const run = spawnSync('bash', ['-c', built.commandString], { encoding: 'utf8', timeout: 10_000 })
      expect(run.stdout).toBe('hi\n[audit] 0\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('bash provider — the session environment', () => {
  const saved = process.env.CLAUDIN_ENV_FILE
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDIN_ENV_FILE
    else process.env.CLAUDIN_ENV_FILE = saved
    invalidateSessionEnvCache()
  })

  // Joined with `&&`, a comment on the last line took the command with it,
  // and a last line that failed kept every command from running.
  for (const lastLine of ['export UNIT_A=1 # a note', 'export UNIT_A=1\n[ -n "" ]']) {
    test(`the command runs after an env script that ends in ${JSON.stringify(lastLine)}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'session-env-'))
      try {
        writeFileSync(join(dir, 'env.sh'), lastLine)
        process.env.CLAUDIN_ENV_FILE = join(dir, 'env.sh')
        invalidateSessionEnvCache()
        const provider = await createBashShellProvider('/bin/bash', { skipSnapshot: true })
        const { commandString, cwdFilePath } = await provider.buildExecCommand('echo "ran $UNIT_A"', {
          id: `env-${process.pid}`,
          useSandbox: false,
        })
        cwdFiles.push(cwdFilePath)
        const run = spawnSync('bash', ['-c', commandString], { encoding: 'utf8', timeout: 10_000 })
        expect({ status: run.status, stdout: run.stdout }).toEqual({ status: 0, stdout: 'ran 1\n' })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
})

// census 12-18: on a Mac the Bash and Git tools run model-written bash in the
// user's zsh (findSuitableShell follows SHELL, and GitTool/run.ts goes through
// the same provider). zsh's EQUALS, NOMATCH and BAD_PATTERN, all on by
// default, turn `echo =====`, `[ a == b ]`, `--include=*.go` and
// `…/reviews?per_page=100` into `(eval):1: …` errors that abort the whole
// command. Mac window: 28 EQUALS rows, 123 Bash + 2 Git NOMATCH rows (118 of
// them never flagged), 1 bad pattern. The `census 12-18` tests encode the
// fixed wrapper; the controls hold today and must keep holding.
const ZSH = Bun.which('zsh')

describe('zsh options (census 12-18)', () => {
  let dir: string
  let zdot: string
  const savedPrefix = process.env.CLAUDIN_SHELL_PREFIX

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'zsh-opts-'))
    // An empty ZDOTDIR and HOME: no ~/.zshenv, ~/.zprofile or ~/.profile of
    // whoever runs the suite.
    zdot = join(dir, 'zdot')
    mkdirSync(zdot)
    writeFileSync(join(dir, 'a.go'), 'needle\n')
    writeFileSync(join(dir, 'b.txt'), 'needle\n')
    mkdirSync(join(dir, 'it'))
    writeFileSync(join(dir, 'it', 'x.cue'), '')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  afterEach(() => {
    if (savedPrefix === undefined) delete process.env.CLAUDIN_SHELL_PREFIX
    else process.env.CLAUDIN_SHELL_PREFIX = savedPrefix
  })

  /**
   * What Shell.ts exec() does with the bash provider: buildExecCommand, then
   * `<shell> ...getSpawnArgs(commandString)`. `snapshot` stands in for the
   * user's `setopt` lines a snapshot replays before the wrapper's own.
   */
  async function run(
    shell: string,
    command: string,
    snapshot = '',
  ): Promise<{ stdout: string; stderr: string; status: number | null }> {
    const provider = await createBashShellProvider(shell, { skipSnapshot: true })
    const { commandString, cwdFilePath } = await provider.buildExecCommand(command, {
      id: `zsh-${process.pid}-${cwdFiles.length}`,
      useSandbox: false,
    })
    cwdFiles.push(cwdFilePath)
    const result = spawnSync(shell, provider.getSpawnArgs(snapshot + commandString), {
      encoding: 'utf8',
      cwd: dir,
      env: { ...process.env, HOME: dir, ZDOTDIR: zdot },
      timeout: 10_000,
    })
    return { stdout: result.stdout, stderr: result.stderr, status: result.status }
  }

  const mixed = () =>
    `echo start; grep -rn needle ${dir} --include=*.go | head -1; echo =====; [ a == a ] && echo eq; echo after`
  const mixedOut = () => `start\n${dir}/a.go:1:needle\n=====\neq\nafter\n`

  test.skipIf(!ZSH)(
    'census 12-18: mac 33edafa9 142/838 (28 EQUALS + 123 NOMATCH rows): --include=*.go, echo ===== and [ a == a ] run as under bash',
    async () => {
      const out = await run(ZSH!, mixed())
      expect(out.stderr).toBe('')
      expect(out.stdout).toBe(mixedOut())
      expect(out.status).toBe(0)
    },
  )

  test.skipIf(!ZSH)(
    'census 12-18: mac 33edafa9 986 (Git): gh api …/reviews?per_page=100 reaches the program instead of "no matches found"',
    async () => {
      const out = await run(ZSH!, 'printf "%s\\n" repos/o/r/pulls/14080/reviews?per_page=100')
      expect(out.stderr).toBe('')
      expect(out.stdout).toBe('repos/o/r/pulls/14080/reviews?per_page=100\n')
    },
  )

  test.skipIf(!ZSH)(
    'census 12-18: mac 33edafa9 ls it/*.cue it/compose/*.cue 2>/dev/null lists the match it has',
    async () => {
      const out = await run(ZSH!, 'ls it/*.cue it/compose/*.cue 2>/dev/null; echo after')
      expect(out.stdout).toBe('it/x.cue\nafter\n')
    },
  )

  test.skipIf(!ZSH)('census 12-18: mac dc514d31 9071 echo ===PB2 prints the marker', async () => {
    const out = await run(ZSH!, 'echo ===PB2; echo after')
    expect(out.stderr).toBe('')
    expect(out.stdout).toBe('===PB2\nafter\n')
  })

  test.skipIf(!ZSH)('census 12-18: mac EQUALS X==y assigns the literal =y, not "y not found"', async () => {
    const out = await run(ZSH!, 'X==y; echo $X')
    expect(out.stdout).toBe('=y\n')
  })

  test.skipIf(!ZSH)('census 12-18: mac 71b4a902 6195 bad pattern ENC\\[ stays a literal word, as in bash', async () => {
    const out = await run(ZSH!, 'printf "%s\\n" ENC\\\\[ ENC[x; echo after')
    expect(out.stderr).toBe('')
    expect(out.stdout).toBe('ENC\\[\nENC[x\nafter\n')
  })

  test.skipIf(!ZSH)(
    'census 12-18: the options win over a snapshot that replays setopt EQUALS NOMATCH BAD_PATTERN',
    async () => {
      const out = await run(ZSH!, mixed(), 'setopt EQUALS NOMATCH BAD_PATTERN EXTENDED_GLOB; ')
      expect(out.stdout).toBe(mixedOut())
    },
  )

  test.skipIf(!ZSH)(
    'census 12-18: CLAUDIN_SHELL_PREFIX="zsh -c" (the both-shells form) turns the same options off',
    async () => {
      process.env.CLAUDIN_SHELL_PREFIX = `${ZSH} -c`
      const out = await run(ZSH!, mixed())
      expect(out.stdout).toBe(mixedOut())
    },
  )

  test.skipIf(!ZSH)('census 12-18: =ls is no longer expanded to a path (the injection.ts =cmd vector)', async () => {
    const out = await run(ZSH!, 'echo =ls')
    expect(out.stdout).toBe('=ls\n')
  })

  describe('controls', () => {
    test('the same command under bash prints every line', async () => {
      const out = await run('/bin/bash', mixed())
      expect(out.stderr).toBe('')
      expect(out.stdout).toBe(mixedOut())
    })

    test.skipIf(!ZSH)("a quoted '*.go' works under zsh", async () => {
      const out = await run(ZSH!, `echo start; grep -rn needle ${dir} --include='*.go' | head -1; echo after`)
      expect(out.stdout).toBe(`start\n${dir}/a.go:1:needle\nafter\n`)
    })

    test.skipIf(!ZSH)('a glob that matches still expands under zsh', async () => {
      const out = await run(ZSH!, `ls ${dir}/*.go`)
      expect(out.stdout).toBe(`${dir}/a.go\n`)
    })

    test.skipIf(!ZSH)('EXTENDED_GLOB stays off after a snapshot turns it on (^x is literal)', async () => {
      const out = await run(ZSH!, 'echo ^nomatch', 'setopt EXTENDED_GLOB; ')
      expect(out.stdout).toBe('^nomatch\n')
    })

    test.skipIf(!ZSH)('${=VAR}, the zsh split idiom the model uses (mac 71b4a902), still splits', async () => {
      const out = await run(ZSH!, 'F="a b"; for x in ${=F}; do echo $x; done')
      expect(out.stdout).toBe('a\nb\n')
    })
  })
})
