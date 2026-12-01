import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  GEMINI_ADDENDUM,
  GEMINI_BATCHED_EDITS_BULLET,
  GEMINI_PREFIX_SHAPES_BULLET,
  getGeminiAddendum,
} from 'src/agent/prompts/familyAddendums/gemini.js'
import { getSimpleCommandPrefix } from 'src/tools/BashTool/bashPermissions/prefixes.js'
import { COMMAND_SUBSTITUTION_PATTERNS } from 'src/tools/BashTool/bashSecurity/validators/injection.js'

const VARS = ['CLAUDIN_BASH_PREFIX_SHAPES', 'CLAUDIN_GEMINI_BATCH_EDITS'] as const
const saved = VARS.map(name => [name, process.env[name]] as const)

// Cleared before each test, not trusted from the shell: "unset" is a case here.
beforeEach(() => {
  for (const name of VARS) delete process.env[name]
})

afterAll(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('getGeminiAddendum', () => {
  test('unset is byte-identical to the base', () => {
    expect(getGeminiAddendum()).toBe(GEMINI_ADDENDUM)
  })

  test('each lever adds its own bullet, and only its own', () => {
    process.env.CLAUDIN_BASH_PREFIX_SHAPES = '1'
    expect(getGeminiAddendum()).toBe(`${GEMINI_ADDENDUM}\n${GEMINI_PREFIX_SHAPES_BULLET}`)
    delete process.env.CLAUDIN_BASH_PREFIX_SHAPES
    process.env.CLAUDIN_GEMINI_BATCH_EDITS = '1'
    expect(getGeminiAddendum()).toBe(`${GEMINI_ADDENDUM}\n${GEMINI_BATCHED_EDITS_BULLET}`)
  })

  test('both, in the order the family reads them: shapes, then edits', () => {
    process.env.CLAUDIN_BASH_PREFIX_SHAPES = '1'
    process.env.CLAUDIN_GEMINI_BATCH_EDITS = '1'
    expect(getGeminiAddendum()).toBe([GEMINI_ADDENDUM, GEMINI_PREFIX_SHAPES_BULLET, GEMINI_BATCHED_EDITS_BULLET].join('\n'))
  })

  test('both bullets are snapshot-locked', () => {
    expect(GEMINI_PREFIX_SHAPES_BULLET).toMatchSnapshot()
    expect(GEMINI_BATCHED_EDITS_BULLET).toMatchSnapshot()
  })
})

// getFamilyAddendum reads the active provider, which index.test.ts never
// mocks, so the wiring is pinned on the source: the gemini entry must be the
// resolver, not the constant, or the levers never reach the prompt.
describe('the ADDENDUMS Record', () => {
  test('wires gemini to getGeminiAddendum', () => {
    const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
    expect(src).toMatch(/^ {2}gemini: getGeminiAddendum,$/m)
    expect(src).not.toMatch(/^ {2}gemini: \(\) => GEMINI_ADDENDUM,$/m)
  })
})

// Every shape the bullet names must be one the rule engine actually turns
// into a whole-command rule, and every shape it leaves alone must still get a
// prefix rule: the bullet is claudin's, not agy's, and this is what keeps it
// true when the engine changes.
describe('GEMINI_PREFIX_SHAPES_BULLET against the rule engine', () => {
  const flagged = (command: string): boolean => COMMAND_SUBSTITUTION_PATTERNS.some(p => p.pattern.test(command))

  test('the named shapes save a whole-command rule', () => {
    expect(getSimpleCommandPrefix('FOO=1 go build ./...')).toBeNull()
    for (const command of ['timeout 10 npm test', 'env X=1 cmd', 'nice -n 5 npm test']) {
      expect(getSimpleCommandPrefix(command)).toBeNull()
    }
    for (const command of ['echo $(git rev-parse HEAD)', 'echo `date`', 'echo ${VAR}']) {
      expect(getSimpleCommandPrefix(command)).toBeNull()
    }
    // `${VAR}` after the first two tokens keeps the prefix rule but is still a decision every time
    expect(getSimpleCommandPrefix('git commit -m "${MSG}"')).toBe('git commit')
    expect(flagged('git commit -m "${MSG}"')).toBe(true)
  })

  test('the shapes it leaves alone get a prefix rule', () => {
    for (const command of ['xargs grep foo', 'sudo systemctl restart x', 'git commit -m "$MSG"', 'git commit -m "fix"']) {
      expect([command, getSimpleCommandPrefix(command) !== null]).toEqual([command, true])
    }
    // a plain $VAR is neither a rule problem nor an injection flag
    expect(flagged('git commit -m "$MSG"')).toBe(false)
  })
})
