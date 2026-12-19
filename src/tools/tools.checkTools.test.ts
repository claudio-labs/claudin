// census 12-18 (plan §8): RunTests, Typecheck and Build are off by default, and
// the Bash description stops naming a tool the registry does not carry.
//
// In the 12-13..18 window the three were called 78 times against 1,617 test,
// typecheck and build runs through Bash, so they leave the registry unless
// `CLAUDIN_CHECK_TOOLS=1` brings them back (the code stays, lazily loaded).
//
// The Bash description is the second half. Its "use the dedicated tool"
// bullets are hard-coded (`BashTool/prompt.ts`, verbose/lean list and the
// compact line), so today they name Build with `CLAUDIN_DISABLE_BUILD_TOOL=1`
// and Git with `CLAUDIN_DISABLE_GIT_TOOL=1`, tools the model cannot call. The
// bullets have to follow the same predicates the registry reads.
//
// The redirect lanes already gate on the toolset (`redirectLanes.ts` checks
// `hasTool`), so they go quiet on their own: those are controls.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { _setToolPromptFamilyForTesting } from 'src/agent/prompts/toolPromptTier.js'
import { getSimplePrompt } from 'src/tools/BashTool/prompt.js'
import { pickBashRedirect } from 'src/tools/BashTool/redirectLanes.js'
import { resetBuildRedirectMemoForTesting } from 'src/tools/BuildTool/redirect.js'
import { resetRunTestsRedirectMemoForTesting } from 'src/tools/RunTestsTool/redirect.js'
import { resetTypecheckRedirectMemoForTesting } from 'src/tools/TypecheckTool/redirect.js'
import { getAllBaseTools } from 'src/tools/tools.js'

const ENV_KEYS = [
  'CLAUDIN_CHECK_TOOLS',
  'CLAUDIN_DISABLE_BUILD_TOOL',
  'CLAUDIN_DISABLE_GIT_TOOL',
  'CLAUDIN_BASH_REDIRECT',
  'CLAUDIN_DISABLE_RUNTESTS_REDIRECT',
  'CLAUDIN_DISABLE_TYPECHECK_REDIRECT',
  'CLAUDIN_DISABLE_BUILD_REDIRECT',
  'CLAUDIN_TOOL_PROMPT_TIER',
] as const
const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))

function resetRedirectMemos(): void {
  resetRunTestsRedirectMemoForTesting()
  resetTypecheckRedirectMemoForTesting()
  resetBuildRedirectMemoForTesting()
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  resetRedirectMemos()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  _setToolPromptFamilyForTesting(null)
  resetRedirectMemos()
})

const CHECK_TOOLS = ['RunTests', 'Typecheck', 'Build'] as const

/**
 * How each description shape names a tool as the one to use. The verbose and
 * lean lists say `Use Build (NOT make…)`, the compact line `Build (not make…)`;
 * "Build the project:" is the bullet's label, not a reference to the tool.
 */
const NAMES: Record<string, RegExp> = {
  RunTests: /\bRunTests\b/,
  Typecheck: /\bTypecheck\b/,
  Build: /\bUse Build\b|\bBuild \((?:not|NOT) /,
  Git: /\bGit\b/,
}

/**
 * The three shapes of the Bash description the model can receive: the compact
 * v2 text (what `BashTool.prompt()` returns for the Anthropic family), and the
 * verbose and lean lists every other family gets.
 */
async function bashDescriptions(): Promise<Record<string, string>> {
  const bash = getAllBaseTools().find(tool => tool.name === 'Bash')!
  _setToolPromptFamilyForTesting('anthropic')
  try {
    return {
      compact: await bash.prompt({} as never),
      verbose: getSimplePrompt(false),
      lean: getSimplePrompt(true),
    }
  } finally {
    _setToolPromptFamilyForTesting(null)
  }
}

const registryNames = () => getAllBaseTools().map(tool => tool.name)

describe('census 12-18: check tools off by default', () => {
  test('census 12-18 devtools: without CLAUDIN_CHECK_TOOLS the registry carries none of RunTests, Typecheck, Build', () => {
    const names = registryNames()
    for (const name of CHECK_TOOLS) expect(names).not.toContain(name)
  })

  test('census 12-18 devtools: without CLAUDIN_CHECK_TOOLS no Bash description shape names RunTests, Typecheck or Build', async () => {
    for (const [shape, text] of Object.entries(await bashDescriptions())) {
      for (const name of CHECK_TOOLS) {
        expect(text, `${shape} shape names ${name}`).not.toMatch(NAMES[name]!)
      }
    }
  })

  test('census 12-18 devtools: CLAUDIN_DISABLE_GIT_TOOL=1 → no Bash description shape names Git', async () => {
    process.env.CLAUDIN_DISABLE_GIT_TOOL = '1'
    for (const [shape, text] of Object.entries(await bashDescriptions())) {
      expect(text, `${shape} shape names Git`).not.toMatch(NAMES.Git!)
    }
  })

  test('census 12-18 devtools: CLAUDIN_CHECK_TOOLS=1 with CLAUDIN_DISABLE_BUILD_TOOL=1 → the Bash description names RunTests and Typecheck, not Build', async () => {
    process.env.CLAUDIN_CHECK_TOOLS = '1'
    process.env.CLAUDIN_DISABLE_BUILD_TOOL = '1'
    for (const [shape, text] of Object.entries(await bashDescriptions())) {
      expect(text, `${shape} shape names Build`).not.toMatch(NAMES.Build!)
      expect(text, `${shape} shape lost RunTests`).toMatch(NAMES.RunTests!)
      expect(text, `${shape} shape lost Typecheck`).toMatch(NAMES.Typecheck!)
    }
  })
})

describe('controls', () => {
  test('CLAUDIN_CHECK_TOOLS=1 keeps all three in the registry', () => {
    process.env.CLAUDIN_CHECK_TOOLS = '1'
    const names = registryNames()
    for (const name of CHECK_TOOLS) expect(names).toContain(name)
  })

  test('CLAUDIN_CHECK_TOOLS=1 → every Bash description shape names all three', async () => {
    process.env.CLAUDIN_CHECK_TOOLS = '1'
    for (const [shape, text] of Object.entries(await bashDescriptions())) {
      for (const name of CHECK_TOOLS) {
        expect(text, `${shape} shape lost ${name}`).toMatch(NAMES[name]!)
      }
    }
  })

  test('CLAUDIN_CHECK_TOOLS=1 with CLAUDIN_DISABLE_BUILD_TOOL=1 → RunTests and Typecheck stay, Build leaves the registry', () => {
    process.env.CLAUDIN_CHECK_TOOLS = '1'
    process.env.CLAUDIN_DISABLE_BUILD_TOOL = '1'
    const names = registryNames()
    expect(names).toContain('RunTests')
    expect(names).toContain('Typecheck')
    expect(names).not.toContain('Build')
  })

  test('by default Git is in the registry and every Bash description shape names it', async () => {
    expect(registryNames()).toContain('Git')
    for (const [shape, text] of Object.entries(await bashDescriptions())) {
      expect(text, `${shape} shape lost Git`).toMatch(NAMES.Git!)
    }
  })

  test('CLAUDIN_DISABLE_GIT_TOOL=1 drops Git from the registry', () => {
    process.env.CLAUDIN_DISABLE_GIT_TOOL = '1'
    expect(registryNames()).not.toContain('Git')
  })

  test('the Bash redirect lanes stay silent for a check tool missing from the toolset', () => {
    const withoutCheckTools = (name: string) => !(CHECK_TOOLS as readonly string[]).includes(name)
    for (const command of ['bun test src/a.test.ts', 'tsc --noEmit', 'cargo build --release']) {
      for (const mode of ['advise', 'refuse'] as const) {
        const redirect = pickBashRedirect({ command }, withoutCheckTools, process.cwd(), mode)
        expect(redirect?.suggests, `${mode}: ${command}`).toBeUndefined()
      }
    }
  })

  test('the Bash redirect lanes still name the check tool when the toolset carries it', () => {
    const all = () => true
    expect(pickBashRedirect({ command: 'bun test src/a.test.ts' }, all, process.cwd(), 'advise')?.suggests).toBe(
      'RunTests',
    )
    resetRedirectMemos()
    expect(pickBashRedirect({ command: 'tsc --noEmit' }, all, process.cwd(), 'advise')?.suggests).toBe('Typecheck')
    resetRedirectMemos()
    expect(pickBashRedirect({ command: 'cargo build --release' }, all, process.cwd(), 'advise')?.suggests).toBe(
      'Build',
    )
  })
})
