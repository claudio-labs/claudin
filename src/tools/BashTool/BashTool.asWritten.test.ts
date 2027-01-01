// What a Bash call gives the model, from the command it wrote: run as written,
// whole up to the cut, a failure the pipe hid said, and a cut that names the
// file the whole output is in.
//
// BashTool.call runs IN PROCESS on a real shell, and the text is the one
// mapToolResultToToolResultBlockParam builds. Red on main on 2027-01-01, the
// `control` tests aside.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SandboxManager } from 'src/platform/sandbox/sandbox-adapter.js'
import type { AppState } from 'src/terminal/state/AppStateStore.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { stripOutputMarkers } from 'src/tools/shared/outputFilter/Bash/markers.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

const T = 30_000
const priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
const spies: Array<{ mockRestore: () => void }> = []
let dir = ''
let repo = ''
/** Puts the fakes below first on the PATH of one command. */
let bin = ''

/** An executable of ours under a name the filter knows a command by. */
function fake(name: string, script: string): void {
  const path = join(dir, 'bin', name)
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
}

function git(...args: string[]): void {
  execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  })
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'as-written-')))
  // The saved outputs land under the config dir.
  process.env.CLAUDIN_CONFIG_DIR = join(dir, 'config')
  bin = `PATH=${join(dir, 'bin')}:$PATH`
  repo = join(dir, 'repo')
  mkdirSync(join(dir, 'bin'))
  mkdirSync(join(dir, 'closed'), { mode: 0o000 })
  mkdirSync(repo)
  fake(
    'make',
    `i=0; while [ $i -lt 1500 ]; do echo "step $i compiled without a word of complaint"; i=$((i+1)); done
echo 'src/x.c:3: error: boom'
for n in 1 2 3; do echo "tail $n"; done
exit 2`,
  )
  fake('docker', `echo 3f2a9c1b7d10; echo 9be0c5f31a22`)
  // What each exits with when the reader behind it has closed the pipe.
  fake('curl', 'echo page; exit 23')
  fake('python3', 'echo line; exit 120')
  fake('git', `echo "git $*"`)
  fake('gh', `echo "gh $*"`)
  git('init', '-q')
  const body = (word: string): string => Array.from({ length: 150 }, (_, i) => `const ${word}${i} = ${i} // one line of many\n`).join('')
  writeFileSync(join(repo, 'a.ts'), body('before'))
  git('add', '.')
  git('commit', '-qm', 'first')
  writeFileSync(join(repo, 'a.ts'), body('after'))
})

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  chmodSync(join(dir, 'closed'), 0o755)
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  // Under bun test the sandbox runtime is a stub whose annotation is not the output.
  spies.push(
    spyOn(SandboxManager, 'annotateStderrWithSandboxFailures').mockImplementation(
      (_command: string, output: string) => output,
    ),
  )
})

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
})

/** A sub-agent's context, so a `cd` in a command moves nothing for the next. */
function context(): ToolUseContext {
  let state = getDefaultAppState()
  return {
    abortController: new AbortController(),
    agentId: 'a-as-written',
    getAppState: () => state,
    setAppState: (f: (prev: AppState) => AppState) => {
      state = f(state)
    },
    toolUseId: 'toolu_as_written',
    options: {},
  } as unknown as ToolUseContext
}

/** The text of the tool result the model reads. */
async function received(command: string): Promise<string> {
  const { data } = await BashTool.call({ command }, context())
  return BashTool.mapToolResultToToolResultBlockParam(data, 'toolu_as_written').content as string
}

describe('the command runs as the model wrote it', () => {
  test('a long failing run into `| tail -5` gives its last five lines, and says it failed', async () => {
    expect(await received(`${bin} make big 2>&1 | tail -5`)).toBe(
      [
        'step 1499 compiled without a word of complaint',
        'src/x.c:3: error: boom',
        'tail 1',
        'tail 2',
        'tail 3',
        'Exit code 2 from `make big`, behind the pipe.',
      ].join('\n'),
    )
  }, T)

  test.each(['git log', 'git status', 'gh pr list'])('the program is given what the model wrote: %s', async command => {
    expect(await received(`${bin} ${command}`)).toBe(command)
  }, T)

  test.each(['git diff', 'git diff | cat', 'git diff HEAD -- a.ts'])('a diff comes back whole: %s', async command => {
    const shown = await received(`cd ${repo} && ${command}`)
    expect(shown.length).toBeGreaterThan(10_000)
    expect(shown).toContain('-const before75 = 75')
    expect(shown).toContain('+const after75 = 75')
    expect(shown).not.toContain('omitted')
  }, T)

  test('`docker ps -aq` gives the ids', async () => {
    expect(await received(`${bin} docker ps -aq`)).toBe('3f2a9c1b7d10\n9be0c5f31a22')
  }, T)
})

describe('a failure the pipe hid is said', () => {
  test('by name, after what the command printed', async () => {
    expect(await received(`sh -c 'echo "1 fail"; exit 3' 2>&1 | cat`)).toBe('1 fail\nExit code 3 from `sh -c`, behind the pipe.')
  }, T)

  test('without what runs it, and a group or a loop as one', async () => {
    const said = async (command: string): Promise<string> => (await received(command)).split('\n').at(-1)!
    expect(await said(`CI=1 ${bin} ${join(dir, 'bin', 'make')} -j4 big 2>/dev/null | tail -1`)).toBe('Exit code 2 from `make -j4`, behind the pipe.')
    expect(await said(`${bin} make 2>&1 | tail -1`)).toBe('Exit code 2 from `make`, behind the pipe.')
    expect(await said('(echo a; exit 4) | cat')).toBe('Exit code 4 from `( … )`, behind the pipe.')
    expect(await said('{ echo a; (exit 5); } | cat')).toBe('Exit code 5 from `{ … }`, behind the pipe.')
    expect(await said('for i in 1 2; do (exit 6); done | cat')).toBe('Exit code 6 from `… done`, behind the pipe.')
  }, T)

  test('of the pipeline that ran last, not of the one written last, and of none when two could be it', async () => {
    const red = "sh -c 'echo red; exit 3'"
    expect(await received(`${red} | tail -5 || true`)).toBe('red\nExit code 3 from `sh -c`, behind the pipe.')
    expect(await received(`${red} | grep zz | grep zz && echo b | grep b`)).toBe('Exit code 3 from `sh -c`, behind the pipe.')
    expect(await received(`${red} | grep zz && echo b | grep b`)).toBe('')
  }, T)

  test('control: nothing is said of a clean pipe, a search with no match or a reader that had enough', async () => {
    const file = join(repo, 'a.ts')
    expect(await received('echo a | cat')).toBe('a')
    for (const search of ['grep zz', 'egrep zz', 'LC_ALL=C grep zz', 'xargs grep zz']) {
      const input = search.startsWith('xargs') ? `echo ${file} | ${search}` : `${search} ${file}`
      expect([search, await received(`${input} | wc -l | tr -d ' '`)]).toEqual([search, '0'])
    }
    expect(await received('yes | head -1')).toBe('y')
    expect(await received(`find ${join(dir, 'closed')} -name x 2>/dev/null | head -5`)).toBe('')
    expect(await received(`${bin} curl -s http://x | head -3`)).toBe('page')
    expect(await received(`${bin} python3 a.py | grep -m1 line`)).toBe('line')
    expect(await received(`${bin} python3 a.py | sed 1q`)).toBe('line')
  }, T)

  test('control: the same exits are said where the reader took everything', async () => {
    expect(await received(`${bin} curl -s http://x | cat`)).toBe('page\nExit code 23 from `curl -s`, behind the pipe.')
  }, T)
})

describe('blank lines at the start', () => {
  test('control: of a slice of a file stay, since they number the lines after them', async () => {
    writeFileSync(join(dir, 'slice.txt'), 'one\n\n\nfour\nfive\n')
    expect(stripOutputMarkers(await received(`sed -n 2,5p ${join(dir, 'slice.txt')}`))).toStartWith('\n\nfour\nfive')
  }, T)

  test('control: of any other output go', async () => {
    expect(await received("sh -c 'echo; echo; echo done'")).toBe('done')
  }, T)
})

describe('a cut names the file that holds the whole output', () => {
  test('once, and the file has every line', async () => {
    const shown = await received(
      "i=0; while [ $i -lt 400 ]; do echo \"row $i of an output nobody asked to be cut\"; [ $i = 200 ] && echo 'error: in the middle'; i=$((i+1)); done",
    )
    const markers = shown.match(/…\d+ lines omitted….*/g) ?? []
    expect(markers.length).toBeGreaterThan(1)
    const [, count, path] = /^…\d+ lines omitted… \(all (\d+) in (\/\S+)\)$/.exec(markers[0]!) ?? []
    expect(count).toBe('401')
    expect(markers.slice(1).join()).not.toContain(path!)
    const whole = readFileSync(path!, 'utf8').trimEnd().split('\n')
    expect(whole).toHaveLength(401)
    expect(whole[100]).toBe('row 100 of an output nobody asked to be cut')
  }, T)

  test('control: an output under the limit is neither cut nor tagged', async () => {
    const shown = await received('i=0; while [ $i -lt 200 ]; do echo "row $i"; i=$((i+1)); done')
    expect(shown.split('\n')).toHaveLength(200)
    expect(shown).toStartWith('row 0\n')
  }, T)
})
