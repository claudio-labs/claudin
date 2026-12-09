/**
 * Source pins for the startup harness question's wiring. The question itself
 * is `askHarnessAtStartup` (`src/platform/foreignConfig/startup.test.tsx`);
 * the two files that call it create the Ink root and boot the whole CLI, so
 * what is pinned here is only that they call it in the right place and use
 * what it hands back.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..')
const read = (relative: string): string => readFileSync(join(REPO_ROOT, relative), 'utf-8')
const BRANCH = /\bif\s*\(|\s\?\s|&&|\|\|/

describe('the startup harness question', () => {
  const trust = read('src/platform/main/action/trustAndOnboarding.ts')

  test('is asked after the setup screens (trust included), for every provider', () => {
    const screens = trust.indexOf('await showSetupScreens(')
    const question = trust.indexOf('await askHarnessAtStartup(')
    expect(screens).toBeGreaterThan(-1)
    expect(question).toBeGreaterThan(screens)
    // Unconditional: no branch between the setup screens and the question,
    // so no provider or mode check can leave it out.
    const between = trust.slice(trust.indexOf('trust_setup_screens_done'), question)
    expect(between).not.toMatch(BRANCH)
  })

  test('is shown as a setup dialog, with the session cwd, git root and --agents', () => {
    expect(trust).toContain('showSetupDialog<T>(root, render)')
    expect(trust).toContain('input.currentCwd,\n    findGitRoot(input.currentCwd) ?? input.currentCwd,\n    input.cliAgents,')
    expect(trust).toMatch(/return \{[^}]*\breloaded,\n/)
  })

  test('main.tsx passes what it needs and starts the REPL with what comes back', () => {
    const main = read('src/platform/main.tsx')
    expect(main).toContain('        cliAgents,\n        currentCwd,\n')
    expect(main).toContain(
      '      if (trustResult.reloaded) {\n        commands = trustResult.reloaded.commands;\n        agentDefinitions = trustResult.reloaded.agentDefinitions;\n      }',
    )
    // The reassignment happens before the REPL is handed either of them.
    const reassigned = main.indexOf('commands = trustResult.reloaded.commands')
    expect(main.indexOf('runInteractiveStartupBlock(', reassigned)).toBeGreaterThan(reassigned)
    expect(main.indexOf('runDefaultActionDispatch({', reassigned)).toBeGreaterThan(reassigned)
  })
})
