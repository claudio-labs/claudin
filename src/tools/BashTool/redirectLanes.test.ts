import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { resolve } from 'path'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import {
  getBashRedirectMode,
  isFileToolsNoteEnabled,
  isReadAdviceMoot,
  pickBashRedirect,
} from 'src/tools/BashTool/redirectLanes.js'
import { resetToolRedirectMemoForTesting } from 'src/tools/BashTool/toolRedirect.js'
import { resetBuildRedirectMemoForTesting } from 'src/tools/BuildTool/redirect.js'
import { renderGitRedirect, resetGitRedirectMemoForTesting } from 'src/tools/GitTool/redirect.js'
import { renderRunTestsRedirect, resetRunTestsRedirectMemoForTesting } from 'src/tools/RunTestsTool/redirect.js'
import { resetTypecheckRedirectMemoForTesting } from 'src/tools/TypecheckTool/redirect.js'
import { resetWaitForRedirectMemoForTesting } from 'src/tools/WaitForTool/redirect.js'

// Every lane, both modes. `feature('MONITOR_TOOL')` is false under the test
// preload, so the blocking-sleep lane is the one not reachable here.

const ENV_KEYS = [
  'CLAUDIN_BASH_REDIRECT',
  'CLAUDIN_DISABLE_RUNTESTS_REDIRECT',
  'CLAUDIN_DISABLE_TYPECHECK_REDIRECT',
  'CLAUDIN_DISABLE_BUILD_REDIRECT',
  'CLAUDIN_DISABLE_GIT_REDIRECT',
  'CLAUDIN_DISABLE_TOOL_REDIRECT',
  'CLAUDIN_ENABLE_WAITFOR_REDIRECT',
  'CLAUDIN_DISABLE_WAITFOR_REDIRECT',
  'CLAUDIN_FILE_TOOLS_NOTE',
] as const
const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  resetRunTestsRedirectMemoForTesting()
  resetTypecheckRedirectMemoForTesting()
  resetBuildRedirectMemoForTesting()
  resetGitRedirectMemoForTesting()
  resetToolRedirectMemoForTesting()
  resetWaitForRedirectMemoForTesting()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const ALL = () => true
const NONE = () => false
const CWD = process.cwd()
const POLL = 'tmux send-keys -t s Enter && sleep 8 && tmux capture-pane -t s -p'

const advise = (command: string, hasTool = ALL) =>
  pickBashRedirect({ command }, hasTool, CWD, 'advise')
const refuse = (command: string, hasTool = ALL) =>
  pickBashRedirect({ command }, hasTool, CWD, 'refuse')

describe('mode', () => {
  test('advise unless CLAUDIN_BASH_REDIRECT is refuse or off', () => {
    expect(getBashRedirectMode()).toBe('advise')
    process.env.CLAUDIN_BASH_REDIRECT = 'refuse'
    expect(getBashRedirectMode()).toBe('refuse')
    process.env.CLAUDIN_BASH_REDIRECT = 'off'
    expect(getBashRedirectMode()).toBe('off')
    process.env.CLAUDIN_BASH_REDIRECT = 'anything else'
    expect(getBashRedirectMode()).toBe('advise')
  })
})

describe('advise mode: each lane names its tool and the call to make', () => {
  test('tests → RunTests', () => {
    const r = advise('bun test src/a.test.ts')
    expect(r?.suggests).toBe('RunTests')
    expect(r?.message).toContain('has a dedicated tool')
    expect(r?.message).toContain('RunTests({"command":"bun test src/a.test.ts"})')
    expect(r?.message).not.toContain('Blocked')
  })

  test('type-checks → Typecheck', () => {
    const r = advise('tsc --noEmit')
    expect(r?.suggests).toBe('Typecheck')
    expect(r?.message).toContain('Typecheck({"command":"tsc --noEmit"})')
  })

  test('builds → Build, keeping the directory a `cd` named', () => {
    const r = advise('cd api && cargo build')
    expect(r?.suggests).toBe('Build')
    expect(r?.message).toContain('Build({"directory":"api","command":"cargo build"})')
  })

  test('repository reads → Git, keeping the checkout a `cd` named', () => {
    expect(advise('git status')?.message).toContain('Git({"commands":["git status"]})')
    expect(advise('cd /srv/other && git log -5')?.message).toContain(
      'Git({"cwd":"/srv/other","commands":["git log -5"]})',
    )
  })

  test('the Git note holds the command once, in the call', () => {
    const read = 'git diff main -- src/a.ts src/b.ts'
    expect(advise(read)?.message.split(read)).toHaveLength(2)
  })

  test('file reads get no note by default since 10-30', () => {
    expect(isFileToolsNoteEnabled()).toBe(false)
    expect(advise('cat package.json')).toBeNull()
    expect(advise('grep -n name package.json')).toBeNull()
  })

  test('CLAUDIN_FILE_TOOLS_NOTE=1: file reads → Read, with no tool to load', () => {
    process.env.CLAUDIN_FILE_TOOLS_NOTE = '1'
    const r = advise('cat package.json')
    expect(r?.suggests).toBeUndefined()
    expect(r?.message).toContain('only reads or searches files')
    expect(r?.message).toContain('Read(file_path:')
  })

  test('CLAUDIN_FILE_TOOLS_NOTE=1: a cat of three files → one whole Read each, the note as it read', () => {
    process.env.CLAUDIN_FILE_TOOLS_NOTE = '1'
    const files = ['package.json', 'tsconfig.json', 'AGENTS.md']
    expect(advise(`cat ${files.join(' ')}`)?.message).toBe(
      [
        'This command only reads or searches files, and Read does that without the shell:',
        ...files.map(file => `  → Read(file_path: ${JSON.stringify(resolve(CWD, file))}, view: "full")`),
      ].join('\n'),
    )
  })

  test('a sleep poll → WaitFor, on by default here', () => {
    const r = advise(POLL)
    expect(r?.suggests).toBe('WaitFor')
    expect(r?.message).toContain('WaitFor')
  })

  // The poll has run, and the tool list has WaitFor's call: with the command
  // in it again a note took some 420 tokens, 265 times in 12-07..01-01.
  test('the WaitFor note is one line and leaves the command out', () => {
    const message = advise(POLL)?.message ?? ''
    expect(message).not.toContain('tmux')
    expect(message).not.toContain('\n')
    expect(message.length).toBeLessThan(120)
  })

  test('CLAUDIN_DISABLE_WAITFOR_REDIRECT=1 switches the sleep-poll lane off', () => {
    process.env.CLAUDIN_DISABLE_WAITFOR_REDIRECT = '1'
    expect(advise(POLL)).toBeNull()
  })

  test('once per distinct command', () => {
    expect(advise('bun test src/a.test.ts')).not.toBeNull()
    expect(advise('bun test src/a.test.ts')).toBeNull()
    expect(advise('bun test src/b.test.ts')).not.toBeNull()
  })
})

describe('refuse mode: the refusals from before, byte for byte', () => {
  test('tests', () => {
    const command = 'bun test src/a.test.ts'
    expect(refuse(command)?.message).toBe(renderRunTestsRedirect(command))
    expect(refuse(command)?.errorCode ?? 'ran').toBe('ran')
  })

  test('repository reads', () => {
    expect(refuse('git status')?.message).toBe(renderGitRedirect('git status'))
  })

  test('file reads are still refused: the default that dropped the note is advise-only', () => {
    expect(refuse('cat package.json')?.message).toContain('Read(')
  })

  test('the sleep-poll lane stays opt-in', () => {
    expect(refuse(POLL)).toBeNull()
    resetWaitForRedirectMemoForTesting()
    process.env.CLAUDIN_ENABLE_WAITFOR_REDIRECT = '1'
    expect(refuse(POLL)?.message).toContain('Blocked: sleep 8 followed by a check')
  })
})

describe('gates, in both modes', () => {
  test.each(['advise', 'refuse'] as const)('%s: never for a backgrounded run', mode => {
    expect(
      pickBashRedirect({ command: 'bun test', run_in_background: true }, ALL, CWD, mode),
    ).toBeNull()
  })

  test.each(['advise', 'refuse'] as const)('%s: only for a tool in this toolset', mode => {
    process.env.CLAUDIN_FILE_TOOLS_NOTE = '1'
    expect(pickBashRedirect({ command: 'bun test' }, NONE, CWD, mode)).toBeNull()
    expect(pickBashRedirect({ command: 'cat package.json' }, NONE, CWD, mode)).toBeNull()
  })

  test.each([
    ['CLAUDIN_DISABLE_RUNTESTS_REDIRECT', 'bun test'],
    ['CLAUDIN_DISABLE_TYPECHECK_REDIRECT', 'tsc --noEmit'],
    ['CLAUDIN_DISABLE_BUILD_REDIRECT', 'cargo build'],
    ['CLAUDIN_DISABLE_GIT_REDIRECT', 'git status'],
    ['CLAUDIN_DISABLE_TOOL_REDIRECT', 'cat package.json'],
  ])('%s switches its lane off', (key, command) => {
    process.env.CLAUDIN_FILE_TOOLS_NOTE = '1'
    process.env[key] = '1'
    expect(advise(command)).toBeNull()
    expect(refuse(command)).toBeNull()
  })
})

// CLAUDIN_BASH_READ_CREDIT: a `cat` whose files all counted as read
// (creditShownFiles.ts) would only be told to Read them again. toolExecution
// asks this once the call is back, and drops the note.
describe('isReadAdviceMoot — the call already counted every file the note names', () => {
  const at = (file: string) => resolve(CWD, file)
  const THREE = 'cat package.json tsconfig.json AGENTS.md'

  test('every file credited: moot', () => {
    expect(isReadAdviceMoot(THREE, CWD, [at('package.json'), at('tsconfig.json'), at('AGENTS.md')])).toBe(true)
    expect(isReadAdviceMoot('cat ./package.json', CWD, [at('package.json')])).toBe(true)
  })

  test('one of them not credited: the note stands', () => {
    expect(isReadAdviceMoot(THREE, CWD, [at('package.json'), at('AGENTS.md')])).toBe(false)
  })

  test('nothing credited — the flag off, or nothing shown whole: the note stands', () => {
    expect(isReadAdviceMoot(THREE, CWD, undefined)).toBe(false)
    expect(isReadAdviceMoot(THREE, CWD, [])).toBe(false)
  })

  test('a note that asks for more than whole files stands', () => {
    // A range Read: the credit is for whole files, and head is not a cat.
    expect(isReadAdviceMoot('head -5 package.json', CWD, [at('package.json')])).toBe(false)
    // A search.
    expect(isReadAdviceMoot('grep -n name package.json', CWD, [at('package.json')])).toBe(false)
    expect(isReadAdviceMoot('cat package.json && grep -rn foo src', CWD, [at('package.json')])).toBe(false)
  })

  test('a command this lane does not map', () => {
    expect(isReadAdviceMoot('bun run build', CWD, [at('package.json')])).toBe(false)
  })

  // A credited `sed -n` slice (creditShownFiles.ts) makes the ranged Read the
  // note suggests for it moot, and only that one.
  test('every slice inside a credited range: moot', () => {
    const command = 'sed -n 4,7p package.json; sed -n 3,6p tsconfig.json'
    const ranges = [
      { path: at('package.json'), offset: 4, limit: 4 },
      { path: at('tsconfig.json'), offset: 3, limit: 4 },
    ]
    expect(isReadAdviceMoot(command, CWD, undefined, ranges)).toBe(true)
    expect(isReadAdviceMoot(command, CWD, [], ranges)).toBe(true)
  })

  test('a slice outside every credited range, or on another file: the note stands', () => {
    const command = 'sed -n 4,7p package.json; sed -n 3,6p tsconfig.json'
    expect(isReadAdviceMoot(command, CWD, undefined, [{ path: at('package.json'), offset: 4, limit: 4 }])).toBe(false)
    expect(isReadAdviceMoot('sed -n 4,9p package.json', CWD, undefined, [{ path: at('package.json'), offset: 4, limit: 4 }])).toBe(false)
    expect(isReadAdviceMoot('sed -n 4,7p package.json', CWD, undefined, [{ path: at('tsconfig.json'), offset: 4, limit: 4 }])).toBe(false)
  })

  test('a file credited whole does not make a slice of it moot, nor a slice a whole Read', () => {
    expect(isReadAdviceMoot('sed -n 4,7p package.json', CWD, [at('package.json')])).toBe(false)
    expect(isReadAdviceMoot('cat package.json', CWD, [], [{ path: at('package.json'), offset: 1, limit: 50 }])).toBe(false)
  })
})

describe('BashTool wiring', () => {
  const context = {
    options: { tools: [{ name: 'RunTests' }, { name: 'Read' }] },
  } as unknown as ToolUseContext

  test('by default the command runs, and advise carries the pointer', async () => {
    const validated = await BashTool.validateInput?.({ command: 'bun test src/a.test.ts' } as never, context)
    expect(validated?.result).toBe(true)
    const advice = await BashTool.advise?.({ command: 'bun test src/b.test.ts' } as never, context)
    expect(advice?.suggests).toBe('RunTests')
    expect(advice?.message).toContain('RunTests({"command":"bun test src/b.test.ts"})')
  })

  test('in refuse mode the command is refused, and advise stays silent', async () => {
    process.env.CLAUDIN_BASH_REDIRECT = 'refuse'
    const validated = await BashTool.validateInput?.({ command: 'bun test src/a.test.ts' } as never, context)
    expect(validated).toMatchObject({ result: false, errorCode: 11 })
    expect(await BashTool.advise?.({ command: 'bun test src/b.test.ts' } as never, context)).toBeNull()
  })

  test('in off mode the command runs and nothing points anywhere', async () => {
    process.env.CLAUDIN_BASH_REDIRECT = 'off'
    const validated = await BashTool.validateInput?.({ command: 'bun test src/a.test.ts' } as never, context)
    expect(validated?.result).toBe(true)
    expect(await BashTool.advise?.({ command: 'bun test src/b.test.ts' } as never, context)).toBeNull()
  })
})
